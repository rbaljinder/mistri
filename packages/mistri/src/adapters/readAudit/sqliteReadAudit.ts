/**
 * The read audit on SQLite: the layout, its attestation, the explicit
 * provisioning step, one append and the read `mistri audit reads` makes.
 *
 * Attested the way record history is (SQLite keeps each CREATE statement's
 * text), with one difference: the store owns two triggers, and they must be
 * exactly these. They are what make the log append-only, so a store with one
 * dropped or rewritten is refused, not trusted.
 */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { APP_SETTING_TABLE, ensureSqliteAppSettingTable, sqliteAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { ensureSqliteStoreMeta, sqliteStoreMetaReady, sqliteStoreMetaVersion } from '@mistriwork/engine/adapters/storeMeta.js';
import {
  READ_AUDIT_AT_INDEX,
  READ_AUDIT_LIMITS,
  READ_AUDIT_PREFIX,
  READ_AUDIT_PRUNE_NAMESPACE,
  READ_AUDIT_RECORD_INDEX,
  READ_AUDIT_STORE_ID,
  READ_AUDIT_TABLES,
  READ_AUDIT_VERSION,
  READ_ROUTES,
  ReadAuditUnavailable,
  assertReadAuditQuery,
  assertReadAuditRow,
  readAuditFilters,
  storedReadAudit,
  type ReadAuditQuery,
  type ReadAuditRow,
  type StoredReadAudit,
} from './readAudit.js';

const { row: log } = READ_AUDIT_TABLES;
const bytes = (column: string, limit: number) => `length(CAST(${column} AS BLOB)) <= ${limit}`;
const logDdlFor = (tableName: string, routeList: readonly string[]) => `CREATE TABLE "${tableName}" (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  app TEXT COLLATE BINARY NOT NULL CHECK (${bytes('app', READ_AUDIT_LIMITS.app)}),
  tenant TEXT COLLATE BINARY NOT NULL CHECK (${bytes('tenant', READ_AUDIT_LIMITS.tenant)}),
  actor TEXT COLLATE BINARY NOT NULL CHECK (${bytes('actor', READ_AUDIT_LIMITS.actor)}),
  visit TEXT COLLATE BINARY CHECK (${bytes('visit', READ_AUDIT_LIMITS.visit)}),
  resource TEXT COLLATE BINARY NOT NULL CHECK (${bytes('resource', READ_AUDIT_LIMITS.resource)}),
  route TEXT NOT NULL CHECK (route IN (${routeList.map((route) => `'${route}'`).join(', ')})),
  record_key TEXT COLLATE BINARY CHECK (${bytes('record_key', READ_AUDIT_LIMITS.record)}),
  query_json TEXT CHECK (json_valid(query_json) AND ${bytes('query_json', READ_AUDIT_LIMITS.query)}),
  row_count INTEGER CHECK (row_count >= 0),
  ids_json TEXT CHECK (json_valid(ids_json) AND ${bytes('ids_json', READ_AUDIT_LIMITS.ids)}),
  command TEXT COLLATE BINARY CHECK (${bytes('command', READ_AUDIT_LIMITS.command)}),
  roles_json TEXT CHECK (json_valid(roles_json) AND ${bytes('roles_json', READ_AUDIT_LIMITS.roles)}),
  membership TEXT COLLATE BINARY CHECK (${bytes('membership', READ_AUDIT_LIMITS.membership)}),
  scope TEXT COLLATE BINARY CHECK (${bytes('scope', READ_AUDIT_LIMITS.scope)}),
  CHECK ((record_key IS NULL) <> (query_json IS NULL)),
  CHECK ((command IS NULL) <> (route = 'command'))
)`;
const PREVIOUS_READ_ROUTES: readonly string[] = READ_ROUTES.filter((route) => route !== 'link');
const logDdl = logDdlFor(log, READ_ROUTES);
const previousLogDdl = logDdlFor(log, PREVIOUS_READ_ROUTES);
const definitions = new Map<string, string>([[log, logDdl]]);
const previousDefinitions = new Map<string, string>([[log, previousLogDdl]]);
const INDEXES = new Map<string, string>([
  [READ_AUDIT_RECORD_INDEX, `CREATE INDEX "${READ_AUDIT_RECORD_INDEX}" ON "${log}" (resource, record_key, id)`],
  [READ_AUDIT_AT_INDEX, `CREATE INDEX "${READ_AUDIT_AT_INDEX}" ON "${log}" (at)`],
]);
const APPEND_ONLY = "BEGIN SELECT RAISE(ABORT, 'The read audit is append-only.'); END";
const TRIGGERS = new Map<string, string>([
  [
    `${log}_no_delete`,
    `CREATE TRIGGER "${log}_no_delete" BEFORE DELETE ON "${log}" WHEN NOT EXISTS (SELECT 1 FROM "${APP_SETTING_TABLE}" WHERE namespace = '${READ_AUDIT_PRUNE_NAMESPACE}' AND app = '' AND tenant = '' AND owner = '' AND key = 'open') ${APPEND_ONLY}`,
  ],
  [`${log}_no_update`, `CREATE TRIGGER "${log}_no_update" BEFORE UPDATE ON "${log}" ${APPEND_ONLY}`],
]);

interface CatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}
const UNDER_PREFIX = 'substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE';
const prefixArgs = [READ_AUDIT_PREFIX.length, READ_AUDIT_PREFIX, READ_AUDIT_PREFIX.length, READ_AUDIT_PREFIX] as const;
function catalog(db: DatabaseSync): CatalogEntry[] {
  return db
    .prepare(`SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE ${UNDER_PREFIX}`)
    .all(...prefixArgs) as unknown as CatalogEntry[];
}

