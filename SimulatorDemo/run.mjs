// Local adapter for the simulator demonstration. Installs only bundled sample apps and an optional local agent build.
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { lab, openssl } from '../Server/test/lab.mjs';
import { readPlist, writePlist } from '../Server/protocol.mjs';
import { headwindPanel } from './headwind.mjs';

process.umask(0o077);
const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const build = resolve(here, '../.build/simulator-policy-demo');
const udid = process.argv[2];
const port = Number(process.env.VELOX_SIM_PORT ?? 18579);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Use a demo port between 1024 and 65535.');
const agentBundle = 'com.velox.mdm.agent';
const agentApp = process.env.VELOX_SIM_AGENT_APP && resolve(process.env.VELOX_SIM_AGENT_APP);
if (agentApp) {
  const { stdout } = await exec('plutil', ['-convert', 'xml1', '-o', '-', join(agentApp, 'Info.plist')]);
  const info = readPlist(stdout);
  if (info.CFBundleIdentifier !== agentBundle || !info.CFBundleSupportedPlatforms?.includes('iPhoneSimulator')) {
    throw Error('VELOX_SIM_AGENT_APP must point to a Velox MDM Simulator build.');
  }
}
async function simulatorDevice() {
  const { stdout } = await exec('xcrun', ['simctl', 'list', 'devices', '-j'], { timeout: 10000 });
  return Object.values(JSON.parse(stdout).devices).flat().find(device => device.udid === udid);
}
const simulator = await simulatorDevice();
if (!simulator?.name.startsWith('Velox ') || simulator.state !== 'Booted') {
  throw Error('Pass the UDID of a booted Velox demo simulator.');
}
const sim = async (...args) => (await exec('xcrun', ['simctl', args[0], udid, ...args.slice(1)], { timeout: 240000 })).stdout.trim();
const catalog = JSON.parse(await readFile(join(here, 'catalog.json'), 'utf8'));
const managedRoles = catalog.managed.map(app => app.id);
const roles = [...managedRoles, 'personal'];
const bundle = role => 'com.velox.simdemo.' + role;
const blockable = [...catalog.system, ...managedRoles.map(bundle)];
const scoped = id => {
  const role = roles.find(r => bundle(r) === id);
  if (!role) throw Error('Only a Velox demo app can receive this command.');
  return role;
};
await mkdir(build, { recursive: true });
const directory = await mkdtemp(join(build, 'session-'));
const { api, config } = await lab(directory, 0, {
  organization: 'Velox · Simulator demo', wake: async () => 200,
  simulator: { udid, blockable },
});
const admin = { auth: config.adminToken };
async function checked(method, path, body, client = admin) {
  const result = await api(method, path, body, client);
  if (result.status >= 300) throw Error(result.data?.error || 'HTTP ' + result.status);
  return result.data;
}
async function enrollmentURL() {
  const linkDirectory = process.env.VELOX_HEADWIND_LINK_DIR;
  if (!linkDirectory) {
    return (await checked('POST', '/api/admin/invites', { label: simulator.name + ' · local adapter' })).enrollmentURL;
  }
  // A private, fresh directory connects local Headwind to this test tenant.
  await mkdir(linkDirectory, { mode: 0o700 });
  await writeFile(join(linkDirectory, 'ca.crt'), config.tls.ca, { flag: 'wx' });
  await writeFile(join(linkDirectory, 'backends.json'), JSON.stringify({
    1: { origin: config.base, token: config.adminToken },
  }), { flag: 'wx' });
  console.log('Waiting for an invitation from the local Headwind console.');
  const filename = join(linkDirectory, 'enrollment-url');
  for (;;) {
    const input = await readFile(filename, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (input.trim()) return input.trim();
    await delay(1000);
  }
}
const inviteURL = new URL(await enrollmentURL());
if (inviteURL.origin !== config.base || inviteURL.pathname !== '/enroll') {
  throw Error('Use an enrollment link issued by this local Headwind backend.');
}
const receipt = await checked('POST', '/api/agent/enroll', { code: inviteURL.searchParams.get('code') });
const deviceID = receipt.status.deviceID;
const device = '/api/admin/devices/' + deviceID;
const profile = await checked('GET', new URL(receipt.profileURL).pathname);
await writeFile(join(directory, 'enrollment.der'), profile);
const xml = openssl(directory, 'cms', '-verify', '-CAfile', 'ca.crt', '-purpose', 'any', '-inform', 'DER', '-in', 'enrollment.der');
const [identity] = readPlist(xml).PayloadContent;
const peer = { p12: Buffer.from(identity.PayloadContent), passphrase: identity.Password };
const message = (path, data) => checked('PUT', '/mdm/' + path, { UDID: udid, ...data }, peer);
await message('checkin', { MessageType: 'Authenticate', Topic: config.topic });
await message('checkin', { MessageType: 'TokenUpdate', Topic: config.topic, Token: Buffer.alloc(32, 6), PushMagic: 'local-simulator-adapter' });

const osVersion = await sim('getenv', 'SIMULATOR_RUNTIME_VERSION');
const state = { workToPersonal: true, personalToWork: true, blocked: new Set() };
let agentToken = receipt.token;
let agentManaged = false;
let nativeBlocked = [];
async function nativePolicy(mode, apps = []) {
  const result = await exec('python3', [join(here, 'native-policy.py'), udid, mode, ...apps], { timeout: 120000 });
  const reported = JSON.parse(result.stdout);
  nativeBlocked = apps;
  return reported;
}
async function container(id) {
  try { return await sim('get_app_container', id, 'data'); }
  catch (error) {
    if (/not installed|No such file|No such application|code=2\b/i.test(error.stderr || '')) return null;
    throw error;
  }
}
async function installedApplications() {
  const list = join(directory, 'installed-apps.plist');
  await writeFile(list, await sim('listapps'));
  const { stdout } = await exec('plutil', ['-convert', 'json', '-o', '-', list], { maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}
async function publish(role) {
  const dir = await container(bundle(role));
  if (!dir) return;
  const path = join(dir, 'Documents', 'VeloxPolicy.plist');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path + '.new', writePlist({ canOpen: !state.blocked.has(role),
    workToPersonal: state.workToPersonal, personalToWork: state.personalToWork }));
  await rename(path + '.new', path);
}
async function launchAgent(token) {
  await sim('keychain', 'add-root-cert', join(directory, 'ca.crt'));
  try {
    await exec('xcrun', ['simctl', 'launch', '--terminate-running-process', udid, agentBundle,
      '-com.apple.configuration.managed', `{ serverURL = "${config.base}"; agentToken = "${token}"; }`], { timeout: 240000 });
  } catch {
    throw Error('Simulator could not launch the Velox MDM companion. Check that the simulator build is installed.');
  }
}
async function apply(command) {
  switch (command.RequestType) {
    case 'DeviceInformation': return { QueryResponses: { DeviceName: simulator.name, ModelName: 'iPhone Simulator', OSVersion: osVersion, IsSupervised: false } };
    case 'ProfileList': return { ProfileList: [] };
    case 'Restrictions': {
      const result = await exec('python3', [join(here, 'native-policy.py'), udid, 'read'], { timeout: 90000 });
      return { GlobalRestrictions: JSON.parse(result.stdout) };
    }
    case 'SecurityInfo': throw Error('Hardware security reporting is unavailable in this simulator adapter.');
    case 'InstalledApplicationList': {
      const installed = await installedApplications();
      return { InstalledApplicationList: Object.entries(installed).map(([Identifier, details]) => ({
        Identifier, Name: details.CFBundleDisplayName || details.CFBundleName || Identifier,
        ...(details.CFBundleShortVersionString ? { ShortVersion: details.CFBundleShortVersionString } : {}),
      })) };
    }
    case 'ManagedApplicationList': {
      const apps = {};
      const installed = await installedApplications();
      for (const id of [...managedRoles.map(bundle), ...(agentManaged ? [agentBundle] : [])]) {
        if (Object.hasOwn(installed, id)) apps[id] = { Status: 'Managed' };
      }
      return { ManagedApplicationList: apps };
    }
    case 'InstallApplication': {
      if (command.ManifestURL === 'https://demo.invalid/agent.plist') {
        const settings = command.Configuration;
        if (!agentApp || command.InstallAsManaged !== true || settings?.serverURL !== config.base ||
            typeof settings.agentToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(settings.agentToken)) {
          throw Error('Use Install or reconnect Velox agent with a configured local Simulator build.');
        }
        await sim('install', agentApp);
        await launchAgent(settings.agentToken);
        agentToken = settings.agentToken;
        agentManaged = true;
        return {};
      }
      const role = managedRoles.find(r => command.ManifestURL === 'https://demo.invalid/' + r + '.plist');
      if (!role) throw Error('Choose one of the bundled work apps.');
      await sim('install', join(build, 'apps', role + '.app'));
      await publish(role);
      return {};
    }
    case 'RemoveApplication': {
      const role = scoped(command.Identifier);
      if (role === 'personal') throw Error('Personal Notes is outside the managed catalog.');
      if (await container(command.Identifier)) await sim('uninstall', command.Identifier);
      if (await container(command.Identifier)) throw Error('Simulator still reports the app installed.');
      return {};
    }
    case 'Settings': {
      for (const item of command.Settings) {
        const role = scoped(item.Identifier);
        if (role === 'personal' || item.Item !== 'ApplicationConfiguration' || typeof item.Configuration?.canOpen !== 'boolean') throw Error('Unsupported demo app configuration.');
        if (item.Configuration.canOpen) state.blocked.delete(role); else state.blocked.add(role);
        await publish(role);
      }
      return { Settings: command.Settings.map(item => ({ Item: item.Item, Identifier: item.Identifier, Status: 'Acknowledged' })) };
    }
    case 'InstallProfile': {
      const parsed = readPlist(Buffer.from(command.Payload));
      const [settings] = parsed.PayloadContent;
      const appPrefix = 'com.velox.simulator.appaccess.';
      if (parsed.PayloadIdentifier.startsWith(appPrefix)) {
        const id = parsed.PayloadIdentifier.slice(appPrefix.length);
        if (!blockable.includes(id) || parsed.PayloadContent.length !== 1 || settings.PayloadType !== 'com.apple.applicationaccess' ||
            !Array.isArray(settings.blockedAppBundleIDs) || settings.blockedAppBundleIDs.length !== 1 || settings.blockedAppBundleIDs[0] !== id ||
            Object.keys(settings).some(key => !key.startsWith('Payload') && key !== 'blockedAppBundleIDs')) {
          throw Error('Expected a launch restriction for one app in the Simulator catalog.');
        }
        await nativePolicy('apply', [...new Set([...nativeBlocked, id])]);
        return {};
      }
      if (parsed.PayloadIdentifier === 'com.velox.simulator.appaccess') {
        if (parsed.PayloadContent.length !== 1 || settings.PayloadType !== 'com.apple.applicationaccess' ||
            !Array.isArray(settings.blockedAppBundleIDs) ||
            Object.keys(settings).some(key => !key.startsWith('Payload') && key !== 'blockedAppBundleIDs')) {
          throw Error('Expected the demo app launch restriction profile.');
        }
        await nativePolicy('apply', settings.blockedAppBundleIDs);
        return {};
      }
      const allowed = ['allowOpenFromManagedToUnmanaged', 'allowOpenFromUnmanagedToManaged'];
      if (parsed.PayloadIdentifier !== 'com.velox.mdm.restrictions' || parsed.PayloadContent.length !== 1 ||
          settings.PayloadType !== 'com.apple.applicationaccess' || Object.keys(settings).some(k => !k.startsWith('Payload') && !allowed.includes(k))) throw Error('Only sample document-sharing restrictions are supported.');
      state.workToPersonal = settings.allowOpenFromManagedToUnmanaged ?? true;
      state.personalToWork = settings.allowOpenFromUnmanagedToManaged ?? true;
      await Promise.all(roles.map(publish));
      return {};
    }
    case 'RemoveProfile':
      if (command.Identifier.startsWith('com.velox.simulator.appaccess.')) {
        const id = command.Identifier.slice('com.velox.simulator.appaccess.'.length);
        if (!blockable.includes(id)) throw Error('This app is outside the Simulator catalog.');
        await nativePolicy('apply', nativeBlocked.filter(app => app !== id));
        return {};
      }
      if (command.Identifier === 'com.velox.simulator.appaccess') {
        await nativePolicy('restore');
        return {};
      }
      if (command.Identifier !== 'com.velox.mdm.restrictions') throw Error('Unsupported profile removal.');
      state.workToPersonal = state.personalToWork = true;
      await Promise.all(roles.map(publish));
      return {};
    default: throw Error('Unsupported simulator command: ' + command.RequestType);
  }
}
let pendingResponse = { Status: 'Idle' };
async function drain() {
  for (;;) {
    const packet = await message('connect', pendingResponse);
    if (!packet) { pendingResponse = { Status: 'Idle' }; return; }
    try {
      const response = await apply(packet.Command);
      pendingResponse = { Status: 'Acknowledged', CommandUUID: packet.CommandUUID, ...response };
    } catch (error) {
      console.error(packet.Command.RequestType, error.message);
      pendingResponse = { Status: 'Error', CommandUUID: packet.CommandUUID, ErrorChain: [{ ErrorDomain: 'VeloxSimulator', ErrorCode: 1, LocalizedDescription: error.message }] };
    }
  }
}
let tail = Promise.resolve();
function serialize(fn) { const next = tail.then(fn); tail = next.catch(() => {}); return next; }
async function command(input) {
  const { commandID } = await checked('POST', device + '/commands', input);
  await drain();
  const result = (await checked('GET', device)).commands.find(c => c.id === commandID);
  if (result?.state !== 'acknowledged') throw Error(result?.response?.errors?.[0]?.LocalizedDescription || 'Command failed');
  return { commandID, action: input.action, status: result.state };
}
const install = role => ({ action: 'installApp', manifestURL: 'https://demo.invalid/' + role + '.plist' });
function appAccess(app, blocked) {
  const apps = new Set(nativeBlocked);
  if (blocked) apps.add(app); else apps.delete(app);
  return command({ action: 'installProfile', profile: writePlist({
    PayloadType: 'Configuration', PayloadVersion: 1, PayloadIdentifier: 'com.velox.simulator.appaccess',
    PayloadDisplayName: 'Simulator app access', PayloadUUID: randomUUID(),
    PayloadContent: [{
      PayloadType: 'com.apple.applicationaccess', PayloadVersion: 1, PayloadIdentifier: 'com.velox.simulator.appaccess.rules',
      PayloadUUID: randomUUID(), blockedAppBundleIDs: [...apps],
    }],
  }) });
}
async function openApp(id, name) {
  try {
    await sim('launch', id);
    return { status: 'launched' };
  } catch (error) {
    if (error.stderr?.includes('because it is restricted')) {
      try {
        await exec('xcrun', ['simctl', 'launch', '--terminate-running-process', udid,
          bundle('notice'), '-VeloxBlockedApp', name], { timeout: 60000 });
        return { status: 'blocked', noticeShown: true };
      } catch {
        return { status: 'blocked', noticeShown: false };
      }
    }
    if (id !== 'com.apple.Maps' && !(await container(id))) return { status: 'uninstalled' };
    throw new Error('Simulator could not open the app.');
  }
}
const actions = {
  agent: async () => {
    await launchAgent(agentToken);
    return { action: 'agent', status: 'launched' };
  },
  install: () => command(install('team')),
  remove: () => command({ action: 'removeApp', bundleID: bundle('team') }),
  lock: () => appAccess(bundle('work'), true),
  unlock: () => appAccess(bundle('work'), false),
  blockMaps: () => appAccess('com.apple.Maps', true),
  allowMaps: () => appAccess('com.apple.Maps', false),
  openWork: () => openApp(bundle('work'), 'Work Files'),
  openTeam: () => openApp(bundle('team'), 'Team Inbox'),
  openPersonal: () => openApp(bundle('personal'), 'Personal Notes'),
  openMaps: () => openApp('com.apple.Maps', 'Maps'),
  restrict: () => command({ action: 'restrictions', managedToPersonal: false, personalToManaged: true }),
  reverse: () => command({ action: 'restrictions', managedToPersonal: true, personalToManaged: false }),
  allow: () => command({ action: 'removeProfile', identifier: 'com.velox.mdm.restrictions' }),
};
console.log('Installing Personal Notes on ' + simulator.name);
await nativePolicy('restore');
await sim('install', join(build, 'apps', 'notice.app'));
await sim('install', join(build, 'apps/personal.app'));
await publish('personal');
await drain();
for (const role of ['work', 'team']) {
  console.log('Installing ' + role + ' through the Velox command queue');
  await command(install(role));
}
await checked('PUT', device + '/content', { catalog: catalog.managed.map(({ id, name }) => ({
  id, bundleID: bundle(id), name, manifestURL: 'https://demo.invalid/' + id + '.plist'
})) });
const origin = 'http://127.0.0.1:' + port;
const panel = headwindPanel(resolve(here, '..'), api, admin, deviceID);
const web = createServer(async (req, res) => {
  try {
    if (req.headers.host !== '127.0.0.1:' + port) { res.writeHead(403).end(); return; }
    res.setHeader('Cache-Control','no-store');
    if (req.method === 'GET' && req.url === '/status') {
      const device = await simulatorDevice().catch(() => undefined);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ simulator: udid, name: simulator.name, booted: device?.state === 'Booted' }));
      return;
    }
    if (req.url.startsWith('/headwind/')) { await panel(req, res, origin); return; }
    if (req.method === 'GET' && req.url === '/') {
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.end(await readFile(join(here, 'controls.html'))); return;
    }
    if (req.method === 'POST' && req.headers['x-velox-demo'] === '1' &&
        (!req.headers.origin || req.headers.origin === origin) && req.url.startsWith('/action/')) {
      const name = req.url.slice(8);
      if (!Object.hasOwn(actions, name)) { res.writeHead(404).end(); return; }
      const result = await serialize(actions[name]);
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(result)); return;
    }
    res.writeHead(404).end();
  } catch (error) { res.writeHead(500).end(error.message); }
});
web.on('error', e => { console.error(e.message); process.exit(1); });
web.listen(port, '127.0.0.1', () => console.log('Demo console ready at ' + origin));
setInterval(() => { if (!backgroundBusy) {
  backgroundBusy = true;
  serialize(drain).catch(e => console.error(e.message)).finally(() => { backgroundBusy = false; });
} }, 2500);
let backgroundBusy = false;
