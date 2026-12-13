/**
 * Scoped SQL Common Table Expression (`WITH ... AS (...) SELECT ...`) compiler.
 *
 * Compiles structured, multi-stage CTE queries for both:
 *   1. Commands & page loaders (`db.with({ ... }, (cte) => ...)` and 1-hop joined `orderBy`), and
 *   2. Declarative CTE-backed `derived` resources in `app.ts`.
 *
 * Security & scoping invariant: every base table referenced anywhere in `with` or `query`
 * resolves through `ScopedRelations`, so tenant isolation (`auth.rows: 'tenant'`), row policies
 * (`auth.rows: 'policy'`), and field-level catalog pruning are enforced inside every CTE
 * automatically with zero raw SQL injection surface.
 */
import { buildWhere, type AnyRows, type DateUnit, type Filter, type SqlStyle, type WithinPlan, type WithinRows } from './filter.js';
import { childRows, plannedWithin, withinRows } from './anyRows.js';
import { computedReads } from './computed.js';
import { asksComputed, checkedComputed, withComputedWhere } from './computedWhere.js';
import { clampLimit, clampOffset, UNEXPORTED_MOST } from './reads.js';
import { RequestFault } from './refusal.js';
import { findTable, type DatabaseSchema, type TableMeta } from './schema.js';
import { ScopedRelations, type RowScope } from './rowScope.js';
import { declaredScale, exactSqliteSum, sumsExactly } from './decimals.js';
import {
  FORBIDDEN_ANSWER_NAMES,
  type CteGroupKey,
  type CteJoin,
  type CteQuerySpec,
  type CteRequest,
  type CteResult,
  type CteSelect,
  type CteStep,
} from './aggregate.js';
export type { CteGroupKey, CteJoin, CteQuerySpec, CteRequest, CteResult, CteSelect, CteStep };

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/i;
const DATE_UNITS: readonly DateUnit[] = ['year', 'quarter', 'month', 'week', 'day', 'hour', 'weekday'];
const AGG_FNS = new Set(['count', 'sum', 'avg', 'min', 'max']);
export const CTE_MAX_STEPS = 8;
const CTE_MAX_JOINS = 8;

interface CompiledCte {
  readonly text: string;
  readonly params: unknown[];
  readonly columns: readonly string[];
}

interface SourceInfo {
  readonly sqlRelation: string;
  readonly sqlAlias: string;
  readonly columns: ReadonlySet<string>;
  readonly tableMeta?: TableMeta;
}

function checkIdent(name: unknown, what: string): string {
  if (typeof name !== 'string' || !IDENT.test(name) || FORBIDDEN_ANSWER_NAMES.has(name)) {
    throw new RequestFault(`${what} "${String(name).slice(0, 64)}" is not a valid SQL name.`);
  }
  return name;
}

function bucketExpr(expr: string, unit: DateUnit, style: SqlStyle): string {
  if (!DATE_UNITS.includes(unit)) throw new RequestFault(`Unknown date period "${String(unit)}".`);
  if (style.dialect !== 'postgres' && style.dialect !== 'sqlite' && style.dateBucket) return style.dateBucket(expr, unit);
  if (style.dialect === 'postgres') {
    if (unit === 'weekday') return `EXTRACT(ISODOW FROM (${expr})::timestamp)::integer`;
    const fmt: Record<Exclude<DateUnit, 'weekday'>, string> = {
      hour: 'YYYY-MM-DD HH24',
      year: 'YYYY',
      quarter: 'YYYY-"Q"Q',
      month: 'YYYY-MM',
      week: 'IYYY-"W"IW',
      day: 'YYYY-MM-DD',
    };
    return `TO_CHAR(DATE_TRUNC('${unit}', (${expr})::timestamp), '${fmt[unit]}')`;
  }
  if (unit === 'hour') return `strftime('%Y-%m-%d %H', ${expr})`;
  if (unit === 'year') return `strftime('%Y', ${expr})`;
  if (unit === 'month') return `strftime('%Y-%m', ${expr})`;
  if (unit === 'day') return `strftime('%Y-%m-%d', ${expr})`;
  if (unit === 'week') {
    return `strftime('%Y', ${expr}, 'weekday 0', '-3 days') || '-W' || printf('%02d', (CAST(strftime('%j', ${expr}, 'weekday 0', '-3 days') AS INTEGER) - 1) / 7 + 1)`;
  }
  if (unit === 'weekday') return `((CAST(strftime('%w', ${expr}) AS INTEGER) + 6) % 7) + 1`;
  return `strftime('%Y', ${expr}) || '-Q' || ((CAST(strftime('%m', ${expr}) AS INTEGER) + 2) / 3)`;
}

