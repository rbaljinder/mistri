/**
 * Server-side ISR / stale-while-revalidate HTML cache for anonymous public pages,
 * with O(1) version-epoch invalidation by table or tag and optional Valkey L2
 * sharing + Pub/Sub cross-instance invalidation.
 *
 * Security invariant: only strictly anonymous public responses (no authenticated
 * identity, no session cookie, no auth-proxy header, non-tenant, non-private
 * branding, complete render) ever enter or leave this cache. Any write to a
 * table a cached page depends on bumps that table's epoch immediately so the
 * next request re-renders fresh HTML rather than serving stale data.
 */
import { createHash, createHmac } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import { DEFAULT_POLICY, request as egressRequest, type EgressPolicy } from '@mistriwork/engine/adapters/http/egress.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { PublicCacheSendOptions, RenderedHtmlPage } from '@mistriwork/engine/server/clientHttp.js';
import { localeCookieName } from '@mistriwork/engine/shared/appLocale.js';
import { isTenantApp, type AppDef } from '../../shared/app.js';
import { cacheWindowSeconds, type AppPublicCache } from '../../shared/appPublicCache.js';

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_TAG_EPOCHS = 8_192;
const MAX_KEY_LENGTH = 1_024;
const L2_KEY_PREFIX = 'mistri:pubhtml:v1:';
const L2_EPOCH_PREFIX = 'mistri:pubepoch:v1:';
const L2_EPOCH_TTL_MS = 14 * 24 * 3_600_000;
const INVALIDATE_CHANNEL = 'mistri:public-page-invalidate:v1';

/** Better Auth / mistri session cookie presence check (fails closed on any auth session cookie). */
const SESSION_COOKIE = /(?:^|;\s*)(?:__Secure-|__Host-)?(?:mistri-[^=;\s]+|better-auth)\.session_token=/i;

export function hasSessionCookie(cookieHeader: string | undefined): boolean {
  return Boolean(cookieHeader && SESSION_COOKIE.test(cookieHeader));
}

/** Whether the request carries the per-App locale override cookie (`mistri-locale-<app>`). */
export function hasLocaleCookie(cookieHeader: string | undefined, appId: string): boolean {
  if (!cookieHeader) return false;
  const target = localeCookieName(appId);
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    if (pair.slice(0, eq).trim() === target) return true;
  }
  return false;
}

export interface PublicCachePlan {
  readonly policy: AppPublicCache;
  /** Logical table ids this page reads (used for automatic write invalidation and CDN tags). */
  readonly tables: readonly string[];
  /** CDN Cache-Tag / Surrogate-Key values (`mistri:<app>`, `mistri:<app>:<table>`, custom tags). */
  readonly tags: readonly string[];
  /** Logical custom tags (without app prefix) tracked by epoch invalidation. */
  readonly customTags: readonly string[];
  /** Whether the response varies by Accept-Language (multi-locale App). */
  readonly varyLanguage: boolean;
}

interface PublicCacheLookup {
  readonly key: string;
  readonly appId: string;
  readonly plan: PublicCachePlan;
  readonly render: () => Promise<RenderedHtmlPage | undefined>;
}

interface PublicCacheResult {
  readonly status: 'HIT' | 'STALE' | 'MISS' | 'BYPASS';
  readonly page: RenderedHtmlPage;
}

interface LocalEpochSnapshot {
  readonly appEpoch: number;
  readonly tableEpochs: Readonly<Record<string, number>>;
  readonly tagEpochs: Readonly<Record<string, number>>;
  readonly tableEpochEntries?: readonly (readonly [string, number])[];
  readonly tagEpochEntries?: readonly (readonly [string, number])[];
}

interface L2EpochSnapshot {
  readonly appEpoch: string;
  readonly tableEpochs: Readonly<Record<string, string>>;
  readonly tagEpochs: Readonly<Record<string, string>>;
}

interface CacheEntry {
  readonly page: RenderedHtmlPage;
  readonly freshUntil: number;
  readonly staleUntil: number;
  readonly appEpoch: number;
  readonly tableEpochs: Readonly<Record<string, number>>;
  readonly tagEpochs: Readonly<Record<string, number>>;
  readonly tableEpochEntries?: readonly (readonly [string, number])[];
  readonly tagEpochEntries?: readonly (readonly [string, number])[];
  readonly l2AppEpoch?: string;
  readonly l2TableEpochs?: Readonly<Record<string, string>>;
  readonly l2TagEpochs?: Readonly<Record<string, string>>;
}

interface InFlightRender {
  readonly snapshot: LocalEpochSnapshot;
  readonly promise: Promise<{
    readonly page: RenderedHtmlPage | undefined;
    readonly valid: boolean;
    readonly status?: 'HIT' | 'STALE';
  }>;
}

interface InvalidationNotice {
  readonly origin: string;
  readonly appId: string;
  readonly tables?: readonly string[];
  readonly tags?: readonly string[];
  readonly all?: boolean;
}

/**
 * Resolve the effective cache plan for a public page request, or `undefined`
 * if the request is not eligible for public HTML caching.
 */
/** Scoped cache namespace isolating one tenant's ISR entries and epochs under a multi-tenant App. */
export function tenantCacheScopeId(appId: string, tenantId: string): string {
  return `${appId}:t:${tenantId}`;
}

function baseAppIdOf(scopeId: string): string {
  const idx = scopeId.indexOf(':t:');
  return idx >= 0 ? scopeId.slice(0, idx) : scopeId;
}

