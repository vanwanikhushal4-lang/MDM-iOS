import { createHash } from 'node:crypto';

const bundleID = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const artworkHost = /^is[0-9]+(?:-ssl)?\.mzstatic\.com$/;
const artworkTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const maxArtworkBytes = 128 * 1024;
const cacheLifetime = 24 * 60 * 60_000;
const missingLifetime = 60 * 60_000;
const retryDelay = 60_000;

function artworkURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && artworkHost.test(url.hostname) &&
      !url.port && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function appArtwork(lookup = fetch, country = 'us') {
  const cache = new Map();
  const pending = new Set();
  let loading = false;

  function remember(id, details, lifetime) {
    cache.delete(id);
    cache.set(id, { details, until: Date.now() + lifetime });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    pending.delete(id);
  }

  async function load() {
    loading = true;
    while (pending.size) {
      const batch = [...pending].slice(0, 40);
      const request = new URL('https://itunes.apple.com/lookup');
      request.search = new URLSearchParams({ bundleId: batch.join(','), country, entity: 'software' });
      try {
        const response = await lookup(request, { signal: AbortSignal.timeout(2500), redirect: 'error' });
        if (!response.ok) throw new Error('App Store lookup failed');
        const { results } = await response.json();
        const detailsByID = new Map(results.filter(app => typeof app?.bundleId === 'string')
          .map(app => [app.bundleId.toLowerCase(), {
            url: artworkURL(app.artworkUrl100),
            name: typeof app.trackName === 'string' ? app.trackName.slice(0, 200) : undefined,
            storeID: Number.isSafeInteger(app.trackId) && app.trackId > 0 ? app.trackId : undefined,
          }]));
        for (const id of batch) {
          const details = detailsByID.get(id) ?? null;
          remember(id, details, details ? cacheLifetime : missingLifetime);
        }
      } catch {
        for (const id of pending) remember(id, cache.get(id)?.details ?? null, retryDelay);
      }
    }
    loading = false;
  }

  return function iconsFor(ids) {
    const icons = Object.create(null);
    const appStoreDetails = Object.create(null);
    let appIconsLoading = false;
    const now = Date.now();
    for (const raw of ids) {
      if (typeof raw !== 'string' || raw.length >= 200) continue;
      const id = raw.toLowerCase();
      if (!bundleID.test(id)) continue;
      const entry = cache.get(id);
      if (entry?.details?.url) icons[id] = entry.details.url;
      if (entry?.details) appStoreDetails[id] = { name: entry.details.name, storeID: entry.details.storeID };
      if ((!entry || entry.until <= now) && pending.size < 400) pending.add(id);
      if (pending.has(id)) appIconsLoading = true;
    }
    if (!loading && pending.size) void load();
    return { appIcons: icons, appIconsLoading, appStoreDetails };
  };
}

export function workAppArtwork(transport = fetch) {
  const entries = new Map();
  let downloads = 0;

  async function download(url) {
    const response = await transport(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    const type = response.headers.get('content-type')?.split(';', 1)[0];
    if (!response.ok || !artworkTypes.has(type) || !response.body ||
        Number(response.headers.get('content-length')) > maxArtworkBytes) {
      await response.body?.cancel();
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxArtworkBytes) return null;
      chunks.push(chunk);
    }
    return size ? { type, bytes: Buffer.concat(chunks, size) } : null;
  }

  return {
    path(source) {
      const url = artworkURL(source);
      if (!url) return null;
      const key = createHash('sha256').update(url).digest('hex');
      const entry = entries.get(key) ?? { url };
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > 256) entries.delete(entries.keys().next().value);
      return `/work-app-icons/${key}`;
    },
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.image) return entry.image;
      if (entry.pending) return entry.pending;
      if (downloads >= 8) return null;
      downloads++;
      entry.pending = download(entry.url).then(image => {
        entry.image = image;
        return image;
      }).catch(() => null).finally(() => {
        entry.pending = null;
        downloads--;
      });
      return entry.pending;
    },
  };
}

export function appStoreSearch(transport = fetch, country = 'us') {
  const searches = new Map();

  async function fetchApps(term) {
    const url = new URL('https://itunes.apple.com/search');
    url.search = new URLSearchParams({ term, country, media: 'software', entity: 'software', limit: '12' });
    const response = await transport(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok) throw new Error('App Store search failed');
    const { results } = await response.json();
    if (!Array.isArray(results)) throw new Error('Invalid App Store search results');
    const apps = new Map();
    for (const app of results.slice(0, 12)) {
      if (app?.kind !== 'software' || !Number.isSafeInteger(app.trackId) || app.trackId < 1 ||
          typeof app.trackName !== 'string' || !app.trackName.trim() ||
          typeof app.artistName !== 'string' || !app.artistName.trim() || apps.has(app.trackId)) continue;
      apps.set(app.trackId, {
        storeID: app.trackId,
        name: app.trackName.slice(0, 200),
        publisher: app.artistName.slice(0, 200),
        icon: artworkURL(app.artworkUrl100),
      });
    }
    return [...apps.values()];
  }

  return function search(term) {
    const key = term.toLowerCase();
    const time = Date.now();
    const existing = searches.get(key);
    if (existing && existing.until > time) return existing.result;
    if (searches.size >= 64) searches.delete(searches.keys().next().value);
    const result = fetchApps(term);
    searches.set(key, { result, until: time + 2 * 60_000 });
    result.catch(() => {
      if (searches.get(key)?.result === result) searches.delete(key);
    });
    return result;
  };
}
