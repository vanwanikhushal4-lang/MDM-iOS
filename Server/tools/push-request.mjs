import { createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { writePlist } from '../protocol.mjs';

function publicCertificateChain(path) {
  const input = readFileSync(path, 'utf8');
  const certs = input.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (certs.length < 2 || input.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, '').trim()) {
    throw new Error('Provide only the vendor certificate, intermediate certificates, and root in PEM format, in that order.');
  }
  const chain = certs.map(pem => new X509Certificate(pem));
  const root = chain.at(-1);
  if (!root.ca || !root.verify(root.publicKey) || chain.slice(1).some((ca, index) =>
    !ca.ca || !chain[index].checkIssued(ca) || !chain[index].verify(ca.publicKey))) {
    throw new Error('The vendor certificate chain is incomplete or in the wrong order.');
  }
  const now = Date.now();
  if (chain.some(cert => Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now)) {
    throw new Error('The vendor certificate chain has an expired or inactive certificate.');
  }
  return chain;
}

try {
  const [csr, vendorKey, chainPath, output, ...extra] = process.argv.slice(2);
  if (!output || extra.length) {
    throw new Error('Usage: node tools/push-request.mjs mdm.csr vendor-key.pem vendor-chain.pem signed-push-request.plist');
  }
  const chain = publicCertificateChain(chainPath);
  const key = createPrivateKey(readFileSync(vendorKey));
  if (key.asymmetricKeyType !== 'rsa' || !chain[0].checkPrivateKey(key)) {
    throw new Error('The vendor RSA signing key must match the first certificate in the chain.');
  }
  const openssl = process.env.MDM_OPENSSL ?? 'openssl';
  const options = { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 64 * 1024 };
  const csrDER = execFileSync(openssl, ['req', '-in', csr, '-outform', 'DER'], options);
  execFileSync(openssl, ['req', '-inform', 'DER', '-verify', '-noout'], { ...options, stdio: 'pipe', input: csrDER });
  const request = writePlist({
    PushCertRequestCSR: csrDER.toString('base64'),
    PushCertCertificateChain: chain.map(certificate => certificate.toString()).join(''),
    PushCertSignature: sign('sha256', csrDER, key).toString('base64'),
  });
  writeFileSync(output, Buffer.from(request).toString('base64') + '\n', { flag: 'wx', mode: 0o600 });
  console.log('Created the signed request for the Apple Push Certificates Portal.');
} catch (error) {
  console.error(error.status != null ? 'OpenSSL could not verify and convert the CSR.' : error.message);
  process.exitCode = 1;
}
