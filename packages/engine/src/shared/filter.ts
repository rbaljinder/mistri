/*
 * A filter, and the one place it becomes SQL. The query language, views, row
 * scopes and breakdowns in shared/ build their WHERE clauses through it, so
 * it lives here rather than with the adapters that run the statements.
 */
import { LIKE_ESCAPE, likePattern, wholeLikePattern } from './like.js';
import type { FilterComputed } from './computedWhere.js';
import { RequestFault } from './refusal.js';

/** One condition in a filter. Values are bound, never interpolated. */
export interface Condition {
  column: string;
  op: Op;
  /** Absent for `is null` / `is not null`; an array for `in`. */
  value?: string | number | boolean | Array<string | number>;
  /**
   * Compare text by its bytes rather than by the column's collation; `binary`
   * is the only value, and only a comparison takes it. An API cursor resumes
   * where the last page stopped, which is sound only when the ORDER BY and the
   * boundary comparison agree exactly on every engine — a locale collation
   * can order `a`, `B` and `b` differently from one database to the next.
   */
  collation?: 'binary';
  /**
   * Compare with another column rather than a value: `on_hand <
   * product_id.reorder_level`. A column name or, in a view, a reference path;
   * only the six comparisons take it, and `value` is then absent. It becomes
   * an identifier in the statement, so only a builder that resolves it (a
   * view's, which checks every path against the catalog it was given) may
   * compile it; `buildWhere` refuses it otherwise, and a structured request
   * cannot use it to name a column its reader was never granted.
   */
  other?: string;
  /**
   * Rows of another table that point at this one: `any opportunity where
   * stage = negotiation` holds where at least one such row matches. Written
   * as `EXISTS (…)` over the child's relation, so a row scope on the child
   * narrows it as it narrows a list of those rows. Only a builder that knows
   * the row it is asked of (a view's, a breakdown's: `buildWhere`'s
   * `exists`) compiles it; everywhere else it is refused, never dropped.
   * `op` is `isNotNull` for `any`, `isNull` for `no`.
   */
  any?: AnyRows;
  /**
   * The column's value is the key of a row of another table that matches: `customer_id in (customer where region =
   * west)`. Written as `column IN (SELECT key FROM …)` over the other table's relation, so a row scope on that table
   * narrows it as it narrows a list of its rows. `op` is `in` and `value` is absent. Only a builder that knows how to
   * read that table (`buildWhere`'s `within`) compiles it; everywhere else it is refused, never dropped.
   */
  within?: WithinRows;
  /**
   * Compare as a PostgreSQL foreign key compares a reference with its parent's key: by its own operator, named with
   * its schema, the value cast to the referencing column's type and each side to the operator's, as the database's
   * own check is written (ri_triggers.c). Read from the catalog for a scoped write's parent check
   * (scopedTransaction.ts); SQL text, so only a builder that asks for it (`buildWhere`'s `references`) compiles it,
   * and everywhere else it is refused.
   */
  equality?: ConditionEquality;
  /**
   * The rows of another relation hold a match for this row's key: a row scope's `via` (rowScope.ts), already written as
   * the `EXISTS (…)` over the target's scoped relation, which binds nothing of its own (a target's filter is a CTE
   * there). SQL text, so only a builder that asks for it (`buildWhere`'s `via`) compiles it, and everywhere else it is
   * refused, never dropped.
   */
  via?: ConditionVia;
}

/**
 * The child rows of an `any` condition, as a builder that writes the test inline resolved them (`buildWhere`'s
 * `inline`): the relation they are read from, the alias it stands under, the join to the row asked about, and how
 * the child's own columns are written. The child's conditions are bound by `buildWhere`, in the statement's order.
 */
export interface InlineRows {
  readonly relation: string;
  readonly alias: string;
  /** The join to the row asked about, written with the alias and the row's own name. */
  readonly on: string;
  /** One of the child's own columns, qualified; refuses a name the child does not hold. */
  readonly column: (name: string) => string;
  /** A child column's catalog type, where the style names its operators by schema. */
  readonly types?: (name: string) => string | undefined;
}

/**
 * The rows of a `within` condition (`Condition.within`): the table whose key the column is compared with, by its
 * name in the read's namespace, and which of its rows count — conditions over its own columns compared with values.
 */
export interface WithinRows {
  table: string;
  filter?: Filter;
}

/**
 * A `within` condition's rows as a builder resolved them (`buildWhere`'s `within`): the subquery that reads their key,
 * `SELECT alias.key FROM relation alias`. Where `column` is given, the rows' own conditions are bound by `buildWhere`
 * after it, in the statement's order; absent, the select carries them already (planned with the read's scope) and
 * binds nothing here.
 */
export interface WithinPlan {
  readonly select: string;
  /** One of the rows' own columns, qualified; refuses a name the table does not hold. */
  readonly column?: (name: string) => string;
  /** A column's catalog type, where the style names its operators by schema. */
  readonly types?: (name: string) => string | undefined;
  /** The key's catalog type: with the compared column's, whether the comparison names the built-in operator. */
  readonly key?: string;
}

/** Whether a filter asks about other rows — those that point at the one read (`any`/`no`), or another table's (`in`) — anywhere. */
export const asksAboutRows = (filter: Filter | undefined): boolean =>
  filter?.groups.some((group) => group.some((condition) => condition.any !== undefined || condition.within !== undefined)) === true;

/**
 * A filter whose `any`/`no` children are named in another namespace: a layer that renames the tables of a request
 * (an App's resources to the database's, a loader's local names to the catalog's) renames the child as it renames the
 * table, since the child is a table of the same read. A child the rename does not know throws, as a table would.
 */
