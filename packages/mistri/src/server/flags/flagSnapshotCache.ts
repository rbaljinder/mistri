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

/** Create a per-deployment L1 + L2 flag snapshot cache bound to the active shared cache hub. */
export function createFlagSnapshotCache(options?: { readonly cache?: () => SharedCacheHandle | undefined }): FlagSnapshotCache {
  const resolveCache = options?.cache ?? activeSharedCache;
  const l1 = new Map<string, L1Entry>();

  const evictL1 = (appId: string, environment: string, tenantId: string | null) => {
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
      l1.clear();
      return;
    }
    const msg = payload as Record<string, unknown>;
    if (typeof msg.appId === 'string' && typeof msg.environment === 'string') {
      evictL1(msg.appId, msg.environment, typeof msg.tenantId === 'string' ? msg.tenantId : null);
      return;
    }
    l1.clear();
  };

  const unsub = options?.cache
    ? options.cache()?.subscribe(INVALIDATION_TOPIC, onMessage, () => l1.clear())
    : onSharedInvalidation(INVALIDATION_TOPIC, onMessage, () => l1.clear());

  const putL1 = (key: string, pair: FlagScopePair, now: number) => {
    if (l1.has(key)) l1.delete(key);
    while (l1.size >= MAX_L1_ENTRIES) {
      const oldest = l1.keys().next().value;
      if (oldest === undefined) break;
      l1.delete(oldest);
    }
    l1.set(key, { pair, expiresAt: now + L1_TTL_MS });
  };

  return {
    async read(scope: FlagScope, load: () => Promise<FlagScopePair>): Promise<FlagScopePair> {
      const shared = resolveCache();
      if (!shared) return load();
      const key = l1Key(scope);
      const now = Date.now();
      const cached = l1.get(key);
      if (cached && cached.expiresAt > now) {
        metrics.cacheOps.record(1, { layer: 'flags_l1', result: 'hit' });
        return cached.pair;
      }
      if (cached) l1.delete(key);
      metrics.cacheOps.record(1, { layer: 'flags_l1', result: 'miss' });

      const gKey = l2Key(shared, scope.appId, scope.environment, null);
      const tKey = scope.tenantId !== null ? l2Key(shared, scope.appId, scope.environment, scope.tenantId) : undefined;
      if (shared.canSeal) {
        const raw = await shared.mgetRaw(tKey ? [gKey, tKey] : [gKey]);
        const gSnap = shared.openSealed<FlagOverrideSnapshot>('flags', gKey, raw[0]);
        const tSnap = tKey ? shared.openSealed<FlagOverrideSnapshot>('flags', tKey, raw[1]) : null;
        if (isSnapshot(gSnap) && (tKey === undefined || isSnapshot(tSnap))) {
          metrics.cacheOps.record(1, { layer: 'flags_l2', result: 'hit' });
          const pair = Object.freeze({ global: gSnap, tenant: tSnap ?? null });
          putL1(key, pair, Date.now());
          return pair;
        }
        metrics.cacheOps.record(1, { layer: 'flags_l2', result: 'miss' });
      }

      const fresh = await load();
      putL1(key, fresh, Date.now());
      if (shared.canSeal) {
        void shared.setSealed('flags', gKey, fresh.global, L2_TTL_MS);
        if (tKey && fresh.tenant) void shared.setSealed('flags', tKey, fresh.tenant, L2_TTL_MS);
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
