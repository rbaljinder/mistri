import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseQuery } from '../packages/engine/src/shared/query.js';
import { buildWhere, POSTGRES_STYLE } from '../packages/engine/src/shared/filter.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { diagnoseSqliteAuthLayout, migrateLegacySqliteAuthMeta } from '../packages/mistri/src/adapters/auth/sqliteAuthStoreLayout.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import { runApiTokenMaintenance } from '../packages/mistri/src/server/cli/apiTokenMaintenance.js';
import { lintComponents } from '../packages/mistri/src/server/app/componentLint.js';
import { astParser, scanPageSource } from '../packages/mistri/src/server/app/appPages.js';
import { parseAppConfig, withRollups } from '../packages/mistri/src/shared/app.js';
import { appLiteralWarnings } from '../packages/mistri/src/shared/appWarnings.js';
import { servedLanguages, servedUi } from '../packages/mistri/src/shared/appPayload.js';
import { catalogLocales, requestLocale, signedInLocales } from '../packages/mistri/src/server/app/readerLocale.js';
import { tenantStoresNeeded } from '../packages/mistri/src/server/stores/storesCli.js';
import { renderApiOpenApi } from '../packages/mistri/src/server/api/apiOpenApiDocument.js';
import { livePerAccountLimit, openLiveStream, closeLiveStreams } from '../packages/mistri/src/server/live/liveStream.js';
import { commandCatalog, createCommandDb } from '../packages/mistri/src/server/commands/commandDb.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { appAuthStore, createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { loadApp, type LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { createTenantAuthenticatedHttpServer } from '../packages/mistri/src/server/tenant/tenantAuthenticatedHttp.js';
import { createSqliteTenantAdministration, provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import { DEPOT_STORE, DEPOT_TABLE, writeDepotApp } from './appApiCli.js';
import { holdPort } from './support/heldPort.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { recordRefusalCause, refusalHeadline, TenantContextError } from '../packages/engine/src/server/evidence.js';
import { localeCookieName } from '../packages/engine/src/shared/appLocale.js';

function fakeRes() {
  const res = new EventEmitter() as unknown as ServerResponse & {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
    writableEnded: boolean;
  };
  res.statusCode = 0;
  res.headers = {};
  res.body = '';
  res.writableEnded = false;
  (res as unknown as Record<string, unknown>).writeHead = (code: number, headers: Record<string, string> = {}) => {
    res.statusCode = code;
    res.headers = headers;
    return res;
  };
  (res as unknown as Record<string, unknown>).write = (chunk: string) => {
    res.body += String(chunk);
    return true;
  };
  (res as unknown as Record<string, unknown>).end = (chunk?: string) => {
    if (chunk !== undefined) res.body += String(chunk);
    res.writableEnded = true;
    res.emit('close');
    return res;
  };
  return res;
}

async function initAuthStore(dir: string, authPath: string): Promise<void> {
  const loaded: LoadedApp = {
    path: join(dir, 'app.ts'),
    pages: [],
    sources: {},
    app: parseAppConfig(
      {
        id: 'auth-test',
        name: 'Auth Test',
        auth: { providers: ['email'], store: authPath },
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item', label: 'Items' } },
        home: 'items',
        nav: ['items'],
      },
      'app.ts',
    ),
  };
  const runtime = await createAppAuth(loaded, {
    baseURL: 'http://127.0.0.1',
    trustedOrigins: [],
    sessions: false,
  });
  runtime.close();
}

describe('rc.94 open gap fixes', () => {
  test('#592: legacy __mistri_auth_meta migrates cleanly and provisionSqliteApiTokenStore succeeds', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-592-legacy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const authPath = join(dir, 'auth.db');
    await initAuthStore(dir, authPath);
    const seed = new DatabaseSync(authPath);
    seed
      .prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES (?, ?, ?, 1, 1, 1, ?)')
      .run('u1', 'Ada', 'ada@example.test', 'user');
    // Rewrite store metadata to pre-4dcaa437 __mistri_auth_meta v1 layout (exact historical DDL).
    seed.exec('DROP TABLE "__mistri_store_meta"');
    seed.exec(
      'CREATE TABLE "__mistri_auth_meta" (\n' +
        '  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),\n' +
        '  version INTEGER NOT NULL CHECK (version = 1)\n' +
        ')',
    );
    seed.exec('INSERT INTO "__mistri_auth_meta" (singleton, version) VALUES (1, 1)');
    seed.close();

    const storeId = '11111111-1111-4111-8111-111111111111';
    const result = provisionSqliteApiTokenStore(authPath, {
      appId: 'auth-test',
      storeId,
      exclusions: [],
    });
    assert.equal(result.storeId, storeId);

    // Verify legacy table is gone, __mistri_store_meta is populated, and user row survived.
    const check = new DatabaseSync(authPath, { readOnly: true });
    try {
      const tables = (check.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map(
        (r) => r.name,
      );
      assert.ok(!tables.includes('__mistri_auth_meta'));
      assert.ok(tables.includes('__mistri_store_meta'));
      const user = check.prepare('SELECT email FROM "user" WHERE id = ?').get('u1') as { email: string } | undefined;
      assert.equal(user?.email, 'ada@example.test');
    } finally {
      check.close();
    }
  });

  test('#592: tampered legacy __mistri_auth_meta is refused and CLI surfaces structural diagnostic without secrets', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-592-diag-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const authPath = join(dir, 'auth.db');
    await initAuthStore(dir, authPath);
    const seed = new DatabaseSync(authPath);
    seed
      .prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES (?, ?, ?, 1, 1, 1, ?)')
      .run('u1', 'Secret Person', 'secret-user@example.test', 'user');
    seed.exec('CREATE TABLE "stray_extra_table" (id TEXT PRIMARY KEY)');
    seed.close();

    // Tampered / non-legacy meta check directly
    const tampered = new DatabaseSync(authPath);
    assert.equal(migrateLegacySqliteAuthMeta(tampered), false);
    tampered.close();

    // Structural diagnostic names the stray table and never exposes row data/emails.
    const detail = diagnoseSqliteAuthLayout(authPath, false);
    assert.ok(detail && detail.includes('stray_extra_table'), `expected stray_extra_table in ${detail}`);
    assert.ok(!detail!.includes('secret-user@example.test'));

    // CLI surfaces the structural detail when provisioning refuses.
    const business = join(dir, 'business.db');
    const biz = new DatabaseSync(business);
    biz.exec(DEPOT_TABLE('physical_item'));
    biz.close();
    const written = writeDepotApp(dir, {
      business,
      authStore: authPath,
      physical: 'physical_item',
    });
    await assert.rejects(
      () =>
        runApiTokenMaintenance([
          'provision',
          '--app',
          written.appDir,
          '--config',
          written.config,
          '--store-id',
          '22222222-2222-4222-8222-222222222222',
        ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /stray_extra_table/);
        assert.doesNotMatch(error.message, /secret-user@example\.test/);
        return true;
      },
    );
  });

  test('#591: unserved /api/reads returns empty log for tenant member and componentLint warns on useReadAudit()', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-591-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'pages', 'audit.page.tsx');
    mkdirSync(join(dir, 'pages'), { recursive: true });
    writeFileSync(
      file,
      `import { useReadAudit } from '@mistriwork/mistri/ui';
export default function AuditPage() {
  const { reads } = useReadAudit();
  return <div>{reads.length}</div>;
}
`,
    );
    const compiled = {
      entries: {
        audit: {
          file: 'pages/audit.page.tsx',
          sources: ['pages/audit.page.tsx'],
          page: true,
        },
      },
    } as never;
    const withoutAudit = await lintComponents(dir, compiled, undefined, undefined, undefined, undefined, undefined, false);
    assert.ok(
      withoutAudit.warnings.some((w) => w.text.includes('[component-read-audit]')),
      `expected [component-read-audit] warning, got ${JSON.stringify(withoutAudit.warnings)}`,
    );
    const withAudit = await lintComponents(dir, compiled, undefined, undefined, undefined, undefined, undefined, true);
    assert.ok(!withAudit.warnings.some((w) => w.text.includes('[component-read-audit]')));

    // Verify /api/reads on a real tenant HTTP server with no audit.reads returns 200 empty log (never 403).
    const business = join(dir, 'business.db');
    const authStore = join(dir, 'auth.db');
    const db = new DatabaseSync(business);
    const held = await holdPort();
    const origin = `http://127.0.0.1:${held.port}`;
    let owner: Awaited<ReturnType<typeof createTenantAuthenticatedHttpServer>> | undefined;
    let auth: Awaited<ReturnType<typeof createAppAuth>> | undefined;
    t.after(async () => {
      try {
        if (owner) {
          owner.server.closeAllConnections();
          await owner.retire();
        }
      } finally {
        auth?.close();
        await held.release();
        db.close();
      }
    });
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE item(id TEXT NOT NULL PRIMARY KEY, tenant_id TEXT NOT NULL COLLATE NOCASE, name TEXT NOT NULL);
      INSERT INTO item VALUES ('i1', 'north', 'Alpha');`);
    const appId = 'no-read-audit-app';
    const binding = {
      appId,
      source: { id: 'business', connection: 'biz' },
      storeId: 'store-591',
    };
    provisionSqliteTenantStore(business, binding);
    const runAdmin = async (fn: (admin: ReturnType<typeof createSqliteTenantAdministration>) => Promise<void>) => {
      const ops = new TransactionOperations();
      db.exec('BEGIN IMMEDIATE');
      try {
        await fn(createSqliteTenantAdministration(db, ops, binding));
        await ops.finish();
        db.exec('COMMIT');
      } catch (e) {
        await ops.finish().catch(() => {});
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
    };
    await runAdmin(async (admin) => {
      await admin.putTenant({
        tenantId: 'north',
        status: 'active',
        expectedVersion: null,
      });
    });
    const loaded: LoadedApp = {
      path: join(dir, 'app.ts'),
      pages: [],
      sources: {},
      app: parseAppConfig(
        {
          id: appId,
          name: 'No Audit App',
          auth: {
            providers: ['email'],
            signUp: 'open',
            store: authStore,
            rows: 'tenant',
            roles: { member: { read: ['item'] } },
          },
          sources: { business: { connection: 'biz' } },
          resources: { item: { owner: 'tenant' } },
          views: { items: { kind: 'list', from: 'item', label: 'Items' } },
          home: 'items',
          nav: ['items'],
        },
        'app.ts',
      ),
    };
    auth = await createAppAuth(loaded, {
      baseURL: origin,
      trustedOrigins: [origin],
      environment: {
        ...process.env,
        BETTER_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
      },
    });
    owner = await createTenantAuthenticatedHttpServer({
      loaded,
      auth,
      bound: { host: '127.0.0.1', port: held.port },
      enrollment: {
        policy: defineAppTenantPolicy({
          kind: 'tenant',
          appId,
          storeId: binding.storeId,
          ownership: { item: { kind: 'tenant', column: 'tenant_id' } },
          resolveMembershipRows: () => ({ item: true }),
          resolveRows: async () => ({ item: true }),
        }),
        source: { ...binding.source, existingPath: business },
        deployment: 'gen-591',
        roles: ['member'],
        maxLifetimeMs: 60_000,
      },
    });
    await held.adopt(owner.server);
    const signUp = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Ada',
        email: 'ada@example.test',
        password: 'Disposable-local-password-123!',
      }),
    });
    assert.equal(signUp.status, 200);
    const accountId = String(((await signUp.json()) as { user: { id: string } }).user.id);
    const cookie = signUp.headers
      .getSetCookie()
      .map((v) => v.split(';')[0])
      .join('; ');
    await runAdmin(async (admin) => {
      await admin.putMembership({
        tenantId: 'north',
        accountId,
        membershipId: `north-${accountId}`,
        status: 'active',
        roles: ['member'],
        validUntil: Date.now() + 120_000,
        expectedVersion: null,
      });
    });
    const openRes = await fetch(`${origin}/api/tenant/context/open?app=${appId}&tenant=north`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        cookie,
        'x-mistri-account': accountId,
      },
      body: '{}',
    });
    assert.equal(openRes.status, 200);
    const opened = (await openRes.json()) as {
      tabId: string;
      context: string;
      revision: string;
    };
    const memberHeaders = {
      origin,
      'content-type': 'application/json',
      cookie,
      'x-mistri-account': accountId,
      'x-mistri-tab': String(opened.tabId),
      'x-mistri-context': String(opened.context),
      'x-mistri-lease-revision': String(opened.revision),
    };

    const readsRes = await fetch(`${origin}/api/reads?app=${appId}&tenant=north`, {
      method: 'POST',
      headers: memberHeaders,
      body: '{}',
    });
    assert.equal(readsRes.status, 200);
    assert.deepEqual(await readsRes.json(), { reads: [], resources: [] });

    const teamRes = await fetch(`${origin}/api/team?app=${appId}&tenant=north`, {
      method: 'POST',
      headers: memberHeaders,
      body: '{}',
    });
    assert.equal(teamRes.status, 404);
  });

  test('#580: tenantStoresNeeded includes branding and assistant stores when declared', () => {
    const stores = tenantStoresNeeded(
      {
        app: {
          resources: {
            item: { notify: [{ on: 'insert', to: 'name', title: 'New' }] },
          },
          branding: { preset: 'lumen' },
          assistant: { model: 'x' },
        } as never,
        pages: [],
      },
      {},
      undefined,
      () => new Map(),
    );
    assert.ok(stores.includes('inbox'));
    assert.ok(stores.includes('branding'));
    assert.ok(stores.includes('assistant'));
  });

  test('#581: renderApiOpenApi reports [api-document-size] when document exceeds byte limit under node ceiling', async () => {
    const { defineCommands } = await import('../packages/mistri/src/server/commands/businessCommands.js');
    // Many resources with long column names push serialized JSON past 2 MiB while staying below 100,000 JSON nodes.
    const pad = 'x'.repeat(55);
    const colNames = Array.from({ length: 40 }, (_, c) => `f${c}_${pad}`);
    const tables = Array.from({ length: 55 }, (_, i) => ({
      id: `res_${i}_${pad.slice(0, 20)}`,
      name: `res_${i}_${pad.slice(0, 20)}`,
      schema: '',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        ...colNames.map((name) => ({
          name,
          type: 'TEXT',
          nullable: true,
          primaryKey: false,
        })),
      ],
    }));
    const schema: DatabaseSchema = {
      label: 'test',
      dialect: 'sqlite',
      tables,
      foreignKeys: [],
      readAt: '',
    };
    const app = parseAppConfig(
      {
        id: 'big-api',
        name: 'Big API',
        sources: { main: { connection: 'private', default: true } },
        auth: { roles: { reader: { read: tables.map((t) => t.id) } } },
        resources: Object.fromEntries(tables.map((t) => [t.id, {}])),
        views: { items: { kind: 'list', from: tables[0]!.id, label: 'Items' } },
        home: 'items',
        nav: ['items'],
        api: {
          version: 1,
          roles: ['reader'],
          integers: 'decimal-string',
          requestsPerMinute: 600,
          resources: Object.fromEntries(
            tables.map((t) => [
              t.id,
              {
                fields: ['id', ...colNames],
                sorts: colNames,
                filters: colNames,
              },
            ]),
          ),
        },
      },
      'app.ts',
    );
    const evidence = {
      connectionFor: () => 'private',
      writableConnection: () => true,
      transactionalConnection: () => true,
    };
    assert.throws(
      () =>
        renderApiOpenApi(app, schema, defineCommands({}), evidence, {
          integers: 'number',
        }),
      /bytes, past the 2,097,152-byte limit.*\[api-document-size\].*Largest entries:/s,
    );
  });

  test('#583: scanPageSource flags Metric, Breakdown, and Chart referencing a rollup whose child table is not in reads', async () => {
    const parseAst = await astParser();
    const rawSchema: DatabaseSchema = {
      label: 'test',
      dialect: 'sqlite',
      tables: [
        {
          id: 'patient',
          name: 'patient',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'tier', type: 'TEXT', nullable: true, primaryKey: false },
          ],
        },
        {
          id: 'alert',
          name: 'alert',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            {
              name: 'patient_id',
              type: 'INTEGER',
              nullable: false,
              primaryKey: false,
            },
            {
              name: 'open',
              type: 'BOOLEAN',
              nullable: false,
              primaryKey: false,
            },
          ],
        },
      ],
      foreignKeys: [
        {
          name: 'fk_alert_patient',
          from: { table: 'alert', columns: ['patient_id'] },
          to: { table: 'patient', columns: ['id'] },
        },
      ],
      readAt: '',
    };
    const app = parseAppConfig(
      {
        id: 'desk',
        name: 'Desk',
        resources: {
          patient: {
            rollups: {
              open_alerts: { fn: 'count', from: 'alert', query: 'open = true' },
            },
          },
          alert: {},
        },
        views: {
          patients: { kind: 'list', from: 'patient', label: 'Patients' },
        },
        home: 'patients',
        nav: ['patients'],
      },
      'app.ts',
    );
    const schema = withRollups(app, rawSchema);
    const source = `
      import { Metric, Breakdown, Chart } from '@mistriwork/mistri/ui';
      export default function Overview() {
        return (
          <>
            <Metric from="patient" title="Alerted" query="open_alerts > 0" />
            <Breakdown from="patient" title="By tier" by="tier" query="open_alerts > 0" />
            <Chart from="patient" title="Trend" by="tier" query="open_alerts > 0" />
          </>
        );
      }
    `;
    const scan = scanPageSource(parseAst, source, 'tsx', { key: 'overview', reads: ['patient'], commands: [] }, schema);
    assert.equal(scan.undeclared.length, 3, JSON.stringify(scan.undeclared));
    assert.ok(scan.undeclared.every((item) => item.text.includes('reads "alert"')));
  });

  test('#584: mistri tenant grant honors --store and mistri.json auth.<app>.store even when .mistri/dev.json exists', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-584-grant-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const business = join(dir, 'business.db');
    const written = writeDepotApp(dir, {
      business,
      authStore: join(dir, 'unused-default-auth.db'),
      physical: 'physical_item',
    });
    // Clear auth.store from app.json so dev.json trap is active unless --store or mistri.json auth overrides it.
    const appJsonPath = join(written.appDir, 'app.json');
    const parsedAppJson = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
      auth: Record<string, unknown>;
    };
    delete parsedAppJson.auth.store;
    writeFileSync(appJsonPath, JSON.stringify(parsedAppJson));
    const db = new DatabaseSync(business);
    db.exec(DEPOT_TABLE('physical_item'));
    db.close();
    const loaded = await loadApp(written.appDir);
    await provisionStores(
      { sqlite: business },
      {
        only: ['tenant-store', 'tenant-administration'],
        app: {
          id: loaded.app.id,
          tenant: {
            appId: loaded.app.id,
            source: { id: 'business', connection: 'data' },
            storeId: DEPOT_STORE,
          },
        },
      },
    );

    // Plant a stale .mistri/dev.json so default localAuthStore would point at dev's store.
    mkdirSync(join(written.appDir, '.mistri'), { recursive: true });
    writeFileSync(join(written.appDir, '.mistri', 'dev.json'), JSON.stringify({ pid: 999999, port: 4321 }));

    const initOut: string[] = [];
    assert.equal(
      await runTenantCommand(['init', 'north', '--app', written.appDir, '--policy', written.policy, '--config', written.config], (l) =>
        initOut.push(l),
      ),
      0,
    );

    const explicitStore = join(dir, 'explicit-prod-auth.db');
    const prevPw = process.env.MISTRI_ACCOUNT_PASSWORD;
    process.env.MISTRI_ACCOUNT_PASSWORD = 'a-strong-password-123';
    try {
      const grantOut: string[] = [];
      const code = await runTenantCommand(
        [
          'grant',
          'ops@example.test',
          '--tenant',
          'north',
          '--roles',
          'member',
          '--store',
          explicitStore,
          '--app',
          written.appDir,
          '--policy',
          written.policy,
          '--config',
          written.config,
        ],
        (l) => grantOut.push(l),
      );
      assert.equal(code, 0, grantOut.join('\n'));
      assert.ok(
        grantOut.some((line) => line.includes(explicitStore)),
        grantOut.join('\n'),
      );
      const check = new DatabaseSync(explicitStore, { readOnly: true });
      const row = check.prepare('SELECT email FROM "user" WHERE email = ?').get('ops@example.test') as { email: string } | undefined;
      check.close();
      assert.equal(row?.email, 'ops@example.test');

      // Also verify mistri.json auth.<app>.store is honored without --store even with stale .mistri/dev.json.
      const configStore = join(dir, 'config-auth.db');
      const cfg = JSON.parse(readFileSync(written.config, 'utf8')) as Record<string, unknown>;
      cfg.auth = { [loaded.app.id]: { store: configStore } };
      const cfgPath = join(dir, 'mistri-with-auth.json');
      writeFileSync(cfgPath, JSON.stringify(cfg));
      const loadedWithCfg = await loadApp(written.appDir, {
        deploymentAuth: {
          file: cfgPath,
          apps: { [loaded.app.id]: { store: configStore } },
        },
      });
      assert.equal(appAuthStore(loadedWithCfg), configStore);

      const grantOut2: string[] = [];
      const code2 = await runTenantCommand(
        [
          'grant',
          'cfg@example.test',
          '--tenant',
          'north',
          '--roles',
          'member',
          '--app',
          written.appDir,
          '--policy',
          written.policy,
          '--config',
          cfgPath,
        ],
        (l) => grantOut2.push(l),
      );
      assert.equal(code2, 0, grantOut2.join('\n'));
      const check2 = new DatabaseSync(configStore, { readOnly: true });
      const row2 = check2.prepare('SELECT email FROM "user" WHERE email = ?').get('cfg@example.test') as { email: string } | undefined;
      check2.close();
      assert.equal(row2?.email, 'cfg@example.test');
    } finally {
      if (prevPw === undefined) delete process.env.MISTRI_ACCOUNT_PASSWORD;
      else process.env.MISTRI_ACCOUNT_PASSWORD = prevPw;
    }
  });

  test('#585: lastWave overrun TenantContextError records diagnostic cause for refusal logging', () => {
    const err = recordRefusalCause(new TenantContextError(), new Error('Tenant read snapshot ran a query after lastWave().'));
    assert.equal(err.code, 'tenant_context_unavailable');
    assert.match(refusalHeadline(err) ?? '', /lastWave\(\)/);
  });

  test('#110: column(<name>) compares two text columns and appLiteralWarnings scans frozen, unused segments, and machine transitions', () => {
    const schema: DatabaseSchema = {
      label: 'test',
      dialect: 'sqlite',
      tables: [
        {
          id: 'draft',
          name: 'draft',
          schema: '',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            {
              name: 'approved_text',
              type: 'TEXT',
              nullable: true,
              primaryKey: false,
            },
            {
              name: 'template',
              type: 'TEXT',
              nullable: true,
              primaryKey: false,
            },
            {
              name: 'status',
              type: 'TEXT',
              nullable: false,
              primaryKey: false,
            },
            {
              name: 'count',
              type: 'INTEGER',
              nullable: false,
              primaryKey: false,
            },
          ],
        },
      ],
      foreignKeys: [],
      readAt: '',
    };
    const ok = parseQuery('draft approved_text = column(template)', {
      schema,
      columnValues: true,
    });
    assert.deepEqual(ok.errors, []);
    assert.deepEqual(ok.query?.filter.groups, [[{ column: 'approved_text', op: '=', other: 'template' }]]);

    // Bare word beside text still stays literal.
    const literal = parseQuery('draft approved_text = template', {
      schema,
      columnValues: true,
    });
    assert.deepEqual(literal.errors, []);
    assert.deepEqual(literal.query?.filter.groups, [[{ column: 'approved_text', op: '=', value: 'template' }]]);

    // Unknown column or type mismatch in column(...) refuses.
    const missing = parseQuery('draft approved_text = column(nonexistent)', {
      schema,
      columnValues: true,
    });
    assert.ok(missing.errors.some((e) => e.message.includes('not a column')));
    const mismatch = parseQuery('draft approved_text = column(count)', {
      schema,
      columnValues: true,
    });
    assert.ok(mismatch.errors.some((e) => e.message.includes('Compare columns of one kind')));

    // appLiteralWarnings warns on frozen and unused segments, and suggests column(template).
    const app = parseAppConfig(
      {
        id: 'drafts',
        name: 'Drafts',
        resources: {
          draft: {
            access: 'write',
            frozen: 'approved_text = template',
            segments: { unchanged: 'approved_text = template' },
          },
        },
        views: { drafts: { kind: 'list', from: 'draft', label: 'Drafts' } },
        home: 'drafts',
        nav: ['drafts'],
      },
      'app.ts',
    );
    const warnings = appLiteralWarnings(app, [], withRollups(app, schema));
    assert.ok(
      warnings.some((w) => w.includes('frozen [bare-word-column]') && w.includes('column(template)')),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((w) => w.includes('segment "unchanged" [bare-word-column]')),
      warnings.join('\n'),
    );
  });

  test('#577: Postgres IN list compiles to single array parameter = ANY ($1::pg_catalog.<type>[])', () => {
    const ids = Array.from({ length: 120 }, (_, i) => i + 1);
    const fragment = buildWhere(
      { groups: [[{ column: 'id', op: 'in', value: ids }]] },
      POSTGRES_STYLE,
      1,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      (name) => (name === 'id' ? 'integer' : undefined),
    );
    assert.equal(fragment.text, ' WHERE "id" OPERATOR(pg_catalog.=) ANY ($1::pg_catalog.int4[])');
    assert.equal(fragment.params.length, 1);
    assert.deepEqual(fragment.params[0], ids);
  });

  test('#589: command/loader template where supports 1-hop FK paths with same scoping as object where', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-589-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'test.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE message (id INTEGER PRIMARY KEY, purpose TEXT NOT NULL);
      CREATE TABLE call_log (id INTEGER PRIMARY KEY, matched_message_id INTEGER REFERENCES message(id), received_at TEXT NOT NULL);
      INSERT INTO message VALUES (1, 'review'), (2, 'reminder');
      INSERT INTO call_log VALUES (10, 1, '2026-11-28'), (11, 2, '2026-11-28'), (12, 1, '2026-11-01');
    `);
    raw.close();
    const adapter = new SqliteAdapter(dbPath);
    t.after(() => adapter.close());
    const schema = await adapter.introspect();
    const catalog = commandCatalog(schema, ['call_log', 'message'], (local) => local)!;
    const db = createCommandDb({
      tx: adapter as never,
      catalog,
      read: ['call_log', 'message'],
      write: [],
      now: () => new Date('2026-11-29T00:00:00Z'),
    }) as unknown as Record<string, { where: (...args: unknown[]) => Promise<Array<{ id: number }>> }>;

    const purpose = 'review';
    const since = '2026-11-20';
    const rows = await db.call_log.where`matched_message_id.purpose = ${purpose} and received_at >= ${since}`;
    assert.deepEqual(
      rows.map((r) => r.id),
      [10],
    );

    // Undeclared target table is refused.
    const narrowCatalog = commandCatalog(schema, ['call_log'], (local) => local)!;
    const narrowDb = createCommandDb({
      tx: adapter as never,
      catalog: narrowCatalog,
      read: ['call_log'],
      write: [],
      now: () => new Date('2026-11-29T00:00:00Z'),
    }) as unknown as Record<string, { where: (...args: unknown[]) => Promise<unknown> }>;
    await assert.rejects(async () => narrowDb.call_log.where`matched_message_id.purpose = review`, /call_log:/);
  });

  test('#590: livePerAccountLimit reads MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT and openLiveStream logs on 503', async (t) => {
    t.after(() => closeLiveStreams());
    assert.equal(livePerAccountLimit({}), 8);
    assert.equal(livePerAccountLimit({ MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT: '25' }), 25);
    assert.equal(livePerAccountLimit({ MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT: '99999' }), 2000);
    assert.equal(livePerAccountLimit({ MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT: '0' }), 8);
    assert.equal(livePerAccountLimit({ MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT: 'abc' }), 8);

    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
    t.after(() => {
      console.error = origError;
    });

    const req1 = new EventEmitter() as unknown as IncomingMessage;
    const res1 = fakeRes();
    await openLiveStream({
      req: req1,
      res: res1,
      account: 'acct-limit-test',
      hubs: [],
      authority: [],
      resolve: async () => [],
      limits: { perAccount: 1 },
    });
    assert.equal(res1.statusCode, 200);

    const req2 = new EventEmitter() as unknown as IncomingMessage;
    const res2 = fakeRes();
    await openLiveStream({
      req: req2,
      res: res2,
      account: 'acct-limit-test',
      hubs: [],
      authority: [],
      resolve: async () => [],
      limits: { perAccount: 1 },
    });
    assert.equal(res2.statusCode, 503);
    assert.ok(
      logged.some((line) => line.includes('per-account stream limit reached') && line.includes('MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT')),
      logged.join('\n'),
    );
  });

  test('#588: ui.languages.signedIn scopes signed-in Preferences and cookie while keeping public form catalogs', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-588-i18n-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'messages'), { recursive: true });
    writeFileSync(
      join(dir, 'messages', 'en.ts'),
      `import { defineMessages } from '@mistriwork/mistri/app';\nexport default defineMessages('en', { 'app.hello': 'Hello' });\n`,
    );
    writeFileSync(
      join(dir, 'messages', 'es.ts'),
      `import { defineMessages } from '@mistriwork/mistri/app';\nexport default defineMessages('es', { 'app.hello': 'Hola' });\n`,
    );
    writeFileSync(
      join(dir, 'app.json'),
      JSON.stringify({
        id: 'bilingual-app',
        name: 'Bilingual',
        ui: { locale: 'en', languages: { signedIn: ['en'] } },
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item', label: 'Items' } },
        home: 'items',
        nav: ['items'],
      }),
    );
    const loaded = await loadApp(dir);
    assert.deepEqual(catalogLocales(loaded.app).sort(), ['en', 'es']);
    assert.deepEqual(signedInLocales(loaded.app), ['en']);

    // servedUi strips the authored ui.languages config object.
    const ui = servedUi(loaded.app.ui);
    assert.equal(ui.languages, undefined);
    // Signed-in reader sees no language picker (only 1 signed-in locale); public visitor sees both.
    assert.equal(servedLanguages(ui, signedInLocales(loaded.app)).languages, undefined);
    assert.deepEqual(servedLanguages(ui, catalogLocales(loaded.app)).languages?.slice().sort(), ['en', 'es']);

    // A browser cookie set to 'es' on a public form does not switch a signed-in reader to 'es'.
    const reqWithEsCookie = {
      headers: { cookie: `${localeCookieName(loaded.app.id)}=es` },
    } as unknown as IncomingMessage;
    assert.equal(requestLocale(loaded.app, { visitor: false, req: reqWithEsCookie }), 'en');
    assert.equal(requestLocale(loaded.app, { visitor: true, req: reqWithEsCookie }), 'es');
  });
});
