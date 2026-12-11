/**
 * Command-handle aggregate planning (`planAggregate`) and notice-word
 * extraction (`wordsOf`) for `commandDb.ts`.
 *
 * Leaf module: imports only `commandDbWhere.ts`, `commandDbTypes.ts`, and
 * shared decimal/schema utilities; never imports `commandDb.ts`.
 */
import type { AggregateMeasure, AggregateRequest } from '@mistriwork/engine/adapters/adapter.js';
import { declaredScale, exactAverage, formatDecimal, parseDecimal } from '@mistriwork/engine/shared/decimals.js';
import { FORBIDDEN_ANSWER_NAMES } from '@mistriwork/engine/shared/aggregate.js';
import type { DateUnit } from '@mistriwork/engine/shared/filter.js';
import { columnKind, type ColumnKind, type ColumnMeta } from '@mistriwork/engine/shared/schema.js';
import { PublicLinkRef } from '../links/publicLink.js';
import type { Measure, MeasureWord, Period, WriteOptions } from './commandDbTypes.js';
import { authorMistake, type CommandTable } from './commandDbWhere.js';

const MEASURE_WORDS: readonly MeasureWord[] = ['count', 'sum', 'avg', 'min', 'max'];
const PERIODS: readonly DateUnit[] = ['hour', 'day', 'week', 'month', 'quarter', 'year', 'weekday'];
const ANSWER_NAME = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;
/* Types whose total or order the engine does not keep exact: money comes back formatted, JSON and bytes not as compared. */
const NOT_SUMMED = /money|json|xml|bytea|blob|binary|interval|array|\[\]/i;

/* A write's words for its notices: a few short named texts, said once and kept nowhere but sealed on their way. */
const WORD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
export function wordsOf(name: string, written: WriteOptions | undefined): Readonly<Record<string, string>> | undefined {
  const words = (written as { words?: unknown } | undefined)?.words;
  if (words === undefined) return undefined;
  if (typeof words !== 'object' || words === null || Array.isArray(words)) authorMistake(`${name}: words is an object of named texts.`);
  const entries = Object.entries(words);
  if (entries.length > 20) authorMistake(`${name}: a write gives its notices at most 20 words.`);
  const said = entries.map(([word, text]) => [word, text instanceof PublicLinkRef ? text.toJSON() : text] as const);
  for (const [word, text] of said)
    if (!WORD_NAME.test(word) || typeof text !== 'string' || text.length > 2000)
      authorMistake(`${name}: words.${word.slice(0, 64)} is a name and a text of at most 2,000 characters.`);
  return Object.freeze(Object.fromEntries(said)) as Readonly<Record<string, string>>;
}

/* The places a column holds: PostgreSQL's catalog says them beside the type, SQLite's type string says them itself. */
const placesOf = (column: ColumnMeta): number => column.scale ?? declaredScale(column.type);

/* How a number column is added and said. A decimal with places is exact text; an integer is exact text too (past
   2^53 it is digits, never a rounded number); a float (REAL, double precision, SQLite's NUMERIC with no places) has
   no exact digits to say, so its sum and mean are numbers; PostgreSQL's unconstrained numeric is exact, and its
   own text is what it answers. */
