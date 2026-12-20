/**
 * Verification tests for Mistri v1.22.0 Shell-First App Layouts:
 * ui.shell.layout presets, Inbox triage workspace, Docs collaborative workspace,
 * Compare side-by-side matrix, and Live Deck presentation.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, deck, defineApp, listView } from '@mistriwork/mistri/app';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { listPresentationColumns } from '../packages/engine/src/shared/appListColumns.js';
import { listProblem } from '../packages/mistri/src/shared/appListProblems.js';
import type { TableMeta } from '../packages/engine/src/shared/schema.js';

const SUITE_TABLES: Record<string, TableMeta> = {
  thread: {
    id: 'thread',
    name: 'thread',
    schema: 'main',
    isView: false,
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'subject', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'sender', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'preview', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'unread', type: 'BOOLEAN', nullable: false, primaryKey: false },
      { name: 'sla', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'priority', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'status', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'owner', type: 'TEXT', nullable: true, primaryKey: false },
    ],
  },
  doc: {
    id: 'doc',
    name: 'doc',
    schema: 'main',
    isView: false,
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'parent_id', type: 'INTEGER', nullable: true, primaryKey: false },
      { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'status', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'owner', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'updated_at', type: 'TEXT', nullable: true, primaryKey: false },
    ],
  },
  vendor: {
    id: 'vendor',
    name: 'vendor',
    schema: 'main',
    isView: false,
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'tier', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'badge', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'annual_cost', type: 'REAL', nullable: false, primaryKey: false },
      { name: 'uptime_pct', type: 'REAL', nullable: false, primaryKey: false },
      { name: 'soc2', type: 'TEXT', nullable: true, primaryKey: false },
    ],
  },
  slide: {
    id: 'slide',
    name: 'slide',
    schema: 'main',
    isView: false,
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'heading', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'eyebrow', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'layout', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'notes', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'position', type: 'INTEGER', nullable: false, primaryKey: false },
      { name: 'arr', type: 'REAL', nullable: true, primaryKey: false },
      { name: 'nrr', type: 'REAL', nullable: true, primaryKey: false },
    ],
  },
};

test('v1.22.0: ui.shell.layout accepts all 7 presets and refuses invalid or conflicting placement', async () => {
  for (const layout of ['default', 'rail', 'focus', 'workstation', 'docs', 'inbox', 'storefront'] as const) {
    const def = defineApp({
      id: `app-${layout}`,
      name: 'Layout Test',
      ui: { shell: { layout } },
      resources: { doc: {} },
      views: { docs: listView('Docs', 'doc') },
      home: 'docs',
    });
    const parsed = parseAppConfig(def, `app-${layout}`);
    assert.equal(parsed.ui.shell?.layout, layout);
  }

  const { placementIn } = await import('../packages/mistri/src/shared/appUi.js');
  const storefrontDefault = parseAppConfig(
    defineApp({
      id: 'app-storefront-default',
      name: 'Storefront Default',
      ui: { shell: { layout: 'storefront' }, theme: { preset: 'storefront' } },
      resources: { doc: {} },
      views: { docs: listView('Docs', 'doc') },
      home: 'docs',
    }),
    'app-storefront-default',
  );
  assert.equal(storefrontDefault.ui.shell?.layout, 'storefront');
  assert.equal(storefrontDefault.ui.theme?.preset, 'storefront');
  assert.equal(placementIn(storefrontDefault.ui, undefined).placement, 'top');

  const storefrontSide = parseAppConfig(
    defineApp({
      id: 'app-storefront-side',
      name: 'Storefront Side',
      ui: { shell: { layout: 'storefront', placement: 'side' } },
      resources: { doc: {} },
      views: { docs: listView('Docs', 'doc') },
      home: 'docs',
    }),
    'app-storefront-side',
  );
  assert.equal(placementIn(storefrontSide.ui, undefined).placement, 'side');

  assert.throws(
    () =>
      parseAppConfig(
        {
          id: 'bad-layout',
          name: 'Bad',
          ui: { shell: { layout: 'split-screen' } },
          resources: { doc: {} },
          views: { docs: { kind: 'list', from: 'doc' } },
          home: 'docs',
        },
        'bad-layout',
      ),
    /ui\.shell\.layout must be one of/,
  );

  assert.throws(
    () =>
      parseAppConfig(
        {
          id: 'bad-placement',
          name: 'Bad',
          ui: { shell: { placement: 'top', layout: 'workstation' } },
          resources: { doc: {} },
          views: { docs: { kind: 'list', from: 'doc' } },
          home: 'docs',
        },
        'bad-placement',
      ),
    /cannot be paired with placement "top"/,
  );
});

test('v1.22.0: inbox and docs workspaces parse cleanly, collect columns, and validate against schema', () => {
  const def = defineApp({
    id: 'workspace-suite',
    name: 'Workspace Suite',
    ui: { shell: { layout: 'docs' } },
    resources: {
      thread: { access: 'write' },
      doc: { access: 'write' },
    },
    views: {
      inbox: listView('Inbox', 'thread', {
        inbox: {
          row: { primary: 'subject' },
          sender: 'sender',
          preview: 'preview',
          unread: 'unread',
          sla: 'sla',
          priority: 'priority',
          askAi: true,
          contextFields: ['status', 'owner'],
          detail: ['subject', 'sender', 'preview', 'status'],
        },
      }),
      docs: listView('Docs', 'doc', {
        docs: {
          row: { primary: 'title' },
          parent: 'parent_id',
          body: 'body',
          status: 'status',
          owner: 'owner',
          updatedAt: 'updated_at',
          drawer: ['outline', 'comments', 'assistant'],
        },
      }),
    },
    home: 'docs',
  });

  const parsed = parseAppConfig(def, 'workspace-suite');
  const inboxView = parsed.views.inbox;
  assert.ok('table' in inboxView && inboxView.presentation?.kind === 'split' && inboxView.presentation.inbox);
  const inboxCols = listPresentationColumns(inboxView.presentation);
  for (const col of ['subject', 'sender', 'preview', 'unread', 'sla', 'priority']) {
    assert.ok(inboxCols.includes(col), `expected ${col} in inbox columns`);
  }
  assert.equal(listProblem(inboxView.presentation, SUITE_TABLES.thread), undefined);

  const docsView = parsed.views.docs;
  assert.ok('table' in docsView && docsView.presentation?.kind === 'split' && docsView.presentation.docs);
  const docsCols = listPresentationColumns(docsView.presentation);
  for (const col of ['title', 'parent_id', 'body', 'status', 'owner', 'updated_at']) {
    assert.ok(docsCols.includes(col), `expected ${col} in docs columns`);
  }
  assert.equal(listProblem(docsView.presentation, SUITE_TABLES.doc), undefined);

  assert.match(listProblem({ kind: 'split', docs: { body: 'missing_col' } }, SUITE_TABLES.doc) ?? '', /missing_col/);
  assert.match(listProblem({ kind: 'split', inbox: { sla: 'missing_sla' } }, SUITE_TABLES.thread) ?? '', /missing_sla/);
});

test('v1.22.0: compare() and deck() presentations parse cleanly, collect columns, and refuse invalid configs', () => {
  const def = defineApp({
    id: 'decision-suite',
    name: 'Decision Suite',
    resources: {
      vendor: {},
      slide: {},
    },
    views: {
      vendors: listView('Compare Vendors', 'vendor', {
        presentation: compare(
          [
            {
              label: 'Economics',
              fields: [
                { field: 'annual_cost', best: 'min' },
                { field: 'uptime_pct', best: 'max' },
              ],
            },
            { label: 'Compliance', fields: ['soc2'] },
          ],
          { primary: 'name', subtitle: 'tier', badge: 'badge', maxPinned: 4, highlightDifferences: true, aiSummary: true },
        ),
      }),
      'board-deck': listView('Board Deck', 'slide', {
        presentation: deck('heading', {
          subtitle: 'eyebrow',
          body: 'body',
          layout: 'layout',
          notes: 'notes',
          order: 'position',
          metrics: ['arr', 'nrr'],
          present: true,
        }),
      }),
    },
    home: 'vendors',
  });

  const parsed = parseAppConfig(def, 'decision-suite');
  const compareView = parsed.views.vendors;
  assert.ok('table' in compareView && compareView.presentation?.kind === 'compare');
  const compareCols = listPresentationColumns(compareView.presentation);
  for (const col of ['name', 'tier', 'badge', 'annual_cost', 'uptime_pct', 'soc2']) {
    assert.ok(compareCols.includes(col), `expected ${col} in compare columns`);
  }
  assert.equal(listProblem(compareView.presentation, SUITE_TABLES.vendor), undefined);

  const deckView = parsed.views['board-deck'];
  assert.ok('table' in deckView && deckView.presentation?.kind === 'deck');
  const deckCols = listPresentationColumns(deckView.presentation);
  for (const col of ['heading', 'eyebrow', 'body', 'layout', 'notes', 'position', 'arr', 'nrr']) {
    assert.ok(deckCols.includes(col), `expected ${col} in deck columns`);
  }
  assert.equal(listProblem(deckView.presentation, SUITE_TABLES.slide), undefined);

  assert.throws(
    () =>
      parseAppConfig(
        {
          id: 'bad-compare',
          name: 'Bad Compare',
          resources: { vendor: {} },
          views: {
            vendors: {
              kind: 'list',
              from: 'vendor',
              presentation: { kind: 'compare', maxPinned: 12, groups: [{ label: 'All', fields: ['name'] }] },
            },
          },
          home: 'vendors',
        },
        'bad-compare',
      ),
    /"maxPinned" must be an integer from 2 to 8/,
  );

  assert.match(listProblem({ kind: 'deck', title: 'heading', notes: 'missing_notes' }, SUITE_TABLES.slide) ?? '', /missing_notes/);
});
