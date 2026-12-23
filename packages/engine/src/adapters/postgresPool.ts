/**
 * The PostgreSQL connections of one database: a bounded reader pool, a
 * writer pool, and one background writer, each opened on first use, every
 * lease given back in `finally`.
 *
 * Three things vary by deployment, per manager or, for the whole process,
 * from the command line:
 *
 * - How many readers the pool may hold: for an App as many as its writers
 *   (at least balancedPoolSize and APP_READER_FLOOR, ten), four for the
 *   database browser, unless told otherwise; one to sixty-four.
 * - How many writers: balancedPoolSize for a process serving Apps unless told otherwise
 *   (`pool.write`, `--write-pool`; writeLanes.ts), one to sixty-four, each running one
 *   transaction beside the others (writeLanes.ts orders writes of one
 *   record). The database browser keeps one: its writes run one at a time,
 *   the order its Undo depends on (docs/postgresql.md).
 * - Background work — a job's command — writes through a connection of its
 *   own, so it never takes the writer a person's save is waiting for.
 * - What sits between this process and the server. Directly, or through a
 *   pooler that gives each client a whole server session, the read-only
 *   default and the statement cap are set once per physical connection.
 *   Through a transaction-mode pooler they are set per transaction instead
 *   (postgresPooler.ts): the next transaction may run on another server
 *   connection, and anything set on this one stays for the pooler's next
 *   client.
 *
 * Every checkout is metered (poolMetrics.ts) — the wait for a connection,
 * how long it was held, how many are queued now — for the operator surface.
 *
 * A connection that names replicas gets a manager per replica, sized like
 * this one's readers, and the reader handle's statements go to one of them
 * when the work they run in tolerates lag (replicas.ts). Everything that
 * leases a whole client — a snapshot, a raw SQL read, a store's read, every
 * write — stays here, on the primary.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { cancellation, onCancel, STATEMENT_TIMEOUT_MS, StatementStopped, throwIfCancelled } from './statementControl.js';
import {
  PoolBusy,
  PoolMeter,
  POOL_LIMIT_HOLD_MS,
  POOL_QUEUE_PER_CONNECTION,
  POOL_QUEUE_WAIT_MS,
  type PoolerMode,
  type PoolRole,
  type PoolRoleStats,
} from './poolMetrics.js';
import { PoolAdmission } from './poolAdmission.js';
import { holdConnections, managerConnections } from './connectionBudget.js';
import { watchSocketSilence, type SilenceStream } from './socketSilence.js';
import { pgConnectionOptions } from './postgresValues.js';
import { sealedPgOptions } from './net/untrustedDatabase.js';
import type { NetworkPolicy } from './net/networkPolicy.js';
import { transactionScoped } from './postgresPooler.js';
import {
  isRealPgClient,
  markArrayRowMode,
  needsPreparedSync,
  preparedClient,
  preparedStatementsEnabled,
  supportsArrayRowMode,
  syncPreparedClient,
} from './postgresPrepared.js';
import { balancedPoolSize, inBackgroundWork, isWriterCount, lockTimeoutMs, MAX_WRITERS, writeOrder, writerPoolSize } from './writeLanes.js';
import { startSpan } from './telemetry/trace.js';
import { delayFlights } from './dbLatency.js';
import type * as ServerTiming from './telemetry/serverTiming.js';
import { configureServerSettings, serverSettings } from './serverSettings.js';
import { PostgresKeptReads } from './postgresKeptReads.js';
import { sayUnkept } from './readWitness.js';
import { hasReplicas, MAX_REPLICAS, noteWrite, primaryReads, ReplicaSet } from './replicas.js';

export interface PgResult<Row> {
  rows: Row[];
  fields: Array<{ name: string }>;
  rowCount: number | null;
}

export interface PgQuery {
  query(text: string, params?: unknown[]): Promise<PgResult<Record<string, unknown>>>;
  query(config: { text: string; values?: unknown[]; rowMode?: string; queryMode?: 'extended' }): Promise<PgResult<unknown[]>>;
}

/** Wrap a direct-mode `pg.Client` with named prepared statements when enabled (no-op behind a transaction pooler or on mocks). */
export async function preparedDirectClient(client: PgQuery): Promise<PgQuery> {
  if (postgresPoolDefaults().pooler !== 'transaction' && preparedStatementsEnabled() && isRealPgClient(client)) {
    if (needsPreparedSync(client)) await syncPreparedClient(client);
    return preparedClient(client);
  }
  return client;
}

export interface PgClient extends PgQuery {
  release(destroy?: boolean | Error): void;
  /** Native clients expose checkout-local lifecycle events. Optional only for
   * legacy test/load adapters; observed snapshot checkouts require both. */
  on?(event: 'error' | 'end', listener: () => void): unknown;
  off?(event: 'error' | 'end', listener: () => void): unknown;
  /** The backend this client talks to: what a cancel names. */
  readonly processID?: number | null;
}

export interface PgPool extends PgQuery {
  connect(): Promise<PgClient>;
  end(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'remove', listener: () => void): void;
  readonly totalCount?: number;
}

export interface PgPoolOptions {
  connectionString?: string;
  ssl?: { rejectUnauthorized: true };
  /** TCP keepalive on the socket, and how long it is quiet before the first probe (pgConnectionOptions). */
  keepAlive?: boolean;
  keepAliveInitialDelayMillis?: number;
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  /** Idle clients the pool keeps past `idleTimeoutMillis`. */
  min?: number;
  /** Idle clients do not keep the process alive on their own. */
  allowExitOnIdle?: boolean;
  onConnect(client: PgQuery): Promise<void>;
  /** Send each query as it is asked, without waiting for the one before to be answered (node-postgres 8.21+). */
  pipeline?: boolean;
}

type PgPoolLoader = () => Promise<unknown>;

/* The leases whose client sends each query without waiting for the one before
   (a writer's, on node-postgres): what pipelined() may send together. */
const pipelining = new WeakSet<PgQuery>();
let pipelineUnavailableWarned = false;
/** This lease's client pipelines: several queries asked at once leave together. */
export const pipelines = (client: PgQuery): boolean => pipelining.has(client);
/** `wrapper` sends through `client` and nothing else: it pipelines where `client` does. */
export const pipelinesAs = (wrapper: PgQuery, client: PgQuery): void => {
  if (pipelining.has(client)) pipelining.add(wrapper);
};

/* Leases whose transaction explicitly acknowledged ROLLBACK on a healthy
   connection before COMMIT was attempted (e.g. optimistic-concurrency 409 or
   business refusal). Returning the idle connection to the pool avoids tearing
   down and SCRAM-reauthenticating a fresh TCP socket on every refusal. */
const cleanRollbacks = new WeakSet<PgQuery>();
/** Record that `client` completed an explicit ROLLBACK and returned to idle state. */
export const markCleanRollback = (client: PgQuery): void => {
  cleanRollbacks.add(client);
};

/** One aborted direct lease. A queued cancellation expires when its lease ends. */
interface BackendCancel {
  readonly pid: number;
  active: boolean;
}

/** A short-lived helper for a burst of cancellations. */
interface PgCancelClient {
  connect(): Promise<void>;
  query(text: string, params?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): void;
}
type PgClientClass = new (options: {
  connectionString?: string;
  ssl?: { rejectUnauthorized: true };
  connectionTimeoutMillis: number;
}) => PgCancelClient;

const loadPg: PgPoolLoader = async () => {
  const specifier = 'pg';
  return import(specifier).catch(() => {
    throw new Error('Postgres support needs the "pg" package. Install it with: npm install pg');
  });
};

/** The database browser's reader pool size unless a connection or the command line says otherwise.
 * An App's is balanced against its writers (appReaders). */
export const DEFAULT_READERS = 4;
/** Readers kept connected through an idle spell. Without them the first read
 * after a quiet spell paid a new connection and its two SETs — and a
 * dashboard's fan-out paid it several times at once. Two, not the whole pool:
 * a warm connection is a server backend held for nothing most of the day. */
