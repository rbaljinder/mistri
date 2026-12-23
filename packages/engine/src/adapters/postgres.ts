/**
 * Postgres adapter, on `pg`: connecting, querying, transactions and writes.
 *
 * Describing a database is the one job this file does not do itself. The
 * catalog queries and their reading live in `postgresCatalog.ts`, which holds
 * the ordering that makes two reads of one database agree; `describe` below is
 * the seam, and it is called on whichever handle is asking — the reader on
 * connect, or the leased writer inside a scoped transaction.
 */
import { isProxy } from 'node:util/types';
import { captureScopeCatalog } from '../shared/scopeCatalog.js';
import { inlineRows, inlineWithin } from '../shared/anyRows.js';
import { asksComputed, computedTable, readsCatalog, withComputedWhere } from '../shared/computedWhere.js';
import { qualifiedTable } from '../shared/sqlRelation.js';
import {
  POSTGRES_STYLE,
  buildWhere,
  type Adapter,
  type Filter,
  type QueryRequest,
  type QueryResult,
  type ScopedReads,
  clampLimit,
  type SqlRequest,
  type SqlResult,
  type SqlFragment,
  clampOffset,
  type ViewResult,
  type BreakdownResult,
  type ExplainRequest,
  type ExplainResult,
  type ProfileResult,
  Refusal,
  isAtomicAdd,
  TransactionOperations,
  recordLockFilter,
  type WriteTransaction,
  type DeleteRequest,
  type DeleteResult,
  type InsertRequest,
  type InsertResult,
  type NoteRequest,
  type UpdateRequest,
  type UpdateResult,
  countStatement,
  countEachStatement,
  countEachRows,
  countsTogether,
  orderClause,
  lanesStatement,
  withoutLaneRow,
  type CountItem,
  type RolePrivileges,
  type SqlStyle,
  type AggregateRequest,
  type AggregateResult,
  type CteRequest,
  type CteResult,
  type TableConstraint,
} from './adapter.js';
import { runPostgresAggregate, runPostgresCte } from './postgresCte.js';
import {
  planPostgresInsert,
  planPostgresUpdate,
  runPostgresInsert,
  runPostgresRemove,
  runPostgresUpdate,
  type PostgresWriteHost,
} from './postgresWrites.js';
import {
  runPostgresOrdinaryJournalTransaction,
  runPostgresRuntimeMaintenanceTransaction,
  runPostgresScopedTransact,
  runPostgresTransact,
  type PostgresTransactionHost,
} from './postgresTransactions.js';
import { PostgresViewRunner } from './postgresViews.js';
import type { TriggerAcceptance, TriggerChange } from './scoped/triggerProof.js';
import { readPostgresConstraints, readPostgresTriggerKeys, readPostgresTriggers } from './postgresMetadata.js';
import { readSharedCatalogSnapshot, writeSharedCatalogSnapshot } from './catalogSnapshotCache.js';
import type { ScopeTrigger } from './scoped/scopeTriggers.js';
import type { TriggerKeyFacts } from './scoped/triggerEffects.js';
import {
  createPinnedPostgresReadOwner,
  lockPinnedReadDependenciesSql,
  type PinnedPostgresReadOwner,
  type PostgresReadDependency,
} from './postgresReadCatalog.js';
import * as batchWrites from './postgresBatchWrites.js';
import { buildPgRows, isRuntimeRelation, qualified, redact, withBytes, toJsonSafe } from './postgresValues.js';
import { keepStanding, supportsArrayRowMode } from './postgresPrepared.js';
import { beginWriteCapture, capturesWrites, committedWriteCapture, finishWriteCapture } from './writeCapture.js';
import {
  lendStoreHost,
  type JournalRun,
  type JournalTransactionOptions,
  type PostgresTransactionJournal,
  type StoreMeta,
} from './storeHost.js';
import { findTable, type DatabaseSchema, type TableMeta } from '../shared/schema.js';
import { markFixedViewCatalog, type ViewDef } from '../shared/view.js';
import type { BreakdownDef } from '../shared/breakdown.js';
import { PgConnectionManager, sharedPgConnections, type PgConnectionOptions, type PgQuery, type SharedPoolShape } from './postgresPool.js';
import {
  behindWrite,
  attestedOn,
  keepAttestedOn,
  forgetAttestations,
  noteCatalogVersion,
  readsCatalogVersion,
  suspectsStores,
} from './postgresTransactionHandle.js';
import { beginOf, tenantSession, type PostgresTransactionVerifier } from './postgresTransactionOpening.js';
import { heldLocks, lockKey, plainTable } from './postgresWriteAhead.js';
import type { PoolRoleStats } from './poolMetrics.js';
import { postgresRowEstimate } from './postgresCatalogRows.js';
import {
  describePostgresCatalog,
  postgresScopeStyle,
  supportsConcurrentQueries,
  SYSTEM_SCHEMAS,
  postgresColumnsOf,
  assertPostgresTable,
  type Located,
  type PgColumnRow,
} from './postgresCatalog.js';
import { postgresCatalogDigestOf, postgresCatalogDigestStatement } from './postgresCatalogDigest.js';
import { epochlessEpoch, SCHEMA_EPOCH_TABLE, schemaEpochOf, schemaEpochStatement, schemaMoved } from './postgresSchemaEpoch.js';
import { EpochCache } from './epochCache.js';
import { keepDatesAsText } from './postgresDates.js';
import { captureRowScope, type RowScope } from '../shared/rowScope.js';
import { createScopedReads } from './scoped/scopedReads.js';
import { postgresPrivileges } from './rolePrivileges.js';
import { RESERVED_SCHEMAS } from './reservedSql.js';
import { WriteLanes, keyedLane } from './writeLanes.js';
import { primaryReads } from './replicas.js';
import { executeReadStatement, readSnapshotOn, type PostgresReadSnapshot } from './postgresReadSnapshot.js';
import { explainPostgresSql, profilePostgresTable, runPostgresSql } from './postgresSql.js';

const pinnedReaders = new WeakMap<object, PgConnectionManager>();
/** Constructor-issued source identity, checked without reading receiver data. */
export const isPostgresVerifiedCommandSource = (value: unknown): value is PostgresAdapter =>
  !!value && typeof value === 'object' && !isProxy(value) && pinnedReaders.has(value);

export type { PostgresReadSnapshot } from './postgresReadSnapshot.js';
export type { PostgresTransactionVerifier } from './postgresTransactionOpening.js';

const SCOPED_CATALOG_DIGEST = postgresCatalogDigestStatement(SYSTEM_SCHEMAS);
// Without the epoch store every scoped write reads it as it begins (openWithDigest), so its plan is kept.
keepStanding(SCOPED_CATALOG_DIGEST, 'pg_catalog digest');

const pgQuotedColumns = new WeakMap<TableMeta, string>();
function quotedPgColumns(table: TableMeta): string {
  let cached = pgQuotedColumns.get(table);
  if (cached === undefined) {
    cached = table.columns.map((c) => POSTGRES_STYLE.quote(c.name)).join(', ');
    pgQuotedColumns.set(table, cached);
  }
  return cached;
}

/* Every adapter of one database in this process describes the same catalog, and a tenant App's start made a dozen
   of them, each describing it afresh in a snapshot of its own: startup's two checks, its trial enrollment and the
   host's, each read source, the first scoped transaction, every platform source twice — sixteen descriptions of
   two databases, six round trips each, before the port opened. A description is kept here under the exact version
   it was read at — the catalog digest read in its own snapshot, or the schema epoch — and any adapter of the same
   database and schemas that reads the same version is handed a copy: the same version is the same catalog rows
   (postgresCatalogDigest.ts), so nothing is trusted that a fresh description would not have said. A time-filed
   version (epochlessEpoch) is never shared: it stands only for the adapter that took the risk.

   A write reads its version, then describes, each statement seeing what had committed when it ran (READ COMMITTED):
   it reads the version again and files the description only if that has not moved, so nothing is kept under a
   version its description never saw. A snapshot describes the catalog its digest was read in, and files at once.

   Two things a description carries move without the version: comments, and the planner's row estimates
   (`approxRows`, which ANALYZE and autovacuum change, and which decide whether a large table's count is estimated,
   resourceReadOperations.ts). A kept description is therefore served for a few minutes only, after which the next
   reader describes again: a table that grew is counted as large a few minutes later rather than never, and a start,
   whose readers come within seconds, still describes each catalog once. */
