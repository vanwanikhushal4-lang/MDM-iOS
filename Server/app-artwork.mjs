const bundleID = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const artworkHost = /^is[0-9]+(?:-ssl)?\.mzstatic\.com$/;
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

  function remember(id, url, lifetime) {
    cache.delete(id);
    cache.set(id, { url, until: Date.now() + lifetime });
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
        const icons = new Map(results.filter(app => typeof app?.bundleId === 'string')
          .map(app => [app.bundleId.toLowerCase(), artworkURL(app.artworkUrl100)]));
        for (const id of batch) {
          const url = icons.get(id) ?? null;
          remember(id, url, url ? cacheLifetime : missingLifetime);
        }
      } catch {
        for (const id of pending) remember(id, cache.get(id)?.url ?? null, retryDelay);
      }
    }
    loading = false;
  }

  return function iconsFor(ids) {
    const icons = Object.create(null);
    let appIconsLoading = false;
    const now = Date.now();
    for (const raw of ids) {
      if (typeof raw !== 'string' || raw.length >= 200) continue;
      const id = raw.toLowerCase();
      if (!bundleID.test(id)) continue;
      const entry = cache.get(id);
      if (entry?.url) icons[id] = entry.url;
      if ((!entry || entry.until <= now) && pending.size < 400) pending.add(id);
      if (pending.has(id)) appIconsLoading = true;
    }
    if (!loading && pending.size) void load();
    return { appIcons: icons, appIconsLoading };
  };
}
