import { randomUUID } from 'node:crypto';
import { appAccessDeclaration, fleetProfileCommand, identifier, requireValue, string, veloxAppID } from './protocol.mjs';
import { now } from './store.mjs';

const configurationID = 'velox.fleet.blocked-apps';
const activationID = configurationID + '.activation';
const statusID = configurationID + '.status';
const kinds = ['blockApps', 'workSharing'];
const protectedApps = new Set([veloxAppID, 'com.apple.springboard', 'com.apple.preferences', 'com.apple.mobilephone']);
const social = [
  ['Instagram', 'com.burbn.instagram'], ['Facebook', 'com.facebook.Facebook'], ['TikTok', 'com.zhiliaoapp.musically'],
  ['Snapchat', 'com.toyopagroup.picaboo'], ['X', 'com.atebits.Tweetie2'], ['Threads', 'com.burbn.barcelona'],
  ['Reddit', 'com.reddit.Reddit'],
].map(([name, id]) => ({ name, id }));
const includes = (policy, id) => policy.scope === 'all' || policy.targets.includes(id);
const parse = value => JSON.parse(value || '{}');

export function fleetPolicies(store, config, { physicalAppAccess, isSimulator, wakeWorkFocus, iconsFor }) {
  const { db } = store;
  const readDelivery = db.prepare('SELECT * FROM fleet_deliveries WHERE device=? AND kind=?');
  const roster = db.prepare(`SELECT d.id, d.label, d.phase, d.udid, d.inventory, d.reported, u.mode
    FROM devices d LEFT JOIN user_enrollments u ON u.device=d.id WHERE d.phase='enrolled' ORDER BY d.label, d.id`);
  const pendingWakes = db.prepare(`SELECT f.device, d.reported FROM fleet_deliveries f JOIN devices d ON d.id=f.device
    WHERE f.transport='agent' AND d.phase='enrolled' AND f.observed IS NULL AND f.wake_after<=? LIMIT 20`);

  function policies() {
    return db.prepare('SELECT * FROM fleet_policies ORDER BY name COLLATE NOCASE, id').all().map(row => ({
      ...row, enabled: Boolean(row.enabled), targets: JSON.parse(row.targets), apps: JSON.parse(row.apps),
    }));
  }
  function isPhone(device) {
    const inventory = parse(device.inventory);
    return device.phase === 'enrolled' && !isSimulator(device.udid, inventory) &&
      /^iPhone/.test(inventory.ModelName || inventory.ProductName || parse(device.reported).model || '');
  }
  function desiredFor(rules, kind, device) {
    const active = rules.filter(p => p.enabled && p.kind === kind && includes(p, device));
    if (kind === 'workSharing') return active.length ? ['managedDocuments'] : [];
    const apps = new Map();
    for (const p of active) for (const app of p.apps) apps.set(app.id.toLowerCase(), app.id);
    return [...apps.values()].sort();
  }
  function transportFor(device, kind) {
    if (kind === 'workSharing') return 'profile';
    const inventory = parse(device.inventory);
    if (physicalAppAccess(device, inventory, device.mode === 'BYOD')) {
      return parseInt(inventory.OSVersion, 10) >= 27 ? 'declaration' : 'profile';
    }
    return 'agent';
  }
  function agentIssue(device) {
    const focus = parse(device.reported).workFocus;
    if (!config.workFocusDemo) return 'App control is disabled on this server';
    if (!focus?.consoleApps || !focus.demoConsent || focus.permissionLostAt) return 'Allow app control in MDM';
    if (focus.fleetPolicies === false) return 'Finish app policy setup in MDM';
    if (!focus.fleetPolicies) return 'Update MDM on this iPhone';
    return null;
  }

  function reconcile(device, rules = policies(), retry = false) {
    if (!isPhone(device)) return;
    for (const kind of kinds) {
      if (retry && retry !== kind) continue;
      const prior = readDelivery.get(device.id, kind);
      const apps = desiredFor(rules, kind, device.id);
      const desired = JSON.stringify(apps);
      if (!prior && !apps.length) continue;
      const transport = prior?.transport === 'profile' && kind === 'blockApps' ? 'profile' : transportFor(device, kind);
      const consent = transport === 'agent' ? parse(device.reported).workFocus?.demoConsent ?? null : null;
      if (prior?.desired === desired && prior.transport === transport && prior.consent === consent) {
        if (!retry) continue;
        const state = deliveryState(device, prior);
        if (state === 'Waiting for iPhone') {
          if (transport === 'agent') {
            db.prepare('UPDATE fleet_deliveries SET wake_after=0 WHERE device=? AND kind=?').run(device.id, kind);
          } else if (transport === 'declaration' && db.prepare('SELECT state FROM commands WHERE id=?').get(prior.command)?.state === 'acknowledged') {
            const sync = store.queue(device.id, 'fleetPolicy', { RequestType: 'DeclarativeManagement' });
            db.prepare('UPDATE fleet_deliveries SET command=? WHERE device=? AND kind=?').run(sync, device.id, kind);
          } else {
            db.prepare('UPDATE devices SET push_after=0 WHERE id=?').run(device.id);
          }
        }
        if (state !== 'Failed') continue;
      }
      const revision = randomUUID();
      if (prior?.command) db.prepare("UPDATE commands SET state='canceled' WHERE id=? AND state IN ('queued','deferred')").run(prior.command);
      let command = null;
      if (transport !== 'agent') {
        command = store.queue(device.id, 'fleetPolicy', transport === 'declaration'
          ? { RequestType: 'DeclarativeManagement' } : fleetProfileCommand(kind, apps, config.organization));
      }
      db.prepare(`INSERT INTO fleet_deliveries(device,kind,transport,desired,revision,consent,command,updated) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(device,kind) DO UPDATE SET transport=excluded.transport,desired=excluded.desired,revision=excluded.revision,
        consent=excluded.consent,command=excluded.command,updated=excluded.updated,observed=NULL,wake_after=0`)
        .run(device.id, kind, transport, desired, revision, consent, command, now());
    }
  }
  function deliveryState(device, delivery) {
    if (!delivery) return 'Waiting for iPhone';
    if (delivery.transport === 'agent') {
      const issue = agentIssue(device);
      if (issue) return issue;
    }
    const command = delivery.command && db.prepare('SELECT state FROM commands WHERE id=?').get(delivery.command)?.state;
    if (delivery.observed === 'error' || command === 'error') return 'Failed';
    if (delivery.observed === 'applied' || (delivery.transport === 'profile' && command === 'acknowledged')) return 'Applied';
    return 'Waiting for iPhone';
  }
  function list() {
    const phones = roster.all().filter(isPhone);
    const rules = policies();
    const apps = new Map();
    function add(app) {
      if (app.id && app.name && !protectedApps.has(app.id.toLowerCase())) apps.set(app.id.toLowerCase(), app);
    }
    social.forEach(add);
    rules.forEach(p => p.apps.forEach(add));
    const inventory = db.prepare('SELECT apps FROM installed_app_inventory WHERE device=?');
    for (const phone of phones) {
      if (phone.mode === 'BYOD') continue;
      for (const app of JSON.parse(inventory.get(phone.id)?.apps || '[]')) add({ id: app.bundleID, name: app.name });
    }
    const devices = phones.map(phone => ({ id: phone.id, label: phone.label }));
    const deliveries = [];
    for (const phone of phones) for (const kind of kinds) {
      const row = readDelivery.get(phone.id, kind);
      if (row) deliveries.push({ device: phone.id, kind, state: deliveryState(phone, row), clearing: row.desired === '[]' });
    }
    const catalog = [...apps.values()].sort((a,b) => a.name.localeCompare(b.name));
    const { appIcons, appIconsLoading } = iconsFor(catalog.map(a => a.id));
    return { policies: rules, devices, deliveries, catalog, socialApps: social.map(a => a.id), appIcons, appIconsLoading };
  }
  function save(id, input) {
    return store.atomic(() => {
      const rules = policies();
      const prior = rules.find(rule => rule.id === id);
      requireValue(!id || prior, 'Policy not found.', 404);
      requireValue(!prior || prior.version === input.version, 'This policy changed. Reopen it to use the latest version.', 409);
      const name = string(input.name, 'policy name', 80);
      requireValue(!rules.some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase()), 'Choose a different policy name.', 409);
      requireValue(kinds.includes(input.kind) && (!prior || prior.kind === input.kind), 'Choose a valid policy type.');
      requireValue(['all','selected'].includes(input.scope) && typeof input.enabled === 'boolean', 'Choose the iPhones and policy status.');
      const phones = roster.all().filter(isPhone);
      const targets = input.scope === 'all' ? [] : input.targets;
      requireValue(Array.isArray(targets) && (input.scope === 'all' || targets.length > 0) &&
        targets.every(target => phones.some(phone => phone.id === target) || prior?.targets.includes(target)), 'Select enrolled iPhones.');
      const apps = input.kind === 'workSharing' ? [] : input.apps;
      requireValue(Array.isArray(apps) && apps.length <= 50 && (input.kind !== 'blockApps' || apps.length), 'Choose between 1 and 50 apps.');
      const cleanApps = apps.map(app => {
        const id = identifier(app?.id);
        requireValue(!protectedApps.has(id.toLowerCase()), 'This app must stay available.');
        return { id, name: string(app.name, 'app name', 100) };
      });
      const policy = { id: id || randomUUID(), name, kind: input.kind, scope: input.scope, targets: [...new Set(targets)],
        apps: [...new Map(cleanApps.map(a => [a.id.toLowerCase(), a])).values()], enabled: input.enabled, version: randomUUID() };
      const next = [...rules.filter(p => p.id !== id), policy];
      requireValue([null,...phones.map(d => d.id)].every(phone => desiredFor(next,'blockApps',phone).length <= 50),
        'Overlapping policies can block up to 50 different apps on each iPhone.', 409);
      db.prepare(`INSERT INTO fleet_policies(id,name,kind,scope,targets,apps,enabled,version) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, scope=excluded.scope, targets=excluded.targets,
        apps=excluded.apps,enabled=excluded.enabled,version=excluded.version`)
        .run(policy.id, name, policy.kind, policy.scope, JSON.stringify(policy.targets), JSON.stringify(policy.apps), Number(policy.enabled), policy.version);
      for (const phone of phones) reconcile(phone, next);
      return policy.id;
    });
  }
  function remove(id, version) {
    store.atomic(() => {
      const prior = db.prepare('SELECT version FROM fleet_policies WHERE id=?').get(id);
      requireValue(prior, 'Policy not found.', 404);
      requireValue(prior.version === version, 'This policy changed. Reopen it before removing it.', 409);
      db.prepare('DELETE FROM fleet_policies WHERE id=?').run(id);
      const rules = policies();
      for (const phone of roster.all()) reconcile(phone, rules);
    });
  }
  function retry(id) {
    store.atomic(() => {
      const rules = policies();
      const rule = rules.find(p => p.id === id);
      requireValue(rule, 'Policy not found.', 404);
      for (const phone of roster.all().filter(isPhone)) {
        const prior = readDelivery.get(phone.id, rule.kind);
        if (prior && (includes(rule, phone.id) || prior.desired === '[]')) reconcile(phone, rules, rule.kind);
      }
    });
  }
  function agentPolicy(device) {
    const row = readDelivery.get(device.id, 'blockApps');
    if (!row || row.transport !== 'agent' || device.phase !== 'enrolled' || agentIssue(device)) return null;
    return { revision: row.revision, apps: JSON.parse(row.desired), consent: row.consent, needsReceipt: row.observed !== 'applied' };
  }
  function acknowledge(device, focus) {
    if (typeof focus?.fleetRevision !== 'string' || typeof focus.demoConsent !== 'string' || agentIssue(device)) return;
    db.prepare(`UPDATE fleet_deliveries SET observed='applied' WHERE device=? AND kind='blockApps' AND transport='agent'
      AND revision=? AND consent=?`).run(device.id, focus.fleetRevision, focus.demoConsent);
  }
  async function wakeAgents() {
    if (!wakeWorkFocus) return;
    const time = Date.now();
    await Promise.all(pendingWakes.all(time).map(async ({device, reported}) => {
      db.prepare("UPDATE fleet_deliveries SET wake_after=? WHERE device=? AND kind='blockApps'").run(time + 15 * 60000, device);
      const focus = parse(reported).workFocus;
      if (!focus?.appPushToken || agentIssue({ reported })) return;
      try { await wakeWorkFocus(store.unseal(focus.appPushToken), Boolean(focus.focusAlerts), true); }
      catch { /* The desired policy remains available on the next check-in. */ }
    }));
  }
  function declaration(device) {
    const row = readDelivery.get(device, 'blockApps');
    return row?.transport === 'declaration' ? row : null;
  }
  function append(row, add) {
    if (!row) return;
    const apps = JSON.parse(row.desired);
    function entry(type, group, Type, Identifier, Payload) {
      add(type, group, { Type, Identifier, Payload, ServerToken: row.revision });
    }
    entry('activation', 'Activations','com.apple.activation.simple',activationID,{ StandardConfigurations: apps.length ? [configurationID,statusID] : [statusID] });
    entry('configuration', 'Configurations','com.apple.configuration.management.status-subscriptions',statusID,{ StatusItems: [{Name:'management.declarations'}] });
    if (apps.length) entry('configuration','Configurations','com.apple.configuration.app.settings',configurationID,appAccessDeclaration({blockedApps:apps}));
  }
  function observe(row, report) {
    if (!row) return;
    const entries = report.StatusItems?.management?.declarations;
    if (!Array.isArray(entries?.configurations)) return;
    const match = (entry, id) => entry?.identifier === id && entry['server-token'] === row.revision;
    const config = entries.configurations.find(e => match(e, configurationID));
    const activation = Array.isArray(entries.activations) && entries.activations.find(e => match(e, activationID));
    const active = e => e?.active && e.valid === 'valid';
    const applied = row.desired === '[]' ? active(activation) && !entries.configurations.some(e => e.identifier === configurationID && !e._removed) : active(config);
    const state = config?.valid === 'invalid' || activation?.valid === 'invalid' ? 'error' : applied ? 'applied' : null;
    if (state) db.prepare("UPDATE fleet_deliveries SET observed=? WHERE device=? AND kind='blockApps' AND revision=?").run(state,row.device,row.revision);
  }
  function restore() {
    store.atomic(() => {
      const rules = policies();
      for (const device of roster.all()) reconcile(device, rules);
    });
  }
  return { list, restore, save, remove, retry, reconcile, agentPolicy, acknowledge, wakeAgents, declaration, append, observe };
}
