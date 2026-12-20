/**
 * Bounded read-before-write (`EXISTS (...)` and aggregate `SELECT`) PL/pgSQL
 * trigger clause parser for PostgreSQL row-policy triggers (v1.20.1, Epic 1.1).
 *
 * Mirrors the SQLite bounded-scan grammar in `sqliteTriggers.ts` while
 * preserving PostgreSQL's search_path-safe schema-qualified table and
 * `pg_catalog.<agg>` requirements so `postgresTriggers.ts` stays under 1,500 lines.
 */
import { type EffectRef, type TriggerEffect } from './scopeTriggers.js';
import { Unproven } from './postgresTriggerTree.js';

interface PostgresTriggerToken {
  readonly kind: 'word' | 'id' | 'string' | 'number' | 'op';
  readonly start: number;
  readonly end: number;
  readonly upper?: string;
  readonly text?: string;
}

interface PostgresScanCursor {
  at: number;
  readonly tokens: readonly PostgresTriggerToken[];
  readonly source: string;
  readonly effects: TriggerEffect[];
  sublinks: number;
  aggregates: number;
  readonly keys: string[];
  readonly keyColumns: Array<{ relation: string; column: string }>;
  word(offset?: number): string | undefined;
  op(offset?: number): string | undefined;
  take(): PostgresTriggerToken;
  expectWord(word: string): void;
  expectOp(op: string): void;
  text(token: PostgresTriggerToken): string;
  name(): string;
}

const PG_SCAN_AGGREGATES = new Set(['COUNT', 'SUM', 'MIN', 'MAX', 'AVG']);
const PG_SCAN_CMP_OPS = new Set(['=', '<>', '!=', '<', '<=', '>', '>=']);

const fail = (): never => {
  throw new Unproven();
};

/** Whether the cursor currently points at a bounded aggregate call (`COUNT/SUM/MIN/MAX/AVG(`). */
export function isPostgresScanAggregate(cursor: PostgresScanCursor): boolean {
  const word = cursor.word();
  return Boolean(word && PG_SCAN_AGGREGATES.has(word) && cursor.op(1) === '(');
}

/**
 * Bounded read-side WHERE clause for `EXISTS (...)` or aggregate `SELECT` trigger checks:
 * `AND`-joined clauses with at least one `<col> = NEW|OLD.<col>` key equality plus optional
 * pure comparisons (`=`, `<>`, `!=`, `<`, `<=`, `>`, `>=`, `IS [NOT] NULL`).
 */
function boundedScanWhere(
  cursor: PostgresScanCursor,
  { name: table, sql: relation }: { name: string; sql: string },
  notColumns: ReadonlySet<string>,
  end: (cursor: PostgresScanCursor) => boolean,
): { key: Record<string, EffectRef>; predicateColumns: string[]; sql: string } {
  const key: Record<string, EffectRef> = {};
  const predicateSet = new Set<string>();
  const parts: string[] = [];
  const bare = table.slice(table.indexOf('.') + 1);
  type Operand = { kind: 'col'; name: string; sql: string } | { kind: 'ref'; ref: EffectRef; sql: string } | { kind: 'lit'; sql: string };
  const operand = (): Operand => {
    const word = cursor.word();
    if ((word === 'NEW' || word === 'OLD') && cursor.op(1) === '.') {
      cursor.at += 2;
      const column = cursor.take();
      if (column.kind !== 'word' && column.kind !== 'id') fail();
      if (cursor.op() === '.') fail();
      const text = cursor.text(column);
      const name = column.kind === 'word' ? text.toLowerCase() : text.slice(1, -1).replace(/""/g, '"');
      return { kind: 'ref', ref: { row: word === 'NEW' ? 'new' : 'old', column: name }, sql: `"${word.toLowerCase()}".${text}` };
    }
    const peek = cursor.tokens[cursor.at] ?? fail();
    if (peek.kind === 'string') {
      cursor.at += 1;
      return { kind: 'lit', sql: 'NULL' };
    }
    if (peek.kind === 'number') {
      cursor.at += 1;
      return { kind: 'lit', sql: cursor.text(peek) };
    }
    if (peek.kind === 'op' && (peek.text === '-' || peek.text === '+') && cursor.tokens[cursor.at + 1]?.kind === 'number') {
      cursor.at += 2;
      return { kind: 'lit', sql: `${peek.text}${cursor.text(cursor.tokens[cursor.at - 1]!)}` };
    }
    if (word === 'TRUE' || word === 'FALSE') {
      cursor.at += 1;
      return { kind: 'lit', sql: word };
    }
    const start = cursor.tokens[cursor.at] ?? fail();
    const first = cursor.name();
    if (cursor.op() !== '.') {
      if (first.toUpperCase().startsWith('TG_') || notColumns.has(first.toUpperCase())) fail();
      return { kind: 'col', name: first, sql: cursor.text(start) };
    }
    if (first !== bare) fail();
    cursor.at += 1;
    const name = cursor.name();
    if (cursor.op() === '.') fail();
    return { kind: 'col', name, sql: cursor.source.slice(start.start, cursor.tokens[cursor.at - 1]!.end) };
  };

  for (;;) {
    const left = operand();
    if (cursor.word() === 'IS') {
      cursor.at += 1;
      let isNot = false;
      if (cursor.word() === 'NOT') {
        cursor.at += 1;
        isNot = true;
      }
      cursor.expectWord('NULL');
      if (left.kind === 'col') predicateSet.add(left.name);
      parts.push(`${left.sql} IS ${isNot ? 'NOT ' : ''}NULL`);
    } else {
      const op = cursor.op();
      if (!op || !PG_SCAN_CMP_OPS.has(op)) fail();
      cursor.at += 1;
      const right = operand();
      if (op === '=' && left.kind === 'col' && right.kind === 'ref' && !Object.hasOwn(key, left.name)) {
        key[left.name] = right.ref;
        cursor.keys.push(`(SELECT true FROM ${relation} WHERE ${left.sql} = ${right.sql})`);
        cursor.keyColumns.push({ relation: relation.slice('ONLY '.length), column: left.name });
      } else if (op === '=' && right.kind === 'col' && left.kind === 'ref' && !Object.hasOwn(key, right.name)) {
        key[right.name] = left.ref;
        cursor.keys.push(`(SELECT true FROM ${relation} WHERE ${left.sql} = ${right.sql})`);
        cursor.keyColumns.push({ relation: relation.slice('ONLY '.length), column: right.name });
      } else {
        if (left.kind === 'col') predicateSet.add(left.name);
        if (right.kind === 'col') predicateSet.add(right.name);
      }
      parts.push(`${left.sql} ${op} ${right.sql}`);
    }
    if (end(cursor)) {
      const keyCols = Object.keys(key);
      if (keyCols.length === 0) fail();
      const predicateColumns = [...predicateSet].filter((c) => !Object.hasOwn(key, c));
      return { key, predicateColumns, sql: parts.join(' AND ') };
    }
    cursor.expectWord('AND');
  }
}

