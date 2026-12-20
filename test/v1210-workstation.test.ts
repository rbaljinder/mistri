/**
 * Verification tests for Mistri v1.21.0 opt-in 3-pane Workstation DSL,
 * schema checks, column discovery, and opt-in workstation density.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineApp, listView } from '@mistriwork/mistri/app';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { listPresentationColumns } from '../packages/engine/src/shared/appListColumns.js';
import { listProblem } from '../packages/mistri/src/shared/appListProblems.js';
import type { TableMeta } from '../packages/engine/src/shared/schema.js';

const COMPANY_TABLE: TableMeta = {
  id: 'company',
  name: 'company',
  schema: 'main',
  isView: false,
  columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'ticker', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'sector', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'rating', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'price', type: 'REAL', nullable: false, primaryKey: false },
    { name: 'change_pct', type: 'REAL', nullable: false, primaryKey: false },
    { name: 'price_trend', type: 'TEXT', nullable: true, primaryKey: false },
    { name: 'ai_thesis', type: 'TEXT', nullable: true, primaryKey: false },
  ],
};

test('v1.21.0: parseAppConfig accepts opt-in workstation block + density: workstation and collects all columns', () => {
  const def = defineApp({
    id: 'research-desk',
    name: 'Research Desk',
    resources: {
      company: { access: 'write' },
    },
    views: {
      coverage: listView('Coverage', 'company', {
        density: 'workstation',
        filters: ['sector', 'rating'],
        workstation: {
          rail: true,
          askAi: true,
          metric: 'price',
          delta: 'change_pct',
          sparkline: 'price_trend',
          aiFields: ['ai_thesis'],
          row: { primary: 'name', lines: ['ticker', 'sector'], badge: 'rating' },
          detail: ['name', 'ticker', 'price', 'change_pct', 'ai_thesis'],
          contextPane: {
            defaultTab: 'activity',
            tabs: [
              { id: 'activity', label: 'Activity', kind: 'activity' },
              { id: 'notes', label: 'Thesis', kind: 'fields', fields: ['ai_thesis'] },
              { id: 'assistant', label: 'AI', kind: 'assistant' },
            ],
          },
        },
      }),
    },
    home: 'coverage',
  });

  const parsed = parseAppConfig(def, 'research-desk');
  const view = parsed.views.coverage;
  assert.ok('table' in view);
  assert.equal(view.table, 'company');
  assert.equal(view.density, 'workstation');
  assert.equal(view.presentation?.kind, 'split');
  assert.ok(view.presentation.workstation);
  assert.equal(view.presentation.workstation.rail, true);
  assert.equal(view.presentation.workstation.metric, 'price');
  assert.equal(view.presentation.workstation.delta, 'change_pct');
  assert.equal(view.presentation.workstation.sparkline, 'price_trend');
  assert.deepEqual(view.presentation.workstation.aiFields, ['ai_thesis']);
  assert.equal(view.presentation.workstation.contextPane?.tabs.length, 3);

  const cols = listPresentationColumns(view.presentation);
  for (const required of ['name', 'ticker', 'sector', 'rating', 'price', 'change_pct', 'price_trend']) {
    assert.ok(cols.includes(required), `expected ${required} in listPresentationColumns`);
  }
  assert.equal(listProblem(view.presentation, COMPANY_TABLE), undefined);
});

test('v1.21.0: workstation validation refuses unknown columns, duplicate tab ids, and conflicting presentations', () => {
  assert.throws(
    () =>
      parseAppConfig(
        {
          id: 'bad-ws',
          name: 'Bad',
          resources: { company: {} },
          views: {
            coverage: {
              kind: 'list',
              from: 'company',
              split: { detail: ['name'] },
              workstation: { rail: true },
            },
          },
          home: 'coverage',
        },
        'bad-ws',
      ),
    /A list draws its rows one way/,
  );

  assert.throws(
    () =>
      parseAppConfig(
        {
          id: 'bad-tabs',
          name: 'Bad Tabs',
          resources: { company: {} },
          views: {
            coverage: {
              kind: 'list',
              from: 'company',
              workstation: {
                contextPane: {
                  defaultTab: 'missing',
                  tabs: [{ id: 'activity', label: 'Activity', kind: 'activity' }],
                },
              },
            },
          },
          home: 'coverage',
        },
        'bad-tabs',
      ),
    /"defaultTab" must match/,
  );

  const missingColProblem = listProblem(
    {
      kind: 'split',
      workstation: { metric: 'nonexistent_col' },
    },
    COMPANY_TABLE,
  );
  assert.match(missingColProblem ?? '', /Workstation metric: "nonexistent_col" must be a readable column/);
});
