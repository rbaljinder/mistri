/**
 * Multi-pod L1 + L2 feature-flag snapshot cache with Valkey Pub/Sub invalidation.
 *
 * Activates only when a shared cache (`activeSharedCache()`) is configured (or an
 * explicit handle is supplied in tests), so single-process / unit-test stores keep
 * direct store reads untouched. In multi-pod deployments:
 *
 * - L1 (in-process Map, bounded, 30s TTL) serves flag evaluations at 0ms with zero DB RTTs.
 * - L2 (AES-256-GCM sealed in Valkey, 60s TTL) stores global and tenant scopes separately
 *   and fetches both in a single `MGET` round trip, so global flag flips invalidate every
 *   tenant cleanly with one `DEL` + one `flags.changed` Pub/Sub broadcast.
 * - `onReconnect` flushes L1 so missed invalidations during a transport drop never leave
 *   stale flag snapshots in memory.
 */
import { metrics } from '@mistriwork/engine/adapters/telemetry/metrics.js';
import type { FlagOverrideSnapshot, FlagScope } from '../../shared/appFlags.js';
import { activeSharedCache, onSharedInvalidation, type SharedCacheHandle } from '../cache/sharedCache.js';

const L1_TTL_MS = 30_000;
const L2_TTL_MS = 60_000;
const MAX_L1_ENTRIES = 512;
const INVALIDATION_TOPIC = 'flags.changed';

interface FlagScopePair {
  readonly global: FlagOverrideSnapshot;
  readonly tenant: FlagOverrideSnapshot | null;
}

interface L1Entry {
  readonly pair: FlagScopePair;
  readonly expiresAt: number;
}

interface FlagSnapshotCache {
  /** Read `(global, tenant)` flag snapshots through L1 + L2 when a shared cache is active. */
  read(scope: FlagScope, load: () => Promise<FlagScopePair>): Promise<FlagScopePair>;
  /** Evict cached entries for `scope` across L1, L2, and all peer pods via Pub/Sub. */
  invalidate(scope: FlagScope): void;
  /** Unsubscribe from Pub/Sub and clear in-process entries on deployment shutdown. */
  close(): void;
}

function l1Key(scope: FlagScope): string {
  return `${scope.appId}\u0000${scope.environment}\u0000${scope.tenantId ?? ''}`;
}

function l2Key(shared: SharedCacheHandle, appId: string, environment: string, tenantId: string | null): string {
  return `flags:${shared.hashKey(`${appId}\u0000${environment}\u0000${tenantId ?? '__global__'}`)}`;
}

function isSnapshot(value: unknown): value is FlagOverrideSnapshot {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value) && typeof (value as Record<string, unknown>).appId === 'string',
  );
}

interface SealedFlagSnapshot {
  readonly snap: FlagOverrideSnapshot;
  readonly at: number;
}

function unwrapSealedSnapshot(value: unknown): { readonly snap: FlagOverrideSnapshot; readonly at: number } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (isSnapshot(obj.snap) && typeof obj.at === 'number' && Number.isFinite(obj.at)) {
    return { snap: obj.snap, at: obj.at };
  }
  if (isSnapshot(value)) return { snap: value, at: 0 };
  return undefined;
}

