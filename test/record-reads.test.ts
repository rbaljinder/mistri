/**
 * What a record page reads when it opens (shared/recordReads.ts): the one rule
 * the server composes a page by and the sections build their requests by.
 * A closed tab reads nothing until it is opened; the record's row is read
 * once for every section that reads it; each other read is built as its
 * section builds it.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseSchema, TableMeta } from '../packages/engine/src/shared/schema.js';
import { HISTORY_TAB } from '../packages/engine/src/shared/pageModel.js';
import {
  definedThrough,
  drawnSections,
  fieldsColumns,
  headerColumns,
  listView,
  recordPageReads,
  relatedCountQuestion,
  relatedCountsBody,
  RELATED_COUNT_LIMIT,
  type ReadPlan,
  type ReadSection,
} from '../packages/engine/src/shared/recordReads.js';

const column = (name: string, extra: Record<string, unknown> = {}) => ({ name, type: 'TEXT', nullable: true, primaryKey: false, ...extra });
const account: TableMeta = {
  id: 'account',
  name: 'account',
  schema: '',
  isView: false,
  columns: [column('id', { type: 'INTEGER', primaryKey: true, nullable: false }), column('name'), column('status'), column('tier')],
};
const deal: TableMeta = {
  id: 'deal',
  name: 'deal',
  schema: '',
  isView: false,
  columns: [
    column('id', { type: 'INTEGER', primaryKey: true, nullable: false }),
    column('title'),
    column('account_id', { references: { table: 'account', column: 'id' } }),
  ],
};
const note: TableMeta = {
  id: 'note',
  name: 'note',
  schema: '',
  isView: false,
  columns: [
    column('id', { type: 'INTEGER', primaryKey: true, nullable: false }),
    column('body'),
    column('account_id', { references: { table: 'account', column: 'id' } }),
  ],
};
const schema: DatabaseSchema = {
  label: 'fixture',
  dialect: 'sqlite',
  readAt: '',
  tables: [account, deal, note],
  foreignKeys: [
    { name: 'deal.account_id', from: { table: 'deal', columns: ['account_id'] }, to: { table: 'account', columns: ['id'] } },
    { name: 'note.account_id', from: { table: 'note', columns: ['account_id'] }, to: { table: 'account', columns: ['id'] } },
  ],
} as unknown as DatabaseSchema;
const names = { schema, app: true, recordLabel: () => undefined };
const view = (base: string, columns: string[]) => ({
  id: `page:account:${base}`,
  name: base,
  base,
  columns: columns.map((path) => ({ path })),
  filter: { groups: [[{ path: 'account_id', op: '=' as const, value: 1 }]] },
  limit: 50,
});

test('headline checked links fetch their source bindings without adding displayed facts', () => {
  const section: ReadSection = {
    kind: 'fields',
    presentation: 'headline',
    paths: ['name'],
    actions: [
      {
        to: {
          app: 'target',
          kind: 'record',
          resource: 'account',
          key: { id: { column: 'tier' } },
          tenant: { kind: 'tenant', id: { column: 'status' } },
        },
      },
    ],
  };
  const { fetched } = fieldsColumns(names, account, section);
  assert.ok(fetched.includes('tier'));
  assert.ok(fetched.includes('status'));
  assert.deepEqual(section.paths, ['name']);
});

test('a row-defined column read through a reference is still its fields, and its per is read beside it', () => {
  /* A fulfillment task showing its request's answers got the JSON, keys and
     all: only the record's own page knew the column was row-defined. */
  const defined = (id: string) => (id === 'account' ? { status: { from: 'attribute', per: 'tier' } } : undefined);
  const through = definedThrough(schema, 'deal', 'account_id.status', defined);
  assert.equal(through?.table.id, 'account');
  assert.equal(through?.column, 'status');
  assert.equal(through?.prefix, 'account_id');
  assert.equal(definedThrough(schema, 'deal', 'account_id.name', defined), undefined);
  assert.equal(definedThrough(schema, 'account', 'status', defined)?.prefix, '');
  const read = { ...names, defined };
  assert.ok(fieldsColumns(read, deal, { kind: 'fields', paths: ['account_id.status'] }).fetched.includes('account_id.tier'));
  assert.ok(fieldsColumns(read, account, { kind: 'fields', paths: ['status'] }).fetched.includes('tier'));
});

