/**
 * An installable PWA for one App, off unless the App opts in (`ui.pwa`).
 *
 * What an opted-in App serves, all from its own origin, all generated per
 * App from its name and its look's grounds — nothing is written to disk
 * and nothing joins the first-paint bundle:
 *
 * - `/{app}/manifest.webmanifest`: the name, the start and scope, the
 *   look's light ground as `background_color` and `theme_color`, and two
 *   PNG icons (192 and 512, `any maskable`) painted from the look's grounds.
 * - `/{app}/sw.js`: a worker that caches the App shell's same-scope static
 *   files only where the server marked them immutable, and answers a
 *   navigation with an offline page when the network fails. It never
 *   caches a navigation itself: a shell page carries its reader's first
 *   paint, and a cached one could show one reader's page to the next.
 *   With offline.reads, eligible GET responses have a separate scoped cache.
 * - `/{app}/pwa/register.js`: the page's registration, run on load, silent
 *   when the browser has no worker support or registration fails.
 * - `/{app}/pwa/offline.js`: the scoped write queue for offline.queue.
 *   The boolean opt-in alone enables neither data caching nor queued writes.
 *
 * The icons are painted, not the App's logo: a logo is a wide mark for a
 * bar, not a square for a home screen, and no square mark is declared. The
 * mark is geometric — the look's dark ground as a rounded square on its
 * light ground, with a light disc — so it is recognizably the App's look
 * without pretending to be its brand.
 */
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';
import { outward, type AddressMount } from '@mistriwork/engine/shared/mount.js';
import type { PwaConfig } from '../../shared/appModel.js';
import { normalizePwaConfig } from '../../shared/pwaOffline.js';

/** The App's look grounds, as `lookGroundsFor` answers them. */
export interface PwaGrounds {
  light: string;
  dark: string;
}

/** The PWA's addresses, as the browser shows them (mount base included). */
export interface PwaUrls {
  manifest: string;
  serviceWorker: string;
  register: string;
  offline: string;
  icon192: string;
  icon512: string;
  /** Where the installed App opens, and the scope its worker owns: the App's home. */
  start: string;
  scope: string;
}

/** The PWA's addresses for one App under one mount. */
export function pwaUrls(mount: AddressMount, appId: string): PwaUrls {
  const base = `/${encodeURIComponent(appId)}`;
  const manifest = outward(mount, `${base}/manifest.webmanifest`);
  const serviceWorker = outward(mount, `${base}/sw.js`);
  return {
    manifest,
    serviceWorker,
    register: outward(mount, `${base}/pwa/register.js`),
    offline: outward(mount, `${base}/pwa/offline.js`),
    icon192: outward(mount, `${base}/pwa/icon-192.png`),
    icon512: outward(mount, `${base}/pwa/icon-512.png`),
    start: outward(mount, `${base}/`),
    scope: outward(mount, `${base}/`),
  };
}