const WARM_READERS = 2;
/** Writers kept connected through an idle spell: one, for the same reason, so the first command after a quiet
 * spell does not reconnect (a field report: about 230 ms on a hosted database). One is enough: a burst of commands
 * opens the rest as it asks, and a backend held warm per writer would cost most when the pool is widest. */
const WARM_WRITERS = 1;
/** How long an idle connection stays open: five minutes, past a lunch-hour lull but well inside what a
 * hosted database or its pooler lets a connection sit. The extra ones (beyond the warm minimum) close then. */
const IDLE_TIMEOUT_MS = 300_000;
/** The longest an idle connection may be kept: a day. Past it a forgotten setting holds a server backend for nothing,
 * and a hosted database or pooler has closed the socket long before. */
export const MAX_IDLE_SECONDS = 86_400;

/** How long a new connection may take to open before the checkout that asked for it fails: ten seconds. */
const CONNECT_TIMEOUT_MS = 10_000;
export const MIN_CONNECT_TIMEOUT_MS = 1_000;
export const MAX_CONNECT_TIMEOUT_MS = 120_000;
/** Whether `value` is a connect timeout a connection accepts: whole milliseconds from a second to two minutes. */
export function isConnectTimeoutMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_CONNECT_TIMEOUT_MS && value <= MAX_CONNECT_TIMEOUT_MS;
}
/** How much longer than the statement cap a server may be silent, a statement waiting on it, before the connection
 * is closed as dead (postgresSilence.ts): half a minute past a cap the server itself enforces, so the default never
 * cuts a statement the server would have let finish, and a connection the network dropped fails in about a minute
 * rather than the kernel's sixteen. */
const QUERY_TIMEOUT_GRACE_MS = 30_000;
export const MIN_QUERY_TIMEOUT_MS = 1_000;
export const MAX_QUERY_TIMEOUT_MS = 3_600_000;
/** Whether `value` is a silence a connection accepts: whole milliseconds from a second to an hour. */
export function isQueryTimeoutMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_QUERY_TIMEOUT_MS && value <= MAX_QUERY_TIMEOUT_MS;
}

/** Whether `value` is an idle window a connection accepts: whole seconds from 1 to a day. */
export function isIdleSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_IDLE_SECONDS;
}
/** Whether `value` is a warm-connection count a connection accepts: a whole number from 0 to the pool's largest size. */
export function isMinIdle(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_READERS;
}

/**
 * How long an idle connection stays open and how many stay connected through it, for one pool: the connection's own
 * `pool` setting, else the server's (`MISTRI_POOL_IDLE`, in seconds), else the built-in five minutes and `warm`. The
 * connection's wins, as `pool.read` wins over `--read-pool`: the deployment sets a default, one database overrides it.
 * `minIdle` is capped at the pool's size, which pg would otherwise refuse.
 */
export function resolvePoolIdle(
  options: { readonly idleSeconds?: number; readonly minIdle?: number },
  server: { readonly idleSeconds?: number },
  warm: number,
  size: number,
): { idleTimeoutMillis: number; min: number } {
  const seconds = options.idleSeconds ?? server.idleSeconds;
  return {
    idleTimeoutMillis: seconds === undefined ? IDLE_TIMEOUT_MS : seconds * 1000,
    min: Math.min(options.minIdle ?? warm, size),
  };
}
/** The most readers one database's pool may hold. Past this, a pooler in front of the server is the tool. */
export const MAX_READERS = 64;

/** What pg-pool says when no connection came free within the acquisition timeout. */
const ACQUISITION_TIMEOUT = /timeout exceeded when trying to connect/i;

/** The server refused this process another connection: too many for its role, or for the server (SQLSTATE 53300). */
const atConnectionLimit = (error: unknown): boolean =>
  error !== null && typeof error === 'object' && (error as { code?: unknown }).code === '53300';
const LIMIT_HOLD_MS = POOL_LIMIT_HOLD_MS;
/** How many times one checkout asks again after a refusal, a held connection having gone meanwhile. */
const LIMIT_ATTEMPTS = 3;

/** Whether `value` is a reader pool size a manager accepts: a whole number from 1 to 64. */
export function isReaderCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_READERS;
}

export interface PgConnectionOptions {
  /** Reader connections held at once, 1–64. The process default when absent. */
  readonly readers?: number;
  /** Writer connections held at once, 1–64, where writes are keyed (writeLanes.ts); one where they are serial. */
  readonly writers?: number;
  /** Seconds an idle connection stays open, 1 to 86400. The process's (`MISTRI_POOL_IDLE`), else five minutes, when absent. */
  readonly idleSeconds?: number;
  /** Connections each pool keeps open through an idle spell, 0 to 64 (never more than the pool's size). Two readers and one writer when absent. */
  readonly minIdle?: number;
  /** Primary readers to open in parallel at pool initialization, within the configured capacity. */
  readonly prewarmReaders?: number;
  /** Milliseconds a new connection may take to open, 1000 to 120000. Ten seconds when absent. */
  readonly connectTimeoutMs?: number;
  /** Milliseconds a server may say nothing while a statement waits on it before the connection is closed as dead
   * (postgresSilence.ts), 1000 to 3600000. The statement cap and half a minute (60 seconds) when absent. */
  readonly queryTimeoutMs?: number;
  /** How long a writer waits for a lock. The process's (`--lock-timeout`) when absent. */
  readonly lockTimeoutMs?: number;
  /** What sits between this process and the server. The process default when absent. */
  readonly pooler?: PoolerMode;
  /** The statement cap every lease runs under. Only tests lower it. */
  readonly capMs?: number;
  /** How long a checkout may queue behind a full pool before it is refused as busy (poolMetrics.ts). Only tests change it. */
  readonly queueWaitMs?: number;
  /** How many checkouts per pool connection may queue before the next is refused. Only tests change it. */
  readonly queuePerConnection?: number;
  /** Read replicas of this database, by URL: lag-tolerant reads go to them in turn (replicas.ts). */
  readonly replicas?: readonly string[];
  /** Set when an untrusted client typed the address: it is dialled sealed, through this policy (untrustedDatabase.ts). */
  readonly network?: NetworkPolicy;
  /**
   * Readers send each query as it is asked, as writers do: for an owner that
   * asks several statements of one snapshot at once and waits on them in
   * order (a tenant read source, `readSnapshot`'s `ahead`). Off for every
   * other reader, whose callers ask one statement at a time anyway.
   */
  readonly pipelineReads?: boolean;
  /** What server timing calls this database (serverTiming.ts): `app` unless a replica's manager says otherwise. */
  readonly timingLabel?: string;
  /** False for a replica's manager, whose readers its primary's manager has already counted (connectionBudget.ts). */
  readonly counted?: boolean;
  /** Only readers are ever opened here (a tenant App's replica): the budget counts them and no writer. */
  readonly readersOnly?: boolean;
  /** Optional shard identifier for per-shard read-your-write replica freshness scoping (replicas.ts). */
  readonly shardId?: string;
}

/* Server timing (telemetry/serverTiming.ts) is loaded with the first pool, not with this module: a print-and-exit
   flag reaches this file through the settings it reads and never opens a pool (test/cli-startup.test.ts counts what
   it loads). Every lease comes from a pool, so a lease always finds it loaded. */
let timing: typeof ServerTiming | undefined;

/** What no one chose: an App (keyed writes) reads as widely as it writes, never fewer, because writes without
 * readers to match only moved the queue to the reads; the database browser keeps four. */
function defaultReaders(writers: number): number {
  return writeOrder() === 'keyed' ? appReaders(writers) : DEFAULT_READERS;
}

/** The fewest readers an App's pool holds where none was chosen, whatever the cores. A page's reads leave at once,
 * each on a reader of its own where they do not share a snapshot, and on a database a round trip away a page that
 * waited for one of four readers paid its round trips in turns (a profile: one or two cores, 30 ms away). Readers
 * are opened as they are asked and all but WARM_READERS let go idle, so the floor costs connections only under load. */