export function renamedAnyRows(filter: Filter | undefined, rename: (table: string) => string): Filter | undefined {
  if (!filter || !asksAboutRows(filter)) return filter;
  return {
    ...filter,
    groups: filter.groups.map((group) =>
      group.map((condition) => {
        /* An `in`'s table is a table of the same read too. */
        if (condition.within !== undefined) return { ...condition, within: { ...condition.within, table: rename(condition.within.table) } };
        if (condition.any === undefined) return condition;
        const { via } = condition.any;
        const at = via.lastIndexOf('.');
        return { ...condition, any: { ...condition.any, via: `${rename(via.slice(0, at))}${via.slice(at)}` } };
      }),
    ),
  };
}

/** A relationship test (`Condition.via`) as the builder that resolved it wrote it. */
interface ConditionVia {
  readonly text: string;
}

/** A foreign key's comparison of one column (`Condition.equality`): each part SQL as the catalog gave it. */
export interface ConditionEquality {
  /** `schema.operator`, the schema quoted where it needs it. */
  readonly operator: string;
  /** The type the value is read as: the referencing column's, typmod and all. */
  readonly type: string;
  /** The operator's left type, where the parent column's is another. */
  readonly left?: string;
  /** The operator's right type, where the referencing column's is another. */
  readonly right?: string;
}

/* A type as the scope catalog names one (postgresScopeCatalog.ts sqlType): a chain of identifiers, each a word or
   quoted, then at most a modifier of one or two integers and the brackets of an array — `pg_catalog."numeric"(10,2)`,
   `"s"."my type"`, `pg_catalog."varchar"(3)[]`. Nothing else, so no text can end the cast and start an expression;
   and an operator as `schema.=`. */
