import { randomUUID, timingSafeEqual } from 'node:crypto';
import { appleEnrollmentClient, verifyMachineInfo } from './apple-enrollment.mjs';
import { issueProfile } from './credentials.mjs';
import { RequestError, requireValue, string } from './protocol.mjs';
import { digest, now } from './store.mjs';

const validity = 15 * 60_000;
const machineInfoLimit = 64 * 1024;
const serialPattern = /^[A-Z0-9]{6,32}$/;
const cursorPattern = /^[A-Fa-f0-9]{1,1000}$/;
const uuidPattern = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const mobile = value => value === 'iPhone' || value === 'iPad';
const activeProfile = value => value === 'assigned' || value === 'pushed';
const normalizedUUID = value => typeof value === 'string' && uuidPattern.test(value)
  ? value.replaceAll('-', '').toLowerCase() : null;
const sameProfile = (actual, expected) => !!normalizedUUID(expected) && normalizedUUID(actual) === normalizedUUID(expected);

function serialNumber(value) {
  const serial = typeof value === 'string' ? value.trim().toUpperCase() : '';
  requireValue(serialPattern.test(serial), 'Enter a valid Apple serial number.');
  return serial;
}

export function automatedEnrollment(config, store) {
  if (!config.ade) return null;
  const { db } = store;
  const apple = appleEnrollmentClient(config.ade.token, config.ade.transport);
  const busy = new Set();
  let pendingDefinition;
  let activeVerifications = 0;
  const assignments = db.prepare(`SELECT a.*, d.phase FROM ade_assignments a
    LEFT JOIN devices d ON d.id = a.device WHERE a.serial = ?`);
  const keyHash = Buffer.from(digest(config.ade.key), 'hex');

  function settings() {
    return {
      profile_name: 'Velox MDM Automated Enrollment', url: config.base + '/ade/enroll/' + config.ade.key,
      is_supervised: true, is_mandatory: true, is_mdm_removable: false,
    };
  }

  async function profileID() {
    const profile = settings();
    const hash = digest(JSON.stringify(profile));
    const existing = db.prepare('SELECT profile_uuid FROM ade_profiles WHERE definition = ?').get(hash);
    if (existing) return existing.profile_uuid;
    pendingDefinition ??= (async () => {
      const response = await apple('/profile', profile);
      requireValue(typeof response.profile_uuid === 'string' && uuidPattern.test(response.profile_uuid),
        'Apple returned an invalid enrollment profile.', 502);
      db.prepare('INSERT INTO ade_profiles(definition, profile_uuid) VALUES (?, ?)').run(hash, response.profile_uuid);
      return response.profile_uuid;
    })().finally(() => { pendingDefinition = null; });
    return pendingDefinition;
  }

  async function exclusive(serial, perform) {
    requireValue(!busy.has(serial), 'Enrollment is busy for this device. Try again shortly.', 409);
    busy.add(serial);
    try { return await perform(); }
    finally { busy.delete(serial); }
  }

  async function lookup(serial) {
    const response = await apple('/devices', { devices: [serial] });
    const device = response.devices?.[serial];
    requireValue(device && Object.getPrototypeOf(device) === Object.prototype &&
      (device.serial_number == null || device.serial_number === serial),
      'This device is not assigned to the Velox MDM server in Apple Business.', 404);
    requireValue(mobile(device.device_family), 'Automated enrollment is available for iPhone and iPad.', 409);
    return { ...device, serial_number: serial };
  }

  function view(device) {
    const serial = device.serial_number;
    const assignment = assignments.get(serial);
    const profileAssigned = sameProfile(device.profile_uuid, assignment?.profile_uuid) && activeProfile(device.profile_status);
    return {
      serial, model: device.model || device.device_family,
      profileAssigned, assigned: profileAssigned && !assignment.suspended,
      deviceID: assignment?.device ?? null,
      enrollment: assignment?.phase ?? null,
    };
  }

  async function devices(input) {
    const cursor = input.cursor;
    requireValue(cursor == null || (typeof cursor === 'string' && cursorPattern.test(cursor)), 'Invalid Apple device cursor.');
    const result = await apple('/server/devices', { limit: 100, ...(cursor ? { cursor } : {}) });
    requireValue(Array.isArray(result.devices) && (result.more_to_follow !== true ||
      (typeof result.cursor === 'string' && cursorPattern.test(result.cursor) && result.cursor !== cursor)),
    'Apple returned an invalid device list.', 502);
    return {
      devices: result.devices.filter(item => item && mobile(item.device_family) && serialPattern.test(item.serial_number)).map(view),
      cursor: result.more_to_follow ? result.cursor : null,
    };
  }

  async function assign(input) {
    const serial = serialNumber(input.serial);
    return exclusive(serial, async () => {
      const device = await lookup(serial);
      const label = string(input.label || device.model || device.device_family, 'device label', 100);
      let profile = await profileID();
      let result;
      try {
        result = await apple('/profile/devices', { profile_uuid: profile, devices: [serial] });
      } catch (error) {
        if (!(error instanceof RequestError) || error.status !== 404) throw error;
        db.prepare('DELETE FROM ade_profiles WHERE definition = ? AND profile_uuid = ?')
          .run(digest(JSON.stringify(settings())), profile);
        profile = await profileID();
        result = await apple('/profile/devices', { profile_uuid: profile, devices: [serial] });
      }
      if (result.devices?.[serial] === 'THROTTLED') throw new RequestError(429, 'Apple is limiting assignments for this device.');
      requireValue(result.devices?.[serial] === 'SUCCESS', 'Apple did not assign the enrollment profile to this device.', 409);
      store.atomic(() => {
        const previous = assignments.get(serial);
        if (previous?.phase === 'pending' && !sameProfile(profile, previous.profile_uuid)) {
          db.prepare('UPDATE devices SET fingerprint = NULL, download_until = NULL WHERE id = ?').run(previous.device);
          db.prepare('UPDATE ade_assignments SET envelope = NULL WHERE serial = ?').run(serial);
        }
        db.prepare(`INSERT INTO ade_assignments(serial, label, profile_uuid, assigned_at)
          VALUES (?, ?, ?, ?) ON CONFLICT(serial) DO UPDATE SET
          label=excluded.label, profile_uuid=excluded.profile_uuid, assigned_at=excluded.assigned_at, suspended=0`)
          .run(serial, label, profile, now());
      });
      return view({ ...device, profile_uuid: profile, profile_status: 'assigned' });
    });
  }

  async function unassign(input) {
    const serial = serialNumber(input.serial);
    return exclusive(serial, async () => {
      const assignment = assignments.get(serial);
      requireValue(assignment?.profile_uuid, 'This device has no Velox profile assignment.', 404);
      const device = await lookup(serial);
      requireValue(sameProfile(device.profile_uuid, assignment.profile_uuid),
        'This device has a different enrollment profile in Apple Business.', 409);
      const result = await apple('/profile/devices', { devices: [serial], profile_uuid: assignment.profile_uuid }, 'DELETE');
      requireValue(result.devices?.[serial] === 'SUCCESS', 'Apple did not remove the enrollment profile assignment.', 409);
      db.prepare(`UPDATE ade_assignments SET profile_uuid = NULL, suspended = 1, envelope = NULL WHERE serial = ?`).run(serial);
      return view({ ...device, profile_uuid: null, profile_status: 'removed' });
    });
  }

  function authorizePath(key) {
    return typeof key === 'string' && timingSafeEqual(keyHash, Buffer.from(digest(key), 'hex'));
  }

  async function activate(cms) {
    requireValue(cms.length > 0 && cms.length <= machineInfoLimit, 'Invalid Apple device identity.');
    requireValue(activeVerifications < 4, 'Enrollment is busy. Try again shortly.', 503);
    activeVerifications++;
    try {
      const info = await verifyMachineInfo(cms, { openssl: config.openssl, trustPath: config.ade.trustPath });
      const serial = serialNumber(info.SERIAL);
      requireValue(typeof info.UDID === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(info.UDID) &&
        /^(?:iPhone|iPad)\d+,\d+$/.test(info.PRODUCT ?? ''), 'Invalid iPhone or iPad enrollment identity.');
      return await exclusive(serial, async () => {
        const assignment = assignments.get(serial);
        requireValue(assignment?.profile_uuid && !assignment.suspended, 'This device has no active enrollment assignment.', 403);
        const device = await lookup(serial);
        requireValue(info.PRODUCT.startsWith(device.device_family) && sameProfile(device.profile_uuid, assignment.profile_uuid) &&
          activeProfile(device.profile_status), 'This device has no active enrollment assignment.', 403);
        return issueForAssignment(assignment, info.UDID);
      });
    } finally {
      activeVerifications--;
    }
  }

  async function issueForAssignment(assignment, udid) {
    const current = assignment.device && store.details(assignment.device);
    requireValue(!current || current.udid === udid, 'Apple device identity does not match this assignment.', 403);
    requireValue(!db.prepare("SELECT id FROM devices WHERE udid = ? AND phase = 'enrolled'").get(udid),
      'This device already has an active MDM enrollment.', 409);
    if (current?.phase === 'pending' && current.download_until > Date.now() && assignment.envelope) {
      return Buffer.from(store.unseal(assignment.envelope), 'base64');
    }
    const signed = await issueProfile(config);
    return store.atomic(() => {
      const live = assignments.get(assignment.serial);
      requireValue(live?.profile_uuid === assignment.profile_uuid && !live.suspended, 'Enrollment assignment changed.', 409);
      requireValue(!db.prepare("SELECT id FROM devices WHERE udid = ? AND phase = 'enrolled'").get(udid),
        'This device already has an active MDM enrollment.', 409);
      const expires = Date.now() + validity;
      const id = current?.phase === 'pending' ? current.id : randomUUID();
      if (current?.phase === 'pending') {
        const changed = db.prepare(`UPDATE devices SET fingerprint = ?, download_until = ?
          WHERE id = ? AND phase = 'pending'`).run(signed.fingerprint, expires, id);
        requireValue(changed.changes === 1, 'Enrollment changed. Try again.', 409);
      } else {
        db.prepare(`INSERT INTO devices(id,label,invite_until,fingerprint,udid,download_until) VALUES (?,?,0,?,?,?)`)
          .run(id, assignment.label, signed.fingerprint, udid, expires);
      }
      db.prepare('UPDATE ade_assignments SET device = ?, envelope = ? WHERE serial = ?')
        .run(id, store.seal(signed.profile.toString('base64')), assignment.serial);
      return signed.profile;
    });
  }

  function didEnroll(id) {
    const row = db.prepare('UPDATE ade_assignments SET envelope = NULL WHERE device = ? RETURNING device').get(id);
    if (row && config.ade.agent) store.queueAgentInstall(id, config.ade.agent, config.base);
  }

  function revoke(id) {
    const assignment = db.prepare('SELECT serial FROM ade_assignments WHERE device = ?').get(id);
    const retire = () => store.retire(id, { suspendADE: true });
    return assignment ? exclusive(assignment.serial, retire) : retire();
  }

  function prune() {
    db.prepare(`UPDATE ade_assignments SET envelope = NULL WHERE envelope IS NOT NULL AND device IN (
      SELECT id FROM devices WHERE download_until <= ? OR phase != 'pending'
    )`).run(Date.now());
  }

  return { devices, assign, unassign, authorizePath, activate, didEnroll, prune, revoke };
}
