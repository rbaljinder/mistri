/**
 * Command-handle `where` compilation (`compileWhere`, `compileJoinedWhere`,
 * `scalar`) and the `CommandTable` / `CommandCatalog` metadata shapes shared
 * by `commandDb.ts` and `commandDbAggregate.ts`.
 *
 * Leaf module: never imports `commandDb.ts`.
 */
import type { Condition, Filter } from '@mistriwork/engine/adapters/adapter.js';
import { foldConstants, readsMe, type ComputedColumn, type ComputedNode, type ComputedType } from '@mistriwork/engine/shared/computed.js';
import { compileWhere as compilePageWhere } from '@mistriwork/engine/shared/pageWhere.js';
import { authorFault } from '@mistriwork/engine/shared/refusal.js';
import { ANY_CONDITION, anyConditions, parseQuery, splitClauseTail, type QueryPerson } from '@mistriwork/engine/shared/query.js';
import { rollupColumnMeta, type Rollup } from '@mistriwork/engine/shared/rollups.js';
import { parseViewQuery } from '@mistriwork/engine/shared/view.js';
import { columnKind, type ColumnKind, type DatabaseSchema, type ForeignKey, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { BusinessCommandExecutionError } from './commandErrors.js';
import { zonedNow } from '../../shared/appZone.js';
import type { CommandDerived } from './commandWhen.js';
import type { ColumnSaying } from './commandSaying.js';

/** One footprint table as the handle needs it: its key, each column's kind, and its metadata named locally. */
export interface CommandTable {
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

/** What a handle's own wheres are compiled with (see compileWhere). */
export const HANDLE = Object.freeze({ anyRows: true });

export interface Compiled {
  readonly filter: Filter;
  readonly none: boolean;
  readonly orderBy: { column: string; direction: 'asc' | 'desc' }[];
  readonly limit?: number;
  /** True when the where names a rollup (or a computed column reading one), so the read runs through readView / readViewCount. */
  readonly view?: true;
}

/* A handler's misuse of its handle: refused, and told to the operator first as the App author's to fix
   (refusal.ts authorFault); the caller hears the fixed sentence. */
export function authorMistake(message: string): never {
  throw authorFault(new BusinessCommandExecutionError('invalid_result'), message);
}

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

export const isTemplate = (value: unknown): value is TemplateStringsArray =>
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

function namesReferencePath(table: CommandTable, text: string): boolean {
  const plain = splitClauseTail(text).head.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ');
  for (const [, col] of plain.matchAll(/(?:^|[\s(])([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*/g)) {
    if (col && Object.hasOwn(table.kinds, col)) return true;
  }
  return false;
}

/**
 * A where that asks about the rows pointing at this one (`any line where qty > 5`, `no payment`), read against the
 * tables the handle declares and no others: the child must be one of them, or the where is refused by name.
 */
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

export function scalar(table: CommandTable, column: string, value: unknown): string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  throw new TypeError(`${table.name}.${column}: a where compares text, numbers and booleans.`);
}

export function compileJoinedWhere(
  where: Record<string, unknown>,
  knownAliases: ReadonlySet<string>,
  baseTable: CommandTable,
  now: Date,
): Filter {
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
