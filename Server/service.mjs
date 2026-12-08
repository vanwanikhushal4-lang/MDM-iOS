import { timingSafeEqual, randomUUID } from 'node:crypto';
import { createServer } from 'node:https';
import { issueProfile, sendWake, sendWorkFocusWake } from './credentials.mjs';
import { RequestError, appAccessDeclaration, appLaunchProfileCommand, buildCommand, httpsURL, identifier, managedInstall, readPlist, requireValue,
  requireUserLicensedApp, simulatorAppAccessCommand, softwareDeclaration, string, veloxAppID, workAppsProfileCommand } from './protocol.mjs';
import { digest, now, openStore, secret } from './store.mjs';
import { automatedEnrollment } from './automated-enrollment.mjs';
import { userEnrollment } from './user-enrollment.mjs';
import { appLicenses } from './app-licenses.mjs';
import { fleetPolicies } from './fleet-policies.mjs';
import { appArtwork, appStoreSearch, workAppArtwork } from './app-artwork.mjs';
import { declarativeApps, supportsDeclarativeApps } from './declarative-apps.mjs';
import { workMail } from './work-mail.mjs';

const statusValues = new Set(['Idle', 'Acknowledged', 'Error', 'CommandFormatError', 'NotNow']);
const formats = { json: 'application/json; charset=utf-8', plist: 'application/xml; charset=utf-8' };
const json = (value, fallback = null) => value ? JSON.parse(value) : fallback;
const authenticatedToken = /^Bearer ([a-zA-Z0-9_-]{43,128})$/;
const enrollmentSecret = /^[A-Za-z0-9_-]{43}$/;
const appAccessConfiguration = 'velox.app-access.configuration';
const workAppsConfiguration = 'velox.work-apps.configuration';
const workAppsActivation = 'velox.work-apps.activation';
const workFocusStates = new Set(['active', 'off', 'permissionRequired']);
const workFocusUUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const focusPermissionProbeInterval = 30 * 60_000;
const focusPermissionRetryInterval = 60_000;
const appPushTokenPattern = /^(?:[a-f0-9]{2}){8,256}$/;
const maxBody = 768 * 1024;
const chromeBundle = 'com.google.chrome.ios';
const outlookBundle = 'com.microsoft.office.outlook';

function chromeURLPatterns(values) {
  requireValue(Array.isArray(values) && values.length <= 1000, 'Enter up to 1,000 website rules per list.');
  return [...new Set(values.map(value => string(value, 'website rule', 2048)))];
}

function send(res, status = 200, value, type = formats.json) {
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(value === undefined ? undefined : type === formats.json ? JSON.stringify(value) : value);
}

