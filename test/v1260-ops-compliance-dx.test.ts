import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import test from 'node:test';
import { collectTenantArchive, streamTenantArchiveToDir } from '../packages/mistri/src/server/tenant/tenantArchiveCollector.js';
import { loadTenantArchiveFromPath } from '../packages/mistri/src/server/tenant/tenantArchiveImport.js';
import { verifyTenantArchive } from '../packages/mistri/src/server/tenant/tenantArchive.js';
import { eraseTenantData } from '../packages/mistri/src/server/tenant/tenantErase.js';
import { analyzeSlowSqlForIndex, suggestIndexForSlowSql } from '../packages/mistri/src/server/observe/indexAdvisory.js';
import { createDevStudio } from '../packages/mistri/src/server/http/devStudio.js';
import { verifyUpgradeReadiness } from '../packages/mistri/src/server/cli/verifyUpgradeCommand.js';
import { buildApp } from '../packages/mistri/src/server/build/build.js';
import { diagnoseDeployment } from '../packages/mistri/src/server/cli/doctorCommand.js';
import { runNewApp } from '../packages/mistri/src/server/cli/newApp.js';

test('streamTenantArchiveToDir matches collectTenantArchive rootSha256 and exports comments & attachments', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-stream-export-'));
  try {
    const dbPath = join(dir, 'app.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL);
      CREATE TABLE __mistri_record_comments (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, body TEXT NOT NULL);
      INSERT INTO projects VALUES ('p1', 'acme', 'Alpha'), ('p2', 'other', 'Beta');
      INSERT INTO tasks VALUES ('t1', 'acme', 'p1', 'One'), ('t2', 'acme', 'p1', 'Two'), ('t3', 'acme', 'p1', 'Three'), ('t4', 'other', 'p2', 'Other');
      INSERT INTO __mistri_record_comments VALUES ('c1', 'acme', 'Looks good');
    `);
    db.close();

    const attachmentsRoot = join(dir, 'uploads');
    mkdirSync(join(attachmentsRoot, 'acme'), { recursive: true });
    writeFileSync(join(attachmentsRoot, 'acme', 'brief.txt'), 'hello attachment');

    const ownership = {
      projects: { kind: 'tenant' as const, column: 'tenant_id' },
      tasks: { kind: 'tenant' as const, column: 'tenant_id' },
    };
    const exportedAt = '2026-12-21T00:00:00.000Z';

    const inMemory = await collectTenantArchive({
      app: 'demo',
      tenantId: 'acme',
      ownership,
      source: { sqlite: dbPath },
      exportedAt,
      signingKey: 'test-secret-key',
    });

    const outDir = join(dir, 'export-dir');
    const streamed = await streamTenantArchiveToDir({
      app: 'demo',
      tenantId: 'acme',
      ownership,
      source: { sqlite: dbPath },
      outDir,
      batchSize: 2,
      exportedAt,
      signingKey: 'test-secret-key',
      includeComments: true,
      includeAttachments: true,
      attachmentsDir: attachmentsRoot,
    });

    // Exact v1 rootSha256 and HMAC signature parity!
    assert.equal(streamed.manifest.rootSha256, inMemory.manifest.rootSha256);
    assert.equal(streamed.manifest.signature?.value, inMemory.manifest.signature?.value);
    assert.equal(streamed.commentsExported, 1);
    assert.equal(streamed.attachmentsExported, 1);
    assert.ok(existsSync(join(outDir, 'comments.jsonl')));
    assert.ok(existsSync(join(outDir, 'attachments', 'brief.txt')));

    const loaded = loadTenantArchiveFromPath(outDir);
    const verified = verifyTenantArchive(loaded, { signingSecrets: 'test-secret-key', requireSignature: true });
    assert.equal(verified.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('eraseTenantData enforces status guard, dry-run preview, reverse-FK deletion, and signed receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-erase-'));
  try {
    const dbPath = join(dir, 'app.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE __mistri_tenant (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id));
      INSERT INTO __mistri_tenant VALUES ('acme', 'active');
      INSERT INTO projects VALUES ('p1', 'acme', 'Alpha'), ('p2', 'beta', 'Keep');
      INSERT INTO tasks VALUES ('t1', 'acme', 'p1'), ('t2', 'beta', 'p2');
    `);
    db.close();

    const ownership = {
      projects: { kind: 'tenant' as const, column: 'tenant_id' },
      tasks: { kind: 'tenant' as const, column: 'tenant_id' },
    };

    // Active tenant refused without --force
    await assert.rejects(
      () => eraseTenantData({ app: 'demo', tenantId: 'acme', ownership, target: dbPath, confirm: 'acme' }),
      /Suspend or close the tenant before erasing/,
    );

    // Suspend tenant
    const suspendDb = new DatabaseSync(dbPath);
    suspendDb.exec(`UPDATE __mistri_tenant SET status = 'suspended' WHERE id = 'acme';`);
    suspendDb.close();

    // Missing --confirm refused on live erase
    await assert.rejects(() => eraseTenantData({ app: 'demo', tenantId: 'acme', ownership, target: dbPath }), /--confirm acme/);

    // Dry run previews counts without deleting
    const preview = await eraseTenantData({ app: 'demo', tenantId: 'acme', ownership, target: dbPath, dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.totalRowsDeleted, 0);
    assert.deepEqual(preview.tableOrder, ['tasks', 'projects']);

    // Live erase deletes children before parents and leaves sibling tenant intact
    const receipt = await eraseTenantData({
      app: 'demo',
      tenantId: 'acme',
      ownership,
      target: dbPath,
      confirm: 'acme',
      signingSecret: 'gdpr-secret',
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.totalRowsDeleted, 2);
    assert.ok(receipt.receiptSha256.length === 64);
    assert.equal(receipt.signature?.algorithm, 'hmac-sha256');

    const checkDb = new DatabaseSync(dbPath);
    assert.equal((checkDb.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE tenant_id = 'acme'`).get() as { n: number }).n, 0);
    assert.equal((checkDb.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE tenant_id = 'beta'`).get() as { n: number }).n, 1);
    checkDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeSlowSqlForIndex generates dialect-aware, DESC, GROUP BY, partial soft-delete, and Postgres GIN advisories', () => {
  const pgPartial = analyzeSlowSqlForIndex(
    `SELECT * FROM orders WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 50`,
    { dialect: 'postgres' },
  );
  assert.ok(pgPartial);
  assert.match(pgPartial.ddl, /CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
  assert.match(pgPartial.ddl, /"tenant_id", "created_at" DESC/);
  assert.match(pgPartial.ddl, /WHERE "deleted_at" IS NULL/);

  const sqlite = suggestIndexForSlowSql(`SELECT status, COUNT(*) FROM tasks WHERE project_id = ? AND deleted_at IS NULL GROUP BY status`, {
    dialect: 'sqlite',
  });
  assert.ok(sqlite);
  assert.doesNotMatch(sqlite, /CONCURRENTLY/);
  assert.match(sqlite, /ON "tasks" \("project_id", "status"\) WHERE "deleted_at" IS NULL/);

  const gin = analyzeSlowSqlForIndex(`SELECT * FROM events WHERE payload @> '{"type":"click"}'`, { dialect: 'postgres' });
  assert.ok(gin);
  assert.equal(gin.method, 'gin');
  assert.match(gin.ddl, /USING GIN \("payload"\)/);
});

test('Dev Studio /__studio/api/advisories returns slow-query index hints and /__studio/api/traces proxies loopback target', async () => {
  const studio = createDevStudio({
    dialect: 'postgres',
    targetOrigin: 'http://127.0.0.1:4999',
    fetch: async (url) => {
      if (String(url).includes('/_mistri/observe/api/traces')) {
        return new Response(JSON.stringify({ traces: [{ id: 'proxied-1', method: 'GET', path: '/items' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    },
    observer: {
      slowMs: 25,
      slowQueries: () => [
        { sql: `SELECT * FROM invoices WHERE tenant_id = $1 ORDER BY issued_at DESC`, durationMs: 120, dialect: 'postgres' },
      ],
    },
  });

  const server = createServer((req, res) => {
    void studio.handle(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const proxiedRes = await fetch(`http://127.0.0.1:${port}/__studio/api/traces`);
    const proxied = (await proxiedRes.json()) as { count: number; proxiedFrom?: string };
    assert.equal(proxied.count, 1);
    assert.match(proxied.proxiedFrom ?? '', /127\.0\.0\.1:4999/);

    const advRes = await fetch(`http://127.0.0.1:${port}/__studio/api/advisories`);
    const adv = (await advRes.json()) as { count: number; advisories: Array<{ ddl: string }> };
    assert.equal(adv.count, 1);
    assert.match(adv.advisories[0]!.ddl, /"tenant_id", "issued_at" DESC/);
  } finally {
    studio.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('mistri new --template creates valid suite, storefront, workstation, agent, and embed apps + verify-upgrade + build cache + doctor checks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-templates-ops-'));
  try {
    const origLog = console.log;
    console.log = () => {};
    try {
      for (const tpl of ['suite', 'storefront', 'workstation', 'agent', 'embed'] as const) {
        const target = join(dir, `app-${tpl}`);
        const code = await runNewApp(['--template', tpl, `Demo ${tpl}`, target]);
        assert.equal(code, 0, `template ${tpl} should succeed`);
        assert.ok(existsSync(join(target, 'app.json')));
        assert.ok(existsSync(join(target, 'mistri.json')));
        assert.ok(existsSync(join(target, 'db', 'schema.sql')));
      }
    } finally {
      console.log = origLog;
    }

    const storefrontDir = join(dir, 'app-storefront');
    const buildOut = join(dir, 'storefront-build');

    // First build (cold) with profiler
    const lines1: string[] = [];
    const first = await buildApp({ app: storefrontDir, out: buildOut, profile: true }, { typecheck: false }, (l) => lines1.push(l));
    assert.equal(first.profile?.cached, false);
    assert.ok(lines1.some((l) => l.startsWith('profile:')));

    // Second build (warm cache hit)
    const lines2: string[] = [];
    const second = await buildApp({ app: storefrontDir, out: buildOut, profile: true }, { typecheck: false }, (l) => lines2.push(l));
    assert.equal(second.profile?.cached, true);
    assert.ok(lines2.some((l) => l.startsWith('cache: hit')));

    // verify-upgrade against built manifest and clean migrations
    const readiness = await verifyUpgradeReadiness({ appDir: storefrontDir, buildDir: buildOut });
    assert.equal(readiness.ok, true);
    assert.equal(readiness.checks.find((c) => c.id === 'build-manifest')?.status, 'ok');
    assert.equal(readiness.checks.find((c) => c.id === 'migration-lint')?.status, 'ok');

    // doctor detects SQLite multi-worker warning & migration lint
    const doc = await diagnoseDeployment({ cwd: storefrontDir, workers: 4 });
    assert.ok(doc.findings.some((f) => f.id === 'sqlite.multiWorker' && f.status === 'warn'));
    assert.ok(doc.findings.some((f) => f.id === 'migrations.lint' && f.status === 'ok'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
