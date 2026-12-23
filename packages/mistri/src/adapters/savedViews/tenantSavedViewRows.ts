/**
 * Saved views (savedViews.ts) as a tenant's rows, for what takes them away or carries them: an ended membership, an
 * erased tenant, and a tenant's archive. Each runs in its caller's transaction and names the tenant itself, so a line of
 * an archive can name views only in the tenant the archive is for.
 */
import type { DatabaseSync } from 'node:sqlite';
import { APP_SETTING_TABLE, POSTGRES_APP_SETTING_TABLE } from '@mistriwork/engine/adapters/appSetting.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { SAVED_VIEWS_NAMESPACE, postgresSavedViewsReady, savedViewsValue, sqliteSavedViewsReady } from './savedViews.js';

/** The archive's name for them, which no App's table can have. */
export const ARCHIVED_VIEWS = '__mistri_saved_views';

const SQLITE = `main."${APP_SETTING_TABLE}"`;
const POSTGRES = POSTGRES_APP_SETTING_TABLE;

/* Whether the table is there at all. One that is there and cannot be read is for the read to say: its rows would be left behind unsaid. */
const sqliteHere = (db: DatabaseSync): boolean =>
  db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(APP_SETTING_TABLE) !== undefined;
const postgresHere = async (client: PgQuery): Promise<boolean> =>
  (await client.query(`SELECT to_regclass($1) IS NOT NULL AS here`, [POSTGRES])).rows[0]?.here === true;

/** A member who has left keeps no searches behind them. */
export function forgetSqliteMemberViews(db: DatabaseSync, app: string, tenant: string, account: string): void {
  if (!sqliteHere(db)) return;
  db.prepare(`DELETE FROM ${SQLITE} WHERE namespace = ? AND app = ? AND tenant = ? AND owner = ?`).run(
    SAVED_VIEWS_NAMESPACE,
    app,
    tenant,
    account,
  );
}
export async function forgetPostgresMemberViews(client: PgQuery, app: string, tenant: string, account: string): Promise<void> {
  if (!(await postgresHere(client))) return;
  await client.query(`DELETE FROM ${POSTGRES} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = $4`, [
    SAVED_VIEWS_NAMESPACE,
    app,
    tenant,
    account,
  ]);
}

/** Erases a tenant's saved views in every App, or counts them. */
export function eraseSqliteViews(db: DatabaseSync, tenant: string, dryRun: boolean): number {
  if (!sqliteHere(db)) return 0;
  const whose = `FROM ${SQLITE} WHERE namespace = ? AND tenant = ?`;
  if (dryRun) return Number(db.prepare(`SELECT COUNT(*) AS n ${whose}`).get(SAVED_VIEWS_NAMESPACE, tenant)!.n);
  return Number(db.prepare(`DELETE ${whose}`).run(SAVED_VIEWS_NAMESPACE, tenant).changes);
}
export async function erasePostgresViews(client: PgQuery, tenant: string, dryRun: boolean): Promise<number> {
  if (!(await postgresHere(client))) return 0;
  const whose = `FROM ${POSTGRES} WHERE namespace = $1 AND tenant = $2`;
  const params = [SAVED_VIEWS_NAMESPACE, tenant];
  if (dryRun) return Number((await client.query(`SELECT COUNT(*) AS n ${whose}`, params)).rows[0]!.n);
  return Number((await client.query(`DELETE ${whose}`, params)).rowCount ?? 0);
}

interface ArchivedRead {
  readonly sql: string;
  readonly params: readonly string[];
}
const COLUMNS = 'owner, key, value_json, updated_at';

/** What reads them for an archive, in an order of its own; undefined where this tenant has none. */
export function sqliteArchivedViews(db: DatabaseSync, app: string, tenant: string): ArchivedRead | undefined {
  if (!sqliteHere(db)) return undefined;
  const whose = `FROM ${SQLITE} WHERE namespace = ? AND app = ? AND tenant = ?`;
  const params = [SAVED_VIEWS_NAMESPACE, app, tenant];
  if (!db.prepare(`SELECT 1 ${whose} LIMIT 1`).get(...params)) return undefined;
  return { sql: `SELECT ${COLUMNS} ${whose} ORDER BY owner, key`, params };
}
export async function postgresArchivedViews(client: PgQuery, app: string, tenant: string): Promise<ArchivedRead | undefined> {
  if (!(await postgresHere(client))) return undefined;
  const whose = `FROM ${POSTGRES} WHERE namespace = $1 AND app = $2 AND tenant = $3`;
  const params = [SAVED_VIEWS_NAMESPACE, app, tenant];
  if (!(await client.query(`SELECT 1 ${whose} LIMIT 1`, params)).rows.length) return undefined;
  return { sql: `SELECT ${COLUMNS} ${whose} ORDER BY owner, key`, params };
}

/* An archive is a file from somewhere: a row is read as a member's save is, by the same limits. */
const restored = (rows: readonly Record<string, unknown>[]): string[][] =>
  rows.map((row) => {
    const views: unknown = JSON.parse(String(row.value_json));
    if (!Array.isArray(views)) throw new Error('The archive holds saved views that cannot be read.');
    const list = String(row.key);
    return [String(row.owner), list, JSON.stringify(savedViewsValue(list, views)), String(row.updated_at)];
  });
const insert = (table: string, at: (n: number) => string) =>
  `INSERT INTO ${table} (namespace, app, tenant, owner, key, value_json, updated_at)
   VALUES (${[1, 2, 3, 4, 5, 6, 7].map(at).join(', ')}) ON CONFLICT (namespace, app, tenant, owner, key) DO NOTHING`;

/** The archive's views, to be written in the restore's own transaction. A target that keeps none is told how many were left out. */
export function restoreSqliteViews(db: DatabaseSync, rows: readonly Record<string, unknown>[], app: string, tenant: string) {
  const views = restored(rows);
  const ready = views.length > 0 && sqliteSavedViewsReady(db);
  return {
    count: ready ? views.length : 0,
    leftOut: ready ? 0 : views.length,
    write: () => {
      if (!ready) return;
      const statement = db.prepare(insert(SQLITE, () => '?'));
      for (const view of views) statement.run(SAVED_VIEWS_NAMESPACE, app, tenant, ...view);
    },
  };
}
export async function restorePostgresViews(client: PgQuery, rows: readonly Record<string, unknown>[], app: string, tenant: string) {
  const views = restored(rows);
  const ready = views.length > 0 && (await postgresSavedViewsReady(client));
  return {
    count: ready ? views.length : 0,
    leftOut: ready ? 0 : views.length,
    write: async () => {
      if (!ready) return;
      const sql = insert(POSTGRES, (n) => `$${n}`);
      for (const view of views) await client.query(sql, [SAVED_VIEWS_NAMESPACE, app, tenant, ...view]);
    },
  };
}
