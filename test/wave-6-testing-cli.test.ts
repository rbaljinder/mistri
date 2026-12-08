import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertQueryUsesIndex, interpolateConfigEnv, postgresUrlForDatabase } from '../packages/mistri/src/server/testing.js';
import {
  buildWarningBaseline,
  compareWarningBaseline,
  readWarningBaseline,
  runSecurityAudit,
  scanAppStaticRules,
  writeWarningBaseline,
} from '../packages/mistri/src/server/build/checkStaticRules.js';
import { problem } from '../packages/mistri/src/server/build/checkSteps.js';
import {
  compareMigrationDirectories,
  compareSchemaParity,
  runMigrateCheckCommand,
} from '../packages/mistri/src/server/cli/migrateCheckCommand.js';
import {
  copySqliteData,
  orderSelfReferencingRows,
  runDataCopyCommand,
  topologicalTableOrder,
} from '../packages/mistri/src/server/cli/dataCopyCommand.js';
import { formatHumanReadAuditLine } from '../packages/mistri/src/server/cli/auditCommand.js';
import { initLocalDevEnv } from '../packages/mistri/src/server/cli/devMode.js';
import { parseServerTimingFlights, runPerfCommand } from '../packages/mistri/src/server/cli/perfCommand.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';

describe('Wave 6 — Testing Kit, Static Checks, Dual-Engine & CLI', () => {
  it('interpolates ${VAR} config placeholders and rewrites PostgreSQL template URLs', () => {
    const out = interpolateConfigEnv('{"url":"${DB_URL}","port":"${PORT:-4111}"}', { DB_URL: 'postgres://u:p@h/db' });
    assert.deepEqual(JSON.parse(out), { url: 'postgres://u:p@h/db', port: '4111' });
    assert.throws(() => interpolateConfigEnv('{"url":"${MISSING_VAR}"}', {}), /MISSING_VAR/);
    assert.equal(
      postgresUrlForDatabase('postgres://u:p@localhost:5432/postgres?sslmode=disable', 'clone_1'),
      'postgres://u:p@localhost:5432/clone_1?sslmode=disable',
    );
  });

  it('assertQueryUsesIndex verifies EXPLAIN QUERY PLAN and sqlite_stat1 stats', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE orders (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL, note TEXT);
        CREATE INDEX idx_orders_tenant_status ON orders (tenant_id, status);
        INSERT INTO orders (tenant_id, status, note) VALUES ('t1', 'open', 'a'), ('t1', 'closed', 'b');
      `);
      const ok = assertQueryUsesIndex(db, `SELECT id FROM orders WHERE tenant_id = ? AND status = ?`, 'idx_orders_tenant_status', {
        params: ['t1', 'open'],
        analyze: true,
        requireStats: true,
      });
      assert.equal(ok.hasStat1, true);
      assert.equal(ok.covering, true);

      assert.throws(
        () => assertQueryUsesIndex(db, `SELECT id FROM orders WHERE note = ?`, 'idx_orders_tenant_status', { params: ['a'] }),
        /Expected query to use index "idx_orders_tenant_status"/,
      );
    } finally {
      db.close();
    }
  });

  it('ratchets warnings via line-insensitive (file, code) baselines and detects static hygiene & security rules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w6-check-'));
    try {
      // Baseline ratcheting
      const w1 = [problem('design', 'restated', 'msg', { file: 'app.ts', line: 10 }, 'warning')];
      const w1Moved = [problem('design', 'restated', 'msg', { file: 'app.ts', line: 99 }, 'warning')];
      const w2 = [...w1Moved, problem('design', 'restated', 'msg2', { file: 'app.ts', line: 120 }, 'warning')];
      const basePath = join(dir, 'check-baseline.json');
      writeWarningBaseline(basePath, buildWarningBaseline(w1));
      const stored = readWarningBaseline(basePath);
      assert.equal(compareWarningBaseline(stored, buildWarningBaseline(w1Moved)).ok, true);
      assert.equal(compareWarningBaseline(stored, buildWarningBaseline(w2)).ok, false);

      // Static hygiene scan
      mkdirSync(join(dir, 'pages'), { recursive: true });
      mkdirSync(join(dir, 'themes'), { recursive: true });
      writeFileSync(
        join(dir, 'pages', 'bad.tsx'),
        `import { readFileSync } from 'node:fs';\nexport function Bad() { return <a href="https://example.com" target="_blank"><div dangerouslySetInnerHTML={{ __html: 'x' }} /></a>; }\n`,
      );
      writeFileSync(join(dir, 'pages', 'bad.css'), `.box { color: #ff00aa; }\n`);
      writeFileSync(join(dir, 'themes', 'custom.css'), `:root { --accent: #ff00aa; }\n.ok { color: #112233; }\n`);

      const staticFindings = scanAppStaticRules(dir);
      const codes = new Set(staticFindings.map((f) => f.code));
      assert.ok(codes.has('client-server-import'));
      assert.ok(codes.has('xss-sink'));
      assert.ok(codes.has('blank-target-rel'));
      assert.ok(codes.has('untokenized-css-color'));
      assert.equal(
        staticFindings.some((f) => f.file?.includes('themes/custom.css')),
        false,
      );

      // --security: write grants missing fields allow-lists & CHECK vs machine() parity
      mkdirSync(join(dir, 'migrations'), { recursive: true });
      writeFileSync(
        join(dir, 'migrations', 'V1__init.sql'),
        `CREATE TABLE work_order (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT CHECK (status IN ('open', 'done')));`,
      );
      const loaded = {
        path: join(dir, 'app.ts'),
        app: {
          id: 'ops',
          name: 'Ops',
          resources: {
            work_order: {
              owner: 'tenant',
              machine: { column: 'status', states: { open: {}, in_progress: {}, done: {} } },
            },
          },
          auth: {
            roles: {
              staff: { read: ['work_order'], write: ['work_order'] },
            },
          },
        },
      } as unknown as LoadedApp;
      const secFindings = runSecurityAudit(loaded, dir);
      const secCodes = new Set(secFindings.map((f) => f.code));
      assert.ok(secCodes.has('write-grant-missing-fields'));
      assert.ok(secCodes.has('machine-check-parity'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks migration version-twin parity and schema structural parity (migrate check --against)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w6-mig-'));
    try {
      const mA = join(dir, 'mig-sqlite');
      const mB = join(dir, 'mig-pg');
      mkdirSync(mA);
      mkdirSync(mB);
      writeFileSync(join(mA, 'V1__init.sql'), 'CREATE TABLE t (id INT);');
      writeFileSync(join(mA, 'V2__extra.sql'), 'ALTER TABLE t ADD COLUMN c TEXT;');
      writeFileSync(join(mB, 'V1__init.sql'), 'CREATE TABLE t (id INT);');

      const diff = compareMigrationDirectories(mA, mB);
      assert.equal(diff.ok, false);
      assert.deepEqual(diff.onlyInPrimary, ['V2__extra.sql']);

      const lines: string[] = [];
      const exitDrift = await runMigrateCheckCommand(['--dir', mA, '--against-dir', mB, '--json'], (l) => lines.push(l));
      assert.equal(exitDrift, 1);

      writeFileSync(join(mB, 'V2__extra.sql'), 'ALTER TABLE t ADD COLUMN c TEXT;');
      const exitOk = await runMigrateCheckCommand(['--dir', mA, '--against-dir', mB], (l) => lines.push(l));
      assert.equal(exitOk, 0);

      const s1 = {
        dialect: 'sqlite' as const,
        label: 'primary',
        foreignKeys: [],
        readAt: '2026-01-01T00:00:00.000Z',
        tables: [
          {
            id: 'orders',
            name: 'orders',
            schema: 'main',
            isView: false,
            columns: [{ name: 'id', type: 'int', primaryKey: true, nullable: false }],
          },
        ],
      };
      const s2 = {
        dialect: 'postgres' as const,
        label: 'secondary',
        foreignKeys: [],
        readAt: '2026-01-01T00:00:00.000Z',
        tables: [
          {
            id: 'orders',
            name: 'orders',
            schema: 'public',
            isView: false,
            columns: [
              { name: 'id', type: 'int', primaryKey: true, nullable: false },
              { name: 'extra', type: 'text', primaryKey: false, nullable: true },
            ],
          },
        ],
      };
      const parity = compareSchemaParity(s1, s2);
      assert.equal(parity.ok, false);
      assert.deepEqual(parity.columnMismatches[0]?.missingInPrimary, ['extra']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('copies SQLite data in FK-topological + self-FK parent-first order and runs ANALYZE (data copy)', async () => {
    assert.deepEqual(
      topologicalTableOrder(
        ['line_item', 'invoice', 'customer'],
        [
          { fromTable: 'invoice', toTable: 'customer', fromColumn: 'customer_id', toColumn: 'id' },
          { fromTable: 'line_item', toTable: 'invoice', fromColumn: 'invoice_id', toColumn: 'id' },
        ],
      ),
      ['customer', 'invoice', 'line_item'],
    );

    const orderedSelf = orderSelfReferencingRows(
      [
        { id: 3, parent_id: 2 },
        { id: 2, parent_id: 1 },
        { id: 1, parent_id: null },
      ],
      'id',
      'parent_id',
    );
    assert.deepEqual(
      orderedSelf.map((r) => r.id),
      [1, 2, 3],
    );

    const dir = mkdtempSync(join(tmpdir(), 'mistri-w6-copy-'));
    try {
      const srcPath = join(dir, 'src.db');
      const dstPath = join(dir, 'dst.db');
      const ddl = `
        PRAGMA foreign_keys = ON;
        CREATE TABLE org (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE node (id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES org(id), parent_id INTEGER REFERENCES node(id), label TEXT NOT NULL);
      `;
      const src = new DatabaseSync(srcPath);
      src.exec(ddl);
      src.exec(`INSERT INTO org (id, name) VALUES (1, 'Acme');`);
      // Insert parent before child in src, then test copying into dst with FK enforcement ON
      src.exec(`INSERT INTO node (id, org_id, parent_id, label) VALUES (10, 1, NULL, 'Root'), (20, 1, 10, 'Child');`);
      src.close();

      const dst = new DatabaseSync(dstPath);
      dst.exec(ddl);
      dst.close();

      const summary = await copySqliteData({ from: srcPath, to: dstPath, batchSize: 1 });
      assert.equal(summary.totalRows, 3);
      assert.equal(summary.analyzed, true);

      const lines: string[] = [];
      const code = await runDataCopyCommand(['copy', '--from', srcPath, '--to', dstPath, '--truncate', '--json'], (l) => lines.push(l));
      assert.equal(code, 0);
      const parsed = JSON.parse(lines.join('\n'));
      assert.equal(parsed.totalRows, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('formats human read-audit reports, initializes local dev .env secrets, and checks Server-Timing perf budgets', async () => {
    const line = formatHumanReadAuditLine(
      {
        at: '2026-06-01T12:00:00Z',
        actor: 'acct_42',
        route: 'api',
        resource: 'invoice',
        kind: 'opened',
        record: '99',
        tenant: 'org-a',
        roles: ['manager'],
      },
      new Map([['acct_42', 'Ada <ada@example.com>']]),
    );
    assert.ok(line.includes('Ada <ada@example.com> (acct_42)'));
    assert.ok(line.includes('via=api'));
    assert.ok(line.includes('opened invoice#99'));

    const dir = mkdtempSync(join(tmpdir(), 'mistri-w6-env-'));
    try {
      writeFileSync(join(dir, '.env'), 'BETTER_AUTH_SECRET=existing-secret-kept\n');
      const env: NodeJS.ProcessEnv = {};
      const res = initLocalDevEnv(dir, env);
      assert.equal(res.created.includes('BETTER_AUTH_SECRET'), false);
      assert.equal(res.created.includes('MISTRI_FORM_KEY'), true);
      assert.equal(env.BETTER_AUTH_SECRET, 'existing-secret-kept');
      assert.ok(env.MISTRI_FORM_KEY && env.MISTRI_FORM_KEY.length >= 64);
      const content = readFileSync(res.envPath, 'utf8');
      assert.ok(content.includes('BETTER_AUTH_SECRET=existing-secret-kept'));
      assert.equal(statSync(res.envPath).mode & 0o777, 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    assert.equal(parseServerTimingFlights('db-app;dur=4;desc="flights=2 max=1", db-auth;dur=1;desc="flights=1 max=1"'), 3);
    const fakeFetch = (async (url: string) =>
      new Response('ok', {
        status: 200,
        headers: {
          'server-timing': url.includes('heavy') ? 'db-app;dur=20;desc="flights=6 max=2"' : 'db-app;dur=4;desc="flights=2 max=1"',
        },
      })) as unknown as typeof fetch;

    const outOk: string[] = [];
    assert.equal(await runPerfCommand(['--budget', '3', 'http://localhost:4111/fast'], (l) => outOk.push(l), fakeFetch), 0);
    assert.ok(outOk[0]!.startsWith('PASS'));

    const outFail: string[] = [];
    assert.equal(await runPerfCommand(['--budget', '3', 'http://localhost:4111/heavy'], (l) => outFail.push(l), fakeFetch), 1);
    assert.ok(outFail[0]!.startsWith('FAIL'));
  });
});
