/**
 * Pluggable database adapter registry and dialect SQL-style lookup.
 *
 * `@mistriwork/engine` ships SQLite, PostgreSQL, MySQL/MariaDB, DuckDB/Parquet,
 * SQL Server, ClickHouse, and HTTP built in (each loaded lazily in
 * `connectAsync.ts` with optional driver peer dependencies so default installs
 * stay lean).
 *
 * Callers and hosts can still register any custom or enterprise adapter via
 * `registerAdapter()`, which takes precedence over built-in scheme dispatch.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { Dialect } from '../shared/schema.js';
import { ANSI_STYLE, CLICKHOUSE_STYLE, DUCKDB_STYLE, MSSQL_STYLE, MYSQL_STYLE, POSTGRES_STYLE, type SqlStyle } from '../shared/filter.js';
import type { Adapter, DialectCapabilities } from './adapter.js';
import type { ConnectOptions } from './connectAsync.js';

/** A pluggable dialect connector that `connectAsync()` and `styleForDialect()` can dispatch to. */
export interface AdapterProvider {
  /** Stable unique provider id (e.g. `'snowflake'`, `'oracle'`, `'custom'`). */
  readonly id: string;
  /** Dialect reported by adapters produced by this provider. */
  readonly dialect: Dialect;
  /** SQL syntax style used by view/breakdown explainers and shared SQL builders. */
  readonly style?: SqlStyle;
  /** Default static capabilities of adapters created by this provider. */
  readonly capabilities?: DialectCapabilities;
  /** Return true when this provider owns the given connection target string or path. */
  matches(target: string): boolean;
  /** Create an adapter for the matched target. */
  connect(target: string, options?: ConnectOptions): Adapter | Promise<Adapter>;
}

const providers: AdapterProvider[] = [];

/**
 * Register a custom or host database adapter provider. Returns an unregister
 * function. Later registrations take precedence over earlier ones with the
 * same matcher so tests and hosts can override defaults cleanly.
 */
export function registerAdapter(provider: AdapterProvider): () => void {
  const existing = providers.findIndex((entry) => entry.id === provider.id);
  if (existing >= 0) providers.splice(existing, 1);
  providers.unshift(provider);
  return () => {
    const at = providers.indexOf(provider);
    if (at >= 0) providers.splice(at, 1);
  };
}

/** Currently registered adapter providers, in match precedence order. */
export function registeredAdapters(): readonly AdapterProvider[] {
  return [...providers];
}

/** Find the first registered provider matching `target`, if any. */
export function findRegisteredAdapter(target: string): AdapterProvider | undefined {
  return providers.find((provider) => provider.matches(target));
}

/** Return the `SqlStyle` for any built-in or registered dialect. */
export function styleForDialect(dialect: Dialect): SqlStyle {
  const registered = providers.find((provider) => provider.dialect === dialect && provider.style);
  if (registered?.style) return registered.style;
  switch (dialect) {
    case 'postgres':
      return POSTGRES_STYLE;
    case 'mysql':
      return MYSQL_STYLE;
    case 'duckdb':
      return DUCKDB_STYLE;
    case 'mssql':
      return MSSQL_STYLE;
    case 'clickhouse':
      return CLICKHOUSE_STYLE;
    default:
      return ANSI_STYLE;
  }
}

const DUCKDB_DATA_EXTENSIONS = new Set(['.parquet', '.pq', '.csv', '.tsv', '.jsonl', '.ndjson']);

/** Whether a directory holds an Apache Iceberg table (`metadata/*.metadata.json`). */
function isIcebergDir(dirPath: string): boolean {
  try {
    const meta = `${dirPath}/metadata`;
    if (!existsSync(meta) || !statSync(meta).isDirectory()) return false;
    return readdirSync(meta).some((name) => name.toLowerCase().endsWith('.metadata.json'));
  } catch {
    return false;
  }
}

/** Whether a bare filesystem path names a `.duckdb`, `.parquet`/`.csv`/`.jsonl`/`.ndjson`, Iceberg table, or directory of data files. */
export function isDuckdbOrParquetTarget(target: string): boolean {
  if (/^duckdb:/i.test(target)) return true;
  if (target.includes('://')) return false;
  const clean = target.trim();
  if (!clean) return false;
  const ext = extname(clean).toLowerCase();
  if (ext === '.duckdb' || ext === '.ddb' || DUCKDB_DATA_EXTENSIONS.has(ext)) return true;
  if (existsSync(clean)) {
    try {
      if (statSync(clean).isDirectory()) {
        if (isIcebergDir(clean)) return true;
        return readdirSync(clean).some((name) => DUCKDB_DATA_EXTENSIONS.has(extname(name).toLowerCase()));
      }
    } catch {
      return false;
    }
  }
  return false;
}
