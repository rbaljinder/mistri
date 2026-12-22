import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { NO_MOUNT } from '../packages/engine/src/shared/mount.js';
import { defineCommand, defineCommands, field } from '../packages/mistri/src/server/commands.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
const defineApp = (raw: unknown) => parseAppConfig(raw, 'test');
import { parseApiListParams } from '../packages/mistri/src/server/api/apiListParams.js';
import { validateApiFilters } from '../packages/mistri/src/server/api/apiTypedFilters.js';
import { postgresSearchSchemaWarnings } from '../packages/mistri/src/server/build/checkExtras.js';
import { defineRoute, defineWebhook, validateAppRoutes, type LoadedAppRoute } from '../packages/mistri/src/server/app/appRoutes.js';
import { createTenantPublicRouteDispatch } from '../packages/mistri/src/server/tenant/tenantPublicRouteDispatch.js';
import { TenantPublicNotFound } from '../packages/mistri/src/server/tenant/tenantPublicReadRuntime.js';
import { createInboundHost, inboundEndpoint } from '../packages/mistri/src/server/jobs/inboundHost.js';
import { defineInbound, defineJobs, hmac, capturedJobModule } from '../packages/mistri/src/server/jobs/jobModule.js';
import { DatabaseSync } from 'node:sqlite';
import { searchCollection } from '../packages/mistri/src/shared/appSearch.js';
import { memorySearchHasCollection, memorySearchProvider } from '../packages/mistri/src/server/app/memorySearch.js';
import { searchAwareAdapter, warmMemorySearch } from '../packages/mistri/src/server/app/appSearchRuntime.js';
import { Registry } from '../packages/engine/src/server/connections.js';