test("a strip of named tabs draws the one asked for and every panel holding the record's fields; the rest reads nothing", () => {
  const sections: ReadSection[] = [
    { kind: 'fields', presentation: 'header', paths: ['status'] },
    { kind: 'fields', paths: ['name'], tab: 'Overview' },
    { kind: 'list', from: 'deal', tab: 'Deals' },
    { kind: 'list', from: 'note', tab: 'Notes' },
    { kind: 'metric', from: 'deal', hidden: true },
  ];
  assert.deepEqual([...drawnSections(schema, { sections }, undefined, true)].sort(), [0, 1]);
  assert.deepEqual([...drawnSections(schema, { sections }, 'tab:Notes', true)].sort(), [0, 1, 3]);
});

test('a run of lists made into tabs draws the one the address names, or the first', () => {
  const sections: ReadSection[] = [
    { kind: 'fields', paths: ['name'] },
    { kind: 'list', from: 'deal' },
    { kind: 'list', from: 'note' },
  ];
  // An App's page makes a strip only where it says so.
  assert.deepEqual([...drawnSections(schema, { sections }, undefined, true)].sort(), [0, 1, 2]);
  assert.deepEqual([...drawnSections(schema, { sections, listTabs: true }, undefined, true)].sort(), [0, 1]);
  assert.deepEqual([...drawnSections(schema, { sections, listTabs: true }, 'note', true)].sort(), [0, 2]);
  // A list that hides or collapses when empty is a tab like the others: inside a strip an empty list is neither.
  sections.push({ kind: 'list', from: 'account', emptyMode: 'hide' });
  assert.deepEqual([...drawnSections(schema, { sections, listTabs: true }, undefined, true)].sort(), [0, 1]);
  assert.deepEqual([...drawnSections(schema, { sections, listTabs: true }, 'account', true)].sort(), [0, 3]);
});

test("an inferred page's strip counts every tab in one read, and its history is a tab read only when opened", () => {
  const sections: ReadSection[] = [
    { kind: 'fields', presentation: 'header', paths: ['tier'] },
    { kind: 'fields', presentation: 'properties', paths: ['name'] },
    { kind: 'list', from: 'deal', path: 'account_id' },
    { kind: 'list', from: 'note', path: 'account_id', filter: 'body != ""' },
    { kind: 'history' },
  ];
  const page = { id: 'suggested:account', sections, listTabs: true };
  const plans: ReadPlan[] = [
    { index: 0 },
    { index: 1 },
    { index: 2, view: view('deal', ['title']) },
    { index: 3, view: view('note', ['body']) },
    { index: 4 },
  ];
  const opened = (tab?: string) => recordPageReads(names, page, account, plans, { id: 1 }, { rows: 10, history: true, tab }).reads;
  const counts = { items: ['deal account_id = 1', 'note account_id = 1 and body != ""'], countLimit: RELATED_COUNT_LIMIT };
  assert.deepEqual(relatedCountsBody(schema, sections, account, { id: 1 }), counts);
  assert.deepEqual(
    opened().map((read) => read.path),
    ['/api/view/run', '/api/counts'],
    'the first tab, and every count; the closed history reads nothing',
  );
  assert.deepEqual(opened().at(-1)?.body, counts, 'the very body the strip asks, so the compose answers it');
  assert.deepEqual(
    opened(HISTORY_TAB).map((read) => read.path),
    ['/api/record-history', '/api/counts'],
  );
  // A declared page's history is a section of its own, and its strip counts its tabs as an inferred page's does:
  // the very body the strip asks (PageSections.tsx). A list it stands alone asks for its own.
  const declared = recordPageReads(names, { ...page, id: 'account' }, account, plans, { id: 1 }, { rows: 10, history: true }).reads;
  assert.deepEqual(
    declared.map((read) => read.path),
    ['/api/view/run', '/api/record-history', '/api/counts'],
  );
  assert.deepEqual(declared.at(-1)?.body, counts);
  const stacked = recordPageReads(
    names,
    { ...page, id: 'account', listTabs: false },
    account,
    plans,
    { id: 1 },
    { rows: 10, history: false },
  ).reads;
  assert.deepEqual(
    stacked.filter((read) => read.path === '/api/counts').map((read) => read.body),
    counts.items.map((item) => ({ items: [item], countLimit: RELATED_COUNT_LIMIT })),
  );
  // A list that is not one hop back to this record has no question to ask.
  assert.equal(relatedCountQuestion(schema, { kind: 'list', from: 'deal' }, account, { id: 1 }), undefined);
  assert.equal(relatedCountQuestion(schema, { kind: 'list', from: 'deal', path: 'account_id' }, deal, { id: 1 }), undefined);
});

