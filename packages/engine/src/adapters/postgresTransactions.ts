/**
 * PostgreSQL transaction orchestration: plain, journaled, row-scoped and
 * runtime-maintenance transactions over a leased write client.
 *
 * Extracted from `postgres.ts` as a leaf module so `PostgresAdapter` owns
 * connection lifecycle, schema caching and SQL execution while this module
 * owns transaction framing (write-ahead opening, row locks, trigger proof,
 * rollback/commit outcome guarantees and clean-rollback pool reuse).
 */
import {
  POSTGRES_STYLE,
  buildWhere,
  Refusal,
  TransactionOperations,
  queueRecordLock,
  TransactionOutcomeUnknown,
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
  type SqlFragment,
  type TellRequest,
  type UpdateRequest,
  type UpdateResult,
  type WriteTransaction,
} from './adapter.js';
import {
  createScopedTransaction,
  foreignKeyRefusal,
  isForeignKeyViolation,
  referencesStatement,
  wholeWithin,
} from './scoped/scopedTransaction.js';
import type { TriggerAcceptance, TriggerChange } from './scoped/triggerProof.js';
import {
  attestPostgresTriggers,
  hierarchyRecheck,
  joinedHierarchy,
  postgresTriggerAttestation,
  readPostgresScopeCatalog,
  triggerAttestationFailed,
  type PostgresScopeCatalog,
} from './scoped/postgresScopeCatalog.js';
import { captureScopeCatalog, mapScopeCatalog } from '../shared/scopeCatalog.js';
import * as batchWrites from './postgresBatchWrites.js';
import { isRuntimeRelation, qualified, withBytes, toJsonSafe } from './postgresValues.js';
import type { JournalRun, PostgresTransactionJournal } from './storeHost.js';
import type { DatabaseSchema, TableMeta } from '../shared/schema.js';
import { markCleanRollback, type PgConnectionManager, type PgQuery } from './postgresPool.js';
import {
  aheadReport,
  beforeCommit,
  behindWrite,
  generationOf,
  heldAhead,
  redoWithoutAhead,
  sendsAhead,
  waitsAhead,
  RolledBackAtCommit,
  transactionHandle,
} from './postgresTransactionHandle.js';
import { snapshotRead, withoutSnapshotRead } from './snapshotRead.js';
import { SCOPED_SESSION, snapshotHandles, verifierPin, type PostgresTransactionVerifier } from './postgresTransactionOpening.js';
import { withoutWriteAhead, writeAhead, type WriteAhead } from './writeAhead.js';
import { KeyRows } from './scoped/keyRows.js';
import {
  PLAIN_SCOPE,
  catalogId,
  heldLocks,
  heldRows,
  lockKey,
  plainStatement,
  reportWriteAhead,
  rowLockKey,
  rowLockStatement,
  scopedStatement,
  aheadsFailed,
  sendPlainAhead,
  sendWriteAhead,
} from './postgresWriteAhead.js';
import type { EpochCache } from './epochCache.js';
import { snapshotRowScope, type RowScope } from '../shared/rowScope.js';
import { createScopedReads } from './scoped/scopedReads.js';
import { scopedCommandInvoker } from './scoped/scopedCommandOperations.js';
import type { WriteLanes } from './writeLanes.js';

interface PostgresHistoryWrites extends Pick<
  WriteTransaction,
  'insert' | 'update' | 'remove' | 'tell' | 'noted' | 'insertMany' | 'updateMany'
> {
  finish(): Promise<void>;
  committed(): void;
  /** A row an accepted trigger changed (writeCapture.ts). */
  triggered(change: TriggerChange): Promise<void>;
}

