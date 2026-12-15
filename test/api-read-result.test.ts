import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { createApiReadView } from '../packages/mistri/src/server/api/apiReadView.js';
import { sealArraySnapshotResult } from '../packages/engine/src/adapters/postgresReadSnapshot.js';
import { materializeApiReadResult, serializeApiReadResult } from '../packages/mistri/src/server/api/apiReadResult.js';

const schema: DatabaseSchema = {
  label: 'Local',
  dialect: 'sqlite',
  readAt: '',
  foreignKeys: [],
  tables: [
    {
      id: 'person',
      name: 'person',
      schema: '',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'rank', type: 'INTEGER', primaryKey: false, nullable: false },
        { name: 'name', type: 'TEXT', primaryKey: false, nullable: false },
      ],
    },
  ],
};
const app = parseAppConfig(
  {
    id: 'people',
    name: 'People',
    resources: { person: {} },
    auth: { roles: { reader: { read: true } } },
    home: 'people',
    views: { people: { kind: 'list', from: 'person' } },
    api: {
      version: 1,
      roles: ['reader'],
      integers: 'decimal-string',
      requestsPerMinute: 600,
      resources: { person: { fields: ['id', 'rank', 'name'], sorts: ['rank'] } },
    },
  },
  'test',
);
const plan = (query = '', item = false) =>
  createApiReadView(
    app,
    schema,
    { operationId: item ? 'item:person' : 'list:person', query, ...(item ? { key: '1' } : {}) },
    { integers: 'decimal-string' },
    new Date('2026-09-13T00:00:00Z'),
  );
const row = { id: '9007199254740993', rank: 3, name: '雪' };
const result = (rows: unknown[]) => ({ columns: ['id', 'rank', 'name'], rows, sql: 'secret SQL', ms: 99, joins: ['secret'], resolved: [] });

test('read result retains typed continuation without leaking fetched-only fields or diagnostics', () => {
  const checked = plan('fields=name&sort=rank&limit=1');
  const raw = result([row, { ...row, id: '9007199254740994' }]);
  Object.defineProperty(raw, 'sql', {
    get() {
      throw new Error('must not inspect SQL');
    },
  });
  const value = materializeApiReadResult(checked, raw);
  assert.equal(value.stage, 'list-read-result');
  if (value.stage !== 'list-read-result') return assert.fail();
  assert.deepEqual(
    value.items.map((item) => ({ ...item })),
    [{ id: '9007199254740993', name: '雪' }],
  );
  assert.equal(value.more, true);
  assert.deepEqual({ ...value.boundary }, { rank: '3', id: '9007199254740993' });
  assert.equal(Object.hasOwn(value, 'next'), false);
  for (const key of ['sql', 'ms', 'joins', 'resolved']) assert.equal(Object.hasOwn(value, key), false);
  const last = materializeApiReadResult(checked, result([row]));
  assert.equal(last.stage === 'list-read-result' && last.more, false);
  assert.equal(Object.hasOwn(last, 'boundary'), false);
});

test('count is explicitly bounded and requires the requested count contract', () => {
  const checked = plan('limit=1&count=true');
  for (const [input, value, capped] of [
    [0, 0, false],
    [10000, 10000, false],
    [10001, 10000, true],
  ] as const) {
    const output = materializeApiReadResult(checked, result([]), input);
    assert.equal(output.stage, 'list-read-result');
    if (output.stage === 'list-read-result') assert.deepEqual(output.count, { value, exact: true, capped });
  }
  for (const count of [undefined, -1, 10002, 0.5, Infinity]) assert.throws(() => materializeApiReadResult(checked, result([]), count));
  assert.throws(() => materializeApiReadResult(plan(), result([]), 1));
  assert.throws(() => materializeApiReadResult(checked, result([row, row]), 1));
});

test('item zero/one/two rows have distinct absence/success/uniqueness behavior', () => {
  const checked = plan('', true);
  assert.deepEqual(materializeApiReadResult(checked, result([])), {
    stage: 'item-read-result',
    authorization: 'pending',
    status: 'not-found',
  });
  const output = materializeApiReadResult(checked, result([row]));
  assert.equal(output.stage === 'item-read-result' && output.status, 'found');
  assert.throws(() => materializeApiReadResult(checked, result([row, row])));
  assert.throws(() => materializeApiReadResult(checked, result([]), 0));
});

test('mismatched columns, missing/extra values, overfetch and getters fail closed', () => {
  const checked = plan('limit=1');
  for (const raw of [
    result([row, row, row]),
    { ...result([row]), columns: ['name', 'rank', 'id'] },
    result([{ ...row, secret: 'hidden' }]),
    result([{ id: row.id, name: row.name }]),
    result([{ ...row, id: 9007199254740992 }]),
  ])
    assert.throws(() => materializeApiReadResult(checked, raw));
  let calls = 0;
  assert.throws(() =>
    materializeApiReadResult(checked, {
      get columns() {
        calls++;
        return [];
      },
      rows: [],
    }),
  );
  assert.equal(calls, 0);
});

test('direct list JSON matches materialized rows and cursor boundaries across PostgreSQL string codecs', () => {
  const fields = ['id', 'rank', 'name'].map((name) => ({ name }));
  const snapshot = (value: string) => {
    const raw = sealArraySnapshotResult(fields, [
      ['9007199254740993', '3', value],
      ['9007199254740994', '4', 'lookahead'],
    ]);
    assert.ok(raw);
    return raw;
  };
  for (const [type, value, invalid] of [
    ['timestamp', '2026-01-02 10:30:00.123', '2026-01-02 10:30:00"'],
    ['timestamptz', '2026-01-02 10:30:00+0530', '2026-01-02 10:30:00'],
    ['date', '2024-02-29', '2025-02-29'],
    ['numeric(12,2)', '-1234.50', '12.50\n'],
    ['bigint', '-9223372036854775808', '9223372036854775808'],
    ['text', 'a"b', '\ud800'],
    ['text', 'a\\b', '\udc00'],
    ['text', 'a\nb', '\udc00'],
    ['text', 'quotes " \\ \t \u0000 🐦 雪', '\ud800'],
    ['jsonb', '{"text":"line\\nnext"}', '[]'],
  ] as const) {
    const pg = structuredClone(schema);
    pg.dialect = 'postgres';
    pg.tables[0].columns[2].type = type;
    const checked = createApiReadView(
      app,
      pg,
      { operationId: 'list:person', query: 'sort=rank&limit=1' },
      { integers: 'decimal-string' },
      new Date('2026-09-13T00:00:00Z'),
    );
    const raw = snapshot(value);
    const expected = materializeApiReadResult(checked, raw);
    if (expected.stage !== 'list-read-result' || !expected.more) return assert.fail();
    const serialized = serializeApiReadResult(checked, raw, undefined, (boundary) => {
      assert.deepEqual(boundary, expected.boundary);
      return 'next';
    });
    assert.equal(serialized.body, JSON.stringify({ items: expected.items, next: 'next' }), type);
    assert.throws(() => serializeApiReadResult(checked, snapshot(invalid), undefined, () => 'next'), /unavailable/, type);
  }
});

test('direct list JSON counts UTF-8 bytes for non-ASCII text', () => {
  const fields = ['id', 'rank', 'name'].map((name) => ({ name }));
  const raw = sealArraySnapshotResult(fields, [['1', '2', '雪'.repeat(3 * 1024 * 1024)]]);
  assert.ok(raw);
  assert.throws(() => serializeApiReadResult(plan(), raw, undefined), /unavailable/);
});
