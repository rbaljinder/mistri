/**
 * Native PostgreSQL advisory-lock leader election for scheduled Mistri jobs (`defineJobs({ leaderElection: 'postgres-advisory' })`).
 *
 * Uses a dedicated PostgreSQL session (`pg.Client`) holding `pg_try_advisory_lock($1::bigint)` so:
 * - Only one replica across a Kubernetes Deployment / HPA evaluates scheduled cron ticks and sweeps.
 * - If the leader process crashes or loses its DB connection, PostgreSQL automatically releases the
 *   session advisory lock and a standby replica acquires leadership on its next cycle.
 */
import { createHash } from 'node:crypto';

export interface AdvisoryLockQueryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
  end?(): Promise<void>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface PostgresAdvisoryLeaderElector {
  readonly lockKey: string;
  isLeader(): boolean;
  /** Attempt to hold or acquire the advisory lock. Returns `true` if this replica is the active leader. */
  ensureLeader(): Promise<boolean>;
  /** Explicitly unlock and close the dedicated session. */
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

/**
 * Create a session-pinned PostgreSQL advisory lock leader elector.
 * Pass `connect` in tests to inject a mock session client without a live database.
 */
export function createPostgresAdvisoryLeaderElector(options: {
  readonly url?: string;
  readonly lockKey: string;
  readonly connect?: () => Promise<AdvisoryLockQueryable>;
}): PostgresAdvisoryLeaderElector {
  let client: AdvisoryLockQueryable | undefined;
  let held = false;
  let closed = false;

  const dropClient = async () => {
    held = false;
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
      const { Client } = (await import(pgSpecifier)) as { Client: new (cfg: { connectionString: string }) => PgDynamicClient };
      const pgClient = new Client({ connectionString: options.url ?? '' });
      await pgClient.connect();
      opened = pgClient;
    }
    opened.on?.('error', () => {
      held = false;
      client = undefined;
    });
    opened.on?.('end', () => {
      held = false;
      client = undefined;
    });
    client = opened;
    return opened;
  };

  return {
    lockKey: options.lockKey,
    isLeader: () => held && !closed,
    async ensureLeader(): Promise<boolean> {
      if (closed) return false;
      if (held && client) return true;
      try {
        const session = await openClient();
        const res = await session.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [options.lockKey]);
        const row = res.rows[0];
        const acquired = row?.acquired === true || row?.pg_try_advisory_lock === true;
        held = acquired;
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