const sharedDescriptions = new EpochCache<Readonly<{ schema: DatabaseSchema; at: number }>>(256);
const SHARED_DESCRIPTION_MS = 5 * 60_000;
let descriptionsRead = 0,
  descriptionsKept = 0;

/** For the budget tests: how many times this process described a PostgreSQL catalog, and how many were found kept. */
export function postgresDescriptionCounts(): Readonly<{ described: number; kept: number }> {
  return { described: descriptionsRead, kept: descriptionsKept };
}

/**
 * An adapter on the manager every adapter of `url` with this `shape` shares (sharedPgConnections): its own catalog,
 * lanes and stores, the pools of its neighbors. Closing it lets its share go; the pools close with the last one.
 */
export function sharedPostgresAdapter(
  url: string,
  label: string,
  shape: SharedPoolShape = {},
  options: PostgresAdapterOptions = {},
): PostgresAdapter {
  return new PostgresAdapter(url, label, [], sharedPgConnections(url, shape, keepDatesAsText), undefined, options);
}

/** What an adapter is built with beyond its connection. */
export interface PostgresAdapterOptions {
  /**
   * The database's own tenant backstop (row security): the role this adapter's connections run as, which every
   * tenant table's one row policy names. With it, a scoped transaction and a read snapshot given a tenant set
   * `mistri.tenant` for the policy to read, the scope catalog accepts exactly that policy (postgresScopeCatalog.ts),
   * and an autocommit scoped read, which no tenant rides with, refuses. A scoped transaction or snapshot asked with no
   * tenant at all refuses too, so a path that forgot its tenant is an error rather than an empty answer; `null` is the
   * deliberate none (a store's or the catalog's own read). Without it, nothing the adapter sends changes.
   *
   * `bypass`: this adapter connects as the tables' owner, which the policy (`TO` the runtime `role`) does not bind —
   * the paths that cross tenants by design. Its catalogs accept the same one policy, and nothing else changes: no
   * tenant is asked for or set, and autocommit scoped reads stay.
   */
  readonly rowSecurity?: { readonly role: string; readonly force?: boolean; readonly bypass?: boolean };
}

export class PostgresAdapter implements Adapter {
  readonly dialect = 'postgres' as const;
  private connections: PgConnectionManager;
  /* The order writes run in (writeLanes.ts): one at a time for the database
     browser, by record for an App, each on a writer of its own. Raw SQL
     waits for everything before it, in either. */
  private writes = new WriteLanes();
  /* What a description is shared under (sharedDescriptions): the database, and the schemas this adapter describes. */
  private readonly describes: string;
  /* The database alone: what a store attestation is shared under (noteCatalogVersion), whatever schemas are described. */
  private readonly database: string;
  /* What a write transaction asks the catalog — the journal's layout, the
     scope catalog, a relation's kind, its columns and key — kept under the
     schema epoch the transaction read in the message that began it
     (openWrite, postgresSchemaEpoch.ts). A warm command asks nothing. */
  private readonly catalogCache = new EpochCache<unknown>();
  /** The epoch each open write transaction read, by the handle it runs on. */
  private readonly txEpochs = new WeakMap<object, string>();
  /* Whether the database holds the epoch store: learned from the first
     write transaction; absent, every transaction reads the digest as before. */
  private epochStore: boolean | undefined;
  /* The tenant backstop this adapter runs under (PostgresAdapterOptions.rowSecurity), copied at construction. */
  private readonly rowSecurity: Readonly<{ role: string; force: boolean; bypass: boolean }> | undefined;

  /** `work`, forgetting the kept catalog if it dies on a table or column that is gone: what was kept is wrong. */
  private watched<T>(work: Promise<T>): Promise<T> {
    return work.catch((error) => {
      if (schemaMoved(error)) {
        this.catalogCache.clear();
        sharedDescriptions.forget(this.describes);
      }
      throw error;
    });
  }

  constructor(
    connectionString: string,
    private label = redact(connectionString),
    /** Restrict to these schemas. Empty means every non-system schema. */
    private schemas: string[] = [],
    connections?: PgConnectionManager,
    /** The reader count the connection's config names; the process defaults fill the rest. */
    pool?: PgConnectionOptions,
    options: PostgresAdapterOptions = {},
  ) {
    const security = options.rowSecurity;
    if (
      security !== undefined &&
      (typeof security.role !== 'string' ||
        !security.role ||
        (security.force !== undefined && typeof security.force !== 'boolean') ||
        (security.bypass !== undefined && typeof security.bypass !== 'boolean'))
    )
      throw new TypeError('A row-security role is a role name.');
    this.rowSecurity = security && Object.freeze({ role: security.role, force: security.force === true, bypass: security.bypass === true });
    this.connections = connections ?? new PgConnectionManager(connectionString, keepDatesAsText, undefined, pool);
    this.describes = `${connectionString}\0${schemas.join('\0')}`;
    this.database = connectionString;
    readsCatalogVersion(this, connectionString, async (db) => `digest:${postgresCatalogDigestOf(await db.query(SCOPED_CATALOG_DIGEST))}`);
    if (this.connections instanceof PgConnectionManager) pinnedReaders.set(this, this.connections);
    /* The App stores this database may hold read and write through these (stores/appStores.ts). */
    lendStoreHost(this, {
      dialect: 'postgres',
      withReadClient: (work) => this.connections.withReadClient(work),
      withWriteClient: (work) => this.connections.withWriteClient(work),
      attestedStore: (client, store, read) => this.attestedStore(client, store, read),
      verifiedSource: () => this.verifiedSource(),
      journalTransaction: (journal, run, options) => this.journalTransaction(journal, run, options),
      // A store's tables carry no tenant policy: its snapshot is deliberately no tenant's.
      readSnapshot: (run) => this.readSnapshot(run, true, undefined, false, false, null),
      hasReplicas: () => this.connections.hasReplicas(),
      onHealthyReplicas: (work) => this.connections.onHealthyReplicas(work),
    });
  }

  /* Constructor-issued, over the connections it was built with: what a verified transaction is allowed to run on. */
  private verifiedSource(): boolean {
    return isPostgresVerifiedCommandSource(this) && pinnedReaders.get(this) === this.connections;
  }

  /** Static dialect capabilities for PostgreSQL. */
  dialectCapabilities() {
    return {
      supportsExplainJson: true,
      supportsReturning: true,
      supportsConcurrentIndex: true,
      supportsSsh: true,
      supportsWrites: true,
    } as const;
  }

  /** The pools' meters, for the operator surface. */
  poolStats(): readonly PoolRoleStats[] {
    return this.connections.stats();
  }

  /** Alias of `poolStats()` for uniform pool telemetry inspection. */
  poolMetrics(): readonly PoolRoleStats[] {
    return this.connections.stats();
  }

  /** Each replica's state, when the connection names any (replicas.ts). */
  replicaHealth(): ReturnType<PgConnectionManager['replicaHealth']> {
    return this.connections.replicaHealth();
  }

  private conn(): Promise<PgQuery> {
    return this.connections.read();
  }

  /** Run a statement the user wrote; runPostgresSql says how it is held read-only. */
  runSql(request: SqlRequest): Promise<SqlResult> {
    return runPostgresSql(this.connections, this.writes, request);
  }

  /** EXPLAIN, plain, never the analysing variant (explainPostgresSql). */
  explainSql(request: ExplainRequest): Promise<ExplainResult> {
    return explainPostgresSql(this.connections, request);
  }

  /** The planner's own statistics, read rather than computed (profilePostgresTable). */
  async profile(table: string): Promise<ProfileResult> {
    const { schema, name } = await this.readTable(table);
    return profilePostgresTable(table, schema, name, await this.conn());
  }

  /* The catalog is the primary's, whatever route asks for it first: a
     replica a migration has not reached yet would describe the old one, and
     every read after compiles against this copy. */
  introspect(): Promise<DatabaseSchema> {
    return primaryReads(() => this.introspectNow());
  }

