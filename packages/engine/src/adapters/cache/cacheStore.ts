/**
 * Somewhere to keep a value for a while: in this process by default, in a
 * Valkey cache when the config names one, so every instance of a deployment
 * shares it.
 *
 * Never a source of truth. Everything here is a copy or a count that is
 * allowed to vanish — a cached API answer, a rate-limit window — so every
 * write carries a time to live (there is no "forever"), a read that cannot
 * reach the cache is a miss, and a write that cannot is dropped. The one
 * caller that must know the difference, the rate limiter, is told through
 * `incr`, which throws `CacheUnavailable` rather than inventing a count.
 */
import { createHash } from 'node:crypto';
import { CacheUnavailable, RespReplyError, type RespClient, type RespSubscriber } from './resp.js';

export { CacheUnavailable } from './resp.js';

export interface CacheStore {
  /** `primary`: the counters a worker of the App framework's `--workers` start keeps in its primary process, shared by
      the start's workers as a Valkey's are by its instances. Unlike Valkey's, its reads throw CacheUnavailable when
      the primary does not answer, rather than miss, so a lockout can be failed closed (the framework's signInState). */
  readonly kind: 'memory' | 'valkey' | 'primary';
  get(key: string): Promise<string | undefined>;
  /** Optional batched multi-get (one round trip on Valkey); callers fall back to `get` when absent. */
  mget?(keys: readonly string[]): Promise<Array<string | undefined>>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Count one under `key` — or `by`, a positive whole number, where what is
   * counted is a size rather than a request. A new key starts a window of
   * `ttlMs`; the answer is the count within it and the milliseconds it has
   * left. Throws CacheUnavailable when the count cannot be kept.
   */
  incr(key: string, ttlMs: number, by?: number): Promise<{ count: number; ttlMs: number }>;
  /** Optional cross-instance invalidation publish (fire-and-forget; failures degrade to no-op). */
  publish?(channel: string, message: string): Promise<void>;
  /** Optional cross-instance invalidation subscription; returns unsubscribe callback. */
  subscribe?(channel: string, listener: (message: string) => void, options?: { onReconnect?: () => void }): () => void;
  close(): Promise<void>;
}

/* What a deployment's cache is where its config names none: this process's own store, unless the process is one of
   several serving one start (the App framework's --workers), whose store also tells the others what it forgot. */
let makeLocal = (): CacheStore => new MemoryCacheStore();

/** How this process makes its own cache store from now on: called once, at startup, before a Registry hands one out. */
export function configureLocalCache(make: () => CacheStore): void {
  makeLocal = make;
}

/** A cache store of this process's own, for a Registry whose config names no cache connection. */
export function localCache(): CacheStore {
  return makeLocal();
}

/* Thirty days: a copy kept longer than that is a copy nobody meant to keep. */
const MAX_TTL_MS = 30 * 24 * 3_600_000;

function assertBy(by: number): void {
  if (!Number.isSafeInteger(by) || by < 1) throw new Error(`A count goes up by a positive whole number; ${by} is not one.`);
}

function assertTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
    throw new Error(`A cached value needs a time to live between 1 ms and 30 days; ${ttlMs} is not one.`);
  }
}

/**
 * The process's own cache: a Map in least-recently-used order, bounded, so a
 * stream of distinct keys (an API's pages, a flood of client addresses) cannot
 * grow it without end. Expiry is read, not scheduled: no timers to clean up.
 */
export class MemoryCacheStore implements CacheStore {
  readonly kind = 'memory' as const;
  private readonly entries = new Map<string, { value: string; expires: number }>();

