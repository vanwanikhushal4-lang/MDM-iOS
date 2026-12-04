import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readPlist } from '../protocol.mjs';
import { lab, openssl } from './lab.mjs';

test('Device Enrollment verifies an Apps and Books assignment before delivering installation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'velox-app-licenses-'));
  const serial = 'TEST123456';
  const storeID = 408709785;
  const token = 'fake-location-token-for-testing-only';
  const eventId = '1905643d-1afb-4c2d-ad74-1b268e92c880';
  const calls = [];
  let assigned = false;
  let eventStatus = 'PENDING';
  let rejectToken = false;
  const { config, api, server, store, pumpAppLicenses } = await lab(dir, 0, { appsBooks: {
    token,
    async transport(url, options) {
      assert.equal(url.origin, 'https://vpp.itunes.apple.com');
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      assert.equal(options.redirect, 'error');
      calls.push(url.pathname);
      if (rejectToken) return new Response(null, { status: 401 });
      if (url.pathname.endsWith('/assignments')) {
        const adamId = url.searchParams.get('adamId');
        assert.ok(/^\d+$/.test(adamId));
        assert.equal(url.searchParams.get('serialNumber'), serial);
        return Response.json({ assignments: assigned ? [{ adamId, serialNumber: serial }] : [] });
      }
      if (url.pathname.endsWith('/associate')) {
        assert.equal(options.method, 'POST');
        assert.deepEqual(JSON.parse(options.body), { assets: [{ adamId: String(storeID) }], serialNumbers: [serial] });
        return Response.json({ eventId });
      }
      assert.equal(url.pathname, '/mdm/v2/status');
      assert.equal(url.searchParams.get('eventId'), eventId);
      return Response.json({ eventStatus, eventType: 'ASSOCIATE', numRequested: 1,
        numCompleted: Number(eventStatus === 'COMPLETE') });
    },
  } });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const admin = { auth: config.adminToken };
  const { data: invite } = await api('POST', '/api/admin/invites', { label: 'Licensed iPhone' }, admin);
  const url = new URL(invite.enrollmentURL);
  const profile = await api('POST', '/enroll/profile', new URLSearchParams(url.search), { headers: { Origin: config.base } });
  assert.equal(profile.status, 200);
  writeFileSync(join(dir, 'signed.profile'), profile.data);
  const [identity] = readPlist(openssl(dir, 'cms', '-verify', '-inform', 'DER', '-in', 'signed.profile', '-noverify')).PayloadContent;
  const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
  const UDID = '00000000-1111111111111111';
  const checkIn = (MessageType, fields) => api('PUT', '/mdm/checkin', { MessageType, UDID, Topic: config.topic, ...fields }, peer);
  assert.equal((await checkIn('Authenticate')).status, 200);
  assert.equal((await checkIn('TokenUpdate', { Token: Buffer.alloc(32, 9), PushMagic: 'license-test' })).status, 200);
  const connect = fields => api('PUT', '/mdm/connect', { UDID, ...fields }, peer);
  const idle = () => connect({ Status: 'Idle' });
  const acknowledge = (command, fields = {}) => connect({ Status: 'Acknowledged', CommandUUID: command.CommandUUID, ...fields });
  const device = '/api/admin/devices/' + invite.id;
  const request = (id, options = admin) => api('POST', device + '/commands', { action: 'installLicensedApp', storeID: id }, options);
  assert.equal((await request(storeID, {})).status, 401);
  assert.equal((await request(storeID)).status, 409);
  let item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeviceInformation');
  item = (await acknowledge(item, { QueryResponses: { SerialNumber: serial, ModelName: 'iPhone 13', OSVersion: '18.5' } })).data;
  for (const expected of ['SecurityInfo', 'ManagedApplicationList', 'ProfileList']) {
    assert.equal(item.Command.RequestType, expected);
    item = (await acknowledge(item)).data;
  }
  assert.equal(item, null);
  assert.equal((await request('invalid')).status, 400);
  const install = await request(storeID);
  assert.equal(install.status, 202);
  const id = install.data.commandID;
  assert.equal((await request(storeID)).data.commandID, id);
  const history = async commandID => (await api('GET', device, null, admin)).data.commands.find(command => command.id === commandID);
  assert.equal((await history(id)).state, 'licensing');
  assert.equal((await idle()).data, null);
  await Promise.all([pumpAppLicenses(), pumpAppLicenses()]);
  assert.deepEqual(calls, ['/mdm/v2/assignments', '/mdm/v2/assets/associate']);
  assert.equal((await history(id)).response.license.state, 'requested');
  const due = commandID => store.db.prepare('UPDATE commands SET retry_after = 0 WHERE id = ?').run(commandID);
  due(id);
  await pumpAppLicenses();
  assert.equal((await history(id)).state, 'licensing');
  assert.equal((await idle()).data, null);
  eventStatus = 'COMPLETE';
  due(id);
  await pumpAppLicenses();
  item = (await idle()).data;
  assert.equal(item.CommandUUID, id);
  assert.deepEqual(item.Command, { RequestType: 'InstallApplication', iTunesStoreID: storeID,
    Options: { PurchaseMethod: 1 }, InstallAsManaged: true, ManagementFlags: 5 });
  await connect({ Status: 'NotNow', CommandUUID: id });
  assert.equal((await history(id)).response.license.state, 'assigned');
  due(id);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, id);
  item = (await acknowledge(item)).data;
  assert.equal(item.Command.RequestType, 'ManagedApplicationList');
  await acknowledge(item, { ManagedApplicationList: {} });
  assert.equal((await history(id)).state, 'acknowledged');
  assert.ok(Date.parse((await history(id)).response.license.observed));
  assigned = true;
  const reinstall = (await request(storeID)).data.commandID;
  calls.length = 0;
  await pumpAppLicenses();
  assert.deepEqual(calls, ['/mdm/v2/assignments']);
  assert.equal((await history(reinstall)).state, 'queued');
  item = (await idle()).data;
  item = (await acknowledge(item)).data;
  await acknowledge(item, { ManagedApplicationList: {} });
  rejectToken = true;
  const rejected = (await request(storeID + 1)).data.commandID;
  await pumpAppLicenses();
  assert.equal((await history(rejected)).state, 'error');
  assert.match((await history(rejected)).response.license.error, /location token/);
  assert.equal((await idle()).data, null);

  const canceled = (await request(storeID + 2)).data.commandID;
  assert.equal((await api('POST', device + '/revoke', { confirm: invite.id }, admin)).status, 200);
  calls.length = 0;
  await pumpAppLicenses();
  assert.deepEqual(calls, []);
  assert.equal((await history(canceled)).state, 'canceled');
});
