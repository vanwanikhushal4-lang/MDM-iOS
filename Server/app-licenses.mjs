import { readFileSync } from 'node:fs';
import { managedInstall, requireValue } from './protocol.mjs';
import { now } from './store.mjs';

const origin = 'https://vpp.itunes.apple.com';
const eventID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const serialPattern = /^[A-Z0-9]{6,32}$/i;
const expiration = 24 * 60 * 60_000;

export function readAppsBooksConfig(env) {
  if (!env.MDM_APPS_BOOKS_TOKEN) return null;
  const token = readFileSync(env.MDM_APPS_BOOKS_TOKEN, 'utf8').trim();
  if (!/^[A-Za-z0-9+/_=-]{32,32768}$/.test(token)) throw new Error('Invalid Apple Apps and Books location token file.');
  return { token };
}

export function appLicenses(config, store) {
  if (!config) return null;
  const transport = config.transport ?? fetch;
  const { db } = store;
  const pending = db.prepare(`SELECT c.id, c.device, c.response, c.created, d.inventory
    FROM commands c JOIN devices d ON d.id = c.device
    WHERE c.state = 'licensing' AND c.retry_after <= ? AND d.phase = 'enrolled'
    ORDER BY c.retry_after, c.rowid LIMIT 1`);
  const reschedule = db.prepare("UPDATE commands SET response = ?, retry_after = ? WHERE id = ? AND state = 'licensing'");
  const findInstall = db.prepare(`SELECT id FROM commands WHERE device = ? AND action = ?
    AND state IN ('licensing', 'queued', 'deferred', 'sent') ORDER BY rowid DESC LIMIT 1`);
  let working = false;
  let unavailableUntil = 0;

  async function apple(path, query, input) {
    const url = new URL('/mdm/v2/' + path, origin);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    const response = await transport(url, {
      method: input ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8_000),
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + config.token,
        ...(input ? { 'Content-Type': 'application/json' } : {}) },
      ...(input ? { body: JSON.stringify(input) } : {}),
    });
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      if (response.status === 429 || retryAfter) {
        const delay = Number(retryAfter) > 0 ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - Date.now();
        unavailableUntil = Date.now() + Math.max(60_000, delay || 0);
      }
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return { error: 'Apple rejected the Apps and Books location token or its permissions.' };
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        return { error: `Apps and Books rejected the request (HTTP ${response.status}).` };
      }
      throw new Error('Apps and Books is temporarily unavailable.');
    }
    return response.json();
  }

  function queue(device, serial, storeID) {
    requireValue(typeof serial === 'string' && serialPattern.test(serial), 'Query device inventory to obtain its Apple serial number.', 409);
    const command = managedInstall({ storeID, deviceLicensed: true });
    const action = `licensedInstall:${storeID}`;
    const existing = findInstall.get(device, action);
    if (existing) return existing.id;
    const id = store.queue(device, action, command, 0, 'licensing');
    reschedule.run(JSON.stringify({ license: { storeID, state: 'checking' } }), 0, id);
    return id;
  }

  function finish(job, license, error) {
    store.atomic(() => {
      const state = error ? 'error' : 'queued';
      const response = { license: { ...license, state: error ? 'failed' : 'assigned', observed: now(), error } };
      const changed = db.prepare(`UPDATE commands SET state = ?, response = ?, retry_after = 0,
        body = CASE WHEN ? = 'error' THEN '' ELSE body END WHERE id = ? AND state = 'licensing'`)
        .run(state, JSON.stringify(response), state, job.id);
      if (changed.changes && !error) db.prepare('UPDATE devices SET push_after = 0 WHERE id = ?').run(job.device);
    });
  }

  async function pump() {
    if (working || unavailableUntil > Date.now()) return;
    const job = pending.get(Date.now());
    if (!job) return;
    const license = JSON.parse(job.response).license;
    const serial = JSON.parse(job.inventory ?? '{}').SerialNumber;
    const adamId = String(license.storeID);
    working = true;
    try {
      if (Date.parse(job.created) + expiration <= Date.now()) {
        return finish(job, license, 'Apple did not confirm the license within 24 hours. Submit the install again to check for an assignment.');
      }
      if (!serialPattern.test(serial ?? '')) return finish(job, license, 'The device serial number is unavailable.');
      if (license.eventID) {
        const result = await apple('status', { eventId: license.eventID });
        if (result.error) return finish(job, license, result.error);
        if (result.eventStatus === 'PENDING') {
          return reschedule.run(job.response, Date.now() + 15_000, job.id);
        }
        if (result.eventType === 'ASSOCIATE' && result.eventStatus === 'COMPLETE' &&
            result.numRequested === 1 && result.numCompleted === 1) return finish(job, license);
        const errorNumber = result.failures?.[0]?.errorNumber;
        return finish(job, license, `Apple did not assign the app license${Number.isInteger(errorNumber) ? ` (error ${errorNumber})` : ''}.`);
      }
      const assignments = await apple('assignments', { adamId, serialNumber: serial });
      if (assignments.error) return finish(job, license, assignments.error);
      if (!Array.isArray(assignments.assignments) || assignments.nextPageIndex != null) {
        return finish(job, license, 'Apple returned an unexpected license assignment list.');
      }
      if (assignments.assignments.some(item => item?.adamId === adamId && item.serialNumber === serial)) return finish(job, license);
      if (store.details(job.device).phase !== 'enrolled') return;
      const result = await apple('assets/associate', null, { assets: [{ adamId }], serialNumbers: [serial] });
      if (result.error) return finish(job, license, result.error);
      if (!eventID.test(result.eventId ?? '')) throw new Error('Apple did not return a license assignment event.');
      reschedule.run(JSON.stringify({ license: { ...license, state: 'requested', eventID: result.eventId } }), Date.now() + 5_000, job.id);
    } catch {
      reschedule.run(job.response, Math.max(Date.now() + 60_000, unavailableUntil), job.id);
    } finally {
      working = false;
    }
  }

  return { queue, pump };
}
