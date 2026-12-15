/**
 * Wave 4 (v1.9.0) verification suite — Horizontal PostgreSQL Sharding production readiness
 * plus `mistri deploy init` (GitHub Actions workflow scaffold) & `mistri deploy plan`
 * (deterministic offline deployment diff):
 *
 * 1. Online Tenant Shard Migration (`moveTenantShard` & `mistri shard move`):
 *    - Validation (source != target, active target shard, unknown/migrating tenant, CLI args)
 *    - `--dry-run` structured FK-topological plan & row counts without mutations
 *    - Full live cutover with write fencing (`assertTenantAcceptsWrites`), batched FK-ordered
 *      copy (including self-FK rows), exact per-table count verification, and atomic directory flip
 *    - Clean rollback on pre-cutover failure and on count-verification mismatch
 *    - Optional live PostgreSQL multi-schema cutover when `MISTRI_PG_TEST_URL` / `DATABASE_URL` is set
 * 2. Cross-Shard FK & Unique Diagnostics (`checkSharding.ts`):
 *    - `sharding-cross-shard-fk`, `sharding-fk-missing-shard-key`,
 *      `sharding-placement-fk-mismatch`, and `sharding-unique-without-shard-key`
 * 3. Shard + Read-Replica Interaction Verification (`openShardedAppSource` + `PostgresAdapter`):
 *    - Per-shard replica URL resolution & boot-time `hasReplicas()` activation
 *    - Lag-tolerant reads routed to shard replicas, writes anchored to shard primaries,
 *      and per-shard read-your-write isolation
 * 4. `mistri deploy init` & `mistri deploy plan`:
 *    - Pinned GitHub Actions workflow generation for `cloudflare`, `cloud-run`, and `ecs`
 *    - Deterministic offline diffing with `--current <json>`, `--json`, and strict secret redaction
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import type { Adapter } from '../packages/engine/src/adapters/adapter.js';
import { PostgresAdapter } from '../packages/engine/src/adapters/postgres.js';
import { PgConnectionManager, type PgClient, type PgPool, type PgPoolOptions } from '../packages/engine/src/adapters/postgresPool.js';
import { hasReplicas, lagTolerantReads, readsAs } from '../packages/engine/src/adapters/replicas.js';
import { createShardedAdapter } from '../packages/engine/src/adapters/shardedAdapter.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { createShardRouter } from '../packages/engine/src/shared/sharding.js';
import {
  openPostgresShardDirectory,
  provisionPostgresShardDirectory,
} from '../packages/mistri/src/adapters/sharding/postgresShardDirectory.js';
import { MemoryShardDirectory, TenantMovedError } from '../packages/mistri/src/adapters/sharding/shardDirectory.js';
import {
  assertTenantAcceptsWrites,
  moveTenantShard,
  resolveTenantScopedTables,
  type MoveTenantShardOptions,
  type TenantShardMigrationResult,
  type TenantShardTablePlan,
  type TenantTableSpec,
  type TenantWriteFence,
} from '../packages/mistri/src/adapters/sharding/tenantShardMigration.js';
import { openShardedAppSource } from '../packages/mistri/src/server/app/appShardedSource.js';
import {
  shardingFindings,
  type ShardingCheckCode,
  type ShardingCheckFinding,
  type ShardingUniqueIndexMeta,
} from '../packages/mistri/src/server/build/checkSharding.js';
import { runShardCommand } from '../packages/mistri/src/server/cli/shardCommand.js';
import { runDeployCommand } from '../packages/mistri/src/server/deploy/command.js';
import {
  computeDeployPlanDiff,
  formatDeployPlanDiff,
  isSecretEnvKey,
  parseCurrentPlanSnapshot,
  readDesiredPlanSnapshot,
  type DeployPlanChange,
  type DeployPlanDiff,
  type DeployPlanSnapshot,
  type TrafficSplit,
} from '../packages/mistri/src/server/deploy/planDiff.js';
import {
  displayTargetName,
  normalizeDeployTarget,
  renderDeployWorkflow,
  workflowFilePath,
  workflowNextSteps,
} from '../packages/mistri/src/server/deploy/workflow.js';
import type { AppDef } from '../packages/mistri/src/shared/appModel.js';

const LIVE_PG_URL = (process.env.MISTRI_PG_TEST_URL || process.env.DATABASE_URL || process.env.TABLEWALK_TEST_PG || '').trim();
const HAS_LIVE_PG = /^postgres(?:ql)?:\/\//i.test(LIVE_PG_URL);

/* ========================================================================= *
 * 1. Online Tenant Shard Migration (`moveTenantShard` & `mistri shard move`)*
 * ========================================================================= */
