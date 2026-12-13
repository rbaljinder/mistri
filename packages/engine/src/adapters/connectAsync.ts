/**
 * Dialect-dispatching async connector: loads only the adapter required by the
 * target URL (`postgres.js`, `mysql.js`, `duckdb.js`, `mssql.js`,
 * `clickhouse.js`, `sqlite.js`, or a host-registered `AdapterProvider`) so
 * cold starts never parse unused dialects.
 */
import type { Adapter } from './adapter.js';
import type { PgConnectionOptions } from './postgresPool.js';
import type { MysqlConnectionOptions } from './mysqlPool.js';
import type { NetworkPolicy } from './net/networkPolicy.js';
import { findRegisteredAdapter, isDuckdbOrParquetTarget } from './registry.js';

interface ConnectPoolOptions {
  readonly readers?: number;
  readonly writers?: number;
  readonly idleSeconds?: number;
  readonly minIdle?: number;
  readonly connectTimeoutMs?: number;
  readonly queryTimeoutMs?: number;
}

export interface ConnectOptions {
  /** Restrict Postgres/MySQL/MSSQL/DuckDB/ClickHouse introspection to these schemas. */
  schemas?: string[];
  /** Display name; defaults to something derived and password-free. */
  label?: string;
  /** A PostgreSQL connection's pool, as its config entry sizes it. */
  postgres?: PgConnectionOptions;
  /** A MySQL/MariaDB connection's pool options. */
  mysql?: MysqlConnectionOptions;
  /** Shared pool sizing/timeout options forwarded to pooled engines (MySQL, MSSQL, DuckDB, ClickHouse). */
  pool?: ConnectPoolOptions;
  /** Read replicas of a PostgreSQL or MySQL/MariaDB database, already resolved. */
  replicas?: readonly string[];
  /** Set when an untrusted client typed the address: dialled through this policy. */
  network?: NetworkPolicy;
  /** Opt-in write mode for adapters that default to read-only (DuckDB `.duckdb` files, SQL Server). */
  writable?: boolean;
}

/** Kept for Mistri runtime-store/migration callers that remain PostgreSQL/SQLite-only. */
export const MYSQL_REFUSAL = 'MySQL is not supported; use PostgreSQL or SQLite.';