/** Lists every base table name referenced by `request` (ignoring CTE names defined in earlier steps). */
export function cteTables(request: CteRequest): string[] {
  const defined = new Set<string>();
  const tables: string[] = [];
  const add = (table: string) => {
    if (!defined.has(table) && !tables.includes(table)) tables.push(table);
  };
  const visit = (spec: CteQuerySpec) => {
    add(spec.from);
    for (const join of spec.joins ?? []) add(join.target);
    for (const group of spec.filter?.groups ?? []) {
      for (const cond of group) {
        if (cond.within?.table) add(cond.within.table);
        if (cond.any?.via) {
          const dot = cond.any.via.lastIndexOf('.');
          if (dot > 0) add(cond.any.via.slice(0, dot));
        }
      }
    }
  };
  for (const step of request.with) {
    visit(step);
    defined.add(step.name);
  }
  visit(request.query);
  return tables;
}

/**
 * Rewrites base table references inside a `CteRequest` via `mapTable`, leaving
 * earlier CTE names untouched and preserving original logical names as aliases
 * when the physical name differs.
 */
export function remapCteTables(request: CteRequest, mapTable: (table: string) => string): CteRequest {
  const defined = new Set<string>();
  const remapFilter = (filter: Filter | undefined): Filter | undefined => {
    if (!filter?.groups.some((group) => group.some((cond) => cond.within !== undefined || cond.any !== undefined))) return filter;
    return {
      ...filter,
      groups: filter.groups.map((group) =>
        group.map((cond) => {
          if (cond.within !== undefined && !defined.has(cond.within.table)) {
            const mapped = mapTable(cond.within.table);
            if (mapped !== cond.within.table) return { ...cond, within: { ...cond.within, table: mapped } };
          }
          if (cond.any !== undefined && typeof cond.any.via === 'string') {
            const dot = cond.any.via.lastIndexOf('.');
            if (dot > 0) {
              const child = cond.any.via.slice(0, dot);
              if (!defined.has(child)) {
                const mapped = mapTable(child);
                if (mapped !== child) return { ...cond, any: { ...cond.any, via: `${mapped}${cond.any.via.slice(dot)}` } };
              }
            }
          }
          return cond;
        }),
      ),
    };
  };
  const mapSpec = <S extends CteQuerySpec>(spec: S): S => {
    const fromMapped = defined.has(spec.from) ? spec.from : mapTable(spec.from);
    const alias = spec.alias ?? (!defined.has(spec.from) && fromMapped !== spec.from ? spec.from : undefined);
    const joins = spec.joins?.map((join) => {
      if (defined.has(join.target)) return join;
      const targetMapped = mapTable(join.target);
      return targetMapped === join.target ? join : { ...join, target: targetMapped, alias: join.alias ?? join.target };
    });
    const filter = remapFilter(spec.filter);
    return {
      ...spec,
      from: fromMapped,
      ...(alias ? { alias } : {}),
      ...(joins ? { joins } : {}),
      ...(filter !== undefined ? { filter } : {}),
    };
  };
  const steps = request.with.map((step) => {
    const mapped = mapSpec(step);
    defined.add(step.name);
    return mapped;
  });
  return { with: steps, query: mapSpec(request.query) };
}

/**
 * Every base table and its referenced columns across all CTE steps and the final query,
 * for grant & hidden-column enforcement (`columnGrants.ts`, `hiddenColumns.ts`).
 */
