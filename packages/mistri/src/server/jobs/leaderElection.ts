/**
 * Native PostgreSQL leader election for scheduled Mistri jobs (`defineJobs({ leaderElection: 'postgres-advisory' })`).
 *
 * Supports two PostgreSQL coordination strategies:
 * 1. Dedicated session advisory locks (`createPostgresAdvisoryLeaderElector`) — uses a pinned
 *    `pg.Client` with TLS options, TCP keepalive, and periodic `SELECT 1` liveness probes so
 *    half-open sockets drop leadership cleanly rather than causing split-brain.
 * 2. Transaction-pooler-safe lease rows (`createPostgresLeaseLeaderElector`) — uses an atomic
 *    `INSERT ... ON CONFLICT DO UPDATE` lease row over any shared `pg.Pool` (safe behind PgBouncer
 *    `pooler: 'transaction'` where session advisory locks cannot be used).
 */
import { createHash, randomUUID } from 'node:crypto';
import { pgConnectionOptions } from '@mistriwork/engine/adapters/postgresValues.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

export interface AdvisoryLockQueryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
  end?(): Promise<void>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface PostgresAdvisoryLeaderElector {
  readonly lockKey: string;
  isLeader(): boolean;
  /** Attempt to hold or acquire leadership. Returns `true` if this replica is the active leader. */
  ensureLeader(): Promise<boolean>;
  /** Explicitly unlock/release leadership and close any dedicated session. */
  close(): Promise<void>;
}

/** Deterministically derive a signed 64-bit PostgreSQL advisory lock key for `(appId, namespace)`. */
export function advisoryLockKeyForNamespace(appId: string, namespace: string): string {
  const digest = createHash('sha256').update(`mistri:jobs:leader:${appId}:${namespace}`).digest();
  return digest.readBigInt64BE(0).toString();
}

interface PgDynamicClient extends AdvisoryLockQueryable {
  connect(): Promise<void>;
}

const DEFAULT_VERIFY_INTERVAL_MS = 15_000;
const DEFAULT_LEASE_MS = 30_000;
const JOB_LEASES_TABLE = '__mistri_job_leases';

/**
 * Create a session-pinned PostgreSQL advisory lock leader elector.
 * Rejects `pooler: 'transaction'` unless a direct session URL or custom `connect` is supplied.
 * Pass `connect` in tests to inject a mock session client without a live database.
 */
export function createPostgresAdvisoryLeaderElector(options: {
  readonly url?: string;
  readonly lockKey: string;
  readonly pooler?: 'session' | 'transaction';
  /** Direct session URL used when `url` points at a transaction-mode pooler. */
  readonly listen?: string;
  /** Interval in ms between `SELECT 1` liveness checks while holding the lock (default 15_000). */
  readonly verifyIntervalMs?: number;
  readonly connectionTimeoutMillis?: number;
  readonly now?: () => number;
  readonly connect?: () => Promise<AdvisoryLockQueryable>;
}): PostgresAdvisoryLeaderElector {
  if (options.pooler === 'transaction' && !options.listen && !options.connect) {
    throw new Error(
      'PostgreSQL advisory leader election requires a session-mode connection or explicit direct `listen` URL; ' +
        'use createPostgresLeaseLeaderElector() when running behind a transaction-mode pooler.',
    );
  }
  const targetUrl = options.listen ?? options.url ?? '';
  const verifyIntervalMs = Math.max(1_000, options.verifyIntervalMs ?? DEFAULT_VERIFY_INTERVAL_MS);
  const now = options.now ?? Date.now;

  let client: AdvisoryLockQueryable | undefined;
  let held = false;
  let lastVerifiedAt = 0;
  let closed = false;

  const dropClient = async () => {
    held = false;
    lastVerifiedAt = 0;
    const current = client;
    client = undefined;
    if (current?.end) {
      await current.end().catch(() => {});
    }
  };

  const openClient = async (): Promise<AdvisoryLockQueryable> => {
    if (client) return client;
    let opened: AdvisoryLockQueryable;
    if (options.connect) {
      opened = await options.connect();
    } else {
      const pgSpecifier = 'pg';
      const { Client } = (await import(pgSpecifier)) as { Client: new (cfg: Record<string, unknown>) => PgDynamicClient };
      const pgClient = new Client({
        ...pgConnectionOptions(targetUrl),
        keepAlive: true,
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
      });
      await pgClient.connect();
      opened = pgClient;
    }
    /* Only while it is the session in use: pg says an error and then the end of one connection, and the second can
       come once another is open. Let go of there, that one would keep the lock with nobody leading. */
    const lost = () => {
      if (client !== opened) return;
      held = false;
      lastVerifiedAt = 0;
      client = undefined;
    };
    opened.on?.('error', lost);
    opened.on?.('end', lost);
    // Closed while it connected: nothing else would end this session, and the lock it took would be held for good.
    if (closed) {
      await opened.end?.().catch(() => {});
      throw new Error('The leader elector is closed.');
    }
    client = opened;
    return opened;
  };

  return {
    lockKey: options.lockKey,
    isLeader: () => held && !closed,
    async ensureLeader(): Promise<boolean> {
      if (closed) return false;
      const t = now();
      if (held && client) {
        if (t - lastVerifiedAt < verifyIntervalMs) return true;
        try {
          await client.query('SELECT 1 AS alive');
          lastVerifiedAt = now();
          return true;
        } catch {
          await dropClient();
          return false;
        }
      }
      try {
        const session = await openClient();
        const res = await session.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [options.lockKey]);
        const row = res.rows[0];
        const acquired = row?.acquired === true || row?.pg_try_advisory_lock === true;
        // Lost or closed while it was asked: whatever it answered, that session no longer leads.
        if (client !== session) return false;
        held = acquired;
        if (acquired) lastVerifiedAt = now();
        return acquired;
      } catch {
        await dropClient();
        return false;
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const current = client;
      const wasHeld = held;
      held = false;
      lastVerifiedAt = 0;
      client = undefined;
      if (current) {
        if (wasHeld) {
          await current.query('SELECT pg_advisory_unlock($1::bigint)', [options.lockKey]).catch(() => {});
        }
        await current.end?.().catch(() => {});
      }
    },
  };
}

