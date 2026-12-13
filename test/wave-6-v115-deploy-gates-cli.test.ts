/**
 * Wave 6 (v1.15.0) — Deploy Safety Gates & Multi-DB Operator CLI Parity:
 * 1. Pre-deploy store-migration readiness (`storesPending`) & structural schema-parity (`schemaParity`) gates in `makePlan`.
 * 2. Post-deploy `/readyz` store-health verification in `runDeployVerify`.
 * 3. Multi-DB dialect validation in `runDeployDoctor` & `diagnoseDeployment` (`mistri doctor`).
 * 4. Cross-dialect `compareSchemaParity` (`mistri migrate check`) for MySQL, MSSQL, DuckDB, and ClickHouse.
 * 5. Dialect-aware `runReplicaLagCheck` (`mistri perf --mode replica-lag`).
 * 6. `'command deploy'` stays in `PREVIEW_CLI` pending live cloud credentials.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { diagnoseDeployment } from '../packages/mistri/src/server/cli/doctorCommand.js';
import { compareSchemaParity } from '../packages/mistri/src/server/cli/migrateCheckCommand.js';
import { runReplicaLagCheck } from '../packages/mistri/src/server/cli/perfCommand.js';
import { runDeployDoctor } from '../packages/mistri/src/server/deploy/doctor.js';
import { writeInit } from '../packages/mistri/src/server/deploy/init.js';
import { makePlan, planLines } from '../packages/mistri/src/server/deploy/plan.js';
import type { DeployFlags, DeployRunner } from '../packages/mistri/src/server/deploy/types.js';
import { runDeployVerify } from '../packages/mistri/src/server/deploy/verify.js';
import { PREVIEW_CLI } from '../packages/mistri/src/shared/preview.js';

function baseSchema(dialect: DatabaseSchema['dialect'], columns: DatabaseSchema['tables'][number]['columns']): DatabaseSchema {
  return {
    dialect,
    label: dialect,
    foreignKeys: [],
    readAt: '2026-04-01T00:00:00.000Z',
    tables: [
      {
        id: 'orders',
        name: 'orders',
        schema: 'public',
        isView: false,
        columns,
      },
    ],
  };
}

describe('Wave 6 — pre-deploy store & schema-parity gates', () => {
  test('makePlan evaluates storesPending and schemaParity gates and refuses on drift or store problems', async () => {
    const cwd = process.cwd();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mistri-w6-plan-')));
    try {
      process.chdir(dir);
      const mistriCfg = JSON.stringify({ connections: [{ url: 'postgres://u:${APP_DB_PASSWORD}@h/db' }] });
      writeFileSync(join(dir, 'mistri.json'), mistriCfg);
      const deployDir = join(dir, 'deploy/cloudflare');
      writeInit({ app: 'apps/shop', config: 'mistri.json', dir: deployDir, force: false, configText: mistriCfg });

      const baseFlags: DeployFlags = {
        dir: deployDir,
        dryRun: true,
        yes: true,
        allowContract: false,
        allowDirty: true,
        verbose: true,
        roll: false,
        rollTimeoutMs: 60_000,
        restartTokenEnv: 'MISTRI_RESTART_TOKEN',
      };

      const makeRunner = (overrides: Partial<DeployRunner['migrations']>): DeployRunner => ({
        say: () => {},
        confirm: async () => true,
        wrangler: async (args) => {
          if (args[0] === 'whoami') return { code: 0, stdout: 'logged in', stderr: '' };
          if (args[0] === 'secret' && args[1] === 'list')
            return {
              code: 0,
              stdout: JSON.stringify([{ name: 'BETTER_AUTH_SECRET' }, { name: 'APP_DB_PASSWORD' }, { name: 'MISTRI_RESTART_TOKEN' }]),
              stderr: '',
            };
          return { code: 0, stdout: '', stderr: '' };
        },
        exec: async () => ({ code: 0, stdout: '', stderr: '' }),
        http: async () => ({ status: 200, headers: {}, body: '{}' }),
        hook: async () => 0,
        sleep: async () => {},
        now: () => 1_800_000_000_000,
        newId: () => 'dep-1',
        env: (name) => (name === 'MISTRI_RESTART_TOKEN' ? 'x'.repeat(40) : undefined),
        git: async () => ({ sha: 'abcdef123456', dirty: false }),
        operator: () => 'ops@test',
        check: async () => ({ problems: [], connections: ['db: 9/100'] }),
        build: async () => ({ out: 'dist', buildId: 'build-1' }),
        migrations: {
          pending: async () => ({ files: [], problems: [] }),
          up: async () => [],
          ...overrides,
        },
        ledger: async () => ({
          ensure: async () => {},
          start: async () => {},
          finish: async () => {},
          recent: async () => [],
          close: async () => {},
        }),
      });

      const okPlan = await makePlan(
        makeRunner({
          storesPending: async () => ({ behind: ['auth', 'jobs'], problems: [] }),
          schemaParity: async () => ({ ok: true, summary: [] }),
        }),
        baseFlags,
      );
      assert.equal(okPlan.refusals.length, 0);
      assert.deepEqual(okPlan.stores?.behind, ['auth', 'jobs']);
      assert.equal(okPlan.schemaParity?.ok, true);
      const rendered = planLines(okPlan, baseFlags).join('\n');
      assert.match(rendered, /stores\s+upgrade pending: auth, jobs/);
      assert.match(rendered, /schema parity ok/);

      const refusedPlan = await makePlan(
        makeRunner({
          storesPending: async () => ({ behind: [], problems: ['auth store version 3 exceeds runtime version 2'] }),
          schemaParity: async () => ({ ok: false, summary: ['orders.total type drift (primary: numeric, against: text)'] }),
        }),
        baseFlags,
      );
      assert.ok(refusedPlan.refusals.some((r) => r.includes('stores: auth store version 3 exceeds runtime version 2')));
      assert.ok(refusedPlan.refusals.some((r) => r.includes('schema parity: orders.total type drift')));
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runDeployVerify fails /readyz when store readiness reports behind/refused or ok:false', async () => {
    const fetchMock = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/readyz')) {
        return new Response(JSON.stringify({ ok: true, stores: { auth: 'ok', jobs: 'behind' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' },
        });
      }
      if (url.endsWith('/')) {
        return new Response('<html></html>', {
          status: 200,
          headers: { 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'" },
        });
      }
      if (url.includes('/api/auth/get-session')) {
        return new Response('null', {
          status: 200,
          headers: { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' },
        });
      }
      if (url.endsWith('/api/update')) return new Response('forbidden', { status: 403 });
      if (url.endsWith('/api/live')) return new Response('', { status: 204 });
      return new Response('', { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    const report = await runDeployVerify({ url: 'https://app.example.test', fetch: fetchMock });
    assert.equal(report.ok, false);
    const readyz = report.checks.find((c) => c.id === 'readyz');
    assert.equal(readyz?.status, 'fail');
    assert.match(readyz?.message ?? '', /unhealthy store\(s\): jobs=behind/);
    assert.match(readyz?.hint ?? '', /migrate stores up/);
  });

  test('command deploy remains in PREVIEW_CLI until live cloud accounts are verified', () => {
    assert.ok(PREVIEW_CLI.includes('command deploy'));
  });
});

describe('Wave 6 — multi-DB operator CLI parity (doctor, deploy doctor, migrate check, perf)', () => {
  test('mistri doctor inspects MySQL, MSSQL, ClickHouse, and DuckDB connections for TLS, pools, drivers, and paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w6-doctor-'));
    try {
      const presentFile = join(dir, 'events.parquet');
      writeFileSync(presentFile, 'PAR1');
      const cfgPath = join(dir, 'mistri.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          connections: [
            { id: 'mysql-main', url: 'mysql://app:pw@db.example.com:3306/shop', pool: { read: 8, write: 4 } },
            { id: 'mssql-erp', url: 'mssql://sa:pw@erp.example.com:1433/erp?encrypt=false' },
            { id: 'ch-analytics', url: 'clickhouse://user:pw@ch.example.com:8123/analytics' },
            { id: 'ch-tls', url: 'clickhouses://user:pw@ch.example.com:8443/analytics' },
            { id: 'lake-ok', url: './events.parquet' },
            { id: 'lake-missing', url: './missing.duckdb' },
          ],
        }),
      );

      const report = await diagnoseDeployment({ configPath: cfgPath, cwd: dir, workers: 2 });
      const byId = new Map(report.findings.map((f) => [f.id, f]));

      assert.match(byId.get('config.file')?.summary ?? '', /0 PostgreSQL, 6 other connections/);
      assert.equal(byId.get('mysql.pool.mysql-main')?.status, 'ok');
      assert.equal(byId.get('mysql.tls.mysql-main')?.status, 'warn');
      assert.equal(byId.get('mssql.tls.mssql-erp')?.status, 'warn');
      assert.equal(byId.get('clickhouse.tls.ch-analytics')?.status, 'warn');
      assert.equal(byId.get('clickhouse.connection.ch-tls')?.status, 'ok');
      assert.equal(byId.get('duckdb.path.lake-ok')?.status, 'ok');
      assert.equal(byId.get('duckdb.path.lake-missing')?.status, 'fail');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mistri deploy doctor recognizes mysql://, mssql://, clickhouses://, and duckdb:// URLs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w6-deploy-doc-'));
    try {
      const deployDir = join(dir, 'deploy/cloudrun');
      mkdirSync(deployDir, { recursive: true });
      writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22-slim\nUSER node\nHEALTHCHECK CMD curl -f http://localhost:8080/healthz\n');
      writeFileSync(join(deployDir, 'mistri-deploy.json'), JSON.stringify({ target: 'cloudrun', app: '.', secrets: [] }));
      writeFileSync(join(deployDir, 'cloudrun.json'), JSON.stringify({ service: 'demo', region: 'us-central1', project: 'proj' }));

      for (const [url, expectedDialect] of [
        ['mysql://user:pass@db.example.com:3306/app', 'mysql'],
        ['mssql://user:pass@sql.example.com:1433/app', 'mssql'],
        ['clickhouses://user:pass@ch.example.com:8443/analytics', 'clickhouse'],
      ] as const) {
        let seenDialect: string | undefined;
        const report = await runDeployDoctor({
          dir: deployDir,
          dirExplicit: true,
          cwd: dir,
          target: 'cloudrun',
          processEnv: { DATABASE_URL: url },
          checkDatabaseReachable: async ({ dialect }) => {
            seenDialect = dialect;
            return { reachable: true };
          },
        });
        assert.equal(seenDialect, expectedDialect);
        assert.equal(report.checks.find((c) => c.id === 'database.config')?.status, 'pass');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('compareSchemaParity matches equivalent types across Postgres, MySQL, MSSQL, DuckDB, and ClickHouse while catching real drift', () => {
    const pg = baseSchema('postgres', [
      { name: 'id', type: 'bigint', primaryKey: true, nullable: false },
      { name: 'external_id', type: 'uuid', primaryKey: false, nullable: false },
      { name: 'active', type: 'boolean', primaryKey: false, nullable: false },
      { name: 'status', type: 'text', primaryKey: false, nullable: false },
      { name: 'amount', type: 'numeric(12,2)', primaryKey: false, nullable: false },
      { name: 'created_at', type: 'timestamptz', primaryKey: false, nullable: false },
      { name: 'day', type: 'date', primaryKey: false, nullable: false },
    ]);

    const mysql = baseSchema('mysql', [
      { name: 'id', type: 'BIGINT UNSIGNED', primaryKey: true, nullable: false },
      { name: 'external_id', type: 'CHAR(36)', primaryKey: false, nullable: false },
      { name: 'active', type: 'TINYINT(1)', primaryKey: false, nullable: false },
      { name: 'status', type: "ENUM('open','closed')", primaryKey: false, nullable: false },
      { name: 'amount', type: 'DECIMAL(12,2)', primaryKey: false, nullable: false },
      { name: 'created_at', type: 'DATETIME(6)', primaryKey: false, nullable: false },
      { name: 'day', type: 'DATE', primaryKey: false, nullable: false },
    ]);
    assert.equal(compareSchemaParity(pg, mysql).ok, true);

    const mssql = baseSchema('mssql', [
      { name: 'id', type: 'bigint', primaryKey: true, nullable: false },
      { name: 'external_id', type: 'uniqueidentifier', primaryKey: false, nullable: false },
      { name: 'active', type: 'bit', primaryKey: false, nullable: false },
      { name: 'status', type: 'nvarchar(64)', primaryKey: false, nullable: false },
      { name: 'amount', type: 'smallmoney', primaryKey: false, nullable: false },
      { name: 'created_at', type: 'datetimeoffset(7)', primaryKey: false, nullable: false },
      { name: 'day', type: 'date', primaryKey: false, nullable: false },
    ]);
    assert.equal(compareSchemaParity(pg, mssql).ok, true);

    const duckdb = baseSchema('duckdb', [
      { name: 'id', type: 'HUGEINT', primaryKey: true, nullable: false },
      { name: 'external_id', type: 'UUID', primaryKey: false, nullable: false },
      { name: 'active', type: 'BOOLEAN', primaryKey: false, nullable: false },
      { name: 'status', type: 'VARCHAR', primaryKey: false, nullable: false },
      { name: 'amount', type: 'DOUBLE', primaryKey: false, nullable: false },
      { name: 'created_at', type: 'TIMESTAMPTZ', primaryKey: false, nullable: false },
      { name: 'day', type: 'DATE', primaryKey: false, nullable: false },
    ]);
    assert.equal(compareSchemaParity(pg, duckdb).ok, true);

    const clickhouse = baseSchema('clickhouse', [
      { name: 'id', type: 'UInt64', primaryKey: true, nullable: false },
      { name: 'external_id', type: 'UUID', primaryKey: false, nullable: false },
      { name: 'active', type: 'UInt8', primaryKey: false, nullable: false },
      { name: 'status', type: 'LowCardinality(String)', primaryKey: false, nullable: false },
      { name: 'amount', type: 'Decimal64(2)', primaryKey: false, nullable: false },
      { name: 'created_at', type: 'DateTime64(3)', primaryKey: false, nullable: false },
      { name: 'day', type: 'Date32', primaryKey: false, nullable: false },
    ]);
    assert.equal(compareSchemaParity(pg, clickhouse).ok, true);

    // Genuine mismatch: ClickHouse Nullable(String) vs Postgres bigint must fail
    const drifted = baseSchema('clickhouse', [
      { name: 'id', type: 'Nullable(String)', primaryKey: true, nullable: false },
      { name: 'external_id', type: 'UUID', primaryKey: false, nullable: false },
      { name: 'active', type: 'UInt8', primaryKey: false, nullable: false },
      { name: 'status', type: 'LowCardinality(String)', primaryKey: false, nullable: false },
      { name: 'amount', type: 'Decimal64(2)', primaryKey: false, nullable: false },
      { name: 'created_at', type: 'DateTime64(3)', primaryKey: false, nullable: false },
      { name: 'day', type: 'Date32', primaryKey: false, nullable: false },
    ]);
    const drift = compareSchemaParity(pg, drifted);
    assert.equal(drift.ok, false);
    assert.equal(drift.typeMismatches.length, 1);
    assert.equal(drift.typeMismatches[0]?.column, 'id');
  });

  test('runReplicaLagCheck reports clear dialect-specific errors for non-WAL engines', async () => {
    const res = await runReplicaLagCheck({
      replicas: ['sqlite:///tmp/local.db', 'clickhouse://ch.example.com:8123/default', 'mssql://sa:pw@sql.example.com/db'],
    });
    assert.equal(res.ok, false);
    assert.match(res.replicas[0]?.error ?? '', /Embedded\/file databases/);
    assert.match(res.replicas[1]?.error ?? '', /ClickHouse uses MergeTree replication/);
    assert.match(res.replicas[2]?.error ?? '', /SQL Server read-replica lag/);
  });
});
