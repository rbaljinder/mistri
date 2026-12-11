/**
 * In-memory tab index, idle/capacity eviction, and shared L2 sealed-tab
 * hydration/invalidation extracted from `tenantContexts.ts`.
 */
import type { TenantContextAssertion } from '../../shared/tenantContext.js';
import { captureTenantData } from '@mistriwork/engine/server/evidence.js';
import { activeSharedCache, onSharedInvalidation, type SharedCacheHandle } from '../cache/sharedCache.js';
import type { TenantMembershipEvidence } from './tenantMembership.js';
import type { PlatformMembershipEvidence } from './tenantPlatform.js';
import { token, type Lease, type LeaseWindow, type Tab } from './tenantContextModel.js';

interface SealedTab {
  readonly id: string;
  readonly accountId: string;
  readonly sessionId: string;
  readonly sessionExpiresAt: number;
  readonly expiresAt: number;
  readonly released: boolean;
  readonly sealedAt?: number;
  readonly lease: {
    readonly token: string;
    readonly realm: 'tenant' | 'platform';
    readonly principal: TenantMembershipEvidence | PlatformMembershipEvidence;
    readonly window: LeaseWindow;
    readonly receipt?: { readonly expectedRevision: number; readonly window: LeaseWindow };
  };
}

export function createTenantContextTabStore(deps: {
  readonly deploymentScope: string | undefined;
  readonly explicitSharedCache: SharedCacheHandle | undefined;
  readonly now: () => number;
  readonly clock: () => number;
  readonly isRetired: () => boolean;
  readonly maximum: number;
  readonly accountMaximum: number;
}) {
  const { deploymentScope, explicitSharedCache, now, clock, isRetired, maximum, accountMaximum } = deps;
  const l2 = (): SharedCacheHandle | undefined => explicitSharedCache ?? activeSharedCache();

  const tabs = new Map<string, Tab>(),
    accountTabs = new Map<string, Set<Tab>>(),
    sessionHashTabs = new Map<string, Set<Tab>>(),
    tabSessionHashes = new WeakMap<Tab, string>(),
    unindexedTabs = new Set<Tab>(),
    releasedTabs = new Set<Tab>();

  const indexTabSession = (tab: Tab, cache: SharedCacheHandle | undefined) => {
    if (!cache) {
      unindexedTabs.add(tab);
      return;
    }
    const hash = cache.hashKey(tab.sessionId);
    tabSessionHashes.set(tab, hash);
    let byHash = sessionHashTabs.get(hash);
    if (!byHash) sessionHashTabs.set(hash, (byHash = new Set()));
    byHash.add(tab);
  };

  const addTab = (tab: Tab) => {
    tabs.set(tab.id, tab);
    let owned = accountTabs.get(tab.accountId);
    if (!owned) accountTabs.set(tab.accountId, (owned = new Set()));
    owned.add(tab);
    indexTabSession(tab, l2());
  };

  const removeTab = (tab: Tab) => {
    tabs.delete(tab.id);
    releasedTabs.delete(tab);
    unindexedTabs.delete(tab);
    const hash = tabSessionHashes.get(tab);
    if (hash !== undefined) {
      const byHash = sessionHashTabs.get(hash);
      if (byHash) {
        byHash.delete(tab);
        if (!byHash.size) sessionHashTabs.delete(hash);
      }
      tabSessionHashes.delete(tab);
    }
    const owned = accountTabs.get(tab.accountId);
    if (owned) {
      owned.delete(tab);
      if (!owned.size) accountTabs.delete(tab.accountId);
    }
  };

  const markReleased = (tab: Tab, released: boolean) => {
    tab.released = released;
    if (released) releasedTabs.add(tab);
    else releasedTabs.delete(tab);
  };

  /** A context nothing is using: no request in flight on its lease, no switch
   * under way. A support lease is its owner's to end, never evicted. */
  const evictable = (tab: Tab) => !tab.switching && !tab.lease?.pending.size && tab.lease?.realm !== 'support';

  const oldestIdle = (accountId: string): Tab | undefined => {
    let oldest: Tab | undefined;
    // The account set keeps insertion order: the first idle one is the oldest.
    const owned = accountTabs.get(accountId);
    if (!owned) return undefined;
    for (const tab of owned) {
      if (!evictable(tab)) continue;
      if (tab.released) return tab;
      oldest ??= tab;
    }
    return oldest;
  };

  const pruneAccount = (accountId: string, instant: number) => {
    const owned = accountTabs.get(accountId);
    if (!owned) return;
    for (const tab of owned) {
      if (instant < Math.min(tab.expiresAt, tab.sessionExpiresAt) || tab.switching) continue;
      if (tab.lease) tab.lease.active = false;
      if (!tab.lease?.pending.size) removeTab(tab);
    }
  };

  const prune = () => {
    const instant = clock();
    for (const tab of tabs.values()) {
      if (instant < Math.min(tab.expiresAt, tab.sessionExpiresAt) || tab.switching) continue;
      if (tab.lease) tab.lease.active = false;
      if (!tab.lease?.pending.size) removeTab(tab);
    }
  };

  const hydrating = new Map<string, Promise<Tab | undefined>>();
  let l2FloorAt = 0;
  const evictedTabAt = new Map<string, number>();
  const evictedSessionAt = new Map<string, number>();
  const recordFloor = (map: Map<string, number>, key: string, at: number) => {
    const prev = map.get(key);
    if (prev !== undefined && prev >= at) return;
    map.delete(key);
    if (map.size >= 4096) map.delete(map.keys().next().value!);
    map.set(key, at);
  };
  const scopeHashOf = (cache: SharedCacheHandle) => (deploymentScope ? cache.hashKey(deploymentScope) : undefined);
  const sharedTabKey = (cache: SharedCacheHandle, tabId: string) => {
    const scope = scopeHashOf(cache);
    return scope ? `ctx:${scope}:${tabId}` : undefined;
  };

  const syncSharedTab = (tab: Tab, broadcast = false) => {
    evictedTabAt.delete(tab.id);
    const cache = l2();
    const lease = tab.lease;
    if (!cache || !lease || lease.realm === 'support' || !deploymentScope) return;
    const key = sharedTabKey(cache, tab.id);
    if (!key) return;
    if (cache.canSeal) {
      const sealedAt = now();
      const ttlMs = tab.expiresAt - sealedAt;
      if (ttlMs > 0) {
        const snapshot: SealedTab = {
          id: tab.id,
          accountId: tab.accountId,
          sessionId: tab.sessionId,
          sessionExpiresAt: tab.sessionExpiresAt,
          expiresAt: tab.expiresAt,
          released: tab.released === true,
          sealedAt,
          lease: {
            token: lease.token,
            realm: lease.realm,
            principal: lease.principal as TenantMembershipEvidence | PlatformMembershipEvidence,
            window: lease.window,
            ...(lease.receipt ? { receipt: lease.receipt } : {}),
          },
        };
        void cache.setSealed('context', key, snapshot, ttlMs);
      }
    }
    if (broadcast) {
      const scope = scopeHashOf(cache);
      if (scope) void cache.publish('context.evict', { scope, tabId: tab.id, synced: true });
    }
  };

  const dropSharedTab = (tabId: string) => {
    recordFloor(evictedTabAt, tabId, now());
    const cache = l2();
    if (!cache || !deploymentScope) return;
    const key = sharedTabKey(cache, tabId);
    const scope = scopeHashOf(cache);
    if (key) void cache.deleteKey(key);
    if (scope) void cache.publish('context.evict', { scope, tabId, dropped: true });
  };

  const evictLocalTab = (tab: Tab) => {
    if (tab.lease?.realm === 'support') return;
    if (!tab.switching && !tab.lease?.pending.size) {
      if (tab.lease) tab.lease.active = false;
      removeTab(tab);
    } else if (tab.lease) {
      tab.lease.active = false;
    }
  };

  const handleContextEvict = (payload: unknown) => {
    if (isRetired() || !payload || typeof payload !== 'object') return;
    const cache = l2();
    if (!cache || !deploymentScope) return;
    const msg = payload as { scope?: unknown; tabId?: unknown; dropped?: unknown; synced?: unknown };
    if (msg.scope !== scopeHashOf(cache) || typeof msg.tabId !== 'string') return;
    if (msg.dropped === true) recordFloor(evictedTabAt, msg.tabId, now());
    else if (msg.synced === true) evictedTabAt.delete(msg.tabId);
    const existing = tabs.get(msg.tabId);
    if (existing) evictLocalTab(existing);
  };

  const handleSessionEvict = (payload: unknown) => {
    if (isRetired() || !payload || typeof payload !== 'object') return;
    const cache = l2();
    if (!cache) return;
    const msg = payload as { kind?: unknown; sessionHash?: unknown };
    if (msg.kind !== 'endSession' || typeof msg.sessionHash !== 'string') return;
    recordFloor(evictedSessionAt, msg.sessionHash, now());
    // Backfill any tabs added before L2 cache was initialized.
    if (unindexedTabs.size) {
      for (const tab of unindexedTabs) indexTabSession(tab, cache);
      unindexedTabs.clear();
    }
    const matched = sessionHashTabs.get(msg.sessionHash);
    if (!matched) return;
    for (const tab of [...matched]) evictLocalTab(tab);
  };

  const flushIdleTabs = () => {
    const at = now();
    if (at > l2FloorAt) l2FloorAt = at;
    for (const tab of [...tabs.values()]) {
      if (tab.lease?.realm !== 'support' && !tab.switching && !tab.lease?.pending.size) {
        if (tab.lease) tab.lease.active = false;
        removeTab(tab);
      }
    }
  };

  const unsubContext = explicitSharedCache
    ? explicitSharedCache.subscribe('context.evict', handleContextEvict, flushIdleTabs)
    : onSharedInvalidation('context.evict', handleContextEvict, flushIdleTabs);
  const unsubSession = explicitSharedCache
    ? explicitSharedCache.subscribe('admission.evict', handleSessionEvict, flushIdleTabs)
    : onSharedInvalidation('admission.evict', handleSessionEvict, flushIdleTabs);

  const hydrateTab = async (tabId: string, forceRefresh = false): Promise<Tab | undefined> => {
    const existing = tabs.get(tabId);
    if (existing && !forceRefresh) return existing;
    if (isRetired() || !deploymentScope) return existing;
    const cache = l2();
    if (!cache?.canSeal) return existing;
    const key = sharedTabKey(cache, tabId);
    if (!key) return existing;
    if (!forceRefresh) {
      const inflight = hydrating.get(tabId);
      if (inflight) return inflight;
    }
    const load = (async (): Promise<Tab | undefined> => {
      const [rawEntry] = await cache.mgetRaw([key]);
      if (isRetired() || rawEntry === undefined) return undefined;
      const sealed = cache.openSealed<SealedTab>('context', key, rawEntry);
      if (!sealed || sealed.id !== tabId || !sealed.lease) return undefined;
      if (sealed.lease.realm !== 'tenant' && sealed.lease.realm !== 'platform') return undefined;
      if (
        typeof sealed.accountId !== 'string' ||
        typeof sealed.sessionId !== 'string' ||
        typeof sealed.sessionExpiresAt !== 'number' ||
        typeof sealed.expiresAt !== 'number' ||
        !Number.isSafeInteger(sealed.sessionExpiresAt) ||
        !Number.isSafeInteger(sealed.expiresAt)
      )
        return undefined;
      const w = sealed.lease.window;
      if (
        typeof sealed.lease.token !== 'string' ||
        !w ||
        typeof w.revision !== 'number' ||
        !Number.isSafeInteger(w.revision) ||
        w.revision < 1 ||
        typeof w.expiresAt !== 'number' ||
        !Number.isSafeInteger(w.expiresAt)
      )
        return undefined;
      const sealedAt = typeof sealed.sealedAt === 'number' && Number.isFinite(sealed.sealedAt) ? sealed.sealedAt : 0;
      const sessionHash = cache.hashKey(sealed.sessionId);
      if (
        (l2FloorAt > 0 && sealedAt <= l2FloorAt) ||
        (evictedTabAt.get(tabId) ?? -1) >= sealedAt ||
        (evictedSessionAt.get(sessionHash) ?? -1) >= sealedAt
      )
        return undefined;
      const [revoked] = await cache.mgetRaw([`adm:rev:${sessionHash}`]);
      if (
        isRetired() ||
        revoked !== undefined ||
        (l2FloorAt > 0 && sealedAt <= l2FloorAt) ||
        (evictedTabAt.get(tabId) ?? -1) >= sealedAt ||
        (evictedSessionAt.get(sessionHash) ?? -1) >= sealedAt
      )
        return undefined;
      const instant = now();
      if (instant >= Math.min(sealed.expiresAt, sealed.sessionExpiresAt)) return undefined;
      let principal: TenantMembershipEvidence | PlatformMembershipEvidence;
      try {
        token(sealed.lease.token);
        principal = captureTenantData(sealed.lease.principal) as TenantMembershipEvidence | PlatformMembershipEvidence;
      } catch {
        return undefined;
      }
      const current = tabs.get(tabId);
      if (current) {
        if (!forceRefresh) return current;
        if (current.switching || current.lease?.pending.size) return current;
        if (current.lease) current.lease.active = false;
        removeTab(current);
      }
      const idleEvictable = (candidateTab: Tab) => !candidateTab.switching && !candidateTab.lease?.pending.size;
      const owned = accountTabs.get(sealed.accountId);
      if (owned && owned.size >= accountMaximum) {
        let victim: Tab | undefined;
        for (const candidateTab of owned) {
          if (candidateTab.released && idleEvictable(candidateTab)) {
            victim = candidateTab;
            break;
          }
        }
        if (!victim) {
          for (const candidateTab of owned) {
            if (idleEvictable(candidateTab)) {
              victim = candidateTab;
              break;
            }
          }
        }
        if (!victim) return undefined;
        if (victim.lease) victim.lease.active = false;
        removeTab(victim);
      }
      if (tabs.size >= maximum) {
        prune();
        if (tabs.size >= maximum) {
          let victim: Tab | undefined;
          for (const candidateTab of releasedTabs) {
            if (idleEvictable(candidateTab)) {
              victim = candidateTab;
              break;
            }
          }
          if (!victim) {
            for (const candidateTab of tabs.values()) {
              if (idleEvictable(candidateTab)) {
                victim = candidateTab;
                break;
              }
            }
          }
          if (!victim) return undefined;
          if (victim.lease) victim.lease.active = false;
          removeTab(victim);
        }
      }
      const window: LeaseWindow = Object.freeze({ revision: w.revision, expiresAt: w.expiresAt });
      const receipt = sealed.lease.receipt
        ? Object.freeze({
            expectedRevision: sealed.lease.receipt.expectedRevision,
            window: Object.freeze({
              revision: sealed.lease.receipt.window.revision,
              expiresAt: sealed.lease.receipt.window.expiresAt,
            }),
          })
        : undefined;
      const lease: Lease = {
        token: sealed.lease.token,
        realm: sealed.lease.realm,
        principal,
        window,
        ...(receipt ? { receipt } : {}),
        active: true,
        pending: new Set(),
      };
      const hydrated: Tab = {
        id: sealed.id,
        accountId: sealed.accountId,
        sessionId: sealed.sessionId,
        sessionExpiresAt: sealed.sessionExpiresAt,
        expiresAt: sealed.expiresAt,
        lease,
      };
      addTab(hydrated);
      if (sealed.released) markReleased(hydrated, true);
      return hydrated;
    })();
    if (!forceRefresh) {
      hydrating.set(tabId, load);
      const done = () => {
        if (hydrating.get(tabId) === load) hydrating.delete(tabId);
      };
      load.then(done, done);
    }
    return load;
  };

  const resolveTabForAssertion = async (expected: TenantContextAssertion): Promise<Tab | undefined> => {
    const local = tabs.get(expected.tabId);
    if (!local) return hydrateTab(expected.tabId);
    const lease = local.lease;
    if (
      lease &&
      lease.realm !== 'support' &&
      !local.switching &&
      !lease.pending.size &&
      (lease.token !== expected.expectedContext || expected.expectedRevision > lease.window.revision)
    ) {
      return (await hydrateTab(expected.tabId, true)) ?? local;
    }
    return local;
  };

  const unsubscribe = () => {
    unsubContext();
    unsubSession();
  };

  const clearAll = () => {
    tabs.clear();
    accountTabs.clear();
    sessionHashTabs.clear();
    unindexedTabs.clear();
    releasedTabs.clear();
  };

  return {
    tabs,
    accountTabs,
    releasedTabs,
    l2,
    addTab,
    removeTab,
    markReleased,
    evictable,
    oldestIdle,
    pruneAccount,
    prune,
    syncSharedTab,
    dropSharedTab,
    hydrateTab,
    resolveTabForAssertion,
    unsubscribe,
    clearAll,
  };
}
