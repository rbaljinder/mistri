/**
 * Plain Cloudflare Worker primitives targeting Queues, Durable Objects, and D1 bindings directly,
 * with zero Containers dependency:
 * - `createQueueJobBridge`: typed job enqueue + batch consumer with optional D1 idempotency deduplication
 * - `createDurableLeaseCoordinator`: distributed lease locks, write fences, and presence heartbeats over DO storage
 * - `createD1SessionStore` + `D1_SESSION_STORAGE_SQL`: lightweight D1 session storage with TTL pruning
 */
import type { D1DatabaseLike } from './workerStorage.js';

const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertSqlIdent(name: string, label: string): string {
  if (!SAFE_SQL_IDENT.test(name)) throw new Error(`Invalid SQL ${label}: ${name}`);
  return name;
}

/* ============================================================================
 * 1. Cloudflare Queue Job Bridge (`createQueueJobBridge`)
 * ========================================================================== */

/** Minimal Cloudflare Queue producer binding contract. */
export interface QueueProducerLike<T = unknown> {
  send(body: T, options?: { contentType?: string; delaySeconds?: number }): Promise<void>;
  sendBatch?(messages: readonly { body: T; contentType?: string; delaySeconds?: number }[]): Promise<void>;
}

/** Minimal Cloudflare Queue message delivered to a Worker `queue()` handler. */
export interface QueueMessageLike<T = unknown> {
  readonly id: string;
  readonly timestamp?: Date;
  readonly body: T;
  readonly attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** Minimal Cloudflare Queue batch delivered to a Worker `queue()` handler. */
export interface QueueMessageBatchLike<T = unknown> {
  readonly queue: string;
  readonly messages: readonly QueueMessageLike<T>[];
}

export interface QueuedJobEnvelope<T> {
  readonly jobId: string;
  readonly kind: string;
  readonly payload: T;
  readonly enqueuedAt: string;
  readonly idempotencyKey?: string;
}

export interface QueueJobBridgeOptions<T> {
  /** Cloudflare Queue producer binding used by `enqueue()` / `enqueueBatch()`. */
  readonly queue: QueueProducerLike<QueuedJobEnvelope<T>>;
  /** Optional D1 database for idempotency deduplication across redeliveries. */
  readonly dedupDb?: D1DatabaseLike;
  /** Dedup table name when `dedupDb` is provided (defaults to `'mistri_queue_dedup'`). */
  readonly dedupTable?: string;
  /** Maximum attempts before permanently acknowledging a poison message (defaults to `5`). */
  readonly maxAttempts?: number;
  /** Base exponential backoff delay in seconds when retrying failed messages (defaults to `5`). */
  readonly baseRetryDelaySeconds?: number;
  /** Maximum retry backoff delay in seconds (defaults to `300`). */
  readonly maxRetryDelaySeconds?: number;
  /** Clock returning ISO timestamps. */
  readonly now?: () => string;
  /** ID generator for job envelopes. */
  readonly generateId?: () => string;
}

export interface QueueBatchOutcome {
  readonly processed: number;
  readonly deduplicated: number;
  readonly retried: number;
  readonly deadLettered: number;
}

/**
 * Create a typed Cloudflare Queues job bridge supporting single/batch enqueue,
 * optional D1 idempotency deduplication, exponential retry backoff, and max-attempt dead-letter handling.
 */
export function createQueueJobBridge<T = Record<string, unknown>>(options: QueueJobBridgeOptions<T>) {
  const dedupTable = assertSqlIdent(options.dedupTable ?? 'mistri_queue_dedup', 'dedupTable');
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const baseDelay = Math.max(1, options.baseRetryDelaySeconds ?? 5);
  const maxDelay = Math.max(baseDelay, options.maxRetryDelaySeconds ?? 300);
  const now = options.now ?? (() => new Date().toISOString());
  const generateId = options.generateId ?? (() => crypto.randomUUID());

  async function ensureDedupSchema(): Promise<void> {
    if (!options.dedupDb) return;
    await options.dedupDb.batch([
      options.dedupDb.prepare(
        `CREATE TABLE IF NOT EXISTS ${dedupTable} (
          dedup_key TEXT PRIMARY KEY,
          processed_at TEXT NOT NULL
        )`,
      ),
    ]);
  }

  async function enqueue(
    kind: string,
    payload: T,
    opts?: Readonly<{ idempotencyKey?: string; delaySeconds?: number }>,
  ): Promise<QueuedJobEnvelope<T>> {
    const envelope: QueuedJobEnvelope<T> = {
      jobId: generateId(),
      kind,
      payload,
      enqueuedAt: now(),
      ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
    };
    await options.queue.send(envelope, opts?.delaySeconds !== undefined ? { delaySeconds: opts.delaySeconds } : undefined);
    return envelope;
  }

  async function enqueueBatch(
    jobs: readonly Readonly<{ kind: string; payload: T; idempotencyKey?: string; delaySeconds?: number }>[],
  ): Promise<readonly QueuedJobEnvelope<T>[]> {
    const envelopes = jobs.map((job) => ({
      jobId: generateId(),
      kind: job.kind,
      payload: job.payload,
      enqueuedAt: now(),
      ...(job.idempotencyKey ? { idempotencyKey: job.idempotencyKey } : {}),
    }));
    if (options.queue.sendBatch) {
      await options.queue.sendBatch(
        envelopes.map((body, idx) => ({
          body,
          ...(jobs[idx]!.delaySeconds !== undefined ? { delaySeconds: jobs[idx]!.delaySeconds } : {}),
        })),
      );
    } else {
      for (let i = 0; i < envelopes.length; i += 1) {
        const delaySeconds = jobs[i]!.delaySeconds;
        await options.queue.send(envelopes[i]!, delaySeconds !== undefined ? { delaySeconds } : undefined);
      }
    }
    return envelopes;
  }

  async function claimDedupKey(key: string): Promise<boolean> {
    if (!options.dedupDb) return true;
    const res = await options.dedupDb
      .prepare(`INSERT OR IGNORE INTO ${dedupTable} (dedup_key, processed_at) VALUES (?, ?)`)
      .bind(key, now())
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async function releaseDedupKey(key: string): Promise<void> {
    if (!options.dedupDb) return;
    await options.dedupDb.prepare(`DELETE FROM ${dedupTable} WHERE dedup_key = ?`).bind(key).run();
  }

  async function handleBatch(
    batch: QueueMessageBatchLike<QueuedJobEnvelope<T>>,
    handler: (job: QueuedJobEnvelope<T>, message: QueueMessageLike<QueuedJobEnvelope<T>>) => Promise<void>,
    onDeadLetter?: (job: QueuedJobEnvelope<T>, error: unknown, attempts: number) => Promise<void> | void,
  ): Promise<QueueBatchOutcome> {
    let processed = 0;
    let deduplicated = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const msg of batch.messages) {
      const job = msg.body;
      const dedupKey = job.idempotencyKey ?? job.jobId;
      const attempts = Math.max(1, msg.attempts ?? 1);
      if (options.dedupDb) {
        const claimed = await claimDedupKey(dedupKey);
        if (!claimed) {
          msg.ack();
          deduplicated += 1;
          continue;
        }
      }
      try {
        await handler(job, msg);
        msg.ack();
        processed += 1;
      } catch (error) {
        if (options.dedupDb) await releaseDedupKey(dedupKey).catch(() => {});
        if (attempts >= maxAttempts) {
          await onDeadLetter?.(job, error, attempts);
          msg.ack();
          deadLettered += 1;
        } else {
          const delaySeconds = Math.min(maxDelay, baseDelay * 2 ** (attempts - 1));
          msg.retry({ delaySeconds });
          retried += 1;
        }
      }
    }
    return { processed, deduplicated, retried, deadLettered };
  }

  return { ensureDedupSchema, enqueue, enqueueBatch, handleBatch };
}

/* ============================================================================
 * 2. Durable Object Lease & Presence Coordinator (`createDurableLeaseCoordinator`)
 * ========================================================================== */

/** Minimal Durable Object storage contract used by `createDurableLeaseCoordinator`. */
export interface DurableObjectStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string | string[]): Promise<boolean | number>;
  list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
  setAlarm?(scheduledTime: number | Date): Promise<void>;
}

