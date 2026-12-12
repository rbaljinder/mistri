import {
  buildWhere,
  clampLimit,
  orderClause,
  clampOffset,
  countStatement,
  lanesStatement,
  withoutLaneRow,
  Refusal,
  conditionalExpected,
  isConditionalExpected,
  type Filter,
  type QueryRequest,
  type QueryResult,
  type ScopedReads,
  type SqlFragment,
  type SqlStyle,
} from '../adapter.js';
import { findTable, type DatabaseSchema, type TableMeta } from '../../shared/schema.js';
import { COUNT_EACH_MAX, countEachRows } from '../../shared/reads.js';
import { isCapturedScopeCatalog } from '../../shared/scopeCatalog.js';
import { ScopedRelations, snapshotRowScope, type RowScope } from '../../shared/rowScope.js';
import { compileView, compileViewCount } from '../../shared/view.js';
import { compileBreakdown, compileBreakdownCount } from '../../shared/breakdown.js';
import { compileAggregate } from '../../shared/aggregate.js';
import { compileCte } from '../../shared/cte.js';
import { childRows, plannedWithin, withinRows } from '../../shared/anyRows.js';
import type { AnyRows, WithinPlan, WithinRows } from '../../shared/filter.js';
import { readExactly, summed } from '../../shared/decimals.js';
import { RequestFault } from '../../shared/refusal.js';
import { asksComputed, withComputedWhere } from '../../shared/computedWhere.js';
import { storedTextOf, storedTextSelect } from './storedText.js';
import { coercePgNumericRows } from '../postgresValues.js';

interface CapturedPlainCost {
  readonly nodes: number;
  readonly characters: number;
  readonly depth: number;
  readonly maxKeys: number;
}

let capturedPlainCost: ((value: object) => CapturedPlainCost | undefined) | undefined;
let registerPlainData: ((value: object, cost: CapturedPlainCost) => void) | undefined;

/** Wire server evidence's frozen-capture registry into adapters without an adapters -> server import. */
export function keepScopedCaptured(
  costOf: (value: object) => CapturedPlainCost | undefined,
  register: (value: object, cost: CapturedPlainCost) => void,
): void {
  capturedPlainCost = costOf;
  registerPlainData = register;
}

/** Record an adapter-built, recursively frozen plain object/array so captureTenantData can reuse it in O(1). */
export function noteTrustedPlainData(value: object, cost: CapturedPlainCost): void {
  registerPlainData?.(value, cost);
}

/** Structured read arguments must not retain mutable values across driver
 * waits. This is deliberately separate from stricter nonempty policy filters:
 * an empty user filter is fine, because it never replaces the bound policy.
 * A caller whose input has a larger bound of its own (the command journal's
 * receipt) names it, and the refusal past it, in `limits`. */
export function snapshotScopedData<T>(input: T, limits?: { readonly characters: number; readonly overflow: string }): T {
  const most = limits?.characters ?? 1_048_576;
  if (input !== null && typeof input === 'object' && capturedPlainCost) {
    const cost = capturedPlainCost(input);
    if (cost && cost.nodes <= 32_768 && cost.depth <= 16 && cost.maxKeys <= 8192) {
      if (cost.characters > most) throw new Refusal(limits?.overflow ?? 'Invalid structured operation.');
      return input;
    }
  }
  let nodes = 0;
  let characters = 0;
  let bytes = 0;
  const fail = (): never => {
    throw new Refusal('Invalid structured operation.');
  };
  const tooLong = (): never => {
    throw new Refusal(limits?.overflow ?? 'Invalid structured operation.');
  };
  const copy = (value: unknown, depth = 0): unknown => {
    if (++nodes > 32_768 || depth > 16) return fail();
    if (value === undefined || value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      characters += value.length;
      if (characters > most) return tooLong();
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'object') return fail();
    if (capturedPlainCost) {
      const cost = capturedPlainCost(value);
      if (cost && cost.maxKeys <= 8192) {
        if ((nodes += cost.nodes - 1) > 32_768 || depth + cost.depth > 16) return fail();
        characters += cost.characters;
        if (characters > most) return tooLong();
        return value;
      }
    }
    // A file's bytes: copied, and bounded as the characters are (the largest upload an App may accept).
    if (value instanceof Uint8Array && (Object.getPrototypeOf(value) === Uint8Array.prototype || Buffer.isBuffer(value))) {
      bytes += value.byteLength;
      if (bytes > 26_214_400) return fail();
      return Buffer.from(value);
    }
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return fail();
    const keys = Reflect.ownKeys(value);
    if (keys.length > 8193) return fail();
    if (array) {
      const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
      if (!Number.isInteger(length) || length > 8192 || keys.length !== length + 1) return fail();
      const result: unknown[] = [];
      for (let i = 0; i < length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return fail();
        result.push(copy(descriptor.value, depth + 1));
      }
      return result;
    }
    const result: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (typeof key !== 'string' || !descriptor.enumerable || !('value' in descriptor)) return fail();
      characters += key.length;
      if (characters > most) return tooLong();
      result[key] = copy(descriptor.value, depth + 1);
    }
    if (isConditionalExpected(value)) conditionalExpected(result);
    return result;
  };
  return copy(input) as T;
}

