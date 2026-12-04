import { randomUUID } from 'node:crypto';
import { httpsURL, identifier, requireValue } from './protocol.mjs';
import { digest, now } from './store.mjs';

const configurationID = bundle => 'velox.managed-app.' + digest(bundle).slice(0, 32);
const activationID = 'velox.managed-apps.activation';
const statusID = 'velox.managed-apps.status';
const updateModes = ['AlwaysOn', 'AlwaysOff', 'StoreSettings'];
const reportedText = value => typeof value === 'string' ? value : undefined;

export function supportsDeclarativeApps(osVersion) {
  return Number(String(osVersion ?? '').split('.')[0]) >= 18;
}

function appPayload(input, inventory, userEnrollment) {
  const enterprise = input.manifestURL != null;
  requireValue(!enterprise || !userEnrollment, 'User Enrollment requires an App Store app licensed to the Managed Apple Account.', 409);
  requireValue(enterprise || input.licenseAssigned === true, 'Confirm that Apps and Books assigned the app license.');
  const osMajor = Number(String(inventory.OSVersion).split('.')[0]);
  const version = input.externalVersionID;
  const updates = input.automaticUpdates;
  const cellular = input.cellularDownloads;
  requireValue(version == null || !enterprise && Number.isSafeInteger(version) && version > 0, 'Enter a valid App Store external version ID.');
  requireValue(version == null || updates == null, 'Choose a pinned app version or an automatic updates policy.');
  requireValue(updates == null || updateModes.includes(updates), 'Choose a valid automatic updates policy.');
  requireValue(cellular == null || updateModes.includes(cellular), 'Choose a valid cellular downloads policy.');
  requireValue(osMajor >= 26 || [version, updates, cellular].every(value => value == null),
    'Version pinning and download or update policies require iOS 26 or later.', 409);
  requireValue(cellular == null || inventory.IsSupervised === true, 'Cellular download policy requires a supervised device.', 409);
  return {
    ...(enterprise ? { ManifestURL: httpsURL(input.manifestURL) } : { BundleID: identifier(input.bundleID) }),
    InstallBehavior: {
      Install: 'Required',
      ...(!enterprise ? { License: { Assignment: userEnrollment ? 'User' : 'Device' } } : {}),
      ...(version != null ? { Version: version } : {}),
      ...(cellular ? { AllowDownloadsOverCellular: cellular } : {}),
    },
    ...(updates ? { UpdateBehavior: { AutomaticAppUpdates: updates } } : {}),
  };
}

export function declarativeApps(store) {
  const { db } = store;
  const byDevice = db.prepare('SELECT * FROM declarative_apps WHERE device = ? ORDER BY bundle');
  const byBundle = db.prepare('SELECT * FROM declarative_apps WHERE device = ? AND bundle = ?');
  const configurationObserved = db.prepare(`UPDATE declarative_apps SET configuration_state = ?
    WHERE device = ? AND bundle = ? AND token = ?`);
  const appObserved = db.prepare(`UPDATE declarative_apps SET app_status = ? WHERE device = ? AND bundle = ?`);

  function change(device, input, inventory, userEnrollment) {
    const bundle = identifier(input.bundleID);
    const removing = input.action === 'removeDeclarativeApp';
    const current = byBundle.get(device.id, bundle);
    if (removing) {
      requireValue(current, 'This app has no declarative assignment.', 404);
      requireValue(input.confirm === bundle, 'Confirm app removal with the exact app bundle ID.');
      if (!current.payload) return current.command;
    }
    const payload = removing ? null : JSON.stringify(appPayload(input, inventory, userEnrollment));
    const command = store.queue(device.id, input.action, { RequestType: 'DeclarativeManagement' });
    db.prepare(`INSERT INTO declarative_apps(device, bundle, payload, token, updated, command, configuration_state)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(device, bundle) DO UPDATE SET
      payload=excluded.payload, token=excluded.token, updated=excluded.updated, command=excluded.command,
      configuration_state=excluded.configuration_state`)
      .run(device.id, bundle, payload, randomUUID(), now(), command, removing ? 'withdrawing' : 'pending');
    return command;
  }

  function appendDeclarations(rows, add) {
    if (rows.length === 0) return;
    const active = rows.filter(row => row.payload);
    const configurations = [statusID, ...active.map(row => configurationID(row.bundle))];
    add('activation', 'Activations', {
      Type: 'com.apple.activation.simple', Identifier: activationID, ServerToken: digest(JSON.stringify(configurations)),
      Payload: { StandardConfigurations: configurations },
    });
    add('configuration', 'Configurations', {
      Type: 'com.apple.configuration.management.status-subscriptions', Identifier: statusID, ServerToken: digest(statusID),
      Payload: { StatusItems: [{ Name: 'app.managed.list' }, { Name: 'management.declarations' }] },
    });
    for (const row of active) {
      add('configuration', 'Configurations', {
        Type: 'com.apple.configuration.app.managed', Identifier: configurationID(row.bundle), ServerToken: row.token,
        Payload: JSON.parse(row.payload),
      });
    }
  }

  function observe(device, rows, report) {
    const entries = report.StatusItems?.management?.declarations?.configurations;
    const apps = report.StatusItems?.app?.managed?.list;
    if (!Array.isArray(entries) && !Array.isArray(apps)) return;
    const configurations = new Map(rows.map(row => [configurationID(row.bundle), row]));
    const bundles = new Map(rows.map(row => [row.bundle, row]));
    for (const entry of Array.isArray(entries) ? entries : []) {
      const row = configurations.get(entry?.identifier);
      if (!row) continue;
      if (!row.payload && entry._removed === true) configurationObserved.run('withdrawn', device, row.bundle, row.token);
      if (!row.payload || entry['server-token'] !== row.token) continue;
      if (entry.valid === 'invalid') configurationObserved.run('invalid', device, row.bundle, row.token);
      else if (entry.active === true && entry.valid === 'valid') configurationObserved.run('active', device, row.bundle, row.token);
    }
    for (const app of Array.isArray(apps) ? apps : []) {
      const row = app?._removed === true ? bundles.get(app.identifier) : configurations.get(app?.['declaration-identifier']);
      if (!row || app.identifier !== row.bundle) continue;
      const status = { observed: now(), state: app._removed === true ? 'removed' : reportedText(app.state),
        name: reportedText(app.name), version: reportedText(app['short-version']) ?? reportedText(app.version),
        externalVersionID: Number.isSafeInteger(app['external-version-id']) ? app['external-version-id'] : undefined,
        updateState: reportedText(app['update-state']), reasons: Array.isArray(app.reasons) ? app.reasons : undefined };
      appObserved.run(JSON.stringify(status), device, row.bundle);
    }
  }

  function view(rows) {
    return rows.map(row => ({
      bundleID: row.bundle, payload: row.payload ? JSON.parse(row.payload) : null, updated: row.updated,
      configurationState: row.configuration_state, status: row.app_status ? JSON.parse(row.app_status) : null,
    }));
  }

  return {
    change, appendDeclarations, observe, view,
    rows: device => byDevice.all(device),
    active: (device, bundle) => !!byBundle.get(device, bundle)?.payload,
  };
}