export const APP_READER_FLOOR = 10;

/** An App's reader pool where none was chosen: as wide as its writers, at least the balanced size for `cores`
 * (this machine's, unless a deployment check asks for another's) and APP_READER_FLOOR. */
export function appReaders(writers: number, cores?: number): number {
  return Math.min(MAX_READERS, Math.max(APP_READER_FLOOR, balancedPoolSize(cores), writers));
}

/**
 * Default per-shard pool sizes for a sharded cluster when the operator left them
 * unset: scales down per shard and sets `minIdle: 0` so opening pools across
 * many shards does not multiply idle backends across the cluster. Explicit
 * operator settings always win.
 */
export function shardPoolDefaults(
  shardCount: number,
  requested: Readonly<{ read?: number; write?: number; minIdle?: number }> = {},
  cores?: number,
): Readonly<{ readers: number; writers: number; minIdle: number }> {
  const count = Math.max(1, Math.floor(shardCount));
  const baseWriters = balancedPoolSize(cores);
  const baseReaders = appReaders(baseWriters, cores);
  if (count <= 1) {
    return {
      readers: requested.read ?? baseReaders,
      writers: requested.write ?? baseWriters,
      minIdle: requested.minIdle ?? WARM_READERS,
    };
  }
  const divisor = Math.sqrt(count);
  const defaultShardWriters = Math.max(2, Math.min(4, Math.ceil(baseWriters / divisor)));
  const defaultShardReaders = Math.max(2, Math.min(6, Math.ceil(baseReaders / divisor)));
  return {
    readers: requested.read ?? defaultShardReaders,
    writers: requested.write ?? defaultShardWriters,
    minIdle: requested.minIdle ?? 0,
  };
}

/**
 * The defaults every manager in this process takes when it names none: the
 * command line's `--read-pool` and `--pooler`. Server-wide on purpose
 * (serverSettings.ts): besides the registry's adapters, tenant sources, the
 * job host and startup checks open pools of their own on the same databases,
 * and a transaction-mode pooler in front of one of them has to be honored by
 * every one; a per-connection switch would reach only some. Called once, at
 * startup; whatever it leaves unsaid returns to the built-in default. The
 * reader count stays unset until a manager is made: the write order, which
 * says whether this is an App, is configured after the flags are read.
 */
export function configurePostgresPools(options: { readers?: number; pooler?: PoolerMode; idleSeconds?: number }): void {
  const readers = options.readers;
  if (readers !== undefined && !isReaderCount(readers))
    throw new RangeError(`A PostgreSQL read pool holds 1 to ${MAX_READERS} connections; ${String(readers)} is not one of them.`);
  const pooler = options.pooler ?? 'session';
  if (pooler !== 'session' && pooler !== 'transaction') throw new RangeError('The pooler is "session" or "transaction".');
  if (options.idleSeconds !== undefined && !isIdleSeconds(options.idleSeconds))
    throw new RangeError(
      `A PostgreSQL idle connection stays 1 to ${MAX_IDLE_SECONDS} seconds; ${String(options.idleSeconds)} is not one of them.`,
    );
  configureServerSettings({ readers, pooler, idleSeconds: options.idleSeconds });
}

/** The defaults, as this server's settings leave them. */
export function postgresPoolDefaults(): Readonly<{
  readers: number;
  pooler: PoolerMode;
}> {
  const settings = serverSettings();
  return {
    readers: settings.readers ?? defaultReaders(writerPoolSize()),
    pooler: settings.pooler,
  };
}

/** The pools a manager opens itself; a replica's readers are another manager's. */
type OwnRole = Exclude<PoolRole, 'replica'>;

/** Separate bounded pools keep browsing read-only and transactions on one lease. */
export class PgConnectionManager {
  private reader?: Promise<PgPool>;
  private writer?: Promise<PgPool>;
  private background?: Promise<PgPool>;
  /** The pools once they exist, for the meters' physical counts. */
  private readonly opened: Partial<Record<OwnRole, PgPool>> = {};
  private closed = false;
  /* Server timing's gauges on this manager's pools, taken out at its close: each holds its pool alive. */
  private readonly gauges: Array<() => void> = [];
  private closing?: Promise<void>;
  /** What sits between this process and the server, for every lease of this manager. */
  readonly pooler: PoolerMode;
  private readonly capMs: number;
  private readonly lockMs: number;
  private readonly connectMs: number;
  private readonly silenceMs: number;
  private readonly queueWaitMs: number;
  private readonly queuePerConnection: number;
  private readonly meters: Readonly<Record<OwnRole, PoolMeter>>;
  /** The line each person-facing role's checkouts wait in, turn by turn across accounts (poolAdmission.ts). */
  private readonly admissions: Readonly<Record<'read' | 'write', PoolAdmission>>;
  /* One object, so every caller of read() holds the same handle, as when the handle was the pool itself. */
  private readonly reads: PgQuery;
  private readonly keptReads?: PostgresKeptReads;
  /** Another object once a session has failed or none is left (`sessionsRun`). */
  private run: object = {};
  /** This database's replicas, each a manager of its own whose writers are never opened. */
  private readonly replicas?: ReplicaSet<PgConnectionManager>;
  private readonly network?: NetworkPolicy;
  private readonly pipelineReads: boolean;
  private readonly timingLabel: string;
  private readonly shardId?: string;
  /** A pool the server refused another connection, held at what it had until the timer lets it ask again. */
  private readonly limitHolds: Partial<Record<OwnRole, ReturnType<typeof setTimeout>>> = {};
  /** When each pool last said it reached the connection limit: once a spell, not once a checkout. */
  private readonly limitSaid: Partial<Record<OwnRole, number>> = {};
  /** Gives back what this manager told the connection budget it may hold (connectionBudget.ts). */
  private readonly releaseBudget: () => void;
  /** Bounded concurrency for best-effort pg_cancel_backend helper connections. */
  private cancelsInFlight = 0;
  private readonly cancelQueue: BackendCancel[] = [];
  private readonly idle: { readonly idleSeconds?: number; readonly minIdle?: number };
  private readonly prewarmReaders: number;
  private readonly pendingCancels = new Set<number>();

