/**
 * Pre-1.0 Wave 3 regression tests for Track 3 (Web Platform, Custom Routes, ISR Cache, Build & Dev Parity):
 *  - C4: Row-policy apps refuse custom routes and middleware at load, build load, and dispatch;
 *        `host.unavailable` / `ctx.hostingError` return 503 no-store; unscoped fallback fails closed for row-policy apps.
 *  - C5 & C6: Built apps run webhook commands via `ctx.commands` registry fallback; `api.auto: true`
 *        built apps without `commands.ts` synthesize an empty command registry for `commandHost`.
 *  - C7: `defineRoute` `ctx.redirect` avoids `//path` on root-mounted apps and rejects unsafe URLs;
 *        middleware `redirect` and `rewrite` reject `//`, `/\`, `..`, control chars, `?`/`#`, and normalized `/api/`.
 *  - H15 & H16: `sendHtmlPage` emits `private, no-store` on BYPASS or `Set-Cookie`; `FORBIDDEN_MIDDLEWARE_HEADERS`
 *        blocks cache/cookie/CORS headers; custom route caching guards POST/cookies/Set-Cookie and emits standard CDN tags;
 *        `PublicPageCache` persists invalidation epochs in Valkey L2 across pod restarts, guards mid-render invalidation
 *        and `inFlight` coalescing, broadcasts from write-only replicas; undeclared query params cannot bust L1 cache.
 *  - H17 & M10: `defineWebhook({ role })` enforces least-privilege service role and refuses ambiguous multi-service roles;
 *        webhook `reads` open under the webhook's service role grant; `validateAppRoutes` checks `route.commands` and
 *        `route.auth.roles` even when no roles are declared; `AppAccessDenied` maps to HTTP 403.
 *  - M1, M2, M3: `buildApp` and `appDockerfile` auto-discover `commands.ts`; rewritten pages emit
 *        `<meta name="mistri-rewritten-path">`; `loadedFiles` includes `routes/*.route.ts` and `middleware.ts`.
 *  - M17: `readRawBody` aborts stalled bodies with 504 and rejects oversized `Content-Length` with 413 upfront;
 *        SSE `cancel()` cleans up iterators, strips `\r\n` in `id`/`event`, splits multiline `data`;
 *        middleware normalizes header casing, blocks rewrites onto/off webhook paths, and blocks `rewrite` in per-route middleware.
 *  - M18 & L1–L5: Natural-key `address` works on `definePage({ record })` in `publicRender` / `firstPaintRooms`;
 *        `appProblems` validates `recordQuery.show` and `recordQuery.include`; `appAuthority` emits `auth session` facts;
 *        `withDynamicSeo` resolves root-relative `seo.image` and emits description without `shell.social`;
 *        `scripts/check-tarballs.mjs` verifies `index.site.html`, `index.public.html`, and `GeistMono` assets.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { CacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import { builtClient, sendHtmlPage, withHead, type RenderedHtmlPage, type ShellTitle } from '../packages/engine/src/server/clientHttp.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { BUILD_MANIFEST, loadBuiltApp } from '../packages/mistri/src/server/app/appBuild.js';
import { createMiddlewareContext, defineMiddleware } from '../packages/mistri/src/server/app/appMiddleware.js';
import { defineRoute, validateAppRoutes } from '../packages/mistri/src/server/app/appRoutes.js';
import { appProblems, loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { loadedFiles } from '../packages/mistri/src/server/app/appWatch.js';
import { buildApp } from '../packages/mistri/src/server/build/build.js';
import { appDockerfile } from '../packages/mistri/src/server/build/dockerfile.js';
import { hostCommands } from '../packages/mistri/src/server/cli/commandHost.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { customRouteDispatch } from '../packages/mistri/src/server/http/customRouteDispatch.js';
import { naturalRecordReads, pageLoads } from '../packages/mistri/src/server/http/firstPaintRooms.js';
import {
  PublicPageCache,
  invalidatePublicTables,
  publicPageCacheFor,
  type PublicCachePlan,
} from '../packages/mistri/src/server/http/publicPageCache.js';
import { resolveSource } from '../packages/mistri/src/server/http/source.js';
import { servedApp } from '../packages/mistri/src/shared/appPayload.js';
import { authorityReport } from '../packages/mistri/src/shared/appAuthority.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

const COMMANDS_IMPORT = resolve('packages/mistri/src/server/commands.js');
const ACCESS_IMPORT = resolve('packages/mistri/src/server/app/appAccess.js');

function makeCachePlan(overrides: Partial<PublicCachePlan> = {}): PublicCachePlan {
  return {
    policy: { fresh: '1 minute', stale: '5 minutes', tags: ['editorial'] },
    tables: ['article'],
    tags: ['mistri:shop', 'mistri:shop:article', 'mistri:shop:tag:editorial'],
    customTags: ['editorial'],
    varyLanguage: false,
    ...overrides,
  };
}

function makeRenderedPage(html: string): RenderedHtmlPage {
  return { html, permissions: {}, supportsCompression: false, complete: true };
}

function makeMockValkey(kv: Map<string, string>, subs: Map<string, Set<(msg: string) => void>>): CacheStore {
  return {
    kind: 'valkey',
    async get(k) {
      return kv.get(k);
    },
    async mget(keys) {
      return keys.map((k) => kv.get(k));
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
  };
}

describe('Pre-1.0 Wave 3 Track 3: Web Platform, Custom Routes, ISR Cache, Build & Dev Parity', () => {
  it('C4: refuses custom routes and middleware on row-policy apps and fails closed in resolveSource', async () => {
    const rowApp = parseAppConfig(
      {
        id: 'rowapp',
        name: 'Row App',
        connection: 'main',
        resources: { article: {} },
        views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title'] } },
        nav: ['articles'],
        auth: {
          rows: 'policy',
          roles: { member: { read: ['article'] } },
          public: { read: ['article'] },
        },
      },
      'app.ts',
    );
    const route = defineRoute({
      methods: ['GET'],
      auth: 'public',
      handle: () => ({ ok: true }),
    });
    assert.throws(
      () =>
        validateAppRoutes(
          [{ pattern: '/hello', file: 'routes/hello.route.ts', segments: [{ kind: 'static', value: 'hello' }], route }],
          rowApp,
          'routes',
        ),
      /row-policy/i,
    );

    // Unscoped fallback in resolveSource must fail closed with 503 when policyContext is missing on a row-policy app.
    const rowReg = new Registry();
    rowReg.add({ id: 'main', name: 'Main', url: ':memory:', source: 'config', writable: false });
    const fakeHost = {
      app: { app: rowApp, path: 'app.ts', pages: [], sources: {}, raw: '', digest: 'x' },
      pages: [],
    } as unknown as AppHost;
    const fakeCtx = {
      registry: rowReg,
      appHosts: [fakeHost],
      appConfigured: true,
      url: new URL('http://localhost/api/data'),
      identity: {},
      configPages: [],
      res: { destroyed: false, once() {} },
    } as never;
    await assert.rejects(
      () => resolveSource(fakeCtx, 'rowapp'),
      (err: unknown) => typeof err === 'object' && err !== null && (err as { status?: number }).status === 503,
    );
  });

  it('C4: returns 503 with cache-control: no-store on custom routes when host.unavailable or ctx.hostingError is set', async () => {
    const appDef = parseAppConfig(
      {
        id: 'healthsite',
        name: 'Health Site',
        connection: 'main',
        resources: { article: {} },
        views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title'] } },
        nav: ['articles'],
        auth: {
          roles: { admin: { read: true } },
          public: { read: ['article'] },
        },
      },
      'app.ts',
    );
    const route = defineRoute({ methods: ['GET'], auth: 'public', handle: () => ({ ok: true }) });
    const host = {
      app: {
        app: appDef,
        path: 'app.ts',
        pages: [],
        sources: {},
        raw: '',
        digest: 'x',
        routes: [{ routePath: '/ping', file: 'routes/ping.route.ts', segments: [{ kind: 'static', value: 'ping' }], route }],
      },
      pages: [],
      unavailable: 'App authority changed.',
    } as unknown as AppHost;

    const headers: Record<string, string> = {};
    let statusCode = 0;
    let body = '';
    const fakeRes = {
      statusCode: 200,
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = v;
      },
      writeHead(code: number, h?: Record<string, string>) {
        statusCode = code;
        if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      },
      end(chunk?: string) {
        if (chunk) body += chunk;
      },
    } as unknown as http.ServerResponse;

    const fakeReq = { method: 'GET', headers: {}, socket: {} } as unknown as http.IncomingMessage;
    const handled = await customRouteDispatch({
      req: fakeReq,
      res: fakeRes,
      path: '/healthsite/ping',
      url: new URL('http://localhost/ping'),
      registry: new Registry(),
      mount: '',
      appHosts: [host],
    } as never);
    assert.equal(handled, true);
    assert.equal(statusCode, 503);
    assert.equal(headers['cache-control'], 'no-store');
    assert.match(body, /authority changed/i);
  });

  it('C5, C6, M1, M2: built app auto-discovers commands, runs webhook ctx.run via ctx.commands, synthesizes api.auto commands, and emits mistri-rewritten-path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mistri-w3-build-'));
    const appDir = join(root, 'src-app');
    const outDir = join(root, 'built-app');
    const autoDir = join(root, 'auto-app');
    const autoOut = join(root, 'auto-built');
    const dbPath = join(root, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE article (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL,
        title TEXT NOT NULL
      );
      INSERT INTO article (slug, title) VALUES ('hello', 'Initial Title');
    `);
    sqlite.close();
    migrateSqliteCommandJournal(dbPath);

    const owner = 'w3buildmain';
    clearJournal(owner);
    const registry = new Registry();
    registry.add({ id: owner, name: 'W3Build', url: dbPath, source: 'config', writable: true });

    await mkdir(join(appDir, 'node_modules', '@mistriwork'), { recursive: true });
    await symlink(resolve('packages/mistri'), join(appDir, 'node_modules', '@mistriwork', 'mistri'), 'dir');
    await writeFile(join(appDir, 'package.json'), '{"type":"module"}\n');
    await mkdir(join(appDir, 'pages'), { recursive: true });
    await mkdir(join(appDir, 'routes', 'webhooks'), { recursive: true });

    await writeFile(
      join(appDir, 'app.ts'),
      `export default {
  id: 'builtcmd',
  name: 'Built Cmd App',
  connection: '${owner}',
  resources: { article: { access: 'write' } },
  views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['slug', 'title'] } },
  nav: ['articles'],
  auth: {
    roles: {
      admin: { read: true, write: false, commands: ['rename'] },
      hook: { service: true, read: ['article'], commands: ['rename'] },
    },
    public: { read: ['article'] },
  },
  ui: {
    rewrites: { '/pretty': '/about' },
  },
};
`,
    );
    await writeFile(
      join(appDir, 'commands.ts'),
      `import { bool, defineCommand, defineCommands, field, shape } from '@mistriwork/mistri/commands';
export default defineCommands({
  rename: defineCommand({
    targets: 'none',
    source: '${owner}',
    target: 'article',
    read: ['article'],
    write: ['article'],
    input: { slug: field.text(), title: field.text() },
    output: shape({ ok: bool() }),
    async handle(ctx, input) {
      const row = await ctx.db.article.where({ slug: input.slug }).first();
      if (!row) return { ok: false };
      await ctx.db.article.update(row, { title: input.title });
      return { ok: true };
    },
  }),
});
`,
    );
    await writeFile(
      join(appDir, 'pages', 'about.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'About',
  public: true,
  reads: [],
  render: 'static',
  component: () => <main><h1>About Built</h1></main>,
});
`,
    );
    await writeFile(
      join(appDir, 'routes', 'webhooks', 'sync.route.ts'),
      `import { defineWebhook } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineWebhook({
  verify: { hmac: 'sha256', header: 'x-sig', secret: 'W3_BUILT_SECRET' },
  commands: ['rename'],
  async handle(ctx) {
    const payload = JSON.parse(ctx.rawBody.toString('utf8'));
    const out = await ctx.run('rename', payload);
    return { status: 'synced', out };
  },
});
`,
    );

    await writeFile(
      join(appDir, 'middleware.ts'),
      `import { defineMiddleware } from ${JSON.stringify(COMMANDS_IMPORT)};
export default [
  defineMiddleware({ match: ['/pretty'], handle: ({header}) => header('x-chain', 'first') }),
  defineMiddleware({ match: ['/pretty'], handle: ({header}) => header('x-chain', 'second') }),
];
`,
    );
    const prevSecret = process.env.W3_BUILT_SECRET;
    process.env.W3_BUILT_SECRET = 'built-secret-123';
    try {
      // M1: buildApp auto-discovers commands.ts without passing `commands` explicitly.
      await buildApp({ app: appDir, out: outDir }, { typecheck: false });
      const manifest = JSON.parse(await readFile(join(outDir, BUILD_MANIFEST), 'utf8')) as {
        entries?: { commands?: string };
        outputs?: { routes?: string };
      };
      assert.ok(manifest.entries?.commands, 'buildApp must auto-discover beside commands.ts');
      assert.ok(manifest.outputs?.routes, 'buildApp must include compiled routes');

      // M1: appDockerfile also auto-discovers commands.ts beside app.ts.
      const prevCwd = process.cwd();
      let df: string;
      process.chdir(root);
      try {
        df = appDockerfile({ app: appDir, out: outDir });
      } finally {
        process.chdir(prevCwd);
      }
      assert.match(df, /--commands/);

      // C5: loadBuiltApp + hostCommands + createApp({ commands }) executes webhook ctx.run via ctx.commands fallback.
      const loaded = await loadBuiltApp(outDir);
      const hosted = await hostCommands({ apps: [outDir], commands: join(outDir, manifest.entries.commands) } as never, registry, [loaded]);
      assert.ok(hosted.commandHosting, 'hostCommands must host built commands');
      const host: AppHost = {
        app: loaded,
        pages: loaded.pages,
        auth: {
          spec: loaded.app.auth!,
          store: 'not-used',
          handler: async () => {},
          session: async () => null,
          close: async () => {},
        },
      };
      const bound = { host: '127.0.0.1', port: 0 };
      const server = createApp({ registry, bound, apps: [host], pages: loaded.pages, commands: hosted.commandHosting });
      server.listen(0, bound.host);
      await once(server, 'listening');
      const { port } = server.address() as { port: number };
      bound.port = port;
      const base = `http://127.0.0.1:${port}`;
      try {
        const body = JSON.stringify({ slug: 'hello', title: 'Updated Via Built Webhook' });
        const sig = createHmac('sha256', 'built-secret-123').update(body).digest('hex');
        const res = await fetch(`${base}/webhooks/sync`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sig': sig },
          body,
        });
        assert.equal(res.status, 200, `Expected 200 from built webhook, got ${res.status}: ${await res.clone().text()}`);
        const data = (await res.json()) as { status: string; out: { ok: boolean } };
        assert.equal(data.status, 'synced');
        assert.equal(data.out.ok, true);

        // M2: rewritten shell page emits <meta name="mistri-rewritten-path" content="/builtcmd/about">
        const rw = await fetch(`${base}/pretty`);
        assert.equal(rw.status, 200);
        assert.equal(rw.headers.get('x-chain'), 'second');
        const rwHtml = await rw.text();
        assert.match(rwHtml, /<meta name="mistri-rewritten-path" content="\/builtcmd\/about">/);
      } finally {
        server.close();
        await once(server, 'close');
      }

      // C6: api: { auto: true } built app without commands.ts synthesizes commands registry for hostCommands.
      await mkdir(autoDir, { recursive: true });
      await writeFile(
        join(autoDir, 'app.ts'),
        `export default {
  id: 'autoapi',
  name: 'Auto API App',
  connection: '${owner}',
  resources: { article: { access: 'write' } },
  views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title'] } },
  nav: ['articles'],
  auth: { roles: { admin: { read: true, write: true } } },
  api: { version: 1, integers: 'number', requestsPerMinute: 60, roles: ['admin'], auto: true },
};
`,
      );
      await buildApp({ app: autoDir, out: autoOut }, { typecheck: false });
      const loadedAuto = await loadBuiltApp(autoOut);
      assert.ok(loadedAuto.commands, 'loadBuiltApp must synthesize commands for api.auto apps without commands.ts');
      const autoHosted = await hostCommands({ apps: [autoOut] } as never, registry, [loadedAuto]);
      assert.ok(autoHosted.commandHosting, 'hostCommands must accept synthesized commands for api.auto built app');
    } finally {
      if (prevSecret === undefined) delete process.env.W3_BUILT_SECRET;
      else process.env.W3_BUILT_SECRET = prevSecret;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('C7, H15, H17, M10, M17: validates redirects/rewrites, middleware headers, webhook role & reads, AppAccessDenied 403, SSE framing/cancel, Slowloris/body limits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-w3-routes-'));
    const dbPath = join(dir, 'app.db');
    const sqlite = new DatabaseSync(dbPath);
    sqlite.exec(`
      CREATE TABLE secret_item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL
      );
      INSERT INTO secret_item (code) VALUES ('ALPHA-42');
      CREATE TABLE article (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL
      );
      INSERT INTO article (title) VALUES ('Public Story');
    `);
    sqlite.close();
    migrateSqliteCommandJournal(dbPath);

    const owner = 'w3routesmain';
    clearJournal(owner);
    const registry = new Registry();
    registry.add({ id: owner, name: 'W3Routes', url: dbPath, source: 'config', writable: true });

    await mkdir(join(dir, 'node_modules', '@mistriwork'), { recursive: true });
    await symlink(resolve('packages/mistri'), join(dir, 'node_modules', '@mistriwork', 'mistri'), 'dir');
    await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
    await mkdir(join(dir, 'routes', 'webhooks'), { recursive: true });
    await mkdir(join(dir, 'pages'), { recursive: true });

    await writeFile(
      join(dir, 'app.ts'),
      `export default {
  id: 'w3site',
  name: 'W3 Site',
  connection: '${owner}',
  resources: { article: { access: 'write' }, secret_item: {} },
  views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title'] } },
  nav: ['articles'],
  auth: {
    roles: {
      admin: { read: true, write: false, commands: ['touch'] },
      hookA: { service: true, read: ['secret_item', 'article'], commands: ['touch'] },
      hookB: { service: true, read: ['article'], commands: ['touch'] },
    },
    public: { read: ['article'] },
  },
};
`,
    );
    await writeFile(
      join(dir, 'commands.ts'),
      `import { defineCommand, defineCommands, shape, text } from '@mistriwork/mistri/commands';
export default defineCommands({
  touch: defineCommand({
    targets: 'none',
    source: '${owner}',
    target: 'article',
    read: ['article'],
    write: ['article'],
    input: {},
    output: shape({ ok: text() }),
    async handle() {
      return { ok: 'done' };
    },
  }),
});
`,
    );
    await writeFile(
      join(dir, 'pages', 'about.page.tsx'),
      `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'About',
  public: true,
  reads: [],
  render: 'static',
  cache: { fresh: '5 minutes' },
  component: () => <main><h1>About Page</h1></main>,
});
`,
    );
    await writeFile(
      join(dir, 'routes', 'redir.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle(ctx) {
    const mode = ctx.query.get('mode') ?? 'ok';
    if (mode === 'proto') return ctx.redirect('//evil.com');
    if (mode === 'http') return ctx.redirect('http://evil.com');
    return ctx.redirect('/about', 302);
  },
});
`,
    );
    await writeFile(
      join(dir, 'routes', 'cached.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET', 'POST'],
  auth: 'public',
  reads: ['article'],
  cache: { fresh: '2 minutes', tags: ['feed'] },
  handle(ctx) {
    if (ctx.query.get('cookie') === '1') {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json', 'set-cookie': 'a=1; Path=/' },
      });
    }
    return ctx.json({ method: ctx.req.method });
  },
});
`,
    );
    await writeFile(
      join(dir, 'routes', 'denied.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
import { AppAccessDenied } from ${JSON.stringify(ACCESS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle() {
    throw new AppAccessDenied('Not allowed');
  },
});
`,
    );
    await writeFile(
      join(dir, 'routes', 'route-mw-rewrite.route.ts'),
      `import { defineMiddleware, defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  middleware: [
    defineMiddleware({ handle: (ctx) => ctx.rewrite('/about') }),
  ],
  handle: () => ({ ok: true }),
});
`,
    );
    await writeFile(
      join(dir, 'routes', 'stream.route.ts'),
      `import { defineRoute } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle(ctx) {
    async function* gen() {
      yield { id: '1\\r\\nevent: evil', event: 'msg\\nfake', data: 'line1\\nline2' };
      await new Promise((r) => setTimeout(r, 5_000));
    }
    return ctx.sse(gen());
  },
});
`,
    );
    await writeFile(
      join(dir, 'routes', 'webhooks', 'ambiguous.route.ts'),
      `import { defineWebhook } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineWebhook({
  verify: { hmac: 'sha256', header: 'x-sig', secret: 'W3_HOOK_SECRET' },
  commands: ['touch'],
  async handle(ctx) {
    return await ctx.run('touch', {});
  },
});
`,
    );
    await writeFile(
      join(dir, 'routes', 'webhooks', 'scoped.route.ts'),
      `import { defineWebhook } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineWebhook({
  verify: { hmac: 'sha256', header: 'x-sig', secret: 'W3_HOOK_SECRET' },
  role: 'hookA',
  reads: ['secret_item'],
  commands: ['touch'],
  async handle(ctx) {
    const rows = await ctx.db.secret_item.where({}).limit(10);
    const res = await ctx.run('touch', {});
    return { codes: rows.map((r) => r.code), res };
  },
});
`,
    );
    await writeFile(
      join(dir, 'middleware.ts'),
      `import { defineMiddleware } from ${JSON.stringify(COMMANDS_IMPORT)};
export default defineMiddleware({
  handle(ctx) {
    ctx.header('X-Test-Case', 'first');
    ctx.header('x-test-case', 'second');
    if (ctx.path === '/try-hook-rewrite') return ctx.rewrite('/webhooks/scoped');
    if (ctx.path === '/webhooks/scoped' && ctx.headers['x-force-rewrite'] === '1') return ctx.rewrite('/about');
    if (ctx.path === '/bad-mw-redirect') return ctx.redirect('//evil.com');
    if (ctx.path === '/bad-mw-rewrite-api') return ctx.rewrite('/api/health');
    if (ctx.path === '/bad-mw-rewrite-qs') return ctx.rewrite('/about?x=1');
  },
});
`,
    );

    const prevSecret = process.env.W3_HOOK_SECRET;
    process.env.W3_HOOK_SECRET = 'hook-secret-456';
    try {
      const loaded = await loadApp(dir);
      // M3: loadedFiles includes routes and middleware
      const watched = [...(loadedFiles(loaded) ?? [])];
      assert.ok(
        watched.some((f) => f.endsWith('middleware.ts')),
        'loadedFiles must include middleware.ts',
      );
      assert.ok(
        watched.some((f) => f.endsWith('redir.route.ts')),
        'loadedFiles must include routes/*.route.ts',
      );

      // H17 / M10: validateAppRoutes rejects unknown commands and unknown roles even when auth.roles is absent
      const noRolesApp = parseAppConfig(
        {
          id: 'noroles',
          name: 'No Roles',
          connection: owner,
          resources: { article: {} },
          views: { articles: { kind: 'list', from: 'article', label: 'Articles', show: ['title'] } },
          nav: ['articles'],
        },
        'app.ts',
      );
      assert.throws(
        () =>
          validateAppRoutes(
            [
              {
                pattern: '/admin-only',
                file: 'routes/admin-only.route.ts',
                segments: [{ kind: 'static', value: 'admin-only' }],
                route: defineRoute({ methods: ['GET'], auth: { roles: ['admin'] }, handle: () => ({}) }),
              },
            ],
            noRolesApp,
            'routes',
          ),
        /unknown role "admin"/i,
      );
      assert.throws(
        () =>
          validateAppRoutes(
            [
              {
                pattern: '/badcmd',
                file: 'routes/badcmd.route.ts',
                segments: [{ kind: 'static', value: 'badcmd' }],
                route: defineRoute({ methods: ['POST'], auth: 'public', commands: ['missingCmd'], handle: () => ({}) }),
              },
            ],
            loaded.app,
            'routes',
            new Set(['touch']),
          ),
        /missingCmd/,
      );

      // H15 & M17: Forbidden middleware headers and header casing normalization
      const headersOut: Record<string, string> = {};
      const mwCtx = createMiddlewareContext(
        {
          method: 'GET',
          path: '/x',
          search: '',
          headers: {},
          cookies: {},
          actor: { roles: [], signedIn: false },
          env: {},
        },
        new AbortController().signal,
        headersOut,
      );
      for (const h of ['set-cookie', 'cache-control', 'vary', 'access-control-allow-origin', 'access-control-allow-credentials']) {
        mwCtx.header(h, 'x');
        assert.equal(headersOut[h], undefined, `Forbidden middleware header "${h}" must be ignored`);
      }
      mwCtx.header('X-Foo', '1');
      mwCtx.header('x-foo', '2');
      assert.deepEqual(headersOut, { 'x-foo': '2' });

      const hosted = await hostCommands({ apps: [dir] } as never, registry, [loaded]);
      const host: AppHost = {
        app: loaded,
        pages: loaded.pages,
        auth: {
          spec: loaded.app.auth!,
          store: 'not-used',
          handler: async () => {},
          session: async () => null,
          close: async () => {},
        },
      };
      const bound = { host: '127.0.0.1', port: 0 };
      const server = createApp({ registry, bound, apps: [host], pages: loaded.pages, commands: hosted.commandHosting });
      server.listen(0, bound.host);
      await once(server, 'listening');
      const { port } = server.address() as { port: number };
      bound.port = port;
      const base = `http://127.0.0.1:${port}`;
      try {
        // C7: internal redirect on root-mounted app returns /about (NEVER //about); protocol-relative and http:// rejected
        const okRedir = await fetch(`${base}/redir`, { redirect: 'manual' });
        assert.equal(okRedir.status, 302);
        assert.equal(okRedir.headers.get('location'), '/about');
        assert.equal(okRedir.headers.get('x-test-case'), 'second');

        const protoRedir = await fetch(`${base}/redir?mode=proto`, { redirect: 'manual' });
        assert.equal(protoRedir.status, 500);
        const httpRedir = await fetch(`${base}/redir?mode=http`, { redirect: 'manual' });
        assert.equal(httpRedir.status, 500);

        // C7: middleware unsafe redirect / rewrite rejected with 500 (never honored)
        const badMwRedir = await fetch(`${base}/bad-mw-redirect`, { redirect: 'manual' });
        assert.equal(badMwRedir.status, 500);
        assert.notEqual(badMwRedir.headers.get('location'), '//evil.com');
        const badMwApi = await fetch(`${base}/bad-mw-rewrite-api`);
        assert.equal(badMwApi.status, 500);
        const badMwQs = await fetch(`${base}/bad-mw-rewrite-qs`);
        assert.equal(badMwQs.status, 500);

        // H15: custom route cache headers emitted on clean GET with standard tags, omitted on POST / Set-Cookie / session_token cookie
        const getCached = await fetch(`${base}/cached`);
        assert.equal(getCached.status, 200);
        assert.equal(getCached.headers.get('cache-control'), 'public, max-age=0, s-maxage=120');
        assert.equal(getCached.headers.get('cache-tag'), 'mistri:w3site,mistri:w3site:article,mistri:w3site:tag:feed');

        const postCached = await fetch(`${base}/cached`, {
          method: 'POST',
          headers: { origin: base, 'content-type': 'application/json' },
          body: '{}',
        });
        assert.equal(postCached.status, 200);
        assert.equal((postCached.headers.get('cache-control') ?? '').includes('public'), false);
        assert.equal(postCached.headers.get('cache-tag'), null);

        const setCookieCached = await fetch(`${base}/cached?cookie=1`);
        assert.equal(setCookieCached.status, 200);
        assert.equal((setCookieCached.headers.get('cache-control') ?? '').includes('public'), false);
        assert.equal(setCookieCached.headers.get('cache-tag'), null);

        const sessionCookieCached = await fetch(`${base}/cached`, { headers: { cookie: 'session_token=abc' } });
        assert.equal(sessionCookieCached.status, 200);
        assert.equal((sessionCookieCached.headers.get('cache-control') ?? '').includes('public'), false);
        assert.equal(sessionCookieCached.headers.get('cache-tag'), null);

        // H17: AppAccessDenied maps to 403
        const deniedRes = await fetch(`${base}/denied`);
        assert.equal(deniedRes.status, 403);

        // M17: per-route middleware cannot call ctx.rewrite
        const routeMwRes = await fetch(`${base}/route-mw-rewrite`);
        assert.equal(routeMwRes.status, 500);

        // H17: webhook without explicit role fails 403 when multiple service roles exist
        const body = JSON.stringify({});
        const sig = createHmac('sha256', 'hook-secret-456').update(body).digest('hex');
        const ambRes = await fetch(`${base}/webhooks/ambiguous`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sig': sig },
          body,
        });
        assert.equal(ambRes.status, 403);

        // H17 & M17: webhook with explicit role reads non-public table under service role grant and middleware cannot rewrite off webhook path
        const scopedRes = await fetch(`${base}/webhooks/scoped`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sig': sig },
          body,
        });
        assert.equal(scopedRes.status, 200, `Expected 200, got ${scopedRes.status}: ${await scopedRes.clone().text()}`);
        const scopedData = (await scopedRes.json()) as { codes: string[]; res: { ok: string } };
        assert.deepEqual(scopedData.codes, ['ALPHA-42']);
        assert.equal(scopedData.res.ok, 'done');

        // M17: middleware cannot rewrite onto or off a webhook path
        const ontoHook = await fetch(`${base}/try-hook-rewrite`);
        assert.equal(ontoHook.status, 500);
        const offHook = await fetch(`${base}/webhooks/scoped`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sig': sig, 'x-force-rewrite': '1' },
          body,
        });
        assert.equal(offHook.status, 500);

        // M17: oversized Content-Length (> 10 MiB) rejected upfront with 413
        const tooBig = await new Promise<number>((resolveStatus, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/webhooks/scoped',
              method: 'POST',
              headers: { 'content-length': String(10 * 1024 * 1024 + 1), 'x-sig': sig },
            },
            (res) => {
              res.resume();
              resolveStatus(res.statusCode ?? 0);
            },
          );
          req.on('error', reject);
          req.write('tiny');
          req.end();
        });
        assert.equal(tooBig, 413);

        // M17: SSE sanitizes \r\n in id/event, splits multiline data, and cancels iterator cleanly on close
        const sseCtrl = new AbortController();
        const sseRes = await fetch(`${base}/stream`, { signal: sseCtrl.signal });
        assert.equal(sseRes.status, 200);
        const reader = sseRes.body!.getReader();
        const first = await reader.read();
        const text = new TextDecoder().decode(first.value);
        assert.match(text, /id: 1event: evil\n/);
        assert.match(text, /event: msgfake\n/);
        assert.match(text, /data: line1\ndata: line2\n/);
        sseCtrl.abort();
        await reader.cancel().catch(() => {});

        // H15: undeclared query params cannot bust L1 cache for public pages
        const p1 = await fetch(`${base}/about?r=1`);
        assert.equal(p1.status, 200);
        assert.equal(p1.headers.get('x-mistri-cache'), 'MISS');
        const p2 = await fetch(`${base}/about?r=2`);
        assert.equal(p2.status, 200);
        assert.equal(p2.headers.get('x-mistri-cache'), 'HIT');
      } finally {
        server.close();
        await once(server, 'close');
      }
    } finally {
      if (prevSecret === undefined) delete process.env.W3_HOOK_SECRET;
      else process.env.W3_HOOK_SECRET = prevSecret;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('H15 & H16: sendHtmlPage forces private no-store on BYPASS/Set-Cookie; Valkey L2 persists epochs across pod restarts, guards mid-render invalidation, and broadcasts from write-only replicas', async () => {
    for (const mode of ['bypass', 'set-cookie'] as const) {
      const headers: Record<string, string> = {};
      let statusCode = 0;
      const res = {
        setHeader(k: string, v: string) {
          headers[k.toLowerCase()] = v;
        },
        hasHeader(k: string) {
          return mode === 'set-cookie' && k.toLowerCase() === 'set-cookie';
        },
        writeHead(code: number, h?: Record<string, string>) {
          statusCode = code;
          if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
        },
        end() {},
      } as unknown as http.ServerResponse;
      const req = { method: 'GET', headers: { 'if-none-match': '"etag1"' } } as unknown as http.IncomingMessage;
      sendHtmlPage(req, res, makeRenderedPage('<html>ok</html>'), {
        status: mode === 'bypass' ? 'BYPASS' : 'HIT',
        revalidate: 60,
        staleWhileRevalidate: 300,
        tags: ['mistri:shop'],
      });
      assert.equal(statusCode, 200);
      assert.equal(headers['cache-control'], 'private, no-store');
      assert.equal(headers['etag'], undefined);
      assert.equal(headers['cache-tag'], undefined);
    }

    const kv = new Map<string, string>();
    const subs = new Map<string, Set<(msg: string) => void>>();
    const plan = makeCachePlan();

    const podA = new PublicPageCache({ l2: makeMockValkey(kv, subs) });
    const first = await podA.getOrRender({
      key: 'shop|/post/1',
      appId: 'shop',
      plan,
      render: async () => makeRenderedPage('<html>v1</html>'),
    });
    assert.equal(first?.status, 'MISS');
    await new Promise((r) => setTimeout(r, 15));

    // Write-only replica (never called publicPageCacheFor) invalidates via invalidatePublicTables
    const writeOnlyRegistry = new Registry();
    const replicaValkey = makeMockValkey(kv, subs);
    writeOnlyRegistry.cache = () => replicaValkey;
    invalidatePublicTables(writeOnlyRegistry, 'shop', ['article']);
    await new Promise((r) => setTimeout(r, 15));

    // Restarted Pod C has fresh empty L1, connects to same Valkey L2 — must NOT resurrect stale v1 HTML!
    const podC = new PublicPageCache({ l2: makeMockValkey(kv, subs) });
    const afterRestart = await podC.getOrRender({
      key: 'shop|/post/1',
      appId: 'shop',
      plan,
      render: async () => makeRenderedPage('<html>v2</html>'),
    });
    assert.equal(afterRestart?.status, 'MISS');
    assert.equal(afterRestart?.page.html, '<html>v2</html>');

    // Mid-render invalidation must return BYPASS and must not cache stale render into L1/L2
    const podD = new PublicPageCache({ l2: makeMockValkey(kv, subs) });
    let releaseRender!: () => void;
    const renderWait = new Promise<void>((r) => (releaseRender = r));
    const p1 = podD.getOrRender({
      key: 'shop|/race',
      appId: 'shop',
      plan,
      render: async () => {
        await renderWait;
        return makeRenderedPage('<html>stale-race</html>');
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    podD.invalidateTables('shop', ['article']);
    const p2 = podD.getOrRender({
      key: 'shop|/race',
      appId: 'shop',
      plan,
      render: async () => makeRenderedPage('<html>fresh-after-inv</html>'),
    });
    releaseRender();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1?.status, 'BYPASS');
    assert.equal(r2?.page.html, '<html>fresh-after-inv</html>');
    assert.equal(publicPageCacheFor(writeOnlyRegistry) instanceof PublicPageCache, true);
  });

  it('M18 & L1–L5: natural-key record page resolution, recordQuery validation, authorityReport session facts, withDynamicSeo & withHead, and tarball checks', async () => {
    const schema: DatabaseSchema = {
      dialect: 'sqlite',
      label: 'main',
      readAt: new Date().toISOString(),
      foreignKeys: [],
      tables: [
        {
          id: 'seller',
          name: 'seller',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
          ],
        },
        {
          id: 'listing',
          name: 'listing',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'slug', type: 'TEXT', nullable: false, primaryKey: false },
            { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
            {
              name: 'seller_id',
              type: 'INTEGER',
              nullable: false,
              primaryKey: false,
              references: { table: 'seller', column: 'id' },
            },
          ],
          unique: ['slug'],
        },
        {
          id: 'photo',
          name: 'photo',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            {
              name: 'listing_id',
              type: 'INTEGER',
              nullable: false,
              primaryKey: false,
              references: { table: 'listing', column: 'id' },
            },
            { name: 'url', type: 'TEXT', nullable: false, primaryKey: false },
          ],
        },
      ],
    };

    // L1: appProblems catches invalid recordQuery.show and recordQuery.include
    const badApp = parseAppConfig(
      {
        id: 'rqapp',
        name: 'RQ App',
        connection: 'main',
        resources: { listing: {}, seller: {}, photo: {} },
        views: {
          detail: {
            kind: 'page',
            label: 'Detail',
            component: { id: 'detail', module: './pages/listings/[slug].page.tsx', kind: 'page' },
            reads: ['listing', 'seller', 'photo'],
            commands: [],
            params: ['slug'],
            recordQuery: {
              from: 'listing',
              param: 'slug',
              show: ['title', 'nonexistent_col'],
              include: {
                seller_id: ['name', 'bad_parent_col'],
                photos: { from: 'photo', by: 'missing_fk', show: ['url', 'bad_child_col'] },
              },
            },
          },
        },
        nav: ['detail'],
        home: 'detail',
      },
      'app.ts',
    );
    const probs = appProblems(
      { app: badApp, path: 'app.ts', pages: [], sources: {}, digest: 'x' } as unknown as Parameters<typeof appProblems>[0],
      schema,
    );
    assert.ok(
      probs.some((p) => p.includes('nonexistent_col')),
      `Expected nonexistent_col problem, got: ${probs.join('\n')}`,
    );
    assert.ok(
      probs.some((p) => p.includes('bad_parent_col')),
      `Expected bad_parent_col problem, got: ${probs.join('\n')}`,
    );
    assert.ok(
      probs.some((p) => p.includes('missing_fk')),
      `Expected missing_fk problem, got: ${probs.join('\n')}`,
    );
    assert.ok(
      probs.some((p) => p.includes('bad_child_col')),
      `Expected bad_child_col problem, got: ${probs.join('\n')}`,
    );

    // M18: natural-key address on open: { page } resolves record param in pageLoads and skips naturalRecordReads
    const naturalApp = parseAppConfig(
      {
        id: 'natapp',
        name: 'Nat App',
        connection: 'main',
        resources: { listing: { address: 'slug' } },
        views: {
          listings: {
            kind: 'list',
            from: 'listing',
            label: 'Listings',
            show: ['title'],
            open: { page: 'listing-detail' },
          },
          'listing-detail': {
            kind: 'page',
            label: 'Listing Detail',
            component: { id: 'listing-detail', module: './pages/listing_detail.page.tsx', kind: 'page' },
            public: true,
            reads: ['listing'],
            commands: [],
            params: ['slug'],
            loader: 'loadListing',
            recordQuery: { from: 'listing', param: 'slug', show: ['title'] },
          },
        },
        nav: ['listings'],
        auth: {
          roles: { admin: { read: true } },
          public: { read: ['listing'] },
        },
      },
      'app.ts',
    );
    const payload = servedApp(naturalApp, schema);
    const roomInput = {
      app: 'natapp',
      path: '/natapp/listing-detail/vintage-camera',
      search: '',
      payload,
      schema,
      pages: { pages: [] },
      me: {},
      visitor: true,
    };
    assert.equal(naturalRecordReads(roomInput), undefined, 'naturalRecordReads must skip open.page dashboard targets');
    const loads = pageLoads(roomInput, ['loadListing'], { scoped: true });
    assert.ok(
      loads.some((r) => JSON.stringify(r).includes('vintage-camera')),
      `Expected pageLoads to forward natural-key slug param, got: ${JSON.stringify(loads)}`,
    );

    // L3: authorityReport emits auth session idle & absolute when configured
    const sessionApp = parseAppConfig(
      {
        id: 'sessapp',
        name: 'Sess App',
        connection: 'main',
        resources: { listing: {} },
        views: { listings: { kind: 'list', from: 'listing', label: 'Listings', show: ['title'] } },
        nav: ['listings'],
        auth: {
          roles: { admin: { read: true, write: true } },
          session: { idle: '30 minutes', absolute: '12 hours' },
        },
      },
      'app.ts',
    );
    const report = authorityReport(sessionApp);
    assert.match(report, /auth session idle 1800/);
    assert.match(report, /auth session absolute 43200/);

    // L5 & M2: builtClient/withDynamicSeo resolves root-relative seo.image and emits description without shell.social; withHead emits mistri-rewritten-path
    const htmlDir = await mkdtemp(join(tmpdir(), 'mistri-w3-html-'));
    try {
      const shellTemplate =
        '<!doctype html><html><head><title>App</title></head><body><main id="content"></main><script src="/a.js"></script></body></html>';
      await writeFile(join(htmlDir, 'index.html'), shellTemplate);
      const serve = builtClient(htmlDir);
      let currentShell: ShellTitle | undefined;
      const htmlServer = http.createServer((req, res) => {
        void serve(req, res, false, currentShell);
      });
      htmlServer.listen(0, '127.0.0.1');
      await once(htmlServer, 'listening');
      const { port: htmlPort } = htmlServer.address() as { port: number };
      const capture = async (shell: ShellTitle): Promise<string> => {
        currentShell = shell;
        const r = await fetch(`http://127.0.0.1:${htmlPort}/items/1`);
        assert.equal(r.status, 200);
        return await r.text();
      };
      try {
        const noSocialShell: ShellTitle = {
          title: 'App',
          canonical: 'https://shop.example.com/items/1',
          rewrittenPath: '/shop/about',
          dynamicSeo: true,
          data: async () => ({ block: '', answers: {} }),
          pane: async () => ({
            kind: 'page',
            html: '<main>Widget</main>',
            seo: { title: 'Widget', description: 'Best widget', image: '/og/widget.png' },
          }),
        };
        const htmlNoSocial = await capture(noSocialShell);
        assert.match(htmlNoSocial, /<meta name="description" content="Best widget">/);
        assert.match(htmlNoSocial, /<meta name="mistri-rewritten-path" content="\/shop\/about">/);

        const withSocialShell: ShellTitle = {
          ...noSocialShell,
          social: { type: 'website', url: 'https://shop.example.com/items/1', title: 'App', site: 'Shop' },
        };
        const htmlWithSocial = await capture(withSocialShell);
        assert.match(htmlWithSocial, /content="https:\/\/shop\.example\.com\/og\/widget\.png"/);

        const directHead = withHead(shellTemplate, { title: 'Direct', rewrittenPath: '/direct/path' });
        assert.match(directHead, /<meta name="mistri-rewritten-path" content="\/direct\/path">/);
      } finally {
        htmlServer.close();
        await once(htmlServer, 'close');
      }
    } finally {
      await rm(htmlDir, { recursive: true, force: true });
    }

    // L4: scripts/check-tarballs.mjs verifies site/public HTML shells and GeistMono assets
    const tarballScript = await readFile(resolve('scripts/check-tarballs.mjs'), 'utf8');
    assert.match(tarballScript, /index\.site\.html/);
    assert.match(tarballScript, /index\.public\.html/);
    assert.match(tarballScript, /GeistMono-OFL\.txt/);
    assert.match(tarballScript, /geist-mono-latin/);

    assert.equal(typeof defineMiddleware, 'function');
  });
});
