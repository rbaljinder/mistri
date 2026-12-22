/**
 * A tenant's insert receipts (insertReceipt.ts), taken with it to another shard (../sharding/tenantShardMigration.ts).
 *
 * A receipt is kept in the database its record was saved in, so a tenant whose rows went without theirs had a record
 * sent again after the move saved a second time there. They are read once writes to the source are fenced, and before
 * its rows are counted against the target's: an insert that slipped in between is a row the count finds missing.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import { storeHostOf } from '@mistriwork/engine/adapters/storeHost.js';
import { INSERT_RECEIPT_NAMESPACE } from './insertReceipt.js';
import { postgresInsertReceiptsReady } from './postgresInsertReceipt.js';
import { sqliteInsertReceiptsReady } from './sqliteInsertReceipt.js';
import {
  POSTGRES_LISTED,
  POSTGRES_RECEIPTS,
  SQLITE_LISTED,
  SQLITE_RECEIPTS,
  STORED_COLUMNS,
  postgresReceiptsHere,
  sqliteReceiptsHere,
  writePostgresReceipts,
  writeSqliteReceipts,
  type StoredReceipt,
} from './storedInsertReceipts.js';

interface TenantReceipts {
  ready(): Promise<boolean>;
  /** None where the database has no such table. */
  read(tenant: string): Promise<StoredReceipt[]>;
  write(tenant: string, receipts: readonly StoredReceipt[]): Promise<void>;
  remove(tenant: string, receipts: readonly StoredReceipt[]): Promise<void>;
}

function tenantReceiptsOf(adapter: Adapter): TenantReceipts | undefined {
  const host = storeHostOf(adapter);
  if (host?.dialect === 'sqlite')
    return {
      ready: async () => sqliteInsertReceiptsReady(host.reader()),
      read: async (tenant) => {
        const db = host.reader();
        if (!sqliteReceiptsHere(db)) return [];
        return db
          .prepare(`SELECT ${STORED_COLUMNS} FROM ${SQLITE_RECEIPTS} WHERE namespace = ? AND tenant = ?`)
          .all(INSERT_RECEIPT_NAMESPACE, tenant) as unknown as StoredReceipt[];
      },
      write: async (tenant, receipts) => {
        await host.queueWrite((db) => writeSqliteReceipts(db, tenant, receipts, 'replaced'));
      },
      remove: async (tenant, receipts) => {
        await host.queueWrite((db) => {
          db.prepare(
            `DELETE FROM ${SQLITE_RECEIPTS} WHERE namespace = ? AND tenant = ?
              AND (app, owner, key) IN (SELECT app, owner, key FROM (${SQLITE_LISTED}))`,
          ).run(INSERT_RECEIPT_NAMESPACE, tenant, JSON.stringify(receipts));
        });
      },
    };
  if (host?.dialect === 'postgres')
    return {
      ready: () => host.withReadClient((client) => postgresInsertReceiptsReady(client)),
      read: (tenant) =>
        host.withReadClient(async (client) => {
          if (!(await postgresReceiptsHere(client))) return [];
          const { rows } = await client.query(`SELECT ${STORED_COLUMNS} FROM ${POSTGRES_RECEIPTS} WHERE namespace = $1 AND tenant = $2`, [
            INSERT_RECEIPT_NAMESPACE,
            tenant,
          ]);
          return rows as unknown as StoredReceipt[];
        }),
      write: (tenant, receipts) => host.withWriteClient((client) => writePostgresReceipts(client, tenant, receipts, 'replaced')),
      remove: async (tenant, receipts) => {
        await host.withWriteClient((client) =>
          client.query(
            `DELETE FROM ${POSTGRES_RECEIPTS} WHERE namespace = $1 AND tenant = $2
              AND (app, owner, key) IN (SELECT app, owner, key FROM ${POSTGRES_LISTED})`,
            [INSERT_RECEIPT_NAMESPACE, tenant, JSON.stringify(receipts)],
          ),
        );
      },
    };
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