async function body(req, limit = maxBody) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    requireValue(length <= limit, 'Request is too large.', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJSON(req) {
  const data = await body(req);
  if (data.length === 0) return {};
  let value;
  try { value = JSON.parse(data); } catch { throw new RequestError(400, 'Invalid JSON request.'); }
  requireValue(value && Object.getPrototypeOf(value) === Object.prototype, 'Expected a JSON object.');
  return value;
}

function ddmManifest(device, appAccess, workApps, addManagedApps) {
  const configuration = json(device.update_policy);
  const result = { Declarations: {
    Activations: [], Assets: [], Configurations: [], Management: [],
  } };
  const declarations = new Map();
  function add(type, key, declaration) {
    const { Identifier, ServerToken } = declaration;
    result.Declarations[key].push({ Identifier, ServerToken });
    declarations.set(`${type}/${Identifier}`, declaration);
  }
  if (configuration) {
    const statusType = 'com.apple.configuration.management.status-subscriptions';
    const statusToken = digest(JSON.stringify([device.ddm_token, statusType]));
    const activation = {
      Type: 'com.apple.activation.simple', Identifier: 'velox.update.activation', ServerToken: statusToken,
      Payload: { StandardConfigurations: ['velox.update.configuration', 'velox.update.status'] },
    };
    const status = {
      Type: statusType, Identifier: 'velox.update.status', ServerToken: statusToken,
      Payload: { StatusItems: [
        { Name: 'softwareupdate.install-state' }, { Name: 'softwareupdate.failure-reason' },
        { Name: 'device.operating-system.version' }, { Name: 'device.operating-system.build-version' },
      ] },
    };
    const policy = {
      Type: 'com.apple.configuration.softwareupdate.enforcement.specific', Identifier: 'velox.update.configuration',
      ServerToken: device.ddm_token, Payload: configuration,
    };
    add('activation', 'Activations', activation);
    add('configuration', 'Configurations', policy);
    add('configuration', 'Configurations', status);
  }
  if (appAccess?.policy) {
    const statusID = 'velox.app-access.status';
    add('activation', 'Activations', {
      Type: 'com.apple.activation.simple', Identifier: 'velox.app-access.activation', ServerToken: appAccess.token,
      Payload: { StandardConfigurations: [appAccessConfiguration, statusID] },
    });
    add('configuration', 'Configurations', {
      Type: 'com.apple.configuration.app.settings', Identifier: appAccessConfiguration, ServerToken: appAccess.token,
      Payload: json(appAccess.policy),
    });
    add('configuration', 'Configurations', {
      Type: 'com.apple.configuration.management.status-subscriptions', Identifier: statusID, ServerToken: appAccess.token,
      Payload: { StatusItems: [{ Name: 'management.declarations' }] },
    });
  }
  if (workApps) {
    const statusID = 'velox.work-apps.status';
    const token = workApps.revision;
    add('activation', 'Activations', {
      Type: 'com.apple.activation.simple', Identifier: workAppsActivation, ServerToken: token,
      Payload: { StandardConfigurations: workApps.restricted ? [statusID, workAppsConfiguration] : [statusID] },
    });
    add('configuration', 'Configurations', {
      Type: 'com.apple.configuration.management.status-subscriptions', Identifier: statusID, ServerToken: token,
      Payload: { StatusItems: [{ Name: 'management.declarations' }] },
    });
    if (workApps.restricted) {
      add('configuration', 'Configurations', {
        Type: 'com.apple.configuration.app.settings', Identifier: workAppsConfiguration, ServerToken: token,
        Payload: appAccessDeclaration({ allowedApps: [veloxAppID, ...json(workApps.apps).map(app => app.id)] }),
      });
    }
  }
  addManagedApps(add);
  result.DeclarationsToken = digest(JSON.stringify([device.ddm_token, appAccess?.token, result.Declarations]));
  return { result, declarations };
}

export function createService(config) {
  const store = openStore(config.dbPath, config.storageKey);
  const { db } = store;
  const agentOnly = config.agentOnly === true;
  const incompatible = agentOnly ?
    db.prepare("SELECT 1 FROM devices WHERE phase = 'enrolled' OR fingerprint IS NOT NULL LIMIT 1").get() :
    db.prepare("SELECT 1 FROM devices WHERE phase = 'paired' LIMIT 1").get();
  if (incompatible) {
    db.close();
    throw new Error('Use a separate database for Velox agent pairing and Apple MDM.');
  }
  const ade = agentOnly ? null : automatedEnrollment(config, store);
  const byod = agentOnly ? null : userEnrollment(config, store);
  const licenses = agentOnly ? null : appLicenses(config.appsBooks, store);
  const iconsFor = appArtwork(config.appArtworkFetch, config.appStoreCountry);
  const workAppIcons = workAppArtwork(config.appArtworkFetch);
  const mail = workMail(config, store);
  const searchStore = appStoreSearch(config.appArtworkFetch, config.appStoreCountry);
  const managedApps = declarativeApps(store);
  const userForDevice = db.prepare('SELECT * FROM user_enrollments WHERE device = ?');
  const workAccessForDevice = db.prepare(`SELECT w.enabled, w.command AS commandID, c.state
    FROM agent_work_access w JOIN commands c ON c.id = w.command WHERE w.device = ?`);
  const appAccessForDevice = db.prepare('SELECT policy, token, updated, observed FROM app_access WHERE device = ?');
  const lastManagedAppsReport = db.prepare(`SELECT MAX(json_extract(response, '$.receivedAt')) AS observed
    FROM commands WHERE device = ? AND action = 'apps' AND state = 'acknowledged'`);
  const installReceipts = db.prepare(`SELECT response FROM commands WHERE device = ? AND state = 'acknowledged'
    AND (action = 'installApp' OR action LIKE 'licensedInstall:%' OR action LIKE 'catalog:%')
    AND json_extract(response, '$.app.operation') = 'install'`);
  const installedAppsForDevice = db.prepare('SELECT observed, apps FROM installed_app_inventory WHERE device = ?');
  const workAppsForDevice = db.prepare(`SELECT w.*, c.state AS commandState
    FROM work_app_policies w JOIN commands c ON c.id = w.command WHERE w.device = ? AND w.transport IN ('profile', 'declaration')`);
  const workAppAssignment = db.prepare('SELECT apps, revision FROM work_app_assignments WHERE device = ?');
  const focusDemoForDevice = db.prepare('SELECT * FROM work_focus_demo WHERE device = ?');
  const appLaunchProfiles = db.prepare(`SELECT p.bundle, p.requested, p.applied, p.command, c.state
    FROM app_launch_profiles p JOIN commands c ON c.id = p.command WHERE p.device = ?`);
  const appLaunchProfile = db.prepare(`SELECT p.requested, p.applied, p.command, c.state
    FROM app_launch_profiles p JOIN commands c ON c.id = p.command WHERE p.device = ? AND p.bundle = ?`);
  const adminDigest = Buffer.from(digest(config.adminToken), 'hex');
  const wake = config.wake ?? (push => sendWake(config, push));
  const wakeWorkFocus = config.wakeWorkFocus ?? (config.workFocusAPNs &&
    ((token, alerts, fleetPolicy) => sendWorkFocusWake(config.workFocusAPNs, token, veloxAppID, alerts, fleetPolicy)));
  const fleet = fleetPolicies(store, config, { physicalAppAccess, isSimulator, wakeWorkFocus, iconsFor });
  if (!agentOnly) fleet.restore();
  const focusAlertRetries = new Map();
  const focusPermissionProbes = new Map();
  let sending = false;

  function isSimulator(udid, inventory = {}) {
    return (config.simulator != null && config.simulator.udid === udid) ||
      /^(iPhone|iPad) Simulator$/.test(inventory.ModelName ?? inventory.ProductName ?? '');
  }

  function physicalAppAccess(device, inventory, user) {
    const version = Number(String(inventory.OSVersion ?? '').split('.')[0]);
    return !user && inventory.IsSupervised === true && version >= 18 &&
      /^i(?:Phone|Pad)/.test(inventory.ModelName ?? inventory.ProductName ?? '') &&
      !isSimulator(device.udid, inventory);
  }

  function queueDeclarativeAppAccess(id, action, policy) {
    db.prepare(`INSERT INTO app_access(device, policy, token, updated) VALUES(?, ?, ?, ?)
      ON CONFLICT(device) DO UPDATE SET policy=excluded.policy, token=excluded.token, updated=excluded.updated, observed=NULL`)
      .run(id, policy ? JSON.stringify(policy) : null, randomUUID(), now());
    return store.queue(id, action, { RequestType: 'DeclarativeManagement' });
  }

  function queueAppLaunchChange(device, inventory, user, input) {
    requireValue(physicalAppAccess(device, inventory, user), 'App launch controls require a supervised iPhone or iPad.', 409);
    const bundle = identifier(input.bundleID);
    const blocked = input.blocked;
    requireValue(typeof blocked === 'boolean', 'Choose whether to block this app.');
    const workApps = workAppsForDevice.get(device.id);
    requireValue(!blocked || !workApps?.restricted ||
      ![veloxAppID, ...json(workApps.apps).map(app => app.id)].includes(bundle),
    'Remove this app from Work apps before blocking it.', 409);
    const prior = appLaunchProfile.get(device.id, bundle);
    const pending = prior && ['queued', 'sent', 'deferred'].includes(prior.state);
    if (pending) {
      requireValue(prior.requested === Number(blocked), 'Wait for the pending app launch policy to finish.', 409);
      return prior.command;
    }
    if (Number(String(inventory.OSVersion).split('.')[0]) < 27 || prior?.applied) {
      if (prior?.state === 'acknowledged' && prior.applied === Number(blocked)) return prior.command;
      requireValue(blocked || prior?.applied, 'This app has no Velox launch block to remove.', 409);
      const command = appLaunchProfileCommand(digest(bundle).slice(0, 32), bundle, blocked, config.organization);
      const commandID = store.queue(device.id, 'deviceAppAccess', command);
      db.prepare(`INSERT INTO app_launch_profiles(device, bundle, requested, command) VALUES(?, ?, ?, ?)
        ON CONFLICT(device, bundle) DO UPDATE SET requested=excluded.requested, command=excluded.command`)
        .run(device.id, bundle, Number(blocked), commandID);
      return commandID;
    }
    const policy = json(appAccessForDevice.get(device.id)?.policy, {});
    const allowed = { ...policy.Allowed };
    const denied = (allowed.DeniedApps ?? []).filter(app => app.AppIdentifier !== bundle);
    if (blocked) denied.push({ AppIdentifier: bundle });
    requireValue(denied.length <= 200, 'This policy supports up to 200 app identifiers.');
    if (denied.length) allowed.DeniedApps = denied;
    else delete allowed.DeniedApps;
    if (Object.keys(allowed).length) policy.Allowed = allowed;
    else delete policy.Allowed;
    return queueDeclarativeAppAccess(device.id, 'deviceAppAccess', Object.keys(policy).length ? policy : null);
  }

  function isAdmin(req) {
    const token = req.headers.authorization?.match(authenticatedToken)?.[1];
    return token && timingSafeEqual(adminDigest, Buffer.from(digest(token), 'hex'));
  }

  function agent(req) {
    const token = req.headers.authorization?.match(authenticatedToken)?.[1];
    const device = token && db.prepare('SELECT * FROM devices WHERE agent = ? OR managed_agent = ?').get(digest(token), digest(token));
    requireValue(device, 'Invalid or expired agent session.', 401);
    return device;
  }

  function queueWorkAccess(device, enabled) {
    requireValue(device.phase === 'paired', 'Pair Velox on the device before sending a command.', 409);
    requireValue(typeof enabled === 'boolean', 'Choose whether work access is enabled.');
    const previous = workAccessForDevice.get(device.id);
    if (previous && previous.enabled === Number(enabled)) return previous.commandID;
    if (previous?.state === 'queued') {
      db.prepare("UPDATE commands SET state = 'canceled' WHERE id = ?").run(previous.commandID);
    }
    const commandID = randomUUID();
    db.prepare("INSERT INTO commands(id,device,action,body,state,created) VALUES(?,?,'agentWorkAccess','','queued',?)")
      .run(commandID, device.id, now());
    db.prepare(`INSERT INTO agent_work_access(device, enabled, command) VALUES(?,?,?)
      ON CONFLICT(device) DO UPDATE SET enabled=excluded.enabled, command=excluded.command`)
      .run(device.id, Number(enabled), commandID);
    return commandID;
  }

  function workAppsStatus(policy) {
    if (!policy) return null;
    let state = 'pending';
    if (policy.commandState === 'error' || policy.observed === 'rejected') state = 'rejected';
    else if (policy.transport === 'declaration' ? policy.observed === 'applied' : policy.commandState === 'acknowledged') {
      state = policy.restricted ? 'active' : 'off';
    }
    return {
      apps: json(policy.apps), restricted: Boolean(policy.restricted), revision: policy.revision, commandID: policy.command, state,
    };
  }

  function queueWorkApps(device, inventory, user, input) {
    const previous = workAppsForDevice.get(device.id);
    const restricted = input.restricted;
    requireValue(typeof restricted === 'boolean', 'Choose whether to restrict apps.');
    requireValue(physicalAppAccess(device, inventory, user), 'Work apps restriction requires a supervised iPhone or iPad.', 409);
    const previousStatus = workAppsStatus(previous);
    if (!restricted && !previous?.restricted && previousStatus?.state !== 'rejected') {
      requireValue(previous, 'There is no Work apps restriction to remove.', 409);
      return previous.command;
    }

    let apps = json(previous?.apps, []);
    if (restricted) {
      requireValue(Array.isArray(input.apps) && input.apps.length > 0 && input.apps.length <= 199,
        'Select at least one work app within the policy limit.');
      apps = input.apps.map(item => {
        const id = identifier(item?.id);
        requireValue(id !== veloxAppID, 'Velox is included automatically.');
        return { id, name: string(item.name, 'app name', 100), ...(item.openURL ? { openURL: httpsURL(item.openURL) } : {}) };
      });
      const ids = [veloxAppID, ...apps.map(app => app.id)];
      const allowed = json(appAccessForDevice.get(device.id)?.policy)?.Allowed;
      const blocks = appLaunchProfiles.all(device.id).filter(row => row.applied || row.requested && row.state !== 'error');
      requireValue(ids.every(id => (!allowed?.AllowedApps || allowed.AllowedApps.some(app => app.AppIdentifier === id)) &&
        !allowed?.DeniedApps?.some(app => app.AppIdentifier === id) && !blocks.some(row => row.bundle === id)),
      'Resolve the existing app access policy before publishing this list.', 409);
      requireValue(new Set(apps.map(app => app.id)).size === apps.length, 'Select each work app once.');
    }
    const encoded = JSON.stringify(apps);
    if (previous?.restricted === Number(restricted) && previous.apps === encoded && previousStatus.state !== 'rejected') return previous.command;

    const transport = previous && previousStatus.state !== 'off' ? previous.transport
      : Number(String(inventory.OSVersion).split('.')[0]) >= 27 ? 'declaration' : 'profile';
    const revision = randomUUID();
    if (previous) {
      db.prepare("UPDATE commands SET state = 'canceled' WHERE id = ? AND state IN ('queued', 'deferred')")
        .run(previous.command);
    }
    const command = store.queue(device.id, 'workAppsPolicy', transport === 'declaration' ? { RequestType: 'DeclarativeManagement' } :
      workAppsProfileCommand(apps.map(app => app.id), restricted, config.organization));
    db.prepare(`INSERT INTO work_app_policies(device, apps, restricted, transport, revision, updated, command)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(device) DO UPDATE SET apps=excluded.apps, restricted=excluded.restricted,
      transport=excluded.transport, revision=excluded.revision, observed=NULL,
      updated=excluded.updated, command=excluded.command`)
      .run(device.id, encoded, Number(restricted), transport, revision, now(), command);
    return command;
  }

  function peer(req) {
    const fingerprint = req.socket.getPeerCertificate?.().fingerprint256;
    requireValue(req.socket.authorized && fingerprint, 'A valid device identity certificate is required.', 403);
    const device = db.prepare("SELECT * FROM devices WHERE fingerprint = ? AND phase != 'retired'").get(fingerprint);
    requireValue(device, 'Enrollment identity is unknown or retired.', 403);
    return device;
  }

  async function pump() {
    if (sending) return;
    sending = true;
    try {
      ade?.prune();
      byod?.prune();
      const devices = db.prepare(`SELECT id, push, push_after FROM devices WHERE phase = 'enrolled' AND push IS NOT NULL
        AND push_after <= ? AND EXISTS (SELECT 1 FROM commands c WHERE c.device = devices.id AND
          (c.state IN ('queued','sent') OR (c.state = 'deferred' AND c.retry_after <= ?)))
        ORDER BY push_after LIMIT 20`).all(Date.now(), Date.now());
      await Promise.all(devices.map(async device => {
        const push = JSON.parse(store.unseal(device.push));
        const attemptUntil = Date.now() + 15_000;
        const claim = db.prepare('UPDATE devices SET push_after = ? WHERE id = ? AND push = ? AND push_after = ?')
          .run(attemptUntil, device.id, device.push, device.push_after);
        if (!claim.changes) return;
        let result;
        try { result = await wake(push); } catch { result = null; }
        const code = Number.isInteger(result) && result >= 100 && result <= 599 ? result : null;
        const delay = code === 410 ? 24 * 60 * 60_000 : code === 200 ? 5 * 60_000 : 60_000;
        store.atomic(() => {
          db.prepare(`INSERT INTO mdm_push_receipts(device, observed, status)
            SELECT id, ?, ? FROM devices WHERE id = ? AND push = ?
            ON CONFLICT(device) DO UPDATE SET observed = excluded.observed, status = excluded.status`)
            .run(now(), code, device.id, device.push);
          const nextAppCheck = code === 200 ? store.nextAppStatusCheck(device.id) : null;
          const time = Date.now();
          const nextWake = nextAppCheck ? Math.min(time + delay, Math.max(time + 15_000, nextAppCheck)) : time + delay;
          db.prepare('UPDATE devices SET push_after = ? WHERE id = ? AND push = ? AND push_after = ?')
            .run(nextWake, device.id, device.push, attemptUntil);
        });
        if (code !== 200) console.warn(`MDM wake pending for ${device.id} (APNs ${code || 'unavailable'}).`);
      }));
    } finally {
      sending = false;
    }
  }

  function assignmentRevision(deviceID, assignment, apps) {
    return apps.length ? assignment.revision ?? digest(deviceID + ':' + assignment.apps) : null;
  }

  function focusAppsReady(report, revision, apps) {
    return Boolean(revision && (report.consoleApps ? apps.length <= 50 : report.confirmedRevision === revision));
  }

  function queueFocusDemo(device, enabled) {
    requireValue(config.workFocusDemo === true && !agentOnly, 'The Lockdown Mode demo is disabled.', 409);
    requireValue(typeof enabled === 'boolean', 'Choose whether Lockdown Mode is on.');
    const report = json(device.reported, {}).workFocus;
    requireValue(!report?.permissionLostAt, 'Screen Time access was lost. Reconnect app control from Velox on this device.', 409);
    requireValue(report?.demoConsent && report.state !== 'permissionRequired', 'Allow console control on the test iPhone first.', 409);
    const assignment = workAppAssignment.get(device.id);
    const apps = json(assignment?.apps, []);
    const revision = assignmentRevision(device.id, assignment, apps);
    requireValue(!enabled || focusAppsReady(report, revision, apps), report.consoleApps
      ? 'Assign between 1 and 50 work apps before turning on Lockdown Mode.'
      : 'Confirm the published work apps on the test iPhone first.', 409);
    const previous = focusDemoForDevice.get(device.id);
    if (previous?.state === 'queued' && previous.enabled === Number(enabled) &&
        previous.consent === report.demoConsent && previous.revision === revision) return previous.command;
    const command = randomUUID();
    db.prepare(`INSERT INTO work_focus_demo(device,command,enabled,consent,revision,state) VALUES(?,?,?,?,?,'queued')
      ON CONFLICT(device) DO UPDATE SET command=excluded.command,enabled=excluded.enabled,
        consent=excluded.consent,revision=excluded.revision,state=excluded.state`)
      .run(device.id, command, Number(enabled), report.demoConsent, revision);
    return command;
  }

  async function sendFocusWake(id, command, retry = false) {
    const pending = focusDemoForDevice.get(id);
    if (pending?.command !== command || pending.state !== 'queued') return;
    const device = store.details(id);
    const report = json(device.reported, {}).workFocus;
    if (!config.workFocusDemo || device.phase !== 'enrolled' || !report?.appPushToken || report.demoConsent !== pending.consent) return;
    const alerts = report.focusAlerts === true;
    if (retry && !alerts) return;
    if (alerts && !retry) {
      clearTimeout(focusAlertRetries.get(id));
      const timeout = setTimeout(() => {
        focusAlertRetries.delete(id);
        void sendFocusWake(id, command, true);
      }, config.workFocusAlertRetryDelay ?? 8_000);
      timeout.unref();
      focusAlertRetries.set(id, timeout);
    }
    try {
      const status = await wakeWorkFocus(store.unseal(report.appPushToken), alerts);
      if (status !== 200) console.warn('Lockdown Mode notification returned APNs status %s.', status);
    } catch {
      console.warn('Lockdown Mode notification could not reach APNs.');
    }
  }

  async function requestFocusPermissionCheck(id, token, interval) {
    const time = Date.now();
    if (time - (focusPermissionProbes.get(id) ?? -Infinity) < interval) return 'recent';
    focusPermissionProbes.set(id, time);
    if (await wakeWorkFocus(store.unseal(token), false) !== 200) throw new Error('APNs rejected the permission check.');
    return 'requested';
  }

  async function probeFocusPermissions() {
    if (!config.workFocusDemo || !wakeWorkFocus) return;
    const time = Date.now();
    const stale = new Date(time - focusPermissionProbeInterval).toISOString();
    const candidates = db.prepare(`SELECT id, json_extract(reported, '$.workFocus.appPushToken') AS token
      FROM devices WHERE phase = 'enrolled' AND last_agent <= ?
      AND (json_extract(reported, '$.workFocus.demoConsent') IS NOT NULL OR
           json_extract(reported, '$.workFocus.permissionLostAt') IS NOT NULL)
      AND json_extract(reported, '$.workFocus.appPushToken') IS NOT NULL`).all(stale);
    for (const [id, lastProbe] of focusPermissionProbes) {
      if (time - lastProbe >= focusPermissionProbeInterval) focusPermissionProbes.delete(id);
    }
    await Promise.all(candidates.map(async ({ id, token }) => {
      try {
        await requestFocusPermissionCheck(id, token, focusPermissionProbeInterval);
      } catch {
        console.warn('Could not send a Lockdown Mode permission check.');
      }
    }));
  }

  function installedWorkAppStatus(device, user, catalog, assignedApps, appStates, internal) {
    if (!internal && (agentOnly || device.phase !== 'enrolled')) return { installedWorkApps: [] };
    const installed = !user && installedAppsForDevice.get(device.id);
    const installedApps = json(installed?.apps);
    const managedAppsReportedAt = device.apps && lastManagedAppsReport.get(device.id).observed;
    const declarativeApps = managedApps.view(managedApps.rows(device.id));
    const required = new Map(declarativeApps.filter(app => app.payload && app.configurationState === 'active' &&
      app.status?.state === 'managed').map(app => [app.bundleID, app.status]));
    const receipts = !agentOnly && device.phase === 'enrolled'
      ? installReceipts.all(device.id).map(({ response }) => JSON.parse(response)) : [];
    const confirmed = new Set(Object.keys(appStates).filter(bundle => appStates[bundle].Status === 'Managed'));
    for (const bundle of required.keys()) confirmed.add(bundle);
    for (const app of declarativeApps) {
      if (app.status?.state === 'removed') confirmed.delete(app.bundleID);
    }

    const artworkIDs = !agentOnly && device.phase === 'enrolled' ? [
      ...(internal ? (installedApps || []).filter(app => app.storeApp || app.deviceLicensed).map(app => app.bundleID) : []),
      ...(internal ? catalog.filter(app => app.storeID).map(app => app.bundleID) : []),
      ...(internal && user ? [chromeBundle, outlookBundle] : []),
      ...receipts.map(receipt => receipt.app.bundleID).filter(Boolean),
      ...(receipts.some(({ app }) => !app.bundleID && app.storeID) ? confirmed : []),
    ] : [];
    const { appIcons, appIconsLoading, appStoreDetails } = iconsFor(artworkIDs);
    const byStoreID = new Map([...confirmed].map(bundle => [appStoreDetails[bundle.toLowerCase()]?.storeID, bundle]));
    const matched = new Set();
    for (const receipt of receipts) {
      const bundle = receipt.app.bundleID ?? (receipt.app.storeID && byStoreID.get(receipt.app.storeID));
      if (!bundle || bundle.toLowerCase() === veloxAppID || !confirmed.has(bundle)) continue;
      const observed = required.get(bundle)?.observed ?? managedAppsReportedAt;
      if (observed && observed >= receipt.receivedAt) matched.add(bundle);
    }
    const installedWorkApps = [...matched].map(bundleID => {
      const key = bundleID.toLowerCase();
      const entry = catalog.find(app => app.bundleID.toLowerCase() === key);
      const assigned = assignedApps.find(app => app.id.toLowerCase() === key);
      const name = appStoreDetails[key]?.name ?? required.get(bundleID)?.name ??
        installedApps?.find(app => app.bundleID === bundleID)?.name ?? entry?.name ?? assigned?.name ?? bundleID;
      const openURL = assigned?.openURL ?? entry?.openURL;
      const appStoreIcon = appIcons[key];
      const iconPath = !internal && appStoreIcon ? workAppIcons.path(appStoreIcon) : null;
      const iconURL = iconPath ? config.base + iconPath : appStoreIcon;
      return { bundleID, name, ...(openURL ? { openURL } : {}), ...(iconURL ? { iconURL } : {}) };
    }).sort((a, b) => a.name.localeCompare(b.name) || a.bundleID.localeCompare(b.bundleID));
    return {
      installedWorkApps,
      ...(internal ? { appIcons, appIconsLoading, managedAppsReportedAt, declarativeApps,
        ...(!user ? { installedApps, lastAppInventory: installed?.observed ?? null } : {}),
      } : {}),
    };
  }

  function publicStatus(device, internal = false) {
    const user = userForDevice.get(device.id);
    const content = db.prepare('SELECT * FROM content WHERE device = ?').get(device.id);
    const inventory = json(device.inventory, {});
    const security = json(device.security, {});
    const profiles = json(device.profiles, []);
    const appStates = json(device.apps, {});
    const catalog = json(content?.catalog, []);
    const visible = internal || device.phase !== 'retired';
    const workAccess = device.phase === 'paired' && workAccessForDevice.get(device.id);
    const showWork = visible && (internal || workAccess?.enabled !== 0);
    const agentReport = json(device.reported, {});
    const workApps = visible && !agentOnly ? workAppsStatus(workAppsForDevice.get(device.id)) : null;
    const assignedWorkApps = showWork && !agentOnly
      ? workAppAssignment.get(device.id) : null;
    const assignedApps = json(assignedWorkApps?.apps, []);
    const workAppRevision = assignmentRevision(device.id, assignedWorkApps, assignedApps);
    const workFocusReport = internal && !agentOnly && device.phase === 'enrolled' ? agentReport.workFocus : null;
    const focusDemoAvailable = config.workFocusDemo === true && !agentOnly && device.phase === 'enrolled';
    const focusDemo = focusDemoAvailable ? focusDemoForDevice.get(device.id) : null;
    const focusConsent = agentReport.workFocus?.demoConsent;
    const inbox = visible ? db.prepare(`SELECT id, title, body, created, read_at AS readAt FROM messages
      WHERE device = ? AND deleted = 0 ORDER BY created DESC, rowid DESC LIMIT 100`).all(device.id) : [];
    for (const item of inbox) {
      item.replies = db.prepare('SELECT id, body, created FROM replies WHERE message = ? ORDER BY created, rowid').all(item.id);
    }
    return {
      deviceID: device.id, label: device.label, organization: config.organization,
      enrollment: device.phase, lastCheckIn: device.last_seen,
      ...(user ? { enrollmentType: user.mode === 'ADDE' ? 'account-device' : 'user',
        ...(internal ? { managedAccount: user.account } : {}) } : {}),
      model: inventory.ModelName ?? inventory.ProductName ?? (agentOnly ? agentReport.model : null) ?? null,
      osVersion: inventory.OSVersion ?? (agentOnly ? agentReport.osVersion : null) ?? null,
      supervised: typeof inventory.IsSupervised === 'boolean' ? inventory.IsSupervised : null,
      passcode: typeof security.PasscodePresent === 'boolean' ? security.PasscodePresent : null,
      passcodeCompliant: user ? (typeof security.PasscodeCompliant === 'boolean' ? security.PasscodeCompliant : null)
        : (typeof security.PasscodeCompliantWithProfiles === 'boolean' ? security.PasscodeCompliantWithProfiles : null),
      profileCount: device.profiles ? profiles.length : null,
      ...(agentOnly ? { agentOnly: true, workAccess: workAccess ? {
        enabled: Boolean(workAccess.enabled), commandID: workAccess.commandID, state: workAccess.state,
      } : null } : {}),
      ...installedWorkAppStatus(device, user, catalog, assignedApps, appStates, internal),
      ...(mail && device.phase === 'enrolled' ? { workMail: mail.state(device) } : {}),
      catalog: showWork ? catalog.map(app => {
        const command = db.prepare('SELECT state FROM commands WHERE device = ? AND action = ? ORDER BY rowid DESC LIMIT 1')
          .get(device.id, 'catalog:' + app.id);
        const inQueue = command && ['queued', 'sent', 'deferred'].includes(command.state);
        const state = inQueue ? 'Queued' : appStates[app.bundleID]?.Status ?? (command?.state === 'error' ? 'Failed' : null);
        return { ...app, state };
      }) : [],
      resources: showWork ? json(content?.resources, []) : [], support: visible ? json(content?.support) : null,
      ...(internal ? { locationSharingEnabled: content?.allow_location === 1 } : {}),
      canShareLocation: device.phase === 'enrolled' && content?.allow_location === 1,
      workApps, assignedWorkApps: assignedApps, workAppRevision,
      ...(focusDemoAvailable && internal ? { workFocusDemo: {
        optedIn: Boolean(focusConsent),
        permissionCheckAvailable: Boolean(wakeWorkFocus && agentReport.workFocus?.appPushToken &&
          (focusConsent || agentReport.workFocus?.permissionLostAt)),
        permissionLostAt: agentReport.workFocus?.permissionLostAt ?? null,
        ready: Boolean(focusConsent && focusAppsReady(agentReport.workFocus, workAppRevision, assignedApps)),
        consoleApps: Boolean(focusConsent && agentReport.workFocus.consoleApps),
        backgroundPushReady: Boolean(wakeWorkFocus && focusConsent && agentReport.workFocus.appPushToken),
        focusAlerts: Boolean(wakeWorkFocus && focusConsent && agentReport.workFocus.appPushToken && agentReport.workFocus.focusAlerts),
        state: focusDemo?.state ?? null,
        enabled: focusDemo ? Boolean(focusDemo.enabled) : null,
      } } : {}),
      ...(focusDemoAvailable && !internal ? { fleetPolicy: fleet.agentPolicy(device), workFocusDemoAvailable: true,
        workFocusCommand: focusDemo?.state === 'queued' && focusDemo.consent === focusConsent ? {
          id: focusDemo.command, enabled: Boolean(focusDemo.enabled), consent: focusDemo.consent, revision: focusDemo.revision,
        } : null,
      } : {}),
      ...(internal ? { workFocus: workFocusReport ? {
        state: workFocusReport.state,
        reportedAt: device.last_agent,
        selectionConfirmed: workFocusReport.state === 'active' && workAppRevision != null &&
          workFocusReport.confirmedRevision === workAppRevision,
        ...(workFocusReport.notificationConfirmed ? { notificationConfirmed: true } : {}),
      } : null } : {}),
      lastLocationShare: visible ? json(device.shared_location)?.at ?? null : null, inbox,
    };
  }

  function invitedDevice(code) {
    requireValue(typeof code === 'string' && enrollmentSecret.test(code), 'Invalid enrollment link.');
    const device = db.prepare("SELECT * FROM devices WHERE invite = ? AND invite_until >= ? AND phase = 'pending'")
      .get(digest(code), Date.now());
    requireValue(device, 'This invitation has expired or was already used.', 410);
    return device;
  }

  async function deployEnrollment(req, res) {
    const { code } = await readJSON(req);
    const device = invitedDevice(code);
    const token = secret();
    if (agentOnly) {
      const paired = db.prepare(`UPDATE devices SET invite = NULL, agent = ?, phase = 'paired'
        WHERE id = ? AND invite = ? AND invite_until >= ? AND phase = 'pending' RETURNING *`)
        .get(digest(token), device.id, digest(code), Date.now());
      requireValue(paired, 'This invitation has expired or was already used.', 410);
      return send(res, 201, { token, status: publicStatus(paired) });
    }
    // Generate the identity only when Safari downloads the profile. The short-lived claim is single use.
    const download = secret();
    const changed = db.prepare(`UPDATE devices SET invite = NULL, agent = ?, download = ?, download_until = ?
      WHERE id = ? AND invite = ?`).run(digest(token), digest(download), Date.now() + 15 * 60_000, device.id, digest(code));
    requireValue(changed.changes === 1, 'This invitation was already used.', 410);
    send(res, 201, { token, profileURL: `${config.base}/profiles/${download}.mobileconfig`, status: publicStatus(device) });
  }

  function enrollmentPage(code, res) {
    invitedDevice(code);
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    send(res, 200, `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Enroll this device</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; }
  main { max-width: 28rem; margin: clamp(2rem, 9vh, 5rem) auto; padding: 0 1.4rem; }
  p { line-height: 1.55; }
  button { font: inherit; font-weight: 650; background: #215842; color: #fff; border: 0;
    border-radius: .75rem; min-height: 44px; padding: .6rem 1.1rem; cursor: pointer; }
  button:focus-visible { outline: 2px solid #438c70; outline-offset: 4px; }
  @media (prefers-reduced-motion: no-preference) {
    main { animation: appear 260ms cubic-bezier(.2,.8,.25,1) both; }
    button { transition: transform 160ms ease; }
    button:active { transform: scale(.97); }
    @keyframes appear { from { opacity: 0; transform: translateY(.5rem); } to { opacity: 1; transform: translateY(0); } }
  }
</style>
<main>
  <h1>Enroll this device</h1>
  <p>Download the profile on the iPhone or iPad you want to enroll. Then open Settings and select Profile Downloaded to install it.</p>
  <form method="post" action="/enroll/profile">
    <input type="hidden" name="code" value="${code}">
    <button type="submit">Download enrollment profile</button>
  </form>
</main>
</html>`, 'text/html; charset=utf-8');
  }

  async function downloadBrowserEnrollment(req, res) {
    const site = req.headers['sec-fetch-site'];
    const origin = req.headers.origin;
    requireValue((!site || site === 'same-origin' || site === 'none') &&
      (!origin || origin === config.base || (origin === 'null' && site === 'same-origin')), 'Invalid enrollment origin.', 403);
    requireValue(req.headers['content-type']?.split(';', 1)[0] === 'application/x-www-form-urlencoded',
      'Submit the enrollment form.', 415);
    const code = new URLSearchParams((await body(req, 1024)).toString('utf8')).get('code');
    const device = invitedDevice(code);
    const profile = await issueProfile(config);
    const changed = db.prepare(`UPDATE devices SET fingerprint = ?, invite = NULL, download_until = ?
      WHERE id = ? AND invite = ? AND invite_until >= ? AND phase = 'pending'`)
      .run(profile.fingerprint, Date.now() + 15 * 60_000, device.id, digest(code), Date.now());
    requireValue(changed.changes === 1, 'This invitation has expired or was already used.', 410);
    sendEnrollmentProfile(res, profile);
  }

  function sendEnrollmentProfile(res, profile) {
    res.setHeader('Content-Disposition', 'attachment; filename="velox-device-enrollment.mobileconfig"');
    send(res, 200, profile.profile, 'application/x-apple-aspen-config');
  }

  async function downloadProfile(path, res) {
    const code = path.match(/^\/profiles\/([A-Za-z0-9_-]{43})\.mobileconfig$/)?.[1];
    const row = code && db.prepare("SELECT id FROM devices WHERE download = ? AND download_until >= ? AND phase = 'pending'")
      .get(digest(code), Date.now());
    requireValue(row, 'This profile link has expired or was already downloaded.', 410);
    const profile = await issueProfile(config);
    const changed = db.prepare(`UPDATE devices SET fingerprint = ?, download = NULL
      WHERE id = ? AND download = ? AND download_until >= ? AND phase = 'pending'`)
      .run(profile.fingerprint, row.id, digest(code), Date.now());
    requireValue(changed.changes === 1, 'This profile link has expired or was already downloaded.', 410);
    sendEnrollmentProfile(res, profile);
  }

  function declarative(device, data, res) {
    const appAccess = appAccessForDevice.get(device.id);
    const policy = workAppsForDevice.get(device.id);
    const workApps = policy?.transport === 'declaration' ? policy : null;
    const appRows = managedApps.rows(device.id);
    const fleetDeclaration = fleet.declaration(device.id);
    requireValue(device.phase === 'enrolled' && (device.ddm_token || appAccess || workApps || appRows.length || fleetDeclaration) && typeof data.Endpoint === 'string',
      'Declarative management has not been enabled.', 403);
    const { result, declarations } = ddmManifest(device, appAccess, workApps, add => {
      managedApps.appendDeclarations(appRows, add);
      fleet.append(fleetDeclaration, add);
    });
    db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(now(), device.id);
    if (data.Endpoint === 'tokens') return send(res, 200, {
      SyncTokens: {
        DeclarationsToken: result.DeclarationsToken,
        Timestamp: [device.ddm_updated, appAccess?.updated, workApps?.updated, fleetDeclaration?.updated, ...appRows.map(row => row.updated)].filter(Boolean).sort().at(-1),
      },
    });
    if (data.Endpoint === 'declaration-items') return send(res, 200, result);
    if (data.Endpoint === 'status') {
      requireValue(data.Data instanceof Uint8Array, 'Missing status report.');
      let report;
      try { report = JSON.parse(Buffer.from(data.Data).toString('utf8')); } catch { throw new RequestError(400, 'Invalid status report.'); }
      requireValue(report && !Array.isArray(report) && typeof report === 'object', 'Invalid status report.');
      store.atomic(() => {
        db.prepare('UPDATE devices SET ddm_status = ? WHERE id = ?').run(JSON.stringify({ received: now(), report }), device.id);
        managedApps.observe(device.id, appRows, report);
        fleet.observe(fleetDeclaration, report);
        const entries = report.StatusItems?.management?.declarations;
        const configurations = Array.isArray(entries?.configurations) ? entries.configurations : [];
        const active = entry => entry?.active === true && entry.valid === 'valid';
        const access = appAccess?.policy && configurations.find(entry =>
          entry?.identifier === appAccessConfiguration && entry['server-token'] === appAccess.token);
        if (access) db.prepare('UPDATE app_access SET observed = ? WHERE device = ? AND token = ?')
          .run(access.valid === 'invalid' ? 'rejected' : active(access) ? 'active' : 'pending', device.id, appAccess.token);
        if (workApps) {
          const matches = (entry, id) => entry?.identifier === id && entry['server-token'] === workApps.revision;
          const configuration = configurations.find(entry => matches(entry, workAppsConfiguration));
          const activation = Array.isArray(entries?.activations) &&
            entries.activations.find(entry => matches(entry, workAppsActivation));
          const removed = Array.isArray(entries?.configurations) &&
            !configurations.some(entry => entry?.identifier === workAppsConfiguration && entry._removed !== true);
          const observed = configuration?.valid === 'invalid' || activation?.valid === 'invalid' ? 'rejected' :
            (workApps.restricted ? active(configuration) : active(activation) && removed) ? 'applied' : null;
          if (observed) db.prepare('UPDATE work_app_policies SET observed = ? WHERE device = ? AND revision = ?')
            .run(observed, device.id, workApps.revision);
        }
      });
      return send(res);
    }
    const declaration = data.Endpoint?.startsWith('declaration/') && declarations.get(data.Endpoint.slice(12));
    requireValue(declaration, 'Declaration not found.', 404);
    return send(res, 200, declaration);
  }

  async function handleMDM(req, res, path) {
    const device = peer(req);
    const data = readPlist(await body(req));
    const current = store.details(device.id);
    requireValue(current.phase !== 'retired', 'Enrollment retired.', 403);
    const account = userForDevice.get(device.id);
    const user = account?.mode === 'BYOD';
    if (user) {
      requireValue(data.UDID == null && typeof data.EnrollmentID === 'string' &&
        /^[A-Za-z0-9-]{8,128}$/.test(data.EnrollmentID) &&
        (!account.enrollment_id || account.enrollment_id === data.EnrollmentID), 'Enrollment identity mismatch.', 403);
    } else {
      requireValue(typeof data.UDID === 'string' && data.UDID.length >= 8 && data.UDID.length <= 64 &&
        (!current.udid || current.udid === data.UDID), 'Enrollment identity mismatch.', 403);
    }
    if (account) {
      requireValue(byod, 'Work enrollment is not configured.', 503);
      const authentication = byod.authenticate(account, req.headers.authorization?.match(authenticatedToken)?.[1], current.phase);
      if (authentication) {
        res.setHeader('WWW-Authenticate', authentication);
        return send(res, 401);
      }
    }
    if (path === '/mdm/checkin') {
      if (data.MessageType === 'Authenticate' || data.MessageType === 'TokenUpdate') {
        requireValue(current.phase === 'enrolled' || current.download_until >= Date.now(), 'Enrollment invitation expired.', 403);
        if (current.phase === 'pending') {
          const assignment = db.prepare('SELECT suspended, profile_uuid FROM ade_assignments WHERE device = ?').get(current.id);
          requireValue(!assignment || (ade && assignment.profile_uuid && !assignment.suspended),
            'This device has no active enrollment assignment.', 403);
        }
        requireValue(data.Topic === config.topic, 'APNs topic mismatch.', 403);
      }
      switch (data.MessageType) {
        case 'Authenticate':
          store.atomic(() => {
            if (user) {
              const other = db.prepare('SELECT device FROM user_enrollments WHERE enrollment_id = ? AND device != ?')
                .get(data.EnrollmentID, current.id);
              requireValue(!other, 'Enrollment identity mismatch.', 403);
              db.prepare('UPDATE user_enrollments SET enrollment_id = ? WHERE device = ?').run(data.EnrollmentID, current.id);
            }
            db.prepare('UPDATE devices SET udid = ?, last_seen = ? WHERE id = ?').run(data.UDID ?? null, now(), current.id);
          });
          return send(res);
        case 'TokenUpdate':
          requireValue(!data.UserID && data.Token instanceof Uint8Array && data.Token.length > 0 && data.Token.length <= 256 &&
            typeof data.PushMagic === 'string' && data.PushMagic.length > 0 && data.PushMagic.length <= 256 &&
            (data.UnlockToken == null || (!user && data.UnlockToken instanceof Uint8Array)), 'Invalid device token update.');
          store.enroll(current, account ? { ...data, UnlockToken: undefined } : data,
            account ? byod.didEnroll : ade?.didEnroll, { simulator: isSimulator(data.UDID) });
          return send(res);
        case 'CheckOut':
          store.retire(current.id);
          return send(res);
        case 'DeclarativeManagement':
          return declarative(current, data, res);
        default: throw new RequestError(400, 'Unsupported Apple check-in message.');
      }
    }
    requireValue(current.phase === 'enrolled' && statusValues.has(data.Status) &&
      (data.Status === 'Idle' || typeof data.CommandUUID === 'string'), 'Invalid or unenrolled command response.');
    db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(now(), current.id);
    const reply = store.connect(current, data, { userEnrollment: !!account });
    if (data.QueryResponses && data.Status === 'Acknowledged') {
      store.atomic(() => fleet.reconcile({ ...store.details(device.id), mode: account?.mode }));
    }
    return send(res, 200, reply ?? undefined, formats.plist);
  }

  async function handleAgent(req, res, path) {
    if (req.method === 'POST' && path === '/api/agent/enroll') return deployEnrollment(req, res);
    const device = agent(req);
    const mailAction = path.match(/^\/api\/agent\/work-mail\/([a-z-]+)$/)?.[1];
    if (mail && req.method === 'POST' && mailAction) {
      const binding = digest(req.headers.authorization.match(authenticatedToken)[1]);
      return send(res, 200, await mail.action(mailAction, device, binding, await readJSON(req)));
    }
    if (req.method === 'GET' && path === '/api/agent/status') return send(res, 200, publicStatus(device));
    if (req.method === 'POST' && path === '/api/agent/checkin') {
      const input = await readJSON(req);
      const report = {
        model: string(input.model, 'device model', 80), osVersion: string(input.osVersion, 'OS version', 32),
        appVersion: string(input.appVersion, 'app version', 32),
      };
      if (Number.isFinite(input.battery) && input.battery >= 0 && input.battery <= 1) report.battery = input.battery;
      if (!agentOnly && workFocusStates.has(input.workFocus?.state)) {
        const { state, confirmedRevision } = input.workFocus;
        report.workFocus = { state };
        const consent = input.workFocus.demoConsent;
        if (config.workFocusDemo === true && state !== 'permissionRequired' && typeof consent === 'string' && workFocusUUID.test(consent)) {
          report.workFocus.demoConsent = consent;
          if (input.workFocus.focusAlerts === true) report.workFocus.focusAlerts = true;
          if (input.workFocus.consoleApps === true) report.workFocus.consoleApps = true;
          if (typeof input.workFocus.fleetPolicies === 'boolean') report.workFocus.fleetPolicies = input.workFocus.fleetPolicies;
        }
        if ((state === 'active' || report.workFocus.demoConsent) && typeof confirmedRevision === 'string' && /^[a-f0-9]{64}$/.test(confirmedRevision)) {
          report.workFocus.confirmedRevision = confirmedRevision;
        }
      }
      const status = store.atomic(() => {
        const current = store.details(device.id);
        if (current.phase === 'retired') return publicStatus(current);
        const focusEnabled = config.workFocusDemo === true && current.phase === 'enrolled';
        const previous = focusEnabled ? json(current.reported, {}).workFocus : null;
        if (previous?.permissionLostAt && (!report.workFocus?.demoConsent ||
            report.workFocus.demoConsent === previous.revokedConsent || input.workFocus?.fromNotification === true)) {
          report.workFocus = previous;
        } else if (previous?.demoConsent && report.workFocus?.state === 'permissionRequired') {
          report.workFocus.permissionLostAt = now();
          report.workFocus.revokedConsent = previous.demoConsent;
        } else if (focusEnabled && input.workFocus?.fromNotification === true &&
            report.workFocus?.demoConsent !== previous?.demoConsent) {
          report.workFocus = previous;
        }
        if (focusEnabled && (report.workFocus?.demoConsent || report.workFocus?.permissionLostAt)) {
          const newToken = input.workFocus?.appPushToken;
          if (input.workFocus?.fromNotification !== true && typeof newToken === 'string' && appPushTokenPattern.test(newToken)) {
            report.workFocus.appPushToken = store.seal(newToken);
          } else if (previous?.appPushToken && (previous.demoConsent === report.workFocus.demoConsent ||
              previous.demoConsent === report.workFocus.revokedConsent)) {
            report.workFocus.appPushToken = previous.appPushToken;
          }
        }
        const token = req.headers.authorization.match(authenticatedToken)[1];
        const managed = current.managed_agent && digest(token) === current.managed_agent;
        const focus = config.workFocusDemo === true && current.phase === 'enrolled' ? focusDemoForDevice.get(device.id) : null;
        if (focus?.state === 'queued') {
          const observed = report.workFocus;
          if (observed?.demoConsent !== focus.consent) {
            db.prepare("UPDATE work_focus_demo SET state = 'canceled' WHERE device = ?").run(device.id);
          } else if (input.workFocus?.appliedCommandID === focus.command) {
            const applied = focus.enabled ? observed.state === 'active' && observed.confirmedRevision === focus.revision : observed.state === 'off';
            db.prepare('UPDATE work_focus_demo SET state = ? WHERE device = ?').run(applied ? 'acknowledged' : 'error', device.id);
            if (applied && observed.focusAlerts === true && input.workFocus.notificationConfirmed === true) {
              observed.notificationConfirmed = true;
            }
          }
        }
        db.prepare(`UPDATE devices SET last_agent = ?, reported = ?,
          agent = CASE WHEN ? THEN NULL ELSE agent END WHERE id = ?`)
          .run(now(), JSON.stringify(report), managed ? 1 : 0, device.id);
        const updated = store.details(device.id);
        if (!agentOnly) {
          fleet.reconcile({ ...updated, mode: userForDevice.get(device.id)?.mode });
          fleet.acknowledge(updated, input.workFocus);
        }
        return publicStatus(updated);
      });
      return send(res, 200, status);
    }

    if (agentOnly && req.method === 'POST' && path === '/api/agent/work-access/acknowledge') {
      const input = await readJSON(req);
      const status = store.atomic(() => {
        const live = store.details(device.id);
        requireValue(live.phase === 'paired', 'Active Velox pairing is required.', 409);
        const work = workAccessForDevice.get(device.id);
        if (!work || work.commandID !== input.commandID) return publicStatus(live);
        requireValue(input.enabled === Boolean(work.enabled), 'The confirmation does not match the work access command.');
        db.prepare("UPDATE commands SET state = 'acknowledged', response = ? WHERE id = ? AND state = 'queued'")
          .run(JSON.stringify({ status: 'Acknowledged', receivedAt: now() }), work.commandID);
        return publicStatus(live);
      });
      return send(res, 200, status);
    }

    if (req.method === 'POST' && path === '/api/agent/location') {
      const input = await readJSON(req);
      const status = store.atomic(() => {
        const current = store.details(device.id);
        const settings = db.prepare('SELECT allow_location FROM content WHERE device = ?').get(device.id);
        requireValue(current.phase === 'enrolled' && settings?.allow_location === 1, 'Location sharing is unavailable.', 409);
        requireValue(Number.isFinite(input.latitude) && Math.abs(input.latitude) <= 90 &&
          Number.isFinite(input.longitude) && Math.abs(input.longitude) <= 180 &&
          Number.isFinite(input.accuracy) && input.accuracy >= 0, 'Invalid location.');
        db.prepare('UPDATE devices SET shared_location = ? WHERE id = ?')
          .run(JSON.stringify({ latitude: input.latitude, longitude: input.longitude, accuracy: input.accuracy, at: now() }), device.id);
        return publicStatus(store.details(device.id));
      });
      return send(res, 200, status);
    }

    const message = path.match(/^\/api\/agent\/messages\/([0-9a-f-]+)\/(read|reply)$/);
    if (req.method === 'POST' && message) {
      const input = await readJSON(req);
      store.atomic(() => {
        const live = store.details(device.id);
        requireValue(live.phase === 'enrolled' || (agentOnly && live.phase === 'paired'),
          'An active Velox connection is required.', 409);
        requireValue(db.prepare('SELECT id FROM messages WHERE id = ? AND device = ? AND deleted = 0')
          .get(message[1], device.id), 'Message not found.', 404);
        if (message[2] === 'reply') {
          requireValue(typeof input.id === 'string' && /^[0-9a-f-]{36}$/i.test(input.id), 'Invalid reply ID.');
          db.prepare('INSERT OR IGNORE INTO replies(message,id,body,created) VALUES(?,?,?,?)')
            .run(message[1], input.id, messageText(input.body, 'reply', 4_000), now());
        }
        db.prepare('UPDATE messages SET read_at = COALESCE(read_at, ?) WHERE id = ?').run(now(), message[1]);
      });
      return send(res, 200, publicStatus(store.details(device.id)));
    }
    const install = path.match(/^\/api\/agent\/apps\/([A-Za-z0-9._-]+)\/install$/);
    if (req.method === 'POST' && install) {
      const id = store.atomic(() => {
        requireValue(store.details(device.id).phase === 'enrolled', 'Active device enrollment is required.', 409);
        const catalog = json(db.prepare('SELECT catalog FROM content WHERE device = ?').get(device.id)?.catalog, []);
        const item = catalog.find(app => app.id === install[1]);
        requireValue(item, 'App not found.', 404);
        if (userForDevice.get(device.id)) requireUserLicensedApp(item);
        const action = 'catalog:' + item.id;
        return db.prepare(`SELECT id FROM commands WHERE device = ? AND action = ?
          AND state IN ('queued','sent','deferred')`).get(device.id, action)?.id ??
          store.queue(device.id, action, managedInstall(item));
      });
      return send(res, 202, { commandID: id });
    }
    throw new RequestError(404, 'Route not found.');
  }

  async function handleAdmin(req, res, path) {
    requireValue(isAdmin(req), 'Admin authorization required.', 401);
    const mailDevice = path.match(/^\/api\/admin\/devices\/([a-f0-9-]{36})\/work-mail$/)?.[1];
    if (mail && req.method === 'PUT' && mailDevice) {
      return send(res, 200, mail.update(store.details(mailDevice), await readJSON(req)));
    }
    if (!agentOnly && req.method === 'POST' && path === '/api/admin/app-store/search') {
      const { term } = await readJSON(req);
      const query = string(term, 'app name', 100);
      const apps = await searchStore(query).catch(() => {
        throw new RequestError(503, 'App Store search is unavailable. Try again or paste the app link.');
      });
      return send(res, 200, { apps });
    }
    const fleetRoute = path.match(/^\/api\/admin\/policies(?:\/([0-9a-f-]{36})(\/retry|\/remove)?)?$/);
    if (!agentOnly && fleetRoute) {
      const [, id, action] = fleetRoute;
      if (!id && req.method === 'GET') return send(res, 200, fleet.list());
      if (id && action === '/remove' && req.method === 'POST') {
        fleet.remove(id, (await readJSON(req)).version);
      } else if (id && action === '/retry' && req.method === 'POST') {
        fleet.retry(id);
      } else if ((!id && req.method === 'POST') || (id && !action && req.method === 'PUT')) {
        const saved = fleet.save(id, await readJSON(req));
        void fleet.wakeAgents();
        return send(res, id ? 200 : 201, { id: saved });
      } else throw new RequestError(404, 'Policy action not found.');
      void fleet.wakeAgents();
      return send(res, 200, { id });
    }
    if (req.method === 'GET' && path === '/api/admin/ade') {
      return send(res, 200, { enabled: !!ade, ...(agentOnly ? { agentOnly: true } : {}) });
    }
    if (req.method === 'GET' && path === '/api/admin/byod') return send(res, 200, { enabled: !!byod });
    if (req.method === 'POST' && path === '/api/admin/byod/invites') {
      requireValue(byod, 'User Enrollment is not configured for this organization.', 503);
      return send(res, 201, byod.invitation(await readJSON(req)));
    }
    const automatedAction = path.match(/^\/api\/admin\/ade\/(devices|assign|unassign)$/)?.[1];
    if (req.method === 'POST' && automatedAction) {
      requireValue(ade, 'Automated Device Enrollment is not configured for this organization.', 503);
      return send(res, 200, await ade[automatedAction](await readJSON(req)));
    }
    if (req.method === 'GET' && path === '/api/admin/devices') {
      const rows = db.prepare(`SELECT id, label, phase, last_seen AS lastCheckIn, last_agent AS lastAgent,
        inventory, reported FROM devices ORDER BY rowid DESC`).all();
      return send(res, 200, rows.map(({ inventory, reported, ...device }) => {
        const system = json(inventory, {});
        const app = json(reported, {});
        return { ...device, model: system.ModelName ?? system.ProductName ?? (agentOnly ? app.model : null) ?? null,
          osVersion: system.OSVersion ?? (agentOnly ? app.osVersion : null) ?? null,
          ...(config.workFocusDemo === true && device.phase === 'enrolled' && app.workFocus?.permissionLostAt
            ? { workFocusPermissionLostAt: app.workFocus.permissionLostAt } : {}) };
      }));
    }
    if (req.method === 'POST' && path === '/api/admin/invites') {
      const input = await readJSON(req);
      const id = randomUUID();
      const code = secret();
      const label = string(input.label, 'device label', 100);
      db.prepare('INSERT INTO devices(id,label,invite,invite_until) VALUES(?,?,?,?)')
        .run(id, label, digest(code), Date.now() + 60 * 60_000);
      return send(res, 201, { id, enrollmentURL: `${config.base}/enroll?code=${code}`, expiresInSeconds: 3600 });
    }

    const match = path.match(/^\/api\/admin\/devices\/([0-9a-f-]+)(?:\/(commands|content|work-apps|messages|software-update|revoke|install-agent|reauthorize)(?:\/([0-9a-f-]+))?)?$/);
    requireValue(match, 'Route not found.', 404);
    const [, id, route, resource] = match;
    const device = store.details(id);
    const user = userForDevice.get(id);
    if (req.method === 'GET' && !route) {
      const commands = db.prepare(`SELECT id,action,state,created,response FROM commands WHERE device = ?
        AND (? = 0 OR action = 'agentWorkAccess') ORDER BY rowid DESC LIMIT 100`)
        .all(id, Number(agentOnly)).map(item => ({ ...item, response: json(item.response) }));
      const sharing = user && db.prepare(`SELECT policy.settings, command.state FROM work_data_policies AS policy
        JOIN commands AS command ON command.id = policy.command WHERE policy.device = ?`).get(id);
      const workAppSettings = db.prepare(`SELECT policy.bundle, policy.settings, command.state FROM managed_app_configurations AS policy
        JOIN commands AS command ON command.id = policy.command WHERE policy.device = ? AND lower(policy.bundle) IN (?, ?)`)
        .all(id, chromeBundle, outlookBundle).map(policy => {
          const settings = json(store.unseal(policy.settings), {});
          return { bundleID: policy.bundle, state: policy.state,
            ...(policy.bundle.toLowerCase() === chromeBundle ? {
              allowedSites: Array.isArray(settings.URLAllowlist) ? settings.URLAllowlist : [],
              blockedSites: Array.isArray(settings.URLBlocklist) ? settings.URLBlocklist : [],
            } : { workAccount: typeof settings.IntuneMAMUPN === 'string' ? settings.IntuneMAMUPN : '' }) };
        });
      const deviceStatus = publicStatus(device, true);
      const certificates = db.prepare('SELECT observed, certificates FROM managed_certificate_inventory WHERE device = ?').get(id);
      const inventory = json(device.inventory, {});
      const simulator = isSimulator(device.udid, inventory);
      const lastMdmPush = !simulator && db.prepare('SELECT observed, status FROM mdm_push_receipts WHERE device = ?').get(id);
      const simulatorCatalog = config.simulator && config.simulator.udid === device.udid ? config.simulator.blockable : undefined;
      const appAccess = appAccessForDevice.get(id);
      const status = json(device.ddm_status);
      const declarations = status?.report?.StatusItems?.management?.declarations?.configurations;
      const appAccessReport = Array.isArray(declarations) && declarations.find(entry =>
        entry?.identifier === appAccessConfiguration && entry['server-token'] === appAccess?.token);
      const appAccessState = appAccess?.observed ?? (appAccessReport?.valid === 'invalid' ? 'rejected' :
        appAccessReport?.active === true && appAccessReport.valid === 'valid' ? 'active' : 'pending');
      const simulatorRestrictions = simulatorCatalog && db.prepare(`SELECT response FROM commands WHERE device = ?
        AND action = 'effectiveRestrictions' AND state = 'acknowledged' ORDER BY rowid DESC LIMIT 1`).get(id);
      return send(res, 200, {
        ...deviceStatus, inventory: json(device.inventory), security: json(device.security), apps: json(device.apps),
        profiles: json(device.profiles), reported: json(device.reported), lastAgent: device.last_agent,
        lastMdmPush: lastMdmPush || null,
        workAppSettings,
        ...(user ? { workData: sharing ? { ...json(sharing.settings), state: sharing.state } : null } : {}),
        location: json(device.location), sharedLocation: json(device.shared_location), softwareUpdate: json(device.update_policy), declarativeStatus: json(device.ddm_status),
        appAccess: json(appAccess?.policy),
        ...(!user ? {
          appLaunchAvailable: physicalAppAccess(device, inventory, user),
          appLaunchProfiles: appLaunchProfiles.all(id).map(row => ({
            bundleID: row.bundle, requested: Boolean(row.requested), applied: Boolean(row.applied), state: row.state,
          })),
          appAccessState,
        } : {}),
        managedCertificates: certificates ? { observed: certificates.observed, items: json(certificates.certificates) } : null,
        appLicensing: !!licenses && !user && !simulator,
        companyMailAvailable: !agentOnly && !simulator && device.phase === 'enrolled',
        declarativeAppsAvailable: !agentOnly && !simulator && supportsDeclarativeApps(inventory.OSVersion),
        ...(simulator ? { simulator: true } : {}),
        ...(simulatorCatalog ? {
          simulatorApps: simulatorCatalog,
          simulatorBlockedApps: json(simulatorRestrictions?.response)?.restrictions?.union?.blockedAppBundleIDs?.values ?? [],
        } : {}),
        commands,
      });
    }

    if (route === 'revoke' && req.method === 'POST' && !resource) {
      const input = await readJSON(req);
      requireValue(input.confirm === id, 'Confirm revocation with the exact device ID.');
      if (ade) await ade.revoke(id);
      else store.retire(id, { suspendADE: true });
      return send(res, 200, { id, phase: 'retired' });
    }
    if (route === 'reauthorize' && req.method === 'POST' && !resource) {
      requireValue(byod, 'User Enrollment is not configured for this organization.', 503);
      return send(res, 201, byod.reauthorize(device));
    }
    if (route === 'work-apps' && req.method === 'PUT' && !resource) {
      const input = await readJSON(req);
      requireValue(Array.isArray(input.apps) && input.apps.length <= 199, 'Provide up to 199 work apps.');
      const apps = input.apps.map(item => {
        const id = identifier(item?.id);
        requireValue(id !== veloxAppID, 'Velox is included automatically.');
        return { id, name: string(item.name, 'app name', 100), ...(item.openURL ? { openURL: httpsURL(item.openURL) } : {}) };
      });
      requireValue(new Set(apps.map(app => app.id.toLowerCase())).size === apps.length, 'Select each work app once.');
      const focusCommand = store.atomic(() => {
        const current = store.details(id);
        requireValue(!agentOnly && current.phase === 'enrolled', 'Active device enrollment is required.', 409);
        const report = json(current.reported, {}).workFocus;
        const focus = config.workFocusDemo && report?.consoleApps && report.demoConsent ? focusDemoForDevice.get(id) : null;
        const refreshFocus = focus?.state === 'queued' ? Boolean(focus.enabled) : Boolean(focus && report.state === 'active');
        if (refreshFocus) requireValue(apps.length >= 1 && apps.length <= 50,
          'Keep 1 to 50 work apps assigned while Lockdown Mode is on or turning on.', 409);
        const saved = db.prepare(`INSERT INTO work_app_assignments(device,apps,revision) VALUES(?,?,?)
          ON CONFLICT(device) DO UPDATE SET apps=excluded.apps,revision=excluded.revision
          WHERE work_app_assignments.apps != excluded.apps`).run(id, JSON.stringify(apps), digest(randomUUID()));
        return refreshFocus && saved.changes ? queueFocusDemo(current, true) : null;
      });
      if (focusCommand && wakeWorkFocus) void sendFocusWake(id, focusCommand);
      return send(res, 200, { apps });
    }
    if (route === 'content' && req.method === 'PUT' && !resource) {
      const input = await readJSON(req);
      const catalog = validateCatalog(input.catalog ?? [], agentOnly);
      if (user) catalog.forEach(requireUserLicensedApp);
      const resources = validateResources(input.resources ?? []);
      const support = input.support ? {
        title: string(input.support.title, 'support name', 100), url: httpsURL(input.support.url),
      } : null;
      db.prepare(`INSERT INTO content(device,catalog,resources,support,allow_location) VALUES(?,?,?,?,?)
        ON CONFLICT(device) DO UPDATE SET catalog=excluded.catalog,resources=excluded.resources,support=excluded.support,allow_location=excluded.allow_location`)
        .run(id, JSON.stringify(catalog), JSON.stringify(resources), support && JSON.stringify(support),
          !agentOnly && input.allowLocationShare === true ? 1 : 0);
      return send(res, 200, publicStatus(store.details(id)));
    }
    if (route === 'messages' && req.method === 'POST' && !resource) {
      const input = await readJSON(req);
      const messageID = randomUUID();
      db.prepare('INSERT INTO messages(id,device,title,body,created) VALUES(?,?,?,?,?)').run(messageID, id,
        string(input.title, 'message title', 120), messageText(input.body, 'message', 8_000), now());
      return send(res, 201, { id: messageID });
    }
    if (route === 'messages' && req.method === 'DELETE' && resource) {
      const result = db.prepare('UPDATE messages SET deleted = 1 WHERE id = ? AND device = ?').run(resource, id);
      requireValue(result.changes === 1, 'Message not found.', 404);
      return send(res, 204);
    }
    if (route === 'software-update' && ['PUT', 'DELETE'].includes(req.method) && !resource) {
      requireValue(!user, 'Software-update enforcement requires Device Enrollment.', 409);
      const policy = req.method === 'PUT' ? softwareDeclaration(await readJSON(req)) : null;
      const commandID = store.atomic(() => {
        requireValue(store.details(id).phase === 'enrolled', 'Active device enrollment is required.', 409);
        db.prepare('UPDATE devices SET update_policy = ?, ddm_token = ?, ddm_updated = ?, ddm_status = NULL WHERE id = ?')
          .run(policy ? JSON.stringify(policy) : null, randomUUID(), now(), id);
        return store.queue(id, 'softwareUpdate', { RequestType: 'DeclarativeManagement' });
      });
      return send(res, 202, { commandID });
    }
    if (route === 'install-agent' && req.method === 'POST' && !resource) {
      const input = await readJSON(req);
      if (user) requireUserLicensedApp(input);
      const commandID = store.atomic(() => {
        const live = store.details(id);
        requireValue(live.phase === 'enrolled', 'Active device enrollment is required.', 409);
        requireValue((!live.agent && !live.managed_agent) || input.confirm === id, 'Confirm replacement of the current agent session with the exact device ID.');
        return store.queueAgentInstall(id, input, config.base);
      });
      return send(res, 202, { commandID });
    }
    if (route === 'commands' && req.method === 'POST' && !resource) {
      const input = await readJSON(req);
      if (input.action === 'workFocusCheck') {
        const report = json(device.reported, {}).workFocus;
        requireValue(config.workFocusDemo === true && device.phase === 'enrolled' && wakeWorkFocus &&
          report?.appPushToken && (report.demoConsent || report.permissionLostAt),
        'Open Velox on the iPhone so it can check Screen Time access.', 409);
        try {
          const outcome = await requestFocusPermissionCheck(id, report.appPushToken, focusPermissionRetryInterval);
          return send(res, 202, { outcome });
        } catch {
          throw new RequestError(502, 'The background check could not reach Apple. Open Velox on the iPhone to check access.');
        }
      }
      const previousFocusCommand = input.action === 'workFocusDemo' ? focusDemoForDevice.get(id)?.command : null;
      const commandID = store.atomic(() => {
        const current = store.details(id);
        if (agentOnly) {
          requireValue(input.action === 'agentWorkAccess', 'This connection manages work access within Velox.', 409);
          return queueWorkAccess(current, input.enabled);
        }
        requireValue(current.phase === 'enrolled', 'Active device enrollment is required.', 409);
        if (input.action === 'workFocusDemo') return queueFocusDemo(current, input.enabled);
        if (input.action === 'simulatorAppAccess') {
          requireValue(!user && config.simulator?.udid === current.udid &&
            config.simulator?.blockable.includes(input.bundleID), 'This app control is available in the Velox Simulator demo.', 409);
          return store.queue(id, input.action, simulatorAppAccessCommand(input.bundleID, input.blocked));
        }
        const inventory = json(current.inventory, {});
        if (input.action === 'setupCompanyMail') {
          requireValue(!isSimulator(current.udid, inventory), 'Company email requires an enrolled iPhone or iPad.', 409);
          const command = buildCommand(input.action, input, { organization: config.organization, userEnrollment: !!user });
          const pending = db.prepare(`SELECT id, body FROM commands WHERE device = ? AND action = ?
            AND state IN ('queued', 'sent', 'deferred') ORDER BY rowid LIMIT 1`).get(id, input.action);
          if (pending) {
            const previous = readPlist(store.unseal(pending.body)).Command;
            requireValue(readPlist(Buffer.from(previous.Payload)).PayloadIdentifier === readPlist(command.Payload).PayloadIdentifier,
              'Wait for the device to finish its pending company email setup.', 409);
            return pending.id;
          }
          return store.queue(id, input.action, command);
        }
        if (input.action === 'setDeclarativeApp' || input.action === 'removeDeclarativeApp') {
          requireValue(!isSimulator(current.udid, inventory) && supportsDeclarativeApps(inventory.OSVersion),
            'Declarative app management requires an enrolled iPhone or iPad on iOS 18 or later.', 409);
          return managedApps.change(current, input, inventory, !!user);
        }
        if (['removeApp', 'configureApp', 'configureWorkApp'].includes(input.action)) {
          requireValue(!managedApps.active(id, identifier(input.bundleID)), 'Manage this app through its declarative assignment.', 409);
        }
        if (input.action === 'configureApp') {
          return store.queueAppConfiguration(id, input, config.organization);
        }
        if (input.action === 'configureWorkApp') {
          const bundleID = identifier(input.bundleID);
          const bundle = bundleID.toLowerCase();
          requireValue(!isSimulator(current.udid, inventory) && (bundle === chromeBundle || bundle === outlookBundle),
            'Choose managed Chrome or Outlook on an enrolled iPhone or iPad.', 409);
          requireValue(json(current.apps, {})[bundleID]?.Status === 'Managed', 'Manage the app before applying its work settings.', 409);
          const previous = db.prepare('SELECT settings FROM managed_app_configurations WHERE device = ? AND bundle = ?').get(id, bundleID);
          const configuration = json(store.unseal(previous?.settings), {});
          if (bundle === chromeBundle) {
            configuration.URLAllowlist = chromeURLPatterns(input.allowedSites);
            configuration.URLBlocklist = chromeURLPatterns(input.blockedSites);
          } else {
            const account = string(input.workAccount, 'work email', 254);
            requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account), 'Enter a work email address.');
            configuration.IntuneMAMAllowedAccountsOnly = 'Enabled';
            configuration.IntuneMAMUPN = account;
          }
          return store.queueAppConfiguration(id, { bundleID, configuration }, config.organization);
        }
        if (input.action === 'manageApp' || input.action === 'updateApp') {
          requireValue(!user && !isSimulator(current.udid, inventory), 'This action requires iPhone or iPad Device Enrollment.', 409);
          const bundle = identifier(input.bundleID);
          requireValue(!managedApps.active(id, bundle), 'Manage this app through its declarative assignment.', 409);
          const installed = json(installedAppsForDevice.get(id)?.apps, []).find(app => app.bundleID === bundle);
          requireValue(installed && (installed.storeApp || installed.deviceLicensed) && !installed.unavailable,
            'Refresh app inventory and select an installed App Store app.', 409);
          const updating = input.action === 'updateApp';
          const managed = json(current.apps, {})[bundle];
          requireValue(updating ? managed?.Status === 'Managed' : !['Managed', 'PromptingForManagement'].includes(managed?.Status),
            updating ? 'The iPhone must report the app as managed before updating it.' : 'The app is already managed or awaiting approval.', 409);
          const action = input.action + ':' + bundle;
          const pending = db.prepare("SELECT id FROM commands WHERE device = ? AND action = ? AND state IN ('queued','sent','deferred')")
            .get(id, action);
          if (pending) return pending.id;
          return store.queue(id, action, { RequestType: 'InstallApplication', Identifier: bundle, InstallAsManaged: true,
            ...(!updating ? { ChangeManagementState: 'Managed' } : {}),
            ...(installed.deviceLicensed ? { Options: { PurchaseMethod: 1 } } : {}),
            ...(updating && [1, 4, 5].includes(managed.ManagementFlags) ? { ManagementFlags: managed.ManagementFlags } : {}),
          });
        }
        if (input.action === 'installLicensedApp') {
          requireValue(licenses && !user && !isSimulator(current.udid, inventory),
            'Apps and Books device licensing requires a configured location and physical Device Enrollment.', 409);
          return licenses.queue(id, inventory.SerialNumber, input.storeID);
        }
        if (input.action === 'workAppsPolicy') return queueWorkApps(current, inventory, user, input);
        if (input.action === 'apps') return store.queueAppStatus(id);
        if (user && input.action === 'restrictions') return store.queueWorkData(id, input, config.organization);
        if (['passcode', 'clearPasscode', 'security', 'lock'].includes(input.action)) {
          requireValue(!isSimulator(current.udid, inventory), 'This command requires a physical, enrolled iPhone or iPad.', 409);
        }
        if (input.action === 'deviceAppAccess') return queueAppLaunchChange(current, inventory, user, input);
        if (input.action === 'appAccess' || input.action === 'removeAppAccess') {
          const osMajor = Number(String(inventory.OSVersion ?? '').split('.')[0]);
          requireValue(!user && inventory.IsSupervised === true && osMajor >= 27,
            'Declarative app access requires a supervised iPhone or iPad on iOS 27 or later.', 409);
          const policy = input.action === 'appAccess' ? appAccessDeclaration(input) : null;
          const workApps = workAppsForDevice.get(id);
          requireValue(!policy || !workApps?.restricted, 'Update the Work apps restriction before setting an additional app access policy.', 409);
          return queueDeclarativeAppAccess(id, input.action, policy);
        }
        const push = json(store.unseal(current.push), {});
        if (input.action === 'restrictions' && (input.allowedApps != null || input.blockedApps != null)) {
          requireValue(!workAppsForDevice.get(id)?.restricted, 'Update app access from Work apps.', 409);
        }
        const catalog = input.action === 'homeScreenLayout'
          ? json(db.prepare('SELECT catalog FROM content WHERE device = ?').get(id)?.catalog, [])
          : [];
        const command = input.action === 'unenroll'
          ? { RequestType: 'RemoveProfile', Identifier: 'com.velox.mdm.enrollment' }
          : buildCommand(input.action, input, {
            organization: config.organization, deviceID: id, supervised: inventory.IsSupervised === true,
            unlockToken: push.unlock ? Buffer.from(push.unlock, 'base64') : null, userEnrollment: !!user, catalog,
          });
        requireValue(input.action !== 'unenroll' || input.confirm === id, 'Confirm unenrollment with the exact device ID.');
        return store.queue(id, input.action, command);
      });
      if (input.action === 'workFocusDemo' && wakeWorkFocus && commandID !== previousFocusCommand) {
        void sendFocusWake(id, commandID);
      }
      return send(res, 202, { commandID });
    }
    throw new RequestError(404, 'Route not found.');
  }

  const server = createServer({
    ...config.tls, requestCert: !agentOnly, rejectUnauthorized: false, minVersion: 'TLSv1.2',
    requestTimeout: 30_000, headersTimeout: 12_000,
  }, async (req, res) => {
    try {
      const url = new URL(req.url, config.base);
      const path = url.pathname;
      if (path === '/health' && req.method === 'GET') return send(res, 200, { status: 'ok' });
      if (mail && req.method === 'GET' && path === mail.redirectPath) {
        res.setHeader('Location', mail.callback(url.searchParams));
        return send(res, 302);
      }
      const workAppIcon = path.match(/^\/work-app-icons\/([a-f0-9]{64})$/)?.[1];
      if (!agentOnly && req.method === 'GET' && workAppIcon && !url.search) {
        const image = await workAppIcons.get(workAppIcon);
        requireValue(image, 'Work app icon unavailable.', 404);
        res.writeHead(200, {
          'Content-Type': image.type, 'Content-Length': image.bytes.length,
          'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff',
        });
        return res.end(image.bytes);
      }
      if (path === '/enroll' && req.method === 'GET') {
        if (!agentOnly) return enrollmentPage(url.searchParams.get('code'), res);
        return send(res, 200, 'Open Velox MDM on your iPhone or iPad and paste the complete enrollment link provided by IT.',
          'text/plain; charset=utf-8');
      }
      if (!agentOnly && path === '/enroll/profile' && req.method === 'POST') return await downloadBrowserEnrollment(req, res);
      if (!agentOnly && path.startsWith('/profiles/') && req.method === 'GET') return await downloadProfile(path, res);
      if (req.method === 'POST' && path.startsWith('/ade/enroll/')) {
        const key = path.match(/^\/ade\/enroll\/([A-Za-z0-9_-]{43})$/)?.[1];
        requireValue(ade?.authorizePath(key), 'Route not found.', 404);
        const profile = await ade.activate(await body(req, 64 * 1024));
        return send(res, 200, profile, 'application/x-apple-aspen-config');
      }
      if (req.method === 'GET' && path === '/.well-known/com.apple.remotemanagement' && byod) {
        return send(res, 200, byod.discover(url.searchParams));
      }
      if (req.method === 'POST' && ['/enroll/byod', '/enroll/adde'].includes(path) && byod) {
        const auth = req.headers.authorization;
        const token = auth?.match(authenticatedToken)?.[1];
        requireValue(!auth || token, 'Invalid enrollment authorization.', 403);
        const enrollment = await byod.enroll(await body(req, 64 * 1024), token, path === '/enroll/adde' ? 'ADDE' : 'BYOD');
        if (enrollment.authenticate) {
          res.setHeader('WWW-Authenticate', enrollment.authenticate);
          return send(res, 401);
        }
        return send(res, 200, enrollment.profile, 'application/x-apple-aspen-config');
      }
      const challenge = path.match(/^\/enroll\/byod\/auth\/([A-Za-z0-9_-]{43})$/)?.[1];
      if (challenge && byod) {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' apple-remotemanagement-user-login:; frame-ancestors 'none'; base-uri 'none'");
        if (req.method === 'GET') return send(res, 200, byod.signInPage(challenge, url.searchParams.get('user-identifier')), 'text/html; charset=utf-8');
        if (req.method === 'POST') {
          requireValue(!req.headers.origin || req.headers.origin === config.base, 'Invalid sign-in origin.', 403);
          requireValue(req.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded', 'Invalid sign-in request.', 415);
          const form = new URLSearchParams((await body(req, 2048)).toString('utf8'));
          res.setHeader('Location', byod.verifyCode(challenge, form));
          return send(res, 308);
        }
      }
      if (!agentOnly && ['/mdm/checkin', '/mdm/connect'].includes(path) && req.method === 'PUT') return await handleMDM(req, res, path);
      if (path.startsWith('/api/agent/')) return await handleAgent(req, res, path);
      if (path.startsWith('/api/admin/')) return await handleAdmin(req, res, path);
      throw new RequestError(404, 'Route not found.');
    } catch (error) {
      if (!(error instanceof RequestError)) console.error('MDM request failed:', error.code ?? error.name);
      if (!res.headersSent) send(res, error instanceof RequestError ? error.status : 500,
        { error: error instanceof RequestError ? error.message : 'The service could not complete the request.' });
    }
  });
  server.on('close', () => {
    for (const timeout of focusAlertRetries.values()) clearTimeout(timeout);
    focusAlertRetries.clear();
  });
  if (!agentOnly && config.workFocusDemo && wakeWorkFocus) {
    const timer = setInterval(() => {
      probeFocusPermissions().catch(error => console.error('Lockdown Mode permission check failed:', error.code ?? error.name));
    }, 60_000);
    timer.unref();
    server.on('close', () => clearInterval(timer));
  }
  if (!agentOnly) {
    const timer = setInterval(() => {
      fleet.wakeAgents().catch(error => console.error('Fleet wake failed:', error.name));
      pump().catch(error => console.error('MDM wake failed:', error.code ?? error.name));
      licenses?.pump().catch(error => console.error('Apps and Books sync failed:', error.code ?? error.name));
    }, 5_000);
    timer.unref();
    server.on('close', () => clearInterval(timer));
  }
  return { server, store, pump, pumpAppLicenses: licenses?.pump };
}

