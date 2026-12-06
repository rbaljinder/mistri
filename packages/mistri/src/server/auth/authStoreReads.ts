/**
 * What a PostgreSQL authentication store answered about a session, kept for up
 * to a minute in this process, so a signed-in request costs no round trip to
 * the store once the session has been read.
 *
 * A field report measured why that matters: a tenant App's list page made 116
 * transactions on its auth store and 71 on its own database. Every API call
 * resolved its cookie through Better Auth (the session row, then the account)
 * and then observed the session again at every fence it crossed, eleven times
 * for one query; behind a transaction-mode pooler each was three round trips,
 * and the store's four connections queued a page's sixteen parallel calls. At
 * 25 ms to the database a save took 16–25 s to settle.
 *
 * What is kept, and for how long:
 *
 * - A read is kept for `ttlMs` (MISTRI_AUTH_SESSION_CACHE, sixty seconds by
 *   default; DEFAULT_AUTH_READ_TTL_MS says why), and never past the session's
 *   own expiry. Zero keeps nothing, and every observation reads the store.
 * - Every statement this process sends the store through its pool is seen
 *   here before it leaves and when it is answered (authStore.ts), and anything
 *   but a read — a sign-out, a revoked or shortened session, a ban, a role
 *   set, an account removed — drops everything kept, the moment it is sent and
 *   again when it is answered; one in a transaction, again when that
 *   transaction ends. A read is kept only if nothing was written from the
 *   moment it was asked until it was answered. So a revocation this process
 *   made is never answered from what was kept before it, here or in another
 *   App on the same store URL in this process.
 * - A change another process makes (another instance, a maintenance command,
 *   an operator's SQL) is not seen until what was kept expires: a session
 *   revoked elsewhere is honored here for at most `ttlMs`. That is the price
 *   of the cache, and the setting's reason to exist. The workers of one
 *   `--workers` start are not another process here: each tells the others
 *   when it changes the store (processBus.ts `session.evict`), and they drop
 *   what they kept as the one that made the change does.
 * - Reads asked together while one is in flight share it, so a burst that
 *   arrives cold reads once.
 *
 * Keys are the store's own (a session's id; the digest of the cookies and the
 * header a request presents), one map per store handle, so nothing is shared
 * across Apps but the knowledge that the store changed.
 */
import { createHash } from 'node:crypto';
import { statementHead } from '@mistriwork/engine/adapters/postgresPooler.js';
import { metrics } from '@mistriwork/engine/adapters/telemetry/metrics.js';
import { activeSharedCache, onSharedInvalidation, type SharedCacheHandle } from '../cache/sharedCache.js';
import { publish, subscribe } from '../processBus.js';

/**
 * Sixty seconds, the maintainer's call. Everything this process does to a
 * session (a sign-out, a revocation, a password change, a ban) drops what is
 * kept at once, so the window only bounds what another instance or a
 * maintenance command did: a session revoked there is honored here for up to
 * a minute. A person working a page asks again every few seconds, and at five
 * seconds most of those asks read the store; at sixty, one read covers a
 * stretch of work. Membership, roles and the tenant are never kept here: they
 * are read fresh with every request. The file store keeps nothing: it is read
 * in place, with no round trip to save.
 */
export const DEFAULT_AUTH_READ_TTL_MS = 60_000;
const MAX_TTL_S = 60;
/** Enough for every session a busy instance sees in a minute; the oldest goes first past it. */
const MAX_ENTRIES = 10_000;

/** MISTRI_AUTH_SESSION_CACHE in seconds, 0 to 60, as milliseconds; the default where it is unset. */
export function authReadTtlMs(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.MISTRI_AUTH_SESSION_CACHE?.trim();
  if (!raw) return DEFAULT_AUTH_READ_TTL_MS;
  const seconds = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(seconds >= 0 && seconds <= MAX_TTL_S))
    throw new RangeError(`MISTRI_AUTH_SESSION_CACHE takes seconds from 0 to ${MAX_TTL_S}; "${raw}" is not one.`);
  return Math.round(seconds * 1000);
}

/** When a read was asked: what it may be kept under. */
type ReadMark = Readonly<{ epoch: number; untaggedEpoch: number; seq: number; at: number }>;

