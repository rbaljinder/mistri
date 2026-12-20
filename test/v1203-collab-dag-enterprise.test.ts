/**
 * End-to-end verification suite for Mistri v1.20.3 (Epics 3.1–3.5):
 * - Epic 3.1: Power-user DataGrid v2 (range selection, TSV/CSV clipboard, drag-fill, optimistic $batch + If-Match + write grants)
 * - Epic 3.2: Real-time collaborative presence soft field locks (`fieldLocksFor`) & non-clobbering SSE remote record merge
 * - Epic 3.3: Server-side multi-agent DAG runtime (bounded parallel readers, serialized checkpointed writers, cost guard & SSE stream)
 * - Epic 3.4: Automated policy verification & adversarial fuzz audit (`mistri policy verify`)
 * - Epic 3.5: Verified online `mistri tenant import --dir` (SHA-256 + FK topological restore) & `mistri shard move-tenant --from --to`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  computeDragFill,
  normalizeGridRange,
  parseGridClipboard,
  planGridBatchEdits,
  serializeGridRange,
  type GridColumnSpec,
  type GridRowRecord,
} from '../packages/mistri/src/shared/gridBulkEdit.js';
import { mergeRemoteRecordUpdate } from '../packages/mistri/src/shared/liveRecordMerge.js';
import { createLivePresenceRegistry } from '../packages/mistri/src/server/live/livePresence.js';
import { createAssistantCostGuard } from '../packages/mistri/src/server/assistant/assistantCostBudget.js';
import { formatAgentDagSseEvent, runMultiAgentDag, validateAndLayerDag } from '../packages/mistri/src/server/assistant/multiAgentDag.js';
import {
  runPolicyVerifyCommand,
  synthesizePolicyProbes,
  verifyPolicyMatrix,
} from '../packages/mistri/src/server/cli/policyVerifyCommand.js';
import { runTenantExportCli } from '../packages/mistri/src/server/cli/tenantExportCli.js';
import {
  importTenantArchiveToSqlite,
  loadTenantArchiveFromPath,
  topologicalTableOrder,
} from '../packages/mistri/src/server/tenant/tenantArchiveImport.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { runShardCommand } from '../packages/mistri/src/server/cli/shardCommand.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { MemoryShardDirectory } from '../packages/mistri/src/adapters/sharding/shardDirectory.js';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';

test('Epic 3.1: Power-user DataGrid v2 range selection, TSV/CSV copy/paste, drag-fill & optimistic $batch planning', () => {
  const columns: GridColumnSpec[] = [
    { name: 'id', writable: false },
    { name: 'title', writable: true, required: true },
    { name: 'priority', writable: true, type: 'integer', allowed: [1, 2, 3] },
    { name: 'active', writable: true, type: 'boolean' },
  ];
  const rows: GridRowRecord[] = [
    { id: 'r1', etag: '"v1"', values: { id: 'r1', title: 'Alpha', priority: 1, active: true } },
    { id: 'r2', etag: '"v2"', values: { id: 'r2', title: 'Beta, Inc', priority: 2, active: false } },
    { id: 'r3', etag: '"v3"', values: { id: 'r3', title: 'Gamma', priority: 3, active: true } },
  ];

  const norm = normalizeGridRange({ anchor: { row: 2, col: 3 }, focus: { row: 0, col: 1 } }, rows.length, columns.length);
  assert.deepEqual(norm, { top: 0, bottom: 2, left: 1, right: 3 });

  const tsv = serializeGridRange(rows, columns, { anchor: { row: 0, col: 1 }, focus: { row: 1, col: 2 } }, 'tsv');
  assert.equal(tsv, 'Alpha\t1\nBeta, Inc\t2');
  const csv = serializeGridRange(rows, columns, { anchor: { row: 0, col: 1 }, focus: { row: 1, col: 2 } }, 'csv');
  assert.equal(csv, 'Alpha,1\n"Beta, Inc",2');
  assert.deepEqual(parseGridClipboard(csv, ','), [
    ['Alpha', '1'],
    ['Beta, Inc', '2'],
  ]);

  // Numeric progression + repeating text drag-fill
  const filled = computeDragFill(
    [
      ['10', 'open'],
      ['20', 'open'],
    ],
    4,
    2,
  );
  assert.deepEqual(filled, [
    ['10', 'open'],
    ['20', 'open'],
    ['30', 'open'],
    ['40', 'open'],
  ]);

  // Paste across read-only column (id) + writable columns produces clean $batch ops with If-Match
  const okPlan = planGridBatchEdits({
    resource: 'tasks',
    rows,
    columns,
    anchor: { row: 0, col: 0 },
    matrix: [
      ['IGNORED_ID', 'Alpha Updated', '2', 'false'],
      ['IGNORED_ID', 'Beta Updated', '3', 'true'],
    ],
  });
  assert.equal(okPlan.ok, true);
  assert.equal(okPlan.skippedReadOnlyCells, 2);
  assert.equal(okPlan.changedCellCount, 6);
  assert.equal(okPlan.operations.length, 2);
  assert.equal(okPlan.operations[0]!.ifMatch, '"v1"');
  assert.deepEqual(okPlan.operations[0]!.input, { title: 'Alpha Updated', priority: 2, active: false });

  // Per-cell validation failure returns structured cell errors and emits zero batch ops
  const badPlan = planGridBatchEdits({
    resource: 'tasks',
    rows,
    columns,
    anchor: { row: 0, col: 1 },
    matrix: [['', '99']],
  });
  assert.equal(badPlan.ok, false);
  assert.equal(badPlan.operations.length, 0);
  assert.equal(badPlan.errors.length, 2);
  assert.equal(badPlan.errors[0]!.column, 'title');
  assert.equal(badPlan.errors[1]!.column, 'priority');
});

test('Epic 3.2: Collaborative live presence soft field locks & non-clobbering SSE remote record merge', () => {
  let nowMs = 1_000_000;
  const presence = createLivePresenceRegistry({ ttlMs: 30_000, now: () => nowMs });
  try {
    presence.heartbeat({
      appId: 'crm',
      scopeKey: 'tenant:acme',
      table: 'deals',
      recordKey: '42',
      accountId: 'alice',
      tabId: 'tab-1',
      displayName: 'Alice Ng',
      mode: 'editing',
      activeField: 'stage',
      surface: 'board',
    });
    presence.heartbeat({
      appId: 'crm',
      scopeKey: 'tenant:acme',
      table: 'deals',
      recordKey: '42',
      accountId: 'bob',
      tabId: 'tab-2',
      displayName: 'Bob Lee',
      mode: 'viewing',
      surface: 'record',
    });
    const locks = presence.fieldLocksFor({ appId: 'crm', scopeKey: 'tenant:acme', table: 'deals', recordKey: '42' });
    assert.equal(locks.length, 1);
    assert.equal(locks[0]!.field, 'stage');
    assert.equal(locks[0]!.accountId, 'alice');

    // Exclude Alice when Alice queries locks herself
    const forAlice = presence.fieldLocksFor({
      appId: 'crm',
      scopeKey: 'tenant:acme',
      table: 'deals',
      recordKey: '42',
      excludeAccountId: 'alice',
    });
    assert.equal(forAlice.length, 0);

    // Non-clobbering remote SSE merge: remote changed `owner` (clean locally) and `notes` (dirty locally) + `amount` (focused locally)
    const merged = mergeRemoteRecordUpdate({
      baseline: { title: 'ACME Deal', owner: 'bob', notes: 'Initial', amount: 100 },
      localDraft: { title: 'ACME Deal', owner: 'bob', notes: 'My unsaved edit', amount: 100 },
      remoteRow: { title: 'ACME Deal', owner: 'alice', notes: 'Alice remote edit', amount: 250 },
      activeField: 'amount',
    });
    assert.equal(merged.mergedDraft.owner, 'alice', 'Clean field must absorb remote SSE update');
    assert.equal(merged.mergedDraft.notes, 'My unsaved edit', 'Dirty field must NOT be clobbered');
    assert.equal(merged.mergedDraft.amount, 100, 'Currently focused field must NOT be clobbered');
    assert.deepEqual(merged.appliedRemoteFields, ['owner']);
    assert.deepEqual(
      merged.conflicts.map((c) => c.field),
      ['amount', 'notes'],
    );
  } finally {
    presence.close();
  }
});

test('Epic 3.3: Server-side multi-agent DAG runtime, bounded read-only concurrency, serialized writer checkpoints, cost guard & SSE stream', async () => {
  // Reject cycles
  assert.throws(
    () =>
      validateAndLayerDag([
        { id: 'a', title: 'A', mode: 'readonly', dependsOn: ['b'], run: () => ({}) },
        { id: 'b', title: 'B', mode: 'readonly', dependsOn: ['a'], run: () => ({}) },
      ]),
    /Cycle detected/,
  );

  let activeReaders = 0;
  let maxObservedReaders = 0;
  let activeWriters = 0;
  let maxObservedWriters = 0;
  const sseFrames: string[] = [];
  const costGuard = createAssistantCostGuard({ config: { default: { maxTokensPerDay: 50_000, maxTokensPerRun: 10_000 } } });

  const result = await runMultiAgentDag({
    runId: 'dag-run-1',
    maxParallelReadOnly: 2,
    costGuard,
    tenantId: 'acme',
    role: 'analyst',
    onEvent: (ev) => {
      sseFrames.push(formatAgentDagSseEvent(ev));
    },
    nodes: [
      {
        id: 'r1',
        title: 'Inspect schema',
        role: 'researcher',
        mode: 'readonly',
        run: async () => {
          activeReaders += 1;
          maxObservedReaders = Math.max(maxObservedReaders, activeReaders);
          await new Promise((r) => setTimeout(r, 15));
          activeReaders -= 1;
          return { summary: 'Schema inspected', output: { tables: 3 }, tokensIn: 100, tokensOut: 50 };
        },
      },
      {
        id: 'r2',
        title: 'Inspect policies',
        role: 'researcher',
        mode: 'readonly',
        run: async () => {
          activeReaders += 1;
          maxObservedReaders = Math.max(maxObservedReaders, activeReaders);
          await new Promise((r) => setTimeout(r, 15));
          activeReaders -= 1;
          return { summary: 'Policies inspected', output: { roles: 2 }, tokensIn: 120, tokensOut: 60 };
        },
      },
      {
        id: 'r3',
        title: 'Inspect indexes',
        role: 'researcher',
        mode: 'readonly',
        run: async () => {
          activeReaders += 1;
          maxObservedReaders = Math.max(maxObservedReaders, activeReaders);
          await new Promise((r) => setTimeout(r, 15));
          activeReaders -= 1;
          return { summary: 'Indexes inspected', output: { indexes: 5 }, tokensIn: 80, tokensOut: 40 };
        },
      },
      {
        id: 'w1',
        title: 'Draft migration patch',
        role: 'writer',
        mode: 'writer',
        dependsOn: ['r1', 'r2', 'r3'],
        run: async ({ upstream }) => {
          activeWriters += 1;
          maxObservedWriters = Math.max(maxObservedWriters, activeWriters);
          await new Promise((r) => setTimeout(r, 10));
          activeWriters -= 1;
          return {
            summary: 'Migration patch ready',
            output: { ready: true, upstreamKeys: Object.keys(upstream).sort() },
            patch: '--- a/schema.sql\n+++ b/schema.sql\n@@ -1 +1 @@\n+CREATE INDEX idx_t ON t(id);',
            tokensIn: 200,
            tokensOut: 100,
          };
        },
      },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(maxObservedReaders, 2, 'Read-only concurrency must respect maxParallelReadOnly=2');
  assert.equal(maxObservedWriters, 1, 'Writers must serialize strictly');
  assert.deepEqual(result.checkpoints, ['w1']);
  assert.equal(result.totalTokensIn, 500);
  assert.equal(result.totalTokensOut, 250);
  assert.ok(sseFrames.some((f) => f.includes('event: dag.checkpoint')));
  assert.ok(sseFrames.some((f) => f.includes('event: dag.complete')));

  // Hard-stop on tight budget
  const tightGuard = createAssistantCostGuard({ config: { default: { maxTokensPerRun: 100 } } });
  const overBudget = await runMultiAgentDag({
    runId: 'dag-tight',
    costGuard: tightGuard,
    nodes: [
      { id: 'n1', title: 'Step 1', mode: 'readonly', run: () => ({ tokensIn: 80, tokensOut: 40 }) },
      { id: 'n2', title: 'Step 2', mode: 'writer', dependsOn: ['n1'], run: () => ({ tokensIn: 50, tokensOut: 50 }) },
    ],
  });
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.abortedByBudget, true);
});

test('Epic 3.4: Automated policy verification & adversarial fuzz audit (mistri policy verify)', async () => {
  const schema: DatabaseSchema = {
    label: 'crm',
    dialect: 'sqlite',
    readAt: new Date().toISOString(),
    foreignKeys: [],
    tables: [
      {
        id: 'customers',
        schema: 'main',
        name: 'customers',
        isView: false,
        columns: [
          { name: 'id', type: 'text', nullable: false, primaryKey: true },
          { name: 'tenant_id', type: 'text', nullable: false, primaryKey: false },
          { name: 'name', type: 'text', nullable: false, primaryKey: false },
          { name: 'ssn_hash', type: 'text', nullable: true, primaryKey: false },
        ],
      },
    ],
  };

  const app = {
    id: 'crm',
    auth: {
      providers: [],
      signUp: 'invite' as const,
      defaultRole: 'viewer',
      rows: 'tenant' as const,
      roles: {
        viewer: { read: ['customers'], write: [] },
        editor: { read: ['customers'], write: ['customers'] },
      },
    },
    resources: {
      customers: { access: 'write' as const, hidden: ['ssn_hash'] },
    },
  };

  const probes = synthesizePolicyProbes({ app, schema });
  assert.ok(probes.some((p) => p.category === 'cross_tenant_read'));
  assert.ok(probes.some((p) => p.category === 'hidden_field_projection' && p.field === 'ssn_hash'));
  assert.ok(probes.some((p) => p.category === 'privilege_escalation_write' && p.role === 'viewer'));

  const cleanReport = await verifyPolicyMatrix({ app, schema, authorityLockText: 'v1\n' });
  assert.equal(cleanReport.ok, true);
  assert.equal(cleanReport.failed, 0);
  assert.equal(cleanReport.warnings, 0);

  // CLI help check
  const cliOut: string[] = [];
  assert.equal(await runPolicyVerifyCommand(['--help'], { write: (l) => cliOut.push(l) }), 0);
  assert.match(cliOut.join('\n'), /mistri policy verify/);
});

test('Epic 3.5: Verified online mistri tenant import (--dir -> SHA-256 + FK topological restore) & mistri shard move-tenant --from --to', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v1203-e35-'));
  try {
    // 1. Seed source SQLite DB with parent `orgs` and child `tickets` FK
    const srcPath = join(dir, 'source.sqlite');
    const srcDb = new DatabaseSync(srcPath);
    srcDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE orgs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
      CREATE TABLE tickets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, org_id TEXT NOT NULL REFERENCES orgs(id), title TEXT NOT NULL);
      INSERT INTO orgs VALUES ('org-1', 'acme', 'Acme Corp'), ('org-2', 'beta', 'Beta LLC');
      INSERT INTO tickets VALUES ('t-1', 'acme', 'org-1', 'Setup SSO'), ('t-2', 'beta', 'org-2', 'Beta Secret');
    `);

    const exportDir = join(dir, 'export-acme');
    const logs: string[] = [];
    const expExit = await runTenantExportCli({
      app: 'helpdesk',
      tenantId: 'acme',
      format: 'dir',
      out: exportDir,
      ownership: {
        orgs: { kind: 'tenant', column: 'tenant_id' },
        tickets: { kind: 'tenant', column: 'tenant_id' },
      },
      source: { sqlite: srcDb },
      write: (l) => logs.push(l),
      fail: (why) => {
        logs.push(why);
        return 1;
      },
    });
    srcDb.close();
    assert.equal(expExit, 0);

    // Verify topological order puts parent `orgs` before child `tickets`
    assert.deepEqual(topologicalTableOrder(['tickets', 'orgs'], [{ fromTable: 'tickets', toTable: 'orgs' }]), ['orgs', 'tickets']);

    // 2. Restore into a fresh target SQLite DB with PRAGMA foreign_keys = ON via CLI `mistri tenant import --dir ... --target ...`
    const targetPath = join(dir, 'target.sqlite');
    const targetInit = new DatabaseSync(targetPath);
    targetInit.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE orgs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
      CREATE TABLE tickets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, org_id TEXT NOT NULL REFERENCES orgs(id), title TEXT NOT NULL);
    `);
    targetInit.close();

    const impLogs: string[] = [];
    const impExit = await runTenantCommand(['import', '--dir', exportDir, '--target', targetPath, '--json'], (l) => impLogs.push(l));
    assert.equal(impExit, 0);
    const impReport = JSON.parse(impLogs.join('\n')) as {
      ok: boolean;
      totalImportedRows: number;
      tableOrder: string[];
      attestationSha256: string;
    };
    assert.equal(impReport.ok, true);
    assert.equal(impReport.totalImportedRows, 2);
    assert.deepEqual(impReport.tableOrder, ['orgs', 'tickets']);
    assert.ok(impReport.attestationSha256.length === 64);

    // 3. Tamper detection: corrupting exported JSONL must fail SHA-256 verification with zero writes
    const loaded = loadTenantArchiveFromPath(exportDir);
    assert.equal(loaded.manifest.tenant, 'acme');
    writeFileSync(join(exportDir, 'tables', 'tickets.jsonl'), '{"id":"t-1","tenant_id":"acme","org_id":"org-1","title":"TAMPERED"}\n');
    const tampered = importTenantArchiveToSqlite({ archivePath: exportDir, targetDbPath: targetPath });
    assert.equal(tampered.ok, false);
    assert.match(tampered.error ?? '', /Archive verification failed/);

    // 4. `mistri shard move-tenant --tenant acme --from shard-a --to shard-b` validates --from and executes real online cutover
    const shardAPath = join(dir, 'shard-a.sqlite');
    const shardBPath = join(dir, 'shard-b.sqlite');
    for (const p of [shardAPath, shardBPath]) {
      const db = new DatabaseSync(p);
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE orgs (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL);
        CREATE TABLE tickets (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, org_id TEXT NOT NULL REFERENCES orgs(id), title TEXT NOT NULL);
      `);
      if (p === shardAPath) {
        db.exec(`
          INSERT INTO orgs VALUES ('org-1', 'acme', 'Acme Corp');
          INSERT INTO tickets VALUES ('t-1', 'acme', 'org-1', 'Setup SSO');
        `);
      }
      db.close();
    }
    const shardA = new SqliteAdapter(shardAPath, 'shard-a');
    const shardB = new SqliteAdapter(shardBPath, 'shard-b');
    const directory = new MemoryShardDirectory({ strategy: 'directory' });
    await directory.registerShard({ shardId: 'shard-a', label: 'A', status: 'active', weight: 100 });
    await directory.registerShard({ shardId: 'shard-b', label: 'B', status: 'active', weight: 100 });
    await directory.placeTenant({ tenantId: 'acme', shardId: 'shard-a', displayName: 'Acme' });
    const shards = new Map([
      ['shard-a', shardA],
      ['shard-b', shardB],
    ]);

    try {
      // Wrong --from must fail cleanly before touching data
      const errLines: string[] = [];
      const wrongFrom = await runShardCommand(
        ['move-tenant', '--tenant', 'acme', '--from', 'shard-b', '--to', 'shard-a', '--json'],
        () => {},
        {
          openDirectory: async () => directory,
          openShard: async (id) => shards.get(id)!,
          closeShard: async () => {},
          writeError: (l) => errLines.push(l),
        },
      );
      assert.equal(wrongFrom, 1);
      assert.match(errLines.join('\n'), /currently placed on "shard-a", not --from "shard-b"/);

      // Matching --from executes online cutover, copies rows with verification, and flips directory placement
      const moveOut: string[] = [];
      const moveErr: string[] = [];
      const okMove = await runShardCommand(
        ['move-tenant', '--tenant', 'acme', '--from', 'shard-a', '--to', 'shard-b', '--json'],
        (l) => moveOut.push(l),
        {
          openDirectory: async () => directory,
          openShard: async (id) => shards.get(id)!,
          closeShard: async () => {},
          writeError: (l) => moveErr.push(l),
        },
      );
      assert.equal(okMove, 0, `move-tenant failed: ${moveErr.join('\n')}`);
      const placement = await directory.getTenant('acme');
      assert.equal(placement?.shardId, 'shard-b');
    } finally {
      await shardA.close();
      await shardB.close();
      await directory.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
