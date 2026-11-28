/**
 * Unified scoped key-value / settings table (`__mistri_app_setting` on SQLite,
 * `mistri.app_setting` on PostgreSQL): consolidates small configuration, switch,
 * preference, sequence, opt-out, automation, cursor, and validation-cache rows
 * into one indexed table with exact layout attestation.
 */
import type { DatabaseSync } from 'node:sqlite';
import { Refusal } from './adapter.js';
import type { PgQuery } from './postgresPool.js';
import { attestOnce } from './postgresTransactionHandle.js';
import { RUNTIME_SCHEMA, runtimeName, runtimeTable } from '../shared/runtimeTables.js';

export const APP_SETTING_TABLE = '__mistri_app_setting';
export const APP_SETTING_PREFIX = '__mistri_app_setting';

/* ---------- SQLite ---------- */

const SQLITE_TABLE_DDL = `CREATE TABLE "${APP_SETTING_TABLE}" (
  namespace TEXT COLLATE BINARY NOT NULL CHECK (typeof(namespace) = 'text' AND length(CAST(namespace AS BLOB)) BETWEEN 1 AND 64),
  app TEXT COLLATE BINARY NOT NULL DEFAULT '' CHECK (typeof(app) = 'text' AND length(CAST(app AS BLOB)) <= 256),
  tenant TEXT COLLATE BINARY NOT NULL DEFAULT '' CHECK (typeof(tenant) = 'text' AND length(CAST(tenant AS BLOB)) <= 256),
  owner TEXT COLLATE BINARY NOT NULL DEFAULT '' CHECK (typeof(owner) = 'text' AND length(CAST(owner AS BLOB)) <= 1024),
  key TEXT COLLATE BINARY NOT NULL CHECK (typeof(key) = 'text' AND length(CAST(key AS BLOB)) BETWEEN 1 AND 512),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, app, tenant, owner, key)
)`;

interface SqliteCatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

const sqliteUnderPrefix = `substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE`;
const sqlitePrefixArgs = [APP_SETTING_PREFIX.length, APP_SETTING_PREFIX, APP_SETTING_PREFIX.length, APP_SETTING_PREFIX] as const;

const sqliteCatalog = (db: DatabaseSync): SqliteCatalogEntry[] =>
  db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE ${sqliteUnderPrefix} ORDER BY type COLLATE BINARY, name COLLATE BINARY`,
    )
    .all(...sqlitePrefixArgs) as unknown as SqliteCatalogEntry[];

/** Whether `main."__mistri_app_setting"` matches this build's exact DDL, with no temp shadow. */
export function sqliteAppSettingTableReady(db: DatabaseSync): boolean {
  try {
    if (db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE ${sqliteUnderPrefix} LIMIT 1`).get(...sqlitePrefixArgs)) return false;
    const entries = sqliteCatalog(db);
    const tables = entries.filter((entry) => entry.type === 'table');
    return (
      tables.length === 1 &&
      tables[0].name === APP_SETTING_TABLE &&
      tables[0].sql === SQLITE_TABLE_DDL &&
      entries.every(
        (entry) => entry.type === 'table' || (entry.type === 'index' && entry.sql === null && entry.tbl_name === APP_SETTING_TABLE),
      )
    );
  } catch {
    return false;
  }
}

/** Ensure `main."__mistri_app_setting"` exists inside the caller's transaction. Returns whether this call created it. */
export function ensureSqliteAppSettingTable(db: DatabaseSync): boolean {
  const existing = sqliteCatalog(db);
  let created = false;
  if (existing.length === 0) {
    db.exec(SQLITE_TABLE_DDL.replace('CREATE TABLE ', 'CREATE TABLE main.'));
    created = true;
  }
  if (!sqliteAppSettingTableReady(db)) {
    throw new Refusal('The app settings table is not the layout this version expects.');
  }
  return created;
}

/* ---------- PostgreSQL ---------- */

const PG_TABLE = runtimeTable('postgres', APP_SETTING_TABLE);
const PG_RELNAME = runtimeName('postgres', APP_SETTING_TABLE);

const PG_TABLE_DDL = `CREATE TABLE ${PG_TABLE} (
  namespace text COLLATE "C" NOT NULL CHECK (octet_length(namespace) >= 1 AND octet_length(namespace) <= 64),
  app text COLLATE "C" NOT NULL DEFAULT '' CHECK (octet_length(app) <= 256),
  tenant text COLLATE "C" NOT NULL DEFAULT '' CHECK (octet_length(tenant) <= 256),
  owner text COLLATE "C" NOT NULL DEFAULT '' CHECK (octet_length(owner) <= 1024),
  key text COLLATE "C" NOT NULL CHECK (octet_length(key) >= 1 AND octet_length(key) <= 512),
  value_json text NOT NULL CHECK (value_json::json IS NOT NULL),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 0),
  updated_at text NOT NULL,
  PRIMARY KEY (namespace, app, tenant, owner, key)
)`;