  private async introspectNow(): Promise<DatabaseSchema> {
    /* Lease one reader so pipelining sends all 6 catalog queries + version check in one flight, and seed cachedSchema. */
    const schema = await this.connections.withReadClient(async (db) => {
      if (supportsConcurrentQueries(db)) {
        const style = (this.scopeStyleRead = postgresScopeStyle(db).catch(() => POSTGRES_STYLE));
        return (await Promise.all([this.describe(db), style]))[0];
      }
      const described = await this.describe(db);
      await (this.scopeStyleRead = postgresScopeStyle(db).catch(() => POSTGRES_STYLE));
      return described;
    });
    return (this.cachedSchema = markFixedViewCatalog(schema));
  }

  private scopeStyleRead?: Promise<SqlStyle>;

  /**
   * The style a row-scoped read compiles with on this server: its CTEs
   * inlined from Postgres 12 on (POSTGRES_INLINE_STYLE). Asked once per
   * adapter; a failed ask is not remembered, and that read compiles as
   * before — the hint is a plan, never a rule about rows.
   */
  scopeStyle(): Promise<SqlStyle> {
    this.scopeStyleRead ??= primaryReads(() => this.conn().then(postgresScopeStyle)).catch(() => {
      this.scopeStyleRead = undefined;
      return POSTGRES_STYLE;
    });
    return this.scopeStyleRead;
  }

  /** The role's reach, asked of the catalog on the reader (rolePrivileges.ts). */
  async privileges(): Promise<RolePrivileges> {
    return primaryReads(async () => postgresPrivileges(await this.conn(), this.schemas, SYSTEM_SCHEMAS));
  }

  async triggers(): Promise<ReadonlyMap<string, readonly ScopeTrigger[]>> {
    return readPostgresTriggers(this.connections, () => this.conn(), await this.introspect());
  }

  async constraints(): Promise<ReadonlyMap<string, readonly TableConstraint[]>> {
    return readPostgresConstraints(() => this.conn(), await this.introspect());
  }

  async triggerKeys(tables: readonly string[]): Promise<TriggerKeyFacts> {
    return readPostgresTriggerKeys(this.connections, () => this.conn(), tables, this.rowSecurity);
  }

  /** The catalog as one handle sees it, read by postgresCatalog.ts: the
   * reader on connect, or the leased writer inside a scoped transaction,
   * where the same description is the evidence the deployed permissions are
   * attested against. */
  /* Still `async`: a caller holding this as a value gets a rejected promise
     rather than a synchronous throw, exactly as the method it replaced did. */
  private async describe(db: PgQuery): Promise<DatabaseSchema> {
    descriptionsRead++;
    return describePostgresCatalog(db, { schemas: this.schemas, label: this.label, dialect: this.dialect });
  }

  /** The catalog as `db` sees it at `version`, read there before: a deeply-frozen copy kept under it (sharedDescriptions),
   * or described now and kept. Another adapter's view carries this one's label without deep-cloning the catalog. */
  private async describedAt(version: string, db: PgQuery, reread?: () => Promise<string | undefined>): Promise<DatabaseSchema> {
    const shared = !version.startsWith('ttl:');
    const found = shared ? sharedDescriptions.get(version, this.describes) : undefined;
    const kept =
      found && Date.now() - found.at < SHARED_DESCRIPTION_MS
        ? found.schema
        : shared
          ? undefined
          : (this.catalogCache.get(version, 'describe') as DatabaseSchema | undefined);
    if (kept) {
      if (shared) descriptionsKept++;
      return kept.label === this.label ? kept : Object.freeze({ ...kept, label: this.label });
    }
    const sharedKey = shared ? `${this.describes}\u0000${version}` : undefined;
    if (sharedKey) {
      const fromL2 = await readSharedCatalogSnapshot(sharedKey);
      if (fromL2) {
        const frozen = captureScopeCatalog(fromL2);
        sharedDescriptions.set(version, this.describes, Object.freeze({ schema: frozen, at: Date.now() }));
        descriptionsKept++;
        return frozen.label === this.label ? frozen : Object.freeze({ ...frozen, label: this.label });
      }
    }
    const schema = captureScopeCatalog(await this.describe(db));
    // A write's version is read again: a description that saw DDL committed after it is not kept under it.
    if (shared) {
      if (!reread || (await reread()) === version) {
        sharedDescriptions.set(version, this.describes, Object.freeze({ schema, at: Date.now() }));
        if (sharedKey) writeSharedCatalogSnapshot(sharedKey, schema, SHARED_DESCRIPTION_MS);
      }
    } else this.catalogCache.set(version, 'describe', schema);
    return schema;
  }

  /** A snapshot's description: the digest first, in the same snapshot, then the description kept under it or a new one. */
  private async describeSnapshot(db: PgQuery, committed = false): Promise<DatabaseSchema> {
    const version = `digest:${postgresCatalogDigestOf(await db.query(SCOPED_CATALOG_DIGEST))}`;
    const reread = committed ? this.rereadOf(db, version) : undefined;
    return this.describedAt(this.versionRead(db, version, reread), db, reread);
  }

  /** `version`, the exact one `db`'s transaction just read, said for what it attests next (noteCatalogVersion); a time-filed one is not said. */
  private versionRead(db: PgQuery, version: string, reread?: () => Promise<string | undefined>): string {
    if (!version.startsWith('ttl:')) noteCatalogVersion(db, this.database, version, reread);
    return version;
  }

  /** How a write (READ COMMITTED) reads `version` again, the digest or the epoch as it read it; a time-filed one is not read. */
  private rereadOf(db: PgQuery, version: string): (() => Promise<string | undefined>) | undefined {
    if (version.startsWith('ttl:')) return undefined;
    if (version.startsWith('digest:')) return async () => `digest:${postgresCatalogDigestOf(await db.query(SCOPED_CATALOG_DIGEST))}`;
    return async () => schemaEpochOf(await db.query(schemaEpochStatement()));
  }

  /**
   * The catalog as a scoped transaction's writer sees it, described again
   * only when it has moved. Every transaction reads the catalog digest
   * (postgresCatalogDigest.ts) — one statement where a description is six —
   * and reuses a description read just after the same digest was, by this
   * adapter or another of the same database (sharedDescriptions). Read
   * before, never after: DDL committing
   * between the two then leaves a digest no later read can match, so the
   * description is taken again rather than trusted on a digest it postdates.
   * The digest covers every schema but the system's, a superset of what
   * this adapter describes, and moves with privileges and roles too. What it
   * does not see, comments and the planner's row estimates, is display and
   * never authority.
   */
  private async describeScoped(db: PgQuery): Promise<DatabaseSchema> {
    // Under an epoch this transaction read, a description kept under it, by any adapter of this database, is exact.
    const epoch = this.txEpochs.get(db);
    return epoch !== undefined ? this.describedAt(epoch, db, this.rereadOf(db, epoch)) : this.describeSnapshot(db, true);
  }