  constructor(
    private readonly maxEntries = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(key: string): Promise<string | undefined> {
    const entry = this.live(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    assertTtl(ttlMs);
    this.entries.delete(key);
    this.entries.set(key, { value, expires: this.now() + ttlMs });
    this.trim();
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async incr(key: string, ttlMs: number, by = 1): Promise<{ count: number; ttlMs: number }> {
    assertTtl(ttlMs);
    assertBy(by);
    const entry = this.live(key);
    const now = this.now();
    const next = entry ? { value: String(Number(entry.value) + by), expires: entry.expires } : { value: String(by), expires: now + ttlMs };
    this.entries.delete(key);
    this.entries.set(key, next);
    this.trim();
    return { count: Number(next.value), ttlMs: next.expires - now };
  }

  async close(): Promise<void> {
    this.entries.clear();
  }

  /** How many entries are held; tests read it. */
  get size(): number {
    return this.entries.size;
  }

  private live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expires <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  private trim(): void {
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
  }
}

/* One round trip, and atomic: a window that is counted is a window that
   expires, even if this process stops between the two steps. */
const COUNT_IN_WINDOW = `local n = redis.call('INCRBY', KEYS[1], ARGV[2])
if n == tonumber(ARGV[2]) then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local t = redis.call('PTTL', KEYS[1])
if t < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) t = tonumber(ARGV[1]) end
return {n, t}`;
const COUNT_IN_WINDOW_SHA = createHash('sha1').update(COUNT_IN_WINDOW).digest('hex');

/**
 * A Valkey cache shared by every instance. `onUnavailable` hears each
 * outage's reason — the server logs it once — while reads carry on as misses.
 */
export class ValkeyCacheStore implements CacheStore {
  readonly kind = 'valkey' as const;
  private scriptLoaded = false;

  constructor(
    private readonly client: RespClient,
    private readonly onUnavailable: (message: string) => void = () => {},
    private readonly subscriber?: RespSubscriber,
  ) {}

  async get(key: string): Promise<string | undefined> {
    try {
      const value = await this.client.command('GET', key);
      return typeof value === 'string' ? value : undefined;
    } catch (error) {
      this.unavailable(error);
      return undefined;
    }
  }

  async mget(keys: readonly string[]): Promise<Array<string | undefined>> {
    if (!keys.length) return [];
    try {
      const reply = await this.client.command('MGET', ...keys);
      if (!Array.isArray(reply)) return keys.map(() => undefined);
      return keys.map((_, i) => (typeof reply[i] === 'string' ? (reply[i] as string) : undefined));
    } catch (error) {
      this.unavailable(error);
      return keys.map(() => undefined);
    }
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    assertTtl(ttlMs);
    try {
      await this.client.command('SET', key, value, 'PX', ttlMs);
    } catch (error) {
      this.unavailable(error);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.command('DEL', key);
    } catch (error) {
      this.unavailable(error);
    }
  }

  async incr(key: string, ttlMs: number, by = 1): Promise<{ count: number; ttlMs: number }> {
    assertTtl(ttlMs);
    assertBy(by);
    let reply;
    try {
      if (this.scriptLoaded) {
        try {
          reply = await this.client.command('EVALSHA', COUNT_IN_WINDOW_SHA, 1, key, ttlMs, by);
        } catch (error) {
          /* Valkey restarts clear its script cache; fall back to EVAL once to reload it. */
          if (error instanceof RespReplyError && /NOSCRIPT/i.test(error.message)) {
            this.scriptLoaded = false;
            reply = await this.client.command('EVAL', COUNT_IN_WINDOW, 1, key, ttlMs, by);
            this.scriptLoaded = true;
          } else {
            throw error;
          }
        }
      } else {
        reply = await this.client.command('EVAL', COUNT_IN_WINDOW, 1, key, ttlMs, by);
        this.scriptLoaded = true;
      }
    } catch (error) {
      this.unavailable(error);
      throw error instanceof CacheUnavailable ? error : new CacheUnavailable('the cache refused a count.');
    }
    if (!Array.isArray(reply) || typeof reply[0] !== 'number' || typeof reply[1] !== 'number')
      throw new CacheUnavailable('the cache answered a count in an unexpected shape.');
    return { count: reply[0], ttlMs: reply[1] };
  }

  async publish(channel: string, message: string): Promise<void> {
    try {
      await this.client.command('PUBLISH', channel, message);
    } catch (error) {
      this.unavailable(error);
    }
  }

  subscribe(channel: string, listener: (message: string) => void, options?: { onReconnect?: () => void }): () => void {
    if (!this.subscriber) return () => {};
    return this.subscriber.subscribe(channel, listener, options);
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.client.close(), this.subscriber?.close()]);
  }

  private unavailable(error: unknown): void {
    this.onUnavailable(error instanceof CacheUnavailable || error instanceof RespReplyError ? error.message : 'the cache failed.');
  }
}

/** The same store under a key prefix: `mistri:<app>:http:<connection>:`, say. */
export function scopedCache(store: CacheStore, prefix: string): CacheStore {
  return {
    kind: store.kind,
    get: (key) => store.get(prefix + key),
    ...(store.mget ? { mget: (keys: readonly string[]) => store.mget!(keys.map((key) => prefix + key)) } : {}),
    set: (key, value, ttlMs) => store.set(prefix + key, value, ttlMs),
    delete: (key) => store.delete(prefix + key),
    incr: (key, ttlMs, by) => store.incr(prefix + key, ttlMs, by),
    ...(store.publish ? { publish: (channel: string, message: string) => store.publish!(prefix + channel, message) } : {}),
    ...(store.subscribe
      ? {
          subscribe: (channel: string, listener: (message: string) => void, options?: { onReconnect?: () => void }) =>
            store.subscribe!(prefix + channel, listener, options),
        }
      : {}),
    close: () => store.close(),
  };
}
