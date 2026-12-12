/**
 * SQLite transaction execution engine (`executeSqliteTransaction`), handling
 * `BEGIN IMMEDIATE`, schema-epoch attestation, write capture, scoped row/trigger
 * verification, operation draining, and rollback/unknown-outcome recovery.
 */
import type { DatabaseSync } from 'node:sqlite';
import { isPromise } from 'node:util/types';
import {
  ANSI_STYLE,
  type Adapter,
  type AggregateRequest,
  type AggregateResult,
  type CteRequest,
  type CteResult,
  type DeleteRequest,
  type DeleteResult,
  type Filter,
  type InsertRequest,
  type InsertResult,
  type NoteRequest,
  type QueryRequest,
  type QueryResult,
  type TellRequest,
  type UpdateRequest,
  type UpdateResult,
  type WriteTransaction,
  Refusal,
  TransactionOperations,
  TransactionOutcomeUnknown,
  gathered,
  isAtomicAdd,
  queueRecordLock,
} from './adapter.js';
import type { EpochCache } from './epochCache.js';
import { schemaFingerprint, transactionEpoch } from './sqliteHandles.js';
import { frozen, resolverKey, sqliteParams, toJsonSafe, withBytes } from './sqliteValues.js';
import { sqliteAllBigInts } from './sqlitePrepared.js';
import { scaleRows, scalesOf } from './sqliteDecimals.js';
import { createScopedReads } from './scoped/scopedReads.js';
import { scopedCommandInvoker } from './scoped/scopedCommandOperations.js';
import {
  createScopedTransaction,
  foreignKeyRefusal,
  isForeignKeyViolation,
  referencesStatement,
  wholeWithin,
} from './scoped/scopedTransaction.js';
import { readSqliteScopeCatalog, type SqliteScopeCatalog } from './scoped/sqliteScopeCatalog.js';
import type { TriggerAcceptance, TriggerChange } from './scoped/triggerProof.js';
import type { TriggerWitness } from './scoped/sqliteTriggerSession.js';
import { captureScopeCatalog, mapScopeCatalog } from '../shared/scopeCatalog.js';
import type { RowScope } from '../shared/rowScope.js';
import { isRuntimeTable } from '../shared/runtimeTables.js';
import { beginWriteCapture, committedWriteCapture, finishWriteCapture, type CaptureSource } from './writeCapture.js';
import type { JournalRun, SqliteTransactionJournal } from './storeHost.js';
import type { DatabaseSchema } from '../shared/schema.js';

export interface SqliteTransactionHost {
  readonly adapter: Adapter;
  readonly catalogCache: EpochCache<unknown>;
  isClosed(): boolean;
  writeHandle(): DatabaseSync;
  clearWriteHandle(handle: DatabaseSync): void;
  setTxEpoch(entry: { handle: DatabaseSync; epoch: string } | undefined, matching?: DatabaseSync): void;
  queueWrite<T>(work: () => Promise<T>): Promise<T>;
  captureSource(handle: DatabaseSync): CaptureSource;
  queryOn(request: QueryRequest, db: DatabaseSync): Promise<QueryResult>;
  countOn(table: string, filter: Filter | undefined, db: DatabaseSync): Promise<number>;
  aggregateOn(request: AggregateRequest, db: DatabaseSync): Promise<AggregateResult>;
  cteOn(request: CteRequest, db: DatabaseSync): Promise<CteResult>;
  readRows(text: string, params: readonly unknown[], raw: boolean, db: DatabaseSync): Promise<Record<string, unknown>[]>;
  insertNow(request: InsertRequest, handle: DatabaseSync, scoped: boolean): Promise<InsertResult>;
  removeNow(request: DeleteRequest, handle: DatabaseSync): Promise<DeleteResult>;
  updateNow(request: UpdateRequest, handle: DatabaseSync, scoped: boolean): Promise<UpdateResult>;
  insertManyNow(requests: readonly InsertRequest[], handle: DatabaseSync): InsertResult[];
  updateManyNow(requests: readonly UpdateRequest[], handle: DatabaseSync): UpdateResult[];
  lockRecordNow(request: DeleteRequest, handle: DatabaseSync): Promise<void>;
}

