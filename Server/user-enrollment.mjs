import { readFileSync } from 'node:fs';
import { randomUUID, X509Certificate } from 'node:crypto';
import { resolve } from 'node:path';
import { verifyMachineInfo } from './apple-enrollment.mjs';
import { issueProfile } from './credentials.mjs';
import { RequestError, requireValue, string, userInventoryCommand } from './protocol.mjs';
import { digest, secret } from './store.mjs';

const enrollmentWindow = 15 * 60_000;
const invitationWindow = 60 * 60_000;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const accountPattern = /^[a-z0-9][a-z0-9._+%-]{0,127}@([^@]{1,253})$/i;
const htmlEscape = value => value.replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export function readBYODConfig(env) {
  if (!Object.keys(env).some(name => name.startsWith('MDM_BYOD_') && env[name])) return null;
  const domains = (env.MDM_BYOD_DOMAINS ?? '').toLowerCase().split(',').map(value => value.trim());
  if (domains.some(domain => !domainPattern.test(domain))) throw new Error('Set MDM_BYOD_DOMAINS to a list of Managed Apple Account domains.');
  const trustFile = env.MDM_BYOD_DEVICE_CA;
  if (!trustFile) throw new Error('Set MDM_BYOD_DEVICE_CA to the PEM bundle for Apple device identity verification.');
  const trustPath = resolve(trustFile);
  const roots = readFileSync(trustPath, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!roots?.length || roots.some(pem => !new X509Certificate(pem).ca)) {
    throw new Error('MDM_BYOD_DEVICE_CA must contain approved Apple device identity CAs.');
  }
  const storeID = env.MDM_BYOD_AGENT_STORE_ID ? Number(env.MDM_BYOD_AGENT_STORE_ID) : null;
  if (storeID !== null && (!Number.isSafeInteger(storeID) || storeID <= 0)) {
    throw new Error('MDM_BYOD_AGENT_STORE_ID must be a valid App Store ID.');
  }
  return { domains, trustPath, storeID };
}