  constructor(
    private readonly connectionString: string,
    private readonly onLoad: (pg: unknown) => void = () => {},
    private readonly load: PgPoolLoader = loadPg,
    options: PgConnectionOptions = {},
  ) {
    /* Where writes run one at a time a second writer would sit idle: the
       pool is one, whatever the connection asked for. */
    const writers = writeOrder() === 'serial' ? 1 : (options.writers ?? writerPoolSize());
    const readers = options.readers ?? serverSettings().readers ?? defaultReaders(writers);
    if (!isReaderCount(readers))
      throw new RangeError(`A PostgreSQL read pool holds 1 to ${MAX_READERS} connections; ${String(readers)} is not one of them.`);
    if (!isWriterCount(writers))
      throw new RangeError(`A PostgreSQL write pool holds 1 to ${MAX_WRITERS} connections; ${String(writers)} is not one of them.`);
    this.pooler = options.pooler ?? serverSettings().pooler;
    if (options.idleSeconds !== undefined && !isIdleSeconds(options.idleSeconds))
      throw new RangeError(
        `A PostgreSQL idle connection stays 1 to ${MAX_IDLE_SECONDS} seconds; ${String(options.idleSeconds)} is not one of them.`,
      );
    if (options.minIdle !== undefined && !isMinIdle(options.minIdle))
      throw new RangeError(`A PostgreSQL pool keeps 0 to ${MAX_READERS} idle connections; ${String(options.minIdle)} is not one of them.`);
    this.idle = { idleSeconds: options.idleSeconds, minIdle: options.minIdle };
    if (options.prewarmReaders !== undefined && (!isMinIdle(options.prewarmReaders) || options.prewarmReaders > readers))
      throw new RangeError(`PostgreSQL prewarmReaders must be a whole number from 0 to the read pool size (${readers}).`);
    this.prewarmReaders = options.prewarmReaders ?? 0;
    if (options.connectTimeoutMs !== undefined && !isConnectTimeoutMs(options.connectTimeoutMs))
      throw new RangeError(
        `A PostgreSQL connection opens within ${MIN_CONNECT_TIMEOUT_MS} to ${MAX_CONNECT_TIMEOUT_MS} ms; ${String(options.connectTimeoutMs)} is not one of them.`,
      );
    if (options.queryTimeoutMs !== undefined && !isQueryTimeoutMs(options.queryTimeoutMs))
      throw new RangeError(
        `A PostgreSQL connection waits ${MIN_QUERY_TIMEOUT_MS} to ${MAX_QUERY_TIMEOUT_MS} ms on a silent server; ${String(options.queryTimeoutMs)} is not one of them.`,
      );
    this.connectMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.network = options.network;
    this.pipelineReads = options.pipelineReads === true;
    this.timingLabel = options.timingLabel ?? 'app';
    this.shardId = options.shardId;
    this.capMs = options.capMs ?? STATEMENT_TIMEOUT_MS;
    this.silenceMs = options.queryTimeoutMs ?? this.capMs + QUERY_TIMEOUT_GRACE_MS;
    this.queueWaitMs = options.queueWaitMs ?? POOL_QUEUE_WAIT_MS;
    this.queuePerConnection = options.queuePerConnection ?? POOL_QUEUE_PER_CONNECTION;
    this.lockMs = Math.min(options.lockTimeoutMs ?? lockTimeoutMs(), this.capMs);
    this.meters = Object.freeze({
      read: new PoolMeter('read', readers),
      write: new PoolMeter('write', writers),
      background: new PoolMeter('background', 1),
    });
    this.admissions = Object.freeze({
      read: new PoolAdmission('read', readers, readers * this.queuePerConnection),
      write: new PoolAdmission('write', writers, writers * this.queuePerConnection),
    });
    const replicas = options.replicas ?? [];
    if (replicas.length > MAX_REPLICAS)
      throw new RangeError(`A connection names at most ${MAX_REPLICAS} replicas; this one names ${replicas.length}.`);
    /* A manager may open readers, writers and the background writer; a replica's own are readers only. */
    const releases =
      options.counted === false
        ? []
        : [
            holdConnections(
              connectionString,
              options.readersOnly ? readers : managerConnections(readers, writers),
              () => this.read() as never,
            ),
            ...replicas.map((url) => holdConnections(url, readers)),
          ];
    this.releaseBudget = () => releases.forEach((release) => release());
    /* Sized as this manager's readers are, the same pooler, cap and queue
       bounds: a replica is where this pool's reads go, so it must hold them. */
    if (replicas.length)
      this.replicas = new ReplicaSet(
        replicas.map(
          (url) =>
            new PgConnectionManager(url, onLoad, load, {
              ...options,
              readers,
              writers,
              replicas: undefined,
              prewarmReaders: undefined,
              counted: false,
              timingLabel: 'app-replica',
            }),
        ),
        undefined,
        { primarySaturated: () => this.meters.read.waiting() > 0 },
      );
    const run = (client: PgQuery, text: unknown, params?: unknown) =>
      (client.query as (text: unknown, params?: unknown) => Promise<unknown>)(text, params);
    const statement = (text: unknown, params?: unknown) => {
      const batch = this.pipelineReads && !this.replicas && this.pooler === 'session' ? readBatches.getStore() : undefined;
      if (batch) {
        let slot = batch.get(this);
        if (!slot) {
          let resolveHold!: () => void;
          let rejectHold!: (err: unknown) => void;
          const hold = new Promise<void>((resolve, reject) => {
            resolveHold = resolve;
            rejectHold = reject;
          });
          void hold.catch(() => {});
          let resolveClient!: (c: PgQuery) => void;
          let rejectClient!: (err: unknown) => void;
          const clientPromise = new Promise<PgQuery>((resolve, reject) => {
            resolveClient = resolve;
            rejectClient = reject;
          });
          void clientPromise.catch(() => {});
          const done = this.withClient(
            false,
            async (client) => {
              resolveClient(client);
              await hold;
            },
            false,
          ).catch((err) => {
            rejectClient(err);
          });
          const created: PipelinedReadSlot = {
            client: clientPromise,
            pending: new Set(),
            hasError: false,
            firstError: undefined,
            finish: () => {
              if (created.hasError) rejectHold(created.firstError);
              else resolveHold();
            },
            done,
          };
          slot = created;
          batch.set(this, slot);
        }
        const active = slot;
        const p = active.client.then((client) => run(client, text, params));
        active.pending.add(p);
        void p.then(
          () => {
            active.pending.delete(p);
          },
          (err) => {
            if (!active.hasError) {
              active.hasError = true;
              active.firstError = err;
            }
            active.pending.delete(p);
          },
        );
        return p;
      }
      const primary = () => this.withClient(false, (client) => run(client, text, params), false);
      return this.replicas
        ? this.replicas.read((replica) => replica.withReadClient((client) => run(client, text, params)), primary, this.shardId)
        : primary();
    };
    /* Not over replicas or a transaction-mode pooler, and not a test's own driver (postgresKeptReads.ts says why). */
    if (this.load === loadPg && !this.replicas && this.pooler === 'session' && process.env.MISTRI_PG_KEPT_READS !== 'off') {
      const kept = new PostgresKeptReads((text) => this.withClient(false, (client) => client.query(text), false));
      this.keptReads = kept;
      const query = (text: unknown, params?: unknown) => kept.through(text, params, () => statement(text, params));
      this.reads = { query: query as PgQuery['query'] };
    } else this.reads = { query: statement as PgQuery['query'] };
    if (this.load === loadPg) markArrayRowMode(this.reads);
  }

  /**
   * A handle for single statements on the reader pool. Each statement leases
   * a client of its own for exactly its length, which is what `pool.query`
   * did — so the checkout is metered, a cancel knows which client to stop,
   * and behind a transaction-mode pooler the statement runs inside a
   * read-only transaction of its own.
   */
  async read(): Promise<PgQuery> {
    await this.pool('read');
    return this.reads;
  }

  /** Whether a read through any handle here is told to a witness (readWitness.ts): kept, or said not to be. */
  get saysItsReads(): boolean {
    return this.keptReads !== undefined;
  }

  /**
   * The unbroken run of sessions reads are on now, for an owner of snapshots that keeps by them itself: another
   * object once a snapshot's numbers could have been given again, and none where they say nothing of what was
   * committed (postgresKeptReads.ts says when that is).
   */
  get sessionsRun(): object | undefined {
    return this.keptReads && this.run;
  }

  /** Native snapshot owners opt into callback drain after cancellation. A
   * callback must settle after its driver operations are destroyed; arbitrary
   * never-settling application work cannot offer a bounded drain guarantee. */
  async withReadClient<T>(run: (client: PgQuery) => Promise<T>, destroyAfter = false, drainCancelled = false): Promise<T> {
    sayUnkept();
    return this.withClient(false, run, destroyAfter, drainCancelled);
  }

  /** Private native snapshot seam: guard observes this exact checkout, not
   * instantaneous remote-server health. Ordinary read/write behavior is unchanged. */
  async withObservedReadClient<T>(run: (client: PgQuery, current: () => void) => Promise<T>): Promise<T> {
    sayUnkept();
    return this.withClient(
      false,
      (client, current) => {
        if (!current) throw new Error('Observed PostgreSQL checkout is unavailable.');
        return run(client, current);
      },
      false,
      true,
      true,
    );
  }

  /** A writer for one transaction: from the writer pool, or inside background work (asBackgroundWork) the background writer. */
  async withWriteClient<T>(run: (client: PgQuery) => Promise<T>, destroyAfter = false): Promise<T> {
    sayUnkept();
    return this.withClient(true, run, destroyAfter);
  }

