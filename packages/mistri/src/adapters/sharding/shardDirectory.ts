/**
 * Control-plane shard routing directory contract, in-memory reference
 * implementation, and TTL + pub/sub invalidation cache.
 *
 * The directory holds ONLY routing metadata and discovery indexes — never
 * authoritative per-tenant business data or membership fences. Each shard keeps
 * its own authoritative `tenant_tenant` and `tenant_membership` rows so reads
 * and writes retain single-transaction fencing. If a cached route goes stale
 * during a live tenant move, the old shard fails closed with `TenantMovedError`,
 * prompting one directory refresh.
 */
import {
  createShardRouter,
  DEFAULT_SHARD_BUCKETS,
  isShardId,
  type ShardBucketRange,
  type ShardRouter,
  type ShardStatus,
  type ShardStrategy,
} from '@mistriwork/engine/shared/sharding.js';

export const SHARD_DIRECTORY_STORE_ID = 'shard-directory';
export const SHARD_DIRECTORY_VERSION = 1;
export const SHARD_TOPOLOGY_CHANNEL = 'mistri_shard_topology';

export const SHARD_DIRECTORY_TABLES = Object.freeze({
  node: '__mistri_shard_node',
  route: '__mistri_shard_route',
});

export interface ShardDirectoryBinding {
  readonly appId: string;
  readonly sourceId: string;
  readonly storeId: string;
  readonly strategy?: ShardStrategy;
  readonly buckets?: number;
}

export interface DirectoryShardNode {
  readonly shardId: string;
  readonly label: string;
  readonly status: ShardStatus;
  readonly buckets?: readonly ShardBucketRange[];
  readonly weight: number;
  readonly updatedAt: number;
}

export type DirectoryTenantStatus = 'active' | 'suspended' | 'migrating' | 'closed';

export interface DirectoryTenantPlacement {
  readonly tenantId: string;
  readonly shardId: string;
  readonly status: DirectoryTenantStatus;
  readonly displayName: string | null;
  readonly version: number;
  readonly updatedAt: number;
}

export interface DirectoryAccountTenant {
  readonly accountId: string;
  readonly tenantId: string;
  readonly shardId: string;
  readonly status: 'active' | 'revoked';
}

export interface DirectoryHostEntry {
  readonly host: string;
  readonly tenantId: string;
  readonly shardId: string;
  readonly app: string;
  readonly kind: 'subdomain' | 'custom';
  readonly status: 'active' | 'pending' | 'failed';
  readonly primary: boolean;
}

export interface DirectoryLookupEntry {
  readonly resource: string;
  readonly lookupKey: string;
  readonly shardId: string;
  readonly vbucket: number;
  readonly tenantId?: string;
}

/**
 * Thrown by a shard cell when a request arrives for a tenant that has moved or
 * is marked `migrating` on that shard. Signals `CachedShardDirectory` to
 * invalidate the cached route and re-read from the control plane once.
 */
export class TenantMovedError extends Error {
  readonly code = 'tenant_moved';
  constructor(
    readonly tenantId: string,
    readonly fromShardId: string,
    message = `Tenant "${tenantId}" is no longer served by shard "${fromShardId}".`,
  ) {
    super(message);
    this.name = 'TenantMovedError';
  }
}

export type TopologyChangeEvent =
  | Readonly<{ readonly kind: 'all' }>
  | Readonly<{ readonly kind: 'lookup'; readonly resource: string; readonly lookupKey: string }>;

export interface ShardDirectory {
  listShards(): Promise<readonly DirectoryShardNode[]>;
  registerShard(node: Omit<DirectoryShardNode, 'updatedAt'>): Promise<DirectoryShardNode>;
  updateShardStatus(shardId: string, status: ShardStatus): Promise<boolean>;
  /** Choose an active shard for placing a newly created tenant (weighted least-loaded). */
  pickShardForNewTenant(): Promise<string>;

