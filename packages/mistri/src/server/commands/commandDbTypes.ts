/**
 * Typed query, aggregation, CTE, and table handle interfaces for command handlers (`commandDb.ts`).
 */
import type { DateUnit } from '@mistriwork/engine/shared/filter.js';
import type { CommandFile } from '../../../schema/command.js';

export type DbIncludeSpec = Readonly<
  Record<
    string,
    | true
    | readonly string[]
    | { readonly via: string; readonly from?: string; readonly select?: readonly string[] }
    | {
        readonly from?: string;
        readonly by: string;
        readonly select?: readonly string[];
        readonly orderBy?: readonly [string, 'asc' | 'desc'];
        readonly limit?: number;
      }
  >
>;
export type DbReadOptions<S = never, Inc = never> = { readonly select?: S; readonly include?: Inc };
export type DbByOptions<S = never> = { readonly select?: S; readonly orderBy?: readonly [string, 'asc' | 'desc']; readonly limit?: number };
type DbPick<Row, Cols> = Cols extends readonly (infer C extends string)[] ? { readonly [K in C]: Row[K & keyof Row] } : Readonly<Row>;
type DbIncVal<R, K extends string, Spec> = Spec extends true
  ? (K extends `${infer B}_id` ? B : K) extends infer T extends keyof R
    ? Readonly<R[T]> | null
    : Readonly<Record<string, unknown>> | null
  : Spec extends readonly string[]
    ? DbPick<(K extends `${infer B}_id` ? B : K) extends infer T extends keyof R ? R[T] : Record<string, unknown>, Spec> | null
    : Spec extends { readonly via: infer FK extends string; readonly from?: infer F; readonly select?: infer Sel }
      ? DbPick<
          (F extends string ? F : FK extends `${infer B}_id` ? B : FK) extends infer T extends keyof R ? R[T] : Record<string, unknown>,
          Sel
        > | null
      : Spec extends { readonly by: string; readonly from?: infer F; readonly select?: infer Sel }
        ? readonly DbPick<(F extends string ? F : K) extends infer T extends keyof R ? R[T] : Record<string, unknown>, Sel>[]
        : unknown;
type DbSel<Row, S extends readonly string[]> = [S] extends [never]
  ? Row
  : string extends S[number]
    ? Row
    : Pick<Row, S[number] & keyof Row>;
type DbInc<Row, R, Inc> = [Inc] extends [never]
  ? Row
  : string extends keyof Inc
    ? Row
    : Omit<Row, keyof Inc & string> & { readonly [K in keyof Inc & string]: DbIncVal<R, K, Inc[K]> };
export interface CteRef<Name extends string = string, Row = Readonly<Record<string, unknown>>> {
  readonly __cteName: Name;
  readonly __rowType?: Row;
}
export type CteRefs<Steps extends Readonly<Record<string, unknown>>> = {
  readonly [K in keyof Steps & string]: CteRef<
    K,
    Steps[K] extends PromiseLike<readonly (infer Row)[]> ? Row : Readonly<Record<string, unknown>>
  >;
};
type CteJoinOption = { readonly on: readonly [string, string]; readonly kind?: 'inner' | 'left'; readonly alias?: string };
type CteLeaf<S extends string> = S extends `${string}.${infer Leaf}` ? Leaf : S;
export interface JoinedQuery<Out = Readonly<Record<string, unknown>>> extends PromiseLike<Out[]> {
  join(target: CteRef, options: CteJoinOption): JoinedQuery<Out>;
  where(conditions: Readonly<Record<string, unknown>>): JoinedQuery<Out>;
  select<const Cols extends readonly string[]>(...columns: Cols): JoinedQuery<Readonly<Record<CteLeaf<Cols[number]>, unknown>>>;
  orderBy(column: string, direction?: 'asc' | 'desc'): JoinedQuery<Out>;
  limit(count: number): JoinedQuery<Out>;
  first(): Promise<Out | undefined>;
}
export type CteRunner = <Steps extends Readonly<Record<string, PromiseLike<readonly unknown[]>>>, Result>(
  steps: Steps,
  run: (q: CteRefs<Steps>) => PromiseLike<Result>,
) => Promise<Result>;

