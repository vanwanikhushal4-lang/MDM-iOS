import { randomBytes, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:https';
import { isIPv4 } from 'node:net';
import { createService } from '../service.mjs';
import { readPlist, writePlist } from '../protocol.mjs';
import { secret } from '../store.mjs';

export function openssl(cwd, ...args) {
  return execFileSync('openssl', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

export async function lab(dir, port = 0, { listenHost = '127.0.0.1', includeServerTrustCA = false, ...options } = {}) {
  if (!isIPv4(listenHost) || listenHost === '0.0.0.0') throw new Error('Use a specific IPv4 address for the test server.');
  openssl(dir, 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=Velox local test CA',
    '-days', '3', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.crt');
  openssl(dir, 'req', '-new', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=localhost',
    '-keyout', 'server.key', '-out', 'server.csr');
  writeFileSync(join(dir, 'server.ext'), `subjectAltName=DNS:localhost,IP:${listenHost}\nextendedKeyUsage=serverAuth,clientAuth\n`);
  openssl(dir, 'x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
    '-set_serial', '3', '-days', '2', '-extfile', 'server.ext', '-out', 'server.crt');
  const ca = readFileSync(join(dir, 'ca.crt'));
  const wakes = [];
  const config = {
    base: '', organization: 'Northstar IT', topic: 'com.apple.mgmt.External.test', adminToken: secret(),
    storageKey: randomBytes(32), dbPath: join(dir, 'mdm.sqlite'), openssl: 'openssl', identityDays: 1,
    caCertPath: join(dir, 'ca.crt'), caKeyPath: join(dir, 'ca.key'),
    profileCertPath: join(dir, 'server.crt'), profileKeyPath: join(dir, 'server.key'),
    tls: { ca, cert: readFileSync(join(dir, 'server.crt')), key: readFileSync(join(dir, 'server.key')) },
    ...(includeServerTrustCA ? { serverTrustCA: new X509Certificate(ca).raw } : {}),
    clientExtensionsPath: fileURLToPath(new URL('../client.ext', import.meta.url)),
    wake: async push => { wakes.push(push); return 200; },
    appArtworkFetch: async () => ({ ok: true, json: async () => ({ results: [] }) }),
    ...options,
  };
  const service = createService(config);
  await new Promise(resolve => service.server.listen(port, listenHost, resolve));
  config.base = 'https://' + (listenHost === '127.0.0.1' ? 'localhost' : listenHost) + ':' + service.server.address().port;

  function api(method, path, input, { auth, p12, passphrase, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const mdm = path.startsWith('/mdm/');
      const binary = Buffer.isBuffer(input);
      const form = input instanceof URLSearchParams;
      const data = binary ? input : form ? input.toString() : input ? (mdm ? writePlist(input) : JSON.stringify(input)) : null;
      const req = request(config.base + path, {
        ca, method, pfx: p12, passphrase,
        headers: {
          ...(auth ? { Authorization: 'Bearer ' + auth } : {}),
          ...(data ? { 'Content-Type': binary ? 'application/pkcs7-signature' : form ? 'application/x-www-form-urlencoded'
            : mdm ? 'application/xml' : 'application/json',
            'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      }, res => {
        const chunks = [];
        res.on('data', part => chunks.push(part));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const type = res.headers['content-type'];
          const result = bytes.length === 0 ? null : type.includes('json') ? JSON.parse(bytes) :
            type.includes('xml') ? readPlist(bytes) : bytes;
          resolve({ status: res.statusCode, data: result, headers: res.headers });
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(data);
    });
  }
  return { ...service, config, wakes, api };
}
