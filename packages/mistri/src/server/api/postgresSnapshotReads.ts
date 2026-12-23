/** Private compiler bridge over an already-held native snapshot. This is not
 * an authority constructor: the serving owner supplies the genuine callback
 * lease, maps resources and applies App authorization before using this adapter.
 * No method may dial the ordinary adapter or escape the snapshot lifetime. */
import { POSTGRES_STYLE, Refusal, type Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { PinnedPostgresRead } from '@mistriwork/engine/adapters/postgresReadCatalog.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { compileView, compileViewCount } from '@mistriwork/engine/shared/view.js';

interface CachedCompiledView {
  readonly compiled: ReturnType<typeof compileView>;
  readonly columnNames: string[];
  readonly fragment: Readonly<{ text: string; params: unknown[] }>;
}
interface ParameterizedCompiledView {
  readonly compiled: ReturnType<typeof compileView>;
  readonly columnNames: string[];
  readonly slotCount: number;
  readonly tailParams: readonly unknown[];
}
interface ParameterizedCompiledCount {
  readonly text: string;
  readonly slotCount: number;
  readonly tailParams: readonly unknown[];
}

const MAX_COMPILED_CACHE = 256;
const SIMPLE_FILTER_OPS = new Set(['=', '!=', '<', '<=', '>', '>=']);
const viewCaches = new WeakMap<DatabaseSchema, Map<string, CachedCompiledView>>();
const paramViewCaches = new WeakMap<DatabaseSchema, Map<string, ParameterizedCompiledView>>();
const frozenViewCaches = new WeakMap<DatabaseSchema, WeakMap<object, CachedCompiledView>>();
const countCaches = new WeakMap<DatabaseSchema, Map<string, ReturnType<typeof compileViewCount>>>();
const paramCountCaches = new WeakMap<DatabaseSchema, Map<string, ParameterizedCompiledCount>>();

type CompiledViewInput = Parameters<typeof compileView>[1];

/**
 * Extract simple scalar comparison values from a plain view filter so cursor and item
 * queries (e.g. `id = $1`, keyset `(created_at, id) < ($1, $2)`) share one compiled SQL
 * template. Returns `undefined` for any complex view feature or shared multi-branch condition.
 */
function extractSimpleParams(view: CompiledViewInput): { readonly masked: CompiledViewInput; readonly values: unknown[] } | undefined {
  const filter = view.filter;
  if (
    !filter?.groups?.length ||
    view.computed !== undefined ||
    view.expressions !== undefined ||
    view.tagged !== undefined ||
    view.covered !== undefined ||
    view.aggregates !== undefined ||
    view.references !== undefined ||
    view.lanes !== undefined
  ) {
    return undefined;
  }
  const groups = filter.groups;
  const nonEmpty: number[] = [];
  for (let g = 0; g < groups.length; g++) {
    if (groups[g]!.length) nonEmpty.push(g);
  }
  if (!nonEmpty.length) return undefined;
  // Multi-group OR filters only parameterize when no (path, op) repeats across all non-empty groups
  // so `buildWhere` never factors a shared predicate into an altered parameter order.
  if (nonEmpty.length > 1) {
    const firstKeys = new Set<string>();
    for (const c of groups[nonEmpty[0]!]!) firstKeys.add(`${c.path}\0${c.op}`);
    for (let i = 1; i < nonEmpty.length && firstKeys.size; i++) {
      const present = new Set<string>();
      for (const c of groups[nonEmpty[i]!]!) present.add(`${c.path}\0${c.op}`);
      for (const k of firstKeys) if (!present.has(k)) firstKeys.delete(k);
    }
    if (firstKeys.size > 0) return undefined;
  }

  const values: unknown[] = [];
  const maskedGroups: NonNullable<CompiledViewInput['filter']>['groups'] = [];
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!;
    if (!group.length) {
      maskedGroups.push([]);
      continue;
    }
    const maskedGroup = [];
    for (let i = 0; i < group.length; i++) {
      const c = group[i]!;
      const raw = c as unknown as Record<string, unknown>;
      if (
        raw.any !== undefined ||
        raw.within !== undefined ||
        raw.via !== undefined ||
        raw.other !== undefined ||
        raw.equality !== undefined
      ) {
        return undefined;
      }
      if (c.op === 'isNull' || c.op === 'isNotNull') {
        maskedGroup.push(c);
        continue;
      }
      if (
        !SIMPLE_FILTER_OPS.has(c.op) ||
        typeof c.path !== 'string' ||
        c.path.includes('->') ||
        (typeof c.value !== 'string' && typeof c.value !== 'number' && typeof c.value !== 'boolean')
      ) {
        return undefined;
      }
      if (typeof c.value === 'string' && c.value.includes('\u0000')) {
        return undefined;
      }
      values.push(c.value);
      maskedGroup.push({ ...c, value: typeof c.value as unknown as typeof c.value });
    }
    maskedGroups.push(maskedGroup);
  }
  if (!values.length) return undefined;
  return { masked: { ...view, filter: { ...filter, groups: maskedGroups } }, values };
}

function paramsMatchPrefix(params: readonly unknown[], values: readonly unknown[]): boolean {
  if (params.length < values.length) return false;
  for (let i = 0; i < values.length; i++) {
    if (!Object.is(params[i], values[i])) return false;
  }
  return true;
}

function cachedCompiledView(schema: DatabaseSchema, view: CompiledViewInput, offset: number): CachedCompiledView {
  if (offset === 0 && Object.isFrozen(view)) {
    let byView = frozenViewCaches.get(schema);
    const hit = byView?.get(view);
    if (hit) return hit;
    const entry = cachedCompiledViewByKey(schema, view, 0);
    if (!byView) {
      byView = new WeakMap();
      frozenViewCaches.set(schema, byView);
    }
    byView.set(view, entry);
    return entry;
  }
  return cachedCompiledViewByKey(schema, view, offset);
}