/** Identity tags for a cached positive session read, enabling targeted eviction. */
type AuthSessionTags = Readonly<{ sessionId?: string; userId?: string; token?: string }>;

export interface AuthStoreReads {
  readonly ttlMs: number;
  /**
   * `load`'s answer for `key`: one kept from a read asked since the store last
   * changed in this process and less than `ttlMs` ago, one in flight, or a
   * fresh one. `keep` says whether an answer may be kept (a signed-out answer
   * is not); `usable` is asked of a kept one before it is given (a session
   * that has since expired is read again). Callers must not change what they
   * are given: it is everyone's.
   */
  read<T>(
    key: string,
    load: (mark: ReadMark) => Promise<T>,
    options?: {
      keep?: (value: T) => boolean;
      usable?: (value: T) => boolean;
      tags?: AuthSessionTags | ((value: T) => AuthSessionTags | undefined);
    },
  ): Promise<T>;
  /** Keep `value` for `key` as a read asked at `mark` would be: only if the store has not changed since. */
  prime(key: string, value: unknown, mark: ReadMark, tags?: AuthSessionTags): void;
  /** Monotonic counter bumped on every local or cross-worker mutation of the auth store. */
  writeEpoch?(): number;
  /** Invalidate all cached reads for this store (L1, L2 rev marker, auth.evict, session.evict, and writeEpoch). */
  invalidate?(): void;
  /** The pool's client is about to send `text`; what it returns is called once it is answered. */
  statement(client: object, text: string | undefined, params?: readonly unknown[]): () => void;
  /** The client's connection ended: a transaction it held open with a write in it is over. */
  ended(client: object): void;
}

const MAX_TAG_SEQ = MAX_ENTRIES * 4;
const MAX_TAG_AGE_MS = MAX_TTL_S * 1000;

interface StoreEpoch {
  value: number;
  untagged: number;
  seq: number;
  globalAt: number;
  tagSeq: Map<string, number>;
  tagAt: Map<string, number>;
}

/* The store's epoch, shared by every handle on the same URL in this process:
   one App's sign-out drops what another kept of the same rows. */
const epochs = new Map<string, StoreEpoch>();

/* The same epochs by a digest of the URL, as the process bus names a store: the URL carries credentials. A worker
   that hears another changed a store moves its epoch (or targeted tag) on. */
const byDigest = new Map<string, StoreEpoch>();
const storeKey = (store: string) => createHash('sha256').update(store).digest('base64url').slice(0, 22);

function bumpGlobal(state: StoreEpoch, now = Date.now()): void {
  state.value += 1;
  state.untagged += 1;
  state.seq += 1;
  if (now > state.globalAt) state.globalAt = now;
  state.tagSeq.clear();
  state.tagAt.clear();
}

function bumpTag(state: StoreEpoch, tag: string, now = Date.now()): void {
  if (state.tagSeq.size >= MAX_TAG_SEQ && !state.tagSeq.has(tag)) {
    // Any tag last bumped more than MAX_TAG_AGE_MS ago can never invalidate a live cached entry
    // (the hard ceiling on MISTRI_AUTH_SESSION_CACHE is MAX_TTL_S = 60s), so pruning expired tags
    // avoids cluster-wide auth cache stampedes on large multi-tenant deployments.
    const cutoff = now - MAX_TAG_AGE_MS;
    for (const [oldTag, at] of state.tagAt) {
      if (at > cutoff) break;
      state.tagAt.delete(oldTag);
      state.tagSeq.delete(oldTag);
    }
    if (state.tagSeq.size >= MAX_TAG_SEQ) {
      bumpGlobal(state, now);
      return;
    }
  }
  state.untagged += 1;
  state.seq += 1;
  state.tagSeq.set(tag, state.seq);
  state.tagAt.delete(tag);
  state.tagAt.set(tag, now);
}

let listening = false;
function listen(): void {
  if (listening) return;
  listening = true;
  const applyEviction = (said: { store?: unknown; tag?: unknown } | undefined) => {
    const state = typeof said?.store === 'string' ? byDigest.get(said.store) : undefined;
    if (!state) return;
    if (typeof said?.tag === 'string' && said.tag.length > 0) bumpTag(state, said.tag);
    else bumpGlobal(state);
  };
  subscribe('session.evict', (payload) => {
    const said = payload as { store?: unknown; from?: unknown; tag?: unknown } | undefined;
    if (said?.from === process.pid) return;
    applyEviction(said);
  });
  onSharedInvalidation(
    'auth.evict',
    (payload) => applyEviction(payload as { store?: unknown; tag?: unknown } | undefined),
    () => {
      const now = Date.now();
      for (const state of byDigest.values()) bumpGlobal(state, now);
    },
  );
}

