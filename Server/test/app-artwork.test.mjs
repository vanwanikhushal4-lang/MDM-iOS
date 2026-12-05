import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appArtwork } from '../app-artwork.mjs';
import { lab } from './lab.mjs';

test('App Store artwork is deferred, matched by bundle ID, and cached', async () => {
  const ready = new EventEmitter();
  const artwork = 'https://is1-ssl.mzstatic.com/image/thumb/test/100x100.png';
  const requests = [];
  const icons = appArtwork(async url => {
    requests.push(url);
    return {
      ok: true,
      async json() {
        setImmediate(() => ready.emit('loaded'));
        return { results: [
          { bundleId: 'com.example.Calendar', artworkUrl100: artwork },
          { bundleId: 'com.example.Internal', artworkUrl100: 'https://example.com/logo.png' },
          { bundleId: 'com.example.Unrequested', artworkUrl100: artwork },
        ] };
      },
    };
  }, 'in');
  const ids = ['com.example.calendar', 'COM.EXAMPLE.CALENDAR', 'com.example.internal', 'invalid'];
  assert.equal(icons(ids).appIconsLoading, true);
  assert.equal(icons(ids).appIconsLoading, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].origin, 'https://itunes.apple.com');
  assert.equal(requests[0].searchParams.get('country'), 'in');
  assert.equal(requests[0].searchParams.get('bundleId'), 'com.example.calendar,com.example.internal');
  await once(ready, 'loaded');
  assert.deepEqual({ ...icons(ids).appIcons }, { 'com.example.calendar': artwork });
  assert.equal(icons(ids).appIconsLoading, false);
  assert.equal(requests.length, 1);
});

test('App Store search is tenant-authenticated and returns distinct iPhone apps with their original Store IDs', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'velox-store-search-'));
  const requests = [];
  const gemini = {
    kind: 'software', trackId: 6477489729, trackName: 'Google Gemini', artistName: 'Google',
    artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/example/100x100.png',
  };
  const { api, config, server, store } = await lab(directory, 0, {
    appStoreCountry: 'in',
    appArtworkFetch: async url => {
      requests.push(url);
      return {
        ok: url.searchParams.get('term') !== 'unavailable',
        json: async () => ({ results: [
          gemini,
          { ...gemini, trackName: 'Duplicate' },
          { ...gemini, kind: 'desktop-software', trackId: 2 },
          { ...gemini, trackId: '42' },
          { ...gemini, trackId: 6448311069, trackName: 'ChatGPT', artistName: 'OpenAI',
            artworkUrl100: 'https://example.com/invalid.png' },
        ] }),
      };
    },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const path = '/api/admin/app-store/search';
  const admin = { auth: config.adminToken };
  assert.equal((await api('POST', path, { term: 'Google & Gemini' })).status, 401);
  assert.equal((await api('POST', path, { term: '  ' }, admin)).status, 400);
  assert.equal(requests.length, 0);
  const search = await api('POST', path, { term: '  Google & Gemini  ' }, admin);
  assert.equal(search.status, 200);
  assert.deepEqual(search.data.apps, [
    { storeID: gemini.trackId, name: gemini.trackName, publisher: gemini.artistName, icon: gemini.artworkUrl100 },
    { storeID: 6448311069, name: 'ChatGPT', publisher: 'OpenAI', icon: null },
  ]);
  assert.equal(requests[0].origin + requests[0].pathname, 'https://itunes.apple.com/search');
  assert.equal(requests[0].searchParams.get('term'), 'Google & Gemini');
  assert.equal(requests[0].searchParams.get('country'), 'in');
  assert.equal(requests[0].searchParams.get('entity'), 'software');
  assert.equal((await api('POST', path, { term: 'google & gemini' }, admin)).status, 200);
  assert.equal(requests.length, 1);
  assert.equal((await api('POST', path, { term: 'unavailable' }, admin)).status, 503);
  assert.equal((await api('POST', path, { term: 'unavailable' }, admin)).status, 503);
  assert.equal(requests.length, 3);
});