export interface PostgresTransactionHost {
  readonly owner: object;
  readonly connections: PgConnectionManager;
  readonly writes: WriteLanes;
  readonly txEpochs: WeakMap<PgQuery, string>;
  readonly catalogCache: EpochCache<unknown>;
  readonly rowSecurity: Readonly<{ role: string; force: boolean; bypass: boolean }> | undefined;
  watched<T>(work: Promise<T>): Promise<T>;
  schema(): Promise<DatabaseSchema>;
  openWrite(
    write: PgQuery,
    options: { lock?: readonly string[]; pin?: string; digest?: boolean; session?: string; sent?: () => void },
    began: () => void,
  ): Promise<{ epoch?: string }>;
  attestJournal(write: PgQuery, journal: PostgresTransactionJournal<unknown>): Promise<void>;
  describeScoped(db: PgQuery): Promise<DatabaseSchema>;
  tenantSet(tenant: string | null | undefined, method: string): string;
  historyWrites(
    write: PgQuery,
    base: Pick<WriteTransaction, 'insert' | 'update' | 'remove' | 'insertMany' | 'updateMany'>,
    query?: (request: QueryRequest) => Promise<QueryResult>,
  ): PostgresHistoryWrites;
  lockRecordNow(request: DeleteRequest, write: PgQuery): Promise<void>;
  queryOn(request: QueryRequest, db: PgQuery): Promise<QueryResult>;
  countOn(table: string, filter: Filter | undefined, db: PgQuery): Promise<number>;
  aggregateOn(request: AggregateRequest, db: PgQuery): Promise<AggregateResult>;
  cteOn(request: CteRequest, db: PgQuery): Promise<CteResult>;
  insertNow(request: InsertRequest, write: PgQuery, read?: PgQuery, scoped?: boolean): Promise<InsertResult>;
  removeNow(request: DeleteRequest, write: PgQuery, read?: PgQuery): Promise<DeleteResult>;
  updateNow(request: UpdateRequest, write: PgQuery, read?: PgQuery): Promise<UpdateResult>;
  insertManyNow(requests: readonly InsertRequest[], write: PgQuery, scoped?: boolean): Promise<InsertResult[]>;
  updateManyNow(requests: readonly UpdateRequest[], write: PgQuery): Promise<UpdateResult[]>;
}

/**
 * Begin an unscoped write transaction with what it was told it opens with
 * (writeAhead.ts) behind its BEGIN, as a scoped one does (sendWriteAhead):
 * the journal's receipt lookup, and for each target its lock and its whole
 * row, kept to answer the transaction's reads of it by key (keyRows.ts) —
 * the command's own read of its target, its handler's, the history
 * capture's before image.
 */
async function openPlain(
  host: PostgresTransactionHost,
  write: PgQuery,
  schema: DatabaseSchema | undefined,
  journal: PostgresTransactionJournal<unknown> | undefined,
  hint: WriteAhead | undefined,
  began: () => void,
): Promise<(request: QueryRequest) => Promise<QueryResult>> {
  const keyRows = new KeyRows(() => generationOf(write));
  let aheads: Promise<unknown>[] = [];
  await host.openWrite(
    write,
    schema && hint ? { sent: () => void (aheads = sendPlainAhead(host.owner, write, schema, keyRows, journal, hint)) } : {},
    began,
  );
  if (aheads.length && (await aheadsFailed(aheads))) {
    redoWithoutAhead(write);
    keyRows.forget();
    // Its ROLLBACK lets go of every lock it held.
    heldLocks.delete(write);
    heldRows.delete(write);
    await write.query('ROLLBACK');
    await host.openWrite(write, {}, began);
  }
  const plain = (request: QueryRequest) => host.queryOn(request, write);
  if (!schema || !aheads.length) return plain;
  /* A table is asked for bare (`task`) or by its id (`public.task`), as assertPostgresTable reads either: the kept
     rows are filed under the id, and a read asked in its turn is sent as it was asked. */
  const asked = new WeakMap<QueryRequest, QueryRequest>();
  const kept = keyRows.over(
    { query: (request) => plain(asked.get(request) ?? request) },
    PLAIN_SCOPE,
    schema,
    (request) => plainStatement(request),
    (row, request) => (request.binary ? withBytes : toJsonSafe)(row),
    false,
    /* A row the opening locked FOR UPDATE cannot move until this transaction ends: read by key after a write of
       the transaction's own has dropped what was kept of it, it is read whole once, and the reads of it that follow
       (the machine's columns, the history capture's before image) are answered from that read, as a scoped
       transaction's are (keyRows.ts, `widen`). The driver's own rows, formatted as each read asks. */
    {
      held: (table, key) => heldRows.get(write)?.has(lockKey(...rowLockStatement(table, key))) === true,
      reads: {
        query: async (request) => {
          const sql = plainStatement(request)!;
          const result = await write.query(sql.text, sql.params);
          return { columns: result.fields.map((field) => field.name), rows: result.rows, ms: 0, sql };
        },
      },
    },
  ).query;
  return (request) => {
    const id = typeof request?.table === 'string' ? catalogId(request.table) : request?.table;
    if (id === request?.table) return kept(request);
    const named = { ...request, table: id };
    asked.set(named, request);
    return kept(named);
  };
}