test("the record's row is read once for every section that reads it, and each other read as its section builds it", () => {
  const sections: ReadSection[] = [
    { kind: 'fields', presentation: 'header', status: 'status', paths: ['tier'] },
    { kind: 'fields', paths: ['name'] },
    { kind: 'metric', from: 'deal' },
    { kind: 'list', from: 'deal', when: 'status = active' },
    { kind: 'list', from: 'note', limit: 5 },
    { kind: 'history', limit: 8 },
  ];
  const plans: ReadPlan[] = [
    { index: 0 },
    { index: 1 },
    { index: 2, counts: true, view: view('deal', ['id']) },
    {
      index: 3,
      view: view('deal', ['title']),
      totals: { base: 'deal', by: [], measures: [{ fn: 'sum', path: 'amount', alias: 'total_0' }], limit: 1 },
    },
    { index: 4, view: view('note', ['body']) },
    { index: 5 },
  ];
  const { row, parts, reads } = recordPageReads(names, { id: 'account', sections }, account, plans, { id: 1 }, { rows: 10, history: true });
  assert.deepEqual(row.sort(), ['id', 'name', 'status', 'tier']);
  assert.deepEqual(
    parts.map((part) => part.part),
    ['root', 'header', 'fields'],
  );
  const said = reads.map((read) => [
    read.path,
    read.body.view ? (read.body.view as { base: string; limit?: number }).base : (read.body.q ?? read.body.table ?? 'def'),
  ]);
  assert.deepEqual(said, [
    ['/api/breakdown', 'def'],
    ['/api/run', 'account id = 1 and status = active'],
    ['/api/view/run', 'deal'],
    // The footer's sums: one row measured over every related row.
    ['/api/breakdown', 'def'],
    ['/api/view/run', 'note'],
    ['/api/record-history', 'account'],
  ]);
  // A list reads a page at the reader's size, unless it names its own; the names and keys a row needs come with it.
  const lists = reads
    .filter((read) => read.path === '/api/view/run')
    .map((read) => read.body.view as { limit: number; columns: Array<{ path: string }> });
  assert.equal(lists[0].limit, 10);
  assert.equal(lists[1].limit, 50);
  assert.ok(
    lists[0].columns.some((item) => item.path === 'id'),
    'a row carries its key',
  );
  // A reader who may not ask for history (a signed-out visitor) is not asked for it.
  assert.ok(
    !recordPageReads(names, { id: 'account', sections }, account, plans, { id: 1 }, { rows: 10, history: false }).reads.some(
      (read) => read.path === '/api/record-history',
    ),
  );
});

test("a strip's closed tabs are read for what the strip decides: a hiding list's first page, and any list's condition", () => {
  // Open on the first tab: the strip decides which tabs it has (kit ListTabs), before a closed one is opened.
  const sections: ReadSection[] = [
    { kind: 'list', from: 'deal' },
    { kind: 'list', from: 'note', title: 'Hiding', emptyMode: 'hide' },
    { kind: 'list', from: 'note', title: 'Shown', emptyMode: 'show' },
    { kind: 'list', from: 'deal', title: 'Gated', emptyMode: 'hide', when: 'status = active' },
    { kind: 'list', from: 'deal', title: 'Gated shown', when: 'tier = gold' },
    { kind: 'list', from: 'note', title: 'Cut', emptyMode: 'hide', hidden: true },
  ];
  const plans: ReadPlan[] = sections.map((_, index) => ({
    index,
    view: view(index === 1 || index === 2 || index === 5 ? 'note' : 'deal', ['id']),
  }));
  plans[3] = { index: 3, view: view('deal', ['id']) };
  const asked = (page: { sections: readonly ReadSection[]; listTabs?: boolean }, planned: readonly ReadPlan[]) =>
    recordPageReads(names, { id: 'account', ...page }, account, planned, { id: 1 }, { rows: 10, history: false }).reads.map((read) => [
      read.path,
      read.kind,
      read.body.view ? (read.body.view as { base: string }).base : (read.body.q ?? 'def'),
    ]);
  assert.deepEqual(asked({ sections, listTabs: true }, plans), [
    // The open tab, as it is drawn.
    ['/api/view/run', 'related', 'deal'],
    // A hiding tab: its first page, which is the very read the list asks when it is opened.
    ['/api/view/run', 'related', 'note'],
    // A list behind a condition: the condition, then (hiding) its rows. The planner cannot know the answer, as for a
    // drawn list; the route reads under the reader's grants and the client drops what it does not use.
    ['/api/run', undefined, 'account id = 1 and status = active'],
    ['/api/view/run', 'related', 'deal'],
    ['/api/run', undefined, 'account id = 1 and tier = gold'],
  ]);
  // The tab shown while empty asks nothing; a section the page hides is no tab at all; a list that is no strip asks as it did.
  const alone = asked({ sections: sections.slice(0, 2) }, plans.slice(0, 2));
  assert.deepEqual(alone, [
    ['/api/view/run', 'related', 'deal'],
    ['/api/view/run', 'related', 'note'],
  ]);
  // A hiding list the planner could not plan (an error, or empty by the reader's grant) is not asked.
  const unplanned = plans.map((plan) => (plan.index === 1 ? { index: 1, error: 'refused' } : plan));
  assert.ok(
    !asked({ sections, listTabs: true }, unplanned).some(([path, , base], i) => path === '/api/view/run' && base === 'note' && i === 1),
  );
});

