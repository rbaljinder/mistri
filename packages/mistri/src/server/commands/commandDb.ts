/**
 * The typed `db` a command handler reads and writes through: one small handle
 * per table of the command's footprint, over the command's own transaction.
 *
 * It is a view, not a second path. Every call goes through the transaction
 * the executor built — the footprint, the resource and field ceilings, the
 * row or tenant scope, the audit and cancellation — so a table missing from
 * the footprint is refused there even when a handler reaches past the types.
 * What it adds is the handler's everyday arithmetic, once: one row or a
 * `not_found`, the guarded update with its revision bump and its
 * `stale_record`, a where written as an object or in the query language, and
 * rows whose booleans read the same on every engine.
 *
 * The types come from the App's generated `Rows` through `defineSource`: a
 * handle's tables are those local to its source, and a command's `db` holds
 * exactly the tables its footprint names.
 */
import {
  insertAll,
  isAtomicAdd,
  isWriteConflict,
  updateAll,
  type AggregateMeasure,
  type AggregateRequest,
  type AtomicAdd,
  type Condition,
  type Filter,
  type UpdateRequest,
  type WriteTransaction,
} from '@mistriwork/engine/adapters/adapter.js';
import { foldConstants, readsMe, type ComputedColumn, type ComputedNode, type ComputedType } from '@mistriwork/engine/shared/computed.js';
import { conditionalExpected } from '@mistriwork/engine/server/serverRequests.js';
import { declaredScale, exactAverage, formatDecimal, parseDecimal } from '@mistriwork/engine/shared/decimals.js';
import { continueGroups, keysetAfter, keysetOrder } from '@mistriwork/engine/shared/keysetPage.js';
import { FORBIDDEN_ANSWER_NAMES } from '@mistriwork/engine/shared/aggregate.js';
import { compileWhere as compilePageWhere } from '@mistriwork/engine/shared/pageWhere.js';
import { authorFault } from '@mistriwork/engine/shared/refusal.js';
import { asksAboutRows, type DateUnit } from '@mistriwork/engine/shared/filter.js';
import {
  ANY_CONDITION,
  anyConditions,
  expandSegments,
  parseQuery,
  splitClauseTail,
  type QueryPerson,
} from '@mistriwork/engine/shared/query.js';
import { nearest } from '@mistriwork/engine/shared/suggest.js';
import { rollupColumnMeta, type Rollup } from '@mistriwork/engine/shared/rollups.js';
import { parseViewQuery } from '@mistriwork/engine/shared/view.js';
import {
  columnKind,
  findTable,
  isJsonType,
  type ColumnKind,
  type ColumnMeta,
  type DatabaseSchema,
  type ForeignKey,
  type TableMeta,
} from '@mistriwork/engine/shared/schema.js';
import { BusinessCommandExecutionError, refuse } from './commandErrors.js';
import { fileValues, readFileRow } from '../http/fileRows.js';
import type { FileScope } from '../files/fileStorage.js';
import type { AppFileRule } from '../../shared/app.js';
import type { CommandFile } from '../../../schema/command.js';
import { zonedNow } from '../../shared/appZone.js';
import type { CommandDerived } from './commandWhen.js';
import type { ColumnSaying } from './commandSaying.js';
import {
  hydrateDbIncludes,
  neededColumnsForInclude,
  projectRow,
  runBy,
  runGetMany,
  validateSelect,
  type PeerReadHandle,
} from './commandInclude.js';
import { buildGroupedCteSpec, createCteRunner, createJoinedQuery, CTE_SPEC } from './commandCte.js';
import { PublicLinkRef } from '../links/publicLink.js';

export {
  defineSource,
  sourceName,
  type Aggregated,
  type Boundary,
  type CommandSource,
  type CteRef,
  type CteRefs,
  type CteRunner,
  type DbByOptions,
  type DbIncludeSpec,
  type DbReadOptions,
  type GroupBy,
  type Grouped,
  type GroupKey,
  type GroupRow,
  type JoinedQuery,
  type LocalName,
  type LookupOrDbReadTable,
  type Measure,
  type Measures,
  type MeasureWord,
  type Page,
  type Period,
  type Query,
  type ReadDb,
  type ReadTable,
  type RowQuery,
  type SourceTables,
  type UntypedRow,
  type Value,
  type Where,
  type WriteOptions,
  type WriteTable,
} from './commandDbTypes.js';
import type {
  Boundary,
  CteRef,
  CteRunner,
  DbByOptions,
  DbIncludeSpec,
  DbReadOptions,
  Grouped,
  LocalName,
  Measure,
  MeasureWord,
  Page,
  Period,
  Query,
  ReadTable,
  RowIn,
  SourceTables,
  UntypedRow,
  Value,
  WriteConstant,
  WriteOptions,
  WriteTable,
} from './commandDbTypes.js';

/* ---------- the measures and periods a handler writes ---------- */

const made = new WeakSet<object>();
const measureOf = <W extends MeasureWord, C extends string | undefined>(measure: W, column: C): Measure<W, C> => {
  const value = Object.freeze({ measure, column });
  made.add(value);
  return value;
};
/** The rows; with a column, the rows where it is not empty. */
export function count(): Measure<'count', undefined>;
export function count<C extends string>(column: C): Measure<'count', C>;
export function count(column?: string): Measure<'count', string | undefined> {
  return measureOf('count', column);
}
/** A number column's total, exact, as a decimal string with the column's places. */
export const sum = <C extends string>(column: C): Measure<'sum', C> => measureOf('sum', column);
/** A number column's mean from its exact total and count, half to even, at the column's places plus two; null over no values. */
export const avg = <C extends string>(column: C): Measure<'avg', C> => measureOf('avg', column);
/** The least value, in the column's own type; null over no values. */
export const min = <C extends string>(column: C): Measure<'min', C> => measureOf('min', column);
/** The greatest value, in the column's own type; null over no values. */
export const max = <C extends string>(column: C): Measure<'max', C> => measureOf('max', column);

const periods = new WeakSet<object>();
const periodOf =
  (unit: DateUnit) =>
  <C extends string>(column: C): Period<C> => {
    const value = Object.freeze({ period: unit, column });
    periods.add(value);
    return value;
  };
/** A date or timestamp column cut to a period, as a group's key: `groupBy(period.month('posted_on'))`. */
export const period = Object.freeze({
  hour: periodOf('hour'),
  day: periodOf('day'),
  week: periodOf('week'),
  month: periodOf('month'),
  quarter: periodOf('quarter'),
  year: periodOf('year'),
  weekday: periodOf('weekday'),
});

/** A command's tables: read `R`, written `W`. */
export type CommandTables<Scope, R extends string, W extends string> = {
  readonly [T in R | W]: T extends W
    ? WriteTable<RowIn<Scope, T>, { readonly [To in W]: RowIn<Scope, To> }, { readonly [To in R | W]: RowIn<Scope, To> }>
    : ReadTable<RowIn<Scope, T>, { readonly [To in R | W]: RowIn<Scope, To> }>;
};
/** One table's row on a source: `RowOf<typeof lending, 'lead'>`. */
export type RowOf<Src, Table extends string> = RowIn<SourceTables<Src, Table>, LocalName<Table>>;
/**
 * Some of a source's tables, for a helper a handler passes its `db` to: `Tables` read-only, and `Writes`, where the
 * helper writes, as the handler's own handles are (`insert`, `update`, `remove`, …). A handler whose command reads
 * and writes at least these hands its `db` over as it is:
 * `function post(db: CommandDb<typeof ledger, 'account', 'entry'>, …)` reads `account` and writes `entry`.
 * Read-only, it also takes a loader's and an `initial`'s `db`.
 */
export type CommandDb<Src, Tables extends string, Writes extends string = never> = {
  readonly [T in Tables | Writes]: T extends Writes
    ? WriteTable<RowOf<Src, T>, { readonly [To in Writes]: RowOf<Src, To> }, { readonly [To in Tables | Writes]: RowOf<Src, To> }>
    : ReadTable<RowOf<Src, T>, { readonly [To in Tables | Writes]: RowOf<Src, To> }>;
};

/* ---------- the catalog ---------- */

/** One footprint table as the handle needs it: its key, each column's kind, and its metadata named locally. */
interface CommandTable {
  readonly name: string;
  readonly key: readonly string[];
  readonly kinds: Readonly<Record<string, ColumnKind>>;
  readonly meta: TableMeta;
  /** The table's id in the schema it was cataloged from, which `meta` renames: what a run says it wrote (commandWrites.ts). */
  readonly schemaId?: string;
  /** The tables its handle may ask about with `any`/`no`, and the references between them: exactly the tables the
      catalog declares (commandCatalog), so a child outside the declared reads is not a table there. */
  readonly declared?: { readonly tables: TableMeta[]; readonly foreignKeys: ForeignKey[] };
  /** The engine the table is read from: PostgreSQL's unconstrained numeric sums to exact text, SQLite's is a float. */
  readonly dialect?: string;
  /** The rollups and computed columns a command's `when` may judge it by (commandWhen.ts); its handler's where names
      the computed columns of the row's own columns too (servedComputed), never a rollup. */
  readonly derived?: CommandDerived;
  /** How the App says this table's columns to a person (commandSaying.ts): a refusal's words, never the handler's `db`. */
  readonly saying?: ColumnSaying;
  /** The App's zone (`ui.timezone`), where the catalog is a command's: the `now` its `when` and its handler's `where`
      are given is the instant a stamp records, and a date phrase reads this zone's wall clock from it, as a list does. */
  readonly zone?: string;
}
/** The footprint's tables by local name. */
export type CommandCatalog = Readonly<Record<string, CommandTable>>;

/** A command's catalog read in the App's zone (`CommandTable.zone`); unchanged where the App names none. */
export function zonedCatalog(catalog: CommandCatalog, zone: string | undefined): CommandCatalog {
  if (!zone) return catalog;
  return Object.freeze(Object.fromEntries(Object.entries(catalog).map(([name, table]) => [name, Object.freeze({ ...table, zone })])));
}

/** The catalog of a footprint, from the logical schema; undefined for a table it does not hold. */
export function commandCatalog(
  schema: DatabaseSchema,
  footprint: readonly string[],
  logical: (local: string) => string,
): CommandCatalog | undefined {
  const tables: Record<string, CommandTable> = {};
  const idOf = new Map<string, string>();
  for (const name of footprint) idOf.set(logical(name), name);
  const declared: { tables: TableMeta[]; foreignKeys: ForeignKey[] } = { tables: [], foreignKeys: [] };
  for (const name of footprint) {
    /* Named once, not once per table scanned: `logical` reads the App's
       sources each time, and every command's footprint is cataloged at
       startup, for every role that is granted it. */
    const id = logical(name);
    const meta = findTable(schema, id);
    if (!meta) return undefined;
    const renamed = Object.freeze({ ...meta, id: name, name, schema: '' });
    declared.tables.push(renamed);
    tables[name] = Object.freeze({
      name,
      declared,
      key: Object.freeze(meta.columns.filter((column) => column.primaryKey).map((column) => column.name)),
      kinds: Object.freeze(Object.fromEntries(meta.columns.map((column) => [column.name, columnKind(column.type)]))),
      meta: renamed,
      schemaId: meta.id,
      dialect: schema.dialect,
    });
  }
  /* The references among the declared tables, in their local names: a table's handle asks about no other. */
  for (const fk of schema.foreignKeys) {
    const from = idOf.get(fk.from.table);
    const to = idOf.get(fk.to.table);
    if (from !== undefined && to !== undefined)
      declared.foreignKeys.push({ ...fk, from: { ...fk.from, table: from }, to: { ...fk.to, table: to } });
  }
  return Object.freeze(tables);
}

