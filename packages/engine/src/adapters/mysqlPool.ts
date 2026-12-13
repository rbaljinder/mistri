/**
 * Connection pool manager for MySQL 8 / MariaDB (`mysql2/promise`).
 *
 * Mirrors `postgresPool.ts` safety and performance guarantees via Mistri's
 * shared `ManagedLane` runtime:
 * - Separate read and write pools; the write pool is opened lazily on first write.
 * - Fair per-account admission queue (`PoolAdmission` / `PoolBusy` 503),
 *   checkout/hold telemetry (`PoolMeter`), and OTel wait spans.
 * - Process-wide connection budget tracking (`holdConnections`).
 * - Dead-socket silence watchdog (`watchSocketSilence`) + TCP keepalive.
 * - Clean-rollback connection reuse so 409 conflicts / refusals never tear down sockets.
 * - Optional read replicas (`ReplicaSet`) with read-your-own-writes primary pinning.
 * - Read connections execute `SET SESSION TRANSACTION READ ONLY` and session
 *   statement timeout (`MAX_EXECUTION_TIME` on MySQL 8+, `max_statement_time`
 *   on MariaDB) on connect.
 * - `multipleStatements: false` is enforced unconditionally.
 * - `{ supportBigNumbers: true, bigNumberStrings: true }` keeps integers > 2^53 lossless.
 * - `AbortSignal` cancellation issues `KILL QUERY <threadId>` on a secondary connection.
 * - Statements emit OTel spans & dev-observer telemetry via `observeStatement('mysql', ...)`
 *   with zero overhead when tracing/observing is off.
 */
import { STATEMENT_TIMEOUT_MS } from './statementControl.js';
import type { PoolRoleStats } from './poolMetrics.js';
import { ManagedLane } from './poolRuntime.js';
import { holdConnections } from './connectionBudget.js';
import { watchSocketSilence, type SilenceStream } from './socketSilence.js';
import { observeStatement } from './telemetry/drivers.js';
import { ReplicaSet } from './replicas.js';
import { parseMysqlUrlOptions } from './mysqlValues.js';

export type MysqlServerFlavor = 'mysql' | 'mariadb';

interface MysqlFieldPacket {
  readonly name: string;
}

interface MysqlOkPacket {
  readonly affectedRows?: number;
  readonly changedRows?: number;
  readonly insertId?: number | string | bigint;
}

export interface MysqlQueryResult {
  readonly rows: Record<string, unknown>[];
  readonly fields: readonly MysqlFieldPacket[];
  readonly affectedRows?: number;
  readonly insertId?: number | string | bigint;
}

interface MysqlArrayResult {
  readonly rows: unknown[][];
  readonly fields: readonly MysqlFieldPacket[];
  readonly affectedRows?: number;
}

export interface MysqlQuery {
  query(sql: string, params?: readonly unknown[]): Promise<MysqlQueryResult>;
  queryRowsAsArray(sql: string, params?: readonly unknown[]): Promise<MysqlArrayResult>;
}

export interface MysqlClient extends MysqlQuery {
  readonly threadId?: number | null;
  /** Underlying physical connection identity (reused across checkouts) so session setup runs once per TCP session. */
  readonly sessionKey?: object;
  release(destroy?: boolean): void;
}

export interface MysqlPool {
  getConnection(): Promise<MysqlClient>;
  end(): Promise<void>;
}

export interface MysqlConnectionOptions {
  /** Reader pool size (default 4, clamped 1..64). */
  readers?: number;
  /** Writer pool size (default 1, clamped 1..64). */
  writers?: number;
  /** Idle connection timeout in seconds (default 300). */
  idleSeconds?: number;
  /** Connect timeout in milliseconds (default 10_000). */
  connectTimeoutMs?: number;
  /** Statement timeout in milliseconds (default STATEMENT_TIMEOUT_MS). */
  queryTimeoutMs?: number;
  /** Optional read replica URLs (`mysql://…` or `mariadb://…`). */
  replicas?: readonly string[];
  /** Optional custom pool factory for tests or custom transports. */
  createPool?: (role: 'read' | 'write', options: MysqlDriverPoolOptions) => Promise<MysqlPool>;
}