/** A value a column holds, as the handle writes it. */
export type Value = string | number | boolean | null;
/** A row when the source is untyped: every column a value. */
export type UntypedRow = Readonly<Record<string, Value>>;

/* ---------- the types ---------- */

declare const rowsType: unique symbol;
/** A typed handle on one of the App's sources: `defineSource<Rows>('lending')`. */
export interface CommandSource<Rows = unknown> {
  readonly name: string;
  readonly [rowsType]?: Rows;
}

const sources = new WeakSet<object>();
/**
 * A source the commands on it name, typed by the App's generated `Rows`
 * (mistri-schema.d.ts). A target written qualified (`applicants.applicant`)
 * reads that source's tables; an unqualified one, the App's default source's.
 */
export function defineSource<Rows = unknown>(name: string): CommandSource<Rows> {
  const handle = Object.freeze({ name });
  sources.add(handle);
  return handle as CommandSource<Rows>;
}
/** The source name a definition gives, from a handle or as text; undefined when neither. */
export const sourceName = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : value && typeof value === 'object' && sources.has(value) ? (value as CommandSource).name : undefined;

type Qualified<R, S extends string> = { [K in keyof R as K extends `${S}.${infer L}` ? L : never]: R[K] };
type Unqualified<R> = { [K in keyof R as K extends `${string}.${string}` ? never : K]: R[K] };
/** A source's tables by their local names: the qualifier a target is written with picks the source. */
export type SourceTables<Src, Target extends string> =
  Src extends CommandSource<infer R>
    ? unknown extends R
      ? Record<string, UntypedRow>
      : Target extends `${infer S}.${string}`
        ? Qualified<R, S>
        : Unqualified<R>
    : Record<string, UntypedRow>;
/** A target or table name without its source qualifier. */
export type LocalName<Name extends string> = Name extends `${string}.${infer L}` ? L : Name;
export type RowIn<Scope, T> = T extends keyof Scope ? Readonly<Scope[T]> : UntypedRow;

/** The tables a handle reads, by name, each its row: what a where's `in: { from }` may name. Untyped, any table. */
type Reads = Readonly<Record<string, object>>;
/** One of the read tables' rows a where matches, for `in`: their own columns only, so no `in` inside it. */
type InRows<R> = { [T in keyof R & string]: { readonly from: T; readonly where: Where<R[T], {}> } }[keyof R & string];
/** A column's operators, the page-side `Where`'s own: ranges on anything ordered, matches on text, and `not`; and `in`,
    the key of one of another read table's rows (`customer_id: { in: { from: 'customer', where: { region: 'west' } } }`). */
type Operators<V, R> = {
  readonly not?: V | null | readonly V[];
  readonly gt?: V;
  readonly gte?: V;
  readonly lt?: V;
  readonly lte?: V;
  readonly contains?: string;
  readonly startsWith?: string;
  readonly endsWith?: string;
  readonly in?: InRows<R>;
};
/** Every entry must hold: a value, a list meaning one of them, `null` meaning empty, or operators
    (`{ day: { gte: from, lte: to } }`) as a page's `where` says them. */
export type Where<Row, R = Reads> = {
  readonly [C in keyof Row | PathKey]?: C extends keyof Row
    ? Row[C] | readonly Exclude<Row[C], null | undefined>[] | Operators<Exclude<Row[C], null | undefined>, R>
    : PathValue;
};
/** A key with a dot is a column of the row a reference points at (`'customer_id.region': 'west'`): one hop, to a
    table the handle reads. Typed loosely, since a row type does not say where its references lead; the reference is
    checked when it runs. */