/** A plain write transaction in the lanes `lane` names. */
export async function runPostgresTransact<T>(
  host: PostgresTransactionHost,
  lane: readonly string[],
  run: (tx: WriteTransaction) => Promise<T>,
): Promise<T> {
  const hint = writeAhead();
  const snapshot = snapshotRead();
  const schema = hint ? await host.schema().catch(() => undefined) : undefined;
  return host.watched(
    host.writes.run(lane, () =>
      host.connections.withWriteClient(async (leased) => {
        // Its own handle, as a journal's: what it was told leaves behind its BEGIN, and writes nothing reads with its COMMIT.
        // A writer that pipelines sends reads asked together in one flight (TransactionOperations.read).
        const write = transactionHandle(leased, host.owner),
          operations = new TransactionOperations(sendsAhead(write));
        if (snapshot) snapshotHandles.add(write);
        let began = false;
        let commitAttempted = false;
        let committed = false;
        try {
          const reads = await openPlain(host, write, schema, undefined, hint, () => {
            began = true;
          });
          const writes = host.historyWrites(
            write,
            {
              insert: (r) => host.insertNow(r, write, write),
              remove: (r) => host.removeNow(r, write, write),
              update: (r) => host.updateNow(r, write, write),
              insertMany: (rs) => host.insertManyNow(rs, write),
              updateMany: (rs) => host.updateManyNow(rs, write),
            },
            reads,
          );
          // The transaction's own work runs without the hint: a transaction it opens is not this one.
          const out = await withoutWriteAhead(() =>
            withoutSnapshotRead(() =>
              run({
                lockRecord: (r) => queueRecordLock(operations, r, (request) => host.lockRecordNow(request, write)),
                query: (r) => operations.read(() => reads(r)),
                count: (table, filter) => operations.read(() => host.countOn(table, filter, write)),
                aggregate: (r) => operations.read(() => host.aggregateOn(r, write)),
                cte: (r) => operations.read(() => host.cteOn(r, write)),
                insert: (r) => operations.run(() => writes.insert(r)),
                remove: (r) => operations.run(() => writes.remove(r)),
                update: (r) => operations.run(() => writes.update(r)),
                ...batchWrites.batchesThrough(writes, (work) => operations.run(work)),
                ...(writes.tell ? { tell: (r: TellRequest) => operations.run(() => writes.tell!(r)) } : {}),
                ...(writes.noted ? { noted: (r: NoteRequest) => operations.run(() => writes.noted!(r)) } : {}),
              }),
            ),
          );
          await operations.finish();
          await writes.finish();
          commitAttempted = true;
          await write.query('COMMIT');
          committed = true;
          writes.committed();
          return out;
        } catch (err) {
          await operations.finish().catch(() => {});
          let rolledBack = false;
          if (began) {
            try {
              await write.query('ROLLBACK');
              rolledBack = true;
            } catch {
              /* A failed acknowledgement cannot establish the outcome. */
            }
          }
          // A write sent with the COMMIT failed and the server answered it as a ROLLBACK: nothing committed.
          if (err instanceof RolledBackAtCommit) throw err.cause;
          // withWriteClient destroys on any uncertain failure (failed BEGIN,
          // attempted COMMIT, or unacknowledged ROLLBACK); a confirmed pre-COMMIT
          // ROLLBACK returns the idle connection to the pool.
          if (commitAttempted || (began && !rolledBack)) throw new TransactionOutcomeUnknown(err);
          if (began && rolledBack) markCleanRollback(leased);
          throw err;
        } finally {
          host.txEpochs.delete(write);
          reportWriteAhead(aheadReport(write), committed);
        }
      }),
    ),
  );
}

