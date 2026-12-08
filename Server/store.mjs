import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { buildCommand, inventoryCommand, managedInstall, readPlist, requireValue, securityCommand, userInventoryCommand, writePlist } from './protocol.mjs';

export const secret = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const now = () => new Date().toISOString();
const appStatusRetry = 15_000;
const recentManagementWindow = 2 * 60_000;

function certificateSummary(item) {
  if (typeof item?.CommonName !== 'string' || typeof item.IsIdentity !== 'boolean') return null;
  let expires = null;
  if (item.Data instanceof Uint8Array) {
    try { expires = new X509Certificate(item.Data).validToDate?.toISOString() ?? null; }
    catch { /* Retain the reported name when the certificate can't be parsed. */ }
  }
  return { name: item.CommonName.slice(0, 256), identity: item.IsIdentity, expires };
}

export function openStore(path, key) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY, label TEXT NOT NULL, invite TEXT UNIQUE, invite_until INTEGER NOT NULL,
      agent TEXT UNIQUE, managed_agent TEXT UNIQUE, download TEXT UNIQUE, download_until INTEGER, fingerprint TEXT UNIQUE,
      udid TEXT, phase TEXT NOT NULL DEFAULT 'pending', push TEXT, inventory TEXT, security TEXT,
      apps TEXT, profiles TEXT, last_seen TEXT, last_agent TEXT, update_policy TEXT, ddm_token TEXT, ddm_updated TEXT,
      ddm_status TEXT, location TEXT, shared_location TEXT, reported TEXT, push_after INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS enrolled_udid ON devices(udid) WHERE phase = 'enrolled';
    CREATE TABLE IF NOT EXISTS commands (
      id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES devices(id), action TEXT NOT NULL,
      body TEXT NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL,
      retry_after INTEGER NOT NULL DEFAULT 0, response TEXT
    );
    CREATE INDEX IF NOT EXISTS commands_queue ON commands(device, state, retry_after);
    CREATE TABLE IF NOT EXISTS agent_work_access (
      device TEXT PRIMARY KEY REFERENCES devices(id), enabled INTEGER NOT NULL,
      command TEXT NOT NULL REFERENCES commands(id)
    );
    CREATE TABLE IF NOT EXISTS work_data_policies (
      device TEXT PRIMARY KEY REFERENCES devices(id), settings TEXT NOT NULL,
      command TEXT NOT NULL REFERENCES commands(id)
    );
    CREATE TABLE IF NOT EXISTS managed_app_configurations (
      device TEXT NOT NULL REFERENCES devices(id), bundle TEXT NOT NULL, settings TEXT NOT NULL,
      command TEXT NOT NULL REFERENCES commands(id), PRIMARY KEY (device, bundle)
    );
    CREATE TABLE IF NOT EXISTS work_app_policies (
      device TEXT PRIMARY KEY REFERENCES devices(id), apps TEXT NOT NULL, restricted INTEGER NOT NULL,
      transport TEXT NOT NULL, revision TEXT NOT NULL, observed TEXT,
      updated TEXT NOT NULL, command TEXT NOT NULL REFERENCES commands(id)
    );
    CREATE TABLE IF NOT EXISTS work_app_assignments (
      device TEXT PRIMARY KEY REFERENCES devices(id), apps TEXT NOT NULL, revision TEXT
    );
    CREATE TABLE IF NOT EXISTS fleet_policies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, targets TEXT NOT NULL,
      apps TEXT NOT NULL, enabled INTEGER NOT NULL, version TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fleet_deliveries (
      device TEXT NOT NULL REFERENCES devices(id), kind TEXT NOT NULL, transport TEXT NOT NULL, desired TEXT NOT NULL,
      revision TEXT NOT NULL, consent TEXT, command TEXT REFERENCES commands(id), observed TEXT, updated TEXT NOT NULL,
      wake_after INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(device, kind)
    );
    CREATE TABLE IF NOT EXISTS work_focus_demo (
      device TEXT PRIMARY KEY REFERENCES devices(id), command TEXT NOT NULL, enabled INTEGER NOT NULL,
      consent TEXT NOT NULL, revision TEXT, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mdm_push_receipts (
      device TEXT PRIMARY KEY REFERENCES devices(id), observed TEXT NOT NULL, status INTEGER
    );
    CREATE TABLE IF NOT EXISTS content (
      device TEXT PRIMARY KEY REFERENCES devices(id), catalog TEXT NOT NULL, resources TEXT NOT NULL,
      support TEXT, allow_location INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS app_access (
      device TEXT PRIMARY KEY REFERENCES devices(id), policy TEXT, token TEXT NOT NULL, updated TEXT NOT NULL, observed TEXT
    );
    CREATE TABLE IF NOT EXISTS declarative_apps (
      device TEXT NOT NULL REFERENCES devices(id), bundle TEXT NOT NULL, payload TEXT, token TEXT NOT NULL,
      updated TEXT NOT NULL, command TEXT NOT NULL REFERENCES commands(id), configuration_state TEXT NOT NULL,
      app_status TEXT, PRIMARY KEY (device, bundle)
    );
    CREATE TABLE IF NOT EXISTS installed_app_inventory (
      device TEXT PRIMARY KEY REFERENCES devices(id), observed TEXT NOT NULL, apps TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS managed_certificate_inventory (
      device TEXT PRIMARY KEY REFERENCES devices(id), observed TEXT NOT NULL, certificates TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_launch_profiles (
      device TEXT NOT NULL REFERENCES devices(id), bundle TEXT NOT NULL,
      requested INTEGER NOT NULL, applied INTEGER NOT NULL DEFAULT 0,
      command TEXT NOT NULL REFERENCES commands(id),
      PRIMARY KEY (device, bundle)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES devices(id), title TEXT NOT NULL, body TEXT NOT NULL,
      created TEXT NOT NULL, read_at TEXT, deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS messages_device ON messages(device, created);
    CREATE TABLE IF NOT EXISTS replies (
      message TEXT NOT NULL REFERENCES messages(id), id TEXT NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL,
      PRIMARY KEY (message, id)
    );
    CREATE TABLE IF NOT EXISTS ade_profiles (
      definition TEXT PRIMARY KEY, profile_uuid TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ade_assignments (
      serial TEXT PRIMARY KEY, label TEXT NOT NULL, profile_uuid TEXT, assigned_at TEXT NOT NULL,
      device TEXT UNIQUE REFERENCES devices(id), envelope TEXT, suspended INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_enrollments (
      device TEXT PRIMARY KEY REFERENCES devices(id), account TEXT NOT NULL, enrollment_id TEXT UNIQUE,
      code TEXT UNIQUE, code_until INTEGER, token TEXT UNIQUE, token_until INTEGER,
      pending_token TEXT UNIQUE, pending_until INTEGER, signer TEXT, profile TEXT,
      mode TEXT NOT NULL DEFAULT 'BYOD' CHECK (mode IN ('BYOD', 'ADDE'))
    );
    CREATE TABLE IF NOT EXISTS user_enrollment_challenges (
      id TEXT PRIMARY KEY, signer TEXT, device TEXT REFERENCES devices(id), expires INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'BYOD' CHECK (mode IN ('BYOD', 'ADDE'))
    );
    CREATE INDEX IF NOT EXISTS user_enrollment_challenge_expiry ON user_enrollment_challenges(expires);
  `);

  function atomic(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  atomic(() => {
    const columns = db.prepare('PRAGMA table_info(app_access)').all();
    if (!columns.some(column => column.name === 'observed')) db.exec('ALTER TABLE app_access ADD COLUMN observed TEXT');
    const assignmentColumns = db.prepare('PRAGMA table_info(work_app_assignments)').all();
    if (!assignmentColumns.some(column => column.name === 'revision')) {
      db.exec('ALTER TABLE work_app_assignments ADD COLUMN revision TEXT');
    }
    for (const table of ['user_enrollments', 'user_enrollment_challenges']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some(column => column.name === 'mode')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN mode TEXT NOT NULL DEFAULT 'BYOD' CHECK (mode IN ('BYOD', 'ADDE'))`);
      }
    }
  });

  function seal(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  }

  function unseal(value) {
    if (!value) return null;
    const bytes = Buffer.from(value, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
  }

  function queue(device, action, command, delay = 0, state = delay ? 'deferred' : 'queued') {
    const id = randomUUID();
    const body = writePlist({ CommandUUID: id, Command: command });
    db.prepare('INSERT INTO commands(id, device, action, body, state, created, retry_after) VALUES(?,?,?,?,?,?,?)')
      .run(id, device, action, seal(body), state, now(), delay ? Date.now() + delay : 0);
    if (state === 'queued') db.prepare('UPDATE devices SET push_after = 0 WHERE id = ?').run(device);
    return id;
  }

  function nextAppStatusCheck(id) {
    return db.prepare(`SELECT MIN(retry_after) AS due FROM commands
      WHERE device = ? AND action = 'apps' AND state = 'deferred' AND response IS NULL`).get(id).due;
  }

  function queueAppStatus(id, delay = 0) {
    const pending = db.prepare(`SELECT id, state, response FROM commands
      WHERE device = ? AND action = 'apps' AND state IN ('sent', 'queued', 'deferred')
      ORDER BY CASE state WHEN 'sent' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, rowid LIMIT 1`).get(id);
    if (pending) {
      if (!delay && pending.state === 'deferred' && pending.response === null) {
        db.prepare("UPDATE commands SET state = 'queued', retry_after = 0 WHERE id = ?").run(pending.id);
        db.prepare('UPDATE devices SET push_after = 0 WHERE id = ?').run(id);
      }
      return pending.id;
    }
    const command = queue(id, 'apps', { RequestType: 'ManagedApplicationList' }, delay);
    if (delay) {
      db.prepare(`UPDATE devices SET push_after = MIN(push_after, ?) WHERE id = ?
        AND EXISTS (SELECT 1 FROM mdm_push_receipts WHERE device = ? AND status = 200)`).run(nextAppStatusCheck(id), id, id);
    }
    return command;
  }

  function queueAgentInstall(id, input, base) {
    const token = secret();
    const command = managedInstall(input, { serverURL: base, agentToken: token });
    // Preserve a manually paired session until the managed app checks in.
    db.prepare('UPDATE devices SET managed_agent = ? WHERE id = ?').run(digest(token), id);
    return queue(id, 'installAgent', command);
  }

  function queueWorkData(id, input, organization) {
    const command = buildCommand('restrictions', input, { organization, userEnrollment: true });
    const settings = JSON.stringify({
      blockWorkSharing: input.managedToPersonal === false,
      allowPersonalSharing: input.personalToManaged !== false,
      managedPasteboard: input.managedPasteboard === true,
    });
    db.prepare("UPDATE commands SET state = 'canceled' WHERE device = ? AND action = 'restrictions' AND state IN ('queued', 'deferred')")
      .run(id);
    const commandID = queue(id, 'restrictions', command);
    db.prepare(`INSERT INTO work_data_policies(device, settings, command) VALUES (?, ?, ?)
      ON CONFLICT(device) DO UPDATE SET settings = excluded.settings, command = excluded.command`)
      .run(id, settings, commandID);
    return commandID;
  }

  function queueAppConfiguration(id, input, organization) {
    const command = buildCommand('configureApp', input, { organization });
    const previous = db.prepare('SELECT command FROM managed_app_configurations WHERE device = ? AND bundle = ?')
      .get(id, input.bundleID);
    if (previous) db.prepare("UPDATE commands SET state = 'canceled' WHERE id = ? AND state IN ('queued', 'deferred')")
      .run(previous.command);
    const commandID = queue(id, 'configureApp', command);
    db.prepare(`INSERT INTO managed_app_configurations(device, bundle, settings, command) VALUES (?, ?, ?, ?)
      ON CONFLICT(device, bundle) DO UPDATE SET settings = excluded.settings, command = excluded.command`)
      .run(id, input.bundleID, seal(JSON.stringify(input.configuration)), commandID);
    return commandID;
  }

  function enroll(device, data, firstEnrollment, { simulator = false } = {}) {
    atomic(() => {
      const account = db.prepare('SELECT mode, enrollment_id FROM user_enrollments WHERE device = ?').get(device.id);
      const user = account?.mode === 'BYOD';
      if (user) {
        const existing = db.prepare('SELECT device FROM user_enrollments WHERE enrollment_id = ? AND device != ?')
          .get(data.EnrollmentID, device.id);
        requireValue(!existing && (!account.enrollment_id || account.enrollment_id === data.EnrollmentID),
          'Enrollment identity mismatch.', 403);
        db.prepare('UPDATE user_enrollments SET enrollment_id = ? WHERE device = ?').run(data.EnrollmentID, device.id);
      }
      const existing = !user && db.prepare("SELECT id FROM devices WHERE udid = ? AND phase = 'enrolled' AND id != ?")
        .get(data.UDID, device.id);
      requireValue(!existing, 'This device already has an active enrollment.', 409);
      const live = db.prepare('SELECT phase, udid, push FROM devices WHERE id = ?').get(device.id);
      requireValue(live.phase !== 'retired' && (!live.udid || live.udid === data.UDID), 'Enrollment identity mismatch.', 403);
      const token = Buffer.from(data.Token).toString('hex');
      const priorToken = JSON.parse(unseal(live.push) ?? '{}');
      if (priorToken.token !== token || priorToken.magic !== data.PushMagic) {
        db.prepare('DELETE FROM mdm_push_receipts WHERE device = ?').run(device.id);
      }
      const push = seal(JSON.stringify({
        token, magic: data.PushMagic, unlock: (data.UnlockToken ? Buffer.from(data.UnlockToken).toString('base64') : undefined) ?? priorToken.unlock,
      }));
      db.prepare("UPDATE devices SET udid = ?, phase = 'enrolled', push = ?, last_seen = ?, push_after = 0 WHERE id = ?")
        .run(data.UDID ?? null, push, now(), device.id);
      if (live.phase === 'pending') {
        queue(device.id, 'inventory', account ? userInventoryCommand : inventoryCommand);
        if (!simulator) queue(device.id, 'security', securityCommand);
        queue(device.id, 'apps', { RequestType: 'ManagedApplicationList' });
        queue(device.id, 'profiles', { RequestType: 'ProfileList' });
        firstEnrollment?.(device.id);
      }
    });
  }

  function retireDevice(id, suspendADE) {
    db.prepare(`UPDATE devices SET phase = 'retired', invite = NULL, download = NULL, push = NULL,
        location = NULL, shared_location = NULL, last_seen = ? WHERE id = ?`).run(now(), id);
    db.prepare("UPDATE commands SET state = 'canceled', body = '' WHERE device = ? AND state IN ('queued','sent','deferred','licensing')")
      .run(id);
    db.prepare('UPDATE ade_assignments SET envelope = NULL, suspended = MAX(suspended, ?) WHERE device = ?')
      .run(Number(suspendADE), id);
    db.prepare(`UPDATE user_enrollments SET code = NULL, token = NULL, pending_token = NULL, profile = NULL, signer = NULL WHERE device = ?`).run(id);
    db.prepare('DELETE FROM user_enrollment_challenges WHERE device = ?').run(id);
    db.prepare('DELETE FROM app_access WHERE device = ?').run(id);
    db.prepare('DELETE FROM declarative_apps WHERE device = ?').run(id);
    db.prepare('DELETE FROM installed_app_inventory WHERE device = ?').run(id);
    db.prepare('DELETE FROM managed_certificate_inventory WHERE device = ?').run(id);
    db.prepare('DELETE FROM app_launch_profiles WHERE device = ?').run(id);
    db.prepare('DELETE FROM agent_work_access WHERE device = ?').run(id);
    db.prepare('DELETE FROM work_app_policies WHERE device = ?').run(id);
    db.prepare('DELETE FROM work_app_assignments WHERE device = ?').run(id);
    db.prepare('DELETE FROM work_focus_demo WHERE device = ?').run(id);
    db.prepare('DELETE FROM fleet_deliveries WHERE device = ?').run(id);
    db.prepare('DELETE FROM work_data_policies WHERE device = ?').run(id);
    db.prepare('DELETE FROM managed_app_configurations WHERE device = ?').run(id);
    db.prepare('DELETE FROM mdm_push_receipts WHERE device = ?').run(id);
  }

  function retire(id, { suspendADE = false } = {}) {
    atomic(() => retireDevice(id, suspendADE));
  }

  function connect(device, data, { userEnrollment = false } = {}) {
    return atomic(() => {
      if (data.Status !== 'Idle') {
        const current = db.prepare('SELECT action, body, state, response FROM commands WHERE id = ? AND device = ?').get(data.CommandUUID, device.id);
        requireValue(current && !['queued', 'licensing'].includes(current.state), 'Unknown command UUID.', 400);
        if (current.state === 'sent' || current.state === 'deferred') {
          const license = current.action.startsWith('licensedInstall:') ? JSON.parse(current.response)?.license : undefined;
          if (data.Status === 'NotNow') {
            const newerFleet = current.action === 'fleetPolicy' && !db.prepare('SELECT 1 FROM fleet_deliveries WHERE command=?').get(data.CommandUUID);
            const newerWorkData = userEnrollment && current.action === 'restrictions' && db.prepare(`SELECT 1 FROM commands
              WHERE device = ? AND action = 'restrictions' AND rowid > (SELECT rowid FROM commands WHERE id = ?) LIMIT 1`)
              .get(device.id, data.CommandUUID);
            const configuredApp = current.action === 'configureApp' && readPlist(unseal(current.body)).Command.Settings[0].Identifier;
            const newerAppConfiguration = configuredApp && db.prepare(`SELECT 1 FROM managed_app_configurations
              WHERE device = ? AND bundle = ? AND command != ?`).get(device.id, configuredApp, data.CommandUUID);
            db.prepare("UPDATE commands SET state = ?, retry_after = ?, response = ? WHERE id = ?")
              .run(newerFleet || newerWorkData || newerAppConfiguration ? 'canceled' : 'deferred', Date.now() + 5 * 60_000,
                JSON.stringify({ status: data.Status, receivedAt: now(), license }), data.CommandUUID);
            return null;
          }
          const parts = {
            inventory: ['inventory', data.QueryResponses],
            security: ['security', data.SecurityInfo],
            apps: ['apps', data.ManagedApplicationList],
            profiles: ['profiles', data.ProfileList],
            lostLocation: ['location', {
              Latitude: data.Latitude, Longitude: data.Longitude, HorizontalAccuracy: data.HorizontalAccuracy, at: now(),
            }],
          };
          if (data.Status === 'Acknowledged' && parts[current.action]?.[1]) {
            const [column, reported] = parts[current.action];
            let value = reported;
            if (userEnrollment && current.action === 'inventory') {
              value = Object.fromEntries(userInventoryCommand.Queries.filter(key => typeof reported[key] === 'string')
                .map(key => [key, reported[key]]));
            }
            if (userEnrollment && current.action === 'security') {
              value = typeof reported.PasscodeCompliant === 'boolean' ? { PasscodeCompliant: reported.PasscodeCompliant } : {};
            }
            db.prepare(`UPDATE devices SET ${column} = ? WHERE id = ?`).run(JSON.stringify(value), device.id);
          }
          if (!userEnrollment && current.action === 'installedApps' && data.Status === 'Acknowledged' &&
              Array.isArray(data.InstalledApplicationList)) {
            const apps = data.InstalledApplicationList
              .filter(item => typeof item?.Identifier === 'string' && typeof item.Name === 'string')
              .map(item => ({
                bundleID: item.Identifier, name: item.Name, version: typeof item.ShortVersion === 'string' ? item.ShortVersion : null,
                ...(item.AppStoreVendable === true ? { storeApp: true } : {}),
                ...(item.DeviceBasedVPP === true ? { deviceLicensed: true } : {}),
                ...(item.IsAppClip === true || item.Installing === true ? { unavailable: true } : {}),
              }));
            db.prepare(`INSERT INTO installed_app_inventory(device, observed, apps) VALUES (?, ?, ?)
              ON CONFLICT(device) DO UPDATE SET observed=excluded.observed, apps=excluded.apps`)
              .run(device.id, now(), JSON.stringify(apps));
          }
          if (current.action === 'certificates' && data.Status === 'Acknowledged' && Array.isArray(data.CertificateList)) {
            const certificates = data.CertificateList.map(certificateSummary).filter(Boolean);
            db.prepare(`INSERT INTO managed_certificate_inventory(device, observed, certificates) VALUES (?, ?, ?)
              ON CONFLICT(device) DO UPDATE SET observed=excluded.observed, certificates=excluded.certificates`)
              .run(device.id, now(), JSON.stringify(certificates));
          }
          const restrictions = !userEnrollment && current.action === 'effectiveRestrictions' && data.Status === 'Acknowledged'
            ? data.GlobalRestrictions : undefined;
          const appOperation = current.action.match(/^(manageApp|updateApp):(.+)$/);
          const installing = current.action === 'installApp' || current.action.startsWith('catalog:') ||
            current.action.startsWith('licensedInstall:');
          const install = installing && data.Status === 'Acknowledged' && !data.RejectionReason &&
            !['Failed', 'UserRejected', 'UserInstalledApp', 'PromptingForManagement', 'ManagementRejected'].includes(data.State)
            ? readPlist(unseal(current.body)).Command : null;
          const reportedBundle = typeof data.Identifier === 'string' &&
            /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(data.Identifier) && data.Identifier.length < 200
            ? data.Identifier : undefined;
          const app = appOperation || install ? {
            bundleID: appOperation?.[2] ?? reportedBundle,
            operation: appOperation?.[1] ?? 'install',
            storeID: install?.iTunesStoreID,
            state: typeof data.State === 'string' ? data.State : undefined,
            rejection: typeof data.RejectionReason === 'string' ? data.RejectionReason : undefined,
          } : undefined;
          const response = JSON.stringify({ status: data.Status, receivedAt: now(), errors: data.ErrorChain, restrictions, license, app, settings: (Array.isArray(data.Settings) ? data.Settings : []).map(item => ({
            item: item.Item, status: item.Status, identifier: item.Identifier, errors: item.ErrorChain,
          })) });
          const failedSetting = Array.isArray(data.Settings) && data.Settings.some(item => item.Status === 'Error' || item.Status === 'CommandFormatError');
          db.prepare("UPDATE commands SET state = ?, response = ?, body = '' WHERE id = ?")
            .run(data.Status === 'Acknowledged' && !failedSetting ? 'acknowledged' : 'error', response, data.CommandUUID);
          if (current.action === 'deviceAppAccess' && data.Status === 'Acknowledged' && !failedSetting) {
            db.prepare('UPDATE app_launch_profiles SET applied = requested WHERE device = ? AND command = ?')
              .run(device.id, data.CommandUUID);
          }
          if (data.Status === 'Acknowledged' && (appOperation || installing || ['removeApp', 'installAgent'].includes(current.action))) {
            queueAppStatus(device.id);
          }
          if (data.Status === 'Acknowledged' && ['homeScreenLayout', 'removeHomeScreenLayout', 'setupCompanyMail'].includes(current.action)) {
            queue(device.id, 'profiles', { RequestType: 'ProfileList' });
          }
          if (data.Status === 'Acknowledged' && ['passcode', 'clearPasscode'].includes(current.action)) {
            db.prepare(`UPDATE devices SET security = json_remove(security,
              '$.PasscodePresent', '$.PasscodeCompliant', '$.PasscodeCompliantWithProfiles') WHERE id = ?`).run(device.id);
            const pendingSecurity = db.prepare(`SELECT 1 FROM commands WHERE device = ? AND action = 'security'
              AND state = 'queued'`).get(device.id);
            if (!pendingSecurity) queue(device.id, 'security', securityCommand);
          }
          if (data.Status === 'Acknowledged' && current.action === 'apps' && data.ManagedApplicationList) {
            const inProgress = Object.entries(data.ManagedApplicationList).filter(([, app]) =>
              ['Installing', 'Updating', 'Prompting', 'PromptingForManagement', 'PromptingForUpdate'].includes(app?.Status));
            if (inProgress.length) {
              const recent = db.prepare(`SELECT action FROM commands WHERE device = ? AND created >= ?
                AND state = 'acknowledged' AND action LIKE 'manageApp:%'`)
                .all(device.id, new Date(Date.now() - recentManagementWindow).toISOString());
              const recentConsent = inProgress.some(([bundle, app]) => app.Status === 'PromptingForManagement' &&
                recent.some(command => command.action === 'manageApp:' + bundle));
              queueAppStatus(device.id, recentConsent ? appStatusRetry : 5 * 60_000);
            } else {
              db.prepare(`UPDATE commands SET state = 'canceled', body = '' WHERE device = ?
                AND action = 'apps' AND state = 'deferred' AND response IS NULL`).run(device.id);
            }
          }
          if (data.Status === 'Acknowledged' && current.action === 'endLostMode') {
            db.prepare('UPDATE devices SET location = NULL WHERE id = ?').run(device.id);
          }
          if (data.Status === 'Acknowledged' && ['erase', 'unenroll'].includes(current.action)) {
            retireDevice(device.id, false);
            return null;
          }
        }
      }
      const next = db.prepare(`SELECT id, body, state FROM commands WHERE device = ? AND
        (state IN ('sent', 'queued') OR (state = 'deferred' AND retry_after <= ?))
        ORDER BY (state = 'sent') DESC, rowid LIMIT 1`).get(device.id, Date.now());
      if (!next) return null;
      db.prepare("UPDATE commands SET state = 'sent' WHERE id = ?").run(next.id);
      return unseal(next.body);
    });
  }

  function details(id) {
    const row = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    requireValue(row, 'Device not found.', 404);
    return row;
  }

  return { db, atomic, queue, queueAppStatus, nextAppStatusCheck, queueAgentInstall, queueWorkData,
    queueAppConfiguration, enroll, retire, connect, details, seal, unseal };
}