  /**
   * Begin a write transaction and read the schema epoch in the same message:
   * `BEGIN`, the LOCK a scope pinned last time under the epoch it expects,
   * and the epoch statement, in one round trip (the simple protocol carries
   * several statements when none has parameters). The LOCK comes first, so
   * DDL on a pinned table after the epoch was read has to wait for this
   * transaction; whether the lock was the right one is then decided by the
   * epoch alone. A message that fails — the store gone, a pinned table
   * dropped, a privilege revoked — is only a miss: rolled back, begun again
   * plainly, and the transaction describes what it needs as before.
   */
  private async openWrite(
    write: PgQuery,
    options: { lock?: readonly string[]; pin?: string; digest?: boolean; session?: string; sent?: () => void },
    began: () => void,
  ): Promise<{ epoch?: string }> {
    const begin = beginOf(write) + (options.session ?? '');
    // Begun again on the same handle (a scope's retry), what the last transaction read is not this one's.
    noteCatalogVersion(write, this.database, undefined);
    if (this.epochStore === false) {
      if (options.digest) return this.openWithDigest(write, options, began);
      const opening = write.query(begin);
      options.sent?.();
      await opening;
      began();
      const epoch = epochlessEpoch();
      this.txEpochs.set(write, epoch);
      return { epoch };
    }
    const statement = schemaEpochStatement();
    let answered: unknown;
    try {
      const opening = write.query(
        `${begin};${options.lock?.length ? ` LOCK TABLE ${options.lock.join(', ')} IN ROW EXCLUSIVE MODE;` : ''}${options.pin ? ` ${options.pin};` : ''} ${statement}`,
      );
      // Behind it, in the same flight: what the transaction opens with (sendWriteAhead).
      options.sent?.();
      answered = await opening;
    } catch (error) {
      const failure = error as { code?: unknown; message?: unknown };
      if ((failure.code === '42P01' || failure.code === '42501') && String(failure.message).includes(SCHEMA_EPOCH_TABLE))
        this.epochStore = false;
      try {
        await write.query('ROLLBACK');
      } catch {
        /* The BEGIN below says whether this client can go on. */
      }
      if (this.epochStore === false && options.digest) return this.openWithDigest(write, options, began);
      await write.query(begin);
      began();
      return {};
    }
    began();
    this.epochStore = true;
    const results = (Array.isArray(answered) ? answered : [answered]) as Array<{ rows: Record<string, unknown>[] }>;
    const last = results.at(-1);
    const epoch = schemaEpochOf(last);
    if (epoch !== undefined) this.txEpochs.set(write, this.versionRead(write, epoch, this.rereadOf(write, epoch)));
    // The store is there but not whole (its trigger disabled): the digest stands in, read after the LOCK above.
    else if (options.digest) {
      const read = `digest:${postgresCatalogDigestOf(await write.query(SCOPED_CATALOG_DIGEST))}`;
      const digest = this.versionRead(write, read, this.rereadOf(write, read));
      this.txEpochs.set(write, digest);
      return { epoch: digest };
    }
    return { epoch };
  }

  /**
   * Without the epoch store, a scoped transaction reads the catalog digest
   * (postgresCatalogDigest.ts) — it always did, to describe the scope — and
   * the digest is then its epoch: one statement that moves with every catalog
   * row the scope, a relation's kind and columns, and the journal's layout
   * depend on, role membership, and (for a command) the journal's meta row.
   * Read in the message that begins the transaction, after the LOCK the scope
   * pinned last time, as the epoch is. Slower than the epoch store's one row,
   * never less exact; a message that fails begins again the long way.
   */
  private async openWithDigest(
    write: PgQuery,
    options: { lock?: readonly string[]; pin?: string; session?: string; sent?: () => void },
    began: () => void,
  ): Promise<{ epoch?: string }> {
    const begin = beginOf(write) + (options.session ?? '');
    let answered: unknown;
    try {
      const opening = write.query(
        `${begin};${options.lock?.length ? ` LOCK TABLE ${options.lock.join(', ')} IN ROW EXCLUSIVE MODE;` : ''}${options.pin ? ` ${options.pin};` : ''} ${SCOPED_CATALOG_DIGEST}`,
      );
      options.sent?.();
      answered = await opening;
    } catch {
      try {
        await write.query('ROLLBACK');
      } catch {
        /* The BEGIN below says whether this client can go on. */
      }
      await write.query(begin);
      began();
      return {};
    }
    began();
    const results = (Array.isArray(answered) ? answered : [answered]) as Array<{ rows: Record<string, unknown>[] }>;
    const read = `digest:${postgresCatalogDigestOf(results.at(-1))}`;
    const epoch = this.versionRead(write, read, this.rereadOf(write, read));
    this.txEpochs.set(write, epoch);
    return { epoch };
  }

  /**
   * A reserved store's layout, attested the first time this adapter reads it
   * and not again (attestOnce, postgresTransactionHandle.ts): told whether it
   * stands attested. A read that fails the way a moved catalog fails one
   * forgets it, and the next read attests in full.
   */
  private async attestedStore<T>(client: PgQuery, store: StoreMeta, read: (attested: boolean) => Promise<T>): Promise<T> {
    const key = `store:${store.name}`,
      attested = attestedOn(this, key);
    try {
      const result = await read(attested);
      if (!attested) keepAttestedOn(this, key);
      return result;
    } catch (error) {
      if (suspectsStores(error)) forgetAttestations(this, client);
      throw error;
    }
  }

  /** A journal's layout and meta row, attested the first time this adapter opens a transaction with it (a journal
      that names no meta row, in every transaction). */
  private async attestJournal(write: PgQuery, journal: PostgresTransactionJournal<unknown>): Promise<void> {
    if (!journal.meta) return void (await journal.attest(write));
    const key = `journal:${journal.meta.name}`;
    if (attestedOn(this, key)) return;
    await journal.attest(write);
    keepAttestedOn(this, key);
  }

  async query(request: QueryRequest): Promise<QueryResult> {
    return this.queryOn(request, await this.conn(), true);
  }

  async scopeReads(input: RowScope): Promise<ScopedReads> {
    /* Each read here is its own autocommit statement, with no transaction for a tenant to be set in: under the
       backstop it would see nothing, and an empty answer would read as an empty tenant. Loud instead. */
    if (this.rowSecurity && !this.rowSecurity.bypass)
      throw new Refusal('Autocommit scoped reads are unavailable under row security; read in a snapshot.');
    // Capture before metadata I/O: callers cannot change an in-flight policy.
    const scope = captureRowScope(input);
    const schema = await this.schema();
    /* Inlined only where the catalog read at connect said the server can;
       otherwise as before. Never a statement here: a scoped read's I/O is
       its own reads (tenant sources ask scopeStyle() once, at construction). */
    const style = this.scopeStyleRead ? await this.scopeStyleRead : POSTGRES_STYLE;
    return createScopedReads(schema, scope, style, async (compiled, hint) => {
      // Resolve the reader per operation so capabilities cannot bypass shutdown.
      const db = await this.conn();
      const started = performance.now();
      const useArrayMode = supportsArrayRowMode(db);
      const result = useArrayMode
        ? await db.query({ text: compiled.text, values: compiled.params, rowMode: 'array' })
        : await db.query(compiled.text, compiled.params);
      const columns = result.fields.map((field) => field.name);
      return {
        columns,
        rows: useArrayMode
          ? buildPgRows(result.rows, columns, hint?.binary === true)
          : (result.rows as Record<string, unknown>[]).map(hint?.binary ? withBytes : toJsonSafe),
        ms: Math.round(performance.now() - started),
        sql: { text: compiled.text, params: compiled.params },
      };
    });
  }

  /* A read's filter. Rows that point at the one read (`any`/`no`) are asked as an EXISTS over the child's own table, read
     as the parent is: no scope sits between, so the caller's declaration of what it may read is the only bound
     (commandDb.ts). The catalog is read only when the filter asks, and a filter that asks of a catalog this handle
     cannot read is refused, as one nothing resolves is. */
  private async whereOf(id: string, qualified: string, filter: Filter | undefined): Promise<SqlFragment> {
    if (!readsCatalog(filter)) return buildWhere(filter, POSTGRES_STYLE);
    const schema = await this.schema().catch(() => undefined);
    const inline = schema && inlineRows(schema, id, qualified, POSTGRES_STYLE, (child) => qualifiedTable(schema, child.id, POSTGRES_STYLE));
    /* Another table's keys (`in`) are read as this table is, from its own relation: the same bound. */
    const within = schema && inlineWithin(schema, POSTGRES_STYLE, (other) => qualifiedTable(schema, other.id, POSTGRES_STYLE));
    /* A computed column is written as its expression over this table's own columns (computedWhere.ts). */
    const own = filter && asksComputed(filter) ? withComputedWhere(filter, computedTable(schema, id), POSTGRES_STYLE) : undefined;
    return buildWhere(
      own?.filter ?? filter,
      POSTGRES_STYLE,
      1,
      own?.column,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      false,
      inline,
      within,
    );
  }

