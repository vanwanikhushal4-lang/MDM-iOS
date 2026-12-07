import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digest, secret } from '../store.mjs';
import { lab } from './lab.mjs';

test('Work Mail binds OAuth, previews protected content, requires a PIN, and revokes a live request', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'velox-work-mail-'));
  const provider = { tenantID: randomUUID(), clientID: randomUUID(), clientSecret: 'test-client-secret' };
  const account = 'pilot@example.com';
  const identity = randomUUID();
  const workMessage = 'WorkMessage+/=';
  const fileID = 'Attachment+/=';
  const accessToken = 'example-graph-token';
  const rotatedAccessToken = 'rotated-graph-token';
  let signedInAccount = account;
  let codeChallenge;
  let tokenCalls = 0;
  let releaseReading;
  let waitForReading;
  const mail = { id: workMessage, subject: 'Protected preview', from: { emailAddress: { name: 'IT', address: 'it@example.com' } },
    receivedDateTime: '2026-01-02T03:04:05Z', hasAttachments: true, isRead: false };
  const file = { '@odata.type': '#microsoft.graph.fileAttachment', id: fileID, name: 'Memo.txt',
    contentType: 'text/plain', size: 4, isInline: false };

  const { api, config, store, server } = await lab(folder, 0, {
    workMail: provider,
    workMailFetch: async (url, options) => {
      assert.equal(options.redirect, 'error');
      const endpoint = new URL(url);
      if (endpoint.hostname === 'login.microsoftonline.com') {
        assert.equal(endpoint.pathname, '/' + provider.tenantID + '/oauth2/v2.0/token');
        assert.equal(options.body.get('client_secret'), provider.clientSecret);
        tokenCalls++;
        if (options.body.get('grant_type') === 'refresh_token') {
          assert.equal(options.body.get('refresh_token'), 'example-refresh-token');
          return Response.json({ access_token: rotatedAccessToken, refresh_token: 'rotated-refresh-token', token_type: 'Bearer', expires_in: 3600 });
        }
        assert.equal(options.body.get('redirect_uri'), config.base + '/work-mail/microsoft/callback');
        assert.equal(options.body.get('grant_type'), 'authorization_code');
        assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), codeChallenge);
        return Response.json({ access_token: accessToken, refresh_token: 'example-refresh-token', token_type: 'Bearer', expires_in: 30 });
      }
      assert.equal(endpoint.origin, 'https://graph.microsoft.com');
      assert.equal(options.headers.Authorization, 'Bearer ' + (endpoint.pathname === '/v1.0/me' ? accessToken : rotatedAccessToken));
      assert.equal(options.headers.Prefer, 'outlook.body-content-type="text"');
      if (endpoint.pathname === '/v1.0/me') return Response.json({ id: identity, userPrincipalName: signedInAccount });
      if (endpoint.pathname === '/v1.0/me/mailFolders/inbox/messages') {
        return Response.json({ value: [mail], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=25' });
      }
      const detail = '/v1.0/me/messages/' + encodeURIComponent(workMessage);
      if (endpoint.pathname === detail) {
        if (waitForReading) {
          waitForReading();
          await new Promise(resolve => { releaseReading = resolve; });
        }
        return Response.json({ ...mail, body: { contentType: 'text', content: 'This is a work message.' } });
      }
      if (endpoint.pathname === detail + '/attachments') return Response.json({ value: [file] });
      const attachment = detail + '/attachments/' + encodeURIComponent(fileID);
      if (endpoint.pathname === attachment) return Response.json(file);
      if (endpoint.pathname === attachment + '/$value') return new Response('memo');
      throw new Error('Unexpected Microsoft endpoint');
    },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const admin = { auth: config.adminToken };
  const initial = await api('POST', '/api/admin/invites', { label: 'Work Mail pilot' }, admin);
  const code = new URL(initial.data.enrollmentURL).searchParams.get('code');
  const enrollment = await api('POST', '/api/agent/enroll', { code });
  const phone = { auth: enrollment.data.token };
  const id = initial.data.id;
  const control = '/api/admin/devices/' + id + '/work-mail';
  const approve = { enabled: true, account, pinRequired: true };
  const agent = (action, data = {}) => api('POST', '/api/agent/work-mail/' + action, data, phone);
  assert.equal((await api('PUT', control, approve)).status, 401);
  assert.equal((await api('PUT', control, approve, admin)).status, 409);
  store.db.prepare("UPDATE devices SET phase = 'enrolled' WHERE id = ?").run(id);
  assert.equal((await agent('start')).status, 403);
  const policy = (await api('PUT', control, approve, admin)).data;
  assert.equal(policy.revision.length, 36);
  assert.equal(policy.connected, false);
  assert.equal(policy.needsConfirmation, true);
  assert.equal((await api('PUT', control, approve, admin)).status, 409);
  assert.equal((await agent('acknowledge', { revision: randomUUID() })).status, 409);
  assert.equal((await api('POST', '/api/agent/work-mail/acknowledge', { revision: policy.revision }, admin)).status, 401);
  const confirmation = (await agent('acknowledge', { revision: policy.revision })).data;
  assert.equal(confirmation.needsConfirmation, false);
  assert.ok(confirmation.confirmedAt);
  const detailPath = '/api/admin/devices/' + id;
  assert.equal((await api('GET', detailPath, undefined, admin)).data.workMail.confirmedAt, confirmation.confirmedAt);

  async function start() {
    const signIn = await agent('start');
    assert.equal(signIn.status, 200);
    const link = new URL(signIn.data.authorizationURL);
    assert.equal(link.origin, 'https://login.microsoftonline.com');
    assert.equal(link.searchParams.get('login_hint'), account);
    assert.match(link.searchParams.get('scope'), /Mail.Read/);
    assert.equal(link.searchParams.get('code_challenge_method'), 'S256');
    codeChallenge = link.searchParams.get('code_challenge');
    const callback = await api('GET', '/work-mail/microsoft/callback?' +
      new URLSearchParams({ state: signIn.data.state, code: 'example-provider-code' }));
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.location, 'velox-work-mail://return?state=' + signIn.data.state);
    assert.equal(callback.headers['cache-control'], 'no-store');
    return { state: signIn.data.state, proof: signIn.data.proof };
  }
  signedInAccount = 'another@example.com';
  assert.equal((await agent('finish', await start())).status, 403);
  signedInAccount = account;
  const proof = await start();
  assert.equal((await agent('finish', { ...proof, proof: secret() })).status, 410);
  assert.equal((await agent('finish', proof)).data.connected, true);
  assert.equal((await agent('finish', proof)).status, 410);
  const stored = store.db.prepare('SELECT * FROM work_mail_connections WHERE device = ?').get(id);
  assert.equal(stored.agent_binding, digest(phone.auth));
  assert.equal(store.unseal(stored.credential), 'example-refresh-token');
  assert.equal(stored.credential.includes('example-refresh-token'), false);
  assert.equal(tokenCalls, 2);
  assert.equal((await agent('inbox')).status, 423);
  const pin = '654321';
  const { key } = (await agent('pin-setup', { pin })).data;
  assert.ok(key);
  assert.equal((await agent('pin-setup', { pin })).status, 409);
  assert.equal((await agent('pin-unlock', { pin: '123456' })).status, 401);
  const unlock = (await agent('pin-unlock', { pin })).data.key;
  assert.equal((await agent('inbox', { key })).status, 423);
  const list = await agent('inbox', { key: unlock });
  assert.equal(list.data.messages[0].subject, mail.subject);
  assert.equal(list.data.nextOffset, 25);
  assert.equal(list.headers['cache-control'], 'no-store');
  assert.equal(tokenCalls, 3);
  assert.equal(store.unseal(store.db.prepare('SELECT credential FROM work_mail_connections WHERE device = ?').get(id).credential),
    'rotated-refresh-token');
  const message = await agent('message', { key: unlock, messageID: workMessage });
  assert.equal(message.data.body, 'This is a work message.');
  assert.equal(message.data.attachments[0].previewable, true);
  const preview = await agent('attachment', { key: unlock, messageID: workMessage, attachmentID: fileID });
  assert.equal(Buffer.from(preview.data.content, 'base64').toString(), 'memo');

  const waiting = new Promise(resolve => { waitForReading = resolve; });
  const late = agent('message', { key: unlock, messageID: workMessage });
  await waiting;
  const revoke = await api('PUT', control, { enabled: false, revision: policy.revision }, admin);
  assert.equal(revoke.status, 200);
  assert.equal(revoke.data.connected, false);
  assert.ok(revoke.data.revokedAt);
  assert.equal(revoke.data.needsConfirmation, true);
  assert.equal(revoke.data.confirmedAt, null);
  releaseReading();
  assert.equal((await late).status, 403);
  assert.equal((await agent('inbox', { key: unlock })).status, 403);
  assert.equal((await agent('status')).data.enabled, false);
  assert.equal(store.db.prepare('SELECT * FROM work_mail_connections WHERE device = ?').get(id), undefined);
  assert.equal((await agent('acknowledge', { revision: policy.revision })).status, 409);
  const cleared = (await agent('acknowledge', { revision: revoke.data.revision })).data;
  assert.equal(cleared.needsConfirmation, false);
  assert.ok(cleared.confirmedAt >= revoke.data.revokedAt);
  assert.equal((await agent('acknowledge', { revision: revoke.data.revision })).data.confirmedAt, cleared.confirmedAt);
  assert.equal((await api('GET', detailPath, undefined, admin)).data.workMail.confirmedAt, cleared.confirmedAt);
  store.db.prepare("UPDATE devices SET phase = 'retired' WHERE id = ?").run(id);
  assert.equal((await agent('acknowledge', { revision: revoke.data.revision })).status, 403);
});
