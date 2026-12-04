/** Per-handle bounded LRU cache of prepared SQLite statements for hot adapter reads and writes. */
import type { DatabaseSync, SQLInputValue, StatementColumnMetadata, StatementResultingChanges, StatementSync } from 'node:sqlite';
import { metrics } from './telemetry/metrics.js';
import { recordDbQuery, serverTimingOn } from './telemetry/serverTiming.js';

const MAX_PREPARED = 256;
const MAX_SQL_LENGTH = 16_384;

interface HandlePreparedCache {
  readonly statements: Map<string, StatementSync>;
  hits: number;
  misses: number;
}

const byHandle = new WeakMap<DatabaseSync, HandlePreparedCache>();

function cacheFor(db: DatabaseSync): HandlePreparedCache {
  let entry = byHandle.get(db);
  if (!entry) {
    entry = { statements: new Map(), hits: 0, misses: 0 };
    byHandle.set(db, entry);
  }
  return entry;
}

function acquire(db: DatabaseSync, sql: string, readBigInts: boolean): { statement: StatementSync; evict: () => void } {
  if (sql.length > MAX_SQL_LENGTH) {
    metrics.cacheOps.record(1, { layer: 'sqlite_prepared', result: 'miss' });
    const statement = db.prepare(sql);
    if (readBigInts) statement.setReadBigInts(true);
    return { statement, evict: () => {} };
  }
  const cache = cacheFor(db);
  const key = `${readBigInts ? 'b' : 'p'}\0${sql}`;
  let statement = cache.statements.get(key);
  if (statement) {
    cache.hits++;
    metrics.cacheOps.record(1, { layer: 'sqlite_prepared', result: 'hit' });
    cache.statements.delete(key);
    cache.statements.set(key, statement);
  } else {
    cache.misses++;
    metrics.cacheOps.record(1, { layer: 'sqlite_prepared', result: 'miss' });
    statement = db.prepare(sql);
    if (readBigInts) statement.setReadBigInts(true);
    cache.statements.set(key, statement);
    if (cache.statements.size > MAX_PREPARED) {
      cache.statements.delete(cache.statements.keys().next().value!);
      metrics.cacheOps.record(1, { layer: 'sqlite_prepared', result: 'evict' });
    }
  }
  return {
    statement,
    evict: () => {
      if (cache.statements.delete(key)) metrics.cacheOps.record(1, { layer: 'sqlite_prepared', result: 'evict' });
    },
  };
}

/**
 * Execute a cached BigInt-mode statement returning all rows plus freshly described columns.
 *
 * `columns()` runs *after* `all()` because SQLite automatically re-prepares cached
 * statements during `sqlite3_step` when the schema version moves; reading metadata
 * afterward guarantees column names and types reflect any concurrent DDL.
 */
export function sqliteAllBigInts(
  db: DatabaseSync,
  sql: string,
  params: readonly SQLInputValue[],
): { rows: Array<Record<string, unknown>>; columns: readonly StatementColumnMetadata[] } {
  const start = serverTimingOn() ? performance.now() : -1;
  const { statement, evict } = acquire(db, sql, true);
  try {
    const rows = statement.all(...params) as Array<Record<string, unknown>>;
    return { rows, columns: statement.columns() };
  } catch (error) {
    evict();
    throw error;
  } finally {
    if (start >= 0) recordDbQuery('app', performance.now() - start);
  }
}

/** Execute a cached BigInt-mode statement returning the first row plus freshly described columns. */
export function sqliteGetBigInts(
  db: DatabaseSync,
  sql: string,
  params: readonly SQLInputValue[],
): { row: Record<string, unknown> | undefined; columns: readonly StatementColumnMetadata[] } {
  const start = serverTimingOn() ? performance.now() : -1;
  const { statement, evict } = acquire(db, sql, true);
  try {
    const row = statement.get(...params) as Record<string, unknown> | undefined;
    return { row, columns: statement.columns() };
  } catch (error) {
    evict();
    throw error;
  } finally {
    if (start >= 0) recordDbQuery('app', performance.now() - start);
  }
}

/** Execute a cached write statement (`UPDATE`, `DELETE`) returning its change metadata. */
export function sqliteRun(db: DatabaseSync, sql: string, params: readonly SQLInputValue[]): StatementResultingChanges {
  const start = serverTimingOn() ? performance.now() : -1;
  const { statement, evict } = acquire(db, sql, false);
  try {
    return statement.run(...params);
  } catch (error) {
    evict();
    throw error;
  } finally {
    if (start >= 0) recordDbQuery('app', performance.now() - start);
  }
}

/** Test/diagnostic inspection of a handle's prepared statement LRU cache. */
export function sqlitePreparedStats(db: DatabaseSync): { size: number; hits: number; misses: number } {
  const cache = byHandle.get(db);
  return cache ? { size: cache.statements.size, hits: cache.hits, misses: cache.misses } : { size: 0, hits: 0, misses: 0 };
}
