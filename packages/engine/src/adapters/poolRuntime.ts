/**
 * Shared performance & resilience runtime for database adapters (built-in MySQL
 * and external `@mistriwork/adapter-*` packages).
 *
 * Composes Mistri's existing dialect-agnostic primitives — fair per-account
 * `PoolAdmission`, `PoolMeter` telemetry, OTel wait spans, `Server-Timing`,
 * `AbortSignal` cancellation, and `EpochCache` catalog caching — so every
 * adapter inherits the same backpressure and observability guarantees without
 * re-implementing them or touching PostgreSQL's specialized hot path.
 */
import { PoolAdmission } from './poolAdmission.js';
import { PoolBusy, PoolMeter, POOL_QUEUE_PER_CONNECTION, POOL_QUEUE_WAIT_MS, type PoolRoleStats } from './poolMetrics.js';
import { cancellation, onCancel, StatementStopped, throwIfCancelled } from './statementControl.js';
import { startSpan } from './telemetry/trace.js';
import { EpochCache } from './epochCache.js';
import type { DatabaseSchema } from '../shared/schema.js';

type ManagedLaneRole = 'read' | 'write';

interface ManagedLaneOptions {
  readonly role: ManagedLaneRole;
  readonly size: number;
  readonly queuePerConnection?: number;
  readonly queueWaitMs?: number;
}

interface LaneRunOptions<Resource> {
  /** Acquires the underlying driver resource (pool connection, HTTP slot, etc.) within the remaining wait budget. */
  readonly acquire: (remainingMs: number) => Promise<Resource>;
  /** Releases the resource once `work` finishes. `destroy` is true when `work` failed without a clean rollback. */
  readonly release: (resource: Resource, destroy: boolean) => void | Promise<void>;
  /** Optional server-side cancel callback invoked when the request `AbortSignal` fires during a read. */
  readonly cancel?: (resource: Resource) => void | Promise<void>;
  /** When true, marks the resource dirty on completion regardless of outcome (e.g. untrusted/raw SQL). */
  readonly destroyAfter?: boolean;
  /** True for writes: suppresses read-only AbortSignal cancellation so write outcomes remain deterministic. */
  readonly write?: boolean;
  /** Optional callback to check whether a failed write completed a clean rollback and may reuse its connection. */
  readonly isCleanRollback?: (resource: Resource) => boolean;
}

/**
 * One bounded execution lane (`read` or `write`) with fair per-account queuing,
 * backpressure (`PoolBusy` 503), checkout/hold telemetry (`PoolMeter`), wait
 * spans, and `AbortSignal` cancellation.
 *
 * Works identically for pooled TCP drivers (MySQL, MSSQL) and concurrency-capped
 * HTTP or embedded drivers (ClickHouse, DuckDB).
 */
export class ManagedLane {
  readonly role: ManagedLaneRole;
  readonly size: number;
  readonly meter: PoolMeter;
  private readonly admission: PoolAdmission;
  private readonly queueWaitMs: number;
  private closed = false;

  constructor(options: ManagedLaneOptions) {
    this.role = options.role;
    this.size = Math.max(1, options.size);
    const queuePerConnection = options.queuePerConnection ?? POOL_QUEUE_PER_CONNECTION;
    this.queueWaitMs = options.queueWaitMs ?? POOL_QUEUE_WAIT_MS;
    this.meter = new PoolMeter(this.role, this.size);
    this.admission = new PoolAdmission(this.role, this.size, this.size * queuePerConnection);
  }

  /** Run `work` holding an admitted slot and driver resource. */
  async run<Resource, T>(options: LaneRunOptions<Resource>, work: (resource: Resource) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error(`Connection ${this.role} lane is closed.`);
    const signal = options.write ? undefined : cancellation();
    throwIfCancelled(signal);

    const waitingSpan = this.meter.full()
      ? startSpan(options.write ? 'writer wait' : 'reader wait', {
          childOnly: true,
          attributes: { 'db.client.connection.pool.name': this.role },
        })
      : undefined;

    const checkout = this.meter.begin();
    let leaveAdmission: (() => void) | undefined;
    let resource: Resource;

    try {
      const deadline = performance.now() + this.queueWaitMs;
      leaveAdmission = await this.admission.enter(this.queueWaitMs);
      const remaining = Math.max(1, deadline - performance.now());
      resource = await options.acquire(remaining);
    } catch (error) {
      leaveAdmission?.();
      if (error instanceof PoolBusy) {
        checkout.failed(true);
        waitingSpan?.fail('pool_busy');
        waitingSpan?.end();
        throw error;
      }
      checkout.failed(false);
      waitingSpan?.fail('pool_error');
      waitingSpan?.end();
      throw error;
    }

    waitingSpan?.end();
    const finishMeter = checkout.acquired();

    let cancelled = false;
    const stopListening =
      signal && options.cancel
        ? onCancel(signal, () => {
            cancelled = true;
            void Promise.resolve(options.cancel!(resource)).catch(() => {});
          })
        : undefined;

    let destroy = Boolean(options.destroyAfter);
    try {
      const result = await work(resource);
      if (cancelled || signal?.aborted) {
        destroy = true;
        throw new StatementStopped('cancelled');
      }
      return result;
    } catch (error) {
      if (cancelled || signal?.aborted) {
        destroy = true;
        throw new StatementStopped('cancelled');
      }
      if (!options.isCleanRollback?.(resource)) destroy = true;
      throw error;
    } finally {
      stopListening?.();
      try {
        await options.release(resource, destroy);
      } finally {
        finishMeter();
        leaveAdmission?.();
      }
    }
  }

  /** Run a concurrency-bounded operation that has no separate pooled socket (HTTP or embedded engine). */
  runSlot<T>(
    work: (signal?: AbortSignal) => Promise<T>,
    options: { readonly write?: boolean; readonly onAbort?: () => void } = {},
  ): Promise<T> {
    return this.run<undefined, T>(
      {
        acquire: async () => undefined,
        release: () => {},
        ...(options.onAbort ? { cancel: () => options.onAbort!() } : {}),
        ...(options.write ? { write: true } : {}),
      },
      () => work(options.write ? undefined : cancellation()),
    );
  }

  stats(): PoolRoleStats {
    return this.meter.stats('session', null);
  }

  close(): void {
    this.closed = true;
    this.admission.resize(0);
  }
}

/**
 * Process-scoped bounded catalog cache backed by `EpochCache`, keyed by
 * connection fingerprint and validated by either an explicit catalog version
 * stamp (e.g. file `mtime`, `sys.objects.modify_date`, ClickHouse
 * `metadata_modification_time`) or a short TTL window.
 */
export class AdapterCatalogCache {
  private readonly cache: EpochCache<Readonly<{ schema: DatabaseSchema; at: number }>>;
  private readonly ttlMs: number;

  constructor(maxEntries = 128, ttlMs = 5 * 60_000) {
    this.cache = new EpochCache(maxEntries);
    this.ttlMs = ttlMs;
  }

  get(key: string, version: string, now: number = Date.now()): DatabaseSchema | undefined {
    const hit = this.cache.get(key, version);
    if (!hit) return undefined;
    if (now - hit.at > this.ttlMs) {
      this.cache.forget(key);
      return undefined;
    }
    return hit.schema;
  }

  set(key: string, version: string, schema: DatabaseSchema, now: number = Date.now()): void {
    this.cache.set(key, version, Object.freeze({ schema, at: now }));
  }

  forget(key: string): void {
    this.cache.forget(key);
  }
}
