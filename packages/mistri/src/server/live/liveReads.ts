/**
 * The `mistri-reads` header: the tables a read answered from, so a page
 * refetches a query when one of them changes and not when another does
 * (DESIGN-LIVE-SYNC §3.2).
 *
 * It is a superset by construction, since a table it misses is an update the
 * page never sees, while one too many only costs a refetch. From the read's
 * base table it takes every path the request names that resolves there (a
 * column, a reference walked, an aggregate's relationship by its name), and
 * then, for each table so far, what a read of it can reach without naming it:
 * the tables its references point at (a record's label), its tags, its rollups'
 * children and its computed columns' paths; and the tables that point at the
 * base (an aggregate or a `has` filter over them). Where a read's base is not
 * in the served schema, or anything cannot be read, the header is left off and
 * the page falls back to its query family's rule.
 *
 * It names only tables the reader is served: a rollup over a table they cannot
 * read refreshes when its own table changes, or on focus.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { rollupReads } from '@mistriwork/engine/shared/rollups.js';
import { tryResolvePath } from '@mistriwork/engine/shared/viewPaths.js';
import { markFixedViewCatalog } from '@mistriwork/engine/shared/view.js';
import { isCapturedTenantData } from '@mistriwork/engine/server/evidence.js';
import { keepJson } from '@mistriwork/engine/server/http/keptJson.js';

export const READS_HEADER = 'mistri-reads';

const IDENTIFIER = /^[A-Za-z_$][\w$]*(?:[.+][A-Za-z_$][\w$]*)*$/;
/* A request is small; a walk that meets more than this is not one this header describes. */
const MAX_STRINGS = 4_000;

function strings(value: unknown, out: Set<string>, depth = 0): boolean {
  if (depth > 12 || out.size > MAX_STRINGS) return false;
  if (typeof value === 'string') {
    if (value.length <= 256 && IDENTIFIER.test(value)) out.add(value);
    return true;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!strings(value[i], out, depth + 1)) return false;
    }
    return true;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const k in obj) {
      if (Object.hasOwn(obj, k) && !strings(obj[k], out, depth + 1)) return false;
    }
    return true;
  }
  return true;
}

/** Every table a path from `from` walks through, or nothing where it does not resolve. */
function pathTables(schema: DatabaseSchema, from: string, path: string, into: Set<string>): void {
  const { resolved } = tryResolvePath(schema, from, path);
  if (!resolved) return;
  for (const hop of resolved.hops) {
    into.add(hop.from.table);
    into.add(hop.to.table);
  }
  into.add(resolved.table.id);
  if (resolved.rollup) for (const read of rollupReads(resolved.rollup)) into.add(read.table);
}

const stableCatalogs = new WeakSet<DatabaseSchema>();
/** Mark a cached served catalog as immutable, so readTables can memoize its dependency walk, what is compiled and
 * parsed against it is kept with it (view.ts fixedViewCatalog), and a page carrying it serializes it once (reply.ts
 * keepJson). */
export function markStableCatalog(schema: DatabaseSchema): DatabaseSchema {
  if (stableCatalogs.has(schema)) return schema;
  stableCatalogs.add(schema);
  keepJson(schema);
  return markFixedViewCatalog(schema);
}

const tablesRead = new WeakMap<DatabaseSchema, Map<string, readonly string[]>>();
/** The tables a read of `base` asked as `request` answers from; undefined where that cannot be told. */
export function readTables(schema: DatabaseSchema, base: string, request: unknown): string[] | undefined {
  const asked = new Set<string>();
  if (!strings(request, asked)) return undefined;
  /* The answer is the catalog's and the request's names alone. Over a catalog nothing can change (a tenant's served
     catalog is a capture, or a cached cutSchema catalog) it is kept by those names: a request tells the tables of
     every read it makes, each a walk of every reference in the catalog, and a page asks the same few reads again. */
  const fixed = isCapturedTenantData(schema) || stableCatalogs.has(schema);
  const key = fixed ? `${base}\0${[...asked].join('\0')}` : '';
  let kept = fixed ? tablesRead.get(schema) : undefined;
  if (kept?.has(key)) return [...kept.get(key)!];
  const found = walkTables(schema, base, asked);
  if (fixed && found) {
    if (!kept) tablesRead.set(schema, (kept = new Map()));
    if (kept.size >= 256) kept.delete(kept.keys().next().value!);
    kept.set(key, found);
    return [...found];
  }
  return found;
}

