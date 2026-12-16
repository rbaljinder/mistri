/**
 * The line a checkout waits in for one of a pool's connections, and whose turn
 * it is. One per role of a manager (postgresPool.ts): the readers, the writers.
 *
 * The line used to be the driver's own, first come first served, bounded only
 * in length (POOL_QUEUE_PER_CONNECTION) and wait (POOL_QUEUE_WAIT_MS). Under a
 * retry storm at `--read-pool 1` — a few accounts answering every 503 by
 * asking again at once, Retry-After unread — their requests filled it, every
 * other account's arrived to a full line and was refused, and what got in
 * waited behind the storm until its budget ran out: a live load test saw the
 * useful work done collapse. The driver made it worse: it cannot withdraw a
 * request it has queued, so each one that gave up still took its turn later,
 * and a connection went round the abandoned requests before reaching a live
 * one. Now the line is ours, the driver is asked for a connection only once
 * one is this checkout's, and a waiter that gives up leaves the line.
 *
 * Each waiting checkout is filed under the account it runs for (below: the
 * signed-in account, or a signed-out client's address), and three rules keep
 * one account from taking the line from the others:
 *
 *   - Turns go round the accounts: one checkout from each account waiting,
 *     then the next, so a quiet account's request is the next or nearly the
 *     next served however long a storming account's line is. Within an
 *     account, arrival order: one person's saves sent together still apply in
 *     the order they were sent.
 *   - An account may hold at most half the line's places. Past that its next
 *     request is refused at once, busy, with Retry-After, rather than queued
 *     to time out. Half, not a small fixed number: one person's own fan-out
 *     (a page's boot sends up to eight reads, a dashboard one per section) is
 *     waited for, not refused, on any pool, and the other half stays open to
 *     everyone else.
 *   - A full line turns away its longest account's newest waiter, not the
 *     newcomer, when the newcomer's account holds fewer places by more than
 *     one: two or three storming accounts cannot fill the line between them
 *     and refuse a fourth. The one turned away waited least and leaves its
 *     account the most still queued; nothing was leased for it, so it is a
 *     busy refusal like any other (a write's outcome `not_applied`).
 *
 * The bounds themselves are unchanged: the line's length is the pool's
 * connections times POOL_QUEUE_PER_CONNECTION, and a checkout that waits
 * POOL_QUEUE_WAIT_MS is refused.
 *
 * A checkout that runs for no request — a job's read, the stdio MCP server, a
 * process's start — is filed under no account. It takes its turn with the
 * accounts, as one of them, but is never refused for its share nor turned
 * away for another's: it is the server's own work, and it waited in one line
 * with everything else before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { StatementStopped } from './statementControl.js';
import { PoolBusy, recordPoolRefusal, recordPoolWait } from './poolMetrics.js';

/** Lazy client-disconnect observer so the hot unqueued path allocates neither an AbortController nor a socket listener. */
interface DisconnectSource {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  once(event: 'close', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
}

/** Who a request's checkouts wait for: settled at arrival, refined in place once its session names the account or tenant. */
interface Admission {
  key: string;
  tenant?: string;
  readonly signal?: AbortSignal;
  readonly disconnect?: DisconnectSource;
  readonly retryAttempt: number;
}

const admissions = new AsyncLocalStorage<Admission>();

/**
 * Run a request's `work` with its checkouts filed under the client that sent
 * it: `address` as the server reads it, a forwarded one only from a trusted
 * proxy (trust.ts forwardedClient), so a signed-out storm cannot spread itself
 * over invented addresses. Carrying `signal` or `disconnect` withdraws a waiter
 * the moment its client disconnects; `retryAttempt > 0` lets a nearly full line
 * shed retries ahead of first attempts.
 */
export function withAdmission<T>(
  address: string,
  work: () => T,
  options?: Readonly<{ signal?: AbortSignal; disconnect?: DisconnectSource; retryAttempt?: number }>,
): T {
  const retryAttempt =
    typeof options?.retryAttempt === 'number' && Number.isSafeInteger(options.retryAttempt) && options.retryAttempt > 0
      ? options.retryAttempt
      : 0;
  return admissions.run(
    {
      key: `client:${address}`,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.disconnect ? { disconnect: options.disconnect } : {}),
      retryAttempt,
    },
    work,
  );
}

