/**
 * Unified store metadata table (`__mistri_store_meta` on SQLite, `mistri.store_meta`
 * on PostgreSQL): one table per database holding every runtime store's layout
 * version and optional binding JSON, instead of one single-row `*_meta` / `*_binding`
 * table per store.
 *
 * Immutability is enforced per row via `immutable`: rows with `immutable = true`
 * (suite bindings, immutable store bindings) are protected by BEFORE UPDATE / DELETE
 * triggers on both engines, while versioned stores (`immutable = false`) can be
 * upgraded cleanly by `mistri migrate stores up`.
 */
import type { DatabaseSync } from 'node:sqlite';
import { Refusal } from './adapter.js';
import type { PgQuery } from './postgresPool.js';
import { attestOnce } from './postgresTransactionHandle.js';
import { RUNTIME_SCHEMA, runtimeName, runtimeTable } from '../shared/runtimeTables.js';

export const STORE_META_TABLE = '__mistri_store_meta';
export const POSTGRES_STORE_META_TABLE = runtimeTable('postgres', runtimeName('postgres', STORE_META_TABLE));
export const STORE_META_PREFIX = '__mistri_store_meta';
const STORE_META_IMMUTABLE_FN = 'store_meta_immutable';

export interface StoreMetaRow {
  readonly storeId: string;
  readonly version: number;
  readonly bindingJson: string | null;
  readonly immutable: boolean;
}

interface EnsureStoreMetaOptions {
  readonly bindingJson?: string | null;
  readonly immutable?: boolean;
}

/* ---------- SQLite ---------- */

const SQLITE_TABLE_DDL = `CREATE TABLE "${STORE_META_TABLE}" (
  store_id TEXT COLLATE BINARY PRIMARY KEY NOT NULL CHECK (typeof(store_id) = 'text' AND instr(store_id, char(0)) = 0 AND length(CAST(store_id AS BLOB)) BETWEEN 1 AND 256),
  version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version >= 1),
  binding_json TEXT CHECK (binding_json IS NULL OR json_valid(binding_json)),
  immutable INTEGER NOT NULL DEFAULT 0 CHECK (immutable IN (0, 1))
)`;

const SQLITE_NO_UPDATE_NAME = `${STORE_META_TABLE}_no_update`;
const SQLITE_NO_DELETE_NAME = `${STORE_META_TABLE}_no_delete`;
const SQLITE_NO_UPDATE_DDL = `CREATE TRIGGER "${SQLITE_NO_UPDATE_NAME}" BEFORE UPDATE ON "${STORE_META_TABLE}" WHEN OLD.immutable = 1 BEGIN SELECT RAISE(ABORT, 'Store metadata is immutable.'); END`;
const SQLITE_NO_DELETE_DDL = `CREATE TRIGGER "${SQLITE_NO_DELETE_NAME}" BEFORE DELETE ON "${STORE_META_TABLE}" WHEN OLD.immutable = 1 BEGIN SELECT RAISE(ABORT, 'Store metadata is immutable.'); END`;

/** Exact `main.sqlite_schema` entries for `__mistri_store_meta`, for full-file layout checks (e.g. sqliteAuthStoreLayout). */
export const SQLITE_STORE_META_CATALOG_ENTRIES: readonly Readonly<{
  type: 'table' | 'index' | 'trigger';
  name: string;
  tbl_name: string;
  sql: string | null;
}>[] = Object.freeze([
  { type: 'index', name: `sqlite_autoindex_${STORE_META_TABLE}_1`, tbl_name: STORE_META_TABLE, sql: null },
  { type: 'table', name: STORE_META_TABLE, tbl_name: STORE_META_TABLE, sql: SQLITE_TABLE_DDL },
  { type: 'trigger', name: SQLITE_NO_DELETE_NAME, tbl_name: STORE_META_TABLE, sql: SQLITE_NO_DELETE_DDL },
  { type: 'trigger', name: SQLITE_NO_UPDATE_NAME, tbl_name: STORE_META_TABLE, sql: SQLITE_NO_UPDATE_DDL },
]);

interface SqliteCatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

const sqliteUnderPrefix = `substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE`;
const sqlitePrefixArgs = [STORE_META_PREFIX.length, STORE_META_PREFIX, STORE_META_PREFIX.length, STORE_META_PREFIX] as const;

const sqliteCatalog = (db: DatabaseSync): SqliteCatalogEntry[] =>
  db
    .prepare(
      `SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE ${sqliteUnderPrefix} ORDER BY type COLLATE BINARY, name COLLATE BINARY`,
    )
    .all(...sqlitePrefixArgs) as unknown as SqliteCatalogEntry[];

