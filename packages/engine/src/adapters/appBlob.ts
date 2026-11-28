/**
 * Unified binary blob table (`__mistri_app_blob` on SQLite, `mistri.app_blob`
 * on PostgreSQL): consolidates staged command upload blobs and content-addressed
 * tenant branding logos into one table with expiry indexing and exact layout attestation.
 */
import type { DatabaseSync } from 'node:sqlite';
import { Refusal } from './adapter.js';
import type { PgQuery } from './postgresPool.js';
import { attestOnce } from './postgresTransactionHandle.js';
import { RUNTIME_SCHEMA, runtimeName, runtimeTable } from '../shared/runtimeTables.js';

export const APP_BLOB_TABLE = '__mistri_app_blob';
const APP_BLOB_PREFIX = '__mistri_app_blob';
const APP_BLOB_EXPIRES_INDEX = `${APP_BLOB_PREFIX}_expires`;

/* ---------- SQLite ---------- */

const SQLITE_TABLE_DDL = `CREATE TABLE "${APP_BLOB_TABLE}" (
  kind TEXT COLLATE BINARY NOT NULL CHECK (typeof(kind) = 'text' AND length(CAST(kind AS BLOB)) BETWEEN 1 AND 64),
  app TEXT COLLATE BINARY NOT NULL DEFAULT '' CHECK (typeof(app) = 'text' AND length(CAST(app AS BLOB)) <= 256),
  tenant TEXT COLLATE BINARY NOT NULL DEFAULT '' CHECK (typeof(tenant) = 'text' AND length(CAST(tenant AS BLOB)) <= 256),
  id TEXT COLLATE BINARY NOT NULL CHECK (typeof(id) = 'text' AND length(CAST(id AS BLOB)) BETWEEN 1 AND 256),
  content_type TEXT NOT NULL,
  bytes BLOB NOT NULL,
  meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json)),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  PRIMARY KEY (kind, app, tenant, id)
)`;

const SQLITE_EXPIRES_INDEX_DDL = `CREATE INDEX "${APP_BLOB_EXPIRES_INDEX}" ON "${APP_BLOB_TABLE}" (kind, expires_at)`;

interface SqliteCatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

const sqliteUnderPrefix = `substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE`;
const sqlitePrefixArgs = [APP_BLOB_PREFIX.length, APP_BLOB_PREFIX, APP_BLOB_PREFIX.length, APP_BLOB_PREFIX] as const;

const sqliteCatalog = (db: DatabaseSync): SqliteCatalogEntry[] =>
  db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE ${sqliteUnderPrefix} ORDER BY type COLLATE BINARY, name COLLATE BINARY`,
    )
    .all(...sqlitePrefixArgs) as unknown as SqliteCatalogEntry[];

/** Whether `main."__mistri_app_blob"` and its expiry index match this build's exact DDL, with no temp shadow. */
export function sqliteAppBlobTableReady(db: DatabaseSync): boolean {
  try {
    if (db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE ${sqliteUnderPrefix} LIMIT 1`).get(...sqlitePrefixArgs)) return false;
    const entries = sqliteCatalog(db);
    const tables = entries.filter((entry) => entry.type === 'table');
    const indexes = entries.filter((entry) => entry.type === 'index');
    return (
      tables.length === 1 &&
      tables[0].name === APP_BLOB_TABLE &&
      tables[0].sql === SQLITE_TABLE_DDL &&
      entries.every((entry) => entry.type === 'table' || entry.type === 'index') &&
      indexes.some((entry) => entry.name === APP_BLOB_EXPIRES_INDEX && entry.sql === SQLITE_EXPIRES_INDEX_DDL) &&
      indexes.every(
        (entry) =>
          (entry.sql === null && entry.tbl_name === APP_BLOB_TABLE) ||
          (entry.name === APP_BLOB_EXPIRES_INDEX && entry.sql === SQLITE_EXPIRES_INDEX_DDL),
      )
    );
  } catch {
    return false;
  }
}

/** Ensure `main."__mistri_app_blob"` exists inside the caller's transaction. Returns whether this call created it. */
export function ensureSqliteAppBlobTable(db: DatabaseSync): boolean {
  const existing = sqliteCatalog(db);
  let created = false;
  if (existing.length === 0) {
    db.exec(SQLITE_TABLE_DDL.replace('CREATE TABLE ', 'CREATE TABLE main.'));
    db.exec(SQLITE_EXPIRES_INDEX_DDL.replace('CREATE INDEX ', 'CREATE INDEX main.'));
    created = true;
  }
  if (!sqliteAppBlobTableReady(db)) {
    throw new Refusal('The app blob table is not the layout this version expects.');
  }
  return created;
}