  getTenant(tenantId: string): Promise<DirectoryTenantPlacement | undefined>;
  listTenants?(): Promise<readonly DirectoryTenantPlacement[]>;
  shardForTenant(tenantId: string): Promise<string | undefined>;
  placeTenant(input: {
    readonly tenantId: string;
    readonly shardId: string;
    readonly status?: DirectoryTenantStatus;
    readonly displayName?: string | null;
  }): Promise<DirectoryTenantPlacement>;
  setTenantStatus(tenantId: string, status: DirectoryTenantStatus, expectedVersion?: number): Promise<DirectoryTenantPlacement | undefined>;
  /** Atomically flip `tenantId` to `targetShardId` and update its account-index, host, and tenant-tagged lookup rows. */
  moveTenantPlacement(
    tenantId: string,
    targetShardId: string,
    status?: DirectoryTenantStatus,
    expectedVersion?: number,
  ): Promise<DirectoryTenantPlacement>;

  indexAccountTenant(entry: DirectoryAccountTenant): Promise<void>;
  removeAccountTenant(accountId: string, tenantId: string): Promise<void>;
  tenantsForAccount(accountId: string): Promise<readonly DirectoryAccountTenant[]>;

  upsertHost(entry: DirectoryHostEntry): Promise<void>;
  removeHost(host: string): Promise<boolean>;
  getHost(host: string): Promise<DirectoryHostEntry | undefined>;
  listHosts(): Promise<readonly DirectoryHostEntry[]>;

  /** Opt-in non-tenant lookup vindex for natural keys and legacy PKs. */
  putLookup(entry: DirectoryLookupEntry): Promise<void>;
  getLookup(resource: string, lookupKey: string): Promise<DirectoryLookupEntry | undefined>;
  getLookups?(resource: string, lookupKeys: readonly string[]): Promise<ReadonlyMap<string, DirectoryLookupEntry>>;
  removeLookup(resource: string, lookupKey: string): Promise<boolean>;

  /** Build an immutable ShardRouter snapshot from the currently registered shards. */
  router(): Promise<ShardRouter>;
  /** Subscribe to topology / placement change notifications; returns unsubscribe. */
  onTopologyChange(listener: (event?: TopologyChangeEvent) => void): () => void;
  close(): Promise<void>;
}

/**
 * In-memory `ShardDirectory` implementing the full control-plane routing
 * contract. Used by tests and local single-process sharded simulations.
 */
export class MemoryShardDirectory implements ShardDirectory {
  private readonly shards = new Map<string, DirectoryShardNode>();
  private readonly tenants = new Map<string, DirectoryTenantPlacement>();
  private readonly accountTenants = new Map<string, DirectoryAccountTenant>();
  private readonly hosts = new Map<string, DirectoryHostEntry>();
  private readonly lookups = new Map<string, DirectoryLookupEntry>();
  private readonly listeners = new Set<(event?: TopologyChangeEvent) => void>();
  private readonly strategy: ShardStrategy;
  private readonly buckets: number;

  constructor(
    options: {
      readonly strategy?: ShardStrategy;
      readonly buckets?: number;
      readonly now?: () => number;
    } = {},
  ) {
    this.strategy = options.strategy ?? 'directory';
    this.buckets = options.buckets ?? DEFAULT_SHARD_BUCKETS;
    this.now = options.now ?? Date.now;
  }

  private readonly now: () => number;

