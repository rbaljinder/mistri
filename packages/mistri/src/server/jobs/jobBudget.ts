/**
 * Lease-safe time-budgeted batch processing for durable jobs (`@mistriwork/mistri/jobs`).
 *
 * Stops launching new items once the remaining budget falls below `reserveMs` (or `signal` aborts)
 * so slow external/LLM batch jobs cleanly yield back with `{ completed, remaining }` instead of
 * breaching their job lease timeout and triggering duplicate retries.
 */

export interface BudgetRunOptions {
  /** Maximum concurrent in-flight items (default 1, clamped 1..32). */
  readonly concurrency?: number;
  /** Relative time budget in milliseconds from start (default 25_000 when `deadlineAt` is absent). */
  readonly budgetMs?: number;
  /** Absolute epoch ms deadline (e.g. job lease deadline); takes precedence when earlier than `now + budgetMs`. */
  readonly deadlineAt?: number;
  /** Safety margin before deadline at which no new items start (default 1_000 ms). */
  readonly reserveMs?: number;
  /** Optional abort signal cancelling remaining work. */
  readonly signal?: AbortSignal;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

export interface BudgetRunResult<R> {
  readonly completed: number;
  readonly remaining: number;
  readonly results: readonly R[];
  readonly stoppedReason: 'done' | 'budget' | 'aborted';
  readonly elapsedMs: number;
}

export async function runWithinBudget<T, R>(
  items: readonly T[],
  options: BudgetRunOptions,
  fn: (item: T, index: number) => Promise<R>,
): Promise<BudgetRunResult<R>> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const reserveMs = Math.max(0, options.reserveMs ?? 1_000);
  const relativeDeadline =
    options.budgetMs !== undefined
      ? startedAt + Math.max(0, options.budgetMs)
      : options.deadlineAt === undefined
        ? startedAt + 25_000
        : Infinity;
  const absoluteDeadline = options.deadlineAt ?? Infinity;
  const effectiveDeadline = Math.min(relativeDeadline, absoluteDeadline) - reserveMs;
  const concurrency = Math.max(1, Math.min(32, Math.floor(options.concurrency ?? 1)));

  const results: R[] = [];
  let nextIndex = 0;
  let completed = 0;
  let stoppedReason: 'done' | 'budget' | 'aborted' = 'done';

  const canStart = (): boolean => {
    if (options.signal?.aborted) {
      stoppedReason = 'aborted';
      return false;
    }
    if (now() >= effectiveDeadline) {
      stoppedReason = 'budget';
      return false;
    }
    return true;
  };

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      if (!canStart()) return;
      const index = nextIndex++;
      const value = await fn(items[index]!, index);
      results[index] = value;
      completed++;
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker());
  await Promise.all(workers);

  const denseResults = results.filter((_, idx) => idx in results);
  const remaining = Math.max(0, items.length - completed);
  const finalReason: 'done' | 'budget' | 'aborted' = remaining === 0 && (stoppedReason as string) === 'budget' ? 'done' : stoppedReason;

  return Object.freeze({
    completed,
    remaining,
    results: Object.freeze(denseResults),
    stoppedReason: finalReason,
    elapsedMs: Math.max(0, now() - startedAt),
  });
}
