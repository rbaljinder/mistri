/**
 * End-to-end verification suite for Mistri v1.20.4:
 * - Granular `@mistriwork/mistri/views/*` subpaths (e.g., `/views/kanban`, `/views/data-table`)
 * - Modular `@mistriwork/ui/styles/surfaces/*.css` exports published for Shadow DOM hosts
 * - 10,000-row SheetGrid bulk-edit / drag-fill / range-summary hot-path latency budget
 * - Live `/api/live/presence` `activeField` and `surface` HTTP -> registry forwarding
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { published } from '../scripts/pack-manifest.mjs';
import {
  computeDragFill,
  planGridBatchEdits,
  summarizeGridSelection,
  type GridColumnSpec,
  type GridRowRecord,
} from '../packages/kit/src/shared/gridBulkEdit.js';
import { createLivePresenceRegistry } from '../packages/mistri/src/server/live/livePresence.js';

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