function walkTables(schema: DatabaseSchema, base: string, asked: ReadonlySet<string>): string[] | undefined {
  const tables = new Map<string, TableMeta>(schema.tables.map((table) => [table.id, table]));
  const baseTable = tables.get(base);
  if (!baseTable) return undefined;
  const reached = new Set<string>([base]);
  const baseRollups = baseTable.rollups;
  const baseComputed = baseTable.computed;
  for (const text of asked) {
    // A bare identifier without '.' or '+' can only reference another table via a rollup or computed column on base.
    // Skipping ordinary column names and non-column strings avoids throwing/catching PathError stack traces per query.
    if (
      text.includes('.') ||
      text.includes('+') ||
      (baseRollups !== undefined && Object.hasOwn(baseRollups, text)) ||
      (baseComputed !== undefined && Object.hasOwn(baseComputed, text))
    ) {
      pathTables(schema, base, text, reached);
    }
    for (const fk of schema.foreignKeys)
      if (fk.name === text || `${fk.from.table}.${fk.from.columns.join('+')}` === text) {
        reached.add(fk.from.table);
        reached.add(fk.to.table);
      }
  }
  for (const fk of schema.foreignKeys) if (fk.to.table === base) reached.add(fk.from.table);
  for (const id of [...reached]) {
    const table = tables.get(id);
    if (!table) continue;
    for (const fk of schema.foreignKeys) if (fk.from.table === id) reached.add(fk.to.table);
    if (table.tags) {
      reached.add(table.tags.through);
      reached.add(table.tags.to);
    }
    if (table.cover) reached.add(table.cover.from);
    for (const rollup of Object.values(table.rollups ?? {}))
      for (const read of rollupReads(rollup)) {
        reached.add(read.table);
        for (const field of read.fields) if (field.includes('.')) pathTables(schema, read.table, field, reached);
      }
    for (const computed of Object.values(table.computed ?? {})) for (const path of computed.reads) pathTables(schema, id, path, reached);
  }
  return [...reached].filter((id) => tables.has(id)).sort();
}

/**
 * The reader a route reads through, telling `reply` what each read answered
 * from: the union over the request's reads, or no header once one of them
 * cannot be told.
 */
export function trackingReads(
  adapter: Adapter,
  schema: DatabaseSchema,
  /* The reply that says them, or what stands for one: a tenant page's boot tells each read it carries apart. */
  reply: { readonly headersSent: boolean; setHeader(name: string, value: string): unknown; removeHeader(name: string): unknown },
): Adapter {
  const seen = new Set<string>();
  const notedRequests = new WeakSet<object>();
  let unknown = false;
  const note = (base: string, request: unknown) => {
    if (unknown || reply.headersSent) return;
    if (request && typeof request === 'object' && notedRequests.has(request)) return;
    let found: string[] | undefined;
    try {
      found = readTables(schema, base, request);
    } catch {
      found = undefined;
    }
    if (!found) {
      unknown = true;
      reply.removeHeader(READS_HEADER);
      return;
    }
    if (request && typeof request === 'object') notedRequests.add(request);
    const before = seen.size;
    for (let i = 0; i < found.length; i++) seen.add(found[i]!);
    if (seen.size !== before || before === 0) {
      reply.setHeader(READS_HEADER, [...seen].sort().map(encodeURIComponent).join(','));
    }
  };
  const wrapped = Object.create(adapter) as Adapter;
  const define = (name: string, fn: unknown) => {
    Object.defineProperty(wrapped, name, { value: fn, enumerable: true, configurable: true, writable: true });
  };
  const origQuery = adapter.query;
  if (typeof origQuery === 'function') {
    define('query', (request: Parameters<Adapter['query']>[0]) => {
      note(request.table, request);
      return origQuery.call(adapter, request);
    });
  }
  const origCount = adapter.count;
  if (typeof origCount === 'function') {
    define('count', (table: string, filter?: Parameters<Adapter['count']>[1], limit?: number) => {
      note(table, filter ?? null);
      return origCount.call(adapter, table, filter, limit);
    });
  }
  const origCountEach = adapter.countEach;
  if (typeof origCountEach === 'function') {
    define('countEach', (items: Parameters<NonNullable<Adapter['countEach']>>[0], limit?: number) => {
      for (let i = 0; i < items.length; i++) note(items[i]!.table, items[i]!.filter ?? null);
      return origCountEach.call(adapter, items, limit);
    });
  }
  const origRunView = adapter.runView;
  if (typeof origRunView === 'function') {
    define('runView', (view: Parameters<NonNullable<Adapter['runView']>>[0], offset?: number) => {
      note(view.base, view);
      return origRunView.call(adapter, view, offset);
    });
  }
  const origCountView = adapter.countView;
  if (typeof origCountView === 'function') {
    define('countView', (view: Parameters<NonNullable<Adapter['countView']>>[0], limit?: number) => {
      note(view.base, view);
      return origCountView.call(adapter, view, limit);
    });
  }
  const origRunBreakdown = adapter.runBreakdown;
  if (typeof origRunBreakdown === 'function') {
    define('runBreakdown', (definition: Parameters<NonNullable<Adapter['runBreakdown']>>[0], offset?: number) => {
      note(definition.base, definition);
      return origRunBreakdown.call(adapter, definition, offset);
    });
  }
  const origCountBreakdown = adapter.countBreakdown;
  if (typeof origCountBreakdown === 'function') {
    define('countBreakdown', (definition: Parameters<NonNullable<Adapter['countBreakdown']>>[0], limit?: number) => {
      note(definition.base, definition);
      return origCountBreakdown.call(adapter, definition, limit);
    });
  }
  return wrapped;
}