function cachedCompiledViewByKey(schema: DatabaseSchema, view: CompiledViewInput, offset: number): CachedCompiledView {
  const extracted = extractSimpleParams(view);
  if (extracted) {
    let pCache = paramViewCaches.get(schema);
    if (!pCache) {
      pCache = new Map();
      paramViewCaches.set(schema, pCache);
    }
    const pKey = JSON.stringify([extracted.masked, offset]);
    const tmpl = pCache.get(pKey);
    if (tmpl) {
      const params = tmpl.tailParams.length ? [...extracted.values, ...tmpl.tailParams] : extracted.values;
      return {
        compiled: tmpl.compiled,
        columnNames: tmpl.columnNames,
        fragment: { text: tmpl.compiled.text, params },
      };
    }
    const compiled = compileView(schema, view, POSTGRES_STYLE, offset);
    const columnNames = compiled.columns.map((column) => column.name);
    if (paramsMatchPrefix(compiled.params, extracted.values)) {
      const tailParams = compiled.params.slice(extracted.values.length);
      if (pCache.size >= MAX_COMPILED_CACHE) pCache.delete(pCache.keys().next().value!);
      pCache.set(pKey, { compiled, columnNames, slotCount: extracted.values.length, tailParams });
    }
    return {
      compiled,
      columnNames,
      fragment: { text: compiled.text, params: compiled.params },
    };
  }
  let cache = viewCaches.get(schema);
  if (!cache) {
    cache = new Map();
    viewCaches.set(schema, cache);
  }
  const key = JSON.stringify([view, offset]);
  let entry = cache.get(key);
  if (entry) {
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }
  const compiled = compileView(schema, view, POSTGRES_STYLE, offset);
  entry = {
    compiled,
    columnNames: compiled.columns.map((column) => column.name),
    fragment: Object.freeze({ text: compiled.text, params: Object.freeze(compiled.params) as unknown[] }),
  };
  if (cache.size >= MAX_COMPILED_CACHE) cache.delete(cache.keys().next().value!);
  cache.set(key, entry);
  return entry;
}

function cachedCompiledCount(
  schema: DatabaseSchema,
  view: Parameters<typeof compileViewCount>[1],
  limit: number | undefined,
): Readonly<{ text: string; params: unknown[] }> {
  const extracted = extractSimpleParams(view);
  if (extracted) {
    let pCache = paramCountCaches.get(schema);
    if (!pCache) {
      pCache = new Map();
      paramCountCaches.set(schema, pCache);
    }
    const pKey = JSON.stringify([extracted.masked, limit]);
    const tmpl = pCache.get(pKey);
    if (tmpl) {
      return { text: tmpl.text, params: tmpl.tailParams.length ? [...extracted.values, ...tmpl.tailParams] : extracted.values };
    }
    const compiled = compileViewCount(schema, view, POSTGRES_STYLE, undefined, limit);
    if (paramsMatchPrefix(compiled.params, extracted.values)) {
      const tailParams = compiled.params.slice(extracted.values.length);
      if (pCache.size >= MAX_COMPILED_CACHE) pCache.delete(pCache.keys().next().value!);
      pCache.set(pKey, { text: compiled.text, slotCount: extracted.values.length, tailParams });
    }
    return compiled;
  }
  let cache = countCaches.get(schema);
  if (!cache) {
    cache = new Map();
    countCaches.set(schema, cache);
  }
  const key = JSON.stringify([view, limit]);
  let compiled = cache.get(key);
  if (compiled) {
    cache.delete(key);
    cache.set(key, compiled);
    return compiled;
  }
  compiled = compileViewCount(schema, view, POSTGRES_STYLE, undefined, limit);
  if (cache.size >= MAX_COMPILED_CACHE) cache.delete(cache.keys().next().value!);
  cache.set(key, compiled);
  return compiled;
}

const TUPLE_HINT = Object.freeze({ tupleRows: true as const });

export function postgresSnapshotReads(read: PinnedPostgresRead, options?: { readonly tupleRows?: boolean }): Adapter {
  read.assertCurrent();
  const tupleHint = options?.tupleRows ? TUPLE_HINT : undefined;
  const unavailable = async (): Promise<never> => {
    throw new Refusal('This snapshot supports only checked views.');
  };
  return Object.freeze({
    dialect: 'postgres' as const,
    introspect: async () => {
      read.assertCurrent();
      return read.schema;
    },
    query: unavailable,
    count: unavailable,
    close: unavailable,
    runView: async (view, offset = 0) => {
      read.assertCurrent();
      const entry = cachedCompiledView(read.schema, view, offset);
      const result = tupleHint ? await read.execute(entry.fragment, tupleHint) : await read.execute(entry.fragment);
      read.assertCurrent();
      return { ...result, columns: entry.columnNames, resolved: entry.compiled.columns, joins: entry.compiled.joins };
    },
    countView: async (view, limit) => {
      read.assertCurrent();
      const compiled = cachedCompiledCount(read.schema, view, limit);
      const result = await read.execute(compiled);
      read.assertCurrent();
      const raw = result.rows[0]?.n;
      if (
        result.rows.length !== 1 ||
        (typeof raw !== 'number' && typeof raw !== 'string') ||
        (typeof raw === 'string' && !/^(0|[1-9][0-9]*)$/.test(raw))
      ) {
        throw new Refusal('The snapshot count is unavailable.');
      }
      const count = Number(raw);
      if (!Number.isSafeInteger(count) || count < 0 || Object.is(count, -0) || (limit !== undefined && count > limit))
        throw new Refusal('The snapshot count is unavailable.');
      return count;
    },
  } satisfies Adapter);
}