describe('v1.17.0 release verification (Waves 1–4)', () => {
  test('Wave 1.1 (R3): defineCommands adopts foreign command carrying mistri.command.origin and reports clear dual-path error on incompatible object', () => {
    const valid = defineCommand({
      source: 'main',
      target: 'tasks',
      targets: 'none',
      input: { title: field.text() },
      write: ['tasks'],
      async handle() {
        return { ok: true };
      },
    });
    const registry = defineCommands({ createTask: valid });
    assert.ok(registry.createTask);

    // Simulate a foreign command coming from another @mistriwork/mistri copy whose internal WeakMap does not hold it,
    // carrying Symbol.for('mistri.command.origin') so the host reports a clear duplicate-install diagnostic.
    const foreign = Object.freeze({
      [Symbol.for('mistri.command.origin')]: '/other/node_modules/@mistriwork/mistri/dist/server/commands/businessCommands.js',
    });
    assert.throws(
      () => defineCommands({ broken: foreign as never }),
      (error: unknown) =>
        error instanceof Error &&
        /another copy of @mistriwork\/mistri/.test(error.message) &&
        /\/other\/node_modules\/@mistriwork\/mistri/.test(error.message),
    );
  });

  test('Wave 1.3 (Issue 6): memory search auto-warms transparently and collapses multi-field OR contains into ranked search', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-v1170-memsearch-'));
    const dbPath = join(dir, 'demo.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL);`);
    seed.exec(
      `INSERT INTO customers (id, name, city) VALUES (1, 'Acme Corp', 'Austin'), (2, 'Austin Works', 'Denver'), (3, 'Beta LLC', 'Miami');`,
    );
    seed.close();
    const registry = new Registry();
    const adapter = new SqliteAdapter(dbPath);
    try {
      const added = registry.add({ name: 'demo', url: dbPath, source: 'config' });
      const app = defineApp({
        id: 'demosearch',
        name: 'Demo Search',
        connection: 'demo',
        home: 'customers',
        nav: ['customers'],
        resources: {
          customers: {
            search: { connection: 'memory', fields: ['name', 'city'] },
          },
        },
        views: {
          customers: { kind: 'list', from: 'customers' },
        },
      });
      await warmMemorySearch(registry, app, added.id);
      const prefix = memorySearchProvider.index('memory')!.collectionPrefix;
      assert.equal(memorySearchHasCollection(searchCollection(prefix, 'demosearch', 'customers')), true);

      const schema = await adapter.introspect();
      const aware = searchAwareAdapter(adapter, {
        registry,
        schema,
        connection: added.id,
        appHosts: [{ app: { app } }] as never,
        onFallback: () => {},
      });
      const res = await aware.query({
        table: 'customers',
        limit: 50,
        offset: 0,
        filter: {
          groups: [[{ column: 'name', op: 'contains', value: 'austin' }], [{ column: 'city', op: 'contains', value: 'austin' }]],
        },
      });
      assert.equal(res.rows.length, 2);
      assert.deepEqual(res.rows.map((r) => r.id).sort(), [1, 2]);
    } finally {
      await registry.closeAll();
      await adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Wave 4a: REST [gt]/[gte]/[lt]/[lte] bracket filters validate on comparable columns and reject text/boolean columns', () => {
    const schema: DatabaseSchema = {
      dialect: 'postgres',
      label: 'test',
      readAt: '2026-12-19T00:00:00.000Z',
      tables: [
        {
          id: 'public.checks',
          schema: 'public',
          name: 'checks',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'latency_ms', type: 'integer', nullable: false, primaryKey: false },
            { name: 'started_at', type: 'timestamp with time zone', nullable: false, primaryKey: false },
            { name: 'name', type: 'text', nullable: false, primaryKey: false },
            { name: 'ok', type: 'boolean', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const exposure = {
      id: 'list:checks',
      kind: 'list' as const,
      resource: 'public.checks',
      fields: ['id', 'latency_ms', 'started_at', 'name', 'ok'],
      filters: ['id', 'latency_ms', 'started_at', 'name', 'ok'],
      sorts: ['id', 'latency_ms', 'started_at'],
      primaryKey: ['id'],
      path: '/checks',
      roles: ['viewer'],
    };

    const parsed = parseApiListParams(
      'latency_ms[gt]=100&latency_ms[lte]=500&started_at[gte]=2026-01-01T00:00:00Z&started_at[lt]=2026-02-01T00:00:00Z',
      exposure,
    );
    const typed = validateApiFilters(parsed.filters, exposure as never, schema, { integers: 'number' });
    assert.deepEqual(typed.predicates, [
      { field: 'latency_ms', kind: 'gt', value: 100 },
      { field: 'latency_ms', kind: 'lte', value: 500 },
      { field: 'started_at', kind: 'gte', value: '2026-01-01T00:00:00Z' },
      { field: 'started_at', kind: 'lt', value: '2026-02-01T00:00:00Z' },
    ]);

    // Text and boolean columns reject ordering brackets.
    const badText = parseApiListParams('name[gte]=a', exposure);
    assert.throws(() => validateApiFilters(badText.filters, exposure as never, schema, { integers: 'number' }), TypeError);
    const badBool = parseApiListParams('ok[gt]=false', exposure);
    assert.throws(() => validateApiFilters(badBool.filters, exposure as never, schema, { integers: 'number' }), TypeError);
  });

  test('Wave 4a: postgresSearchSchemaWarnings warns on Tenant App without schema: "mistri_search" and stays quiet when set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-v1170-pgsearch-warn-'));
    try {
      const serverFile = join(dir, 'server.ts');
      writeFileSync(
        serverFile,
        `import { postgresSearch } from '@mistriwork/search-postgres';\nconst search = postgresSearch([{ name: 's', url: process.env.DATABASE_URL! }]);\n`,
      );
      const fakeLoaded = { app: { auth: { rows: 'tenant', roles: {} } }, modules: [] } as never;
      const warnings = await postgresSearchSchemaWarnings(fakeLoaded, dir);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!.message, /postgres-search-shared-schema/);

      writeFileSync(
        serverFile,
        `import { postgresSearch } from '@mistriwork/search-postgres';\nconst search = postgresSearch([{ name: 's', url: process.env.DATABASE_URL!, schema: 'mistri_search' }]);\n`,
      );
      const quiet = await postgresSearchSchemaWarnings(fakeLoaded, dir);
      assert.equal(quiet.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Wave 4b: validateAppRoutes allows public, mutating, signed-in, and webhook routes on Tenant Apps while enforcing role grants', () => {
    const tenantApp = defineApp({
      id: 'status',
      name: 'Status',
      sources: { main: { connection: 'main' } },
      home: 'monitors',
      nav: ['monitors'],
      auth: {
        rows: 'tenant',
        tenancy: { label: 'Tenant', profile: 'tenant_profile', platform: { label: 'Platform' } },
        roles: {
          admin: { realm: 'tenant', read: ['monitors'], write: ['monitors'] },
        },
        public: { read: ['monitors'] },
      },
      resources: {
        tenant_profile: { owner: 'platform' },
        monitors: { access: 'write', owner: 'tenant' },
      },
      views: { monitors: { kind: 'list', from: 'monitors', realm: 'tenant' } },
    });

    const publicSvg: LoadedAppRoute = {
      file: 'routes/badge.svg.route.ts',
      pattern: '/badge.svg',
      segments: [{ kind: 'static', value: 'badge.svg' }],
      route: defineRoute({
        methods: ['GET'],
        auth: 'public',
        reads: ['monitors'],
        handle: () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }),
      }),
    };
    assert.doesNotThrow(() => validateAppRoutes([publicSvg], tenantApp, 'status'));

    const postRoute: LoadedAppRoute = {
      file: 'routes/ping.route.ts',
      pattern: '/ping',
      segments: [{ kind: 'static', value: 'ping' }],
      route: defineRoute({
        methods: ['POST'],
        auth: 'public',
        handle: () => ({ ok: true }),
      }),
    };
    assert.doesNotThrow(() => validateAppRoutes([postRoute], tenantApp, 'status'));

    const signedInRoute: LoadedAppRoute = {
      file: 'routes/private.route.ts',
      pattern: '/private',
      segments: [{ kind: 'static', value: 'private' }],
      route: defineRoute({
        methods: ['GET'],
        auth: 'signedIn',
        handle: () => ({ ok: true }),
      }),
    };
    assert.doesNotThrow(() => validateAppRoutes([signedInRoute], tenantApp, 'status'));

    const webhookRoute: LoadedAppRoute = {
      file: 'routes/hook.route.ts',
      pattern: '/hook',
      segments: [{ kind: 'static', value: 'hook' }],
      route: defineWebhook({
        verify: { hmac: 'sha256', header: 'x-sig', secret: 'SECRET' },
        handle: () => ({ ok: true }),
      }),
    };
    assert.doesNotThrow(() => validateAppRoutes([webhookRoute], tenantApp, 'status'));

    const badRoleRoute: LoadedAppRoute = {
      file: 'routes/bad.route.ts',
      pattern: '/bad',
      segments: [{ kind: 'static', value: 'bad' }],
      route: defineRoute({
        methods: ['GET'],
        auth: { roles: ['nonexistent'] },
        handle: () => ({ ok: true }),
      }),
    };
    assert.throws(() => validateAppRoutes([badRoleRoute], tenantApp, 'status'), /unknown role/i);
  });

  test('Wave 4b: Tenant public custom route dispatches via pathPrefix, custom domain host, and ?via= with strict tenant fencing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-v1170-tenant-route-'));
    const dbPath = join(dir, 'app.db');
    const seed = new DatabaseSync(dbPath);
    seed.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);`);
    seed.exec(`INSERT INTO customers (id, name) VALUES (1, 'Acme'), (2, 'Bravo');`);
    seed.close();
    const adapter = new SqliteAdapter(dbPath);
    const schema = await adapter.introspect();
    const tenantApp = defineApp({
      id: 'thump',
      name: 'Thump',
      sources: { main: { connection: 'main' } },
      home: 'customers',
      nav: ['customers'],
      auth: {
        rows: 'tenant',
        tenancy: { label: 'Tenant', profile: 'tenant_profile', platform: { label: 'Platform' } },
        roles: { admin: { realm: 'tenant', read: ['customers'], write: ['customers'] } },
        public: { read: ['customers'] },
      },
      resources: {
        tenant_profile: { owner: 'platform' },
        customers: { access: 'write', owner: 'tenant' },
      },
      views: { customers: { kind: 'list', from: 'customers', realm: 'tenant' } },
    });
    const routes: LoadedAppRoute[] = [
      {
        file: 'routes/badge/[slug].svg.route.ts',
        pattern: '/badge/[slug].svg',
        segments: [
          { kind: 'static', value: 'badge' },
          { kind: 'param', value: 'slug' },
        ],
        route: defineRoute({
          methods: ['GET'],
          auth: 'public',
          reads: ['customers'],
          cache: { fresh: '30 seconds' },
          async handle(ctx) {
            const rows = await (
              ctx.db as unknown as { customers: { where(q: Record<string, unknown>): Promise<unknown[]> } }
            ).customers.where({});
            return new Response(`<svg data-tenant="${ctx.tenantId}" data-slug="${ctx.params.slug}" data-count="${rows.length}"/>`, {
              headers: { 'content-type': 'image/svg+xml' },
            });
          },
        }),
      },
    ];
    const pubAddr = 'acme_public_status_page_01';
    const tenantsByAddress: Record<string, string> = { [pubAddr]: 'acme' };
    const bound: { host: string; port: number; allowsHost: (h: string) => boolean } = {
      host: '127.0.0.1',
      port: 0,
      allowsHost: (h) => h === 'status.acme.test',
    };
    const dispatch = createTenantPublicRouteDispatch({
      app: tenantApp,
      routes,
      policy: { public: { address: 'slug', pathPrefix: 'status' } },
      mount: NO_MOUNT,
      mappedHost: (req) =>
        req.headers.host === 'status.acme.test' ? ({ app: 'thump', tenant: 'acme', host: 'status.acme.test' } as never) : undefined,
      bound,
      now: () => Date.now(),
      assertActive: () => {},
      withPublicContext: async (placement, run) => {
        const tenantId = 'tenant' in placement ? placement.tenant : tenantsByAddress[placement.address];
        if (!tenantId) throw new TenantPublicNotFound();
        return run({
          principal: { tenantId, roles: [] },
          schema,
          data: {
            query: (...args: Parameters<typeof adapter.query>) => adapter.query(...args),
            count: (...args: Parameters<typeof adapter.count>) => adapter.count(...args),
            runView: (...args: Parameters<typeof adapter.runView>) => adapter.runView(...args),
            countView: (...args: Parameters<typeof adapter.countView>) => adapter.countView(...args),
            runBreakdown: (...args: Parameters<typeof adapter.runBreakdown>) => adapter.runBreakdown(...args),
            countBreakdown: (...args: Parameters<typeof adapter.countBreakdown>) => adapter.countBreakdown(...args),
          },
          grants: { read: new Set(['customers']), write: new Set(), columns: new Map(), hidden: new Map() },
        } as never);
      },
    });

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await dispatch.handle(req, res, url.pathname, url)) return;
      res.writeHead(404);
      res.end('fallthrough');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    bound.port = port;
    try {
      // 1. Declarative pathPrefix placement (/status/<address>/badge/api)
      const slugRes = await fetch(`http://127.0.0.1:${port}/status/${pubAddr}/badge/api`);
      assert.equal(slugRes.status, 200);
      assert.equal(slugRes.headers.get('content-type'), 'image/svg+xml');
      assert.match(slugRes.headers.get('cache-control') ?? '', /s-maxage=30/);
      const svgText = await slugRes.text();
      assert.match(svgText, /data-tenant="acme"/);
      assert.match(svgText, /data-slug="api"/);
      assert.match(svgText, /data-count="2"/);

      // 2. Verified custom domain placement (Host: status.acme.test -> /badge/web)
      const hostRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        import('node:http').then(({ request }) => {
          const r = request({ host: '127.0.0.1', port, path: '/badge/web', headers: { host: 'status.acme.test' } }, (resp) => {
            const chunks: Buffer[] = [];
            resp.on('data', (c) => chunks.push(c));
            resp.on('end', () => resolve({ status: resp.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          });
          r.on('error', reject);
          r.end();
        });
      });
      assert.equal(hostRes.status, 200);
      assert.match(hostRes.body, /data-tenant="acme"/);
      assert.match(hostRes.body, /data-slug="web"/);

      // 3. Unknown slug -> 404 without leaking tenant existence
      const unknownRes = await fetch(`http://127.0.0.1:${port}/status/no_such_tenant_address_001/badge/api`);
      assert.equal(unknownRes.status, 404);

      // 4. Authorization header rejected on public route -> 403
      const authRes = await fetch(`http://127.0.0.1:${port}/status/${pubAddr}/badge/api`, {
        headers: { authorization: 'Bearer secret' },
      });
      assert.equal(authRes.status, 403);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Wave 4b: tenant-resolving defineInbound verifies HMAC first, resolves tenant from payload/headers at POST /api/inbound/{name}, and rejects bad signatures or inactive tenants', async () => {
    const secret = 'super-shared-webhook-secret';
    const env = { ...process.env, HOOK_SECRET: secret };
    const mod = defineJobs(
      {},
      {
        principals: { ingest: { roles: ['service'] } },
        inbound: {
          heartbeat: defineInbound({
            verify: hmac({
              secret: 'HOOK_SECRET',
              signature: { header: 'x-sig', prefix: 'sha256=' },
              timestamp: { header: 'x-ts', window: '5 minutes' },
            }),
            runAs: 'ingest',
            command: 'recordPing',
            tenant: (body) => (typeof body?.tenantId === 'string' ? body.tenantId : undefined),
            key: (body) => body.deliveryId,
            input: (body) => ({ monitor: body.monitor }),
          }),
        },
      },
    );
    const captured = capturedJobModule(mod);
    const endpoint = inboundEndpoint(captured.inbound.get('heartbeat')!, env);
    assert.equal(endpoint.resolvesTenant, true);

    const seen = new Set<string>();
    const activeTenants = new Set(['acme']);
    const boundCalls: Array<{ endpoint: string; tenant: string }> = [];
    const nowMs = 1_700_000_000_000;
    const host = createInboundHost({
      endpoints: [endpoint],
      appId: 'thump',
      principals: captured.principals,
      tenants: true,
      active: async (t) => activeTenants.has(t),
      now: () => nowMs,
      deliveries: {
        firstSeen: async (_app, key) => {
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        },
        forgetSeen: async (_app, key) => {
          seen.delete(key);
        },
      },
      bind: async ({ endpoint: ep, tenant }) => {
        boundCalls.push({ endpoint: ep, tenant });
        return {
          binding: {
            authorize: () => ({ id: 'recordPing', version: 1, input: {}, writes: [], handle: async () => ({}) }),
            execute: async () => ({ status: 'applied', result: {} }),
          },
          release: () => {},
        } as never;
      },
    });

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await host.handle(req, res, url)) return;
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    const sign = (body: string, tsSec: number, key = secret) =>
      `sha256=${createHmac('sha256', key).update(`${tsSec}.${body}`).digest('hex')}`;
    const ts = Math.floor(nowMs / 1000);

    try {
      // 1. Bad signature -> 401 before tenant lookup
      const badBody = JSON.stringify({ tenantId: 'acme', deliveryId: 'd1', monitor: 'api' });
      const badRes = await fetch(`http://127.0.0.1:${port}/api/inbound/heartbeat`, {
        method: 'POST',
        headers: { 'x-ts': String(ts), 'x-sig': sign(badBody, ts, 'wrong-secret') },
        body: badBody,
      });
      assert.equal(badRes.status, 401);
      assert.equal(boundCalls.length, 0);

      // 2. Valid signature, inactive/unknown tenant -> 404
      const ghostBody = JSON.stringify({ tenantId: 'ghost', deliveryId: 'd2', monitor: 'api' });
      const ghostRes = await fetch(`http://127.0.0.1:${port}/api/inbound/heartbeat`, {
        method: 'POST',
        headers: { 'x-ts': String(ts), 'x-sig': sign(ghostBody, ts) },
        body: ghostBody,
      });
      assert.equal(ghostRes.status, 404);
      assert.equal(boundCalls.length, 0);

      // 3. Extra tenant path segment refused on tenant-resolving endpoint -> 404 (no two-tenant ambiguity)
      const dupRes = await fetch(`http://127.0.0.1:${port}/api/inbound/heartbeat/acme`, {
        method: 'POST',
        headers: { 'x-ts': String(ts), 'x-sig': sign(badBody, ts) },
        body: badBody,
      });
      assert.equal(dupRes.status, 404);

      // 4. Valid signature + active tenant -> resolves tenant 'acme' and invokes bind for 'acme'
      const goodRes = await fetch(`http://127.0.0.1:${port}/api/inbound/heartbeat`, {
        method: 'POST',
        headers: { 'x-ts': String(ts), 'x-sig': sign(badBody, ts) },
        body: badBody,
      });
      assert.equal(boundCalls.length, 1);
      assert.deepEqual(boundCalls[0], { endpoint: 'heartbeat', tenant: 'acme' });
      assert.ok([204, 400, 500].includes(goodRes.status));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
