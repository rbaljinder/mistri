/**
 * Dialect-dispatching async connector: loads only the adapter required by the
 * target URL (`postgres.js` or `sqlite.js`) so PostgreSQL cold starts do not
 * parse SQLite dialect code and vice versa.
 */
import type { Adapter } from './adapter.js';
import type { PgConnectionOptions } from './postgresPool.js';
import type { NetworkPolicy } from './net/networkPolicy.js';

export interface ConnectOptions {
  /** Restrict Postgres introspection to these schemas. */
  schemas?: string[];
  /** Display name; defaults to something derived and password-free. */
  label?: string;
  /** A PostgreSQL connection's pool, as its config entry sizes it. */
  postgres?: PgConnectionOptions;
  /** Read replicas of a PostgreSQL database, already resolved. */
  replicas?: readonly string[];
  /** Set when an untrusted client typed the address: dialled through this policy. */
  network?: NetworkPolicy;
}

/** What a mysql:// or mariadb:// address, or a config that names one, is told. */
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
  if (/^(mysql|mariadb):\/\//i.test(target)) throw new Error(MYSQL_REFUSAL);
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
      'Supported: a SQLite file path, sqlite:<path>, or postgres://…',
  );
}
