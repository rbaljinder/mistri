/**
 * Notifications on SQLite: the layout, its attestation, the explicit
 * provisioning step and the statements the runtime runs — an append on the
 * business write's own handle, a person's read, and marking theirs read.
 *
 * Attested as the record history's is: SQLite keeps each CREATE statement's
 * text, so the reserved tables and their one index must read exactly as
 * this version writes them, with no trigger or view under the prefix.
 */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { ensureSqliteAppSettingTable, sqliteAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import {
  ensureSqliteStoreMeta,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import {
  INBOX_INDEX,
  INBOX_LIMITS,
  INBOX_MAIL_INDEX,
  INBOX_PREFIX,
  INBOX_STORE_ID,
  INBOX_TABLES,
  INBOX_VERSION,
  InboxUnavailable,
  assertInboxMark,
  assertInboxQuery,
  assertNoticeRow,
  storedNotice,
  type InboxMark,
  type InboxQuery,
  type NoticeRow,
  type StoredNotice,
} from './inbox.js';
import { inboxMailStore, type InboxMailStore } from './inboxMail.js';

const { notice } = INBOX_TABLES;
const bytes = (column: string, limit: number) => `length(CAST(${column} AS BLOB)) <= ${limit}`;
const definitions = new Map<string, string>([
  [
    notice,
    `CREATE TABLE "${notice}" (
  id INTEGER PRIMARY KEY,
  app TEXT COLLATE BINARY NOT NULL CHECK (${bytes('app', INBOX_LIMITS.app)}),
  recipient TEXT COLLATE BINARY NOT NULL CHECK (${bytes('recipient', INBOX_LIMITS.recipient)}),
  at TEXT NOT NULL,
  resource TEXT COLLATE BINARY NOT NULL CHECK (${bytes('resource', INBOX_LIMITS.resource)}),
  key_json TEXT COLLATE BINARY NOT NULL CHECK (json_valid(key_json) AND ${bytes('key_json', INBOX_LIMITS.key)}),
  title TEXT NOT NULL CHECK (${bytes('title', INBOX_LIMITS.title)}),
  uses_json TEXT NOT NULL CHECK (json_valid(uses_json) AND ${bytes('uses_json', INBOX_LIMITS.uses)}),
  actor TEXT COLLATE BINARY NOT NULL,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  read_at TEXT,
  mail_state TEXT COLLATE BINARY,
  mail_attempts INTEGER,
  mail_due_at TEXT COLLATE BINARY,
  mail_last_error TEXT,
  mail_words TEXT
)`,
  ],
]);
const INDEXES = new Map<string, string>([
  [INBOX_INDEX, `CREATE INDEX "${INBOX_INDEX}" ON "${notice}" (app, recipient, id)`],
  [INBOX_MAIL_INDEX, `CREATE INDEX "${INBOX_MAIL_INDEX}" ON "${notice}" (app, mail_due_at, id) WHERE mail_state = 'queued'`],
]);

interface CatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}
function catalog(db: DatabaseSync): CatalogEntry[] {
  return db
    .prepare(`SELECT type, name, tbl_name, sql FROM main.sqlite_schema
    WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE`)
    .all(INBOX_PREFIX.length, INBOX_PREFIX, INBOX_PREFIX.length, INBOX_PREFIX) as unknown as CatalogEntry[];
}

/** Exactly this version's notice table and its two indexes, plus intact store_meta and app_setting tables. */
export function sqliteInboxReady(db: DatabaseSync): boolean {
  if (
    db
      .prepare(`SELECT 1 FROM temp.sqlite_schema
    WHERE substr(name, 1, ?) = ? COLLATE NOCASE OR substr(tbl_name, 1, ?) = ? COLLATE NOCASE LIMIT 1`)
      .get(INBOX_PREFIX.length, INBOX_PREFIX, INBOX_PREFIX.length, INBOX_PREFIX)
  )
    return false;
  const entries = catalog(db);
  const tables = entries.filter((entry) => entry.type === 'table');
  const indexes = entries.filter((entry) => entry.type === 'index');
  if (
    tables.length !== definitions.size ||
    tables.some((entry) => definitions.get(entry.name) !== entry.sql) ||
    entries.some((entry) => entry.type !== 'table' && entry.type !== 'index') ||
    indexes.some((entry) => !((entry.sql === null && definitions.has(entry.tbl_name)) || INDEXES.get(entry.name) === entry.sql)) ||
    [...INDEXES.keys()].some((name) => !indexes.some((entry) => entry.name === name))
  )
    return false;
  return sqliteStoreMetaReady(db, INBOX_STORE_ID, INBOX_VERSION) !== null && sqliteAppSettingTableReady(db);
}

function assertSqliteInbox(db: DatabaseSync): void {
  if (!sqliteInboxReady(db))
    throw new InboxUnavailable(layoutRefusal('The notification store', sqliteStoreMetaVersion(db, INBOX_STORE_ID), INBOX_VERSION));
}

const inMain = (ddl: string) => ddl.replace('CREATE TABLE ', 'CREATE TABLE main.').replace('CREATE INDEX ', 'CREATE INDEX main.');

/**
 * Explicit maintenance. Never run when an App opens: a file without the
 * store gets this version; the same layout again changes nothing; anything
 * else under the prefix is refused unchanged.
 */
export function provisionSqliteInbox(existingPath: string): { version: typeof INBOX_VERSION; provisioned: boolean } {
  if (!statSync(existingPath).isFile()) throw new Refusal('Notification store provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      let provisioned = false;
      if (catalog(db).length === 0 && sqliteStoreMetaRow(db, INBOX_STORE_ID) === null) {
        for (const ddl of definitions.values()) db.exec(inMain(ddl));
        for (const ddl of INDEXES.values()) db.exec(inMain(ddl));
        ensureSqliteAppSettingTable(db);
        ensureSqliteStoreMeta(db, INBOX_STORE_ID, INBOX_VERSION);
        provisioned = true;
      }
      assertSqliteInbox(db);
      db.exec('COMMIT');
      return { version: INBOX_VERSION, provisioned };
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

/** One notice, on the business write's own handle, inside its transaction — and its inline mail outbox columns when emailed too. */
export function appendSqliteNotice(db: DatabaseSync, row: NoticeRow): void {
  const uses = assertNoticeRow(row);
  if (row.email) {
    const written = db
      .prepare(`INSERT INTO main."${notice}" (app, recipient, at, resource, key_json, title, uses_json, actor, actor_name, action,
      mail_state, mail_attempts, mail_due_at, mail_last_error, mail_words)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, NULL)`)
      .run(row.app, row.recipient, row.at, row.resource, row.key, row.title, uses, row.actor, row.actorName, row.action, row.at);
    if (row.sealWords) {
      const sealed = row.sealWords(Number(written.lastInsertRowid));
      if (sealed !== undefined) {
        db.prepare(`UPDATE main."${notice}" SET mail_words = ? WHERE id = ?`).run(sealed, written.lastInsertRowid);
      }
    }
    return;
  }
  db.prepare(`INSERT INTO main."${notice}" (app, recipient, at, resource, key_json, title, uses_json, actor, actor_name, action)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.app,
    row.recipient,
    row.at,
    row.resource,
    row.key,
    row.title,
    uses,
    row.actor,
    row.actorName,
    row.action,
  );
}

/** One person's notices in one App, newest first. */
/* `attested`: the adapter holds an attestation under the schema epoch it
   just read (sqlite.ts, storeEpoch), so the layout is not described again. */
export function readSqliteInbox(db: DatabaseSync, query: InboxQuery, attested = false): StoredNotice[] {
  assertInboxQuery(query);
  if (!attested) assertSqliteInbox(db);
  const rows = db
    .prepare(`SELECT id, app, recipient, at, resource, key_json, title, uses_json, actor, actor_name, action, read_at
    FROM main."${notice}" WHERE app = ? AND recipient = ?
      ${query.unread ? 'AND read_at IS NULL' : ''} ${query.before === undefined ? '' : 'AND id < ?'}
    ORDER BY id DESC LIMIT ?`)
    .all(query.app, query.recipient, ...(query.before === undefined ? [] : [query.before]), query.limit) as Array<Record<string, unknown>>;
  return rows.map(storedNotice);
}

/** Mark one person's notices read — the ids given, or all of them — and never anyone else's. */
export function markSqliteInboxRead(db: DatabaseSync, mark: InboxMark, attested = false): number {
  assertInboxMark(mark);
  if (!attested) assertSqliteInbox(db);
  const ids = mark.ids ?? [];
  const result = db
    .prepare(`UPDATE main."${notice}" SET read_at = ? WHERE app = ? AND recipient = ? AND read_at IS NULL
    ${ids.length ? `AND id IN (${ids.map(() => '?').join(', ')})` : ''}`)
    .run(mark.at, mark.app, mark.recipient, ...ids);
  return Number(result.changes);
}

/** The outbox on the write handle, one statement shape for every engine (inboxMail.ts). */
export function sqliteInboxMail(through: <T>(work: (db: DatabaseSync) => T | Promise<T>) => Promise<T>): InboxMailStore {
  return inboxMailStore(
    (name) => `main."${name}"`,
    (work) =>
      through((db) =>
        work({
          all: async (sql, params) => db.prepare(sql).all(...(params as never[])) as Array<Record<string, unknown>>,
          run: async (sql, params) => Number(db.prepare(sql).run(...(params as never[])).changes),
        }),
      ),
  );
}