export interface DurableLeaseRecord {
  readonly resource: string;
  readonly holder: string;
  readonly token: string;
  readonly fencingToken: number;
  readonly expiresAt: number;
  readonly metadata?: Record<string, unknown>;
}

export interface DurablePresenceRecord {
  readonly room: string;
  readonly peerId: string;
  readonly data?: Record<string, unknown>;
  readonly expiresAt: number;
}

/**
 * Distributed lock, monotonic write-fence, and presence heartbeat coordinator
 * backed by Durable Object storage with automatic alarm-driven expiration cleanup.
 */
export function createDurableLeaseCoordinator(
  storage: DurableObjectStorageLike,
  options: Readonly<{ now?: () => number; generateToken?: () => string }> = {},
) {
  const now = options.now ?? Date.now;
  const generateToken = options.generateToken ?? (() => crypto.randomUUID());
  const LEASE_PREFIX = 'mistri:lease:';
  const PRESENCE_PREFIX = 'mistri:presence:';
  const FENCE_SEQ_KEY = 'mistri:lease-seq';

  async function scheduleNextAlarm(expiresAt: number): Promise<void> {
    if (typeof storage.setAlarm !== 'function') return;
    const leases = await storage.list<DurableLeaseRecord>({ prefix: LEASE_PREFIX });
    const presences = await storage.list<DurablePresenceRecord>({ prefix: PRESENCE_PREFIX });
    let earliest = expiresAt;
    for (const lease of leases.values()) if (lease.expiresAt < earliest) earliest = lease.expiresAt;
    for (const p of presences.values()) if (p.expiresAt < earliest) earliest = p.expiresAt;
    if (Number.isFinite(earliest)) await storage.setAlarm(earliest);
  }

  async function acquireLease(input: {
    readonly resource: string;
    readonly holder: string;
    readonly ttlMs: number;
    readonly metadata?: Record<string, unknown>;
  }): Promise<
    | { readonly acquired: true; readonly lease: DurableLeaseRecord }
    | { readonly acquired: false; readonly holder: string; readonly expiresAt: number }
  > {
    const key = `${LEASE_PREFIX}${input.resource}`;
    const ts = now();
    const existing = await storage.get<DurableLeaseRecord>(key);
    if (existing && existing.expiresAt > ts && existing.holder !== input.holder) {
      return { acquired: false, holder: existing.holder, expiresAt: existing.expiresAt };
    }
    const nextFence = ((await storage.get<number>(FENCE_SEQ_KEY)) ?? 0) + 1;
    await storage.put(FENCE_SEQ_KEY, nextFence);
    const lease: DurableLeaseRecord = {
      resource: input.resource,
      holder: input.holder,
      token: existing && existing.holder === input.holder ? existing.token : generateToken(),
      fencingToken: nextFence,
      expiresAt: ts + Math.max(1, input.ttlMs),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    await storage.put(key, lease);
    await scheduleNextAlarm(lease.expiresAt);
    return { acquired: true, lease };
  }

  async function renewLease(resource: string, token: string, ttlMs: number): Promise<DurableLeaseRecord | null> {
    const key = `${LEASE_PREFIX}${resource}`;
    const ts = now();
    const existing = await storage.get<DurableLeaseRecord>(key);
    if (!existing || existing.token !== token || existing.expiresAt <= ts) return null;
    const renewed: DurableLeaseRecord = { ...existing, expiresAt: ts + Math.max(1, ttlMs) };
    await storage.put(key, renewed);
    await scheduleNextAlarm(renewed.expiresAt);
    return renewed;
  }

  async function releaseLease(resource: string, token: string): Promise<boolean> {
    const key = `${LEASE_PREFIX}${resource}`;
    const existing = await storage.get<DurableLeaseRecord>(key);
    if (!existing || existing.token !== token) return false;
    await storage.delete(key);
    return true;
  }

  async function getLease(resource: string): Promise<DurableLeaseRecord | null> {
    const existing = await storage.get<DurableLeaseRecord>(`${LEASE_PREFIX}${resource}`);
    if (!existing || existing.expiresAt <= now()) return null;
    return existing;
  }

  async function heartbeatPresence(input: {
    readonly room: string;
    readonly peerId: string;
    readonly ttlMs: number;
    readonly data?: Record<string, unknown>;
  }): Promise<DurablePresenceRecord> {
    const key = `${PRESENCE_PREFIX}${input.room}:${input.peerId}`;
    const record: DurablePresenceRecord = {
      room: input.room,
      peerId: input.peerId,
      expiresAt: now() + Math.max(1, input.ttlMs),
      ...(input.data ? { data: input.data } : {}),
    };
    await storage.put(key, record);
    await scheduleNextAlarm(record.expiresAt);
    return record;
  }

  async function listPresence(room: string): Promise<readonly DurablePresenceRecord[]> {
    const ts = now();
    const entries = await storage.list<DurablePresenceRecord>({ prefix: `${PRESENCE_PREFIX}${room}:` });
    const active: DurablePresenceRecord[] = [];
    for (const entry of entries.values()) {
      if (entry.expiresAt > ts) active.push(entry);
    }
    return active;
  }

  async function sweepExpired(): Promise<{ readonly expiredLeases: number; readonly expiredPresence: number }> {
    const ts = now();
    const toDelete: string[] = [];
    let expiredLeases = 0;
    let expiredPresence = 0;
    let nextAlarm = Number.POSITIVE_INFINITY;

    for (const [key, lease] of await storage.list<DurableLeaseRecord>({ prefix: LEASE_PREFIX })) {
      if (lease.expiresAt <= ts) {
        toDelete.push(key);
        expiredLeases += 1;
      } else if (lease.expiresAt < nextAlarm) {
        nextAlarm = lease.expiresAt;
      }
    }
    for (const [key, p] of await storage.list<DurablePresenceRecord>({ prefix: PRESENCE_PREFIX })) {
      if (p.expiresAt <= ts) {
        toDelete.push(key);
        expiredPresence += 1;
      } else if (p.expiresAt < nextAlarm) {
        nextAlarm = p.expiresAt;
      }
    }
    if (toDelete.length) await storage.delete(toDelete);
    if (Number.isFinite(nextAlarm) && typeof storage.setAlarm === 'function') {
      await storage.setAlarm(nextAlarm);
    }
    return { expiredLeases, expiredPresence };
  }

  return { acquireLease, renewLease, releaseLease, getLease, heartbeatPresence, listPresence, sweepExpired };
}

/* ============================================================================
 * 3. Cloudflare D1 Session Store (`createD1SessionStore`)
 * ========================================================================== */

/** Idempotent DDL statements creating the default D1 session table and indexes. */
export const D1_SESSION_STORAGE_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS mistri_sessions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    tenant_id TEXT,
    payload TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mistri_sessions_account ON mistri_sessions (account_id, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mistri_sessions_expires ON mistri_sessions (expires_at)`,
];

export interface D1SessionRecord {
  readonly id: string;
  readonly accountId: string;
  readonly tenantId: string | null;
  readonly payload: Record<string, unknown>;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface RawSessionRow {
  id: string;
  account_id: string;
  tenant_id: string | null;
  payload: string;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

/**
 * Create a lightweight Cloudflare D1 session store with expiry enforcement,
 * per-account bulk revocation, and expired-session pruning.
 */
export function createD1SessionStore(db: D1DatabaseLike, options: Readonly<{ table?: string; now?: () => number }> = {}) {
  const table = assertSqlIdent(options.table ?? 'mistri_sessions', 'table');
  const now = options.now ?? Date.now;

  async function ensureSchema(): Promise<void> {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        tenant_id TEXT,
        payload TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_${table}_account ON ${table} (account_id, expires_at)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_${table}_expires ON ${table} (expires_at)`),
    ]);
  }

  async function put(input: {
    readonly id: string;
    readonly accountId: string;
    readonly tenantId?: string | null;
    readonly payload: Record<string, unknown>;
    readonly ttlMs: number;
  }): Promise<D1SessionRecord> {
    const ts = now();
    const expiresAt = ts + Math.max(1, input.ttlMs);
    const tenantId = input.tenantId ?? null;
    await db
      .prepare(
        `INSERT INTO ${table} (id, account_id, tenant_id, payload, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           account_id = excluded.account_id,
           tenant_id = excluded.tenant_id,
           payload = excluded.payload,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .bind(input.id, input.accountId, tenantId, JSON.stringify(input.payload), expiresAt, ts, ts)
      .run();
    return {
      id: input.id,
      accountId: input.accountId,
      tenantId,
      payload: input.payload,
      expiresAt,
      createdAt: ts,
      updatedAt: ts,
    };
  }

  async function get(id: string): Promise<D1SessionRecord | null> {
    const row = await db
      .prepare(`SELECT id, account_id, tenant_id, payload, expires_at, created_at, updated_at FROM ${table} WHERE id = ?`)
      .bind(id)
      .first<RawSessionRow>();
    if (!row) return null;
    if (Number(row.expires_at) <= now()) return null;
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
    return {
      id: row.id,
      accountId: row.account_id,
      tenantId: row.tenant_id,
      payload,
      expiresAt: Number(row.expires_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async function revoke(id: string): Promise<boolean> {
    const res = await db.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
    return (res.meta?.changes ?? 0) > 0;
  }

  async function revokeAccount(accountId: string): Promise<number> {
    const res = await db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).bind(accountId).run();
    return res.meta?.changes ?? 0;
  }

  async function pruneExpired(): Promise<number> {
    const res = await db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).bind(now()).run();
    return res.meta?.changes ?? 0;
  }

  return { ensureSchema, put, get, revoke, revokeAccount, pruneExpired };
}
