/**
 * Wave 5b (v1.9.0) tests for opt-in PWA offline read caching and queued
 * offline mutation sync (`ui.pwa: { offline: { reads, queue, maxEntries, maxAgeMs } }`),
 * while preserving 100% backwards compatibility for `ui.pwa: true`.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parseUi } from '../packages/mistri/src/shared/appUi.js';
import type { PwaConfig, PwaOfflineConfig } from '../packages/mistri/src/shared/appModel.js';
import {
  DEFAULT_PWA_OFFLINE_MAX_AGE_MS,
  DEFAULT_PWA_OFFLINE_MAX_ENTRIES,
  createLocalStorageOfflineStorage,
  createMemoryOfflineStorage,
  createOfflineMutationQueue,
  normalizePwaConfig,
  type NormalizedPwaConfig,
  type NormalizedPwaOfflineConfig,
  type OfflineFlushResult,
  type OfflineMutationConflict,
  type OfflineMutationFetcher,
  type OfflineMutationInput,
  type OfflineMutationItem,
  type OfflineMutationQueue,
  type OfflineMutationQueueOptions,
  type OfflineMutationResponse,
  type OfflineQueueSnapshot,
  type OfflineQueueStorage,
} from '../packages/mistri/src/shared/pwaOffline.js';
import { pwaOfflineScript, pwaRegisterScript, pwaServiceWorker, pwaUrls } from '../packages/mistri/src/server/app/appPwa.js';
import { pwaRoute } from '../packages/mistri/src/server/http/pwaRoutes.js';

const GROUNDS = { light: '#faf9f7', dark: '#171717' };
const MOUNT = { base: '', apps: {} };

/** In-memory CacheStorage mock that mirrors Cache API insertion order and match/delete semantics. */
function createFakeCacheStorage() {
  const buckets = new Map<string, Map<string, Response>>();
  const keyOf = (request: string | { url: string }) => (typeof request === 'string' ? request : request.url);
  const open = async (name: string) => {
    let bucket = buckets.get(name);
    if (!bucket) {
      bucket = new Map();
      buckets.set(name, bucket);
    }
    return {
      put: async (request: string | { url: string }, response: Response) => {
        const key = keyOf(request);
        bucket!.delete(key);
        bucket!.set(key, response);
      },
      match: async (request: string | { url: string }) => {
        const found = bucket!.get(keyOf(request));
        return found ? found.clone() : undefined;
      },
      keys: async () => [...bucket!.keys()].map((url) => ({ url })),
      delete: async (request: string | { url: string }) => bucket!.delete(keyOf(request)),
    };
  };
  return {
    buckets,
    caches: {
      open,
      match: async (request: string | { url: string }) => {
        for (const bucket of buckets.values()) {
          const found = bucket.get(keyOf(request));
          if (found) return found.clone();
        }
        return undefined;
      },
      keys: async () => [...buckets.keys()],
      delete: async (name: string) => buckets.delete(name),
    },
  };
}