function sqliteReadAuditMatches(db: DatabaseSync, expectedTables: ReadonlyMap<string, string>): boolean {
  if (db.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE ${UNDER_PREFIX} LIMIT 1`).get(...prefixArgs)) return false;
  const entries = catalog(db);
  const tables = entries.filter((entry) => entry.type === 'table');
  const indexes = entries.filter((entry) => entry.type === 'index');
  const triggers = entries.filter((entry) => entry.type === 'trigger');
  if (
    tables.length !== expectedTables.size ||
    tables.some((entry) => expectedTables.get(entry.name) !== entry.sql) ||
    entries.some((entry) => entry.type !== 'table' && entry.type !== 'index' && entry.type !== 'trigger') ||
    indexes.some((entry) => !((entry.sql === null && expectedTables.has(entry.tbl_name)) || INDEXES.get(entry.name) === entry.sql)) ||
    [...INDEXES.keys()].some((name) => !indexes.some((entry) => entry.name === name)) ||
    triggers.length !== TRIGGERS.size ||
    triggers.some((entry) => TRIGGERS.get(entry.name) !== entry.sql)
  )
    return false;
  if (!sqliteAppSettingTableReady(db)) return false;
  const row = sqliteStoreMetaReady(db, READ_AUDIT_STORE_ID, READ_AUDIT_VERSION);
  return row !== null && row.bindingJson === null && !row.immutable;
}

/** Exactly this version's log table, two indexes and two append-only triggers, nothing else under the prefix, and its `store_meta` and `app_setting` tables. */
export function sqliteReadAuditReady(db: DatabaseSync): boolean {
  return sqliteReadAuditMatches(db, definitions);
}

function assertSqliteReadAudit(db: DatabaseSync): void {
  if (!sqliteReadAuditReady(db))
    throw new ReadAuditUnavailable(
      layoutRefusal('The read audit store', sqliteStoreMetaVersion(db, READ_AUDIT_STORE_ID), READ_AUDIT_VERSION),
    );
}

const inMain = (ddl: string) => ddl.replace('CREATE TABLE ', 'CREATE TABLE main.').replace('CREATE INDEX ', 'CREATE INDEX main.');

/**
 * Explicit maintenance. Never run when an App opens: a file without the
 * store gets this version; an exact prior v1 route constraint is upgraded in
 * place preserving all rows; the same layout again changes nothing; anything
 * else under the prefix is refused unchanged.
 */
export function provisionSqliteReadAudit(existingPath: string): { version: typeof READ_AUDIT_VERSION; provisioned: boolean } {
  if (!statSync(existingPath).isFile()) throw new Refusal('Read audit provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      let provisioned = false;
      if (catalog(db).length === 0) {
        ensureSqliteAppSettingTable(db);
        for (const ddl of definitions.values()) db.exec(inMain(ddl));
        for (const ddl of INDEXES.values()) db.exec(inMain(ddl));
        // A trigger lives in its table's schema; SQLite keeps the text as written, so it is written unqualified.
        for (const ddl of TRIGGERS.values()) db.exec(ddl);
        try {
          ensureSqliteStoreMeta(db, READ_AUDIT_STORE_ID, READ_AUDIT_VERSION);
        } catch {
          throw new ReadAuditUnavailable(
            layoutRefusal('The read audit store', sqliteStoreMetaVersion(db, READ_AUDIT_STORE_ID), READ_AUDIT_VERSION),
          );
        }
        provisioned = true;
      } else if (sqliteReadAuditMatches(db, previousDefinitions)) {
        const staged = `${log}_upgrade_v1`;
        const allCols = `id, ${COLUMNS}`;
        db.exec(inMain(logDdlFor(staged, READ_ROUTES)));
        db.exec(`INSERT INTO main."${staged}" (${allCols}) SELECT ${allCols} FROM main."${log}"`);
        for (const name of TRIGGERS.keys()) db.exec(`DROP TRIGGER main."${name}"`);
        db.exec(`DROP TABLE main."${log}"`);
        db.exec(`ALTER TABLE main."${staged}" RENAME TO "${log}"`);
        for (const ddl of INDEXES.values()) db.exec(inMain(ddl));
        for (const ddl of TRIGGERS.values()) db.exec(ddl);
        provisioned = true;
      }
      assertSqliteReadAudit(db);
      db.exec('COMMIT');
      return { version: READ_AUDIT_VERSION, provisioned };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* Preserve the provisioning failure. */
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

/*
 * The schema epoch an append trusts: the main schema's version, everything in
 * temp (a temp trigger can sit on a main table), and the meta row (a data
 * fact). A store's other statements read it as a statement of its own
 * (sqlite.ts, attestedStore); an append is on every audited read, so it rides
 * in the insert's own WHERE instead, and a request pays one statement.
 */
const MAIN_EPOCH = '(SELECT schema_version FROM main.pragma_schema_version)';
const TEMP_EPOCH = `(SELECT coalesce(group_concat(type || ':' || name || ':' || tbl_name || ':' || coalesce(sql, ''), char(10)), '') FROM temp.sqlite_schema)`;
const META_ROW = `(SELECT count(*) FROM main."${READ_AUDIT_TABLES.meta}" WHERE store_id = '${READ_AUDIT_STORE_ID}' AND version = ${READ_AUDIT_VERSION} AND binding_json IS NULL AND immutable = 0)`;
const COLUMNS =
  'at, app, tenant, actor, visit, resource, route, record_key, query_json, row_count, ids_json, command, roles_json, membership, scope';
const attestedEpochs = new WeakMap<DatabaseSync, { main: number; temp: string }>();

const values = (row: ReadAuditRow) =>
  [
    row.at,
    row.app,
    row.tenant,
    row.actor,
    row.visit ?? null,
    row.resource,
    row.route,
    row.record ?? null,
    row.query ?? null,
    row.count ?? null,
    row.ids ?? null,
    row.command ?? null,
    row.roles === undefined ? null : JSON.stringify(row.roles),
    row.membership ?? null,
    row.scope ?? null,
  ] as const;

/**
 * One row, in one statement while the layout this handle attested stands: the
 * insert happens only if the epoch is still the attested one, so a store
 * altered since (a trigger dropped, a temp shadow) inserts nothing, is
 * described again, and refused if it is not this version's.
 */
export function appendSqliteReadAudit(db: DatabaseSync, row: ReadAuditRow): number {
  assertReadAuditRow(row);
  const known = attestedEpochs.get(db);
  if (known) {
    const done = db
      .prepare(`INSERT INTO main."${log}" (${COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ${MAIN_EPOCH} = ? AND ${TEMP_EPOCH} = ? AND ${META_ROW} = 1`)
      .run(...values(row), known.main, known.temp);
    if (Number(done.changes) === 1) return Number(done.lastInsertRowid);
    attestedEpochs.delete(db);
  }
  const epoch = db.prepare(`SELECT ${MAIN_EPOCH} AS main, ${TEMP_EPOCH} AS temp`).get() as { main: number; temp: string };
  assertSqliteReadAudit(db);
  const done = db
    .prepare(`INSERT INTO main."${log}" (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(...values(row));
  attestedEpochs.set(db, { main: Number(epoch.main), temp: String(epoch.temp) });
  return Number(done.lastInsertRowid);
}

/**
 * Rows gathered by a group commit (groupCommit.ts), in one transaction: one
 * commit, so one sync to disk, and all of them kept or none. A batch of one is
 * the one statement it always was.
 */
export function appendSqliteReadAudits(db: DatabaseSync, rows: readonly ReadAuditRow[]): number[] {
  for (const row of rows) assertReadAuditRow(row);
  if (rows.length <= 1) {
    return rows.length ? [appendSqliteReadAudit(db, rows[0]!)] : [];
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const ids = rows.map((row) => appendSqliteReadAudit(db, row));
    db.exec('COMMIT');
    return ids;
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      /* Preserve the append's failure. */
    }
    throw error;
  }
}

/* `attested`: the adapter holds an attestation under the schema epoch it just read (sqlite.ts, storeEpoch). */
export function readSqliteReadAudit(db: DatabaseSync, query: ReadAuditQuery, attested = false): StoredReadAudit[] {
  assertReadAuditQuery(query);
  if (!attested) assertSqliteReadAudit(db);
  const targets = query.targets?.filter((target) => target.records.length > 0);
  if (query.targets !== undefined && !targets?.length) return [];
  const filters = readAuditFilters(query);
  const clauses = filters.map(([column, op]) =>
    op === 'shown'
      ? `(${column} = ? OR EXISTS (SELECT 1 FROM json_each(ids_json) WHERE value = ?))`
      : `${column} ${op} ${column === 'id' ? 'CAST(? AS INTEGER)' : '?'}`,
  );
  const params: (string | number)[] = filters.flatMap(([, op, value]) => (op === 'shown' ? [value, value] : [value]));
  if (targets?.length) {
    const targetClauses: string[] = [];
    for (const target of targets) {
      const recordsJson = JSON.stringify(target.records);
      targetClauses.push(
        '(resource = ? AND (record_key IN (SELECT value FROM json_each(?)) OR (ids_json IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(ids_json) WHERE value IN (SELECT value FROM json_each(?))))))',
      );
      params.push(target.resource, recordsJson, recordsJson);
    }
    clauses.push(`(${targetClauses.join(' OR ')})`);
  }
  const order = query.after !== undefined ? 'ASC' : 'DESC';
  const rows = db
    .prepare(`SELECT id, at, app, tenant, actor, visit, resource, route, record_key, query_json, row_count, ids_json, command, roles_json, membership, scope
    FROM main."${log}" ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    ORDER BY id ${order} LIMIT ?`)
    .all(...params, query.limit) as Array<Record<string, unknown>>;
  return rows.map(storedReadAudit);
}