/**
 * Transaction-pooler-safe PostgreSQL lease-row leader elector.
 * Safe behind PgBouncer `pooler: 'transaction'` because every renew/release is a single atomic
 * SQL statement on a shared pool rather than a session-scoped advisory lock.
 */
export function createPostgresLeaseLeaderElector(options: {
  readonly queryable: AdvisoryLockQueryable;
  readonly lockKey: string;
  readonly leaseMs?: number;
  readonly holderId?: string;
  readonly now?: () => number;
}): PostgresAdvisoryLeaderElector {
  const leaseMs = Math.max(2_000, options.leaseMs ?? DEFAULT_LEASE_MS);
  const holderId = options.holderId ?? randomUUID();
  const now = options.now ?? Date.now;
  const table = runtimeTable('postgres', JOB_LEASES_TABLE);

  let schemaReady: Promise<void> | undefined;
  let heldUntil = 0;
  let closed = false;

  const ensureSchema = (): Promise<void> => {
    if (!schemaReady) {
      schemaReady = options.queryable
        .query(
          `CREATE TABLE IF NOT EXISTS ${table} (` +
            `lock_key TEXT PRIMARY KEY, ` +
            `holder_id TEXT NOT NULL, ` +
            `expires_at BIGINT NOT NULL, ` +
            `updated_at BIGINT NOT NULL` +
            `)`,
        )
        .then(() => undefined)
        .catch((err) => {
          schemaReady = undefined;
          throw err;
        });
    }
    return schemaReady;
  };

  return {
    lockKey: options.lockKey,
    isLeader: () => !closed && heldUntil > now(),
    async ensureLeader(): Promise<boolean> {
      if (closed) return false;
      const t = now();
      // Renew once half the lease has elapsed so standby replicas never preempt an active leader.
      if (heldUntil > t + Math.floor(leaseMs / 2)) return true;
      try {
        await ensureSchema();
        const expiresAt = t + leaseMs;
        const res = await options.queryable.query(
          `INSERT INTO ${table} (lock_key, holder_id, expires_at, updated_at) ` +
            `VALUES ($1, $2, $3, $4) ` +
            `ON CONFLICT (lock_key) DO UPDATE SET ` +
            `holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at ` +
            `WHERE ${table}.holder_id = EXCLUDED.holder_id OR ${table}.expires_at <= $4 ` +
            `RETURNING holder_id`,
          [options.lockKey, holderId, expiresAt, t],
        );
        const acquired = res.rows.length > 0 && res.rows[0]?.holder_id === holderId;
        heldUntil = acquired ? expiresAt : 0;
        return acquired;
      } catch {
        heldUntil = 0;
        return false;
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const wasHeld = heldUntil > 0;
      heldUntil = 0;
      if (wasHeld) {
        await options.queryable
          .query(`DELETE FROM ${table} WHERE lock_key = $1 AND holder_id = $2`, [options.lockKey, holderId])
          .catch(() => {});
      }
    },
  };
}