export function userEnrollment(config, store) {
  if (!config.byod) return null;
  const { db } = store;
  const { domains, trustPath, storeID } = config.byod;
  const lookup = db.prepare('SELECT * FROM user_enrollments WHERE device = ?');
  const issuing = new Set();
  let verifications = 0;

  function accountName(input) {
    const account = typeof input === 'string' ? input.trim().toLowerCase() : '';
    const domain = account.match(accountPattern)?.[1];
    requireValue(domain && domains.includes(domain), 'Enter a Managed Apple Account from an approved domain.');
    return account;
  }

  function discover(parameters) {
    let account;
    try { account = accountName(parameters.get('user-identifier')); }
    catch {
      throw new RequestError(404, 'This domain does not offer User Enrollment.');
    }
    requireValue(['iPhone', 'iPad'].includes(parameters.get('model-family')), 'Use an iPhone or iPad for User Enrollment.', 404);
    const pending = db.prepare(`SELECT u.mode FROM user_enrollments u JOIN devices d ON d.id = u.device
      WHERE u.account = ? AND d.phase = 'pending'
        AND ((u.code IS NOT NULL AND u.code_until >= ?) OR (u.pending_until >= ? AND (u.token IS NOT NULL OR u.pending_token IS NOT NULL)))
      ORDER BY d.rowid DESC LIMIT 1`).get(account, Date.now(), Date.now());
    const method = pending?.mode === 'ADDE' ? 'adde' : 'byod';
    return { Servers: [{ BaseURL: config.base + '/enroll/' + method, Version: 'mdm-' + method }] };
  }

  function invitation(input) {
    const account = accountName(input.account);
    const mode = input.mode ?? 'BYOD';
    requireValue(mode === 'BYOD' || mode === 'ADDE', 'Choose a company or personal device.');
    const label = string(input.label || account.split('@')[0].slice(0, 100), 'device label', 100);
    const id = randomUUID();
    const code = secret();
    const expires = Date.now() + invitationWindow;
    store.atomic(() => {
      db.prepare('INSERT INTO devices(id, label, invite_until) VALUES (?, ?, ?)').run(id, label, expires);
      db.prepare('INSERT INTO user_enrollments(device, account, code, code_until, mode) VALUES (?, ?, ?, ?, ?)')
        .run(id, account, digest(code), expires, mode);
    });
    return { id, account, code, mode, expiresInSeconds: invitationWindow / 1000 };
  }

  function challenge(signer, device, mode) {
    const time = Date.now();
    db.prepare('DELETE FROM user_enrollment_challenges WHERE expires <= ?').run(time);
    requireValue(db.prepare('SELECT COUNT(*) AS count FROM user_enrollment_challenges').get().count < 4000,
      'Enrollment sign-in is busy. Try again shortly.', 503);
    const id = secret();
    db.prepare('INSERT INTO user_enrollment_challenges(id, signer, device, expires, mode) VALUES (?, ?, ?, ?, ?)')
      .run(digest(id), signer, device, time + enrollmentWindow, mode);
    return `Bearer method="apple-as-web", url="${config.base}/enroll/byod/auth/${id}"`;
  }

  function challengeRow(id) {
    const row = db.prepare('SELECT * FROM user_enrollment_challenges WHERE id = ? AND expires >= ?')
      .get(digest(id), Date.now());
    requireValue(row, 'This sign-in has expired. Start again in Settings.', 410);
    return row;
  }

  function signInPage(id, identifier) {
    const row = challengeRow(id);
    const account = accountName(identifier ?? (row.device && lookup.get(row.device)?.account));
    if (row.device) requireValue(account === lookup.get(row.device)?.account, 'Invalid account.', 403);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Velox MDM enrollment</title>
<style>
:root{color-scheme:light dark}body{font:16px system-ui;margin:0;padding:32px 20px}
main{max-width:420px;margin:auto}p{line-height:1.5}h1{font-size:1.6rem;margin:8px 0}label,input,button{display:block;width:100%;box-sizing:border-box}
input,button{font:inherit;padding:12px;border:1px solid gray;border-radius:9px;margin-top:8px}
button{background:#167052;color:white;border-color:transparent;margin-top:18px;cursor:pointer}
@media(prefers-reduced-motion:no-preference){main{animation:enter .28s ease-out both}button{transition:transform .16s ease}button:active{transform:scale(.98)}
@keyframes enter{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}}
</style></head><body><main><p>${htmlEscape(config.organization)}</p><h1>Verify your work account</h1>
<p>Enter the one-time enrollment code from your IT team. Apple will ask you to sign in to your Managed Apple Account in Settings.</p>
<form method="post" action="/enroll/byod/auth/${id}">
<input type="hidden" name="account" value="${htmlEscape(account)}">
<label for="code">Enrollment code for ${htmlEscape(account)}</label>
<input id="code" name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" required minlength="43" maxlength="43">
<button type="submit">Continue to Settings</button></form></main></body></html>`;
  }

  function verifyCode(challengeID, form) {
    const account = accountName(form.get('account'));
    const code = (form.get('code') ?? '').trim();
    requireValue(secretPattern.test(code), 'This enrollment code is invalid or has expired.', 403);
    const token = secret();
    const tokenHash = digest(token);
    store.atomic(() => {
      const prompt = challengeRow(challengeID);
      const row = db.prepare(`SELECT u.*, d.phase FROM user_enrollments u JOIN devices d ON d.id = u.device
        WHERE u.code = ? AND u.code_until >= ? AND u.account = ? AND u.mode = ?`).get(digest(code), Date.now(), account, prompt.mode);
      requireValue(row && (prompt.device ? row.device === prompt.device && row.phase === 'enrolled' : row.phase === 'pending'),
        'This enrollment code is invalid or has expired.', 403);
      if (prompt.device) {
        db.prepare('UPDATE user_enrollments SET code = NULL, token = ?, token_until = NULL WHERE device = ?')
          .run(tokenHash, row.device);
      } else {
        db.prepare(`UPDATE user_enrollments SET code = NULL, pending_token = ?, pending_until = ?, signer = ?,
          profile = NULL WHERE device = ?`).run(tokenHash, Date.now() + enrollmentWindow, prompt.signer, row.device);
        db.prepare('UPDATE devices SET fingerprint = NULL, download_until = NULL WHERE id = ?').run(row.device);
      }
      db.prepare('DELETE FROM user_enrollment_challenges WHERE id = ?').run(digest(challengeID));
    });
    return 'apple-remotemanagement-user-login://authentication-results?access-token=' + token;
  }

  async function enroll(cms, token, mode) {
    requireValue(verifications < 4, 'Enrollment is busy. Try again shortly.', 503);
    verifications++;
    try {
      const { info, signer } = await verifyMachineInfo(cms, { openssl: config.openssl, trustPath, includeSigner: true });
      const build = typeof info.VERSION === 'string' && /^(\d{2})[A-Z]\d{1,8}[a-z]?$/.exec(info.VERSION);
      requireValue(typeof info.PRODUCT === 'string' && /^(?:iPhone|iPad)\d+,\d+$/.test(info.PRODUCT) &&
        build, 'Invalid Apple device information.');
      requireValue(Number(build[1]) >= 22, 'Work enrollment requires iOS or iPadOS 18 or later.', 409);
      if (!token) return { authenticate: challenge(signer, null, mode) };
      const row = db.prepare(`SELECT u.*,d.phase FROM user_enrollments u JOIN devices d ON u.device = d.id
        WHERE (u.pending_token = ? OR u.token = ?) AND u.signer = ? AND u.mode = ? AND u.pending_until >= ? AND d.phase = 'pending'`)
        .get(digest(token), digest(token), signer, mode, Date.now());
      requireValue(row, 'This enrollment authorization is invalid or has expired.', 403);
      if (row.profile) return { profile: Buffer.from(store.unseal(row.profile), 'base64') };
      requireValue(!issuing.has(row.device), 'The enrollment profile is being generated. Try again shortly.', 409);
      issuing.add(row.device);
      try {
        const signed = await issueProfile(config, { account: row.account, mode, storeID });
        store.atomic(() => {
          const changed = db.prepare(`UPDATE user_enrollments SET token = pending_token, token_until = pending_until,
            pending_token = NULL, profile = ? WHERE device = ? AND pending_token = ? AND pending_until >= ?`)
            .run(store.seal(signed.profile.toString('base64')), row.device, row.pending_token, Date.now());
          requireValue(changed.changes === 1, 'This enrollment authorization is no longer active.', 403);
          db.prepare("UPDATE devices SET fingerprint = ?, download_until = ? WHERE id = ? AND phase = 'pending'")
            .run(signed.fingerprint, row.pending_until, row.device);
        });
        return { profile: signed.profile };
      } finally {
        issuing.delete(row.device);
      }
    } finally {
      verifications--;
    }
  }

  function authenticate(row, token, phase) {
    if (row.token && token && row.token === digest(token) && (!row.token_until || row.token_until >= Date.now())) return null;
    requireValue(phase === 'enrolled', 'This enrollment authorization is invalid or has expired.', 403);
    return challenge(null, row.device, row.mode);
  }

  function didEnroll(id) {
    if (lookup.get(id)?.mode === 'ADDE') {
      const sharing = { managedToPersonal: false, personalToManaged: true, managedPasteboard: true, treatAirDropAsPersonal: true };
      store.queueWorkData(id, sharing, config.organization);
    }
    const changed = db.prepare(`UPDATE user_enrollments SET token_until = NULL, profile = NULL, signer = NULL
      WHERE device = ?`).run(id);
    if (changed.changes && storeID) store.queueAgentInstall(id, { storeID, userLicensed: true }, config.base);
  }

  function reauthorize(device) {
    const row = lookup.get(device.id);
    requireValue(row && device.phase === 'enrolled', 'An active User Enrollment is required.', 409);
    const code = secret();
    const expires = Date.now() + invitationWindow;
    store.atomic(() => {
      db.prepare('UPDATE user_enrollments SET code = ?, code_until = ?, token = NULL WHERE device = ?')
        .run(digest(code), expires, device.id);
      store.queue(device.id, 'inventory', userInventoryCommand);
    });
    return { id: device.id, account: row.account, code, mode: row.mode, expiresInSeconds: invitationWindow / 1000 };
  }

  function prune() {
    const time = Date.now();
    db.prepare('DELETE FROM user_enrollment_challenges WHERE expires <= ?').run(time);
    db.prepare(`UPDATE user_enrollments SET pending_token = NULL, profile = NULL, signer = NULL
      WHERE pending_until <= ? AND (pending_token IS NOT NULL OR profile IS NOT NULL)`).run(time);
  }

  return { discover, invitation, signInPage, verifyCode, enroll, authenticate, didEnroll, reauthorize, prune };
}