export function resolvePublicCachePlan(input: {
  readonly req: IncomingMessage;
  readonly served: AppDef | undefined;
  readonly identityId: string | undefined;
  readonly authProxyHeader?: string;
  readonly privateBranding: boolean;
  readonly placedFormPage: boolean;
  readonly framed: boolean;
  readonly consenting: boolean;
  readonly viewKey?: string;
  readonly multiLocale: boolean;
  /** Verified tenant identifier for multi-tenant public pages (required when `isTenantApp(served)`). */
  readonly tenantId?: string;
}): PublicCachePlan | undefined {
  const { req, served, identityId, authProxyHeader, privateBranding, placedFormPage, framed, consenting, viewKey, multiLocale, tenantId } =
    input;
  if (req.method !== 'GET' && req.method !== 'HEAD') return undefined;
  if (!served || !served.auth?.public) return undefined;
  if (isTenantApp(served) && !tenantId) return undefined;
  if (identityId !== undefined) return undefined;
  if (hasSessionCookie(req.headers.cookie)) return undefined;
  if (multiLocale && hasLocaleCookie(req.headers.cookie, served.id)) return undefined;
  if (req.headers.authorization) return undefined;
  if (authProxyHeader && req.headers[authProxyHeader.toLowerCase()]) return undefined;
  if (privateBranding || placedFormPage || framed || consenting) return undefined;

  const view = viewKey && Object.hasOwn(served.views, viewKey) ? served.views[viewKey] : undefined;
  const pageManifest =
    view && typeof view === 'object' && 'page' in view
      ? (view as { page?: { public?: true; reads?: readonly string[]; cache?: AppPublicCache } }).page
      : undefined;

  const policy = pageManifest?.public ? (pageManifest.cache ?? served.auth.public.cache) : served.auth.public.cache;
  if (!policy) return undefined;

  /* Determine the tables this page depends on for O(1) write invalidation. */
  let tables: readonly string[];
  if (pageManifest?.reads?.length) {
    tables = [...new Set(pageManifest.reads)];
  } else if (view && typeof view === 'object' && 'table' in view && typeof (view as { table?: unknown }).table === 'string') {
    tables = [(view as { table: string }).table];
  } else {
    tables = [...new Set(served.auth.public.read)];
  }

  const customTags = policy.tags ? [...policy.tags] : [];
  const scopePrefix = tenantId ? `mistri:${served.id}:t:${tenantId}` : `mistri:${served.id}`;
  const tags = [
    `mistri:${served.id}`,
    ...(tenantId ? [scopePrefix] : []),
    ...tables.map((table) => `${scopePrefix}:${table}`),
    ...customTags.map((tag) => `${scopePrefix}:tag:${tag}`),
  ];

  return { policy, tables, tags, customTags, varyLanguage: multiLocale };
}

export interface PublicCacheInvalidationEvent {
  readonly appId: string;
  readonly tenantId?: string;
  readonly reason: 'tables' | 'tags' | 'app' | 'tenant';
  /** Exact CDN `Cache-Tag` / `Surrogate-Key` values to purge (`mistri:<app>`, `mistri:<app>:<table>`, `mistri:<app>:tag:<tag>`). */
  readonly tags: readonly string[];
  readonly tables?: readonly string[];
  readonly customTags?: readonly string[];
}

export type PublicCachePurgeHook = (event: PublicCacheInvalidationEvent) => void | Promise<void>;

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ROUTE_META = 1_024;

interface PublicRouteMeta {
  readonly viewKey?: string;
  readonly staticHtml: boolean;
  /** Stable for the route generation. Cookie, encoding and conditional request checks still run on each hit. */
  readonly hitOptions: PublicCacheSendOptions;
}

/**
 * Bounded LRU + optional distributed `CacheStore` L2 ISR cache with stampede coalescing,
 * background stale-while-revalidate, O(1) version-epoch invalidation (supporting both
 * standalone and tenant-scoped public pages), and optional non-blocking CDN edge purge hooks.
 */
export class PublicPageCache {
  private readonly entries = new Map<string, CacheEntry & { readonly bytes: number }>();
  private readonly routeMeta = new Map<string, PublicRouteMeta>();
  private readonly inFlight = new Map<string, InFlightRender>();
  private readonly revalidating = new Map<string, LocalEpochSnapshot>();
  private readonly appEpochs = new Map<string, number>();
  private readonly tableEpochs = new Map<string, number>();
  private readonly tagEpochs = new Map<string, number>();
  private readonly pendingL2Epochs = new Map<string, string>();
  private readonly purgeHooks = new Set<PublicCachePurgeHook>();
  private readonly instanceId = Math.random().toString(36).slice(2, 10);
  private readonly l2: CacheStore | undefined;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxTagEpochs: number;
  private readonly now: () => number;
  private totalBytes = 0;
  private l2EpochSeq = 0;
  private unsubscribe?: () => void;