export interface MysqlDriverPoolOptions {
  readonly host: string;
  readonly port: number;
  readonly user?: string;
  readonly password?: string;
  readonly database?: string;
  readonly ssl?: Record<string, unknown>;
  readonly connectionLimit: number;
  readonly connectTimeout: number;
  readonly idleTimeout: number;
  readonly multipleStatements: false;
  readonly supportBigNumbers: true;
  readonly bigNumberStrings: true;
  readonly waitForConnections: true;
  readonly queueLimit: number;
  readonly enableKeepAlive: true;
  readonly keepAliveInitialDelay: number;
  readonly flags: readonly string[];
}

export interface MysqlPoolTelemetry {
  readonly flavor: MysqlServerFlavor;
  readonly version: string;
  readonly defaultSchema: string | undefined;
  readonly roles: readonly PoolRoleStats[];
}

const DEFAULT_READERS = 4;
const DEFAULT_WRITERS = 1;
const DEFAULT_IDLE_SECONDS = 300;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const KEEPALIVE_DELAY_MS = 10_000;
const SILENCE_GRACE_MS = 30_000;

/* Connections that acknowledged a clean ROLLBACK before COMMIT (e.g. optimistic
   409 conflict or business refusal) can be returned to the pool instead of
   tearing down and re-handshaking a fresh TCP/TLS socket. */
const cleanMysqlRollbacks = new WeakSet<MysqlClient>();
export const markMysqlCleanRollback = (client: MysqlClient): void => {
  cleanMysqlRollbacks.add(client);
};

function clampPoolSize(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(64, Math.floor(value)));
}

interface RawMysql2Connection {
  threadId?: number | null;
  stream?: SilenceStream;
  connection?: { stream?: SilenceStream };
  query(
    sql: string | { sql: string; values?: readonly unknown[]; rowsAsArray?: boolean },
    values?: readonly unknown[],
  ): Promise<[unknown, MysqlFieldPacket[] | undefined]>;
  release(): void;
  destroy?(): void;
}

interface RawMysql2Pool {
  getConnection(): Promise<RawMysql2Connection>;
  end(): Promise<void>;
}

interface RawMysql2PromiseModule {
  createPool(options: Record<string, unknown>): RawMysql2Pool;
}

/* One silence watchdog and active-query counter per physical TCP socket (mysql2/promise
   allocates a fresh PoolConnection wrapper per checkout while reusing raw.connection.stream). */
const watchedMysqlStreams = new WeakMap<SilenceStream, { active: number }>();

function trackMysqlStream(stream: SilenceStream | undefined, silenceMs: number): { active: number } {
  if (!stream) return { active: 0 };
  let state = watchedMysqlStreams.get(stream);
  if (!state) {
    state = { active: 0 };
    watchedMysqlStreams.set(stream, state);
    watchSocketSilence(stream, () => state!.active > 0, silenceMs);
  }
  return state;
}

function wrapMysql2Connection(raw: RawMysql2Connection, silenceMs: number): MysqlClient {
  const stream = raw.stream ?? raw.connection?.stream;
  const streamState = trackMysqlStream(stream, silenceMs);
  const sessionKey: object = (raw.connection as object | undefined) ?? (stream as object | undefined) ?? raw;

  const client: MysqlClient = {
    sessionKey,
    get threadId() {
      return raw.threadId ?? null;
    },
    query(sql: string, params?: readonly unknown[]): Promise<MysqlQueryResult> {
      return observeStatement('mysql', sql, params, async () => {
        streamState.active += 1;
        try {
          const [result, fields] = await raw.query(sql, params);
          if (Array.isArray(result)) {
            return {
              rows: result as Record<string, unknown>[],
              fields: (fields ?? []).map((f) => ({ name: f.name })),
            };
          }
          const ok = (result ?? {}) as MysqlOkPacket;
          return {
            rows: [],
            fields: [],
            affectedRows: ok.affectedRows,
            insertId: ok.insertId,
          };
        } finally {
          streamState.active = Math.max(0, streamState.active - 1);
        }
      });
    },
    queryRowsAsArray(sql: string, params?: readonly unknown[]): Promise<MysqlArrayResult> {
      return observeStatement('mysql', sql, params, async () => {
        streamState.active += 1;
        try {
          const [result, fields] = await raw.query({ sql, values: params, rowsAsArray: true });
          if (Array.isArray(result)) {
            return {
              rows: result as unknown[][],
              fields: (fields ?? []).map((f) => ({ name: f.name })),
            };
          }
          const ok = (result ?? {}) as MysqlOkPacket;
          return {
            rows: [],
            fields: [],
            affectedRows: ok.affectedRows,
          };
        } finally {
          streamState.active = Math.max(0, streamState.active - 1);
        }
      });
    },
    release(destroy?: boolean) {
      if (destroy && typeof raw.destroy === 'function') {
        try {
          raw.destroy();
          return;
        } catch {
          /* Fall back to release if destroy throws on a closed socket. */
        }
      }
      raw.release();
    },
  };
  return client;
}

