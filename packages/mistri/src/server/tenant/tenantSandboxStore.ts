/**
 * The sandbox store: which tenants are sandboxes, whose clone
 * each one is, its dev clock (stored in shared `app_setting` under
 * `namespace = 'sandbox'`), and the item map an import reads (`sandbox_item`) —
 * for each row a clone copied as configuration, its key in the sandbox, its key
 * in the live tenant, and a digest of the row as the clone found it.
 *
 * It lives in the business database beside the tenant store, under its own
 * prefix (`__mistri_sandbox_item`), and is provisioned explicitly —
 * `provisionSqliteTenantSandboxes`, `provisionPostgresTenantSandboxes` — never
 * at startup; startup attests it where the App marks a resource clone
 * (tenantFeatureClone.ts). Every read and write here runs inside a caller's own
 * transaction, on its session, and every row is keyed by the App: nothing here
 * decides who may clone.
 */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { withPostgresMaintenanceTransaction } from '../../adapters/commands/postgresCommandJournalSchema.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  APP_SETTING_TABLE,
  ensurePostgresAppSettingTable,
  ensureSqliteAppSettingTable,
  sqliteAppSettingTableReady,
} from '@mistriwork/engine/adapters/appSetting.js';
import {
  STORE_META_TABLE,
  ensurePostgresStoreMeta,
  ensureSqliteStoreMeta,
  postgresStoreMetaRow,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { denyTenant } from '@mistriwork/engine/server/evidence.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import type { CloneValue } from './tenantClonePlan.js';
import { denyLayout } from './tenantStoreContract.js';
import { runtimeName, runtimeSchema, runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

const SANDBOX_PREFIX = '__mistri_sandbox_';
const SANDBOX_STORE_ID = 'tenant-sandboxes';
const SANDBOX_NAMESPACE = 'sandbox';
const SANDBOX_KEY = 'meta';

export const SANDBOX_TABLES = Object.freeze({
  item: `${SANDBOX_PREFIX}item`,
  setting: APP_SETTING_TABLE,
});
/** The layout's version, kept in `store_meta`. */
const SANDBOX_STORE_VERSION = 1;

/** A sandbox's dev clock: it reads `skewMs` ahead of real time when set at `setAt`,
 * and gains `rate − 1` milliseconds on it every real millisecond after. */
export interface SandboxClock {
  readonly skewMs: number;
  readonly rate: number;
  readonly setAt: number;
}
export interface SandboxRecord {
  readonly tenantId: string;
  readonly sourceTenantId: string;
  readonly samples: boolean;
  readonly createdAt: string;
  readonly clock: SandboxClock;
}
export interface SandboxItem {
  readonly sandboxKey: string;
  readonly liveKey: string;
  readonly base: string;
}

/** One statement runner on a caller's open transaction: `?` placeholders, both engines. */
export interface SandboxSession {
  readonly dialect: 'sqlite' | 'postgres';
  all(sql: string, params?: readonly CloneValue[]): Promise<Record<string, CloneValue>[]>;
  run(sql: string, params?: readonly CloneValue[]): Promise<number>;
}
export function sqliteSandboxSession(db: DatabaseSync, active: () => void = () => {}): SandboxSession {
  return Object.freeze({
    dialect: 'sqlite' as const,
    async all(sql: string, params: readonly CloneValue[] = []) {
      active();
      const statement = db.prepare(sql);
      // Exact integers: a copied id past 2^53 must not round.
      statement.setReadBigInts(true);
      const rows = statement.all(...(params as (string | number | bigint | Uint8Array | null)[]));
      active();
      return rows.map((row) => ({ ...row }) as Record<string, CloneValue>);
    },
    async run(sql: string, params: readonly CloneValue[] = []) {
      active();
      const result = db.prepare(sql).run(...(params as (string | number | bigint | Uint8Array | null)[]));
      active();
      return Number(result.changes);
    },
  });
}
const numbered = (sql: string) => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};
export function postgresSandboxSession(client: PgQuery, active: () => void = () => {}): SandboxSession {
  return Object.freeze({
    dialect: 'postgres' as const,
    async all(sql: string, params: readonly CloneValue[] = []) {
      active();
      const rows = (await client.query(numbered(sql), [...params])).rows;
      active();
      return rows as Record<string, CloneValue>[];
    },
    async run(sql: string, params: readonly CloneValue[] = []) {
      active();
      const result = await client.query(numbered(sql), [...params]);
      active();
      return Number(result.rowCount ?? 0);
    },
  });
}

/* ---------- layout ---------- */

const COLUMNS = Object.freeze({
  item: ['app', 'tenant_id', 'resource', 'sandbox_key', 'live_key', 'base'],
  setting: ['namespace', 'app', 'tenant', 'owner', 'key', 'value_json', 'revision', 'updated_at'],
  meta: ['store_id', 'version', 'binding_json', 'immutable'],
});
const ITEM_DDL = {
  sqlite: `CREATE TABLE main."${SANDBOX_TABLES.item}" (app TEXT NOT NULL, tenant_id TEXT NOT NULL, resource TEXT NOT NULL,
      sandbox_key TEXT NOT NULL, live_key TEXT NOT NULL, base TEXT NOT NULL,
      PRIMARY KEY (app, tenant_id, resource, sandbox_key))`,
  postgres: `CREATE TABLE ${runtimeTable('postgres', SANDBOX_TABLES.item)} (app text COLLATE "C" NOT NULL, tenant_id text COLLATE "C" NOT NULL,
      resource text COLLATE "C" NOT NULL, sandbox_key text COLLATE "C" NOT NULL, live_key text COLLATE "C" NOT NULL, base text NOT NULL,
      PRIMARY KEY (app, tenant_id, resource, sandbox_key))`,
};

/** Each table's columns as the database has them, or null where it has no such table. */
async function layout(session: SandboxSession): Promise<Record<keyof typeof COLUMNS, string[] | null>> {
  const names = { item: SANDBOX_TABLES.item, setting: APP_SETTING_TABLE, meta: STORE_META_TABLE };
  const tables = Object.fromEntries(Object.entries(names).map(([key, name]) => [key, runtimeName(session.dialect, name)])) as Record<
    keyof typeof COLUMNS,
    string
  >;
  if (session.dialect === 'sqlite') {
    const read = async (table: string): Promise<string[] | null> => {
      const rows = await session.all(`SELECT name FROM pragma_table_info(?) ORDER BY cid`, [table]);
      return rows.length ? rows.map((row) => String(row.name)) : null;
    };
    return { item: await read(tables.item), setting: await read(tables.setting), meta: await read(tables.meta) };
  }
  const rows = await session.all(
    `SELECT table_name AS "table", column_name AS name FROM information_schema.columns WHERE table_schema = '${runtimeSchema('postgres')}' AND table_name IN (?, ?, ?) ORDER BY table_name, ordinal_position`,
    [tables.item, tables.setting, tables.meta],
  );
  const columnsOf = (table: string): string[] | null => {
    const found = rows.filter((row) => row.table === table).map((row) => String(row.name));
    return found.length ? found : null;
  };
  return { item: columnsOf(tables.item), setting: columnsOf(tables.setting), meta: columnsOf(tables.meta) };
}
const sameColumns = (found: readonly string[] | null, expected: readonly string[]) =>
  !!found && found.length === expected.length && found.every((column, index) => column === expected[index]);

async function metaVersion(session: SandboxSession): Promise<number | null> {
  const rows = await session.all(`SELECT version FROM ${table(session, STORE_META_TABLE)} WHERE store_id = ?`, [SANDBOX_STORE_ID]);
  if (rows.length !== 1) return null;
  const n = Number(rows[0].version);
  return Number.isInteger(n) ? n : null;
}

/** Whether the store is there: false when it was never provisioned; a store that is there and not this layout refuses,
 * and one at another version says which way (nothing is altered either way). */
export async function sandboxStorePresent(session: SandboxSession): Promise<boolean> {
  const found = await layout(session);
  const version = sameColumns(found.meta, COLUMNS.meta) ? await metaVersion(session) : null;
  if (!found.item && version === null) return false;
  if (!sameColumns(found.item, COLUMNS.item) || !sameColumns(found.setting, COLUMNS.setting))
    return denyTenant('The sandbox store is not the layout this mistri provisions.');
  if (version !== SANDBOX_STORE_VERSION)
    return denyLayout(
      version === null
        ? 'The sandbox store is not the layout this mistri provisions.'
        : layoutRefusal('The sandbox store', version, SANDBOX_STORE_VERSION),
    );
  return true;
}
export async function assertSandboxStore(session: SandboxSession): Promise<void> {
  if (!(await sandboxStorePresent(session)))
    denyTenant(
      "The sandbox store is not provisioned: run provisionStores(<the database>, { only: ['tenant-sandboxes'] }) from @mistriwork/mistri/maintenance.",
    );
}

/** Startup's attestation on SQLite, which is synchronous: the store is there, in this layout. */
export function assertSqliteSandboxStore(db: DatabaseSync): void {
  const columns = (name: string) =>
    db
      .prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`)
      .all(name)
      .map((row) => row.name);
  if (JSON.stringify(columns(SANDBOX_TABLES.item)) !== JSON.stringify(COLUMNS.item) || !sqliteAppSettingTableReady(db))
    denyTenant('The sandbox store is missing or is not this layout: run provisionSqliteTenantSandboxes.');
  const meta = sqliteStoreMetaReady(db, SANDBOX_STORE_ID, SANDBOX_STORE_VERSION);
  if (!meta) {
    const version = sqliteStoreMetaVersion(db, SANDBOX_STORE_ID);
    denyLayout(
      version === null
        ? 'The sandbox store is not the layout this mistri provisions.'
        : layoutRefusal('The sandbox store', version, SANDBOX_STORE_VERSION),
    );
  }
}

/** The sandbox store on an existing SQLite business file, once; idempotent, and a foreign layout is refused unchanged. */
export function provisionSqliteTenantSandboxes(existingPath: string): {
  provisioned: boolean;
} {
  if (!statSync(existingPath).isFile()) throw new Error('Sandbox store provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      const presentTable = !!db
        .prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND substr(name, 1, ?) = ? LIMIT 1`)
        .get(SANDBOX_PREFIX.length, SANDBOX_PREFIX);
      const presentMeta = sqliteStoreMetaRow(db, SANDBOX_STORE_ID) !== null;
      const present = presentTable || presentMeta;
      if (!present) {
        ensureSqliteAppSettingTable(db);
        ensureSqliteStoreMeta(db, SANDBOX_STORE_ID, SANDBOX_STORE_VERSION);
        db.exec(ITEM_DDL.sqlite);
      }
      const columns = (name: string) =>
        db
          .prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`)
          .all(name)
          .map((row) => row.name);
      if (JSON.stringify(columns(SANDBOX_TABLES.item)) !== JSON.stringify(COLUMNS.item) || !sqliteAppSettingTableReady(db))
        throw new Error('The sandbox store is not the layout this mistri provisions.');
      if (!sqliteStoreMetaReady(db, SANDBOX_STORE_ID, SANDBOX_STORE_VERSION)) {
        const version = sqliteStoreMetaVersion(db, SANDBOX_STORE_ID);
        throw new Error(
          (version !== null ? layoutRefusal('The sandbox store', version, SANDBOX_STORE_VERSION) : undefined) ??
            'The sandbox store is not the layout this mistri provisions.',
        );
      }
      db.exec('COMMIT');
      return { provisioned: !present };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}
/** The same on a PostgreSQL database, in its runtime schema. */
export async function provisionPostgresTenantSandboxes(url: string): Promise<{ provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Error('Sandbox store provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => {
    const session = postgresSandboxSession(client);
    const found = await layout(session);
    const presentMeta = (await postgresStoreMetaRow(client, SANDBOX_STORE_ID)) !== null;
    const provisioned = !found.item && !presentMeta;
    if (provisioned) {
      await ensurePostgresAppSettingTable(client);
      await ensurePostgresStoreMeta(client, SANDBOX_STORE_ID, SANDBOX_STORE_VERSION);
      await client.query(ITEM_DDL.postgres);
    }
    try {
      await assertSandboxStore(session);
    } catch {
      throw new Error('The sandbox store is not the layout this mistri provisions.');
    }
    return { provisioned };
  });
}

/* ---------- rows ---------- */

const T = SANDBOX_TABLES;
const integer = (value: unknown, least: number): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < least) return denyTenant();
  return number;
};
interface SandboxSettingValue {
  sourceTenantId: string;
  samples: boolean;
  createdAt: string;
  clockSkewMs: number;
  clockRate: number;
  clockSetAt: number;
}
const record = (row: Record<string, CloneValue>): SandboxRecord => {
  const parsed = JSON.parse(String(row.value_json)) as SandboxSettingValue;
  return Object.freeze({
    tenantId: String(row.tenant_id),
    sourceTenantId: String(parsed.sourceTenantId),
    samples: Boolean(parsed.samples),
    createdAt: String(parsed.createdAt),
    clock: Object.freeze({
      skewMs: integer(parsed.clockSkewMs, 0),
      rate: integer(parsed.clockRate, 1),
      setAt: integer(parsed.clockSetAt, 0),
    }),
  });
};
const table = (session: SandboxSession, name: string) => runtimeTable(session.dialect, name);

/** `sandboxRows(…).among` on PostgreSQL as one statement without parameters, to ride in the message that begins a
 * snapshot (tenantReadSource.ts `readTenantMarks`). It names the store's table, so it is sent only where the store's
 * layout was attested on that database: a missing table would fail the whole message. `literal` writes a string. */
export function sandboxAmongStatement(appId: string, tenantIds: readonly string[], literal: (value: string) => string): string {
  if (!tenantIds.length) return denyTenant();
  // A tenant id is [a-z0-9_-] (parseTenantSelector): a comma never splits one.
  return `SELECT tenant AS tenant_id FROM ${runtimeTable('postgres', APP_SETTING_TABLE)} WHERE namespace = '${SANDBOX_NAMESPACE}' AND app = ${literal(appId)} AND owner = '' AND key = '${SANDBOX_KEY}' AND tenant = ANY(string_to_array(${literal(tenantIds.join(','))}, ','))`;
}

/** The App's sandbox rows, on a session whose store the caller has attested. */
export function sandboxRows(session: SandboxSession, appId: string) {
  const settings = table(session, APP_SETTING_TABLE),
    items = table(session, T.item);
  return Object.freeze({
    async read(tenantId: string): Promise<SandboxRecord | null> {
      const rows = await session.all(
        `SELECT tenant AS tenant_id, value_json FROM ${settings} WHERE namespace = ? AND app = ? AND tenant = ? AND owner = '' AND key = ?`,
        [SANDBOX_NAMESPACE, appId, tenantId, SANDBOX_KEY],
      );
      return rows[0] ? record(rows[0]) : null;
    },
    /** Which of these tenants are sandboxes. */
    async among(tenantIds: readonly string[]): Promise<ReadonlySet<string>> {
      if (!tenantIds.length) return new Set();
      const rows =
        session.dialect === 'sqlite'
          ? await session.all(
              `SELECT tenant AS tenant_id FROM ${settings} WHERE namespace = ? AND app = ? AND owner = '' AND key = ? AND tenant IN (SELECT value FROM json_each(?))`,
              [SANDBOX_NAMESPACE, appId, SANDBOX_KEY, JSON.stringify(tenantIds)],
            )
          : // A tenant id is [a-z0-9_-] (parseTenantSelector): a comma never splits one.
            await session.all(
              `SELECT tenant AS tenant_id FROM ${settings} WHERE namespace = ? AND app = ? AND owner = '' AND key = ? AND tenant = ANY(string_to_array(?, ','))`,
              [SANDBOX_NAMESPACE, appId, SANDBOX_KEY, tenantIds.join(',')],
            );
      return new Set(rows.map((row) => String(row.tenant_id)));
    },
    /** The sandboxes cloned from a tenant, in byte order: at most fifty are named. */
    async of(sourceTenantId: string): Promise<readonly string[]> {
      const rows =
        session.dialect === 'sqlite'
          ? await session.all(
              `SELECT tenant AS tenant_id FROM ${settings} WHERE namespace = ? AND app = ? AND owner = '' AND key = ? AND json_extract(value_json, '$.sourceTenantId') = ? ORDER BY tenant COLLATE BINARY LIMIT 50`,
              [SANDBOX_NAMESPACE, appId, SANDBOX_KEY, sourceTenantId],
            )
          : await session.all(
              `SELECT tenant AS tenant_id FROM ${settings} WHERE namespace = ? AND app = ? AND owner = '' AND key = ? AND (value_json::jsonb ->> 'sourceTenantId') = ? ORDER BY tenant LIMIT 50`,
              [SANDBOX_NAMESPACE, appId, SANDBOX_KEY, sourceTenantId],
            );
      return rows.map((row) => String(row.tenant_id));
    },
    /** Every sandbox whose clock reads ahead of real time. */
    async clocks(): Promise<readonly SandboxRecord[]> {
      const rows =
        session.dialect === 'sqlite'
          ? await session.all(
              `SELECT tenant AS tenant_id, value_json FROM ${settings} WHERE namespace = ? AND app = ? AND owner = '' AND key = ? AND (json_extract(value_json, '$.clockSkewMs') <> 0 OR json_extract(value_json, '$.clockRate') <> 1)`,
              [SANDBOX_NAMESPACE, appId, SANDBOX_KEY],
            )
          : await session.all(
              `SELECT tenant AS tenant_id, value_json FROM ${settings} WHERE namespace = ? AND app = ? AND owner = '' AND key = ? AND (((value_json::jsonb ->> 'clockSkewMs')::bigint <> 0) OR ((value_json::jsonb ->> 'clockRate')::integer <> 1))`,
              [SANDBOX_NAMESPACE, appId, SANDBOX_KEY],
            );
      return rows.map(record);
    },
    async create(value: Omit<SandboxRecord, 'clock'>): Promise<void> {
      const payload: SandboxSettingValue = {
        sourceTenantId: value.sourceTenantId,
        samples: Boolean(value.samples),
        createdAt: value.createdAt,
        clockSkewMs: 0,
        clockRate: 1,
        clockSetAt: 0,
      };
      await session.run(
        `INSERT INTO ${settings} (namespace, app, tenant, owner, key, value_json, revision, updated_at)
         VALUES (?, ?, ?, '', ?, ?, 1, ?)`,
        [SANDBOX_NAMESPACE, appId, value.tenantId, SANDBOX_KEY, JSON.stringify(payload), value.createdAt],
      );
    },
    async setClock(tenantId: string, clock: SandboxClock): Promise<void> {
      const existing = await this.read(tenantId);
      if (!existing) return denyTenant();
      const payload: SandboxSettingValue = {
        sourceTenantId: existing.sourceTenantId,
        samples: existing.samples,
        createdAt: existing.createdAt,
        clockSkewMs: clock.skewMs,
        clockRate: clock.rate,
        clockSetAt: clock.setAt,
      };
      const changed = await session.run(
        `UPDATE ${settings} SET value_json = ?, revision = revision + 1, updated_at = ? WHERE namespace = ? AND app = ? AND tenant = ? AND owner = '' AND key = ?`,
        [JSON.stringify(payload), new Date().toISOString(), SANDBOX_NAMESPACE, appId, tenantId, SANDBOX_KEY],
      );
      if (changed !== 1) denyTenant();
    },
    async items(tenantId: string, resource: string): Promise<ReadonlyMap<string, SandboxItem>> {
      const rows = await session.all(`SELECT sandbox_key, live_key, base FROM ${items} WHERE app = ? AND tenant_id = ? AND resource = ?`, [
        appId,
        tenantId,
        resource,
      ]);
      return new Map(
        rows.map((row) => [
          String(row.sandbox_key),
          Object.freeze({
            sandboxKey: String(row.sandbox_key),
            liveKey: String(row.live_key),
            base: String(row.base),
          }),
        ]),
      );
    },
    async putItem(tenantId: string, resource: string, item: SandboxItem): Promise<void> {
      await session.run(`DELETE FROM ${items} WHERE app = ? AND tenant_id = ? AND resource = ? AND sandbox_key = ?`, [
        appId,
        tenantId,
        resource,
        item.sandboxKey,
      ]);
      await session.run(`INSERT INTO ${items} (app, tenant_id, resource, sandbox_key, live_key, base) VALUES (?, ?, ?, ?, ?, ?)`, [
        appId,
        tenantId,
        resource,
        item.sandboxKey,
        item.liveKey,
        item.base,
      ]);
    },
    async deleteItem(tenantId: string, resource: string, sandboxKey: string): Promise<void> {
      await session.run(`DELETE FROM ${items} WHERE app = ? AND tenant_id = ? AND resource = ? AND sandbox_key = ?`, [
        appId,
        tenantId,
        resource,
        sandboxKey,
      ]);
    },
  });
}
export type SandboxRows = ReturnType<typeof sandboxRows>;