const IDENTIFIER = '(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
const SQL_TYPE = new RegExp(`^${IDENTIFIER}(?:\\.${IDENTIFIER})*(?:\\(\\d+(?:,-?\\d+)?\\))?(?:\\[\\])*$`);
const SQL_OPERATOR = /^(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\.[+\-*<>=~!@#%^&|`?]{1,63}$/;

/**
 * The child rows an `any` condition asks about: the reference they point
 * at the record through, as `child.column` (`+`-joined for a composite key)
 * — endpoints, as a rollup's `via`, so a layer that renames tables rewrites
 * it without resolving anything — and which of them count: conditions over
 * the child's own columns and paths up from it.
 */
export interface AnyRows {
  via: string;
  filter?: Filter;
}

export type Op =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'contains'
  | 'startsWith'
  | 'endsWith'
  /**
   * A LIKE pattern written by hand, wildcards and all.
   *
   * The deliberate opposite of `contains`, which escapes `%` and `_` so that
   * searching for `50%` finds a percent sign. Here they are the point: `like
   * Wh%` is a prefix, `like _a%` is "second letter a". The escape character
   * is still declared, so `like 50#%` finds the literal — the one thing a
   * pass-through pattern would otherwise make impossible to ask for.
   */
  | 'like'
  | 'in'
  /**
   * A record's tags hold any of the labels: `tags has (bug, docs)` (tagLists.ts).
   * Only a builder that knows the record's tags compiles it (`buildWhere`'s
   * `membership`); everywhere else it is refused.
   */
  | 'has'
  | 'isNull'
  | 'isNotNull';

/**
 * The operators, as a value rather than only as a type.
 *
 * `Op` is checked by the compiler, and the compiler is not present when a
 * request arrives: `/api/query`, `/api/count`, `/api/view/run` and
 * `/api/references` all cast a request body straight to `Filter`, so the type
 * was a comment as far as those paths were concerned. This is the list
 * `buildWhere` actually checks against.
 */
export const OPS: ReadonlySet<string> = new Set<Op>([
  '=',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'contains',
  'startsWith',
  'endsWith',
  'like',
  'in',
  'has',
  'isNull',
  'isNotNull',
]);

/**
 * A filter is OR-of-ANDs, which is the shape every UI condition builder
 * produces and the shape that compiles to SQL without parentheses gymnastics.
 * An empty `groups` means no filter.
 */
export interface Filter {
  groups: Condition[][];
  /** The computed columns its conditions name, each its type and expression with the request's constants folded
      (computedWhere.ts): a handler's or a loader's own read only, resolved from the reader's catalog by the server.
      An adapter writes them through `withComputedWhere`; anywhere else one is refused, never dropped. */
  computed?: FilterComputed;
}

/* ---------- shared SQL building ----------

   Kept here rather than duplicated per adapter, because the WHERE builder is
   the one place a mistake becomes an injection. Identifiers are quoted by the
   dialect; values are always parameters. */

export interface SqlFragment {
  text: string;
  params: unknown[];
}

/** How each dialect quotes an identifier and writes a placeholder. */
export interface SqlStyle {
  quote(identifier: string): string;
  /** Postgres wants $1, $2…; sqlite wants ?. */
  placeholder(index: number): string;
  /**
   * The operator that matches text without regard to case.
   *
   * `contains` is a browsing operator: someone typing `contains nakamura`
   * means the name however it is capitalised, and the same query returning a
   * row on SQLite and nothing on Postgres is the tool disagreeing with
   * itself about what it was asked. SQLite's LIKE folds ASCII case already;
   * Postgres needs to be asked.
   */
  likeOp: string;
  /**
   * A date or timestamp cut down to a period: day, week, month, quarter or year, or the weekday or hour it recurs on.
   * A week is said by its first day (`2026-10-05`), the ISO weekday `weekStart` names (1 Monday … 7 Sunday; Monday
   * when unsaid), so a week label is a day label and sorts, survives JSON and reads alike on every engine.
   *
   * Every engine here has this and every engine spells it differently, which
   * is exactly what a style is for. The result is *text* on purpose —
   * `2026-08`, `2026-Q3` — rather than a truncated timestamp: a breakdown's
   * group key is a label, it has to survive JSON, sort correctly as a string,
   * and mean the same thing on all three engines. A `date_trunc` returning a
   * timestamp does none of those.
   *
   * SQLite has no date type, only text in a format `strftime` understands.
   * That is a real limit rather than an oversight here: a column holding
   * `14/03/2025` is not a date to SQLite either, and a bucket over it is
   * null — which the breakdown shows as a group rather than hiding.
   */
  dateBucket(expression: string, unit: DateUnit, weekStart?: number): string;
  /**
   * The clause that orders and compares text by its bytes. Absent where no
   * one clause does that for every text column, and then a binary collation
   * is refused rather than approximated.
   */
  binaryText?: string;
  /** An expression as text, for a record label that joins values into words. */
  text(expression: string): string;
  /** Text pieces joined into one: the dialect's concatenation. */
  concat(parts: readonly string[]): string;
  /**
   * How many rows meet a predicate, as one aggregate among others in a
   * SELECT. Absent, `COUNT(CASE WHEN … THEN 1 END)`, which every engine here
   * reads and which is 0, not NULL, over no rows.
   */
  countWhere?(predicate: string): string;
  /**
   * Said between a common table expression's name and its body. Postgres 12
   * and later inline a CTE referenced once and materialize one referenced
   * twice; a row scope's CTE is referenced as often as the read joins its
   * table, and materializing it copies the whole scoped slice before the
   * outer filter, sort and limit can use an index (rowScope.ts).
   */
  cteHint?: string;
  /**
   * The engine, for what a style's hooks cannot say one at a time: a computed
   * column's date arithmetic and its yes-or-no (computed.ts). Absent is SQLite's.
   */
  dialect?: 'sqlite' | 'postgres' | 'mysql' | 'duckdb' | 'mssql' | 'clickhouse';
  /**
   * Optional custom case-insensitive LIKE expression builder when neither `LIKE`
   * nor `ILIKE` is case-insensitive on its own (e.g., MySQL/MSSQL using
   * `LOWER(col) LIKE LOWER(?) ESCAPE '#'`).
   */
  like?(column: string, placeholder: string, escape: string): string;
  /**
   * Optional paging clause builder (default ` LIMIT <limit> OFFSET <offset>`).
   * SQL Server uses ` OFFSET <offset> ROWS FETCH NEXT <limit> ROWS ONLY`.
   */
  pageClause?(limit: string, offset: string): string;
  /**
   * Optional bounded probe SELECT builder used by `countStatement` and
   * `countEachStatement` (default `SELECT 1 AS one FROM <relation><where> LIMIT <limit>`).
   * SQL Server uses `SELECT TOP (<limit>) 1 AS one FROM <relation><where>`.
   */
  boundedSelect?(relation: string, where: string, limit: number): string;
  /**
   * One key of a JSON column (`specs.capacity`, definedFields.ts): as its JSON
   * value (a select or a sort), as text (an equality, a pattern, emptiness;
   * a yes-or-no as `true`/`false`), or as a number where it holds one (a
   * range against a number). The key is an identifier, checked where the
   * path resolves, so it is written as a literal. Absent: no JSON keys here.
   */
  jsonKey?(expression: string, key: string, as: 'value' | 'text' | 'number'): string;
  /** Whether a JSON key's list (or its one value) holds any of the bound values: `has` on a many-of-a-list field. */
  jsonHas?(expression: string, key: string, holes: readonly string[]): string;
  /**
   * The built-in type a column of `type` (ColumnMeta.type, the catalog's own word) compares as, where a comparison
   * names its operator by schema: PostgreSQL's `OPERATOR(pg_catalog.=)`, as `name` (what an IN list is read as) and
   * whether a pattern reads it as text. A bare `=` resolves through the search_path, where an exact signature
   * pg_catalog lacks (`varchar = varchar`) wins over pg_catalog's own. Undefined for every other type (an enum, an
   * extension's citext), whose operators are its own and stay as written. Only where `buildWhere` is told the types
   * (`types`): an App's scoped reads.
   */
  builtin?(type: string): { readonly name: string; readonly text: boolean } | undefined;
  /** A condition that holds for no row, said with no operator a search_path can shadow where the dialect has one. */
  never?: string;
}

/** The periods a breakdown can group dates by: a calendar's (day to year), and the two that recur — the ISO
    weekday, "1" (Monday) to "7", and the hour of the day, "00" to "23" — which a heat map crosses. */
export type DateUnit = 'day' | 'week' | 'month' | 'quarter' | 'year' | 'weekday' | 'hour';

/** How many days a date is past its week's first day, `start` the ISO weekday it starts on, from the ISO weekday
    expression `isoDay`: `(isoDay + 7 - start) % 7`, so Monday is 0 in a Monday week and Sunday 0 in a Sunday one. */
const intoWeek = (isoDay: string, start: number) => `(${isoDay} + ${7 - start}) % 7`;

/** A week start as the SQL may say it: an ISO weekday, 1 to 7, Monday when unsaid. Never a request's text. */
export function weekStartDay(weekStart: number | undefined): number {
  if (weekStart === undefined) return 1;
  if (!Number.isInteger(weekStart) || weekStart < 1 || weekStart > 7)
    throw new Error(`A week starts on an ISO weekday, 1 (Monday) to 7 (Sunday), not ${String(weekStart).slice(0, 20)}.`);
  return weekStart;
}

export const ANSI_STYLE: SqlStyle = {
  dialect: 'sqlite',
  // Doubling an embedded quote is the standard escape and is what makes a
  // table called `weird"name` safe rather than a syntax error.
  quote: (id) => `"${id.replace(/"/g, '""')}"`,
  placeholder: () => '?',
  likeOp: 'LIKE',
  /* `strftime` has no quarter, so it is arithmetic on the month: 1–3 → 1.
     Written with the engine's own integer division rather than a CASE, which
     would be four branches to say one sum. */
  /* A week: `weekday N` moves forward to the week's last day (N counts from Sunday at 0) or stays on it, and six
     days back is its first, the date alone. */
  dateBucket: (e, unit, weekStart) =>
    unit === 'week'
      ? `strftime('%Y-%m-%d', ${e}, 'weekday ${(weekStartDay(weekStart) + 6) % 7}', '-6 days')`
      : unit === 'quarter'
        ? `strftime('%Y', ${e}) || '-Q' || CAST((CAST(strftime('%m', ${e}) AS INTEGER) + 2) / 3 AS TEXT)`
        : unit === 'weekday'
          ? /* `%w` counts from Sunday at 0; the ISO week starts on Monday at 1, as the other two engines say it. */
            `CAST((CAST(strftime('%w', ${e}) AS INTEGER) + 6) % 7 + 1 AS TEXT)`
          : `strftime('${{ day: '%Y-%m-%d', month: '%Y-%m', year: '%Y', hour: '%H' }[unit]}', ${e})`,
  // SQLite's default, said aloud so a column declared NOCASE cannot change it.
  binaryText: ' COLLATE BINARY',
  text: (e) => `CAST(${e} AS TEXT)`,
  concat: (parts) => `(${parts.join(' || ')})`,
  /* json1: json_extract reads a true as 1, so text says a yes-or-no by its JSON type. */
  jsonKey: (e, key, as) =>
    as === 'value'
      ? `json_extract(${e}, '$.${key}')`
      : as === 'number'
        ? `CASE WHEN json_type(${e}, '$.${key}') IN ('integer', 'real') THEN json_extract(${e}, '$.${key}') END`
        : `CASE json_type(${e}, '$.${key}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE CAST(json_extract(${e}, '$.${key}') AS TEXT) END`,
  jsonHas: (e, key, holes) => `EXISTS (SELECT 1 FROM json_each(${e}, '$.${key}') WHERE value IN (${holes.join(', ')}))`,
};

export const POSTGRES_STYLE: SqlStyle = {
  dialect: 'postgres',
  quote: ANSI_STYLE.quote,
  placeholder: (i) => `$${i}`,
  likeOp: 'ILIKE',
  /* `to_char` rather than `date_trunc`, for the text the interface says it
     returns. `Q` is a to_char field, so the quarter needs no arithmetic. */
  /* A week: the date less the days it is past its week's first (`date - integer` is a date). */
  dateBucket: (e, unit, weekStart) =>
    unit === 'week'
      ? `to_char(CAST(${e} AS date) - CAST(${intoWeek(`CAST(EXTRACT(ISODOW FROM ${e}) AS integer)`, weekStartDay(weekStart))} AS integer), 'YYYY-MM-DD')`
      : `to_char(${e}, '${{ day: 'YYYY-MM-DD', month: 'YYYY-MM', quarter: 'YYYY-"Q"Q', year: 'YYYY', weekday: 'ID', hour: 'HH24' }[unit]}')`,
  /* "C" is byte order in every encoding and every database, whatever the
     cluster's or the column's own collation says. */
  binaryText: ' COLLATE "C"',
  text: (e) => `CAST(${e} AS TEXT)`,
  concat: (parts) => `(${parts.join(' || ')})`,
  countWhere: (predicate) => `COUNT(*) FILTER (WHERE ${predicate})`,
  /* Through jsonb whatever the column is (json or jsonb): `->` orders numbers as numbers, `->>` is the text,
     `?|` asks a list's elements (and a lone string) for any of the values. */
  jsonKey: (e, key, as) =>
    as === 'value'
      ? `((${e})::jsonb -> '${key}')`
      : as === 'number'
        ? `CASE WHEN jsonb_typeof((${e})::jsonb -> '${key}') = 'number' THEN ((${e})::jsonb ->> '${key}')::numeric END`
        : `((${e})::jsonb ->> '${key}')`,
  jsonHas: (e, key, holes) => `(((${e})::jsonb -> '${key}') ?| ARRAY[${holes.join(', ')}]::text[])`,
  /* information_schema's data_type, which says a domain by its base type: a varchar is read as text, as pg_catalog
     compares it, and a char as bpchar, which keeps its trailing blanks insignificant without char(1)'s truncation. */
  builtin: (type) => {
    const name = POSTGRES_BUILTIN[type];
    return name === undefined ? undefined : { name, text: name === 'text' || name === 'bpchar' };
  },
  never: 'FALSE',
};

/* The types a comparison names pg_catalog's operator for, by information_schema's word for them, and the name an IN
   list is cast to. Absent: USER-DEFINED (an enum, citext, an extension's type) and ARRAY. */
const POSTGRES_BUILTIN: Readonly<Record<string, string>> = Object.assign(Object.create(null), {
  text: 'text',
  'character varying': 'text',
  character: 'bpchar',
  smallint: 'int2',
  integer: 'int4',
  bigint: 'int8',
  numeric: 'numeric',
  real: 'float4',
  'double precision': 'float8',
  boolean: 'bool',
  uuid: 'uuid',
  date: 'date',
  'timestamp without time zone': 'timestamp',
  'timestamp with time zone': 'timestamptz',
  'time without time zone': 'time',
  'time with time zone': 'timetz',
  interval: 'interval',
  bytea: 'bytea',
  jsonb: 'jsonb',
  inet: 'inet',
});

/**
 * Postgres 12 and later: row-scope CTEs stay inlined however often a read
 * joins their table. The adapter picks it once it knows the server's version
 * (PostgresAdapter.scopeStyle); an older server keeps POSTGRES_STYLE, where every CTE
 * is materialized anyway and the hint would be a syntax error.
 */
export const POSTGRES_INLINE_STYLE: SqlStyle = { ...POSTGRES_STYLE, cteHint: ' NOT MATERIALIZED' };

/** MySQL 8 / MariaDB style: backtick quoting, `?` placeholders, case-insensitive LOWER LIKE, and ISO period labels. */
export const MYSQL_STYLE: SqlStyle = {
  dialect: 'mysql',
  quote: (id) => `\`${id.replace(/`/g, '``')}\``,
  placeholder: () => '?',
  likeOp: 'LIKE',
  like: (col, hole, escape) => `LOWER(${col}) LIKE LOWER(${hole}) ESCAPE '${escape}'`,
  /* WEEKDAY() returns 0=Monday..6=Sunday, so ISO weekday is WEEKDAY(e)+1. */
  dateBucket: (e, unit, weekStart) =>
    unit === 'week'
      ? `DATE_FORMAT(DATE_SUB(DATE(${e}), INTERVAL (WEEKDAY(${e}) + ${8 - weekStartDay(weekStart)}) % 7 DAY), '%Y-%m-%d')`
      : unit === 'quarter'
        ? `CONCAT(YEAR(${e}), '-Q', QUARTER(${e}))`
        : unit === 'weekday'
          ? `CAST(WEEKDAY(${e}) + 1 AS CHAR)`
          : unit === 'hour'
            ? `DATE_FORMAT(${e}, '%H')`
            : `LEFT(${e}, ${{ day: 10, month: 7, year: 4 }[unit]})`,
  binaryText: ' COLLATE utf8mb4_bin',
  text: (e) => `CAST(${e} AS CHAR)`,
  concat: (parts) => `CONCAT(${parts.join(', ')})`,
  jsonKey: (e, key, as) =>
    as === 'value'
      ? `JSON_EXTRACT(${e}, '$.${key}')`
      : as === 'number'
        ? `CASE WHEN JSON_TYPE(JSON_EXTRACT(${e}, '$.${key}')) IN ('INTEGER', 'DOUBLE', 'DECIMAL') THEN CAST(JSON_UNQUOTE(JSON_EXTRACT(${e}, '$.${key}')) AS DECIMAL(38,10)) END`
        : `JSON_UNQUOTE(JSON_EXTRACT(${e}, '$.${key}'))`,
};

