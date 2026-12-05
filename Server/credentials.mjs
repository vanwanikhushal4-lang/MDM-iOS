import { createPrivateKey, X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { connect } from 'node:http2';
import { secret } from './store.mjs';
import { enrollmentProfile } from './protocol.mjs';

const exec = promisify(execFile);

export function validatePair(certBytes, keyBytes, name, minDays = 0) {
  const cert = new X509Certificate(certBytes);
  if (!cert.checkPrivateKey(createPrivateKey(keyBytes)) || Date.parse(cert.validFrom) > Date.now() ||
      Date.parse(cert.validTo) < Date.now() + minDays * 86_400_000) {
    throw new Error(`${name} certificate is invalid, expired or mismatched.`);
  }
  return cert;
}

export async function issueProfile(config, accountEnrollment) {
  const dir = await mkdtemp(join(tmpdir(), 'velox-mdm-'));
  const password = secret();
  try {
    await exec(config.openssl, ['req', '-new', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=Velox MDM Device',
      '-keyout', 'identity.key', '-out', 'identity.csr'], { cwd: dir });
    await exec(config.openssl, ['x509', '-req', '-in', 'identity.csr', '-CA', config.caCertPath,
      '-CAkey', config.caKeyPath, '-set_serial', '0x' + Buffer.from(secret().slice(0, 20)).toString('hex'),
      '-days', String(config.identityDays), '-sha256', '-extfile', config.clientExtensionsPath,
      '-out', 'identity.crt'], { cwd: dir });
    await exec(config.openssl, ['pkcs12', '-export', '-in', 'identity.crt', '-inkey', 'identity.key',
      '-out', 'identity.p12', '-passout', 'env:VELOX_PROFILE_PASSWORD'],
    { cwd: dir, env: { ...process.env, VELOX_PROFILE_PASSWORD: password } });
    const cert = new X509Certificate(await readFile(join(dir, 'identity.crt')));
    const xml = enrollmentProfile({
      organization: config.organization, base: config.base, topic: config.topic,
      identity: await readFile(join(dir, 'identity.p12')), password, accountEnrollment, serverTrustCA: config.serverTrustCA,
    });
    if (!config.profileCertPath) return { fingerprint: cert.fingerprint256, profile: Buffer.from(xml) };
    await writeFile(join(dir, 'profile.xml'), xml, { mode: 0o600 });
    const { stdout } = await exec(config.openssl, [
      'cms', '-sign', '-binary', '-nodetach', '-in', 'profile.xml', '-signer', config.profileCertPath, '-inkey', config.profileKeyPath,
      ...(config.profileChainPath ? ['-certfile', config.profileChainPath] : []), '-outform', 'DER',
    ], { cwd: dir, encoding: 'buffer', maxBuffer: 1_000_000 });
    return { fingerprint: cert.fingerprint256, profile: stdout };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function sendWake(config, push) {
  return sendAPNs('https://api.push.apple.com', { cert: config.apnsCert, key: config.apnsKey }, {
    ':path': '/3/device/' + push.token, 'apns-topic': config.topic,
    'apns-push-type': 'mdm', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
  }, { mdm: push.magic });
}

export function sendWorkFocusWake(credentials, token, bundleID, alerts = false, fleetPolicy = false) {
  return sendAPNs('https://api.sandbox.push.apple.com', credentials, {
    ':path': '/3/device/' + token, 'apns-topic': bundleID,
    'apns-push-type': alerts ? 'alert' : 'background', 'apns-priority': alerts ? '10' : '5',
    'apns-collapse-id': fleetPolicy ? 'mdm-fleet-policy' : 'velox-work-focus',
    'apns-expiration': String(Math.floor(Date.now() / 1000) + 300),
  }, alerts ? {
    aps: { 'mutable-content': 1, alert: fleetPolicy ? { title: 'App policy', body: 'MDM is checking your app policy.' } :
      { title: 'Lockdown Mode', body: 'A Lockdown Mode change was requested.' } },
    velox: 'work-focus-notice',
  } : { aps: { 'content-available': 1 }, velox: 'work-focus' });
}

function sendAPNs(origin, credentials, headers, payload) {
  return new Promise((resolve, reject) => {
    const client = connect(origin, credentials);
    const timer = setTimeout(() => client.destroy(new Error('APNs timed out.')), 10_000);
    client.once('error', reject);
    client.once('close', () => clearTimeout(timer));
    const stream = client.request({ ':method': 'POST', ...headers });
    let status;
    stream.on('response', headers => { status = headers[':status']; });
    stream.on('data', () => {});
    stream.once('end', () => { client.close(); resolve(status); });
    stream.on('error', error => { client.destroy(); reject(error); });
    stream.end(JSON.stringify(payload));
  });
}