  /** The meters of the pools opened so far, readers first, then each replica's readers. Readable after close. */
  stats(): readonly PoolRoleStats[] {
    const own = (['read', 'write', 'background'] as const).flatMap((role) => {
      const pool = this.opened[role];
      if (!pool) return [];
      const total = (pool as { totalCount?: unknown }).totalCount;
      return [this.meters[role].stats(this.pooler, typeof total === 'number' ? total : null)];
    });
    const replicas = (this.replicas?.pools ?? []).flatMap((replica, index) =>
      replica.stats().map((stats): PoolRoleStats => ({
        ...stats,
        role: 'replica',
        replica: index + 1,
      })),
    );
    return [...own, ...replicas];
  }

  /** Whether this database names any replica. */
  hasReplicas(): boolean {
    return this.replicas !== undefined;
  }

  /** True when the read admission queue would immediately refuse the current caller with PoolBusy. */
  readPoolSaturated(): boolean {
    return this.admissions.read.wouldRefuse();
  }

  /**
   * `work` on each replica in use now, its failures left out: what live sync
   * asks of every healthy replica before it tells readers of a change, so a
   * refetch it sets off reads a replica that has the change (server/live).
   */
  async onHealthyReplicas<T>(work: (client: PgQuery) => Promise<T>): Promise<T[]> {
    const set = this.replicas;
    if (!set) return [];
    const answers = await Promise.allSettled(
      set.pools.map((replica, index) => (set.healthy(index) ? replica.withReadClient(work) : Promise.reject(new Error('passed over')))),
    );
    return answers.flatMap((answer) => (answer.status === 'fulfilled' ? [answer.value] : []));
  }

  /** Each replica: whether it is in use now, and how many reads it answered and handed back to the primary. */
  replicaHealth(): ReadonlyArray<{
    replica: number;
    healthy: boolean;
    served: number;
    fellBack: number;
  }> {
    const set = this.replicas;
    return set
      ? set.pools.map((_, index) => ({
          replica: index + 1,
          healthy: set.healthy(index),
          served: set.served[index],
          fellBack: set.fellBack[index],
        }))
      : [];
  }