/** DuckDB style: ANSI double-quote identifiers, `$1` placeholders, ILIKE, FILTER aggregate, and ISO period labels. */
export const DUCKDB_STYLE: SqlStyle = {
  dialect: 'duckdb',
  quote: ANSI_STYLE.quote,
  placeholder: (i) => `$${i}`,
  likeOp: 'ILIKE',
  /* DuckDB `isodow` returns 1=Monday..7=Sunday; DATE - INTEGER yields DATE. */
  dateBucket: (e, unit, weekStart) =>
    unit === 'week'
      ? `strftime(CAST(${e} AS DATE) - CAST(${intoWeek(`CAST(isodow(CAST(${e} AS DATE)) AS INTEGER)`, weekStartDay(weekStart))} AS INTEGER), '%Y-%m-%d')`
      : unit === 'quarter'
        ? `strftime(CAST(${e} AS TIMESTAMP), '%Y') || '-Q' || CAST(quarter(CAST(${e} AS TIMESTAMP)) AS VARCHAR)`
        : unit === 'weekday'
          ? `CAST(isodow(CAST(${e} AS TIMESTAMP)) AS VARCHAR)`
          : `strftime(CAST(${e} AS TIMESTAMP), '${{ day: '%Y-%m-%d', month: '%Y-%m', year: '%Y', hour: '%H' }[unit]}')`,
  binaryText: ' COLLATE POSIX',
  text: (e) => `CAST(${e} AS VARCHAR)`,
  concat: (parts) => `(${parts.join(' || ')})`,
  countWhere: (predicate) => `COUNT(*) FILTER (WHERE ${predicate})`,
};