export async function connectAsync(target: string, options: ConnectOptions = {}): Promise<Adapter> {
  const replicas = options.replicas?.length ? options.replicas : undefined;
  if (/^postgres(ql)?:\/\//i.test(target)) {
    if (replicas?.some((url) => !/^postgres(ql)?:\/\//i.test(url)))
      throw new Error("A PostgreSQL connection's replicas are postgres://… URLs.");
    const pool =
      replicas || options.network ? { ...options.postgres, ...(replicas ? { replicas } : {}), network: options.network } : options.postgres;
    const { PostgresAdapter } = await import('./postgres.js');
    return new PostgresAdapter(target, options.label, options.schemas ?? [], undefined, pool);
  }
  if (options.network) {
    throw new Error('Untrusted connections may only use PostgreSQL (postgres://…).');
  }
  if (/^(mysql|mariadb):\/\//i.test(target)) {
    if (replicas?.some((url) => !/^(mysql|mariadb):\/\//i.test(url)))
      throw new Error("A MySQL/MariaDB connection's replicas are mysql://… or mariadb://… URLs.");
    const mysqlOptions: MysqlConnectionOptions | undefined =
      options.mysql || options.pool || replicas
        ? {
            ...(options.pool?.readers !== undefined ? { readers: options.pool.readers } : {}),
            ...(options.pool?.writers !== undefined ? { writers: options.pool.writers } : {}),
            ...(options.pool?.idleSeconds !== undefined ? { idleSeconds: options.pool.idleSeconds } : {}),
            ...(options.pool?.connectTimeoutMs !== undefined ? { connectTimeoutMs: options.pool.connectTimeoutMs } : {}),
            ...(options.pool?.queryTimeoutMs !== undefined ? { queryTimeoutMs: options.pool.queryTimeoutMs } : {}),
            ...(replicas ? { replicas } : {}),
            ...options.mysql,
          }
        : undefined;
    const { MysqlAdapter } = await import('./mysql.js');
    return new MysqlAdapter(target, options.label, options.schemas ?? [], mysqlOptions);
  }

  /* Custom or host-registered adapters take precedence before built-in scheme/file fallbacks. */
  const registered = findRegisteredAdapter(target);
  if (registered) {
    if (replicas) throw new Error('Read replicas are only supported for PostgreSQL and MySQL/MariaDB connections.');
    return registered.connect(target, options);
  }

  if (isDuckdbOrParquetTarget(target)) {
    if (replicas) throw new Error('Read replicas are only supported for PostgreSQL and MySQL/MariaDB connections.');
    const { DuckdbAdapter } = await import('./duckdb.js');
    return new DuckdbAdapter(target, {
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.schemas !== undefined ? { schemas: options.schemas } : {}),
      ...(options.pool?.readers !== undefined ? { readers: options.pool.readers } : {}),
      ...(options.writable ? { writable: true } : {}),
    });
  }

  if (/^(?:mssql|sqlserver):\/\//i.test(target)) {
    if (replicas) throw new Error('Read replicas are only supported for PostgreSQL and MySQL/MariaDB connections.');
    const { MssqlAdapter } = await import('./mssql.js');
    return new MssqlAdapter(target, {
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.schemas !== undefined ? { schemas: options.schemas } : {}),
      ...(options.pool?.readers !== undefined ? { readers: options.pool.readers } : {}),
      ...(options.pool?.idleSeconds !== undefined ? { idleSeconds: options.pool.idleSeconds } : {}),
      ...(options.pool?.connectTimeoutMs !== undefined ? { connectTimeoutMs: options.pool.connectTimeoutMs } : {}),
      ...(options.pool?.queryTimeoutMs !== undefined ? { queryTimeoutMs: options.pool.queryTimeoutMs } : {}),
      ...(options.writable ? { writable: true } : {}),
    });
  }

  if (/^(?:clickhouse|ch)(?:\+https?)?:\/\//i.test(target)) {
    if (replicas) throw new Error('Read replicas are only supported for PostgreSQL and MySQL/MariaDB connections.');
    const { ClickhouseAdapter } = await import('./clickhouse.js');
    return new ClickhouseAdapter(target, {
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.schemas !== undefined ? { schemas: options.schemas } : {}),
      ...(options.pool?.readers !== undefined ? { readers: options.pool.readers } : {}),
      ...(options.pool?.queryTimeoutMs !== undefined ? { queryTimeoutMs: options.pool.queryTimeoutMs } : {}),
    });
  }

  if (replicas && (/^sqlite:/i.test(target) || !target.includes('://')))
    throw new Error('SQLite has no replicas: a file is read where it is. Remove "replicas".');
  if (/^sqlite:/i.test(target)) {
    const file = target.replace(/^sqlite:(\/\/)?/i, '');
    const { SqliteAdapter } = await import('./sqlite.js');
    return new SqliteAdapter(file, options.label ?? file);
  }
  if (!target.includes('://')) {
    const { SqliteAdapter } = await import('./sqlite.js');
    return new SqliteAdapter(target, options.label ?? target);
  }
  const scheme = target.match(/^([a-z][\w+.-]*):\/\//i)?.[1];
  throw new Error(
    `Don't know how to open ${scheme ? `a "${scheme}://" connection` : 'that connection'}. ` +
      'Supported: a SQLite file path, sqlite:<path>, postgres://…, mysql://…, mariadb://…, mssql://…, clickhouse://…, duckdb:<path>, .parquet, or a registered AdapterProvider.',
  );
}