describe('Wave 5b: ui.pwa DSL parsing, validation & schema', () => {
  test('parses boolean and object forms of ui.pwa with defaults via normalizePwaConfig', () => {
    assert.deepEqual(parseUi({ pwa: true }, 'test'), { pwa: true });
    assert.deepEqual(parseUi({ pwa: false }, 'test'), { pwa: false });
    assert.deepEqual(parseUi({ pwa: {} }, 'test'), { pwa: {} });
    assert.deepEqual(parseUi({ pwa: { offline: {} } }, 'test'), { pwa: { offline: {} } });

    const offlineCfg: PwaOfflineConfig = { reads: true, queue: true, maxEntries: 50, maxAgeMs: 60_000 };
    const pwaCfg: PwaConfig = { offline: offlineCfg };
    assert.deepEqual(parseUi({ pwa: pwaCfg }, 'test'), { pwa: pwaCfg });

    const off: NormalizedPwaConfig = normalizePwaConfig(false);
    assert.equal(off.enabled, false);
    assert.equal(off.offline.reads, false);
    assert.equal(off.offline.queue, false);
    assert.equal(off.offline.maxEntries, DEFAULT_PWA_OFFLINE_MAX_ENTRIES);
    assert.equal(off.offline.maxAgeMs, DEFAULT_PWA_OFFLINE_MAX_AGE_MS);

    const shellOnly = normalizePwaConfig(true);
    assert.equal(shellOnly.enabled, true);
    assert.equal(shellOnly.offline.reads, false);
    assert.equal(shellOnly.offline.queue, false);

    const normalizedOffline: NormalizedPwaOfflineConfig = normalizePwaConfig(pwaCfg).offline;
    assert.deepEqual(normalizedOffline, {
      reads: true,
      queue: true,
      maxEntries: 50,
      maxAgeMs: 60_000,
    });
  });

  test('rejects invalid ui.pwa types, unknown keys, and non-positive numbers with clear errors', () => {
    assert.throws(() => parseUi({ pwa: 'yes' }, 'test'), /"ui\.pwa" is not true or false/);
    assert.throws(() => parseUi({ pwa: 123 }, 'test'), /"ui\.pwa" is not true or false/);
    assert.throws(() => parseUi({ pwa: [] }, 'test'), /"ui\.pwa" is not true or false/);
    assert.throws(() => parseUi({ pwa: { unknown: true } }, 'test'), /ui\.pwa/);
    assert.throws(() => parseUi({ pwa: { offline: true } }, 'test'), /"ui\.pwa\.offline" must be an object/);
    assert.throws(() => parseUi({ pwa: { offline: { extra: 1 } } }, 'test'), /ui\.pwa\.offline/);
    assert.throws(() => parseUi({ pwa: { offline: { reads: 'yes' } } }, 'test'), /"ui\.pwa\.offline\.reads" must be true or false/);
    assert.throws(() => parseUi({ pwa: { offline: { queue: 1 } } }, 'test'), /"ui\.pwa\.offline\.queue" must be true or false/);
    assert.throws(
      () => parseUi({ pwa: { offline: { maxEntries: 0 } } }, 'test'),
      /"ui\.pwa\.offline\.maxEntries" must be a positive integer/,
    );
    assert.throws(
      () => parseUi({ pwa: { offline: { maxEntries: -10 } } }, 'test'),
      /"ui\.pwa\.offline\.maxEntries" must be a positive integer/,
    );
    assert.throws(
      () => parseUi({ pwa: { offline: { maxEntries: 1.5 } } }, 'test'),
      /"ui\.pwa\.offline\.maxEntries" must be a positive integer/,
    );
    assert.throws(
      () => parseUi({ pwa: { offline: { maxEntries: '50' } } }, 'test'),
      /"ui\.pwa\.offline\.maxEntries" must be a positive integer/,
    );
    assert.throws(() => parseUi({ pwa: { offline: { maxAgeMs: 0 } } }, 'test'), /"ui\.pwa\.offline\.maxAgeMs" must be a positive number/);
    assert.throws(
      () => parseUi({ pwa: { offline: { maxAgeMs: -500 } } }, 'test'),
      /"ui\.pwa\.offline\.maxAgeMs" must be a positive number/,
    );
    assert.throws(
      () => parseUi({ pwa: { offline: { maxAgeMs: Number.NaN } } }, 'test'),
      /"ui\.pwa\.offline\.maxAgeMs" must be a positive number/,
    );
    assert.throws(
      () => parseUi({ pwa: { offline: { maxAgeMs: Number.POSITIVE_INFINITY } } }, 'test'),
      /"ui\.pwa\.offline\.maxAgeMs" must be a positive number/,
    );
  });

  test('app.schema.json declares boolean and object offline forms for ui.pwa', () => {
    const schema = JSON.parse(readFileSync(new URL('../packages/mistri/schema/app.schema.json', import.meta.url), 'utf8')) as {
      $defs: { ui: { properties: { pwa: { oneOf: Array<Record<string, unknown>> } } } };
    };
    const pwaSchema = schema.$defs.ui.properties.pwa;
    assert.equal(pwaSchema.oneOf.length, 2);
    assert.equal(pwaSchema.oneOf[0]?.type, 'boolean');
    const objProps = pwaSchema.oneOf[1]?.properties as { offline?: { properties: Record<string, unknown> } } | undefined;
    assert.ok(objProps?.offline);
    const offlineProps = objProps.offline.properties;
    assert.deepEqual(Object.keys(offlineProps).sort(), ['maxAgeMs', 'maxEntries', 'queue', 'queueMaxAgeMs', 'reads']);
  });
});