/** SQL Server (T-SQL) style: bracket quoting, `@p1` placeholders, OFFSET…FETCH paging, and ISO period labels. */
export const MSSQL_STYLE: SqlStyle = {
  dialect: 'mssql',
  quote: (id) => `[${id.replace(/\]/g, ']]')}]`,
  placeholder: (i) => `@p${i}`,
  likeOp: 'LIKE',
  like: (col, hole, escape) => `LOWER(${col}) LIKE LOWER(${hole}) ESCAPE '${escape}'`,
  pageClause: (limit, offset) => ` OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
  boundedSelect: (relation, where, limit) => `SELECT TOP (${limit}) 1 AS one FROM ${relation}${where}`,
  /* `((DATEPART(WEEKDAY, e) + @@DATEFIRST + 5) % 7) + 1` yields ISO 1=Monday..7=Sunday regardless of @@DATEFIRST. */
  dateBucket: (e, unit, weekStart) => {
    const isoDay = `(((DATEPART(WEEKDAY, ${e}) + @@DATEFIRST + 5) % 7) + 1)`;
    return unit === 'week'
      ? `CONVERT(VARCHAR(10), DATEADD(DAY, -(${intoWeek(isoDay, weekStartDay(weekStart))}), CAST(${e} AS DATE)), 23)`
      : unit === 'day'
        ? `CONVERT(VARCHAR(10), ${e}, 23)`
        : unit === 'month'
          ? `CONVERT(VARCHAR(7), ${e}, 23)`
          : unit === 'quarter'
            ? `CONCAT(YEAR(${e}), '-Q', DATEPART(QUARTER, ${e}))`
            : unit === 'year'
              ? `CAST(YEAR(${e}) AS VARCHAR(4))`
              : unit === 'weekday'
                ? `CAST(${isoDay} AS VARCHAR(1))`
                : `RIGHT('0' + CAST(DATEPART(HOUR, ${e}) AS VARCHAR(2)), 2)`;
  },
  text: (e) => `CAST(${e} AS NVARCHAR(MAX))`,
  concat: (parts) => `CONCAT(${parts.join(', ')})`,
};

/** ClickHouse style: backtick quoting, `?` placeholders (bound as typed ClickHouse HTTP params), ILIKE, and ISO period labels. */
export const CLICKHOUSE_STYLE: SqlStyle = {
  dialect: 'clickhouse',
  quote: (id) => `\`${id.replace(/`/g, '``')}\``,
  placeholder: () => '?',
  likeOp: 'ILIKE',
  /* ClickHouse `toDayOfWeek(d)` returns 1=Monday..7=Sunday. */
  dateBucket: (e, unit, weekStart) =>
    unit === 'week'
      ? `formatDateTime(subtractDays(toDate(${e}), ${intoWeek(`toDayOfWeek(${e})`, weekStartDay(weekStart))}), '%Y-%m-%d')`
      : unit === 'quarter'
        ? `concat(toString(toYear(${e})), '-Q', toString(toQuarter(${e})))`
        : unit === 'weekday'
          ? `toString(toDayOfWeek(${e}))`
          : `formatDateTime(${e}, '${{ day: '%Y-%m-%d', month: '%Y-%m', year: '%Y', hour: '%H' }[unit]}')`,
  text: (e) => `toString(${e})`,
  concat: (parts) => `concat(${parts.join(', ')})`,
  countWhere: (predicate) => `countIf(${predicate})`,
};