/** Wrap a custom/test `MysqlClient` with `observeStatement` so test pools emit spans identically. */
function observeClient(client: MysqlClient): MysqlClient {
  return {
    sessionKey: client.sessionKey ?? client,
    get threadId() {
      return client.threadId;
    },
    query(sql: string, params?: readonly unknown[]): Promise<MysqlQueryResult> {
      return observeStatement('mysql', sql, params, () => client.query(sql, params));
    },
    queryRowsAsArray(sql: string, params?: readonly unknown[]): Promise<MysqlArrayResult> {
      return observeStatement('mysql', sql, params, () => client.queryRowsAsArray(sql, params));
    },
    release(destroy?: boolean) {
      client.release(destroy);
    },
  };
}

async function createDriverPool(options: MysqlDriverPoolOptions, silenceMs: number): Promise<MysqlPool> {
  const pkg = 'mysql2/promise';
  let mod: unknown;
  try {
    mod = await import(pkg);
  } catch {
    throw new Error('MySQL / MariaDB support requires the "mysql2" package. Install it with: npm install mysql2');
  }
  const resolved = (mod as { default?: RawMysql2PromiseModule }).default ?? (mod as RawMysql2PromiseModule);
  if (typeof resolved?.createPool !== 'function') {
    throw new Error('Loaded "mysql2/promise" module does not export createPool().');
  }
  const rawPool = resolved.createPool(options as unknown as Record<string, unknown>);
  return {
    async getConnection(): Promise<MysqlClient> {
      const conn = await rawPool.getConnection();
      return wrapMysql2Connection(conn, silenceMs);
    },
    async end(): Promise<void> {
      await rawPool.end();
    },
  };
}

/** Probe a MySQL/MariaDB read replica's replication lag via `SHOW REPLICA STATUS` / `SHOW SLAVE STATUS`. */
export async function probeMysqlReplicaLag(
  url: string,
): Promise<{ readonly inRecovery: boolean; readonly lagBytes: number | null; readonly lagMs: number | null }> {
  const pkg = 'mysql2/promise';
  let mod: unknown;
  try {
    mod = await import(pkg);
  } catch {
    throw new Error('Optional MySQL driver "mysql2" is not installed; install mysql2 to probe MySQL replica lag.');
  }
  const resolved = (mod as { default?: { createConnection?: unknown }; createConnection?: unknown }).default ?? mod;
  const createConnection = (
    resolved as {
      createConnection?: (uri: string) => Promise<{
        query: (sql: string) => Promise<[Array<Record<string, unknown>>]>;
        end: () => Promise<void>;
      }>;
    }
  )?.createConnection;
  if (typeof createConnection !== 'function') {
    throw new Error('Loaded "mysql2/promise" module does not export createConnection().');
  }
  const conn = await createConnection(url);
  try {
    let rows: Array<Record<string, unknown>> = [];
    try {
      [rows] = await conn.query('SHOW REPLICA STATUS');
    } catch {
      [rows] = await conn.query('SHOW SLAVE STATUS');
    }
    const row = rows[0];
    if (!row) return { inRecovery: false, lagBytes: null, lagMs: null };
    const secBehind = row.Seconds_Behind_Source ?? row.Seconds_Behind_Master;
    const lagMs = secBehind === null || secBehind === undefined ? null : Math.round(Number(secBehind) * 1000 * 100) / 100;
    return { inRecovery: true, lagBytes: 0, lagMs };
  } finally {
    await conn.end().catch(() => {});
  }
}

/** Detect whether a server version string is MariaDB or MySQL. */
export function detectMysqlFlavor(version: string): MysqlServerFlavor {
  return /mariadb/i.test(version) ? 'mariadb' : 'mysql';
}