describe('Wave 5b: Service Worker offline read cache & scope/purge isolation', () => {
  test('ui.pwa: true stays shell-only while offline.reads adds scoped cache and purge hooks', () => {
    const urls = pwaUrls(MOUNT, 'billing');
    const shellSw = pwaServiceWorker({ name: 'Billing', ui: { pwa: true } }, GROUNDS, urls);
    assert.doesNotMatch(shellSw, /mistri-pwa-data-/);
    assert.doesNotMatch(shellSw, /mistri-pwa-scope/);
    assert.doesNotMatch(shellSw, /mistri-pwa-purge/);

    const offlineSw = pwaServiceWorker(
      { name: 'Billing', ui: { pwa: { offline: { reads: true, queue: true, maxEntries: 50, maxAgeMs: 10_000 } } } },
      GROUNDS,
      urls,
    );
    assert.match(offlineSw, /mistri-pwa-data-[0-9a-f]{16}-/);
    assert.match(offlineSw, /mistri-pwa-scope/);
    assert.match(offlineSw, /mistri-pwa-purge/);
    assert.match(offlineSw, /sign-out/);
    assert.match(offlineSw, /x-mistri-offline-cache/);
    assert.match(offlineSw, /MAX_ENTRIES = 50/);
    assert.match(offlineSw, /MAX_AGE_MS = 10000/);
  });

  test('offline-reads SW enforces scope gating, endpoint allowlist, eviction, TTL, and purge on sign-out', async () => {
    const urls = pwaUrls(MOUNT, 'billing');
    const swCode = pwaServiceWorker(
      { name: 'Billing', ui: { pwa: { offline: { reads: true, maxEntries: 2, maxAgeMs: 5_000 } } } },
      GROUNDS,
      urls,
    );
    const { buckets, caches } = createFakeCacheStorage();
    const listeners: Record<string, (event: any) => void> = {};
    let nowMs = 1_000_000;
    const FakeDate = class extends Date {
      static override now() {
        return nowMs;
      }
    };
    const sandbox: Record<string, unknown> = {
      URL,
      Response,
      Headers,
      Date: FakeDate,
      self: {
        location: { origin: 'https://app.test' },
        registration: { scope: 'https://app.test/billing/' },
        clients: { claim: async () => {} },
        skipWaiting: async () => {},
        addEventListener: (type: string, listener: (event: any) => void) => {
          listeners[type] = listener;
        },
      },
      caches,
      fetch: async () => new Response('default', { status: 200 }),
    };
    vm.runInNewContext(swCode, sandbox);

    const sendMessage = async (data: unknown) => {
      const waiting: Promise<unknown>[] = [];
      listeners.message!({
        data,
        waitUntil: (promise: Promise<unknown>) => waiting.push(promise),
      });
      await Promise.all(waiting);
    };

    const runFetch = async (
      method: string,
      path: string,
      handler: () => Promise<Response>,
    ): Promise<{ intercepted: boolean; response?: Response; error?: unknown }> => {
      sandbox.fetch = handler;
      let answered: Promise<Response> | undefined;
      const waiting: Promise<unknown>[] = [];
      listeners.fetch!({
        request: { method, url: `https://app.test${path}`, mode: 'cors' },
        respondWith: (promise: Promise<Response>) => {
          answered = promise;
        },
        waitUntil: (promise: Promise<unknown>) => waiting.push(promise),
      });
      if (!answered) {
        await Promise.all(waiting);
        return { intercepted: false };
      }
      try {
        const response = await answered;
        await Promise.all(waiting);
        return { intercepted: true, response };
      } catch (error) {
        await Promise.all(waiting);
        return { intercepted: true, error };
      }
    };

    // 1. Before any scope is set, /api/rows is never intercepted or cached.
    const unscoped = await runFetch('GET', '/billing/api/rows?table=orders', async () => new Response('[]', { status: 200 }));
    assert.equal(unscoped.intercepted, false);
    assert.equal(buckets.size, 0);

    // 2. Set scope for tenant A user 1.
    await sendMessage({ type: 'mistri-pwa-scope', scope: 'tenant-a:user-1' });

    // 3. Auth, session, token, and write endpoints are NEVER cached.
    for (const forbidden of [
      '/api/auth/session',
      '/api/auth/token',
      '/billing/api/session',
      '/billing/api/tokens',
      '/billing/api/update',
    ]) {
      const res = await runFetch('GET', forbidden, async () => new Response('secret', { status: 200 }));
      assert.equal(res.intercepted, false, `${forbidden} must never be intercepted by data cache`);
    }
    const postWrite = await runFetch('POST', '/billing/api/run', async () => new Response('{}', { status: 200 }));
    assert.equal(postWrite.intercepted, false);
    assert.equal(buckets.size, 0);

    // 4. Eligible GET read endpoint on HTTP 200 is cached under tenant-a:user-1 and served offline with header.
    const onlineRead = await runFetch(
      'GET',
      '/billing/api/rows?table=orders',
      async () => new Response(JSON.stringify({ rows: [1, 2] }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    assert.equal(onlineRead.intercepted, true);
    assert.equal(onlineRead.response?.status, 200);
    assert.equal(onlineRead.response?.headers.get('x-mistri-offline-cache'), null);

    const dataCacheNames = [...buckets.keys()].filter((k) => k.startsWith('mistri-pwa-data-'));
    assert.equal(dataCacheNames.length, 1);
    assert.ok(dataCacheNames[0]!.endsWith('-tenant-a:user-1'));

    const offlineHit = await runFetch('GET', '/billing/api/rows?table=orders', async () => {
      throw new TypeError('Failed to fetch');
    });
    assert.equal(offlineHit.intercepted, true);
    assert.equal(offlineHit.response?.status, 200);
    assert.equal(offlineHit.response?.headers.get('x-mistri-offline-cache'), 'hit');
    assert.deepEqual(await offlineHit.response?.json(), { rows: [1, 2] });

    // 5. Non-200 responses (e.g. 500) are not cached.
    await runFetch('GET', '/billing/api/record/orders/99', async () => new Response('err', { status: 500 }));
    const non200Offline = await runFetch('GET', '/billing/api/record/orders/99', async () => {
      throw new TypeError('offline');
    });
    assert.ok(non200Offline.error, 'non-200 response must not be served from cache');

    // 6. Eviction beyond maxEntries (2): caching 2 more endpoints evicts /api/rows?table=orders.
    await runFetch('GET', '/billing/api/dashboard?id=home', async () => new Response('{"d":1}', { status: 200 }));
    await runFetch('GET', '/billing/api/references?table=orders', async () => new Response('{"r":1}', { status: 200 }));
    const evictedOffline = await runFetch('GET', '/billing/api/rows?table=orders', async () => {
      throw new TypeError('offline');
    });
    assert.ok(evictedOffline.error, 'oldest entry beyond maxEntries must be evicted');
    const keptOffline = await runFetch('GET', '/billing/api/references?table=orders', async () => {
      throw new TypeError('offline');
    });
    assert.equal(keptOffline.response?.headers.get('x-mistri-offline-cache'), 'hit');

    // 7. Scope isolation: tenant B cannot read tenant A's cached responses.
    await sendMessage({ type: 'mistri-pwa-scope', scope: 'tenant-b:user-2' });
    const crossTenant = await runFetch('GET', '/billing/api/references?table=orders', async () => {
      throw new TypeError('offline');
    });
    assert.ok(crossTenant.error, 'different scope must not read prior scope data cache');

    // 8. TTL expiry (maxAgeMs: 5_000): entry cached for tenant-b expires after 6s.
    await runFetch('GET', '/billing/api/view?id=orders', async () => new Response('{"v":1}', { status: 200 }));
    nowMs += 6_000;
    const expired = await runFetch('GET', '/billing/api/view?id=orders', async () => {
      throw new TypeError('offline');
    });
    assert.ok(expired.error, 'expired entry must not be served offline');

    // 9. Purge on explicit mistri-pwa-purge message wipes all mistri-pwa-data-* caches.
    await runFetch('GET', '/billing/api/app', async () => new Response('{"app":"billing"}', { status: 200 }));
    assert.ok([...buckets.keys()].some((k) => k.startsWith('mistri-pwa-data-')));
    await sendMessage({ type: 'mistri-pwa-purge' });
    assert.equal([...buckets.keys()].filter((k) => k.startsWith('mistri-pwa-data-')).length, 0);

    // 10. Purge on POST /api/auth/sign-out wipes all mistri-pwa-data-* caches immediately.
    await sendMessage({ type: 'mistri-pwa-scope', scope: 'tenant-a:user-1' });
    await runFetch('GET', '/billing/api/app', async () => new Response('{"app":"billing"}', { status: 200 }));
    assert.equal([...buckets.keys()].filter((k) => k.startsWith('mistri-pwa-data-')).length, 1);
    const signOut = await runFetch('POST', '/api/auth/sign-out', async () => new Response('ok', { status: 200 }));
    assert.equal(signOut.intercepted, false);
    assert.equal([...buckets.keys()].filter((k) => k.startsWith('mistri-pwa-data-')).length, 0);
  });
});

describe('Wave 5b: pwaRoute, pwaRegisterScript & pwaOfflineScript', () => {
  test('pwaRoute serves sw.js, register.js, and offline.js when enabled, and 404s offline.js when queue is off', () => {
    const calls: Array<{ status: number; headers: Record<string, string>; body: Buffer }> = [];
    const ctxFor = (method: string, path: string) => {
      const res = {
        destroyed: false,
        writableEnded: false,
        writeHead(status: number, headers: Record<string, string>) {
          calls.push({ status, headers, body: Buffer.alloc(0) });
        },
        end(body?: Buffer | string) {
          calls[calls.length - 1]!.body = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
        },
      };
      return { req: { method }, res, mount: MOUNT, path };
    };

    const offlineApp = {
      id: 'field',
      name: 'Field',
      ui: { pwa: { offline: { reads: true, queue: true } } },
    } as never;
    const readsOnlyApp = {
      id: 'readonly',
      name: 'ReadOnly',
      ui: { pwa: { offline: { reads: true } } },
    } as never;
    const shellApp = {
      id: 'shell',
      name: 'Shell',
      ui: { pwa: true },
    } as never;

    const appOf = (id: string) => (id === 'field' ? offlineApp : id === 'readonly' ? readsOnlyApp : id === 'shell' ? shellApp : undefined);

    const run = (method: string, path: string) => {
      calls.length = 0;
      const answered = pwaRoute(ctxFor(method, path) as never, path, appOf as never);
      return { answered, call: calls[0] };
    };

    const sw = run('GET', '/field/sw.js');
    assert.equal(sw.answered, true);
    assert.equal(sw.call?.status, 200);
    assert.match(sw.call!.body.toString(), /mistri-pwa-data-/);

    const reg = run('GET', '/field/pwa/register.js');
    assert.equal(reg.answered, true);
    assert.equal(reg.call?.status, 200);
    assert.match(reg.call!.body.toString(), /\/field\/pwa\/offline\.js/);
    assert.match(reg.call!.body.toString(), /mistri-pwa-purge/);
    assert.match(reg.call!.body.toString(), /'online'/);

    const offlineJs = run('GET', '/field/pwa/offline.js');
    assert.equal(offlineJs.answered, true);
    assert.equal(offlineJs.call?.status, 200);
    assert.match(offlineJs.call?.headers['content-type'] ?? '', /text\/javascript/);
    assert.match(offlineJs.call!.body.toString(), /__mistriOfflineQueue/);
    assert.match(offlineJs.call!.body.toString(), /createOfflineSyncQueue/);

    const headOfflineJs = run('HEAD', '/field/pwa/offline.js');
    assert.equal(headOfflineJs.call?.status, 200);
    assert.equal(headOfflineJs.call?.body.length, 0);

    // offline.js is 404 when queue is not enabled.
    assert.equal(run('GET', '/shell/pwa/offline.js').call?.status, 404);
    assert.equal(run('GET', '/readonly/pwa/offline.js').call?.status, 404);
  });

  test('pwaRegisterScript wires online flush, sign-out purge, and offline.js execution in browser context', async () => {
    const urls = pwaUrls(MOUNT, 'field');
    const regCode = pwaRegisterScript(urls, { offline: { reads: true, queue: true } });
    const offlineCode = pwaOfflineScript({ id: 'field' });

    const windowListeners: Record<string, Array<() => void>> = {};
    const postedMessages: unknown[] = [];
    const appendedScripts: Array<{ src: string; defer: boolean }> = [];
    const registeredSw: string[] = [];

    const windowObj: Record<string, unknown> = {
      addEventListener: (type: string, fn: () => void) => {
        (windowListeners[type] ??= []).push(fn);
      },
    };
    const sandbox: Record<string, unknown> = {
      window: windowObj,
      navigator: {
        serviceWorker: {
          controller: { postMessage: (msg: unknown) => postedMessages.push(msg) },
          register: async (url: string) => {
            registeredSw.push(url);
          },
        },
      },
      document: {
        head: {
          appendChild: (el: { src: string; defer: boolean }) => appendedScripts.push(el),
        },
        createElement: () => ({ src: '', defer: false }),
      },
      fetch: async () => ({ status: 200 }),
    };

    const context = vm.createContext(sandbox);
    vm.runInContext(regCode, context);
    assert.equal(appendedScripts.length, 1);
    assert.equal(appendedScripts[0]?.src, '/field/pwa/offline.js');
    assert.equal(appendedScripts[0]?.defer, true);

    // Execute offline.js into the same window context.
    vm.runInContext(offlineCode, context);
    assert.equal(typeof windowObj.createOfflineSyncQueue, 'function');
    const queue = windowObj.__mistriOfflineQueue as {
      setScope(s: string): void;
      enqueue(i: { url: string; method?: string; body?: unknown }): Promise<{ requestKey: string }>;
      list(): Promise<unknown[]>;
      flush(f?: (u: string, init: any) => Promise<{ status: number }>): Promise<{ succeeded: unknown[] }>;
    };
    assert.ok(queue);

    // Trigger load -> registers worker.
    for (const fn of windowListeners.load ?? []) fn();
    assert.deepEqual(registeredSw, ['/field/sw.js']);

    // Set scope via helper -> forwards scope to SW and queue.
    (windowObj.__mistriPwaSetScope as (s: string) => void)('t1:u1');
    assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [{ type: 'mistri-pwa-scope', scope: 't1:u1' }]);

    await queue.enqueue({ url: '/field/api/update', method: 'POST', body: { id: 1, done: true } });
    assert.equal((await queue.list()).length, 1);

    // Trigger online event -> flushes queue using window/global fetch.
    const seenHeaders: Array<Record<string, string>> = [];
    sandbox.fetch = async (_url: string, init: { headers: Record<string, string> }) => {
      seenHeaders.push(init.headers);
      return { status: 200 };
    };
    for (const fn of windowListeners.online ?? []) fn();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(seenHeaders.length, 1);
    assert.ok(seenHeaders[0]!['idempotency-key']);
    assert.equal((await queue.list()).length, 0);

    // Enqueue another item and trigger sign-out -> purges queue & posts mistri-pwa-purge to SW.
    await queue.enqueue({ url: '/field/api/run', method: 'POST', body: { command: 'close' } });
    assert.equal((await queue.list()).length, 1);
    for (const fn of windowListeners['mistri:sign-out'] ?? []) fn();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal((await queue.list()).length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(postedMessages[postedMessages.length - 1])), { type: 'mistri-pwa-purge' });
  });
});

describe('Wave 5b: createOfflineMutationQueue engine', () => {
  test('two tabs over one stored queue: neither writes back over what the other did while its own was out', async () => {
    const opts = { appId: 'crm', scopeKey: 'tenant-1:user-a', storage: createMemoryOfflineStorage() };
    const here = createOfflineMutationQueue(opts);
    const there = createOfflineMutationQueue(opts);
    for (const requestKey of ['first', 'second']) await here.enqueue({ url: '/crm/api/update', requestKey });
    const sent: string[] = [];
    const result = await here.flush(async (_url, init) => {
      const key = init.headers!['idempotency-key']!;
      sent.push(key);
      if (key === 'first') await there.enqueue({ url: '/crm/api/update', requestKey: 'third' });
      return { status: key === 'third' ? 503 : 200 };
    });
    assert.deepEqual(sent, ['first', 'second', 'third']);
    assert.deepEqual(
      result.remaining.map((item) => [item.requestKey, item.attempts]),
      [['third', 1]],
    );
    // Purged while it was out: refused, it is not brought back as a conflict.
    await here.flush(async () => {
      await there.purge();
      return { status: 409 };
    });
    assert.deepEqual([await there.list(), await there.conflicts()], [[], []]);
  });

  test('enqueues offline, persists across instances, replays FIFO with idempotency keys, and removes 2xx items', async () => {
    const storage: OfflineQueueStorage = createMemoryOfflineStorage();
    let clock = 10_000;
    const opts: OfflineMutationQueueOptions = {
      appId: 'crm',
      scopeKey: 'tenant-1:user-a',
      storage,
      now: () => (clock += 10),
    };
    const queue: OfflineMutationQueue = createOfflineMutationQueue(opts);

    const firstInput: OfflineMutationInput = {
      url: '/crm/api/update',
      method: 'POST',
      body: { table: 'task', id: 1, status: 'done' },
      requestKey: 'explicit-key-1',
    };
    const item1: OfflineMutationItem = await queue.enqueue(firstInput);
    const item2 = await queue.enqueue({
      url: '/crm/api/run',
      method: 'POST',
      body: { command: 'approve', id: 2 },
      headers: { 'x-custom': 'yes' },
    });

    assert.equal(item1.requestKey, 'explicit-key-1');
    assert.ok(item2.requestKey.length > 0, 'assigns unique requestKey when omitted');
    assert.notEqual(item1.requestKey, item2.requestKey);

    // Durability: a fresh queue instance over the same storage sees the persisted items in FIFO order.
    const reloaded = createOfflineMutationQueue(opts);
    const pendingBefore = await reloaded.list();
    assert.deepEqual(
      pendingBefore.map((i) => i.requestKey),
      [item1.requestKey, item2.requestKey],
    );

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const fetcher: OfflineMutationFetcher = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      return { status: 200 };
    };
    const result: OfflineFlushResult = await reloaded.flush(fetcher);
    assert.equal(result.paused, false);
    assert.equal(result.succeeded.length, 2);
    assert.equal(result.conflicts.length, 0);
    assert.equal(result.remaining.length, 0);
    assert.equal((await reloaded.list()).length, 0);

    assert.deepEqual(
      calls.map((c) => c.url),
      ['/crm/api/update', '/crm/api/run'],
    );
    assert.equal(calls[0]!.headers['idempotency-key'], 'explicit-key-1');
    assert.equal(calls[0]!.headers['content-type'], 'application/json');
    assert.equal(calls[1]!.headers['idempotency-key'], item2.requestKey);
    assert.equal(calls[1]!.headers['x-custom'], 'yes');
  });

  test('pauses and retains remaining items with original idempotency keys on network error or 5xx', async () => {
    const storage = createMemoryOfflineStorage();
    const queue = createOfflineMutationQueue({ appId: 'crm', scopeKey: 't1:u1', storage });
    const a = await queue.enqueue({ url: '/crm/api/update', body: { step: 1 }, requestKey: 'k-1' });
    const b = await queue.enqueue({ url: '/crm/api/update', body: { step: 2 }, requestKey: 'k-2' });
    const c = await queue.enqueue({ url: '/crm/api/update', body: { step: 3 }, requestKey: 'k-3' });

    // Item 1 succeeds, item 2 hits a network error -> pauses before item 3.
    let callIdx = 0;
    const res1 = await queue.flush(async () => {
      callIdx++;
      if (callIdx === 1) return { status: 200 };
      throw new TypeError('network down');
    });
    assert.equal(res1.paused, true);
    assert.deepEqual(
      res1.succeeded.map((i) => i.requestKey),
      [a.requestKey],
    );
    assert.deepEqual(
      res1.remaining.map((i) => i.requestKey),
      [b.requestKey, c.requestKey],
    );
    assert.equal(res1.remaining[0]!.attempts, 1);

    // Item 2 hits 503 -> still pauses and retains b & c with identical requestKeys.
    const res2 = await queue.flush(async () => ({ status: 503 }));
    assert.equal(res2.paused, true);
    assert.equal(res2.remaining.length, 2);
    assert.equal(res2.remaining[0]!.attempts, 2);
    assert.equal(res2.remaining[0]!.requestKey, 'k-2');

    // Reconnected -> replays b then c with preserved idempotency keys.
    const replayedKeys: string[] = [];
    const res3 = await queue.flush(async (_url, init) => {
      replayedKeys.push(init.headers['idempotency-key']!);
      return { status: 204 };
    });
    assert.equal(res3.paused, false);
    assert.deepEqual(replayedKeys, ['k-2', 'k-3']);
    assert.equal((await queue.list()).length, 0);
  });

  test('quarantines 409/422/403/400 conflicts, notifies onConflict, and supports resolveConflict retry/discard', async () => {
    const storage = createMemoryOfflineStorage();
    const notified: Array<{ item: OfflineMutationItem; response: OfflineMutationResponse }> = [];
    const queue = createOfflineMutationQueue({
      appId: 'crm',
      scopeKey: 't1:u1',
      storage,
      onConflict: (item, response) => {
        notified.push({ item, response });
      },
    });

    const m409 = await queue.enqueue({ url: '/crm/api/update', body: { id: 1 }, requestKey: 'rk-409' });
    const m422 = await queue.enqueue({ url: '/crm/api/run', body: { id: 2 }, requestKey: 'rk-422' });
    const mOk = await queue.enqueue({ url: '/crm/api/update', body: { id: 3 }, requestKey: 'rk-ok' });

    const res = await queue.flush(async (_url, init) => {
      const key = init.headers['idempotency-key'];
      if (key === 'rk-409') return { status: 409, body: { error: 'Version conflict' } };
      if (key === 'rk-422') return { status: 422, body: { message: 'Validation failed' } };
      return { status: 200 };
    });

    assert.equal(res.paused, false);
    assert.deepEqual(
      res.succeeded.map((i) => i.requestKey),
      [mOk.requestKey],
    );
    assert.equal(res.conflicts.length, 2);
    assert.equal(res.remaining.length, 0);
    assert.equal(notified.length, 2);

    const conflicts: OfflineMutationConflict[] = await queue.conflicts();
    assert.equal(conflicts.length, 2);
    assert.equal(conflicts[0]!.status, 409);
    assert.equal(conflicts[0]!.detail, 'Version conflict');
    assert.equal(conflicts[0]!.item.requestKey, m409.requestKey);
    assert.equal(conflicts[1]!.status, 422);
    assert.equal(conflicts[1]!.detail, 'Validation failed');
    assert.equal(conflicts[1]!.item.requestKey, m422.requestKey);

    // Discard the 422 conflict, retry the 409 conflict with the same idempotency key.
    assert.equal(await queue.resolveConflict('nonexistent', 'discard'), false);
    assert.equal(await queue.resolveConflict(conflicts[1]!.id, 'discard'), true);
    assert.equal(await queue.resolveConflict(conflicts[0]!.id, 'retry'), true);
    assert.equal((await queue.conflicts()).length, 0);
    assert.equal((await queue.list()).length, 1);
    assert.equal((await queue.list())[0]!.requestKey, 'rk-409');

    const retryKeys: string[] = [];
    const retryRes = await queue.flush(async (_url, init) => {
      retryKeys.push(init.headers['idempotency-key']!);
      return { status: 200 };
    });
    assert.deepEqual(retryKeys, ['rk-409']);
    assert.equal(retryRes.succeeded.length, 1);
    assert.equal((await queue.list()).length, 0);
  });

  test('isolates tenant/session scopes, works with localStorage adapter, and wipes on purge()', async () => {
    const rawMap = new Map<string, string>();
    const fakeLocalStorage = {
      getItem: (k: string) => rawMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        rawMap.set(k, v);
      },
      removeItem: (k: string) => {
        rawMap.delete(k);
      },
    };
    const storage = createLocalStorageOfflineStorage(fakeLocalStorage);

    const queueA = createOfflineMutationQueue({ appId: 'crm', scopeKey: 'tenant-a:alice', storage });
    const queueB = createOfflineMutationQueue({ appId: 'crm', scopeKey: 'tenant-b:bob', storage });

    await queueA.enqueue({ url: '/crm/api/update', body: { owner: 'alice' }, requestKey: 'a-1' });
    await queueA.enqueue({ url: '/crm/api/update', body: { owner: 'alice-bad' }, requestKey: 'a-conflict' });
    await queueA.flush(async (_url, init) => ({ status: init.headers['idempotency-key'] === 'a-conflict' ? 403 : 503 }));

    await queueB.enqueue({ url: '/crm/api/update', body: { owner: 'bob' }, requestKey: 'b-1' });

    // Tenant B only sees its own item; Tenant A keeps its pending item + conflict.
    assert.deepEqual(
      (await queueB.list()).map((i) => i.requestKey),
      ['b-1'],
    );
    assert.equal((await queueB.conflicts()).length, 0);
    assert.equal((await queueA.list()).length, 2); // paused on first item (503) before reaching a-conflict
    const snapshot: OfflineQueueSnapshot | undefined = await storage.read('mistri:pwa:queue:crm:tenant-a%3Aalice');
    assert.equal(snapshot?.pending.length, 2);

    // Sign-out purge on A leaves B completely intact.
    await queueA.purge();
    assert.equal((await queueA.list()).length, 0);
    assert.equal((await queueA.conflicts()).length, 0);
    assert.equal((await queueB.list()).length, 1);

    // Targeted purge(scopeKey) clears B as well.
    await queueA.purge('tenant-b:bob');
    assert.equal((await queueB.list()).length, 0);
    assert.equal(rawMap.size, 0);
  });
});