const PG_EXPECTED_COLUMNS = JSON.stringify([
  'namespace text C t -',
  "app text C t ''::text",
  "tenant text C t ''::text",
  "owner text C t ''::text",
  'key text C t -',
  'value_json text default t -',
  'revision bigint - t 1',
  'updated_at text default t -',
]);

const PG_EXPECTED_CONSTRAINTS = JSON.stringify([
  'CHECK (((octet_length(key) >= 1) AND (octet_length(key) <= 512)))',
  'CHECK (((octet_length(namespace) >= 1) AND (octet_length(namespace) <= 64)))',
  'CHECK (((value_json)::json IS NOT NULL))',
  'CHECK ((octet_length(app) <= 256))',
  'CHECK ((octet_length(owner) <= 1024))',
  'CHECK ((octet_length(tenant) <= 256))',
  'CHECK ((revision >= 0))',
  'PRIMARY KEY (namespace, app, tenant, owner, key)',
]);

const NOT_READY = Symbol('app_setting_not_ready');

async function checkPostgresAppSettingTable(client: PgQuery): Promise<void> {
  const rels = (
    await client.query(
      `SELECT c.relname AS name, c.relkind::text AS kind, c.relrowsecurity AS rls,
              COALESCE((SELECT json_agg(
                  a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' ||
                  COALESCE((SELECT l.collname FROM pg_collation l WHERE l.oid = a.attcollation), '-') || ' ' ||
                  CASE WHEN a.attnotnull THEN 't' ELSE 'f' END || ' ' ||
                  COALESCE(pg_get_expr(d.adbin, d.adrelid), '-')
                  ORDER BY a.attnum)
                FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]'::json) AS columns,
              COALESCE((SELECT json_agg(x.def ORDER BY x.def COLLATE "C") FROM (SELECT pg_get_constraintdef(co.oid) AS def
                FROM pg_constraint co WHERE co.conrelid = c.oid AND co.contype <> 'n') x), '[]'::json) AS constraints,
              (SELECT count(*) FROM pg_index i WHERE i.indrelid = c.oid)::int AS indexes,
              (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal)::int AS triggers,
              (SELECT count(*) FROM pg_rewrite r WHERE r.ev_class = c.oid)::int AS rules,
              (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND lower(substr(c.relname, 1, $2)) = $3 AND c.relkind <> 'i'`,
      [RUNTIME_SCHEMA, PG_RELNAME.length, PG_RELNAME],
    )
  ).rows as Array<{
    name: string;
    kind: string;
    rls: boolean;
    columns: string[];
    constraints: string[];
    indexes: number;
    triggers: number;
    rules: number;
    policies: number;
  }>;
  if (rels.length !== 1) throw NOT_READY;
  const rel = rels[0];
  if (
    rel.name !== PG_RELNAME ||
    rel.kind !== 'r' ||
    rel.rls !== false ||
    rel.indexes !== 1 ||
    rel.triggers !== 0 ||
    rel.rules !== 0 ||
    rel.policies !== 0 ||
    JSON.stringify(rel.columns) !== PG_EXPECTED_COLUMNS ||
    JSON.stringify(rel.constraints) !== PG_EXPECTED_CONSTRAINTS
  )
    throw NOT_READY;
}

/** Whether `mistri.app_setting` and its ownership match this build's exact layout. */
export async function postgresAppSettingTableReady(client: PgQuery): Promise<boolean> {
  try {
    await attestOnce(
      client,
      APP_SETTING_TABLE,
      () => checkPostgresAppSettingTable(client),
      async () => true,
    );
    return true;
  } catch {
    return false;
  }
}

/** Ensure `mistri.app_setting` exists inside the caller's maintenance transaction. Returns whether this call created it. */
export async function ensurePostgresAppSettingTable(client: PgQuery): Promise<boolean> {
  const present = (
    await client.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND lower(substr(c.relname, 1, $2)) = $3`,
      [RUNTIME_SCHEMA, PG_RELNAME.length, PG_RELNAME],
    )
  ).rows.length;
  let created = false;
  if (present === 0) {
    await client.query(PG_TABLE_DDL);
    created = true;
  }
  if (!(await postgresAppSettingTableReady(client))) {
    throw new Refusal('The app settings table is not the layout this version expects.');
  }
  return created;
}

export const POSTGRES_APP_SETTING_TABLE = PG_TABLE;

interface AppSettingDb {
  readonly dialect: 'sqlite' | 'postgres';
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  run(sql: string, params?: readonly unknown[]): Promise<void>;
}

/** Ensure `app_setting` exists on this database (MigrationDb-compatible). */
export async function ensureAppSettingInDb(db: AppSettingDb): Promise<void> {
  if (db.dialect === 'sqlite') {
    await db.run(SQLITE_TABLE_DDL.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS main.'));
    return;
  }
  const present = await db.all(
    `SELECT 1 AS found FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ? AND c.relname = ? AND c.relkind IN ('r', 'p')`,
    [RUNTIME_SCHEMA, PG_RELNAME],
  );
  if (!present.length) await db.run(PG_TABLE_DDL);
}