  constructor(
    options: {
      maxEntries?: number;
      maxBytes?: number;
      maxTagEpochs?: number;
      now?: () => number;
      l2?: CacheStore;
      onInvalidate?: PublicCachePurgeHook;
    } = {},
  ) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxTagEpochs = Math.max(1, options.maxTagEpochs ?? DEFAULT_MAX_TAG_EPOCHS);
    this.now = options.now ?? Date.now;
    this.l2 = options.l2 && options.l2.kind !== 'memory' ? options.l2 : undefined;
    if (options.onInvalidate) this.purgeHooks.add(options.onInvalidate);
    if (this.l2?.subscribe) {
      this.unsubscribe = this.l2.subscribe(
        INVALIDATE_CHANNEL,
        (raw) => {
          try {
            const msg = JSON.parse(raw) as InvalidationNotice;
            if (!msg || msg.origin === this.instanceId || typeof msg.appId !== 'string') return;
            if (msg.all) this.bumpApp(msg.appId);
            if (Array.isArray(msg.tables)) this.bumpTables(msg.appId, msg.tables);
            if (Array.isArray(msg.tags)) this.bumpTags(msg.appId, msg.tags);
          } catch {
            /* Ignore malformed pub/sub payloads. */
          }
        },
        {
          onReconnect: () => {
            /* Conservative: drop local entries on Valkey pub/sub reconnect so missed invalidations cannot linger. */
            this.clearLocalRenders();
          },
        },
      );
    }
  }

  /** Remember resolved public route metadata for zero-DB early ISR cache checks. */
  rememberRouteMeta(routeKey: string, meta: PublicRouteMeta): void {
    this.routeMeta.delete(routeKey);
    this.routeMeta.set(routeKey, meta);
    while (this.routeMeta.size > DEFAULT_MAX_ROUTE_META) {
      const oldest = this.routeMeta.keys().next().value;
      if (oldest !== undefined) this.routeMeta.delete(oldest);
      else break;
    }
  }

  /** Look up previously cached public route metadata for a path. */
  getRouteMeta(routeKey: string): PublicRouteMeta | undefined {
    const found = this.routeMeta.get(routeKey);
    if (!found) return undefined;
    if (this.routeMeta.size > (DEFAULT_MAX_ROUTE_META * 3) >>> 2) {
      this.routeMeta.delete(routeKey);
      this.routeMeta.set(routeKey, found);
    }
    return found;
  }

  /** Fast L1-only lookup for zero-DB ISR HITs (returns undefined on miss or expired/invalidated entry). */
  peekL1(key: string, appId: string): PublicCacheResult | undefined {
    if (key.length > MAX_KEY_LENGTH) return undefined;
    const now = this.now();
    const hit = this.readValidL1(key, appId, now);
    if (!hit) return undefined;
    if (now < hit.freshUntil) return { status: 'HIT', page: hit.page };
    if (now < hit.staleUntil) return { status: 'STALE', page: hit.page };
    this.deleteL1(key);
    return undefined;
  }

  /** Register a non-blocking edge purge hook fired whenever tables, tags, or an App invalidate. Returns an unsubscribe fn. */
  addPurgeHook(hook: PublicCachePurgeHook): () => void {
    this.purgeHooks.add(hook);
    return () => {
      this.purgeHooks.delete(hook);
    };
  }

  /** Number of entries currently retained in L1 memory (for diagnostics & tests). */
  get size(): number {
    return this.entries.size;
  }

  /** Number of tag epoch entries currently retained in memory (for diagnostics & tests). */
  get tagEpochSize(): number {
    return this.tagEpochs.size;
  }

  /** Bump version epochs for mutated tables so cached pages depending on them re-render immediately. */
  invalidateTables(appId: string, tables: readonly string[]): void {
    if (!tables.length) return;
    const unique = [...new Set(tables)];
    this.bumpTables(appId, unique);
    this.persistL2Epochs(unique.map((table) => this.l2TableEpochKey(appId, table)));
    this.publish({ origin: this.instanceId, appId, tables: unique });
    this.notifyPurge({
      appId,
      reason: 'tables',
      tables: unique,
      tags: unique.map((table) => `mistri:${appId}:${table}`),
    });
  }

  /** Bump version epochs for logical cache tags (on-demand revalidation). */
  invalidateTags(appId: string, tags: readonly string[]): void {
    if (!tags.length) return;
    const unique = [...new Set(tags)];
    this.bumpTags(appId, unique);
    this.persistL2Epochs(unique.map((tag) => this.l2TagEpochKey(appId, tag)));
    this.publish({ origin: this.instanceId, appId, tags: unique });
    this.notifyPurge({
      appId,
      reason: 'tags',
      customTags: unique,
      tags: unique.map((tag) => `mistri:${appId}:tag:${tag}`),
    });
  }

  /** Invalidate every cached public page for an App (e.g., on App hot-reload). */
  invalidateApp(appId: string): void {
    this.bumpApp(appId);
    this.persistL2Epochs([this.l2AppEpochKey(appId)]);
    this.publish({ origin: this.instanceId, appId, all: true });
    this.notifyPurge({
      appId,
      reason: 'app',
      tags: [`mistri:${appId}`],
    });
  }

  /** Bump version epochs for mutated tables within one tenant of a multi-tenant App. */
  invalidateTenantTables(appId: string, tenantId: string, tables: readonly string[]): void {
    if (!tables.length) return;
    const unique = [...new Set(tables)];
    const scopeId = tenantCacheScopeId(appId, tenantId);
    this.bumpTables(scopeId, unique);
    this.persistL2Epochs(unique.map((table) => this.l2TableEpochKey(scopeId, table)));
    this.publish({ origin: this.instanceId, appId: scopeId, tables: unique });
    this.notifyPurge({
      appId,
      tenantId,
      reason: 'tables',
      tables: unique,
      tags: unique.map((table) => `mistri:${appId}:t:${tenantId}:${table}`),
    });
  }

  /** Bump version epochs for logical custom tags within one tenant of a multi-tenant App. */
  invalidateTenantTags(appId: string, tenantId: string, tags: readonly string[]): void {
    if (!tags.length) return;
    const unique = [...new Set(tags)];
    const scopeId = tenantCacheScopeId(appId, tenantId);
    this.bumpTags(scopeId, unique);
    this.persistL2Epochs(unique.map((tag) => this.l2TagEpochKey(scopeId, tag)));
    this.publish({ origin: this.instanceId, appId: scopeId, tags: unique });
    this.notifyPurge({
      appId,
      tenantId,
      reason: 'tags',
      customTags: unique,
      tags: unique.map((tag) => `mistri:${appId}:t:${tenantId}:tag:${tag}`),
    });
  }

  /** Invalidate every cached public page for one tenant of a multi-tenant App (e.g., branding change). */
  invalidateTenant(appId: string, tenantId: string): void {
    const scopeId = tenantCacheScopeId(appId, tenantId);
    this.bumpApp(scopeId);
    this.persistL2Epochs([this.l2AppEpochKey(scopeId)]);
    this.publish({ origin: this.instanceId, appId: scopeId, all: true });
    this.notifyPurge({
      appId,
      tenantId,
      reason: 'tenant',
      tags: [`mistri:${appId}:t:${tenantId}`],
    });
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.purgeHooks.clear();
    this.clearLocalRenders();
    this.routeMeta.clear();
    this.appEpochs.clear();
    this.tableEpochs.clear();
    this.tagEpochs.clear();
    this.pendingL2Epochs.clear();
  }

  // Detach work that may have missed an invalidation. Its original caller can
  // still receive the page, but later callers cannot join it or read its result.
  private clearLocalRenders(): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.inFlight.clear();
    this.revalidating.clear();
  }

  private notifyPurge(event: PublicCacheInvalidationEvent): void {
    if (!this.purgeHooks.size || !event.tags.length) return;
    for (const hook of this.purgeHooks) {
      try {
        void Promise.resolve(hook(event)).catch(() => {
          /* Edge purge failures must never fail database writes or page serving. */
        });
      } catch {
        /* Ignore synchronous purge hook errors. */
      }
    }
  }

  /**
   * Look up a cached public page or render it with stampede coalescing and
   * stale-while-revalidate semantics.
   */
  async getOrRender(lookup: PublicCacheLookup): Promise<PublicCacheResult | undefined> {
    const { key, appId, plan, render } = lookup;
    if (key.length > MAX_KEY_LENGTH) {
      const page = await render();
      return page ? { status: 'BYPASS', page } : undefined;
    }

    const now = this.now();
    const hit = this.readValidL1(key, appId, now);
    if (hit) {
      if (now < hit.freshUntil) {
        return { status: 'HIT', page: hit.page };
      }
      if (now < hit.staleUntil) {
        this.revalidateInBackground(key, appId, plan, render);
        return { status: 'STALE', page: hit.page };
      }
      this.deleteL1(key);
    }

    /* Stampede coalescing covers both shared L2 lookup and origin SSR render so concurrent
       misses on a cold pod execute a single Valkey MGET and at most one SSR render. */
    let active = this.inFlight.get(key);
    if (!active || !this.snapshotValid(appId, active.snapshot)) {
      // A foreground miss supersedes an older stale-while-revalidate fill.
      this.revalidating.delete(key);
      const snapshot = this.snapshotEpochs(appId, plan);
      const current = () => this.inFlight.get(key)?.snapshot === snapshot && this.snapshotValid(appId, snapshot);
      const flight: InFlightRender = {
        snapshot,
        promise: (async () => {
          let l2Snapshot: L2EpochSnapshot | undefined;
          if (this.l2) {
            const l2Check = await this.readL2WithSnapshot(key, appId, plan, this.now());
            if (l2Check.entry && current()) {
              this.putL1(key, l2Check.entry);
              const at = this.now();
              if (at < l2Check.entry.freshUntil) return { page: l2Check.entry.page, valid: true, status: 'HIT' as const };
              if (at < l2Check.entry.staleUntil) {
                this.revalidateInBackground(key, appId, plan, render);
                return { page: l2Check.entry.page, valid: true, status: 'STALE' as const };
              }
            }
            /* Reuse the epoch snapshot already fetched during readL2 instead of issuing a second MGET. */
            l2Snapshot = l2Check.snapshot;
          }
          const page = await render();
          if (!page) return { page: undefined, valid: false };
          const entry = this.makeEntry(page, plan.policy, snapshot, l2Snapshot);
          const valid = page.complete && current();
          if (valid) {
            this.putL1(key, entry);
            void this.writeL2(key, entry, plan.policy);
          }
          return { page, valid };
        })().finally(() => {
          if (this.inFlight.get(key) === flight) this.inFlight.delete(key);
        }),
      };
      this.inFlight.set(key, flight);
      active = flight;
    }

    const { page, valid, status } = await active.promise;
    if (!page) return undefined;
    if (status) return { status, page };
    return { status: page.complete && valid ? 'MISS' : 'BYPASS', page };
  }

  private revalidateInBackground(
    key: string,
    appId: string,
    plan: PublicCachePlan,
    render: () => Promise<RenderedHtmlPage | undefined>,
  ): void {
    if (this.revalidating.has(key)) return;
    const snapshot = this.snapshotEpochs(appId, plan);
    this.revalidating.set(key, snapshot);
    void (async () => {
      const l2Snapshot = this.l2 ? await this.snapshotL2Epochs(appId, plan) : undefined;
      const page = await render();
      if (page?.complete) {
        const entry = this.makeEntry(page, plan.policy, snapshot, l2Snapshot);
        if (this.revalidating.get(key) === snapshot && this.epochsValid(appId, entry)) {
          this.putL1(key, entry);
          void this.writeL2(key, entry, plan.policy);
        }
      }
    })()
      .catch(() => {
        /* Background revalidation errors keep the stale copy until expiry. */
      })
      .finally(() => {
        if (this.revalidating.get(key) === snapshot) this.revalidating.delete(key);
      });
  }

  private deleteL1(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  /** Current local invalidation epoch for an App or tenant scope (bumps on hot-reload or explicit invalidation). */
  appEpochOf(appId: string): number {
    const baseId = baseAppIdOf(appId);
    return (this.appEpochs.get(appId) ?? 0) + (baseId !== appId ? (this.appEpochs.get(baseId) ?? 0) : 0);
  }

  private readValidL1(key: string, appId: string, now: number): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.staleUntil || !this.epochsValid(appId, entry)) {
      this.deleteL1(key);
      return undefined;
    }
    /* Refresh LRU order only when approaching capacity to avoid hot Map delete+set churn. */
    if (this.entries.size > (this.maxEntries * 3) >>> 2 || this.totalBytes > (this.maxBytes * 3) >>> 2) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  private putL1(key: string, entry: CacheEntry): void {
    const bytes = Buffer.byteLength(entry.page.html, 'utf8');
    this.deleteL1(key);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { ...entry, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.deleteL1(oldest);
      else break;
    }
  }

  private snapshotEpochs(appId: string, plan: PublicCachePlan): LocalEpochSnapshot {
    const appEpoch = this.appEpochOf(appId);
    const tableEpochs: Record<string, number> = {};
    const tableEpochEntries: Array<readonly [string, number]> = [];
    for (const table of plan.tables) {
      const fullKey = `${appId}\0${table}`;
      const version = this.tableEpochs.get(fullKey) ?? 0;
      tableEpochs[table] = version;
      tableEpochEntries.push([fullKey, version]);
    }
    const tagEpochs: Record<string, number> = {};
    const tagEpochEntries: Array<readonly [string, number]> = [];
    for (const tag of plan.customTags) {
      const fullKey = `${appId}\0${tag}`;
      const version = this.tagEpochs.get(fullKey) ?? 0;
      tagEpochs[tag] = version;
      tagEpochEntries.push([fullKey, version]);
    }
    return { appEpoch, tableEpochs, tagEpochs, tableEpochEntries, tagEpochEntries };
  }

  private snapshotValid(appId: string, snapshot: LocalEpochSnapshot): boolean {
    if (this.appEpochOf(appId) !== snapshot.appEpoch) return false;
    const tableEntries = snapshot.tableEpochEntries;
    if (tableEntries) {
      for (let i = 0; i < tableEntries.length; i++) {
        const pair = tableEntries[i]!;
        if ((this.tableEpochs.get(pair[0]) ?? 0) !== pair[1]) return false;
      }
    } else {
      for (const [table, version] of Object.entries(snapshot.tableEpochs)) {
        if ((this.tableEpochs.get(`${appId}\0${table}`) ?? 0) !== version) return false;
      }
    }
    const tagEntries = snapshot.tagEpochEntries;
    if (tagEntries) {
      for (let i = 0; i < tagEntries.length; i++) {
        const pair = tagEntries[i]!;
        if ((this.tagEpochs.get(pair[0]) ?? 0) !== pair[1]) return false;
      }
    } else {
      for (const [tag, version] of Object.entries(snapshot.tagEpochs)) {
        if ((this.tagEpochs.get(`${appId}\0${tag}`) ?? 0) !== version) return false;
      }
    }
    return true;
  }

  private makeEntry(
    page: RenderedHtmlPage,
    policy: AppPublicCache,
    snapshot: LocalEpochSnapshot,
    l2Snapshot?: L2EpochSnapshot,
  ): CacheEntry {
    const createdAt = this.now();
    const window = cacheWindowSeconds(policy);
    const freshUntil = createdAt + window.revalidate * 1_000;
    const staleUntil = freshUntil + (window.staleWhileRevalidate ?? 0) * 1_000;
    return {
      page,
      freshUntil,
      staleUntil,
      appEpoch: snapshot.appEpoch,
      tableEpochs: snapshot.tableEpochs,
      tagEpochs: snapshot.tagEpochs,
      ...(snapshot.tableEpochEntries ? { tableEpochEntries: snapshot.tableEpochEntries } : {}),
      ...(snapshot.tagEpochEntries ? { tagEpochEntries: snapshot.tagEpochEntries } : {}),
      ...(l2Snapshot
        ? {
            l2AppEpoch: l2Snapshot.appEpoch,
            l2TableEpochs: l2Snapshot.tableEpochs,
            l2TagEpochs: l2Snapshot.tagEpochs,
          }
        : {}),
    };
  }

  private epochsValid(appId: string, entry: CacheEntry): boolean {
    return this.snapshotValid(appId, entry);
  }

  private bumpApp(appId: string): void {
    this.appEpochs.set(appId, (this.appEpochs.get(appId) ?? 0) + 1);
  }

  private bumpTables(appId: string, tables: readonly string[]): void {
    for (const table of tables) {
      const k = `${appId}\0${table}`;
      this.tableEpochs.set(k, (this.tableEpochs.get(k) ?? 0) + 1);
    }
  }

  private bumpTags(appId: string, tags: readonly string[]): void {
    for (const tag of tags) {
      const k = `${appId}\0${tag}`;
      const next = (this.tagEpochs.get(k) ?? 0) + 1;
      /* Refresh LRU order so active tags stay hot. */
      this.tagEpochs.delete(k);
      this.tagEpochs.set(k, next);
      while (this.tagEpochs.size > this.maxTagEpochs) {
        const oldest = this.tagEpochs.keys().next().value;
        if (oldest === undefined) break;
        this.tagEpochs.delete(oldest);
        const sep = oldest.indexOf('\0');
        const evictedAppId = sep >= 0 ? oldest.slice(0, sep) : oldest;
        if (evictedAppId) this.bumpApp(evictedAppId);
      }
    }
  }

  private publish(notice: InvalidationNotice): void {
    if (this.l2?.publish) {
      void this.l2.publish(INVALIDATE_CHANNEL, JSON.stringify(notice)).catch(() => {});
    }
  }

  private l2Key(key: string): string {
    return `${L2_KEY_PREFIX}${createHash('sha256').update(key).digest('base64url')}`;
  }

  private l2AppEpochKey(appId: string): string {
    return `${L2_EPOCH_PREFIX}app:${appId}`;
  }

  private l2TableEpochKey(appId: string, table: string): string {
    return `${L2_EPOCH_PREFIX}tbl:${appId}:${table}`;
  }

  private l2TagEpochKey(appId: string, tag: string): string {
    return `${L2_EPOCH_PREFIX}tag:${appId}:${tag}`;
  }

  private persistL2Epochs(keys: readonly string[]): void {
    if (!this.l2 || !keys.length) return;
    for (const key of keys) {
      const token = `${this.instanceId}:${++this.l2EpochSeq}:${this.now()}`;
      this.pendingL2Epochs.set(key, token);
      void this.l2
        .set(key, token, L2_EPOCH_TTL_MS)
        .catch(() => {})
        .finally(() => {
          if (this.pendingL2Epochs.get(key) === token) this.pendingL2Epochs.delete(key);
        });
    }
  }

  private async readL2Keys(keys: readonly string[]): Promise<Array<string | undefined>> {
    if (!this.l2 || !keys.length) return [];
    const values = this.l2.mget ? await this.l2.mget(keys) : await Promise.all(keys.map((k) => this.l2!.get(k)));
    return keys.map((k, i) => this.pendingL2Epochs.get(k) ?? values[i]);
  }

  private l2AppEpochValue(appId: string, epochByKey: ReadonlyMap<string, string>): string {
    const baseId = baseAppIdOf(appId);
    const scopeVal = epochByKey.get(this.l2AppEpochKey(appId)) ?? '';
    if (baseId === appId) return scopeVal;
    const baseVal = epochByKey.get(this.l2AppEpochKey(baseId)) ?? '';
    return `${baseVal}|${scopeVal}`;
  }

  private buildL2Snapshot(appId: string, plan: PublicCachePlan, epochByKey: ReadonlyMap<string, string>): L2EpochSnapshot {
    const appEpoch = this.l2AppEpochValue(appId, epochByKey);
    const tableEpochs: Record<string, string> = {};
    for (const table of plan.tables) tableEpochs[table] = epochByKey.get(this.l2TableEpochKey(appId, table)) ?? '';
    const tagEpochs: Record<string, string> = {};
    for (const tag of plan.customTags) tagEpochs[tag] = epochByKey.get(this.l2TagEpochKey(appId, tag)) ?? '';
    return { appEpoch, tableEpochs, tagEpochs };
  }

  private async snapshotL2Epochs(appId: string, plan: PublicCachePlan): Promise<L2EpochSnapshot> {
    const baseId = baseAppIdOf(appId);
    const keys = [
      this.l2AppEpochKey(appId),
      ...(baseId !== appId ? [this.l2AppEpochKey(baseId)] : []),
      ...plan.tables.map((table) => this.l2TableEpochKey(appId, table)),
      ...plan.customTags.map((tag) => this.l2TagEpochKey(appId, tag)),
    ];
    try {
      const vals = await this.readL2Keys(keys);
      const epochByKey = new Map<string, string>();
      keys.forEach((k, i) => epochByKey.set(k, vals[i] ?? ''));
      return this.buildL2Snapshot(appId, plan, epochByKey);
    } catch {
      return { appEpoch: '', tableEpochs: {}, tagEpochs: {} };
    }
  }

  private async readL2WithSnapshot(
    key: string,
    appId: string,
    plan: PublicCachePlan,
    now: number,
  ): Promise<{ readonly entry?: CacheEntry; readonly snapshot?: L2EpochSnapshot }> {
    if (!this.l2) return {};
    try {
      const localBefore = this.snapshotEpochs(appId, plan);
      const baseId = baseAppIdOf(appId);
      const epochKeys = [
        this.l2AppEpochKey(appId),
        ...(baseId !== appId ? [this.l2AppEpochKey(baseId)] : []),
        ...plan.tables.map((table) => this.l2TableEpochKey(appId, table)),
        ...plan.customTags.map((tag) => this.l2TagEpochKey(appId, tag)),
      ];
      const allKeys = [this.l2Key(key), ...epochKeys];
      const fetched = this.l2.mget ? await this.l2.mget(allKeys) : await Promise.all(allKeys.map((k) => this.l2!.get(k)));
      const epochByKey = new Map<string, string>();
      epochKeys.forEach((epochKey, i) => {
        epochByKey.set(epochKey, this.pendingL2Epochs.get(epochKey) ?? fetched[1 + i] ?? '');
      });
      const snapshot = this.buildL2Snapshot(appId, plan, epochByKey);
      const raw = fetched[0];
      if (!raw) return { snapshot };
      const parsed = JSON.parse(raw) as CacheEntry;
      if (!parsed?.page || typeof parsed.page.html !== 'string') return { snapshot };
      if (now >= parsed.staleUntil) return { snapshot };
      if (!this.snapshotValid(appId, localBefore)) return { snapshot };

      /* Verify authoritative L2 invalidation epochs so restarted pods never resurrect stale HTML. */
      if (snapshot.appEpoch !== (parsed.l2AppEpoch ?? '')) return { snapshot };

      const parsedTables = Object.keys(parsed.tableEpochs ?? {});
      const parsedTags = Object.keys(parsed.tagEpochs ?? {});
      const extraKeys: string[] = [];
      for (const table of parsedTables) {
        const k = this.l2TableEpochKey(appId, table);
        if (!epochByKey.has(k)) extraKeys.push(k);
      }
      for (const tag of parsedTags) {
        const k = this.l2TagEpochKey(appId, tag);
        if (!epochByKey.has(k)) extraKeys.push(k);
      }
      if (extraKeys.length) {
        const extraVals = await this.readL2Keys(extraKeys);
        extraKeys.forEach((k, i) => epochByKey.set(k, extraVals[i] ?? ''));
      }
      for (const table of new Set([...plan.tables, ...parsedTables])) {
        const current = epochByKey.get(this.l2TableEpochKey(appId, table)) ?? '';
        if (current !== (parsed.l2TableEpochs?.[table] ?? '')) return { snapshot };
      }
      for (const tag of new Set([...plan.customTags, ...parsedTags])) {
        const current = epochByKey.get(this.l2TagEpochKey(appId, tag)) ?? '';
        if (current !== (parsed.l2TagEpochs?.[tag] ?? '')) return { snapshot };
      }

      /* Re-bind local epoch counters to this instance's current epochs so L1 tracks future local/pubsub bumps. */
      return {
        snapshot,
        entry: {
          ...parsed,
          appEpoch: localBefore.appEpoch,
          tableEpochs: localBefore.tableEpochs,
          tagEpochs: localBefore.tagEpochs,
          ...(localBefore.tableEpochEntries ? { tableEpochEntries: localBefore.tableEpochEntries } : {}),
          ...(localBefore.tagEpochEntries ? { tagEpochEntries: localBefore.tagEpochEntries } : {}),
        },
      };
    } catch {
      return {};
    }
  }

  private async writeL2(key: string, entry: CacheEntry, policy: AppPublicCache): Promise<void> {
    if (!this.l2) return;
    const window = cacheWindowSeconds(policy);
    const ttlMs = Math.max(1_000, (window.revalidate + (window.staleWhileRevalidate ?? 0)) * 1_000);
    try {
      await this.l2.set(this.l2Key(key), JSON.stringify(entry), ttlMs);
    } catch {
      /* Cache write failures never fail page serving. */
    }
  }
}