  private async queryOn(request: QueryRequest, db: PgQuery, read = false): Promise<QueryResult> {
    const { schema, name } = read ? await this.readTable(request.table) : await this.assertTable(request.table, db);
    const qualified = `${POSTGRES_STYLE.quote(schema)}.${POSTGRES_STYLE.quote(name)}`;
    const where = readsCatalog(request.filter)
      ? await this.whereOf(request.table, qualified, request.filter)
      : buildWhere(request.filter, POSTGRES_STYLE);
    const cachedMeta = this.cachedSchema
      ? (findTable(this.cachedSchema, request.table) ?? findTable(this.cachedSchema, `${schema}.${name}`))
      : undefined;
    /* Expand bare `SELECT *` to explicit catalog columns on warm reads so direct
       clients can cache named prepared statements (`postgresPrepared.ts` skips
       wildcard projections to avoid 0A000 plan invalidation after DDL). */
    const autoExpanded = Boolean(read && !request.columns?.length && cachedMeta?.columns.length);
    const cols = request.columns?.length
      ? request.columns.map((c) => POSTGRES_STYLE.quote(c)).join(', ')
      : autoExpanded
        ? quotedPgColumns(cachedMeta!)
        : '*';
    const orderTable = request.orderBy?.length ? (cachedMeta ?? findTable(await this.schema(), request.table)) : undefined;
    const order = orderClause(request.orderBy, orderTable, POSTGRES_STYLE, where.params.length + 1);
    /* Every read is bounded. There is no code path that reaches the database
       without a LIMIT, including one that forgot to ask for one. */
    const limit = clampLimit(request.limit);
    /* LIMIT and OFFSET continue the placeholder numbering the WHERE clause
       started, which is the one thing Postgres needs that SQLite does not. */
    const n = where.params.length + order.params.length;
    const lanes = request.lanes;
    const buildText = (projection: string) =>
      lanes
        ? lanesStatement(
            POSTGRES_STYLE,
            { columns: projection, source: `${qualified}${where.text}`, lane: POSTGRES_STYLE.quote(lanes.by), order: order.text },
            n,
          )
        : `SELECT ${projection} FROM ${qualified}${where.text}${order.text} LIMIT $${n + 1} OFFSET $${n + 2}`;
    let text = buildText(cols);
    const params = [...where.params, ...order.params, ...(lanes ? [clampLimit(lanes.limit)] : []), limit, clampOffset(request.offset)];

    const useArrayMode = supportsArrayRowMode(db);
    const runQuery = (sql: string) => (useArrayMode ? db.query({ text: sql, values: params, rowMode: 'array' }) : db.query(sql, params));
    const started = performance.now();
    let result: Awaited<ReturnType<typeof runQuery>>;
    try {
      result = await runQuery(text);
    } catch (error) {
      if (autoExpanded && (error as { code?: unknown } | null)?.code === '42703') {
        this.cachedSchema = null;
        text = buildText('*');
        result = await runQuery(text);
      } else {
        throw error;
      }
    }
    const ms = Math.round(performance.now() - started);

    // Taking columns from `fields` rather than the first row means an empty
    // result still renders its headers instead of collapsing to nothing.
    const columns = result.fields.map((f) => f.name);
    const answer = {
      columns,
      rows: useArrayMode
        ? buildPgRows(result.rows, columns, request.binary === true)
        : (result.rows as Record<string, unknown>[]).map(request.binary ? withBytes : toJsonSafe),
      ms,
      sql: { text, params },
    };
    return lanes ? withoutLaneRow(answer) : answer;
  }

  /**
   * Run a compiled view.
   *
   * Note what is *not* here: any check that the tables named in the view
   * exist. `compileView` resolves the base table and every hop against the
   * introspected catalog and refuses anything it cannot find, so the only
   * identifiers that reach the quoting step are ones the catalog produced.
   * The user's contribution — the values — never leaves the parameter array.
   *
   * The dialect difference this exercises is placeholder numbering:
   * `POSTGRES_STYLE` counts $1..$n across the whole statement, and the joins
   * sitting between the SELECT list and the WHERE clause are exactly what
   * makes an off-by-one here easy and invisible.
   */
  private readonly views = new PostgresViewRunner();

  async runView(view: ViewDef, offset = 0): Promise<ViewResult> {
    return this.views.runView(await this.conn(), await this.schema(), view, offset);
  }
  get saysItsReads(): boolean {
    return this.connections.saysItsReads;
  }
  /** The unbroken run of sessions this adapter's snapshots are read on (postgresPool.ts). */
  get sessionsRun(): object | undefined {
    return this.connections.sessionsRun;
  }

  readPoolSaturated(): boolean {
    return this.connections.readPoolSaturated();
  }

  async runBreakdown(breakdown: BreakdownDef, offset = 0): Promise<BreakdownResult> {
    return this.views.runBreakdown(await this.conn(), await this.schema(), breakdown, offset);
  }

  async countBreakdown(breakdown: BreakdownDef, limit?: number): Promise<number> {
    return this.views.countBreakdown(await this.conn(), await this.schema(), breakdown, limit);
  }

  async countView(view: ViewDef, limit?: number): Promise<number> {
    return this.views.countView(await this.conn(), await this.schema(), view, limit);
  }

  /* Introspection here is three catalog queries; a view preview runs on every
     keystroke. Caching it is the difference between a live preview and a
     stutter. The registry refreshes by discarding the adapter, so a stale
     cache cannot outlive an explicit reload. */
  private cachedSchema: DatabaseSchema | null = null;

  private async schema(): Promise<DatabaseSchema> {
    if (!this.cachedSchema) this.cachedSchema = markFixedViewCatalog(await this.introspect());
    return this.cachedSchema;
  }

  /**
   * The planner's row estimate, straight from `pg_class`.
   *
   * `reltuples` is what the planner itself uses to decide how to run a query,
   * so it is the number Postgres is already trusting. It is -1 on a table that
   * has never been analysed, which is a "do not know" rather than a zero —
   * returning undefined there gets an exact count instead of confidently
   * reporting an empty table that is not empty.
   */
  async estimateCount(table: string): Promise<number | undefined> {
    const db = await this.conn();
    const { schema, name } = await this.readTable(table);
    const result = await db.query(
      `SELECT c.reltuples AS n
         FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
        WHERE ns.nspname = $1 AND c.relname = $2`,
      [schema, name],
    );
    return postgresRowEstimate((result.rows[0] as { n?: unknown } | undefined)?.n);
  }

  count = async (table: string, filter?: Filter, limit?: number): Promise<number> =>
    this.countOn(table, filter, await this.conn(), limit, true);
  aggregate = async (request: AggregateRequest): Promise<AggregateResult> => this.aggregateOn(request, await this.conn());
  cte = async (request: CteRequest): Promise<CteResult> => this.cteOn(request, await this.conn());

  async countEach(items: readonly CountItem[], limit?: number): Promise<number[]> {
    const relations = await Promise.all(
      items.map(async (item) => {
        const { schema, name } = await this.readTable(item.table);
        return { relation: `${POSTGRES_STYLE.quote(schema)}.${POSTGRES_STYLE.quote(name)}`, filter: item.filter };
      }),
    );
    const statement = countEachStatement(relations, POSTGRES_STYLE, { limit, together: countsTogether(this.cachedSchema, items, limit) });
    const result = await (await this.conn()).query(statement.text, statement.params);
    return countEachRows(result.rows as Array<Record<string, unknown>>, items.length);
  }

  private async countOn(table: string, filter: Filter | undefined, db: PgQuery, limit?: number, read = false): Promise<number> {
    const { schema, name } = read ? await this.readTable(table) : await this.assertTable(table, db);
    const qualified = `${POSTGRES_STYLE.quote(schema)}.${POSTGRES_STYLE.quote(name)}`;
    const where = readsCatalog(filter) ? await this.whereOf(table, qualified, filter) : buildWhere(filter, POSTGRES_STYLE);
    const text = countStatement(`${qualified}${where.text}`, limit);
    const result = await db.query(text, where.params);
    return Number((result.rows[0] as { n?: string })?.n ?? 0);
  }

  private readonly cteHost = {
    assertTable: (t: string, d: unknown) => this.assertTable(t, d as PgQuery),
    getSchema: () => this.schema(),
    toJsonSafe,
  };
  private aggregateOn = (request: AggregateRequest, db: PgQuery): Promise<AggregateResult> =>
    runPostgresAggregate(request, db, this.cteHost);
  private cteOn = (request: CteRequest, db: PgQuery): Promise<CteResult> => runPostgresCte(request, db, this.cteHost);