/** An unscoped journaled transaction (ordinary command or public placement). */
export async function runPostgresOrdinaryJournalTransaction<J, T>(
  host: PostgresTransactionHost,
  journal: PostgresTransactionJournal<J>,
  run: JournalRun<J, T>,
  verify?: () => Promise<void>,
): Promise<T> {
  /* The command host supplies target and receipt lanes through inWriteLanes.
     Extra records discovered inside the handler still rely on row locks and
     compare-and-set, as they do across processes. */
  const hint = writeAhead();
  const snapshot = snapshotRead();
  const schema = hint ? await host.schema().catch(() => undefined) : undefined;
  return host.watched(
    host.writes.run([], () =>
      host.connections.withWriteClient(async (leased) => {
        // Its own handle, as a scoped transaction's: writes nothing reads leave with its COMMIT (beforeCommit).
        // A writer that pipelines sends reads asked together in one flight (TransactionOperations.read).
        const write = transactionHandle(leased, host.owner),
          operations = new TransactionOperations(sendsAhead(write));
        if (snapshot) snapshotHandles.add(write);
        let began = false;
        let commitAttempted = false;
        let committed = false;
        try {
          const reads = await openPlain(host, write, schema, journal as PostgresTransactionJournal<unknown>, hint, () => {
            began = true;
          });
          await host.attestJournal(write, journal);
          if (verify) await verify();
          const writes = host.historyWrites(
            write,
            {
              insert: (r) => host.insertNow(r, write, write),
              remove: (r) => host.removeNow(r, write, write),
              update: (r) => host.updateNow(r, write, write),
              insertMany: (rs) => host.insertManyNow(rs, write),
              updateMany: (rs) => host.updateManyNow(rs, write),
            },
            reads,
          );
          const records: WriteTransaction = {
            lockRecord: (r) => queueRecordLock(operations, r, (request) => host.lockRecordNow(request, write)),
            query: (r) => operations.read(() => reads(r)),
            count: (table, filter) => operations.read(() => host.countOn(table, filter, write)),
            aggregate: (r) => operations.read(() => host.aggregateOn(r, write)),
            cte: (r) => operations.read(() => host.cteOn(r, write)),
            insert: (r) => operations.run(() => writes.insert(r)),
            remove: (r) => operations.run(() => writes.remove(r)),
            update: (r) => operations.run(() => writes.update(r)),
            ...batchWrites.batchesThrough(writes, (work) => operations.run(work)),
            ...(writes.tell ? { tell: (r: TellRequest) => operations.run(() => writes.tell!(r)) } : {}),
            ...(writes.noted ? { noted: (r: NoteRequest) => operations.run(() => writes.noted!(r)) } : {}),
          };
          // The transaction's own work runs without the hint: a transaction it opens is not this one.
          const out = await withoutWriteAhead(() =>
            withoutSnapshotRead(() => run(Object.freeze(records), journal.open(write, operations))),
          );
          await operations.finish();
          await writes.finish();
          if (verify) {
            // All storage work precedes the final native observation. No further
            // asynchronous work is allowed here except the COMMIT itself. Separate
            // auth/business databases still do not provide atomic revocation.
            await verify();
          }
          commitAttempted = true;
          await write.query('COMMIT');
          committed = true;
          writes.committed();
          return out;
        } catch (error) {
          await operations.finish().catch(() => {});
          let rolledBack = false;
          if (began) {
            try {
              await write.query('ROLLBACK');
              rolledBack = true;
            } catch {
              /* A failed acknowledgement cannot establish the outcome. */
            }
          }
          // A write sent with the COMMIT failed and the COMMIT rolled back: nothing committed, and its failure is what is said.
          if (error instanceof RolledBackAtCommit) throw journal.failure(error.cause, 'not_applied');
          const unknown = commitAttempted || (began && !rolledBack);
          if (!unknown && began && rolledBack) markCleanRollback(leased);
          throw journal.failure(error, unknown ? 'unknown' : 'not_applied');
        } finally {
          host.txEpochs.delete(write);
          reportWriteAhead(aheadReport(write), committed);
        }
      }),
    ),
  );
}

/**
 * Scoped records and, for a command, the durable journal and fresh catalog
 * evidence in one transaction. The journal is attested before the catalog
 * is read, so an unmigrated layout refuses before any lock is taken.
 */
