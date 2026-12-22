/**
 * A tenant's insert receipts (insertReceipt.ts), taken with it to another shard (../sharding/tenantShardMigration.ts).
 *
 * A receipt is kept in the database its record was saved in, so a tenant whose rows went without theirs had a record
 * sent again after the move saved a second time there. They are read once writes to the source are fenced, and before
 * its rows are counted against the target's: an insert that slipped in between is a row the count finds missing.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import { POSTGRES_APP_SETTING_TABLE } from '@mistriwork/engine/adapters/appSetting.js';
import { storeHostOf } from '@mistriwork/engine/adapters/storeHost.js';
import { INSERT_RECEIPT_NAMESPACE, INSERT_RECEIPT_TABLE } from './insertReceipt.js';
import { postgresInsertReceiptsReady } from './postgresInsertReceipt.js';
import { sqliteInsertReceiptsReady } from './sqliteInsertReceipt.js';

/** One receipt as it is stored: whose, which, and the record it made. */
interface StoredReceipt {
  readonly app: string;
  readonly owner: string;
  readonly key: string;
  readonly value_json: string;
  readonly updated_at: string;
}

interface TenantReceipts {
  ready(): Promise<boolean>;
  /** None where the database has no such table. One that cannot be read throws: its receipts would be left behind unsaid. */
  read(tenant: string): Promise<StoredReceipt[]>;
  write(tenant: string, receipts: readonly StoredReceipt[]): Promise<void>;
  remove(tenant: string, receipts: readonly StoredReceipt[]): Promise<void>;
}

/* What each statement takes the receipts as: one JSON list, so a tenant's go in one statement and stand or fall together. */
const COLUMNS = 'app, owner, key, value_json, updated_at';
const REPLACED =
  'ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at';

function tenantReceiptsOf(adapter: Adapter): TenantReceipts | undefined {
  const host = storeHostOf(adapter);
  if (host?.dialect === 'sqlite') {
    const table = `main."${INSERT_RECEIPT_TABLE}"`;
    const listed = `SELECT value ->> 'app' AS app, value ->> 'owner' AS owner, value ->> 'key' AS key,
      value ->> 'value_json' AS value_json, value ->> 'updated_at' AS updated_at FROM json_each(?)`;
    return {
      ready: async () => sqliteInsertReceiptsReady(host.reader()),
      read: async (tenant) => {
        const db = host.reader();
        if (!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(INSERT_RECEIPT_TABLE)) return [];
        return db
          .prepare(`SELECT ${COLUMNS} FROM ${table} WHERE namespace = ? AND tenant = ?`)
          .all(INSERT_RECEIPT_NAMESPACE, tenant) as unknown as StoredReceipt[];
      },
      write: async (tenant, receipts) => {
        await host.queueWrite((db) => {
          // `WHERE true`: without it SQLite reads the upsert's ON as a join's.
          db.prepare(
            `INSERT INTO ${table} (namespace, tenant, ${COLUMNS}) SELECT ?, ?, ${COLUMNS} FROM (${listed}) WHERE true ${REPLACED}`,
          ).run(INSERT_RECEIPT_NAMESPACE, tenant, JSON.stringify(receipts));
        });
      },
      remove: async (tenant, receipts) => {
        await host.queueWrite((db) => {
          db.prepare(
            `DELETE FROM ${table} WHERE namespace = ? AND tenant = ? AND (app, owner, key) IN (SELECT app, owner, key FROM (${listed}))`,
          ).run(INSERT_RECEIPT_NAMESPACE, tenant, JSON.stringify(receipts));
        });
      },
    };
  }
  if (host?.dialect === 'postgres') {
    const table = POSTGRES_APP_SETTING_TABLE;
    const listed = 'json_to_recordset($3::json) AS moved(app text, owner text, key text, value_json text, updated_at text)';
    return {
      ready: () => host.withReadClient((client) => postgresInsertReceiptsReady(client)),
      read: (tenant) =>
        host.withReadClient(async (client) => {
          const there = await client.query(
            `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE format('%I.%I', n.nspname, c.relname) = $1`,
            [table.replaceAll('"', '')],
          );
          if (!there.rows.length) return [];
          const { rows } = await client.query(`SELECT ${COLUMNS} FROM ${table} WHERE namespace = $1 AND tenant = $2`, [
            INSERT_RECEIPT_NAMESPACE,
            tenant,
          ]);
          return rows as unknown as StoredReceipt[];
        }),
      write: async (tenant, receipts) => {
        await host.withWriteClient((client) =>
          client.query(`INSERT INTO ${table} (namespace, tenant, ${COLUMNS}) SELECT $1, $2, ${COLUMNS} FROM ${listed} ${REPLACED}`, [
            INSERT_RECEIPT_NAMESPACE,
            tenant,
            JSON.stringify(receipts),
          ]),
        );
      },
      remove: async (tenant, receipts) => {
        await host.withWriteClient((client) =>
          client.query(
            `DELETE FROM ${table} WHERE namespace = $1 AND tenant = $2 AND (app, owner, key) IN (SELECT app, owner, key FROM ${listed})`,
            [INSERT_RECEIPT_NAMESPACE, tenant, JSON.stringify(receipts)],
          ),
        );
      },
    };
  }
  return undefined;
}

interface MovedInsertReceipts {
  /** Refuses where the source holds some and the target has nowhere to keep them. */
  check(): Promise<void>;
  /** Copies them, once the source takes no more writes; how many there were. */
  copy(): Promise<number>;
  /** Takes back what `copy` wrote. */
  undo(): Promise<void>;
  /** Lets go of the source's, once its rows are gone. */
  retire(): Promise<void>;
}

export function moveInsertReceipts(source: Adapter, target: Adapter, tenant: string, targetShard: string): MovedInsertReceipts {
  const from = tenantReceiptsOf(source);
  const to = tenantReceiptsOf(target);
  let copied: readonly StoredReceipt[] = [];
  const read = async () => {
    const receipts = (await from?.read(tenant)) ?? [];
    if (receipts.length && !(await to?.ready()))
      throw new Error(
        `Tenant "${tenant}" has receipts of new records sent offline, and shard "${targetShard}" has no insert receipt store to keep them in: a record sent again after the move would be saved twice. Run mistri migrate stores up against that shard first.`,
      );
    return receipts;
  };
  return {
    check: async () => void (await read()),
    copy: async () => {
      const receipts = await read();
      if (receipts.length) await to!.write(tenant, receipts);
      copied = receipts;
      return receipts.length;
    },
    undo: async () => {
      if (copied.length) await to!.remove(tenant, copied);
    },
    retire: async () => {
      if (copied.length) await from!.remove(tenant, copied);
    },
  };
}