  private async columnsOf(schema: string, name: string, db?: PgQuery): Promise<PgColumnRow[]> {
    return postgresColumnsOf(schema, name, db, this.epochOf(db), this.catalogCache, () => this.conn());
  }

  /**
   * Update one row, having proved it is one row.
   *
   * The pre-flight count runs on the *read* handle, so the check that decides
   * whether to write cannot itself write. A key that matches anything other
   * than exactly one row stops here rather than at the UPDATE — the danger in
   * a cell editor was never injection, it is a WHERE broader than its author
   * believed.
   */
  async update(request: UpdateRequest): Promise<UpdateResult> {
    // A table that keeps a history is written with its row, or not at all.
    const lane = keyedLane(request);
    if (this.recordsHistory(request)) return this.transact(lane, (tx) => tx.update(request));
    return this.watched(this.writes.run(lane, () => this.connections.withWriteClient((write) => this.updateNow(request, write))));
  }

  private writeHost(): PostgresWriteHost {
    return {
      assertTable: (id, db) => this.assertTable(id, db),
      columnsOf: (schema, name, db) => this.columnsOf(schema, name, db),
      conn: () => this.conn(),
      count: (table, filter) => this.count(table, filter),
    };
  }

  /** What `update` refuses before it writes, and the values it writes, coerced to their columns. */
  private updatePlan(request: UpdateRequest, read: PgQuery) {
    return planPostgresUpdate(this.writeHost(), request, read);
  }

  private updateNow(request: UpdateRequest, write: PgQuery, read?: PgQuery): Promise<UpdateResult> {
    return runPostgresUpdate(this.writeHost(), request, write, read);
  }

  /**
   * Add one row.
   *
   * `update`'s guards where they apply, with the key rules inverted: a primary
   * key may be supplied (a country code somebody types) or left for the
   * database to assign. What is deliberately *not* pre-checked is
   * completeness — a missing NOT NULL column with no default is the database's
   * refusal to make, and its message names the column better than a paraphrase
   * would.
   *
   * `RETURNING` rather than a re-read by key: one statement gives back the
   * row as stored, defaults filled and the assigned key included, with no
   * window for another write to land in between.
   */
  async insert(request: InsertRequest): Promise<InsertResult> {
    // A new row has no lane of its own: nothing earlier can be writing it.
    if (this.recordsHistory(request)) return this.transact([], (tx) => tx.insert(request));
    return this.watched(this.writes.run([], () => this.connections.withWriteClient((write) => this.insertNow(request, write))));
  }

  /** What `insert` refuses before it writes, and the values it writes, coerced to their columns. */
  private insertPlan(request: InsertRequest, read: PgQuery) {
    return planPostgresInsert(this.writeHost(), request, read);
  }

  /** Several rows of one table added by one statement inside a transaction, each refused as `insert` refuses one (postgresBatchWrites). */
  private async insertManyNow(requests: readonly InsertRequest[], write: PgQuery, scoped = false): Promise<InsertResult[]> {
    const plans: batchWrites.InsertPlan[] = [];
    for (const request of requests) plans.push(await this.insertPlan(request, write));
    return batchWrites.insertPlanned(plans, write, scoped);
  }

  /** Several rows of one table changed by one statement inside a transaction, each refused as `update` refuses one. */
  private async updateManyNow(requests: readonly UpdateRequest[], write: PgQuery): Promise<UpdateResult[]> {
    if (requests.some((request) => Object.values(request.values ?? {}).some(isAtomicAdd))) {
      const out: UpdateResult[] = [];
      for (const request of requests) out.push(await this.updateNow(request, write, write));
      return out;
    }
    const plans: batchWrites.UpdatePlan[] = [];
    for (const request of requests) plans.push({ request, ...(await this.updatePlan(request, write)) });
    return batchWrites.updatePlanned(plans, write);
  }

  private insertNow(request: InsertRequest, write: PgQuery, read?: PgQuery, scoped = false): Promise<InsertResult> {
    return runPostgresInsert(this.writeHost(), request, write, read, scoped);
  }

  /**
   * Remove one row, having proved it is one row.
   *
   * What is *not* checked here is whether the row should go: what references
   * it, and what the database will do to those references, is answered above
   * this layer where the schema is in hand. A `RESTRICT` that fires is the
   * correct outcome in the engine's own words.
   */
  async remove(request: DeleteRequest): Promise<DeleteResult> {
    const lane = keyedLane(request);
    if (this.recordsHistory(request)) return this.transact(lane, (tx) => tx.remove(request));
    return this.watched(this.writes.run(lane, () => this.connections.withWriteClient((write) => this.removeNow(request, write))));
  }

  private recordsHistory(request: { table?: unknown }): boolean {
    return capturesWrites(this, request?.table);
  }

  /* What rides beneath one transaction's writes on its leased writer, beneath
     every facade (writeCapture.ts): the App's record history and notices. The
     before image is read under the row's lock, so it is the one the write
     replaces. */
  private historyWrites(
    write: PgQuery,
    base: Pick<WriteTransaction, 'insert' | 'update' | 'remove' | 'insertMany' | 'updateMany'>,
    /* The capture's read of the row it keeps a before image of: an unscoped transaction's reads by key, which a row
       sent ahead may answer (plainReads). */
    query: (request: QueryRequest) => Promise<QueryResult> = (request) => this.queryOn(request, write),
  ): Pick<WriteTransaction, 'insert' | 'update' | 'remove' | 'tell' | 'noted' | 'insertMany' | 'updateMany'> & {
    finish(): Promise<void>;
    committed(): void;
    /** A row an accepted trigger changed (writeCapture.ts). */
    triggered(change: TriggerChange): Promise<void>;
  } {
    const history = beginWriteCapture(this, {
      writer: { dialect: 'postgres', client: write },
      read: async (table, key, columns, lock) => {
        if (lock) await this.lockRecordNow({ table, key }, write);
        const result = await query({
          table,
          ...(columns ? { columns } : {}),
          limit: 2,
          offset: 0,
          filter: { groups: [Object.entries(key).map(([column, value]) => ({ column, op: '=' as const, value }))] },
        });
        return result.rows.length === 1 ? result.rows[0] : undefined;
      },
      rows: async (table, where, columns, limit) =>
        (
          await this.queryOn(
            {
              table,
              columns,
              limit,
              offset: 0,
              filter: { groups: [Object.entries(where).map(([column, value]) => ({ column, op: '=' as const, value }))] },
            },
            write,
          )
        ).rows,
      behind: (table, ride) => {
        const q = qualified(plainTable(table));
        return behindWrite(write, (t) => t.startsWith(`UPDATE ${q} `) || t.startsWith(`INSERT INTO ${q} `), ride);
      },
    });
    if (!history) return { ...base, finish: async () => {}, committed: () => {}, triggered: async () => {} };
    return {
      insert: (r) => history.insert(r, base.insert),
      update: (r) => history.update(r, base.update),
      remove: (r) => history.remove(r, base.remove),
      ...batchWrites.gatheredBatches(base, history),
      tell: (r) => history.tell(r),
      ...(history.noted ? { noted: (r: NoteRequest) => history.noted!(r) } : {}),
      finish: () => finishWriteCapture(history),
      committed: () => committedWriteCapture(history),
      triggered: async (change) => history.triggered?.(change),
    };
  }

  private removeNow(request: DeleteRequest, write: PgQuery, read?: PgQuery): Promise<DeleteResult> {
    return runPostgresRemove(this.writeHost(), request, write, read);
  }

  /**
   * Several writes as one, or none of them.
   *
   * Plain `BEGIN` / `COMMIT` on the write connection. The callback is handed
   * the same write bodies the public methods call, so every guard — the whole
   * key, the pre-flight count, the type coercion — applies inside a
   * transaction exactly as it does outside one.
   *
   * Reads, metadata checks, and preflight counts use the same leased client.
   * This preserves read-after-write visibility; it does not promise serializable
   * isolation. Call lockRecord explicitly before capturing protected originals:
   * where an App writes, other transactions of this process run beside this
   * one (writeLanes.ts), and a row read without its lock may change before
   * the write that depends on it, as a row read in another pod always could.
   */
  async transaction<T>(run: (tx: WriteTransaction) => Promise<T>): Promise<T> {
    return this.transact([], run);
  }

