/**
 * MySQL 8 / MariaDB identifiers, connection URL parsing, and JSON-safe value normalization.
 *
 * BigInt values outside JavaScript's safe integer range arrive as strings because
 * `mysqlPool.ts` configures `mysql2` with `{ supportBigNumbers: true, bigNumberStrings: true }`,
 * and `mysqlValueSafe` preserves them as strings without ever passing through `Number()`.
 */
import { MYSQL_STYLE } from '../shared/filter.js';
import { isRuntimeTable } from '../shared/runtimeTables.js';

const MYSQL_SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys', 'mistri']);

/** Whether a schema name is a built-in MySQL/MariaDB or Mistri runtime schema. */
export function isMysqlSystemSchema(schema: string): boolean {
  return MYSQL_SYSTEM_SCHEMAS.has(schema.toLowerCase());
}

/** Whether a table id (`schema.table` or `table`) names a reserved runtime or system table. */
export function isMysqlRuntimeRelation(id: string): boolean {
  const dot = id.indexOf('.');
  if (dot > 0) {
    const schema = id.slice(0, dot);
    const name = id.slice(dot + 1);
    return (
      isRuntimeTable(name) ||
      schema.toLowerCase() === 'mistri' ||
      schema.toLowerCase() === 'mysql' ||
      schema.toLowerCase() === 'performance_schema'
    );
  }
  return isRuntimeTable(id);
}

/** `` `schema`.`table` ``, both halves backtick-quoted. */
export function qualifiedMysql(at: { schema: string; name: string }): string {
  return `${MYSQL_STYLE.quote(at.schema)}.${MYSQL_STYLE.quote(at.name)}`;
}

/** Keep the password out of the label, logs, and UI. */
export function redactMysqlUrl(connectionString: string): string {
  try {
    const normalized = connectionString.replace(/^mariadb:\/\//i, 'mysql://');
    const url = new URL(normalized);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return 'mysql';
  }
}

interface ParsedMysqlUrl {
  readonly host: string;
  readonly port: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
  readonly ssl?: Record<string, unknown>;
}

/**
 * Parse a `mysql://` or `mariadb://` URL into `mysql2` connection options.
 * Never enables `multipleStatements` — the pool enforces `multipleStatements: false`
 * unconditionally on top of these parsed options.
 */
export function parseMysqlUrlOptions(connectionString: string): ParsedMysqlUrl {
  const normalized = connectionString.replace(/^mariadb:\/\//i, 'mysql://');
  const url = new URL(normalized);
  const database = url.pathname.replace(/^\/+/, '') || undefined;
  const sslParam = (url.searchParams.get('ssl-mode') ?? url.searchParams.get('sslmode') ?? url.searchParams.get('ssl') ?? '').toLowerCase();
  let ssl: Record<string, unknown> | undefined;
  if (
    sslParam === 'true' ||
    sslParam === '1' ||
    sslParam === 'required' ||
    sslParam === 'verify_ca' ||
    sslParam === 'verify_identity' ||
    sslParam === 'verify-full'
  ) {
    ssl = { rejectUnauthorized: sslParam !== 'required' && sslParam !== 'true' && sslParam !== '1' ? true : true };
  } else if (sslParam === 'no-verify' || sslParam === 'prefer') {
    ssl = { rejectUnauthorized: false };
  }
  return {
    host: url.hostname || 'localhost',
    port: url.port ? Number(url.port) : 3306,
    ...(url.username ? { user: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(database ? { database: decodeURIComponent(database) } : {}),
    ...(ssl ? { ssl } : {}),
  };
}

/** One value, normalized for JSON transport without rounding 64-bit integers. */
export function mysqlValueSafe(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return `<${v.byteLength} bytes>`;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  return v;
}

/** Normalize one row for JSON transport, keeping binary placeholders as `<N bytes>`. */
export function mysqlRowSafe(row: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const k in row) {
    const v = row[k];
    const safe = mysqlValueSafe(v);
    if (safe !== v) {
      out ??= { ...row };
      out[k] = safe;
    }
  }
  return out ?? row;
}

/** Normalize one row while preserving binary bytes (`QueryRequest.binary`). */
export function mysqlWithBytes(row: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const k in row) {
    const v = row[k];
    if (v instanceof Uint8Array) continue;
    const safe = mysqlValueSafe(v);
    if (safe !== v) {
      out ??= { ...row };
      out[k] = safe;
    }
  }
  return out ?? row;
}
