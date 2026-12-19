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
  type AtomicAdd,
  type Condition,
  type Filter,
  type UpdateRequest,
  type WriteTransaction,
} from '@mistriwork/engine/adapters/adapter.js';
import { conditionalExpected } from '@mistriwork/engine/server/serverRequests.js';
import { continueGroups, keysetAfter, keysetOrder } from '@mistriwork/engine/shared/keysetPage.js';
import { asksAboutRows, type DateUnit } from '@mistriwork/engine/shared/filter.js';
import { expandSegments, type QueryPerson } from '@mistriwork/engine/shared/query.js';
import { nearest } from '@mistriwork/engine/shared/suggest.js';
import {
  columnKind,
  findTable,
  isJsonType,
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
import {
  HANDLE,
  authorMistake,
  compileJoinedWhere,
  compileWhere,
  isTemplate,
  scalar,
  type CommandCatalog,
  type CommandTable,
  type Compiled,
} from './commandDbWhere.js';
import { planAggregate, wordsOf } from './commandDbAggregate.js';

export { compileWhere, type CommandCatalog };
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

type ScopeRows<Scope, Names extends string> = { readonly [To in Names]: RowIn<Scope, To> };
type SourceRows<Src, Names extends string> = { readonly [To in Names]: RowOf<Src, To> };

/** A command's tables: read `R`, written `W`. */
export type CommandTables<Scope, R extends string, W extends string> = {
  readonly [T in R | W]: T extends W
    ? WriteTable<RowIn<Scope, T>, ScopeRows<Scope, W>, ScopeRows<Scope, R | W>>
    : ReadTable<RowIn<Scope, T>, ScopeRows<Scope, R | W>>;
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
    ? WriteTable<RowOf<Src, T>, SourceRows<Src, Writes>, SourceRows<Src, Tables | Writes>>
    : ReadTable<RowOf<Src, T>, SourceRows<Src, Tables | Writes>>;
};

/* ---------- the catalog ---------- */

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