  close(): Promise<void> {
    this.closed = true;
    this.releaseBudget();
    for (const off of this.gauges.splice(0)) off();
    for (const timer of Object.values(this.limitHolds)) clearTimeout(timer);
    this.closing ??= Promise.allSettled([this.endPools(), ...(this.replicas?.pools ?? []).map((replica) => replica.close())]).then(
      (results) => {
        const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failed) throw failed.reason;
      },
    );
    return this.closing;
  }

  /* What pg is told about where to connect: the URL, or for an untrusted
     address every part spelled out so nothing comes from this process. */
  private dialOptions(): Partial<ReturnType<typeof pgConnectionOptions>> {
    return this.network
      ? (sealedPgOptions(this.connectionString, this.network) as Partial<ReturnType<typeof pgConnectionOptions>>)
      : pgConnectionOptions(this.connectionString);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Postgres connection manager is closed.');
  }

  private async pool(role: OwnRole): Promise<PgPool> {
    this.assertOpen();
    const pending =
      role === 'write'
        ? (this.writer ??= this.createPool('write'))
        : role === 'background'
          ? (this.background ??= this.createPool('background'))
          : (this.reader ??= this.createPool('read'));
    const pool = await pending;
    this.assertOpen();
    return pool;
  }

  private async createPool(role: OwnRole): Promise<PgPool> {
    const pg = await this.load();
    timing ??= await import('./telemetry/serverTiming.js');
    this.assertOpen();
    this.onLoad(pg);
    const module = pg as {
      Pool?: new (options: PgPoolOptions) => PgPool;
      default?: { Pool?: new (options: PgPoolOptions) => PgPool };
    };
    const Pool = module.Pool ?? module.default?.Pool;
    if (!Pool) throw new Error('Could not find a Pool export in the "pg" package.');
    const write = role !== 'read';
    const session = this.pooler === 'session';
    const idle = resolvePoolIdle(this.idle, serverSettings(), role === 'read' ? WARM_READERS : WARM_WRITERS, this.meters[role].size);
    const pool = new Pool({
      ...this.dialOptions(),
      max: this.meters[role].size,
      connectionTimeoutMillis: this.connectMs,
      idleTimeoutMillis: idle.idleTimeoutMillis,
      /* Readers and the foreground writers keep a few connections warm
         (the background writer, which runs jobs that are not waited on, keeps none). The
         idle ones never keep the process alive by themselves, so a one-shot
         mode that forgets to close still exits: that is why the writer
         sets this too, now that it holds a connection through idle. */
      allowExitOnIdle: true,
      ...(role === 'background' ? {} : { min: idle.min }),
      /* A writer sends each statement as it is asked, not after the one
         before it is answered: a transaction that asks several at once
         (pipelined, postgresTransactionHandle.ts) pays one round trip for
         them. One asked at a time is sent and answered exactly as before.
         A reader only where its owner asked (pipelineReads). */
      ...(write || this.pipelineReads ? { pipeline: true } : {}),
      /* pg awaits this hook for every physical client before its first
         checkout. Behind a transaction-mode pooler a session setting would
         land on whichever server connection the client holds at that moment
         and stay there for the pooler's next client, so nothing is set; each
         lease sets its own, per transaction. */
      onConnect: async (client) => {
        /* A leased client's 'error' is its own to hear: the pool listens only
           while it is idle, and a backend ended under a lease (a failover, a
           pg_terminate_backend) would otherwise end the process. The query it
           was running rejects with the same failure, which is where it is
           answered. */
        (client as PgClient).on?.('error', () => {});
        if (
          !pipelineUnavailableWarned &&
          (write || this.pipelineReads) &&
          (client as { pipeline?: unknown }).pipeline !== true &&
          typeof (client as { _pulseQueryQueue?: unknown })._pulseQueryQueue === 'function'
        ) {
          pipelineUnavailableWarned = true;
          console.warn(
            'mistri: the installed "pg" driver does not support query pipelining (upgrade pg to >= 8.20, e.g. pg@^8.23.0); parallel queries on a shared read snapshot will run sequentially.',
          );
        }
        /* A server gone silent under a statement is closed here, not waited out (socketSilence.ts): before the
           session's own settings, which are statements too. */
        const watched = client as unknown as {
          connection?: { stream?: SilenceStream };
          _getActiveQuery?(): unknown;
          _activeQuery?: unknown;
        };
        if (typeof watched._getActiveQuery === 'function' || '_activeQuery' in watched) {
          watchSocketSilence(
            watched.connection?.stream,
            () => Boolean(typeof watched._getActiveQuery === 'function' ? watched._getActiveQuery() : watched._activeQuery),
            this.silenceMs,
          );
        }
        if (!session) return;
        /* One message: all session settings leave in a single round trip on connect. */
        await client.query(
          write
            ? `SET statement_timeout = '${this.capMs / 1000}s'; SET lock_timeout = '${this.lockMs}ms'`
            : `SET default_transaction_read_only = on; SET statement_timeout = '${this.capMs / 1000}s'`,
        );
      },
    });
    // pg removes failed idle clients itself; an unhandled pool error would crash Node.
    const lost = () => {
      this.run = {};
      this.keptReads?.forget();
    };
    pool.on('error', lost);
    // With no session left nothing would hear the server fail.
    if (role === 'read' && this.keptReads)
      pool.on('remove', () => {
        if (!pool.totalCount) lost();
      });
    this.opened[role] = pool;
    // The first schema read awaits this shared initialization before the
    // server listens. Let pg run onConnect on each client and put it back
    // immediately. A partial warmup leaves the usual checkout in charge of
    // reporting a database outage or handling a lower connection limit.
    if (role === 'read' && this.prewarmReaders > 0) {
      const results = await Promise.allSettled(
        Array.from({ length: this.prewarmReaders }, async () => {
          const client = await pool.connect();
          client.release();
        }),
      );
      const failed = results.filter((result) => result.status === 'rejected').length;
      if (failed) console.warn(`mistri: could not prewarm ${failed} of ${this.prewarmReaders} PostgreSQL readers. Continuing on demand.`);
    }
    /* In use and waiting, for the process entry of server timing (a no-op when it is off). pg-pool's own counters. */
    const counts = pool as unknown as {
      totalCount?: number;
      idleCount?: number;
      waitingCount?: number;
    };
    if (timing.serverTimingOn() && !this.closed)
      this.gauges.push(
        timing.registerGauge(`pool-${role}-use`, () => (counts.totalCount ?? 0) - (counts.idleCount ?? 0)),
        timing.registerGauge(`pool-${role}-wait`, () => counts.waitingCount ?? 0),
      );
    /* With server timing on, the round trip from here to this database, once, on a connection of its own: a
       driver without a Client (a test's) is not measured. */
    if (!write)
      void timing.probeRoundTrips(this.timingLabel, () => {
        const found = pg as {
          Client?: PgClientClass;
          default?: { Client?: PgClientClass };
        };
        const Client = found.Client ?? found.default?.Client;
        return Client && new Client({ ...this.dialOptions(), connectionTimeoutMillis: 10_000 });
      });
    return pool;
  }

  /* `write` stays a boolean: test/support/tenantDialects.ts intercepts every
     lease here, by that flag, to fault a writer's COMMIT and nothing else. */
  private async withClient<T>(
    write: boolean,
    run: (client: PgQuery, current?: () => void) => Promise<T>,
    destroyAfter: boolean,
    drainCancelled = false,
    observeCheckout = false,
  ): Promise<T> {
    const role: OwnRole = !write ? 'read' : inBackgroundWork() ? 'background' : 'write';
    /* Only reads are stopped on cancel: a write that has started runs to its
       end, so its outcome is known rather than guessed. */
    const signal = write ? undefined : cancellation();
    throwIfCancelled(signal);
    const pool = await this.pool(role);
    /* A write that finds every writer busy says so on the request's trace
       (the dev observer): the wait for a connection, beside the wait in its
       lane (writeLanes.ts) and the statements that follow. */
    const waiting =
      write && this.meters[role].full()
        ? startSpan('writer wait', {
            childOnly: true,
            attributes: { 'db.client.connection.pool.name': role },
          })
        : undefined;
    const meter = this.meters[role];
    /* The background writer is one connection that background work waits for by design, for as long as the driver's
       connect timeout rather than the queue-wait budget a person's read or write has. Its line is bounded all the
       same: past the queue's length, or past that timeout, the work is answered busy before anything was leased, so
       a job's command, a delivery or a workflow step is asked again (temporarily_unavailable, a retry) instead of
       a burst of them failing together as an unavailable store. */
    const bounded = role !== 'background';
    if (!bounded && meter.waiting() >= meter.size * this.queuePerConnection) {
      meter.refuse();
      throw new PoolBusy('write', 'queue_full');
    }
    const checkout = meter.begin();
    const timed = timing?.serverTimingOn() ? timing : undefined;
    const had = timed?.poolWait(`${this.timingLabel}-${role}`);
    let client: PgClient;
    /* A person's checkout waits its turn in the manager's own line, and only
       then asks the driver, for a connection that is its: the line and the
       connection share the one queue-wait budget. */
    let place: (() => void) | undefined;
    try {
      if (bounded) {
        const deadline = performance.now() + this.queueWaitMs;
        const admitted = timed?.poolWait(`${this.timingLabel}-${role}-admission`);
        try {
          place = await this.admissions[role].enter(this.queueWaitMs, signal);
        } finally {
          admitted?.();
        }
        // Cancellation can race a handoff from the previous owner.
        if (signal?.aborted) throw new StatementStopped('cancelled');
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new PoolBusy(role, 'queue_timeout');
        client = await this.connectWithin(
          pool,
          role,
          Math.max(1, remaining),
          () => {
            const held = place;
            place = undefined;
            return held;
          },
          signal,
        );
        // A delayed event loop can settle the driver's promise ahead of its
        // overdue timer. No statement has run, so this client is safe to reuse.
        if (signal?.aborted || performance.now() >= deadline) {
          client.release();
          if (signal?.aborted) throw new StatementStopped('cancelled');
          throw new PoolBusy(role, 'queue_timeout');
        }
      } else client = await this.connectHeld(pool, role);
      had?.();
    } catch (error) {
      had?.();
      place?.();
      if (error instanceof PoolBusy) {
        checkout.failed(true);
        waiting?.fail('pool_busy');
        waiting?.end();
        throw error;
      }
      const timedOut = ACQUISITION_TIMEOUT.test(error instanceof Error ? error.message : '');
      checkout.failed(error instanceof StatementStopped && error.reason === 'cancelled' ? 'cancelled' : timedOut);
      waiting?.fail('pool_timeout');
      waiting?.end();
      if (!bounded && timedOut) throw new PoolBusy('write', 'queue_timeout', error);
      throw error;
    }
    waiting?.end();
    timing?.timeClient(client, this.timingLabel);
    delayFlights(client);
    const giveBack = checkout.acquired();
    const scoped =
      this.pooler === 'transaction'
        ? transactionScoped(client, {
            role: write ? 'write' : 'read',
            capMs: this.capMs,
            untrusted: destroyAfter,
            ...(write ? { lockTimeoutMs: this.lockMs } : {}),
            /* A writer's client pipelines (below): a statement it sends outside
               a transaction leaves with its BEGIN and COMMIT, in one round trip. */
            pipelines: (client as { pipeline?: unknown }).pipeline === true,
          })
        : undefined;
    let destroy = destroyAfter;
    /* A cancelled client never goes back to the pool: the cancel travels on
       another connection and can land late, and it must not land on a
       statement a later lease of the same backend has started. */
    let backendCancel: BackendCancel | undefined;
    let cancelled = false;
    let released = false;
    let invalidateHealth = () => {},
      removeHealthListeners = () => {};
    const release = (destroyed: boolean) => {
      if (released) return;
      released = true;
      invalidateHealth();
      client.release(destroyed);
    };
    /* Behind a transaction-mode pooler the backend id a client was told is
       the pooler's, not the server's, so a pg_cancel_backend by it would
       stop whatever unrelated statement holds that id on the server. The
       ordinary caller stops waiting at once instead; snapshot owners destroy
       the client first and then drain their callback. Server work remains
       bounded by the transaction's cap, not by local callback completion. */
    let stop: ((error: Error) => void) | undefined;
    const stopped =
      scoped && signal && !drainCancelled
        ? new Promise<never>((_, reject) => {
            stop = reject;
          })
        : undefined;
    void stopped?.catch(() => {});
    const disarm = onCancel(signal, () => {
      cancelled = true;
      invalidateHealth();
      if (scoped) {
        const reason = new StatementStopped('cancelled');
        if (drainCancelled) {
          // Invalidate continuations first, then break active driver I/O before
          // awaiting callback/finally drain. This drains local promises, not
          // server locks: server work may persist until its configured cap.
          // Never cancel a pooler's backend ID.
          scoped.close(reason);
          // A release exception must not escape the AbortSignal listener. The
          // operation remains cancelled, and still waits for its callback.
          try {
            release(true);
          } catch {
            /* No retry of a possibly released client. */
          }
        } else {
          scoped.close(reason);
          stop?.(reason);
        }
      } else backendCancel = this.cancel(client.processID);
    });
    let lent: PgQuery | undefined;
    let health: (() => void) | undefined;
    try {
      this.assertOpen();
      throwIfCancelled(signal);
      let borrowed: PgQuery = scoped ?? client;
      if (!scoped && !destroyAfter && preparedStatementsEnabled() && isRealPgClient(client)) {
        if (needsPreparedSync(client)) await syncPreparedClient(client);
        borrowed = preparedClient(client);
      }
      if (observeCheckout) {
        if (typeof client.on !== 'function' || typeof client.off !== 'function')
          throw new Error('Observed PostgreSQL checkout is unavailable.');
        let healthy = true;
        const on = client.on,
          off = client.off;
        invalidateHealth = () => {
          healthy = false;
        };
        removeHealthListeners = () => {
          off.call(client, 'error', invalidateHealth);
          off.call(client, 'end', invalidateHealth);
        };
        on.call(client, 'error', invalidateHealth);
        on.call(client, 'end', invalidateHealth);
        health = () => {
          this.assertOpen();
          throwIfCancelled(signal);
          if (!healthy || released) throw new Error('Observed PostgreSQL checkout is unavailable.');
        };
        const current = health,
          target = borrowed;
        function query(text: string, params?: unknown[]): Promise<PgResult<Record<string, unknown>>>;
        function query(config: { text: string; values?: unknown[]; rowMode?: string }): Promise<PgResult<unknown[]>>;
        async function query(text: string | { text: string; values?: unknown[]; rowMode?: string }, params?: unknown[]) {
          try {
            current();
            const result = typeof text === 'string' ? await target.query(text, params) : await target.query(text);
            current();
            return result;
          } catch (error) {
            invalidateHealth();
            throw error;
          }
        }
        borrowed = Object.freeze({ query });
        if (supportsArrayRowMode(target)) markArrayRowMode(borrowed);
      }
      /* A write's own reads — the pre-flight count, a reread — are of the
         primary it writes. */
      lent = borrowed;
      /* A lease that runs statements it does not control (destroyAfter: the
         SQL tool's) brackets each in a savepoint it awaits first
         (postgresPooler.ts), so one sent behind another would overtake it:
         that lease asks one at a time. */
      if ((client as { pipeline?: unknown }).pipeline === true && !destroyAfter) pipelining.add(borrowed);
      const running = write && hasReplicas() ? primaryReads(() => run(borrowed, health)) : run(borrowed, health);
      if (stopped) void running.catch(() => {});
      const out = await (stopped ? Promise.race([running, stopped]) : running);
      health?.();
      await scoped?.settle();
      health?.();
      if (drainCancelled) throwIfCancelled(signal);
      return out;
    } catch (error) {
      let cleanRollback = false;
      if (lent !== undefined && cleanRollbacks.delete(lent) && !destroyAfter && !cancelled && !scoped) {
        try {
          health?.();
          cleanRollback = true;
        } catch {
          cleanRollback = false;
        }
      }
      destroy = !cleanRollback;
      if (scoped && !cancelled) await scoped.settle().catch(() => {});
      if (cancelled) throw error instanceof StatementStopped ? error : new StatementStopped('cancelled', undefined, { cause: error });
      throw error;
    } finally {
      if (lent !== undefined) cleanRollbacks.delete(lent);
      /* The person who wrote reads the primary for a while after, so the
         list they go back to shows what they saved (replicas.ts). Noted
         however the write ended: a failed one may still have committed. */
      if (write) noteWrite(Date.now(), this.shardId);
      disarm();
      if (backendCancel) this.retireCancel(backendCancel);
      try {
        release(destroy || cancelled);
      } finally {
        try {
          removeHealthListeners();
        } finally {
          try {
            giveBack();
          } finally {
            place?.();
          }
        }
      }
    }
  }

  /**
   * A connection, or PoolBusy once what is left of the queue-wait budget, `waitMs`, is spent. The driver
   * cannot withdraw a request it has queued, so one that arrives late is given
   * straight back to the pool rather than leaked — and its admission slot stays
   * held until that late connect settles so concurrent timeouts cannot pile
   * phantom waiters onto pg-pool.
   */
  private connectWithin(
    pool: PgPool,
    role: 'read' | 'write',
    waitMs: number,
    claimPlace: () => (() => void) | undefined,
    signal?: AbortSignal,
  ): Promise<PgClient> {
    // Fast path: when pg-pool already has an idle backend ready and no limit hold is active,
    // `pool.connect()` resolves immediately on the microtask without allocating a libuv timer.
    const idleCount = (pool as { readonly idleCount?: number }).idleCount;
    if (typeof idleCount === 'number' && idleCount > 0 && !this.limitHolds[role]) {
      return this.connectHeld(pool, role);
    }
    const connecting = this.connectHeld(pool, role);
    return new Promise<PgClient>((resolve, reject) => {
      let over = false;
      let latePlace: (() => void) | undefined;
      // A cancelled caller can leave now, but the driver's lease still owns
      // the slot until it resolves or rejects. Never lend a late client to it.
      const timer = setTimeout(() => {
        disarm?.();
        over = true;
        latePlace = claimPlace();
        reject(new PoolBusy(role, 'queue_timeout'));
      }, waitMs);
      const disarm =
        signal &&
        onCancel(signal, () => {
          clearTimeout(timer);
          over = true;
          latePlace = claimPlace();
          reject(new StatementStopped('cancelled'));
        });
      connecting.then(
        (client) => {
          clearTimeout(timer);
          disarm?.();
          if (over) {
            try {
              client.release();
            } finally {
              latePlace?.();
            }
          } else resolve(client);
        },
        (error) => {
          clearTimeout(timer);
          disarm?.();
          if (over) latePlace?.();
          else reject(error);
        },
      );
    });
  }

  /**
   * `pool.connect()`, within the connections the server allows. Refused
   * another one (53300), the pool is held at the connections it has, so this
   * checkout and the next wait for one of them as they would behind a full
   * pool, and it asks for more again after LIMIT_HOLD_MS; holding none, the
   * checkout is refused as busy. A refusal at open leased nothing, so nothing
   * on any connection moved: a tenant writer stays open on it
   * (tenantWriteSource.ts). It used to rise as a database fault, and a
   * tenant writer closed for it and reopened into the same refusal, again and
   * again, with two commands in three failing at three users while its one
   * connection sat idle (a field report: pools sized past the role's limit).
   */
  private async connectHeld(pool: PgPool, role: OwnRole): Promise<PgClient> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await pool.connect();
      } catch (error) {
        if (!atConnectionLimit(error)) throw error;
        const held = this.holdAtLimit(pool, role, error);
        if (!held || this.closed || attempt >= LIMIT_ATTEMPTS)
          throw new PoolBusy(role === 'read' ? 'read' : 'write', 'connection_limit', error);
      }
    }
  }

  /** Holds `pool` at the connections it has (pg-pool reads `options.max` at each checkout), says so once a spell, and returns how many. */
  private holdAtLimit(pool: PgPool, role: OwnRole, refusal: unknown): number {
    const found = pool as { totalCount?: unknown; options?: { max?: unknown } };
    const held = typeof found.totalCount === 'number' ? found.totalCount : 0;
    const size = this.meters[role].size;
    const options = found.options;
    if (held > 0 && options && typeof options.max === 'number') {
      const most = Math.min(options.max, held);
      options.max = most;
      const line = role === 'background' ? undefined : this.admissions[role];
      line?.resize(most);
      clearTimeout(this.limitHolds[role]);
      const timer = setTimeout(() => {
        delete this.limitHolds[role];
        options.max = size;
        line?.resize(size);
      }, LIMIT_HOLD_MS);
      timer.unref?.();
      this.limitHolds[role] = timer;
    }
    const now = Date.now();
    if (now - (this.limitSaid[role] ?? -Infinity) >= LIMIT_HOLD_MS) {
      this.limitSaid[role] = now;
      const why = refusal instanceof Error ? refusal.message : 'refused';
      console.error(
        `mistri: connection limit reached: the ${this.timingLabel} ${role} pool holds ${held} of ${size} connections; the database refused another (${why}). ` +
          (held
            ? `It goes on with ${held} and asks for more in ${LIMIT_HOLD_MS / 1000} s. `
            : 'Its checkouts are answered busy (503, try again) until one opens. ') +
          "This process's pools ask for more connections than the database allows: lower the pools (--read-pool, --write-pool, the auth pool) or raise the limit.",
      );
    }
    return held;
  }

  /** A cancel must be able to run even when all readers are busy. Keep at most
   * two helpers and eight queued requests. Overflow relies on statement_timeout. */
  private cancel(pid: number | null | undefined): BackendCancel | undefined {
    if (!pid || this.closed || this.pendingCancels.has(pid) || this.cancelQueue.length >= 8) return;
    const request = { pid, active: true };
    this.pendingCancels.add(pid);
    if (this.cancelsInFlight < 2) void this.runCancel(request);
    else this.cancelQueue.push(request);
    return request;
  }

  private retireCancel(request: BackendCancel): void {
    request.active = false;
    const index = this.cancelQueue.indexOf(request);
    if (index < 0) return; // A helper already took it or finished.
    this.cancelQueue.splice(index, 1);
    this.pendingCancels.delete(request.pid);
  }

  private async runCancel(first: BackendCancel): Promise<void> {
    this.cancelsInFlight += 1;
    let current: BackendCancel | undefined = first;
    try {
      const pg = (await this.load()) as {
        Client?: PgClientClass;
        default?: { Client?: PgClientClass };
      };
      const Client = pg.Client ?? pg.default?.Client;
      if (!Client || !first.active) return;
      const client = new Client({
        ...this.dialOptions(),
        connectionTimeoutMillis: 10_000,
      });
      client.on('error', () => {});
      await client.connect();
      try {
        // Reuse this authenticated connection only for already waiting cancels.
        // A read may have finished during connect. Never target its old PID.
        while (current) {
          if (current.active) await client.query('SELECT pg_cancel_backend($1)', [current.pid]);
          this.pendingCancels.delete(current.pid);
          current = this.closed ? undefined : this.cancelQueue.shift();
        }
      } finally {
        await client.end().catch(() => {});
      }
    } catch {
      /* The statement's cap still stops it. */
    } finally {
      if (current) this.pendingCancels.delete(current.pid);
      this.cancelsInFlight -= 1;
      if (!this.closed) {
        const next = this.cancelQueue.shift();
        if (next) void this.runCancel(next);
      }
    }
  }

  private async endPools(): Promise<void> {
    const opened = await Promise.allSettled([this.reader, this.writer, this.background]);
    const ended = await Promise.allSettled(opened.map((result) => (result.status === 'fulfilled' ? result.value?.end() : undefined)));
    const failed = ended.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
}