  private txHost(): PostgresTransactionHost {
    return {
      owner: this,
      connections: this.connections,
      writes: this.writes,
      txEpochs: this.txEpochs,
      catalogCache: this.catalogCache,
      rowSecurity: this.rowSecurity,
      watched: (work) => this.watched(work),
      schema: () => this.schema(),
      openWrite: (write, options, began) => this.openWrite(write, options, began),
      attestJournal: (write, journal) => this.attestJournal(write, journal),
      describeScoped: (db) => this.describeScoped(db),
      tenantSet: (tenant, method) => this.tenantSet(tenant, method),
      historyWrites: (write, base, query) => this.historyWrites(write, base, query),
      lockRecordNow: (request, write) => this.lockRecordNow(request, write),
      queryOn: (request, db) => this.queryOn(request, db),
      countOn: (table, filter, db) => this.countOn(table, filter, db),
      aggregateOn: (request, db) => this.aggregateOn(request, db),
      cteOn: (request, db) => this.cteOn(request, db),
      insertNow: (request, write, read, scoped) => this.insertNow(request, write, read, scoped),
      removeNow: (request, write, read) => this.removeNow(request, write, read),
      updateNow: (request, write, read) => this.updateNow(request, write, read),
      insertManyNow: (requests, write, scoped) => this.insertManyNow(requests, write, scoped),
      updateManyNow: (requests, write) => this.updateManyNow(requests, write),
    };
  }

  /* A transaction in the lanes `lane` names: a single record's write that
     keeps a history names its record, so it keeps its place behind that
     record's earlier writes. */
  private async transact<T>(lane: readonly string[], run: (tx: WriteTransaction) => Promise<T>): Promise<T> {
    return runPostgresTransact(this.txHost(), lane, run);
  }

  /**
   * Same-source records and a durable journal in one transaction, the
   * journal lent by the App framework (storeHost.ts TransactionJournal): the
   * command journal, or a public placement's. Lent through the store host,
   * never on the class, so the database browser has no journal path at all.
   *
   * The SQLite version opens `BEGIN IMMEDIATE`, which serialises every writer
   * in the file; here the transaction is plain `BEGIN` at the server's
   * default READ COMMITTED, and the journal's per-scope advisory lock does
   * the one piece of that serialisation a command needs — two deliveries of
   * the same command cannot both execute. SERIALIZABLE was the alternative
   * and was refused: it would turn unrelated concurrent commands into 40001
   * retries the SQLite path never has, and a conditional `expected` update
   * already refuses a stale row in the write itself.
   *
   * The journal is attested inside the transaction and before the callback,
   * so an unmigrated or altered layout refuses without a write. The outcome
   * contract is SQLite's: a failure after COMMIT was sent, or a rollback that
   * was not acknowledged, is `unknown`; everything else is `not_applied`.
   * `withWriteClient` destroys the client on any failure, so a connection in
   * an uncertain state is never handed to the next write.
   */
  private async journalTransaction<J, T>(
    journal: PostgresTransactionJournal<J>,
    run: JournalRun<J, T>,
    options: JournalTransactionOptions<PostgresTransactionVerifier> = {},
  ): Promise<T> {
    if (options.scope === undefined) {
      /* The verifier supplies current authority, never actor/receipt scope or record filtering. */
      if (options.ordinaryVerify !== undefined && !this.verifiedSource())
        throw new Refusal('This verified command transaction is unavailable.');
      const verify = options.ordinaryVerify;
      return this.ordinaryJournalTransaction(journal, run, verify && (async () => void (await verify())));
    }
    return this.scopedTransact(
      options.scope,
      journal,
      run as JournalRun<J | undefined, T>,
      options.verify,
      options.bound,
      options.triggers,
      options.tenant,
    );
  }

  private async ordinaryJournalTransaction<J, T>(
    journal: PostgresTransactionJournal<J>,
    run: JournalRun<J, T>,
    verify?: () => Promise<void>,
  ): Promise<T> {
    return runPostgresOrdinaryJournalTransaction(this.txHost(), journal, run, verify);
  }

  /**
   * Private same-source row enforcement, with the SQLite guarantees.
   *
   * SQLite gets "the row the scope checked is the row the write changes"
   * from `BEGIN IMMEDIATE`, which excludes every other writer for the whole
   * transaction. Here the transaction is plain `BEGIN` at the server's
   * default READ COMMITTED, and the guarantee is made per row instead: before
   * a target is scope-checked its row is taken `FOR UPDATE`, and before a
   * parent is checked its row is taken `FOR SHARE`. A lock waits for any
   * in-flight writer of that row to finish, and the guard read that follows
   * takes a fresh snapshot — READ COMMITTED gives one per statement — so it
   * sees the version that writer committed and nobody can commit another
   * until this transaction ends. A row a concurrent writer moved out of scope
   * is therefore refused, whether it moved before the check or while the
   * check waited. SERIALIZABLE would prove the same thing by aborting one of
   * the two with 40001, which the SQLite path never does and every handler
   * would have to learn to retry; the explicit locks make the refusal an
   * ordinary one.
   *
   * The catalog is read on the writer inside the transaction after the
   * scope's tables are pinned against DDL (`postgresScopeCatalog.ts`), and
   * handed out as detached evidence for the caller to attest. Outcomes are
   * the transaction contract's: a failure after COMMIT was sent, or a
   * rollback that was not acknowledged, is unknown, and the client is
   * discarded rather than reused. Everything else did not commit.
   */
  async scopeTransaction<T>(
    input: RowScope,
    run: (tx: WriteTransaction, catalog: DatabaseSchema) => Promise<T>,
    triggers?: TriggerAcceptance,
    /** `tenant`: what the row policy reads, under the backstop (PostgresAdapterOptions.rowSecurity), where it must be
     * given (`null`: deliberately none); ignored without it. */
    options: { readonly tenant?: string | null } = {},
  ): Promise<T> {
    const scope = captureRowScope(input);
    return this.scopedTransact(
      scope,
      undefined,
      (tx, _journal, catalog) => run(tx, catalog!),
      undefined,
      undefined,
      triggers,
      options.tenant,
      'scopeTransaction',
    );
  }

  /**
   * Private source-owner boundary, deliberately absent from Adapter: the
   * PostgreSQL counterpart of `SqliteAdapter.scopeVerifiedTransaction`. The
   * verifier is trusted host code — the tenant write source's attestation and
   * the store's membership fence (`assertPostgresTenantMembershipFence`) —
   * never a business callback or a wire value, and must not retain the
   * client. It runs on the leased writer inside the transaction twice: after
   * the scope's tables are pinned and the catalog read, before the callback;
   * and after the callback's operations drain, before COMMIT. It is handed the
   * catalog evidence and the adapter's own introspection on the writer, for
   * anything it pins itself. SQLite also re-verifies around every operation,
   * because its fence is a snapshot check; here the fence is row locks held
   * to the end of the transaction, so the two checks bound its lifetime.
   */
  async scopeVerifiedTransaction<T>(
    input: RowScope,
    verify: PostgresTransactionVerifier,
    run: (tx: WriteTransaction, catalog: DatabaseSchema) => Promise<T>,
    /** As scopeTransaction's. */
    options: { readonly tenant?: string | null } = {},
  ): Promise<T> {
    const scope = captureRowScope(input);
    if (typeof verify !== 'function' || typeof run !== 'function' || Object.keys(scope).some(isRuntimeRelation))
      throw new Refusal('This verified transaction is unavailable.');
    return this.scopedTransact(
      scope,
      undefined,
      (tx, _journal, catalog) => run(tx, catalog!),
      verify,
      undefined,
      undefined,
      options.tenant,
      'scopeVerifiedTransaction',
    );
  }

