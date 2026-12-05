/**
 * Opt-in post-commit SIEM streaming sink for durable read-audit rows.
 *
 * Rows are emitted strictly AFTER the primary durable `ReadAuditSink.append()`
 * succeeds. Every listener is error-isolated and non-blocking, so a slow or
 * unreachable SIEM destination can never degrade request latency or undermine
 * Mistri's fail-closed read-audit guarantee.
 */
import type { ReadAuditRow } from '../adapters/readAudit/readAudit.js';

export interface ReadAuditStreamEvent {
  /** Monotonic store row id when persisted directly to the read-audit store (absent for local outbox delivery). */
  readonly id?: number;
  readonly row: ReadAuditRow;
  readonly connection: string;
}

export type ReadAuditStreamListener = (event: ReadAuditStreamEvent) => void;

const listeners = new Set<ReadAuditStreamListener>();

/** Whether any post-commit read-audit stream listener is currently registered. */
export function hasReadAuditStreamListeners(): boolean {
  return listeners.size > 0;
}

/** Register a post-commit read-audit stream listener; returns an idempotent unsubscribe handle. */
export function registerReadAuditStreamSink(listener: ReadAuditStreamListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notify registered SIEM stream listeners after a read-audit row is durably committed. Never throws. */
export function emitReadAuditRow(row: ReadAuditRow, connection: string, id?: number): void {
  if (listeners.size === 0) return;
  const event: ReadAuditStreamEvent = Object.freeze({ ...(id !== undefined ? { id } : {}), row, connection });
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      /* Post-commit streaming sinks are strictly isolated from request execution. */
    }
  }
}

export interface BatchedNdjsonAuditSinkOptions {
  /** Deliver one NDJSON batch (`count` newline-terminated JSON records) to a SIEM/log collector. */
  readonly deliver: (ndjson: string, count: number) => Promise<void> | void;
  /** Maximum records per delivered batch. Default: 100. */
  readonly maxBatchSize?: number;
  /** Background flush cadence in milliseconds (<= 0 disables timer). Default: 1000. */
  readonly flushIntervalMs?: number;
  /** Bounded in-memory queue cap; excess rows are dropped to protect process memory. Default: 4096. */
  readonly maxQueueSize?: number;
  /** Optional observer invoked when a batch delivery fails or rows are dropped due to queue pressure. */
  readonly onError?: (error: unknown, droppedCount: number) => void;
}

export interface BatchedNdjsonAuditSink {
  readonly listener: ReadAuditStreamListener;
  flush(): Promise<void>;
  close(): Promise<void>;
  stats(): { readonly queued: number; readonly delivered: number; readonly dropped: number; readonly errors: number };
}

/**
 * Bounded, batched NDJSON streamer suitable for SIEM / log-pipeline ingestion
 * (Datadog, Splunk HEC, OpenTelemetry Logs, S3 firehose, or stdout NDJSON).
 */
export function createBatchedNdjsonAuditSink(options: BatchedNdjsonAuditSinkOptions): BatchedNdjsonAuditSink {
  const maxBatchSize = Math.max(1, Math.floor(options.maxBatchSize ?? 100));
  const flushIntervalMs = options.flushIntervalMs ?? 1_000;
  const maxQueueSize = Math.max(maxBatchSize, Math.floor(options.maxQueueSize ?? 4_096));

  const queue: string[] = [];
  let delivered = 0;
  let dropped = 0;
  let errors = 0;
  let closed = false;
  let activeFlush: Promise<void> | undefined;

  const reportError = (error: unknown, count: number) => {
    try {
      options.onError?.(error, count);
    } catch {
      /* Never propagate observer failures. */
    }
  };

  const drain = async (): Promise<void> => {
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatchSize);
      const payload = `${batch.join('\n')}\n`;
      try {
        await options.deliver(payload, batch.length);
        delivered += batch.length;
      } catch (error) {
        errors += 1;
        reportError(error, batch.length);
      }
    }
  };

  const flush = (): Promise<void> => {
    if (!activeFlush) {
      activeFlush = drain().finally(() => {
        activeFlush = undefined;
      });
    }
    return activeFlush;
  };

  const timer =
    flushIntervalMs > 0
      ? setInterval(() => {
          if (queue.length > 0) void flush();
        }, flushIntervalMs)
      : undefined;
  timer?.unref();

  const listener: ReadAuditStreamListener = ({ id, row, connection }) => {
    if (closed) return;
    if (queue.length >= maxQueueSize) {
      dropped += 1;
      reportError(new Error(`Read-audit stream queue reached its cap (${maxQueueSize}); dropping row.`), 1);
      return;
    }
    queue.push(JSON.stringify({ ...(id !== undefined ? { id } : {}), ...row, connection }));
    if (queue.length >= maxBatchSize) void flush();
  };

  return {
    listener,
    flush,
    async close(): Promise<void> {
      closed = true;
      if (timer) clearInterval(timer);
      await flush();
    },
    stats: () => ({ queued: queue.length, delivered, dropped, errors }),
  };
}