/** One ORDER BY term: an expression and its direction, and the vocabulary it sorts by where it has one. */
interface OrderTerm {
  expression: string;
  direction: 'asc' | 'desc';
  /** The values in their declared order (schema.ts `declaredOrder`). */
  declared?: readonly string[];
  /** An empty value after every other, in either direction: said as `IS NULL` first, which every dialect reads (view.ts). */
  nulls?: 'last';
}

/**
 * An ORDER BY clause, or nothing. A term with a declared vocabulary sorts its
 * values in the order they were written, through a CASE every engine reads,
 * anything outside it (NULL, where the column may hold one) after the last
 * and the value itself as the tiebreak there. The values are bound
 * parameters like any other, numbered from `startIndex`: the clause sits
 * after the WHERE, so its parameters follow the WHERE's. A term already
 * written as text (an alias, a distance) is passed through.
 */
export function orderClauseSql(terms: readonly (OrderTerm | string)[], style: SqlStyle, startIndex = 1): SqlFragment {
  if (!terms.length) return { text: '', params: [] };
  const params: unknown[] = [];
  const text = terms
    .map((term) => {
      if (typeof term === 'string') return term;
      const dir = term.direction === 'desc' ? 'DESC' : 'ASC';
      const last = term.nulls === 'last' ? `${term.expression} IS NULL ASC, ` : '';
      if (!term.declared?.length) return `${last}${term.expression} ${dir}`;
      const rank = term.declared
        .map((value, at) => {
          params.push(value);
          return `WHEN ${style.placeholder(startIndex + params.length - 1)} THEN ${at}`;
        })
        .join(' ');
      return `${last}CASE ${term.expression} ${rank} ELSE ${term.declared.length} END ${dir}, ${term.expression} ${dir}`;
    })
    .join(', ');
  return { text: ` ORDER BY ${text}`, params };
}

/**
 * An expression under a requested collation. Unrequested, it is unchanged; a
 * collation the style cannot say is refused, never dropped: silently falling
 * back to the column's collation is the disagreement this exists to prevent.
 */
export function collate(expression: string, collation: unknown, style: SqlStyle): string {
  if (collation === undefined) return expression;
  if (collation !== 'binary' || !style.binaryText) throw new RequestFault('This comparison cannot be made by bytes on this database.');
  return `${expression}${style.binaryText}`;
}

const COMPARISONS: ReadonlySet<string> = new Set(['=', '!=', '>', '>=', '<', '<=']);

/**
 * Compile a filter to a WHERE clause plus bound parameters.
 *
 * `startIndex` exists for Postgres, where placeholders are numbered across the
 * whole statement rather than positional.
 *
 * `column` exists for views. A multi-table statement needs
 * `"customer_1"."name"` where a single-table one needs `"name"`, and the
 * difference is *only* how an identifier is written — the operators, the
 * empty-IN case, the LIKE wrapping and the invariant that every value is a
 * bound parameter are the same either way. Passing the resolver in keeps one
 * predicate builder rather than two that can drift; a second copy of this
 * function is a second chance to interpolate a value by accident.
 */
