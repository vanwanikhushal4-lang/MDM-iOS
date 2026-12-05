import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { digest, secret } from '../store.mjs';
import { lab } from './lab.mjs';

test('Work Focus demo isolates devices, requires consent and the assigned app list, and acknowledges only the latest command', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'velox-focus-demo-'));
  const backgroundWakes = [];
  const { api, config, server, store } = await lab(directory, 0, {
    workFocusDemo: true,
    workFocusAlertRetryDelay: 200,
    wakeWorkFocus: async (token, alerts) => { backgroundWakes.push({ token, alerts }); return 200; },
  });
  try {
    const admin = { auth: config.adminToken };
    async function testPhone(label) {
      const { data: { id } } = await api('POST', '/api/admin/invites', { label }, admin);
      const agent = { auth: secret() };
      store.db.prepare("UPDATE devices SET phase='enrolled',agent=? WHERE id=?").run(digest(agent.auth), id);
      const path = '/api/admin/devices/' + id;
      const apps = [{ id: 'com.apple.mobilecal', name: 'Calendar' }];
      const publish = list => api('PUT', path + '/work-apps', { apps: list }, admin);
      const details = async () => (await api('GET', path, null, admin)).data;
      const send = enabled => api('POST', path + '/commands', { action: 'workFocusDemo', enabled }, admin);
      const checkPermission = () => api('POST', path + '/commands', { action: 'workFocusCheck' }, admin);
      const checkIn = async workFocus => (await api('POST', '/api/agent/checkin', {
        model: 'iPhone', osVersion: '27.2', appVersion: '1', workFocus,
      }, agent)).data;
      assert.equal((await publish(apps)).status, 200);
      return { id, publish, details, send, checkIn, checkPermission };
    }

    const first = await testPhone('First demo iPhone');
    const second = await testPhone('Second demo iPhone');
    assert.equal((await first.send(true)).status, 409);
    await second.checkIn({ state: 'permissionRequired' });
    assert.equal((await second.details()).workFocusDemo.permissionLostAt, null);
    assert.equal((await second.checkPermission()).status, 409);

    const consent = randomUUID();
    const revision = (await first.details()).workAppRevision;
    const off = { state: 'off', demoConsent: consent, confirmedRevision: revision };
    const on = { ...off, state: 'active' };
    assert.equal((await first.checkIn({ state: 'off', demoConsent: consent })).workFocusDemoAvailable, true);
    assert.equal((await first.send(true)).status, 409);
    const appPushToken = 'ab'.repeat(32);
    await first.checkIn({ ...off, appPushToken });
    await first.checkIn(off);
    const optedIn = await first.details();
    assert.equal(optedIn.workFocusDemo.backgroundPushReady, true);
    assert.equal(JSON.stringify(optedIn).includes(appPushToken), false);

    const enable = await first.send(true);
    assert.equal(enable.status, 202);
    assert.equal((await first.send(true)).data.commandID, enable.data.commandID);
    assert.deepEqual(backgroundWakes, [{ token: appPushToken, alerts: false }]);
    const command = (await first.checkIn(off)).workFocusCommand;
    assert.deepEqual(command, { id: enable.data.commandID, enabled: true, consent, revision });
    assert.equal((await second.checkIn(on)).workFocusCommand, null);
    assert.equal((await second.details()).workFocusDemo.backgroundPushReady, false);
    assert.equal((await first.details()).workFocusDemo.state, 'queued');
    await first.checkIn({ ...on, appliedCommandID: command.id });
    assert.equal((await first.details()).workFocusDemo.state, 'acknowledged');
    assert.equal((await first.details()).workFocus.state, 'active');

    await first.checkIn({ ...on, focusAlerts: true });
    assert.equal((await first.details()).workFocusDemo.focusAlerts, true);
    const disable = await first.send(false);
    assert.deepEqual(backgroundWakes.at(-1), { token: appPushToken, alerts: true });
    await first.checkIn({ ...off, appliedCommandID: command.id, focusAlerts: true });
    assert.equal((await first.details()).workFocusDemo.state, 'queued');
    await first.checkIn({ ...on, appliedCommandID: disable.data.commandID, focusAlerts: true });
    assert.equal((await first.details()).workFocusDemo.state, 'error');
    const retry = await first.send(false);
    const firstAlert = backgroundWakes.length;
    await setTimeout(300);
    assert.equal(backgroundWakes.length, firstAlert + 1);
    assert.deepEqual(backgroundWakes.at(-1), { token: appPushToken, alerts: true });
    assert.equal((await first.checkIn({ ...on, focusAlerts: true })).workFocusCommand.id, retry.data.commandID);
    await first.checkIn({ ...off, appliedCommandID: retry.data.commandID, focusAlerts: true, notificationConfirmed: true });
    assert.equal((await first.details()).workFocusDemo.state, 'acknowledged');
    assert.equal((await first.details()).workFocus.state, 'off');
    assert.equal((await first.details()).workFocus.notificationConfirmed, true);

    await first.send(true);
    await first.checkIn({ state: 'off' });
    assert.equal((await first.details()).workFocusDemo.state, 'canceled');
    assert.equal((await first.details()).workFocusDemo.backgroundPushReady, false);
    assert.equal((await first.send(true)).status, 409);

    const afterWithdrawal = backgroundWakes.length;
    await setTimeout(300);
    assert.equal(backgroundWakes.length, afterWithdrawal);

    const consoleConsent = randomUUID();
    const consoleReport = { state: 'off', demoConsent: consoleConsent, consoleApps: true, focusAlerts: true, appPushToken };
    await first.checkIn(consoleReport);
    assert.equal((await first.details()).workFocusDemo.consoleApps, true);
    assert.equal((await first.details()).workFocusDemo.ready, true);
    assert.equal((await first.send(true)).status, 202);
    const firstList = (await first.checkIn(consoleReport)).workFocusCommand;
    const calendarActive = { ...consoleReport, state: 'active', confirmedRevision: firstList.revision };
    await first.checkIn({ ...calendarActive, appliedCommandID: firstList.id });
    assert.equal((await first.details()).workFocus.selectionConfirmed, true);
    assert.equal((await first.publish([])).status, 409);

    const notes = [{ id: 'com.apple.mobilenotes', name: 'Notes' }];
    assert.equal((await first.publish(notes)).status, 200);
    const revised = await first.checkIn(calendarActive);
    assert.equal(revised.workFocusCommand.enabled, true);
    assert.notEqual(revised.workFocusCommand.revision, firstList.revision);
    assert.deepEqual(revised.assignedWorkApps, notes);
    assert.equal((await first.details()).workFocus.selectionConfirmed, false);
    await first.checkIn({ ...calendarActive, appliedCommandID: revised.workFocusCommand.id });
    assert.equal((await first.details()).workFocusDemo.state, 'error');

    assert.equal((await first.send(false)).status, 202);
    const offAfterChange = (await first.checkIn(calendarActive)).workFocusCommand;
    assert.equal((await first.publish([])).status, 200);
    assert.equal((await first.checkIn(calendarActive)).workFocusCommand.id, offAfterChange.id);
    await first.checkIn({ ...consoleReport, appliedCommandID: offAfterChange.id });
    assert.equal((await first.details()).workFocusDemo.state, 'acknowledged');
    assert.equal((await first.send(true)).status, 409);

    assert.equal((await first.publish(notes)).status, 200);
    assert.equal((await first.send(true)).status, 202);
    await first.checkIn({ state: 'permissionRequired' });
    const disconnected = (await first.details()).workFocusDemo;
    assert.ok(disconnected.permissionLostAt);
    assert.equal(disconnected.optedIn, false);
    assert.equal(disconnected.permissionCheckAvailable, true);
    assert.equal(disconnected.backgroundPushReady, false);
    assert.equal(disconnected.state, 'canceled');
    assert.equal((await first.send(true)).status, 409);
    assert.equal((await first.send(false)).status, 409);

    const wakesBeforeCheck = backgroundWakes.length;
    assert.deepEqual((await first.checkPermission()).data, { outcome: 'requested' });
    assert.deepEqual((await first.checkPermission()).data, { outcome: 'recent' });
    assert.deepEqual(backgroundWakes.slice(wakesBeforeCheck), [{ token: appPushToken, alerts: false }]);
    assert.equal((await first.details()).workFocusDemo.permissionLostAt, disconnected.permissionLostAt);

    const fleet = async () => (await api('GET', '/api/admin/devices', null, admin)).data;
    const fleetWarning = (await fleet()).find(row => row.id === first.id);
    assert.equal(fleetWarning.phase, 'enrolled');
    assert.equal(fleetWarning.workFocusPermissionLostAt, disconnected.permissionLostAt);
    assert.equal((await fleet()).find(row => row.id === second.id).workFocusPermissionLostAt, undefined);

    await first.checkIn({ ...consoleReport, fromNotification: true });
    await first.checkIn({ state: 'off' });
    const agentWithoutLockdown = await first.checkIn();
    assert.equal(agentWithoutLockdown.workFocusDemoAvailable, true);
    assert.equal((await first.details()).workFocusDemo.permissionLostAt, disconnected.permissionLostAt);
    await first.checkIn({ ...consoleReport, demoConsent: randomUUID() });
    await first.checkIn({ ...consoleReport, fromNotification: true });
    assert.equal((await first.details()).workFocusDemo.permissionLostAt, null);
    assert.equal((await fleet()).find(row => row.id === first.id).workFocusPermissionLostAt, undefined);
    assert.equal((await first.send(true)).status, 202);

    config.workFocusDemo = false;
    assert.equal((await second.checkIn(on)).workFocusDemoAvailable, undefined);
    assert.equal((await second.send(false)).status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