/* Per-Registry cache instance so isolated servers & parallel tests never share state. */
const caches = new WeakMap<Registry, PublicPageCache>();

export function publicPageCacheFor(registry: Registry): PublicPageCache {
  let cache = caches.get(registry);
  if (!cache) {
    const store = registry.cache();
    cache = new PublicPageCache({ l2: store });
    caches.set(registry, cache);
  }
  return cache;
}

function cacheForInvalidation(registry: Registry): PublicPageCache | undefined {
  const existing = caches.get(registry);
  if (existing) return existing;
  const store = registry.cache();
  return store && store.kind !== 'memory' ? publicPageCacheFor(registry) : undefined;
}

/** Notify the registry's public HTML cache that tables of an App were mutated. */
export function invalidatePublicTables(registry: Registry | undefined, appId: string | undefined, tables: readonly string[]): void {
  if (!registry || !appId || !tables.length) return;
  cacheForInvalidation(registry)?.invalidateTables(appId, tables);
}

/** Notify the registry's public HTML cache that logical custom tags of an App were invalidated. */
export function invalidatePublicTags(registry: Registry | undefined, appId: string | undefined, tags: readonly string[]): void {
  if (!registry || !appId || !tags.length) return;
  cacheForInvalidation(registry)?.invalidateTags(appId, tags);
}

