import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readPlist } from '../protocol.mjs';
import { digest, secret } from '../store.mjs';
import { lab, openssl } from './lab.mjs';

test('Safari enrollment issues one signed profile and enrolls without an agent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'velox-safari-enrollment-'));
  const directBundle = 'com.example.calendar';
  const lookupBundle = 'com.example.reader';
  const notesIcon = 'https://is1-ssl.mzstatic.com/image/thumb/notes/100x100.png';
  const readerIcon = 'https://is1-ssl.mzstatic.com/image/thumb/reader/100x100.png';
  const iconBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a30kAAAAASUVORK5CYII=', 'base64');
  const iconDownloads = [];
  const { config, api, server, store, pump, wakes } = await lab(dir, 0, { includeServerTrustCA: true,
    appArtworkFetch: async (url, options) => {
      if ([notesIcon, readerIcon].includes(String(url))) {
        assert.equal(options.redirect, 'error');
        iconDownloads.push(String(url));
        return new Response(iconBytes, { headers: { 'Content-Type': 'image/png' } });
      }
      return Response.json({ results: [
        { bundleId: directBundle, trackId: 2468, trackName: 'Console Notes', artworkUrl100: notesIcon },
        { bundleId: lookupBundle, trackId: 1357, trackName: 'Console Reader', artworkUrl100: readerIcon },
      ] });
    },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = { auth: config.adminToken };
  const invite = await api('POST', '/api/admin/invites', { label: 'Safari pilot' }, admin);
  assert.equal(invite.status, 201);
  const url = new URL(invite.data.enrollmentURL);
  const path = url.pathname + url.search;
  const form = new URLSearchParams(url.search);
  const page = await api('GET', path);
  assert.equal(page.status, 200);
  assert.match(page.data.toString(), /Download enrollment profile/);
  assert.match(page.headers['content-security-policy'], /form-action 'self'/);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['cache-control'], /no-store/);
  assert.equal((await api('GET', path)).status, 200);
  const download = headers => api('POST', '/enroll/profile', form, { headers });
  assert.equal((await download({ Origin: 'https://other.example', 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const downloads = await Promise.all([
    download({ Origin: config.base, 'Sec-Fetch-Site': 'same-origin' }),
    download({ Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }),
  ]);
  assert.deepEqual(downloads.map(response => response.status).sort(), [200, 410]);
  const profile = downloads.find(response => response.status === 200);
  assert.equal(profile.headers['content-type'], 'application/x-apple-aspen-config');
  assert.equal((await api('GET', path)).status, 410);
  assert.equal((await api('POST', '/api/agent/enroll', { code: form.get('code') })).status, 410);
  writeFileSync(join(dir, 'signed.profile'), profile.data);
  const xml = openssl(dir, 'cms', '-verify', '-inform', 'DER', '-in', 'signed.profile', '-CAfile', 'ca.crt', '-purpose', 'any');
  const [identity, trust, mdm] = readPlist(xml).PayloadContent;
  assert.equal(trust.PayloadType, 'com.apple.security.root');
  assert.deepEqual(Buffer.from(trust.PayloadContent), config.serverTrustCA);
  assert.equal(mdm.IdentityCertificateUUID, identity.PayloadUUID);
  assert.deepEqual(mdm.CheckInURLPinningCertificateUUIDs, [trust.PayloadUUID]);
  assert.deepEqual(mdm.ServerURLPinningCertificateUUIDs, [trust.PayloadUUID]);
  assert.equal(mdm.Topic, config.topic);
  const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
  const UDID = '00000000-1111111111111111';
  const checkIn = (MessageType, fields) => api('PUT', '/mdm/checkin', { MessageType, Topic: config.topic, UDID, ...fields }, peer);
  assert.equal((await checkIn('Authenticate')).status, 200);
  assert.equal((await checkIn('TokenUpdate', { Token: Buffer.alloc(32, 7), PushMagic: 'safari-pilot' })).status, 200);
  const { data: device } = await api('GET', '/api/admin/devices/' + invite.data.id, null, admin);
  assert.equal(device.enrollment, 'enrolled');
  assert.equal(device.lastAgent, null);
  assert.equal(store.db.prepare('SELECT agent FROM devices WHERE id = ?').get(invite.data.id).agent, null);

  const pathForDevice = '/api/admin/devices/' + invite.data.id;
  const command = input => api('POST', pathForDevice + '/commands', input, admin);
  const idle = () => api('PUT', '/mdm/connect', { UDID, Status: 'Idle' }, peer);
  const ack = (item, fields) => api('PUT', '/mdm/connect', {
    UDID, Status: 'Acknowledged', CommandUUID: item.CommandUUID, ...fields,
  }, peer);
  const bundleID = 'com.example.work-notes';
  const adopt = { action: 'manageApp', bundleID };
  const update = { action: 'updateApp', bundleID };
  assert.equal((await command(adopt)).status, 409);
  let item = (await idle()).data;
  item = (await ack(item, { QueryResponses: { ModelName: 'iPhone', OSVersion: '27.0', IsSupervised: false } })).data;
  for (const expected of ['SecurityInfo', 'ManagedApplicationList', 'ProfileList']) {
    assert.equal(item.Command.RequestType, expected);
    item = (await ack(item)).data;
  }
  assert.equal(item, null);
  assert.equal((await command({ action: 'installedApps' })).status, 202);
  item = (await idle()).data;
  await ack(item, { InstalledApplicationList: [
    { Identifier: bundleID, Name: 'Work Notes', AppStoreVendable: true },
    { Identifier: 'com.example.sample-clip', Name: 'App Clip', AppStoreVendable: true, IsAppClip: true },
    { Identifier: 'com.example.downloading', Name: 'Downloading', AppStoreVendable: true, Installing: true },
  ] });
  for (const unavailable of ['com.example.sample-clip', 'com.example.downloading']) {
    assert.equal((await command({ ...adopt, bundleID: unavailable })).status, 409);
  }
  assert.equal((await command(update)).status, 409);
  const conversion = await command(adopt);
  assert.equal(conversion.status, 202);
  assert.equal((await command(adopt)).data.commandID, conversion.data.commandID);
  await pump();
  item = (await idle()).data;
  assert.equal(item.CommandUUID, conversion.data.commandID);
  assert.deepEqual(item.Command, { RequestType: 'InstallApplication', Identifier: bundleID, InstallAsManaged: true, ChangeManagementState: 'Managed' });
  item = (await ack(item, { Identifier: bundleID, State: 'PromptingForManagement' })).data;
  assert.equal(item.Command.RequestType, 'ManagedApplicationList');
  await ack(item, { ManagedApplicationList: { [bundleID]: { Status: 'PromptingForManagement' } } });
  const awaiting = (await api('GET', pathForDevice, null, admin)).data;
  assert.equal(awaiting.apps[bundleID].Status, 'PromptingForManagement');
  assert.equal(awaiting.commands.find(entry => entry.id === conversion.data.commandID).response.app.state, 'PromptingForManagement');
  assert.ok(awaiting.managedAppsReportedAt);
  const deferred = awaiting.commands.find(entry => entry.action === 'apps' && entry.state === 'deferred');
  const nextCheck = store.nextAppStatusCheck(invite.data.id);
  assert.ok(nextCheck > Date.now() && nextCheck <= Date.now() + 15_000);
  assert.ok(store.details(invite.data.id).push_after <= nextCheck);
  assert.equal((await command(adopt)).status, 409);
  assert.equal((await command(update)).status, 409);
  const refresh = await command({ action: 'apps' });
  assert.equal(refresh.status, 202);
  assert.equal(refresh.data.commandID, deferred.id);
  assert.equal((await command({ action: 'apps' })).data.commandID, refresh.data.commandID);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, refresh.data.commandID);
  await ack(item, { ManagedApplicationList: { [bundleID]: { Status: 'PromptingForManagement' } } });
  const pendingCheck = store.db.prepare("SELECT id FROM commands WHERE device = ? AND action = 'apps' AND state = 'deferred'")
    .get(invite.data.id);
  store.db.prepare('UPDATE commands SET retry_after = ? WHERE id = ?').run(Date.now(), pendingCheck.id);
  store.db.prepare('UPDATE devices SET push_after = 0 WHERE id = ?').run(invite.data.id);
  const beforeWake = wakes.length;
  await pump();
  assert.equal(wakes.length, beforeWake + 1);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, pendingCheck.id);
  await ack(item, { ManagedApplicationList: { [bundleID]: { Status: 'Managed', ManagementFlags: 4 } } });
  assert.equal(store.nextAppStatusCheck(invite.data.id), null);
  const workUpdate = await command(update);
  assert.equal(workUpdate.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, workUpdate.data.commandID);
  assert.deepEqual(item.Command, { RequestType: 'InstallApplication', Identifier: bundleID, InstallAsManaged: true, ManagementFlags: 4 });
  assert.equal((await command(adopt)).status, 409);
  item = (await ack(item, { Identifier: bundleID, State: 'Managed' })).data;
  const adopted = { [bundleID]: { Status: 'Managed', ManagementFlags: 4 } };
  await ack(item, { ManagedApplicationList: adopted });
  const reader = { auth: secret() };
  store.db.prepare('UPDATE devices SET agent = ? WHERE id = ?').run(digest(reader.auth), invite.data.id);
  const readWorkApps = async () => {
    const consoleApps = (await api('GET', pathForDevice, null, admin)).data.installedWorkApps;
    const agentStatus = await api('GET', '/api/agent/status', null, reader);
    assert.equal(agentStatus.status, 200);
    assert.equal(agentStatus.data.installedApps, undefined);
    const agentApps = agentStatus.data.installedWorkApps;
    assert.deepEqual(agentApps.map(({ iconURL, ...app }) => app), consoleApps.map(({ iconURL, ...app }) => app));
    return agentApps;
  };
  assert.deepEqual(await readWorkApps(), []);

  const install = await command({ action: 'installApp', storeID: 2468 });
  item = (await idle()).data;
  assert.equal(item.CommandUUID, install.data.commandID);
  item = (await ack(item, { Identifier: directBundle, State: 'Prompting' })).data;
  await ack(item, { ManagedApplicationList: { ...adopted, [directBundle]: { Status: 'Prompting' } } });
  assert.deepEqual(await readWorkApps(), []);

  const lookupInstall = await command({ action: 'installApp', storeID: 1357 });
  item = (await idle()).data;
  assert.equal(item.CommandUUID, lookupInstall.data.commandID);
  item = (await ack(item, { State: 'Installing' })).data;
  const confirmed = { ...adopted, [directBundle]: { Status: 'Managed' }, [lookupBundle]: { Status: 'Managed' } };
  await ack(item, { ManagedApplicationList: confirmed });
  // The first read starts the App Store lookup for the receipt without a bundle ID.
  await api('GET', pathForDevice, null, admin);
  const appsWithIcons = await readWorkApps();
  assert.deepEqual(appsWithIcons.map(app => app.bundleID).sort(), [directBundle, lookupBundle]);
  assert.notEqual(appsWithIcons[0].iconURL, appsWithIcons[1].iconURL);
  assert.equal((await api('GET', '/work-app-icons/' + '0'.repeat(64))).status, 404);
  assert.deepEqual(iconDownloads, []);
  for (const app of appsWithIcons) {
    const url = new URL(app.iconURL);
    assert.equal(url.origin, config.base);
    assert.match(url.pathname, /^\/work-app-icons\/[a-f0-9]{64}$/);
    const replies = await Promise.all([api('GET', url.pathname), api('GET', url.pathname)]);
    for (const reply of replies) {
      assert.equal(reply.status, 200);
      assert.equal(reply.headers['content-type'], 'image/png');
      assert.deepEqual(reply.data, iconBytes);
    }
    assert.equal((await api('GET', url.pathname + '?url=https://example.com/file')).status, 404);
  }
  assert.deepEqual([...iconDownloads].sort(), [notesIcon, readerIcon]);

  await command({ action: 'apps' });
  await ack((await idle()).data, { ManagedApplicationList: { ...confirmed, [directBundle]: { Status: 'ManagedButUninstalled' } } });
  assert.deepEqual((await readWorkApps()).map(app => app.bundleID), [lookupBundle]);
});

test('declarative app assignments synchronize revisions, app reports, and withdrawal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'velox-declarative-apps-'));
  const { config, api, server, store } = await lab(dir);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = { auth: config.adminToken };
  const { data: invite } = await api('POST', '/api/admin/invites', { label: 'Required work app pilot' }, admin);
  const url = new URL(invite.enrollmentURL);
  const { data: profile } = await api('POST', '/enroll/profile', new URLSearchParams(url.search));
  writeFileSync(join(dir, 'signed.profile'), profile);
  const [identity] = readPlist(openssl(dir, 'cms', '-verify', '-inform', 'DER', '-in', 'signed.profile', '-noverify')).PayloadContent;
  const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
  const UDID = '00000000-1111111111111111';
  const checkIn = (MessageType, extra) => api('PUT', '/mdm/checkin', { MessageType, UDID, Topic: config.topic, ...extra }, peer);
  assert.equal((await checkIn('Authenticate')).status, 200);
  assert.equal((await checkIn('TokenUpdate', { Token: Buffer.alloc(32, 6), PushMagic: 'declarative-apps' })).status, 200);
  const idle = () => api('PUT', '/mdm/connect', { UDID, Status: 'Idle' }, peer);
  const ack = (item, fields) => api('PUT', '/mdm/connect', {
    UDID, Status: 'Acknowledged', CommandUUID: item.CommandUUID, ...fields,
  }, peer);
  const ddm = (Endpoint, Data) => checkIn('DeclarativeManagement', { Endpoint, ...(Data && { Data: Buffer.from(JSON.stringify(Data)) }) });
  const devicePath = '/api/admin/devices/' + invite.id;
  const command = input => api('POST', devicePath + '/commands', input, admin);
  const assignment = async () => (await api('GET', devicePath, null, admin)).data.declarativeApps[0];
  const bundleID = 'com.example.work-notes';
  const requireApp = { action: 'setDeclarativeApp', bundleID, licenseAssigned: true };
  const install = { Install: 'Required', License: { Assignment: 'Device' } };
  assert.equal((await command(requireApp)).status, 409);
  let item = (await idle()).data;
  item = (await ack(item, { QueryResponses: { ModelName: 'iPhone 13', OSVersion: '18.4', IsSupervised: false } })).data;
  while (item) item = (await ack(item)).data;
  assert.equal((await command({ ...requireApp, externalVersionID: 9072 })).status, 409);
  assert.equal((await command({ ...requireApp, licenseAssigned: false })).status, 400);
  assert.equal((await command(requireApp)).status, 202);
  item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeclarativeManagement');
  assert.equal((await ack(item)).data, null);
  const initial = (await ddm('declaration-items')).data;
  const activation = (await ddm('declaration/activation/velox.managed-apps.activation')).data;
  const [, id] = activation.Payload.StandardConfigurations;
  const configPath = 'declaration/configuration/' + id;
  const first = (await ddm(configPath)).data;
  assert.equal(first.Type, 'com.apple.configuration.app.managed');
  assert.deepEqual(first.Payload, { BundleID: bundleID, InstallBehavior: install });
  assert.equal(initial.Declarations.Configurations.length, 2);
  assert.equal((await assignment()).configurationState, 'pending');

  assert.equal((await command({ action: 'inventory' })).status, 202);
  item = (await idle()).data;
  await ack(item, { QueryResponses: { ModelName: 'iPhone 13', OSVersion: '27.0', IsSupervised: true } });
  assert.equal((await command({ ...requireApp, externalVersionID: 9072, cellularDownloads: 'AlwaysOff' })).status, 202);
  item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeclarativeManagement');
  await ack(item);
  const pinned = (await ddm(configPath)).data;
  assert.notEqual(pinned.ServerToken, first.ServerToken);
  assert.notEqual((await ddm('declaration-items')).data.DeclarationsToken, initial.DeclarationsToken);
  assert.deepEqual(pinned.Payload, { BundleID: bundleID, InstallBehavior: { ...install, Version: 9072, AllowDownloadsOverCellular: 'AlwaysOff' } });
  const configurationReport = token => ({ identifier: id, 'server-token': token, active: true, valid: 'valid' });
  const reportStatus = StatusItems => ddm('status', { StatusItems });
  assert.equal((await reportStatus({ management: { declarations: { configurations: [configurationReport(first.ServerToken)] } } })).status, 200);
  assert.equal((await assignment()).configurationState, 'pending');
  const appReport = entry => ({ app: { managed: { list: [entry] } } });
  const installed = { identifier: bundleID, 'declaration-identifier': id, name: 'Work Notes', 'short-version': '2.0', 'external-version-id': 9072, state: 'managed' };
  assert.equal((await reportStatus({ management: { declarations: { configurations: [configurationReport(pinned.ServerToken)] } },
    ...appReport(installed) })).status, 200);
  assert.equal((await assignment()).configurationState, 'active');
  assert.equal((await assignment()).status.externalVersionID, 9072);
  assert.equal((await command({ action: 'removeApp', bundleID })).status, 409);
  await reportStatus(appReport({ ...installed, state: 'failed', reasons: [{ code: 'Error.LicenseNotFound' }] }));
  assert.deepEqual((await assignment()).status.reasons, [{ code: 'Error.LicenseNotFound' }]);
  assert.equal((await assignment()).configurationState, 'active');
  assert.equal((await command({ action: 'removeDeclarativeApp', bundleID })).status, 400);
  const remove = { action: 'removeDeclarativeApp', bundleID, confirm: bundleID };
  const withdrawing = (await command(remove)).data.commandID;
  assert.equal((await command(remove)).data.commandID, withdrawing);
  assert.equal((await ddm(configPath)).status, 404);
  assert.equal((await assignment()).configurationState, 'withdrawing');
  item = (await idle()).data;
  assert.equal(item.CommandUUID, withdrawing);
  await ack(item);
  await reportStatus({ management: { declarations: { configurations: [{ identifier: id, _removed: true }] } },
    ...appReport({ identifier: bundleID, _removed: true }) });
  assert.equal((await assignment()).configurationState, 'withdrawn');
  assert.equal((await assignment()).status.state, 'removed');
  assert.equal((await assignment()).payload, null);
  assert.equal((await checkIn('CheckOut')).status, 200);
  assert.deepEqual((await api('GET', devicePath, null, admin)).data.declarativeApps, []);
});

test('signed enrollment, certificate binding, commands, declarative management and agent API', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'velox-mdm-test-'));
  const wakes = [];
  let wakeResponse = Promise.resolve(200);
  const { config, api, server, store, pump } = await lab(dir, 0, {
    wake: async push => {
      wakes.push(push);
      return wakeResponse;
    },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = { auth: config.adminToken };
  assert.equal((await api('GET', '/api/admin/devices')).status, 401);
  const invite = await api('POST', '/api/admin/invites', { label: 'Finance iPhone' }, admin);
  assert.equal(invite.status, 201);
  const { id } = invite.data;
  const code = new URL(invite.data.enrollmentURL).searchParams.get('code');
  const pair = await api('POST', '/api/agent/enroll', { code });
  assert.equal(pair.status, 201);
  assert.equal(pair.data.status.enrollment, 'pending');
  assert.equal((await api('POST', '/api/agent/enroll', { code })).status, 410);
  const profilePath = new URL(pair.data.profileURL).pathname;
  const profile = await api('GET', profilePath);
  assert.equal(profile.status, 200);
  assert.equal((await api('GET', profilePath)).status, 410);
  writeFileSync(join(dir, 'signed.profile'), profile.data);
  const xml = openssl(dir, 'cms', '-verify', '-inform', 'DER', '-in', 'signed.profile', '-noverify');
  const [identity, mdm] = readPlist(xml).PayloadContent;
  assert.equal(mdm.IdentityCertificateUUID, identity.PayloadUUID);
  assert.equal(mdm.Topic, config.topic);
  assert.equal(mdm.CheckInURL, config.base + '/mdm/checkin');
  assert.equal(mdm.AccessRights & 512, 512);
  const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
  const UDID = '00000000-1111111111111111';
  const checkin = '/mdm/checkin';
  const connect = '/mdm/connect';

  assert.equal((await api('PUT', checkin, { MessageType: 'Authenticate', Topic: config.topic, UDID })).status, 403);
  assert.equal((await api('PUT', checkin, { MessageType: 'Authenticate', Topic: 'wrong.topic', UDID }, peer)).status, 403);
  assert.equal((await api('PUT', checkin, { MessageType: 'Authenticate', Topic: config.topic, UDID }, peer)).status, 200);
  const agent = { auth: pair.data.token };
  assert.equal((await api('GET', '/api/agent/status', null, agent)).data.enrollment, 'pending');
  const push = { MessageType: 'TokenUpdate', Topic: config.topic, UDID, Token: Buffer.alloc(32, 42),
    PushMagic: 'test-magic', UnlockToken: Buffer.from([7, 8, 9]) };
  assert.equal((await api('PUT', checkin, { ...push, UDID: '00000000-0000000000000000' }, peer)).status, 403);
  assert.equal((await api('PUT', checkin, push, peer)).status, 200);
  assert.equal((await api('GET', '/api/agent/status', null, agent)).data.enrollment, 'enrolled');
  await pump();
  assert.equal(wakes[0].token, Buffer.alloc(32, 42).toString('hex'));
  assert.equal(wakes[0].magic, 'test-magic');
  const device = '/api/admin/devices/' + id;
  const initialDelivery = (await api('GET', device, null, admin)).data;
  assert.equal(initialDelivery.lastMdmPush.status, 200);
  assert.ok(Date.parse(initialDelivery.lastMdmPush.observed));
  assert.ok(initialDelivery.commands.every(command => command.state === 'queued' && command.response === null));
  const workList = Array.from({ length: 10 }, (_, index) => ({ id: 'com.example.app' + index, name: 'Work app ' + index }));
  const publishList = apps => api('PUT', device + '/work-apps', { apps }, admin);
  assert.equal((await api('PUT', device + '/work-apps', { apps: workList }, agent)).status, 401);
  assert.equal((await publishList([workList[0], workList[0]])).status, 400);
  assert.equal((await publishList(workList)).status, 200);
  const savedWorkList = (await api('GET', device, null, admin)).data;
  assert.deepEqual(savedWorkList.assignedWorkApps, workList);
  assert.deepEqual(savedWorkList.commands, initialDelivery.commands);
  const agentWorkList = (await api('GET', '/api/agent/status', null, agent)).data;
  assert.deepEqual(agentWorkList.assignedWorkApps, workList);
  assert.match(agentWorkList.workAppRevision, /^[a-f0-9]{64}$/);
  assert.equal(savedWorkList.workFocus, null);
  const readWorkFocus = async () => (await api('GET', device, null, admin)).data.workFocus;
  const reportFocus = async workFocus => {
    const checkIn = await api('POST', '/api/agent/checkin', { model: 'iPhone', osVersion: '26.5', appVersion: '1', workFocus }, agent);
    assert.equal(checkIn.status, 200);
    return checkIn.data.workAppRevision;
  };
  await reportFocus({ state: 'active' });
  assert.equal((await readWorkFocus()).selectionConfirmed, false);
  await reportFocus({ state: 'active', confirmedRevision: agentWorkList.workAppRevision });
  const confirmedFocus = await readWorkFocus();
  assert.equal(confirmedFocus.state, 'active');
  assert.equal(confirmedFocus.selectionConfirmed, true);
  assert.ok(Date.parse(confirmedFocus.reportedAt));
  assert.equal((await publishList(workList)).status, 200);
  assert.equal((await readWorkFocus()).selectionConfirmed, true);
  assert.equal((await publishList(workList.slice(1))).status, 200);
  assert.equal((await readWorkFocus()).selectionConfirmed, false);
  assert.equal((await publishList(workList)).status, 200);
  assert.equal((await readWorkFocus()).selectionConfirmed, false);
  const newRevision = await reportFocus({ state: 'active', confirmedRevision: agentWorkList.workAppRevision });
  assert.notEqual(newRevision, agentWorkList.workAppRevision);
  await reportFocus({ state: 'off', confirmedRevision: newRevision });
  assert.equal((await readWorkFocus()).state, 'off');
  assert.equal((await readWorkFocus()).selectionConfirmed, false);
  await reportFocus(undefined);
  assert.equal(await readWorkFocus(), null);
  assert.equal((await api('POST', device + '/commands', { action: 'restart' }, admin)).status, 409);
  assert.equal((await api('POST', device + '/commands', {
    action: 'deviceAppAccess', bundleID: 'com.example.notes', blocked: true,
  }, admin)).status, 409);
  for (const action of ['homeScreenLayout', 'removeHomeScreenLayout', 'appAccess', 'removeAppAccess']) {
    assert.equal((await api('POST', device + '/commands', { action }, admin)).status, 409);
  }
  assert.equal((await api('POST', device + '/commands', { action: 'erase' }, admin)).status, 400);

  const idle = () => api('PUT', connect, { UDID, Status: 'Idle' }, peer);
  const ack = (command, result = {}) => api('PUT', connect, {
    UDID, Status: 'Acknowledged', CommandUUID: command.CommandUUID, ...result,
  }, peer);
  let item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeviceInformation');
  assert.equal((await idle()).data.CommandUUID, item.CommandUUID);
  item = (await ack(item, { QueryResponses: { IsSupervised: true, ModelName: 'iPhone 17 Pro', OSVersion: '26.5' } })).data;
  assert.equal(item.Command.RequestType, 'SecurityInfo');
  item = (await ack(item, { SecurityInfo: { PasscodePresent: true, PasscodeCompliantWithProfiles: true } })).data;
  assert.equal(item.Command.RequestType, 'ManagedApplicationList');
  item = (await ack(item, { ManagedApplicationList: {} })).data;
  assert.equal(item.Command.RequestType, 'ProfileList');
  assert.equal((await ack(item, { ProfileList: [] })).data, null);

  const setPasscode = await api('POST', device + '/commands', {
    action: 'passcode', minLength: 6, allowSimple: false, maxInactivity: 5,
  }, admin);
  assert.equal(setPasscode.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, setPasscode.data.commandID);
  assert.equal(item.Command.RequestType, 'InstallProfile');
  const [passcode] = readPlist(Buffer.from(item.Command.Payload)).PayloadContent;
  assert.deepEqual([passcode.PayloadType, passcode.forcePIN, passcode.minLength, passcode.allowSimple, passcode.maxInactivity],
    ['com.apple.mobiledevice.passwordpolicy', true, 6, false, 5]);
  item = (await ack(item)).data;
  assert.equal(item.Command.RequestType, 'SecurityInfo');
  assert.equal((await api('GET', device, null, admin)).data.passcodeCompliant, null);
  assert.equal((await ack(item, { SecurityInfo: { PasscodePresent: true, PasscodeCompliantWithProfiles: false } })).data, null);
  assert.equal((await api('GET', device, null, admin)).data.passcodeCompliant, false);
  const security = await api('POST', device + '/commands', { action: 'security' }, admin);
  assert.equal(security.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, security.data.commandID);
  assert.equal((await ack(item, { SecurityInfo: { PasscodePresent: true, PasscodeCompliantWithProfiles: true } })).data, null);

  const fleet = await api('GET', '/api/admin/devices', null, admin);
  assert.equal(fleet.status, 200);
  const listed = fleet.data.find(device => device.id === id);
  assert.equal(listed.phase, 'enrolled');
  assert.equal(listed.model, 'iPhone 17 Pro');
  assert.equal(listed.osVersion, '26.5');

  const refreshInventory = await api('POST', device + '/commands', { action: 'inventory' }, admin);
  let finishWake;
  wakeResponse = new Promise(resolve => { finishWake = resolve; });
  const pendingWake = pump();
  const inventory = await api('POST', device + '/commands', { action: 'installedApps' }, admin);
  assert.equal(inventory.status, 202);
  finishWake(503);
  await pendingWake;
  const failedDelivery = (await api('GET', device, null, admin)).data;
  assert.equal(failedDelivery.lastMdmPush.status, 503);
  assert.equal(failedDelivery.commands.find(command => command.id === refreshInventory.data.commandID).state, 'queued');
  // The older push response must preserve the retry triggered by the newer command.
  wakeResponse = Promise.resolve(200);
  await pump();
  assert.equal((await api('GET', device, null, admin)).data.lastMdmPush.status, 200);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, refreshInventory.data.commandID);
  await ack(item, { QueryResponses: { IsSupervised: true, ModelName: 'iPhone 17 Pro', OSVersion: '26.5' } });
  item = (await idle()).data;
  assert.equal(item.CommandUUID, inventory.data.commandID);
  assert.deepEqual(item.Command, { RequestType: 'InstalledApplicationList',
    Items: ['Identifier', 'Name', 'ShortVersion', 'AppStoreVendable', 'DeviceBasedVPP', 'IsAppClip', 'Installing'] });
  assert.equal((await ack(item, { InstalledApplicationList: [
    { Identifier: 'com.example.notes', Name: 'Work Notes', ShortVersion: '1.1' },
  ] })).data, null);
  const installed = (await api('GET', device, null, admin)).data;
  assert.deepEqual(installed.installedApps, [{ bundleID: 'com.example.notes', name: 'Work Notes', version: '1.1' }]);
  assert.ok(installed.lastAppInventory);

  const certificateRequest = await api('POST', device + '/commands', { action: 'certificates' }, admin);
  assert.equal(certificateRequest.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, certificateRequest.data.commandID);
  assert.deepEqual(item.Command, { RequestType: 'CertificateList', ManagedOnly: true });
  const reportedCertificate = new X509Certificate(openssl(dir, 'x509', '-in', 'server.crt', '-outform', 'DER'));
  assert.equal((await ack(item, { CertificateList: [
    { CommonName: 'Work device identity', IsIdentity: true, Data: reportedCertificate.raw },
    { CommonName: 'Work root', IsIdentity: false, Data: Buffer.from('invalid certificate') },
    { CommonName: 'Invalid entry' },
  ] })).data, null);
  const certificateInventory = (await api('GET', device, null, admin)).data.managedCertificates;
  assert.ok(Date.parse(certificateInventory.observed));
  assert.deepEqual(certificateInventory.items, [
    { name: 'Work device identity', identity: true, expires: reportedCertificate.validToDate.toISOString() },
    { name: 'Work root', identity: false, expires: null },
  ]);
  assert.equal((await api('GET', '/api/agent/status', null, agent)).data.managedCertificates, undefined);

  const hardware = {
    bluetoothChanges: 'allowBluetoothModification', airDrop: 'allowAirDrop', airPrint: 'allowAirPrint',
    forceWiFi: 'forceWiFiPowerOn', hotspotChanges: 'allowPersonalHotspotModification', nfc: 'allowNFC',
    esimChanges: 'allowESIMModification', cellularPlanChanges: 'allowCellularPlanModification',
    hostPairing: 'allowHostPairing', passcodeChanges: 'allowPasscodeModification',
  };
  const settings = Object.fromEntries(Object.keys(hardware).map(key => [key, key === 'forceWiFi']));
  const restrictions = await api('POST', device + '/commands', { action: 'restrictions', ...settings }, admin);
  assert.equal(restrictions.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, restrictions.data.commandID);
  const [hardwarePayload] = readPlist(Buffer.from(item.Command.Payload)).PayloadContent;
  for (const [input, key] of Object.entries(hardware)) assert.equal(hardwarePayload[key], settings[input], key);
  assert.equal((await ack(item)).data, null);
  assert.equal((await api('POST', device + '/commands',
    { action: 'simulatorAppAccess', bundleID: 'com.apple.Maps', blocked: true }, admin)).status, 409);
  const workApp = 'com.example.notes';
  const setLaunch = blocked => api('POST', device + '/commands', { action: 'deviceAppAccess', bundleID: workApp, blocked }, admin);
  assert.equal((await setLaunch(false)).status, 409);
  const blockLaunch = await setLaunch(true);
  assert.equal(blockLaunch.status, 202);
  assert.equal((await setLaunch(true)).data.commandID, blockLaunch.data.commandID);
  assert.equal((await setLaunch(false)).status, 409);
  const launchState = async () => (await api('GET', device, null, admin)).data.appLaunchProfiles.find(row => row.bundleID === workApp);
  assert.deepEqual(await launchState(), { bundleID: workApp, requested: true, applied: false, state: 'queued' });
  item = (await idle()).data;
  assert.equal(item.CommandUUID, blockLaunch.data.commandID);
  assert.equal(item.Command.RequestType, 'InstallProfile');
  const launchProfile = readPlist(Buffer.from(item.Command.Payload));
  assert.match(launchProfile.PayloadIdentifier, /^com\.velox\.mdm\.app-launch\.[a-f0-9]{32}$/);
  assert.deepEqual(launchProfile.PayloadContent[0].blockedAppBundleIDs, [workApp]);
  assert.equal((await ack(item)).data, null);
  assert.equal((await launchState()).applied, true);
  const releaseLaunch = await setLaunch(false);
  assert.equal(releaseLaunch.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, releaseLaunch.data.commandID);
  assert.deepEqual(item.Command, { RequestType: 'RemoveProfile', Identifier: launchProfile.PayloadIdentifier });
  assert.equal((await api('PUT', connect, { UDID, Status: 'Error', CommandUUID: item.CommandUUID }, peer)).status, 200);
  assert.deepEqual(await launchState(), { bundleID: workApp, requested: false, applied: true, state: 'error' });
  assert.equal((await setLaunch(false)).status, 202);
  item = (await idle()).data;
  assert.equal((await ack(item)).data, null);
  assert.equal((await launchState()).applied, false);

  const workApps = [{ id: workApp, name: 'Notes' }, { id: 'com.example.crm', name: 'CRM' }];
  const workPolicy = restricted => api('POST', device + '/commands', { action: 'workAppsPolicy', apps: workApps, restricted }, admin);
  const agentWorkApps = async () => (await api('GET', '/api/agent/status', null, agent)).data.workApps;
  assert.equal((await workPolicy(true)).status, 202);
  item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'InstallProfile');
  assert.deepEqual(readPlist(Buffer.from(item.Command.Payload)).PayloadContent[0].allowListedAppBundleIDs,
    ['com.velox.mdm.agent', ...workApps.map(app => app.id)]);
  assert.deepEqual((await agentWorkApps()).apps, workApps);
  assert.equal((await agentWorkApps()).state, 'pending');
  assert.equal((await ack(item)).data, null);
  assert.equal((await agentWorkApps()).state, 'active');
  assert.equal((await setLaunch(true)).status, 409);
  assert.equal((await workPolicy(false)).status, 202);
  item = (await idle()).data;
  assert.deepEqual(item.Command, { RequestType: 'RemoveProfile', Identifier: 'com.velox.mdm.work-apps' });
  assert.equal((await ack(item)).data, null);
  assert.equal((await agentWorkApps()).state, 'off');

  const kiosk = await api('POST', device + '/commands', { action: 'kiosk', bundleID: 'com.example.kiosk' }, admin);
  assert.equal(kiosk.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, kiosk.data.commandID);
  assert.equal(readPlist(Buffer.from(item.Command.Payload)).PayloadContent[0].App.Identifier, 'com.example.kiosk');
  const later = await api('PUT', connect, { UDID, Status: 'NotNow', CommandUUID: item.CommandUUID }, peer);
  assert.equal(later.data, null);
  assert.equal((await idle()).data, null);
  assert.equal((await api('GET', device, null, admin)).data.commands[0].state, 'deferred');

  const update = await api('PUT', device + '/software-update', { version: '26.5.1', deadline: '2027-01-05T22:00:00' }, admin);
  assert.equal(update.status, 202);
  item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeclarativeManagement');
  const ddm = (Endpoint, fields = {}) => api('PUT', checkin, { UDID, MessageType: 'DeclarativeManagement', Endpoint, ...fields }, peer);
  const manifest = (await ddm('declaration-items')).data;
  assert.equal(manifest.Declarations.Configurations.length, 2);
  assert.equal((await ddm('tokens')).data.SyncTokens.DeclarationsToken, manifest.DeclarationsToken);
  const configItem = (await ddm('declaration/configuration/velox.update.configuration')).data;
  assert.equal(configItem.Payload.TargetOSVersion, '26.5.1');
  assert.deepEqual((await ddm('declaration/activation/velox.update.activation')).data.Payload.StandardConfigurations,
    ['velox.update.configuration', 'velox.update.status']);
  assert.equal((await ddm('declaration/configuration/velox.update.status')).data.Type,
    'com.apple.configuration.management.status-subscriptions');
  assert.equal((await ack(item)).data, null);

  const location = { latitude: 18.5, longitude: 73.8, accuracy: 75 };
  assert.equal((await api('POST', '/api/agent/location', location, agent)).status, 409);
  await api('PUT', device + '/content', { allowLocationShare: true }, admin);
  assert.equal((await api('POST', '/api/agent/location', { ...location, latitude: 91 }, agent)).status, 400);
  const shared = await api('POST', '/api/agent/location', location, agent);
  assert.equal(shared.status, 200);
  assert.ok(shared.data.lastLocationShare);
  assert.equal((await api('GET', device, null, admin)).data.sharedLocation.longitude, 73.8);

  const posted = await api('POST', device + '/messages', { title: 'IT notice', body: 'Please check your settings.' }, admin);
  assert.equal(posted.status, 201);
  const message = posted.data.id;
  const report = await api('POST', '/api/agent/checkin', { model: 'iPhone', osVersion: '26.5', appVersion: '1' }, agent);
  assert.equal(report.data.supervised, true);
  assert.equal(report.data.passcodeCompliant, true);
  assert.equal(report.data.inbox[0].readAt, null);
  const reply = { id: '11111111-1111-1111-1111-111111111111', body: 'Done.' };
  const replyPath = '/api/agent/messages/' + message + '/reply';
  assert.equal((await api('POST', replyPath, reply, agent)).data.inbox[0].replies.length, 1);
  assert.equal((await api('POST', replyPath, reply, agent)).data.inbox[0].replies.length, 1);
  const catalog = [
    { id: 'notes', name: 'Work Notes', bundleID: 'com.example.notes', storeID: 123456 },
    { id: 'crm', name: 'Work CRM', bundleID: 'com.example.crm', storeID: 123457 },
  ];
  assert.equal((await api('PUT', device + '/content', { catalog }, admin)).status, 200);
  const sendCommand = input => api('POST', device + '/commands', input, admin);
  assert.equal((await sendCommand({ action: 'appAccess', blockedApps: ['com.example.notes'] })).status, 409);
  const dock = ['com.velox.mdm.agent', 'com.example.crm'];
  const profileID = 'com.velox.mdm.homescreen';
  const applyLayout = await sendCommand({ action: 'homeScreenLayout', dock, folderName: 'Work apps' });
  assert.equal(applyLayout.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, applyLayout.data.commandID);
  assert.equal(item.Command.RequestType, 'InstallProfile');
  const layout = readPlist(Buffer.from(item.Command.Payload));
  assert.equal(layout.PayloadIdentifier, profileID);
  const [layoutPayload] = layout.PayloadContent;
  assert.equal(layoutPayload.PayloadType, 'com.apple.homescreenlayout');
  assert.deepEqual(layoutPayload.Dock, dock.map(BundleID => ({ Type: 'Application', BundleID })));
  assert.deepEqual(layoutPayload.Pages, [[{
    Type: 'Folder', DisplayName: 'Work apps', Pages: [[{ Type: 'Application', BundleID: 'com.example.notes' }]],
  }]]);
  item = (await ack(item)).data;
  assert.equal(item.Command.RequestType, 'ProfileList');
  assert.equal((await ack(item, { ProfileList: [{ PayloadIdentifier: profileID }] })).data, null);

  for (const [field, key] of [['allowedApps', 'allowListedAppBundleIDs'], ['blockedApps', 'blockedAppBundleIDs']]) {
    const rule = await sendCommand({ action: 'restrictions', [field]: ['com.example.notes'] });
    assert.equal(rule.status, 202);
    item = (await idle()).data;
    assert.equal(item.CommandUUID, rule.data.commandID);
    assert.equal(item.Command.RequestType, 'InstallProfile');
    const policy = readPlist(Buffer.from(item.Command.Payload));
    assert.equal(policy.PayloadIdentifier, 'com.velox.mdm.restrictions');
    assert.deepEqual(policy.PayloadContent[0][key], ['com.example.notes']);
    assert.equal((await ack(item)).data, null);
  }

  const query = await sendCommand({ action: 'effectiveRestrictions' });
  assert.equal(query.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, query.data.commandID);
  assert.deepEqual(item.Command, { RequestType: 'Restrictions', ProfileRestrictions: false });
  const mergedRestrictions = { restrictedBool: { allowOpenFromManagedToUnmanaged: { value: false } } };
  assert.equal((await ack(item, { GlobalRestrictions: mergedRestrictions, ProfileRestrictions: { ignored: {} } })).data, null);
  const queryResult = (await api('GET', device, null, admin)).data.commands.find(command => command.id === query.data.commandID);
  assert.equal(queryResult.state, 'acknowledged');
  assert.ok(Date.parse(queryResult.response.receivedAt));
  assert.deepEqual(queryResult.response, { status: 'Acknowledged', receivedAt: queryResult.response.receivedAt,
    restrictions: mergedRestrictions, settings: [] });

  const removeLayout = await sendCommand({ action: 'removeHomeScreenLayout' });
  assert.equal(removeLayout.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, removeLayout.data.commandID);
  assert.deepEqual(item.Command, { RequestType: 'RemoveProfile', Identifier: profileID });
  item = (await ack(item)).data;
  assert.equal(item.Command.RequestType, 'ProfileList');
  assert.equal((await ack(item, { ProfileList: [] })).data, null);

  assert.equal((await sendCommand({ action: 'inventory' })).status, 202);
  item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeviceInformation');
  assert.equal((await ack(item, { QueryResponses: { IsSupervised: true, ModelName: 'iPhone 17 Pro', OSVersion: '27.0' } })).data, null);
  assert.equal((await sendCommand({
    action: 'appAccess', allowedApps: ['com.example.notes'], blockedApps: ['com.example.crm'],
  })).status, 400);
  const accessID = 'velox.app-access.configuration';
  const statusID = 'velox.app-access.status';
  let declarationToken = manifest.DeclarationsToken;
  for (const [field, key] of [['allowedApps', 'AllowedApps'], ['blockedApps', 'DeniedApps']]) {
    const access = await sendCommand({ action: 'appAccess', [field]: ['com.example.notes'] });
    assert.equal(access.status, 202);
    item = (await idle()).data;
    assert.equal(item.CommandUUID, access.data.commandID);
    assert.equal(item.Command.RequestType, 'DeclarativeManagement');
    const combined = (await ddm('declaration-items')).data;
    assert.notEqual(combined.DeclarationsToken, declarationToken);
    declarationToken = combined.DeclarationsToken;
    assert.equal((await ddm('tokens')).data.SyncTokens.DeclarationsToken, declarationToken);
    assert.deepEqual(combined.Declarations.Configurations.slice(0, 2), manifest.Declarations.Configurations);
    assert.deepEqual(combined.Declarations.Configurations.slice(2).map(config => config.Identifier), [accessID, statusID]);
    assert.deepEqual((await ddm('declaration/activation/velox.app-access.activation')).data.Payload,
      { StandardConfigurations: [accessID, statusID] });
    const subscription = (await ddm('declaration/configuration/' + statusID)).data;
    assert.equal(subscription.Type, 'com.apple.configuration.management.status-subscriptions');
    assert.deepEqual(subscription.Payload, { StatusItems: [{ Name: 'management.declarations' }] });
    const appAccess = (await ddm('declaration/configuration/' + accessID)).data;
    assert.equal(appAccess.Type, 'com.apple.configuration.app.settings');
    assert.deepEqual(appAccess.Payload, { Allowed: { [key]: [{ AppIdentifier: 'com.example.notes' }] } });
    const report = { StatusItems: { management: { declarations: {
      configurations: [{ identifier: accessID, 'server-token': appAccess.ServerToken, active: true, valid: 'valid' }],
    } } } };
    assert.equal((await ddm('status', { Data: Buffer.from(JSON.stringify(report)) })).status, 200);
    assert.deepEqual((await api('GET', device, null, admin)).data.declarativeStatus.report, report);
    assert.equal((await ack(item)).data, null);
  }
  const allowList = [{ AppIdentifier: 'com.example.crm' }, { AppIdentifier: workApp }];
  assert.equal((await sendCommand({ action: 'appAccess', allowedApps: allowList.map(app => app.AppIdentifier) })).status, 202);
  item = (await idle()).data;
  assert.equal((await ack(item)).data, null);
  const ddmBlock = await setLaunch(true);
  assert.equal(ddmBlock.status, 202);
  item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeclarativeManagement');
  assert.equal(item.CommandUUID, ddmBlock.data.commandID);
  const combinedPolicy = (await ddm('declaration/configuration/' + accessID)).data;
  assert.deepEqual(combinedPolicy.Payload, { Allowed: { AllowedApps: allowList, DeniedApps: [{ AppIdentifier: workApp }] } });
  assert.equal((await api('GET', device, null, admin)).data.appAccessState, 'pending');
  const status = { StatusItems: { management: { declarations: {
    configurations: [{ identifier: accessID, 'server-token': combinedPolicy.ServerToken, active: true, valid: 'valid' }],
  } } } };
  assert.equal((await ddm('status', { Data: Buffer.from(JSON.stringify(status)) })).status, 200);
  assert.equal((await api('GET', device, null, admin)).data.appAccessState, 'active');
  assert.equal((await ddm('status', { Data: Buffer.from(JSON.stringify({ StatusItems: { app: { managed: { list: [] } } } })) })).status, 200);
  assert.equal((await api('GET', device, null, admin)).data.appAccessState, 'active');
  assert.equal((await ack(item)).data, null);
  assert.equal((await setLaunch(false)).status, 202);
  item = (await idle()).data;
  assert.equal(item.Command.RequestType, 'DeclarativeManagement');
  assert.deepEqual((await ddm('declaration/configuration/' + accessID)).data.Payload, { Allowed: { AllowedApps: allowList } });
  assert.equal((await ack(item)).data, null);
  const removedAccess = await sendCommand({ action: 'removeAppAccess' });
  assert.equal(removedAccess.status, 202);
  item = (await idle()).data;
  assert.equal(item.CommandUUID, removedAccess.data.commandID);
  assert.equal(item.Command.RequestType, 'DeclarativeManagement');
  assert.equal((await ddm('declaration/configuration/' + accessID)).status, 404);
  const afterRemoval = (await ddm('declaration-items')).data;
  assert.notEqual(afterRemoval.DeclarationsToken, declarationToken);
  assert.deepEqual(afterRemoval.Declarations, manifest.Declarations);
  assert.equal((await ack(item)).data, null);

  assert.equal((await workPolicy(true)).status, 202);
  item = (await idle()).data;
  const workConfigID = 'velox.work-apps.configuration';
  const workActivationID = 'velox.work-apps.activation';
  assert.equal(item.Command.RequestType, 'DeclarativeManagement');
  const workConfig = (await ddm('declaration/configuration/' + workConfigID)).data;
  assert.deepEqual(workConfig.Payload.Allowed.AllowedApps,
    ['com.velox.mdm.agent', ...workApps.map(app => app.id)].map(AppIdentifier => ({ AppIdentifier })));
  assert.equal((await ack(item)).data, null);
  assert.equal((await agentWorkApps()).state, 'pending');
  const reportWork = (configurations, activations = []) => ddm('status', {
    Data: Buffer.from(JSON.stringify({ StatusItems: { management: { declarations: { configurations, activations } } } })),
  });
  const entry = (identifier, token) => ({ identifier, 'server-token': token, active: true, valid: 'valid' });
  assert.equal((await reportWork([entry(workConfigID, 'obsolete')])).status, 200);
  assert.equal((await agentWorkApps()).state, 'pending');
  assert.equal((await reportWork([entry(workConfigID, workConfig.ServerToken)])).status, 200);
  assert.equal((await agentWorkApps()).state, 'active');
  assert.equal((await workPolicy(false)).status, 202);
  item = (await idle()).data;
  assert.equal((await ddm('declaration/configuration/' + workConfigID)).status, 404);
  const workActivation = (await ddm('declaration/activation/' + workActivationID)).data;
  assert.equal((await ack(item)).data, null);
  assert.equal((await reportWork([], [entry(workActivationID, workActivation.ServerToken)])).status, 200);
  assert.equal((await agentWorkApps()).state, 'off');

  assert.equal((await sendCommand({ action: 'inventory' })).status, 202);
  item = (await idle()).data;
  assert.equal((await ack(item, { QueryResponses: { ModelName: 'iPhone Simulator', OSVersion: '18.4' } })).data, null);
  assert.equal((await api('GET', device, null, admin)).data.simulator, true);
  assert.equal((await api('GET', device, null, admin)).data.lastMdmPush, null);
  for (const action of ['passcode', 'security', 'lock', 'clearPasscode']) {
    assert.equal((await sendCommand({ action })).status, 409);
  }

  assert.equal((await api('POST', '/api/agent/apps/notes/install', {}, agent)).status, 202);
  assert.equal((await idle()).data.Command.iTunesStoreID, 123456);
  assert.equal((await api('PUT', checkin, { UDID, MessageType: 'CheckOut' }, peer)).status, 200);
  const retired = (await api('GET', '/api/agent/status', null, agent)).data;
  assert.equal(retired.enrollment, 'retired');
  assert.equal(retired.inbox.length, 0);
  assert.equal(retired.lastLocationShare, null);
  assert.equal((await idle()).status, 403);
});