/* ---------- wheres ---------- */

const DEFAULT_CAP = 1000;
/** Said with a call's refusal so the author finds the one way to raise it (up to the platform's most). */
const raised = (options: { readonly changeCap?: number }): string =>
  options.changeCap === undefined ? '; a command may raise that with maxChanges' : '';
/** What a handle's own wheres are compiled with (see compileWhere). */
const HANDLE = Object.freeze({ anyRows: true });
interface Compiled {
  readonly filter: Filter;
  readonly none: boolean;
  readonly orderBy: { column: string; direction: 'asc' | 'desc' }[];
  readonly limit?: number;
  /** True when the where names a rollup (or a computed column reading one), so the read runs through readView / readViewCount. */
  readonly view?: true;
}
/* ---------- computed columns and rollups in a where ---------- */

/** A computed column read as its column would be, so an operator object over it compiles as one over a column. */
const COMPUTED_COLUMN_TYPE: Readonly<Record<ComputedType, string>> = { boolean: 'boolean', number: 'numeric', date: 'date', text: 'text' };

/** The computed columns the table is served to this reader, where it is read through a command's catalog: none elsewhere. */
function computedOf(table: CommandTable): Readonly<Record<string, ComputedColumn>> | undefined {
  return table.derived?.parse.tables[0]?.computed ?? table.meta.computed;
}

/** The rollups the table is served to this reader: read in a page loader's where, count and segment. */
function rollupsOf(table: CommandTable): Readonly<Record<string, Rollup>> | undefined {
  return table.derived?.parse.tables[0]?.rollups ?? table.meta.rollups;
}

/* A name said as a word of its own: never part of a longer word or a path. */
const nameIn = (text: string, name: string): boolean => new RegExp(`(?<![\\w.])${name}(?![\\w.])`).test(text);

/** Whether a where in the query language names one of the table's computed columns. */
function namesComputed(table: CommandTable, text: string): boolean {
  const declared = computedOf(table);
  return !!declared && Object.keys(declared).some((name) => !Object.hasOwn(table.kinds, name) && nameIn(text, name));
}

/** Whether a where in the query language names one of the table's rollups. */
function namesRollup(table: CommandTable, text: string): boolean {
  const declared = rollupsOf(table);
  return !!declared && Object.keys(declared).some((name) => !Object.hasOwn(table.kinds, name) && nameIn(text, name));
}

/**
 * The computed column as a handler's where writes it (`Filter.computed`): its expression with `today` and `now` this
 * read's, so the statement compares what a list shows. Only one of the row's own stored columns may be read, since
 * the statement writes the expression over this table and nothing joined; a column reading through a reference, a
 * rollup or `me` (which a handler is handed no one for) is refused by name, so the where never quietly reads less.
 */
function servedComputed(table: CommandTable, name: string, column: ComputedColumn, now: Date): { type: ComputedType; expr: ComputedNode } {
  for (const read of column.reads) {
    if (read.includes('.'))
      throw new Error(
        `${table.name}: "${name}" reads "${read}" through a reference, and a where reads a computed column of the row's own columns.`,
      );
    if (!Object.hasOwn(table.kinds, read))
      throw new Error(
        `${table.name}: "${name}" reads "${read}", which is not one of ${table.name}'s columns, and a where reads a computed column of them.`,
      );
  }
  if (readsMe(column.expr))
    throw new Error(`${table.name}: "${name}" says "me", and a handler's where is handed no one; write actor.email.`);
  const wall = zonedNow(table.zone, now);
  const today = `${wall.getFullYear()}-${String(wall.getMonth() + 1).padStart(2, '0')}-${String(wall.getDate()).padStart(2, '0')}`;
  return { type: column.type, expr: foldConstants(column.expr, { today, now: now.toISOString(), me: null }) };
}

const isTemplate = (value: unknown): value is TemplateStringsArray =>
  Array.isArray(value) && Array.isArray((value as { raw?: unknown }).raw);

/* A template's values are always quoted, whatever they look like: the word
   `or` from a form is a value, never the language's `or`. */
function quoted(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  throw new TypeError('A where template takes text, numbers and booleans; for an empty value write "is empty".');
}

/**
 * A where as a filter over one table. Errors are the handler's: they name the table and the problem. `me` is
 * the actor where a command's `when` is judged (commandWhen.ts); a handler's own where is handed none, so `me`
 * there is refused — it writes `actor.email` instead.
 */
export function compileWhere(
  table: CommandTable,
  where: unknown,
  now: Date,
  values: readonly unknown[] = [],
  me?: QueryPerson,
  /** `columnValues` admits a column on a condition's right (`qty < reorder_at`): only for a `when`, which commandWhen.ts
      judges once the row is read. `anyRows` admits `any`/`no` over a declared child: only for a handle's `db`, whose reads
      reach the child through the same transaction (compileAnyWhere); everywhere else one is refused as it always was.
      `rollups` admits the table's served rollups (and computed columns reading them) in a page loader's non-elevated reads. */
  options: { columnValues?: boolean; anyRows?: boolean; rollups?: boolean } = {},
): Compiled {
  if (where === undefined) return { filter: { groups: [] }, none: false, orderBy: [] };
  if (typeof where === 'string' || isTemplate(where)) {
    const text =
      typeof where === 'string'
        ? where
        : where.reduce((out, part, index) => out + part + (index < values.length ? quoted(values[index]) : ''), '');
    if (
      options.anyRows &&
      (anyConditions(splitClauseTail(text).head).length ||
        namesComputed(table, text) ||
        namesReferencePath(table, text) ||
        (options.rollups === true && namesRollup(table, text)))
    )
      return compileAnyWhere(table, text, now, options.rollups === true);
    const schema: DatabaseSchema = { label: table.name, dialect: 'sqlite', tables: [table.meta], foreignKeys: [], readAt: '' };
    const { query, errors } = parseQuery(`${table.name} ${text}`, {
      schema,
      now: zonedNow(table.zone, now),
      ...(me ? { me } : {}),
      ...(options.columnValues ? { columnValues: true } : {}),
    });
    if (!query || errors.length)
      throw new Error(`${table.name}: ${errors.map((error) => error.message).join(' ') || 'the where could not be read.'}`);
    if (query.columns.length) throw new Error(`${table.name}: a where names rows, not columns; leave out "show".`);
    return { filter: query.filter, none: false, orderBy: query.orderBy, ...(query.limit === undefined ? {} : { limit: query.limit }) };
  }
  if (!where || typeof where !== 'object' || Array.isArray(where))
    throw new TypeError(`${table.name}: a where is an object or the query language.`);
  /* A computed column is no column of the row: a handler's db reads it as its expression (servedComputed); a `when`
     and every other where are judged by the row's stored columns, so one named there is refused, as a path is. */
  const declared = computedOf(table);
  const computedKeys = declared ? Object.keys(where).filter((key) => Object.hasOwn(declared, key) && !Object.hasOwn(table.kinds, key)) : [];
  if (computedKeys.length && !options.anyRows)
    throw new Error(`${table.name}: "${computedKeys[0]}" is a computed column, which a where names only in a handler's db.`);
  const rollups = rollupsOf(table);
  const rollupKeys = rollups ? Object.keys(where).filter((key) => Object.hasOwn(rollups, key) && !Object.hasOwn(table.kinds, key)) : [];
  if (rollupKeys.length && !options.rollups)
    throw new Error(`${table.name}: "${rollupKeys[0]}" is a rollup, which a where names only in a page's loader.`);
  /* A column tested against another table's rows (`customer_id: { in: { from: 'customer', where } }`) is carried as a
     condition of its own (`Condition.within`); the rest of the where is read as it would be without it. A path through
     a reference (`'customer_id.region': 'west'`) is that same test, written from the row's side. */
  const within: [string, InRowsValue][] = Object.entries(where).filter((entry): entry is [string, InRowsValue] => isInRows(entry[1]));
  const paths = Object.keys(where).filter((key) => key.includes('.'));
  if (within.length || paths.length) {
    if (!options.anyRows) {
      const said = within.length ? `"${within[0][0]}: { in: … }"` : `"${paths[0]}"`;
      throw new Error(`${table.name}: ${said} reads another table's rows, which only a handler's db reads.`);
    }
    within.push(...referencePaths(table, where as Record<string, unknown>, paths));
    const rest = compileWhere(
      table,
      Object.fromEntries(Object.entries(where).filter(([key, value]) => !isInRows(value) && !key.includes('.'))),
      now,
      [],
      me,
      options,
    );
    const tests = within.map(([column, value]) => compileInRows(table, column, value, now));
    if (rest.none || tests.some((test) => test === undefined)) return { filter: { groups: [] }, none: true, orderBy: [] };
    const added = tests as Condition[];
    return {
      ...rest,
      filter: { ...rest.filter, groups: rest.filter.groups.length ? rest.filter.groups.map((group) => [...group, ...added]) : [added] },
    };
  }
  /* An operator object is the page-side condition (engine/shared/pageWhere.ts), compiled by the one compiler into the
     language's text and read as text is: one vocabulary, the same refusals. A computed column's or rollup's key goes
     the same way, typed as its column would be, so its text is read where those names are resolved (compileAnyWhere). */
  if (
    computedKeys.length ||
    rollupKeys.length ||
    Object.values(where).some((value) => value !== null && typeof value === 'object' && !Array.isArray(value))
  ) {
    // An empty list matches nothing here too, as it does without an operator beside it; the rest is still read first,
    // so a column or operator that is not there is refused all the same.
    const empty = Object.entries(where).filter(([, value]) => Array.isArray(value) && !value.length);
    const meta =
      computedKeys.length || rollupKeys.length
        ? {
            ...table.meta,
            columns: [
              ...table.meta.columns,
              ...computedKeys.map((name) => ({
                name,
                type: COMPUTED_COLUMN_TYPE[declared![name].type],
                nullable: true,
                primaryKey: false,
              })),
              ...rollupKeys.map((name) => rollupColumnMeta(name, rollups![name])),
            ],
          }
        : table.meta;
    const compiled = compilePageWhere(
      empty.length ? Object.fromEntries(Object.entries(where).filter(([, value]) => !(Array.isArray(value) && !value.length))) : where,
      meta,
    );
    if ('error' in compiled) throw new Error(`${table.name}: ${compiled.error}`);
    for (const [column] of empty)
      if (!Object.hasOwn(table.kinds, column) && !computedKeys.includes(column) && !rollupKeys.includes(column))
        throw new Error(`${table.name}: "${column}" is not one of its columns.`);
    if (empty.length) return { filter: { groups: [] }, none: true, orderBy: [] };
    return compileWhere(table, compiled.text, now, [], me, options);
  }
  const conditions: Condition[] = [];
  let none = false;
  for (const [column, value] of Object.entries(where)) {
    if (!Object.hasOwn(table.kinds, column)) throw new Error(`${table.name}: "${column}" is not one of its columns.`);
    if (value === null) conditions.push({ column, op: 'isNull' });
    else if (Array.isArray(value)) {
      if (!value.length) none = true;
      else conditions.push({ column, op: 'in', value: value.map((item) => scalar(table, column, item)) as Array<string | number> });
    } else if (value !== undefined) conditions.push({ column, op: '=', value: scalar(table, column, value) });
  }
  return { filter: { groups: conditions.length ? [conditions] : [] }, none, orderBy: [] };
}

