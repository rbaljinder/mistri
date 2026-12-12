/**
 * Transactional write execution for MySQL 8 / MariaDB.
 *
 * Acquires one dedicated writer connection from `MysqlPoolManager`, runs
 * `START TRANSACTION`, serializes operations through `TransactionOperations`,
 * commits on success, rolls back on any thrown error (including dry-run
 * rollbacks), and throws `TransactionOutcomeUnknown` if commit acknowledgment
 * is lost or rollback fails.
 */
import {
  TransactionOperations,
  TransactionOutcomeUnknown,
  queueRecordLock,
  type DeleteRequest,
  type Filter,
  type InsertRequest,
  type QueryRequest,
  type QueryResult,
  type UpdateRequest,
  type WriteTransaction,
} from './adapter.js';
import { markMysqlCleanRollback, type MysqlClient, type MysqlPoolManager, type MysqlQuery } from './mysqlPool.js';
import { noteWrite } from './replicas.js';
import {
  runMysqlInsert,
  runMysqlInsertMany,
  runMysqlLockRecord,
  runMysqlRemove,
  runMysqlUpdate,
  runMysqlUpdateMany,
  type MysqlWriteHost,
} from './mysqlWrites.js';

interface MysqlTransactionHost extends MysqlWriteHost {
  queryOn(client: MysqlQuery, request: QueryRequest): Promise<QueryResult>;
  countOn(client: MysqlQuery, table: string, filter?: Filter, limit?: number): Promise<number>;
}

/** Run `work` inside a MySQL `START TRANSACTION … COMMIT/ROLLBACK` block. */
export async function executeMysqlTransaction<T>(
  pools: MysqlPoolManager,
  host: MysqlTransactionHost,
  work: (tx: WriteTransaction) => Promise<T>,
): Promise<T> {
  return pools.withWriter(async (client: MysqlClient) => {
    const operations = new TransactionOperations(false);
    await client.query('START TRANSACTION');

    const tx: WriteTransaction = {
      lockRecord: (request: DeleteRequest) => queueRecordLock(operations, request, (req) => runMysqlLockRecord(host, req, client)),
      query: (request: QueryRequest) => operations.read(() => host.queryOn(client, request)),
      count: (table: string, filter?: Filter) => operations.read(() => host.countOn(client, table, filter)),
      insert: (request: InsertRequest) => operations.run(() => runMysqlInsert(host, request, client)),
      remove: (request: DeleteRequest) => operations.run(() => runMysqlRemove(host, request, client, true)),
      update: (request: UpdateRequest) => operations.run(() => runMysqlUpdate(host, request, client, true)),
      insertMany: (requests: readonly InsertRequest[]) => operations.run(() => runMysqlInsertMany(host, requests, client)),
      updateMany: (requests: readonly UpdateRequest[]) => operations.run(() => runMysqlUpdateMany(host, requests, client)),
    };

    let outcome: T;
    try {
      outcome = await work(tx);
      await operations.finish();
    } catch (error) {
      try {
        await operations.finish().catch(() => {});
        await client.query('ROLLBACK');
        markMysqlCleanRollback(client);
      } catch (rollbackError) {
        throw new TransactionOutcomeUnknown(rollbackError);
      }
      throw error;
    }

    try {
      await client.query('COMMIT');
    } catch (commitError) {
      throw new TransactionOutcomeUnknown(commitError);
    }
    noteWrite();
    return outcome;
  });
}