describe('Wave 4.1 — Online Tenant Shard Migration (moveTenantShard & mistri shard move)', () => {
  function createTenantShardFixture(dir: string) {
    const s0Path = join(dir, 'shard-0.db');
    const s1Path = join(dir, 'shard-1.db');
    const ddl = `
      PRAGMA foreign_keys = ON;
      CREATE TABLE plans (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE TABLE organizations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL
      );
      CREATE TABLE departments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        org_id TEXT NOT NULL REFERENCES organizations(id),
        parent_dept_id TEXT REFERENCES departments(id),
        title TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        dept_id TEXT NOT NULL REFERENCES departments(id),
        summary TEXT NOT NULL
      );
    `;
    for (const file of [s0Path, s1Path]) {
      const db = new DatabaseSync(file);
      db.exec(ddl);
      db.close();
    }

    // Seed shard-0 with two tenants: `acme` (to migrate) and `globex` (must remain untouched).
    const seed = new DatabaseSync(s0Path);
    seed.exec(`
      INSERT INTO plans (id, name) VALUES ('pro', 'Pro Plan');
      INSERT INTO organizations (id, tenant_id, name) VALUES
        ('org-acme', 'acme', 'Acme Corp'),
        ('org-globex', 'globex', 'Globex LLC');
      INSERT INTO departments (id, tenant_id, org_id, parent_dept_id, title) VALUES
        ('dept-child', 'acme', 'org-acme', NULL, 'Child Dept'),
        ('dept-root', 'acme', 'org-acme', NULL, 'Root Dept'),
        ('dept-globex', 'globex', 'org-globex', NULL, 'Globex Eng');
      UPDATE departments SET parent_dept_id = 'dept-root' WHERE id = 'dept-child';
      INSERT INTO tasks (id, tenant_id, dept_id, summary) VALUES
        (1, 'acme', 'dept-root', 'Task A1'),
        (2, 'acme', 'dept-child', 'Task A2'),
        (3, 'acme', 'dept-child', 'Task A3'),
        (4, 'acme', 'dept-root', 'Task A4'),
        (5, 'acme', 'dept-child', 'Task A5'),
        (10, 'globex', 'dept-globex', 'Globex Task 1');
    `);
    seed.close();

    const shard0 = new SqliteAdapter(s0Path, 'shard-0');
    const shard1 = new SqliteAdapter(s1Path, 'shard-1');
    const adapters = new Map<string, Adapter>([
      ['shard-0', shard0],
      ['shard-1', shard1],
    ]);
    return { shard0, shard1, adapters, s0Path, s1Path };
  }

  test('validates source != target, active target shard, tenant existence, and CLI arguments', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-move-val-'));
    const { shard0, shard1, adapters } = createTenantShardFixture(dir);
    const directory = new MemoryShardDirectory({ strategy: 'directory' });
    await directory.registerShard({ shardId: 'shard-0', label: 'S0', status: 'active', weight: 1 });
    await directory.registerShard({ shardId: 'shard-1', label: 'S1', status: 'draining', weight: 1 });
    await directory.placeTenant({ tenantId: 'acme', shardId: 'shard-0', displayName: 'Acme' });
    t.after(async () => {
      await shard0.close();
      await shard1.close();
      await directory.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const openShard = async (id: string) => adapters.get(id)!;

    // Source === target rejected
    await assert.rejects(
      () => moveTenantShard({ directory, tenantId: 'acme', targetShardId: 'shard-0', openShard }),
      /already placed on shard "shard-0"/,
    );
    // Non-active target rejected
    await assert.rejects(
      () => moveTenantShard({ directory, tenantId: 'acme', targetShardId: 'shard-1', openShard }),
      /must be active.*draining/,
    );
    // Unknown target shard rejected
    await assert.rejects(() => moveTenantShard({ directory, tenantId: 'acme', targetShardId: 'shard-9', openShard }), /not registered/);
    // Unknown tenant rejected
    await assert.rejects(() => moveTenantShard({ directory, tenantId: 'missing', targetShardId: 'shard-1', openShard }), /Unknown tenant/);

    // CLI argument validation (exit code 2)
    const errs: string[] = [];
    const deps = { openDirectory: async () => directory, openShard, writeError: (l: string) => errs.push(l) };
    assert.equal(await runShardCommand(['move', '--to', 'shard-1'], () => {}, deps), 2);
    assert.equal(await runShardCommand(['move', '--tenant', 'acme'], () => {}, deps), 2);
    assert.equal(await runShardCommand(['move', '--tenant', 'acme', '--to', 'bad shard!'], () => {}, deps), 2);
    assert.equal(await runShardCommand(['move', '--tenant', 'acme', '--to', 'shard-1', '--batch-size', '0'], () => {}, deps), 2);
    assert.ok(errs.length >= 4);
  });

  test('dry-run returns FK-topological migration plan with row counts and makes zero mutations', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-move-dry-'));
    const { shard0, shard1, adapters } = createTenantShardFixture(dir);
    const directory = new MemoryShardDirectory({ strategy: 'directory' });
    await directory.registerShard({ shardId: 'shard-0', label: 'S0', status: 'active', weight: 1 });
    await directory.registerShard({ shardId: 'shard-1', label: 'S1', status: 'active', weight: 1 });
    await directory.placeTenant({ tenantId: 'acme', shardId: 'shard-0', displayName: 'Acme' });
    t.after(async () => {
      await shard0.close();
      await shard1.close();
      await directory.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const app: Pick<AppDef, 'resources'> = {
      resources: {
        plans: { owner: 'global' },
        organizations: { owner: 'tenant' },
        departments: { owner: 'tenant' },
        tasks: { owner: 'tenant' },
      },
    };
    const schema = await shard0.introspect();
    const resolved = resolveTenantScopedTables(schema, { app });
    assert.deepEqual(
      resolved.map((r) => r.table),
      ['organizations', 'departments', 'tasks'],
      'FK-topological parent-before-child order excluding global table',
    );

    const out: string[] = [];
    const code = await runShardCommand(
      [
        'move',
        '--url',
        'postgres://control@localhost/mistri',
        '--tenant',
        'acme',
        '--to',
        'shard-1',
        '--dry-run',
        '--batch-size',
        '2',
        '--json',
      ],
      (line) => out.push(line),
      {
        openDirectory: async () => directory,
        openShard: async (id) => adapters.get(id)!,
        app,
      },
    );
    assert.equal(code, 0);
    const plan = JSON.parse(out.join('\n')) as TenantShardMigrationResult & { command: string };
    assert.equal(plan.command, 'move');
    assert.equal(plan.dryRun, true);
    assert.equal(plan.sourceShard, 'shard-0');
    assert.equal(plan.targetShard, 'shard-1');
    assert.equal(plan.batchSize, 2);
    assert.equal(plan.cutover, false);
    assert.equal(plan.verified, false);
    assert.equal(plan.totalRows, 8);
    assert.deepEqual(
      plan.tables.map((x: TenantShardTablePlan) => [x.table, x.rowCount]),
      [
        ['organizations', 1],
        ['departments', 2],
        ['tasks', 5],
      ],
    );

    // Zero mutations on directory or target shard
    assert.equal((await directory.getTenant('acme'))?.shardId, 'shard-0');
    assert.equal((await directory.getTenant('acme'))?.status, 'active');
    assert.equal(await shard1.count('organizations'), 0);
    assert.equal(await shard1.count('tasks'), 0);
  });

  test('executes full cutover with write fence, FK-ordered batched copy, verification, and atomic directory flip', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-move-live-'));
    const { shard0, shard1, adapters } = createTenantShardFixture(dir);
    const directory = new MemoryShardDirectory({ strategy: 'directory' });
    await directory.registerShard({ shardId: 'shard-0', label: 'S0', status: 'active', weight: 1 });
    await directory.registerShard({ shardId: 'shard-1', label: 'S1', status: 'active', weight: 1 });
    await directory.placeTenant({ tenantId: 'acme', shardId: 'shard-0', displayName: 'Acme' });
    await directory.placeTenant({ tenantId: 'globex', shardId: 'shard-0', displayName: 'Globex' });
    await directory.indexAccountTenant({ accountId: 'u-1', tenantId: 'acme', shardId: 'shard-0', status: 'active' });
    await directory.upsertHost({
      host: 'acme.example.com',
      tenantId: 'acme',
      shardId: 'shard-0',
      app: 'crm',
      kind: 'subdomain',
      status: 'active',
      primary: true,
    });
    t.after(async () => {
      await shard0.close();
      await shard1.close();
      await directory.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const fenceLog: string[] = [];
    const copiedTables: string[] = [];
    let rejectedConcurrentWrite = false;
    const writeFence: TenantWriteFence = {
      async acquire(tenantId, sourceShardId) {
        fenceLog.push(`acquire:${tenantId}:${sourceShardId}`);
        // While migrating, concurrent writes must be rejected cleanly with TenantMovedError
        await assert.rejects(() => assertTenantAcceptsWrites(directory, tenantId), TenantMovedError);
        rejectedConcurrentWrite = true;
      },
      async release(tenantId, sourceShardId) {
        fenceLog.push(`release:${tenantId}:${sourceShardId}`);
      },
    };

    const explicitTables: readonly TenantTableSpec[] = [
      { table: 'tasks', tenantColumn: 'tenant_id' },
      { table: 'departments', tenantColumn: 'tenant_id' },
      { table: 'organizations', tenantColumn: 'tenant_id' },
    ];
    const moveOpts: MoveTenantShardOptions = {
      directory,
      tenantId: 'acme',
      targetShardId: 'shard-1',
      openShard: async (id) => adapters.get(id)!,
      tables: explicitTables,
      batchSize: 2,
      writeFence,
      onAfterCopyTable: async (table) => {
        copiedTables.push(table);
      },
    };
    const result = await moveTenantShard(moveOpts);

    assert.equal(result.dryRun, false);
    assert.equal(result.cutover, true);
    assert.equal(result.verified, true);
    assert.equal(result.sourceShard, 'shard-0');
    assert.equal(result.targetShard, 'shard-1');
    assert.equal(result.totalRows, 8);
    assert.equal(rejectedConcurrentWrite, true);
    assert.deepEqual(fenceLog, ['acquire:acme:shard-0', 'release:acme:shard-0']);
    // Even though explicitTables were passed child-first, topological ordering copies parents first
    assert.deepEqual(copiedTables, ['organizations', 'departments', 'tasks']);

    // Directory mapping (tenant + account_tenant + host) atomically flipped to shard-1
    const afterPlacement = await assertTenantAcceptsWrites(directory, 'acme');
    assert.equal(afterPlacement.shardId, 'shard-1');
    assert.equal(afterPlacement.status, 'active');
    assert.equal((await directory.tenantsForAccount('u-1'))[0]?.shardId, 'shard-1');
    assert.equal((await directory.getHost('acme.example.com'))?.shardId, 'shard-1');

    // Target shard holds exact copied rows for acme (and ZERO rows for globex)
    assert.equal(await shard1.count('organizations'), 1);
    assert.equal(await shard1.count('departments'), 2);
    assert.equal(await shard1.count('tasks'), 5);
    assert.equal(await shard1.count('tasks', { groups: [[{ column: 'tenant_id', op: '=', value: 'globex' }]] }), 0);
    // Globex remains untouched on shard-0
    assert.equal((await directory.getTenant('globex'))?.shardId, 'shard-0');
    assert.equal(await shard0.count('tasks', { groups: [[{ column: 'tenant_id', op: '=', value: 'globex' }]] }), 1);
  });

  test('rolls back copied target rows and restores source mapping cleanly when cutover fails', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-move-rb-'));
    const { shard0, shard1, adapters } = createTenantShardFixture(dir);
    const directory = new MemoryShardDirectory({ strategy: 'directory' });
    await directory.registerShard({ shardId: 'shard-0', label: 'S0', status: 'active', weight: 1 });
    await directory.registerShard({ shardId: 'shard-1', label: 'S1', status: 'active', weight: 1 });
    await directory.placeTenant({ tenantId: 'acme', shardId: 'shard-0', displayName: 'Acme' });
    t.after(async () => {
      await shard0.close();
      await shard1.close();
      await directory.close();
      rmSync(dir, { recursive: true, force: true });
    });

    let fenceReleased = false;
    await assert.rejects(
      () =>
        moveTenantShard({
          directory,
          tenantId: 'acme',
          targetShardId: 'shard-1',
          openShard: async (id) => adapters.get(id)!,
          batchSize: 2,
          writeFence: {
            async acquire() {},
            async release() {
              fenceReleased = true;
            },
          },
          onBeforeCutover: async () => {
            // Confirm rows actually landed on target before failure triggers rollback
            assert.equal(await shard1.count('tasks'), 5);
            throw new Error('simulated control-plane outage before cutover');
          },
        }),
      /simulated control-plane outage/,
    );

    assert.equal(fenceReleased, true, 'write fence must be released on rollback');
    assert.equal((await directory.getTenant('acme'))?.shardId, 'shard-0', 'source shard mapping restored');
    assert.equal((await directory.getTenant('acme'))?.status, 'active', 'tenant status restored from migrating to active');
    assert.equal(await shard1.count('organizations'), 0, 'target organizations rolled back');
    assert.equal(await shard1.count('departments'), 0, 'target departments rolled back');
    assert.equal(await shard1.count('tasks'), 0, 'target tasks rolled back');
    // Source data remains completely intact
    assert.equal(await shard0.count('tasks', { groups: [[{ column: 'tenant_id', op: '=', value: 'acme' }]] }), 5);
  });

  test('rolls back when row-count verification detects source/target mismatch', async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w4-move-verify-'));
    const { shard0, shard1, adapters, s0Path } = createTenantShardFixture(dir);
    const directory = new MemoryShardDirectory({ strategy: 'directory' });
    await directory.registerShard({ shardId: 'shard-0', label: 'S0', status: 'active', weight: 1 });
    await directory.registerShard({ shardId: 'shard-1', label: 'S1', status: 'active', weight: 1 });
    await directory.placeTenant({ tenantId: 'acme', shardId: 'shard-0', displayName: 'Acme' });
    t.after(async () => {
      await shard0.close();
      await shard1.close();
      await directory.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Inject a rogue row on shard-0 via an external writer during copy so post-copy count verification mismatches
    await assert.rejects(
      () =>
        moveTenantShard({
          directory,
          tenantId: 'acme',
          targetShardId: 'shard-1',
          openShard: async (id) => adapters.get(id)!,
          onAfterCopyTable: async (table) => {
            if (table === 'tasks') {
              const ext = new DatabaseSync(s0Path);
              try {
                ext.exec(`INSERT INTO tasks (id, tenant_id, dept_id, summary) VALUES (99, 'acme', 'dept-root', 'Rogue write')`);
              } finally {
                ext.close();
              }
            }
          },
        }),
      /Row count verification failed for table "tasks"/,
    );

    assert.equal((await directory.getTenant('acme'))?.shardId, 'shard-0');
    assert.equal((await directory.getTenant('acme'))?.status, 'active');
    assert.equal(await shard1.count('tasks'), 0);
    assert.equal(await shard1.count('organizations'), 0);
  });

  test(
    'Live PostgreSQL multi-schema online tenant shard move (cutover + verification)',
    { skip: HAS_LIVE_PG ? false : 'MISTRI_PG_TEST_URL / DATABASE_URL is not set' },
    async (t: TestContext) => {
      const pgSpecifier = 'pg';
      const pgMod = (await import(pgSpecifier)) as {
        Client: new (opts: { connectionString: string }) => {
          connect(): Promise<void>;
          query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
          end(): Promise<void>;
        };
      };
      const suffix = randomUUID().slice(0, 8);
      const schema0 = `w4_v190_s0_${suffix}`;
      const schema1 = `w4_v190_s1_${suffix}`;
      const tenantId = `tenant_live_${suffix}`;
      const admin = new pgMod.Client({ connectionString: LIVE_PG_URL });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema0}`);
      await admin.query(`CREATE SCHEMA ${schema1}`);
      for (const s of [schema0, schema1]) {
        await admin.query(`CREATE TABLE ${s}.accounts (id text PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL)`);
        await admin.query(
          `CREATE TABLE ${s}.orders (id integer PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL REFERENCES ${s}.accounts(id), total integer NOT NULL)`,
        );
      }
      await admin.query(`INSERT INTO ${schema0}.accounts (id, tenant_id, name) VALUES ('a1', $1, 'Live Co')`, [tenantId]);
      await admin.query(`INSERT INTO ${schema0}.orders (id, tenant_id, account_id, total) VALUES (1, $1, 'a1', 100), (2, $1, 'a1', 250)`, [
        tenantId,
      ]);

      await provisionPostgresShardDirectory(LIVE_PG_URL, {
        appId: `w4-v190-${suffix}`,
        sourceId: 'main',
        storeId: `w4-v190-dir-${suffix}`,
        strategy: 'directory',
        buckets: 64,
      });
      const dir = await openPostgresShardDirectory(LIVE_PG_URL, { listen: false });
      const pg0 = new PostgresAdapter(LIVE_PG_URL, 'shard-0', [schema0]);
      const pg1 = new PostgresAdapter(LIVE_PG_URL, 'shard-1', [schema1]);
      t.after(async () => {
        await pg0.close();
        await pg1.close();
        await dir.close();
        await admin.query(`DROP SCHEMA IF EXISTS ${schema0} CASCADE`).catch(() => {});
        await admin.query(`DROP SCHEMA IF EXISTS ${schema1} CASCADE`).catch(() => {});
        await admin.end();
      });

      await dir.registerShard({ shardId: 'shard-0', label: 'PG0', status: 'active', weight: 1 });
      await dir.registerShard({ shardId: 'shard-1', label: 'PG1', status: 'active', weight: 1 });
      await dir.placeTenant({ tenantId, shardId: 'shard-0', displayName: 'Live Co' });

      const moved = await moveTenantShard({
        directory: dir,
        tenantId,
        targetShardId: 'shard-1',
        openShard: async (id) => (id === 'shard-0' ? pg0 : pg1),
        batchSize: 1,
      });
      assert.equal(moved.cutover, true);
      assert.equal(moved.verified, true);
      assert.equal(moved.totalRows, 3);
      assert.equal(await dir.shardForTenant(tenantId), 'shard-1');
    },
  );
});

/* ========================================================================= *
 * 2. Cross-Shard FK & Unique Diagnostics in `checkSharding.ts`              *
 * ========================================================================= */
describe('Wave 4.2 — Cross-shard FK & unique-without-shard-key diagnostics (checkSharding.ts)', () => {
  const schema: DatabaseSchema = {
    label: 'test',
    readAt: new Date(0).toISOString(),
    dialect: 'postgres',
    tables: [
      {
        id: 'customers',
        name: 'customers',
        schema: 'public',
        isView: false,
        columns: [
          { name: 'id', type: 'text', nullable: false, primaryKey: true },
          { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
          { name: 'email', type: 'text', nullable: false, primaryKey: false },
          { name: 'plan_id', type: 'text', nullable: false, primaryKey: false },
          { name: 'country_code', type: 'text', nullable: false, primaryKey: false },
        ],
        unique: ['email'],
        uniquePairs: [
          ['tenant_id', 'id'],
          ['email', 'country_code'],
        ],
      },
      {
        id: 'orders',
        name: 'orders',
        schema: 'public',
        isView: false,
        columns: [
          { name: 'id', type: 'text', nullable: false, primaryKey: true },
          { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
          { name: 'customer_id', type: 'text', nullable: false, primaryKey: false },
          { name: 'warehouse_id', type: 'text', nullable: false, primaryKey: false },
          { name: 'invoice_no', type: 'text', nullable: false, primaryKey: false },
        ],
        unique: ['invoice_no'],
      },
      {
        id: 'order_items',
        name: 'order_items',
        schema: 'public',
        isView: false,
        columns: [
          { name: 'id', type: 'text', nullable: false, primaryKey: true },
          { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
          { name: 'order_id', type: 'text', nullable: false, primaryKey: false },
        ],
      },
      {
        id: 'warehouses',
        name: 'warehouses',
        schema: 'public',
        isView: false,
        columns: [
          { name: 'id', type: 'text', nullable: false, primaryKey: true },
          { name: 'region_id', type: 'text', nullable: false, primaryKey: false },
        ],
      },
      {
        id: 'plans',
        name: 'plans',
        schema: 'public',
        isView: false,
        columns: [
          { name: 'id', type: 'text', nullable: false, primaryKey: true },
          { name: 'featured_order_id', type: 'text', nullable: true, primaryKey: false },
        ],
      },
      {
        id: 'countries',
        name: 'countries',
        schema: 'public',
        isView: false,
        columns: [{ name: 'code', type: 'text', nullable: false, primaryKey: true }],
      },
    ],
    foreignKeys: [
      // 1. Cross-group sharded -> sharded (tenant group -> region group): ERROR
      {
        name: 'orders_warehouse_fk',
        from: { table: 'orders', columns: ['warehouse_id'] },
        to: { table: 'warehouses', columns: ['id'] },
        onDelete: 'no action',
      },
      // 2. Same-group sharded -> sharded WITHOUT shard key in FK: WARNING
      {
        name: 'orders_customer_fk',
        from: { table: 'orders', columns: ['customer_id'] },
        to: { table: 'customers', columns: ['id'] },
        onDelete: 'no action',
      },
      // 3. Same-group sharded -> sharded WITH composite shard key (tenant_id, order_id): VALID (no finding)
      {
        name: 'order_items_order_fk',
        from: { table: 'order_items', columns: ['tenant_id', 'order_id'] },
        to: { table: 'orders', columns: ['tenant_id', 'id'] },
        onDelete: 'cascade',
      },
      // 4. Sharded -> Global/Unsharded (customers.plan_id -> plans.id): ERROR
      {
        name: 'customers_plan_fk',
        from: { table: 'customers', columns: ['plan_id'] },
        to: { table: 'plans', columns: ['id'] },
        onDelete: 'no action',
      },
      // 5. Global/Unsharded -> Sharded (plans.featured_order_id -> orders.id): ERROR
      {
        name: 'plans_order_fk',
        from: { table: 'plans', columns: ['featured_order_id'] },
        to: { table: 'orders', columns: ['id'] },
        onDelete: 'set null',
      },
      // 6. Sharded -> Reference (customers.country_code -> countries.code): VALID (replicated reference table)
      {
        name: 'customers_country_fk',
        from: { table: 'customers', columns: ['country_code'] },
        to: { table: 'countries', columns: ['code'] },
        onDelete: 'no action',
      },
    ],
  };

  test('detects cross-shard FKs, missing shard keys in co-located FKs, placement mismatches, and unique indexes omitting shard key', () => {
    const app: Pick<AppDef, 'sources' | 'resources'> = {
      sources: {
        main: {
          connection: 'main',
          default: true,
          sharding: {
            groups: {
              tenant: { keyType: 'text', strategy: 'hash' },
              region: { keyType: 'text', strategy: 'hash' },
            },
          },
        },
      },
      resources: {
        customers: { placement: { kind: 'sharded', group: 'tenant', key: 'tenant_id' } },
        orders: { placement: { kind: 'sharded', group: 'tenant', key: 'tenant_id' } },
        order_items: { placement: { kind: 'sharded', group: 'tenant', key: 'tenant_id' } },
        warehouses: { placement: { kind: 'sharded', group: 'region', key: 'region_id' } },
        plans: { placement: { kind: 'unsharded' } },
        countries: { placement: { kind: 'reference', writable: false } },
      },
    };

    const extraUnique: readonly ShardingUniqueIndexMeta[] = [
      { table: 'order_items', name: 'order_items_order_id_uq', columns: ['order_id'] },
    ];
    const findings: ShardingCheckFinding[] = shardingFindings(app, schema, { uniqueIndexes: extraUnique });
    const byCode = (code: ShardingCheckCode) => findings.filter((f) => f.code === code);

    // Cross-group FK (orders -> warehouses)
    const crossShard = byCode('sharding-cross-shard-fk');
    assert.equal(crossShard.length, 1);
    assert.equal(crossShard[0]?.severity, 'error');
    assert.match(crossShard[0]!.message, /warehouses/);

    // Same-group FK omitting shard key (orders -> customers), while order_items -> orders is clean!
    const missingKey = byCode('sharding-fk-missing-shard-key');
    assert.equal(missingKey.length, 1);
    assert.equal(missingKey[0]?.severity, 'warning');
    assert.match(missingKey[0]!.message, /orders\(customer_id\)/);

    // Sharded <-> Global/Unsharded mismatch (both directions), while sharded -> reference (countries) is clean!
    const mismatch = byCode('sharding-placement-fk-mismatch');
    assert.equal(mismatch.length, 2);
    assert.ok(mismatch.every((f) => f.severity === 'error'));
    assert.ok(mismatch.some((f) => f.message.includes('customers(plan_id)')));
    assert.ok(mismatch.some((f) => f.message.includes('plans(featured_order_id)')));
    assert.ok(!findings.some((f) => f.message.includes('countries')), 'reference table FK must be allowed');

    // Unique indexes omitting shard key: customers(email), customers(email, country_code), orders(invoice_no), order_items(order_id)
    // While customers(tenant_id, id) INCLUDES tenant_id and must NOT warn!
    const uniqueFindings = byCode('sharding-unique-without-shard-key');
    assert.equal(uniqueFindings.length, 4);
    assert.ok(uniqueFindings.every((f) => f.severity === 'warning'));
    assert.ok(!uniqueFindings.some((f) => f.message.includes('(tenant_id, id)')));
  });

  test('allows self-routing vbucket-ulid PK unique index and directory-backed sharded resources cleanly', () => {
    const cleanSchema: DatabaseSchema = {
      label: 'clean',
      readAt: new Date(0).toISOString(),
      dialect: 'postgres',
      tables: [
        {
          id: 'events',
          name: 'events',
          schema: 'public',
          isView: false,
          columns: [
            { name: 'id', type: 'text', nullable: false, primaryKey: true },
            { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
            { name: 'external_key', type: 'text', nullable: false, primaryKey: false },
          ],
          unique: ['id'],
          uniquePairs: [['tenant_id', 'external_key']],
        },
      ],
      foreignKeys: [],
    };
    const app: Pick<AppDef, 'resources'> = {
      resources: {
        events: { placement: { kind: 'sharded', group: 'tenant', key: 'tenant_id', id: 'vbucket-ulid' } },
      },
    };
    assert.deepEqual(shardingFindings(app, cleanSchema), []);
  });
});

/* ========================================================================= *
 * 3. Shard + Read-Replica Interaction Verification                          *
 * ========================================================================= */
describe('Wave 4.3 — Shard + Read-Replica Read/Write Split Routing', () => {
  function createMockPgPoolLoader(log: Array<{ host: string; sql: string }>, hostOfUrl: (url: string) => string) {
    const load = async () => ({
      Pool: class MockPool implements PgPool {
        private readonly host: string;
        constructor(private readonly cfg: PgPoolOptions) {
          this.host = hostOfUrl(cfg.connectionString ?? '');
        }
        on(): void {}
        async connect(): Promise<PgClient> {
          const host = this.host;
          const client = {
            processID: 1001,
            async query(textOrCfg: string | { text: string; values?: unknown[] }, _params?: unknown[]) {
              const sql = typeof textOrCfg === 'string' ? textOrCfg : textOrCfg.text;
              log.push({ host, sql });
              if (/SELECT COUNT\(\*\)/i.test(sql)) {
                return { rows: [{ n: 1, count: '1' }], fields: [{ name: 'n' }], rowCount: 1 };
              }
              if (/^SELECT\s/i.test(sql.trim())) {
                return {
                  rows: [{ id: 1, tenant_id: 't1', source_host: host }],
                  fields: [{ name: 'id' }, { name: 'tenant_id' }, { name: 'source_host' }],
                  rowCount: 1,
                };
              }
              return { rows: [{ id: 1, tenant_id: 't1' }], fields: [{ name: 'id' }, { name: 'tenant_id' }], rowCount: 1 };
            },
            release(): void {},
          } as unknown as PgClient;
          await this.cfg.onConnect(client);
          return client;
        }
        async query(textOrCfg: string | { text: string; values?: unknown[] }, params?: unknown[]) {
          const client = await this.connect();
          try {
            return await (client.query as (a: unknown, b?: unknown) => Promise<never>)(textOrCfg, params);
          } finally {
            client.release();
          }
        }
        async end(): Promise<void> {}
      },
    });
    return load;
  }

  test('openShardedAppSource resolves per-shard replicas and passes them with shardId to connectShard', async (t: TestContext) => {
    const registry = new Registry();
    registry.add({
      name: 'main',
      source: 'config',
      url: 'postgres://app@shard0-primary.local:5432/app',
      shards: {
        strategy: 'hash',
        buckets: 16,
        nodes: [
          {
            id: 'shard-0',
            url: 'postgres://app@shard0-primary.local:5432/app',
            buckets: [[0, 7]],
          },
          {
            id: 'shard-1',
            url: 'postgres://app@shard1-primary.local:5432/app',
            pool: { read: 4, prewarmReaders: 2 },
            replicas: ['postgres://reader@shard1-replica.local:5432/app'],
            buckets: [[8, 15]],
          },
        ],
      },
    });

    const connectedCalls: Array<{ url: string; replicas?: readonly string[]; shardId?: string; prewarmReaders?: number }> = [];
    const fakeSchema: DatabaseSchema = {
      label: 'fake',
      readAt: new Date(0).toISOString(),
      dialect: 'postgres',
      tables: [
        {
          id: 'orders',
          name: 'orders',
          schema: 'public',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const app = {
      id: 'shop',
      name: 'Shop',
      sources: { main: { connection: 'main', sharding: { groups: { tenant: { keyType: 'text', strategy: 'hash' } } } } },
      resources: { orders: { source: 'main', placement: { kind: 'sharded', group: 'tenant', key: 'tenant_id' } } },
      views: {},
      pages: {},
      ui: {},
    } as unknown as AppDef;

    const opened = await openShardedAppSource(registry, 'main', app, ['main'], undefined, {
      connectShard: (url, opts = {}) => {
        connectedCalls.push({
          url,
          replicas: opts.replicas,
          shardId: opts.postgres?.shardId,
          prewarmReaders: opts.postgres?.prewarmReaders,
        });
        const mgr = new PgConnectionManager(url, undefined, undefined, {
          shardId: opts.postgres?.shardId,
          ...(opts.replicas ? { replicas: opts.replicas } : {}),
        });
        const adapter: Adapter = {
          dialect: 'postgres',
          introspect: async () => fakeSchema,
          query: async () => ({ columns: ['id', 'tenant_id'], rows: [], ms: 0, sql: { text: '', params: [] } }),
          count: async () => 0,
          close: async () => mgr.close(),
        };
        return adapter;
      },
    });
    t.after(async () => {
      await registry.closeAll();
    });

    assert.ok(opened);
    // Even though shard-0 had no replicas and shard-1 did, openShardedAppSource initialized shard-1 so hasReplicas() is true immediately!
    assert.equal(hasReplicas(), true);
    const s1Call = connectedCalls.find((c) => c.shardId === 'shard-1');
    assert.ok(s1Call);
    assert.equal(s1Call.url, 'postgres://app@shard1-primary.local:5432/app');
    assert.equal(s1Call.prewarmReaders, 2);
    assert.deepEqual(s1Call.replicas, ['postgres://reader@shard1-replica.local:5432/app']);
  });

  test('ShardedAdapter routes lag-tolerant reads to shard replica, keeps writes on shard primary, and isolates RYW per shard', async (t: TestContext) => {
    const queryLog: Array<{ host: string; sql: string }> = [];
    const loader = createMockPgPoolLoader(queryLog, (url) => new URL(url).hostname);

    const mgr0 = new PgConnectionManager('postgres://app@s0-primary.local:5432/db', undefined, loader, {
      shardId: 'shard-0',
      replicas: ['postgres://reader@s0-replica.local:5432/db'],
      readers: 2,
      writers: 1,
      minIdle: 0,
    });
    const mgr1 = new PgConnectionManager('postgres://app@s1-primary.local:5432/db', undefined, loader, {
      shardId: 'shard-1',
      replicas: ['postgres://reader@s1-replica.local:5432/db'],
      readers: 2,
      writers: 1,
      minIdle: 0,
    });

    const staticSchema: DatabaseSchema = {
      label: 'static',
      readAt: new Date(0).toISOString(),
      dialect: 'postgres',
      tables: [
        {
          id: 'orders',
          name: 'orders',
          schema: 'public',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const pg0 = new PostgresAdapter('postgres://app@s0-primary.local:5432/db', 'shard-0', [], mgr0);
    const pg1 = new PostgresAdapter('postgres://app@s1-primary.local:5432/db', 'shard-1', [], mgr1);
    // Stub introspect so we test pure read/write pool routing without catalog queries
    pg0.introspect = async () => staticSchema;
    pg1.introspect = async () => staticSchema;

    const router = createShardRouter({
      strategy: 'hash',
      buckets: 16,
      shards: [
        { id: 'shard-0', status: 'active', buckets: [[0, 7]] },
        { id: 'shard-1', status: 'active', buckets: [[8, 15]] },
      ],
    });
    const sharded = createShardedAdapter({
      router,
      placements: { orders: { kind: 'sharded', group: 'tenant', key: 'tenant_id' } },
      openShard: async (id) => (id === 'shard-0' ? pg0 : pg1),
    });
    t.after(async () => {
      await sharded.close();
    });

    // Pick keys hashing onto shard-0 and shard-1
    let key0 = '';
    let key1 = '';
    for (let i = 0; i < 100 && (!key0 || !key1); i++) {
      const k = `tenant_rr_${i}`;
      const owner = router.shardForKey(k);
      if (owner === 'shard-0' && !key0) key0 = k;
      if (owner === 'shard-1' && !key1) key1 = k;
    }
    assert.ok(key0 && key1);

    // 1. Lag-tolerant reads route to each shard's REPLICA
    queryLog.length = 0;
    await readsAs({ fresh: false, freshScopes: new Map() }, () =>
      lagTolerantReads(async () => {
        await sharded.query({
          table: 'orders',
          filter: { groups: [[{ column: 'tenant_id', op: '=', value: key0 }]] },
          limit: 10,
          offset: 0,
        });
        await sharded.query({
          table: 'orders',
          filter: { groups: [[{ column: 'tenant_id', op: '=', value: key1 }]] },
          limit: 10,
          offset: 0,
        });
      }),
    );
    const readSelects = queryLog.filter((q) => /^SELECT\s/i.test(q.sql.trim()));
    assert.ok(
      readSelects.some((q) => q.host === 's0-replica.local'),
      'shard-0 read must hit s0-replica',
    );
    assert.ok(
      readSelects.some((q) => q.host === 's1-replica.local'),
      'shard-1 read must hit s1-replica',
    );
    assert.ok(!readSelects.some((q) => q.host === 's0-primary.local'), 'shard-0 read must not hit primary');
    assert.ok(!readSelects.some((q) => q.host === 's1-primary.local'), 'shard-1 read must not hit primary');
    assert.ok((pg0.replicaHealth()[0]?.served ?? 0) >= 1);
    assert.ok((pg1.replicaHealth()[0]?.served ?? 0) >= 1);

    // 2. Write on shard-0 stays on shard-0 PRIMARY and triggers shard-0-only RYW stickiness
    queryLog.length = 0;
    const ctx = { fresh: false, freshScopes: new Map<string, number>() };
    await readsAs(ctx, async () => {
      await mgr0.withWriteClient(async (client) => {
        await client.query(`INSERT INTO "orders" ("id", "tenant_id") VALUES ($1, $2)`, [42, key0]);
      });
      await lagTolerantReads(async () => {
        // Read on shard-0 after writing to shard-0 -> sticks to shard-0 PRIMARY
        await sharded.query({
          table: 'orders',
          filter: { groups: [[{ column: 'tenant_id', op: '=', value: key0 }]] },
          limit: 10,
          offset: 0,
        });
        // Read on shard-1 (untouched shard) -> STILL goes to shard-1 REPLICA!
        await sharded.query({
          table: 'orders',
          filter: { groups: [[{ column: 'tenant_id', op: '=', value: key1 }]] },
          limit: 10,
          offset: 0,
        });
      });
    });

    const inserts = queryLog.filter((q) => /^INSERT\s/i.test(q.sql.trim()));
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0]?.host, 's0-primary.local', 'writes must always run on shard primary');
    const postWriteReads = queryLog.filter((q) => /^SELECT\s/i.test(q.sql.trim()));
    assert.ok(
      postWriteReads.some((q) => q.host === 's0-primary.local'),
      'RYW pins shard-0 reads to s0-primary',
    );
    assert.ok(
      postWriteReads.some((q) => q.host === 's1-replica.local'),
      'untouched shard-1 reads stay on s1-replica',
    );
  });
});

/* ========================================================================= *
 * 4. `mistri deploy init` & `mistri deploy plan`                            *
 * ========================================================================= */
describe('Wave 4.4 — mistri deploy init (GitHub Actions) & mistri deploy plan (offline diff)', () => {
  async function captureDeploy(argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => out.push(a.join(' '));
    console.error = (...a: unknown[]) => err.push(a.join(' '));
    try {
      const code = await runDeployCommand(argv, { env: () => undefined });
      return { code, out: out.join('\n'), err: err.join('\n') };
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  }

  test('mistri deploy init --target <cloudflare|cloud-run|ecs> generates pinned GitHub Actions workflows with OIDC/secrets and /readyz smoke check', async (t: TestContext) => {
    const root = mkdtempSync(join(tmpdir(), 'mistri-w4-deploy-init-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    assert.equal(normalizeDeployTarget('cloud-run'), 'cloudrun');
    assert.equal(displayTargetName('cloudrun'), 'cloud-run');

    const expectations: ReadonlyArray<{
      readonly cliTarget: string;
      readonly expectedDeployFlag: string;
      readonly expectedAuthSnippet: RegExp;
    }> = [
      {
        cliTarget: 'cloudflare',
        expectedDeployFlag: 'mistri deploy --target cloudflare',
        expectedAuthSnippet: /CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/,
      },
      {
        cliTarget: 'cloud-run',
        expectedDeployFlag: 'mistri deploy --target cloudrun',
        expectedAuthSnippet: /google-github-actions\/auth@v2[\s\S]*GCP_WORKLOAD_IDENTITY_PROVIDER/,
      },
      {
        cliTarget: 'ecs',
        expectedDeployFlag: 'mistri deploy --target ecs',
        expectedAuthSnippet: /aws-actions\/configure-aws-credentials@v4[\s\S]*AWS_DEPLOY_ROLE_ARN/,
      },
    ];

    for (const item of expectations) {
      const targetDir = join(root, item.cliTarget);
      mkdirSync(targetDir, { recursive: true });
      const res = await captureDeploy(['init', '--target', item.cliTarget, '--out', targetDir]);
      assert.equal(res.code, 0, `${item.cliTarget}: ${res.err}`);

      const wfPath = workflowFilePath(targetDir);
      assert.ok(existsSync(wfPath), `${wfPath} must be written`);
      const yaml = readFileSync(wfPath, 'utf8');
      assert.equal(yaml, renderDeployWorkflow(normalizeDeployTarget(item.cliTarget)!));
      assert.match(yaml, /actions\/checkout@v4/, 'pinned checkout action');
      assert.match(yaml, /actions\/setup-node@v4/, 'pinned setup-node action');
      assert.match(yaml, /npx mistri build/, 'runs mistri build');
      assert.ok(yaml.includes(item.expectedDeployFlag), `runs ${item.expectedDeployFlag}`);
      assert.match(yaml, item.expectedAuthSnippet, 'includes target OIDC/secret auth');
      assert.match(yaml, /\/readyz/, 'includes /readyz smoke verification');
      assert.ok(workflowNextSteps(normalizeDeployTarget(item.cliTarget)!, wfPath).includes(wfPath));

      // Refuses overwrite without --force, succeeds with --force
      const dup = await captureDeploy(['init', '--target', item.cliTarget, '--out', targetDir]);
      assert.equal(dup.code, 1);
      assert.match(dup.err, /already exists.*--force/);

      const forced = await captureDeploy(['init', '--target', item.cliTarget, '--out', targetDir, '--force']);
      assert.equal(forced.code, 0);
    }

    // Invalid target returns exit 2
    const bad = await captureDeploy(['init', '--target', 'heroku']);
    assert.equal(bad.code, 2);
  });

  test('mistri deploy plan computes deterministic offline diff across targets and strictly redacts secret values', async (t: TestContext) => {
    const work = mkdtempSync(join(tmpdir(), 'mistri-w4-deploy-plan-'));
    const origCwd = process.cwd();
    t.after(() => {
      process.chdir(origCwd);
      rmSync(work, { recursive: true, force: true });
    });

    // Write a Cloud Run desired configuration in work/deploy/cloudrun
    const cloudrunDir = join(work, 'deploy', 'cloudrun');
    mkdirSync(cloudrunDir, { recursive: true });
    writeFileSync(
      join(cloudrunDir, 'mistri-deploy.json'),
      JSON.stringify({
        target: 'cloudrun',
        app: 'apps/crm',
        secrets: ['BETTER_AUTH_SECRET', 'DATABASE_URL', 'STRIPE_WEBHOOK_SECRET'],
      }),
    );
    writeFileSync(
      join(cloudrunDir, 'cloudrun.json'),
      JSON.stringify({
        service: 'crm-prod',
        project: 'acme-prod',
        region: 'us-east1',
        image: 'us-east1-docker.pkg.dev/acme-prod/mistri/crm',
        url: 'https://crm.example.com',
        minInstances: 2,
        maxInstances: 10,
        cpu: '2',
        memory: '2Gi',
        cpuAlwaysAllocated: true,
        vars: {
          MISTRI_PUBLIC_URL: 'https://crm.example.com',
          MISTRI_ALLOWED_HOSTS: 'crm.example.com',
          MISTRI_TRUST_PROXY_HOPS: '1',
          FEATURE_NEW_DASH: 'on',
          BETTER_AUTH_SECRET: 'SUPER_SECRET_NEW_VALUE_DO_NOT_LEAK',
        },
      }),
    );

    const currentSnapshotPath = join(work, 'current.json');
    const currentTraffic: readonly TrafficSplit[] = [
      { revision: 'crm-prod-00010', percent: 80 },
      { revision: 'crm-prod-00011', percent: 20 },
    ];
    writeFileSync(
      currentSnapshotPath,
      JSON.stringify({
        service: 'crm-prod',
        image: 'us-east1-docker.pkg.dev/acme-prod/mistri/crm',
        digest: 'sha256:0000000000000000',
        region: 'us-central1',
        cpu: '1',
        memory: '1Gi',
        minScale: 1,
        maxScale: 4,
        env: {
          MISTRI_PUBLIC_URL: 'https://crm.example.com',
          MISTRI_ALLOWED_HOSTS: 'old.example.com',
          OLD_REMOVED_FLAG: '1',
          BETTER_AUTH_SECRET: 'SUPER_SECRET_OLD_VALUE_DO_NOT_LEAK',
          DATABASE_URL: 'postgres://admin:TOP_SECRET_DB_PASS@db.internal/crm',
        },
        secrets: ['BETTER_AUTH_SECRET', 'LEGACY_SECRET'],
        traffic: currentTraffic,
      }),
    );

    process.chdir(work);
    const run1 = await captureDeploy(['plan', '--target', 'cloud-run', '--current', currentSnapshotPath, '--json']);
    const run2 = await captureDeploy(['plan', '--target', 'cloud-run', '--current', currentSnapshotPath, '--json']);
    assert.equal(run1.code, 0, run1.err);
    assert.equal(run1.out, run2.out, 'deploy plan --json output must be byte-for-byte deterministic');

    // Secret values MUST NEVER appear anywhere in JSON or human output!
    for (const leaked of ['SUPER_SECRET_NEW_VALUE_DO_NOT_LEAK', 'SUPER_SECRET_OLD_VALUE_DO_NOT_LEAK', 'TOP_SECRET_DB_PASS']) {
      assert.ok(!run1.out.includes(leaked), `JSON output must not leak ${leaked}`);
    }

    const diff = JSON.parse(run1.out) as DeployPlanDiff;
    assert.equal(diff.command, 'deploy-plan');
    assert.equal(diff.dryRun, true);
    assert.equal(diff.target, 'cloudrun');
    assert.equal(diff.targetAlias, 'cloud-run');
    assert.equal(diff.service, 'crm-prod');
    assert.equal(diff.hasChanges, true);

    assert.equal(diff.artifact.image.action, 'unchanged');
    assert.equal(diff.artifact.digest.action, 'change');
    assert.equal(diff.compute.region.before, 'us-central1');
    assert.equal(diff.compute.region.after, 'us-east1');
    assert.equal(diff.compute.cpu.before, '1');
    assert.equal(diff.compute.cpu.after, '2');
    assert.equal(diff.compute.memory.before, '1Gi');
    assert.equal(diff.compute.memory.after, '2Gi');
    assert.equal(diff.compute.minScale.before, 1);
    assert.equal(diff.compute.minScale.after, 2);
    assert.equal(diff.compute.maxScale.before, 4);
    assert.equal(diff.compute.maxScale.after, 10);

    assert.deepEqual(diff.env.added, ['FEATURE_NEW_DASH', 'MISTRI_TRUST_PROXY_HOPS']);
    assert.deepEqual(diff.env.removed, ['DATABASE_URL', 'OLD_REMOVED_FLAG']);
    assert.deepEqual(diff.env.changed, ['BETTER_AUTH_SECRET', 'MISTRI_ALLOWED_HOSTS']);
    assert.deepEqual(diff.env.unchanged, ['MISTRI_PUBLIC_URL']);

    assert.deepEqual(diff.secrets.added, ['DATABASE_URL', 'STRIPE_WEBHOOK_SECRET']);
    assert.deepEqual(diff.secrets.removed, ['LEGACY_SECRET']);
    assert.deepEqual(diff.secrets.unchanged, ['BETTER_AUTH_SECRET']);
    assert.equal(diff.traffic.action, 'change');
    assert.equal(diff.traffic.before.length, 2);
    assert.deepEqual(diff.traffic.after, [{ revision: 'latest', percent: 100 }]);

    // Verify secret redaction markers in changes array
    const secretChange = diff.changes.find((c: DeployPlanChange) => c.field === 'env.BETTER_AUTH_SECRET');
    assert.equal(secretChange?.before, '[REDACTED]');
    assert.equal(secretChange?.after, '[REDACTED]');
    assert.equal(isSecretEnvKey('DATABASE_URL'), true);
    assert.equal(isSecretEnvKey('MISTRI_PUBLIC_URL'), false);

    // Human-readable output check + secret redaction check
    const human = await captureDeploy(['plan', '--target', 'cloud-run', '--current', currentSnapshotPath]);
    assert.equal(human.code, 0);
    assert.equal(human.out, formatDeployPlanDiff(diff));
    assert.match(human.out, /Deploy plan \(dry-run, cloud-run\): crm-prod/);
    assert.match(human.out, /us-central1 -> us-east1/);
    assert.match(human.out, /\+FEATURE_NEW_DASH/);
    assert.match(human.out, /-DATABASE_URL/);
    assert.match(human.out, /~BETTER_AUTH_SECRET/);
    for (const leaked of ['SUPER_SECRET_NEW_VALUE_DO_NOT_LEAK', 'SUPER_SECRET_OLD_VALUE_DO_NOT_LEAK', 'TOP_SECRET_DB_PASS']) {
      assert.ok(!human.out.includes(leaked), `Human output must not leak ${leaked}`);
    }

    // Works offline for cloudflare & ecs even without prior init or live credentials
    const cfDesired: DeployPlanSnapshot = readDesiredPlanSnapshot('cloudflare', { cwd: work });
    const ecsDesired: DeployPlanSnapshot = readDesiredPlanSnapshot('ecs', { cwd: work });
    assert.equal(cfDesired.target, 'cloudflare');
    assert.equal(ecsDesired.target, 'ecs');
    const inlineCurrent = parseCurrentPlanSnapshot(JSON.stringify({ region: 'eu-west-1', minScale: 1, maxScale: 1 }));
    const ecsDiff = computeDeployPlanDiff(ecsDesired, inlineCurrent);
    assert.equal(ecsDiff.compute.region.before, 'eu-west-1');
    assert.equal(ecsDiff.compute.region.after, 'us-east-1');

    const cfPlan = await captureDeploy(['plan', '--target', 'cloudflare', '--json']);
    const ecsPlan = await captureDeploy(['plan', '--target', 'ecs', '--json']);
    assert.equal(cfPlan.code, 0);
    assert.equal(ecsPlan.code, 0);
    assert.equal(JSON.parse(cfPlan.out).target, 'cloudflare');
    assert.equal(JSON.parse(ecsPlan.out).target, 'ecs');
  });
});