/** The pool shape a holder of a shared manager names: the sizes, whether its readers pipeline, and its timeouts. */
export type SharedPoolShape = Pick<
  PgConnectionOptions,
  'readers' | 'writers' | 'pipelineReads' | 'readersOnly' | 'connectTimeoutMs' | 'queryTimeoutMs'
>;

/** The reader and writer counts a manager takes for `shape`: its own, else the process's (`--read-pool`, `--write-pool`) or the defaults. */
export function poolSizes(shape: Pick<SharedPoolShape, 'readers' | 'writers'> = {}): { readers: number; writers: number } {
  const writers = writeOrder() === 'serial' ? 1 : (shape.writers ?? writerPoolSize());
  return { writers, readers: shape.readers ?? serverSettings().readers ?? defaultReaders(writers) };
}

/* The managers holders share, by database URL and the settings that make two managers alike (sharedPgConnections). */
const sharedManagers = new Map<string, { manager: PgConnectionManager; holders: number }>();
/* A load hook told apart by identity in the key: two holders share only where they load pg alike. */
const loadHooks = new WeakMap<object, number>();
let hooks = 0;
const hookId = (hook: object): number => {
  let id = loadHooks.get(hook);
  if (id === undefined) loadHooks.set(hook, (id = ++hooks));
  return id;
};