function messageText(value, name, max) {
  requireValue(typeof value === 'string' && value.trim() && value.length <= max, `Invalid ${name}.`);
  return value.trim();
}

function validateCatalog(items, agentOnly) {
  requireValue(Array.isArray(items) && items.length <= 100, 'Provide up to 100 catalog apps.');
  const ids = new Set();
  return items.map(item => {
    requireValue(item && typeof item === 'object', 'Invalid catalog app.');
    const id = string(item.id, 'app ID', 80);
    requireValue(/^[A-Za-z0-9._-]+$/.test(id) && !ids.has(id), 'App IDs must be unique and URL safe.');
    ids.add(id);
    if (agentOnly) {
      return { id, name: string(item.name, 'link name', 100), bundleID: id,
        subtitle: item.subtitle ? string(item.subtitle, 'app description', 160) : null, openURL: httpsURL(item.openURL) };
    }
    const install = managedInstall(item);
    return {
      id, name: string(item.name, 'app name', 100), bundleID: identifier(item.bundleID),
      subtitle: item.subtitle ? string(item.subtitle, 'app description', 160) : null,
      openURL: item.openURL ? httpsURL(item.openURL) : null,
      ...(install.iTunesStoreID ? { storeID: install.iTunesStoreID } : { manifestURL: install.ManifestURL }),
      deviceLicensed: item.deviceLicensed === true,
      ...(item.userLicensed === true ? { userLicensed: true } : {}),
    };
  });
}

function validateResources(items) {
  requireValue(Array.isArray(items) && items.length <= 100, 'Provide up to 100 resources.');
  const ids = new Set();
  return items.map(item => {
    requireValue(item && typeof item === 'object', 'Invalid resource.');
    const id = string(item.id, 'resource ID', 80);
    requireValue(!ids.has(id), 'Resource IDs must be unique.');
    ids.add(id);
    return { id, title: string(item.title, 'resource title', 120), url: httpsURL(item.url),
      subtitle: item.subtitle ? string(item.subtitle, 'resource description', 160) : null };
  });
}