/** Notify the registry's public HTML cache that an App reloaded. */
export function invalidatePublicApp(registry: Registry | undefined, appId: string | undefined): void {
  if (!registry || !appId) return;
  cacheForInvalidation(registry)?.invalidateApp(appId);
}

/** Attach an edge CDN purge hook to the registry's public HTML cache. Returns an unsubscribe function. */
export function registerPublicCachePurgeHook(registry: Registry, hook: PublicCachePurgeHook): () => void {
  return publicPageCacheFor(registry).addPurgeHook(hook);
}

/** Close and release the public HTML cache associated with a registry (unsubscribing any Valkey pub/sub listener). */
export function closePublicPageCache(registry: Registry | undefined): void {
  if (!registry) return;
  const existing = caches.get(registry);
  if (!existing) return;
  existing.close();
  caches.delete(registry);
}

const CLOUDFLARE_PURGE_TAG_BATCH = 30;
const CLOUDFLARE_PURGE_DEFAULT_TIMEOUT_MS = 5_000;

export interface CloudflarePurgeOptions {
  readonly zoneId: string;
  readonly apiToken: string;
  /** Override Cloudflare API base URL (defaults to `https://api.cloudflare.com/client/v4`). */
  readonly endpoint?: string;
  /** Per-request timeout in ms (defaults to 5000). */
  readonly timeoutMs?: number;
  /** Optional fetch implementation override (useful for testing or custom agents). */
  readonly fetch?: typeof globalThis.fetch;
  /** Optional non-fatal error callback when Cloudflare returns non-2xx or network errors occur. */
  readonly onError?: (error: unknown, tags: readonly string[]) => void;
}