/** Parse `EXISTS (SELECT 1 FROM <schema>.<table> WHERE <boundedScanWhere>)`, its `EXISTS` word already taken. */
export function parsePostgresExistsScan<C extends PostgresScanCursor>(
  cursor: C,
  effectTable: (c: C) => { name: string; sql: string },
  notColumns: ReadonlySet<string>,
): string {
  cursor.expectOp('(');
  cursor.expectWord('SELECT');
  const next = cursor.tokens[cursor.at] ?? fail();
  if (next.kind === 'number' || (next.kind === 'op' && next.text === '*')) cursor.at += 1;
  else {
    cursor.name();
    if (cursor.op() === '.' || cursor.op() === '(') fail();
  }
  cursor.expectWord('FROM');
  const table = effectTable(cursor);
  cursor.expectWord('WHERE');
  const { key, predicateColumns, sql } = boundedScanWhere(cursor, table, notColumns, (at) => at.op() === ')');
  cursor.expectOp(')');
  const firstKey = Object.keys(key)[0]!;
  cursor.effects.push({
    kind: 'read',
    table: table.name,
    key,
    values: { [firstKey]: { literal: null } },
    scan: { aggregate: 'exists', ...(predicateColumns.length ? { predicateColumns } : {}) },
  });
  cursor.sublinks += 1;
  return `EXISTS (SELECT 1 FROM ${table.sql} WHERE ${sql})`;
}

/** Parse `SELECT <AGG>(* | <col>) FROM <schema>.<table> WHERE <boundedScanWhere>)`, its `SELECT` already taken. */
export function parsePostgresAggregateScan<C extends PostgresScanCursor>(
  cursor: C,
  effectTable: (c: C) => { name: string; sql: string },
  notColumns: ReadonlySet<string>,
): string {
  const word = cursor.word();
  if (!word || !PG_SCAN_AGGREGATES.has(word) || cursor.op(1) !== '(') return fail();
  const agg = word.toLowerCase() as 'count' | 'sum' | 'min' | 'max' | 'avg';
  cursor.at += 2;
  let aggCol: string | undefined;
  let aggArgSql: string;
  if (cursor.op() === '*') {
    if (agg !== 'count') fail();
    cursor.at += 1;
    aggArgSql = '*';
  } else {
    const colTok = cursor.tokens[cursor.at] ?? fail();
    aggCol = cursor.name();
    if (cursor.op() === '.' || cursor.op() === '(') fail();
    aggArgSql = cursor.text(colTok);
  }
  cursor.expectOp(')');
  cursor.expectWord('FROM');
  const table = effectTable(cursor);
  cursor.expectWord('WHERE');
  const { key, predicateColumns, sql } = boundedScanWhere(cursor, table, notColumns, (at) => at.op() === ')');
  cursor.expectOp(')');
  const firstKey = Object.keys(key)[0]!;
  cursor.effects.push({
    kind: 'read',
    table: table.name,
    key,
    values: { [aggCol ?? firstKey]: { literal: null } },
    scan: { aggregate: agg, ...(aggCol ? { column: aggCol } : {}), ...(predicateColumns.length ? { predicateColumns } : {}) },
  });
  cursor.sublinks += 1;
  cursor.aggregates += 1;
  return `(SELECT pg_catalog.${agg}(${aggArgSql}) FROM ${table.sql} WHERE ${sql})`;
}