export async function executeSqliteTransaction<J, T>(
  host: SqliteTransactionHost,
  run: JournalRun<J | undefined, T>,
  journal: SqliteTransactionJournal<J> | undefined,
  scope?: RowScope,
  verify?: (db: DatabaseSync, catalog: SqliteScopeCatalog) => void,
  maintenance?: (db: DatabaseSync, operations: TransactionOperations, assertCurrent: () => void) => Promise<T>,
  ordinaryVerify?: () => void,
  bound?: RowScope,
  triggers?: TriggerAcceptance,
): Promise<T> {
  return host.queueWrite(async () => {
    /* Inside the queued step, not before it: an await ahead of queueWrite lets a write asked for later take its place in the
       queue, and a transaction asked for first must run first (row-scope-transaction.test.ts). */
    /* Loaded where a transaction uses them, not at startup: the keyed-effect judge for a scoped write (its database
       may hold keyed triggers), and the proof and its session witness where the App names triggers. */
    const effects = scope !== undefined ? await import('./scoped/triggerEffects.js') : undefined;
    const proving =
      scope !== undefined && triggers
        ? await Promise.all([import('./scoped/triggerProof.js'), import('./scoped/sqliteTriggerSession.js')])
        : undefined;
    const operations = new TransactionOperations();
    let write: DatabaseSync | undefined;
    let began = false;
    let commitAttempted = false;
    let witness: TriggerWitness | undefined;
    try {
      if (host.isClosed()) throw new Refusal('This adapter is closed.');
      write = host.writeHandle();
      write.exec('BEGIN IMMEDIATE');
      began = true;
      const handle = write;
      /* One statement for the epoch the whole transaction trusts: BEGIN
         IMMEDIATE holds the file's write lock, so no connection can change
         the schema until COMMIT, and what is cached under this epoch is
         what the transaction will see. */
      const meta = journal?.meta;
      const read = transactionEpoch(
        handle,
        meta && { table: meta.table, version: meta.version, ...(meta.storeId ? { storeId: meta.storeId } : {}) },
      );
      const epoch = read.epoch;
      /* A journal that names a meta row is attested once per epoch; one that does not, in every transaction. */
      if (journal && !meta) journal.attest(handle);
      if (meta && !(read.journal && host.catalogCache.get(epoch, `journal:${meta.name}`))) {
        journal!.attest(handle);
        host.catalogCache.set(epoch, `journal:${meta.name}`, true);
      }
      if (epoch !== undefined) host.setTxEpoch({ handle, epoch });
      // Separate from scoped verification: no physical scope catalog is
      // required, and ordinary CommandTransactionFailure outcomes remain.
      const verifyOrdinary = () => {
        if (!ordinaryVerify) return;
        if (!handle.isTransaction) throw new Refusal('The verified command transaction is no longer active.');
        const result = ordinaryVerify() as unknown;
        if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
        if (result !== undefined || !handle.isTransaction) throw new Refusal('Transaction verification must be synchronous.');
      };
      /* Beneath every facade, so a scoped writer, a command and an Undo
         record exactly as a Save does (history/recordHistory.ts). */
      const history = maintenance ? undefined : beginWriteCapture(host.adapter, host.captureSource(handle));
      const insert = (r: InsertRequest) => host.insertNow(r, handle, scope !== undefined);
      const remove = (r: DeleteRequest) => host.removeNow(r, handle);
      const update = (r: UpdateRequest) => host.updateNow(r, handle, scope !== undefined);
      let records: WriteTransaction = {
        query: (r) => host.queryOn(r, handle),
        count: (table, filter) => host.countOn(table, filter, handle),
        aggregate: (r) => host.aggregateOn(r, handle),
        cte: (r) => host.cteOn(r, handle),
        insert: history ? (r) => history.insert(r, insert) : insert,
        remove: history ? (r) => history.remove(r, remove) : remove,
        update: history ? (r) => history.update(r, update) : update,
        /* A batch only beneath the plain facade: a row scope proves each row's statement on its own. History still
           records each row, around the one statement (gathered). */
        ...(scope === undefined
          ? {
              insertMany: (rs: readonly InsertRequest[]) => {
                const many = async (rs: readonly InsertRequest[]) => host.insertManyNow(rs, handle);
                return history ? gathered(rs, (r, write) => history.insert(r, write), many) : many(rs);
              },
              updateMany: (rs: readonly UpdateRequest[]) => {
                const many = async (rs: readonly UpdateRequest[]) => {
                  if (rs.some((r) => Object.values(r.values ?? {}).some(isAtomicAdd))) {
                    const out: UpdateResult[] = [];
                    for (const r of rs) out.push(await host.updateNow(r, handle, false));
                    return out;
                  }
                  return host.updateManyNow(rs, handle);
                };
                return history ? gathered(rs, (r, write) => history.update(r, write), many) : many(rs);
              },
            }
          : {}),
      };
      let evidence: DatabaseSchema | undefined;
      let physicalCatalog: SqliteScopeCatalog | undefined;
      /* The schema the last whole verification saw (schemaFingerprint). Unset until one passes, and again while one
         runs, so a verification that threw is never taken as passed. */
      let settled: string | undefined;
      const fingerprint = verify ? schemaFingerprint(handle) : undefined;
      const verified = () => {
        if (!verify) return;
        if (!handle.isTransaction || !physicalCatalog) throw new Refusal('The verified transaction is no longer active.');
        settled = undefined;
        const result = verify(handle, physicalCatalog);
        if (isPromise(result)) void Promise.prototype.then.call(result, undefined, () => {});
        if (result !== undefined || !handle.isTransaction) throw new Refusal('Transaction verification must be synchronous.');
        settled = fingerprint!();
      };
      /* Around each operation, the whole verification only when the schema moved since the last one passed. It runs
         whole when the transaction opens and again before COMMIT, which is what decides; between, nothing a handler can
         ask for changes what it attests. BEGIN IMMEDIATE holds the write lock, so no other connection changes the main
         schema; an operation runs no DDL; and the attested rows (a store's meta row, a membership) are runtime tables a
         handler cannot write. A schema change on this handle all the same (a TEMP shadow, an index, a trigger) moves the
         fingerprint, and the next operation verifies whole and refuses before anything reaches COMMIT. Verifying whole
         around every operation read the catalog twice a call: with forty tables, 100 to 150 ms of a command's every
         database call (a field report). */
      const verifiedStep = () => {
        if (!verify) return;
        if (!handle.isTransaction || !physicalCatalog) throw new Refusal('The verified transaction is no longer active.');
        if (settled !== undefined && fingerprint!() === settled) return;
        verified();
      };
      if (scope !== undefined) {
        /* Its schema captured once here, so the evidence mapping below is the same object every write and is
           made once per schema rather than copied and checked twice a command (mapScopeCatalog). */
        const catalog = host.catalogCache.throughSync(epoch, resolverKey(effects?.resolveTriggerEffects), () => {
          const read = readSqliteScopeCatalog(handle, effects?.resolveTriggerEffects);
          return frozen({ ...read, schema: captureScopeCatalog(read.schema) });
        }) as SqliteScopeCatalog;
        physicalCatalog = catalog;
        journal?.admit?.(handle, catalog, scope);
        // Keep the complete physical graph for row/FK enforcement. Runtime
        // state is not command-handler evidence, and an incident edge may
        // not disappear merely because its endpoint belongs to the runtime.
        evidence = journal
          ? mapScopeCatalog(
              catalog.schema,
              new Map(catalog.schema.tables.filter((table) => !isRuntimeTable(table.id)).map((table) => [table.id, table.id])),
            )
          : captureScopeCatalog(catalog.schema);
        const scopedReads = (guard: boolean, within: RowScope = scope) =>
          createScopedReads(catalog.schema, within, ANSI_STYLE, async (sql, hint) => {
            const started = performance.now();
            const { rows: read, columns: described } = sqliteAllBigInts(handle, sql.text, sqliteParams(sql.params));
            /* A guard's row is what a check names rows by: the value as stored, never said with a decimal's scale
               (19.987 said as "19.99" named another row). Only what a person reads is said so. */
            const rows = guard
              ? read
              : scaleRows(
                  read,
                  described.map((c) => c.name),
                  scalesOf(described),
                );
            return {
              columns: described.map((column) => column.name),
              rows: rows.map((row) =>
                guard
                  ? Object.fromEntries(
                      Object.entries(row).map(([key, value]) => [
                        key,
                        typeof value === 'bigint' && value >= -9007199254740991n && value <= 9007199254740991n ? Number(value) : value,
                      ]),
                    )
                  : hint?.binary
                    ? withBytes(row)
                    : toJsonSafe(row),
              ),
              ms: Math.round(performance.now() - started),
              sql,
            };
          });
        /* What the triggers it accepts wrote is seen again by a session before COMMIT (sqliteTriggerSession.ts). */
        const seen = proving && !journal?.fixedRecords ? proving[1].sqliteTriggerWitness(handle, catalog.schema.tables) : undefined;
        witness = seen;
        const accepted = seen && {
          acceptance: {
            ...triggers!,
            changed: async (change: TriggerChange) => {
              seen.proven(change);
              // Kept and announced as the transaction's own writes are (writeCapture.ts).
              await history?.triggered?.(change);
              await triggers!.changed?.(change);
            },
          },
          scope,
          watch: seen.watch,
          prove: proving![0].createTriggerProof,
        };
        records = createScopedTransaction(
          catalog,
          records,
          scopedReads(false),
          scopedReads(true),
          undefined,
          bound && {
            reads: scopedReads(true, bound),
            whole: wholeWithin(scope, bound),
            references: async (fk, key) => {
              const statement = referencesStatement(catalog, fk, key, ANSI_STYLE);
              const [row] = await host.readRows(statement.text, statement.params, true, handle);
              return Number(row?.n ?? 0);
            },
          },
          // A public intake writes exactly its fixed rows; only a principal's own transaction counts its new parents in.
          journal?.fixedRecords ? undefined : { scope, reads: (within, guard) => scopedReads(guard, within) },
          // Triggers the App names, on a principal's own transaction: their effects proven per write (triggerProof.ts).
          accepted,
          scope,
          async (fk, key) => {
            const statement = referencesStatement(catalog, fk, key, ANSI_STYLE);
            const [row] = await host.readRows(statement.text, statement.params, true, handle);
            return Number(row?.n ?? 0);
          },
        );
        /* Each row the transaction's own statements write, told to the session after the statement and after the
           proof has said what its triggers reached: a trigger the proof did not reach that writes it again later is
           a change SQLite still calls direct. */
        if (seen) {
          const inner = records;
          records = {
            ...inner,
            insert: async (r) => {
              const result = await inner.insert(r);
              seen.wrote(r.table, result.key);
              return result;
            },
            update: async (r) => {
              const result = await inner.update(r);
              seen.wrote(r.table, r.key, r.values);
              return result;
            },
            remove: async (r) => {
              // Gone after the statement: its key as stored is read before it (sqliteTriggerSession.ts stored).
              const key = seen.stored(r.table, r.key);
              const result = await inner.remove(r);
              seen.wrote(r.table, key);
              return result;
            },
          };
        }
        if (journal?.fixedRecords) records = journal.fixedRecords(records);
      }
      verified();
      verifyOrdinary();
      const invoke = scopedCommandInvoker(operations, scope !== undefined, journal !== undefined, isRuntimeTable, verifiedStep);
      const out = maintenance
        ? await maintenance(handle, operations, verified)
        : await run(
            Object.freeze({
              // The scoped policy facade deliberately has no generic lock capability.
              ...(scope === undefined
                ? { lockRecord: (r: DeleteRequest) => queueRecordLock(operations, r, (request) => host.lockRecordNow(request, handle)) }
                : {}),
              query: (r: QueryRequest) => invoke(r, (r) => records.query(r)),
              count: (table: string, filter?: Filter) => invoke({ table, filter }, (r) => records.count(r.table, r.filter)),
              ...(records.aggregate ? { aggregate: (r: AggregateRequest) => invoke(r, (r) => records.aggregate!(r)) } : {}),
              ...(records.cte ? { cte: (r: CteRequest) => invoke(r, (r) => records.cte!(r)) } : {}),
              insert: (r: InsertRequest) => invoke(r, (r) => records.insert(r)),
              remove: (r: DeleteRequest) => invoke(r, (r) => records.remove(r)),
              update: (r: UpdateRequest) => invoke(r, (r) => records.update(r)),
              ...(scope === undefined && records.insertMany && records.updateMany
                ? {
                    insertMany: (rs: readonly InsertRequest[]) => invoke(rs, (rs) => records.insertMany!(rs)),
                    updateMany: (rs: readonly UpdateRequest[]) => invoke(rs, (rs) => records.updateMany!(rs)),
                  }
                : {}),
              // Beneath the row scope: the flows' command tells only of its own target, which it read through the scope.
              ...(history ? { tell: (r: TellRequest) => invoke(r, (r) => history.tell(r)) } : {}),
              ...(history?.noted ? { noted: (r: NoteRequest) => invoke(r, (r) => history.noted!(r)) } : {}),
            }),
            journal?.open(handle, operations, verify ? verifiedStep : undefined),
            evidence,
          );
      await operations.finish();
      witness?.settle();
      await finishWriteCapture(history);
      verified();
      verifyOrdinary();
      commitAttempted = true;
      try {
        write.exec('COMMIT');
      } catch (error) {
        /* A deferred foreign key the COMMIT found broken, in a scoped write: SQLite leaves the transaction open, so
           nothing committed (the ROLLBACK below ends it), and the refusal is a hidden parent's (foreignKeyRefusal). */
        if (scope === undefined || !isForeignKeyViolation(error) || !handle.isTransaction) throw error;
        commitAttempted = false;
        throw foreignKeyRefusal(error);
      }
      committedWriteCapture(history);
      return out;
    } catch (err) {
      await operations.finish().catch(() => {});
      witness?.close();
      let rolledBack = false;
      if (began) {
        try {
          write!.exec('ROLLBACK');
          rolledBack = true;
        } catch {
          /* A failed acknowledgement cannot establish the outcome. */
        }
      }
      const unknown = commitAttempted || (began && !rolledBack);
      if (write && (unknown || !began)) {
        // Never let queued writes inherit a transaction with an uncertain state.
        try {
          write!.close();
        } catch {
          /* Preserve the original failure. */
        }
        host.clearWriteHandle(write);
      }
      // The private verified owner composes native transaction outcomes like
      // ordinary tenant writes. Do not wrap its existing unknown marker in a
      // legacy command refusal merely because the outer rollback succeeded.
      if (journal && !verify) throw journal.failure(err, unknown ? 'unknown' : 'not_applied');
      if (unknown) throw new TransactionOutcomeUnknown(err);
      throw err;
    } finally {
      host.setTxEpoch(undefined, write);
    }
  });
}
