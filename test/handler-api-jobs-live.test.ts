/**
 * Embedded `createHandler` App API + `apiBasePath`, `jobsMode` + `handler.runJob`,
 * `handler.notifyChange` out-of-band SSE live sync (standalone + tenant isolation),
 * and standalone tenant host routing (`hosts`).
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from '../packages/engine/src/server/cli/args.js';
import { apiReadStartupOptions, apiServingLine } from '../packages/engine/src/server/cli/startupOptions.js';
import { createHandler, type Handler } from '../packages/mistri/src/server/handler.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import { issueSqliteApiToken } from '../packages/mistri/src/server/auth/sqliteApiTokenMaintenance.js';
import { captureAuthStoreExclusion } from '../packages/mistri/src/server/auth/sqliteStoreIdentity.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { provisionSqliteLiveChange } from '../packages/mistri/src/adapters/live/sqliteLiveChange.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import { loadBusinessCommands } from '../packages/mistri/src/server/commands/businessCommandLoader.js';
import { createSqliteTenantAdministration, provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { DEPOT_ROWS, DEPOT_STORE, DEPOT_TABLE, ROOT, SESSION_SECRET, writeDepotApp } from './appApiCli.js';

process.env.BETTER_AUTH_SECRET = SESSION_SECRET;
process.env.MISTRI_OPEN = '0';

const work = mkdtempSync(join(tmpdir(), 'mistri-handler-api-jobs-live-'));
process.env.XDG_CONFIG_HOME = join(work, 'xdg');
mkdirSync(join(work, 'node_modules', '@mistriwork'), { recursive: true });
symlinkSync(join(ROOT, 'packages', 'mistri'), join(work, 'node_modules', '@mistriwork', 'mistri'), 'dir');
after(() => rmSync(work, { recursive: true, force: true }));

const captureStderr = async <T>(run: () => Promise<T>): Promise<{ result: T; stderr: string[] }> => {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const result = await run();
    return { result, stderr: lines };
  } finally {
    console.error = orig;
  }
};

const listenNode = async (server: Server): Promise<{ origin: string; port: number }> => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, port };
};

describe('CLI options & loopback network detection (Item #4)', () => {
  test('apiReadStartupOptions treats loopback allowedHosts as loopback, non-loopback as network', () => {
    const api = { integers: 'decimal-string' as const, requestsPerMinute: 120 };
    const loopOpts = parseArgs([
      '--host',
      '127.0.0.1',
      '--allowed-host',
      'localhost:3000',
      '--allowed-host',
      '127.0.0.1:4111',
      '--allowed-host',
      '[::1]:3000',
      '--allowed-host',
      '::1',
    ]);
    const loopResult = apiReadStartupOptions(loopOpts, api);
    assert.equal(loopResult?.network, undefined, 'loopback allowedHosts must not set network: true');

    const netOpts = parseArgs(['--host', '127.0.0.1', '--allowed-host', 'localhost:3000', '--allowed-host', 'api.example.test']);
    const netResult = apiReadStartupOptions(netOpts, api);
    assert.equal(netResult?.network, true, 'non-loopback allowedHosts must set network: true');
  });

  test('parseArgs reads --api-base-path and apiServingLine reflects effective apiBasePath', () => {
    const parsed = parseArgs(['--base-path', '/app', '--api-base-path', '/']);
    assert.equal(parsed.basePath, '/app');
    assert.equal(parsed.apiBasePath, '/');

    const rootLine = apiServingLine(
      { name: 'Notes', id: 'notes', api: { version: 1, explorer: true } },
      { requestsPerMinute: 60 },
      false,
      '',
    );
    assert.match(
      rootLine,
      /API at \/api\/apps\/notes\/v1 \(MCP at \/api\/apps\/notes\/v1\/\$mcp, Explorer at \/api\/apps\/notes\/v1\/\$docs\)/,
    );

    const prefixedLine = apiServingLine(
      { name: 'Notes', id: 'notes', api: { version: 2 } },
      { requestsPerMinute: 60, network: true },
      true,
      '/ext',
    );
    assert.match(prefixedLine, /API at \/ext\/api\/apps\/notes\/v2 \(MCP at \/ext\/api\/apps\/notes\/v2\/\$mcp\) beyond loopback/);
  });

  test('createHandler validates api, apiBasePath, jobsMode, and hosts synchronously', () => {
    const config = join(work, 'val.json');
    writeFileSync(config, '{"connections":[]}');
    const make = (over: Record<string, unknown>) => () =>
      createHandler({ config, basePath: '/crm', publicOrigin: 'https://a.test', ...over } as never);
    assert.throws(make({ api: 'yes' }), /api must be a boolean/);
    assert.throws(make({ apiBasePath: '/bad path' }), /apiBasePath/);
    assert.throws(make({ jobsMode: 'invalid' }), /jobsMode must be "auto", "manual", or "disabled"/);
    assert.throws(make({ hosts: { badKey: true } }), /hosts takes/);
    assert.throws(make({ hosts: { domain: '' } }), /hosts\.domain/);
  });
});

describe('createHandler App API + apiBasePath + startup warning (standalone App)', () => {
  const setupStandaloneApi = async (
    name: string,
    options: { network?: true; apiBasePath?: string; api?: boolean; publicOrigin?: string } = {},
  ) => {
    const dir = join(work, `standalone-${name}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, 'notes.db');
    const authStore = join(dir, 'auth.db');
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO note (id, body) VALUES (1, 'hello api');");
    db.close();
    const appDir = join(dir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        id: 'notes',
        name: 'Notes',
        connection: 'notes',
        auth: {
          providers: ['email'],
          store: authStore,
          roles: { reader: { read: true } },
        },
        resources: { note: {} },
        views: { notes: { kind: 'list', from: 'note' } },
        home: 'notes',
        nav: ['notes'],
        api: {
          version: 1,
          roles: ['reader'],
          integers: 'decimal-string',
          requestsPerMinute: 200,
          ...(options.network ? { network: true } : {}),
          resources: { note: { fields: ['id', 'body'], sorts: ['id'] } },
        },
      }),
    );
    const configPath = join(dir, 'mistri.json');
    writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'notes', url: dbPath }] }));
    process.env.MISTRI_AUTH_ADMIN_EMAIL = 'admin@example.test';
    process.env.MISTRI_AUTH_ADMIN_PASSWORD = 'admin-password-1';
    const loaded = await loadApp(appDir);
    const auth = await createAppAuth(loaded, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] });
    await auth.close();
    const exclusions = [captureAuthStoreExclusion(dbPath)];
    const storeId = randomUUID();
    provisionSqliteApiTokenStore(authStore, { appId: 'notes', storeId, exclusions });
    const authDb = new DatabaseSync(authStore);
    const userRow = authDb.prepare('SELECT id FROM user LIMIT 1').get() as { id: string };
    authDb.prepare('UPDATE user SET role = ? WHERE id = ?').run('reader', userRow.id);
    authDb.close();
    const adapter = new SqliteAdapter(dbPath);
    const schema = await adapter.introspect();
    await adapter.close();
    const issued = issueSqliteApiToken(
      authStore,
      loaded.app,
      schema,
      {
        storeId,
        exclusions,
        subjectId: userRow.id,
        actorId: userRow.id,
        roles: ['reader'],
        label: 'test-token',
        expiresAt: Date.now() + 3_600_000,
      },
      Date.now(),
    );
    delete process.env.MISTRI_AUTH_ADMIN_EMAIL;
    delete process.env.MISTRI_AUTH_ADMIN_PASSWORD;
    return { configPath, appDir, token: issued.token };
  };

  test('serves App API by default under basePath and at root when apiBasePath is ""', async () => {
    const fixture = await setupStandaloneApi('root-api', { network: true });
    const handler = createHandler({
      config: fixture.configPath,
      app: fixture.appDir,
      basePath: '/crm',
      apiBasePath: '',
      publicOrigin: 'https://shop.test',
    });
    try {
      await handler.ready;
      // Browser routes live under /crm
      const appResp = await handler.fetch(new Request('https://shop.test/crm/api/whoami'));
      assert.equal(appResp.status, 200);
      // App API lives at root /api/apps/notes/v1/note
      const apiResp = await handler.fetch(
        new Request('https://shop.test/api/apps/notes/v1/note', {
          headers: { authorization: `Bearer ${fixture.token}` },
        }),
      );
      assert.equal(apiResp.status, 200, await apiResp.clone().text());
      const body = (await apiResp.json()) as { items: Array<{ id: string; body: string }> };
      assert.deepEqual(body.items, [{ id: '1', body: 'hello api' }]);
      // Unrelated root paths are NOT claimed by mistri
      const other = await handler.fetch(new Request('https://shop.test/other-host-route'));
      assert.equal(other.status, 404);
    } finally {
      await handler.close();
    }
  });

  test('loopback publicOrigin serves App API over handler.node without requiring api.network: true', async () => {
    const fixture = await setupStandaloneApi('loopback-api', { network: undefined });
    let handler!: Handler;
    const host = createServer((req, res) => handler.node(req, res));
    const { origin, port } = await listenNode(host);
    handler = createHandler({
      config: fixture.configPath,
      app: fixture.appDir,
      basePath: '/crm',
      publicOrigin: `http://localhost:${port}`,
    });
    try {
      await handler.ready;
      const resp = await fetch(`${origin}/crm/api/apps/notes/v1/note`, {
        headers: { host: `localhost:${port}`, authorization: `Bearer ${fixture.token}` },
      });
      assert.equal(resp.status, 200, await resp.clone().text());
      const body = (await resp.json()) as { items: Array<{ id: string; body: string }> };
      assert.deepEqual(body.items, [{ id: '1', body: 'hello api' }]);
    } finally {
      host.closeAllConnections();
      host.close();
      await handler.close();
    }
  });

  test('api: false disables App API and emits a clear startup warning', async () => {
    const fixture = await setupStandaloneApi('disabled-api', { network: true });
    let handler!: Handler;
    const { stderr } = await captureStderr(async () => {
      handler = createHandler({
        config: fixture.configPath,
        app: fixture.appDir,
        basePath: '/crm',
        publicOrigin: 'https://shop.test',
        api: false,
      });
      await handler.ready;
    });
    try {
      assert.ok(
        stderr.some((line) => /warning:.*"Notes" declares an api block, but the App API is disabled \(api: false/.test(line)),
        `expected startup warning, got:\n${stderr.join('\n')}`,
      );
      const resp = await handler.fetch(
        new Request('https://shop.test/crm/api/apps/notes/v1/note', {
          headers: { authorization: `Bearer ${fixture.token}` },
        }),
      );
      assert.notEqual(resp.status, 200);
    } finally {
      await handler.close();
    }
  });
});

describe('createHandler App API + apiBasePath + notifyChange + hosts (tenant App)', () => {
  test('serves tenant App API at apiBasePath "", isolates notifyChange SSE by tenant, and routes standalone hosts', async () => {
    const dir = join(work, 'tenant-all');
    mkdirSync(dir, { recursive: true });
    const business = join(dir, 'business.db');
    const authStore = join(dir, 'auth.db');
    const physical = 'physical_item';
    const db = new DatabaseSync(business);
    db.exec(`${DEPOT_TABLE(physical)}; ${DEPOT_ROWS(physical)}`);
    db.close();
    migrateSqliteCommandJournal(business);
    const store = { appId: 'depot', source: { id: 'business', connection: 'data' }, storeId: DEPOT_STORE };
    provisionSqliteTenantStore(business, store);
    provisionSqliteLiveChange(business);

    const written = writeDepotApp(dir, {
      business,
      authStore,
      physical,
      live: true,
      api: {
        version: 1,
        network: true,
        roles: ['member'],
        integers: 'decimal-string',
        requestsPerMinute: 500,
        resources: { item: { fields: ['id', 'name'], sorts: ['id'] } },
      },
    });
    // Enable open signUp + public read so we can test both signed-in tenant API/SSE and standalone host routing
    const appJsonPath = join(written.appDir, 'app.json');
    const appDef = JSON.parse(await (await import('node:fs/promises')).readFile(appJsonPath, 'utf8')) as Record<string, unknown>;
    (appDef.auth as Record<string, unknown>).signUp = 'open';
    writeFileSync(appJsonPath, JSON.stringify(appDef));
    writeFileSync(join(written.appDir, 'authority.lock'), (await loadApp(written.appDir, { lock: 'report' })).authority!.report);
    (await createAppAuth(await loadApp(written.appDir), { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] })).close();
    provisionSqliteApiTokenStore(authStore, {
      appId: 'depot',
      storeId: randomUUID(),
      exclusions: [captureAuthStoreExclusion(business)],
    });

    const businessDb = new DatabaseSync(business);
    const administer = async (run: (admin: ReturnType<typeof createSqliteTenantAdministration>) => Promise<void> | void) => {
      const ops = new TransactionOperations();
      businessDb.exec('BEGIN IMMEDIATE');
      try {
        await run(createSqliteTenantAdministration(businessDb, ops, store));
        await ops.finish();
        businessDb.exec('COMMIT');
      } catch (error) {
        await ops.finish().catch(() => {});
        businessDb.exec('ROLLBACK');
        throw error;
      }
    };
    await administer(async (admin) => {
      await admin.putPlatform({ status: 'active', expectedVersion: null });
      await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
      await admin.putTenant({ tenantId: 'south', status: 'active', expectedVersion: null });
    });

    const publicOrigin = 'https://tenants.example.test';
    const handler = createHandler({
      config: written.config,
      app: written.appDir,
      policy: written.policy,
      basePath: '/crm',
      apiBasePath: '',
      publicOrigin,
      hosts: {
        domain: 'tenants.example.test',
        mappings: [{ host: 'north.custom.test', tenant: 'north' }],
      },
    });
    try {
      await handler.ready;

      // 1. Standalone host router admits mapped tenant host and refuses unknown hosts
      const mappedWho = await handler.fetch(new Request('https://north.custom.test/crm/api/whoami?app=depot'));
      assert.equal(mappedWho.status, 200, await mappedWho.clone().text());
      const evilWho = await handler.fetch(new Request('https://evil.test/crm/api/whoami?app=depot'));
      assert.equal(evilWho.status, 403);

      // 2. Sign up Alice (north) and Bob (south), grant memberships, open contexts
      const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
        const res = await handler.fetch(
          new Request(`${publicOrigin}${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { origin: publicOrigin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
        const raw = await res.text();
        return { status: res.status, headers: res.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
      };
      const signUp = async (who: string) => {
        const res = await call('/crm/api/auth/sign-up/email', {
          name: who,
          email: `${who}@example.test`,
          password: 'Strong-password-123!',
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const cookie = res.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join('; ');
        return { id: String((res.body.user as { id: string }).id), cookie };
      };
      const alice = await signUp('alice');
      const bob = await signUp('bob');
      await administer(async (admin) => {
        await admin.putMembership({
          tenantId: 'north',
          accountId: alice.id,
          membershipId: `m-${alice.id}`,
          status: 'active',
          roles: ['member'],
          validUntil: Date.now() + 3_600_000,
          expectedVersion: null,
        });
        await admin.putMembership({
          tenantId: 'south',
          accountId: bob.id,
          membershipId: `m-${bob.id}`,
          status: 'active',
          roles: ['member'],
          validUntil: Date.now() + 3_600_000,
          expectedVersion: null,
        });
      });

      const openContext = async (person: { id: string; cookie: string }, tenant: string) => {
        const baseHeaders = { cookie: person.cookie, 'x-mistri-account': person.id };
        const opened = await call(`/crm/api/tenant/context/open?app=depot&tenant=${tenant}`, {}, baseHeaders);
        assert.equal(opened.status, 200, JSON.stringify(opened.body));
        return {
          ...baseHeaders,
          'x-mistri-tab': String(opened.body.tabId),
          'x-mistri-context': String(opened.body.context),
          'x-mistri-lease-revision': String(opened.body.revision),
        };
      };
      const aliceCtx = await openContext(alice, 'north');
      const bobCtx = await openContext(bob, 'south');

      // 3. Issue a scoped API token for Alice (north) and query App API at root apiBasePath ""
      const issued = await call('/crm/api/tokens/issue?app=depot&tenant=north', { label: 'embed-api', days: 7 }, aliceCtx);
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      const token = String(issued.body.token);
      const apiRes = await handler.fetch(
        new Request(`${publicOrigin}/api/apps/depot/v1/item?sort=id`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      assert.equal(apiRes.status, 200, await apiRes.clone().text());
      const items = ((await apiRes.json()) as { items: Array<{ id: string }> }).items.map((r) => r.id);
      assert.deepEqual(items, ['north-1', 'north-2'], 'tenant API returns only north items');

      // 4. notifyChange requires tenantId on tenant-owned table
      await assert.rejects(() => handler.notifyChange({ table: 'item', keys: [{ id: 'north-1' }] }), /tenantId is required/);

      // 5. Tenant SSE live isolation: notifyChange for 'north' wakes Alice and NOT Bob
      const northAbort = new AbortController();
      const southAbort = new AbortController();
      const northStream = await handler.fetch(
        new Request(`${publicOrigin}/crm/api/live?app=depot&tenant=north`, {
          headers: { origin: publicOrigin, ...aliceCtx },
          signal: northAbort.signal,
        }),
      );
      const southStream = await handler.fetch(
        new Request(`${publicOrigin}/crm/api/live?app=depot&tenant=south`, {
          headers: { origin: publicOrigin, ...bobCtx },
          signal: southAbort.signal,
        }),
      );
      assert.equal(northStream.status, 200);
      assert.equal(southStream.status, 200);

      const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, pattern: RegExp, timeoutMs = 4000) => {
        const decoder = new TextDecoder();
        let acc = '';
        const deadline = Date.now() + timeoutMs;
        while (!pattern.test(acc) && Date.now() < deadline) {
          const race = await Promise.race([
            reader.read(),
            new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), Math.max(50, deadline - Date.now()))),
          ]);
          if (race === 'timeout' || race.done) break;
          acc += decoder.decode(race.value, { stream: true });
        }
        return acc;
      };
      const northReader = northStream.body!.getReader();
      const southReader = southStream.body!.getReader();
      try {
        assert.match(await readUntil(northReader, /event: hello/), /event: hello/);
        assert.match(await readUntil(southReader, /event: hello/), /event: hello/);

        // Out-of-band direct DB write + notifyChange for tenant 'north' only
        businessDb.prepare(`UPDATE "${physical}" SET name = 'Updated North' WHERE id = 'north-1'`).run();
        await handler.notifyChange({ table: 'item', tenantId: 'north', keys: [{ id: 'north-1' }], kind: 'update', columns: ['name'] });

        const northEvents = await readUntil(northReader, /event: change/);
        assert.match(northEvents, /event: change\ndata: .*"item":/, 'north subscriber must wake on north notifyChange');

        const southEvents = await readUntil(southReader, /event: change/, 400);
        assert.doesNotMatch(southEvents, /event: change/, 'south subscriber must NOT receive north changes');
      } finally {
        northAbort.abort();
        southAbort.abort();
        await Promise.allSettled([northReader.cancel(), southReader.cancel()]);
      }
    } finally {
      businessDb.close();
      await handler.close();
    }
  });
});

describe('jobsMode + handler.runJob (Item #7) & standalone notifyChange (Item #8)', () => {
  test('standalone App: jobsMode manual/disabled, runJob executes on demand, and notifyChange wakes SSE', async () => {
    const dir = join(work, 'jobs-live');
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, 'work.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE item (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
      INSERT INTO item (name) VALUES ('initial');
    `);
    db.close();
    migrateSqliteCommandJournal(dbPath);
    provisionSqliteLiveChange(dbPath);

    const appDir = join(dir, 'app');
    const authStore = join(dir, 'auth.db');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        id: 'work',
        name: 'Work',
        connection: 'work',
        live: true,
        auth: {
          providers: ['email'],
          store: authStore,
          public: { read: ['item'] },
          roles: { admin: { read: true, commands: ['recordTick'] } },
        },
        resources: { item: { access: 'write' } },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
        nav: ['items'],
      }),
    );
    const commandsFile = join(appDir, 'commands.mjs');
    writeFileSync(
      commandsFile,
      [
        `import { defineCommand, defineCommands } from '${pathToFileURL(join(ROOT, 'packages/mistri/src/server/commands/businessCommands.ts')).href}';`,
        `import { shape, bool } from '${pathToFileURL(join(ROOT, 'packages/mistri/src/server/commands/commandShapes.ts')).href}';`,
        `export default defineCommands({`,
        `  recordTick: defineCommand({`,
        `    source: 'work',`,
        `    target: 'item',`,
        `    targets: 'none',`,
        `    input: {},`,
        `    output: shape({ ok: bool() }),`,
        `    async handle(context) {`,
        `      await context.tx.insert({ table: 'item', values: { name: 'from-job' } });`,
        `      return { ok: true };`,
        `    },`,
        `  }),`,
        `});`,
      ].join('\n'),
    );
    const jobsFile = join(dir, 'jobs.mjs');
    writeFileSync(
      jobsFile,
      [
        `import { defineJob, defineJobs } from '@mistriwork/mistri/jobs';`,
        `export default defineJobs(`,
        `  { markRun: defineJob({ every: '0 * * * *', runAs: 'worker', command: 'recordTick' }) },`,
        `  { principals: { worker: { roles: ['admin'] } } },`,
        `);`,
      ].join('\n'),
    );
    const configPath = join(dir, 'mistri.json');
    writeFileSync(configPath, JSON.stringify({ connections: [{ id: 'work', name: 'work', url: dbPath, writable: true }] }));

    const loadedWorkApp = await loadApp(appDir);
    const loadedCommands = await loadBusinessCommands(commandsFile);
    const loadedJobs = (await import(pathToFileURL(jobsFile).href)).default;
    await provisionStores(
      { sqlite: dbPath },
      { app: { id: 'work', commands: loadedCommands, definition: loadedWorkApp.app }, jobs: loadedJobs },
    );

    // 1. jobsMode: 'disabled' starts cleanly without running background loops
    const disabledHandler = createHandler({
      config: configPath,
      app: appDir,
      jobs: jobsFile,
      jobsMode: 'disabled',
      basePath: '/crm',
      publicOrigin: 'https://work.test',
    });
    await disabledHandler.ready;
    await disabledHandler.close();

    // 2. jobsMode: 'manual' + runJob('markRun') + notifyChange SSE wake
    const manualHandler = createHandler({
      config: configPath,
      app: appDir,
      jobs: jobsFile,
      jobsMode: 'manual',
      basePath: '/crm',
      publicOrigin: 'https://work.test',
    });
    try {
      await manualHandler.ready;
      const runResult = await manualHandler.runJob('markRun');
      assert.equal(runResult.state, 'succeeded');
      assert.equal(runResult.code, 'succeeded');

      const verifyDb = new DatabaseSync(dbPath);
      const count = (verifyDb.prepare("SELECT COUNT(*) AS n FROM item WHERE name = 'from-job'").get() as { n: number }).n;
      assert.equal(count, 1, 'runJob must execute the declared command');

      // Open SSE stream, write directly via DatabaseSync, and wake via handler.notifyChange
      const controller = new AbortController();
      const stream = await manualHandler.fetch(
        new Request('https://work.test/crm/api/live?app=work', {
          headers: { 'x-mistri-connection': 'work' },
          signal: controller.signal,
        }),
      );
      assert.equal(stream.status, 200);
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const until = async (pattern: RegExp) => {
        const deadline = Date.now() + 4000;
        while (!pattern.test(buf) && Date.now() < deadline) {
          const next = await Promise.race([reader.read(), new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000))]);
          if (next === 'timeout' || next.done) break;
          buf += decoder.decode(next.value, { stream: true });
        }
        assert.match(buf, pattern);
      };
      try {
        await until(/event: hello/);
        verifyDb.prepare("UPDATE item SET name = 'external-sql' WHERE id = 1").run();
        await manualHandler.notifyChange({ table: 'item', keys: [{ id: 1 }], kind: 'update', columns: ['name'] });
        await until(/event: change\ndata: .*"item":\{"keys":\[\{"id":1\}\]/);

        // >200 keys clamps cleanly to 'many'
        const manyKeys = Array.from({ length: 205 }, (_, i) => ({ id: i + 1 }));
        buf = '';
        await manualHandler.notifyChange({ table: 'item', keys: manyKeys, kind: 'update' });
        await until(/event: change\ndata: .*"item":\{"keys":"many"/);
      } finally {
        controller.abort();
        await reader.cancel().catch(() => {});
        verifyDb.close();
      }
    } finally {
      await manualHandler.close();
    }
  });

  test('notifyChange cleanly no-ops when live sync is off or unprovisioned', async () => {
    const dir = join(work, 'nolive');
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, 'plain.db');
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO item (id, name) VALUES (1, 'a');");
    db.close();
    const appDir = join(dir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        id: 'plain',
        name: 'Plain',
        connection: 'plain',
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
        nav: ['items'],
      }),
    );
    const configPath = join(dir, 'mistri.json');
    writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'plain', url: dbPath }] }));
    const handler = createHandler({ config: configPath, app: appDir, basePath: '/crm', publicOrigin: 'https://plain.test' });
    try {
      await handler.ready;
      await handler.notifyChange({ table: 'item', keys: [{ id: 1 }] });
    } finally {
      await handler.close();
    }
  });
});