type NumberClass = 'decimal' | 'integer' | 'float' | 'numeric';
function numberClass(table: CommandTable, column: ColumnMeta): NumberClass {
  if (placesOf(column) > 0) return 'decimal';
  if (column.scale === 0 || /int|serial/i.test(column.type) || /^\s*(?:decimal|numeric)\s*\(/i.test(column.type)) return 'integer';
  if (table.dialect === 'postgres' && /^\s*(?:decimal|numeric)\s*$/i.test(column.type)) return 'numeric';
  return 'float';
}

/* A float's digits without an exponent: 1e-7 is 0.0000001, so a total parses as a decimal. */
function plainNumber(value: number): string {
  if (Number.isInteger(value)) return BigInt(value).toString();
  const text = String(value);
  return /e/i.test(text) ? value.toFixed(20).replace(/0+$/, '').replace(/\.$/, '') : text;
}

/* A total as a decimal string with at least `scale` places, zero over no rows; undefined for a value that is not a
   number. Never through Number(): a PostgreSQL numeric or bigint arrives as its exact text and stays it. */
function decimalText(value: unknown, scale: number): string | undefined {
  if (value === null || value === undefined) return formatDecimal(0n, scale);
  const parsed =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? parseDecimal(plainNumber(value))
        : undefined
      : typeof value === 'string' || typeof value === 'bigint'
        ? parseDecimal(value)
        : undefined;
  if (!parsed) return undefined;
  const places = Math.max(scale, parsed.scale);
  return formatDecimal(parsed.units * 10n ** BigInt(places - parsed.scale), places);
}

/* A count as a number: PostgreSQL reads count(*) as bigint text. */
const countOf = (value: unknown): number =>
  typeof value === 'number' ? value : typeof value === 'string' || typeof value === 'bigint' ? Number(value) : 0;

/* A column's value as a row read through the handle says it: a boolean true or false, a decimal with its places
   (SQLite reads an expression's MIN as a bare number; a row's column comes back scaled, sqliteDecimals.ts). */
function columnValue(column: ColumnMeta, kind: ColumnKind | undefined, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (kind === 'boolean' && (value === 0 || value === 1)) return value === 1;
  const scale = placesOf(column);
  if (scale > 0 && typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 1e21) return value.toFixed(scale);
  /* toFixed spells a double's exact digits to 1e21 (String() would round them at 1e15); text and bigints are the database's own. */
  if (scale > 0 && (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint'))
    return decimalText(value, scale) ?? value;
  return value;
}

interface AggregatePlan {
  readonly by: NonNullable<AggregateRequest['by']>;
  /** The measures asked of the engine; an `avg` ordered by asks for the engine's own mean too, for the order alone. */
  measures(ordered: ReadonlySet<string>): AggregateMeasure[];
  /** An answer's name as the statement orders it. */
  orderName(name: string): string;
  decode(row: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>>;
}

/**
 * What a handler's keys and measures ask, checked against the table's own columns before anything is read: a
 * measure is a word and one of this table's columns, a key a column or a date column's period. Read
 * structurally, not by identity, since a handler may import a second copy of this module (commandErrors.ts).
 */
export function planAggregate(table: CommandTable, keys: readonly unknown[], given: unknown): AggregatePlan {
  const name = table.name;
  const column = (value: unknown, what: string): ColumnMeta => {
    const meta =
      typeof value === 'string' && Object.hasOwn(table.kinds, value) ? table.meta.columns.find((c) => c.name === value) : undefined;
    return meta ?? authorMistake(`${name}: ${what} names one of its own columns; "${String(value).slice(0, 80)}" is not one.`);
  };
  if (keys.length > 3) authorMistake(`${name}: groupBy takes at most 3 keys.`);
  const answers = new Set<string>();
  /* A key answers under its column's own name, whatever it is (the statement aliases it `k0`); a measure's name is the
     handler's own and keeps to a plain identifier. Neither may be a name that reaches an object's prototype. */
  const answer = (value: string, what: string, ownColumn = false) => {
    if ((!ownColumn && !ANSWER_NAME.test(value)) || FORBIDDEN_ANSWER_NAMES.has(value) || answers.has(value))
      authorMistake(`${name}: each key and measure answers under its own name; ${what} "${value.slice(0, 80)}" does not.`);
    answers.add(value);
  };
  const by = keys.map((key, at) => {
    if (typeof key === 'string') {
      if (key.includes('.')) {
        const parts = key.split('.');
        if (parts.length !== 2 || !Object.hasOwn(table.kinds, parts[0]!)) {
          return authorMistake(`${name}: groupBy "${key}" must be a column or a 1-hop reference path (fk.column).`);
        }
        const fk = table.declared?.foreignKeys.find(
          (edge) => edge.from.table === table.name && edge.from.columns.length === 1 && edge.from.columns[0] === parts[0],
        );
        const target = fk ? table.declared?.tables.find((each) => each.name === fk.to.table) : undefined;
        const targetMeta = target?.columns.find((c) => c.name === parts[1]);
        if (!fk || !target || !targetMeta) {
          return authorMistake(
            `${name}: groupBy "${key}" follows "${parts[0]}", which does not point to a declared read table with column "${parts[1]}".`,
          );
        }
        answer(key, 'the key', true);
        return { name: `k${at}`, answer: key, column: key, meta: targetMeta, kind: columnKind(targetMeta.type), bucket: undefined };
      }
      const meta = column(key, 'groupBy');
      answer(meta.name, 'the key', true);
      return { name: `k${at}`, answer: meta.name, column: meta.name, meta, kind: table.kinds[meta.name], bucket: undefined };
    }
    const cut = key as Partial<Period> | null;
    if (!cut || typeof cut !== 'object' || !PERIODS.includes(cut.period as DateUnit))
      return authorMistake(`${name}: groupBy takes a column, or a period of one (period.month('posted_on')).`);
    const meta = column(cut.column, `period.${cut.period}`);
    if (table.kinds[meta.name] !== 'date')
      authorMistake(`${name}: period.${cut.period} cuts a date or time column; "${meta.name}" is not one.`);
    answer(meta.name, 'the key', true);
    return { name: `k${at}`, answer: meta.name, column: meta.name, meta, kind: table.kinds[meta.name], bucket: cut.period as DateUnit };
  });
  if (!given || typeof given !== 'object' || Array.isArray(given))
    authorMistake(`${name}: aggregate takes its measures by name, { entries: count(), posted: sum('amount') }.`);
  const asked = Object.entries(given as Record<string, unknown>);
  if (!asked.length || asked.length > 32) authorMistake(`${name}: aggregate takes 1 to 32 measures.`);
  const measures = asked.map(([said, value], at) => {
    answer(said, 'the measure');
    const measure = value as Partial<Measure> | null;
    if (!measure || typeof measure !== 'object' || !MEASURE_WORDS.includes(measure.measure as MeasureWord))
      return authorMistake(`${name}: "${said}" is a measure made by count(), sum(), avg(), min() or max().`);
    const word = measure.measure as MeasureWord;
    if (word === 'count' && measure.column === undefined) return { said, word, at, meta: undefined, kind: undefined, numbers: undefined };
    const meta = column(measure.column, `${word}()`);
    const kind = table.kinds[meta.name];
    if ((word === 'sum' || word === 'avg') && (kind !== 'number' || NOT_SUMMED.test(meta.type)))
      authorMistake(`${name}: ${word}("${meta.name}") adds a number column, and "${meta.name}" is ${meta.type || 'not one'}.`);
    if ((word === 'min' || word === 'max') && (kind === 'other' || NOT_SUMMED.test(meta.type)))
      authorMistake(`${name}: ${word}("${meta.name}") compares values, and a ${meta.type} column's are not compared as stored.`);
    return { said, word, at, meta, kind, numbers: meta && (word === 'sum' || word === 'avg') ? numberClass(table, meta) : undefined };
  });
  const orderNames = new Map<string, string>([
    ...by.map((key) => [key.answer, key.name] as const),
    ...measures.map((measure) => [measure.said, measure.word === 'avg' ? `m${measure.at}a` : `m${measure.at}`] as const),
  ]);
  return {
    by: by.map((key) => ({ name: key.name, column: key.column, ...(key.bucket ? { bucket: key.bucket } : {}) })),
    measures: (ordered) =>
      measures.flatMap((measure): AggregateMeasure[] => {
        const id = `m${measure.at}`;
        const column = measure.meta ? { column: measure.meta.name } : {};
        if (measure.word !== 'avg') return [{ name: id, fn: measure.word, ...column }];
        /* A float's mean, and PostgreSQL's unconstrained numeric's, is the engine's own: no places to divide to. */
        if (measure.numbers === 'float' || measure.numbers === 'numeric') return [{ name: `${id}a`, fn: 'avg' as const, ...column }];
        /* An exact mean is its exact total over its count, divided here; the engine's own AVG (a float, rounded
           differently on each engine) is asked only to order by, never answered. */
        return [
          { name: `${id}s`, fn: 'sum', ...column },
          { name: `${id}n`, fn: 'count', ...column },
          ...(ordered.has(`${id}a`) ? [{ name: `${id}a`, fn: 'avg' as const, ...column }] : []),
        ];
      }),
    orderName: (said) =>
      orderNames.get(said) ?? authorMistake(`${name}: groups order by one of their keys or measures, not "${said.slice(0, 80)}".`),
    decode: (row) => {
      const out: Record<string, unknown> = {};
      for (const key of by) out[key.answer] = key.bucket ? (row[key.name] ?? null) : columnValue(key.meta, key.kind, row[key.name]);
      for (const measure of measures) {
        const id = `m${measure.at}`;
        const scale = measure.meta ? placesOf(measure.meta) : 0;
        if (measure.word === 'count') out[measure.said] = countOf(row[id]);
        else if (measure.word === 'sum' && measure.numbers === 'float' && (typeof row[id] === 'number' || row[id] == null))
          out[measure.said] = row[id] ?? 0;
        else if (measure.word === 'sum')
          out[measure.said] =
            decimalText(row[id], scale) ?? authorMistake(`${name}: the total of "${measure.meta!.name}" is not a number.`);
        else if (measure.word === 'avg' && (measure.numbers === 'float' || measure.numbers === 'numeric')) {
          const mean = row[`${id}a`];
          out[measure.said] =
            mean === null || mean === undefined
              ? null
              : typeof mean === 'number' || typeof mean === 'string'
                ? mean
                : authorMistake(`${name}: the mean of "${measure.meta!.name}" is not a number.`);
        } else if (measure.word === 'avg') {
          const n = countOf(row[`${id}n`]);
          const total =
            decimalText(row[`${id}s`], scale) ?? authorMistake(`${name}: the total of "${measure.meta!.name}" is not a number.`);
          out[measure.said] = n > 0 ? exactAverage(total, n, scale + 2)! : null;
        } else out[measure.said] = columnValue(measure.meta!, measure.kind, row[id]);
      }
      return Object.freeze(out);
    },
  };
}
