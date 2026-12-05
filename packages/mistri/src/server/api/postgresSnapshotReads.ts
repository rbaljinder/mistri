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
const MAX_COMPILED_CACHE = 256;
const viewCaches = new WeakMap<DatabaseSchema, Map<string, CachedCompiledView>>();
const frozenViewCaches = new WeakMap<DatabaseSchema, WeakMap<object, CachedCompiledView>>();
const countCaches = new WeakMap<DatabaseSchema, Map<string, ReturnType<typeof compileViewCount>>>();

function cachedCompiledView(schema: DatabaseSchema, view: Parameters<typeof compileView>[1], offset: number): CachedCompiledView {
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

function cachedCompiledViewByKey(schema: DatabaseSchema, view: Parameters<typeof compileView>[1], offset: number): CachedCompiledView {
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
): ReturnType<typeof compileViewCount> {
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
      const result = await read.execute({ text: compiled.text, params: compiled.params });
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