/** Build the session timeout statement for MySQL 8+ (`MAX_EXECUTION_TIME`) vs MariaDB (`max_statement_time`). */
export function sessionTimeoutSql(flavor: MysqlServerFlavor, timeoutMs: number): string {
  const clamped = Math.max(100, Math.min(STATEMENT_TIMEOUT_MS, Math.floor(timeoutMs)));
  if (flavor === 'mariadb') {
    const seconds = Math.max(0.1, Number((clamped / 1000).toFixed(3)));
    return `SET SESSION max_statement_time = ${seconds}`;
  }
  return `SET SESSION MAX_EXECUTION_TIME = ${clamped}`;
}

/**
 * Manages separate read and write pools for one MySQL/MariaDB connection.
 * The write pool is opened lazily on first write/transaction; browsing never
 * acquires a writable session.
 */
export class MysqlPoolManager {
  private readPoolPromise: Promise<MysqlPool> | null = null;
  private writePoolPromise: Promise<MysqlPool> | null = null;
  private readonly initializedRead = new WeakSet<object>();
  private readonly readLane: ManagedLane;
  private readonly writeLane: ManagedLane;
  private readonly readerLimit: number;
  private readonly writerLimit: number;
  private readonly idleSeconds: number;
  private readonly connectTimeoutMs: number;
  private readonly queryTimeoutMs: number;
  private readonly silenceMs: number;
  private readonly parsed;
  private readonly releaseBudget: () => void;
  private readonly replicaManagers: readonly MysqlPoolManager[];
  private readonly replicaSet: ReplicaSet<MysqlPoolManager> | null;
  private closed = false;
  private serverFlavor: MysqlServerFlavor = 'mysql';
  private serverVersion = '';
  private flavorDetected = false;

  constructor(
    connectionString: string,
    private readonly options: MysqlConnectionOptions = {},
  ) {
    this.parsed = parseMysqlUrlOptions(connectionString);
    this.readerLimit = clampPoolSize(options.readers, DEFAULT_READERS);
    this.writerLimit = clampPoolSize(options.writers, DEFAULT_WRITERS);
    this.idleSeconds = options.idleSeconds ?? DEFAULT_IDLE_SECONDS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.queryTimeoutMs = options.queryTimeoutMs ?? STATEMENT_TIMEOUT_MS;
    this.silenceMs = this.queryTimeoutMs + SILENCE_GRACE_MS;
    this.readLane = new ManagedLane({ role: 'read', size: this.readerLimit });
    this.writeLane = new ManagedLane({ role: 'write', size: this.writerLimit });
    this.releaseBudget = holdConnections(connectionString, this.readerLimit + this.writerLimit);

    const replicaUrls = options.replicas?.length ? options.replicas : [];
    this.replicaManagers = replicaUrls.map(
      (url) =>
        new MysqlPoolManager(url, {
          readers: this.readerLimit,
          writers: 1,
          idleSeconds: this.idleSeconds,
          connectTimeoutMs: this.connectTimeoutMs,
          queryTimeoutMs: this.queryTimeoutMs,
          ...(options.createPool ? { createPool: options.createPool } : {}),
        }),
    );
    this.replicaSet = this.replicaManagers.length
      ? new ReplicaSet(this.replicaManagers, undefined, { primarySaturated: () => this.readLane.stats().saturated })
      : null;
  }

  /** Default database named in the connection URL, if any. */
  get defaultDatabase(): string | undefined {
    return this.parsed.database;
  }

  /** Detected server flavor (`'mysql'` or `'mariadb'`). */
  get flavor(): MysqlServerFlavor {
    return this.serverFlavor;
  }

  /** Detected server version string (populated on first connection). */
  get version(): string {
    return this.serverVersion;
  }

  private driverOptions(connectionLimit: number): MysqlDriverPoolOptions {
    return {
      host: this.parsed.host,
      port: this.parsed.port,
      ...(this.parsed.user !== undefined ? { user: this.parsed.user } : {}),
      ...(this.parsed.password !== undefined ? { password: this.parsed.password } : {}),
      ...(this.parsed.database !== undefined ? { database: this.parsed.database } : {}),
      ...(this.parsed.ssl !== undefined ? { ssl: this.parsed.ssl } : {}),
      connectionLimit,
      connectTimeout: this.connectTimeoutMs,
      idleTimeout: this.idleSeconds * 1000,
      multipleStatements: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      waitForConnections: true,
      queueLimit: connectionLimit * 64,
      enableKeepAlive: true,
      keepAliveInitialDelay: KEEPALIVE_DELAY_MS,
      /* Report matched rows rather than byte-changed rows so idempotent updates match Postgres/SQLite. */
      flags: ['FOUND_ROWS'],
    };
  }

