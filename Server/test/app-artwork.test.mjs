import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { appArtwork } from '../app-artwork.mjs';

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