/** Whether `main."__mistri_store_meta"` and its immutability triggers match this build's exact DDL, with no temp shadow. */
export function sqliteStoreMetaTableReady(db: DatabaseSync): boolean {
  try {
    if (db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE ${sqliteUnderPrefix} LIMIT 1`).get(...sqlitePrefixArgs)) return false;
    const entries = sqliteCatalog(db);
    if (entries.length !== SQLITE_STORE_META_CATALOG_ENTRIES.length) return false;
    return entries.every((entry, index) => {
      const want = SQLITE_STORE_META_CATALOG_ENTRIES[index];
      return entry.type === want.type && entry.name === want.name && entry.tbl_name === want.tbl_name && entry.sql === want.sql;
    });
  } catch {
    return false;
  }
}

/** Read one store's row from `main."__mistri_store_meta"`, or null when absent or unreadable. */
export function sqliteStoreMetaRow(db: DatabaseSync, storeId: string): StoreMetaRow | null {
  try {
    const row = db
      .prepare(
        `SELECT store_id, version, binding_json, immutable,
          (binding_json IS NULL OR (typeof(binding_json) = 'text' AND instr(binding_json, char(0)) = 0)) AS intact_binding
         FROM main."${STORE_META_TABLE}" WHERE store_id = ?`,
      )
      .get(storeId) as
      | { store_id?: unknown; version?: unknown; binding_json?: unknown; immutable?: unknown; intact_binding?: unknown }
      | undefined;
    if (!row || typeof row.store_id !== 'string' || typeof row.version !== 'number' || !Number.isInteger(row.version)) return null;
    if (row.intact_binding !== 1) return null;
    if (row.binding_json !== null && typeof row.binding_json !== 'string') return null;
    if (row.immutable !== 0 && row.immutable !== 1) return null;
    return {
      storeId: row.store_id,
      version: row.version,
      bindingJson: row.binding_json,
      immutable: row.immutable === 1,
    };
  } catch {
    return null;
  }
}

/** Attest that `__mistri_store_meta` has the exact expected layout and holds `storeId` at `expectedVersion`. */
export function sqliteStoreMetaReady(db: DatabaseSync, storeId: string, expectedVersion: number): StoreMetaRow | null {
  if (!sqliteStoreMetaTableReady(db)) return null;
  const row = sqliteStoreMetaRow(db, storeId);
  if (!row || row.version !== expectedVersion) return null;
  return row;
}

/** Best-effort version read for `layoutRefusal(...)` diagnostics. */
export function sqliteStoreMetaVersion(db: DatabaseSync, storeId: string): number | null {
  return sqliteStoreMetaRow(db, storeId)?.version ?? null;
}

/**
 * Ensure `main."__mistri_store_meta"` exists and has a row for `storeId`.
 * Runs inside the caller's `BEGIN IMMEDIATE` transaction. Creates the table and
 * triggers if absent; inserts the row if absent; refuses a foreign table layout.
 */
export function ensureSqliteStoreMeta(
  db: DatabaseSync,
  storeId: string,
  version: number,
  options: EnsureStoreMetaOptions = {},
): { created: boolean; row: StoreMetaRow } {
  const existing = sqliteCatalog(db);
  if (existing.length === 0) {
    db.exec(SQLITE_TABLE_DDL.replace('CREATE TABLE ', 'CREATE TABLE main.'));
    db.exec(SQLITE_NO_UPDATE_DDL.replace('CREATE TRIGGER ', 'CREATE TRIGGER main.'));
    db.exec(SQLITE_NO_DELETE_DDL.replace('CREATE TRIGGER ', 'CREATE TRIGGER main.'));
  }
  if (!sqliteStoreMetaTableReady(db)) {
    throw new Refusal('The store metadata table is not the layout this version expects.');
  }
  const current = sqliteStoreMetaRow(db, storeId);
  if (current) return { created: false, row: current };
  const bindingJson = options.bindingJson ?? null;
  const immutable = options.immutable ? 1 : 0;
  db.prepare(`INSERT INTO main."${STORE_META_TABLE}" (store_id, version, binding_json, immutable) VALUES (?, ?, ?, ?)`).run(
    storeId,
    version,
    bindingJson,
    immutable,
  );
  return {
    created: true,
    row: { storeId, version, bindingJson, immutable: immutable === 1 },
  };
}

/* ---------- PostgreSQL ---------- */

const PG_TABLE = runtimeTable('postgres', STORE_META_TABLE);
const PG_RELNAME = runtimeName('postgres', STORE_META_TABLE);
const PG_FN = `${RUNTIME_SCHEMA}.${STORE_META_IMMUTABLE_FN}`;
const PG_TRIGGER = 'store_meta_immutable';

const PG_TABLE_DDL = `CREATE TABLE ${PG_TABLE} (
  store_id text COLLATE "C" PRIMARY KEY CHECK (octet_length(store_id) >= 1 AND octet_length(store_id) <= 256),
  version integer NOT NULL CHECK (version >= 1),
  binding_json text,
  immutable boolean NOT NULL DEFAULT false
)`;

const PG_FN_DDL = `CREATE FUNCTION ${PG_FN}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS 'BEGIN RAISE EXCEPTION ''Store metadata is immutable.''; END'`;
const PG_TRIGGER_DDL = `CREATE TRIGGER ${PG_TRIGGER} BEFORE UPDATE OR DELETE ON ${PG_TABLE} FOR EACH ROW WHEN (OLD.immutable) EXECUTE FUNCTION ${PG_FN}()`;

const PG_EXPECTED_COLUMNS = JSON.stringify([
  'store_id text C t -',
  'version integer - t -',
  'binding_json text default f -',
  'immutable boolean - t false',
]);

const PG_EXPECTED_CONSTRAINTS = JSON.stringify([
  'CHECK (((octet_length(store_id) >= 1) AND (octet_length(store_id) <= 256)))',
  'CHECK ((version >= 1))',
  'PRIMARY KEY (store_id)',
]);

const NOT_READY = Symbol('store_meta_not_ready');
const PG_EXPECTED_TRIGGERS = JSON.stringify([`${PG_TRIGGER}:${STORE_META_IMMUTABLE_FN}`]);

async function checkPostgresStoreMetaTable(client: PgQuery): Promise<void> {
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
              COALESCE((SELECT json_agg(t.tgname || ':' || p.proname ORDER BY t.tgname COLLATE "C")
                FROM pg_trigger t
                JOIN pg_proc p ON p.oid = t.tgfoid
                JOIN pg_namespace pn ON pn.oid = p.pronamespace
                WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND pn.nspname = $1), '[]'::json) AS trigger_defs,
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
    trigger_defs: string[];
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
    rel.triggers !== 1 ||
    rel.rules !== 0 ||
    rel.policies !== 0 ||
    JSON.stringify(rel.columns) !== PG_EXPECTED_COLUMNS ||
    JSON.stringify(rel.constraints) !== PG_EXPECTED_CONSTRAINTS ||
    JSON.stringify(rel.trigger_defs) !== PG_EXPECTED_TRIGGERS
  )
    throw NOT_READY;
}

/** Whether `mistri.store_meta`, its immutability trigger, and its ownership match this build's exact layout. */
export async function postgresStoreMetaTableReady(client: PgQuery): Promise<boolean> {
  try {
    await attestOnce(
      client,
      STORE_META_TABLE,
      () => checkPostgresStoreMetaTable(client),
      async () => true,
    );
    return true;
  } catch {
    return false;
  }
}

async function readPostgresStoreMetaRowDirect(client: PgQuery, storeId: string): Promise<StoreMetaRow | null> {
  const rows = (await client.query(`SELECT store_id, version, binding_json, immutable FROM ${PG_TABLE} WHERE store_id = $1`, [storeId]))
    .rows as Array<{ store_id?: unknown; version?: unknown; binding_json?: unknown; immutable?: unknown }>;
  if (rows.length !== 1) return null;
  const row = rows[0];
  const version = Number(row.version);
  if (typeof row.store_id !== 'string' || !Number.isInteger(version)) return null;
  if (row.binding_json !== null && typeof row.binding_json !== 'string') return null;
  if (typeof row.immutable !== 'boolean') return null;
  return {
    storeId: row.store_id,
    version,
    bindingJson: row.binding_json,
    immutable: row.immutable,
  };
}

/** Read one store's row from `mistri.store_meta`, or null when absent or unreadable. */
export async function postgresStoreMetaRow(client: PgQuery, storeId: string): Promise<StoreMetaRow | null> {
  try {
    const exists = (
      await client.query(
        `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
        [RUNTIME_SCHEMA, PG_RELNAME],
      )
    ).rows.length;
    if (exists === 0) return null;
    return await readPostgresStoreMetaRowDirect(client, storeId);
  } catch {
    return null;
  }
}

