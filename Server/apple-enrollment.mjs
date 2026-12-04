import { createHmac, randomBytes, X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { RequestError, readPlist, requireValue, managedInstall } from './protocol.mjs';

const appleOrigin = 'https://mdmenrollment.apple.com';
const escapeOAuth = value => encodeURIComponent(value).replace(/[!'()*]/g, character =>
  '%' + character.charCodeAt(0).toString(16).toUpperCase());
const exec = promisify(execFile);

export function readADEConfig(env) {
  if (!Object.keys(env).some(name => name.startsWith('MDM_ADE_') && env[name])) return null;
  const {
    MDM_ADE_SERVER_TOKEN: tokenPath, MDM_ADE_ENROLLMENT_KEY: key, MDM_ADE_DEVICE_CA: trustFile,
    MDM_ADE_AGENT_STORE_ID: storeID, MDM_ADE_AGENT_MANIFEST_URL: manifestURL,
  } = env;
  if (!tokenPath || !trustFile || !/^[A-Za-z0-9_-]{43}$/.test(key ?? '')) {
    throw new Error('Set MDM_ADE_SERVER_TOKEN, MDM_ADE_DEVICE_CA and a 32-byte base64url MDM_ADE_ENROLLMENT_KEY.');
  }
  let token;
  try { token = JSON.parse(readFileSync(tokenPath, 'utf8')); }
  catch { throw new Error('Unable to read the Automated Device Enrollment server token as JSON.'); }
  for (const field of ['consumer_key', 'consumer_secret', 'access_token', 'access_secret']) {
    if (typeof token?.[field] !== 'string' || token[field].length === 0 || token[field].length > 2048) {
      throw new Error('The Automated Device Enrollment server token is invalid.');
    }
  }
  if (token.access_token_expiry && !Number.isFinite(Date.parse(token.access_token_expiry))) {
    throw new Error('The Automated Device Enrollment server token expiry is invalid.');
  }
  const trustPath = resolve(trustFile);
  const certificates = readFileSync(trustPath, 'utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certificates?.length || certificates.some(pem => !new X509Certificate(pem).ca)) {
    throw new Error('MDM_ADE_DEVICE_CA must contain PEM certificates for approved Apple device identity CAs.');
  }
  const agent = (storeID || manifestURL) ? {
    ...(storeID ? { storeID: Number(storeID), deviceLicensed: true } : {}),
    ...(manifestURL ? { manifestURL } : {}),
  } : null;
  if (agent) managedInstall(agent);
  return { token, key, trustPath, agent };
}

export function sessionAuthorization(credentials, {
  nonce = randomBytes(24).toString('hex'), timestamp = Math.floor(Date.now() / 1000)
} = {}) {
  const parameters = {
    oauth_consumer_key: credentials.consumer_key, oauth_nonce: nonce, oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp), oauth_token: credentials.access_token, oauth_version: '1.0',
  };
  const pairs = Object.entries(parameters).map(([key, value]) => escapeOAuth(key) + '=' + escapeOAuth(value)).sort();
  const signingInput = ['GET', escapeOAuth(appleOrigin + '/session'), escapeOAuth(pairs.join('&'))].join('&');
  const signingKey = escapeOAuth(credentials.consumer_secret) + '&' + escapeOAuth(credentials.access_secret);
  parameters.oauth_signature = createHmac('sha1', signingKey).update(signingInput).digest('base64');
  return 'OAuth realm="ADM", ' +
    Object.entries(parameters).map(([key, value]) => `${key}="${escapeOAuth(value)}"`).join(', ');
}

export function appleEnrollmentClient(credentials, transport = fetch) {
  let sessionToken;
  let authentication;

  async function call(path, { method = 'POST', headers = {}, payload } = {}) {
    let response;
    try {
      response = await transport(appleOrigin + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(9000),
        headers: {
          'User-Agent': 'VeloxMDM/0.1.0', 'X-Server-Protocol-Version': '10', Accept: 'application/json',
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers,
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    } catch {
      throw new RequestError(502, 'Apple Business could not be reached.');
    }
    return response;
  }

  async function authenticate() {
    if (credentials.access_token_expiry && Date.parse(credentials.access_token_expiry) <= Date.now()) {
      throw new RequestError(503, 'The Apple Business server token has expired.');
    }
    const response = await call('/session', { method: 'GET', headers: { Authorization: sessionAuthorization(credentials) } });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RequestError(502, 'Apple Business rejected the Automated Device Enrollment server token.');
    }
    const result = await decode(response);
    requireValue(validToken(result.auth_session_token), 'Apple returned an invalid enrollment session.', 502);
    sessionToken = result.auth_session_token;
    return sessionToken;
  }

  function getSession() {
    if (sessionToken) return sessionToken;
    authentication ??= authenticate().finally(() => { authentication = null; });
    return authentication;
  }

  return async function request(path, payload, method = 'POST') {
    for (let attempt = 0; attempt < 2; attempt++) {
      const sentToken = await getSession();
      const response = await call(path, { method, payload, headers: { 'X-ADM-Auth-Session': sentToken } });
      if (response.status === 401) {
        await response.body?.cancel();
        if (sessionToken === sentToken) sessionToken = null;
        continue;
      }
      const replacement = response.headers.get('X-ADM-Auth-Session');
      if (sessionToken === sentToken && validToken(replacement)) sessionToken = replacement;
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw new RequestError(429, 'Apple is limiting enrollment requests. Try again later.');
        if (response.status === 400 && path === '/server/devices' && payload?.cursor) {
          throw new RequestError(409, 'This page of Apple devices expired. Refresh the device list.');
        }
        throw new RequestError(response.status === 404 ? 404 : 502, 'Apple Business did not accept the enrollment request.');
      }
      return decode(response);
    }
    throw new RequestError(502, 'Apple Business did not authorize the enrollment session.');
  };
}

function validToken(value) {
  return typeof value === 'string' && /^[!-~]{1,2048}$/.test(value);
}

async function decode(response) {
  try {
    const result = await response.json();
    if (!result || Object.getPrototypeOf(result) !== Object.prototype) throw new Error();
    return result;
  } catch {
    throw new RequestError(502, 'Apple returned an invalid enrollment response.');
  }
}

export async function verifyMachineInfo(cms, { openssl, trustPath, includeSigner = false }) {
  const dir = await mkdtemp(join(tmpdir(), 'velox-machineinfo-'));
  try {
    await writeFile(join(dir, 'device.der'), cms, { mode: 0o600 });
    let verified;
    try {
      ({ stdout: verified } = await exec(openssl, [
        'cms', '-verify', '-binary', '-inform', 'DER', '-in', 'device.der', '-CAfile', trustPath,
        '-no-CApath', '-no-CAstore', '-partial_chain', '-purpose', 'any',
        ...(includeSigner ? ['-signer', 'signer.pem'] : []),
      ], { cwd: dir, encoding: 'buffer', maxBuffer: 64 * 1024, timeout: 4000 }));
    } catch {
      throw new RequestError(403, 'Apple device identity could not be verified.');
    }
    const info = readPlist(verified);
    if (!includeSigner) return info;
    const signers = (await readFile(join(dir, 'signer.pem'), 'utf8'))
      .match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    requireValue(signers?.length === 1, 'Invalid Apple device identity.', 403);
    const cert = new X509Certificate(signers[0]);
    requireValue(!cert.ca, 'Invalid Apple device identity.', 403);
    return { info, signer: cert.fingerprint256 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