  private async ensurePool(role: 'read' | 'write'): Promise<MysqlPool> {
    if (this.closed) throw new Error('MySQL connection pool is closed.');
    const existing = role === 'read' ? this.readPoolPromise : this.writePoolPromise;
    if (existing) return existing;
    const opts = this.driverOptions(role === 'read' ? this.readerLimit : this.writerLimit);
    const created = (
      this.options.createPool
        ? this.options.createPool(role, opts).then((pool) => ({
            async getConnection(): Promise<MysqlClient> {
              return observeClient(await pool.getConnection());
            },
            end: () => pool.end(),
          }))
        : createDriverPool(opts, this.silenceMs)
    ).catch((error) => {
      if (role === 'read') this.readPoolPromise = null;
      else this.writePoolPromise = null;
      throw error;
    });
    if (role === 'read') this.readPoolPromise = created;
    else this.writePoolPromise = created;
    return created;
  }

  private async prepareReadConnection(client: MysqlClient): Promise<void> {
    const key = client.sessionKey ?? client;
    if (this.initializedRead.has(key)) return;
    if (!this.flavorDetected) {
      try {
        const res = await client.query('SELECT VERSION() AS v');
        const v = String(res.rows[0]?.v ?? '');
        if (v) {
          this.serverVersion = v;
          this.serverFlavor = detectMysqlFlavor(v);
        }
      } catch {
        /* Keep default flavor when a minimal mock does not answer VERSION(). */
      }
      this.flavorDetected = true;
    }
    await client.query('SET SESSION TRANSACTION READ ONLY');
    try {
      await client.query(sessionTimeoutSql(this.serverFlavor, this.queryTimeoutMs));
    } catch {
      /* Older servers or restricted proxies may reject session execution-time variables. */
    }
    this.initializedRead.add(key);
  }

  /**
   * Issue `KILL QUERY <threadId>` on an auxiliary reader connection when a
   * caller aborts an in-flight read via `AbortSignal` / `withCancellation`.
   */
  async killQuery(threadId: number): Promise<void> {
    if (!Number.isSafeInteger(threadId) || threadId <= 0 || this.closed) return;
    try {
      const pool = await this.ensurePool('read');
      const killer = await pool.getConnection();
      try {
        await killer.query(`KILL QUERY ${threadId}`);
      } finally {
        killer.release();
      }
    } catch {
      /* Best-effort cancel: query may already have finished. */
    }
  }

  /** Lease a read-only connection, honoring `PoolAdmission`, `PoolMeter`, `ReplicaSet`, and `AbortSignal` `KILL QUERY`. */
  async withReader<T>(work: (client: MysqlClient) => Promise<T>, options: { timeoutMs?: number; allowReplica?: boolean } = {}): Promise<T> {
    const runOnPrimary = async (): Promise<T> => {
      const pool = await this.ensurePool('read');
      let customTimeout = false;
      return this.readLane.run<MysqlClient, T>(
        {
          acquire: () => pool.getConnection(),
          cancel: (client) => {
            const tid = client.threadId;
            if (typeof tid === 'number' && tid > 0) return this.killQuery(tid);
          },
          release: async (client, destroy) => {
            let drop = destroy;
            if (customTimeout && !drop) {
              try {
                await client.query(sessionTimeoutSql(this.serverFlavor, this.queryTimeoutMs));
              } catch {
                drop = true;
              }
            }
            client.release(drop);
          },
        },
        async (client) => {
          await this.prepareReadConnection(client);
          if (options.timeoutMs !== undefined && options.timeoutMs !== this.queryTimeoutMs) {
            try {
              await client.query(sessionTimeoutSql(this.serverFlavor, options.timeoutMs));
              customTimeout = true;
            } catch {
              /* Ignore if the server does not allow overriding per-session timeout. */
            }
          }
          return work(client);
        },
      );
    };

    if (options.allowReplica && this.replicaSet) {
      return this.replicaSet.read((replica) => replica.withReader(work, { timeoutMs: options.timeoutMs }), runOnPrimary);
    }
    return runOnPrimary();
  }