/** Attest that `mistri.store_meta` has the exact expected layout and holds `storeId` at `expectedVersion`. */
export async function postgresStoreMetaReady(client: PgQuery, storeId: string, expectedVersion: number): Promise<StoreMetaRow | null> {
  if (!(await postgresStoreMetaTableReady(client))) return null;
  try {
    const row = await readPostgresStoreMetaRowDirect(client, storeId);
    if (!row || row.version !== expectedVersion) return null;
    return row;
  } catch {
    return null;
  }
}

/** Attest `mistri.store_meta` once and read multiple store rows in a single query. */
export async function postgresStoreMetaRowsReady(
  client: PgQuery,
  expected: ReadonlyArray<{ readonly storeId: string; readonly expectedVersion: number }>,
  tableAlreadyVerified = false,
): Promise<Map<string, StoreMetaRow> | null> {
  if (!tableAlreadyVerified && !(await postgresStoreMetaTableReady(client))) return null;
  if (expected.length === 0) return new Map();
  try {
    const ids = expected.map((entry) => entry.storeId);
    const rows = (
      await client.query(`SELECT store_id, version, binding_json, immutable FROM ${PG_TABLE} WHERE store_id = ANY($1::text[])`, [ids])
    ).rows as Array<{ store_id?: unknown; version?: unknown; binding_json?: unknown; immutable?: unknown }>;
    const byId = new Map<string, StoreMetaRow>();
    for (const row of rows) {
      const version = Number(row.version);
      if (typeof row.store_id !== 'string' || !Number.isInteger(version)) return null;
      if (row.binding_json !== null && typeof row.binding_json !== 'string') return null;
      if (typeof row.immutable !== 'boolean') return null;
      byId.set(row.store_id, {
        storeId: row.store_id,
        version,
        bindingJson: row.binding_json,
        immutable: row.immutable,
      });
    }
    for (const entry of expected) {
      const row = byId.get(entry.storeId);
      if (!row || row.version !== entry.expectedVersion) return null;
    }
    return byId;
  } catch {
    return null;
  }
}

