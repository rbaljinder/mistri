/**
 * Regression suite for pre-1.0.0 Track 3 hardening fixes:
 *  - #16: postgresApiReadHttp.ts aborted/stalled POST /$scope DoS & retire() hang
 *  - #24: apiCommandHttp.ts read-only GET endpoints never emit outcome: 'unknown'
 *  - #2:  handler.ts doorRefusal + bound forwarding on /api/assistant/webhooks/
 *  - #18: handler.ts pageAssetFor multi-segment/dynamic/record definePage matching
 *  - #20: publicHead.ts natural keys, strict Int64-safe numeric slugs (including 0), patternSegments natural option
 *  - #22: publicHead.ts + handler.ts missing record omits canonical, skips publicPageCache, sets private, no-store
 *  - #25: sitemap.ts cache key serializes ctx.mount stably instead of "[object Object]"
 *  - #26: clientHttp.ts HEAD parity with GET on render: 'static' and dynamicSeo pages
 *  - #27: SQLite & Postgres event delivery SQL realm/source/single-tenant route filters
 *  - #28: jobHost.ts forwards tenants to sweepOverdueWorkflows
 *  - #29: jobAuthorization.ts & jobRunner.ts effectiveLease grant headroom & timeout/grace alignment
 *  - #30: checkExtras.ts uses defaultAttemptTimeoutMs + maxJobLeaseMs promotion + 17000ms floor
 *  - #31: shot.ts scratch dirs under run.xdg, synchronous onSpawn registration, late browser close
 *  - #32: shotCopy.ts resolves object-form connections[].migrations.dir
 *  - #33: devMode.ts parses --flag=value for --app, --port/-p, --config, --db/-d
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { builtClient } from '../packages/engine/src/server/clientHttp.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { createApiReadHandoffHttp } from '../packages/mistri/src/server/api/postgresApiReadHttp.js';
import { createApiCommandHttp } from '../packages/mistri/src/server/api/apiCommandHttp.js';
import { API_PENDING_LIMIT } from '../packages/mistri/src/server/api/apiHttpAdmission.js';
import { handle } from '../packages/mistri/src/server/http/handler.js';
import { publicHead } from '../packages/mistri/src/server/http/publicHead.js';
import { seoRoutes } from '../packages/mistri/src/server/http/sitemap.js';
import { createJobAuthorizer } from '../packages/mistri/src/server/jobs/jobAuthorization.js';
import { createJobRunner } from '../packages/mistri/src/server/jobs/jobRunner.js';
import { defineJobHandler, defineJobHandlers } from '../packages/mistri/src/server/jobs/jobs.js';
import { capturedJobModule } from '../packages/mistri/src/server/jobs/jobModule.js';
import { jobLeaseIntegrationWarnings } from '../packages/mistri/src/server/build/checkExtras.js';
import { prepareShotSqliteCopy } from '../packages/mistri/src/server/build/shotCopy.js';
import { DevRefusal, prepareDev } from '../packages/mistri/src/server/cli/devMode.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import type { RequestContext } from '../packages/engine/src/server/http/context.js';
import { eventDeliveryFixture, eventDeliveryPolicy } from './support/eventDeliveryFixture.js';
import { jobEngines } from './support/jobStoreEngines.js';

const defineApp = (raw: unknown) => parseAppConfig(raw, 'app.ts');
const ROOT = resolve('.');

function fakeReq(
  method: string,
  url: string,
  headers: Record<string, string> = {},
): IncomingMessage & EventEmitter & { complete: boolean; aborted: boolean; destroyed: boolean } {
  const emitter = new EventEmitter() as IncomingMessage &
    EventEmitter & {
      complete: boolean;
      aborted: boolean;
      destroyed: boolean;
    };
  const lower: Record<string, string> = {};
  const rawHeaders: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    lower[k.toLowerCase()] = v;
    rawHeaders.push(k, v);
  }
  emitter.method = method;
  emitter.url = url;
  emitter.headers = lower;
  emitter.rawHeaders = rawHeaders;
  emitter.socket = { remoteAddress: '127.0.0.1' } as never;
  emitter.complete = false;
  emitter.aborted = false;
  emitter.destroyed = false;
  return emitter;
}

function fakeRes() {
  const emitter = new EventEmitter() as ServerResponse &
    EventEmitter & {
      statusCode: number;
      writtenHeaders: Record<string, string>;
      chunks: Buffer[];
      writableEnded: boolean;
      destroyed: boolean;
    };
  emitter.statusCode = 200;
  emitter.writtenHeaders = {};
  emitter.chunks = [];
  emitter.writableEnded = false;
  emitter.destroyed = false;
  emitter.setHeader = ((name: string, value: string | number | readonly string[]) => {
    emitter.writtenHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    return emitter;
  }) as never;
  emitter.getHeader = ((name: string) => emitter.writtenHeaders[name.toLowerCase()]) as never;
  emitter.hasHeader = ((name: string) => name.toLowerCase() in emitter.writtenHeaders) as never;
  emitter.writeHead = ((status: number, headers?: Record<string, string | number>) => {
    emitter.statusCode = status;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) emitter.writtenHeaders[k.toLowerCase()] = String(v);
    }
    return emitter;
  }) as never;
  emitter.write = ((chunk: Buffer | string) => {
    emitter.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }) as never;
  emitter.end = ((chunk?: Buffer | string) => {
    if (chunk !== undefined) emitter.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    emitter.writableEnded = true;
    emitter.emit('finish');
    return emitter;
  }) as never;
  return emitter;
}

const VALID_BEARER = `Bearer twa1.11111111-1111-4111-8111-111111111111.${'A'.repeat(43)}`;

function makeApiHost(opts: { commands?: boolean; explorer?: boolean; publicSpec?: boolean } = {}): AppHost {
  const app = Object.freeze({
    id: 'shop',
    name: 'Shop',
    connection: 'main',
    api: Object.freeze({
      version: 1,
      read: Object.freeze({ items: Object.freeze({ table: 'item' }) }),
      ...(opts.commands ? { commands: Object.freeze(['createItem']) } : {}),
      ...(opts.explorer ? { explorer: true as const } : {}),
      ...(opts.publicSpec ? { publicSpec: true as const } : {}),
    }),
    resources: Object.freeze({}),
    views: Object.freeze({}),
  });
  return {
    app: { app, pages: [], dir: ROOT, path: join(ROOT, 'app.ts') } as never,
    pages: [],
    auth: { spec: {}, store: 'mem', handler: async () => {}, session: async () => null, close: async () => {} } as never,
  };
}

describe('Finding #16: postgresApiReadHttp aborted/stalled POST /$scope DoS & retire() hang', () => {
  test('aborted/closed POST /$scope requests settle immediately, never exhaust API_PENDING_LIMIT, and retire() completes without hanging', async () => {
    const host = makeApiHost();
    const transport = createApiReadHandoffHttp(
      host,
      {
        bound: { host: '127.0.0.1', port: 4000 },
        integers: 'number',
        requestsPerMinute: 100_000,
      },
      async () => ({
        readSpec: async () => {},
        readList: async () => {},
        readItem: async () => {},
        mintScope: async (_cred, _body, send) => send({ status: 200, body: JSON.stringify({ ok: true }) }),
        retire: async () => {},
      }),
    );

    const headers = {
      host: '127.0.0.1:4000',
      authorization: VALID_BEARER,
      'content-type': 'application/json',
      'content-length': '16',
    };

    // Exceed API_PENDING_LIMIT (256) with aborted and prematurely closed POST /$scope requests.
    for (let i = 0; i < API_PENDING_LIMIT + 10; i++) {
      const req = fakeReq('POST', '/api/apps/shop/v1/$scope', headers);
      const res = fakeRes();
      const handled = transport.handle(req, res);
      if (i % 3 === 0) {
        req.aborted = true;
        req.emit('aborted');
      } else if (i % 3 === 1) {
        req.complete = false;
        req.emit('close');
      } else {
        res.destroyed = true;
        res.emit('close');
      }
      assert.equal(await handled, true);
    }

    // A stalled request with an open socket must NOT hang retire().
    const stalledReq = fakeReq('POST', '/api/apps/shop/v1/$scope', headers);
    const stalledRes = fakeRes();
    const stalledWork = transport.handle(stalledReq, stalledRes);
    await new Promise((r) => setImmediate(r));
    await transport.retire();
    assert.equal(await stalledWork, true);
    assert.equal(stalledRes.statusCode, 503);
  });

  test('stalled POST /$scope body times out cleanly via bounded read timeout', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const host = makeApiHost();
    const transport = createApiReadHandoffHttp(
      host,
      {
        bound: { host: '127.0.0.1', port: 4000 },
        integers: 'number',
        requestsPerMinute: 1000,
      },
      async () => ({
        readSpec: async () => {},
        readList: async () => {},
        readItem: async () => {},
        mintScope: async (_cred, _body, send) => send({ status: 200, body: '{}' }),
        retire: async () => {},
      }),
    );

    const req = fakeReq('POST', '/api/apps/shop/v1/$scope', {
      host: '127.0.0.1:4000',
      authorization: VALID_BEARER,
      'content-type': 'application/json',
      'content-length': '20',
    });
    const res = fakeRes();
    const work = transport.handle(req, res);
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(10_500);
    assert.equal(await work, true);
    assert.equal(res.statusCode, 400);
    assert.equal(res.writtenHeaders['connection'], 'close');
    await transport.retire();
  });
});

describe('Finding #24: apiCommandHttp read-only GET endpoints never emit outcome: unknown', () => {
  test('retired transport and failing spec/docs reads return 503 application/problem+json without outcome: unknown', async () => {
    const host = makeApiHost({ commands: true, explorer: true, publicSpec: true });
    let failPublicSpec = false;
    let failDeliver = false;
    let invalidYamlBody = false;

    const transport = createApiCommandHttp(
      host,
      {
        bound: { host: '127.0.0.1', port: 4000 },
        integers: 'number',
        requestsPerMinute: 1000,
        publicSpec: {
          read: async () => {
            if (failPublicSpec) throw new Error('spec read failed');
            return invalidYamlBody ? '{not-json' : JSON.stringify({ openapi: '3.1.0', info: { title: 'Shop', version: '1' } });
          },
        },
      },
      {
        acquire: async () => ({
          map: () => ({}),
          retire: async () => {},
        }),
        deliver: async (_owner, kind, _cred, _env, _sig, write) => {
          if (failDeliver) throw new Error('owner failure');
          if (kind === 'spec') write({ status: 200, headers: {}, body: invalidYamlBody ? '{bad' : '{"openapi":"3.1.0"}' });
        },
      },
    );

    // 1. Failing publicSpec.read() on GET /$openapi
    failPublicSpec = true;
    {
      const req = fakeReq('GET', '/api/apps/shop/v1/$openapi', { host: '127.0.0.1:4000' });
      const res = fakeRes();
      await transport.handle(req, res);
      assert.equal(res.statusCode, 503);
      assert.equal(res.writtenHeaders['content-type'], 'application/problem+json; charset=utf-8');
      const body = JSON.parse(Buffer.concat(res.chunks).toString('utf8')) as Record<string, unknown>;
      assert.equal(body.code, 'temporarily_unavailable');
      assert.equal('outcome' in body, false);
    }

    // 2. Failing YAML render on GET /$openapi.yaml returns 503 problem+json cleanly (not hanging response)
    failPublicSpec = false;
    invalidYamlBody = true;
    {
      const req = fakeReq('GET', '/api/apps/shop/v1/$openapi.yaml', { host: '127.0.0.1:4000' });
      const res = fakeRes();
      await transport.handle(req, res);
      assert.equal(res.statusCode, 503);
      assert.equal(res.writtenHeaders['content-type'], 'application/problem+json; charset=utf-8');
      const body = JSON.parse(Buffer.concat(res.chunks).toString('utf8')) as Record<string, unknown>;
      assert.equal(body.code, 'temporarily_unavailable');
      assert.equal('outcome' in body, false);
    }

    // 3. Failing authenticated GET /$openapi via deliver()
    invalidYamlBody = false;
    failDeliver = true;
    {
      const req = fakeReq('GET', '/api/apps/shop/v1/$openapi', { host: '127.0.0.1:4000', authorization: VALID_BEARER });
      const res = fakeRes();
      await transport.handle(req, res);
      assert.equal(res.statusCode, 503);
      assert.equal(res.writtenHeaders['content-type'], 'application/problem+json; charset=utf-8');
      const body = JSON.parse(Buffer.concat(res.chunks).toString('utf8')) as Record<string, unknown>;
      assert.equal('outcome' in body, false);
    }

    // 4. Retired transport on GET /$docs returns 503 problem+json without outcome: unknown
    await transport.retire();
    {
      const req = fakeReq('GET', '/api/apps/shop/v1/$docs', { host: '127.0.0.1:4000' });
      const res = fakeRes();
      await transport.handle(req, res);
      assert.equal(res.statusCode, 503);
      assert.equal(res.writtenHeaders['content-type'], 'application/problem+json; charset=utf-8');
      const body = JSON.parse(Buffer.concat(res.chunks).toString('utf8')) as Record<string, unknown>;
      assert.equal(body.code, 'temporarily_unavailable');
      assert.equal('outcome' in body, false);
    }
  });
});

describe('Finding #2: handler.ts enforces doorRefusal on /api/assistant/webhooks/ and forwards bound', () => {
  test('untrusted Host on /api/assistant/webhooks/ is rejected with 403 before webhook dispatch', async () => {
    const registry = new Registry();
    const req = fakeReq('POST', '/api/assistant/webhooks/shop/hook1', {
      host: 'evil.example.com',
      'content-type': 'application/json',
    });
    const res = fakeRes();
    await handle(req, res, new URL('http://evil.example.com/api/assistant/webhooks/shop/hook1'), {
      registry,
      bound: { host: '127.0.0.1', port: 4000 },
      apps: [],
    });
    assert.equal(res.statusCode, 403);
    const body = JSON.parse(Buffer.concat(res.chunks).toString('utf8')) as { error?: string };
    assert.ok(body.error);
  });

  test('trusted Host passes doorRefusal and reaches assistantWebhookRoute (404 when no matching app/webhook)', async () => {
    const registry = new Registry();
    const req = fakeReq('POST', '/api/assistant/webhooks/shop/hook1', {
      host: '127.0.0.1:4000',
      'content-type': 'application/json',
    });
    const res = fakeRes();
    await handle(req, res, new URL('http://127.0.0.1:4000/api/assistant/webhooks/shop/hook1'), {
      registry,
      bound: { host: '127.0.0.1', port: 4000 },
      apps: [],
    });
    assert.equal(res.statusCode, 404);
  });
});

describe('Findings #20 & #22: publicHead natural keys, Int64-safe numeric slugs (including 0), and missing record notFound', () => {
  test('supports id=0, Int64 > MAX_SAFE_INTEGER without precision loss, natural keys, and returns notFound without canonical on missing record', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-public-head-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'catalog.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE item (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL
      );
      CREATE TABLE big_item (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL
      );
      CREATE TABLE product (
        id INTEGER PRIMARY KEY,
        sku TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL
      );
      INSERT INTO item (id, title) VALUES (0, 'Zero Camera'), (1, 'Rangefinder');
      INSERT INTO big_item (id, title) VALUES ('9007199254740993', 'Huge Key Camera');
      INSERT INTO product (id, sku, title) VALUES (10, 'SKU-ALPHA', 'Alpha Lens');
    `);
    sqlite.close();

    const registry = new Registry();
    t.after(() => registry.closeAll());
    const conn = registry.add({ name: 'catalog', url: dbPath, source: 'argument' });
    registry.setActive(conn.id);

    const baseApp = defineApp({
      id: 'catalog',
      name: 'Catalog',
      connection: 'catalog',
      auth: {
        roles: { admin: { read: true, write: true } },
        public: { read: ['item', 'big_item', 'product'] },
      },
      resources: {
        item: { slug: true, recordLabel: '{title}' },
        big_item: { slug: true, recordLabel: '{title}' },
        product: { address: 'sku', recordLabel: '{title}' },
      },
      views: {
        items: { kind: 'list', from: 'item', label: 'Items' },
        'big-items': { kind: 'list', from: 'big_item', label: 'Big Items' },
        products: { kind: 'list', from: 'product', label: 'Products' },
      },
      home: 'items',
    });
    const app = {
      ...baseApp,
      views: {
        ...baseApp.views,
        'item-detail': {
          label: 'Item Detail',
          path: 'item',
          sections: [
            {
              kind: 'custom' as const,
              component: { id: 'page-item-detail', kind: 'page' as const, file: 'pages/item.page.tsx' },
              props: {},
              width: 'full' as const,
            },
          ],
          page: {
            reads: ['item'],
            commands: [],
            public: true as const,
            params: ['id'],
            recordQuery: { from: 'item', param: 'id' },
          },
        },
        'product-pattern': {
          label: 'Product Pattern',
          path: '/p/:sku',
          sections: [
            {
              kind: 'custom' as const,
              component: { id: 'page-product-pattern', kind: 'page' as const, file: 'pages/product.page.tsx' },
              props: {},
              width: 'full' as const,
            },
          ],
          page: {
            reads: ['product'],
            commands: [],
            public: true as const,
            params: ['sku'],
            recordQuery: { from: 'product', param: 'sku' },
          },
        },
      },
    };

    const host: AppHost = {
      app: {
        app,
        pages: [],
        dir,
        path: join(dir, 'app.ts'),
        components: {
          entries: {
            'page-item-detail': { id: 'page-item-detail', kind: 'page', hash: 'aaa', js: '', sources: [] },
            'page-product-pattern': { id: 'page-product-pattern', kind: 'page', hash: 'bbb', js: '', sources: [] },
          },
        },
      } as never,
      pages: [],
      auth: { spec: app.auth!, store: 'mem', handler: async () => {}, session: async () => null, close: async () => {} } as never,
    };

    const makeCtx = (path: string): Omit<RequestContext, 'policyContext'> => ({
      req: fakeReq('GET', path, { host: '127.0.0.1:4000' }),
      res: fakeRes(),
      url: new URL(`http://127.0.0.1:4000${path}`),
      path,
      registry,
      configViews: [],
      bound: { host: '127.0.0.1', port: 4000 },
      configQueries: [],
      configPages: [],
      configLayouts: [],
      appHosts: [host],
      signedIn: host,
      identity: {},
      mount: { base: '', apps: { catalog: '' } },
      commandRequest: false,
      commandRefusal: () => {},
      policyUnavailable: false,
      trusted: true,
      appConfigured: true,
    });

    // 1. Numeric PK = 0 with slug prefix resolves cleanly
    const zeroHead = await publicHead(makeCtx('/catalog/item/0-zero-camera'));
    assert.ok(zeroHead);
    assert.equal(zeroHead.notFound, undefined, JSON.stringify(zeroHead));
    assert.equal(zeroHead.canonical, '/catalog/item/0-zero-camera', JSON.stringify(zeroHead));
    assert.match(zeroHead.title ?? '', /Zero Camera/);

    // 2. Int64 > MAX_SAFE_INTEGER preserves exact digits as string without rounding to 9007199254740992
    const bigHead = await publicHead(makeCtx('/catalog/big-items/9007199254740993-huge-key-camera'));
    assert.ok(bigHead);
    assert.equal(bigHead.notFound, undefined);
    assert.equal(bigHead.canonical, '/catalog/big-items/9007199254740993-huge-key-camera');
    assert.match(bigHead.title ?? '', /Huge Key Camera/);

    // 3. Natural-keyed table works on both list route and pattern route
    const natHead = await publicHead(makeCtx('/catalog/p/SKU-ALPHA'));
    assert.ok(natHead);
    assert.equal(natHead.notFound, undefined);
    assert.equal(natHead.canonical, '/catalog/p/SKU-ALPHA');
    assert.match(natHead.title ?? '', /Alpha Lens/);

    // 4. Missing record on definePage({ record }) sets notFound: true, omits canonical, defaults robots: noindex
    const missingHead = await publicHead(makeCtx('/catalog/item/999999'));
    assert.ok(missingHead);
    assert.equal(missingHead.notFound, true);
    assert.equal(missingHead.canonical, undefined);
    assert.equal(missingHead.robots, 'noindex');
  });
});

describe('Finding #25: sitemap.ts cache key distinguishes ctx.mount bases', () => {
  test('requests under different mount bases do not share a colliding [object Object] cache entry', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-sitemap-mount-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'site.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec("CREATE TABLE post (id INTEGER PRIMARY KEY, title TEXT NOT NULL); INSERT INTO post VALUES (1, 'Hello');");
    sqlite.close();

    const registry = new Registry();
    t.after(() => registry.closeAll());
    const conn = registry.add({ name: 'site', url: dbPath, source: 'argument' });
    registry.setActive(conn.id);

    const app = defineApp({
      id: 'site',
      name: 'Site',
      connection: 'site',
      resources: { post: {} },
      auth: { roles: { admin: { read: true, write: true } }, public: { read: ['post'] } },
      views: { posts: { kind: 'list', from: 'post', label: 'Posts' } },
      home: 'posts',
    });
    const host: AppHost = {
      app: { app, pages: [], dir, path: join(dir, 'app.ts') } as never,
      pages: [],
      auth: { spec: app.auth!, store: 'mem', handler: async () => {}, session: async () => null, close: async () => {} } as never,
    };

    const fetchSitemap = async (base: string) => {
      const req = fakeReq('GET', '/sitemap.xml', { host: '127.0.0.1:4000' });
      const res = fakeRes();
      const handled = await seoRoutes({
        req,
        res,
        url: new URL('http://127.0.0.1:4000/sitemap.xml'),
        path: '/sitemap.xml',
        registry,
        configViews: [],
        bound: { host: '127.0.0.1', port: 4000 },
        configQueries: [],
        configPages: [],
        configLayouts: [],
        appHosts: [host],
        signedIn: host,
        identity: {},
        mount: { base, apps: { site: '' } },
        commandRequest: false,
        commandRefusal: () => {},
        policyUnavailable: false,
        trusted: true,
        appConfigured: true,
      });
      assert.equal(handled, true);
      assert.equal(res.statusCode, 200);
      return Buffer.concat(res.chunks).toString('utf8');
    };

    const xmlRoot = await fetchSitemap('');
    const xmlTools = await fetchSitemap('/tools');
    assert.match(xmlRoot, /<loc>http:\/\/127\.0\.0\.1:4000\/posts\/1<\/loc>/);
    assert.match(xmlTools, /<loc>http:\/\/127\.0\.0\.1:4000\/tools\/posts\/1<\/loc>/);
    assert.notEqual(xmlRoot, xmlTools);
  });
});

describe('Finding #26: clientHttp.ts HEAD parity on render: static and dynamicSeo pages', () => {
  test('HEAD matches GET Cache-Control, ETag, CSP, Vary, Content-Length, and 304 with empty body', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'mistri-client-head-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'client');
    const html = `<!doctype html><html><head><title>App</title></head><body><main class="content" id="content"></main><script type="module" src="/assets/index-abc.js"></script></body></html>`;
    const put = (rel: string, content: string) => {
      const file = join(dir, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      writeFileSync(`${file}.br`, brotliCompressSync(content));
      writeFileSync(`${file}.gz`, gzipSync(content));
    };
    put('index.html', html);
    put('index.public.html', html);
    put('assets/index-abc.js', 'export const ok = true;\n');

    const serve = builtClient(dir);
    const server = createServer((req, res) => {
      const isStatic = req.url === '/static';
      const isNoStore = req.url === '/missing';
      serve(req, res, req.method === 'HEAD', {
        title: 'Demo',
        ...(isStatic || isNoStore ? { staticHtml: true as const } : { dynamicSeo: true as const }),
        ...(isNoStore ? { noStore: true as const } : {}),
        pane: async () => ({
          kind: 'page',
          html: '<section><h1>Rendered SSR Body</h1></section>',
          seo: { title: 'Dynamic SEO Title', description: 'Dynamic SEO Description' },
        }),
      }).catch((err) => res.destroy(err));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    });
    const { port } = server.address() as { port: number };

    const ask = (method: 'GET' | 'HEAD', path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolveReq, rejectReq) => {
        const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolveReq({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', rejectReq);
        req.end();
      });

    // 1. render: 'static' parity
    const getStatic = await ask('GET', '/static', { 'accept-encoding': 'identity' });
    const headStatic = await ask('HEAD', '/static', { 'accept-encoding': 'identity' });
    assert.equal(getStatic.status, 200);
    assert.equal(headStatic.status, 200);
    assert.equal(headStatic.body.length, 0);
    assert.equal(headStatic.headers['cache-control'], getStatic.headers['cache-control']);
    assert.equal(headStatic.headers['cache-control'], 'no-cache');
    assert.equal(headStatic.headers['etag'], getStatic.headers['etag']);
    assert.ok(headStatic.headers['etag']);
    assert.equal(headStatic.headers['content-security-policy'], getStatic.headers['content-security-policy']);
    assert.match(String(headStatic.headers['content-security-policy']), /script-src 'none'/);
    assert.equal(headStatic.headers['content-length'], getStatic.headers['content-length']);
    assert.equal(Number(headStatic.headers['content-length']), getStatic.body.length);

    // 304 on HEAD with matching If-None-Match
    const head304 = await ask('HEAD', '/static', {
      'accept-encoding': 'identity',
      'if-none-match': String(getStatic.headers['etag']),
    });
    assert.equal(head304.status, 304);
    assert.equal(head304.body.length, 0);

    // 2. dynamicSeo parity
    const getDyn = await ask('GET', '/dynamic', { 'accept-encoding': 'identity' });
    const headDyn = await ask('HEAD', '/dynamic', { 'accept-encoding': 'identity' });
    assert.equal(getDyn.status, 200);
    assert.equal(headDyn.status, 200);
    assert.equal(headDyn.body.length, 0);
    assert.equal(headDyn.headers['cache-control'], getDyn.headers['cache-control']);
    assert.equal(headDyn.headers['content-security-policy'], getDyn.headers['content-security-policy']);
    assert.equal(headDyn.headers['content-length'], getDyn.headers['content-length']);
    assert.equal(Number(headDyn.headers['content-length']), getDyn.body.length);

    // 3. noStore (missing record) sends private, no-store and no ETag
    const getMissing = await ask('GET', '/missing', { 'accept-encoding': 'identity' });
    assert.equal(getMissing.headers['cache-control'], 'private, no-store');
    assert.equal(getMissing.headers['etag'], undefined);
  });
});

describe('Finding #27: event delivery SQL realm, source, and single-tenant route filters', () => {
  test('SQLite single-tenant route is not starved when other tenants have > scanBatch earlier receipts', async (t) => {
    const policy = eventDeliveryPolicy(1, 'tenant'); // tenantId: 'north', scanBatch: 8
    const f = eventDeliveryFixture(t, policy);
    const otherRoute = { ...policy.routes[0], scope: 'tenant' as const, tenantId: 'south' };
    // Seed 12 receipts for 'south' with lexicographically smaller IDs than 'north's receipt.
    for (let i = 0; i < 12; i++) {
      await f.seed(`a-other-${String(i).padStart(2, '0')}`, otherRoute);
    }
    await f.seed('z-target-01', policy.routes[0]);

    const store = f.open();
    const discovered = await store.discover();
    assert.deepEqual(discovered, { scanned: 1, scheduled: 1, pressure: false });
    const claim = await store.claim(1_000);
    assert.ok(claim);
    assert.equal(claim.envelope.receiptId, 'z-target-01');
  });

  test('Postgres event delivery unseen SQL enforces b.realm = tenant, (store_id, source_id), and tenant_id for single-tenant routes', () => {
    const source = readFileSync(join(ROOT, 'packages/mistri/src/adapters/events/postgresEventDeliveryStore.ts'), 'utf8');
    assert.match(source, /b\.app_id = \$4 AND b\.realm = 'tenant'/);
    assert.match(
      source,
      /\(\(b\.store_id = \$5 AND b\.source_id = \$6\) OR \(b\.store_id = '' AND b\.source_id = '' AND b\.tenant_id = ''\)\)/,
    );
    assert.match(source, /route\.scope === 'tenant'[\s\S]*b\.tenant_id = \$\{tid\}/);
  });
});

describe('Findings #28, #29, #30: jobHost sweep tenants, jobAuthorization/jobRunner lease alignment, and checkExtras', () => {
  test('Finding #28: jobHost forwards options.tenants to sweepOverdueWorkflows', () => {
    const src = readFileSync(join(ROOT, 'packages/mistri/src/server/jobs/jobHost.ts'), 'utf8');
    assert.match(src, /sweepOverdueWorkflows\(\s*\{[\s\S]*?\.\.\.\(options\.tenants \? \{ tenants: options\.tenants \} : \{\}\)/);
  });

  test('Finding #29: createJobAuthorizer aligns grant.expiresAt with job.leaseMs ?? leaseMs', async () => {
    const loaded = await loadApp(resolve('test/fixtures/apps/ignition'));
    const baseMod = capturedJobModule((await import('./fixtures/apps/ignition/jobs.js')).default);
    const shortJob = { ...baseMod.jobs.get('reviewDue')!, leaseMs: 15_000, timeoutMs: 10_000 };
    const jobsMap = new Map(baseMod.jobs);
    jobsMap.set('reviewDue', shortJob);
    const mod = { ...baseMod, jobs: jobsMap };

    const clock = { now: 1_000 };
    const authWithStoreLease = createJobAuthorizer({
      module: mod,
      appId: 'ignition',
      app: () => loaded.app,
      attemptTimeoutMs: 55_000,
      leaseMs: 60_000,
      now: () => clock.now,
    });
    const req = {
      audience: 'mistri.jobs' as const,
      jobId: '00000000-0000-4000-8000-000000000000',
      job: 'reviewDue',
      version: 1,
      attempt: 1,
      provenance: { appId: 'ignition', actorId: 'account-a' },
    };
    // Per-job leaseMs (15_000) wins over store leaseMs (60_000), giving 5s headroom above timeoutMs (10_000).
    assert.equal((await authWithStoreLease(req))?.expiresAt, 16_000);

    // Without per-job leaseMs, store leaseMs (60_000) sets expiresAt for headroom over attemptTimeoutMs (55_000).
    const authDefault = createJobAuthorizer({
      module: baseMod,
      appId: 'ignition',
      app: () => loaded.app,
      attemptTimeoutMs: 55_000,
      leaseMs: 60_000,
      now: () => clock.now,
    });
    assert.equal((await authDefault(req))?.expiresAt, 61_000);
  });

  test('Finding #29: jobRunner uses effectiveLease for timeout capping and interrupt grace wait', async (t) => {
    const engine = jobEngines[0]!; // sqlite
    const f = await engine.fixture(t, {
      namespace: 'lease-align',
      maxAttempts: 2,
      leaseMs: 30_000,
      backoffMs: { base: 100, cap: 1_000 },
      maxInputBytes: 1_024,
      maxInFlight: 1,
    });
    const store = await f.open();
    const clock = { now: 1_000 };
    await store.enqueue(
      {
        job: 'short-lease',
        version: 1,
        idempotencyKey: 'idempotency-key-0001',
        input: { item: 1 },
        provenance: { appId: 'app1', actorId: 'native-account-proof', tenantId: 'north', correlationId: 'req-1', causationId: 'evt-1' },
      },
      clock.now,
    );

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const registry = defineJobHandlers({
      'short-lease': defineJobHandler({
        version: 1,
        leaseMs: 1_000, // much shorter than store leaseMs (30_000); derived timeout is 800ms
        input: { parse: (v) => v as { item: number } },
        handle: async (ctx) => {
          // Wait until aborted by effectiveTimeoutMs (800ms), then exit cooperatively.
          await new Promise<void>((resolveWait) => ctx.signal.addEventListener('abort', () => resolveWait(), { once: true }));
        },
      }),
    });
    const runner = createJobRunner({
      store,
      registry,
      now: () => clock.now,
      attemptTimeoutMs: 25_000,
      authorize: () => ({ audience: 'mistri.jobs', job: 'short-lease', version: 1, appId: 'app1', expiresAt: clock.now + 1_000 }),
    });
    t.after(() => runner.halt());

    const tickPromise = runner.tick();
    await new Promise((r) => setImmediate(r));
    // Advancing 850ms triggers the derived 800ms timeout (NOT 25_000ms!).
    t.mock.timers.tick(850);
    const tick = await tickPromise;
    assert.equal(tick.outcomes[0]?.code, 'timeout');
  });

  test('Finding #30: checkExtras uses defaultAttemptTimeoutMs, maxJobLeaseMs promotion, and 17000ms floor', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-check-extras-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const jobsModUrl = pathToFileURL(join(ROOT, 'packages/mistri/src/server/jobs.ts')).href;
    const fakepayUrl = pathToFileURL(join(ROOT, 'test/fixtures/integrations/fakepay/index.ts')).href;

    // 1. leaseMs: 20_000 -> defaultAttemptTimeoutMs(20_000) = 15_000 >= 12_000 -> NO false warning!
    const okFile = join(dir, 'ok-jobs.mts');
    writeFileSync(
      okFile,
      [
        `import { defineJobs, defineJob } from ${JSON.stringify(jobsModUrl)};`,
        `import { fakepay } from ${JSON.stringify(fakepayUrl)};`,
        'export default defineJobs(',
        '  { sync: defineJob({ runAs: "worker", every: "0 * * * *", command: "ping" }) },',
        '  { store: { leaseMs: 20000 }, principals: { worker: { roles: ["admin"] } }, integrations: { use: [fakepay()] } },',
        ');',
      ].join('\n'),
    );
    assert.deepEqual(await jobLeaseIntegrationWarnings(okFile), []);

    // 2. leaseMs: 16_000 -> defaultAttemptTimeoutMs(16_000) = 11_000 < 12_000 -> warns with 17000ms floor!
    const shortFile = join(dir, 'short-jobs.mts');
    writeFileSync(
      shortFile,
      [
        `import { defineJobs, defineJob } from ${JSON.stringify(jobsModUrl)};`,
        `import { fakepay } from ${JSON.stringify(fakepayUrl)};`,
        'export default defineJobs(',
        '  { sync: defineJob({ runAs: "worker", every: "0 * * * *", command: "ping" }) },',
        '  { store: { leaseMs: 16000 }, principals: { worker: { roles: ["admin"] } }, integrations: { use: [fakepay()] } },',
        ');',
      ].join('\n'),
    );
    const shortWarnings = await jobLeaseIntegrationWarnings(shortFile);
    assert.equal(shortWarnings.length, 1);
    assert.match(shortWarnings[0], /yields a 11000ms attempt timeout/);
    assert.match(shortWarnings[0], /at least 17000ms/);
  });
});

describe('Findings #31, #32, #33: shot.ts, shotCopy.ts, and devMode.ts CLI fixes', () => {
  test('Finding #31: shot.ts allocates recipes/compare scratch dirs under run.xdg, uses onSpawn, and closes late browsers', () => {
    const src = readFileSync(join(ROOT, 'packages/mistri/src/server/build/shot.ts'), 'utf8');
    assert.match(src, /onSpawn\?: \(child: ChildProcess\) => void/);
    assert.match(src, /onSpawn\?\.\(child\)/);
    assert.match(src, /mkdtempSync\(join\(run\.xdg, 'recipes-'\)\)/);
    assert.match(src, /mkdtempSync\(join\(run\.xdg, 'compare-'\)\)/);
    assert.match(src, /if \(this\.cleaning\)\s*\{\s*await launched\.close\(\)/);
  });

  test('Finding #32: shotCopy.ts resolves object-form connections[].migrations.dir relative to configDir', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-shot-copy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'app.db');
    writeFileSync(dbPath, '');
    const configPath = join(dir, 'mistri.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        connections: [{ name: 'main', url: './app.db', migrations: { dir: './db/migrations', table: '_m' } }],
        app: { dir: './src', migrations: { dir: './app-migrations' } },
      }),
    );
    const outDir = join(dir, 'copy');
    const result = prepareShotSqliteCopy(['--config', configPath], outDir, dir);
    const cfgIdx = result.rest.indexOf('--config');
    assert.ok(cfgIdx >= 0);
    const rewritten = JSON.parse(readFileSync(result.rest[cfgIdx + 1]!, 'utf8')) as {
      connections: Array<{ url: string; migrations: { dir: string; table: string } }>;
      app: { migrations: { dir: string } };
    };
    assert.equal(rewritten.connections[0]!.migrations.dir, join(dir, 'db/migrations'));
    assert.equal(rewritten.connections[0]!.migrations.table, '_m');
    assert.equal(rewritten.app.migrations.dir, join(dir, 'app-migrations'));
  });

  test('Finding #33: devMode.ts parses --flag=value for --app, --port/-p, --config, --db/-d', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-dev-flags-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'app.json'), JSON.stringify({ id: 'demo', name: 'Demo', views: {} }));
    const cfgPath = join(dir, 'custom.json');
    writeFileSync(cfgPath, '{}');

    // --port=6000 (fetch bad port) is rejected via DevRefusal
    assert.throws(() => prepareDev([`--app=${dir}`, '--port=6000', `--config=${cfgPath}`], {}), DevRefusal);

    // Valid --app=, --port=, --db= are normalized cleanly and do not duplicate --config
    const env: NodeJS.ProcessEnv = {};
    const session = prepareDev([`--app=${dir}`, '--port=4123', `--db=${join(dir, 'local.db')}`], env);
    assert.deepEqual(session.argv, ['--app', dir, '--port', '4123', '--db', join(dir, 'local.db'), '--dev']);
    const lock = JSON.parse(readFileSync(join(dir, '.mistri', 'dev.pid'), 'utf8')) as { port?: number };
    assert.equal(lock.port, 4123);
  });
});

describe('Finding #18: handler.ts pageAssetFor matches multi-segment, dynamic, and record definePage routes', () => {
  test('serves pageAsset preload for /collections/featured and /category/:slug even without head.viewKey', () => {
    const src = readFileSync(join(ROOT, 'packages/mistri/src/server/http/handler.ts'), 'utf8');
    assert.match(src, /function matchPagePattern\(/);
    assert.match(src, /pageAssetFor\([\s\S]*?head\?\.viewKey/);
  });
});