/** The manifest, as JSON text: the App's name, its home, its look's light ground, its two icons. */
export function pwaManifest(app: { name: string; shortName?: string }, grounds: PwaGrounds, urls: PwaUrls): string {
  return JSON.stringify(
    {
      name: app.name,
      // A home screen cuts its icon's label at about twelve characters: the App's short name is the one it says.
      short_name: app.shortName ?? app.name,
      start_url: urls.start,
      scope: urls.scope,
      display: 'standalone',
      background_color: grounds.light,
      theme_color: grounds.light,
      icons: [
        { src: urls.icon192, sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: urls.icon512, sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
    },
    null,
    2,
  );
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const OFFLINE_COPY: Readonly<Record<string, { readonly title: (name: string) => string; readonly body: string; readonly retry: string }>> =
  Object.freeze({
    en: {
      title: (name) => `${name} is offline`,
      body: 'This App needs a connection: its lists, records and writes live on the server, and nothing is kept on this device. Reconnect, then try again.',
      retry: 'Try again',
    },
    es: {
      title: (name) => `${name} está sin conexión`,
      body: 'Esta aplicación necesita conexión: sus listas, registros y cambios viven en el servidor y no se guarda nada en este dispositivo. Vuelve a conectarte e inténtalo de nuevo.',
      retry: 'Reintentar',
    },
    fr: {
      title: (name) => `${name} est hors ligne`,
      body: 'Cette application nécessite une connexion : ses listes, enregistrements et modifications résident sur le serveur et rien n’est conservé sur cet appareil. Reconnectez-vous puis réessayez.',
      retry: 'Réessayer',
    },
    de: {
      title: (name) => `${name} ist offline`,
      body: 'Diese App benötigt eine Verbindung: Listen, Datensätze und Änderungen liegen auf dem Server, und nichts wird auf diesem Gerät gespeichert. Stellen Sie die Verbindung wieder her und versuchen Sie es erneut.',
      retry: 'Erneut versuchen',
    },
    pt: {
      title: (name) => `${name} está offline`,
      body: 'Este aplicativo precisa de conexão: suas listas, registros e alterações ficam no servidor e nada é mantido neste dispositivo. Reconecte-se e tente novamente.',
      retry: 'Tentar novamente',
    },
    ja: {
      title: (name) => `${name} はオフラインです`,
      body: 'このアプリには接続が必要です。リストやレコード、変更内容はサーバー上にあり、この端末には保存されません。再接続してからもう一度お試しください。',
      retry: 'もう一度試す',
    },
    ar: {
      title: (name) => `${name} غير متصل`,
      body: 'يحتاج هذا التطبيق إلى اتصال بالإنترنت: تبقى القوائم والسجلات والتغييرات على الخادم ولا يُحفظ شيء على هذا الجهاز. أعد الاتصال ثم حاول مرة أخرى.',
      retry: 'إعادة المحاولة',
    },
  });

const RTL_LANGS = new Set(['ar', 'he', 'fa', 'ur']);

/**
 * The page a failed navigation falls back to: the App's name in its look,
 * the plain fact that the App needs a connection, and a retry. No App data,
 * no links into rooms that need the network.
 */
export function pwaOfflinePage(app: { name: string; ui?: { locale?: string } }, grounds: PwaGrounds, locale?: string): string {
  const tag = (locale ?? app.ui?.locale ?? 'en').trim() || 'en';
  const base = tag.split(/[-_]/)[0]?.toLowerCase() ?? 'en';
  const copy = OFFLINE_COPY[base] ?? OFFLINE_COPY.en!;
  const dirAttr = RTL_LANGS.has(base) ? ' dir="rtl"' : '';
  const heading = copy.title(app.name);
  return `<!doctype html>
<html lang="${escapeHtml(tag)}"${dirAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="theme-color" content="${escapeHtml(grounds.light)}">
<title>${escapeHtml(heading)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:${escapeHtml(grounds.light)};color:${escapeHtml(grounds.dark)};font-family:system-ui,sans-serif}main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 0.5rem}p{margin:0 0 1.5rem;line-height:1.5}button{font:inherit;padding:0.5rem 1rem;border:1px solid ${escapeHtml(grounds.dark)};border-radius:0.5rem;background:${escapeHtml(grounds.dark)};color:${escapeHtml(grounds.light)};cursor:pointer}</style>
</head>
<body>
<main>
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(copy.body)}</p>
<button type="button" onclick="location.reload()">${escapeHtml(copy.retry)}</button>
</main>
</body>
</html>
`;
}

/**
 * The worker: same-origin GETs in its scope only, navigations network-first
 * with the offline page on failure, same-scope static files cache-first,
 * and nothing else when `ui.pwa: true` — no `/api/`, no PWA file of its own,
 * no POST. A new worker takes over at once (`skipWaiting`, `clients.claim`),
 * and an old cache under another name is dropped on activation.
 *
 * When `ui.pwa: { offline: { reads: true, ... } }` is enabled, the worker
 * additionally maintains a separate scoped data cache (`mistri-pwa-data-<hash>-<scope>`)
 * for eligible GET read endpoints (`/api/rows`, `/api/record`, `/api/view`,
 * `/api/dashboard`, `/api/app`, `/api/references`), strictly refusing
 * `/api/auth/*`, `/api/session`, token endpoints, and unscoped reads, and
 * purging immediately on `mistri-pwa-purge` or `/api/auth/sign-out`.
 *
 * What lands in the static cache, and what never does: only a response the
 * server marked `immutable` — and never one marked `private`, `no-store`
 * or `no-cache`, nor one varying by cookie. Query strings are part of the key:
 * a cache-busting `?v=` is a different file, not the same one ignored.
 *
 * The cache name is a hash of the worker itself and of the runtime's
 * version, so any change to either — a theme change rewriting the offline
 * page, new worker logic, or a release whose content-named chunks replace
 * the last one's — retires the old cache on activation instead of keeping
 * every release's chunks under one fixed name.
 */
export function pwaServiceWorker(
  app: { name: string; ui?: { pwa?: boolean | PwaConfig; locale?: string } },
  grounds: PwaGrounds,
  urls: PwaUrls,
): string {
  const config = normalizePwaConfig(app.ui?.pwa);
  if (!config.offline.reads) {
    const own = [urls.manifest, urls.serviceWorker, urls.register, urls.icon192, urls.icon512].map(
      (url) => new URL(url, 'http://pwa.invalid').pathname,
    );
    const draft = `'use strict';
const CACHE = '__MISTRI_PWA_CACHE__';
const OFFLINE = ${JSON.stringify(pwaOfflinePage(app, grounds))};
const OWN = ${JSON.stringify(own)};
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE && key.startsWith('mistri-pwa-')).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (OWN.includes(url.pathname) || /(^|\\/)api\\//.test(url.pathname)) return;
  if (request.mode === 'navigate') {
    if (!request.url.startsWith(self.registration.scope)) return;
    event.respondWith(fetch(request).catch(() => new Response(OFFLINE, { headers: { 'content-type': 'text/html; charset=utf-8' } })));
    return;
  }
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    // A 200 only: a partial (206) response cannot be put in the cache, and the put must not decide the answer.
    if (response.status === 200) {
      const control = response.headers.get('cache-control') ?? '';
      const vary = response.headers.get('vary') ?? '';
      const immutable = /(^|,)\\s*immutable\\s*(,|$)/.test(control);
      const withheld = /private|no-store|no-cache/.test(control) || /(^|,)\\s*cookie\\s*(,|$)/i.test(vary);
      if (immutable && !withheld) {
        // Stored after the answer is on its way: a quota error or a refused put must not cost the visitor the asset.
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {}));
      }
    }
    return response;
  })());
});
`;
    const hash = createHash('sha256').update(draft).update('\0').update(runtimeVersion()).digest('hex').slice(0, 16);
    return draft.replaceAll('__MISTRI_PWA_CACHE__', `mistri-pwa-${hash}`);
  }

  const own = [urls.manifest, urls.serviceWorker, urls.register, urls.offline, urls.icon192, urls.icon512].map(
    (url) => new URL(url, 'http://pwa.invalid').pathname,
  );
  const draft = `'use strict';
const CACHE = '__MISTRI_PWA_CACHE__';
const DATA_CACHE_PREFIX = '__MISTRI_PWA_DATA_PREFIX__';
const MAX_ENTRIES = ${config.offline.maxEntries};
const MAX_AGE_MS = ${config.offline.maxAgeMs};
const OFFLINE = ${JSON.stringify(pwaOfflinePage(app, grounds))};
const OWN = ${JSON.stringify(own)};
const SIGN_OUT_API = /(^|\\/)api\\/auth\\/sign-out(?:\\/|$)/;
const NEVER_CACHE_API = /(^|\\/)api\\/(?:auth(?:\\/|$)|session(?:\\/|$)|[^/]*token[^/]*(?:\\/|$))/i;
const CACHEABLE_READ_API = /(^|\\/)api\\/(?:rows|record|view|dashboard|app|references)(?:\\/|$)/;
let activeScope = null;

function sanitizeScope(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.replace(/[^A-Za-z0-9._:-]/g, '_');
}

async function purgeDataCaches() {
  const keys = await caches.keys();
  await Promise.all(keys.filter((key) => key.startsWith('mistri-pwa-data-')).map((key) => caches.delete(key)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key !== CACHE && !key.startsWith(DATA_CACHE_PREFIX) && key.startsWith('mistri-pwa-'))
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'mistri-pwa-scope') {
    const next = sanitizeScope(data.scope);
    if (!next) {
      activeScope = null;
      const pending = purgeDataCaches();
      if (event.waitUntil) event.waitUntil(pending);
    } else {
      activeScope = next;
    }
  } else if (data.type === 'mistri-pwa-purge') {
    activeScope = null;
    const pending = purgeDataCaches();
    if (event.waitUntil) event.waitUntil(pending);
  }
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (SIGN_OUT_API.test(url.pathname)) {
    activeScope = null;
    event.waitUntil(purgeDataCaches());
    return;
  }
  if (request.method !== 'GET') return;
  if (OWN.includes(url.pathname)) return;
  if (/(^|\\/)api\\//.test(url.pathname)) {
    if (NEVER_CACHE_API.test(url.pathname) || !CACHEABLE_READ_API.test(url.pathname)) return;
    if (!activeScope) return;
    const scope = activeScope;
    const dataCacheName = DATA_CACHE_PREFIX + scope;
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.status === 200 && activeScope === scope) {
          const copy = response.clone();
          event.waitUntil((async () => {
            try {
              const body = await copy.arrayBuffer();
              const headers = new Headers(copy.headers);
              headers.set('x-mistri-cached-at', String(Date.now()));
              const stamped = new Response(body, { status: copy.status, statusText: copy.statusText, headers });
              const cache = await caches.open(dataCacheName);
              await cache.put(request, stamped);
              if (typeof cache.keys === 'function') {
                const entries = await cache.keys();
                while (entries.length > MAX_ENTRIES) {
                  const oldest = entries.shift();
                  if (oldest) await cache.delete(oldest);
                }
              }
            } catch {}
          })());
        }
        return response;
      } catch (error) {
        if (activeScope !== scope) throw error;
        const cache = await caches.open(dataCacheName);
        const cached = await cache.match(request);
        if (!cached) throw error;
        const cachedAt = Number(cached.headers.get('x-mistri-cached-at') || '0');
        if (cachedAt > 0 && Date.now() - cachedAt > MAX_AGE_MS) {
          await cache.delete(request).catch(() => {});
          throw error;
        }
        const headers = new Headers(cached.headers);
        headers.delete('x-mistri-cached-at');
        headers.set('x-mistri-offline-cache', 'hit');
        return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
      }
    })());
    return;
  }
  if (request.mode === 'navigate') {
    if (!request.url.startsWith(self.registration.scope)) return;
    event.respondWith(fetch(request).catch(() => new Response(OFFLINE, { headers: { 'content-type': 'text/html; charset=utf-8' } })));
    return;
  }
  event.respondWith((async () => {
    const shellCache = await caches.open(CACHE);
    const cached = await shellCache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.status === 200) {
      const control = response.headers.get('cache-control') ?? '';
      const vary = response.headers.get('vary') ?? '';
      const immutable = /(^|,)\\s*immutable\\s*(,|$)/.test(control);
      const withheld = /private|no-store|no-cache/.test(control) || /(^|,)\\s*cookie\\s*(,|$)/i.test(vary);
      if (immutable && !withheld) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {}));
      }
    }
    return response;
  })());
});
`;
  const hash = createHash('sha256').update(draft).update('\0').update(runtimeVersion()).digest('hex').slice(0, 16);
  return draft
    .replaceAll('__MISTRI_PWA_CACHE__', `mistri-pwa-${hash}`)
    .replaceAll('__MISTRI_PWA_DATA_PREFIX__', `mistri-pwa-data-${hash}-`);
}

/**
 * The registration: on load, silent when workers are unsupported or registration
 * fails, so a failure never breaks the page. When `ui.pwa.offline.reads` or
 * `ui.pwa.offline.queue` is enabled, also wires `online` queue flush, sign-out
 * purge (`mistri-pwa-purge`), scope forwarding, and loads `/{app}/pwa/offline.js`
 * when `offline.queue` is enabled.
 */
export function pwaRegisterScript(urls: PwaUrls, pwa?: boolean | PwaConfig): string {
  const config = normalizePwaConfig(pwa);
  if (!config.offline.reads && !config.offline.queue) {
    return `if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register(${JSON.stringify(urls.serviceWorker)}).catch(function () {});
  });
}
`;
  }
  const loadQueueScript = config.offline.queue
    ? `  if (typeof document !== 'undefined' && document.head && !window.__mistriOfflineQueue) {
    var offlineScript = document.createElement('script');
    offlineScript.src = ${JSON.stringify(urls.offline)};
    offlineScript.defer = true;
    offlineScript.onload = function () {
      if (currentScope && window.__mistriOfflineQueue && typeof window.__mistriOfflineQueue.setScope === 'function') {
        window.__mistriOfflineQueue.setScope(currentScope);
      }
      emitEvent('mistri:pwa-offline-ready');
    };
    document.head.appendChild(offlineScript);
  }
`
    : '';
  return `(function () {
  var currentScope = typeof window.__mistriPwaScope === 'string' && window.__mistriPwaScope.trim() ? window.__mistriPwaScope.trim() : null;
  function emitEvent(name) {
    if (typeof CustomEvent === 'function' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent(name));
      } catch (_) {}
    }
  }
  function postToWorker(message) {
    if (!('serviceWorker' in navigator)) return;
    try {
      if (navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage(message);
      } else if (navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(function (reg) {
          if (reg && reg.active) reg.active.postMessage(message);
        }).catch(function () {});
      }
    } catch (_) {}
  }
  window.__mistriPwaSetScope = function (scope) {
    currentScope = typeof scope === 'string' && scope.trim() ? scope.trim() : null;
    window.__mistriPwaScope = currentScope;
    postToWorker({ type: 'mistri-pwa-scope', scope: currentScope });
    if (window.__mistriOfflineQueue && typeof window.__mistriOfflineQueue.setScope === 'function') {
      window.__mistriOfflineQueue.setScope(currentScope);
    }
  };
  window.__mistriPwaPurge = function (scope) {
    if (scope === undefined) {
      currentScope = null;
      window.__mistriPwaScope = null;
    }
    postToWorker({ type: 'mistri-pwa-purge' });
    if (window.__mistriOfflineQueue && typeof window.__mistriOfflineQueue.purge === 'function') {
      window.__mistriOfflineQueue.purge(scope).catch(function () {});
    }
  };
  if ('serviceWorker' in navigator) {
    if (typeof navigator.serviceWorker.addEventListener === 'function') {
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (currentScope) postToWorker({ type: 'mistri-pwa-scope', scope: currentScope });
      });
    }
    window.addEventListener('load', function () {
      navigator.serviceWorker.register(${JSON.stringify(urls.serviceWorker)}).catch(function () {});
    });
  }
  window.addEventListener('mistri:sign-out', function () {
    window.__mistriPwaPurge();
  });
  window.addEventListener('online', function () {
    if (window.__mistriOfflineQueue && typeof window.__mistriOfflineQueue.flush === 'function') {
      window.__mistriOfflineQueue.flush().catch(function () {});
    }
  });
${loadQueueScript}  emitEvent('mistri:pwa-register-ready');
})();
`;
}

/**
 * Browser offline mutation sync queue runtime served at `/{app}/pwa/offline.js`
 * when `ui.pwa.offline.queue` is enabled. Exposes `window.createOfflineSyncQueue`
 * and a default app-scoped `window.__mistriOfflineQueue` instance.
 */
export function pwaOfflineScript(app: { id: string; ui?: { pwa?: boolean | PwaConfig } }): string {
  return `(function () {
  'use strict';
  var QUEUE_MAX_AGE = ${JSON.stringify(typeof app.ui?.pwa === 'object' ? (app.ui.pwa.offline?.queueMaxAgeMs ?? null) : null)};
  var APP_ID = ${JSON.stringify(app.id)};
  var DB_NAME = 'mistri-pwa-offline';
  var STORE_NAME = 'queues';

  function generateKey() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }

  function storageKeyFor(appId, scopeKey) {
    return 'mistri:pwa:queue:' + encodeURIComponent(appId) + ':' + encodeURIComponent(scopeKey);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function createMemoryAdapter() {
    var map = new Map();
    return {
      read: function (key) {
        var found = map.get(key);
        return Promise.resolve(found ? clone(found) : undefined);
      },
      write: function (key, value) {
        map.set(key, clone(value));
        return Promise.resolve();
      },
      remove: function (key) {
        map.delete(key);
        return Promise.resolve();
      },
    };
  }

  function createLocalAdapter(store) {
    return {
      read: function (key) {
        try {
          var raw = store.getItem(key);
          return Promise.resolve(raw ? JSON.parse(raw) : undefined);
        } catch (_) {
          return Promise.resolve(undefined);
        }
      },
      write: function (key, value) {
        try {
          store.setItem(key, JSON.stringify(value));
        } catch (_) {}
        return Promise.resolve();
      },
      remove: function (key) {
        try {
          store.removeItem(key);
        } catch (_) {}
        return Promise.resolve();
      },
    };
  }

  function createIdbAdapter() {
    var dbPromise = null;
    function openDb() {
      if (!dbPromise) {
        dbPromise = new Promise(function (resolve, reject) {
          var req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = function () {
            var db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
          };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { reject(req.error); };
        });
      }
      return dbPromise;
    }
    return {
      read: function (key) {
        return openDb().then(function (db) {
          return new Promise(function (resolve, reject) {
            var tx = db.transaction(STORE_NAME, 'readonly');
            var req = tx.objectStore(STORE_NAME).get(key);
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
          });
        });
      },
      write: function (key, value) {
        return openDb().then(function (db) {
          return new Promise(function (resolve, reject) {
            var tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(clone(value), key);
            tx.oncomplete = function () { resolve(); };
            tx.onerror = function () { reject(tx.error); };
          });
        });
      },
      // Read and written in one transaction, so another tab's change is never between the two.
      update: function (key, change) {
        return openDb().then(function (db) {
          return new Promise(function (resolve, reject) {
            var tx = db.transaction(STORE_NAME, 'readwrite');
            var store = tx.objectStore(STORE_NAME);
            var req = store.get(key);
            req.onsuccess = function () {
              var next = change(req.result);
              if (next) store.put(clone(next), key);
              else store.delete(key);
            };
            tx.oncomplete = function () { resolve(); };
            tx.onerror = tx.onabort = function () { reject(tx.error); };
          });
        });
      },
      remove: function (key) {
        return openDb().then(function (db) {
          return new Promise(function (resolve, reject) {
            var tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(key);
            tx.oncomplete = function () { resolve(); };
            tx.onerror = function () { reject(tx.error); };
          });
        });
      },
    };
  }

  function defaultAdapter() {
    if (typeof indexedDB !== 'undefined') return createIdbAdapter();
    if (typeof localStorage !== 'undefined') return createLocalAdapter(localStorage);
    return createMemoryAdapter();
  }

  function isQuarantineStatus(status) {
    if (status === 400 || status === 403 || status === 409 || status === 422) return true;
    return status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
  }

  function notifyChange() {
    if (typeof CustomEvent === 'function' && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent('mistri:offline-queue-change'));
      } catch (_) {}
    }
  }

  function extractDetail(response) {
    if (response && typeof response.body === 'string' && response.body.trim()) return Promise.resolve(response.body.trim());
    if (response && response.body && typeof response.body === 'object') {
      if (typeof response.body.error === 'string' && response.body.error.trim()) return Promise.resolve(response.body.error.trim());
      if (typeof response.body.message === 'string' && response.body.message.trim()) return Promise.resolve(response.body.message.trim());
    }
    if (response && typeof response.text === 'function') {
      return Promise.resolve()
        .then(function () { return response.text(); })
        .then(function (raw) {
          var trimmed = typeof raw === 'string' ? raw.trim() : '';
          if (!trimmed) return response.statusText && String(response.statusText).trim() || undefined;
          try {
            var parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object') {
              if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
              if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
              if (Array.isArray(parsed.errors) && parsed.errors[0] && typeof parsed.errors[0].message === 'string') {
                return parsed.errors[0].message.trim();
              }
            }
          } catch (_) {}
          return trimmed;
        }, function () {
          return response.statusText && String(response.statusText).trim() || undefined;
        });
    }
    return Promise.resolve(response && response.statusText && String(response.statusText).trim() || undefined);
  }

  function buildInit(item) {
    var headers = {};
    var hasContentType = false;
    if (item.headers) {
      Object.keys(item.headers).forEach(function (k) {
        var lower = k.toLowerCase();
        if (lower === 'idempotency-key') return;
        if (lower === 'content-type') hasContentType = true;
        headers[k] = item.headers[k];
      });
    }
    headers['idempotency-key'] = item.requestKey;
    if (item.body === undefined) return { method: item.method, credentials: 'same-origin', headers: headers };
    var body = typeof item.body === 'string' ? item.body : JSON.stringify(item.body);
    if (typeof item.body !== 'string' && !hasContentType) headers['content-type'] = 'application/json';
    return { method: item.method, credentials: 'same-origin', headers: headers, body: body };
  }

  function createOfflineSyncQueue(options) {
    var opts = options || {};
    var appId = (opts.appId || APP_ID).trim();
    var currentScope = typeof opts.scopeKey === 'string' && opts.scopeKey.trim() ? opts.scopeKey.trim() : null;
    var adapter = opts.storage || defaultAdapter();
    var onConflict = typeof opts.onConflict === 'function' ? opts.onConflict : null;
    var chain = Promise.resolve();
    var lastFlush;

    function serialize(fn) {
      var next = chain.then(fn, fn);
      chain = next.then(function () {}, function () {});
      return next;
    }

    function requireScope() {
      if (!currentScope) throw new Error('Offline sync queue requires an active scopeKey.');
      return currentScope;
    }

    function lifecycle(state, item) {
      if (item.scopeKey !== currentScope) return;
      try {
        window.dispatchEvent(new CustomEvent('mistri:offline-write', {detail:{
          state: state, queueId:item.id, requestKey:item.requestKey,
        }}));
      } catch (_) {}
    }

    function read(raw) {
      return {
        pending: raw && Array.isArray(raw.pending) ? raw.pending.slice() : [],
        conflicts: raw && Array.isArray(raw.conflicts) ? raw.conflicts.slice() : [],
      };
    }

    function load(scopeKey) {
      return Promise.resolve(adapter.read(storageKeyFor(appId, scopeKey))).then(read);
    }

    /* Every change is made to the queue as it is stored now, never to a copy read earlier: another tab of the App keeps
       the same queue, and writing an old copy back would drop what that tab queued since. Answers what fn answers. */
    function change(scopeKey, fn) {
      var key = storageKeyFor(appId, scopeKey);
      var answer;
      function apply(raw) {
        var snapshot = read(raw);
        answer = fn(snapshot);
        return snapshot.pending.length === 0 && snapshot.conflicts.length === 0 ? null : snapshot;
      }
      var written = adapter.update
        ? Promise.resolve(adapter.update(key, apply))
        : Promise.resolve(adapter.read(key)).then(function (raw) {
            var next = apply(raw);
            return next ? adapter.write(key, next) : adapter.remove(key);
          });
      return written.then(function () {
        notifyChange();
        return answer;
      });
    }

    function take(list, id) {
      var index = list.findIndex(function (entry) { return entry.id === id; });
      return index < 0 ? undefined : list.splice(index, 1)[0];
    }

    /* One tab sends at a time: two that came back online together would each send every write. The one that waited
       reads the queue once it has its turn, and finds what the other left. */
    function alone(scopeKey, fn) {
      var locks = typeof navigator !== 'undefined' && navigator.locks;
      if (!locks || typeof locks.request !== 'function') return fn();
      return locks.request(storageKeyFor(appId, scopeKey) + ':flush', fn);
    }

    return {
      appId: appId,
      setScope: function (scopeKey) {
        currentScope = typeof scopeKey === 'string' && scopeKey.trim() ? scopeKey.trim() : null;
        notifyChange();
      },
      getScope: function () {
        return currentScope;
      },
      enqueue: function (input) {
        var origin = currentScope;
        return serialize(function () {
          var scope = requireScope();
          if (scope !== origin) throw new Error('Offline scope changed.');
          var url = String(input && input.url || '').trim();
          if (!url) throw new Error('Offline mutation requires a non-empty url.');
          var item = {
            id: generateKey(),
            appId: appId,
            scopeKey: scope,
            url: url,
            method: String((input && input.method) || 'POST').trim().toUpperCase(),
            requestKey: (input && input.requestKey && String(input.requestKey).trim()) || generateKey(),
            createdAt: Date.now(),
            attempts: 0,
          };
          if (input && input.body !== undefined) item.body = input.body;
          if (input && input.headers) item.headers = Object.assign({}, input.headers);
          if (input && typeof input.label === 'string' && input.label.trim()) item.label = input.label.trim();
          return change(scope, function (snapshot) { snapshot.pending.push(item); })
            .then(function () { lifecycle('queued',item); return item; });
        });
      },
      flush: function (fetcher) {
        // Registration and the UI bridge can both respond to one online event.
        // Share that pass, including a pause, unless another operation intervened.
        var scope = currentScope;
        if (lastFlush && lastFlush.tail === chain && lastFlush.scope === scope && lastFlush.fetcher === fetcher) {
          return lastFlush.result;
        }
        var result = serialize(function () {
          if (!scope || scope !== currentScope) {
            return Promise.resolve({ succeeded: [], conflicts: [], remaining: [], paused: false });
          }
          var runFetch = fetcher || (typeof fetch === 'function' ? fetch.bind(window) : null);
          if (!runFetch) throw new Error('No fetch implementation available to flush offline queue.');
          return alone(scope, function () {
            var succeeded = [];
            var quarantined = [];
            function ended(paused) {
              return load(scope).then(function (snapshot) {
                return { succeeded: succeeded, conflicts: quarantined, remaining: snapshot.pending, paused: paused };
              });
            }
            function pause(attempted) {
              return change(scope, function (snapshot) {
                snapshot.pending = snapshot.pending.map(function (item) { return item.id === attempted.id ? attempted : item; });
              }).then(function () { return ended(true); });
            }
            function step() {
              if (scope !== currentScope) return ended(true);
              return load(scope).then(function (snapshot) {
                var current = snapshot.pending[0];
                if (!current) return ended(false);
                if (QUEUE_MAX_AGE && Date.now() - current.createdAt >= QUEUE_MAX_AGE) {
                  return change(scope, function (stored) { take(stored.pending, current.id); })
                    .then(function () { lifecycle('expired',current); return step(); });
                }
                var attempted = Object.assign({}, current, { attempts: current.attempts + 1 });
                return Promise.resolve()
                  .then(function () {
                    if (scope !== currentScope) throw new Error('Offline scope changed.');
                    return runFetch(attempted.url, buildInit(attempted));
                  })
                  .then(function (response) {
                    if (response.status >= 200 && response.status < 300) {
                      succeeded.push(attempted);
                      return change(scope, function (stored) { take(stored.pending, attempted.id); })
                        .then(function () { lifecycle('replayed',attempted); return step(); });
                    }
                    if (!isQuarantineStatus(response.status)) return pause(attempted);
                    return extractDetail(response).then(function (detail) {
                      var conflict = {
                        id: attempted.id,
                        item: attempted,
                        status: response.status,
                        quarantinedAt: Date.now(),
                      };
                      if (detail) conflict.detail = detail;
                      quarantined.push(conflict);
                      // One cancelled, or whose queue was purged, while it was out is not brought back.
                      return change(scope, function (stored) { if (take(stored.pending, attempted.id)) stored.conflicts.push(conflict); })
                        .then(function () { return onConflict ? onConflict(attempted, response) : undefined; })
                        .then(step);
                    });
                  }, function () { return pause(attempted); });
              });
            }
            return step();
          });
        });
        var pass = { tail: chain, scope: scope, fetcher: fetcher, result: result };
        lastFlush = pass;
        function clear() { if (lastFlush === pass) lastFlush = null; }
        result.then(clear, clear);
        return result;
      },
      purge: function (scopeKey) {
        // Whose queue is settled as it is asked: by its turn, another account may have signed in.
        var target = scopeKey !== undefined ? String(scopeKey).trim() : currentScope;
        return serialize(function () {
          if (!target) return Promise.resolve();
          return Promise.resolve(adapter.remove(storageKeyFor(appId, target))).then(function () {
            notifyChange();
          });
        });
      },
      list: function () {
        return serialize(function () {
          if (!currentScope) return Promise.resolve([]);
          return load(currentScope).then(function (s) { return s.pending; });
        });
      },
      conflicts: function () {
        return serialize(function () {
          if (!currentScope) return Promise.resolve([]);
          return load(currentScope).then(function (s) { return s.conflicts; });
        });
      },
      cancel: function (id) {
        var scope=currentScope;
        return serialize(function () {
          if (!scope || scope!==currentScope) return false;
          return change(scope, function (snapshot) { return take(snapshot.pending, id); }).then(function (item) {
            if (item) lifecycle('cancelled',item);
            return Boolean(item);
          });
        });
      },
      resolveConflict: function (id, action) {
        return serialize(function () {
          if (!currentScope) return Promise.resolve(false);
          var scope = currentScope;
          return change(scope, function (snapshot) {
            var found = take(snapshot.conflicts, id);
            if (action === 'retry' && found) snapshot.pending.push(found.item);
            return found;
          }).then(function (removed) {
            if (removed) lifecycle(action === 'retry' ? 'queued' : 'cancelled',removed.item);
            return Boolean(removed);
          });
        });
      },
    };
  }

  window.createOfflineSyncQueue = createOfflineSyncQueue;
  var initialScope = typeof window.__mistriPwaScope === 'string' && window.__mistriPwaScope.trim() ? window.__mistriPwaScope.trim() : null;
  window.__mistriOfflineQueue = createOfflineSyncQueue({ appId: APP_ID, scopeKey: initialScope });
  notifyChange();
})();
`;
}

/* ---------- the painted icon ---------- */

/** An `#rrggbb` colour as its channels; anything else is refused, never guessed. */
function rgb(hex: string): [number, number, number] {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!match) throw new Error(`A PWA colour "${hex}" is not an #rrggbb colour.`);
  const value = Number.parseInt(match[1]!, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

const crc32 = (bytes: Buffer): number => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const chunk = (type: string, data: Buffer): Buffer => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length);
  return out;
};

/**
 * A square PNG icon: the light ground full-bleed (a maskable icon must
 * bleed), the dark ground as a centred rounded square inside the safe
 * zone, a light disc at its centre. Painted pixel by pixel, so no font and
 * no rasteriser is needed; identical inputs paint identical bytes, which
 * the route caches in memory.
 */
export function pwaIconPng(size: 192 | 512, grounds: PwaGrounds): Buffer {
  const key = `${size}|${grounds.light}|${grounds.dark}`;
  const kept = iconCache.get(key);
  if (kept) return kept;
  const [lr, lg, lb] = rgb(grounds.light);
  const [dr, dg, db] = rgb(grounds.dark);
  const pixels = Buffer.alloc(size * size * 4);
  const square = size * 0.64;
  const radius = size * 0.16;
  const disc = size * 0.15;
  const edge = (size - square) / 2;
  const inSquare = (x: number, y: number): boolean => {
    if (x < edge || x >= edge + square || y < edge || y >= edge + square) return false;
    const cx = Math.min(Math.max(x, edge + radius), edge + square - radius);
    const cy = Math.min(Math.max(y, edge + radius), edge + square - radius);
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = (y * size + x) * 4;
      const dx = x + 0.5 - size / 2;
      const dy = y + 0.5 - size / 2;
      const [r, g, b] = dx * dx + dy * dy <= disc * disc || !inSquare(x, y) ? [lr, lg, lb] : [dr, dg, db];
      pixels[at] = r;
      pixels[at + 1] = g;
      pixels[at + 2] = b;
      pixels[at + 3] = 255;
    }
  }
  const rows = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) pixels.copy(rows, y * (1 + size * 4) + 1, y * size * 4, (y + 1) * size * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  iconCache.set(key, png);
  return png;
}

const iconCache = new Map<string, Buffer>();