export function buildWhere(
  filter: Filter | undefined,
  style: SqlStyle,
  startIndex = 1,
  /* Told the condition too, so a JSON key can be read as the comparison needs it (SqlStyle.jsonKey). */
  column: (name: string, condition?: Condition) => string = (name) => style.quote(name),
  /** How a column-to-column comparison's other side is written; absent, one is refused. */
  other?: (name: string) => string,
  /** How `has` is written for a column naming a record's tags, given the bound labels' placeholders; absent, `has` is refused. */
  membership?: (name: string, holes: readonly string[]) => string,
  /** How an `any` condition is written: an EXISTS over the child's rows, binding nothing of its own; absent, one is refused. */
  exists?: (rows: AnyRows) => string,
  /** Whether a condition may compare as a foreign key does (`Condition.equality`): a scoped write's own reads only. */
  references = false,
  /** The catalog's type of a column the filter names, where the style names its operators by schema
   * (SqlStyle.builtin): an App's scoped reads. Absent, or undefined for a name, the operator as written. */
  types?: (name: string) => string | undefined,
  /** Whether a condition may carry a resolved relationship test (`Condition.via`): a row scope's own relations only. */
  via = false,
  /** How an `any` condition is written when its child's values are bound here, in order, with the rest of the
      filter: a read that resolves the child itself (anyRows.ts). Absent, and without `exists`, one is refused. */
  inline?: (rows: AnyRows) => InlineRows,
  /** How a `within` condition's subquery is read (`Condition.within`): its relation, scoped where the read is. Absent, one is refused. */
  within?: (rows: WithinRows) => WithinPlan,
): SqlFragment {
  /* Before anything: a computed column read where nobody wrote its expression would be a column by that name, or no
     condition at all if the groups were empty. Refused, never dropped. */
  if (filter?.computed !== undefined) throw new RequestFault('This read cannot use a computed column.');
  if (!filter?.groups.length) return { text: '', params: [] };
  const params: unknown[] = [];
  let index = startIndex;
  const next = () => style.placeholder(index++);
  const never = style.never ?? '1 = 0';
  /* PostgreSQL's own operator for a built-in type, named so: a schema author's `=` on the search_path cannot decide
     which rows a policy or a filter admits (SqlStyle.builtin). */
  const builtin = (name: string) => {
    const type = types?.(name);
    return type === undefined ? undefined : style.builtin?.(type);
  };
  const operator = (op: string) => `OPERATOR(pg_catalog.${op === '!=' ? '<>' : op})`;
  /* ILIKE … ESCAPE is `~~*` of like_escape, as the parser rewrites it; spelled so, the operator can be named. */
  const pattern = (col: string, name: string) =>
    style.like
      ? style.like(col, next(), LIKE_ESCAPE)
      : style.likeOp === 'ILIKE' && builtin(name)?.text
        ? `${col} ${operator('~~*')} pg_catalog.like_escape(${next()}, '${LIKE_ESCAPE}')`
        : `${col} ${style.likeOp} ${next()} ESCAPE '${LIKE_ESCAPE}'`;

  /* A condition every group holds is said once, before the OR: the same
     rows (AND distributes over OR in SQL's three-valued logic too), and the
     shape an engine can read a range from. A keyset page's bound is in every
     branch of its continuation (keysetPage.ts); SQLite read the OR-of-ANDs
     as one index search per branch and a sort of everything they found —
     page two of a million rows was 150 ms — and the factored form as one
     range, 0.1 ms. */
  const nonempty = filter.groups.filter((g) => g.length);
  const common =
    nonempty.length > 1
      ? nonempty[0].filter(
          (c, at) => nonempty[0].findIndex((d) => sameCondition(c, d)) === at && nonempty.every((g) => g.some((d) => sameCondition(c, d))),
        )
      : [];
  const rest = common.length ? nonempty.map((g) => g.filter((c) => !common.some((d) => sameCondition(c, d)))) : nonempty;
  const compile = (group: Condition[]) =>
    group
      .map((c) => {
        if (c.collation !== undefined && !COMPARISONS.has(c.op)) {
          throw new RequestFault('Only a comparison can compare text by bytes.');
        }
        /* Before the column is written: a relationship test names its own columns and binds nothing. */
        if (c.via !== undefined) {
          if (!via || typeof c.via.text !== 'string') throw new RequestFault('This read cannot ask about a related row.');
          return c.via.text;
        }
        /* Before the column is written: child rows are no column of this row. Their
           values are bound where their relation is planned (rowScope.ts `filtered`),
           so the EXISTS carries no parameter here and the numbering is untouched. */
        if (c.any !== undefined) {
          if ((!exists && !inline) || typeof c.any !== 'object' || c.any === null || c.within !== undefined)
            throw new RequestFault('This read cannot ask about the rows that point at it.');
          let text: string;
          if (exists) text = exists(c.any);
          else {
            /* The child's own values are bound here, after everything before it and before everything after: the
               text and the parameters are written in one order, which is the only thing a `$n` needs. */
            const rows = inline!(c.any);
            let narrowed = '';
            if (c.any.filter?.groups.length) {
              /* No hooks: a second `any` inside, a column on the right and a resolved test are refused, never dropped. */
              const inner = buildWhere(c.any.filter, style, index, rows.column, undefined, undefined, undefined, false, rows.types);
              params.push(...inner.params);
              index += inner.params.length;
              narrowed = inner.text ? ` AND (${inner.text.slice(' WHERE '.length)})` : '';
            }
            text = `EXISTS (SELECT 1 FROM ${rows.relation} ${rows.alias} WHERE ${rows.on}${narrowed})`;
          }
          /* `no task …` is the same rows asked the other way: none of them matches. */
          return c.op === 'isNull' ? `NOT ${text}` : text;
        }
        /* Before the column is written by an operator: another table's keys are no value. One level only — the rows'
           own conditions are compiled with no hooks, so an `in` or an `any` inside them is refused, never dropped. */
        if (c.within !== undefined) {
          if (
            !within ||
            typeof c.within !== 'object' ||
            c.within === null ||
            c.op !== 'in' ||
            c.other !== undefined ||
            c.equality !== undefined
          )
            throw new RequestFault("This read cannot compare a column with another table's rows.");
          const plan = within(c.within);
          let narrowed = '';
          if (plan.column && c.within.filter?.groups.length) {
            const inner = buildWhere(c.within.filter, style, index, plan.column, undefined, undefined, undefined, false, plan.types);
            params.push(...inner.params);
            index += inner.params.length;
            narrowed = inner.text;
          }
          const col = column(c.column, c);
          const typed = builtin(c.column) && plan.key !== undefined && style.builtin?.(plan.key);
          return typed ? `${col} ${operator('=')} ANY (${plan.select}${narrowed})` : `${col} IN (${plan.select}${narrowed})`;
        }
        /* Before the column is written: a record's tags are no column. */
        if (c.op === 'has') {
          if (!membership || c.other !== undefined) throw new RequestFault("This read cannot ask a record's tags.");
          const labels = (Array.isArray(c.value) ? c.value : [c.value]).filter((v) => typeof v === 'string' || typeof v === 'number');
          if (!labels.length) return never;
          const holes = labels.map((v) => {
            params.push(String(v));
            return next();
          });
          return membership(c.column, holes);
        }
        if (c.equality !== undefined) {
          const { operator, type, left, right } = (c.equality ?? {}) as Partial<ConditionEquality>;
          if (
            !references ||
            c.op !== '=' ||
            c.collation !== undefined ||
            (c.other !== undefined && (!other || typeof c.other !== 'string')) ||
            typeof operator !== 'string' ||
            !SQL_OPERATOR.test(operator) ||
            ![type, left, right].every((part, at) => (at > 0 && part === undefined) || (typeof part === 'string' && SQL_TYPE.test(part)))
          )
            throw new RequestFault('This read cannot compare as a foreign key does.');
          /* A reference column on the right, as ri_triggers.c joins a key to its references: of its own type already. */
          if (c.other !== undefined)
            return `${column(c.column, c)}${left ? `::${left}` : ''} OPERATOR(${operator}) ${other!(c.other)}${right ? `::${right}` : ''}`;
          params.push(c.value ?? null);
          return `${column(c.column, c)}${left ? `::${left}` : ''} OPERATOR(${operator}) ${next()}::${type}${right ? `::${right}` : ''}`;
        }
        const col = collate(column(c.column, c), c.collation, style);
        if (c.other !== undefined) {
          if (!other || typeof c.other !== 'string' || !COMPARISONS.has(c.op)) {
            throw new RequestFault('This read cannot compare two columns.');
          }
          const op = builtin(c.column) && builtin(c.other) ? operator(c.op) : c.op;
          return `${col} ${op} ${collate(other(c.other), c.collation, style)}`;
        }
        switch (c.op) {
          case 'isNull':
            return `${col} IS NULL`;
          case 'isNotNull':
            return `${col} IS NOT NULL`;
          case 'in': {
            const list = Array.isArray(c.value) ? c.value : [c.value];
            if (!list.length) return never; // an empty IN matches nothing
            /* IN has no operator to name: the same rows as `= ANY` of the list read as the column's type.
               Binding one array parameter (`= ANY ($1::pg_catalog.<type>[])`) keeps the SQL constant-size
               regardless of list length instead of emitting N placeholders. */
            const typed = builtin(c.column);
            if (typed && typed.name !== 'bytea' && typed.name !== 'jsonb') {
              params.push(list.map((v) => v ?? null));
              return `${col} ${operator('=')} ANY (${next()}::pg_catalog.${typed.name}[])`;
            }
            const holes = list.map((v) => {
              params.push(v ?? null);
              return next();
            });
            if (typed) return `${col} ${operator('=')} ANY (ARRAY[${holes.join(', ')}]::pg_catalog.${typed.name}[])`;
            return `${col} IN (${holes.join(', ')})`;
          }
          /* All three go through one pattern builder, which escapes the
               wildcards in the value: `contains 50%` is a search for a
               percent sign, not a search for everything. */
          case 'contains':
          case 'startsWith':
          case 'endsWith':
            params.push(likePattern(c.value, c.op));
            return pattern(col, c.column);
          /* Bound, not escaped: the wildcards belong to whoever typed them.
               Still a parameter — the value never becomes SQL text — so the
               safety argument is unchanged, and still `ESCAPE '#'`, so the
               way to ask for a literal `%` is the same one `contains` uses
               internally. An escape with nothing after it is a character too:
               left alone it fails the statement on PostgreSQL, for some rows only. */
          case 'like':
            params.push(wholeLikePattern(c.value));
            return pattern(col, c.column);
          default: {
            /* The one field in a structured request that becomes SQL text
                 rather than a bound parameter — and until now it was checked
                 only by the config-file parser, so every endpoint that casts
                 a body to `Filter` accepted whatever it was sent. The column
                 is quoted and the value is bound; this was the gap between
                 those two, and the whole safety argument is that a structured
                 request cannot express injection.

                 Checked here rather than at each caller: one choke point
                 covers the four endpoints and anything added later. */
            if (!OPS.has(c.op)) {
              throw new RequestFault(`"${String(c.op)}" is not an operator this tool knows.`);
            }
            params.push(c.value ?? null);
            return `${col} ${builtin(c.column) ? operator(c.op) : c.op} ${next()}`;
          }
        }
      })
      .join(' AND ');

  const shared = common.length ? compile(common) : '';
  /* A group that held only the shared conditions is true once they are:
     the OR after them is then true, and not said. */
  const groupSql = rest.some((g) => !g.length) ? [] : rest.map(compile);
  if (!shared && !groupSql.length) return { text: '', params: [] };
  const alternatives = groupSql.length === 1 ? groupSql[0] : groupSql.map((g) => `(${g})`).join(' OR ');
  const text = !shared
    ? alternatives
    : !groupSql.length
      ? shared
      : `${shared} AND ${groupSql.length === 1 ? alternatives : `(${alternatives})`}`;
  if (style.likeOp === 'ILIKE') {
    for (const param of params) {
      if (
        (typeof param === 'string' && param.includes('\0')) ||
        (Array.isArray(param) && param.some((item) => typeof item === 'string' && item.includes('\0')))
      ) {
        throw new RequestFault('A filter value cannot contain a NUL character.');
      }
    }
  }
  return { text: ` WHERE ${text}`, params };
}

/** The same condition, field for field: what may be said once for every group. */
function sameCondition(a: Condition, b: Condition): boolean {
  if (a === b) return true;
  if (
    a.column !== b.column ||
    a.op !== b.op ||
    a.collation !== b.collation ||
    a.other !== b.other ||
    a.any !== b.any ||
    a.within !== b.within ||
    a.equality !== b.equality ||
    a.via?.text !== b.via?.text
  )
    return false;
  if (Array.isArray(a.value) || Array.isArray(b.value)) {
    return (
      Array.isArray(a.value) &&
      Array.isArray(b.value) &&
      a.value.length === b.value.length &&
      a.value.every((v, i) => v === (b.value as unknown[])[i])
    );
  }
  return a.value === b.value;
}