type PathKey = `${string}.${string}`;
type Scalar = string | number | boolean;
type PathValue = Scalar | null | readonly Scalar[] | Omit<Operators<Scalar, {}>, 'in'>;
/** A where: an object, or the query language (`'status = new and year >= 2018'`). */
type WhereInput<Row, R = Reads> = Where<Row, R> | string;

/** Rows of one table, read when awaited: what a lookup's `where` answers (commandLookup.ts), which reads rows only. */
export interface RowQuery<Row> extends PromiseLike<Row[]> {
  orderBy(column: keyof Row & string, direction?: 'asc' | 'desc'): RowQuery<Row>;
  /** At most this many rows. Without it, more than 1,000 is refused rather than cut. */
  limit(count: number): RowQuery<Row>;
  first(): Promise<Row | undefined>;
}

type AnyMeasures = Readonly<Record<string, Measure>>;

/** A query over one table in a command's transaction, run when awaited: rows, sums, groups and pages. */
export interface Query<Row, R extends Reads = Reads> extends RowQuery<Row> {
  /** Narrows the rows further: every where this query has been given must hold (`db.lead.segment('open').where({ owner: 7 })`). */
  where(where: WhereInput<Row, R>): Query<Row, R>;
  /** Projects only the named columns (`SELECT col1, col2`) from this table. */
  select<const Cols extends readonly string[]>(...columns: Cols & readonly (keyof Row & string)[]): Query<DbSel<Row, Cols>, R>;
  /** Hydrates parent FK rows (`seller_id: true | ['name', 'city']`) and bounded reverse-FK child arrays in batched queries. */
  include<const Inc extends DbIncludeSpec>(spec: Inc): Query<DbInc<Row, R, Inc>, R>;
  orderBy(column: ColumnOf<Row> | PathKey, direction?: 'asc' | 'desc'): Query<Row, R>;
  /** At most this many rows. Without it, more than 1,000 is refused rather than cut. */
  limit(count: number): Query<Row, R>;
  /**
   * Beside each row's own columns, the App's computed columns and rollups named here (`.with('balance', 'open_alerts')`),
   * worked out by the SQL a list of the table writes for them, in the same one read, as this reader is served them.
   * Only a page's loader reads them, and only the names it declares in `reads` (`'invoice.balance'`); a command's `db`
   * reads stored columns. They go with a read of rows: not a sum, a group or a page.
   */
  with<const N extends string>(...names: readonly N[]): Query<Row & { readonly [K in N]: Value }, R>;
  /** The matching rows' total of a number column: an exact decimal string for a decimal or an integer column
      (`'1834.50'`, `'0.00'` over no rows), a number for a float column (`REAL`, `double precision`), whose digits are
      not exact. SQLite refuses a decimal sum it cannot add exactly rather than answer it wrong. */
  sum(column: keyof Row & string): Promise<string | number>;
  /** Measures over every matching row, as one object: `aggregate({ entries: count(), posted: sum('amount') })`. */
  aggregate<M extends AnyMeasures>(measures: M & Measures<Row>): Promise<Aggregated<Row, M>>;
  /** One group per value of up to three columns (or 1-hop reference paths / date periods), measured by `aggregate`. */
  groupBy<const Keys extends readonly GroupKey<Row>[]>(...keys: Keys): GroupBy<Row, Keys[number]>;
  /** One page in key order (or this query's order, the key appended), resumable from `next`, which is plain data. */
  page(options: { readonly after?: Boundary | undefined; readonly size: number }): Promise<Page<Row>>;
  /** Every matching row, a page at a time, in one command: at most 100,000, refused past that, never cut. */
  iterate(options: { readonly size: number }): AsyncIterable<Row>;
}

/* ---------- sums, groups and pages: the types ---------- */

