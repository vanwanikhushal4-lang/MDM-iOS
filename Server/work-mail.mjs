import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { RequestError, requireValue } from './protocol.mjs';
import { digest, now, secret } from './store.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const opaque = /^[A-Za-z0-9_-]{43}$/;
const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const scopes = 'offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read';
const graphOrigin = 'https://graph.microsoft.com/v1.0';
const redirectPath = '/work-mail/microsoft/callback';
const appCallback = 'velox-work-mail://return';
const signInLifetime = 10 * 60_000;
const pinLifetime = 5 * 60_000;
const pinFailures = 5;
const maxAttachment = 4 * 1024 * 1024;
const previewTypes = new Set(['application/pdf', 'image/png', 'image/jpeg', 'text/plain']);
const derivePIN = promisify(scrypt);

export function readWorkMailConfig(env) {
  const { VELOX_MAIL_TENANT_ID: tenantID, VELOX_MAIL_CLIENT_ID: clientID, VELOX_MAIL_SECRET_FILE: secretFile } = env;
  if (!tenantID && !clientID && !secretFile) return null;
  if (!uuid.test(tenantID ?? '') || !uuid.test(clientID ?? '') || !secretFile?.trim()) {
    throw new Error('Configure the Work Mail Entra tenant ID, client ID, and client secret file together.');
  }
  return { tenantID: tenantID.toLowerCase(), clientID: clientID.toLowerCase(), secretFile: secretFile.trim() };
}