/**
 * Create a non-blocking Cloudflare Enterprise `Cache-Tag` purge hook for `PublicPageCache`.
 * Automatically chunks tags into batches of 30 (Cloudflare's per-request limit) and applies
 * a bounded timeout so CDN latency or outages never block database writes or SSR serving.
 */
export function createCloudflarePurgeHook(options: CloudflarePurgeOptions): PublicCachePurgeHook {
  const zoneId = options.zoneId.trim();
  const apiToken = options.apiToken.trim();
  if (!zoneId) throw new TypeError('createCloudflarePurgeHook requires a non-empty zoneId.');
  if (!apiToken) throw new TypeError('createCloudflarePurgeHook requires a non-empty apiToken.');
  const base = (options.endpoint ?? 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
  const url = `${base}/zones/${encodeURIComponent(zoneId)}/purge_cache`;
  const timeoutMs = options.timeoutMs ?? CLOUDFLARE_PURGE_DEFAULT_TIMEOUT_MS;
  const doFetch = options.fetch ?? globalThis.fetch;

  return async (event) => {
    if (!event.tags.length) return;
    for (let i = 0; i < event.tags.length; i += CLOUDFLARE_PURGE_TAG_BATCH) {
      const batch = event.tags.slice(i, i + CLOUDFLARE_PURGE_TAG_BATCH);
      try {
        const res = await doFetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ tags: batch }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        void res.body?.cancel?.().catch(() => {});
        if (!res.ok) {
          options.onError?.(new Error(`Cloudflare Cache-Tag purge returned HTTP ${res.status}.`), batch);
        }
      } catch (error) {
        options.onError?.(error, batch);
      }
    }
  };
}

