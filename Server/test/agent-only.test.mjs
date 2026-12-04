import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lab } from './lab.mjs';

test('paired Velox agents enforce work access and acknowledge commands over HTTPS', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'velox-agent-only-'));
  const wake = () => assert.fail('App pairing must not use Apple push');
  const { config, api, server, store } = await lab(dir, 0, { agentOnly: true, wake });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = { auth: config.adminToken };
  assert.deepEqual((await api('GET', '/api/admin/ade', null, admin)).data, { enabled: false, agentOnly: true });
  assert.equal((await api('PUT', '/mdm/connect', { Status: 'Idle' })).status, 404);
  async function pair(label) {
    const invitation = await api('POST', '/api/admin/invites', { label }, admin);
    const code = new URL(invitation.data.enrollmentURL).searchParams.get('code');
    const result = await api('POST', '/api/agent/enroll', { code });
    assert.equal(result.status, 201);
    assert.equal(result.data.status.enrollment, 'paired');
    assert.equal(result.data.profileURL, undefined);
    assert.equal((await api('POST', '/api/agent/enroll', { code })).status, 410);
    assert.equal((await api('GET', '/profiles/any.mobileconfig')).status, 404);
    return { device: '/api/admin/devices/' + invitation.data.id, agent: { auth: result.data.token } };
  }
  const { device, agent } = await pair('Design iPhone');
  const other = await pair('IT iPhone');
  const assignment = {
    catalog: [{ id: 'work', name: 'Work portal', openURL: 'https://example.org/work' }],
    resources: [{ id: 'guide', title: 'Handbook', url: 'https://example.org/handbook' }],
  };
  assert.equal((await api('PUT', device + '/content', assignment, admin)).status, 200);
  assert.equal((await api('POST', device + '/messages', { title: 'IT notice', body: 'Welcome.' }, admin)).status, 201);
  const checkIn = (extra = {}) => api('POST', '/api/agent/checkin',
    { model: 'iPhone', osVersion: '18.4', appVersion: '1.0', ...extra }, agent);
  const workAccess = enabled => api('POST', device + '/commands', { action: 'agentWorkAccess', enabled }, admin);
  const confirm = (commandID, enabled, auth = agent) => api('POST', '/api/agent/work-access/acknowledge', { commandID, enabled }, auth);
  const details = async () => (await api('GET', device, null, admin)).data;

  assert.equal((await checkIn()).data.model, 'iPhone');
  assert.equal((await api('POST', device + '/commands', { action: 'lock' }, admin)).status, 409);
  const pause = (await workAccess(false)).data.commandID;
  assert.equal((await workAccess(false)).data.commandID, pause);
  const disabled = (await checkIn()).data;
  assert.deepEqual(disabled.workAccess, { enabled: false, commandID: pause, state: 'queued' });
  assert.equal(disabled.catalog.length, 0);
  assert.equal(disabled.resources.length, 0);
  assert.equal(disabled.inbox[0].title, 'IT notice');
  assert.equal((await api('POST', '/api/agent/messages/' + disabled.inbox[0].id + '/read', {}, agent)).status, 200);
  assert.equal((await details()).catalog.length, 1);
  assert.equal((await details()).workAccess.state, 'queued');
  assert.equal((await confirm(pause, true)).status, 400);
  assert.equal((await confirm(pause, false, other.agent)).data.workAccess, null);
  assert.equal((await details()).workAccess.state, 'queued');
  assert.equal((await confirm(pause, false)).data.workAccess.state, 'acknowledged');
  const receipt = (await details()).commands.find(item => item.id === pause).response;
  assert.ok(Date.parse(receipt.receivedAt));
  await confirm(pause, false);
  assert.equal((await details()).commands.find(item => item.id === pause).response.receivedAt, receipt.receivedAt);

  const restored = (await workAccess(true)).data.commandID;
  const replacement = (await workAccess(false)).data.commandID;
  await confirm(restored, true);
  assert.equal((await details()).workAccess.commandID, replacement);
  assert.equal((await details()).commands.find(item => item.id === restored).state, 'canceled');
  const resume = (await workAccess(true)).data.commandID;
  assert.equal((await checkIn()).data.catalog[0].name, 'Work portal');
  await confirm(resume, true);
  assert.equal((await details()).workAccess.state, 'acknowledged');
  assert.equal((await api('GET', other.device, null, admin)).data.workAccess, null);

  const selectionID = randomUUID();
  const legacyReport = await checkIn({
    appSelectionID: selectionID,
    workAppCandidates: { registrationID: randomUUID(), apps: [{ id: randomUUID(), name: 'Calculator' }] },
  });
  assert.equal(legacyReport.status, 200);
  assert.equal(legacyReport.data.appShield, undefined);
  assert.equal(legacyReport.data.workApps, null);
  assert.equal((await details()).workAppCandidates, undefined);
  assert.equal((await api('POST', device + '/commands', {
    action: 'agentAppShield', selectionID, blocked: true,
  }, admin)).status, 409);
  assert.equal((await api('POST', device + '/commands', {
    action: 'workAppsPolicy', restricted: true, apps: [{ id: 'com.apple.Maps', name: 'Maps' }],
  }, admin)).status, 409);
  assert.equal((await api('POST', '/api/agent/app-shield/acknowledge', {}, agent)).status, 404);
  assert.equal((await api('POST', '/api/agent/work-apps/acknowledge', {}, agent)).status, 404);
});
