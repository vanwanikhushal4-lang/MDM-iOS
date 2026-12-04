import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sessionAuthorization } from '../apple-enrollment.mjs';
import { readPlist, writePlist } from '../protocol.mjs';
import { lab, openssl } from './lab.mjs';
import { secret } from '../store.mjs';

const credentials = {
  consumer_key: "owner's key", consumer_secret: 's?/', access_token: 'token+value', access_secret: 'a/+',
};

test('ADE signs the Apple session request using OAuth percent encoding', () => {
  const header = sessionAuthorization(credentials, { nonce: 'a1b2c3', timestamp: 1714000000 });
  assert.match(header, /oauth_consumer_key="owner%27s%20key"/);
  assert.match(header, /oauth_signature="oGHY9aCzFZL1bnMW%2BfDRdnQypIg%3D"/);
});

test('ADE enrolls an assigned iPhone and delivers the managed agent through MDM', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'velox-ade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serial = 'TESTPHONE23';
  const tablet = 'TESTIPAD24';
  const udid = '00008110-0000011223344556';
  const profileID = 'A4A1F854788641559B207B8E86EB0311';
  const key = secret();
  const profileBySerial = new Map();
  const records = [
    { serial_number: serial, device_family: 'iPhone', model: 'iPhone 13' },
    { serial_number: tablet, device_family: 'iPad', model: 'iPad Air' },
    { serial_number: 'TESTMAC000', device_family: 'Mac', model: 'Mac' },
  ];
  let defined = 0;
  let authenticated = 0;
  let expectedSession = 'session-1';
  let rejectFirstRequest = true;
  let profileDefinition;
  const view = record => ({
    ...record, profile_uuid: profileBySerial.get(record.serial_number),
    profile_status: profileBySerial.has(record.serial_number) ? 'assigned' : 'empty',
  });

  const transport = async (url, opt) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://mdmenrollment.apple.com');
    const input = opt.body && JSON.parse(opt.body);
    if (target.pathname === '/session') {
      assert.equal(opt.method, 'GET');
      assert.match(opt.headers.Authorization, /^OAuth realm="ADM"/);
      authenticated++;
      expectedSession = 'session-' + authenticated;
      return Response.json({ auth_session_token: expectedSession });
    }
    assert.equal(opt.headers['X-ADM-Auth-Session'], expectedSession);
    if (rejectFirstRequest) {
      rejectFirstRequest = false;
      return new Response(null, { status: 401 });
    }
    if (target.pathname === '/server/devices') {
      assert.equal(input.limit, 100);
      if (!input.cursor) {
        expectedSession = 'rotated';
        return Response.json({ devices: [view(records[0]), view(records[2])], cursor: 'ac81', more_to_follow: true },
          { headers: { 'X-ADM-Auth-Session': expectedSession } });
      }
      assert.equal(input.cursor, 'ac81');
      return Response.json({ devices: [view(records[1])] });
    }
    if (target.pathname === '/devices') {
      return Response.json({ devices: Object.fromEntries(records.filter(record => input.devices.includes(record.serial_number))
        .map(record => [record.serial_number, view(record)])) });
    }
    if (target.pathname === '/profile') {
      defined++;
      profileDefinition = input;
      return Response.json({ profile_uuid: profileID });
    }
    assert.equal(target.pathname, '/profile/devices');
    assert.equal(input.profile_uuid, profileID);
    const [requested] = input.devices;
    if (opt.method === 'POST') profileBySerial.set(requested, profileID);
    else {
      assert.equal(opt.method, 'DELETE');
      profileBySerial.delete(requested);
    }
    return Response.json({ devices: { [requested]: 'SUCCESS' } });
  };

  openssl(dir, 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=Fixture Apple device CA',
    '-days', '3', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'apple-ca.key', '-out', 'apple-ca.crt');
  openssl(dir, 'req', '-new', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=Fixture Apple device',
    '-keyout', 'apple-device.key', '-out', 'apple-device.csr');
  writeFileSync(join(dir, 'signer.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\n');
  openssl(dir, 'x509', '-req', '-in', 'apple-device.csr', '-CA', 'apple-ca.crt', '-CAkey', 'apple-ca.key',
    '-set_serial', '2', '-days', '2', '-extfile', 'signer.ext', '-out', 'apple-device.crt');

  const { api, config, server, store } = await lab(dir, 0, {
    ade: { token: credentials, key, trustPath: join(dir, 'apple-ca.crt'), transport, agent: { storeID: 123456, deviceLicensed: true } }
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
  });
  const admin = { auth: config.adminToken };
  const ade = '/api/admin/ade';
  const setup = '/ade/enroll/' + key;
  const machine = (number = serial, identifier = udid, signer = 'apple-device') => {
    const product = number === tablet ? 'iPad13,1' : 'iPhone14,5';
    writeFileSync(join(dir, 'machine.plist'), writePlist({ SERIAL: number, UDID: identifier, PRODUCT: product, VERSION: '23F77' }));
    return openssl(dir, 'cms', '-sign', '-binary', '-nodetach', '-in', 'machine.plist',
      '-signer', signer + '.crt', '-inkey', signer + '.key', '-outform', 'DER');
  };
  assert.equal((await api('GET', ade)).status, 401);
  assert.deepEqual((await api('GET', ade, null, admin)).data, { enabled: true });
  const first = await api('POST', ade + '/devices', {}, admin);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.devices.map(item => item.serial), [serial]);
  assert.equal(authenticated, 2);
  assert.deepEqual((await api('POST', ade + '/devices', { cursor: first.data.cursor }, admin)).data.devices.map(item => item.serial), [tablet]);
  assert.equal((await api('POST', setup, machine())).status, 403);
  assert.equal((await api('POST', ade + '/assign', { serial: 'UNASSIGNED1' }, admin)).status, 404);
  assert.equal((await api('POST', ade + '/assign', { serial: 'TESTMAC000' }, admin)).status, 409);
  assert.equal((await api('POST', ade + '/assign', { serial, label: 'Field iPhone' }, admin)).data.assigned, true);
  assert.equal((await api('POST', ade + '/assign', { serial: tablet }, admin)).data.assigned, true);
  assert.equal(defined, 1);
  assert.equal(profileDefinition.url, config.base + setup);
  assert.equal(profileDefinition.is_supervised, true);
  assert.equal(profileDefinition.is_mandatory, true);
  assert.equal(profileDefinition.is_mdm_removable, false);
  assert.equal((await api('POST', '/ade/enroll/' + secret(), machine())).status, 404);
  assert.equal((await api('POST', setup, Buffer.from(writePlist({ SERIAL: serial, UDID: udid })))).status, 403);
  assert.equal((await api('POST', setup, machine(serial, udid, 'server'))).status, 403);
  const identity = machine();
  const issued = await api('POST', setup, identity);
  assert.equal(issued.status, 200);
  assert.deepEqual((await api('POST', setup, identity)).data, issued.data);
  assert.equal((await api('POST', setup, machine(serial, '00008110-0077777777777777'))).status, 403);
  profileBySerial.delete(serial);
  assert.equal((await api('POST', setup, identity)).status, 403);
  profileBySerial.set(serial, profileID);

  writeFileSync(join(dir, 'ade-profile.der'), issued.data);
  const profile = readPlist(openssl(dir, 'cms', '-verify', '-binary', '-inform', 'DER',
    '-in', 'ade-profile.der', '-CAfile', 'ca.crt', '-purpose', 'any'));
  const [identityPayload, mdmPayload] = profile.PayloadContent;
  assert.equal(mdmPayload.CheckInURL, config.base + '/mdm/checkin');
  const device = { p12: Buffer.from(identityPayload.PayloadContent), passphrase: identityPayload.Password };
  const tokenUpdate = { MessageType: 'TokenUpdate', UDID: udid, Topic: config.topic, Token: Buffer.from('push'), PushMagic: 'and-magic' };
  assert.equal((await api('PUT', '/mdm/checkin', { ...tokenUpdate, UDID: '00008110-0077777777777777' }, device)).status, 403);
  assert.equal((await api('PUT', '/mdm/checkin', tokenUpdate, device)).status, 200);
  assert.equal((await api('PUT', '/mdm/checkin', tokenUpdate, device)).status, 200);
  assert.equal((await api('POST', setup, identity)).status, 409);

  const rows = await api('POST', ade + '/devices', {}, admin);
  const row = rows.data.devices[0];
  assert.equal(row.enrollment, 'enrolled');
  assert.ok(row.deviceID);
  assert.equal(store.db.prepare('SELECT envelope FROM ade_assignments WHERE serial = ?').get(serial).envelope, null);

  let result = await api('PUT', '/mdm/connect', { Status: 'Idle', UDID: udid }, device);
  for (const type of ['DeviceInformation', 'SecurityInfo', 'ManagedApplicationList', 'ProfileList']) {
    assert.equal(result.data.Command.RequestType, type);
    result = await api('PUT', '/mdm/connect', { Status: 'Acknowledged', UDID: udid, CommandUUID: result.data.CommandUUID }, device);
  }
  assert.equal(result.data.Command.RequestType, 'InstallApplication');
  const managedConfig = result.data.Command.Configuration;
  assert.equal(managedConfig.serverURL, config.base);
  const agentStatus = await api('POST', '/api/agent/checkin', { model: 'iPhone', osVersion: '26.5', appVersion: '0.1.0' }, { auth: managedConfig.agentToken });
  assert.equal(agentStatus.data.enrollment, 'enrolled');
  assert.equal(agentStatus.data.label, 'Field iPhone');
  assert.equal((await api('POST', ade + '/unassign', { serial }, admin)).data.assigned, false);
  assert.equal((await api('GET', '/api/admin/devices/' + row.deviceID, null, admin)).data.enrollment, 'enrolled');

  const tabletInfo = machine(tablet, '00008110-0044444444444444');
  const tabletProfile = await api('POST', setup, tabletInfo);
  assert.equal(tabletProfile.status, 200);
  const tabletRow = store.db.prepare('SELECT device FROM ade_assignments WHERE serial = ?').get(tablet);
  await api('POST', '/api/admin/devices/' + tabletRow.device + '/revoke', { confirm: tabletRow.device }, admin);
  assert.equal((await api('POST', setup, tabletInfo)).status, 403);
  assert.equal((await api('POST', ade + '/unassign', { serial: tablet }, admin)).status, 200);
});