/**
 * Run `work` with its checkouts filed under no account, wherever it was
 * started: work done for several requests at once, which no one of them may be
 * charged for nor refused on behalf of (mistri's read audit group commit,
 * adapters/readAudit/groupCommit.ts, carries rows of every account waiting).
 */
export function withoutAdmission<T>(work: () => T): T {
  return admissions.exit(work);
}

/** The request's session names its account: its checkouts from here on wait as that account's. */
export function admitAs(account: string | undefined): void {
  const admission = admissions.getStore();
  if (admission && account) admission.key = `account:${account}`;
}

/** The request's verified tenant is known: its checkouts also share that tenant's fair waiting-line cap. */
export function admitTenant(tenant: string | undefined): void {
  const admission = admissions.getStore();
  if (admission && tenant) admission.tenant = tenant;
}

interface Waiter {
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: PoolBusy | StatementStopped) => void;
  readonly retryAttempt: number;
  readonly tenant?: string;
  readonly enteredAt: number;
  readonly waitMs: number;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

/** The waiters filed under no account: a key no request's can be, since every request's carries a prefix. */
const UNFILED = '';

export class PoolAdmission {
  private inUse = 0;
  private waiting = 0;
  /** Each account's waiters in arrival order; the Map's own order is the turn's, the first account's next. */
  private readonly lines = new Map<string, Waiter[]>();
  /** Total waiting checkouts per tenant across all accounts in that tenant. */
  private readonly tenantWaiting = new Map<string, number>();
  /** Total active (in-use) connections currently held per tenant. */
  private readonly tenantInUse = new Map<string, number>();

  /**
   * @param size the pool's connections: how many checkouts hold one at once.
   * @param most how many may wait.
   */
  constructor(
    private readonly role: 'read' | 'write',
    private size: number,
    private readonly most: number,
  ) {}

  /**
   * How many places there are from now on. A pool held at the connections it
   * has (postgresPool.ts holdAtLimit) is resized to them, so the checkouts past
   * them wait here, in their turns, rather than in the driver's line, which
   * cannot withdraw a request nor take turns; and back again when the hold ends.
   */
  resize(size: number): void {
    this.size = size;
    this.serve();
  }

  /**
   * Non-mutating check of whether a new checkout from the current caller would
   * be immediately refused with `PoolBusy('queue_full')`. Used by HTTP data
   * routes to shed overload before spending CPU on JSON body parsing and query
   * planning for a request that the pool line would refuse anyway.
   */
  wouldRefuse(): boolean {
    if (this.inUse < this.size && this.waiting === 0) return false;
    const store = admissions.getStore();
    const key = store?.key ?? UNFILED;
    if (key === UNFILED) return this.waiting >= this.most;
    const tenant = store?.tenant;
    const retryAttempt = store?.retryAttempt ?? 0;
    const held = this.lines.get(key)?.length ?? 0;
    const tenantHeld = tenant ? (this.tenantWaiting.get(tenant) ?? 0) : 0;
    if (retryAttempt > 0 && this.waiting >= Math.max(1, Math.floor(this.most * 0.75))) return true;
    if (held >= Math.max(1, Math.floor(this.most / 2))) return true;
    if (tenant && tenantHeld >= Math.max(1, Math.floor(this.most * 0.75))) return true;
    if (this.waiting >= this.most) {
      for (const [entryKey, queue] of this.lines) {
        if (entryKey !== UNFILED && entryKey !== key && queue.length > held + 1) return false;
      }
      for (const [otherTenant, count] of this.tenantWaiting) {
        if (otherTenant !== tenant && count > tenantHeld + 1) return false;
      }
      return true;
    }
    return false;
  }

