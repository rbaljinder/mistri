/**
 * Turn whatever the user typed into an adapter.
 *
 * There is exactly one place that decides which dialect a string means, so
 * adding a database later is a case here rather than a search through
 * the server. For lazy loading so cold starts parse only the requested
 * dialect, prefer `connectAsync()`.
 */
import type { Adapter } from './adapter.js';
import { SqliteAdapter } from './sqlite.js';
import { PostgresAdapter } from './postgres.js';
import { MysqlAdapter } from './mysql.js';
import { DuckdbAdapter } from './duckdb.js';
import { MssqlAdapter } from './mssql.js';
import { ClickhouseAdapter } from './clickhouse.js';
import type { MysqlConnectionOptions } from './mysqlPool.js';
import { MYSQL_REFUSAL, type ConnectOptions } from './connectAsync.js';
import { findRegisteredAdapter, isDuckdbOrParquetTarget } from './registry.js';
export { MYSQL_REFUSAL };

export function connect(target: string, options: ConnectOptions = {}): Adapter {
  const replicas = options.replicas?.length ? options.replicas : undefined;
  if (/^postgres(ql)?:\/\//i.test(target)) {
    if (replicas?.some((url) => !/^postgres(ql)?:\/\//i.test(url)))
      throw new Error("A PostgreSQL connection's replicas are postgres://… URLs.");
    const pool =
      replicas || options.network ? { ...options.postgres, ...(replicas ? { replicas } : {}), network: options.network } : options.postgres;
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
    return new MysqlAdapter(target, options.label, options.schemas ?? [], mysqlOptions);
  }
  const registered = findRegisteredAdapter(target);
  if (registered) {
    if (replicas) throw new Error('Read replicas are only supported for PostgreSQL and MySQL/MariaDB connections.');
    const adapter = registered.connect(target, options);
    if (adapter instanceof Promise) {
      throw new Error(`Adapter "${registered.id}" initializes asynchronously; use connectAsync() instead of connect().`);
    }
    return adapter;
  }
  if (isDuckdbOrParquetTarget(target)) {
    if (replicas) throw new Error('Read replicas are only supported for PostgreSQL and MySQL/MariaDB connections.');
    return new DuckdbAdapter(target, {
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.schemas !== undefined ? { schemas: options.schemas } : {}),
      ...(options.pool?.readers !== undefined ? { readers: options.pool.readers } : {}),
      ...(options.writable ? { writable: true } : {}),
    });
  }
  if (/^(?:mssql|sqlserver):\/\//i.test(target)) {
    if (replicas) throw new Error('Read replicas are only supported for PostgreSQL and MySQL/MariaDB connections.');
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
    return new ClickhouseAdapter(target, {
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.schemas !== undefined ? { schemas: options.schemas } : {}),
      ...(options.pool?.readers !== undefined ? { readers: options.pool.readers } : {}),
      ...(options.pool?.queryTimeoutMs !== undefined ? { queryTimeoutMs: options.pool.queryTimeoutMs } : {}),
    });
  }
  /* Said before the file is opened: a SQLite file is read where it lies,
     and a copy of it elsewhere would be another database, not a replica. */
  if (replicas && (/^sqlite:/i.test(target) || !target.includes('://')))
    throw new Error('SQLite has no replicas: a file is read where it is. Remove "replicas".');
  if (/^sqlite:/i.test(target)) {
    const file = target.replace(/^sqlite:(\/\/)?/i, '');
    return new SqliteAdapter(file, options.label ?? file);
  }
  // A bare path is a SQLite file. This is the common case for the demo and
  // for anyone poking at an app's local database, so it needs no scheme.
  if (!target.includes('://')) {
    return new SqliteAdapter(target, options.label ?? target);
  }
  /* The scheme, not the target.
  
     `target` here is the *resolved* connection string — the password has
     already been expanded into it — and this message was stored on the
     connection entry and served to the browser from then on. The scheme is
     the whole of the useful content anyway: what is wrong is the protocol,
     and repeating the credentials does not help anyone fix it. */
  const scheme = target.match(/^([a-z][\w+.-]*):\/\//i)?.[1];
  throw new Error(
    `Don't know how to open ${scheme ? `a "${scheme}://" connection` : 'that connection'}. ` +
      'Supported: a SQLite file path, sqlite:<path>, postgres://…, mysql://…, mariadb://…, mssql://…, clickhouse://…, duckdb:<path>, or .parquet.',
  );
}