/**
 * The manager every holder of `url` with this `shape` shares, instead of one
 * each. Every pool sized for its process and blind to its neighbors was how a
 * tenant App came to hold `3R + 6W + 5` connections on one database — its
 * reader, discovery, writer, administration and support each with a manager of
 * their own (docs/postgresql.md) — while each sat mostly idle: a field
 * deployment whose role allowed eighteen ran fixed four-and-four pools and
 * still could not fit. Shared, the readers and writers are one pool for all of
 * them, sized once, and counted once (connectionBudget.ts).
 *
 * What sharing leaves alone: each holder keeps its own write lanes
 * (writeLanes.ts), so per-record order is what it was; and a manager is shared
 * only with holders that would have built the same one — the URL, the sizes
 * after the process defaults, the pooler, the lock wait and the load hook all
 * in the key — so a handler mounted with settings of its own never borrows
 * another's pools.
 *
 * Each call is one holder. The handle is the manager behind a proxy whose
 * `close` lets that holder go — once, however often it is called — and the
 * pools close with the last holder; everything else is the manager's own, so
 * the handle passes wherever a manager does (`instanceof` too).
 */
export function sharedPgConnections(url: string, shape: SharedPoolShape = {}, onLoad?: (pg: unknown) => void): PgConnectionManager {
  const { readers, writers } = poolSizes(shape);
  const pipelineReads = shape.pipelineReads === true;
  const readersOnly = shape.readersOnly === true;
  const key = JSON.stringify([
    url,
    readers,
    writers,
    pipelineReads,
    readersOnly,
    serverSettings().pooler,
    lockTimeoutMs(),
    onLoad ? hookId(onLoad) : 0,
    shape.connectTimeoutMs ?? 0,
    shape.queryTimeoutMs ?? 0,
  ]);
  let entry = sharedManagers.get(key);
  if (!entry) {
    const manager = new PgConnectionManager(url, onLoad, undefined, {
      readers,
      writers,
      pipelineReads,
      readersOnly,
      ...(shape.connectTimeoutMs !== undefined ? { connectTimeoutMs: shape.connectTimeoutMs } : {}),
      ...(shape.queryTimeoutMs !== undefined ? { queryTimeoutMs: shape.queryTimeoutMs } : {}),
    });
    entry = { manager, holders: 0 };
    sharedManagers.set(key, entry);
  }
  const held = entry;
  held.holders += 1;
  let released = false;
  const close = (): Promise<void> => {
    if (released) return Promise.resolve();
    released = true;
    held.holders -= 1;
    if (held.holders > 0) return Promise.resolve();
    if (sharedManagers.get(key) === held) sharedManagers.delete(key);
    return held.manager.close();
  };
  /* Methods are bound once per handle: a store asks for withWriteClient on every statement. Kept by the function
     found, not its name, so a method replaced on the class (a test's mock) is the one called. */
  const bound = new WeakMap<object, unknown>();
  return new Proxy(held.manager, {
    get(target, property) {
      if (property === 'close') return close;
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      let method = bound.get(value);
      if (method === undefined) bound.set(value, (method = (value as (...args: unknown[]) => unknown).bind(target)));
      return method;
    },
  });
}

/** What a runtime store leases for each of its transactions: one writer
 * client, returned (or destroyed, on failure) before the call resolves. */
export type PgWriteClientSource = Pick<PgConnectionManager, 'withWriteClient'>;

interface PipelinedReadSlot {
  client: Promise<PgQuery>;
  pending: Set<Promise<unknown>>;
  hasError: boolean;
  firstError: unknown;
  finish: () => void;
  done: Promise<void>;
}

const readBatches = new AsyncLocalStorage<Map<PgConnectionManager, PipelinedReadSlot>>();

/**
 * Run a short group of concurrent read statements (such as a view's rows and its
 * count) on one leased pipelined reader connection instead of two separate pool
 * checkouts. Every pending statement drains before the connection is returned
 * (or destroyed, if any statement failed).
 */
export async function withPipelinedReadBatch<T>(work: () => Promise<T>): Promise<T> {
  if (readBatches.getStore()) return work();
  const batch = new Map<PgConnectionManager, PipelinedReadSlot>();
  return readBatches.run(batch, async () => {
    try {
      return await work();
    } finally {
      for (const slot of batch.values()) {
        if (slot.pending.size > 0) await Promise.allSettled([...slot.pending]);
        slot.finish();
        await slot.done;
      }
      batch.clear();
    }
  });
}