type InRowsValue = { readonly in: unknown };

/**
 * The paths of a where (`'customer_id.region': 'west'`) as the `in` each reference's columns make: one test per
 * reference, its columns judged together (`customer_id: { in: { from: 'customer', where: { region: 'west' } } }`). The
 * reference must be one of this table's to a table the handle reads, by its one key column, as an `in` selects it.
 */
function referencePaths(table: CommandTable, where: Record<string, unknown>, paths: readonly string[]): [string, InRowsValue][] {
  const by = new Map<string, Record<string, unknown>>();
  for (const path of paths) {
    const dot = path.indexOf('.');
    const column = path.slice(0, dot);
    const rest = path.slice(dot + 1);
    if (!column || !rest) throw new Error(`${table.name}: "${path}" is not a path; write it reference.column.`);
    if (rest.includes('.'))
      throw new Error(
        `${table.name}: "${path}" crosses more than one reference; a where's path crosses one, so read the rows between first.`,
      );
    let inner = by.get(column);
    if (!inner) by.set(column, (inner = {}));
    inner[rest] = where[path];
  }
  return [...by].map(([column, inner]) => {
    if (!Object.hasOwn(table.kinds, column)) throw new Error(`${table.name}: "${column}" is not one of its columns.`);
    const fk = table.declared?.foreignKeys.find(
      (key) => key.from.table === table.name && key.from.columns.length === 1 && key.from.columns[0] === column,
    );
    const reads = table.declared?.tables.map((each) => each.name) ?? [table.name];
    if (!fk)
      throw new Error(
        `${table.name}: "${column}.…" follows "${column}", which is not a reference to a table this handle reads (${reads.join(', ')}); declare the table it points at in read or write.`,
      );
    const target = table.declared!.tables.find((each) => each.name === fk.to.table);
    const key = target?.columns.filter((each) => each.primaryKey) ?? [];
    if (key.length !== 1 || key[0].name !== fk.to.columns[0])
      throw new Error(
        `${table.name}: "${column}.…" points at ${fk.to.table} by a column that is not its one key; read ${fk.to.table} first.`,
      );
    return [column, { in: { from: fk.to.table, where: inner } }];
  });
}
/* Any object naming `in` is the test, so a malformed one is refused as such rather than read as an operator. */
const isInRows = (value: unknown): value is InRowsValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'in');

/**
 * `column: { in: { from, where } }`: the column's value is the key of one of `from`'s rows that `where` matches. The
 * table must be one the handle declares, read as a direct read of it is — the same transaction, scope, row policy and
 * narrowing (the executor writes it as `column IN (SELECT key FROM from WHERE …)`). Its `where` judges that table's own
 * columns, one level down: another `in` there is refused by name. Undefined when the where matches no row at all.
 */
function compileInRows(table: CommandTable, column: string, value: InRowsValue, now: Date): Condition | undefined {
  if (!Object.hasOwn(table.kinds, column)) throw new Error(`${table.name}: "${column}" is not one of its columns.`);
  const test = value.in as { from?: unknown; where?: unknown } | null;
  const said = `"${column}: { in: … }"`;
  if (
    Object.keys(value).length !== 1 ||
    !test ||
    typeof test !== 'object' ||
    Array.isArray(test) ||
    Object.keys(test).some((key) => key !== 'from' && key !== 'where') ||
    typeof test.from !== 'string'
  )
    throw new Error(`${table.name}: ${said} is written { in: { from: 'table', where: { … } } } and stands alone.`);
  const from = test.from;
  const reads = table.declared?.tables.map((each) => each.name) ?? [table.name];
  const other = table.declared?.tables.find((each) => each.name === from);
  if (!other)
    throw new Error(
      `${table.name}: "${column}: { in: { from: '${from}' } }" reads ${from}, which is not among the tables this handle reads (${reads.join(', ')}); declare it in read or write.`,
    );
  const key = other.columns.filter((each) => each.primaryKey);
  if (key.length !== 1) throw new Error(`${table.name}: ${said} selects ${from}'s key, and ${from} has no key of exactly one column.`);
  if (test.where === null || typeof test.where !== 'object' || Array.isArray(test.where))
    throw new Error(`${table.name}: ${said} judges ${from}'s rows by an object where ({ column: value }).`);
  for (const [inner, given] of Object.entries(test.where))
    if (isInRows(given))
      throw new Error(`${table.name}: ${said} reads one level; "${inner}: { in: … }" inside it is refused, so read ${from}'s rows first.`);
  const rows: CommandTable = {
    name: from,
    key: [key[0].name],
    kinds: Object.fromEntries(other.columns.map((each) => [each.name, columnKind(each.type)])),
    meta: other,
    ...(table.zone ? { zone: table.zone } : {}),
  };
  const compiled = compileWhere(rows, test.where, now);
  if (compiled.none) return undefined;
  return { column, op: 'in', within: { table: from, ...(compiled.filter.groups.length ? { filter: compiled.filter } : {}) } };
}

/**
 * A where that asks about the rows pointing at this one (`any line where qty > 5`, `no payment`), read against the
 * tables the handle declares and no others: the child must be one of them, or the where is refused by name. The
 * test is carried as a condition (`Condition.any`) and written as an EXISTS where the read is executed, over the
 * child's own table, read as this table is — by the same transaction, under the same scope or none. A reference path
 * (`customer_id.name`) stays refused here, in the child's conditions too.
 */