type ColumnOf<Row> = keyof Row & string;
/** What a measure says of its rows. */
export type MeasureWord = 'count' | 'sum' | 'avg' | 'min' | 'max';
/** One measure of an aggregate, made by `count`, `sum`, `avg`, `min` or `max`. */
export interface Measure<Word extends MeasureWord = MeasureWord, Column extends string | undefined = string | undefined> {
  readonly measure: Word;
  readonly column: Column;
}
/** A date or timestamp column cut to a period, as a group's key: `period.month('posted_on')`. */
export interface Period<Column extends string = string> {
  readonly period: DateUnit;
  readonly column: Column;
}
/** The measures an aggregate takes, by the names its answer carries them under. */
export type Measures<Row> = Readonly<
  Record<string, Measure<'count', ColumnOf<Row> | undefined> | Measure<'sum' | 'avg' | 'min' | 'max', ColumnOf<Row>>>
>;
/** A group's key: one of the table's own columns, a 1-hop FK path (`'seller_id.city'`), or a date column's period. */
export type GroupKey<Row> = ColumnOf<Row> | PathKey | Period<ColumnOf<Row>>;
type KeyName<K> = K extends Period<infer C> ? C : K;
type KeyValue<Row, K> = K extends Period ? string | number | null : K extends PathKey ? Value : Row[K & keyof Row];
/** What each measure answers, by its word: a least or greatest value keeps its column's type. */
type MeasureValues<Row, Column> = {
  count: number;
  /** An exact decimal string; a number over a float column. */
  sum: string | number;
  /** An exact decimal string (a decimal's places plus two, an integer's two); a number over a float column;
      PostgreSQL's own text over an unconstrained numeric. */
  avg: string | number | null;
  min: Row[Column & keyof Row] | null;
  max: Row[Column & keyof Row] | null;
};
/** An aggregate's answer: each measure by its name. */
export type Aggregated<Row, M extends AnyMeasures> = {
  readonly [N in keyof M]: MeasureValues<Row, M[N]['column']>[M[N]['measure']];
};
/** One group: its keys by their columns' names, then its measures. */
export type GroupRow<Row, K, M extends AnyMeasures> = {
  readonly [N in KeyName<K> & string]: KeyValue<Row, Extract<K, N | Period<N>>>;
} & Aggregated<Row, M>;
/** Groups, read when awaited. */
export interface Grouped<T> extends PromiseLike<T[]> {
  /** By a key's or a measure's name; the keys ascending when unsaid. */
  orderBy(name: keyof T & string, direction?: 'asc' | 'desc'): Grouped<T>;
  /** At most this many groups. Without it, more than 1,000 is refused rather than cut. */
  limit(count: number): Grouped<T>;
}
export interface GroupBy<Row, K> {
  aggregate<M extends AnyMeasures>(measures: M & Measures<Row>): Grouped<GroupRow<Row, K, M>>;
}
/** Where a page ends: the last row's values for each column of its order, plain data a caller keeps. */
export type Boundary = Readonly<Record<string, string | number | boolean>>;
export interface Page<Row> {
  readonly rows: Row[];
  /** The next page's `after`; absent on the last page. */
  readonly next?: Boundary;
}
export interface ReadTable<Row, R extends Reads = Reads> {
  /** The row with this key — a one-column key's value, or `{ column: value }` — or `not_found`. */
  get(key: string | number | Partial<Row>): Promise<Row>;
  get<const S extends readonly string[] = never, const Inc extends DbIncludeSpec = never>(
    key: string | number | Partial<Row>,
    options: DbReadOptions<S, Inc>,
  ): Promise<DbInc<DbSel<Row, S>, R, Inc>>;
  /** The one row that matches, or undefined; several is the handler's mistake, not a refusal. */
  find(where: WhereInput<Row, R>): Promise<Row | undefined>;
  find<const S extends readonly string[] = never, const Inc extends DbIncludeSpec = never>(
    where: WhereInput<Row, R>,
    options: DbReadOptions<S, Inc>,
  ): Promise<DbInc<DbSel<Row, S>, R, Inc> | undefined>;
  /** Batch primary-key lookup returning a `Map` of matched rows (single query, zero queries on empty input). */
  getMany(keys: Iterable<string | number | Partial<Row>>): Promise<Map<string | number, Row>>;
  getMany<const S extends readonly string[]>(
    keys: Iterable<string | number | Partial<Row>>,
    options: DbReadOptions<S, never>,
  ): Promise<Map<string | number, DbSel<Row, S>>>;
  /** Batch foreign-key lookup grouping child rows by `column` into `Map<Key, Row[]>`. */
  by(column: keyof Row & string, keys: Iterable<string | number>): Promise<Map<string | number, Row[]>>;
  by<const S extends readonly string[] = never>(
    column: keyof Row & string,
    keys: Iterable<string | number>,
    options: DbByOptions<S>,
  ): Promise<Map<string | number, DbSel<Row, S>[]>>;
  /** Join this table to a named CTE inside `cte(steps, (q) => ...)`. */
  join(target: CteRef, options: CteJoinOption): JoinedQuery;
  where(where?: WhereInput<Row, R>): Query<Row, R>;
  /** The query language with values, each quoted: ``where`make = ${make}` ``. */
  where(template: TemplateStringsArray, ...values: readonly (string | number | boolean)[]): Query<Row, R>;
  count(where?: WhereInput<Row, R>): Promise<number>;
  /**
   * The rows of one of this resource's segments (`segments: { open: 'status = open' }` on the App's resource): the
   * conditions the segment's name stands for, read through the same grants, field projection and row policy as any
   * other read here, and chained as a `where` is (`.where(…)`, `.orderBy`, `.limit`). A name the resource does not
   * have is refused, with the ones it has. A segment that names what a handler's `db` does not read (a rollup, a
   * path, `me`) is refused as such at the call.
   */
  segment(name: string): Query<Row, R>;
  /**
   * A file resource's file — its name, type, size and bytes — by its row as read here, or its key: read through the
   * same grants and row policy as `get`, so a row this command may not see is `not_found`, as is one with no file. A
   * file kept in a bucket is fetched whole; none is streamed. Held to the resource's `maxBytes` (a tenant's at most
   * 10 MB), and one command reads at most 50 MB of files in all. Only on a file resource the command reads.
   */
  readFile(row: Row | string | number): Promise<CommandFile>;
}
/**
 * The constants `now`, `today` and `me` from `@mistriwork/mistri/app`, written as an
 * action's `set` writes them (appStamps.ts): the moment or the App's day in the
 * column's own format, the actor's email on a text column, their row on a
 * reference to the people table (`auth.me`).
 */