const READ = /^SELECT\b/i;
const DML_OR_DDL = /\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i;
const isReadStatement = (sql: string): boolean => READ.test(sql) || (/^WITH\b/i.test(sql) && !DML_OR_DDL.test(sql));
const BEGINS = /^(?:BEGIN|START\s+TRANSACTION)\b/i;
/** As postgresPooler.ts reads a transaction's end: not ROLLBACK TO a savepoint, and not the PREPARED forms. */
const ENDS = /^(?:COMMIT|END|ABORT|ROLLBACK)\b(?!\s+(?:(?:WORK|TRANSACTION)\s+)?(?:TO|PREPARED)\b)/i;
/** Change nothing a session read sees. */
const NEUTRAL = /^(?:SAVEPOINT|RELEASE|ROLLBACK\s+(?:(?:WORK|TRANSACTION)\s+)?TO|SET|RESET|SHOW|LOCK\s+TABLE)\b/i;
/** Pure single-table INSERT into Better Auth tables (no ON CONFLICT DO UPDATE): never alters existing positive sessions. */
const PURE_INSERT =
  /^INSERT\s+INTO\s+(?:"?mistri"?\.)?"?(?:auth_session|auth_user|auth_account|auth_verification)"?\s*(?:\([^)]*\)\s*)?VALUES\s*\(/i;
/** Writes to auth_verification (OTP/magic-link tokens) never alter existing sessions or users. */
const VERIFICATION_WRITE = /^(?:DELETE\s+FROM|UPDATE)\s+(?:"?mistri"?\.)?"?auth_verification"?\b/i;
/** Single-table UPDATE or DELETE on auth_session or auth_user with a simple WHERE clause. */
const TARGETED_MUTATION =
  /^(?:DELETE\s+FROM|UPDATE)\s+(?:"?mistri"?\.)?"?(auth_session|auth_user)"?\s+(?:SET\s+[\s\S]+?\s+)?WHERE\s+([\s\S]+?)(?:\s+RETURNING\b[\s\S]*)?$/i;
const CONJUNCT_EQ = /^\(*\s*(?:"?(?:auth_session|auth_user|s|u)"?\.)?"?(id|userId|token)"?\s*=\s*\$(\d+)\s*\)*$/i;

type WriteClassification = { kind: 'insert' } | { kind: 'target'; tag: string } | { kind: 'global' };

function classifyWrite(statement: string, params: readonly unknown[] | undefined): WriteClassification {
  if (PURE_INSERT.test(statement) && !/\bDO\s+UPDATE\b/i.test(statement)) return { kind: 'insert' };
  if (VERIFICATION_WRITE.test(statement)) return { kind: 'insert' };
  if (statement.includes("'")) return { kind: 'global' };
  const match = TARGETED_MUTATION.exec(statement);
  if (!match || !params?.length) return { kind: 'global' };
  const table = match[1]!.toLowerCase();
  const where = match[2]!.trim();
  if (/\b(?:OR|NOT|SELECT|WHERE|IN)\b/i.test(where)) return { kind: 'global' };
  for (const part of where.split(/\s+AND\s+/i)) {
    const eq = CONJUNCT_EQ.exec(part.trim());
    if (!eq) continue;
    const column = eq[1]!;
    const idx = Number(eq[2]!) - 1;
    const value = idx >= 0 && idx < params.length ? params[idx] : undefined;
    if (typeof value !== 'string' || !value.length) continue;
    if (table === 'auth_session') {
      if (column.toLowerCase() === 'id') return { kind: 'target', tag: `s:${value}` };
      if (column === 'userId' || column.toLowerCase() === 'userid') return { kind: 'target', tag: `u:${value}` };
      if (column.toLowerCase() === 'token') return { kind: 'target', tag: `t:${value}` };
    } else if (table === 'auth_user' && column.toLowerCase() === 'id') {
      return { kind: 'target', tag: `u:${value}` };
    }
  }
  return { kind: 'global' };
}

function encodeTags(tags: AuthSessionTags | undefined): readonly string[] {
  if (!tags) return [];
  const list: string[] = [];
  if (typeof tags.sessionId === 'string' && tags.sessionId.length) list.push(`s:${tags.sessionId}`);
  if (typeof tags.userId === 'string' && tags.userId.length) list.push(`u:${tags.userId}`);
  if (typeof tags.token === 'string' && tags.token.length) list.push(`t:${tags.token}`);
  return list;
}

interface SealedAuthEntry {
  readonly v: unknown;
  readonly at: number;
  readonly tags: readonly string[];
}

export function createAuthStoreReads(
  store: string,
  ttlMs: number,
  clock: () => number = Date.now,
  l2Override?: SharedCacheHandle,
): AuthStoreReads {
  const digest = storeKey(store);
  let shared: StoreEpoch;
  if (l2Override) {
    shared = { value: 0, untagged: 0, seq: 0, globalAt: 0, tagSeq: new Map(), tagAt: new Map() };
    l2Override.subscribe(
      'auth.evict',
      (payload) => {
        const said = payload as { store?: unknown; tag?: unknown } | undefined;
        if (said?.store !== digest) return;
        if (typeof said?.tag === 'string' && said.tag.length > 0) bumpTag(shared, said.tag, clock());
        else bumpGlobal(shared, clock());
      },
      () => bumpGlobal(shared, clock()),
    );
  } else {
    let epoch = epochs.get(store);
    if (!epoch) {
      epochs.set(store, (epoch = { value: 0, untagged: 0, seq: 0, globalAt: 0, tagSeq: new Map(), tagAt: new Map() }));
      byDigest.set(digest, epoch);
    }
    listen();
    shared = epoch;
  }
  const l2 = (): SharedCacheHandle | undefined => l2Override ?? activeSharedCache();
  const l2EntryKey = (cache: SharedCacheHandle, key: string) => `auth:e:${digest}:${cache.hashKey(key)}`;
  const l2GlobalRevKey = `auth:r:${digest}:*`;
  const l2TagRevKey = (cache: SharedCacheHandle, tag: string) => `auth:r:${digest}:${cache.hashKey(tag)}`;

  const entries = new Map<
    string,
    { value: unknown; epoch: number; untaggedEpoch: number; seq: number; at: number; tags: readonly string[] }
  >();
  const byTag = new Map<string, Set<string>>();
  const untaggedKeys = new Set<string>();
  const flights = new Map<string, { epoch: number; untaggedEpoch: number; seq: number; promise: Promise<unknown> }>();

  const removeLocal = (key: string): boolean => {
    const existing = entries.get(key);
    if (!existing) return false;
    entries.delete(key);
    if (!existing.tags.length) {
      untaggedKeys.delete(key);
    } else {
      for (const tag of existing.tags) {
        const set = byTag.get(tag);
        if (set) {
          set.delete(key);
          if (!set.size) byTag.delete(tag);
        }
      }
    }
    return true;
  };

  const clearLocal = () => {
    entries.clear();
    byTag.clear();
    untaggedKeys.clear();
  };

  const changed = () => {
    const now = clock();
    bumpGlobal(shared, now);
    const cache = l2();
    if (cache) {
      if (ttlMs > 0) void cache.setMarker(l2GlobalRevKey, String(now), ttlMs + 5_000);
      void cache.publish('auth.evict', { store: digest });
    }
    if (entries.size > 0) metrics.cacheOps.record(entries.size, { layer: 'auth_l1', result: 'evict' });
    clearLocal();
    if (!l2Override) publish('session.evict', { store: digest, from: process.pid });
  };

  const dropUntagged = () => {
    shared.untagged += 1;
    for (const key of [...untaggedKeys]) removeLocal(key);
  };

  const evictTag = (tag: string) => {
    const before = shared.value;
    bumpTag(shared, tag, clock());
    const cache = l2();
    if (shared.value !== before) {
      if (entries.size > 0) metrics.cacheOps.record(entries.size, { layer: 'auth_l1', result: 'evict' });
      clearLocal();
      if (cache) {
        if (ttlMs > 0) void cache.setMarker(l2GlobalRevKey, String(clock()), ttlMs + 5_000);
        void cache.publish('auth.evict', { store: digest });
      }
      if (!l2Override) publish('session.evict', { store: digest, from: process.pid });
      return;
    }
    let evicted = 0;
    const taggedKeys = byTag.get(tag);
    if (taggedKeys) {
      for (const key of [...taggedKeys]) {
        if (removeLocal(key)) {
          evicted += 1;
          if (cache) void cache.deleteKey(l2EntryKey(cache, key));
        }
      }
    }
    for (const key of [...untaggedKeys]) {
      if (removeLocal(key)) evicted += 1;
    }
    if (evicted > 0) metrics.cacheOps.record(evicted, { layer: 'auth_l1', result: 'evict' });
    if (cache) {
      if (ttlMs > 0) void cache.setMarker(l2TagRevKey(cache, tag), String(clock()), ttlMs + 5_000);
      void cache.publish('auth.evict', { store: digest, tag });
    }
    if (!l2Override) publish('session.evict', { store: digest, from: process.pid, tag });
  };

  const tagsFresh = (tags: readonly string[], seq: number, untaggedEpoch: number): boolean => {
    if (!tags.length) return shared.untagged === untaggedEpoch;
    for (const tag of tags) if ((shared.tagSeq.get(tag) ?? 0) > seq) return false;
    return true;
  };

  const keepLocal = (key: string, value: unknown, mark: ReadMark, at: number, tags: readonly string[]) => {
    removeLocal(key);
    if (entries.size >= MAX_ENTRIES) {
      const now = clock();
      for (const [name, kept] of entries) {
        if (now - kept.at >= ttlMs || kept.epoch !== shared.value || !tagsFresh(kept.tags, kept.seq, kept.untaggedEpoch)) removeLocal(name);
      }
      if (entries.size >= MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) removeLocal(oldest);
      }
    }
    entries.set(key, { value, epoch: mark.epoch, untaggedEpoch: mark.untaggedEpoch, seq: mark.seq, at, tags });
    if (!tags.length) {
      untaggedKeys.add(key);
    } else {
      for (const tag of tags) {
        let set = byTag.get(tag);
        if (!set) {
          set = new Set();
          byTag.set(tag, set);
        }
        set.add(key);
      }
    }
  };

  const put = (key: string, value: unknown, mark: ReadMark, rawTags?: AuthSessionTags) => {
    const now = clock();
    if (ttlMs <= 0 || shared.value !== mark.epoch || now - mark.at >= ttlMs) return;
    const tags = encodeTags(rawTags);
    if (!tagsFresh(tags, mark.seq, mark.untaggedEpoch)) return;
    keepLocal(key, value, mark, mark.at, tags);
    const cache = l2();
    if (cache?.canSeal) {
      const remaining = ttlMs - Math.max(0, now - mark.at);
      if (remaining > 0) {
        const envelope: SealedAuthEntry = { v: value, at: mark.at, tags };
        void cache.setSealed('auth', l2EntryKey(cache, key), envelope, remaining);
      }
    }
  };

  const readFromL2 = async <T>(
    cache: SharedCacheHandle,
    key: string,
    mark: ReadMark,
    usable?: (value: T) => boolean,
  ): Promise<{ hit: true; value: T } | undefined> => {
    const entryKey = l2EntryKey(cache, key);
    const [rawEntry, rawGlobalRev] = await cache.mgetRaw([entryKey, l2GlobalRevKey]);
    if (rawEntry === undefined) return undefined;
    const envelope = cache.openSealed<SealedAuthEntry>('auth', entryKey, rawEntry);
    if (!envelope || typeof envelope.at !== 'number' || !Number.isFinite(envelope.at) || !Array.isArray(envelope.tags)) return undefined;
    const now = clock();
    if (envelope.at <= shared.globalAt || envelope.at > now || now - envelope.at >= ttlMs) return undefined;
    if (rawGlobalRev !== undefined) {
      const revokedAt = Number(rawGlobalRev);
      if (!Number.isFinite(revokedAt) || revokedAt >= envelope.at) return undefined;
    }
    if (shared.value !== mark.epoch || !tagsFresh(envelope.tags, mark.seq, mark.untaggedEpoch)) return undefined;
    if (envelope.tags.length > 0) {
      for (const tag of envelope.tags) {
        const localTagRevAt = shared.tagAt.get(tag);
        if (localTagRevAt !== undefined && localTagRevAt >= envelope.at) return undefined;
      }
      const revKeys = envelope.tags.map((tag) => l2TagRevKey(cache, tag));
      const tagRevs = await cache.mgetRaw(revKeys);
      for (const raw of tagRevs) {
        if (raw === undefined) continue;
        const revokedAt = Number(raw);
        if (!Number.isFinite(revokedAt) || revokedAt >= envelope.at) return undefined;
      }
    }
    const value = envelope.v as T;
    if (usable && !usable(value)) return undefined;
    const after = clock();
    if (
      envelope.at <= shared.globalAt ||
      after - envelope.at >= ttlMs ||
      shared.value !== mark.epoch ||
      !tagsFresh(envelope.tags, mark.seq, mark.untaggedEpoch)
    )
      return undefined;
    keepLocal(key, value, mark, envelope.at, envelope.tags);
    return { hit: true, value };
  };

  /* Per client: inside a transaction, and what write scope it touched. */
  const open = new WeakMap<object, { scope: 'none' | 'insert' | 'targeted' | 'global'; targets: Set<string> }>();
  const flushTx = (state: { scope: 'none' | 'insert' | 'targeted' | 'global'; targets: Set<string> }) => {
    if (state.scope === 'global') changed();
    else if (state.scope === 'targeted') for (const tag of state.targets) evictTag(tag);
    else if (state.scope === 'insert') dropUntagged();
  };

  return {
    ttlMs,
    read<T>(
      key: string,
      load: (mark: ReadMark) => Promise<T>,
      options: {
        keep?: (value: T) => boolean;
        usable?: (value: T) => boolean;
        tags?: AuthSessionTags | ((value: T) => AuthSessionTags | undefined);
      } = {},
    ): Promise<T> {
      const now = clock();
      const kept = entries.get(key);
      if (kept) {
        if (
          kept.epoch === shared.value &&
          now - kept.at < ttlMs &&
          tagsFresh(kept.tags, kept.seq, kept.untaggedEpoch) &&
          (options.usable?.(kept.value as T) ?? true)
        ) {
          metrics.cacheOps.record(1, { layer: 'auth_l1', result: 'hit' });
          return Promise.resolve(kept.value as T);
        }
        removeLocal(key);
      }
      const mark: ReadMark = { epoch: shared.value, untaggedEpoch: shared.untagged, seq: shared.seq, at: now };
      // Nothing kept means nothing shared: each observation is its own read.
      if (ttlMs <= 0) return load(mark);
      metrics.cacheOps.record(1, { layer: 'auth_l1', result: 'miss' });
      const tagged = options.tags !== undefined;
      const flying = flights.get(key);
      if (flying && flying.epoch === shared.value && flying.seq === shared.seq && (tagged || flying.untaggedEpoch === shared.untagged))
        return flying.promise as Promise<T>;
      const cache = l2();
      const promise = (async () => {
        if (cache?.canSeal) {
          const fromL2 = await readFromL2<T>(cache, key, mark, options.usable);
          if (fromL2) {
            metrics.cacheOps.record(1, { layer: 'auth_l2', result: 'hit' });
            return fromL2.value;
          }
          metrics.cacheOps.record(1, { layer: 'auth_l2', result: 'miss' });
        }
        const value = await load(mark);
        if (options.keep?.(value) ?? true) {
          const resolved = typeof options.tags === 'function' ? options.tags(value) : options.tags;
          put(key, value, mark, resolved);
        }
        return value;
      })();
      const flight = { epoch: mark.epoch, untaggedEpoch: mark.untaggedEpoch, seq: mark.seq, promise };
      flights.set(key, flight);
      const land = () => {
        if (flights.get(key) === flight) flights.delete(key);
      };
      promise.then(land, land);
      return promise;
    },
    prime: (key, value, mark, tags) => put(key, value, mark, tags),
    writeEpoch: () => shared.seq,
    invalidate: changed,
    statement(client, text, params) {
      const state = open.get(client);
      const statement = text === undefined ? undefined : statementHead(text).trim().replace(/;\s*$/, '');
      // One statement, recognizably: anything else (several at once, none to read) is taken for a write.
      const single = statement !== undefined && !statement.includes(';');
      if (single && BEGINS.test(statement)) {
        open.set(client, { scope: 'none', targets: new Set() });
        return () => {};
      }
      if (single && ENDS.test(statement)) {
        open.delete(client);
        if (!state || state.scope === 'none') return () => {};
        flushTx(state);
        return () => flushTx(state);
      }
      if (single && (isReadStatement(statement) || NEUTRAL.test(statement))) return () => {};
      // Several settings at once (a session's setup as its connection opens) change no row either.
      if (statement !== undefined) {
        const parts = statement
          .split(';')
          .map((part) => statementHead(part).trim())
          .filter(Boolean);
        if (parts.length > 0 && parts.every((part) => NEUTRAL.test(part))) return () => {};
        if (parts.length > 1 && BEGINS.test(parts[0]!) && parts.slice(1).every((part) => NEUTRAL.test(part))) {
          open.set(client, { scope: 'none', targets: new Set() });
          return () => {};
        }
      }
      if (single) {
        const classified = classifyWrite(statement, params);
        if (classified.kind === 'insert') {
          if (state && state.scope === 'none') state.scope = 'insert';
          dropUntagged();
          return dropUntagged;
        }
        if (classified.kind === 'target') {
          if (state && state.scope !== 'global') {
            state.scope = 'targeted';
            state.targets.add(classified.tag);
          }
          evictTag(classified.tag);
          return () => evictTag(classified.tag);
        }
      }
      if (statement !== undefined && BEGINS.test(statement)) open.set(client, { scope: 'global', targets: new Set() });
      else if (statement !== undefined && ENDS.test(statement)) open.delete(client);
      else if (state) state.scope = 'global';
      changed();
      return changed;
    },
    ended(client) {
      const state = open.get(client);
      open.delete(client);
      if (state && state.scope !== 'none') flushTx(state);
    },
  };
}

