/**
 * Service Worker — Formation / PROXIMA
 * Précache : fetch + put (OK uniquement) — pas de cache.add sur URLs ambiguës
 * Toutes les réponses passant par respondWith sont protégées (promesse jamais rejetée)
 */

const VERSION = 'forma-sw-v7';
const PRECACHE = `precache-${VERSION}`;
const RUNTIME_PAGES = `runtime-pages-${VERSION}`;
const RUNTIME_ASSETS = `runtime-assets-${VERSION}`;

const MAX_CACHED_PAGES = 80;
const MAX_CACHED_ASSETS = 120;

/** Chemins relatifs au scope (fichiers réels du dépôt — pas de « ./ » seul) */
function getPrecacheRelativePaths() {
  return [
    'index.html',
    'offline.html',
    '404.html',
    'formations.html',
    'assets/images/logo/favicon.png',
    'assets/images/404/3d.png',
    'assets/css/index.css',
    'assets/css/formations.css',
    'assets/css/404.css',
  ];
}

function scopeHref(path) {
  const reg = self.registration;
  if (!reg || !reg.scope) return null;
  try {
    return new URL(path, reg.scope).href;
  } catch (_) {
    return null;
  }
}

/** Met en cache seulement si la ressource existe (200) — évite erreurs silencieuses / rejets */
async function putIfOk(cache, path) {
  const href = scopeHref(path);
  if (!href) return;
  try {
    const res = await fetch(href, { cache: 'reload' });
    if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
      await cache.put(href, res);
    }
  } catch (_) {
    /* fichier absent, réseau, ou non cacheable */
  }
}

function isSameOrigin(url) {
  try {
    return url.origin === self.location.origin;
  } catch (_) {
    return false;
  }
}

function isStaticAsset(request) {
  try {
    const p = new URL(request.url).pathname.toLowerCase();
    return /\.(css|js|mjs|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|json|map)$/i.test(
      p
    );
  } catch (_) {
    return false;
  }
}

function isNavigation(request) {
  return request.mode === 'navigate' || request.destination === 'document';
}

/** Détection navigateur hors ligne (évite d’attendre un timeout réseau inutile) */
function isNavigatorOffline() {
  try {
    return self.navigator && self.navigator.onLine === false;
  } catch (_) {
    return false;
  }
}

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const excess = keys.length - maxEntries;
    await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
  } catch (_) {
    /* ignore */
  }
}

function emptyOfflineResponse() {
  return new Response(
    '<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><title>Hors ligne</title><body style="font-family:sans-serif;padding:2rem;text-align:center"><p>Hors ligne — aucune copie disponible.</p><p><a href="./">Accueil</a></p></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

/** Enveloppe : jamais rejeter (évite le compteur d’erreurs DevTools) */
function neverReject(promise) {
  return Promise.resolve(promise).catch(() => emptyOfflineResponse());
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(PRECACHE);
        const paths = getPrecacheRelativePaths();
        for (let i = 0; i < paths.length; i++) {
          await putIfOk(cache, paths[i]);
        }
      } catch (_) {
        /* install continue */
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keep = new Set([PRECACHE, RUNTIME_PAGES, RUNTIME_ASSETS]);
        const keys = await caches.keys();
        await Promise.all(
          keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))
        );
      } catch (_) {
        /* ignore */
      }
      await self.clients.claim();
    })()
  );
});

/**
 * Document en cache (runtime + précache) — même logique que la branche réseau indispo.
 */
async function matchCachedDocument(request, cache, precache) {
  let cached = await cache.match(request);
  if (cached) return cached;
  cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;

  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    url = null;
  }
  if (url) {
    const pathKey = `${url.origin}${url.pathname}`;
    cached = await cache.match(pathKey);
    if (cached) return cached;

    cached = await precache.match(request);
    if (cached) return cached;
    cached = await precache.match(pathKey);
    if (cached) return cached;

    const pathOnly = url.pathname.replace(/\/$/, '') || '/';
    const fileName = pathOnly.split('/').pop() || '';
    if (fileName) {
      const allKeys = await cache.keys();
      for (let i = 0; i < allKeys.length; i++) {
        const req = allKeys[i];
        try {
          const ru = new URL(req.url);
          if (ru.pathname.endsWith(fileName)) {
            const hit = await cache.match(req);
            if (hit) return hit;
          }
        } catch (_) {
          /* ignore */
        }
      }
      const pKeys = await precache.keys();
      for (let i = 0; i < pKeys.length; i++) {
        const req = pKeys[i];
        try {
          const ru = new URL(req.url);
          if (ru.pathname.endsWith(fileName)) {
            const hit = await precache.match(req);
            if (hit) return hit;
          }
        } catch (_) {
          /* ignore */
        }
      }
    }
  }
  return null;
}

/**
 * Navigation sans réseau : page en cache si dispo, sinon offline.html (précache), puis index.
 */