/** Create a per-deployment L1 + L2 flag snapshot cache bound to the active shared cache hub. */
export function createFlagSnapshotCache(options?: {
  readonly cache?: () => SharedCacheHandle | undefined;
  /** Optional in-process L1 TTL in ms when no shared cache (Valkey) is configured. */
  readonly localL1TtlMs?: number;
}): FlagSnapshotCache {
  const resolveCache = options?.cache ?? activeSharedCache;
  const localTtlMs = options?.localL1TtlMs && options.localL1TtlMs > 0 ? options.localL1TtlMs : 0;
  const l1 = new Map<string, L1Entry>();
  let l2FloorAt = 0;
  const evictedScopeAt = new Map<string, number>();

  const recordScopeEviction = (appId: string, environment: string, tenantId: string | null, at: number) => {
    const scopeKey = `${appId}\u0000${environment}\u0000${tenantId ?? ''}`;
    const prev = evictedScopeAt.get(scopeKey);
    if (prev !== undefined && prev >= at) return;
    evictedScopeAt.delete(scopeKey);
    if (evictedScopeAt.size >= MAX_L1_ENTRIES * 2) evictedScopeAt.delete(evictedScopeAt.keys().next().value!);
    evictedScopeAt.set(scopeKey, at);
  };

  const bumpFloor = () => {
    const at = Date.now();
    if (at > l2FloorAt) l2FloorAt = at;
    l1.clear();
  };

  const evictL1 = (appId: string, environment: string, tenantId: string | null) => {
    recordScopeEviction(appId, environment, tenantId, Date.now());
    if (tenantId === null) {
      const prefix = `${appId}\u0000${environment}\u0000`;
      for (const key of l1.keys()) {
        if (key.startsWith(prefix)) l1.delete(key);
      }
      return;
    }
    l1.delete(`${appId}\u0000${environment}\u0000${tenantId}`);
  };

  const onMessage = (payload: unknown) => {
    if (!payload || typeof payload !== 'object') {
      bumpFloor();
      return;
    }
    const msg = payload as Record<string, unknown>;
    if (typeof msg.appId === 'string' && typeof msg.environment === 'string') {
      evictL1(msg.appId, msg.environment, typeof msg.tenantId === 'string' ? msg.tenantId : null);
      return;
    }
    bumpFloor();
  };

  const unsub = options?.cache
    ? options.cache()?.subscribe(INVALIDATION_TOPIC, onMessage, bumpFloor)
    : onSharedInvalidation(INVALIDATION_TOPIC, onMessage, bumpFloor);

  const putL1 = (key: string, pair: FlagScopePair, now: number, ttlMs: number = L1_TTL_MS) => {
    if (l1.has(key)) l1.delete(key);
    while (l1.size >= MAX_L1_ENTRIES) {
      const oldest = l1.keys().next().value;
      if (oldest === undefined) break;
      l1.delete(oldest);
    }
    l1.set(key, { pair, expiresAt: now + ttlMs });
  };

  const l2Fresh = (appId: string, environment: string, tenantId: string | null, at: number): boolean => {
    if (l2FloorAt > 0 && at <= l2FloorAt) return false;
    const globalFloor = evictedScopeAt.get(`${appId}\u0000${environment}\u0000`);
    if (globalFloor !== undefined && at <= globalFloor) return false;
    if (tenantId !== null) {
      const tenantFloor = evictedScopeAt.get(`${appId}\u0000${environment}\u0000${tenantId}`);
      if (tenantFloor !== undefined && at <= tenantFloor) return false;
    }
    return true;
  };

  return {
    async read(scope: FlagScope, load: () => Promise<FlagScopePair>): Promise<FlagScopePair> {
      const shared = resolveCache();
      if (!shared && localTtlMs <= 0) return load();
      const key = l1Key(scope);
      const now = Date.now();
      const cached = l1.get(key);
      if (cached && cached.expiresAt > now) {
        metrics.cacheOps.record(1, { layer: 'flags_l1', result: 'hit' });
        return cached.pair;
      }
      if (cached) l1.delete(key);
      metrics.cacheOps.record(1, { layer: 'flags_l1', result: 'miss' });

      if (!shared) {
        const fresh = await load();
        putL1(key, fresh, Date.now(), localTtlMs);
        return fresh;
      }

      const gKey = l2Key(shared, scope.appId, scope.environment, null);
      const tKey = scope.tenantId !== null ? l2Key(shared, scope.appId, scope.environment, scope.tenantId) : undefined;
      if (shared.canSeal) {
        const raw = await shared.mgetRaw(tKey ? [gKey, tKey] : [gKey]);
        const gOpened = unwrapSealedSnapshot(shared.openSealed<SealedFlagSnapshot | FlagOverrideSnapshot>('flags', gKey, raw[0]));
        const tOpened = tKey
          ? unwrapSealedSnapshot(shared.openSealed<SealedFlagSnapshot | FlagOverrideSnapshot>('flags', tKey, raw[1]))
          : undefined;
        if (
          gOpened &&
          l2Fresh(scope.appId, scope.environment, null, gOpened.at) &&
          (tKey === undefined || (tOpened !== undefined && l2Fresh(scope.appId, scope.environment, scope.tenantId, tOpened.at)))
        ) {
          metrics.cacheOps.record(1, { layer: 'flags_l2', result: 'hit' });
          const pair = Object.freeze({ global: gOpened.snap, tenant: tOpened ? tOpened.snap : null });
          putL1(key, pair, Date.now());
          return pair;
        }
        metrics.cacheOps.record(1, { layer: 'flags_l2', result: 'miss' });
      }

      const fresh = await load();
      const sealedAt = Date.now();
      putL1(key, fresh, sealedAt);
      if (shared.canSeal) {
        void shared.setSealed('flags', gKey, { snap: fresh.global, at: sealedAt } satisfies SealedFlagSnapshot, L2_TTL_MS);
        if (tKey && fresh.tenant)
          void shared.setSealed('flags', tKey, { snap: fresh.tenant, at: sealedAt } satisfies SealedFlagSnapshot, L2_TTL_MS);
      }
      return fresh;
    },

    invalidate(scope: FlagScope): void {
      evictL1(scope.appId, scope.environment, scope.tenantId);
      const shared = resolveCache();
      if (!shared) return;
      void shared.deleteKey(l2Key(shared, scope.appId, scope.environment, scope.tenantId));
      void shared.publish(INVALIDATION_TOPIC, {
        appId: scope.appId,
        environment: scope.environment,
        tenantId: scope.tenantId,
      });
    },

    close(): void {
      unsub?.();
      l1.clear();
    },
  };
}