  /**
   * A place among the pool's connections, now or at this checkout's turn:
   * call the returned function to give it back. Refused with PoolBusy past
   * the line's bounds, once `waitMs` is spent, or when the caller disconnects.
   * A caller cancelling its own read gets StatementStopped.
   */
  enter(waitMs: number, readSignal?: AbortSignal): Promise<() => void> {
    if (readSignal?.aborted) return Promise.reject(new StatementStopped('cancelled'));
    const store = admissions.getStore();
    const signal = store?.signal;
    const disconnect = store?.disconnect;
    if (signal?.aborted || (disconnect && disconnect.destroyed && !disconnect.writableEnded)) {
      recordPoolRefusal(this.role, 'queue_timeout');
      return Promise.reject(new PoolBusy(this.role, 'queue_timeout'));
    }
    const key = store?.key ?? UNFILED;
    const tenant = key !== UNFILED ? store?.tenant : undefined;
    if (this.inUse < this.size && this.waiting === 0) {
      this.inUse += 1;
      this.bumpTenantInUse(tenant, 1);
      return Promise.resolve(this.place(tenant));
    }
    const retryAttempt = store?.retryAttempt ?? 0;
    const held = this.lines.get(key)?.length ?? 0;
    const tenantHeld = tenant ? (this.tenantWaiting.get(tenant) ?? 0) : 0;
    const full = (reason: 'queue_full' | 'tenant_cap' | 'retry_shed') => {
      recordPoolRefusal(this.role, reason);
      return Promise.reject(new PoolBusy(this.role, 'queue_full'));
    };
    // Under heavy pressure (>=75% full), shed retries first so fresh first attempts keep making progress.
    if (key !== UNFILED && retryAttempt > 0 && this.waiting >= Math.max(1, Math.floor(this.most * 0.75))) return full('retry_shed');
    if (key !== UNFILED && held >= Math.max(1, Math.floor(this.most / 2))) return full('queue_full');
    // Cap any single tenant across all its accounts at 75% of the line so quieter tenants always retain headroom.
    if (tenant && tenantHeld >= Math.max(1, Math.floor(this.most * 0.75))) return full('tenant_cap');
    if (this.waiting >= this.most && !this.turnAwayLongest(key, held, tenant, tenantHeld)) return full('queue_full');
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, retryAttempt, ...(tenant ? { tenant } : {}), enteredAt: performance.now(), waitMs };
      const withdraw = () => {
        // Removing a listener cannot cancel an EventEmitter dispatch already in progress.
        if (!this.leave(key, waiter)) return;
        clearTimeout(waiter.timer);
        waiter.cleanup?.();
        if (readSignal?.aborted) reject(new StatementStopped('cancelled'));
        else {
          recordPoolRefusal(this.role, 'queue_timeout');
          reject(new PoolBusy(this.role, 'queue_timeout'));
        }
      };
      const onClose = () => {
        if (!disconnect!.writableEnded) withdraw();
      };
      if (signal || readSignal || disconnect) {
        signal?.addEventListener('abort', withdraw, { once: true });
        if (readSignal !== signal) readSignal?.addEventListener('abort', withdraw, { once: true });
        disconnect?.once('close', onClose);
        waiter.cleanup = () => {
          signal?.removeEventListener('abort', withdraw);
          if (readSignal !== signal) readSignal?.removeEventListener('abort', withdraw);
          disconnect?.off('close', onClose);
        };
      }
      waiter.timer = setTimeout(withdraw, waitMs);
      waiter.timer.unref?.();
      const line = this.lines.get(key);
      if (line) line.push(waiter);
      else this.lines.set(key, [waiter]);
      this.waiting += 1;
      this.bumpTenant(tenant, 1);
      this.serve();
    });
  }

  /** Give the place to whoever's turn it is, while places are free. */
  private serve(): void {
    const activeTenantCap = this.size >= 2 ? Math.max(1, Math.floor(this.size * 0.75)) : this.size;
    while (this.inUse < this.size) {
      if (!this.lines.size) return;
      let chosenKey: string | undefined;
      let chosenLine: Waiter[] | undefined;
      let fallbackKey: string | undefined;
      let fallbackLine: Waiter[] | undefined;
      for (const [entryKey, entryLine] of this.lines) {
        if (fallbackKey === undefined) {
          fallbackKey = entryKey;
          fallbackLine = entryLine;
        }
        const headTenant = entryLine[0]?.tenant;
        if (!headTenant || (this.tenantInUse.get(headTenant) ?? 0) < activeTenantCap) {
          chosenKey = entryKey;
          chosenLine = entryLine;
          break;
        }
      }
      const key = chosenKey ?? fallbackKey!;
      const line = chosenLine ?? fallbackLine!;
      const waiter = line.shift()!;
      // To the back of the turn, behind every other account waiting.
      this.lines.delete(key);
      if (line.length) this.lines.set(key, line);
      this.waiting -= 1;
      this.bumpTenant(waiter.tenant, -1);
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.cleanup = undefined;
      // A release can run in a microtask before the expired timer gets its turn.
      const waitedMs = performance.now() - waiter.enteredAt;
      if (waitedMs >= waiter.waitMs) {
        recordPoolRefusal(this.role, 'queue_timeout');
        waiter.reject(new PoolBusy(this.role, 'queue_timeout'));
        continue;
      }
      this.inUse += 1;
      this.bumpTenantInUse(waiter.tenant, 1);
      recordPoolWait(this.role, waitedMs > 0 ? waitedMs / 1000 : 0);
      waiter.resolve(this.place(waiter.tenant));
    }
  }

  /** A held place, given back once. */
  private place(tenant?: string): () => void {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.inUse -= 1;
      this.bumpTenantInUse(tenant, -1);
      this.serve();
    };
  }

  private bumpTenant(tenant: string | undefined, delta: 1 | -1): void {
    if (!tenant) return;
    const next = (this.tenantWaiting.get(tenant) ?? 0) + delta;
    if (next > 0) this.tenantWaiting.set(tenant, next);
    else this.tenantWaiting.delete(tenant);
  }

  private bumpTenantInUse(tenant: string | undefined, delta: 1 | -1): void {
    if (!tenant) return;
    const next = (this.tenantInUse.get(tenant) ?? 0) + delta;
    if (next > 0) this.tenantInUse.set(tenant, next);
    else this.tenantInUse.delete(tenant);
  }

  private leave(key: string, waiter: Waiter): boolean {
    const line = this.lines.get(key);
    const at = line?.indexOf(waiter) ?? -1;
    if (!line || at < 0) return false;
    line.splice(at, 1);
    this.waiting -= 1;
    this.bumpTenant(waiter.tenant, -1);
    if (!line.length) this.lines.delete(key);
    return true;
  }

  /** At a full line, refuse the longest other account's (or heaviest over-represented tenant's) newest retry/waiter. */
  private turnAwayLongest(key: string, held: number, tenant: string | undefined, tenantHeld: number): boolean {
    if (key === UNFILED) return false;
    let longest: [string, Waiter[]] | undefined;
    for (const entry of this.lines) {
      if (entry[0] !== UNFILED && entry[0] !== key && entry[1].length > (longest?.[1].length ?? 0)) longest = entry;
    }
    if (longest && longest[1].length > held + 1) {
      const queue = longest[1];
      let victimIndex = queue.length - 1;
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].retryAttempt > 0) {
          victimIndex = i;
          break;
        }
      }
      return this.evictWaiter(longest[0], queue[victimIndex]);
    }
    // When no single account dominates, evict the newest waiter from an over-represented other tenant.
    let heaviestTenant: string | undefined;
    let heaviestCount = 0;
    for (const [otherTenant, count] of this.tenantWaiting) {
      if (otherTenant !== tenant && count > heaviestCount) {
        heaviestTenant = otherTenant;
        heaviestCount = count;
      }
    }
    if (!heaviestTenant || heaviestCount <= tenantHeld + 1) return false;
    let victimKey: string | undefined;
    let victim: Waiter | undefined;
    for (const [entryKey, queue] of this.lines) {
      if (entryKey === UNFILED || entryKey === key) continue;
      for (let i = queue.length - 1; i >= 0; i--) {
        const candidate = queue[i];
        if (candidate.tenant !== heaviestTenant) continue;
        if (
          !victim ||
          (candidate.retryAttempt > 0 && victim.retryAttempt === 0) ||
          (candidate.retryAttempt > 0 === victim.retryAttempt > 0 && candidate.enteredAt >= victim.enteredAt)
        ) {
          victimKey = entryKey;
          victim = candidate;
        }
      }
    }
    return victimKey !== undefined && victim !== undefined ? this.evictWaiter(victimKey, victim) : false;
  }

  private evictWaiter(key: string, waiter: Waiter): boolean {
    clearTimeout(waiter.timer);
    waiter.cleanup?.();
    waiter.cleanup = undefined;
    this.leave(key, waiter);
    recordPoolRefusal(this.role, 'queue_full');
    waiter.reject(new PoolBusy(this.role, 'queue_full'));
    return true;
  }
}
