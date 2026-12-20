/**
 * Stitched references: an App's declared reference to a table in another
 * source, on another connection (`stock_move.product_sku` → `catalog.product`).
 * No statement can join two databases, so a view that shows one is read in
 * two steps, the HTTP adapter's lookUp lifted to the App's composite: the
 * list's own rows first, then one batched read per reference of the distinct
 * keys the page names, through the target source's own reads. Those are the
 * reader's scoped reads where there is a row scope, so the target's policy,
 * grants and hidden columns apply to the second step as to any read of it; a
 * target the reader cannot see is a LEFT JOIN's null, never a disclosure.
 *
 * What would need the targets inside the first statement (a filter or a
 * sort on them, a summary through them, a reference followed past its first
 * step) is refused with why. One shape is answered: a related list on the
 * target, which names its root by the target's primary key
 * (`product_sku.id = 1`, pagePaths.rootFilter). That key is read from the
 * target first and the list is filtered by the value it holds.
 */
import { Refusal, type ViewResult } from '@mistriwork/engine/adapters/adapter.js';
import { declaredOrder, primaryKey, type DatabaseSchema, type ForeignKey } from '@mistriwork/engine/shared/schema.js';
import { compileView, resolveAggregate, resolvePath, type ViewDef } from '@mistriwork/engine/shared/view.js';
import { stitchedFarProblem, stitchedHop, type StitchedHop } from '@mistriwork/engine/shared/stitchedPaths.js';
import type { ViewCondition, ViewOrder } from '@mistriwork/engine/shared/viewPaths.js';
import { HttpSourceError } from '@mistriwork/engine/adapters/http/egress.js';
import { ANSI_STYLE } from '@mistriwork/engine/shared/filter.js';
import { filterPaths, measureConditions, measurePaths, type BreakdownDef } from '@mistriwork/engine/shared/breakdown.js';

/** The most distinct keys one page may ask another source for, as an API is asked (httpAdapter.ts). */
export const MAX_STITCHED_KEYS = 500;
/** The most target primary keys one stitched primary-key IN filter may ask another source for. */
export const STITCHED_LOOKUP_MAX = 50;
/** The most matching target rows a non-PK cross-source stitched filter may fan out to before refusing explicitly. */
export const STITCHED_FILTER_FANOUT_MAX = 500;

export interface StitchedCatalog {
  /** The App's one resource graph, stitched edges included. */
  schema: DatabaseSchema;
  /** The source a resource belongs to, for the words of a refusal. */
  sourceOf(resource: string): string;
}

type Read = (view: ViewDef) => Promise<ViewResult>;

/** One stitched hop a view takes, keyed by the prefix as the view wrote it. */
type Stitch = Omit<StitchedHop, 'deep'>;

const under = (path: string, prefix: string) => path.startsWith(`${prefix}.`);

/** The stitched hop a path's first step takes, or none; refused when it takes one further in. */
function stitchOf(schema: DatabaseSchema, base: string, path: string): Stitch | undefined {
  const hop = stitchedHop(schema, base, path);
  if (hop?.deep)
    throw new Refusal(
      `"${path}" follows a reference to another source past its first step. ` +
        `Show it from ${hop.edge.from.table}'s own list, or follow it there.`,
    );
  return hop;
}

/** Whether a view could take a stitched hop at all: an edge from its base, or one into it that an aggregate could read back. */
const touches = (schema: DatabaseSchema, base: string) =>
  schema.foreignKeys.some((fk) => fk.stitched && (fk.from.table === base || fk.to.table === base));

function farRefusal(stitch: Stitch, path: string, what: string): never {
  throw new Refusal(stitchedFarProblem({ ...stitch, deep: false }, path, what));
}