export async function runPostgresScopedTransact<J, T>(
  host: PostgresTransactionHost,
  scope: RowScope,
  journal: PostgresTransactionJournal<J> | undefined,
  run: JournalRun<J | undefined, T>,
  verify?: PostgresTransactionVerifier,
  bound?: RowScope,
  triggers?: TriggerAcceptance,
  tenant?: string | null,
  method = 'journalTransaction',
): Promise<T> {
  // Said before the transaction is queued: a tenant that cannot be set refuses with nothing begun.
  const session = SCOPED_SESSION + host.tenantSet(tenant, method);
  /* The proof is loaded where a transaction accepts triggers, not at startup; and awaited in the transaction's turn,
     not before it is queued: a write asked after this one would otherwise take its turn while the module loads. */
  const loading = triggers && !journal?.fixedRecords ? import('./scoped/triggerProof.js') : undefined;
  loading?.catch(() => {}); // Rejected or not, it is awaited in its turn below.
  // This transaction's own handle: what its verifier learns is kept on it, never on the pooled client.
  /* No lane: every target is taken FOR UPDATE and every parent FOR SHARE
     before it is checked (below), which is what orders two of these
     across connections, in this process as across pods. */
  const hint = writeAhead();
  const snapshot = snapshotRead();
  return host.writes.run([], () =>
    host.connections.withWriteClient(async (leased) => {
      const proving = await loading;
      // A writer that pipelines sends reads asked together in one flight (TransactionOperations.read).
      const write = transactionHandle(leased, host.owner),
        operations = new TransactionOperations(sendsAhead(write));
      if (snapshot) snapshotHandles.add(write);
      let began = false;
      let commitAttempted = false;
      let committed = false;
      // The proof of the validation-only triggers this transaction's writes fired, read again (attestPostgresTriggers).
      let attest: (() => Promise<void>) | undefined;
      try {
        /* The scope catalog is kept per set of scoped tables under the epoch;
         the tables it pinned last time are pinned in the message that reads
         the epoch, so a hit asks the catalog nothing (openWrite). */
        const scopeKey = `scope:${Object.keys(scope).sort().join('\u0000')}`;
        const peeked = host.catalogCache.peek(scopeKey)?.value as PostgresScopeCatalog | undefined;
        const pinned = peeked?.pinned;
        const pin = verifierPin(verify);
        /* What the transaction opens with leaves behind its BEGIN, in the
           same round trip (writeAhead.ts): the verifier's fence, the
           journal's receipt lookup, each target's lock and row. Each answers
           the identical statement once when the transaction asks it, and a
           target's row answers its reads by key (keyRows.ts). */
        const keyRows = new KeyRows(() => generationOf(write));
        // The rows whose locks were sent ahead, held from the moment their answers came back (sendWriteAhead), with what each lock said.
        const lockedAhead = new Map<string, { text: string; values: unknown[] }>();
        let aheads: Promise<unknown>[] = [];
        const opening = { lock: pinned, pin, digest: true, session };
        let opened = await host.openWrite(
          write,
          {
            ...opening,
            sent: () => void (aheads = sendWriteAhead(host.owner, write, scope, peeked, keyRows, journal, verify, hint, lockedAhead)),
          },
          () => {
            began = true;
          },
        );
        if (aheads.length && (await aheadsFailed(aheads))) {
          /* One failed, which aborted the transaction before anything took
             an answer: it begins again without them. Rare, and counted. */
          lockedAhead.clear();
          redoWithoutAhead(write);
          began = false;
          await write.query('ROLLBACK');
          opened = await host.openWrite(write, opening, () => {
            began = true;
          });
        }
        if (journal) await host.attestJournal(write, journal);
        const catalog =
          (host.catalogCache.get(opened.epoch, scopeKey) as PostgresScopeCatalog | undefined) ??
          host.catalogCache.set(
            opened.epoch,
            scopeKey,
            await readPostgresScopeCatalog(write, scope, (db) => host.describeScoped(db), host.rowSecurity),
          );
        // Rows read under another epoch's catalog answer nothing: the statements sent ahead were built from it.
        if (catalog !== peeked) {
          keyRows.forget();
          lockedAhead.clear();
        }
        const described = () => host.describeScoped(write);
        // The epoch is passed only when it was read after the verifier's own pin: then it vouches for what that pin holds.
        if (verify) await verify(write, catalog, described, pin !== undefined ? host.txEpochs.get(write) : undefined);
        if (journal?.admit) await journal.admit(write, catalog, scope);
        // Runtime state is not command-handler evidence; the complete graph
        // stays behind for row/FK enforcement exactly as on SQLite.
        const evidence = journal
          ? mapScopeCatalog(
              catalog.schema,
              new Map(catalog.schema.tables.filter((table) => !isRuntimeRelation(table.id)).map((table) => [table.id, table.id])),
            )
          : captureScopeCatalog(catalog.schema);
        // Guards keep the stored scalars: a bytea's byte-count label is
        // not a key, and a numeric's text is exactly its value.
        const formatted = (guard: boolean, binary: boolean | undefined) => (row: Record<string, unknown>) =>
          guard ? { ...row } : binary ? withBytes(row) : toJsonSafe(row);
        // Row locks this transaction holds: a lock is held to its end, so a row taken once is not taken again.
        const held = new Map<string, 'UPDATE' | 'SHARE'>();
        /* Whether this transaction holds a row FOR UPDATE: taken in its turn, or sent ahead behind the BEGIN. Such a
           row cannot move until the transaction ends, so a read of it by key may be kept to answer the reads after
           it (keyRows.ts, `widen`) until the transaction changes something of its own. */
        const holds = (table: TableMeta, key: Readonly<Record<string, string | number>>) => {
          const pk = table.columns.filter((column) => column.primaryKey).map((column) => column.name);
          const at = rowLockKey(table, { groups: [pk.map((column) => ({ column, op: '=' as const, value: key[column] }))] });
          if (held.get(at) === 'UPDATE') return true;
          const ahead = lockedAhead.get(at);
          if (ahead) heldAhead(write, ahead);
          return !!ahead;
        };
        const executor = (guard: boolean) => async (sql: SqlFragment, hint?: { binary?: true }) => {
          const started = performance.now();
          const result = await write.query(sql.text, sql.params);
          return {
            columns: result.fields.map((field) => field.name),
            rows: result.rows.map(formatted(guard, hint?.binary)),
            ms: Math.round(performance.now() - started),
            sql,
          };
        };
        /* Each scope this transaction reads under, checked against its catalog once. A command's scope arrives as
           a copy (captureRowScope), which no check has seen, and every scoped reader and statement checked it
           again in full: eleven times in one prepare. Checked here, each finds it checked (rowScope.ts). The rows
           kept by key are kept under the scope as given, the one the statements sent ahead were keyed by
           (keyRows.ts names a scope by its object), so that is the one they are asked under. */
        const checkedScopes = new WeakMap<RowScope, RowScope>();
        const checkedScope = (given: RowScope) => {
          let checked = checkedScopes.get(given);
          if (!checked) checkedScopes.set(given, (checked = snapshotRowScope(catalog.schema, given)));
          return checked;
        };
        const scopedReads = (guard: boolean, given: RowScope = scope, within = checkedScope(given)) =>
          keyRows.over(
            createScopedReads(catalog.schema, within, POSTGRES_STYLE, executor(guard), guard),
            given,
            catalog.schema,
            (request) => scopedStatement(catalog.schema, within, request),
            (row, request) => formatted(guard, request.binary)(row),
            guard,
            guard ? undefined : { held: holds, reads: createScopedReads(catalog.schema, within, POSTGRES_STYLE, executor(true)) },
          );
        const lock = (mode: 'UPDATE' | 'SHARE') => async (table: TableMeta, filter: Filter) => {
          // A parent the role cannot update cannot be held; its FK's own KEY
          // SHARE still stops deletion, and the visibility check is one read.
          if (!catalog.lockable.has(table.id)) {
            if (mode === 'UPDATE') throw new Refusal('This operation is not available in the current row scope.');
            return;
          }
          const at = rowLockKey(table, filter);
          const had = held.get(at);
          if (had === 'UPDATE' || had === mode) return;
          // A parent is held by the key its reference names as the foreign key compares it (Condition.equality).
          const where = buildWhere(filter, POSTGRES_STYLE, 1, undefined, undefined, undefined, undefined, mode === 'SHARE');
          const text = `SELECT 1 FROM ${qualified(table)}${where.text} FOR ${mode}`;
          /* Sent ahead behind the BEGIN and granted, its answer since dropped by a write of the transaction's own:
             the row is held all the same, to the transaction's end. While that answer still waits, asking takes it. */
          const ahead = lockedAhead.get(at);
          if (ahead && !waitsAhead(write, { text, values: where.params })) {
            heldAhead(write, ahead);
            held.set(at, 'UPDATE');
            return;
          }
          await write.query(text, where.params);
          held.set(at, mode);
        };
        /* The capture's read of the row it keeps a before image of, unscoped as an unscoped transaction's: answered
           from the whole row sent ahead for it (sendWriteAhead) while nothing has moved since, else in its turn. */
        const captureAsked = new WeakMap<QueryRequest, QueryRequest>();
        const captureReads = keyRows.over(
          { query: (request: QueryRequest) => host.queryOn(captureAsked.get(request) ?? request, write) },
          PLAIN_SCOPE,
          catalog.schema,
          (request) => plainStatement(request),
          (row, request) => (request.binary ? withBytes : toJsonSafe)(row),
          false,
        ).query;
        const writes = host.historyWrites(
          write,
          {
            insert: (r) => host.insertNow(r, write, write, true),
            remove: (r) => host.removeNow(r, write, write),
            update: (r) => host.updateNow(r, write, write),
            // The row scope proves a batch's rows as it proves one row's, around the one statement (scopedTransaction.ts).
            insertMany: (rs) => host.insertManyNow(rs, write, true),
            updateMany: (rs) => host.updateManyNow(rs, write),
          },
          // Filed under the table's id, as the rows sent ahead are; a read asked in its turn is sent as it was asked.
          (request) => {
            if (typeof request?.table !== 'string' || catalogId(request.table) === request.table) return captureReads(request);
            const named = { ...request, table: catalogId(request.table) };
            captureAsked.set(named, request);
            return captureReads(named);
          },
        );
        // The tables whose validation-only triggers a write of this transaction fired: their proof is read again before COMMIT.
        const relied = new Set<string>();
        // The tables this transaction's writes targeted: whether one joined a hierarchy is read again with the COMMIT.
        const written = new Set<string>();
        attest = () => attestPostgresTriggers(write, catalog, relied);
        let records = createScopedTransaction(
          catalog,
          {
            query: (r) => host.queryOn(r, write),
            count: (table, filter) => host.countOn(table, filter, write),
            insert: writes.insert,
            remove: writes.remove,
            update: writes.update,
            ...(writes.insertMany && writes.updateMany ? { insertMany: writes.insertMany, updateMany: writes.updateMany } : {}),
          },
          scopedReads(false),
          scopedReads(true),
          {
            target: lock('UPDATE'),
            parent: lock('SHARE'),
            behind: (table, ride) => {
              const q = qualified(table);
              return behindWrite(write, (t) => t.startsWith(`UPDATE ${q} `) || t.startsWith(`INSERT INTO ${q} `), ride);
            },
            together: sendsAhead(write),
            relied: (table) => void relied.add(table.id),
            written: (table) => void written.add(table.id),
          },
          bound && {
            reads: scopedReads(true, bound),
            whole: wholeWithin(scope, bound),
            references: async (fk, key) => {
              const statement = referencesStatement(catalog, fk, key, POSTGRES_STYLE);
              return Number((await write.query(statement.text, statement.params)).rows[0]?.n ?? 0);
            },
          },
          // A public intake writes exactly its fixed rows; only a principal's own transaction counts its new parents in.
          journal?.fixedRecords ? undefined : { scope, reads: (within, guard) => scopedReads(guard, within) },
          // Triggers the App names, on a principal's own transaction: their effects proven per write (triggerProof.ts).
          triggers && proving
            ? {
                prove: proving.createTriggerProof,
                acceptance: {
                  ...triggers,
                  // Kept and announced as the transaction's own writes are (writeCapture.ts).
                  changed: async (change: TriggerChange) => {
                    await writes.triggered(change);
                    await triggers.changed?.(change);
                  },
                },
                scope,
              }
            : undefined,
          scope,
          async (fk, key) => {
            const statement = referencesStatement(catalog, fk, key, POSTGRES_STYLE);
            return Number((await write.query(statement.text, statement.params)).rows[0]?.n ?? 0);
          },
        );
        if (journal?.fixedRecords) records = journal.fixedRecords(records);
        const invoke = scopedCommandInvoker(operations, true, journal !== undefined, isRuntimeRelation);
        // The transaction's own work runs without the hint: a transaction it opens is not this one.
        const out = await withoutWriteAhead(() =>
          withoutSnapshotRead(() =>
            run(
              Object.freeze({
                // The scoped policy facade deliberately has no generic lock capability.
                query: (r: QueryRequest) => invoke(r, (r) => records.query(r), true),
                count: (table: string, filter?: Filter) => invoke({ table, filter }, (r) => records.count(r.table, r.filter), true),
                ...(records.aggregate ? { aggregate: (r: AggregateRequest) => invoke(r, (r) => records.aggregate!(r), true) } : {}),
                ...(records.cte ? { cte: (r: CteRequest) => invoke(r, (r) => records.cte!(r), true) } : {}),
                insert: (r: InsertRequest) => invoke(r, (r) => records.insert(r)),
                remove: (r: DeleteRequest) => invoke(r, (r) => records.remove(r)),
                update: (r: UpdateRequest) => invoke(r, (r) => records.update(r)),
                ...(records.insertMany && records.updateMany
                  ? {
                      insertMany: (rs: readonly InsertRequest[]) => invoke(rs, (rs) => records.insertMany!(rs)),
                      updateMany: (rs: readonly UpdateRequest[]) => invoke(rs, (rs) => records.updateMany!(rs)),
                    }
                  : {}),
                // Beneath the row scope: the flows' command tells only of its own target, which it read through the scope.
                ...(writes.tell ? { tell: (r: TellRequest) => invoke(r, (r) => writes.tell!(r)) } : {}),
                ...(writes.noted ? { noted: (r: NoteRequest) => invoke(r, (r) => writes.noted!(r)) } : {}),
              }),
              journal?.open(write, operations),
              evidence,
            ),
          ),
        );
        await operations.finish();
        await writes.finish();
        if (verify) await verify(write, catalog, described);
        const triggerCheck = postgresTriggerAttestation(catalog, relied);
        // A target's triggers may write any writable table (triggerEffects.ts); recheck hierarchies on those and referenced parents.
        const reached = [...written].some((id) => catalog.triggered?.has(id))
          ? [...written, ...catalog.writable, ...(catalog.triggered?.keys() ?? [])]
          : written;
        const wrote = new Set(reached);
        const recheck = hierarchyRecheck(
          reached,
          catalog.schema.foreignKeys
            .filter((fk) => wrote.has(fk.from.table) && !catalog.inheritanceParents?.has(fk.to.table))
            .map((fk) => fk.to.table),
        );
        const tail = [triggerCheck, recheck].filter((stmt): stmt is NonNullable<typeof stmt> => stmt !== undefined);
        if (tail.length && !beforeCommit(write, tail)) {
          if (relied.size) await attestPostgresTriggers(write, catalog, relied);
          if (recheck)
            await write.query(recheck.text, recheck.values).catch((error: unknown) => {
              throw joinedHierarchy(error) ?? error;
            });
        }
        commitAttempted = true;
        try {
          await write.query('COMMIT');
        } catch (error) {
          // A pipelined trigger attestation or hierarchy recheck failed: the server answered COMMIT as a ROLLBACK.
          const tailed =
            error instanceof RolledBackAtCommit ? (triggerAttestationFailed(error.cause) ?? joinedHierarchy(error.cause)) : undefined;
          if (tailed) {
            commitAttempted = false;
            throw tailed;
          }
          // A deferred foreign key the COMMIT found broken: nothing committed, refusal is a hidden parent's.
          if (!isForeignKeyViolation(error)) throw error;
          commitAttempted = false;
          throw foreignKeyRefusal(error);
        }
        committed = true;
        writes.committed();
        return out;
      } catch (err) {
        await operations.finish().catch(() => {});
        let rolledBack = false;
        if (began) {
          try {
            await write.query('ROLLBACK');
            rolledBack = true;
          } catch {
            /* A failed acknowledgement cannot establish the outcome. */
          }
        }
        /* A write sent with the COMMIT failed, and the server answered the
           COMMIT as a ROLLBACK: nothing committed, and that write's failure is
           what is said. */
        const refused = err instanceof RolledBackAtCommit;
        let failure = refused ? err.cause : err;
        /* A write that fired a trigger proven validation-only failed, and what the trigger raised is in its error,
           said to the caller. A trigger's function can be replaced without a lock on its table: replaced since the
           proof, it raised whatever its replacement read. So the proof is read again, once the transaction is
           rolled back, before that error is said; changed, the write is refused instead. */
        const reattested = rolledBack && Boolean(attest) && !(failure instanceof Refusal);
        if (reattested)
          failure = await attest!().then(
            () => failure,
            (refusal: unknown) => refusal,
          );
        // withWriteClient destroys the client on any uncertain failure;
        // a confirmed pre-COMMIT ROLLBACK with no trigger re-attestation returns idle.
        const unknown = !refused && (commitAttempted || (began && !rolledBack));
        if (!unknown && !refused && !commitAttempted && began && rolledBack && !reattested) markCleanRollback(leased);
        // The verified owner composes native outcomes itself, as on SQLite.
        if (journal && !verify) throw journal.failure(failure, unknown ? 'unknown' : 'not_applied');
        if (unknown) throw new TransactionOutcomeUnknown(failure);
        throw failure;
      } finally {
        reportWriteAhead(aheadReport(write), committed);
      }
    }),
  );
}