/** Dialect-independent policy binding. The driver only executes compiler output
 * on its existing read handle; consumers never receive that execute function.
 * Snapshot the trusted catalog too, so a later refresh cannot change the
 * graph/columns against which this capability was bound — except a catalog
 * `captureScopeCatalog` already detached and deeply froze, which nothing can
 * change: a tenant source binds a reader per operation over one of those, and
 * copying it each time cost milliseconds per read on a wide catalog.
 */
export function createScopedReads(
  catalog: DatabaseSchema,
  input: RowScope,
  style: SqlStyle,
  /** Execution formatting only: it never changes the compiled statement or scope. */
  execute: (statement: SqlFragment, hint?: { binary?: true; numericColumns?: readonly string[] }) => Promise<QueryResult>,
  /** A scoped write's own guards: a condition may compare as a foreign key does (`Condition.equality`). Never an App's reads. */
  references = false,
): ScopedReads {
  const schema = isCapturedScopeCatalog(catalog) ? catalog : structuredClone(catalog);
  const scope = snapshotRowScope(schema, input);
  const tableFor = (id: string) => {
    const table = findTable(schema, id);
    if (!table) throw new Refusal('Unknown resource in scoped read.');
    return table;
  };
  /* Each column's type, so a comparison names the database's own operator for it (SqlStyle.builtin). */
  const typeIn = (table: TableMeta) => (name: string) => table.columns.find((column) => column.name === name)?.type;
  const from = (id: string, filter?: Filter, lanesOrder?: QueryRequest['orderBy']) => {
    const table = tableFor(id);
    const column = (name: string): string => {
      if (!table.columns.some((column) => column.name === name)) throw new RequestFault('Unknown column in scoped read.');
      return style.quote(name);
    };
    const relations = new ScopedRelations(schema, style, scope, schema);
    const relation = relations.table(id);
    /* Rows that point at this one (`any`/`no`) are read through the reader's own scope, as this table's rows are: the
       child is a relation of this statement, planned here with its values bound ahead of the outer filter's, so the
       EXISTS carries none. A child the reader's catalog does not hold is refused (ScopedRelations.table). */
    const planned = new Map<AnyRows, string>();
    /* Another table's keys (`in`) are read through the reader's own scope too: the same relation a direct read of that
       table is (its tenant, its row policy), narrowed by the test's own conditions, planned here so its values bind
       ahead of the outer filter's and the subquery carries none. A table the reader's catalog does not hold is
       refused (ScopedRelations.table). */
    const subqueries = new Map<WithinRows, WithinPlan>();
    for (const group of filter?.groups ?? []) {
      for (const c of group) {
        if (c.within !== undefined && !subqueries.has(c.within)) {
          const { table: other, key, type } = withinRows(schema, c.within);
          const source = c.within.filter?.groups.length ? relations.filtered(other.id, c.within.filter) : relations.table(other.id);
          subqueries.set(c.within, plannedWithin(style, source, key, type));
        }
        if (c.any === undefined || planned.has(c.any)) continue;
        const { child, join } = childRows(schema, id, c.any, style);
        const source = c.any.filter?.groups.length ? relations.filtered(child.id, c.any.filter) : relations.table(child.id);
        const alias = style.quote('_tw_any');
        planned.set(c.any, `EXISTS (SELECT 1 FROM ${source} ${alias} WHERE ${join(alias, relation)})`);
      }
    }
    const prefix = relations.finish();
    const exists = planned.size
      ? (rows: AnyRows) =>
          planned.get(rows) ??
          ((): never => {
            throw new RequestFault('This read cannot ask about the rows that point at it.');
          })()
      : undefined;
    const within = subqueries.size
      ? (rows: WithinRows) =>
          subqueries.get(rows) ??
          ((): never => {
            throw new RequestFault("This read cannot compare a column with another table's rows.");
          })()
      : undefined;
    const orderBeforeWhere = lanesOrder !== undefined ? orderClause(lanesOrder, table, style, prefix.params.length + 1, column) : undefined;
    /* A computed column is written as its expression over this table's own columns (computedWhere.ts), each read
       through the same resolver, so a column this read cannot name is refused inside the expression as outside. */
    const own = filter && asksComputed(filter) ? withComputedWhere(filter, table, style, column, typeIn(table)) : undefined;
    const where = buildWhere(
      own?.filter ?? filter,
      style,
      prefix.params.length + (orderBeforeWhere?.params.length ?? 0) + 1,
      own?.column ?? column,
      undefined,
      undefined,
      exists,
      references,
      own?.types ?? typeIn(table),
      false,
      undefined,
      within,
    );
    return {
      table,
      column,
      relation,
      prefix,
      where,
      order: orderBeforeWhere,
      params: [...prefix.params, ...(orderBeforeWhere?.params ?? []), ...where.params],
    };
  };
  /* A SQLite sum that cannot be exact says so in its cell (decimals.ts); PostgreSQL's numeric always is. */
  const exact = <T extends { rows: readonly Record<string, unknown>[] }>(
    run: () => Promise<T>,
    measures: Parameters<typeof summed>[0],
  ): Promise<T> => (style.dialect === 'sqlite' ? readExactly(run, summed(measures)) : run());
  const counted = async (statement: SqlFragment): Promise<number> => {
    const result = await execute(statement);
    return Number(result.rows[0]?.n ?? 0);
  };
  return Object.freeze({
    async query(input: QueryRequest) {
      const request = snapshotScopedData(input);
      const lanes = request.lanes;
      const plan = from(request.table, request.filter, lanes ? (request.orderBy ?? []) : undefined);
      const names = request.columns?.length ? request.columns : plan.table.columns.map((column) => column.name);
      const columns = names.map(plan.column);
      // A scoped write's own read: its reference columns' stored text too, as one more column (storedText.ts).
      const texts = request.storedText ? storedTextOf(schema, plan.table) : undefined;
      if (texts) columns.push(`${storedTextSelect(texts.columns, (name) => style.quote(name))} AS ${style.quote(texts.alias)}`);
      const order = plan.order ?? orderClause(request.orderBy, plan.table, style, plan.params.length + 1, plan.column);
      const baseParams = lanes ? plan.params : [...plan.params, ...order.params];
      const n = baseParams.length;
      const limitVal = clampLimit(request.limit);
      const offsetVal = clampOffset(request.offset);
      const pagingParams = style.pageClause && style.dialect === 'mssql' ? [offsetVal, limitVal] : [limitVal, offsetVal];
      const orderText = !lanes && style.dialect === 'mssql' && !order.text ? ' ORDER BY (SELECT NULL)' : order.text;
      const text = lanes
        ? lanesStatement(
            style,
            {
              prefix: plan.prefix.text,
              columns: columns.join(', '),
              source: `${plan.relation}${plan.where.text}`,
              lane: plan.column(lanes.by),
              order: order.text,
            },
            n,
          )
        : style.pageClause
          ? `${plan.prefix.text}SELECT ${columns.join(', ')} FROM ${plan.relation}${plan.where.text}${orderText}` +
            (style.dialect === 'mssql'
              ? ` OFFSET ${style.placeholder(n + 1)} ROWS FETCH NEXT ${style.placeholder(n + 2)} ROWS ONLY`
              : style.pageClause(style.placeholder(n + 1), style.placeholder(n + 2)))
          : `${plan.prefix.text}SELECT ${columns.join(', ')} FROM ${plan.relation}${plan.where.text}${order.text}` +
            ` LIMIT ${style.placeholder(n + 1)} OFFSET ${style.placeholder(n + 2)}`;
      const result = await execute(
        {
          text,
          params: [...baseParams, ...(lanes ? [clampLimit(lanes.limit), limitVal, offsetVal] : pagingParams)],
        },
        request.binary ? { binary: true } : undefined,
      );
      return { ...(lanes ? withoutLaneRow(result) : result), columns: [...names] };
    },
    async count(table: string, filter?: Filter, limit?: number) {
      const plan = from(table, snapshotScopedData(filter));
      // One plan either way: a bound wraps the scoped relation, never replaces it.
      return counted({ text: `${plan.prefix.text}${countStatement(`${plan.relation}${plan.where.text}`, limit)}`, params: plan.params });
    },
    /* Several tables' counts, each under its own scope and filter, as one
       statement: the scope's CTEs are defined once, ahead of one bounded
       count per item joined by UNION ALL. Each branch reads the relation
       `count` would, so no item sees a row its own count would not. */
    async countEach(items: readonly { table: string; filter?: Filter }[], limit?: number) {
      const given = snapshotScopedData(items);
      if (!given.length || given.length > COUNT_EACH_MAX) throw new Refusal(`One statement counts 1 to ${COUNT_EACH_MAX} things.`);
      const relations = new ScopedRelations(schema, style, scope, schema);
      const planned = given.map((item) => {
        const table = tableFor(item.table);
        const column = (name: string): string => {
          if (!table.columns.some((column) => column.name === name)) throw new RequestFault('Unknown column in scoped read.');
          return style.quote(name);
        };
        return { relation: relations.table(item.table), column, filter: item.filter, types: typeIn(table) };
      });
      const prefix = relations.finish();
      const params = [...prefix.params];
      const branches = planned.map(({ relation, column, filter, types }, i) => {
        const where = buildWhere(filter, style, params.length + 1, column, undefined, undefined, undefined, false, types);
        params.push(...where.params);
        const counted = countStatement(`${relation}${where.text}`, limit);
        return counted.replace(/^SELECT COUNT\(\*\) AS n/, `SELECT ${i} AS i, COUNT(*) AS n`);
      });
      const result = await execute({ text: `${prefix.text}${branches.join('\nUNION ALL\n')}`, params });
      return countEachRows(result.rows, given.length);
    },
    async runView(view, offset = 0) {
      const compiled = compileView(schema, snapshotScopedData(view), style, offset, scope, schema);
      const numericColumns = style.dialect === 'postgres' ? compiled.numericColumns : undefined;
      const result = await execute(compiled, numericColumns?.length ? { numericColumns } : undefined);
      const rows = numericColumns?.length ? coercePgNumericRows(result.rows, numericColumns) : result.rows;
      return { ...result, rows, columns: compiled.columns.map((column) => column.name), resolved: compiled.columns, joins: compiled.joins };
    },
    async countView(view, limit) {
      return counted(compileViewCount(schema, snapshotScopedData(view), style, scope, limit, schema));
    },
    async runBreakdown(breakdown, offset = 0) {
      const compiled = compileBreakdown(schema, snapshotScopedData(breakdown), style, offset, scope, schema);
      const result = await exact(() => execute(compiled), breakdown.measures);
      return { ...result, columns: compiled.columns.map((column) => column.name), resolved: compiled.columns };
    },
    async countBreakdown(breakdown, limit) {
      return counted(compileBreakdownCount(schema, snapshotScopedData(breakdown), style, scope, limit, schema));
    },
    /* The base table read through the scope's relation, as `count` reads it, and nothing else: an aggregate names
       only its table's own columns (aggregate.ts), so no other table's relation is planned at all. */
    async aggregate(request) {
      const compiled = compileAggregate(schema, snapshotScopedData(request), style, 0, scope, schema);
      return { rows: (await exact(() => execute(compiled), request.measures)).rows };
    },
    async cte(request) {
      const snap = snapshotScopedData(request);
      const compiled = compileCte(schema, snap, style, scope, schema);
      const measures = [...snap.with.flatMap((step) => step.measures ?? []), ...(snap.query.measures ?? [])];
      const result = await exact(() => execute(compiled), measures);
      return { columns: compiled.columns, rows: result.rows };
    },
  } satisfies ScopedReads);
}