function namesReferencePath(table: CommandTable, text: string): boolean {
  const plain = splitClauseTail(text).head.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ');
  for (const [, col] of plain.matchAll(/(?:^|[\s(])([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*/g)) {
    if (col && Object.hasOwn(table.kinds, col)) return true;
  }
  return false;
}

function compileAnyWhere(table: CommandTable, text: string, now: Date, allowRollups = false): Compiled {
  const world = table.declared;
  const reads = world?.tables.map((each) => each.name) ?? [table.name];
  const { head } = splitClauseTail(text);
  for (const found of anyConditions(head)) {
    const [, word, child] = ANY_CONDITION.exec(found.text) ?? [];
    if (child !== undefined && !reads.some((read) => read === child))
      throw new Error(
        `${table.name}: "${word} ${child}" asks about ${child}, which is not among the tables this handle reads (${reads.join(', ')}); declare it in read or write.`,
      );
  }
  /* The language reads this table's computed columns as names (each written as its expression, servedComputed) and,
     in a page loader's non-elevated reads, its served rollups too; a child's conditions read its stored columns. */
  const declared = computedOf(table);
  const computed = Object.fromEntries(Object.entries(declared ?? {}).filter(([name]) => !Object.hasOwn(table.kinds, name)));
  const rollups = allowRollups
    ? Object.fromEntries(Object.entries(rollupsOf(table) ?? {}).filter(([name]) => !Object.hasOwn(table.kinds, name)))
    : {};
  const bare = (meta: TableMeta): TableMeta => {
    const { rollups: _rollups, computed: _computed, ...rest } = meta;
    if (meta.name !== table.name) return rest;
    return {
      ...rest,
      ...(Object.keys(computed).length ? { computed } : {}),
      ...(Object.keys(rollups).length ? { rollups } : {}),
    };
  };
  const schema: DatabaseSchema = {
    label: table.name,
    dialect: 'sqlite',
    tables: (world?.tables ?? [table.meta]).map(bare),
    foreignKeys: world?.foreignKeys ?? [],
    readAt: '',
  };
  const parsed = parseViewQuery(schema, table.name, text, zonedNow(table.zone, now), { columnValues: false });
  if (parsed.errors.length) throw new Error(`${table.name}: ${parsed.errors.map((error) => error.message).join(' ')}`);
  if (parsed.columns.length) throw new Error(`${table.name}: a where names rows, not columns; leave out "show".`);
  /* A path inside `any` or `orderBy` stays refused; a 1-hop FK path on the base table lowers to Condition.within. */
  const own = (path: string): string => {
    if (path.includes('.'))
      throw new Error(`${table.name}: "${path}" is a path, and a condition here reads only ${table.name}'s own columns.`);
    return path;
  };
  const refTarget = (path: string): { column: string; inner: string; target: string } => {
    const dot = path.indexOf('.');
    const column = path.slice(0, dot),
      innerCol = path.slice(dot + 1);
    if (!column || !innerCol) throw new Error(`${table.name}: "${path}" is not a path; write it reference.column.`);
    if (innerCol.includes('.'))
      throw new Error(
        `${table.name}: "${path}" crosses more than one reference; a where's path crosses one, so read the rows between first.`,
      );
    const fk = world?.foreignKeys.find(
      (key) => key.from.table === table.name && key.from.columns.length === 1 && key.from.columns[0] === column,
    );
    if (!fk)
      throw new Error(
        `${table.name}: "${column}.…" follows "${column}", which is not a reference to a table this handle reads (${reads.join(', ')}); declare the table it points at in read or write.`,
      );
    const target = world!.tables.find((each) => each.name === fk.to.table);
    const key = target?.columns.filter((each) => each.primaryKey) ?? [];
    if (key.length !== 1 || key[0].name !== fk.to.columns[0])
      throw new Error(
        `${table.name}: "${column}.…" points at ${fk.to.table} by a column that is not its one key; read ${fk.to.table} first.`,
      );
    return { column, inner: innerCol, target: fk.to.table };
  };
  const used: Record<string, { type: ComputedType; expr: ComputedNode }> = {};
  let usesView = false;
  const isComputed = (name: string): boolean => Object.hasOwn(computed, name);
  const isRollup = (name: string): boolean => Object.hasOwn(rollups, name);
  const inner = (filter: Filter | undefined): void => {
    for (const group of filter?.groups ?? [])
      for (const c of group)
        if (isComputed(own(c.column)) || isRollup(c.column))
          throw new Error(
            `${table.name}: "${c.column}" is a ${isRollup(c.column) ? 'rollup' : 'computed column'}, which a where names of the row it reads, not inside "any".`,
          );
  };
  /* A condition on a computed column or a rollup: a plain computed column goes with the filter (`Filter.computed`),
     while a rollup (or a computed column that reads one) marks the read for `readView` / `readViewCount`. */
  const condition = (path: string): string => {
    const column = own(path);
    if (isRollup(column)) {
      usesView = true;
      return path;
    }
    if (!isComputed(column)) return path;
    const def = computed[column];
    if (allowRollups && def.reads.some((read) => isRollup(read))) {
      for (const read of def.reads) {
        if (read.includes('.'))
          throw new Error(
            `${table.name}: "${column}" reads "${read}" through a reference, and a where reads a computed column of the row's own columns.`,
          );
        if (!Object.hasOwn(table.kinds, read) && !isRollup(read))
          throw new Error(`${table.name}: "${column}" reads "${read}", which is not one of ${table.name}'s columns or rollups.`);
      }
      if (readsMe(def.expr))
        throw new Error(`${table.name}: "${column}" says "me", and a handler's where is handed no one; write actor.email.`);
      usesView = true;
      return path;
    }
    used[path] ??= servedComputed(table, path, def, now);
    return path;
  };
  const compared = (path: string, other: string): string => {
    if (isComputed(path) || isComputed(own(other)) || isRollup(path) || isRollup(other))
      throw new Error(`${table.name}: a computed column or rollup in a where is compared with a value, not with another column.`);
    return other;
  };
  const groups = parsed.filter.groups.map((group) => {
    const out: Condition[] = [];
    const refs = new Map<string, { target: string; conditions: Condition[] }>();
    for (const c of group) {
      if (c.any) {
        inner(c.any.filter);
        out.push({ column: c.path, op: c.op, any: c.any });
      } else if (c.path.includes('.')) {
        if (c.other !== undefined)
          throw new Error(`${table.name}: "${c.path}" is a path, and a path in a where is compared with a value, not another column.`);
        const ref = refTarget(c.path);
        const bucket = refs.get(ref.column) ?? { target: ref.target, conditions: [] };
        bucket.conditions.push({
          column: ref.inner,
          op: c.op,
          ...(c.value === undefined ? {} : { value: c.value }),
          ...(c.collation ? { collation: c.collation } : {}),
        });
        refs.set(ref.column, bucket);
      } else {
        out.push({
          column: condition(c.path),
          op: c.op,
          ...(c.value === undefined ? {} : { value: c.value }),
          ...(c.collation ? { collation: c.collation } : {}),
          ...(c.other === undefined ? {} : { other: compared(c.path, c.other) }),
        });
      }
    }
    for (const [column, ref] of refs) out.push({ column, op: 'in', within: { table: ref.target, filter: { groups: [ref.conditions] } } });
    return out;
  });
  return {
    filter: { groups, ...(Object.keys(used).length ? { computed: used } : {}) },
    none: false,
    orderBy: parsed.orderBy.map((order) => {
      if (isComputed(own(order.path)) || isRollup(order.path))
        throw new Error(
          `${table.name}: "${order.path}" is a ${isRollup(order.path) ? 'rollup' : 'computed column'}, and a handler's read is ordered by its columns.`,
        );
      return { column: order.path, direction: order.direction };
    }),
    ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
    ...(usesView ? { view: true as const } : {}),
  };
}

function scalar(table: CommandTable, column: string, value: unknown): string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  throw new TypeError(`${table.name}.${column}: a where compares text, numbers and booleans.`);
}

/** The filter naming one row by its key. */
export const keyFilter = (key: Readonly<Record<string, string | number>>): Filter => ({
  groups: [Object.entries(key).map(([column, value]) => ({ column, op: '=' as const, value }))],
});

/**
 * A key as a request or a handler spells it, made exact: an integer column
 * takes a safe integer or its canonical digits (an id past 2^53 stays its
 * digits and is never rounded into another row); `'01'`, `'1e0'` and `' 1'`
 * name no row. Undefined when the spelling names none.
 */
export function canonicalKey(
  table: Pick<CommandTable, 'key' | 'kinds'>,
  key: Readonly<Record<string, unknown>>,
): Record<string, string | number> | undefined {
  const exact: Record<string, string | number> = {};
  for (const column of table.key) {
    const value = key[column];
    if (table.kinds[column] === 'number') {
      if (typeof value === 'number' && Number.isSafeInteger(value)) exact[column] = value;
      else if (typeof value === 'string' && /^(0|-?[1-9][0-9]{0,39})$/.test(value))
        exact[column] = Number.isSafeInteger(Number(value)) ? Number(value) : value;
      else return undefined;
    } else if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) exact[column] = value;
    else return undefined;
  }
  return exact;
}

/** A row as the handle hands it out: a boolean column reads true or false on every engine; frozen. */
export function normalizeRow(table: CommandTable, row: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const copy: Record<string, unknown> = { ...row };
  for (const [column, kind] of Object.entries(table.kinds)) {
    if (kind === 'boolean' && (copy[column] === 0 || copy[column] === 1)) copy[column] = copy[column] === 1;
  }
  /* A JSON column reads as its value on every engine: node-pg parses jsonb,
     SQLite hands back the text. */
  for (const column of table.meta.columns) {
    if (!isJsonType(column.type) || typeof copy[column.name] !== 'string') continue;
    try {
      copy[column.name] = JSON.parse(copy[column.name] as string);
    } catch {
      // Text that is not JSON stays the text it is.
    }
  }
  return Object.freeze(copy);
}

/* ---------- sums, groups and pages: the work ---------- */

/** The most groups `.limit(n)` asks for, and the most rows `iterate` reads in one command: the reads' own ceiling. */
const MOST_ROWS = 100_000;
/** The page `iterate` asks for after `read` rows: never more than the bound leaves, so the walk never yields past it. */
export const iterateSize = (size: unknown, read: number, bound: number = MOST_ROWS): unknown =>
  typeof size === 'number' && Number.isSafeInteger(size) && size >= 1 ? Math.min(size, Math.max(bound - read, 1)) : size;
/** The largest page. */
const MOST_PAGE = 1000;
const MEASURE_WORDS: readonly MeasureWord[] = ['count', 'sum', 'avg', 'min', 'max'];
const PERIODS: readonly DateUnit[] = ['hour', 'day', 'week', 'month', 'quarter', 'year', 'weekday'];
const ANSWER_NAME = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;
/* Types whose total or order the engine does not keep exact: money comes back formatted, JSON and bytes not as compared. */
const NOT_SUMMED = /money|json|xml|bytea|blob|binary|interval|array|\[\]/i;

/* A handler's misuse of its handle: refused, and told to the operator first as the App author's to fix
   (refusal.ts authorFault); the caller hears the fixed sentence. */
function authorMistake(message: string): never {
  throw authorFault(new BusinessCommandExecutionError('invalid_result'), message);
}

/* A write's words for its notices: a few short named texts, said once and kept nowhere but sealed on their way. */
const WORD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
function wordsOf(name: string, written: WriteOptions | undefined): Readonly<Record<string, string>> | undefined {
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

/*
 * What a handler's keys and measures ask, checked against the table's own columns before anything is read: a
 * measure is a word and one of this table's columns, a key a column or a date column's period. Read
 * structurally, not by identity, since a handler may import a second copy of this module (commandErrors.ts).
 */
function planAggregate(table: CommandTable, keys: readonly unknown[], given: unknown): AggregatePlan {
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

/* ---------- the handle ---------- */

type Reader = Pick<WriteTransaction, 'query' | 'count' | 'aggregate' | 'cte'>;
interface CommandDbOptions {
  readonly tx: Reader | WriteTransaction;
  readonly catalog: CommandCatalog;
  readonly read: readonly string[];
  /** Tables with insert, update and remove. Empty for a read-only handle. */
  readonly write: readonly string[];
  /** The revision column `update` bumps on any table that has it. */
  readonly versionField?: string;
  /** A conflict on this table's row names the row's key. */
  readonly target?: string;
  /** The command's `maxChanges`: the most rows one insertMany or updateWhere takes; absent, DEFAULT_CAP. */
  readonly changeCap?: number;
  readonly now: () => Date;
  /** The file resources among `write`, by local name: their rows take bytes through `insertFile`. */
  readonly files?: ReadonlyMap<string, AppFileRule>;
  /** The file resources among `read` and `write`, by local name: what `readFile` reads, and the most one hands over. */
  readonly fileReads?: ReadonlyMap<string, AppFileRule>;
  /** Whose bucket objects a row read here may name: the command's App, and its tenant (files/fileStorage.ts). */
  readonly fileScope?: FileScope;
  /** Puts a new file's bytes in its resource's bucket before the row is written, and gives the row's values naming
      the object (files/fileStorage.ts); the caller deletes the object if the transaction rolls back. */
  /** Work to start once the command has committed (a public picture's pre-made copies); never run on a rollback. */
  readonly afterCommit?: (run: () => void) => void;
  readonly placeFile?: (rule: AppFileRule, values: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Told of each file insertFile stored, by its table and the bytes it was given (a held file must be one). */
  readonly stored?: (table: string, data: Uint8Array) => void;
  /** What a constant (`now`, `today`, `me`) writes to a column; absent, a constant is refused. */
  readonly constant?: (table: CommandTable, column: ColumnMeta, word: WriteConstant['auto']) => Promise<Value>;
  /** The file bytes this run read before its handler (its lookup's `files.read` and `readFile`): readFile's budget starts there. */
  readonly fileRead?: number;
  /** The App's `choose`, as this request proved it (app/appChoices.ts): what `chosen.<name>` in a where reads. */
  readonly chosen?: Readonly<Record<string, string | number | null>>;
  /** The computed columns and rollups each table's `.with` may ask for, by local table name: a loader's declared reads. */
  readonly derived?: Readonly<Record<string, readonly string[]>>;
  /** Tables of `read` elevated above the reader (`defineLoader({ elevate })`): read by stored columns only, never as a view. */
  readonly elevated?: ReadonlySet<string>;
  /** Reads rows with derived names beside them or under a rollup filter, in one statement (pageLoaderRun.ts); absent, `.with` is refused. */
  readonly readDerived?: (request: {
    readonly table: string;
    readonly names: readonly string[];
    readonly filter: Filter;
    readonly orderBy: readonly { column: string; direction: 'asc' | 'desc' }[];
    readonly limit: number;
  }) => Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
  /** Counts rows under a rollup filter, in one statement (pageLoaderRun.ts); absent, only stored/inline computed columns count. */
  readonly countDerived?: (request: { readonly table: string; readonly filter: Filter }) => Promise<number>;
}

const isConstant = (value: unknown): value is WriteConstant =>
  !!value &&
  typeof value === 'object' &&
  Object.keys(value).length === 1 &&
  ['now', 'today', 'me'].includes((value as { auto?: unknown }).auto as string);

/* Each constant replaced by what it means now, in its column's format; undefined keys omitted; the rest as given. */
async function withConstants(
  table: CommandTable,
  values: Record<string, unknown>,
  options: CommandDbOptions,
): Promise<Record<string, unknown>> {
  let out: Record<string, unknown> | undefined;
  for (const [column, value] of Object.entries(values)) {
    if (value === undefined) {
      out ??= { ...values };
      delete out[column];
      continue;
    }
    if (!isConstant(value)) continue;
    const meta = table.meta.columns.find((candidate) => candidate.name === column);
    if (!meta) throw new Error(`${table.name}: "${column}" is not one of its columns.`);
    if (!options.constant) throw new Error(`${table.name}: "${column}" is ${value.auto}, which this handle cannot write.`);
    out ??= { ...values };
    out[column] = await options.constant(table, meta, value.auto);
  }
  return out ?? values;
}

/** The most file bytes one command reads, all its reads together: its lookup's `files.read` and
    `sources.<source>.<file>.readFile`, and its handler's `readFile` (`fileRead` starts the handler where the lookup
    stopped). A loop over rows that reads each one's file
    is refused here rather than filling the server's memory. A fixed bound, not a setting. */
export const COMMAND_FILE_READ_MOST = 50 * 1024 * 1024;

const sizeOf = (bytes: number) => `${Math.ceil((bytes / 1024 / 1024) * 10) / 10} MB`;

/** What one command run has read so far, across all its handles: its lookup's and its handler's. */
export interface FileReadBudget {
  read: number;
}

/**
 * One row's kept file (http/fileRows.ts), read through `reader`: the handler's transaction for `db.<file>.readFile`,
 * the lookup's scoped reader for `sources.<source>.<file>.readFile`, so its grants, row policy and tenant are that
 * reader's and the row is located there before any object is opened. The object's key is the row's, never the
 * caller's, and a row naming an object outside this App, tenant and resource reads as no file at all. Held to the
 * resource's maxBytes and to what this run may still read of its one budget.
 */
export async function readKeptFile(
  reader: Pick<WriteTransaction, 'query'>,
  options: Readonly<{
    name: string;
    verb: string;
    /** Where a row it takes was read, for the words when it is given neither a row nor a key. */
    via: string;
    table: CommandTable;
    rule: AppFileRule;
    scope: FileScope | undefined;
    budget: FileReadBudget;
  }>,
  given: unknown,
) {
  const { name, verb, table, rule, budget } = options;
  const keyOf = (row: Record<string, unknown>) => {
    const key = table.key.length ? canonicalKey(table, row) : undefined;
    if (!key) throw new Error(`${name}: the row carries no key; pass a row read through ${options.via}.`);
    return key;
  };
  const key =
    given !== null && typeof given === 'object'
      ? keyOf(given as Record<string, unknown>)
      : (typeof given === 'string' || typeof given === 'number') && table.key.length === 1
        ? (canonicalKey(table, { [table.key[0]]: given }) ?? refuse('not_found'))
        : authorMistake(`${name}: ${verb} takes a row read through ${options.via}, or its key (${table.key.join(', ')}).`);
  // Whose objects a row may name is the run's to say; without it, no row's object is anyone's to read.
  const scope = options.scope;
  if (!scope) throw new Error(`${name}: ${verb} was asked outside a command run that says whose files it reads.`);
  const found = await readFileRow(reader, table.meta, rule, key, undefined, scope);
  if ('error' in found) return found.status === 404 ? refuse('not_found') : authorMistake(`${name}: ${found.error}`);
  const held = (size: number) => {
    if (size > rule.maxBytes)
      authorMistake(`${name}: this file is ${sizeOf(size)}; ${verb} hands over at most the resource's ${sizeOf(rule.maxBytes)}.`);
    if (budget.read + size > COMMAND_FILE_READ_MOST)
      authorMistake(
        `${name}: one command reads at most ${sizeOf(COMMAND_FILE_READ_MOST)} of files; this one has read ${sizeOf(budget.read)} ` +
          `and this file is ${sizeOf(size)}. Read fewer in one command, or move the rest to a job.`,
      );
  };
  let data: Uint8Array;
  if ('bytes' in found) data = found.bytes;
  else {
    // Refused before the bytes are fetched where the row says how many there are.
    if (found.size !== undefined) held(found.size);
    /* And whatever the row says, no more is fetched than this read may hand over: a row with no size column, or
       one that understates its object, would otherwise pull the whole object into memory before it is refused. */
    const read =
      (await found.bucket.bytesAtMost(found.object, Math.min(rule.maxBytes, COMMAND_FILE_READ_MOST - budget.read))) ?? refuse('not_found');
    if ('over' in read) {
      held(read.over);
      throw new Error(`${name}: ${verb} fetched past what it may hand over.`);
    }
    data = read.bytes;
  }
  held(data.byteLength);
  budget.read += data.byteLength;
  const file: CommandFile = Object.freeze({
    name: found.name,
    type: found.claimed || 'application/octet-stream',
    size: data.byteLength,
    data,
  });
  return { file, key, stored: 'object' in found ? { bucket: found.bucket, object: found.object } : undefined };
}

/** Internal symbol storing the transaction's scoped `CteRunner` on a `createCommandDb` object. */
const CTE_RUNNER = Symbol('mistri.cte.runner');

/** Returns the scoped `CteRunner` bound to a `createCommandDb` handle object. */
export function cteOf(db: object): CteRunner {
  const runner = (db as Record<symbol, unknown>)[CTE_RUNNER];
  if (typeof runner !== 'function') throw new Error('This command/loader context does not have a CTE runner.');
  return runner as CteRunner;
}

/** The `db` of one command run: a frozen object of table handles, exactly the footprint's. */
export function createCommandDb(options: CommandDbOptions): Readonly<Record<string, ReadTable<UntypedRow> | WriteTable<UntypedRow>>> {
  const handles: Record<string, ReadTable<UntypedRow> | WriteTable<UntypedRow>> = {};
  const budget: FileReadBudget = { read: options.fileRead ?? 0 };
  const names = new Set([...options.read, ...options.write]);
  for (const name of names) {
    const table = options.catalog[name];
    if (!table) throw new Error(`The command's catalog has no table "${name}".`);
    /* What an `any`/`no` may ask about is what this handle declares, whatever else the catalog holds. */
    const declared = table.declared && {
      tables: table.declared.tables.filter((each) => names.has(each.id)),
      foreignKeys: table.declared.foreignKeys.filter((fk) => names.has(fk.from.table) && names.has(fk.to.table)),
    };
    handles[name] = tableHandle(declared ? { ...table, declared } : table, options.write.includes(name), options, budget, handles);
  }
  const cteRunner = createCteRunner(options.tx, DEFAULT_CAP, (tableName, where) => {
    const tbl = options.catalog[tableName];
    return tbl ? compileWhere(tbl, where, options.now(), [], undefined, HANDLE).filter : { groups: [] };
  });
  Object.defineProperty(handles, CTE_RUNNER, { value: cteRunner, enumerable: false, configurable: false });
  return Object.freeze(handles);
}

function compileJoinedWhere(where: Record<string, unknown>, knownAliases: ReadonlySet<string>, baseTable: CommandTable, now: Date): Filter {
  const conditions: Condition[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    const dot = key.indexOf('.');
    const isAlias = dot > 0 && knownAliases.has(key.slice(0, dot));
    if (!isAlias && Object.hasOwn(baseTable.kinds, key)) {
      const compiled = compileWhere(baseTable, { [key]: value }, now, [], undefined, HANDLE);
      if (compiled.filter.groups[0]?.length) conditions.push(...compiled.filter.groups[0]);
      continue;
    }
    if (!isAlias) authorMistake(`${baseTable.name}: unknown column or CTE alias "${key}" in joined where.`);
    if (value === null) {
      conditions.push({ column: key, op: 'isNull' });
    } else if (Array.isArray(value)) {
      conditions.push({ column: key, op: 'in', value: value as Array<string | number> });
    } else if (typeof value === 'object') {
      for (const [op, rhs] of Object.entries(value as Record<string, unknown>)) {
        if (rhs === undefined) continue;
        if (op === 'not') {
          conditions.push(rhs === null ? { column: key, op: 'isNotNull' } : { column: key, op: '!=', value: rhs as string | number });
        } else if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
          const map = { gt: '>', gte: '>=', lt: '<', lte: '<=' } as const;
          conditions.push({ column: key, op: map[op], value: rhs as string | number });
        } else if (op === 'contains' || op === 'startsWith' || op === 'endsWith') {
          conditions.push({ column: key, op, value: String(rhs) });
        } else {
          authorMistake(`${baseTable.name}: unsupported operator "${op}" on "${key}".`);
        }
      }
    } else {
      conditions.push({ column: key, op: '=', value: value as string | number | boolean });
    }
  }
  return { groups: conditions.length ? [conditions] : [] };
}

function tableHandle(
  table: CommandTable,
  writable: boolean,
  options: CommandDbOptions,
  budget: FileReadBudget = { read: 0 },
  // The run's other handles, filled by the time a handler calls: where moveFile writes.
  peers: Readonly<Record<string, ReadTable<UntypedRow> | WriteTable<UntypedRow>>> = {},
): ReadTable<UntypedRow> | WriteTable<UntypedRow> {
  const { tx, now } = options;
  const name = table.name;
  /* No one is signed in to a handler's where (`me` stays refused), but the request's choices are its to read. */
  const who: QueryPerson | undefined = options.chosen ? { email: null, chosen: options.chosen } : undefined;
  const canView = Boolean(options.readDerived) && !options.elevated?.has(name);
  const handleOptions = canView ? Object.freeze({ anyRows: true, rollups: true }) : HANDLE;
  const resolveOneHopFk = (path: string) => {
    const parts = path.split('.');
    if (parts.length !== 2 || !Object.hasOwn(table.kinds, parts[0]!)) return undefined;
    const fk = table.declared?.foreignKeys.find(
      (edge) => edge.from.table === table.name && edge.from.columns.length === 1 && edge.from.columns[0] === parts[0],
    );
    const target = fk ? table.declared?.tables.find((each) => each.name === fk.to.table) : undefined;
    if (!fk || !target || !target.columns.some((c) => c.name === parts[1])) return undefined;
    return { fkCol: parts[0]!, target: target.name, targetPk: fk.to.columns[0]!, targetCol: parts[1]! };
  };
  const rows = async (
    compiled: Compiled,
    limit: number,
    orderBy = compiled.orderBy,
    withNames: readonly string[] = [],
    columns?: readonly string[],
  ): Promise<UntypedRow[]> => {
    if (compiled.none) return [];
    if (withNames.length || compiled.view) {
      if (compiled.filter.groups.flat().some((condition) => condition.any || condition.within))
        authorMistake(
          `${name}: a read ${withNames.length ? 'with .with' : 'naming a rollup'} takes a where over the row's own columns, computed columns and rollups, not "any" or "in".`,
        );
      const found = await options.readDerived!({ table: name, names: withNames, filter: compiled.filter, orderBy, limit });
      const normalized = found.rows.map((row) => normalizeRow(table, row) as UntypedRow);
      return columns ? normalized.map((r) => projectRow(r, [...columns, ...withNames]) as UntypedRow) : normalized;
    }
    const dottedOrders = orderBy.filter((o) => o.column.includes('.'));
    if (dottedOrders.length) {
      if (typeof tx.cte !== 'function') authorMistake(`${name}: ordering by a joined path requires a SQL source.`);
      const joinMap = new Map<string, { target: string; alias: string; on: readonly [string, string] }>();
      const mappedOrder = orderBy.map((o) => {
        if (!o.column.includes('.')) return o;
        const hop = resolveOneHopFk(o.column);
        if (!hop) authorMistake(`${name}: orderBy "${o.column}" does not follow a declared 1-hop reference.`);
        const alias = `__ord_${hop.fkCol}`;
        if (!joinMap.has(alias)) joinMap.set(alias, { target: hop.target, alias, on: [hop.fkCol, hop.targetPk] });
        return { column: `${alias}.${hop.targetCol}`, direction: o.direction };
      });
      const selectCols = (columns?.length ? columns : Object.keys(table.kinds)).map((col) => ({ column: col, alias: col }));
      const cteResult = await tx.cte({
        with: [],
        query: {
          from: name,
          joins: [...joinMap.values()].map((j) => ({ target: j.target, alias: j.alias, kind: 'left' as const, on: j.on })),
          ...(compiled.filter.groups.length ? { filter: compiled.filter } : {}),
          select: selectCols,
          orderBy: mappedOrder,
          limit,
        },
      });
      return cteResult.rows.map((row) => normalizeRow(table, row) as UntypedRow);
    }
    const result = await tx.query({
      table: name,
      filter: compiled.filter,
      ...(columns?.length ? { columns: [...columns] } : {}),
      limit,
      offset: 0,
      ...(orderBy.length ? { orderBy } : {}),
    });
    return result.rows.map((row) => normalizeRow(table, row) as UntypedRow);
  };
  const keyOf = (row: unknown): Record<string, string | number> => {
    const record = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
    const key = table.key.length ? canonicalKey(table, record) : undefined;
    if (!key) throw new Error(`${name}: the row carries no key; pass a row read through db.${name}.`);
    return key;
  };
  const stale = (key: Record<string, string | number>) => refuse('stale_record', name === options.target ? { key } : undefined);
  /* Every where a query has been given must hold, as one: their groups multiplied out (an AND of two ORs), the order and
     the limit of each kept. */
  type Part = { readonly where: unknown; readonly values: readonly unknown[] };
  const compileParts = (parts: readonly Part[]): Compiled => {
    const compiled = parts.map((part) => compileWhere(table, part.where, now(), part.values, who, handleOptions));
    if (compiled.length === 1) return compiled[0];
    const filled = compiled.map((each) => each.filter.groups).filter((groups) => groups.length);
    const groups = filled.reduce<Condition[][]>((all, next) => all.flatMap((left) => next.map((right) => [...left, ...right])), [[]]);
    const limits = compiled.flatMap((each) => (each.limit === undefined ? [] : [each.limit]));
    const computed = Object.assign({}, ...compiled.map((each) => each.filter.computed ?? {}));
    return {
      filter: { groups: filled.length ? groups : [], ...(Object.keys(computed).length ? { computed } : {}) },
      none: compiled.some((each) => each.none),
      orderBy: compiled.flatMap((each) => each.orderBy),
      ...(limits.length ? { limit: Math.min(...limits) } : {}),
      ...(compiled.some((each) => each.view) ? { view: true as const } : {}),
    };
  };
  const queryOver = (parts: Part[]): Query<UntypedRow> => {
    const order: { column: string; direction: 'asc' | 'desc' }[] = [];
    const withNames: string[] = [];
    let selectedCols: string[] | undefined;
    let includeSpec: DbIncludeSpec | undefined;
    let cap: number | undefined;
    const run = async (limit?: number): Promise<UntypedRow[]> => {
      const compiled = compileParts(parts);
      const bound = limit ?? cap ?? compiled.limit;
      const extraCols = neededColumnsForInclude(table, includeSpec);
      const fetchCols = selectedCols ? [...new Set([...selectedCols, ...extraCols])] : undefined;
      const found = await rows(compiled, bound ?? DEFAULT_CAP + 1, [...compiled.orderBy, ...order], withNames, fetchCols);
      if (bound === undefined && found.length > DEFAULT_CAP) {
        throw new Error(`${name}: more than ${DEFAULT_CAP} rows match; say how many with .limit(n).`);
      }
      return (await hydrateDbIncludes(
        table,
        found,
        includeSpec,
        peers as Readonly<Record<string, PeerReadHandle>>,
        selectedCols,
      )) as UntypedRow[];
    };
    /* Sums and groups: every row the where matches, so the rows' own order and limit mean nothing here; the
         groups have their own, after aggregate(). */
    const measured = async (
      keys: readonly unknown[],
      given: unknown,
      grouped: boolean,
      groupOrder: readonly { name: string; direction: 'asc' | 'desc' }[] = [],
      groupCap?: number,
    ): Promise<Readonly<Record<string, unknown>>[]> => {
      if (order.length || cap !== undefined)
        authorMistake(`${name}: .orderBy and .limit order and count rows, and an aggregate reads every row its where matches.`);
      if (withNames.length) authorMistake(`${name}: .with goes with a read of rows; a sum or a group measures the columns themselves.`);
      const plan = planAggregate(table, keys, given);
      const compiled = compileParts(parts);
      if (compiled.orderBy.length || compiled.limit !== undefined)
        authorMistake(`${name}: an aggregate's where says which rows; leave "sort" and "limit" out of it.`);
      if (asksAboutRows(compiled.filter))
        authorMistake(
          `${name}: a sum or a group reads rows by their own columns; read the rows with an "any"/"no" or an "in" where, or count them.`,
        );
      if (compiled.view)
        authorMistake(`${name}: a sum or a group reads rows by their own columns; read the rows with a rollup where, or count them.`);
      const orderBy = groupOrder.map((o) => ({ name: plan.orderName(o.name), direction: o.direction }));
      if (compiled.none) return grouped ? [] : [plan.decode({})];
      /* Fail closed: a transaction that cannot say an aggregate under its scope (an HTTP source, a facade that
           does not carry one) has none, and nothing here reads the rows to add them up instead. */
      if (typeof tx.aggregate !== 'function') return authorMistake(`${name}: this command's source cannot sum or group rows.`);
      const result = await tx.aggregate({
        table: name,
        filter: compiled.filter,
        by: plan.by,
        measures: plan.measures(new Set(orderBy.map((o) => o.name))),
        ...(orderBy.length ? { orderBy } : {}),
        limit: grouped ? (groupCap ?? DEFAULT_CAP + 1) : 1,
      });
      if (grouped && groupCap === undefined && result.rows.length > DEFAULT_CAP)
        authorMistake(`${name}: more than ${DEFAULT_CAP} groups; say how many with .limit(n).`);
      return result.rows.map((row) => plan.decode(row));
    };
    /* A page: the key appended to the order so it is total, the boundary an AND on the where, so every scope and
         grant beneath checks it as it checks the where (keysetPage.ts). */
    const pageOrder = (compiled: Compiled): { column: string; direction: 'asc' | 'desc' }[] => {
      if (cap !== undefined || compiled.limit !== undefined)
        authorMistake(`${name}: a page's size says how many rows; leave out the limit.`);
      if (!table.key.length) authorMistake(`${name}: has no primary key, so a page cannot say where it ends.`);
      const paged = [...compiled.orderBy, ...order];
      if (new Set(paged.map((o) => o.column)).size !== paged.length) authorMistake(`${name}: a page orders by each column once.`);
      for (const column of table.key) if (!paged.some((o) => o.column === column)) paged.push({ column, direction: 'asc' });
      for (const o of paged) {
        const meta = table.meta.columns.find((column) => column.name === o.column);
        /* NULL sorts first on SQLite and last on PostgreSQL, so a boundary past an empty value would mean a
             different row on each: a page orders by columns that always hold one. */
        if (meta?.nullable && !meta.primaryKey)
          authorMistake(
            `${name}: a page orders by columns that are never empty, and "${o.column}" can be; order by the key or a NOT NULL column.`,
          );
      }
      if (!keysetOrder(table.meta, paged, 'sqlite'))
        authorMistake(
          `${name}: a page orders by columns read back exactly as stored, and ${paged.map((o) => o.column).join(', ')} are not all.`,
        );
      return paged;
    };
    const page = async (after: unknown, size: unknown): Promise<Page<UntypedRow>> => {
      if (withNames.length) authorMistake(`${name}: .with goes with a read of rows, not a page of them.`);
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > MOST_PAGE)
        authorMistake(`${name}: a page's size is a whole number from 1 to ${MOST_PAGE}.`);
      const compiled = compileParts(parts);
      const paged = pageOrder(compiled);
      let filter = compiled.filter;
      if (after !== undefined) {
        /* A position, not a capability: whoever asks reads the page past it under their own scope. One that names
             other columns than the order is the caller's input, refused as such. */
        const boundary = after as Record<string, unknown> | null;
        if (
          !boundary ||
          typeof boundary !== 'object' ||
          Array.isArray(boundary) ||
          Object.keys(boundary).length !== paged.length ||
          paged.some((o) => !Object.hasOwn(boundary, o.column)) ||
          Object.values(boundary).some(
            (value) => typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value)),
          )
        )
          return refuse('invalid_input');
        const tail = keysetAfter(table.meta, paged, boundary as Boundary, 'sqlite');
        if (!tail) return refuse('invalid_input');
        filter = { ...compiled.filter, groups: continueGroups(compiled.filter.groups, tail) as Condition[][] };
      }
      const extraCols = neededColumnsForInclude(table, includeSpec);
      const orderCols = paged.map((o) => o.column);
      const fetchCols = selectedCols ? [...new Set([...selectedCols, ...extraCols, ...orderCols])] : undefined;
      const found = await rows(
        { filter, none: compiled.none, orderBy: [], ...(compiled.view ? { view: true } : {}) },
        (size as number) + 1,
        paged,
        [],
        fetchCols,
      );
      const shown = found.slice(0, size as number);
      const last = shown.at(-1);
      const next =
        found.length > shown.length && last
          ? Object.freeze(Object.fromEntries(paged.map((o) => [o.column, last[o.column] as string | number | boolean])))
          : undefined;
      const hydrated = (await hydrateDbIncludes(
        table,
        shown,
        includeSpec,
        peers as Readonly<Record<string, PeerReadHandle>>,
        selectedCols,
      )) as UntypedRow[];
      return next ? { rows: hydrated, next } : { rows: hydrated };
    };
    const query: Query<UntypedRow> & { [CTE_SPEC]?: () => import('@mistriwork/engine/adapters/adapter.js').CteQuerySpec } = {
      [CTE_SPEC]() {
        const compiled = compileParts(parts);
        const allOrder = [...compiled.orderBy, ...order];
        return {
          from: name,
          ...(compiled.filter.groups.length ? { filter: compiled.filter } : {}),
          ...(selectedCols?.length ? { select: selectedCols.map((col) => ({ column: col, alias: col })) } : {}),
          ...(allOrder.length ? { orderBy: allOrder } : {}),
          ...(cap !== undefined ? { limit: cap } : compiled.limit !== undefined ? { limit: compiled.limit } : {}),
        };
      },
      where(more) {
        parts.push({ where: more, values: [] });
        return query;
      },
      select(...columns) {
        selectedCols = validateSelect(table, columns as readonly string[]);
        return query as never;
      },
      include(spec) {
        includeSpec = includeSpec ? { ...includeSpec, ...spec } : { ...spec };
        return query as never;
      },
      orderBy(column, direction = 'asc') {
        if (!Object.hasOwn(table.kinds, column) && !resolveOneHopFk(column)) {
          throw new Error(`${name}: "${column}" is not one of its columns or a declared 1-hop reference path.`);
        }
        order.push({ column, direction: direction === 'desc' ? 'desc' : 'asc' });
        return query;
      },
      limit(count) {
        if (!Number.isSafeInteger(count) || count < 1) throw new RangeError(`${name}: a limit is a positive whole number.`);
        cap = count;
        return query;
      },
      with(...names) {
        if (!canView)
          authorMistake(
            `${name}: .with reads a computed column or rollup, which a page's loader does on a non-elevated table; a command's db reads stored columns.`,
          );
        for (const each of names as readonly unknown[]) {
          const allowed = options.derived?.[name];
          if (typeof each !== 'string' || !allowed?.includes(each))
            authorMistake(
              `${name}: ${typeof each === 'string' ? `"${each}"` : 'a name'} is not declared; list '${name}.${typeof each === 'string' ? each : '<name>'}' in the loader's reads` +
                `${allowed?.length ? ` (it declares ${allowed.join(', ')})` : ''}.`,
            );
          if (!withNames.includes(each)) withNames.push(each);
        }
        return query as never;
      },
      first: async () => (await run(1))[0],
      sum: async (column) => (await measured([], { total: sum(column) }, false))[0].total as string | number,
      aggregate: async (measures) => (await measured([], measures, false))[0] as never,
      groupBy(...keys) {
        return {
          aggregate(measures) {
            const groupOrder: { name: string; direction: 'asc' | 'desc' }[] = [];
            let groupCap: number | undefined;
            const grouped: Grouped<never> & { [CTE_SPEC]?: () => import('@mistriwork/engine/adapters/adapter.js').CteQuerySpec } = {
              [CTE_SPEC]() {
                const compiled = compileParts(parts);
                const plan = planAggregate(table, keys, measures);
                const cteBy = keys.map((k) => {
                  if (typeof k === 'string') return { name: k, column: k };
                  const p = k as Period;
                  return { name: p.column, column: p.column, bucket: p.period };
                });
                const cteMeasures: AggregateMeasure[] = Object.entries(measures as Record<string, Measure>).map(([alias, m]) => ({
                  name: alias,
                  fn: m.measure,
                  ...(m.column !== undefined ? { column: m.column } : {}),
                }));
                /* Ensure plan validation ran for every measure/key. */
                void plan;
                return buildGroupedCteSpec(
                  name,
                  compiled.filter,
                  cteBy,
                  cteMeasures,
                  groupOrder.map((o) => ({ column: o.name, direction: o.direction })),
                  groupCap,
                );
              },
              orderBy(answer, direction = 'asc') {
                groupOrder.push({ name: answer, direction: direction === 'desc' ? 'desc' : 'asc' });
                return grouped;
              },
              limit(count) {
                if (!Number.isSafeInteger(count) || count < 1 || count > MOST_ROWS)
                  authorMistake(`${name}: a limit on groups is a whole number from 1 to ${MOST_ROWS}.`);
                groupCap = count;
                return grouped;
              },
              // eslint-disable-next-line unicorn/no-thenable -- read when awaited, after the chain is written, as a query is.
              then: (resolve, reject) => measured(keys, measures, true, groupOrder, groupCap).then(resolve as never, reject),
            };
            return grouped;
          },
        };
      },
      page: (options) => page(options?.after, options?.size),
      async *iterate(options) {
        const size = options?.size;
        let after: Boundary | undefined;
        let read = 0;
        for (;;) {
          const next = await page(after, iterateSize(size, read));
          read += next.rows.length;
          yield* next.rows;
          if (!next.next) return;
          /* The bound is on what one command holds the writer for: past it, a walk pages across commands, its
               place kept by a workflow (docs: commands). Refused, never cut short. */
          if (read >= MOST_ROWS)
            authorMistake(`${name}: iterate reads at most ${MOST_ROWS} rows in one command; page across commands with .page({ after }).`);
          after = next.next;
        }
      },
      // Awaiting the query runs it: `await db.vehicle.where(...).limit(5)` reads once, after the chain is written.
      // eslint-disable-next-line unicorn/no-thenable -- the lazy thenable is the query's whole interface.
      then: (resolve, reject) => run().then(resolve, reject),
    };
    return query;
  };
  /* One row's file, through this command's transaction (http/fileRows.ts): its grants, row policy and tenant are the
     reader's. The row's key and object come back for moveFile. */
  const fileOf = async (given: unknown, verb: 'readFile' | 'moveFile') => {
    const rule = options.fileReads?.get(name);
    if (!rule) throw new Error(`${name}: ${verb} reads a file resource this command reads, and ${name} is not one here.`);
    return readKeptFile(tx, { name, verb, via: `db.${name}`, table, rule, scope: options.fileScope, budget }, given);
  };
  const read: ReadTable<UntypedRow> = {
    async get(key: unknown, readOpts?: DbReadOptions<readonly string[], DbIncludeSpec>): Promise<never> {
      const given =
        key !== null && typeof key === 'object'
          ? (key as Record<string, unknown>)
          : table.key.length === 1
            ? { [table.key[0]]: key }
            : undefined;
      if (!given || Object.keys(given).length !== table.key.length || table.key.some((column) => !Object.hasOwn(given, column))) {
        throw new Error(`${name}: get takes the key (${table.key.join(', ')}); find takes any other columns.`);
      }
      const exact = canonicalKey(table, given);
      if (!exact) return refuse('not_found');
      const selected = validateSelect(table, readOpts?.select);
      const extraCols = neededColumnsForInclude(table, readOpts?.include);
      const fetchCols = selected ? [...new Set([...selected, ...extraCols])] : undefined;
      const found = await rows({ filter: keyFilter(exact), none: false, orderBy: [] }, 2, [], [], fetchCols);
      if (found.length > 1) throw new Error(`${name}: its key names ${found.length} rows.`);
      if (!found[0]) return refuse('not_found');
      const hydrated = await hydrateDbIncludes(
        table,
        [found[0]],
        readOpts?.include,
        peers as Readonly<Record<string, PeerReadHandle>>,
        selected,
      );
      return hydrated[0] as never;
    },
    async find(where: unknown, readOpts?: DbReadOptions<readonly string[], DbIncludeSpec>): Promise<never> {
      const selected = validateSelect(table, readOpts?.select);
      const extraCols = neededColumnsForInclude(table, readOpts?.include);
      const fetchCols = selected ? [...new Set([...selected, ...extraCols])] : undefined;
      const found = await rows(compileWhere(table, where, now(), [], who, handleOptions), 2, [], [], fetchCols);
      if (found.length > 1) throw new Error(`${name}: find matched several rows; narrow the where, or use where().`);
      if (!found[0]) return undefined as never;
      const hydrated = await hydrateDbIncludes(
        table,
        [found[0]],
        readOpts?.include,
        peers as Readonly<Record<string, PeerReadHandle>>,
        selected,
      );
      return hydrated[0] as never;
    },
    getMany(keys: Iterable<string | number | Partial<UntypedRow>>, getManyOpts?: DbReadOptions<readonly string[], never>): Promise<never> {
      return runGetMany(
        table,
        keys,
        (given) => canonicalKey(table, given),
        (filter, limit, cols) => rows({ filter, none: false, orderBy: [] }, limit, [], [], cols),
        getManyOpts?.select,
        DEFAULT_CAP,
      ) as never;
    },
    by(column: string, keys: Iterable<string | number>, byOpts?: DbByOptions<readonly string[]>): Promise<never> {
      return runBy(
        table,
        column,
        keys,
        (col, val) => scalar(table, col, val),
        (filter, limit, orderBy, cols) => rows({ filter, none: false, orderBy: [...orderBy] }, limit, [...orderBy], [], cols),
        byOpts,
        DEFAULT_CAP,
      ) as never;
    },
    join(target, joinOpts) {
      return createJoinedQuery(
        name,
        target as unknown as CteRef,
        joinOpts as { readonly on: readonly [string, string]; readonly kind?: 'inner' | 'left'; readonly alias?: string },
        (where, knownAliases) => compileJoinedWhere(where, knownAliases, table, now()),
        DEFAULT_CAP,
        tx,
      ) as never;
    },
    where(where?: unknown, ...values: readonly unknown[]): Query<UntypedRow> {
      /* Only the template binds values. A string with a second argument would drop it and match the wrong rows
         without a word, so it is the author's to fix. */
      if (values.length && !isTemplate(where))
        authorMistake(
          `${name}: where("...", value) does not bind values; write the template form where\`id <= \${x}\` or the object form where({ id: x }).`,
        );
      return queryOver([{ where, values }]);
    },
    segment(segment: string): Query<UntypedRow> {
      const segments = table.meta.segments;
      if (typeof segment !== 'string' || !segments || !Object.hasOwn(segments, segment)) {
        const names = Object.keys(segments ?? {});
        const near = typeof segment === 'string' ? nearest(segment, names) : undefined;
        throw new Error(
          `${name}: ${typeof segment === 'string' ? `"${segment}"` : 'that'} is not a segment of ${name}.` +
            (names.length ? ` Its segments: ${names.join(', ')}.${near ? ` Did you mean "${near}"?` : ''}` : ' It has none.'),
        );
      }
      /* Written out before it is read, as the language writes a segment's name (query.ts expandSegments): an `any` or `no`
         inside it is then judged as one a handler wrote, and what the segment names that this `db` does not read is
         refused here, at the call, in the segment's name rather than where the rows are awaited. */
      const expanded = expandSegments(segment, segments);
      if (expanded.error) throw new Error(`${name}: ${expanded.error.message}`);
      try {
        compileWhere(table, expanded.text, now(), [], who, handleOptions);
      } catch (error) {
        throw new Error(
          `${name}: the segment "${segment}" cannot be read here: ${(error as Error).message.replace(`${name}: `, '')} ${
            canView
              ? "A loader reads a table's columns, computed columns, rollups and the tables it declares, not paths or me."
              : "A handler reads a table's own columns and the tables it declares, not its rollups or paths."
          }`,
        );
      }
      return queryOver([{ where: expanded.text, values: [] }]);
    },
    async count(where) {
      const compiled = compileWhere(table, where, now(), [], who, handleOptions);
      if (compiled.none) return 0;
      if (compiled.view) {
        if (compiled.filter.groups.flat().some((condition) => condition.any || condition.within))
          authorMistake(
            `${name}: a count naming a rollup takes a where over the row's own columns, computed columns and rollups, not "any" or "in".`,
          );
        if (!options.countDerived) authorMistake(`${name}: this handle cannot count rows by a rollup here.`);
        return options.countDerived({ table: name, filter: compiled.filter });
      }
      return tx.count(name, compiled.filter);
    },
    async readFile(given) {
      return (await fileOf(given, 'readFile')).file;
    },
  };
  if (!writable) return Object.freeze(read);
  const writer = tx as WriteTransaction;
  /* The changes as written: constants worked out, undefined keys omitted, each column one of the table's. */
  const changed = async (changes: unknown): Promise<Record<string, Value | AtomicAdd>> => {
    const raw = changes as Record<string, unknown>;
    for (const [column, value] of Object.entries(raw)) {
      if (!Object.hasOwn(table.kinds, column)) throw new Error(`${name}: "${column}" is not one of its columns.`);
      if (isAtomicAdd(value) && table.kinds[column] !== 'number') {
        throw new Error(`${name}: atomic add on "${column}" requires a numeric column.`);
      }
    }
    return { ...(await withConstants(table, raw, options)) } as Record<string, Value | AtomicAdd>;
  };
  const scalarWritten = (values: UpdateRequest['values']): Record<string, Value> =>
    Object.fromEntries(Object.entries(values).filter(([, value]) => !isAtomicAdd(value))) as Record<string, Value>;
  /* One row's guarded update: its revision bumped, and guarded by exactly the changed non-delta columns, each at the
     value this row was read with — leaving out JSON columns (uncomparable) and atomic `{ add }` deltas (applied
     atomically by the database without read-modify-write races). */
  const guarded = (row: UntypedRow, changes: Record<string, Value | AtomicAdd>): UpdateRequest => {
    const key = keyOf(row);
    const values: Record<string, Value | AtomicAdd> = { ...changes };
    const allAtomic = Object.values(values).every(isAtomicAdd);
    const revision = options.versionField;
    if (revision && Object.hasOwn(table.kinds, revision) && !Object.hasOwn(values, revision)) {
      if (allAtomic) {
        values[revision] = { add: 1 };
      } else {
        const current = (row as Record<string, unknown>)[revision];
        if (typeof current === 'number' && Number.isSafeInteger(current) && current < Number.MAX_SAFE_INTEGER)
          values[revision] = current + 1;
      }
    }
    const expected: Record<string, Value> = {};
    for (const column of Object.keys(values)) {
      if (isAtomicAdd(values[column])) continue;
      if (!Object.hasOwn(row, column))
        throw new BusinessCommandExecutionError(
          'invalid_input',
          'not_applied',
          undefined,
          undefined,
          `${name}: update needs the row as read; it has no "${column}".`,
        );
      if (table.meta.columns.some((meta) => meta.name === column && isJsonType(meta.type))) continue;
      expected[column] = ((row as Record<string, unknown>)[column] ?? null) as Value;
    }
    return Object.keys(expected).length ? { table: name, key, expected, values } : { table: name, key, values };
  };
  const insert = async (given: Record<string, unknown>, written?: WriteOptions) => {
    const values = await withConstants(table, given, options);
    const words = wordsOf(name, written);
    const result = await writer.insert({ table: name, values: values as Record<string, Value>, ...(words ? { words } : {}) });
    return normalizeRow(table, result.row ?? { ...result.applied, ...result.key }) as UntypedRow;
  };
  return Object.freeze({
    ...read,
    insert,
    async insertFile(file, values = {}) {
      const rule = options.files?.get(name);
      if (!rule) throw new Error(`${name}: insertFile writes a file resource, and ${name} declares no "file".`);
      const data = file?.data as unknown;
      if (!(data instanceof Uint8Array)) throw new TypeError(`${name}: insertFile takes the file's bytes as a Uint8Array (or a Buffer).`);
      const made = fileValues(rule, { name: file.name, type: file.type, bytes: data }, values);
      if ('error' in made) throw new Error(`${name}: ${made.error}`);
      // The pre-made copies of a public picture start when the command has committed (businessCommandExecution.ts).
      if (rule.storage !== 'bucket') {
        const row = await insert(made.values);
        if (made.stored) options.afterCommit?.(made.stored);
        options.stored?.(name, data);
        return row;
      }
      if (!options.placeFile) throw new Error(`${name}: its files are kept in a bucket, which this command cannot write to.`);
      const row = await insert(await options.placeFile(rule, made.values));
      if (made.stored) options.afterCommit?.(made.stored);
      options.stored?.(name, data);
      return row;
    },
    async moveFile(given, to, values = {}) {
      const into = peers[to] as WriteTable<UntypedRow> | undefined;
      const ceiling = options.files?.get(to)?.maxBytes;
      if (to === name || ceiling === undefined || typeof into?.insertFile !== 'function')
        throw new Error(`${name}: moveFile moves a file to another file resource this command writes, and ${String(to)} is not one here.`);
      const { file, key, stored } = await fileOf(given, 'moveFile');
      // Refused in the words readFile uses for its own cap, rather than as an upload too large for the App.
      if (file.size > ceiling)
        authorMistake(`${name}: this file is ${sizeOf(file.size)}; moveFile moves it into ${to}, which takes at most ${sizeOf(ceiling)}.`);
      // The new row first, held to its own resource's rules, and under its own key: a key is never shared by two rows.
      const row = await into.insertFile({ name: file.name, type: file.type, data: file.data }, values);
      const result = await writer.remove({ table: name, key });
      if (result.affected !== 1) stale(key);
      /* The old object goes once the move has committed; a rollback keeps it, as the row it names. Nothing else names
         it, and one the delete misses is the sweep's. */
      if (stored) options.afterCommit?.(() => void stored.bucket.delete(stored.object).catch(() => {}));
      return row;
    },
    async update(row, changes, written) {
      const words = wordsOf(name, written);
      const values = await changed(changes);
      if (!Object.keys(values).length) return row;
      const request = { ...guarded(row, values), ...(words ? { words } : {}) };
      let result: Awaited<ReturnType<WriteTransaction['update']>>;
      try {
        result = await writer.update(request);
      } catch (error) {
        if (isWriteConflict(error)) return stale(request.key);
        throw error;
      }
      if (result.affected !== 1) return stale(request.key);
      return normalizeRow(table, { ...row, ...scalarWritten(request.values), ...result.applied }) as UntypedRow;
    },
    async claim(row, spec, written) {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new TypeError(`${name}: claim takes { where, set }.`);
      const guard = spec.where as Record<string, unknown> | undefined;
      if (!guard || typeof guard !== 'object' || Array.isArray(guard) || !Object.keys(guard).length)
        throw new Error(`${name}: claim requires a non-empty "where" object of expected column values.`);
      const key =
        (typeof row === 'string' || typeof row === 'number') && table.key.length === 1
          ? canonicalKey(table, { [table.key[0]]: row })
          : keyOf(row);
      if (!key) throw new Error(`${name}: claim needs a row or its primary key (${table.key.join(', ')}).`);
      const values = await changed(spec.set);
      if (!Object.keys(values).length) throw new Error(`${name}: claim requires at least one column in "set".`);
      const expected: Record<string, Value> = {};
      for (const [column, val] of Object.entries(guard)) {
        if (!Object.hasOwn(table.kinds, column)) throw new Error(`${name}: "${column}" is not one of its columns.`);
        if (table.meta.columns.some((meta) => meta.name === column && isJsonType(meta.type)))
          throw new Error(`${name}: claim cannot guard JSON column "${column}".`);
        if (val === undefined) throw new Error(`${name}: claim "where.${column}" cannot be undefined; pass null to match NULL.`);
        expected[column] = val as Value;
      }
      const revision = options.versionField;
      const isRowObj = Boolean(row && typeof row === 'object' && !Array.isArray(row));
      if (revision && Object.hasOwn(table.kinds, revision) && !Object.hasOwn(values, revision)) {
        const current = isRowObj ? (row as Record<string, unknown>)[revision] : guard[revision];
        if (typeof current === 'number' && Number.isSafeInteger(current) && current < Number.MAX_SAFE_INTEGER) {
          values[revision] = current + 1;
          if (!Object.hasOwn(expected, revision)) expected[revision] = current;
        }
      }
      const words = wordsOf(name, written);
      const request: UpdateRequest = { table: name, key, expected: conditionalExpected(expected), values, ...(words ? { words } : {}) };
      let result: Awaited<ReturnType<WriteTransaction['update']>>;
      try {
        result = await writer.update(request);
      } catch (error) {
        if (isWriteConflict(error)) return null;
        throw error;
      }
      if (result.affected !== 1) return null;
      const hasAllColumns = isRowObj && Object.keys(table.kinds).every((column) => Object.hasOwn(row as Record<string, unknown>, column));
      if (hasAllColumns) {
        return normalizeRow(table, {
          ...(row as Record<string, unknown>),
          ...scalarWritten(request.values),
          ...result.applied,
        }) as UntypedRow;
      }
      const reread = await tx.query({ table: name, filter: keyFilter(key), limit: 1, offset: 0 });
      return reread.rows[0]
        ? (normalizeRow(table, reread.rows[0]) as UntypedRow)
        : (normalizeRow(table, { ...key, ...scalarWritten(request.values), ...result.applied }) as UntypedRow);
    },
    async insertMany(given) {
      if (!Array.isArray(given)) throw new TypeError(`${name}: insertMany takes an array of rows.`);
      const most = options.changeCap ?? DEFAULT_CAP;
      if (given.length > most)
        authorMistake(`${name}: insertMany writes at most ${most.toLocaleString('en-US')} rows in one call${raised(options)}.`);
      const requests: Array<{ table: string; values: Record<string, Value> }> = [];
      for (const values of given) {
        requests.push({
          table: name,
          values: (await withConstants(table, values as Record<string, unknown>, options)) as Record<string, Value>,
        });
      }
      const results = await insertAll(writer, requests);
      return results.map((result) => normalizeRow(table, result.row ?? { ...result.applied, ...result.key }) as UntypedRow);
    },
    async updateWhere(where, changes) {
      const values = await changed(changes);
      const compiled = compileWhere(table, where, now(), [], who, HANDLE);
      if (compiled.orderBy.length || compiled.limit !== undefined)
        authorMistake(`${name}: updateWhere's where says which rows; leave "sort" and "limit" out of it.`);
      const most = options.changeCap ?? DEFAULT_CAP;
      const found = await rows(compiled, most + 1);
      if (found.length > most)
        authorMistake(
          `${name}: more than ${most.toLocaleString('en-US')} rows match; updateWhere changes at most that many${raised(options)}.`,
        );
      if (!found.length || !Object.keys(values).length) return found;
      /* Each row with its own revision and its own guard, so one that moved since the read is a WriteConflict and
         the batch rolls back whole (adapter.ts updateAll), as one guarded update would. */
      const requests = found.map((row) => guarded(row, values));
      let results: Awaited<ReturnType<WriteTransaction['update']>>[];
      try {
        results = await updateAll(writer, requests);
      } catch (error) {
        /* A conflict does not say which row moved; one row's names it, as `update` does. */
        if (isWriteConflict(error)) return requests.length === 1 ? stale(requests[0]!.key) : refuse('stale_record');
        throw error;
      }
      return found.map((row, at) => {
        if (results[at]!.affected !== 1) return stale(requests[at]!.key);
        return normalizeRow(table, { ...row, ...scalarWritten(requests[at]!.values), ...results[at]!.applied }) as UntypedRow;
      });
    },
    async remove(row) {
      const key = keyOf(row);
      const result = await writer.remove({ table: name, key });
      if (result.affected !== 1) stale(key);
    },
  } satisfies WriteTable<UntypedRow>);
}