const WEBHOOK_PURGE_DEFAULT_BATCH = 30;
const WEBHOOK_PURGE_DEFAULT_TIMEOUT_MS = 5_000;

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

export interface WebhookPurgeOptions {
  /** Target CDN / edge purge webhook URL (`https://`, or `http://` on loopback). */
  readonly url: string;
  /** Optional auth token sent in `Authorization: Bearer <token>` (or raw in `authHeader`). */
  readonly token?: string;
  /** Custom auth header name (for example `Fastly-Key`); defaults to `authorization` with `Bearer `. */
  readonly authHeader?: string;
  /** Optional HMAC-SHA256 signing secret: emits `x-mistri-timestamp` and `x-mistri-signature: sha256=<hex>` over `${timestamp}.${body}`. */
  readonly signingSecret?: string;
  /** Maximum tags per outbound webhook request (defaults to 30). */
  readonly batchSize?: number;
  /** Per-request timeout in ms (defaults to 5000). */
  readonly timeoutMs?: number;
  /** Allow plain `http://` to non-loopback hosts (default false). */
  readonly allowInsecure?: boolean;
  /** Allow private RFC1918/loopback targets via core egress (defaults to true for loopback URLs, false otherwise). */
  readonly allowPrivate?: boolean;
  /** Optional fetch implementation override (useful for testing or custom agents). */
  readonly fetch?: typeof globalThis.fetch;
  /** Optional non-fatal error callback when the webhook returns non-2xx or network errors occur. */
  readonly onError?: (error: unknown, tags: readonly string[]) => void;
}