/* ---------- PostgreSQL ---------- */

const PG_TABLE = runtimeTable('postgres', APP_BLOB_TABLE);
const PG_RELNAME = runtimeName('postgres', APP_BLOB_TABLE);
const PG_EXPIRES_INDEX = runtimeName('postgres', APP_BLOB_EXPIRES_INDEX);

const PG_TABLE_DDL = `CREATE TABLE ${PG_TABLE} (
  kind text COLLATE "C" NOT NULL CHECK (octet_length(kind) >= 1 AND octet_length(kind) <= 64),
  app text COLLATE "C" NOT NULL DEFAULT '' CHECK (octet_length(app) <= 256),
  tenant text COLLATE "C" NOT NULL DEFAULT '' CHECK (octet_length(tenant) <= 256),
  id text COLLATE "C" NOT NULL CHECK (octet_length(id) >= 1 AND octet_length(id) <= 256),
  content_type text NOT NULL,
  bytes bytea NOT NULL,
  meta_json text CHECK (meta_json IS NULL OR meta_json::json IS NOT NULL),
  created_at text NOT NULL,
  expires_at text,
  PRIMARY KEY (kind, app, tenant, id)
)`;

const PG_EXPIRES_INDEX_DDL = `CREATE INDEX "${PG_EXPIRES_INDEX}" ON ${PG_TABLE} (kind, expires_at)`;

const PG_EXPECTED_COLUMNS = JSON.stringify([
  'kind text C t -',
  "app text C t ''::text",
  "tenant text C t ''::text",
  'id text C t -',
  'content_type text default t -',
  'bytes bytea - t -',
  'meta_json text default f -',
  'created_at text default t -',
  'expires_at text default f -',
]);

const PG_EXPECTED_CONSTRAINTS = JSON.stringify([
  'CHECK (((meta_json IS NULL) OR ((meta_json)::json IS NOT NULL)))',
  'CHECK (((octet_length(id) >= 1) AND (octet_length(id) <= 256)))',
  'CHECK (((octet_length(kind) >= 1) AND (octet_length(kind) <= 64)))',
  'CHECK ((octet_length(app) <= 256))',
  'CHECK ((octet_length(tenant) <= 256))',
  'PRIMARY KEY (kind, app, tenant, id)',
]);

const NOT_READY = Symbol('app_blob_not_ready');
const PG_EXPECTED_INDEXES = JSON.stringify([
  `CREATE INDEX ${PG_EXPIRES_INDEX} ON ${RUNTIME_SCHEMA}.${PG_RELNAME} USING btree (kind, expires_at)`,
  `CREATE UNIQUE INDEX ${PG_RELNAME}_pkey ON ${RUNTIME_SCHEMA}.${PG_RELNAME} USING btree (kind, app, tenant, id)`,
]);

async function checkPostgresAppBlobTable(client: PgQuery): Promise<void> {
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
              COALESCE((SELECT json_agg(pg_get_indexdef(i.indexrelid) ORDER BY pg_get_indexdef(i.indexrelid) COLLATE "C")
                FROM pg_index i WHERE i.indrelid = c.oid), '[]'::json) AS indexes,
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
    indexes: string[];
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
    rel.triggers !== 0 ||
    rel.rules !== 0 ||
    rel.policies !== 0 ||
    JSON.stringify(rel.columns) !== PG_EXPECTED_COLUMNS ||
    JSON.stringify(rel.constraints) !== PG_EXPECTED_CONSTRAINTS ||
    JSON.stringify(rel.indexes) !== PG_EXPECTED_INDEXES
  )
    throw NOT_READY;
}

/** Whether `mistri.app_blob`, its expiry index, and its ownership match this build's exact layout. */
export async function postgresAppBlobTableReady(client: PgQuery): Promise<boolean> {
  try {
    await attestOnce(
      client,
      APP_BLOB_TABLE,
      () => checkPostgresAppBlobTable(client),
      async () => true,
    );
    return true;
  } catch {
    return false;
  }
}

/** Ensure `mistri.app_blob` exists inside the caller's maintenance transaction. Returns whether this call created it. */
export async function ensurePostgresAppBlobTable(client: PgQuery): Promise<boolean> {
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
    await client.query(PG_EXPIRES_INDEX_DDL);
    created = true;
  }
  if (!(await postgresAppBlobTableReady(client))) {
    throw new Refusal('The app blob table is not the layout this version expects.');
  }
  return created;
}
