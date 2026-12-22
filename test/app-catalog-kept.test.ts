/**
 * What an App's served catalog lets be kept with it. The catalog a role is
 * served is one object from request to request (source.ts markStableCatalog),
 * so a view, a count, a breakdown and the parse of a line against it are made
 * once — and say exactly what they said against a catalog nobody marked.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readSqliteReadCatalog } from '../packages/engine/src/adapters/scoped/sqliteScopeCatalog.js';
import { breakdownsCompiledSoFar, compileBreakdown } from '../packages/engine/src/shared/breakdown.js';
import { sectionFromText, textToBreakdown } from '../packages/engine/src/shared/breakdowntext.js';
import { ANSI_STYLE } from '../packages/engine/src/shared/filter.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { compileView, fixedViewCatalog, parseViewQuery, type ViewDef } from '../packages/engine/src/shared/view.js';
import { markStableCatalog } from '../packages/mistri/src/server/live/liveReads.js';
import { withGrantedCommandSections } from '../packages/mistri/src/shared/appPayload.js';
import { zonedNow } from '../packages/mistri/src/shared/appZone.js';

const fresh = (): DatabaseSchema => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE account (id INTEGER PRIMARY KEY, name TEXT NOT NULL, region TEXT);
    CREATE TABLE deal (id INTEGER PRIMARY KEY, account_id INTEGER REFERENCES account(id), title TEXT, amount REAL, stage TEXT, closes_on DATE);
  `);
  db.exec('BEGIN');
  const { schema } = readSqliteReadCatalog(db);
  db.exec('COMMIT');
  db.close();
  return structuredClone(schema);
};

const LINES = [
  'deal count, sum amount as total by stage sort total desc limit 5',
  'deal where account_id.region = west count by account_id.name',
  'deal where closes_on = this month sum amount by month closes_on',
  'deal count when [stage = won] by stage',
];
const FILTERS = [
  'stage = won',
  'account_id.region = west sort amount desc',
  'closes_on = today',
  'nothing = 1',
  'amount > 5 or stage = open',
];

test('a line parses and compiles against a marked catalog as it does against one nobody marked', () => {
  const plain = fresh();
  const marked = markStableCatalog(fresh());
  assert.ok(fixedViewCatalog(marked) && !fixedViewCatalog(plain));
  const now = new Date('2026-03-04T05:06:07Z');
  // Twice: made, then found.
  for (let round = 0; round < 2; round++) {
    for (const line of LINES) {
      const said = textToBreakdown(marked, line, { now });
      assert.deepStrictEqual(said, textToBreakdown(plain, line, { now }));
      assert.deepStrictEqual(compileBreakdown(marked, said.breakdown!, ANSI_STYLE), compileBreakdown(plain, said.breakdown!, ANSI_STYLE));
      assert.deepStrictEqual(sectionFromText(marked, line, said), sectionFromText(plain, line));
    }
    for (const filter of FILTERS) {
      const said = parseViewQuery(marked, 'deal', filter, now);
      assert.deepStrictEqual(said, parseViewQuery(plain, 'deal', filter, now));
      if (said.errors.length) continue;
      const view = {
        id: 'v',
        name: 'v',
        base: 'deal',
        columns: [{ path: 'title' }, { path: 'account_id.name' }],
        filter: said.filter,
      } as ViewDef;
      assert.deepStrictEqual(compileView(marked, view, ANSI_STYLE), compileView(plain, view, ANSI_STYLE));
    }
  }
});

test('the day a line names is the day it is asked on, whatever was parsed against the catalog before', () => {
  const marked = markStableCatalog(fresh());
  const at = (day: string) =>
    JSON.stringify(parseViewQuery(marked, 'deal', 'account_id.region = west and closes_on = today', new Date(day)).filter);
  const first = at('2026-03-04T12:00:00Z');
  const second = at('2026-03-05T12:00:00Z');
  assert.match(first, /2026-03-04/);
  assert.match(second, /2026-03-05/);
  assert.equal(at('2026-03-04T12:00:00Z'), first);
});

test('a dashboard asked again compiles nothing', () => {
  const marked = markStableCatalog(fresh());
  const load = () => {
    const before = breakdownsCompiledSoFar();
    for (const line of LINES) compileBreakdown(marked, textToBreakdown(marked, line).breakdown!, ANSI_STYLE);
    return breakdownsCompiledSoFar() - before;
  };
  assert.equal(load(), LINES.length);
  assert.equal(load(), 0);
});

test('a reader who loses no command button is served the very views they were projected', () => {
  const app = {
    views: { home: { sections: [{ kind: 'note' }, { kind: 'command', command: 'close' }] }, deals: { table: 'deal' } },
  } as never;
  assert.equal(withGrantedCommandSections(app, ['close']), app);
  assert.notEqual(withGrantedCommandSections(app, []), app);
});

test("a zone's clock read twice in a second keeps each reading's own milliseconds, and moves on with the second", () => {
  const read = (at: string, zone = 'America/Chicago') => {
    const wall = zonedNow(zone, new Date(at));
    return [wall.getMonth() + 1, wall.getDate(), wall.getHours(), wall.getMinutes(), wall.getSeconds(), wall.getMilliseconds()].join(' ');
  };
  assert.equal(read('2026-01-16T05:30:00.001Z'), '1 15 23 30 0 1');
  assert.equal(read('2026-01-16T05:30:00.999Z'), '1 15 23 30 0 999');
  assert.equal(read('2026-01-16T05:30:01.000Z'), '1 15 23 30 1 0');
  assert.equal(read('2026-01-16T05:30:01.000Z', 'Asia/Kolkata'), '1 16 11 0 1 0');
  // Across the hour Chicago's clocks went forward: 07:59:59Z is 01:59:59, a second later is 03:00.
  assert.equal(read('2026-03-08T07:59:59.500Z'), '3 8 1 59 59 500');
  assert.equal(read('2026-03-08T08:00:00.500Z'), '3 8 3 0 0 500');
  assert.ok(Number.isNaN(zonedNow('America/Chicago', new Date(NaN)).getTime()));
});
