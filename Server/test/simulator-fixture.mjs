import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { lab, openssl } from './lab.mjs';
import { readPlist } from '../protocol.mjs';

const directory = resolve(process.argv[2] ?? '.build/simulator-fixture');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const { server, api, config } = await lab(directory, Number(process.argv[3] || 18443), {
  listenHost: process.env.VELOX_QA_NETWORK_HOST,
});
const admin = { auth: config.adminToken };
const invite = await api('POST', '/api/admin/invites', { label: 'Design team iPhone' }, admin);
const devicePath = '/api/admin/devices/' + invite.data.id;
await api('PUT', devicePath + '/content', {
  catalog: [
    { id: 'work-notes', name: 'Work Notes', bundleID: 'com.example.worknotes', storeID: 1111 },
    { id: 'not-installed', name: 'Catalog Only', bundleID: 'com.example.catalogonly', storeID: 2222 },
  ],
  resources: [{ id: 'handbook', title: 'Employee handbook', url: 'https://example.org/handbook' }],
  support: { title: 'Contact IT', url: 'https://example.org/support' },
}, admin);
const welcome = await api('POST', devicePath + '/messages', { title: 'Welcome from IT', body: 'Your iPhone is ready for work.' }, admin);
writeFileSync(join(directory, 'invite.txt'), invite.data.enrollmentURL, { mode: 0o600 });

const welcomeRead = '/api/agent/messages/' + welcome.data.id + '/read';
let networkMessageScheduled = false;
function reportFixtureError(error) {
  console.error(error);
  process.exitCode = 1;
}

server.prependListener('request', (req, res) => {
  if (req.url === welcomeRead && !networkMessageScheduled) {
    res.once('finish', () => {
      if (res.statusCode !== 200 || networkMessageScheduled) return;
      networkMessageScheduled = true;
      setTimeout(() => {
        api('POST', devicePath + '/messages', { title: 'Remote update from IT', body: 'Received while the app was open.' }, admin)
          .then(response => {
            if (response.status !== 201) throw new Error('Could not publish the remote update.');
          }).catch(reportFixtureError);
      }, 3000);
    });
  }
  if (req.url !== '/api/agent/enroll') return;
  const end = res.end;
  res.end = function (body, ...args) {
    if (res.statusCode === 201) {
      const { profileURL } = JSON.parse(body);
      setTimeout(() => simulateApple(new URL(profileURL).pathname).catch(reportFixtureError), 5000);
    }
    return end.call(this, body, ...args);
  };
});

async function simulateApple(profilePath) {
  const profile = await api('GET', profilePath);
  if (profile.status !== 200) throw new Error('The simulated device could not download the signed profile.');
  writeFileSync(join(directory, 'profile.der'), profile.data, { mode: 0o600 });
  const xml = openssl(directory, 'cms', '-verify', '-inform', 'DER', '-in', 'profile.der', '-noverify');
  const [identity] = readPlist(xml).PayloadContent;
  const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
  const UDID = '00000000-3333333333333333';
  const check = await api('PUT', '/mdm/checkin', { UDID, MessageType: 'TokenUpdate',
    Topic: config.topic, Token: Buffer.alloc(32, 13), PushMagic: 'simulator-fixture' }, peer);
  if (check.status !== 200) throw new Error('The simulated MDM check-in failed.');
  const assignment = await api('PUT', devicePath + '/work-apps', {
    apps: [
      { id: 'com.apple.mobilecal', name: 'Calendar' },
      { id: 'com.apple.DocumentsApp', name: 'Files' },
      { id: 'com.apple.mobilemail', name: 'Mail' },
      { id: 'com.apple.mobilenotes', name: 'Notes' },
      { id: 'com.apple.reminders', name: 'Reminders' },
      { id: 'com.apple.shortcuts', name: 'Shortcuts' },
    ],
  }, admin);
  if (assignment.status !== 200) throw new Error('Could not publish the work app list.');
  const install = await api('POST', devicePath + '/commands', { action: 'installApp', storeID: 1111 }, admin);
  if (install.status !== 202) throw new Error('Could not queue the work app install.');
  let installed = false;
  let packet = (await api('PUT', '/mdm/connect', { UDID, Status: 'Idle' }, peer)).data;
  const fixtures = {
    DeviceInformation: { QueryResponses: { IsSupervised: true, ModelName: 'iPhone 17 Pro', OSVersion: '26.5' } },
    SecurityInfo: { SecurityInfo: { PasscodePresent: true, PasscodeCompliantWithProfiles: true } },
    ProfileList: { ProfileList: [{ PayloadIdentifier: 'com.velox.mdm.enrollment' }] },
  };
  while (packet) {
    const type = packet.Command.RequestType;
    let fields = fixtures[type];
    if (type === 'InstallApplication') {
      installed = true;
      fields = { Identifier: 'com.example.worknotes', State: 'Managed' };
    } else if (type === 'ManagedApplicationList') {
      fields = { ManagedApplicationList: {
        'com.example.preinstalled': { Status: 'Managed' },
        ...(installed ? { 'com.example.worknotes': { Status: 'Managed' } } : {}),
      } };
    }
    const response = await api('PUT', '/mdm/connect', { UDID, Status: 'Acknowledged', CommandUUID: packet.CommandUUID,
      ...fields }, peer);
    if (response.status !== 200) throw new Error('The simulated iPhone could not acknowledge ' + type);
    packet = response.data;
  }
}
console.log('Simulator fixture ready.');
