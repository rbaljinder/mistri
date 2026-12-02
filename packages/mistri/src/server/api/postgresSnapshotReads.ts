/** Private compiler bridge over an already-held native snapshot. This is not
 * an authority constructor: the serving owner supplies the genuine callback
 * lease, maps resources and applies App authorization before using this adapter.
 * No method may dial the ordinary adapter or escape the snapshot lifetime. */
import { POSTGRES_STYLE, Refusal, type Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { PinnedPostgresRead } from '@mistriwork/engine/adapters/postgresReadCatalog.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { compileView, compileViewCount } from '@mistriwork/engine/shared/view.js';

type CompiledViewResult = ReturnType<typeof compileView>;
const MAX_COMPILED_CACHE = 256;
const viewCaches = new WeakMap<DatabaseSchema, Map<string, CompiledViewResult>>();
const countCaches = new WeakMap<DatabaseSchema, Map<string, ReturnType<typeof compileViewCount>>>();

function cachedCompiledView(schema: DatabaseSchema, view: Parameters<typeof compileView>[1], offset: number): CompiledViewResult {
  let cache = viewCaches.get(schema);
  if (!cache) {
    cache = new Map();
    viewCaches.set(schema, cache);
  }
  const key = JSON.stringify([view, offset]);
  let compiled = cache.get(key);
  if (compiled) {
    cache.delete(key);
    cache.set(key, compiled);
    return compiled;
  }
  compiled = compileView(schema, view, POSTGRES_STYLE, offset);
  if (cache.size >= MAX_COMPILED_CACHE) cache.delete(cache.keys().next().value!);
  cache.set(key, compiled);
  return compiled;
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

export function postgresSnapshotReads(read: PinnedPostgresRead): Adapter {
  read.assertCurrent();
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
      const compiled = cachedCompiledView(read.schema, view, offset);
      const result = await read.execute({ text: compiled.text, params: compiled.params });
      read.assertCurrent();
      return { ...result, columns: compiled.columns.map((column) => column.name), resolved: compiled.columns, joins: compiled.joins };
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
