/**
 * Regression tests for feedback items 846, 847, and residual gaps in 830, 832, 835, and 837.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { RequestFault } from '@mistriwork/engine/shared/refusal.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { PostgresViewRunner } from '../packages/engine/src/adapters/postgresViews.js';
import { runMigrate } from '../packages/engine/src/server/migrate/cli.js';
import { postgresSnapshotReads } from '../packages/mistri/src/server/api/postgresSnapshotReads.js';
import { appAdvisories, type LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import {
  AccountAdminRefusal,
  createAccountAdministration,
  type AccountAdminApi,
} from '../packages/mistri/src/server/auth/accountAdministration.js';
import type { AccountAuditStore } from '../packages/mistri/src/server/auth/accountAudit.js';
import { accountSecurityPlugin } from '../packages/mistri/src/server/auth/accountSecurityPlugin.js';
import { MIGRATE_APPS } from '../packages/mistri/src/server/cli/appTargets.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { CommandInputError, parseCommandKey } from '../packages/mistri/src/server/commands/commandPayload.js';
import { commitDirectUpload, presignDirectUpload, presignMultipartUpload } from '../packages/mistri/src/server/files/presignedUpload.js';
import { provisionSqliteLiveChange } from '../packages/mistri/src/adapters/live/sqliteLiveChange.js';
import { bindTenantLive, declareTenantAppLive, tenantLiveHub, unbindTenantLive } from '../packages/mistri/src/server/tenant/tenantLive.js';
import { putTenant, TenantMaintenanceRefusal } from '../packages/mistri/src/server/tenant/tenantMaintenance.js';
import { startTestApp } from '../packages/mistri/src/server/testing/host.js';
import { createTestWorkspace } from '../packages/mistri/src/server/testing/workspace.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { pathToFileURL } from 'node:url';

describe('Gap 846: tenant App live object form ({ presence: true | false })', () => {
  test('declareTenantAppLive + bindTenantLive enable live sync for { presence: true } and { presence: false }', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mistri-846-bind-'));
    try {
      for (const live of [{ presence: true }, { presence: false }] as const) {
        const dbPath = join(tmp, `shelves-${String(live.presence)}.db`);
        const db = new DatabaseSync(dbPath);
        db.exec(`
          CREATE TABLE org (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL);
          CREATE TABLE item (id TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org(id), title TEXT NOT NULL);
        `);
        db.close();
        provisionSqliteLiveChange(dbPath);

        const app = parseAppConfig(
          {
            id: `shelves_846_${String(live.presence)}`,
            name: 'Shelves',
            sources: { shelves: { connection: 'shelves' } },
            home: 'items',
            live,
            auth: {
              rows: 'tenant',
              tenancy: { label: 'Org', profile: 'org', platform: { label: 'Platform' } },
              roles: {
                editor: { realm: 'tenant', read: ['item'], write: ['item'] },
                operator: { realm: 'platform', read: ['org'] },
              },
            },
            resources: {
              org: { owner: 'platform' },
              item: { owner: 'tenant', access: 'write' },
            },
            views: { items: { kind: 'list', from: 'item', show: ['title'] } },
          },
          'run',
        );
        declareTenantAppLive(app);

        const adapter = new SqliteAdapter(dbPath, 'shelves');
        const ownership = {
          appId: app.id,
          source: { id: 'shelves', connection: 'shelves' },
          ownership: { org: { kind: 'platform' as const }, item: { kind: 'tenant' as const, column: 'org_id' } },
          resources: { org: 'org', item: 'item' },
        } as unknown as Parameters<typeof bindTenantLive>[1];
        try {
          await bindTenantLive(adapter, ownership);
          assert.ok(tenantLiveHub(ownership), `expected live hub on for ${JSON.stringify(live)}`);
        } finally {
          await unbindTenantLive(adapter, ownership);
          await adapter.close();
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('appAdvisories does not emit [live-unused] when App uses live: { presence: true }', () => {
    const app = parseAppConfig(
      {
        id: 'advisory_846',
        name: 'Advisory 846',
        connection: 'main',
        home: 'items',
        live: { presence: true },
        resources: { item: { live: false } },
        views: { items: { kind: 'list', from: 'item', show: ['title'] } },
      },
      'run',
    );
    const schema = {
      dialect: 'sqlite',
      label: 'Advisory 846',
      readAt: '',
      foreignKeys: [],
      tables: [
        {
          id: 'item',
          name: 'item',
          schema: 'main',
          columns: [
            { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
            { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
          ],
          primaryKey: ['id'],
          foreignKeys: [],
          indexes: [],
        },
      ],
      views: [],
    } as unknown as DatabaseSchema;
    const warnings = appAdvisories({ path: 'app.ts', app, pages: [], sources: {} } as unknown as LoadedApp, schema);
    assert.equal(
      warnings.some((w) => w.includes('[live-unused]')),
      false,
      `unexpected [live-unused] warning: ${JSON.stringify(warnings)}`,
    );
  });

  test(
    'tenant App with live: { presence: true } and { presence: false } streams item changes to same-tenant member',
    { timeout: 120_000 },
    async () => {
      for (const liveSetting of [{ presence: true }, { presence: false }] as const) {
        const workspace = await createTestWorkspace();
        try {
          const dbPath = workspace.path('shelves.db');
          const db = new DatabaseSync(dbPath);
          db.exec(`
            CREATE TABLE org (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL);
            INSERT INTO org VALUES ('north', 'North'), ('south', 'South');
            CREATE TABLE item (
              id TEXT NOT NULL PRIMARY KEY,
              org_id TEXT NOT NULL REFERENCES org(id),
              title TEXT NOT NULL,
              version INTEGER NOT NULL DEFAULT 1
            );
            INSERT INTO item (id, org_id, title) VALUES ('i1', 'north', 'first'), ('i2', 'south', 'theirs');
          `);
          db.close();

          const appDir = workspace.path('app');
          mkdirSync(join(appDir, 'server'), { recursive: true });
          writeFileSync(
            join(appDir, 'app.json'),
            JSON.stringify({
              id: 'shelves',
              name: 'Shelves',
              sources: { shelves: { connection: 'shelves' } },
              home: 'items',
              live: liveSetting,
              auth: {
                rows: 'tenant',
                tenancy: { label: 'Org', profile: 'org', platform: { label: 'Platform' } },
                roles: {
                  editor: { realm: 'tenant', read: ['item'], write: ['item'] },
                  reader: { realm: 'tenant', read: ['item'] },
                  operator: { realm: 'platform', read: ['org'] },
                },
              },
              resources: {
                org: { owner: 'platform' },
                item: { owner: 'tenant', access: 'write' },
              },
              views: { items: { kind: 'list', from: 'item', show: ['title'] } },
            }),
          );
          const policyPath = join(appDir, 'server', 'tenant-policy.mjs');
          writeFileSync(
            policyPath,
            `export default {
              kind: 'tenant',
              appId: 'shelves',
              storeId: 'shelves-tenants',
              ownership: { org: { kind: 'platform' }, item: { kind: 'tenant', column: 'org_id' } },
              resolveMembershipRows: () => ({ item: true }),
              resolveRows: () => ({ item: true }),
              resolvePlatformRows: () => ({ item: true, org: true }),
              administration: {
                id: 'shelves-administration',
                version: '1',
                maxMembershipLifetimeMs: 366 * 24 * 60 * 60 * 1000,
                operators: [
                  { platformRole: 'operator', tenants: 'all', operations: ['createTenant', 'setTenantStatus'], roles: [] },
                  { platformRole: 'operator', tenants: 'all', operations: ['grantMembership', 'revokeMembership'], roles: ['editor', 'reader'] },
                ],
              },
            };`,
          );
          const configPath = workspace.path('mistri.json');
          writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'shelves', url: dbPath, writable: true }] }));

          const migrateExit = await runMigrate(
            ['stores', 'up', '--app', appDir, '--policy', policyPath, '--config', configPath],
            () => {},
            undefined,
            MIGRATE_APPS,
          );
          assert.equal(migrateExit, 0);
          const initExit = await runTenantCommand(
            ['init', 'north', 'south', '--app', appDir, '--policy', policyPath, '--config', configPath],
            () => {},
          );
          assert.equal(initExit, 0);

          const host = await startTestApp({
            workspace,
            directory: appDir,
            config: configPath,
            timeoutMs: 60_000,
            args: ['--policy', policyPath],
          });
          try {
            const editor = await host.tenant('north', { roles: ['editor'] });
            const reader = await host.tenant('north', { roles: ['reader'] });

            const controller = new AbortController();
            const stream = await reader.request('/api/live', { signal: controller.signal });
            assert.equal(stream.status, 200, `expected 200 on /api/live for ${JSON.stringify(liveSetting)}, got ${stream.status}`);
            let text = '';
            const reading = (async () => {
              if (!stream.body) return;
              const decoder = new TextDecoder();
              try {
                for await (const chunk of stream.body) text += decoder.decode(chunk as Uint8Array, { stream: true });
              } catch {
                /* aborted */
              }
            })();
            try {
              const waitFor = async (check: () => boolean, label: string) => {
                const deadline = Date.now() + 8_000;
                while (!check() && Date.now() < deadline) await delay(25);
                assert.ok(check(), `timed out waiting for ${label}; stream saw:\n${text}`);
              };
              await waitFor(() => text.includes('event: hello'), 'hello');
              if (liveSetting.presence) assert.match(text, /"presence":true/);
              else assert.doesNotMatch(text, /"presence":true/);

              const updated = await editor.update('item', { id: 'i1' }, { title: `updated-${String(liveSetting.presence)}` });
              assert.equal(updated.ok, true, JSON.stringify(updated));
              await waitFor(() => text.includes('event: change') && text.includes('"i1"'), 'change for i1');
            } finally {
              controller.abort();
              await reading;
            }
          } finally {
            await host.close();
          }
        } finally {
          await workspace.close();
        }
      }
    },
  );
});