export type WriteConstant = { readonly auto: 'now' | 'today' | 'me' };
/** An atomic numeric delta (`{ add: 5 }` or `{ add: -5 }`) applied in SQL without read-modify-write races. */
type AtomicAdd = { readonly add: number };
/** What an insert may give a column: its value, or a constant the server works out as the write runs. */
type Written<Row> = { readonly [C in keyof Row]?: Row[C] | WriteConstant };
/** What an update may give a column: its value, a server constant, or an atomic `{ add }` delta on a numeric column. */
type UpdateWritten<Row> = {
  readonly [C in keyof Row]?: Row[C] | WriteConstant | ([number] extends [Exclude<Row[C], null | undefined>] ? AtomicAdd : never);
};

/**
 * What a write tells besides its row: `words` its notices say (`{words.code}` in a notify title), never stored. A
 * word may be a `publicLink(view)`: the mail says it as the view's URL, and is not sent where it has none.
 */
export interface WriteOptions {
  readonly words?: Readonly<Record<string, string | { readonly view: string; toJSON(): string }>>;
}

export interface WriteTable<Row, Moves extends object = Readonly<Record<string, UntypedRow>>, R extends Reads = Reads> extends ReadTable<
  Row,
  R
> {
  /** The row as stored, its key and defaults included. */
  insert(values: Written<Row>, options?: WriteOptions): Promise<Row>;
  /** Writes `changes` guarded by the row's values for non-delta columns, bumping its revision: the new row, or `stale_record`. */
  update(row: Row, changes: UpdateWritten<Row>, options?: WriteOptions): Promise<Row>;
  /**
   * Conditionally updates one row only while every column in `where` still holds its expected value: one atomic
   * guarded UPDATE (`WHERE pk = ? AND ...`). Returns the updated row when it committed, or `null` when the row is
   * gone or no longer matches `where` (never throws `stale_record`), so a handler can refuse on a specific field.
   */
  claim(
    row: Row | Record<string, string | number> | string | number,
    spec: { readonly where: Partial<Row>; readonly set: UpdateWritten<Row> },
    options?: WriteOptions,
  ): Promise<Row | null>;
  /** Removes the row by its key, or `stale_record` when it is gone. */
  remove(row: Row): Promise<void>;
  /**
   * Many new rows, as stored, in the order given: one statement where the source can say it, each row through the
   * same grants, stamps, audit and history as `insert`. The rows of one call cannot refer to each other.
   */
  insertMany(rows: readonly Written<Row>[]): Promise<Row[]>;
  /**
   * The same `changes` to every row the where matches, each guarded as `update` guards it and its revision bumped:
   * one read, then one statement where the source can say it. The rows as written; `stale_record` when any moved
   * since the read, and nothing is written. More than 1,000 matches is refused rather than cut.
   */
  updateWhere(where: WhereInput<Row, R>, changes: UpdateWritten<Row>): Promise<Row[]>;
  /**
   * A file resource's new row (`file: { content, name, type?, size? }`): the
   * bytes, name, type and size go in the columns the resource names, held to
   * an upload's rules — a name of at most 255 characters, the resource's
   * `maxBytes` (a tenant's at most 10 MB) — and `values` are the row's others
   * (the record it belongs to). The audit and history keep the file's name,
   * type and size, never its bytes. Only on a file resource the command writes.
   */
  insertFile(file: { readonly name: string; readonly type?: string; readonly data: Uint8Array }, values?: Written<Row>): Promise<Row>;
  /**
   * The file of this row (read as `readFile` reads it, and counted toward the same 50 MB) moved to a new row of `to`,
   * another file resource the command writes, with `values` its other columns, and this row removed: one
   * transaction, so a refusal keeps both as they were. The new row is held to `to`'s own rules, as `insertFile` holds
   * it; a file kept in a bucket is written under the new row's own key, and its old object is deleted once the
   * command has committed. The history reads as an insert there and a delete here.
   */
  moveFile<To extends keyof Moves & string>(row: Row | string | number, to: To, values?: Written<Moves[To]>): Promise<Moves[To]>;
}

/** Minimal read-only table interface satisfied by both `lookup` `sources[name]` handles and `handle` `db` handles. */
export interface LookupOrDbReadTable<Row> {
  get(key: Record<string, string | number> | string | number): Promise<Row>;
  find(key: Record<string, string | number> | string | number): Promise<Row | undefined>;
  where(where: Where<Row, Reads> | string): RowQuery<Row>;
}

/**
 * Unified read-only database view over `Tables` of `Source` (or a raw `Rows` map), satisfied by both
 * `lookup` `sources[name]` and `handle` `db` so domain read helpers can run in either phase.
 */
export type ReadDb<Source, Tables extends string = Source extends CommandSource<infer R> ? keyof R & string : keyof Source & string> = {
  readonly [K in Tables]: LookupOrDbReadTable<
    Source extends CommandSource<infer R>
      ? K extends keyof R
        ? Readonly<R[K]>
        : UntypedRow
      : K extends keyof Source
        ? Readonly<Source[K]>
        : UntypedRow
  >;
};