async function readBounded(response, limit) {
  if (!response.body) return Buffer.alloc(0);
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw new RequestError(413, 'This Work Mail item is too large to preview.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, 'This Work Mail item is too large to preview.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function graphID(value) {
  requireValue(typeof value === 'string' && /^[A-Za-z0-9_+\-/=]{1,1024}$/.test(value), 'Invalid Work Mail item.');
  return encodeURIComponent(value);
}

const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : null;
function item(value) {
  graphID(value.id);
  return {
    id: value.id, subject: text(value.subject, 1000) || '(No subject)',
    sender: text(value.from?.emailAddress?.name || value.from?.emailAddress?.address, 320),
    senderAddress: text(value.from?.emailAddress?.address, 320),
    receivedAt: text(value.receivedDateTime, 40), isRead: value.isRead === true,
    hasAttachments: value.hasAttachments === true,
  };
}

export function workMail(config, store) {
  if (config.agentOnly || !config.workMail) return null;
  const { tenantID, clientID, clientSecret } = config.workMail;
  const { db } = store;
  const transport = config.workMailFetch ?? fetch;
  const microsoft = `https://login.microsoftonline.com/${tenantID}/oauth2/v2.0`;
  const namespace = tenantID + ':' + clientID;
  const redirectURI = () => config.base + redirectPath;
  const attempts = new Map();
  const unlocked = new Map();
  const accessTokens = new Map();
  const pinInFlight = new Set();

  db.exec(`
    CREATE TABLE IF NOT EXISTS work_mail_access (
      device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL, email TEXT NOT NULL, pin_required INTEGER NOT NULL, revision TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS work_mail_connections (
      device TEXT PRIMARY KEY REFERENCES work_mail_access(device) ON DELETE CASCADE,
      namespace TEXT NOT NULL, agent_binding TEXT NOT NULL, generation TEXT NOT NULL, credential TEXT NOT NULL,
      pin_salt TEXT, pin_hash TEXT, pin_failures INTEGER NOT NULL DEFAULT 0, pin_locked_until INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS work_mail_receipts (
      device TEXT PRIMARY KEY REFERENCES work_mail_access(device) ON DELETE CASCADE,
      revision TEXT NOT NULL, agent_binding TEXT NOT NULL, confirmed_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS work_mail_forget_inactive AFTER UPDATE OF phase, agent, managed_agent ON devices
    BEGIN
      DELETE FROM work_mail_connections WHERE device = NEW.id
        AND (NEW.phase <> 'enrolled' OR (agent_binding IS NOT NEW.agent AND agent_binding IS NOT NEW.managed_agent));
    END;
  `);
  const readPolicy = db.prepare('SELECT * FROM work_mail_access WHERE device = ?');
  const readConnection = db.prepare('SELECT * FROM work_mail_connections WHERE device = ? AND namespace = ?');
  const readDevice = db.prepare('SELECT phase, agent, managed_agent FROM devices WHERE id = ?');
  const readReceipt = db.prepare(`SELECT r.confirmed_at FROM work_mail_receipts r
    JOIN devices d ON d.id = r.device WHERE r.device = ? AND r.revision = ? AND d.phase = 'enrolled'
    AND (r.agent_binding = d.agent OR r.agent_binding = d.managed_agent)`);
  const forgetConnection = db.prepare('DELETE FROM work_mail_connections WHERE device = ?');
  const forgetGeneration = db.prepare('DELETE FROM work_mail_connections WHERE device = ? AND generation = ?');

  function forget(id) {
    forgetConnection.run(id);
    accessTokens.delete(id);
    unlocked.delete(id);
  }

  function state(device, binding) {
    const policy = readPolicy.get(device.id);
    const connection = readConnection.get(device.id, namespace);
    const enabled = device.phase === 'enrolled' && policy?.enabled === 1;
    const connected = enabled && !!connection && (!binding || connection.agent_binding === binding);
    const confirmedAt = (policy && readReceipt.get(device.id, policy.revision)?.confirmed_at) ?? null;
    return {
      enabled, connected, account: enabled ? policy.email : null, revision: policy?.revision ?? null,
      pinRequired: enabled && policy.pin_required === 1, pinSet: connected && !!connection.pin_hash,
      revokedAt: policy?.revoked_at ?? null, confirmedAt,
      needsConfirmation: device.phase === 'enrolled' && !!policy && !confirmedAt,
    };
  }

  function acknowledge(device, binding, input) {
    const active = readDevice.get(device.id);
    requireValue(active?.phase === 'enrolled' && (active.agent === binding || active.managed_agent === binding),
      'Work Mail requires active iPhone enrollment.', 403);
    const policy = readPolicy.get(device.id);
    requireValue(policy && input.revision === policy.revision, 'Work Mail settings changed. Check access again.', 409);
    if (!readReceipt.get(device.id, policy.revision)) {
      db.prepare(`INSERT INTO work_mail_receipts(device, revision, agent_binding, confirmed_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(device) DO UPDATE SET revision = excluded.revision, agent_binding = excluded.agent_binding,
        confirmed_at = excluded.confirmed_at`).run(device.id, policy.revision, binding, now());
    }
    return state(device, binding);
  }

  function update(device, input) {
    requireValue(typeof input.enabled === 'boolean', 'Choose whether Work Mail is enabled.');
    const saved = store.atomic(() => {
      const current = readPolicy.get(device.id);
      requireValue((input.revision ?? null) === (current?.revision ?? null),
        'Work Mail settings changed. Refresh the device and try again.', 409);
      requireValue(readDevice.get(device.id)?.phase === 'enrolled', 'Work Mail requires active iPhone enrollment.', 409);
      const account = input.enabled && typeof input.account === 'string' ? input.account.trim().toLowerCase() : current?.email ?? '';
      requireValue(!input.enabled || account.length <= 254 && email.test(account), 'Enter the user’s Microsoft work sign-in email.');
      requireValue(!input.enabled || typeof input.pinRequired === 'boolean', 'Choose whether Velox requires a Work Mail PIN.');
      const pinRequired = input.enabled && input.pinRequired;
      if (current?.enabled === Number(input.enabled) && current.email === account &&
          current.pin_required === Number(pinRequired)) return false;
      db.prepare(`INSERT INTO work_mail_access(device, enabled, email, pin_required, revision, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(device) DO UPDATE SET enabled = excluded.enabled,
        email = excluded.email, pin_required = excluded.pin_required, revision = excluded.revision, revoked_at = excluded.revoked_at`)
        .run(device.id, Number(input.enabled), account, Number(pinRequired), randomUUID(), input.enabled ? null : now());
      if (!input.enabled || current?.email !== account) forget(device.id);
      else if (!pinRequired) db.prepare(`UPDATE work_mail_connections SET pin_hash = NULL, pin_salt = NULL,
        pin_failures = 0, pin_locked_until = 0 WHERE device = ?`).run(device.id);
      return true;
    });
    if (saved) unlocked.delete(device.id);
    return state(device);
  }

  function allowed(device, binding) {
    const active = readDevice.get(device.id);
    const policy = readPolicy.get(device.id);
    requireValue(active?.phase === 'enrolled' && policy?.enabled === 1 &&
      (active.agent === binding || active.managed_agent === binding), 'Work Mail access is turned off.', 403);
    return policy;
  }

  function connected(device, binding) {
    const policy = allowed(device, binding);
    const connection = readConnection.get(device.id, namespace);
    requireValue(connection?.agent_binding === binding, 'Sign in to your work account again.', 401);
    return { policy, connection };
  }

  function current(device, binding, revision, generation) {
    const live = connected(device, binding);
    requireValue(live.policy.revision === revision && live.connection.generation === generation,
      'Work Mail access changed. Open Work Mail again.', 409);
    return live;
  }

  async function microsoftRequest(url, options, maxBytes = 768 * 1024) {
    try {
      const response = await transport(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        await response.body?.cancel();
        if ((response.status === 400 && url === microsoft + '/token') ||
            (response.status === 401 && url.startsWith(graphOrigin))) {
          throw new RequestError(401, 'Microsoft sign-in expired. Connect your work account again.');
        }
        if (response.status === 403) throw new RequestError(403, 'Microsoft denied access to this work mailbox.');
        if (response.status === 404) throw new RequestError(404, 'Microsoft could not find this Work Mail item.');
        throw new RequestError(502, 'Microsoft Work Mail is temporarily unavailable.');
      }
      return await readBounded(response, maxBytes);
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(502, 'Microsoft Work Mail is temporarily unavailable.');
    }
  }

  async function oauth(fields) {
    const body = new URLSearchParams({ client_id: clientID, client_secret: clientSecret, scope: scopes, ...fields });
    const token = decodeJSON(await microsoftRequest(microsoft + '/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    }));
    requireValue(typeof token.access_token === 'string' && token.token_type?.toLowerCase() === 'bearer' &&
      Number.isFinite(token.expires_in), 'Microsoft returned an invalid session.', 502);
    return token;
  }

  async function graph(path, token, maxBytes) {
    return microsoftRequest(graphOrigin + path, {
      headers: { Authorization: 'Bearer ' + token, Prefer: 'outlook.body-content-type="text"' },
    }, maxBytes);
  }

  function decodeJSON(bytes) {
    try {
      const value = JSON.parse(bytes);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* Microsoft returned a non-JSON response. */ }
    throw new RequestError(502, 'Microsoft returned an invalid Work Mail response.');
  }

  function pruneAttempts() {
    for (const [key, attempt] of attempts) {
      if (attempt.expires <= Date.now()) attempts.delete(key);
    }
  }

  function start(device, binding) {
    const policy = allowed(device, binding);
    pruneAttempts();
    for (const [key, attempt] of attempts) {
      if (attempt.device === device.id) attempts.delete(key);
    }
    requireValue(attempts.size < 512, 'Work Mail sign-in is busy. Try again shortly.', 503);
    const state = secret();
    const proof = secret();
    const verifier = secret();
    attempts.set(state, { device: device.id, binding, revision: policy.revision,
      proof: digest(proof), verifier, expires: Date.now() + signInLifetime });
    const parameters = new URLSearchParams({ client_id: clientID, response_type: 'code', response_mode: 'query',
      redirect_uri: redirectURI(), scope: scopes, state, login_hint: policy.email, prompt: 'select_account',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    return { authorizationURL: microsoft + '/authorize?' + parameters, state, proof };
  }

  function callback(query) {
    pruneAttempts();
    const state = query.get('state');
    const attempt = query.getAll('state').length === 1 && attempts.get(state);
    requireValue(attempt && !attempt.callback, 'This Work Mail sign-in has expired.', 410);
    const code = query.get('code');
    attempt.callback = query.getAll('code').length === 1 && code?.length <= 8192 && code
      ? { code } : { failed: true };
    return appCallback + '?' + new URLSearchParams({ state });
  }

  async function finish(device, binding, input) {
    const policy = allowed(device, binding);
    pruneAttempts();
    const attempt = typeof input.state === 'string' && attempts.get(input.state);
    requireValue(attempt?.device === device.id && attempt.binding === binding &&
      attempt.revision === policy.revision && typeof input.proof === 'string' && opaque.test(input.proof) &&
      timingSafeEqual(Buffer.from(attempt.proof, 'hex'), Buffer.from(digest(input.proof), 'hex')),
    'This Work Mail sign-in has expired.', 410);
    requireValue(attempt.callback, 'Complete Microsoft sign-in first.', 409);
    attempts.delete(input.state);
    requireValue(!attempt.callback.failed, 'Microsoft sign-in was canceled or denied.', 400);
    const token = await oauth({ grant_type: 'authorization_code', redirect_uri: redirectURI(),
      code: attempt.callback.code, code_verifier: attempt.verifier });
    const user = decodeJSON(await graph('/me?$select=id,userPrincipalName', token.access_token));
    requireValue(typeof user.id === 'string' && user.userPrincipalName?.toLowerCase() === policy.email,
      'Sign in with the Microsoft work account assigned by Headwind.', 403);
    requireValue(typeof token.refresh_token === 'string' && token.refresh_token.length > 0,
      'Microsoft did not grant offline mailbox access.', 403);
    const generation = randomUUID();
    store.atomic(() => {
      requireValue(allowed(device, binding).revision === policy.revision,
        'Work Mail access changed during sign-in.', 409);
      const previous = readConnection.get(device.id, namespace);
      if (!previous || previous.agent_binding !== binding) forget(device.id);
      db.prepare(`INSERT INTO work_mail_connections(device, namespace, agent_binding, generation, credential)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(device) DO UPDATE SET generation = excluded.generation,
        credential = excluded.credential`).run(device.id, namespace, binding, generation, store.seal(token.refresh_token));
    });
    unlocked.delete(device.id);
    rememberToken(device.id, generation, token);
    return state(device, binding);
  }

  function rememberToken(id, generation, token) {
    const entry = { generation, token: token.access_token, until: Date.now() + Math.max(0, token.expires_in - 60) * 1000 };
    accessTokens.delete(id);
    accessTokens.set(id, entry);
    if (accessTokens.size > 512) accessTokens.delete(accessTokens.keys().next().value);
    return entry.token;
  }

  async function access(device, binding, context) {
    const { connection, policy } = context;
    const cached = accessTokens.get(device.id);
    if (cached?.generation === connection.generation) {
      if (cached.pending) return cached.pending;
      if (cached.until > Date.now()) return cached.token;
    }
    const pending = oauth({ grant_type: 'refresh_token', refresh_token: store.unseal(connection.credential) })
      .then(token => {
        current(device, binding, policy.revision, connection.generation);
        if (typeof token.refresh_token === 'string' && token.refresh_token) {
          db.prepare('UPDATE work_mail_connections SET credential = ? WHERE device = ? AND generation = ?')
            .run(store.seal(token.refresh_token), device.id, connection.generation);
        }
        return rememberToken(device.id, connection.generation, token);
      }).catch(error => {
        if (accessTokens.get(device.id)?.pending === pending) accessTokens.delete(device.id);
        if (error.status === 401) forgetGeneration.run(device.id, connection.generation);
        throw error;
      });
    accessTokens.set(device.id, { generation: connection.generation, pending });
    return pending;
  }

  async function enterPIN(device, binding, input, setup) {
    const { policy, connection } = connected(device, binding);
    requireValue(policy.pin_required === 1, 'This work account has no app PIN requirement.', 409);
    requireValue(typeof input.pin === 'string' && /^\d{6}$/.test(input.pin), 'Enter a six-digit Work Mail PIN.');
    requireValue(setup === !connection.pin_hash, setup ? 'A Work Mail PIN is already set.' : 'Set a Work Mail PIN first.', 409);
    requireValue(Date.now() >= connection.pin_locked_until, 'Too many attempts. Try again in five minutes.', 429);
    requireValue(pinInFlight.size < 8 && !pinInFlight.has(device.id), 'A PIN check is in progress. Try again shortly.', 429);
    const salt = connection.pin_salt ?? randomBytes(16).toString('hex');
    pinInFlight.add(device.id);
    try {
      const result = await derivePIN(input.pin, salt, 32);
      current(device, binding, policy.revision, connection.generation);
      if (!setup && !timingSafeEqual(result, Buffer.from(connection.pin_hash, 'hex'))) {
        const failed = connection.pin_failures + 1;
        db.prepare('UPDATE work_mail_connections SET pin_failures = ?, pin_locked_until = ? WHERE device = ? AND generation = ?')
          .run(failed >= pinFailures ? 0 : failed, failed >= pinFailures ? Date.now() + pinLifetime : 0, device.id, connection.generation);
        throw new RequestError(failed >= pinFailures ? 429 : 401,
          failed >= pinFailures ? 'Too many attempts. Try again in five minutes.' : 'That Work Mail PIN did not match.');
      }
      db.prepare(`UPDATE work_mail_connections SET pin_salt = ?, pin_hash = ?, pin_failures = 0, pin_locked_until = 0
        WHERE device = ? AND generation = ?`).run(salt, result.toString('hex'), device.id, connection.generation);
      const key = secret();
      for (const [id, entry] of unlocked) {
        if (entry.until <= Date.now()) unlocked.delete(id);
      }
      unlocked.set(device.id, { key: digest(key), until: Date.now() + pinLifetime, generation: connection.generation });
      return { key };
    } finally {
      pinInFlight.delete(device.id);
    }
  }

  function verifyPIN(device, context, key) {
    if (context.policy.pin_required !== 1) return;
    const active = unlocked.get(device.id);
    requireValue(active?.generation === context.connection.generation && active.until > Date.now() &&
      typeof key === 'string' && opaque.test(key) &&
      timingSafeEqual(Buffer.from(active.key, 'hex'), Buffer.from(digest(key), 'hex')), 'Unlock Work Mail with your PIN.', 423);
  }

  async function read(device, binding, input, action) {
    const context = connected(device, binding);
    verifyPIN(device, context, input.key);
    const token = await access(device, binding, context);
    function validateAccess() {
      current(device, binding, context.policy.revision, context.connection.generation);
      verifyPIN(device, context, input.key);
    }
    async function readGraph(path, maxBytes) {
      validateAccess();
      try {
        return await graph(path, token, maxBytes);
      } catch (error) {
        if (error.status === 401) {
          forgetGeneration.run(device.id, context.connection.generation);
          if (accessTokens.get(device.id)?.generation === context.connection.generation) accessTokens.delete(device.id);
        }
        throw error;
      }
    }
    let result;
    if (action === 'inbox') {
      const offset = input.offset ?? 0;
      requireValue(Number.isSafeInteger(offset) && offset >= 0 && offset <= 10_000, 'Invalid Work Mail page.');
      const query = new URLSearchParams({ $top: '25', $skip: String(offset), $orderby: 'receivedDateTime desc',
        $select: 'id,subject,from,receivedDateTime,isRead,hasAttachments' });
      const page = decodeJSON(await readGraph('/me/mailFolders/inbox/messages?' + query));
      requireValue(Array.isArray(page.value), 'Microsoft returned an invalid inbox.', 502);
      const next = page['@odata.nextLink'];
      let nextOffset = null;
      if (typeof next === 'string') {
        try {
          const skip = new URL(next).searchParams.get('$skip');
          if (/^\d+$/.test(skip ?? '') && +skip > offset && +skip <= 10_000) nextOffset = +skip;
        } catch { /* Only use Microsoft's numeric cursor, never its URL. */ }
      }
      result = { messages: page.value.slice(0, 25).map(item), nextOffset };
    } else {
      const messagePath = '/me/messages/' + graphID(input.messageID);
      if (action === 'message') {
        const message = decodeJSON(await readGraph(messagePath + '?$select=id,subject,from,receivedDateTime,isRead,hasAttachments,body'));
        requireValue(message.body?.contentType?.toLowerCase() === 'text', 'Microsoft did not supply a plain-text message.', 502);
        const attachments = message.hasAttachments && decodeJSON(await readGraph(messagePath +
          '/attachments?$top=25&$select=id,name,contentType,size,isInline'));
        result = { ...item(message), body: text(message.body.content, 200_000) ?? '',
          attachments: Array.isArray(attachments?.value) ? attachments.value.slice(0, 25)
            .filter(attachment => attachment.isInline !== true).map(attachmentSummary) : [] };
      } else {
        const filePath = messagePath + '/attachments/' + graphID(input.attachmentID);
        const attachment = attachmentSummary(decodeJSON(await readGraph(filePath + '?$select=id,name,contentType,size,isInline')));
        requireValue(attachment.previewable, 'This attachment has no secure preview.', 415);
        const bytes = await readGraph(filePath + '/$value', maxAttachment);
        result = { ...attachment, content: bytes.toString('base64') };
      }
    }
    validateAccess();
    return result;
  }

  function attachmentSummary(attachment) {
    const type = text(attachment.contentType, 100)?.toLowerCase() ?? '';
    return { id: attachment.id, name: text(attachment.name, 200) || 'Attachment', type,
      previewable: attachment['@odata.type'] === '#microsoft.graph.fileAttachment' && attachment.isInline !== true &&
        previewTypes.has(type) && Number.isSafeInteger(attachment.size) && attachment.size > 0 && attachment.size <= maxAttachment };
  }

  return {
    state, update, redirectPath, callback,
    async action(action, device, binding, input) {
      if (action === 'status') return state(device, binding);
      if (action === 'acknowledge') return acknowledge(device, binding, input);
      if (action === 'start') return start(device, binding);
      if (action === 'finish') return finish(device, binding, input);
      if (action === 'pin-setup' || action === 'pin-unlock') return enterPIN(device, binding, input, action === 'pin-setup');
      if (action === 'disconnect') {
        connected(device, binding);
        forget(device.id);
        return state(device, binding);
      }
      if (['inbox', 'message', 'attachment'].includes(action)) return read(device, binding, input, action);
      throw new RequestError(404, 'Work Mail action not found.');
    },
  };
}