  /**
   * Private source-owner boundary, deliberately absent from Adapter: one
   * `REPEATABLE READ, READ ONLY` transaction on a leased reader, for trusted
   * host code that pins, attests and reads inside a single snapshot (the
   * PostgreSQL tenant read source). It is what a deferred `BEGIN` on its
   * read-only handle gives the SQLite tenant reader: every statement sees one
   * committed state. PostgreSQL takes that snapshot at the first query, not at
   * BEGIN, so an owner that takes its locks before its first query attests
   * what committed before them, and DDL after them waits. A ROLLBACK that
   * fails surfaces as TransactionOutcomeUnknown; any failure discards the
   * client rather than returning it to the pool.
   */
  async readSnapshot<T>(
    run: (snapshot: PostgresReadSnapshot) => Promise<T>,
    observeCheckout = false,
    prologue?: string,
    ahead = false,
    /* The prologue is the snapshot's whole question (a membership fence): BEGIN, the prologue and COMMIT in one
       round trip where they were two. `run` is handed its answers and nothing it can ask. */
    whole = false,
    /** What the row policy reads, under the backstop (PostgresAdapterOptions.rowSecurity), where it must be given
     * (`null`: deliberately none); ignored without it. */
    tenant?: string | null,
  ): Promise<T> {
    return readSnapshotOn(
      this.connections,
      (db, checkout) => (checkout ? PostgresAdapter.prototype.describe.call(this, db) : this.describeSnapshot(db)),
      run,
      observeCheckout,
      prologue,
      ahead,
      whole,
      this.tenantSet(tenant, 'readSnapshot'),
    );
  }

  /* The tenant's SET in a BEGIN's message (tenantSession), under the backstop alone: without it a tenant passed
     changes nothing sent, and the owner's adapter (`bypass`) is not bound by the policy. Under it, `null` sets none,
     and the policy then admits no row; no tenant at all is a caller that forgot it, refused before anything is sent
     rather than answered with an empty tenant. */
  private tenantSet(tenant: string | null | undefined, method: string): string {
    const security = this.rowSecurity;
    if (!security || security.bypass) return '';
    if (tenant === undefined)
      throw new Error(
        `${method} was asked without a tenant under the row-security backstop; pass the tenant, or null where none is meant.`,
      );
    return tenant === null ? '' : tenantSession(tenant);
  }

  /** Private source-shape owner, not an authorization proof or generic Adapter
   * capability. Only this actual adapter's native snapshot runner is used. */
  capturePinnedReadSnapshot(dependencies: readonly PostgresReadDependency[], assertCurrent: () => void): Promise<PinnedPostgresReadOwner> {
    if (typeof assertCurrent !== 'function' || isProxy(assertCurrent)) {
      throw new Refusal('The pinned PostgreSQL read snapshot is unavailable.');
    }
    const connections = pinnedReaders.get(this);
    const nativeCurrent = () => {
      if (!connections) throw new Refusal('The pinned PostgreSQL read snapshot is unavailable.');
      const descriptor = Object.getOwnPropertyDescriptor(this, 'connections');
      if (!descriptor || !('value' in descriptor) || descriptor.value !== connections) {
        throw new Refusal('The pinned PostgreSQL read snapshot is unavailable.');
      }
    };
    nativeCurrent();
    const lockPrologue = lockPinnedReadDependenciesSql(dependencies);
    const fastRun =
      !this.rowSecurity || this.rowSecurity.bypass
        ? <T>(
            run: (
              execute: (statement: SqlFragment, hint?: { binary?: true }) => Promise<QueryResult>,
              checkoutCurrent: () => void,
            ) => Promise<T>,
          ) => {
            nativeCurrent();
            return connections!.withObservedReadClient((client, checkoutCurrent) =>
              run((statement, hint) => executeReadStatement(client, statement, hint), checkoutCurrent),
            );
          }
        : undefined;
    return createPinnedPostgresReadOwner(
      <T>(run: (snapshot: PostgresReadSnapshot) => Promise<T>) => {
        nativeCurrent();
        // Its pinned catalog refuses a table under row security: no tenant's rows are read here.
        return (PostgresAdapter.prototype.readSnapshot<T>).call(this, run, true, lockPrologue, false, false, null);
      },
      dependencies,
      () => {
        nativeCurrent();
        assertCurrent();
        nativeCurrent();
      },
      fastRun,
    );
  }

  /* Scoped records and, for a command, the durable journal and fresh catalog
     evidence in one transaction. The journal is attested before the catalog
     is read, so an unmigrated layout refuses before any lock is taken. */
  private async scopedTransact<J, T>(
    scope: RowScope,
    journal: PostgresTransactionJournal<J> | undefined,
    run: JournalRun<J | undefined, T>,
    verify?: PostgresTransactionVerifier,
    bound?: RowScope,
    triggers?: TriggerAcceptance,
    tenant?: string | null,
    method = 'journalTransaction',
  ): Promise<T> {
    return runPostgresScopedTransact(this.txHost(), scope, journal, run, verify, bound, triggers, tenant, method);
  }

  /**
   * Internal runtime-owner composition, deliberately absent from Adapter: the
   * PostgreSQL counterpart of `SqliteAdapter.runtimeMaintenanceTransaction`,
   * for trusted runtime code (tenant administration) that composes its own
   * bounded maintenance facades on the leased writer and the ordinary write
   * queue. `verify` runs after BEGIN and again after the work's operations
   * drain, before COMMIT; the synchronous `assertCurrent` handed to the work
   * refuses once the transaction has ended. Raw handles must never reach
   * business handlers, policies or request callbacks. Outcomes are the
   * transaction contract's: unknown after COMMIT was sent or an unacknowledged
   * ROLLBACK, and the client is discarded rather than reused.
   */
  async runtimeMaintenanceTransaction<T>(
    verify: (client: PgQuery) => Promise<void>,
    run: (client: PgQuery, operations: TransactionOperations, assertCurrent: () => void) => Promise<T>,
  ): Promise<T> {
    return runPostgresRuntimeMaintenanceTransaction(this.txHost(), verify, run);
  }

  async close(): Promise<void> {
    await this.writes.run('all', () => this.connections.close());
  }

  private async lockRecordNow(request: DeleteRequest, write: PgQuery): Promise<void> {
    const found = await this.assertTable(request.table, write);
    if (found.isView || !['r', 'p'].includes(found.kind)) throw new Refusal('Record locks require a local keyed table.');
    const meta = await this.columnsOf(found.schema, found.name, write);
    const pk = meta.filter((column) => column.is_pk).map((column) => column.name);
    const where = buildWhere(recordLockFilter(request, pk), POSTGRES_STYLE);
    const text = `SELECT ${pk.map(POSTGRES_STYLE.quote).join(', ')} FROM ${qualified(found)}${where.text} FOR UPDATE`;
    // Locked already, behind this transaction's BEGIN (openPlain): it holds the lock until it ends.
    const held = heldLocks.get(write)?.get(lockKey(text, where.params));
    if (held) return held();
    const result = await write.query(text, where.params);
    if (result.rows.length > 1) throw new Refusal('That primary key does not identify a single record.');
  }

  /**
   * Identifiers cannot be bound, so a table name is checked against the
   * catalog before it is quoted into a statement. The check is a parameterised
   * query, which means the untrusted string never reaches SQL as syntax.
   */
  /**
   * The same check for a read, answered from the catalog read on connect when
   * it holds the name. That probe was a round trip before every list and
   * every count — two per page of rows, one per reference counted — to learn
   * what the catalog already said. A name the catalog does not hold (made
   * since) is still asked of the server; writes always are (assertTable),
   * because a view created since connecting must still refuse one.
   */
  private async readTable(id: string): Promise<Located> {
    const dot = id.indexOf('.');
    const schema = dot === -1 ? 'public' : id.slice(0, dot);
    if (RESERVED_SCHEMAS.includes(schema)) throw new Refusal('Reserved resources are runtime-only.');
    const known = this.cachedSchema ? findTable(this.cachedSchema, id) : undefined;
    if (known?.schema && !RESERVED_SCHEMAS.includes(known.schema)) {
      return { schema: known.schema, name: known.name, kind: known.isView ? 'v' : 'r', isView: known.isView };
    }
    return this.assertTable(id);
  }

  private epochOf = (db: PgQuery | undefined): string | undefined =>
    (db ? this.txEpochs.get(db) : undefined) ?? (this.epochStore === false ? epochlessEpoch() : undefined);

  private async assertTable(id: string, db?: PgQuery): Promise<Located> {
    return assertPostgresTable(id, db, this.epochOf(db), this.catalogCache, () => this.conn());
  }
}