/**
 * Internal runtime-owner composition, deliberately absent from Adapter: the
 * PostgreSQL counterpart of `SqliteAdapter.runtimeMaintenanceTransaction`.
 */
export async function runPostgresRuntimeMaintenanceTransaction<T>(
  host: PostgresTransactionHost,
  verify: (client: PgQuery) => Promise<void>,
  run: (client: PgQuery, operations: TransactionOperations, assertCurrent: () => void) => Promise<T>,
): Promise<T> {
  if (typeof verify !== 'function' || typeof run !== 'function') throw new Refusal('Runtime maintenance is unavailable.');
  // No lane: `verify` fences what the work depends on, twice, on the writer (tenantAdministration.ts).
  return host.writes.run([], () =>
    host.connections.withWriteClient(async (leased) => {
      const write = transactionHandle(leased, host.owner),
        operations = new TransactionOperations();
      let began = false,
        commitAttempted = false,
        open = true;
      const assertCurrent = () => {
        if (!open) throw new Refusal('The maintenance transaction is no longer active.');
      };
      try {
        await write.query('BEGIN');
        began = true;
        await verify(write);
        const out = await run(write, operations, assertCurrent);
        await operations.finish();
        await verify(write);
        commitAttempted = true;
        await write.query('COMMIT');
        return out;
      } catch (err) {
        await operations.finish().catch(() => {});
        let rolledBack = false;
        if (began) {
          try {
            await write.query('ROLLBACK');
            rolledBack = true;
          } catch {
            /* A failed acknowledgement cannot establish the outcome. */
          }
        }
        if (commitAttempted || (began && !rolledBack)) throw new TransactionOutcomeUnknown(err);
        throw err;
      } finally {
        open = false;
      }
    }),
  );
}