/* A timeline's author that is a reference is said by name, read through the reference (kit PageTimeline.tsx): the
   page's planned read is that very read, so its answer is taken and nothing is asked again once the page has drawn. A
   stream's far side is asked beside its rows, as the section asks it. */
test("a timeline's reads are the section's own: the author's name beside its rows, and its far side", () => {
  const owner = {
    ...note,
    id: 'person',
    name: 'person',
    columns: [column('id', { type: 'INTEGER', primaryKey: true, nullable: false }), column('name')],
  };
  const activity: TableMeta = {
    ...note,
    id: 'activity',
    name: 'activity',
    columns: [...note.columns, column('author_id', { references: { table: 'person', column: 'id' } }), column('at')],
  };
  const withPeople = { ...schema, tables: [...schema.tables, owner, activity] } as DatabaseSchema;
  const rows = view('activity', ['body', 'at']);
  const side = view('activity', ['account_id']);
  const plans: ReadPlan[] = [
    {
      index: 0,
      streams: [
        { from: 'activity', by: 'author_id', view: rows, key: ['account_id'], side: { view: side } },
        { from: 'activity', by: 'body', view: rows },
        { from: 'activity', empty: true, view: rows },
      ],
    },
  ];
  const { reads } = recordPageReads(
    { ...names, schema: withPeople },
    { id: 'account', sections: [{ kind: 'timeline' } as ReadSection] },
    account,
    plans,
    { id: 1 },
    { rows: 10, history: false },
  );
  const views = reads.map((read) => read.body.view as { columns: Array<{ path: string }> });
  assert.deepEqual(
    views.map((asked) => asked.columns.map((item) => item.path)),
    [['body', 'at', 'author_id.name'], ['account_id'], ['body', 'at']],
  );
  assert.deepEqual(
    reads.map((read) => read.body.count),
    [undefined, 'none', undefined],
  );
  assert.ok(reads.every((read) => read.path === '/api/view/run' && read.body.offset === 0));
});

test("a shown column's display `subtitle` is read with the record, through a reference too", () => {
  const display = (table: string, name: string) => (table === 'account' && name === 'name' ? { subtitle: 'tier' } : undefined);
  const read = { ...names, display };
  assert.ok(fieldsColumns(read, account, { kind: 'fields', paths: ['name'] }).fetched.includes('tier'));
  assert.ok(fieldsColumns(read, deal, { kind: 'fields', paths: ['account_id.name'] }).fetched.includes('account_id.tier'));
  assert.ok(!fieldsColumns(names, account, { kind: 'fields', paths: ['name'] }).fetched.includes('tier'));
});

test("a header's facts and a related list's cards read their columns' second lines with the row", () => {
  const display = (table: string, name: string) =>
    table === 'account' && name === 'name'
      ? { subtitle: 'tier' }
      : table === 'deal' && name === 'title'
        ? { subtitle: 'account_id' }
        : undefined;
  const read = { ...names, display };
  assert.ok(headerColumns(read, account, { kind: 'fields', presentation: 'header', paths: ['name'] }).fetched.includes('tier'));
  assert.ok(!headerColumns(names, account, { kind: 'fields', presentation: 'header', paths: ['name'] }).fetched.includes('tier'));
  const plan = {
    view: { id: 'p', name: 'deal', base: 'deal', columns: [{ path: 'id' }, { path: 'title' }], limit: 10 },
  } as unknown as ReadPlan;
  const columns = (presentation: unknown) =>
    (listView(read, { kind: 'list', from: 'deal', presentation }, plan, 10).view as { columns: Array<{ path: string }> }).columns.map(
      (c) => c.path,
    );
  assert.ok(columns({ kind: 'cards', primary: 'title' }).includes('account_id'));
  // A grid's cells read theirs through the list's own question; a badge has one line, so it reads none.
  assert.ok(!columns(undefined).includes('account_id'));
  assert.ok(!columns({ kind: 'cards', primary: 'id', badge: 'title' }).includes('account_id'));
});
