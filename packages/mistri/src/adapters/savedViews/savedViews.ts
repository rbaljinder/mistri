/**
 * The saved views of a tenant App's members, in the App's own database: one row of the shared settings table per App,
 * tenant, account and list, its value that list's views in the member's own order.
 *
 * They are records and not a preference file. A saved search is as often as not somebody's name, so it is kept where the
 * App's other data is: under the database's own access and backups, apart by tenant, gone with an erased tenant, in a
 * tenant's archive, and deleted when a membership ends. Provisioned by `mistri migrate stores up` and attested when it
 * is opened; serving never creates it, and a database without it keeps no views (server/tenant/tenantSavedViews.ts).
 */
import { realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import {
  APP_SETTING_TABLE,
  POSTGRES_APP_SETTING_TABLE,
  ensurePostgresAppSettingTable,
  ensureSqliteAppSettingTable,
  postgresAppSettingTableReady,
  sqliteAppSettingTableReady,
} from '@mistriwork/engine/adapters/appSetting.js';
import { RUNTIME_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  ensurePostgresStoreMeta,
  ensureSqliteStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournal.js';

const SAVED_VIEWS_STORE_ID = 'saved-views';
const SAVED_VIEWS_VERSION = 1;
export const SAVED_VIEWS_NAMESPACE = 'saved-view';
/** Bounds, the same on both engines: a list's views are a handful of questions, never a document store. */
export const SAVED_VIEWS_LIMITS = Object.freeze({ views: 200, name: 200, query: 8_192, list: 256, value: 65_536 });

const TITLE = 'The saved views store';
const SQLITE = `main."${APP_SETTING_TABLE}"`;
const POSTGRES = POSTGRES_APP_SETTING_TABLE;

export interface SavedView {
  readonly name: string;
  readonly query: string;
}
/** Whose views: the App, the tenant and the account a verified session named, never anything a request said. */
export interface SavedViewsOwner {
  readonly app: string;
  readonly tenant: string;
  readonly account: string;
}
export interface SavedViewsStore {
  /** Every list's views this member keeps, by list. */
  read(owner: SavedViewsOwner): Promise<Record<string, readonly SavedView[]>>;
  /** One list's views, whole; none removes the row. */
  write(owner: SavedViewsOwner, list: string, views: readonly SavedView[]): Promise<void>;
  /** One list's views where the member has none there yet: what an earlier version kept is moved, never put over newer work. */
  adopt(owner: SavedViewsOwner, list: string, views: readonly SavedView[]): Promise<void>;
  close(): Promise<void>;
}

class SavedViewsUnavailable extends Refusal {
  constructor(message = `${TITLE} is unavailable or not this version.`) {
    super(message);
    this.name = 'SavedViewsUnavailable';
  }
}

const bytes = (value: string) => Buffer.byteLength(value, 'utf8');

/** A list's views as they are stored, or a refusal that says what is wrong with them. */
export function savedViewsValue(list: string, views: readonly unknown[]): SavedView[] {
  if (!list || bytes(list) > SAVED_VIEWS_LIMITS.list) throw new Refusal('Saved filters belong to a list.');
  if (views.length > SAVED_VIEWS_LIMITS.views) throw new Refusal(`A list keeps at most ${SAVED_VIEWS_LIMITS.views} saved views.`);
  const kept = views.map((view) => {
    const { name, query } = (view ?? {}) as { name?: unknown; query?: unknown };
    if (typeof name !== 'string' || typeof query !== 'string')
      throw new Refusal('Each saved filter must be { name, query }, both strings.');
    if (bytes(name) > SAVED_VIEWS_LIMITS.name || bytes(query) > SAVED_VIEWS_LIMITS.query)
      throw new Refusal('A saved view has a name or a search that is too long to keep.');
    return { name, query };
  });
  if (bytes(JSON.stringify(kept)) > SAVED_VIEWS_LIMITS.value) throw new Refusal("This list's saved views are too long to keep.");
  return kept;
}

const viewsOf = (value: unknown): SavedView[] => {
  const parsed: unknown = JSON.parse(String(value));
  return Array.isArray(parsed) ? (parsed as SavedView[]) : [];
};
const whose = ({ app, tenant, account }: SavedViewsOwner): [string, string, string, string] => {
  if (![app, tenant, account].every((part) => typeof part === 'string' && part))
    throw new Refusal('Saved views are named by App, tenant and account.');
  return [SAVED_VIEWS_NAMESPACE, app, tenant, account];
};

/* One spelling for both engines: each `$n` is used once and in order, so SQLite's `?` stands in its place. */
const readSql = (table: string) =>
  `SELECT key, value_json FROM ${table} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = $4 ORDER BY key`;
const removeSql = (table: string) => `DELETE FROM ${table} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = $4 AND key = $5`;
const addSql = (table: string, held: 'replaced' | 'kept') =>
  `INSERT INTO ${table} (namespace, app, tenant, owner, key, value_json, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
   ON CONFLICT (namespace, app, tenant, owner, key) DO ${
     held === 'kept'
       ? 'NOTHING'
       : `UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, revision = ${table === SQLITE ? '' : `${table}.`}revision + 1`
   }`;

type Run = (sql: string, params: readonly string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;

function storeOver(run: Run, table: string, close: () => Promise<void>): SavedViewsStore {
  const put = async (owner: SavedViewsOwner, list: string, views: readonly SavedView[], held: 'replaced' | 'kept') => {
    const kept = savedViewsValue(list, views);
    await run(addSql(table, held), [...whose(owner), list, JSON.stringify(kept), new Date().toISOString()]);
  };
  return {
    read: async (owner) =>
      Object.fromEntries((await run(readSql(table), whose(owner))).map((row) => [String(row.key), viewsOf(row.value_json)])),
    write: async (owner, list, views) => {
      if (views.length) return put(owner, list, views, 'replaced');
      savedViewsValue(list, views);
      await run(removeSql(table), [...whose(owner), list]);
    },
    adopt: (owner, list, views) => (views.length ? put(owner, list, views, 'kept') : Promise.resolve()),
    close,
  };
}

/* ---------- SQLite ---------- */

/** Whether the database holds this version of the store, on this build's settings table. */
export function sqliteSavedViewsReady(db: DatabaseSync): boolean {
  try {
    return sqliteAppSettingTableReady(db) && sqliteStoreMetaReady(db, SAVED_VIEWS_STORE_ID, SAVED_VIEWS_VERSION) !== null;
  } catch {
    return false;
  }
}
const sqliteRefusal = (db: DatabaseSync) =>
  new SavedViewsUnavailable(layoutRefusal(TITLE, sqliteStoreMetaVersion(db, SAVED_VIEWS_STORE_ID), SAVED_VIEWS_VERSION));

/** Explicit maintenance, never a request's; idempotent, and a foreign layout is refused unchanged. */
export function provisionSqliteSavedViews(existingPath: string): { version: typeof SAVED_VIEWS_VERSION; provisioned: boolean } {
  if (!statSync(existingPath).isFile()) throw new Refusal('Saved views provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    const provisioned = sqliteStoreMetaRow(db, SAVED_VIEWS_STORE_ID) === null;
    if (provisioned) {
      ensureSqliteAppSettingTable(db);
      ensureSqliteStoreMeta(db, SAVED_VIEWS_STORE_ID, SAVED_VIEWS_VERSION);
    }
    if (!sqliteSavedViewsReady(db)) throw sqliteRefusal(db);
    db.exec('COMMIT');
    return { version: SAVED_VIEWS_VERSION, provisioned };
  } finally {
    /* Closing rolls back what was not committed. */
    db.close();
  }
}

/** One private connection over a provisioned file. Every change is one statement, so none needs a transaction of its own. */
export function openSqliteSavedViews(existingPath: string): SavedViewsStore {
  const db = new DatabaseSync(realpathSync(existingPath));
  db.exec('PRAGMA busy_timeout = 5000');
  if (!sqliteSavedViewsReady(db)) {
    const refusal = sqliteRefusal(db);
    db.close();
    throw refusal;
  }
  return storeOver(
    async (sql, params) => db.prepare(sql.replace(/\$\d+/g, '?')).all(...params),
    SQLITE,
    async () => {
      if (db.isOpen) db.close();
    },
  );
}

/* ---------- PostgreSQL ---------- */

export async function postgresSavedViewsReady(client: PgQuery): Promise<boolean> {
  try {
    return (
      (await postgresAppSettingTableReady(client)) &&
      (await postgresStoreMetaReady(client, SAVED_VIEWS_STORE_ID, SAVED_VIEWS_VERSION)) !== null
    );
  } catch {
    return false;
  }
}
const postgresRefusal = async (client: PgQuery) =>
  new SavedViewsUnavailable(layoutRefusal(TITLE, await postgresStoreMetaVersion(client, SAVED_VIEWS_STORE_ID), SAVED_VIEWS_VERSION));

/** Explicit maintenance, under the shared migration lock. */
export async function provisionPostgresSavedViews(url: string): Promise<{ version: typeof SAVED_VIEWS_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Saved views provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => {
    const provisioned = (await postgresStoreMetaRow(client, SAVED_VIEWS_STORE_ID)) === null;
    if (provisioned) {
      await ensurePostgresAppSettingTable(client);
      await ensurePostgresStoreMeta(client, SAVED_VIEWS_STORE_ID, SAVED_VIEWS_VERSION);
    }
    if (!(await postgresSavedViewsReady(client))) throw await postgresRefusal(client);
    return { version: SAVED_VIEWS_VERSION, provisioned };
  });
}

export async function openPostgresSavedViews(url: string): Promise<SavedViewsStore> {
  const connections = sharedPgConnections(url, RUNTIME_STORE_POOL);
  const refusal = await connections
    .withWriteClient(async (client) => ((await postgresSavedViewsReady(client)) ? undefined : await postgresRefusal(client)))
    .catch(() => new SavedViewsUnavailable());
  if (refusal) {
    await connections.close();
    throw refusal;
  }
  return storeOver(
    async (sql, params) =>
      (await connections.withWriteClient((client) => client.query(sql, [...params]))).rows as Array<Record<string, unknown>>,
    POSTGRES,
    () => connections.close(),
  );
}