export function cteReadReferences(
  request: CteRequest,
  schema?: DatabaseSchema,
): Array<{ readonly table: string; readonly columns: readonly string[]; readonly allColumns: boolean }> {
  const defined = new Set<string>();
  const byTable = new Map<string, { cols: Set<string>; all: boolean }>();
  const touch = (table: string) => {
    let entry = byTable.get(table);
    if (!entry) byTable.set(table, (entry = { cols: new Set(), all: false }));
    return entry;
  };
  const bareName = (target: string) => {
    const dot = target.lastIndexOf('.');
    return dot >= 0 ? target.slice(dot + 1) : target;
  };
  const defaultAliasOf = (target: string) =>
    defined.has(target) ? target : ((schema ? findTable(schema, target)?.name : undefined) ?? bareName(target));
  const tableIdOf = (target: string) => (schema ? findTable(schema, target)?.id : undefined) ?? target;

  const visit = (spec: CteQuerySpec) => {
    const aliasToBase = new Map<string, string>();
    const cteAliases = new Set<string>();
    const baseAlias = spec.alias ?? defaultAliasOf(spec.from);
    if (!defined.has(spec.from)) {
      const fromId = tableIdOf(spec.from);
      aliasToBase.set(baseAlias, fromId);
      touch(fromId);
    } else {
      cteAliases.add(baseAlias);
    }
    const recordRef = (ref: string | undefined) => {
      if (!ref) return;
      const dot = ref.indexOf('.');
      if (dot > 0) {
        const prefix = ref.slice(0, dot);
        const col = ref.slice(dot + 1);
        const base = aliasToBase.get(prefix);
        if (base) {
          touch(base).cols.add(col);
        } else if (!cteAliases.has(prefix)) {
          throw new RequestFault(`Unknown relation alias "${prefix}" in "${ref}".`);
        }
      } else {
        const base = aliasToBase.get(baseAlias);
        if (base) touch(base).cols.add(ref);
      }
    };
    for (const join of spec.joins ?? []) {
      recordRef(join.on[0]);
      const targetAlias = join.alias ?? defaultAliasOf(join.target);
      if (!defined.has(join.target)) {
        const targetId = tableIdOf(join.target);
        aliasToBase.set(targetAlias, targetId);
        touch(targetId).cols.add(join.on[1]);
      } else {
        cteAliases.add(targetAlias);
      }
    }
    const outputNames = new Set<string>();
    const isAgg = Boolean(spec.measures?.length || spec.by?.length);
    if (isAgg) {
      for (const k of spec.by ?? []) {
        recordRef(k.column);
        if (k.name) outputNames.add(k.name);
      }
      for (const m of spec.measures ?? []) {
        recordRef(m.column);
        if (m.name) outputNames.add(m.name);
      }
    } else if (spec.select?.length) {
      for (const s of spec.select) {
        recordRef(s.column);
        if (s.alias) outputNames.add(s.alias);
      }
    } else if (!defined.has(spec.from)) {
      touch(tableIdOf(spec.from)).all = true;
    }
    const baseTable = !defined.has(spec.from) && schema ? findTable(schema, spec.from) : undefined;
    const computedMap = spec.filter?.computed && typeof spec.filter.computed === 'object' ? spec.filter.computed : undefined;
    if (computedMap && !defined.has(spec.from)) {
      const baseId = tableIdOf(spec.from);
      if (baseTable) {
        for (const def of checkedComputed(spec.filter!, baseTable).values()) {
          for (const col of def.reads) touch(baseId).cols.add(col);
        }
      } else {
        for (const def of Object.values(computedMap)) {
          if (def && typeof def === 'object' && 'expr' in def) {
            for (const col of computedReads((def as { expr: import('./computed.js').ComputedNode }).expr)) touch(baseId).cols.add(col);
          }
        }
      }
    }
    for (const group of spec.filter?.groups ?? []) {
      for (const cond of group) {
        if (cond.any !== undefined) {
          const dot = typeof cond.any.via === 'string' ? cond.any.via.lastIndexOf('.') : -1;
          if (dot > 0) {
            const childName = cond.any.via.slice(0, dot);
            const fkCols = cond.any.via.slice(dot + 1).split('+');
            const childId = tableIdOf(childName);
            const childEntry = touch(childId);
            for (const fkCol of fkCols) if (fkCol) childEntry.cols.add(fkCol);
            for (const innerGroup of cond.any.filter?.groups ?? []) {
              for (const innerCond of innerGroup) {
                if (innerCond.column) childEntry.cols.add(innerCond.column);
              }
            }
            if (schema && baseTable) {
              const edge = schema.foreignKeys.find(
                (fk) => fk.from.table === childId && fk.to.table === baseTable.id && fk.from.columns.join('+') === fkCols.join('+'),
              );
              if (edge) for (const toCol of edge.to.columns) touch(baseTable.id).cols.add(toCol);
            }
          }
          continue;
        }
        if (cond.within !== undefined) {
          recordRef(cond.column);
          const otherId = tableIdOf(cond.within.table);
          const otherEntry = touch(otherId);
          const otherTable = schema ? findTable(schema, cond.within.table) : undefined;
          if (otherTable) {
            for (const pk of otherTable.columns.filter((c) => c.primaryKey)) otherEntry.cols.add(pk.name);
          }
          for (const innerGroup of cond.within.filter?.groups ?? []) {
            for (const innerCond of innerGroup) {
              if (innerCond.column) otherEntry.cols.add(innerCond.column);
            }
          }
          continue;
        }
        if (!(computedMap && Object.hasOwn(computedMap, cond.column))) recordRef(cond.column);
        recordRef(cond.other);
      }
    }
    for (const o of spec.orderBy ?? []) {
      if (!outputNames.has(o.column)) recordRef(o.column);
    }
  };
  for (const step of request.with) {
    visit(step);
    defined.add(step.name);
  }
  visit(request.query);
  return [...byTable].map(([table, info]) => ({ table, columns: [...info.cols], allColumns: info.all }));
}

