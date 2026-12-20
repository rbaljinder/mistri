/**
 * End-to-end verification suite for Mistri v1.20.4:
 * - Granular `@mistriwork/mistri/views/*` subpaths (e.g., `/views/kanban`, `/views/data-table`)
 * - Modular `@mistriwork/ui/styles/surfaces/*.css` exports published for Shadow DOM hosts
 * - 10,000-row SheetGrid bulk-edit / drag-fill / range-summary hot-path latency budget
 * - Live `/api/live/presence` `activeField` and `surface` HTTP -> registry forwarding
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { published } from '../scripts/pack-manifest.mjs';
import {
  computeDragFill,
  planGridBatchEdits,
  summarizeGridSelection,
  type GridColumnSpec,
  type GridRowRecord,
} from '../packages/kit/src/shared/gridBulkEdit.js';
import { createLivePresenceRegistry } from '../packages/mistri/src/server/live/livePresence.js';
import { runPolicyVerifyCommand } from '../packages/mistri/src/server/cli/policyVerifyCommand.js';
import { formatAgentDagSseEvent, runMultiAgentDag, validateAndLayerDag } from '../packages/mistri/src/server/agents.js';

test('Relax bundle optimization: granular @mistriwork/mistri/views/* subpaths & modular @mistriwork/ui CSS layers', () => {
  const mistriPkg = JSON.parse(readFileSync(join(process.cwd(), 'packages/mistri/package.json'), 'utf8')) as {
    exports: Record<string, unknown>;
  };
  const shippedMistri = published(mistriPkg).exports as Record<string, { default?: string; types?: string }>;
  for (const slug of [
    'kanban',
    'data-table',
    'calendar',
    'gantt',
    'tree',
    'card-grid',
    'split',
    'review-queue',
    'activity-timeline',
    'ai-assistant',
    'csv-import',
  ]) {
    const entry = shippedMistri[`./views/${slug}`];
    assert.ok(entry, `published @mistriwork/mistri must export ./views/${slug}`);
    assert.equal(entry.default, `./dist/ui/views/${slug}.js`);
    assert.equal(entry.types, `./schema/views/${slug}.d.ts`);
  }

  const uiPkg = JSON.parse(readFileSync(join(process.cwd(), 'packages/ui/package.json'), 'utf8')) as {
    exports: Record<string, unknown>;
  };
  const shippedUi = published(uiPkg).exports as Record<string, string>;
  for (const layer of [
    './styles/surfaces/base.css',
    './styles/surfaces/primitives.css',
    './styles/surfaces/views.css',
    './styles/surfaces/charts.css',
    './styles/surfaces/views-tables.css',
    './styles/surfaces/views-schedule.css',
  ]) {
    assert.equal(shippedUi[layer], `./dist/${layer.slice(2)}`, `published @mistriwork/ui must expose ${layer}`);
  }
});

test('SheetGrid 10,000-row selection summary, drag-fill, and 50-row batch paste stay within strict millisecond budgets', () => {
  const columns: GridColumnSpec[] = [
    { name: 'id', writable: false },
    { name: 'title', writable: true, required: true },
    { name: 'amount', writable: true, type: 'integer' },
    { name: 'stage', writable: true, allowed: ['Qualified', 'Proposal', 'Won'] },
  ];
  const rows: GridRowRecord[] = Array.from({ length: 10_000 }, (_, i) => ({
    id: `deal-${i}`,
    etag: `"v${i}"`,
    values: { id: `deal-${i}`, title: `Deal ${i}`, amount: (i + 1) * 100, stage: 'Qualified' },
  }));

  const t0 = performance.now();
  const stats = summarizeGridSelection(rows, columns, { anchor: { row: 0, col: 2 }, focus: { row: 9999, col: 2 } });
  const summaryMs = performance.now() - t0;
  assert.equal(stats.cellCount, 10_000);
  assert.equal(stats.numericCount, 10_000);
  assert.equal(stats.sum, 5_000_500_000);
  assert.ok(summaryMs < 50, `10,000-cell summary took ${summaryMs.toFixed(2)}ms (budget <50ms)`);

  const t1 = performance.now();
  const filled = computeDragFill(
    [
      ['100', 'Proposal'],
      ['200', 'Proposal'],
    ],
    50,
    2,
  );
  const plan = planGridBatchEdits({
    resource: 'deals',
    rows,
    columns,
    anchor: { row: 500, col: 2 },
    matrix: filled,
  });
  const pasteMs = performance.now() - t1;
  assert.equal(plan.ok, true);
  assert.equal(plan.operations.length, 50);
  assert.equal(plan.operations[0]!.ifMatch, '"v500"');
  assert.equal(plan.operations[49]!.input.amount, 5000);
  assert.ok(pasteMs < 25, `50-row drag-fill + batch plan took ${pasteMs.toFixed(2)}ms (budget <25ms)`);
});

test('LivePresenceRegistry tracks activeField & surface across heartbeats and clears lock on mode switch', () => {
  const registry = createLivePresenceRegistry({ ttlMs: 30_000 });
  try {
    registry.heartbeat({
      appId: 'crm',
      scopeKey: 'tenant:acme',
      table: 'deals',
      recordKey: 'd2',
      accountId: 'alice',
      tabId: 'tab-1',
      displayName: 'Alice Ng',
      mode: 'editing',
      activeField: 'stage',
      surface: 'board',
    });
    const viewers = registry.viewersFor({ appId: 'crm', scopeKey: 'tenant:acme', table: 'deals', recordKey: 'd2' });
    assert.equal(viewers.length, 1);
    assert.equal(viewers[0]!.surface, 'board');
    assert.equal(viewers[0]!.activeField, 'stage');
    const locks = registry.fieldLocksFor({ appId: 'crm', scopeKey: 'tenant:acme', table: 'deals', recordKey: 'd2' });
    assert.equal(locks.length, 1);
    assert.equal(locks[0]!.field, 'stage');

    registry.heartbeat({
      appId: 'crm',
      scopeKey: 'tenant:acme',
      table: 'deals',
      recordKey: 'd2',
      accountId: 'alice',
      tabId: 'tab-1',
      displayName: 'Alice Ng',
      mode: 'viewing',
      surface: 'record',
    });
    assert.equal(registry.fieldLocksFor({ appId: 'crm', scopeKey: 'tenant:acme', table: 'deals', recordKey: 'd2' }).length, 0);
  } finally {
    registry.close();
  }
});

test('mistri policy verify introspects real --db schema for explicit role field write grants and catches unknown columns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-policy-verify-db-'));
  try {
    const dbPath = join(dir, 'app.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE ticket (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        internal_notes TEXT
      );
      CREATE TABLE _extra_internal (id TEXT PRIMARY KEY);
    `);
    db.close();

    const appJson = {
      id: 'desk',
      name: 'Desk',
      sources: {
        main: { connection: 'main' },
      },
      auth: {
        rows: 'tenant',
        roles: {
          viewer: { read: ['ticket'] },
          agent: {
            read: ['ticket'],
            write: ['ticket'],
            fields: {
              ticket: { write: ['title', 'status'] },
            },
          },
        },
      },
      resources: {
        ticket: {
          owner: 'tenant',
          access: 'write',
          hidden: ['internal_notes'],
        },
      },
      views: {
        tickets: { kind: 'list', from: 'ticket', label: 'Tickets' },
      },
      home: 'tickets',
    };
    writeFileSync(join(dir, 'app.json'), JSON.stringify(appJson, null, 2));

    const out: string[] = [];
    const errs: string[] = [];
    const code = await runPolicyVerifyCommand(['--app', '.', '--db', 'app.sqlite', '--fail-on-warn', '--json'], {
      cwd: dir,
      write: (line) => out.push(line),
      err: (line) => errs.push(line),
    });
    assert.equal(code, 0, `expected exit 0 with real --db introspection, stderr: ${errs.join('\n')}`);
    const report = JSON.parse(out.join('\n')) as { ok: boolean; failed: number; warnings: number; totalProbes: number };
    assert.equal(report.ok, true);
    assert.equal(report.failed, 0);
    assert.equal(report.warnings, 0);
    assert.ok(report.totalProbes > 0);

    // Offline fallback (no --db) also includes declared roles.<role>.fields.<table>.write columns
    const offlineOut: string[] = [];
    const offlineCode = await runPolicyVerifyCommand(['--app', dir, '--json'], {
      write: (line) => offlineOut.push(line),
      err: () => {},
    });
    assert.equal(offlineCode, 0);
    assert.equal((JSON.parse(offlineOut.join('\n')) as { ok: boolean }).ok, true);

    // Real --db catches a typo in roles.<role>.fields.<table>.write that does not exist in SQLite
    const badApp = {
      ...appJson,
      auth: {
        ...appJson.auth,
        roles: {
          ...appJson.auth.roles,
          agent: {
            read: ['ticket'],
            write: ['ticket'],
            fields: {
              ticket: { write: ['nonexistent_col'] },
            },
          },
        },
      },
    };
    writeFileSync(join(dir, 'app.json'), JSON.stringify(badApp, null, 2));
    const badErrs: string[] = [];
    const badCode = await runPolicyVerifyCommand(['--app', dir, '--db', dbPath, '--json'], {
      write: () => {},
      err: (line) => badErrs.push(line),
    });
    assert.equal(badCode, 1, 'real --db introspection must fail when role write field is missing from schema');
    assert.match(badErrs.join('\n'), /nonexistent_col/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('@mistriwork/mistri/agents re-exports runMultiAgentDag, validateAndLayerDag, and formatAgentDagSseEvent', async () => {
  const nodes = [
    {
      id: 'research',
      title: 'Research schema',
      mode: 'readonly' as const,
      run: async () => ({ summary: 'Found 2 tables', output: { tables: 2 }, tokensIn: 100, tokensOut: 40 }),
    },
    {
      id: 'write',
      title: 'Apply migration',
      mode: 'writer' as const,
      dependsOn: ['research'],
      run: async ({ upstream }: { upstream: Readonly<Record<string, unknown>> }) => ({
        summary: `Migrated ${(upstream.research as { tables: number }).tables} tables`,
        output: { applied: true },
        tokensIn: 80,
        tokensOut: 20,
      }),
    },
  ];
  const layers = validateAndLayerDag(nodes);
  assert.equal(layers.length, 2);

  const frames: string[] = [];
  const result = await runMultiAgentDag({
    runId: 'dag-agents-export',
    nodes,
    onEvent: (ev) => frames.push(formatAgentDagSseEvent(ev)),
  });
  assert.equal(result.ok, true);
  assert.equal(result.totalTokensIn, 180);
  assert.ok(frames.some((f) => f.startsWith('event: dag.complete\n')));
});