/**
 * Invalidate all auth/API-token read caches for `store` (used after maintenance
 * transactions that bypass the runtime auth pool, such as API token revocation).
 */
export function invalidateAuthStoreReads(store: string, clock: () => number = Date.now, l2Override?: SharedCacheHandle): void {
  const digest = storeKey(store);
  const now = clock();
  const shared = epochs.get(store) ?? byDigest.get(digest);
  if (shared) bumpGlobal(shared, now);
  const cache = l2Override ?? activeSharedCache();
  if (cache) {
    void cache.setMarker(`auth:r:${digest}:*`, String(now), DEFAULT_AUTH_READ_TTL_MS + 5_000);
    void cache.publish('auth.evict', { store: digest });
  }
  if (!l2Override) publish('session.evict', { store: digest, from: process.pid });
}

/** Per-request cache for the SHA-256 digest of presented auth headers (`cookie`, `authorization`). */
export function createCredentialDigestCache(): (req: { headers: { cookie?: unknown; authorization?: unknown } }) => string {
  const digests = new WeakMap<object, { readonly cookie: unknown; readonly authorization: unknown; readonly digest: string }>();
  return (req) => {
    const cookie = req.headers.cookie ?? null;
    const authorization = req.headers.authorization ?? null;
    const cached = digests.get(req);
    if (cached && cached.cookie === cookie && cached.authorization === authorization) return cached.digest;
    const digest = createHash('sha256')
      .update(JSON.stringify([cookie, authorization]))
      .digest('base64url');
    digests.set(req, { cookie, authorization, digest });
    return digest;
  };
}

function cloneFlatRecord(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === null || typeof value !== 'object') out[key] = value;
    else if (value instanceof Date) out[key] = new Date(value.getTime());
    else return undefined;
  }
  return out;
}

/** Fast shallow-clone for Better Auth `{ user, session }` answers with flat primitive/Date fields; falls back to `structuredClone`. */
export function cloneSessionAnswer<T>(answer: T): T {
  if (!answer || typeof answer !== 'object') return answer;
  const obj = answer as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 2 && obj.user && typeof obj.user === 'object' && obj.session && typeof obj.session === 'object') {
    const user = cloneFlatRecord(obj.user as Record<string, unknown>);
    const session = cloneFlatRecord(obj.session as Record<string, unknown>);
    if (user && session) return { user, session } as T;
  }
  return structuredClone(answer);
}