  private notify(event?: TopologyChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* Listener errors must never break directory writes. */
      }
    }
  }

  async listShards(): Promise<readonly DirectoryShardNode[]> {
    return Object.freeze([...this.shards.values()]);
  }

  async registerShard(node: Omit<DirectoryShardNode, 'updatedAt'>): Promise<DirectoryShardNode> {
    if (!isShardId(node.shardId)) throw new RangeError(`Invalid shard id "${node.shardId}".`);
    if (!Number.isFinite(node.weight) || node.weight < 0) throw new RangeError(`Shard weight must be non-negative.`);
    const stored: DirectoryShardNode = Object.freeze({ ...node, updatedAt: this.now() });
    this.shards.set(node.shardId, stored);
    this.notify();
    return stored;
  }

  async updateShardStatus(shardId: string, status: ShardStatus): Promise<boolean> {
    const existing = this.shards.get(shardId);
    if (!existing) return false;
    this.shards.set(shardId, Object.freeze({ ...existing, status, updatedAt: this.now() }));
    this.notify();
    return true;
  }

  async pickShardForNewTenant(): Promise<string> {
    const active = [...this.shards.values()].filter((node) => node.status === 'active' && node.weight > 0);
    if (!active.length) throw new Error('No active shard with positive placement weight is available for new tenants.');
    const counts = new Map<string, number>();
    for (const shard of active) counts.set(shard.shardId, 0);
    for (const tenant of this.tenants.values()) {
      if (tenant.status !== 'closed' && counts.has(tenant.shardId)) {
        counts.set(tenant.shardId, counts.get(tenant.shardId)! + 1);
      }
    }
    active.sort((a, b) => counts.get(a.shardId)! / a.weight - counts.get(b.shardId)! / b.weight || a.shardId.localeCompare(b.shardId));
    return active[0]!.shardId;
  }

  async getTenant(tenantId: string): Promise<DirectoryTenantPlacement | undefined> {
    return this.tenants.get(tenantId);
  }

  async listTenants(): Promise<readonly DirectoryTenantPlacement[]> {
    return Object.freeze([...this.tenants.values()].sort((a, b) => (a.tenantId < b.tenantId ? -1 : a.tenantId > b.tenantId ? 1 : 0)));
  }

  async shardForTenant(tenantId: string): Promise<string | undefined> {
    return this.tenants.get(tenantId)?.shardId;
  }

  async placeTenant(input: {
    readonly tenantId: string;
    readonly shardId: string;
    readonly status?: DirectoryTenantStatus;
    readonly displayName?: string | null;
  }): Promise<DirectoryTenantPlacement> {
    if (!this.shards.has(input.shardId)) throw new Error(`Unknown shard "${input.shardId}".`);
    const existing = this.tenants.get(input.tenantId);
    if (existing && existing.shardId !== input.shardId) {
      throw new Error(`Tenant "${input.tenantId}" is already placed on shard "${existing.shardId}".`);
    }
    const placement: DirectoryTenantPlacement = Object.freeze({
      tenantId: input.tenantId,
      shardId: input.shardId,
      status: input.status ?? existing?.status ?? 'active',
      displayName: input.displayName !== undefined ? input.displayName : (existing?.displayName ?? null),
      version: (existing?.version ?? 0) + 1,
      updatedAt: this.now(),
    });
    this.tenants.set(input.tenantId, placement);
    this.notify();
    return placement;
  }

  async setTenantStatus(
    tenantId: string,
    status: DirectoryTenantStatus,
    expectedVersion?: number,
  ): Promise<DirectoryTenantPlacement | undefined> {
    const existing = this.tenants.get(tenantId);
    if (!existing) return undefined;
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      const err = new Error(
        `Shard placement version conflict for tenant "${tenantId}": expected v${expectedVersion}, found v${existing.version}.`,
      ) as Error & { code: string };
      err.code = 'version_conflict';
      throw err;
    }
    const next: DirectoryTenantPlacement = Object.freeze({
      ...existing,
      status,
      version: existing.version + 1,
      updatedAt: this.now(),
    });
    this.tenants.set(tenantId, next);
    this.notify();
    return next;
  }

  async moveTenantPlacement(
    tenantId: string,
    targetShardId: string,
    status: DirectoryTenantStatus = 'active',
    expectedVersion?: number,
  ): Promise<DirectoryTenantPlacement> {
    if (!this.shards.has(targetShardId)) throw new Error(`Unknown target shard "${targetShardId}".`);
    const existing = this.tenants.get(tenantId);
    if (!existing) throw new Error(`Unknown tenant "${tenantId}".`);
    if (expectedVersion !== undefined && existing.version !== expectedVersion) {
      const err = new Error(
        `Shard placement version conflict for tenant "${tenantId}": expected v${expectedVersion}, found v${existing.version}.`,
      ) as Error & { code: string };
      err.code = 'version_conflict';
      throw err;
    }
    const next: DirectoryTenantPlacement = Object.freeze({
      ...existing,
      shardId: targetShardId,
      status,
      version: existing.version + 1,
      updatedAt: this.now(),
    });
    this.tenants.set(tenantId, next);
    for (const [key, entry] of this.accountTenants) {
      if (entry.tenantId === tenantId) {
        this.accountTenants.set(key, Object.freeze({ ...entry, shardId: targetShardId }));
      }
    }
    for (const [host, entry] of this.hosts) {
      if (entry.tenantId === tenantId) {
        this.hosts.set(host, Object.freeze({ ...entry, shardId: targetShardId }));
      }
    }
    for (const [key, entry] of this.lookups) {
      if (entry.tenantId === tenantId) {
        this.lookups.set(key, Object.freeze({ ...entry, shardId: targetShardId }));
      }
    }
    this.notify();
    return next;
  }

  async indexAccountTenant(entry: DirectoryAccountTenant): Promise<void> {
    this.accountTenants.set(`${entry.accountId}\0${entry.tenantId}`, Object.freeze({ ...entry }));
  }

  async removeAccountTenant(accountId: string, tenantId: string): Promise<void> {
    this.accountTenants.delete(`${accountId}\0${tenantId}`);
  }

  async tenantsForAccount(accountId: string): Promise<readonly DirectoryAccountTenant[]> {
    const out: DirectoryAccountTenant[] = [];
    for (const entry of this.accountTenants.values()) {
      if (entry.accountId === accountId && entry.status === 'active') out.push(entry);
    }
    return Object.freeze(out);
  }

  async upsertHost(entry: DirectoryHostEntry): Promise<void> {
    if (!this.shards.has(entry.shardId)) throw new Error(`Unknown shard "${entry.shardId}".`);
    this.hosts.set(entry.host.toLowerCase(), Object.freeze({ ...entry, host: entry.host.toLowerCase() }));
    this.notify();
  }

  async removeHost(host: string): Promise<boolean> {
    const removed = this.hosts.delete(host.toLowerCase());
    if (removed) this.notify();
    return removed;
  }

  async getHost(host: string): Promise<DirectoryHostEntry | undefined> {
    return this.hosts.get(host.toLowerCase());
  }

  async listHosts(): Promise<readonly DirectoryHostEntry[]> {
    return Object.freeze([...this.hosts.values()].sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0)));
  }

  async putLookup(entry: DirectoryLookupEntry): Promise<void> {
    if (!this.shards.has(entry.shardId)) throw new Error(`Unknown shard "${entry.shardId}".`);
    const key = `${entry.resource}\0${entry.lookupKey}`;
    const existed = this.lookups.has(key);
    this.lookups.set(key, Object.freeze({ ...entry }));
    if (existed) this.notify({ kind: 'lookup', resource: entry.resource, lookupKey: entry.lookupKey });
  }

  async getLookup(resource: string, lookupKey: string): Promise<DirectoryLookupEntry | undefined> {
    return this.lookups.get(`${resource}\0${lookupKey}`);
  }

  async getLookups(resource: string, lookupKeys: readonly string[]): Promise<ReadonlyMap<string, DirectoryLookupEntry>> {
    const out = new Map<string, DirectoryLookupEntry>();
    for (const lookupKey of lookupKeys) {
      const found = this.lookups.get(`${resource}\0${lookupKey}`);
      if (found) out.set(lookupKey, found);
    }
    return out;
  }

  async removeLookup(resource: string, lookupKey: string): Promise<boolean> {
    const deleted = this.lookups.delete(`${resource}\0${lookupKey}`);
    if (deleted) this.notify({ kind: 'lookup', resource, lookupKey });
    return deleted;
  }

  async router(): Promise<ShardRouter> {
    return createShardRouter({
      strategy: this.strategy,
      buckets: this.buckets,
      shards: [...this.shards.values()].map((node) => ({
        id: node.shardId,
        status: node.status,
        ...(node.buckets ? { buckets: node.buckets } : {}),
      })),
    });
  }

  onTopologyChange(listener: (event?: TopologyChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

/**
 * Bounded LRU + single-flight in-process cache in front of a `ShardDirectory`
 * so hot-path tenant, host, and lookup routing requires zero control-plane
 * round trips, while still invalidating instantly on `onTopologyChange` or
 * `TenantMovedError`.
 */
export class CachedShardDirectory {
  private readonly tenantRoutes = new Map<string, CacheEntry<string | undefined>>();
  private readonly lookupRoutes = new Map<string, CacheEntry<DirectoryLookupEntry | undefined>>();
  private readonly hostRoutes = new Map<string, CacheEntry<DirectoryHostEntry | undefined>>();
  private readonly tenantInFlight = new Map<string, Promise<string | undefined>>();
  private readonly lookupInFlight = new Map<string, Promise<DirectoryLookupEntry | undefined>>();
  private readonly hostInFlight = new Map<string, Promise<DirectoryHostEntry | undefined>>();
  private routerCache?: CacheEntry<ShardRouter>;
  private routerInFlight?: Promise<ShardRouter>;
  private epoch = 0;
  private readonly listeners = new Set<(event?: TopologyChangeEvent) => void>();
  private readonly unsubscribe: () => void;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(
    readonly underlying: ShardDirectory,
    options: { readonly ttlMs?: number; readonly maxEntries?: number; readonly now?: () => number } = {},
  ) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 16_384;
    this.now = options.now ?? Date.now;
    this.unsubscribe = underlying.onTopologyChange((event) => {
      if (event?.kind === 'lookup') {
        this.invalidateLookup(event.resource, event.lookupKey);
      } else {
        this.invalidateAll();
      }
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // Listener failures must not disrupt other topology subscribers.
        }
      }
    });
  }

  onTopologyChange(listener: (event?: TopologyChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private putLru<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
    map.delete(key);
    while (map.size >= this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
      else break;
    }
    map.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  private getLru<T>(map: Map<string, CacheEntry<T>>, key: string, at: number): CacheEntry<T> | undefined {
    const hit = map.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= at) {
      map.delete(key);
      return undefined;
    }
    map.delete(key);
    map.set(key, hit);
    return hit;
  }

  async shardForTenant(tenantId: string): Promise<string | undefined> {
    const at = this.now();
    const hit = this.getLru(this.tenantRoutes, tenantId, at);
    if (hit) return hit.value;
    let pending = this.tenantInFlight.get(tenantId);
    if (!pending) {
      const seen = this.epoch;
      pending = this.underlying
        .shardForTenant(tenantId)
        .then((shardId) => {
          if (shardId !== undefined && this.epoch === seen) this.putLru(this.tenantRoutes, tenantId, shardId);
          return shardId;
        })
        .finally(() => {
          if (this.tenantInFlight.get(tenantId) === pending) this.tenantInFlight.delete(tenantId);
        });
      this.tenantInFlight.set(tenantId, pending);
    }
    return pending;
  }

  async getHost(host: string): Promise<DirectoryHostEntry | undefined> {
    const normalized = host.toLowerCase();
    const at = this.now();
    const hit = this.getLru(this.hostRoutes, normalized, at);
    if (hit) return hit.value;
    let pending = this.hostInFlight.get(normalized);
    if (!pending) {
      const seen = this.epoch;
      pending = this.underlying
        .getHost(normalized)
        .then((entry) => {
          if (entry !== undefined && this.epoch === seen) this.putLru(this.hostRoutes, normalized, entry);
          return entry;
        })
        .finally(() => {
          if (this.hostInFlight.get(normalized) === pending) this.hostInFlight.delete(normalized);
        });
      this.hostInFlight.set(normalized, pending);
    }
    return pending;
  }

  async getLookup(resource: string, lookupKey: string): Promise<DirectoryLookupEntry | undefined> {
    const key = `${resource}\0${lookupKey}`;
    const at = this.now();
    const hit = this.getLru(this.lookupRoutes, key, at);
    if (hit) return hit.value;
    let pending = this.lookupInFlight.get(key);
    if (!pending) {
      const seen = this.epoch;
      pending = this.underlying
        .getLookup(resource, lookupKey)
        .then((found) => {
          if (found !== undefined && this.epoch === seen) this.putLru(this.lookupRoutes, key, found);
          return found;
        })
        .finally(() => {
          if (this.lookupInFlight.get(key) === pending) this.lookupInFlight.delete(key);
        });
      this.lookupInFlight.set(key, pending);
    }
    return pending;
  }

  async getLookups(resource: string, lookupKeys: readonly string[]): Promise<ReadonlyMap<string, DirectoryLookupEntry>> {
    const out = new Map<string, DirectoryLookupEntry>();
    if (!lookupKeys.length) return out;
    const at = this.now();
    const missing: string[] = [];
    for (const lookupKey of new Set(lookupKeys)) {
      const hit = this.getLru(this.lookupRoutes, `${resource}\0${lookupKey}`, at);
      if (hit?.value) out.set(lookupKey, hit.value);
      else missing.push(lookupKey);
    }
    if (!missing.length) return out;
    if (this.underlying.getLookups && missing.length > 1) {
      const seen = this.epoch;
      const fetched = await this.underlying.getLookups(resource, missing);
      for (const [k, entry] of fetched) {
        out.set(k, entry);
        if (this.epoch === seen) this.putLru(this.lookupRoutes, `${resource}\0${k}`, entry);
      }
      return out;
    }
    const entries = await Promise.all(missing.map((k) => this.getLookup(resource, k)));
    missing.forEach((k, i) => {
      const found = entries[i];
      if (found) out.set(k, found);
    });
    return out;
  }

  async putLookup(entry: DirectoryLookupEntry): Promise<void> {
    await this.underlying.putLookup(entry);
    this.putLru(this.lookupRoutes, `${entry.resource}\0${entry.lookupKey}`, Object.freeze({ ...entry }));
  }

  async removeLookup(resource: string, lookupKey: string): Promise<boolean> {
    const deleted = await this.underlying.removeLookup(resource, lookupKey);
    this.invalidateLookup(resource, lookupKey);
    return deleted;
  }

  async router(): Promise<ShardRouter> {
    const at = this.now();
    if (this.routerCache && this.routerCache.expiresAt > at) return this.routerCache.value;
    if (!this.routerInFlight) {
      const seen = this.epoch;
      const pending = this.underlying
        .router()
        .then((built) => {
          if (this.epoch === seen) this.routerCache = { value: built, expiresAt: this.now() + this.ttlMs };
          return built;
        })
        .finally(() => {
          if (this.routerInFlight === pending) this.routerInFlight = undefined;
        });
      this.routerInFlight = pending;
    }
    return this.routerInFlight;
  }

  invalidateTenant(tenantId: string): void {
    this.epoch++;
    this.tenantRoutes.delete(tenantId);
  }

  invalidateLookup(resource: string, lookupKey: string): void {
    this.epoch++;
    this.lookupRoutes.delete(`${resource}\0${lookupKey}`);
  }

  invalidateAll(): void {
    this.epoch++;
    this.tenantRoutes.clear();
    this.lookupRoutes.clear();
    this.hostRoutes.clear();
    this.routerCache = undefined;
  }

  async close(): Promise<void> {
    this.unsubscribe();
    this.invalidateAll();
    await this.underlying.close();
  }
}
