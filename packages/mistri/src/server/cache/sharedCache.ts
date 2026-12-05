/**
 * Pluggable L2 cache and Pub/Sub invalidation hub for multi-instance deployments.
 *
 * When a deployment configures a shared cache (Valkey, or any custom `CacheStore`
 * implementing optional `mget` / `publish` / `subscribe`), this module layers:
 *
 * - Authenticated encryption (AES-256-GCM with HKDF-SHA256 key derivation and
 *   AAD bound to namespace, purpose, and key) for sensitive L2 entries such as
 *   auth sessions, admission evidence, and tenant context leases. Tampered or
 *   wrong-key entries fail verification and degrade cleanly to cache misses.
 * - Cross-instance Pub/Sub invalidation channels with per-instance origin
 *   filtering and automatic `onReconnect` L1 flush hooks after transport drops.
 *
 * When no shared cache is configured, `activeSharedCache()` is `undefined` and
 * every consumer stays purely in-process with zero serialization overhead.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { scopedCache, type CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import { registerCatalogSnapshotCache } from '@mistriwork/engine/adapters/catalogSnapshotCache.js';
import { metrics } from '@mistriwork/engine/adapters/telemetry/metrics.js';
import { onCommandEvents } from '../../adapters/events/commandEventSignal.js';
import { onLiveChanges } from '../../adapters/live/liveChange.js';

const SEAL_PREFIX = 'v1.';
const SEAL_INFO = 'mistri:l2:seal:v1';
const MIN_SECRET_BYTES = 32;
const MAX_TTL_MS = 30 * 24 * 3_600_000;
const MAX_PAYLOAD_BYTES = 262_144;
const WAKE_THROTTLE_MS = 15;

interface SharedCacheConfig {
  readonly store: CacheStore;
  readonly namespace: string;
  /** Secret (at least 32 UTF-8 bytes) for AES-256-GCM L2 sealing. Defaults to `MISTRI_CACHE_KEY` or `BETTER_AUTH_SECRET`. */
  readonly secret?: string;
  readonly environment?: NodeJS.ProcessEnv;
  /** Optional explicit instance identifier (defaults to a random UUID per handle). */
  readonly origin?: string;
}

export interface SharedCacheHandle {
  readonly kind: CacheStore['kind'];
  readonly namespace: string;
  readonly origin: string;
  /** True when a valid sealing key is configured so sensitive L2 values may be stored and read. */
  readonly canSeal: boolean;
  /** Hash an arbitrary key component into a short opaque token safe for cache keys. */
  hashKey(value: string): string;
  /** Seal and store `value` under `(purpose, key)` for `ttlMs`. No-op if sealing is unavailable or cache fails. */
  setSealed(purpose: string, key: string, value: unknown, ttlMs: number): Promise<void>;
  /** Fetch and unseal one entry, or `undefined` on miss, tampering, or outage. */
  getSealed<T>(purpose: string, key: string): Promise<T | undefined>;
  /** Unseal a raw value previously read via `mgetRaw`. Returns `undefined` on miss or verification failure. */
  openSealed<T>(purpose: string, key: string, raw: string | undefined): T | undefined;
  /** Read raw string values in a single round trip (`MGET` when supported by the backing store). */
  mgetRaw(keys: readonly string[]): Promise<Array<string | undefined>>;
  /** Write a plain opaque marker (such as a revocation timestamp) with a TTL. */
  setMarker(key: string, value: string, ttlMs: number): Promise<void>;
  /** Delete a cache key (best effort). */
  deleteKey(key: string): Promise<void>;
  /** Publish a cross-instance invalidation hint on `topic`. Fire-and-forget safe. */
  publish(topic: string, payload: unknown): Promise<void>;
  /** Subscribe to cross-instance invalidation hints on `topic` (ignoring messages from this handle's own origin). */
  subscribe(topic: string, listener: (payload: unknown) => void, onReconnect?: () => void): () => void;
}

function clampTtl(ttlMs: number): number | undefined {
  const rounded = Math.floor(ttlMs);
  if (!Number.isFinite(rounded) || rounded < 1) return undefined;
  return Math.min(rounded, MAX_TTL_MS);
}

function resolveSecret(config: SharedCacheConfig): Buffer | undefined {
  const env = config.environment ?? process.env;
  const candidate = config.secret ?? env.MISTRI_CACHE_KEY ?? env.BETTER_AUTH_SECRET;
  if (typeof candidate !== 'string' || Buffer.byteLength(candidate, 'utf8') < MIN_SECRET_BYTES) return undefined;
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(candidate, 'utf8'), Buffer.from(config.namespace, 'utf8'), Buffer.from(SEAL_INFO, 'utf8'), 32),
  );
}

/* Collision-free JSON codec preserving `Date` values (e.g. Better Auth session/user timestamps). */
const TYPE_TAG = '__mistriL2Type';

function needsEncode(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (value instanceof Date) return true;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (needsEncode(value[i])) return true;
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (Object.hasOwn(obj, TYPE_TAG)) return true;
  for (const key in obj) {
    if (Object.hasOwn(obj, key) && needsEncode(obj[key])) return true;
  }
  return false;
}

function encodeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return { [TYPE_TAG]: 'Date', ms: value.getTime() };
  if (Array.isArray(value)) return value.map(encodeValue);
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    out[k] = encodeValue(v);
  }
  if (Object.hasOwn(source, TYPE_TAG)) {
    return { [TYPE_TAG]: 'Object', value: out };
  }
  return out;
}

function decodeReviver(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, TYPE_TAG)) {
    const obj = value as Record<string, unknown>;
    if (obj[TYPE_TAG] === 'Date' && typeof obj.ms === 'number' && Number.isFinite(obj.ms)) {
      return new Date(obj.ms);
    }
    if (obj[TYPE_TAG] === 'Object' && obj.value && typeof obj.value === 'object' && !Array.isArray(obj.value)) {
      return obj.value;
    }
  }
  return value;
}

function sealPayload(keyMaterial: Buffer, aad: string, value: unknown): string | undefined {
  let plaintext: Buffer;
  try {
    const encoded = JSON.stringify(needsEncode(value) ? encodeValue(value) : value);
    if (encoded === undefined) return undefined;
    plaintext = Buffer.from(encoded, 'utf8');
  } catch {
    return undefined;
  }
  if (plaintext.byteLength > MAX_PAYLOAD_BYTES) return undefined;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyMaterial, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const updated = cipher.update(plaintext);
  const final = cipher.final();
  const encrypted = final.byteLength ? Buffer.concat([updated, final]) : updated;
  const tag = cipher.getAuthTag();
  return `${SEAL_PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function openPayload<T>(keyMaterial: Buffer, aad: string, raw: string): T | undefined {
  if (!raw.startsWith(SEAL_PREFIX) || raw.length > MAX_PAYLOAD_BYTES * 2) return undefined;
  const body = raw.slice(SEAL_PREFIX.length);
  const dot1 = body.indexOf('.');
  if (dot1 <= 0) return undefined;
  const dot2 = body.indexOf('.', dot1 + 1);
  if (dot2 <= dot1 + 1 || body.indexOf('.', dot2 + 1) >= 0) return undefined;
  try {
    const iv = Buffer.from(body.slice(0, dot1), 'base64url');
    const tag = Buffer.from(body.slice(dot1 + 1, dot2), 'base64url');
    const ciphertext = Buffer.from(body.slice(dot2 + 1), 'base64url');
    if (iv.byteLength !== 12 || tag.byteLength !== 16) return undefined;
    const decipher = createDecipheriv('aes-256-gcm', keyMaterial, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    const updated = decipher.update(ciphertext);
    const final = decipher.final();
    const decrypted = final.byteLength ? Buffer.concat([updated, final]) : updated;
    const jsonText = decrypted.toString('utf8');
    return (jsonText.includes(TYPE_TAG) ? JSON.parse(jsonText, decodeReviver) : JSON.parse(jsonText)) as T;
  } catch {
    return undefined;
  }
}

/** Create a standalone pluggable shared L2 + Pub/Sub handle over `config.store`. */
export function createSharedCache(config: SharedCacheConfig): SharedCacheHandle {
  const prefix = `mistri:l2:${config.namespace}:`;
  const scoped = scopedCache(config.store, prefix);
  const keyMaterial = resolveSecret(config);
  const origin = config.origin ?? randomUUID();

  const aadOf = (purpose: string, key: string) => `${config.namespace}|${purpose}|${key}`;

  const openSealed = <T>(purpose: string, key: string, raw: string | undefined): T | undefined => {
    if (!keyMaterial || typeof raw !== 'string') return undefined;
    return openPayload<T>(keyMaterial, aadOf(purpose, key), raw);
  };

  const mgetRaw = async (keys: readonly string[]): Promise<Array<string | undefined>> => {
    if (!keys.length) return [];
    try {
      if (scoped.mget) return await scoped.mget(keys);
      return await Promise.all(keys.map((key) => scoped.get(key)));
    } catch {
      return keys.map(() => undefined);
    }
  };

  return Object.freeze({
    kind: scoped.kind,
    namespace: config.namespace,
    origin,
    canSeal: keyMaterial !== undefined,
    hashKey(value: string): string {
      return createHash('sha256').update(value).digest('base64url').slice(0, 32);
    },
    async setSealed(purpose: string, key: string, value: unknown, ttlMs: number): Promise<void> {
      if (!keyMaterial) return;
      const ttl = clampTtl(ttlMs);
      if (ttl === undefined) return;
      const sealed = sealPayload(keyMaterial, aadOf(purpose, key), value);
      if (sealed === undefined) return;
      try {
        await scoped.set(key, sealed, ttl);
      } catch {
        /* cache writes are best-effort */
      }
    },
    async getSealed<T>(purpose: string, key: string): Promise<T | undefined> {
      if (!keyMaterial) return undefined;
      try {
        return openSealed<T>(purpose, key, await scoped.get(key));
      } catch {
        return undefined;
      }
    },
    openSealed,
    mgetRaw,
    async setMarker(key: string, value: string, ttlMs: number): Promise<void> {
      const ttl = clampTtl(ttlMs);
      if (ttl === undefined) return;
      try {
        await scoped.set(key, value, ttl);
      } catch {
        /* best-effort */
      }
    },
    async deleteKey(key: string): Promise<void> {
      try {
        await scoped.delete(key);
      } catch {
        /* best-effort */
      }
    },
    async publish(topic: string, payload: unknown): Promise<void> {
      if (!scoped.publish) return;
      try {
        await scoped.publish(`inv:${topic}`, JSON.stringify({ o: origin, p: payload }));
      } catch {
        /* best-effort */
      }
    },
    subscribe(topic: string, listener: (payload: unknown) => void, onReconnect?: () => void): () => void {
      if (!scoped.subscribe) return () => {};
      return scoped.subscribe(
        `inv:${topic}`,
        (raw) => {
          if (raw.length > MAX_PAYLOAD_BYTES) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== 'object') return;
          const envelope = parsed as { o?: unknown; p?: unknown };
          if (envelope.o === origin) return;
          try {
            listener(envelope.p);
          } catch {
            /* isolate subscriber failures */
          }
        },
        onReconnect
          ? {
              onReconnect: () => {
                metrics.cacheOps.record(1, { layer: 'shared_pubsub', result: 'reconnect' });
                onReconnect();
              },
            }
          : undefined,
      );
    },
  });
}

interface RegisteredSubscription {
  readonly topic: string;
  readonly listener: (payload: unknown) => void;
  readonly onReconnect?: () => void;
  unbind?: () => void;
}

function createWakePublisher(handle: SharedCacheHandle, topic: string): { trigger: () => void; stop: () => void } {
  let cooling: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let stopped = false;
  const fire = () => {
    if (stopped) return;
    void handle.publish(topic, { v: 1 });
    cooling = setTimeout(() => {
      cooling = undefined;
      if (pending && !stopped) {
        pending = false;
        fire();
      }
    }, WAKE_THROTTLE_MS);
    cooling.unref?.();
  };
  return {
    trigger() {
      if (stopped) return;
      if (!cooling) fire();
      else pending = true;
    },
    stop() {
      stopped = true;
      pending = false;
      if (cooling) {
        clearTimeout(cooling);
        cooling = undefined;
      }
    },
  };
}

let active: SharedCacheHandle | undefined;
let unbindWakePublishers: (() => void) | undefined;
const subscriptions = new Set<RegisteredSubscription>();

function unbindAll(): void {
  registerCatalogSnapshotCache(undefined);
  unbindWakePublishers?.();
  unbindWakePublishers = undefined;
  for (const sub of subscriptions) {
    sub.unbind?.();
    sub.unbind = undefined;
  }
}

function bindOne(sub: RegisteredSubscription): void {
  sub.unbind?.();
  sub.unbind = active ? active.subscribe(sub.topic, sub.listener, sub.onReconnect) : undefined;
}

/** Configure (or clear) the process-wide shared L2 + Pub/Sub cache hub. */
export function configureSharedCache(config: SharedCacheConfig | undefined): SharedCacheHandle | undefined {
  unbindAll();
  active = config ? createSharedCache(config) : undefined;
  if (active) {
    const handle = active;
    if (handle.canSeal) {
      registerCatalogSnapshotCache({
        async get(key) {
          const l2Key = `pgcat:${handle.hashKey(key)}`;
          const found = await handle.getSealed<import('@mistriwork/engine/shared/schema.js').DatabaseSchema>('pg-catalog', l2Key);
          metrics.cacheOps.record(1, { layer: 'pg_catalog_l2', result: found ? 'hit' : 'miss' });
          return found;
        },
        async set(key, schema, ttlMs) {
          const l2Key = `pgcat:${handle.hashKey(key)}`;
          await handle.setSealed('pg-catalog', l2Key, schema, ttlMs);
        },
      });
    }
    const liveWake = createWakePublisher(handle, 'live.wake');
    const jobsWake = createWakePublisher(handle, 'jobs.wake');
    const unsubLive = onLiveChanges(liveWake.trigger);
    const unsubJobs = onCommandEvents(jobsWake.trigger);
    unbindWakePublishers = () => {
      unsubLive();
      unsubJobs();
      liveWake.stop();
      jobsWake.stop();
    };
    for (const sub of subscriptions) bindOne(sub);
  }
  return active;
}

/** The active process-wide shared L2 + Pub/Sub cache handle, or `undefined` when running L1-only. */
export function activeSharedCache(): SharedCacheHandle | undefined {
  return active;
}

/**
 * Subscribe to cross-instance invalidations on the active shared cache. Automatically
 * binds when `configureSharedCache` is called before or after registration, and unbinds
 * cleanly when the returned teardown is invoked or the shared cache is cleared.
 */
export function onSharedInvalidation(topic: string, listener: (payload: unknown) => void, onReconnect?: () => void): () => void {
  const sub: RegisteredSubscription = { topic, listener, ...(onReconnect ? { onReconnect } : {}) };
  subscriptions.add(sub);
  bindOne(sub);
  return () => {
    sub.unbind?.();
    sub.unbind = undefined;
    subscriptions.delete(sub);
  };
}