/**
 * Create a generic, SSRF-safe CDN `Cache-Tag` / `Surrogate-Key` purge webhook hook.
 * Dispatches through core egress (`@mistriwork/engine/adapters/http/egress.js`) with
 * DNS-checked addresses, no redirects, bounded timeout, and optional HMAC-SHA256 signing
 * so edge purge traffic never blocks database writes or SSR serving.
 */
export function createWebhookPurgeHook(options: WebhookPurgeOptions): PublicCachePurgeHook {
  const rawUrl = options.url.trim();
  if (!rawUrl) throw new TypeError('createWebhookPurgeHook requires a non-empty url.');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypeError(`createWebhookPurgeHook: "${rawUrl}" is not a valid URL.`);
  }
  const loopback = isLoopbackHost(parsed.hostname);
  const isHttp = parsed.protocol === 'http:';
  if (parsed.protocol !== 'https:' && !(isHttp && (loopback || options.allowInsecure))) {
    throw new TypeError(`createWebhookPurgeHook requires an https:// URL (got "${parsed.protocol}//${parsed.host}").`);
  }
  const batchSize = Math.max(1, Math.min(256, Math.floor(options.batchSize ?? WEBHOOK_PURGE_DEFAULT_BATCH)));
  const timeoutMs = Math.max(100, options.timeoutMs ?? WEBHOOK_PURGE_DEFAULT_TIMEOUT_MS);
  const token = options.token?.trim() || undefined;
  const authHeader = options.authHeader?.trim() || undefined;
  const signingSecret = options.signingSecret?.trim() || undefined;
  const policy: EgressPolicy = {
    ...DEFAULT_POLICY,
    allowPrivate: options.allowPrivate ?? loopback,
    allowLinkLocal: false,
    insecure: isHttp,
    connectTimeoutMs: Math.min(timeoutMs, 5_000),
    timeoutMs,
  };

  return async (event) => {
    if (!event.tags.length) return;
    for (let i = 0; i < event.tags.length; i += batchSize) {
      const batch = event.tags.slice(i, i + batchSize);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify({
        appId: event.appId,
        ...(event.tenantId ? { tenantId: event.tenantId } : {}),
        reason: event.reason,
        tags: batch,
        ...(event.tables ? { tables: event.tables } : {}),
        ...(event.customTags ? { customTags: event.customTags } : {}),
        timestamp,
      });
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (token) {
        if (!authHeader || authHeader.toLowerCase() === 'authorization') {
          headers.authorization = `Bearer ${token}`;
        } else {
          headers[authHeader] = token;
        }
      }
      if (signingSecret) {
        const sig = createHmac('sha256', signingSecret).update(`${timestamp}.${body}`).digest('hex');
        headers['x-mistri-timestamp'] = timestamp;
        headers['x-mistri-signature'] = `sha256=${sig}`;
      }
      try {
        if (options.fetch) {
          const res = await options.fetch(parsed.toString(), {
            method: 'POST',
            headers,
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
          void res.body?.cancel?.().catch(() => {});
          if (!res.ok) {
            options.onError?.(new Error(`CDN purge webhook returned HTTP ${res.status}.`), batch);
          }
        } else {
          const reply = await egressRequest(
            parsed,
            {
              method: 'POST',
              headers,
              text: { type: 'application/json', body },
              discard: true,
              kind: 'webhook',
            },
            policy,
          );
          if (reply.status < 200 || reply.status >= 300) {
            options.onError?.(new Error(`CDN purge webhook returned HTTP ${reply.status}.`), batch);
          }
        }
      } catch (error) {
        options.onError?.(error, batch);
      }
    }
  };
}

/**
 * Validate and wire environment-configured CDN edge purge hooks onto a Registry's `PublicPageCache`.
 *
 * Supported env vars:
 * - Generic webhook: `MISTRI_CDN_PURGE_URL`, optional `MISTRI_CDN_PURGE_TOKEN`,
 *   `MISTRI_CDN_PURGE_HEADER`, `MISTRI_CDN_PURGE_SECRET`.
 * - Cloudflare Enterprise `Cache-Tag`: `MISTRI_CLOUDFLARE_ZONE_ID` + `MISTRI_CLOUDFLARE_API_TOKEN`
 *   (fails fast if only one of the pair is set).
 */
export function configurePublicCachePurgeFromEnv(
  registry: Registry,
  env: NodeJS.ProcessEnv = process.env,
  onError?: (error: unknown, tags: readonly string[]) => void,
): () => void {
  const cleanups: Array<() => void> = [];
  const cfZone = env.MISTRI_CLOUDFLARE_ZONE_ID?.trim();
  const cfToken = env.MISTRI_CLOUDFLARE_API_TOKEN?.trim();
  if (Boolean(cfZone) !== Boolean(cfToken)) {
    throw new Error(
      'CDN purge configuration is incomplete: set both MISTRI_CLOUDFLARE_ZONE_ID and MISTRI_CLOUDFLARE_API_TOKEN, or unset both.',
    );
  }
  if (cfZone && cfToken) {
    cleanups.push(
      registerPublicCachePurgeHook(
        registry,
        createCloudflarePurgeHook({ zoneId: cfZone, apiToken: cfToken, ...(onError ? { onError } : {}) }),
      ),
    );
  }
  const webhookUrl = env.MISTRI_CDN_PURGE_URL?.trim();
  if (webhookUrl) {
    const token = env.MISTRI_CDN_PURGE_TOKEN?.trim() || undefined;
    const authHeader = env.MISTRI_CDN_PURGE_HEADER?.trim() || undefined;
    const signingSecret = env.MISTRI_CDN_PURGE_SECRET?.trim() || undefined;
    cleanups.push(
      registerPublicCachePurgeHook(
        registry,
        createWebhookPurgeHook({
          url: webhookUrl,
          ...(token ? { token } : {}),
          ...(authHeader ? { authHeader } : {}),
          ...(signingSecret ? { signingSecret } : {}),
          ...(onError ? { onError } : {}),
        }),
      ),
    );
  }
  return () => {
    for (const stop of cleanups) stop();
  };
}