async function offlineNavigation(request) {
  const reg = self.registration;
  if (!reg || !reg.scope) return emptyOfflineResponse();

  let cache;
  let precache;
  try {
    cache = await caches.open(RUNTIME_PAGES);
    precache = await caches.open(PRECACHE);
  } catch (_) {
    return emptyOfflineResponse();
  }

  try {
    const hit = await matchCachedDocument(request, cache, precache);
    if (hit) return hit;

    const offlineUrl = scopeHref('offline.html');
    let fallback = offlineUrl ? await precache.match(offlineUrl) : null;
    if (fallback) return fallback;

    const indexUrl = scopeHref('index.html');
    fallback = indexUrl ? await precache.match(indexUrl) : null;
    if (fallback) return fallback;

    const base = reg.scope;
    const scopeRoot = base.endsWith('/') ? base : `${base}/`;
    fallback = await precache.match(scopeRoot);
    if (fallback) return fallback;
  } catch (_) {
    /* ignore */
  }

  return emptyOfflineResponse();
}

/**
 * Hors ligne : CSS / JS / images uniquement depuis les caches (précache inclus), sans fetch.
 */
async function cacheOnlyStatic(request) {
  try {
    let hit = await caches.match(request);
    if (!hit) {
      hit = await caches.match(request, { ignoreSearch: true });
    }
    if (hit) return hit;
  } catch (_) {
    /* ignore */
  }
  return new Response('', { status: 504, statusText: 'Hors ligne' });
}

async function networkFirstDocument(request) {
  const reg = self.registration;
  if (!reg || !reg.scope) {
    try {
      return await fetch(request);
    } catch (_) {
      return emptyOfflineResponse();
    }
  }

  const base = reg.scope;
  let cache;
  let precache;
  try {
    cache = await caches.open(RUNTIME_PAGES);
    precache = await caches.open(PRECACHE);
  } catch (_) {
    try {
      return await fetch(request);
    } catch (_) {
      return emptyOfflineResponse();
    }
  }

  const offlineUrl = scopeHref('offline.html');
  const indexUrl = scopeHref('index.html');
  const scopeRoot = base.endsWith('/') ? base : `${base}/`;

  try {
    const networkRes = await fetch(request);
    if (
      networkRes &&
      networkRes.ok &&
      (networkRes.type === 'basic' || networkRes.type === 'default')
    ) {
      try {
        await cache.put(request, networkRes.clone());
        await trimCache(RUNTIME_PAGES, MAX_CACHED_PAGES);
      } catch (_) {
        /* put quota / clone */
      }
    }
    return networkRes;
  } catch (_) {
    try {
      const fromCache = await matchCachedDocument(request, cache, precache);
      if (fromCache) return fromCache;

      let fallback = offlineUrl ? await precache.match(offlineUrl) : null;
      if (fallback) return fallback;

      fallback = indexUrl ? await precache.match(indexUrl) : null;
      if (fallback) return fallback;

      fallback = await precache.match(scopeRoot);
      if (fallback) return fallback;

      return emptyOfflineResponse();
    } catch (_) {
      return emptyOfflineResponse();
    }
  }
}

async function staleWhileRevalidate(request) {
  let cache;
  try {
    cache = await caches.open(RUNTIME_ASSETS);
  } catch (_) {
    try {
      const r = await fetch(request);
      return r || new Response('', { status: 504 });
    } catch (_) {
      return new Response('', { status: 504 });
    }
  }

  let cached;
  try {
    cached = await cache.match(request);
    /* Fichiers en précache (404.css, offline.html, etc.) : ils ne sont pas dans
       RUNTIME_ASSETS tant qu’ils n’ont pas été rechargés en navigation.
       Sans ce fallback, hors ligne le HTML s’affiche mais CSS / images = 504 vide. */
    if (!cached) {
      cached = await caches.match(request);
    }
  } catch (_) {
    cached = undefined;
  }

  const networkPromise = fetch(request)
    .then((res) => {
      if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
        cache.put(request, res.clone()).catch(() => {});
        trimCache(RUNTIME_ASSETS, MAX_CACHED_ASSETS).catch(() => {});
      }
      return res;
    })
    .catch(() => null);

  if (cached) {
    networkPromise.catch(() => {});
    return cached;
  }

  try {
    const networkRes = await networkPromise;
    if (networkRes) return networkRes;
  } catch (_) {
    /* ignore */
  }

  return new Response('', { status: 504, statusText: 'Hors ligne' });
}

async function networkThenCacheOther(request) {
  try {
    const res = await fetch(request);
    if (res && res.ok) return res;
    const fromCache = await caches.match(request);
    if (fromCache) return fromCache;
  } catch (_) {
    const fromCache = await caches.match(request);
    if (fromCache) return fromCache;
  }
  return new Response('', { status: 504, statusText: 'Hors ligne' });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  if (request.headers.has('range')) {
    event.respondWith(
      neverReject(
        fetch(request).catch(() => new Response('', { status: 503, statusText: 'Hors ligne' }))
      )
    );
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return;
  }

  if (!isSameOrigin(url)) {
    return;
  }

  if (isNavigation(request)) {
    if (isNavigatorOffline()) {
      event.respondWith(neverReject(offlineNavigation(request)));
    } else {
      event.respondWith(neverReject(networkFirstDocument(request)));
    }
    return;
  }

  if (isStaticAsset(request)) {
    if (isNavigatorOffline()) {
      event.respondWith(neverReject(cacheOnlyStatic(request)));
    } else {
      event.respondWith(neverReject(staleWhileRevalidate(request)));
    }
    return;
  }

  event.respondWith(neverReject(networkThenCacheOther(request)));
});
