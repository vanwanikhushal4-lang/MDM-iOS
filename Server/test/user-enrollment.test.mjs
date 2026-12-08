import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildCommand, readPlist, writePlist } from '../protocol.mjs';
import { lab, openssl } from './lab.mjs';

async function enrollmentLab(t) {
  const dir = mkdtempSync(join(tmpdir(), 'velox-user-enrollment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  openssl(dir, 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=Fixture Apple device CA',
    '-days', '3', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'apple-ca.key', '-out', 'apple-ca.crt');
  writeFileSync(join(dir, 'signer.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\n');
  for (const [index, name] of ['signer', 'other'].entries()) {
    openssl(dir, 'req', '-new', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=Fixture ' + name,
      '-keyout', name + '.key', '-out', name + '.csr');
    openssl(dir, 'x509', '-req', '-in', name + '.csr', '-CA', 'apple-ca.crt', '-CAkey', 'apple-ca.key',
      '-set_serial', String(index + 10), '-days', '2', '-extfile', 'signer.ext', '-out', name + '.crt');
  }
  const { server, store, api, config } = await lab(dir, 0, {
    byod: { domains: ['staff.example'], trustPath: join(dir, 'apple-ca.crt'), storeID: 123456 },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
  });
  const appleInfo = { LANGUAGE: 'en-US', PRODUCT: 'iPhone14,5', VERSION: '23F77' };
  writeFileSync(join(dir, 'info.plist'), writePlist(appleInfo));
  const sign = name => openssl(dir, 'cms', '-sign', '-nodetach', '-binary', '-in', 'info.plist',
    '-signer', name + '.crt', '-inkey', name + '.key', '-outform', 'DER');
  const cms = sign('signer');
  const other = sign('other');
  return { api, config, dir, appleInfo, cms, other, store };
}

test('account-driven User Enrollment authenticates Settings, installs the work agent and scopes MDM access', async t => {
  const { api, config, dir, appleInfo, cms, other } = await enrollmentLab(t);
  const admin = { auth: config.adminToken };
  const account = 'alice@staff.example';
  const path = '/enroll/byod';
  const discovery = '/.well-known/com.apple.remotemanagement';
  assert.equal((await api('GET', discovery + '?user-identifier=other@unknown.example&model-family=iPhone')).status, 404);
  assert.deepEqual((await api('GET', discovery + '?user-identifier=' + account + '&model-family=iPhone')).data,
    { Servers: [{ Version: 'mdm-byod', BaseURL: config.base + path }] });
  const endpoint = '/api/admin/byod/invites';
  assert.equal((await api('POST', endpoint, { account, label: 'Personal phone' })).status, 401);
  const invite = await api('POST', endpoint, { account, label: 'Personal phone' }, admin);
  assert.equal(invite.status, 201);
  const device = '/api/admin/devices/' + invite.data.id;
  const row = await api('GET', device, null, admin);
  assert.equal(row.data.enrollmentType, 'user');
  assert.equal(row.data.managedAccount, account);
  assert.equal(row.data.companyMailAvailable, false);
  assert.equal((await api('POST', device + '/commands', { action: 'setupCompanyMail', email: account }, admin)).status, 409);
  assert.equal((await api('POST', path, Buffer.from(writePlist(appleInfo)))).status, 403);

  function challengeURL(response) {
    assert.equal(response.status, 401);
    const [url] = response.headers['www-authenticate'].match(/https:[^"]+/);
    assert.match(response.headers['www-authenticate'], /^Bearer method="apple-as-web"/);
    return new URL(url).pathname;
  }
  const auth = challengeURL(await api('POST', path, cms));
  const page = await api('GET', auth + '?user-identifier=' + account);
  assert.equal(page.status, 200);
  assert.match(page.data.toString(), /Verify your work account/);
  assert.equal(page.data.toString().includes(invite.data.code), false);
  const code = new URLSearchParams({ account, code: invite.data.code });
  assert.equal((await api('POST', auth, code, { headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await api('POST', auth, new URLSearchParams({ account: 'bob@staff.example', code: invite.data.code }))).status, 403);
  const signIn = await api('POST', auth, code);
  assert.equal(signIn.status, 308);
  assert.equal((await api('POST', auth, code)).status, 410);
  const token = new URL(signIn.headers.location).searchParams.get('access-token');
  assert.equal((await api('POST', path, other, { auth: token })).status, 403);
  const profileResponse = await api('POST', path, cms, { auth: token });
  assert.equal(profileResponse.status, 200);
  assert.deepEqual((await api('POST', path, cms, { auth: token })).data, profileResponse.data);
  writeFileSync(join(dir, 'profile.der'), profileResponse.data);
  const [identity, mdm] = readPlist(openssl(dir, 'cms', '-verify', '-binary', '-inform', 'DER',
    '-in', 'profile.der', '-CAfile', 'ca.crt', '-purpose', 'any')).PayloadContent;
  assert.equal(mdm.EnrollmentMode, 'BYOD');
  assert.equal(mdm.AssignedManagedAppleID, account);
  assert.equal(mdm.RequiredAppIDForMDM, 123456);
  assert.equal(Object.hasOwn(mdm, 'AccessRights'), false);

  const enrollmentID = '8A69B151-3162-4D1E-919C-C894183FB111';
  const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
  const credentials = { ...peer, auth: token };
  const checkin = '/mdm/checkin';
  const connect = '/mdm/connect';
  const firstContact = { MessageType: 'Authenticate', EnrollmentID: enrollmentID, Topic: config.topic };
  assert.equal((await api('PUT', checkin, firstContact, peer)).status, 403);
  assert.equal((await api('PUT', checkin, { ...firstContact, UDID: '00000000-1111111111111111' }, credentials)).status, 403);
  assert.equal((await api('PUT', checkin, firstContact, credentials)).status, 200);
  const update = { ...firstContact, MessageType: 'TokenUpdate', Token: Buffer.alloc(32, 2), PushMagic: 'byod-push' };
  assert.equal((await api('PUT', checkin, update, credentials)).status, 200);
  assert.equal((await api('PUT', checkin, { ...update, EnrollmentID: 'wrong-id' }, credentials)).status, 403);
  for (const action of ['erase', 'lock', 'clearPasscode', 'passcode', 'restart', 'kiosk', 'installedApps', 'deviceAppAccess',
    'homeScreenLayout', 'removeHomeScreenLayout', 'appAccess', 'removeAppAccess', 'effectiveRestrictions', 'manageApp', 'updateApp']) {
    assert.equal((await api('POST', device + '/commands', { action, confirm: invite.data.id }, admin)).status, 409);
  }
  assert.equal((await api('PUT', device + '/software-update', { version: '27.0' }, admin)).status, 409);
  assert.equal((await api('POST', device + '/commands', { action: 'restrictions', screenshots: true }, admin)).status, 409);
  assert.equal((await api('POST', device + '/commands', {
    action: 'restrictions', allowedApps: ['com.example.notes'],
  }, admin)).status, 409);
  const sharing = await api('POST', device + '/commands', {
    action: 'restrictions', managedToPersonal: false, personalToManaged: true, managedPasteboard: true,
  }, admin);
  assert.equal(sharing.status, 202);
  assert.equal((await api('POST', device + '/commands', { action: 'installApp', storeID: 123 }, admin)).status, 409);
  assert.equal((await api('POST', device + '/commands', { action: 'installApp', storeID: 123, deviceLicensed: true }, admin)).status, 409);

  const idle = { EnrollmentID: enrollmentID, Status: 'Idle' };
  let result = await api('PUT', connect, idle, credentials);
  const ack = extra => api('PUT', connect, {
    EnrollmentID: enrollmentID, Status: 'Acknowledged', CommandUUID: result.data.CommandUUID, ...extra,
  }, credentials);
  assert.deepEqual(result.data.Command.Queries, ['ModelName', 'ProductName', 'OSVersion', 'BuildVersion']);
  result = await ack({ QueryResponses: { ModelName: 'iPhone', OSVersion: '27.0', SerialNumber: 'DO-NOT-STORE' } });
  assert.equal(result.data.Command.RequestType, 'SecurityInfo');
  result = await ack({ SecurityInfo: { PasscodePresent: true, PasscodeCompliant: true } });
  for (const type of ['ManagedApplicationList', 'ProfileList']) {
    assert.equal(result.data.Command.RequestType, type);
    result = await ack({});
  }
  const app = result.data.Command;
  assert.equal(app.iTunesStoreID, mdm.RequiredAppIDForMDM);
  assert.equal(app.Options.PurchaseMethod, 1);
  result = await ack({});
  assert.equal(result.data.CommandUUID, sharing.data.commandID);
  assert.equal(result.data.Command.RequestType, 'InstallProfile');
  const [sharingPayload] = readPlist(Buffer.from(result.data.Command.Payload)).PayloadContent;
  assert.equal(sharingPayload.PayloadType, 'com.apple.applicationaccess');
  assert.equal(sharingPayload.allowOpenFromManagedToUnmanaged, false);
  assert.equal(sharingPayload.allowOpenFromUnmanagedToManaged, true);
  assert.equal(sharingPayload.requireManagedPasteboard, true);
  result = await ack({});
  assert.equal(result.data.Command.RequestType, 'ManagedApplicationList');
  assert.equal((await ack({ ManagedApplicationList: {} })).data, null);
  const agent = { auth: app.Configuration.agentToken };
  const status = await api('GET', '/api/agent/status', null, agent);
  assert.equal(status.data.enrollmentType, 'user');
  assert.equal(status.data.passcodeCompliant, true);
  assert.equal(status.data.passcode, null);
  assert.equal(status.data.managedAccount, undefined);
  assert.equal((await api('GET', device, null, admin)).data.inventory.SerialNumber, undefined);

  assert.equal((await api('POST', device + '/commands', { action: 'certificates', managedOnly: false }, admin)).status, 202);
  result = await api('PUT', connect, idle, credentials);
  assert.deepEqual(result.data.Command, { RequestType: 'CertificateList', ManagedOnly: true });
  assert.equal((await ack({ CertificateList: [] })).data, null);
  assert.deepEqual((await api('GET', device, null, admin)).data.managedCertificates.items, []);

  const companyMail = { action: 'setupCompanyMail', email: account };
  assert.equal((await api('GET', device, null, admin)).data.companyMailAvailable, true);
  assert.equal((await api('POST', device + '/commands', companyMail, agent)).status, 401);
  assert.equal((await api('POST', device + '/commands', { ...companyMail, email: 'missing-domain' }, admin)).status, 400);
  assert.equal((await api('POST', device + '/commands', { ...companyMail, password: 'test-secret' }, admin)).status, 400);
  const setup = await api('POST', device + '/commands', companyMail, admin);
  assert.equal(setup.status, 202);
  assert.equal((await api('POST', device + '/commands', companyMail, admin)).data.commandID, setup.data.commandID);
  assert.equal((await api('POST', device + '/commands', { ...companyMail, email: 'other@staff.example' }, admin)).status, 409);
  result = await api('PUT', connect, idle, credentials);
  assert.equal(result.data.CommandUUID, setup.data.commandID);
  assert.equal(result.data.Command.RequestType, 'InstallProfile');
  const mailProfile = readPlist(Buffer.from(result.data.Command.Payload));
  const [{ PayloadIdentifier: mailboxPayloadID, PayloadDisplayName, PayloadVersion, PayloadUUID, ...mailPayload }] =
    mailProfile.PayloadContent;
  assert.equal(PayloadDisplayName, 'Company Mail (' + account + ')');
  assert.equal(PayloadVersion, 1);
  assert.match(PayloadUUID, /^[A-F0-9-]{36}$/);
  assert.deepEqual(mailPayload, {
    PayloadType: 'com.apple.eas.account', Host: 'outlook.office365.com', EmailAddress: account, UserName: account,
    SSL: true, OAuth: true, MailNumberOfPastDaysToSync: 7, EnableMail: true,
    EnableCalendars: false, EnableContacts: false, EnableNotes: false, EnableReminders: false,
  });
  const deviceEnrollmentProfile = readPlist(buildCommand(companyMail.action, {
    ...companyMail, email: account.toUpperCase(),
  }, { organization: config.organization, supervised: false }).Payload);
  assert.equal(deviceEnrollmentProfile.PayloadIdentifier, mailProfile.PayloadIdentifier);
  assert.equal(deviceEnrollmentProfile.PayloadContent[0].PayloadIdentifier, mailboxPayloadID);
  result = await ack({});
  assert.equal(result.data.Command.RequestType, 'ProfileList');
  assert.equal((await ack({ ProfileList: [{ PayloadIdentifier: mailProfile.PayloadIdentifier }] })).data, null);
  const installed = (await api('GET', device, null, admin)).data;
  assert.equal(installed.commands.find(command => command.id === setup.data.commandID).state, 'acknowledged');
  assert.equal(installed.profiles[0].PayloadIdentifier, mailProfile.PayloadIdentifier);

  const outlookProfile = 'com.velox.mdm.outlook.work';
  const outlookClip = {
    PayloadType: 'com.apple.webClip.managed', PayloadVersion: 1,
    PayloadIdentifier: outlookProfile + '.clip', PayloadUUID: '8cfd62af-b9b0-4e87-b6f9-d92c02de2e8b',
    Label: 'Outlook Work', URL: 'https://outlook.office.com/mail/', FullScreen: true,
    IgnoreManifestScope: true, IsRemovable: true,
  };
  const installOutlook = await api('POST', device + '/commands', {
    action: 'installProfile', profile: writePlist({
      PayloadType: 'Configuration', PayloadVersion: 1, PayloadIdentifier: outlookProfile,
      PayloadUUID: '1c6a7567-be35-47de-9dfe-7918243788d7', PayloadContent: [outlookClip],
    }),
  }, admin);
  assert.equal(installOutlook.status, 202);
  result = await api('PUT', connect, idle, credentials);
  assert.equal(result.data.Command.RequestType, 'InstallProfile');
  assert.deepEqual(readPlist(Buffer.from(result.data.Command.Payload)).PayloadContent, [outlookClip]);
  assert.equal((await ack({})).data, null);
  assert.equal((await api('POST', device + '/commands', { action: 'removeProfile', identifier: outlookProfile }, admin)).status, 202);
  result = await api('PUT', connect, idle, credentials);
  assert.deepEqual(result.data.Command, { RequestType: 'RemoveProfile', Identifier: outlookProfile });
  assert.equal((await ack({})).data, null);

  const requiredApp = { action: 'setDeclarativeApp', bundleID: 'com.example.notes', licenseAssigned: true };
  assert.equal((await api('POST', device + '/commands', { ...requiredApp, manifestURL: 'https://example.com/app.plist' }, admin)).status, 409);
  assert.equal((await api('POST', device + '/commands', requiredApp, admin)).status, 202);
  result = await api('PUT', connect, idle, credentials);
  assert.equal(result.data.Command.RequestType, 'DeclarativeManagement');
  assert.equal((await ack({})).data, null);
  const ddm = Endpoint => api('PUT', checkin, { EnrollmentID: enrollmentID, MessageType: 'DeclarativeManagement', Endpoint }, credentials);
  const { data: manifest } = await ddm('declaration-items');
  const { Identifier } = manifest.Declarations.Configurations.find(item => item.Identifier.startsWith('velox.managed-app.'));
  assert.deepEqual((await ddm('declaration/configuration/' + Identifier)).data.Payload, {
    BundleID: requiredApp.bundleID, InstallBehavior: { Install: 'Required', License: { Assignment: 'User' } },
  });

  const replacement = await api('POST', device + '/reauthorize', {}, admin);
  const reauth = challengeURL(await api('PUT', connect, idle, credentials));
  const verified = await api('POST', reauth, new URLSearchParams({ account, code: replacement.data.code }));
  assert.equal(verified.status, 308);
  const fresh = { ...peer, auth: new URL(verified.headers.location).searchParams.get('access-token') };
  assert.equal((await api('PUT', connect, idle, fresh)).status, 200);
  assert.equal((await api('PUT', connect, idle, credentials)).status, 401);
  assert.equal((await api('PUT', checkin, { MessageType: 'CheckOut', EnrollmentID: enrollmentID }, fresh)).status, 200);
  assert.equal((await api('GET', device, null, admin)).data.managedCertificates, null);
  assert.equal((await api('GET', '/api/agent/status', null, agent)).data.enrollment, 'retired');
  assert.equal((await api('PUT', connect, idle, fresh)).status, 403);
});

test('company work enrollment binds its device identity and applies sharing before work app enrollment', async t => {
  const { api, config, dir, cms } = await enrollmentLab(t);
  const admin = { auth: config.adminToken };
  const account = 'it@staff.example';
  const path = '/enroll/adde';
  const discovery = '/.well-known/com.apple.remotemanagement?user-identifier=' + account + '&model-family=iPhone';
  const invite = await api('POST', '/api/admin/byod/invites', { account, mode: 'ADDE' }, admin);
  assert.equal(invite.status, 201);
  assert.equal(invite.data.mode, 'ADDE');
  const device = '/api/admin/devices/' + invite.data.id;
  assert.equal((await api('GET', device, null, admin)).data.enrollmentType, 'account-device');
  assert.deepEqual((await api('GET', discovery)).data.Servers, [{ Version: 'mdm-adde', BaseURL: config.base + path }]);

  const form = new URLSearchParams({ account, code: invite.data.code });
  async function startSignIn(enrollmentPath) {
    const response = await api('POST', enrollmentPath, cms);
    assert.equal(response.status, 401);
    const url = response.headers['www-authenticate'].match(/https:[^"]+/)[0];
    return new URL(url).pathname;
  }
  assert.equal((await api('POST', await startSignIn('/enroll/byod'), form)).status, 403);
  const result = await api('POST', await startSignIn(path), form);
  assert.equal(result.status, 308);
  const token = new URL(result.headers.location).searchParams.get('access-token');
  assert.equal((await api('POST', '/enroll/byod', cms, { auth: token })).status, 403);
  const profile = await api('POST', path, cms, { auth: token });
  assert.equal(profile.status, 200);
  writeFileSync(join(dir, 'company-profile.der'), profile.data);
  const [identity, mdm] = readPlist(openssl(dir, 'cms', '-verify', '-binary', '-inform', 'DER',
    '-in', 'company-profile.der', '-CAfile', 'ca.crt', '-purpose', 'any')).PayloadContent;
  assert.equal(mdm.EnrollmentMode, 'ADDE');
  assert.equal(mdm.AssignedManagedAppleID, account);
  assert.equal(mdm.AccessRights & (4 | 8), 0);

  const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
  const credentials = { ...peer, auth: token };
  const UDID = '00000000-2222222222222222';
  const checkin = '/mdm/checkin';
  const connect = '/mdm/connect';
  const contact = { MessageType: 'Authenticate', Topic: config.topic };
  assert.equal((await api('PUT', checkin, { ...contact, UDID }, peer)).status, 403);
  assert.equal((await api('PUT', checkin, { ...contact, EnrollmentID: 'BYOD-Test-ID' }, credentials)).status, 403);
  assert.equal((await api('PUT', checkin, { ...contact, UDID }, credentials)).status, 200);
  const update = { ...contact, MessageType: 'TokenUpdate', Token: Buffer.alloc(32, 3), PushMagic: 'company-push' };
  assert.equal((await api('PUT', checkin, { ...update, UDID: 'wrong-device' }, credentials)).status, 403);
  assert.equal((await api('PUT', checkin, { ...update, UDID }, credentials)).status, 200);
  assert.equal((await api('POST', device + '/commands', { action: 'erase', confirm: invite.data.id }, admin)).status, 409);
  assert.equal((await api('POST', device + '/commands', { action: 'installedApps' }, admin)).status, 409);

  const idle = { UDID, Status: 'Idle' };
  let reply = await api('PUT', connect, idle, credentials);
  const acknowledge = data => api('PUT', connect, {
    UDID, Status: 'Acknowledged', CommandUUID: reply.data.CommandUUID, ...data,
  }, credentials);
  for (const [RequestType, body] of [
    ['DeviceInformation', { QueryResponses: { OSVersion: '18.7', SerialNumber: 'DO-NOT-STORE' } }],
    ['SecurityInfo', {}], ['ManagedApplicationList', {}], ['ProfileList', {}],
  ]) {
    assert.equal(reply.data.Command.RequestType, RequestType);
    reply = await acknowledge(body);
  }
  assert.equal(reply.data.Command.RequestType, 'InstallProfile');
  const sharing = readPlist(Buffer.from(reply.data.Command.Payload)).PayloadContent[0];
  assert.equal(sharing.allowOpenFromManagedToUnmanaged, false);
  assert.equal(sharing.allowOpenFromUnmanagedToManaged, true);
  assert.equal(sharing.requireManagedPasteboard, true);
  assert.equal(sharing.forceAirDropUnmanaged, true);
  reply = await acknowledge({});
  assert.equal(reply.data.Command.RequestType, 'InstallApplication');
  assert.deepEqual((await api('GET', device, null, admin)).data.workData, {
    blockWorkSharing: true, allowPersonalSharing: true, managedPasteboard: true, state: 'acknowledged',
  });
  assert.equal((await api('GET', device, null, admin)).data.inventory.SerialNumber, undefined);
  reply = await acknowledge({});
  assert.equal(reply.data.Command.RequestType, 'ManagedApplicationList');
  const chrome = 'com.google.chrome.ios';
  const outlook = 'com.microsoft.Office.Outlook';
  await acknowledge({ ManagedApplicationList: { [chrome]: { Status: 'Managed' }, [outlook]: { Status: 'Managed' } } });
  const commands = device + '/commands';
  assert.equal((await api('POST', commands, {
    action: 'configureWorkApp', bundleID: chrome, allowedSites: 'intranet.example', blockedSites: [],
  }, admin)).status, 400);
  assert.equal((await api('POST', commands, {
    action: 'configureApp', bundleID: chrome, configuration: { ExistingFlag: true },
  }, admin)).status, 202);
  assert.equal((await api('POST', commands, {
    action: 'configureWorkApp', bundleID: chrome, allowedSites: ['intranet.example'], blockedSites: ['*'],
  }, admin)).status, 202);
  assert.equal((await api('POST', commands, {
    action: 'configureWorkApp', bundleID: outlook, workAccount: account,
  }, admin)).status, 202);
  reply = await api('PUT', connect, idle, credentials);
  assert.deepEqual(reply.data.Command.Settings[0], {
    Item: 'ApplicationConfiguration', Identifier: chrome,
    Configuration: { ExistingFlag: true, URLAllowlist: ['intranet.example'], URLBlocklist: ['*'] },
  });
  reply = await acknowledge({});
  assert.deepEqual(reply.data.Command.Settings[0].Configuration, {
    IntuneMAMAllowedAccountsOnly: 'Enabled', IntuneMAMUPN: account,
  });
  await acknowledge({});
  assert.deepEqual((await api('GET', device, null, admin)).data.workAppSettings.find(policy => policy.bundleID === chrome), {
    bundleID: chrome, state: 'acknowledged', allowedSites: ['intranet.example'], blockedSites: ['*'],
  });

  const retirement = await api('POST', device + '/commands', { action: 'unenroll', confirm: invite.data.id }, admin);
  assert.equal(retirement.status, 202);
  reply = await api('PUT', connect, idle, credentials);
  assert.deepEqual(reply.data.Command, { RequestType: 'RemoveProfile', Identifier: 'com.velox.mdm.enrollment' });
  await acknowledge({});
  assert.equal((await api('GET', device, null, admin)).data.enrollment, 'retired');
});
