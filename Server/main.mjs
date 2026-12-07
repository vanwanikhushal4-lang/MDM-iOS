import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createService } from './service.mjs';
import { validatePair } from './credentials.mjs';
import { veloxAppID } from './protocol.mjs';
import { readADEConfig } from './apple-enrollment.mjs';
import { readBYODConfig } from './user-enrollment.mjs';
import { readAppsBooksConfig } from './app-licenses.mjs';
import { readWorkMailConfig } from './work-mail.mjs';

process.umask(0o077);

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} before starting the service.`);
  return value;
}

function file(name) { return readFileSync(required(name)); }

const baseURL = new URL(required('MDM_BASE_URL'));
if (baseURL.protocol !== 'https:' || baseURL.pathname !== '/' || baseURL.search || baseURL.hash ||
    baseURL.username || baseURL.password) throw new Error('MDM_BASE_URL must be an HTTPS origin.');
const mode = process.env.VELOX_SERVICE_MODE ?? 'mdm';
if (mode !== 'mdm' && mode !== 'agent-only') throw new Error('Use mdm or agent-only for VELOX_SERVICE_MODE.');
const agentOnly = mode === 'agent-only';
const adminToken = required('MDM_ADMIN_TOKEN');
if (!/^[a-zA-Z0-9_-]{43,128}$/.test(adminToken)) throw new Error('MDM_ADMIN_TOKEN must be a random base64url token.');
const storageKey = Buffer.from(required('MDM_STORAGE_KEY'), 'base64url');
if (storageKey.length !== 32) throw new Error('MDM_STORAGE_KEY must encode 32 random bytes.');
const dbPath = resolve(process.env.MDM_DB_PATH ?? (agentOnly ? 'var/agent-only.sqlite' : 'var/mdm.sqlite'));
const tls = { cert: file('MDM_TLS_CERT'), key: file('MDM_TLS_KEY') };
const tlsCertificate = validatePair(tls.cert, tls.key, 'TLS server');
const host = baseURL.hostname.replace(/^\[|\]$/g, '');
if (!tlsCertificate.checkHost(host) && !tlsCertificate.checkIP(host)) throw new Error('TLS certificate must match MDM_BASE_URL.');
const config = { organization: required('MDM_ORGANIZATION'), base: baseURL.origin, dbPath, adminToken, storageKey, tls, agentOnly };
config.workFocusDemo = process.env.VELOX_WORK_FOCUS_DEMO === '1';
if (config.workFocusDemo && (process.env.VELOX_WORK_FOCUS_APNS_CERT || process.env.VELOX_WORK_FOCUS_APNS_KEY)) {
  const cert = file('VELOX_WORK_FOCUS_APNS_CERT');
  const key = file('VELOX_WORK_FOCUS_APNS_KEY');
  const identity = validatePair(cert, key, 'Lockdown Mode app APNs');
  if (!identity.subject.split('\n').includes('UID=' + veloxAppID)) throw new Error('Use an APNs app certificate for ' + veloxAppID + '.');
  config.workFocusAPNs = { cert, key };
}
config.appStoreCountry = (process.env.MDM_APP_STORE_COUNTRY || 'US').toLowerCase();
if (!/^[a-z]{2}$/.test(config.appStoreCountry)) throw new Error('MDM_APP_STORE_COUNTRY must be a two-letter storefront code.');
if (!agentOnly) {
  const mail = readWorkMailConfig(process.env);
  if (mail) {
    const clientSecret = readFileSync(mail.secretFile, 'utf8').trim();
    if (!clientSecret) throw new Error('The Work Mail client secret file is empty.');
    config.workMail = { tenantID: mail.tenantID, clientID: mail.clientID, clientSecret };
  }
  const topic = required('MDM_APNS_TOPIC');
  if (!/^com\.apple\.mgmt\.External\.[A-Za-z0-9-]+$/.test(topic)) throw new Error('Provide the APNs MDM certificate topic.');
  const identityDays = Number(process.env.MDM_IDENTITY_DAYS ?? 365);
  if (!Number.isInteger(identityDays) || identityDays < 1 || identityDays > 730) throw new Error('MDM_IDENTITY_DAYS must be between 1 and 730.');
  const caCertPath = resolve(required('MDM_CA_CERT'));
  const caKeyPath = resolve(required('MDM_CA_KEY'));
  tls.ca = readFileSync(caCertPath);
  const identityCA = validatePair(tls.ca, readFileSync(caKeyPath), 'Device identity CA', identityDays);
  if (!identityCA.ca) throw new Error('MDM_CA_CERT must be a certificate authority.');
  const serverTrustCA = process.env.MDM_TLS_TRUST_CA ? new X509Certificate(file('MDM_TLS_TRUST_CA')) : null;
  if (serverTrustCA && (!serverTrustCA.ca || !serverTrustCA.verify(serverTrustCA.publicKey) ||
      serverTrustCA.validFromDate > new Date() || serverTrustCA.validToDate <= new Date())) {
    throw new Error('MDM_TLS_TRUST_CA must be a valid, self-signed HTTPS root certificate.');
  }
  const profileCertPath = resolve(required('MDM_PROFILE_CERT'));
  const profileKeyPath = resolve(required('MDM_PROFILE_KEY'));
  validatePair(readFileSync(profileCertPath), readFileSync(profileKeyPath), 'Profile signing');
  const apnsCert = file('MDM_APNS_CERT');
  const apnsKey = file('MDM_APNS_KEY');
  const apns = validatePair(apnsCert, apnsKey, 'APNs MDM');
  if (!apns.subject.split('\n').includes('UID=' + topic)) throw new Error('MDM_APNS_TOPIC must match the certificate UID.');
  if (apns.fingerprint256 === tlsCertificate.fingerprint256) throw new Error('Use the MDM push certificate for APNs.');
  Object.assign(config, {
    topic, apnsCert, apnsKey, caCertPath, caKeyPath, profileCertPath, profileKeyPath, identityDays,
    serverTrustCA: serverTrustCA?.raw,
    ade: readADEConfig(process.env),
    byod: readBYODConfig(process.env),
    appsBooks: readAppsBooksConfig(process.env),
    profileChainPath: process.env.MDM_PROFILE_CHAIN ? resolve(process.env.MDM_PROFILE_CHAIN) : null,
    openssl: process.env.MDM_OPENSSL ?? 'openssl',
    clientExtensionsPath: fileURLToPath(new URL('./client.ext', import.meta.url)),
  });
}
const port = Number(process.env.MDM_PORT ?? 8443);
const bind = process.env.MDM_BIND ?? '0.0.0.0';
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('MDM_PORT must be between 0 and 65535.');

if (process.argv.includes('--check-config')) {
  console.log(`Validated the ${mode} configuration and certificate/key pairs.`);
} else {
  mkdirSync(dirname(dbPath), { mode: 0o700, recursive: true });
  const { server } = createService(config);
  chmodSync(dbPath, 0o600);
  server.listen(port, bind, () => console.log(`Velox MDM listening on ${bind}:${port}`));
}