describe('Gap 847: test host returns refusal cause under NODE_ENV=test and omits it under NODE_ENV=production', () => {
  test('startTestApp includes refusal cause in test mode and withholds it in production mode', { timeout: 60_000 }, async () => {
    const workspace = await createTestWorkspace();
    try {
      const dbPath = workspace.path('shelf.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE item (id TEXT NOT NULL PRIMARY KEY, title TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
        INSERT INTO item (id, title) VALUES ('i1', 'first');
      `);
      db.close();

      const appDir = workspace.path('app');
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, 'app.json'),
        JSON.stringify({
          id: 'shelf',
          name: 'Shelf',
          sources: { shelf: { connection: 'shelf' } },
          home: 'items',
          auth: {
            roles: {
              editor: { read: ['item'], write: false, commands: ['addItem'] },
            },
          },
          resources: { item: { access: 'write' } },
          views: { items: { kind: 'list', from: 'item', show: ['title'] } },
        }),
      );
      const commandsImport = pathToFileURL(join(process.cwd(), 'packages/mistri/src/server/commands.ts')).href;
      const commandsPath = join(appDir, 'commands.ts');
      writeFileSync(
        commandsPath,
        `import { defineCommand, defineCommands, field } from ${JSON.stringify(commandsImport)};
        const addItem = defineCommand({
          source: 'shelf',
          target: 'item',
          targets: 'none',
          input: { id: field.text(), title: field.text() },
          async handle({ db }, input) {
            await db.item.insert({ id: input.id, title: input.title });
          },
        });
        export default defineCommands({ addItem });`,
      );
      const configPath = workspace.path('mistri.json');
      writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'shelf', url: dbPath, writable: true }] }));
      const migrateExit = await runMigrate(
        ['stores', 'up', '--app', appDir, '--commands', commandsPath, '--config', configPath],
        () => {},
        undefined,
        MIGRATE_APPS,
      );
      assert.equal(migrateExit, 0);

      const testHost = await startTestApp({
        workspace,
        directory: appDir,
        config: configPath,
        timeoutMs: 60_000,
        args: ['--commands', commandsPath],
      });
      try {
        const editor = await testHost.as('editor');
        const refused = await editor.command('addItem', {}, { id: 'i1', title: 'duplicate' });
        assert.equal(refused.ok, false);
        assert.ok(typeof refused.cause === 'string' && refused.cause.length > 0, `expected refusal cause, got ${JSON.stringify(refused)}`);
      } finally {
        await testHost.close();
      }

      const prodWorkspace = await createTestWorkspace();
      try {
        const prodConfig = prodWorkspace.path('mistri.json');
        writeFileSync(prodConfig, JSON.stringify({ connections: [{ name: 'shelf', url: dbPath, writable: true }] }));
        const prodHost = await startTestApp({
          workspace: prodWorkspace,
          directory: appDir,
          config: prodConfig,
          timeoutMs: 60_000,
          args: ['--commands', commandsPath],
          environment: { NODE_ENV: 'production' },
        });
        try {
          const editor = await prodHost.as('editor');
          const refused = await editor.command('addItem', {}, { id: 'i1', title: 'duplicate' });
          assert.equal(refused.ok, false);
          assert.equal(refused.cause, undefined, 'production-mode host must never leak refusal cause');
        } finally {
          await prodHost.close();
        }
      } finally {
        await prodWorkspace.close();
      }
    } finally {
      await workspace.close();
    }
  });
});

describe('Gap 830: presigned upload filename sanitization', () => {
  const bucketRule = {
    resource: 'attachment',
    table: 'attachment',
    content: 'content',
    storage: 'bucket' as const,
    bucket: { name: 'uploads' },
    object: 'object_key',
    name: 'file_name',
    type: 'mime_type',
    size: 'byte_size',
    maxBytes: 10 * 1024 * 1024,
  } as unknown as Parameters<typeof presignDirectUpload>[0];
  const scope = { app: 'shelf', resource: 'attachment' };
  const fakeBucket = {
    async presignPut(key: string) {
      return {
        url: `https://storage.example/${key}`,
        method: 'PUT' as const,
        headers: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    async createMultipartUpload() {
      return { uploadId: 'u1' };
    },
    async presignPart(key: string, _uploadId: string, partNumber: number) {
      return {
        url: `https://storage.example/${key}?part=${partNumber}`,
        headers: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    async head() {
      return { size: 4, contentType: 'image/png' };
    },
    async getRange() {
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    },
    async delete() {},
  };

  test('presignDirectUpload, commitDirectUpload, and presignMultipartUpload strip traversal folders and leading dots', async () => {
    const grant = await presignDirectUpload(
      bucketRule,
      scope,
      { name: '../../../../etc/cron.d/x.png', contentType: 'image/png', contentLength: 4 },
      { bucket: fakeBucket as never },
    );
    assert.ok('objectKey' in grant, JSON.stringify(grant));
    assert.equal(grant.name, 'x.png');

    const winGrant = await presignDirectUpload(
      bucketRule,
      scope,
      { name: '..\\..\\..\\.hidden-report.png', contentType: 'image/png', contentLength: 4 },
      { bucket: fakeBucket as never },
    );
    assert.ok('objectKey' in winGrant, JSON.stringify(winGrant));
    assert.equal(winGrant.name, 'hidden-report.png');

    const dotOnly = await presignDirectUpload(
      bucketRule,
      scope,
      { name: '../../..', contentType: 'image/png', contentLength: 4 },
      { bucket: fakeBucket as never },
    );
    assert.ok('status' in dotOnly && dotOnly.status === 400 && dotOnly.code === 'invalid_name', JSON.stringify(dotOnly));

    const committed = await commitDirectUpload(
      bucketRule,
      scope,
      { objectKey: grant.objectKey, name: '../../../../etc/cron.d/x.png', contentType: 'image/png', expectedBytes: 4 },
      { bucket: fakeBucket as never },
    );
    assert.ok('values' in committed, JSON.stringify(committed));
    assert.equal(committed.values.file_name, 'x.png');

    const multipart = await presignMultipartUpload(
      bucketRule,
      scope,
      { name: '../../nested/archive.bin', contentType: 'application/octet-stream', contentLength: 6 * 1024 * 1024 },
      { bucket: fakeBucket as never },
    );
    assert.ok('uploadId' in multipart, JSON.stringify(multipart));
    assert.equal(multipart.name, 'archive.bin');
  });
});

describe('Gap 832: missing administration section after mistri migrate stores up', () => {
  test('tenant init and putTenant both report missing administration part when tenant-store is provisioned without administration', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'mistri-832-provisioned-'));
    try {
      const dbPath = join(tmp, 'shelves.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE org (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE item (id TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL REFERENCES org(id), title TEXT NOT NULL);
      `);
      db.close();

      const appDir = join(tmp, 'app');
      mkdirSync(join(appDir, 'server'), { recursive: true });
      writeFileSync(
        join(appDir, 'app.json'),
        JSON.stringify({
          id: 'shelves',
          name: 'Shelves',
          sources: { shelves: { connection: 'shelves' } },
          home: 'items',
          auth: {
            rows: 'tenant',
            tenancy: { label: 'Org', profile: 'org', platform: { label: 'Platform' } },
            roles: {
              editor: { realm: 'tenant', read: ['item'], write: ['item'] },
              operator: { realm: 'platform', read: ['org'] },
            },
          },
          resources: { org: { owner: 'platform' }, item: { owner: 'tenant', access: 'write' } },
          views: { items: { kind: 'list', from: 'item' } },
        }),
      );
      const policyPath = join(appDir, 'server', 'tenant-policy.mjs');
      writeFileSync(
        policyPath,
        `export default {
          kind: 'tenant',
          appId: 'shelves',
          storeId: 'shelves-tenants',
          ownership: { org: { kind: 'platform' }, item: { kind: 'tenant', column: 'org_id' } },
          resolveMembershipRows: () => ({ item: true }),
          resolveRows: () => ({ item: true }),
          resolvePlatformRows: () => ({ item: true, org: true }),
        };`,
      );
      const configPath = join(tmp, 'mistri.json');
      writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'shelves', url: dbPath, writable: true }] }));

      // Provision tenant-store (without tenant-administration since policy has no administration section).
      const migrated = await runMigrate(
        ['stores', 'up', '--app', appDir, '--policy', policyPath, '--config', configPath],
        () => {},
        undefined,
        MIGRATE_APPS,
      );
      assert.equal(migrated, 0);

      // 1) CLI mistri tenant init must name missing administration section.
      const err: string[] = [];
      t.mock.method(console, 'error', (...args: unknown[]) => err.push(args.map(String).join(' ')));
      const code = await runTenantCommand(['init', 'north', '--app', appDir, '--policy', policyPath, '--config', configPath], () => {});
      assert.equal(code, 1);
      assert.match(err.join('\n'), /no administration part/i);

      // 2) Direct maintenance putTenant (used by host.tenant) must also name missing administration section.
      await assert.rejects(
        () =>
          putTenant(
            { sqlite: dbPath },
            { appId: 'shelves', source: { id: 'shelves', connection: 'shelves' }, storeId: 'shelves-tenants' },
            { tenantId: 'north', status: 'active', expectedVersion: null, operator: 'test-host' },
          ),
        (error: unknown) =>
          error instanceof TenantMaintenanceRefusal && /no administration part|tenant-administration journal/i.test(error.message),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Gap 835: NUL bytes rejected in command keys and warm PG parameterized view caches', () => {
  const pgSchema = {
    dialect: 'postgres',
    label: 'PG Test',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: 'public',
        columns: [
          { name: 'id', type: 'text', nullable: false, primaryKey: true },
          { name: 'title', type: 'text', nullable: false, primaryKey: false },
        ],
        primaryKey: ['id'],
        foreignKeys: [],
        indexes: [],
      },
    ],
    views: [],
  } as unknown as DatabaseSchema;

  test('parseCommandKey rejects string keys containing NUL byte with CommandInputError', () => {
    assert.equal(parseCommandKey({ id: 'i1' }).id, 'i1');
    assert.throws(() => parseCommandKey({ id: 'i\u00001' }), CommandInputError);
  });

  test('PostgresViewRunner rejects NUL byte filter values even after warming the parameterized SQL cache', async () => {
    const runner = new PostgresViewRunner();
    let calls = 0;
    const db = {
      async query() {
        calls++;
        return { rows: [] };
      },
    };
    const baseView = {
      id: 'items',
      name: 'Items',
      base: 'item',
      columns: [{ path: 'id' }, { path: 'title' }],
    };

    // Warm compiledParamViews and compiledParamViewCounts caches with a valid string parameter.
    await runner.runView(db as never, pgSchema, { ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'first' }]] } });
    await runner.countView(db as never, pgSchema, { ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'first' }]] } });
    assert.equal(calls, 2);

    // Subsequent calls with NUL in the filter value must throw RequestFault BEFORE touching db.query.
    await assert.rejects(
      () =>
        runner.runView(db as never, pgSchema, { ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'bad\u0000val' }]] } }),
      RequestFault,
    );
    await assert.rejects(
      () =>
        runner.countView(db as never, pgSchema, { ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'bad\u0000val' }]] } }),
      RequestFault,
    );
    assert.equal(calls, 2, 'NUL byte filter value must never reach db.query on a warm cache');
  });

  test('postgresSnapshotReads rejects NUL byte filter values even after warming the parameterized SQL cache', async () => {
    let calls = 0;
    const pinned = {
      schema: pgSchema,
      assertCurrent() {},
      async execute(fragment: { text: string }) {
        calls++;
        return { rows: /\bcount\(/i.test(fragment.text) ? [{ n: '0' }] : [] };
      },
    };
    const adapter = postgresSnapshotReads(pinned as never);
    const baseView = { id: 'items', name: 'Items', base: 'item', columns: [{ path: 'id' }, { path: 'title' }] };

    await adapter.runView!({ ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'first' }]] } });
    await adapter.countView!({ ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'first' }]] } });
    assert.equal(calls, 2);

    await assert.rejects(
      () => adapter.runView!({ ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'bad\u0000val' }]] } }),
      RequestFault,
    );
    await assert.rejects(
      () => adapter.countView!({ ...baseView, filter: { groups: [[{ path: 'title', op: '=', value: 'bad\u0000val' }]] } }),
      RequestFault,
    );
    assert.equal(calls, 2, 'NUL byte filter value must never reach pinned snapshot query on a warm cache');
  });
});

describe('Gap 837: auth.password enforced on admin create, admin setPassword target, and reset-password', () => {
  test('createAccountAdministration enforces passwordPolicy on create and checks target email/name on setPassword', async () => {
    const adminUser = { id: 'admin-1', email: 'boss@clinic.example', name: 'Chief Admin', role: 'admin', banned: false };
    const targetUser = { id: 'user-2', email: 'priya.nair@clinic.example', name: 'Priya Nair', role: 'editor', banned: false };
    const created: Array<Record<string, unknown>> = [];
    const setPasswords: Array<Record<string, unknown>> = [];

    const api: AccountAdminApi = {
      async listUsers() {
        return { users: [adminUser, targetUser], total: 2 };
      },
      async getUser({ query }) {
        if (query.id === targetUser.id) return targetUser;
        throw new Error('not found');
      },
      async getSession() {
        return { user: adminUser, session: {} };
      },
      async createUser({ body }) {
        created.push(body as unknown as Record<string, unknown>);
        return { user: { id: 'new-1', email: body.email, name: body.name, role: body.role.join(','), banned: false } };
      },
      async setRole() {},
      async banUser() {},
      async unbanUser() {},
      async setUserPassword({ body }) {
        setPasswords.push(body as unknown as Record<string, unknown>);
      },
      async revokeUserSessions() {},
    };
    const audit = {
      async transaction<T>(fn: () => Promise<T>) {
        return fn();
      },
      async lock() {},
      async write() {},
    } as unknown as AccountAuditStore;

    const admin = createAccountAdministration(api, {
      passwords: true,
      passwordPolicy: { minLength: 12, refuse: 'common' },
      audit,
    });
    const headers = new Headers();
    const actor = { id: adminUser.id, who: adminUser.email };

    // Admin create: rejects short password (< 12), common/sequence password, and password containing target's email/name.
    await assert.rejects(
      () =>
        admin.change(
          headers,
          actor,
          { operation: 'create', email: 'sam@clinic.example', name: 'Sam Rivera', roles: ['editor'], password: 'ShortPass1!' },
          ['admin', 'editor'],
        ),
      (err: unknown) => err instanceof AccountAdminRefusal && err.status === 400 && /12/.test(err.message),
    );
    await assert.rejects(
      () =>
        admin.change(
          headers,
          actor,
          { operation: 'create', email: 'sam@clinic.example', name: 'Sam Rivera', roles: ['editor'], password: '123456789012' },
          ['admin', 'editor'],
        ),
      (err: unknown) =>
        err instanceof AccountAdminRefusal && err.status === 400 && /common|easy to guess|simple sequence/i.test(err.message),
    );
    await assert.rejects(
      () =>
        admin.change(
          headers,
          actor,
          { operation: 'create', email: 'sam@clinic.example', name: 'Sam Rivera', roles: ['editor'], password: 'Rivera!998877' },
          ['admin', 'editor'],
        ),
      (err: unknown) => err instanceof AccountAdminRefusal && err.status === 400 && /name or email/i.test(err.message),
    );
    assert.equal(created.length, 0);

    // Admin setPassword: rejects password containing TARGET's name/email, allows password containing ADMIN's name.
    await assert.rejects(
      () =>
        admin.change(headers, actor, { operation: 'setPassword', accountId: targetUser.id, password: 'Priya!Strong99' }, [
          'admin',
          'editor',
        ]),
      (err: unknown) => err instanceof AccountAdminRefusal && err.status === 400 && /name or email/i.test(err.message),
    );
    await admin.change(headers, actor, { operation: 'setPassword', accountId: targetUser.id, password: 'Chief!Timber99' }, [
      'admin',
      'editor',
    ]);
    assert.equal(setPasswords.length, 1);
  });

  test('accountSecurityPlugin checks target user on /admin/create-user, /admin/set-user-password, and /reset-password', async () => {
    class MockAPIError extends Error {
      status: string;
      body: { code: string; message: string };
      constructor(status: string, body: { code: string; message: string }) {
        super(body.message);
        this.status = status;
        this.body = body;
      }
    }
    const plugin = accountSecurityPlugin({
      password: { minLength: 12, refuse: 'common' },
      getAudit: () => undefined,
      createAuthMiddleware: (handler) => handler,
      APIError: MockAPIError,
    });
    const before = plugin.hooks.before[0]!;
    const handler = before.handler as (ctx: Record<string, unknown>) => Promise<void>;

    const target = { email: 'maya.lin@clinic.example', name: 'Maya Lin' };
    const adminSession = { user: { id: 'admin-1', email: 'boss@clinic.example', name: 'Chief Admin' } };
    const internalAdapter = {
      async findUserById(id: string) {
        return id === 'target-1' ? target : null;
      },
      async findVerificationValue(id: string) {
        return id === 'reset-password:tok123' ? { value: 'target-1', expiresAt: new Date(Date.now() + 60_000) } : null;
      },
    };

    // 1) /admin/create-user matched and enforces policy
    assert.equal(before.matcher({ path: '/admin/create-user', context: {} }), true);
    await assert.rejects(
      () =>
        handler({
          path: '/admin/create-user',
          body: { email: 'new@clinic.example', name: 'New Person', password: 'short' },
          context: { session: adminSession, internalAdapter },
        }),
      (err: unknown) => err instanceof MockAPIError && err.body.code === 'PASSWORD_TOO_SHORT',
    );

    // 2) /admin/set-user-password checks target user (Maya), not acting admin (Chief)
    await assert.rejects(
      () =>
        handler({
          path: '/admin/set-user-password',
          body: { userId: 'target-1', newPassword: 'Maya!Passphrase99' },
          context: { session: adminSession, internalAdapter },
        }),
      (err: unknown) => err instanceof MockAPIError && err.body.code === 'PASSWORD_WEAK',
    );
    await handler({
      path: '/admin/set-user-password',
      body: { userId: 'target-1', newPassword: 'Chief!Timber99' },
      context: { session: adminSession, internalAdapter },
    });

    // 3) /reset-password looks up target user via reset token and rejects password containing target's email/name
    await assert.rejects(
      () =>
        handler({
          path: '/reset-password',
          body: { token: 'tok123', newPassword: 'Maya!Passphrase99' },
          context: { session: null, internalAdapter },
        }),
      (err: unknown) => err instanceof MockAPIError && err.body.code === 'PASSWORD_WEAK',
    );
    await handler({
      path: '/reset-password',
      body: { token: 'tok123', newPassword: 'Quiet!Lantern99' },
      context: { session: null, internalAdapter },
    });
  });
});