  /** Lease a writable connection from the separate write pool (lazily opened on first write). */
  async withWriter<T>(work: (client: MysqlClient) => Promise<T>): Promise<T> {
    const pool = await this.ensurePool('write');
    return this.writeLane.run<MysqlClient, T>(
      {
        write: true,
        acquire: () => pool.getConnection(),
        isCleanRollback: (client) => {
          if (!cleanMysqlRollbacks.has(client)) return false;
          cleanMysqlRollbacks.delete(client);
          return true;
        },
        release: (client, destroy) => {
          cleanMysqlRollbacks.delete(client);
          client.release(destroy);
        },
      },
      work,
    );
  }

  /** Run a single read-only query on the reader pool (routing to a replica when allowed and lag-tolerant). */
  query(sql: string, params?: readonly unknown[], options?: { timeoutMs?: number; allowReplica?: boolean }): Promise<MysqlQueryResult> {
    return this.withReader((client) => client.query(sql, params), options);
  }

  /** Pool statistics for read and (if opened) write roles. */
  stats(): readonly PoolRoleStats[] {
    const out: PoolRoleStats[] = [this.readLane.stats()];
    if (this.writePoolPromise) out.push(this.writeLane.stats());
    return out;
  }

  /** Structured pool & server telemetry snapshot for `perf` / `objects` tools. */
  telemetry(): MysqlPoolTelemetry {
    return {
      flavor: this.serverFlavor,
      version: this.serverVersion,
      defaultSchema: this.parsed.database,
      roles: this.stats(),
    };
  }

  /** Inspect server tables, sizes, active InnoDB transactions, routines, and triggers via the read pool. */
  async inspectCatalogTelemetry(schema?: string): Promise<{
    tableSizes: Record<string, unknown>[];
    innodbTransactions: Record<string, unknown>[];
    routines: Record<string, unknown>[];
    triggers: Record<string, unknown>[];
  }> {
    const targetSchema = schema ?? this.parsed.database;
    const filter = targetSchema
      ? 'WHERE TABLE_SCHEMA = ?'
      : "WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')";
    const params = targetSchema ? [targetSchema] : [];
    const [sizes, trx, routines, triggers] = await Promise.all([
      this.query(
        `SELECT TABLE_SCHEMA AS table_schema, TABLE_NAME AS table_name, ENGINE AS engine, TABLE_ROWS AS approx_rows, DATA_LENGTH AS data_bytes, INDEX_LENGTH AS index_bytes FROM information_schema.TABLES ${filter} ORDER BY (COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)) DESC LIMIT 200`,
        params,
      ).then((r) => r.rows),
      this.query(`SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id, trx_query FROM information_schema.INNODB_TRX LIMIT 100`)
        .then((r) => r.rows)
        .catch(() => []),
      this.query(
        `SELECT ROUTINE_SCHEMA AS routine_schema, ROUTINE_NAME AS routine_name, ROUTINE_TYPE AS routine_type, DATA_TYPE AS data_type FROM information_schema.ROUTINES ${targetSchema ? 'WHERE ROUTINE_SCHEMA = ?' : "WHERE ROUTINE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')"} ORDER BY ROUTINE_SCHEMA, ROUTINE_NAME LIMIT 200`,
        params,
      )
        .then((r) => r.rows)
        .catch(() => []),
      this.query(
        `SELECT TRIGGER_SCHEMA AS trigger_schema, TRIGGER_NAME AS trigger_name, EVENT_MANIPULATION AS event, EVENT_OBJECT_TABLE AS table_name, ACTION_TIMING AS timing FROM information_schema.TRIGGERS ${targetSchema ? 'WHERE TRIGGER_SCHEMA = ?' : "WHERE TRIGGER_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')"} ORDER BY TRIGGER_SCHEMA, TRIGGER_NAME LIMIT 200`,
        params,
      )
        .then((r) => r.rows)
        .catch(() => []),
    ]);
    return { tableSizes: sizes, innodbTransactions: trx, routines, triggers };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.readLane.close();
    this.writeLane.close();
    this.releaseBudget();
    const pools = [this.readPoolPromise, this.writePoolPromise];
    this.readPoolPromise = null;
    this.writePoolPromise = null;
    await Promise.all([
      ...pools.map(async (pending) => {
        if (!pending) return;
        try {
          const pool = await pending;
          await pool.end();
        } catch {
          /* Ignore errors from a pool that failed to initialize. */
        }
      }),
      ...this.replicaManagers.map((replica) => replica.close()),
    ]);
  }
}