/** The value(s) of a stitched reference's key matching target conditions: read through the target's own reads with an explicit fan-out cap. */
async function keyOf(
  stitch: Stitch,
  conditions: ViewCondition[],
  readFar: Read,
  options?: { expanded?: boolean; maxFanout?: number; sourceName?: string },
): Promise<ViewCondition> {
  const column = stitch.edge.from.columns[0],
    toColumn = stitch.edge.to.columns[0];
  const expanded = options?.expanded === true;
  const fanoutCap = options?.maxFanout ?? STITCHED_FILTER_FANOUT_MAX;
  const batched = !expanded && conditions.length === 1 && conditions[0].op === 'in';
  const requested = batched && Array.isArray(conditions[0].value) ? conditions[0].value.length : 1;
  if (batched && requested === 0) return { path: column, op: 'in', value: [] };
  const queryLimit = expanded ? fanoutCap + 1 : batched ? Math.min(STITCHED_LOOKUP_MAX, requested) + 1 : 2;
  const found = await readFar({
    id: 'stitched-root',
    name: 'Stitched root',
    base: stitch.edge.to.table,
    columns: [{ path: toColumn }],
    filter: { groups: [conditions.map((condition) => ({ ...condition, path: condition.path.slice(stitch.prefix.length + 1) }))] },
    limit: queryLimit,
  });
  if (expanded && found.rows.length > fanoutCap) {
    throw new Refusal(
      `Filter on "${conditions[0].path}" matched more than ${fanoutCap} ${stitch.edge.to.table} rows` +
        `${options?.sourceName ? ` in source "${options.sourceName}"` : ''}. Narrow the filter.`,
    );
  }
  const values = [
    ...new Set(found.rows.map((row) => row[found.resolved[0]?.name ?? toColumn]).filter((value) => value !== null && value !== undefined)),
  ] as (string | number)[];
  if (expanded) {
    if (values.length === 0) return { path: column, op: 'in', value: [] };
    return values.length === 1 ? { path: column, op: '=', value: values[0] } : { path: column, op: 'in', value: values };
  }
  if (batched) {
    if (values.length === 0 || found.rows.length > STITCHED_LOOKUP_MAX) return { path: column, op: 'in', value: [] };
    return values.length === 1 ? { path: column, op: '=', value: values[0] } : { path: column, op: 'in', value: values };
  }
  // Nothing matched, or two did: the list names no one record, so it lists nothing.
  return values.length === 1 ? { path: column, op: '=', value: values[0] } : { path: column, op: 'in', value: [] };
}

