import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { connect } from '@mistriwork/engine/adapters/connect.js';
import { createShardRouter } from '@mistriwork/engine/shared/sharding.js';
import {
  createShardedAdapter,
  reconcileShardLookups,
  type ReconcileShardLookupsResult,
} from '@mistriwork/engine/adapters/shardedAdapter.js';
import { diffDeclarativeSchemas, runMigrateDiffCommand } from '../packages/mistri/src/server/cli/migrateDiffCommand.js';
import { MemoryShardDirectory, TenantMovedError } from '../packages/mistri/src/adapters/sharding/shardDirectory.js';
import { moveTenantShard } from '../packages/mistri/src/adapters/sharding/tenantShardMigration.js';
import { runShardCommand } from '../packages/mistri/src/server/cli/shardCommand.js';

test('diffDeclarativeSchemas emits safe Postgres NOT VALID nullability/FK DDL and splits CONCURRENTLY indexes', async () => {
  const oldSql = `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT,
      role TEXT DEFAULT 'viewer',
      org_id TEXT
    );
    CREATE TABLE orgs (
      id TEXT PRIMARY KEY
    );
  `;
  const newSql = `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      role TEXT DEFAULT 'member',
      org_id TEXT REFERENCES orgs(id) ON DELETE CASCADE
    );
    CREATE TABLE orgs (
      id TEXT PRIMARY KEY
    );
    CREATE INDEX idx_users_email ON users (email);
  `;

  const diff = diffDeclarativeSchemas(oldSql, newSql, 'postgres');
  assert.equal(diff.hasChanges, true);
  assert.match(diff.ddlUpSql, /SET DEFAULT 'member'/);
  assert.match(diff.ddlUpSql, /CHECK \("email" IS NOT NULL\) NOT VALID/);
  assert.match(diff.ddlUpSql, /VALIDATE CONSTRAINT "chk_users_email_not_null"/);
  assert.match(
    diff.ddlUpSql,
    /ADD CONSTRAINT "fk_users_org_id" FOREIGN KEY \("org_id"\) REFERENCES "orgs" \("id"\) ON DELETE CASCADE NOT VALID/,
  );
  assert.match(diff.ddlUpSql, /VALIDATE CONSTRAINT "fk_users_org_id"/);
  assert.match(diff.indexUpSql, /CREATE INDEX CONCURRENTLY idx_users_email/);
  assert.doesNotMatch(diff.ddlUpSql, /CONCURRENTLY/);

  const dir = mkdtempSync(join(tmpdir(), 'mistri-diff-split-'));
  try {
    const oldFile = join(dir, 'old.sql');
    const newFile = join(dir, 'new.sql');
    const migDir = join(dir, 'migrations');
    writeFileSync(oldFile, oldSql);
    writeFileSync(newFile, newSql);
    let out = '';
    const code = await runMigrateDiffCommand(
      ['--from', oldFile, '--to', newFile, '--dialect', 'postgres', '--dir', migDir, '--name', 'users_upgrade', '--write', '--json'],
      { write: (s) => (out += s), err: () => {} },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(out) as { written: { upFile: string; indexUpFile: string; indexConfFile: string } };
    assert.ok(existsSync(parsed.written.upFile));
    assert.ok(existsSync(parsed.written.indexUpFile));
    assert.ok(existsSync(parsed.written.indexConfFile));
    assert.equal(readFileSync(parsed.written.indexConfFile, 'utf8'), 'executeInTransaction=false\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runMigrateDiffCommand --from-db introspects a live SQLite database and diffs against schema.sql', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-from-db-'));
  try {
    const dbPath = join(dir, 'live.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL);`);
    db.close();

    const toFile = join(dir, 'schema.sql');
    writeFileSync(
      toFile,
      `CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL, sku TEXT);\nCREATE INDEX idx_items_sku ON items (sku);\n`,
    );

    let out = '';
    const code = await runMigrateDiffCommand(['--from-db', dbPath, '--to', toFile, '--json'], {
      write: (s) => (out += s),
      err: () => {},
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out) as { dialect: string; hasChanges: boolean; upSql: string };
    assert.equal(parsed.dialect, 'sqlite');
    assert.equal(parsed.hasChanges, true);
    assert.match(parsed.upSql, /ADD COLUMN "sku" TEXT/);
    assert.match(parsed.upSql, /CREATE INDEX idx_items_sku/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MemoryShardDirectory enforces CAS expectedVersion and migrates tenant-tagged lookup rows', async () => {
  const dir = new MemoryShardDirectory();
  await dir.registerShard({ shardId: 's1', label: 'S1', status: 'active', weight: 1 });
  await dir.registerShard({ shardId: 's2', label: 'S2', status: 'active', weight: 1 });
  const placed = await dir.placeTenant({ tenantId: 'acme', shardId: 's1' });
  assert.equal(placed.version, 1);

  await dir.putLookup({ resource: 'orders', lookupKey: 'ord-1', shardId: 's1', vbucket: 0, tenantId: 'acme' });

  await assert.rejects(
    () => dir.setTenantStatus('acme', 'migrating', 99),
    (err: Error & { code?: string }) => err.code === 'version_conflict',
  );

  const migrating = await dir.setTenantStatus('acme', 'migrating', 1);
  assert.equal(migrating?.version, 2);

  await assert.rejects(
    () => dir.moveTenantPlacement('acme', 's2', 'active', 1),
    (err: Error & { code?: string }) => err.code === 'version_conflict',
  );

  const moved = await dir.moveTenantPlacement('acme', 's2', 'active', 2);
  assert.equal(moved.shardId, 's2');
  assert.equal(moved.version, 3);
  const lookup = await dir.getLookup('orders', 'ord-1');
  assert.equal(lookup?.shardId, 's2');
});

test('moveTenantShard online mode performs delta catch-up, verifies SHA-256 checksums, and supports CLI flags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-online-move-'));
  try {
    const s1Path = join(dir, 's1.db');
    const s2Path = join(dir, 's2.db');
    for (const p of [s1Path, s2Path]) {
      const db = new DatabaseSync(p);
      db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL);`);
      db.close();
    }
    const seed = new DatabaseSync(s1Path);
    seed.exec(`INSERT INTO tasks (id, tenant_id, title) VALUES ('t1', 'acme', 'First'), ('t2', 'acme', 'Second');`);
    seed.close();

    const s1 = await connect(s1Path);
    const s2 = await connect(s2Path);
    const directory = new MemoryShardDirectory();
    await directory.registerShard({ shardId: 's1', label: 'S1', status: 'active', weight: 1 });
    await directory.registerShard({ shardId: 's2', label: 'S2', status: 'active', weight: 1 });
    await directory.placeTenant({ tenantId: 'acme', shardId: 's1' });

    const events: string[] = [];
    const result = await moveTenantShard({
      directory,
      tenantId: 'acme',
      targetShardId: 's2',
      mode: 'online',
      verifyChecksums: true,
      retireSource: true,
      openShard: async (id) => (id === 's1' ? s1 : s2),
      dualWrite: {
        async enable(t, target) {
          events.push(`dual-on:${t}->${target}`);
        },
        async disable(t) {
          events.push(`dual-off:${t}`);
        },
      },
      // Simulate concurrent writes landing on source during initial copy (before brief cutover fence)
      onAfterCopyTable: async () => {
        const concurrentWriter = new DatabaseSync(s1Path);
        try {
          concurrentWriter.exec(`INSERT INTO tasks (id, tenant_id, title) VALUES ('t3', 'acme', 'Delta insert');`);
          concurrentWriter.exec(`UPDATE tasks SET title = 'First updated' WHERE id = 't1';`);
          concurrentWriter.exec(`DELETE FROM tasks WHERE id = 't2';`);
        } finally {
          concurrentWriter.close();
        }
      },
    });

    assert.equal(result.mode, 'online');
    assert.equal(result.cutover, true);
    assert.equal(result.verified, true);
    assert.equal(result.checksumsVerified, true);
    assert.equal(result.tables[0]?.deltaRows, 3);
    assert.equal(result.tables[0]?.sourceChecksum, result.tables[0]?.targetChecksum);
    assert.deepEqual(events, ['dual-on:acme->s2', 'dual-off:acme']);

    const targetRows = await s2.query({ table: 'tasks', orderBy: [{ column: 'id', direction: 'asc' }], limit: 50, offset: 0 });
    assert.deepEqual(
      targetRows.rows.map((r) => [r.id, r.title]),
      [
        ['t1', 'First updated'],
        ['t3', 'Delta insert'],
      ],
    );
    // Source retired after verified cutover
    assert.equal(await s1.count('tasks'), 0);

    // Verify CLI flags --mode online --verify-checksums --dry-run on shardCommand
    let cliOut = '';
    const cliCode = await runShardCommand(
      ['move', '--tenant', 'acme', '--to', 's1', '--mode', 'online', '--verify-checksums', '--dry-run', '--json'],
      (line) => (cliOut += line),
      {
        openDirectory: async () => directory,
        openShard: async (id) => (id === 's1' ? s1 : s2),
      },
    );
    assert.equal(cliCode, 0);
    const parsedCli = JSON.parse(cliOut) as { mode: string; dryRun: boolean; totalRows: number };
    assert.equal(parsedCli.mode, 'online');
    assert.equal(parsedCli.dryRun, true);
    assert.equal(parsedCli.totalRows, 2);

    await s1.close();
    await s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShardedAdapter compensates failed lookup writes, retries tenant_moved once, and reconciles lookups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-sharded-resilience-'));
  try {
    const s1Path = join(dir, 's1.db');
    const s2Path = join(dir, 's2.db');
    for (const p of [s1Path, s2Path]) {
      const db = new DatabaseSync(p);
      db.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);`);
      db.close();
    }
    const s1 = await connect(s1Path);
    const s2 = await connect(s2Path);
    const directory = new MemoryShardDirectory();
    await directory.registerShard({ shardId: 's1', label: 'S1', status: 'active', weight: 1 });
    await directory.registerShard({ shardId: 's2', label: 'S2', status: 'active', weight: 1 });

    const router = createShardRouter({
      strategy: 'hash',
      buckets: 16,
      shards: [
        { id: 's1', status: 'active', buckets: [[0, 7]] },
        { id: 's2', status: 'active', buckets: [[8, 15]] },
      ],
    });

    // 1. Failing putLookup compensates the shard insert so no orphan row remains
    let failPut = true;
    const sharded = createShardedAdapter({
      router,
      openShard: async (id) => (id === 's1' ? s1 : s2),
      placements: {
        items: { kind: 'sharded', group: 'tenant_core', key: 'tenant_id', id: 'directory' },
      },
      lookup: {
        getLookup: (r, k) => directory.getLookup(r, k),
        getLookups: (r, ks) => directory.getLookups(r, ks),
        putLookup: async (entry) => {
          if (failPut) throw new Error('lookup write failed');
          return directory.putLookup(entry);
        },
        removeLookup: (r, k) => directory.removeLookup(r, k),
      },
    });

    await assert.rejects(
      () => sharded.insert!({ table: 'items', values: { id: 'i1', tenant_id: 'acme', name: 'Widget' } }),
      /lookup write failed/,
    );
    assert.equal((await s1.count('items')) + (await s2.count('items')), 0);

    // 2. Insert succeeds when lookup recovers; then delete lookup and verify reconcileShardLookups repairs it
    failPut = false;
    await sharded.insert!({ table: 'items', values: { id: 'i2', tenant_id: 'acme', name: 'Gadget' } });
    await directory.removeLookup('items', 'i2');
    assert.equal(await directory.getLookup('items', 'i2'), undefined);

    const reconciled: ReconcileShardLookupsResult = await reconcileShardLookups(sharded, {
      table: 'items',
      pkColumn: 'id',
      shardKeyColumn: 'tenant_id',
      lookup: directory,
    });
    assert.equal(reconciled.scanned, 1);
    assert.equal(reconciled.repaired, 1);
    assert.ok(await directory.getLookup('items', 'i2'));

    // 3. tenant_moved triggers refreshRoute once and retries transparently
    let movedThrown = false;
    let refreshed = 0;
    const flakyS1 = new Proxy(s1, {
      get(target, prop, receiver) {
        if (prop === 'query') {
          return async (req: Parameters<typeof s1.query>[0]) => {
            if (!movedThrown) {
              movedThrown = true;
              throw new TenantMovedError('acme', 's1');
            }
            return target.query(req);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const retrying = createShardedAdapter({
      router: createShardRouter({ strategy: 'hash', buckets: 16, shards: [{ id: 's1', status: 'active', buckets: [[0, 15]] }] }),
      openShard: async () => flakyS1,
      placements: { items: { kind: 'sharded', group: 'tenant_core', key: 'tenant_id' } },
      refreshRoute: async () => {
        refreshed += 1;
      },
    });
    const res = await retrying.query({
      table: 'items',
      filter: { groups: [[{ column: 'tenant_id', op: '=', value: 'acme' }]] },
      limit: 50,
      offset: 0,
    });
    assert.equal(refreshed, 1);
    assert.ok(Array.isArray(res.rows));

    await sharded.close();
    await s1.close();
    await s2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