/**
 * Compiles a structured `CteRequest` into a single parameterized `WITH ... AS (...) SELECT ...` SQL statement.
 * All base tables go through `ScopedRelations` so tenant scoping and row policies apply inside every CTE.
 */
export function compileCte(
  schema: DatabaseSchema,
  request: CteRequest,
  style: SqlStyle,
  scope?: RowScope,
  policy: DatabaseSchema = schema,
): CompiledCte {
  if (!request || typeof request !== 'object' || !Array.isArray(request.with) || !request.query) {
    throw new RequestFault('A CTE request requires `with` steps and a final `query`.');
  }
  if (request.with.length > CTE_MAX_STEPS) {
    throw new RequestFault(`A CTE query may define at most ${CTE_MAX_STEPS} CTE steps.`);
  }

  const q = style.quote;
  const relations = new ScopedRelations(schema, style, scope, policy);
  const cteSchemas = new Map<string, ReadonlySet<string>>();
  const plannedAny = new Map<AnyRows, string>();
  const plannedWithinMap = new Map<WithinRows, WithinPlan>();

  /* Pre-plan all base table relations and nested `any`/`within` subqueries so `relations.finish()` captures every
     scoped CTE and its parameters before parameter numbering in the main steps. */
  const preplanSource = (target: string, knownCtes: ReadonlySet<string>) => {
    if (knownCtes.has(target)) return;
    const table = findTable(schema, target);
    if (!table) throw new RequestFault(`Unknown table or CTE "${target}".`);
    relations.table(table.id);
  };
  const preplanFilter = (spec: CteQuerySpec, knownCtes: ReadonlySet<string>) => {
    if (!spec.filter?.groups.length) return;
    const baseTable = knownCtes.has(spec.from) ? undefined : findTable(schema, spec.from);
    const baseAlias = baseTable ? checkIdent(spec.alias ?? baseTable.name, 'From alias') : undefined;
    for (const group of spec.filter.groups) {
      for (const cond of group) {
        if (cond.within !== undefined && !plannedWithinMap.has(cond.within)) {
          const { table: other, key, type } = withinRows(schema, cond.within);
          const source = cond.within.filter?.groups.length ? relations.filtered(other.id, cond.within.filter) : relations.table(other.id);
          plannedWithinMap.set(cond.within, plannedWithin(style, source, key, type));
        }
        if (cond.any !== undefined && !plannedAny.has(cond.any) && baseTable && baseAlias) {
          const { child, join } = childRows(schema, baseTable.id, cond.any, style);
          const source = cond.any.filter?.groups.length ? relations.filtered(child.id, cond.any.filter) : relations.table(child.id);
          const alias = style.quote('_tw_any');
          plannedAny.set(cond.any, `EXISTS (SELECT 1 FROM ${source} ${alias} WHERE ${join(alias, q(baseAlias))})`);
        }
      }
    }
  };
  const preKnown = new Set<string>();
  for (const step of request.with) {
    const name = checkIdent(step.name, 'CTE name');
    if (preKnown.has(name)) throw new RequestFault(`Duplicate CTE name "${name}".`);
    preplanSource(step.from, preKnown);
    for (const j of step.joins ?? []) preplanSource(j.target, preKnown);
    preplanFilter(step, preKnown);
    preKnown.add(name);
  }
  preplanSource(request.query.from, preKnown);
  for (const j of request.query.joins ?? []) preplanSource(j.target, preKnown);
  preplanFilter(request.query, preKnown);

  const prefix = relations.finish();
  const params: unknown[] = [...prefix.params];

  const resolveSource = (
    target: string,
    aliasHint: string | undefined,
    knownCtes: Map<string, ReadonlySet<string>>,
    usedAliases: Set<string>,
  ): SourceInfo => {
    const cteCols = knownCtes.get(target);
    if (cteCols) {
      const alias = checkIdent(aliasHint ?? target, 'CTE alias');
      if (usedAliases.has(alias)) throw new RequestFault(`Duplicate table/CTE alias "${alias}" in query.`);
      usedAliases.add(alias);
      return { sqlRelation: q(target), sqlAlias: q(alias), columns: cteCols };
    }
    const table = findTable(schema, target);
    if (!table) throw new RequestFault(`Unknown table or CTE "${target}".`);
    const alias = checkIdent(aliasHint ?? table.name, 'Table alias');
    if (usedAliases.has(alias)) throw new RequestFault(`Duplicate table/CTE alias "${alias}" in query.`);
    usedAliases.add(alias);
    return {
      sqlRelation: relations.table(table.id),
      sqlAlias: q(alias),
      columns: new Set(table.columns.map((c) => c.name)),
      tableMeta: table,
    };
  };

  const compileSpec = (
    spec: CteQuerySpec,
    knownCtes: Map<string, ReadonlySet<string>>,
    bounded: boolean,
  ): { sql: string; columns: string[] } => {
    const joins = spec.joins ?? [];
    if (joins.length > CTE_MAX_JOINS) throw new RequestFault(`A CTE step may join at most ${CTE_MAX_JOINS} relations.`);

    const usedAliases = new Set<string>();
    const sources = new Map<string, SourceInfo>();
    const baseAlias = checkIdent(
      spec.alias ?? (knownCtes.has(spec.from) ? spec.from : (findTable(schema, spec.from)?.name ?? spec.from)),
      'From alias',
    );
    const baseSource = resolveSource(spec.from, baseAlias, knownCtes, usedAliases);
    sources.set(baseAlias, baseSource);

    const resolveCol = (ref: string): { expr: string; leaf: string; source: SourceInfo } => {
      const dot = ref.indexOf('.');
      if (dot > 0) {
        const prefixAlias = ref.slice(0, dot);
        const col = ref.slice(dot + 1);
        const src = sources.get(prefixAlias);
        if (!src) throw new RequestFault(`Unknown relation alias "${prefixAlias}" in "${ref}".`);
        if (!src.columns.has(col)) throw new RequestFault(`"${prefixAlias}" has no column "${col}".`);
        return { expr: `${src.sqlAlias}.${q(col)}`, leaf: col, source: src };
      }
      if (!baseSource.columns.has(ref)) {
        throw new RequestFault(`"${baseAlias}" has no column "${ref}".`);
      }
      return { expr: `${baseSource.sqlAlias}.${q(ref)}`, leaf: ref, source: baseSource };
    };

    const joinClauses: string[] = [];
    for (const join of joins) {
      const kind = join.kind ?? 'inner';
      if (kind !== 'inner' && kind !== 'left') throw new RequestFault(`Unsupported join kind "${String(kind)}".`);
      if (!Array.isArray(join.on) || join.on.length !== 2) throw new RequestFault('Each join requires on: [leftColumn, rightColumn].');
      const [leftRef, rightCol] = join.on;
      const left = resolveCol(leftRef);
      const targetAlias = checkIdent(
        join.alias ?? (knownCtes.has(join.target) ? join.target : (findTable(schema, join.target)?.name ?? join.target)),
        'Join alias',
      );
      const targetSource = resolveSource(join.target, targetAlias, knownCtes, usedAliases);
      if (!targetSource.columns.has(rightCol)) {
        throw new RequestFault(`Join target "${targetAlias}" has no column "${rightCol}".`);
      }
      sources.set(targetAlias, targetSource);
      const kw = kind === 'left' ? 'LEFT JOIN' : 'INNER JOIN';
      joinClauses.push(
        `${kw} ${targetSource.sqlRelation} AS ${targetSource.sqlAlias} ON ${left.expr} = ${targetSource.sqlAlias}.${q(rightCol)}`,
      );
    }

    const fromClause = `FROM ${baseSource.sqlRelation} AS ${baseSource.sqlAlias}${joinClauses.length ? ` ${joinClauses.join(' ')}` : ''}`;
    let whereBuilt: { text: string; params: unknown[] } = { text: '', params: [] };
    if (spec.filter) {
      const colResolver = (col: string) => resolveCol(col).expr;
      const typeOf = (col: string) => {
        const dot = col.indexOf('.');
        if (dot > 0) {
          const src = sources.get(col.slice(0, dot));
          return src?.tableMeta?.columns.find((c) => c.name === col.slice(dot + 1))?.type;
        }
        return baseSource.tableMeta?.columns.find((c) => c.name === col)?.type;
      };
      const own =
        asksComputed(spec.filter) && baseSource.tableMeta
          ? withComputedWhere(spec.filter, baseSource.tableMeta, style, colResolver, typeOf)
          : undefined;
      const existsHook = plannedAny.size
        ? (rows: AnyRows) =>
            plannedAny.get(rows) ??
            ((): never => {
              throw new RequestFault('This read cannot ask about the rows that point at it.');
            })()
        : undefined;
      const withinHook = plannedWithinMap.size
        ? (rows: WithinRows) =>
            plannedWithinMap.get(rows) ??
            ((): never => {
              throw new RequestFault("This read cannot compare a column with another table's rows.");
            })()
        : undefined;
      whereBuilt = buildWhere(
        own?.filter ?? spec.filter,
        style,
        params.length + 1,
        own?.column ?? colResolver,
        own?.column ?? colResolver,
        undefined,
        existsHook,
        false,
        own?.types ?? typeOf,
        false,
        undefined,
        withinHook,
      );
    }
    params.push(...whereBuilt.params);

    const outputCols: string[] = [];
    const selectClauses: string[] = [];
    const groupClauses: string[] = [];
    const outputExprs = new Map<string, string>();
    const orderExprs = new Map<string, string>();
    const isAggregating = Boolean(spec.measures?.length || spec.by?.length);

    if (isAggregating) {
      for (const key of spec.by ?? []) {
        const outName = checkIdent(key.name, 'Group key name');
        if (outputExprs.has(outName)) throw new RequestFault(`Duplicate output column "${outName}".`);
        const resolved = resolveCol(key.column);
        const expr = key.bucket ? bucketExpr(resolved.expr, key.bucket, style) : resolved.expr;
        selectClauses.push(`${expr} AS ${q(outName)}`);
        groupClauses.push(expr);
        outputCols.push(outName);
        outputExprs.set(outName, expr);
      }
      for (const m of spec.measures ?? []) {
        if (!AGG_FNS.has(m.fn)) throw new RequestFault(`Unsupported aggregate function "${m.fn}".`);
        const outName = checkIdent(m.name, 'Measure name');
        if (outputExprs.has(outName)) throw new RequestFault(`Duplicate output column "${outName}".`);
        let expr: string;
        let orderExpr: string | undefined;
        if (m.fn === 'count' && !m.column) {
          expr = 'COUNT(*)';
        } else {
          if (!m.column) throw new RequestFault(`Aggregate "${m.fn}" requires a column.`);
          const resolved = resolveCol(m.column);
          if (m.fn === 'sum' && style.dialect === 'sqlite' && resolved.source.tableMeta) {
            const colMeta = resolved.source.tableMeta.columns.find((c) => c.name === resolved.leaf);
            const scale = colMeta ? declaredScale(colMeta.type) : undefined;
            if (colMeta && sumsExactly(colMeta.type) && scale !== undefined && scale > 0) {
              const exact = exactSqliteSum(resolved.expr, scale, resolved.leaf);
              expr = exact.text;
              orderExpr = exact.total;
            } else {
              expr = `SUM(${resolved.expr})`;
            }
          } else {
            expr = `${m.fn.toUpperCase()}(${resolved.expr})`;
          }
        }
        selectClauses.push(`${expr} AS ${q(outName)}`);
        outputCols.push(outName);
        outputExprs.set(outName, expr);
        if (orderExpr) orderExprs.set(outName, orderExpr);
      }
    } else {
      const selected = spec.select?.length ? spec.select : [...baseSource.columns].map((col) => ({ column: col, alias: col }));
      for (const item of selected) {
        const resolved = resolveCol(item.column);
        const outName = checkIdent(
          item.alias ?? (item.column.includes('.') ? item.column.replace(/\./g, '_') : resolved.leaf),
          'Select alias',
        );
        if (outputExprs.has(outName)) throw new RequestFault(`Duplicate output column "${outName}".`);
        selectClauses.push(`${resolved.expr} AS ${q(outName)}`);
        outputCols.push(outName);
        outputExprs.set(outName, resolved.expr);
      }
    }

    const orderClauses: string[] = [];
    for (const o of spec.orderBy ?? []) {
      const dir = o.direction === 'desc' ? 'DESC' : 'ASC';
      if (orderExprs.has(o.column)) {
        orderClauses.push(`${orderExprs.get(o.column)!} ${dir}`);
      } else if (outputExprs.has(o.column)) {
        orderClauses.push(`${q(o.column)} ${dir}`);
      } else {
        orderClauses.push(`${resolveCol(o.column).expr} ${dir}`);
      }
    }

    const effectiveLimit = spec.limit !== undefined ? clampLimit(spec.limit) : bounded ? clampLimit(UNEXPORTED_MOST) : undefined;
    const effectiveOffset = spec.offset ? clampOffset(spec.offset) : 0;
    const groupSql = groupClauses.length ? ` GROUP BY ${groupClauses.join(', ')}` : '';
    let orderSql = orderClauses.length ? ` ORDER BY ${orderClauses.join(', ')}` : '';
    let pageSql = '';
    if (effectiveLimit !== undefined) {
      if (style.pageClause) {
        if (!orderSql && style.dialect === 'mssql') orderSql = ' ORDER BY (SELECT NULL)';
        pageSql = style.pageClause(String(effectiveLimit), String(effectiveOffset));
      } else {
        pageSql = ` LIMIT ${effectiveLimit}${effectiveOffset ? ` OFFSET ${effectiveOffset}` : ''}`;
      }
    } else if (effectiveOffset) {
      if (style.dialect === 'mssql') {
        if (!orderSql) orderSql = ' ORDER BY (SELECT NULL)';
        pageSql = ` OFFSET ${effectiveOffset} ROWS`;
      } else {
        pageSql = ` OFFSET ${effectiveOffset}`;
      }
    }
    const sql = `SELECT ${selectClauses.join(', ')} ${fromClause}${whereBuilt.text}${groupSql}${orderSql}${pageSql}`;
    return { sql, columns: outputCols };
  };

  const cteDefinitions: string[] = [];
  for (const step of request.with) {
    const name = checkIdent(step.name, 'CTE name');
    const compiledStep = compileSpec(step, cteSchemas, false);
    cteDefinitions.push(`${q(name)} AS (${compiledStep.sql})`);
    cteSchemas.set(name, new Set(compiledStep.columns));
  }

  const main = compileSpec(request.query, cteSchemas, true);
  const ctePrefix = cteDefinitions.length
    ? prefix.text
      ? `${prefix.text.trimEnd()},\n     ${cteDefinitions.join(',\n     ')}\n`
      : `WITH ${cteDefinitions.join(',\n     ')}\n`
    : prefix.text;

  return {
    text: `${ctePrefix}${main.sql}`,
    params,
    columns: main.columns,
  };
}