/** Compare two scalar values in deterministic binary/numeric/vocabulary order (matching SQL ORDER BY + apiReadBoundary). */
function compareScalars(a: unknown, b: unknown, vocab?: readonly string[]): number {
  if (a === b) return 0;
  if (vocab) {
    const ai = vocab.indexOf(String(a));
    const bi = vocab.indexOf(String(b));
    if (ai !== -1 && bi !== -1) return ai - bi;
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Evaluate a single ViewCondition against a materialized stitched row. */
function matchesCondition(row: Record<string, unknown>, cond: ViewCondition, columnName: string): boolean {
  const raw = row[columnName];
  if (cond.op === 'isNull') return raw === null || raw === undefined;
  if (cond.op === 'isNotNull') return raw !== null && raw !== undefined;
  if (raw === null || raw === undefined) return false;
  const target = cond.value;
  if (cond.op === '=') return raw === target || (typeof raw !== typeof target && String(raw) === String(target));
  if (cond.op === '!=') return !(raw === target || (typeof raw !== typeof target && String(raw) === String(target)));
  if (cond.op === 'in') {
    if (!Array.isArray(target)) return false;
    return target.some((item) => raw === item || (typeof raw !== typeof item && String(raw) === String(item)));
  }
  if (cond.op === 'contains')
    return String(raw)
      .toLowerCase()
      .includes(String(target ?? '').toLowerCase());
  if (cond.op === 'startsWith')
    return String(raw)
      .toLowerCase()
      .startsWith(String(target ?? '').toLowerCase());
  const cmp = compareScalars(raw, target);
  if (cond.op === '>') return cmp > 0;
  if (cond.op === '>=') return cmp >= 0;
  if (cond.op === '<') return cmp < 0;
  if (cond.op === '<=') return cmp <= 0;
  return false;
}

/**
 * The view as its own source can run it: every stitched condition refused
 * unless opt-in `view.stitched` permits non-PK lookups / bounded sorting,
 * answered by the target's key, and each path through a stitched hop gathered
 * for the second step.
 */
async function localPart(catalog: StitchedCatalog, view: ViewDef, readFar: (edge: ForeignKey) => Read) {
  const { schema } = catalog;
  const allowFilters = view.stitched?.allowFilters === true;
  const allowSort = view.stitched?.allowSort === true;
  const maxFanout = view.stitched?.maxFanout ?? STITCHED_FILTER_FANOUT_MAX;
  const stitches = new Map<string, Stitch>();
  const note = (path: string) => {
    const stitch = stitchOf(schema, view.base, path);
    if (stitch) stitches.set(stitch.prefix, stitch);
    return stitch;
  };
  for (const aggregate of view.aggregates ?? []) {
    // `on` is a prefix, so any last segment asks whether it crosses.
    if (aggregate.on && stitchOf(schema, view.base, `${aggregate.on}.*`)) {
      throw new Refusal(`A count or sum of rows that point at ${aggregate.on} needs them in one database; it is in another source.`);
    }
    const { fk } = resolveAggregate(schema, view.base, aggregate);
    if (fk.stitched)
      throw new Refusal(
        `${fk.from.table} is in source "${catalog.sourceOf(fk.from.table)}", on another connection: a count or sum of its rows needs them in the same database as ${view.base}.`,
      );
  }
  let stitchedSortOrder: ViewOrder[] | undefined;
  for (const order of view.orderBy ?? []) {
    const stitch = !order.alias && note(order.path);
    if (stitch) {
      if (!allowSort) farRefusal(stitch, order.path, 'sort');
      stitchedSortOrder = [...(view.orderBy ?? [])];
    }
  }
  // When stitched sorting is active and filter groups contain stitched cursor continuation terms (e.g. `isNull`
  // or multi-group OR cursor branches touching stitched sort paths), defer full filter evaluation to post-stitch
  // while still pushing any shared base-table predicates down to the near DB.
  const hasPostFilter =
    allowFilters &&
    Boolean(
      view.filter?.groups?.some((group) =>
        group.some((cond) => {
          const s = stitchOf(schema, view.base, cond.path);
          return Boolean(s && (cond.op === 'isNull' || (stitchedSortOrder && (view.filter?.groups.length ?? 0) > 1)));
        }),
      ),
    );

  const groups: ViewCondition[][] = [];
  if (hasPostFilter) {
    for (const group of view.filter?.groups ?? []) {
      const nearOnly: ViewCondition[] = [];
      for (const condition of group) {
        const other = condition.other !== undefined ? note(condition.other) : undefined;
        if (other) farRefusal(other, condition.other!, 'filter');
        const stitch = note(condition.path);
        if (!stitch) nearOnly.push(condition);
      }
      if (nearOnly.length) groups.push(nearOnly);
    }
  } else {
    for (const group of view.filter?.groups ?? []) {
      const kept: ViewCondition[] = [];
      const rooted = new Map<string, ViewCondition[]>();
      for (const condition of group) {
        const other = condition.other !== undefined ? note(condition.other) : undefined;
        if (other) farRefusal(other, condition.other!, 'filter');
        const stitch = note(condition.path);
        if (!stitch) {
          kept.push(condition);
          continue;
        }
        const rest = condition.path.slice(stitch.prefix.length + 1);
        const target = schema.tables.find((table) => table.id === stitch.edge.to.table);
        const targetKey = target ? primaryKey(target) : [];
        const batchedKey =
          condition.op === 'in' &&
          targetKey.length === 1 &&
          targetKey[0] === rest &&
          Array.isArray(condition.value) &&
          condition.value.length <= STITCHED_LOOKUP_MAX;
        const isPkLookup = (batchedKey || condition.op === '=') && Boolean(target) && targetKey.includes(rest);
        if (!isPkLookup && !allowFilters) farRefusal(stitch, condition.path, 'filter');
        rooted.set(stitch.prefix, [...(rooted.get(stitch.prefix) ?? []), condition]);
      }
      const rootedEntries = [...rooted.entries()];
      if (rootedEntries.length) {
        const resolvedKeys = await Promise.all(
          rootedEntries.map(([prefix, conditions]) => {
            const stitch = stitches.get(prefix)!;
            const target = schema.tables.find((table) => table.id === stitch.edge.to.table)!;
            const isFullPk =
              conditions.every((condition) => condition.op === '=' || condition.op === 'in') &&
              !primaryKey(target).some((key) => !conditions.some((condition) => condition.path === `${prefix}.${key}`)) &&
              (!conditions.some((condition) => condition.op === 'in') || conditions.length === 1);
            if (!isFullPk && !allowFilters) {
              farRefusal(stitch, conditions[0].path, 'filter');
            }
            return keyOf(
              stitch,
              conditions,
              readFar(stitch.edge),
              isFullPk ? undefined : { expanded: true, maxFanout, sourceName: catalog.sourceOf(stitch.edge.to.table) },
            );
          }),
        );
        kept.push(...resolvedKeys);
      }
      groups.push(kept);
    }
  }
  for (const column of view.columns) note(column.path);
  const near = (path: string) => ![...stitches.keys()].some((prefix) => under(path, prefix));
  const keep = <T>(record: Record<string, T> | undefined) =>
    record && Object.fromEntries(Object.entries(record).filter(([path]) => near(path)));
  const columns = view.columns.filter((column) => near(column.path));
  for (const { edge } of stitches.values()) {
    if (!columns.some((column) => column.path === edge.from.columns[0] && column.alias === undefined))
      columns.push({ path: edge.from.columns[0] });
  }
  const local: ViewDef = {
    ...view,
    columns,
    ...(stitchedSortOrder ? { orderBy: undefined, limit: MAX_STITCHED_KEYS + 1 } : {}),
    ...(hasPostFilter ? { limit: MAX_STITCHED_KEYS + 1 } : {}),
    ...(view.filter ? { filter: { groups: hasPostFilter && groups.length !== (view.filter.groups?.length ?? 0) ? [] : groups } } : {}),
    ...(view.labels ? { labels: keep(view.labels) } : {}),
    ...(view.computed ? { computed: keep(view.computed) } : {}),
  };
  return {
    local,
    stitches: [...stitches.values()],
    stitchedSortOrder,
    postFilter: hasPostFilter ? view.filter?.groups : undefined,
  };
}

/** A view whose base has no stitched edge runs as it is; one that shows a stitched path runs in two steps. */
export async function runStitchedView(
  catalog: StitchedCatalog,
  view: ViewDef,
  offset: number | undefined,
  run: (view: ViewDef, offset?: number) => Promise<ViewResult>,
  readFar: (edge: ForeignKey) => Read,
): Promise<ViewResult> {
  if (!touches(catalog.schema, view.base)) return run(view, offset);
  const started = performance.now();
  const { local, stitches, stitchedSortOrder, postFilter } = await localPart(catalog, view, readFar);
  if (!stitches.length) return run(local, offset);
  // Names, types and joins as one statement would have them, so the client cannot tell the difference.
  const whole = compileView(catalog.schema, view, ANSI_STYLE, offset);
  const boundedMemoryMode = Boolean(stitchedSortOrder || postFilter);
  const near = await run(local, boundedMemoryMode ? 0 : offset);
  if (boundedMemoryMode && near.rows.length > MAX_STITCHED_KEYS) {
    const why = stitchedSortOrder
      ? `Sorting "${view.base}" by stitched field "${stitchedSortOrder[0]?.path}"`
      : `Filtering "${view.base}" across a stitched reference`;
    throw new Refusal(`${why} requires at most ${MAX_STITCHED_KEYS} matching rows. Narrow the filter.`);
  }
  const nameOf = (result: ViewResult, path: string) =>
    result.resolved.find((column) => column.path === path && column.aggregate === undefined)?.name ?? path;

  /* Validate key cardinality caps up front before launching parallel cross-source batches. */
  const planned = stitches.map((stitch) => {
    const { edge, prefix } = stitch;
    const key = nameOf(near, edge.from.columns[0]);
    const values = [...new Set(near.rows.map((row) => row[key]).filter((value) => value !== null && value !== undefined && value !== ''))];
    if (values.length > MAX_STITCHED_KEYS) {
      throw new Refusal(
        `${edge.from.table} names ${values.length} different ${edge.to.table} on this page, more than the ${MAX_STITCHED_KEYS} ` +
          `read from source "${catalog.sourceOf(edge.to.table)}" at once. Show fewer rows.`,
      );
    }
    const toColumn = edge.to.columns[0];
    const extraPaths = [
      ...(stitchedSortOrder ?? []).filter((o) => under(o.path, prefix)).map((o) => o.path.slice(prefix.length + 1)),
      ...(postFilter ?? [])
        .flat()
        .filter((c) => under(c.path, prefix))
        .map((c) => c.path.slice(prefix.length + 1)),
    ];
    const paths = [
      ...new Set([
        toColumn,
        ...view.columns.filter((column) => under(column.path, prefix)).map((column) => column.path.slice(prefix.length + 1)),
        ...extraPaths,
      ]),
    ];
    const strip = <T>(record: Record<string, T> | undefined) => {
      if (!record) return undefined;
      const kept = Object.entries(record).flatMap(([path, value]): Array<[string, T]> =>
        path === prefix ? [['', value]] : under(path, prefix) ? [[path.slice(prefix.length + 1), value]] : [],
      );
      return kept.length ? Object.fromEntries(kept) : undefined;
    };
    return {
      stitch,
      key,
      values,
      toColumn,
      paths,
      labels: strip(view.labels),
      computed: strip(view.computed),
    };
  });

  const batchResults = await Promise.all(
    planned.map(async ({ stitch, values, toColumn, paths, labels, computed }) => {
      const { edge, prefix } = stitch;
      const rows = new Map<string, Record<string, unknown> | null>();
      const names = new Map<string, string>();
      let readSql: string | undefined;
      let partialEntry: { reference: string; reason: string } | undefined;
      if (values.length) {
        try {
          const far = await readFar(edge)({
            id: `${view.id}:${prefix}`,
            name: view.name,
            base: edge.to.table,
            columns: paths.map((path) => ({ path })),
            filter: { groups: [[{ path: toColumn, op: 'in', value: values as Array<string | number> }]] },
            // One past each key, so a key two rows share is seen as shared.
            limit: values.length * 2,
            ...(labels ? { labels } : {}),
            ...(computed ? { computed } : {}),
          });
          for (const path of paths) names.set(path, nameOf(far, path));
          for (const row of far.rows) {
            const value = String(row[names.get(toColumn)!]);
            // A key the target holds twice names no one record: no label, rather than whichever came first.
            rows.set(value, rows.has(value) ? null : row);
          }
          readSql = far.sql.text;
        } catch (error) {
          /* A Refusal is a declaration or a grant speaking, and stays loud; a source that is down is not this list's
             fault, so the rows stand with the keys where the labels would be. */
          if (error instanceof Refusal) throw error;
          partialEntry = { reference: edge.from.columns[0], reason: error instanceof HttpSourceError ? error.reason : 'unavailable' };
        }
      }
      return { prefix, rows, names, readSql, partialEntry };
    }),
  );

  const reads: string[] = [];
  /* A target that could not be read: its edge's labels are the raw keys, and the page says so (`partial`). */
  const partial: NonNullable<ViewResult['partial']> = [];
  const failed = new Set<string>();
  const found = new Map<string, { rows: Map<string, Record<string, unknown> | null>; names: Map<string, string> }>();
  for (const res of batchResults) {
    if (res.readSql !== undefined) reads.push(res.readSql);
    if (res.partialEntry) {
      partial.push(res.partialEntry);
      failed.add(res.prefix);
    }
    found.set(res.prefix, { rows: res.rows, names: res.names });
  }

  const columns = whole.columns;
  const nearKeyByPrefix = new Map(planned.map((entry) => [entry.stitch.prefix, entry.key]));
  const resolvers = columns.map((column) => {
    const stitch = stitches.find(({ prefix }) => under(column.path, prefix));
    if (!stitch) return { name: column.name, path: column.path, kind: 'near' as const };
    const { rows, names } = found.get(stitch.prefix)!;
    const nearKey = nearKeyByPrefix.get(stitch.prefix)!;
    if (failed.has(stitch.prefix)) return { name: column.name, path: column.path, kind: 'failed' as const, nearKey };
    const targetName = names.get(column.path.slice(stitch.prefix.length + 1));
    return { name: column.name, path: column.path, kind: 'stitched' as const, nearKey, rows, targetName };
  });

  let stitchedRows = near.rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < resolvers.length; i++) {
      const resolver = resolvers[i]!;
      if (resolver.kind === 'near') {
        out[resolver.name] = row[resolver.name] ?? null;
      } else if (resolver.kind === 'failed') {
        out[resolver.name] = row[resolver.nearKey] ?? null;
      } else {
        const value = row[resolver.nearKey];
        const target = value === null || value === undefined ? undefined : resolver.rows.get(String(value));
        out[resolver.name] = target && resolver.targetName !== undefined ? (target[resolver.targetName] ?? null) : null;
      }
    }
    return out;
  });

  const colNameForPath = (path: string) => columns.find((c) => c.path === path)?.name ?? path;
  if (postFilter?.length) {
    const activeGroups = postFilter.filter((group) => group.length > 0);
    if (activeGroups.length) {
      stitchedRows = stitchedRows.filter((row) =>
        activeGroups.some((group) => group.every((cond) => matchesCondition(row, cond, colNameForPath(cond.path)))),
      );
    }
  }
  if (stitchedSortOrder?.length) {
    const sortMeta = stitchedSortOrder.map((order) => {
      let vocab: readonly string[] | undefined;
      try {
        vocab = declaredOrder(resolvePath(catalog.schema, view.base, order.path).column);
      } catch {
        vocab = undefined;
      }
      return {
        col: colNameForPath(order.path),
        desc: order.direction === 'desc',
        nullsLast: order.nulls === undefined || order.nulls === 'last',
        vocab,
      };
    });
    stitchedRows.sort((a, b) => {
      for (const spec of sortMeta) {
        const av = a[spec.col];
        const bv = b[spec.col];
        const aNull = av === null || av === undefined;
        const bNull = bv === null || bv === undefined;
        if (aNull && bNull) continue;
        if (aNull) return spec.nullsLast ? 1 : -1;
        if (bNull) return spec.nullsLast ? -1 : 1;
        const cmp = compareScalars(av, bv, spec.vocab);
        if (cmp !== 0) return spec.desc ? -cmp : cmp;
      }
      return 0;
    });
  }
  if (boundedMemoryMode) {
    const start = offset ?? 0;
    const end = view.limit !== undefined ? start + view.limit : undefined;
    stitchedRows = stitchedRows.slice(start, end);
  }

  return {
    ...near,
    columns: columns.map((column) => column.name),
    rows: stitchedRows,
    ms: Math.round(performance.now() - started),
    sql: { text: [near.sql.text, ...reads].join('\n'), params: near.sql.params },
    resolved: columns,
    joins: whole.joins,
    ...(partial.length ? { partial } : {}),
  };
}

/** A count needs no far columns: the view without them, its related-list condition answered first. */
export async function stitchedCountView(catalog: StitchedCatalog, view: ViewDef, readFar: (edge: ForeignKey) => Read): Promise<ViewDef> {
  if (!touches(catalog.schema, view.base)) return view;
  const { local } = await localPart(catalog, view, readFar);
  return local;
}

/** A breakdown groups and measures in one statement, so nothing of it may be across a stitched hop. */
export function checkStitchedBreakdown(catalog: StitchedCatalog, breakdown: BreakdownDef): void {
  if (!touches(catalog.schema, breakdown.base)) return;
  const paths = [
    ...breakdown.by.map((key) => key.path),
    ...breakdown.measures.flatMap(measurePaths),
    ...filterPaths(breakdown.filter),
    ...measureConditions(breakdown.measures).flatMap(filterPaths),
  ];
  for (const path of paths) {
    const stitch = stitchOf(catalog.schema, breakdown.base, path);
    if (stitch) farRefusal(stitch, path, 'group or count');
  }
}