/** Best-effort version read for `layoutRefusal(...)` diagnostics. */
export async function postgresStoreMetaVersion(client: PgQuery, storeId: string): Promise<number | null> {
  return (await postgresStoreMetaRow(client, storeId))?.version ?? null;
}

/**
 * Ensure `mistri.store_meta` exists (with its immutability function and trigger) and holds a row for `storeId`.
 * Runs inside the caller's maintenance transaction (after `ensurePostgresRuntimeSchema`).
 */
export async function ensurePostgresStoreMeta(
  client: PgQuery,
  storeId: string,
  version: number,
  options: EnsureStoreMetaOptions = {},
): Promise<{ created: boolean; row: StoreMetaRow }> {
  const present = (
    await client.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND lower(substr(c.relname, 1, $2)) = $3`,
      [RUNTIME_SCHEMA, PG_RELNAME.length, PG_RELNAME],
    )
  ).rows.length;
  if (present === 0) {
    const fnExists = (
      await client.query(`SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`, [
        RUNTIME_SCHEMA,
        STORE_META_IMMUTABLE_FN,
      ])
    ).rows.length;
    if (fnExists === 0) await client.query(PG_FN_DDL);
    await client.query(PG_TABLE_DDL);
    await client.query(PG_TRIGGER_DDL);
  }
  if (!(await postgresStoreMetaTableReady(client))) {
    throw new Refusal('The store metadata table is not the layout this version expects.');
  }
  const current = await postgresStoreMetaRow(client, storeId);
  if (current) return { created: false, row: current };
  const bindingJson = options.bindingJson ?? null;
  const immutable = Boolean(options.immutable);
  await client.query(`INSERT INTO ${PG_TABLE} (store_id, version, binding_json, immutable) VALUES ($1, $2, $3, $4)`, [
    storeId,
    version,
    bindingJson,
    immutable,
  ]);
  return {
    created: true,
    row: { storeId, version, bindingJson, immutable },
  };
}

/* ---------- MigrationDb-compatible helpers ---------- */

interface StoreMetaDb {
  readonly dialect: 'sqlite' | 'postgres';
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  run(sql: string, params?: readonly unknown[]): Promise<void>;
}

/** Whether `store_meta` table exists on this database (MigrationDb-compatible). */
async function storeMetaTableExists(db: StoreMetaDb): Promise<boolean> {
  if (db.dialect === 'sqlite') {
    return (await db.all(`SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = ?`, [STORE_META_TABLE])).length > 0;
  }
  return (
    (
      await db.all(
        `SELECT 1 AS found FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ? AND c.relname = ? AND c.relkind IN ('r', 'p')`,
        [RUNTIME_SCHEMA, PG_RELNAME],
      )
    ).length > 0
  );
}

/** Read one store's row from `store_meta` via `MigrationDb`, or null when absent. */
export async function readStoreMetaRowFromDb(db: StoreMetaDb, storeId: string): Promise<StoreMetaRow | null> {
  if (!(await storeMetaTableExists(db))) return null;
  const table = db.dialect === 'postgres' ? PG_TABLE : `main."${STORE_META_TABLE}"`;
  const rows = await db.all<{ store_id?: unknown; version?: unknown; binding_json?: unknown; immutable?: unknown }>(
    `SELECT store_id, version, binding_json, immutable FROM ${table} WHERE store_id = ?`,
    [storeId],
  );
  if (rows.length !== 1) return null;
  const row = rows[0];
  const version = Number(row.version);
  if (typeof row.store_id !== 'string' || !Number.isInteger(version)) return null;
  if (row.binding_json !== null && typeof row.binding_json !== 'string') return null;
  const immutable = row.immutable === true || row.immutable === 1;
  return { storeId: row.store_id, version, bindingJson: row.binding_json, immutable };
}

/** Read one store's version from `store_meta` via `MigrationDb`, or null when absent. */
export async function readStoreMetaVersionFromDb(db: StoreMetaDb, storeId: string): Promise<number | null> {
  const row = await readStoreMetaRowFromDb(db, storeId);
  return row ? row.version : null;
}

/**
 * Read distinct versions from `store_meta` for a store that stores either a singleton row
 * (`store_id = prefix`, e.g. SQLite) or per-App/namespace rows (`store_id = prefix + ':' + scope`, e.g. PostgreSQL).
 * Returns an empty array when absent.
 */
export async function readStoreMetaVersionsByPrefixFromDb(db: StoreMetaDb, prefix: string): Promise<number[]> {
  if (!(await storeMetaTableExists(db))) return [];
  const table = db.dialect === 'postgres' ? PG_TABLE : `main."${STORE_META_TABLE}"`;
  const scoped = `${prefix}:`;
  const rows = await db.all<{ version?: unknown }>(`SELECT version FROM ${table} WHERE store_id = ? OR substr(store_id, 1, ?) = ?`, [
    prefix,
    scoped.length,
    scoped,
  ]);
  return [...new Set(rows.map((row) => Number(row.version)))];
}

/** Ensure `store_meta` exists and upsert a mutable row (e.g. schema snapshots) via `MigrationDb`. */
export async function upsertStoreMetaInDb(db: StoreMetaDb, storeId: string, version: number, bindingJson: string | null): Promise<void> {
  if (!(await storeMetaTableExists(db))) {
    if (db.dialect === 'sqlite') {
      await db.run(SQLITE_TABLE_DDL.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS main.'));
      const triggers = await db.all<{ name: string }>(`SELECT name FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`, [
        STORE_META_TABLE,
      ]);
      if (!triggers.some((t) => t.name === SQLITE_NO_UPDATE_NAME))
        await db.run(SQLITE_NO_UPDATE_DDL.replace('CREATE TRIGGER ', 'CREATE TRIGGER main.'));
      if (!triggers.some((t) => t.name === SQLITE_NO_DELETE_NAME))
        await db.run(SQLITE_NO_DELETE_DDL.replace('CREATE TRIGGER ', 'CREATE TRIGGER main.'));
    } else {
      const ns = await db.all(`SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ?`, [RUNTIME_SCHEMA]);
      if (!ns.length) {
        await db.run(`CREATE SCHEMA IF NOT EXISTS ${RUNTIME_SCHEMA}`);
        await db.run(`REVOKE ALL ON SCHEMA ${RUNTIME_SCHEMA} FROM PUBLIC`);
      }
      const fn = await db.all(
        `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ? AND p.proname = ?`,
        [RUNTIME_SCHEMA, STORE_META_IMMUTABLE_FN],
      );
      if (!fn.length) await db.run(PG_FN_DDL);
      await db.run(PG_TABLE_DDL);
      await db.run(PG_TRIGGER_DDL);
    }
  }
  const table = db.dialect === 'postgres' ? PG_TABLE : `main."${STORE_META_TABLE}"`;
  await db.run(
    `INSERT INTO ${table} (store_id, version, binding_json, immutable) VALUES (?, ?, ?, ${db.dialect === 'postgres' ? 'false' : '0'})
     ON CONFLICT (store_id) DO UPDATE SET version = excluded.version, binding_json = excluded.binding_json`,
    [storeId, version, bindingJson],
  );
}
