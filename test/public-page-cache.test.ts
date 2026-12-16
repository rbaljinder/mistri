/**
 * Phase 1 web-platform tests:
 *  - Public HTML caching (ISR / stale-while-revalidate) & CDN headers
 *  - O(1) table/tag/app epoch invalidation & write-commit invalidation
 *  - Strict anonymous cacheability gate (zero leakage for signed-in users)
 *  - Per-page SEO metadata, robots, alternates, and CSP-safe JSON-LD
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Registry } from '../packages/engine/src/server/connections.js';
import { PageReadUnavailable } from '../packages/engine/src/shared/pageReadUnavailable.js';
import { renderHtmlPage, sendHtmlPage, shellPolicy, withHead, type RenderedHtmlPage } from '../packages/engine/src/server/clientHttp.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import type { CacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { parsePageSeo, parsePublicCache } from '../packages/mistri/src/shared/appPublicCache.js';
import {
  closePublicPageCache,
  configurePublicCachePurgeFromEnv,
  createCloudflarePurgeHook,
  createWebhookPurgeHook,
  hasSessionCookie,
  invalidatePublicTables,
  invalidatePublicTags,
  PublicPageCache,
  registerPublicCachePurgeHook,
  type CloudflarePurgeOptions,
  type WebhookPurgeOptions,
  type PublicCacheInvalidationEvent,
  type PublicCachePlan,
  type PublicCachePurgeHook,
} from '../packages/mistri/src/server/http/publicPageCache.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const BASE_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>mistri</title><script>console.log("boot")</script></head><body><main id="content"></main></body></html>';

function makeRendered(html: string, complete = true): RenderedHtmlPage {
  return {
    html,
    policy: "default-src 'self'",
    permissions: { 'permissions-policy': 'camera=(self)' },
    supportsCompression: true,
    complete,
  };
}

function makePlan(overrides: Partial<PublicCachePlan> = {}): PublicCachePlan {
  return {
    policy: { fresh: '1 minute', stale: '5 minutes', tags: ['featured'] },
    tables: ['listing'],
    tags: ['mistri:shop', 'mistri:shop:listing', 'mistri:shop:tag:featured'],
    customTags: ['featured'],
    varyLanguage: false,
    ...overrides,
  };
}

test('parsePublicCache validates Mistri durations, bounds, and tag identifiers', () => {
  assert.deepEqual(parsePublicCache('2 minutes', 'test'), { fresh: '2 minutes' });
  const parsed = parsePublicCache({ fresh: '1 minute', stale: '5 minutes', tags: ['catalog', 'home:hero'] }, 'test');
  assert.deepEqual(parsed, {
    fresh: '1 minute',
    stale: '5 minutes',
    tags: ['catalog', 'home:hero'],
  });
  assert.deepEqual(parsePublicCache(parsed, 'test'), parsed);
  assert.deepEqual(parsePublicCache({ fresh: '10 seconds', stale: '0 seconds' }, 'test'), { fresh: '10 seconds' });
  assert.throws(() => parsePublicCache('0 seconds', 'test'), /between 1 seconds/);
  assert.throws(() => parsePublicCache({ fresh: '2 days' }, 'test'), /between 1 seconds/);
  assert.throws(() => parsePublicCache({ fresh: 'soon' }, 'test'), /whole number/);
  assert.throws(() => parsePublicCache({ fresh: '10 seconds', stale: '2 weeks' }, 'test'), /between 0 seconds/);
  assert.throws(() => parsePublicCache({ fresh: '10 seconds', tags: ['Bad Tag!'] }, 'test'), /cache\.tags/);
  assert.throws(() => parsePublicCache({ fresh: '10 seconds', tags: ['dup', 'dup'] }, 'test'), /twice/);
});

test('parsePageSeo validates metadata and JSON-LD bounds', () => {
  const seo = parsePageSeo(
    {
      title: 'Oak Table',
      description: 'Hand-finished Danish oak table',
      robots: 'index, follow',
      type: 'article',
      image: '/api/file/1',
      imageAlt: 'Oak table photo',
      jsonLd: { '@context': 'https://schema.org', '@type': 'Product', name: 'Oak Table' },
    },
    'test',
  );
  assert.equal(seo.title, 'Oak Table');
  assert.equal(seo.robots, 'index, follow');
  assert.equal(seo.type, 'article');
  assert.deepEqual(seo.jsonLd, { '@context': 'https://schema.org', '@type': 'Product', name: 'Oak Table' });
  assert.throws(() => parsePageSeo({ robots: 'index; <script>' }, 'test'), /seo\.robots/);
  assert.throws(() => parsePageSeo({ image: 'javascript:alert(1)' }, 'test'), /seo\.image/);
  assert.throws(() => parsePageSeo({ type: 'video' }, 'test'), /seo\.type/);
  assert.throws(() => parsePageSeo({ jsonLd: 'not-an-object' }, 'test'), /seo\.jsonLd/);
});

test('withHead emits robots, alternates, custom meta, and escaped JSON-LD without loosening CSP', () => {
  const hostile = 'Evil </script><script>alert(1)</script> \u2028\u2029 & "quotes"';
  const html = withHead(BASE_HTML, {
    title: 'Oak Table · Foundry',
    canonical: '/foundry/item/1',
    robots: 'index, follow',
    alternates: [{ hrefLang: 'en', href: 'https://foundry.example/item/1' }],
    meta: [{ name: 'author', content: 'Foundry Curators' }],
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: hostile,
    },
  });

  assert.match(html, /<meta name="robots" content="index, follow">/);
  assert.match(html, /<link rel="alternate" hreflang="en" href="https:\/\/foundry\.example\/item\/1">/);
  assert.match(html, /<meta name="author" content="Foundry Curators">/);
  assert.match(html, /<script type="application\/ld\+json">.*<\/script>/);
  // Hostile closing tag must be unicode-escaped, never literal </script> inside JSON-LD.
  assert.equal(html.includes('</script><script>alert(1)'), false);
  assert.equal(html.includes('\\u003c/script\\u003e'), true);

  // CSP hash count must stay at 1 (only the boot inline script), never hashing application/ld+json.
  const baseCsp = shellPolicy(BASE_HTML);
  const fullCsp = shellPolicy(html);
  assert.equal(fullCsp, baseCsp);
});

test('sendHtmlPage emits CDN cache headers, strong ETag, 304 on If-None-Match, and never Vary: Cookie', () => {
  const page = makeRendered('<!doctype html><html><body>cached</body></html>');
  const capture = (headers: Record<string, string>) => {
    let status = 0;
    let outHeaders: Record<string, string> = {};
    let body: Buffer | undefined;
    const req = { method: 'GET', headers } as unknown as IncomingMessage;
    const res = {
      destroyed: false,
      writableEnded: false,
      writeHead(code: number, h: Record<string, string>) {
        status = code;
        outHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));
        return res;
      },
      end(chunk?: Buffer) {
        body = chunk;
        res.writableEnded = true;
      },
    };
    sendHtmlPage(req, res as unknown as ServerResponse, page, {
      revalidate: 60,
      staleWhileRevalidate: 300,
      tags: ['mistri:shop', 'mistri:shop:listing'],
      varyLanguage: false,
      status: 'HIT',
    });
    return { status, headers: outHeaders, body };
  };

  const first = capture({ 'accept-encoding': 'br' });
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
  assert.equal(first.headers['content-encoding'], 'br');
  assert.equal(first.headers['cache-tag'], 'mistri:shop,mistri:shop:listing');
  assert.equal(first.headers['surrogate-key'], 'mistri:shop mistri:shop:listing');
  assert.equal(first.headers['x-mistri-cache'], 'HIT');
  assert.equal(first.headers['vary'], 'Accept-Encoding');
  assert.ok(first.headers['etag']?.startsWith('"'));
  assert.ok(first.body && first.body.length > 0);

  const revalidated = capture({ 'accept-encoding': 'br', 'if-none-match': first.headers['etag']! });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.body, undefined);
});

test('a failed SSR read rejects coalesced misses and the first recovered page can be cached', async () => {
  const cache = new PublicPageCache();
  const request = { appId: 'shop', key: 'shop|/feed', plan: makePlan() };
  let attempts = 0;
  const fail = () =>
    cache.getOrRender({
      ...request,
      render: () =>
        renderHtmlPage({ built: '', source: '', workspace: '' }, { url: '/feed' } as IncomingMessage, {
          pane: async () => {
            attempts++;
            throw new PageReadUnavailable();
          },
        }),
    });
  await Promise.all([assert.rejects(fail(), PageReadUnavailable), assert.rejects(fail(), PageReadUnavailable)]);
  assert.equal(attempts, 1);
  const recovered = await cache.getOrRender({ ...request, render: async () => makeRendered('recovered') });
  assert.equal(recovered?.status, 'MISS');
  const hit = await fail();
  assert.equal(hit?.status, 'HIT');
  assert.equal(hit?.page.html, 'recovered');
  assert.equal(attempts, 1);
});

test('PublicPageCache handles HIT, stampede coalescing, SWR background refresh, incomplete bypass, and table/tag invalidation', async () => {
  let now = 1_000_000;
  const cache = new PublicPageCache({ now: () => now, maxEntries: 16 });
  const plan = makePlan();
  let renders = 0;

  // 1. Concurrent misses coalesce into one render.
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      cache.getOrRender({
        key: 'shop|/item/1',
        appId: 'shop',
        plan,
        render: async () => {
          renders++;
          await new Promise((r) => setTimeout(r, 15));
          return makeRendered(`<html>v${renders}</html>`);
        },
      }),
    ),
  );
  assert.equal(renders, 1);
  assert.ok(results.every((r) => r?.status === 'MISS' && r.page.html === '<html>v1</html>'));

  // 2. Subsequent read within fresh window is HIT without re-rendering.
  now += 30_000;
  const hit = await cache.getOrRender({
    key: 'shop|/item/1',
    appId: 'shop',
    plan,
    render: async () => {
      renders++;
      return makeRendered('<html>should-not-run</html>');
    },
  });
  assert.equal(hit?.status, 'HIT');
  assert.equal(hit?.page.html, '<html>v1</html>');
  assert.equal(renders, 1);

  // 3. Inside stale-while-revalidate window: returns STALE immediately and refreshes once in background.
  now += 40_000; // 70s elapsed (> 60s revalidate, < 360s staleUntil)
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const stale1 = await cache.getOrRender({
    key: 'shop|/item/1',
    appId: 'shop',
    plan,
    render: async () => {
      renders++;
      await refreshGate;
      return makeRendered(`<html>v${renders}</html>`);
    },
  });
  assert.equal(stale1?.status, 'STALE');
  assert.equal(stale1?.page.html, '<html>v1</html>');
  // Second request during in-flight background refresh does not spawn a duplicate refresh.
  const stale2 = await cache.getOrRender({
    key: 'shop|/item/1',
    appId: 'shop',
    plan,
    render: async () => {
      renders++;
      return makeRendered('<html>duplicate</html>');
    },
  });
  assert.equal(stale2?.status, 'STALE');
  releaseRefresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(renders, 2);

  // Next read gets the refreshed v2 as HIT.
  const refreshed = await cache.getOrRender({
    key: 'shop|/item/1',
    appId: 'shop',
    plan,
    render: async () => makeRendered('<html>unexpected</html>'),
  });
  assert.equal(refreshed?.status, 'HIT');
  assert.equal(refreshed?.page.html, '<html>v2</html>');

  // 4. Table invalidation busts only entries depending on that table.
  const sellerPlan = makePlan({
    tables: ['seller'],
    tags: ['mistri:shop', 'mistri:shop:seller'],
    customTags: [],
  });
  await cache.getOrRender({
    key: 'shop|/seller/1',
    appId: 'shop',
    plan: sellerPlan,
    render: async () => makeRendered('<html>seller-v1</html>'),
  });
  cache.invalidateTables('shop', ['listing']);

  const listingAfterWrite = await cache.getOrRender({
    key: 'shop|/item/1',
    appId: 'shop',
    plan,
    render: async () => {
      renders++;
      return makeRendered(`<html>v${renders}</html>`);
    },
  });
  assert.equal(listingAfterWrite?.status, 'MISS');
  assert.equal(listingAfterWrite?.page.html, '<html>v3</html>');

  const sellerAfterListingWrite = await cache.getOrRender({
    key: 'shop|/seller/1',
    appId: 'shop',
    plan: sellerPlan,
    render: async () => makeRendered('<html>seller-should-not-rerender</html>'),
  });
  assert.equal(sellerAfterListingWrite?.status, 'HIT');
  assert.equal(sellerAfterListingWrite?.page.html, '<html>seller-v1</html>');

  // 5. Tag invalidation busts pages declaring that tag.
  cache.invalidateTags('shop', ['featured']);
  const afterTagPurge = await cache.getOrRender({
    key: 'shop|/item/1',
    appId: 'shop',
    plan,
    render: async () => makeRendered('<html>v4</html>'),
  });
  assert.equal(afterTagPurge?.status, 'MISS');
  assert.equal(afterTagPurge?.page.html, '<html>v4</html>');

  // 6. Incomplete renders are served as BYPASS and never cached.
  const bypass = await cache.getOrRender({
    key: 'shop|/broken',
    appId: 'shop',
    plan,
    render: async () => makeRendered('<html>partial</html>', false),
  });
  assert.equal(bypass?.status, 'BYPASS');
  const retry = await cache.getOrRender({
    key: 'shop|/broken',
    appId: 'shop',
    plan,
    render: async () => makeRendered('<html>recovered</html>', true),
  });
  assert.equal(retry?.status, 'MISS');
  assert.equal(retry?.page.html, '<html>recovered</html>');
});

test('a reconnect detaches pending public renders before another request joins them', async () => {
  let reconnect!: () => void;
  const writes: string[] = [];
  const l2: CacheStore = {
    kind: 'valkey',
    async get() {
      return undefined;
    },
    async set(_key, value) {
      writes.push(JSON.parse(value).page.html);
    },
    async delete() {},
    async incr() {
      return { count: 1, ttlMs: 1000 };
    },
    subscribe(_channel, _listener, options) {
      reconnect = options!.onReconnect!;
      return () => {};
    },
    async close() {},
  };
  const cache = new PublicPageCache({ l2 });
  const request = { appId: 'shop', key: 'shop|/feed', plan: makePlan() };
  let started!: () => void;
  const rendering = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: (page: RenderedHtmlPage) => void;
  const first = cache.getOrRender({
    ...request,
    render: () =>
      new Promise<RenderedHtmlPage>((resolve) => {
        finish = resolve;
        started();
      }),
  });
  await rendering;
  reconnect();
  const next = cache.getOrRender({ ...request, render: async () => makeRendered('new') });
  finish(makeRendered('old'));
  assert.equal((await next)?.page.html, 'new');
  assert.equal((await first)?.status, 'BYPASS');
  assert.equal(cache.peekL1(request.key, request.appId)?.page.html, 'new');
  assert.deepEqual(writes, ['new']);
  cache.close();
});

test('a delayed background refresh cannot overwrite a fresh miss after expiry or repopulate a closed cache', async () => {
  for (const close of [false, true]) {
    let now = 0;
    const cache = new PublicPageCache({ now: () => now });
    const request = { appId: 'shop', key: 'shop|/feed', plan: makePlan() };
    await cache.getOrRender({ ...request, render: async () => makeRendered('first') });
    now = 61_000;
    let finish!: (page: RenderedHtmlPage) => void;
    const stale = await cache.getOrRender({
      ...request,
      render: () =>
        new Promise<RenderedHtmlPage>((resolve) => {
          finish = resolve;
        }),
    });
    assert.equal(stale?.status, 'STALE');
    if (close) cache.close();
    else {
      now = 361_000;
      const fresh = await cache.getOrRender({ ...request, render: async () => makeRendered('new') });
      assert.equal(fresh?.status, 'MISS');
    }
    finish(makeRendered('old'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(cache.peekL1(request.key, request.appId)?.page.html, close ? undefined : 'new');
    cache.close();
  }
});

test('closing a public cache prevents pending cold renders from refilling it', async () => {
  const cache = new PublicPageCache();
  const request = { appId: 'shop', key: 'shop|/feed', plan: makePlan() };
  const pending = cache.getOrRender({ ...request, render: async () => makeRendered('closed') });
  cache.close();
  assert.equal((await pending)?.status, 'BYPASS');
  assert.equal(cache.size, 0);
});

test('PublicPageCache shares entries across instances via Valkey L2 and propagates Pub/Sub invalidation', async () => {
  const kv = new Map<string, string>();
  const subs = new Map<string, Set<(msg: string) => void>>();
  const makeValkey = (): CacheStore => ({
    kind: 'valkey',
    async get(k) {
      return kv.get(k);
    },
    async set(k, v) {
      kv.set(k, v);
    },
    async delete(k) {
      kv.delete(k);
    },
    async incr() {
      return { count: 1, ttlMs: 1000 };
    },
    async publish(channel, message) {
      for (const listener of subs.get(channel) ?? []) listener(message);
    },
    subscribe(channel, listener) {
      let set = subs.get(channel);
      if (!set) subs.set(channel, (set = new Set()));
      set.add(listener);
      return () => set.delete(listener);
    },
    async close() {},
  });

  const nodeA = new PublicPageCache({ l2: makeValkey() });
  const nodeB = new PublicPageCache({ l2: makeValkey() });
  const plan = makePlan();

  const fromA = await nodeA.getOrRender({
    key: 'shop|/listing/1',
    appId: 'shop',
    plan,
    render: async () => makeRendered('<html>from-A</html>'),
  });
  assert.equal(fromA?.status, 'MISS');
  await new Promise((r) => setTimeout(r, 10));

  // Node B warms directly from Valkey L2 without re-rendering.
  let bRendered = false;
  const fromB = await nodeB.getOrRender({
    key: 'shop|/listing/1',
    appId: 'shop',
    plan,
    render: async () => {
      bRendered = true;
      return makeRendered('<html>from-B</html>');
    },
  });
  assert.equal(bRendered, false);
  assert.equal(fromB?.status, 'HIT');
  assert.equal(fromB?.page.html, '<html>from-A</html>');

  // Node A invalidates `listing` -> Pub/Sub immediately invalidates Node B's L1 entry.
  nodeA.invalidateTables('shop', ['listing']);
  await new Promise((r) => setTimeout(r, 10));
  const afterInvalidation = await nodeB.getOrRender({
    key: 'shop|/listing/1',
    appId: 'shop',
    plan,
    render: async () => {
      bRendered = true;
      return makeRendered('<html>fresh-B</html>');
    },
  });
  assert.equal(bRendered, true);
  assert.equal(afterInvalidation?.status, 'MISS');
  assert.equal(afterInvalidation?.page.html, '<html>fresh-B</html>');

  nodeA.close();
  nodeB.close();
});

test('hasSessionCookie detects Better Auth and mistri session cookies while ignoring benign cookies', () => {
  assert.equal(hasSessionCookie(undefined), false);
  assert.equal(hasSessionCookie('theme=dark; locale=en'), false);
  assert.equal(hasSessionCookie('mistri-foundry.session_token=abc.123'), true);
  assert.equal(hasSessionCookie('theme=dark; __Secure-mistri-foundry.session_token=abc.123'), true);
  assert.equal(hasSessionCookie('better-auth.session_token=xyz'), true);
});

test('HTTP integration: auth.public.cache serves cached public HTML, bypasses signed-in users, and invalidates on write', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-pubcache-'));
  const file = join(directory, 'shop.db');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO item (id, name, status) VALUES (1, 'Brass Lamp', 'live');
  `);
  db.close();

  const owner = 'pubcache-shop';
  clearJournal(owner);
  const registry = new Registry();
  registry.add({ id: owner, name: 'Shop', url: file, source: 'config', writable: true });

  const definition = parseAppConfig(
    {
      id: 'shop',
      name: 'Shop',
      connection: owner,
      resources: {
        item: { access: 'write', recordLabel: '{name}' },
      },
      views: {
        items: { kind: 'list', from: 'item', label: 'Items', show: ['name', 'status'] },
      },
      nav: ['items'],
      home: 'items',
      auth: {
        providers: ['email'],
        roles: {
          admin: { read: true, write: true },
        },
        public: {
          read: ['item'],
          cache: { fresh: '1 minute', stale: '5 minutes', tags: ['catalog'] },
        },
      },
    },
    'shop',
  );

  let activeRole: string | null = null;
  const pages = [] as never[];
  const host: AppHost = {
    app: { path: 'shop-fixture.ts', app: definition, pages, sources: {} },
    pages,
    auth: {
      spec: definition.auth!,
      store: 'not-used',
      handler: async () => {},
      session: async () => (activeRole ? { id: 'admin-1', who: 'admin@shop.test', role: activeRole } : null),
      close: async () => {},
    },
  };

  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  bound.port = port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. First anonymous GET -> MISS with public CDN headers & ETag.
    const r1 = await fetch(`${baseUrl}/items/1`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-mistri-cache'), 'MISS');
    assert.equal(r1.headers.get('cache-control'), 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    assert.match(r1.headers.get('cache-tag') ?? '', /mistri:shop/);
    assert.match(r1.headers.get('cache-tag') ?? '', /mistri:shop:item/);
    assert.match(r1.headers.get('cache-tag') ?? '', /mistri:shop:tag:catalog/);
    assert.equal((r1.headers.get('vary') ?? '').includes('Cookie'), false);
    const etag1 = r1.headers.get('etag');
    assert.ok(etag1);
    const html1 = await r1.text();
    assert.match(html1, /Brass Lamp/);

    // 2. Second anonymous GET -> HIT with same ETag.
    const r2 = await fetch(`${baseUrl}/items/1`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-mistri-cache'), 'HIT');
    for (const header of ['cache-control', 'cache-tag', 'surrogate-key', 'vary']) {
      assert.equal(r2.headers.get(header), r1.headers.get(header), header);
    }
    assert.equal(r2.headers.get('etag'), etag1);

    // 3. Conditional GET with If-None-Match -> 304 Not Modified.
    const r3 = await fetch(`${baseUrl}/items/1`, { headers: { 'if-none-match': etag1! } });
    assert.equal(r3.status, 304);

    // 4. Signed-in user bypasses public cache completely and gets private, no-store.
    activeRole = 'admin';
    const rSigned = await fetch(`${baseUrl}/items/1`, {
      headers: { cookie: 'mistri-shop.session_token=signed-in-token' },
    });
    assert.equal(rSigned.status, 200);
    assert.equal(rSigned.headers.get('x-mistri-cache'), null);
    assert.equal(rSigned.headers.get('cache-control'), 'private, no-store');

    // 5. Admin mutates the record -> automatically invalidates cached public HTML for `item`.
    const updateRes = await fetch(`${baseUrl}/api/update?app=shop`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl,
        cookie: 'mistri-shop.session_token=signed-in-token',
      },
      body: JSON.stringify({ table: 'item', key: { id: 1 }, values: { name: 'Copper Lamp' } }),
    });
    assert.equal(updateRes.status, 200);

    // 6. Next anonymous GET -> MISS and immediately reflects "Copper Lamp" (zero stale data!).
    activeRole = null;
    const r4 = await fetch(`${baseUrl}/items/1`);
    assert.equal(r4.status, 200);
    assert.equal(r4.headers.get('x-mistri-cache'), 'MISS');
    const html4 = await r4.text();
    assert.match(html4, /Copper Lamp/);
    assert.notEqual(r4.headers.get('etag'), etag1);
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await registry.closeAll();
    clearJournal(owner);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('edge purge hooks receive exact Cache-Tag lists on table, tag, and app invalidations without blocking writes', async () => {
  const events: PublicCacheInvalidationEvent[] = [];
  const cache = new PublicPageCache({
    onInvalidate: (event) => {
      events.push(event);
    },
  });
  const unsubThrowing = cache.addPurgeHook(() => {
    throw new Error('simulated CDN failure');
  });

  cache.invalidateTables('foundry', ['listing', 'listing', 'seller']);
  cache.invalidateTags('foundry', ['featured', 'featured']);
  cache.invalidateApp('foundry');

  assert.equal(events.length, 3);
  assert.deepEqual(events[0], {
    appId: 'foundry',
    reason: 'tables',
    tables: ['listing', 'seller'],
    tags: ['mistri:foundry:listing', 'mistri:foundry:seller'],
  });
  assert.deepEqual(events[1], {
    appId: 'foundry',
    reason: 'tags',
    customTags: ['featured'],
    tags: ['mistri:foundry:tag:featured'],
  });
  assert.deepEqual(events[2], {
    appId: 'foundry',
    reason: 'app',
    tags: ['mistri:foundry'],
  });

  unsubThrowing();
  cache.close();
});

test('createCloudflarePurgeHook chunks tags into batches of 30 and isolates HTTP errors', async () => {
  const calls: Array<{ url: string; auth: string | null; tags: string[] }> = [];
  const errors: Array<{ message: string; count: number }> = [];
  let attempt = 0;

  const options: CloudflarePurgeOptions = {
    zoneId: 'zone_123',
    apiToken: 'cf_secret_token',
    endpoint: 'https://cf.example/client/v4/',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { tags: string[] };
      calls.push({ url: String(input), auth: headers.get('authorization'), tags: parsed.tags });
      return new Response(JSON.stringify({ success: attempt !== 2 }), { status: attempt === 2 ? 502 : 200 });
    }) as typeof globalThis.fetch,
    onError: (err, tags) => {
      errors.push({ message: (err as Error).message, count: tags.length });
    },
  };
  const hook: PublicCachePurgeHook = createCloudflarePurgeHook(options);

  const manyTables = Array.from({ length: 35 }, (_, i) => `t${i}`);
  const registry = new Registry();
  const unregister = registerPublicCachePurgeHook(registry, hook);
  try {
    const tags = manyTables.map((t) => `mistri:shop:${t}`);
    await hook({ appId: 'shop', reason: 'tables', tables: manyTables, tags });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.url, 'https://cf.example/client/v4/zones/zone_123/purge_cache');
    assert.equal(calls[0]!.auth, 'Bearer cf_secret_token');
    assert.equal(calls[0]!.tags.length, 30);
    assert.equal(calls[1]!.tags.length, 5);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, /HTTP 502/);
    assert.equal(errors[0]!.count, 5);

    invalidatePublicTags(registry, 'shop', ['featured']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2]!.tags, ['mistri:shop:tag:featured']);
  } finally {
    unregister();
    closePublicPageCache(registry);
    await registry.closeAll();
  }
});

test('createWebhookPurgeHook delivers signed batches over core egress to loopback server and rejects insecure remote URLs', async () => {
  assert.throws(() => createWebhookPurgeHook({ url: '' }), /non-empty url/);
  assert.throws(() => createWebhookPurgeHook({ url: 'http://cdn.example/purge' }), /requires an https:\/\/ URL/);

  const received: Array<{ headers: IncomingMessage['headers']; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/purge`;

  const secret = 'purge_hmac_signing_secret_32_bytes!!';
  const errors: unknown[] = [];
  const opts: WebhookPurgeOptions = {
    url,
    token: 'fastly-api-key-value',
    authHeader: 'Fastly-Key',
    signingSecret: secret,
    batchSize: 2,
    onError: (err) => errors.push(err),
  };
  const hook = createWebhookPurgeHook(opts);

  try {
    await hook({
      appId: 'foundry',
      reason: 'tables',
      tables: ['listing', 'seller', 'review'],
      tags: ['mistri:foundry:listing', 'mistri:foundry:seller', 'mistri:foundry:review'],
    });
    assert.deepEqual(errors, []);
    assert.equal(received.length, 2);
    assert.equal(received[0]!.headers['fastly-key'], 'fastly-api-key-value');
    const firstPayload = JSON.parse(received[0]!.body) as { appId: string; reason: string; tags: string[]; timestamp: string };
    assert.equal(firstPayload.appId, 'foundry');
    assert.equal(firstPayload.reason, 'tables');
    assert.deepEqual(firstPayload.tags, ['mistri:foundry:listing', 'mistri:foundry:seller']);
    const ts = String(received[0]!.headers['x-mistri-timestamp'] ?? '');
    assert.equal(ts, firstPayload.timestamp);
    const expectedSig = `sha256=${createHmac('sha256', secret).update(`${ts}.${received[0]!.body}`).digest('hex')}`;
    assert.equal(received[0]!.headers['x-mistri-signature'], expectedSig);
    const secondPayload = JSON.parse(received[1]!.body) as { tags: string[] };
    assert.deepEqual(secondPayload.tags, ['mistri:foundry:review']);
  } finally {
    server.close();
  }
});

test('configurePublicCachePurgeFromEnv fails fast on partial Cloudflare env and wires loopback webhook', async () => {
  const registry = new Registry();
  try {
    assert.throws(
      () => configurePublicCachePurgeFromEnv(registry, { MISTRI_CLOUDFLARE_ZONE_ID: 'z1' }),
      /CDN purge configuration is incomplete/,
    );
    assert.throws(
      () => configurePublicCachePurgeFromEnv(registry, { MISTRI_CLOUDFLARE_API_TOKEN: 't1' }),
      /CDN purge configuration is incomplete/,
    );
    assert.throws(
      () => configurePublicCachePurgeFromEnv(registry, { MISTRI_CDN_PURGE_URL: 'http://cdn.example/purge' }),
      /requires an https:\/\/ URL/,
    );

    const hits: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        hits.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(204).end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const stop = configurePublicCachePurgeFromEnv(registry, {
      MISTRI_CDN_PURGE_URL: `http://127.0.0.1:${port}/hook`,
      MISTRI_CDN_PURGE_TOKEN: 'tok-123',
    });
    try {
      invalidatePublicTables(registry, 'foundry', ['listing']);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(hits.length, 1);
      assert.deepEqual((JSON.parse(hits[0]!) as { tags: string[] }).tags, ['mistri:foundry:listing']);
    } finally {
      stop();
      server.close();
    }
  } finally {
    closePublicPageCache(registry);
    await registry.closeAll();
  }
});

test('PublicPageCache coalesces concurrent L2 reads, enforces maxBytes LRU, and supports peekL1 + routeMeta', async () => {
  let now = 2_000_000;
  let l2Gets = 0;
  let l2Mgets = 0;
  const backing = new Map<string, string>();
  const l2: CacheStore = {
    kind: 'valkey',
    async get(k) {
      l2Gets++;
      await new Promise((r) => setTimeout(r, 10));
      return backing.get(k);
    },
    async set(k, v) {
      backing.set(k, v);
    },
    async delete(k) {
      backing.delete(k);
    },
    async mget(ks) {
      l2Mgets++;
      await new Promise((r) => setTimeout(r, 10));
      return ks.map((k) => backing.get(k));
    },
    async incr(k, ttlMs, by = 1) {
      const count = Number(backing.get(k) ?? '0') + by;
      backing.set(k, String(count));
      return { count, ttlMs };
    },
    async close() {},
  };

  const cache = new PublicPageCache({
    now: () => now,
    maxEntries: 64,
    maxBytes: 1200,
    l2,
  });
  const plan = makePlan();
  let renders = 0;

  // 1. 10 concurrent callers on a cold cache perform only 1 L2 MGET and 1 render (no K-way Valkey stampede).
  const firstWave = await Promise.all(
    Array.from({ length: 10 }, () =>
      cache.getOrRender({
        key: 'shop|/a',
        appId: 'shop',
        plan,
        render: async () => {
          renders++;
          await new Promise((r) => setTimeout(r, 15));
          return makeRendered('<html>' + 'a'.repeat(700) + '</html>');
        },
      }),
    ),
  );
  assert.equal(renders, 1);
  assert.equal(l2Gets, 0);
  assert.equal(l2Mgets, 1);
  assert.ok(firstWave.every((r) => r?.status === 'MISS'));

  // 2. routeMeta + peekL1 serves synchronous zero-DB HIT and drops cleanly after table invalidation.
  const hitOptions = {
    revalidate: 60,
    staleWhileRevalidate: 300,
    tags: plan.tags,
    varyLanguage: plan.varyLanguage,
    status: 'HIT' as const,
  };
  cache.rememberRouteMeta('shop|/a', { viewKey: 'home', staticHtml: true, hitOptions });
  assert.equal(cache.getRouteMeta('shop|/a')?.hitOptions, hitOptions);
  assert.equal(cache.getRouteMeta('shop|/a')?.viewKey, 'home');
  const peeked = cache.peekL1('shop|/a', 'shop');
  assert.equal(peeked?.status, 'HIT');
  assert.ok(peeked?.page.html.includes('aaaa'));

  cache.invalidateTables('shop', ['listing']);
  assert.equal(cache.peekL1('shop|/a', 'shop'), undefined);

  // 3. maxBytes LRU cap evicts oldest entries when byte budget is exceeded.
  await cache.getOrRender({
    key: 'shop|/b1',
    appId: 'shop',
    plan,
    render: async () => makeRendered('<html>' + 'b'.repeat(700) + '</html>'),
  });
  await cache.getOrRender({
    key: 'shop|/b2',
    appId: 'shop',
    plan,
    render: async () => makeRendered('<html>' + 'c'.repeat(700) + '</html>'),
  });
  assert.equal(cache.size, 1, `expected maxBytes cap to evict old entries, got size=${cache.size}`);
});

test('sendHtmlPage compresses large HTML pages (>= 4 KiB) asynchronously and deduplicates concurrent compression', async () => {
  const bigHtml = `<!doctype html><html><body>${'<p>hello foundry market</p>'.repeat(400)}</body></html>`;
  const page = makeRendered(bigHtml);
  const runOne = (headers: Record<string, string>) =>
    new Promise<{ status: number; headers: Record<string, string>; body?: Buffer }>((resolve) => {
      let status = 0;
      let outHeaders: Record<string, string> = {};
      const req = { method: 'GET', headers } as unknown as IncomingMessage;
      const res = {
        destroyed: false,
        writableEnded: false,
        writeHead(code: number, h: Record<string, string>) {
          status = code;
          outHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));
          return res;
        },
        end(chunk?: Buffer) {
          res.writableEnded = true;
          resolve({ status, headers: outHeaders, body: chunk });
        },
      };
      void sendHtmlPage(req, res as unknown as ServerResponse, page, {
        revalidate: 60,
        staleWhileRevalidate: 300,
        tags: ['mistri:shop'],
        varyLanguage: false,
        status: 'HIT',
      });
    });

  const [r1, r2] = await Promise.all([runOne({ 'accept-encoding': 'br' }), runOne({ 'accept-encoding': 'br' })]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.headers['content-encoding'], 'br');
  assert.equal(r1.headers['etag'], r2.headers['etag']);
  assert.ok(r1.body && r1.body.length > 0 && r1.body.length < Buffer.byteLength(bigHtml));
  assert.deepEqual(r1.body, r2.body);
});
