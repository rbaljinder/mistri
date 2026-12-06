import { randomUUID } from 'node:crypto';
import { isPromise, isProxy } from 'node:util/types';
import type { TenantContextAssertion, TenantContextRecovery, TenantContextReply } from '../../shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import { BusinessCommandExecutionError } from '../commands/businessCommandExecution.js';
import { captureTenantCommandExecution, type TenantCommandExecutionOptions } from './tenantCommands.js';
import {
  bindPlatformDeploymentContext,
  bindTenantDeploymentContext,
  captureTenantDeployment,
  tenantDeploymentScopeOf,
  type TenantDeployment,
} from './tenantDeployment.js';
import { activeSharedCache, onSharedInvalidation, type SharedCacheHandle } from '../cache/sharedCache.js';
import {
  captureTenantData,
  denyTenant,
  denyTenantFor,
  recordRefusalCause,
  TenantContextError,
  TenantRequestFault,
  tenantIdentifier,
  tenantOptions,
  tenantRecord,
} from '@mistriwork/engine/server/evidence.js';
import { parseTenantSelector, type TenantMembershipEvidence } from './tenantMembership.js';
import { PLATFORM_TENANT_ID, type PlatformMembershipEvidence } from './tenantPlatform.js';
import type { PlatformReadContext } from './tenantPlatformReadRuntime.js';
import { discoveryAdmitterOf, type TenantReadContext } from './tenantReadRuntime.js';
import { verifiedDiscoveryOf } from './tenantBootstrap.js';
import { tenantRuntimeClock } from './tenantRuntimeClock.js';
import { TenantWriteFailure } from './tenantWriteSource.js';
import { refusedFields } from './tenantWriteKindContract.js';
import {
  narrowTenantInvocation,
  tenantInvocationAdmittedAgain,
  tenantInvocationGuard,
  tenantInvocationHeadless,
} from './tenantInvocation.js';
import {
  isSupportEvidence,
  markSupportRefusal,
  TenantSupportActive,
  TenantSupportUnavailable,
  type SupportAdmission,
  type SupportMembershipEvidence,
  type SupportTarget,
} from './tenantSupportLease.js';
import type { SupportReadContext } from './tenantSupportReadRuntime.js';
import { requireFreshAdmission } from './tenantAdmissionCache.js';
import { tenantHostIntentOf } from '../http/tenantHosts.js';
import { tenantAnswerProvenByCommit, tenantAnswerProvenByFence } from './tenantRequestRuntime.js';
import { platformAnswerProvenByCommit, platformAnswerProvenByFence } from './tenantPlatformCommands.js';

interface DiscoveryLeaseEnterer<Request> {
  openFromDiscovery(request: Request, selectors: readonly string[], discovered: object): Promise<TenantContextReply>;
  resumeFromDiscovery(
    request: Request,
    selectors: readonly string[],
    input: { tabId: string },
    discovered: object,
  ): Promise<TenantContextReply>;
}
const discoveryEnterers = new WeakMap<object, DiscoveryLeaseEnterer<unknown>>();
export const discoveryLeaseEntererOf = <Request>(contexts: object): DiscoveryLeaseEnterer<Request> | undefined =>
  discoveryEnterers.get(contexts) as DiscoveryLeaseEnterer<Request> | undefined;

interface TenantContextsOptions<Request> {
  readonly deployment: TenantDeployment<Request>;
  readonly verifySessionInstance: (request: Request) => VerifiedSessionInstance | null | Promise<VerifiedSessionInstance | null>;
  /** The support owner's fence. Without it no support lease can be opened. */
  readonly support?: SupportAdmission<Request>;
  readonly now?: () => number;
  readonly maxContexts?: number;
  readonly maxLifetimeMs?: number;
  /** Retain authority identity, not usable access, for sleeping/offline tabs. */
  readonly maxDormantMs?: number;
  /** How long a context its page let go waits for that tab's next page (RELEASE_GRACE). */
  readonly releaseGraceMs?: number;
  /** Optional explicit shared L2 + Pub/Sub handle (defaults to the process-wide configured shared cache). */
  readonly sharedCache?: SharedCacheHandle;
}
/** Private host result; HTTP keeps its existing body and echoes verified owner
 * headers rather than exposing another universal transport envelope. */
interface TenantContextResult<T> {
  readonly context: TenantContextReply;
  readonly value: T;
}
/* Availability is a command family as prepare is, with prepare's options and failure classes; it is named apart
   only because it acts on nothing, so a fenced answer needs no second admission (below). */
type Family = 'read' | 'preview' | 'write' | 'availability' | 'prepare' | 'execute' | 'status' | 'draft' | 'stage' | 'proposals';
const commandFamily = (family: Family): boolean =>
  family === 'availability' ||
  family === 'prepare' ||
  family === 'execute' ||
  family === 'status' ||
  family === 'draft' ||
  family === 'stage' ||
  family === 'proposals';
/** A tab holds one lease: a tenant's, the platform realm's, or a support
 * session's inside one dealer. A support lease reads that dealer's rows through
 * its own read family, every read ledgered before a body is released; it acts
 * on nothing, so every other family refuses it with TenantSupportUnavailable,
 * and it never switches, renews or nests; its owner opens, resumes and ends it. */
type Principal = TenantMembershipEvidence | PlatformMembershipEvidence | SupportMembershipEvidence;
type Target = { readonly realm: 'tenant'; readonly selectors: readonly string[] } | { readonly realm: 'platform' } | SupportTarget;
interface Lease {
  readonly token: string;
  readonly realm: 'tenant' | 'platform' | 'support';
  readonly principal: Principal;
  window: LeaseWindow;
  receipt?: { readonly expectedRevision: number; readonly window: LeaseWindow };
  active: boolean;
  readonly pending: Set<Promise<void>>;
}
interface LeaseWindow {
  readonly revision: number;
  readonly expiresAt: number;
}
interface Tab {
  readonly id: string;
  readonly accountId: string;
  readonly sessionId: string;
  sessionExpiresAt: number;
  expiresAt: number;
  lease?: Lease;
  switching?: Promise<void>;
  /** Let go by its page (pagehide): kept only RELEASE_GRACE, for the same tab's next page to resume. */
  released?: boolean;
}
/* How long a released context waits for its tab's next page: a reload, or a
   link followed in the same tab, resumes it rather than opening another. */
const RELEASE_GRACE = 15_000;
const MOST_RELEASE_GRACE = 60_000;
type LeaseCode = 'tenant_lease_stale' | 'tenant_lease_expired';
export class TenantLeaseError extends TenantContextError {
  constructor(override readonly code: LeaseCode) {
    super();
    this.name = 'TenantLeaseError';
    this.message = 'The selected tenant lease must be renewed before continuing.';
  }
}
/**
 * Every one of an account's contexts is in use, a request in flight on each,
 * so none could be let go for a new page. Its own code and sentence, not the
 * opaque denial: it says nothing about the caller's authority, only that the
 * account is busy, and the operator hears it (tenantHttp.ts reports it).
 */
export class TenantContextsBusy extends TenantContextError {
  override readonly code: string = 'too_many_contexts';
  constructor() {
    super();
    this.name = 'TenantContextsBusy';
    this.message = 'Every tenant context this account holds is busy. Finish or close another tab, then try again.';
  }
}
const leaseFailures = new WeakMap<Error, LeaseCode>();
/* A command or write refused because this server holds no such context — a restart forgot it — before anything ran.
   Without the mark it answered as a denial of the person's role (403 forbidden), and the page said so; a read refused
   the same way already answers tenant_context_unavailable, so the mark tells the caller nothing a read does not. */
const lostContexts = new WeakSet<Error>();
/** A command's or write's refusal that names a context this server does not hold, refused before anything ran. */
function tenantContextLost(error: unknown): boolean {
  return error instanceof Error && lostContexts.has(error);
}
/** A write refused before it ran: its refusal, its outcome, and what a delete or a revert says it did not do. */
export function refusedWriteBody(path: string, refusal: { readonly code: string; readonly message: string }, outcome: string) {
  const side = path === '/api/delete' ? { deleted: false } : path === '/api/revert' ? { reverted: false } : {};
  return { error: refusal.message, code: refusal.code, outcome, ...side };
}
/** A write or renewal whose context this server no longer holds (a restart forgot it) and that ran nothing: refused as the
 * context, never as the person's role, so the page can enter again (while retired login instances still lock). */
export function lostContext(
  error: unknown,
  path: string,
): ReturnType<typeof refusedWriteBody> | { error: string; code: string; lost: true } | undefined {
  if (!tenantContextLost(error)) return undefined;
  if (path.endsWith('/renew') && error instanceof TenantContextError) return { error: error.message, code: error.code, lost: true };
  return error instanceof BusinessCommandExecutionError || error instanceof TenantWriteFailure
    ? refusedWriteBody(path, new TenantContextError(), error.outcome)
    : undefined;
}
/** Preserve the operation family's outcome/class while exposing only a safe
 * lease category. Never infer it from a provider's arbitrary error properties. */
export function tenantLeaseFailureCode(error: unknown): LeaseCode | undefined {
  return error instanceof TenantLeaseError ? error.code : error instanceof Error ? leaseFailures.get(error) : undefined;
}
function token(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) denyTenant();
}
const platformEvidence = (value: Principal): value is PlatformMembershipEvidence =>
  (value as PlatformMembershipEvidence).realm === 'platform';
const supportEvidence = (value: Principal): value is SupportMembershipEvidence => (value as SupportMembershipEvidence).realm === 'support';
/** The same admission, in the same realm: evidence of two realms never matches. */
function same(a: Principal, b: Principal): boolean {
  const common =
    a.appId === b.appId &&
    a.accountId === b.accountId &&
    a.source.id === b.source.id &&
    a.source.connection === b.source.connection &&
    a.deployment === b.deployment &&
    a.membershipId === b.membershipId &&
    a.membershipVersion === b.membershipVersion &&
    a.roles.length === b.roles.length &&
    a.roles.every((role) => b.roles.includes(role));
  if (supportEvidence(a) || supportEvidence(b)) {
    return (
      supportEvidence(a) &&
      supportEvidence(b) &&
      common &&
      a.tenantId === b.tenantId &&
      a.supportId === b.supportId &&
      a.tenantVersion === b.tenantVersion &&
      a.parentId === b.parentId &&
      a.parentVersion === b.parentVersion &&
      a.platformVersion === b.platformVersion &&
      a.validUntil === b.validUntil
    );
  }
  if (platformEvidence(a) || platformEvidence(b)) {
    return platformEvidence(a) && platformEvidence(b) && common && a.platformVersion === b.platformVersion;
  }
  return common && a.tenantId === b.tenantId && a.tenantVersion === b.tenantVersion;
}
function delivered<T>(value: T | Promise<T>): T | Promise<T> {
  return isPromise(value)
    ? (Promise.prototype.then.call(
        value,
        (value: T) => captureTenantData(value),
        // A verifier whose store did not answer refuses as unavailable (503); this kept only that it refused (403).
        (error: unknown) => denyTenantFor(error),
      ) as Promise<T>)
    : captureTenantData(value);
}
function assertion(input: TenantContextAssertion): TenantContextAssertion {
  const value = captureTenantData(input);
  tenantRecord(value, ['tabId', 'expectedContext', 'expectedRevision']);
  token(value.tabId);
  token(value.expectedContext);
  if (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1) return denyTenant();
  return value;
}
/** Capture a target before any wait: a tenant by its one canonical selector, or the platform realm. */
function captureTarget(target: Target): Target {
  if (target.realm === 'platform') return { realm: 'platform' };
  if (target.realm === 'support') {
    const value = captureTenantData(target);
    tenantRecord(value, ['realm', 'tenantId', 'supportId']);
    tenantIdentifier(value.supportId, 1024);
    return { realm: 'support', tenantId: parseTenantSelector([value.tenantId as string]), supportId: value.supportId };
  }
  const selectors = captureTenantData(target.selectors);
  parseTenantSelector(selectors);
  return { realm: 'tenant', selectors };
}
/** The tenant a lease names: its own, the dealer a support session is inside,
 * or the platform realm's reserved `@platform`. */
const tenantOf = (lease: Lease): string =>
  lease.realm === 'platform' ? PLATFORM_TENANT_ID : (lease.principal as TenantMembershipEvidence | SupportMembershipEvidence).tenantId;
const targetOf = (lease: Lease): Target =>
  lease.realm === 'platform'
    ? { realm: 'platform' }
    : lease.realm === 'support'
      ? {
          realm: 'support',
          tenantId: (lease.principal as SupportMembershipEvidence).tenantId,
          supportId: (lease.principal as SupportMembershipEvidence).supportId,
        }
      : { realm: 'tenant', selectors: [(lease.principal as TenantMembershipEvidence).tenantId] };

/** Private per-tab admission, not a tenant cookie or another deployment owner.
 * Switching retires one lease and drains whole operations; other tabs and the
 * shared source pair stay live. Authentication remains independently verified.
 * A tab's lease is a tenant's or the platform realm's; switching between the
 * two is a switch like any other, and a platform lease only reads: the
 * platform realm writes through its commands, never generic Save or Undo. */
export function createTenantContexts<Request>(options: TenantContextsOptions<Request>) {
  const raw = tenantOptions(options, [
    'deployment',
    'verifySessionInstance',
    'support',
    'now',
    'maxContexts',
    'maxLifetimeMs',
    'maxDormantMs',
    'releaseGraceMs',
    'sharedCache',
  ]);
  const deployment = captureTenantDeployment(raw.deployment as TenantDeployment<Request>);
  const explicitSharedCache = raw.sharedCache as SharedCacheHandle | undefined;
  const deploymentScope = tenantDeploymentScopeOf(deployment);
  const l2 = (): SharedCacheHandle | undefined => explicitSharedCache ?? activeSharedCache();
  if (
    typeof raw.verifySessionInstance !== 'function' ||
    isProxy(raw.verifySessionInstance) ||
    (raw.now !== undefined && (typeof raw.now !== 'function' || isProxy(raw.now)))
  )
    return denyTenant();
  const verify = raw.verifySessionInstance as TenantContextsOptions<Request>['verifySessionInstance'];
  let supportAdmit: SupportAdmission<Request>['admit'] | undefined;
  let supportHolds: SupportAdmission<Request>['holds'] | undefined;
  if (raw.support !== undefined) {
    const owner = tenantOptions(raw.support, ['admit', 'holds']);
    const admit = owner.admit,
      holds = owner.holds;
    if (typeof admit !== 'function' || isProxy(admit) || typeof holds !== 'function' || isProxy(holds)) return denyTenant();
    supportAdmit = admit as SupportAdmission<Request>['admit'];
    supportHolds = holds as SupportAdmission<Request>['holds'];
  }
  const now = tenantRuntimeClock((raw.now ?? Date.now) as () => number);
  const envMax = process.env.MISTRI_MAX_TENANT_CONTEXTS?.trim();
  const defaultMax =
    envMax && /^[1-9]\d*$/.test(envMax) && Number.isSafeInteger(Number(envMax)) ? Math.min(16_384, Math.max(1, Number(envMax))) : 16_384;
  const maximum = raw.maxContexts ?? defaultMax,
    lifetime = raw.maxLifetimeMs ?? 300_000,
    dormant = raw.maxDormantMs ?? 1_800_000;
  const grace = raw.releaseGraceMs ?? RELEASE_GRACE;
  if (typeof grace !== 'number' || !Number.isSafeInteger(grace) || grace < 0 || grace > MOST_RELEASE_GRACE) return denyTenant();
  if (
    typeof maximum !== 'number' ||
    !Number.isSafeInteger(maximum) ||
    maximum < 1 ||
    maximum > 16_384 ||
    typeof lifetime !== 'number' ||
    !Number.isSafeInteger(lifetime) ||
    lifetime < 1 ||
    lifetime > 300_000 ||
    typeof dormant !== 'number' ||
    !Number.isSafeInteger(dormant) ||
    dormant < 0 ||
    dormant > 1_800_000
  )
    return denyTenant();
  const tabs = new Map<string, Tab>(),
    accountTabs = new Map<string, Set<Tab>>(),
    sessionHashTabs = new Map<string, Set<Tab>>(),
    tabSessionHashes = new WeakMap<Tab, string>(),
    unindexedTabs = new Set<Tab>(),
    releasedTabs = new Set<Tab>(),
    pending = new Set<Promise<void>>();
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
  // Bound one account's share of the default deployment tab budget; a lower
  // global ceiling still wins. Sessions and tenant/platform realms share it.
  // At the bound the account's oldest idle context makes way (open, below).
  const accountMaximum = Math.min(32, maximum),
    accountOpenings = new Map<string, number>();
  let retired = false,
    opening = 0,
    retirement: Promise<void> | undefined;
  const active = () => {
    if (retired) denyTenant();
  };
  const clock = () => {
    active();
    const value = now();
    active();
    return value;
  };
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
    if (retired || !payload || typeof payload !== 'object') return;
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
    if (retired || !payload || typeof payload !== 'object') return;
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
    if (retired || !deploymentScope) return existing;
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
      if (retired || rawEntry === undefined) return undefined;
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
        retired ||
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
  const tracked = <T>(run: () => Promise<T>): Promise<T> => {
    try {
      active();
    } catch {
      return Promise.reject(new TenantWriteFailure('not_applied'));
    }
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    pending.add(held);
    const result = (async () => {
      try {
        return await run();
      } finally {
        pending.delete(held);
        finish();
      }
    })();
    void result.catch(() => {});
    return result;
  };
  const control = <T>(run: () => Promise<T>): Promise<T> =>
    tracked(run).catch((error) => {
      if (error instanceof TenantLeaseError || error instanceof TenantSupportUnavailable || error instanceof TenantContextsBusy)
        throw error;
      // An open, switch or renewal the database did not answer decided nothing: unavailable, not a denial.
      return denyTenantFor(error);
    });
  /** A request naming this tab's support lease, by its own tab and context. */
  const onSupport = (tab: Tab | undefined, expectedContext: string) =>
    tab?.lease?.realm === 'support' && tab.lease.token === expectedContext;
  const session = async (request: Request): Promise<VerifiedSessionInstance> => {
    clock();
    const returned = delivered(verify(request)),
      value = isPromise(returned) ? await returned : returned;
    const instant = clock();
    tenantRecord(value, ['identity', 'sessionId', 'expiresAt']);
    tenantRecord(value.identity, ['id', 'who', 'role']);
    tenantIdentifier(value.identity.id, 1024);
    tenantIdentifier(value.sessionId, 1024);
    if (
      typeof value.identity.who !== 'string' ||
      (value.identity.role !== undefined && typeof value.identity.role !== 'string') ||
      typeof value.expiresAt !== 'number' ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= instant
    )
      return denyTenant();
    return value as unknown as VerifiedSessionInstance;
  };
  const belongs = (tab: Tab, proof: VerifiedSessionInstance) => {
    if (tab.accountId !== proof.identity.id || tab.sessionId !== proof.sessionId) denyTenant();
    tab.sessionExpiresAt = Math.min(tab.sessionExpiresAt, proof.expiresAt);
  };
  const generation = (tab: Tab, lease: Lease, principal?: Principal) => {
    const instant = clock();
    if (
      !lease.active ||
      tab.lease !== lease ||
      tab.switching ||
      instant >= tab.sessionExpiresAt ||
      /* A context its page let go serves that page's last requests, and nothing after its grace. */
      (tab.released && instant >= tab.expiresAt) ||
      (principal && (!same(lease.principal, principal) || principal.validUntil <= instant))
    )
      return denyTenant();
    return instant;
  };
  const live = (tab: Tab, lease: Lease, window = lease.window, principal?: Principal) => {
    if (generation(tab, lease, principal) >= window.expiresAt) throw new TenantLeaseError('tenant_lease_expired');
  };
  const retained = (tab: Tab, lease: Lease) => {
    if (generation(tab, lease) >= tab.expiresAt) return denyTenant();
  };
  const retainUntil = (tab: Tab, window: LeaseWindow) =>
    Math.min(Number.MAX_SAFE_INTEGER, window.expiresAt + dormant, tab.sessionExpiresAt);
  /* Every answer on a lease carries the same reply until its window moves:
     a tab, a lease and a window are all fixed once made (a renewal makes a
     new window), so the reply is built once per window and answered again
     only to the tab and lease it was built for. */
  const replies = new WeakMap<LeaseWindow, { readonly tab: Tab; readonly lease: Lease; readonly value: TenantContextReply }>();
  const reply = (tab: Tab, lease: Lease, window = lease.window): TenantContextReply => {
    const held = replies.get(window);
    if (held && held.tab === tab && held.lease === lease) return held.value;
    const value = captureTenantData({
      tabId: tab.id,
      context: lease.token,
      appId: lease.principal.appId,
      accountId: tab.accountId,
      tenantId: tenantOf(lease),
      ...(lease.realm === 'tenant' ? {} : { realm: lease.realm }),
      ...(lease.realm === 'support' ? { supportId: (lease.principal as SupportMembershipEvidence).supportId } : {}),
      ...window,
    });
    replies.set(window, { tab, lease, value });
    return value;
  };
  const candidate = async (
    request: Request,
    target: Target,
    initial?: { started?: number; proof?: VerifiedSessionInstance; discovered?: object },
  ) => {
    // The window set here is bounded by the evidence: never evidence kept from an earlier request.
    const admitted = requireFreshAdmission(request);
    try {
      return await admittedCandidate(request, target, initial);
    } finally {
      admitted();
    }
  };
  const admittedCandidate = async (
    request: Request,
    target: Target,
    initial?: { started?: number; proof?: VerifiedSessionInstance; discovered?: object },
  ) => {
    const started = initial?.started ?? clock();
    if (started > Number.MAX_SAFE_INTEGER - lifetime) return denyTenant();
    /* A tenant's own host admits its tenant alone, never a realm: the HTTP layer refuses the rest already, and this
       is the same rule where the lease is made, so no other caller can open one past it. */
    const onHost = tenantHostIntentOf(request);
    if (onHost && (target.realm !== 'tenant' || target.selectors.length !== 1 || target.selectors[0] !== onHost.tenant))
      return denyTenant();
    const proof = initial?.proof ?? (await session(request));
    let sessionExpiry = proof.expiresAt;
    if (target.realm === 'support') {
      // The support owner's fence, twice around a final session check, as a
      // tenant's issuer is: only evidence it minted, for this account.
      if (!supportAdmit) return denyTenant();
      const first = await supportAdmit(request, target);
      if (!isSupportEvidence(first) || first.accountId !== proof.identity.id || clock() >= started + lifetime) return denyTenant();
      const finalSession = await session(request);
      if (finalSession.identity.id !== proof.identity.id || finalSession.sessionId !== proof.sessionId) return denyTenant();
      const principal = await supportAdmit(request, target);
      if (!isSupportEvidence(principal) || !same(first, principal)) return denyTenant();
      const instant = clock(),
        expiresAt = Math.min(started + lifetime, principal.validUntil, sessionExpiry, finalSession.expiresAt);
      if (instant < principal.verifiedAt || instant >= expiresAt) return denyTenant();
      return {
        proof: finalSession,
        principal: principal as Principal,
        expiresAt,
        sessionExpiresAt: Math.min(sessionExpiry, finalSession.expiresAt),
      };
    }
    const guard = tenantInvocationGuard<Principal>(
      (member) => {
        if (clock() >= started + lifetime || member.accountId !== proof.identity.id) denyTenant();
      },
      async () => {
        const current = await session(request);
        if (current.identity.id !== proof.identity.id || current.sessionId !== proof.sessionId) return denyTenant();
        sessionExpiry = Math.min(sessionExpiry, current.expiresAt);
      },
    );
    if (initial?.discovered && target.realm === 'tenant') {
      const verified = verifiedDiscoveryOf(initial.discovered);
      const admitter = discoveryAdmitterOf(deployment);
      const tenantId = parseTenantSelector(target.selectors);
      const record = verified?.records.find((item) => item.tenantId === tenantId && item.accountId === proof.identity.id);
      if (verified && admitter && record) {
        const principal = (await admitter(request, record, verified.verifiedAt, guard as Parameters<typeof admitter>[3])) as Principal;
        const finalSession = await session(request);
        if (finalSession.identity.id !== proof.identity.id || finalSession.sessionId !== proof.sessionId) return denyTenant();
        const instant = clock(),
          expiresAt = Math.min(started + lifetime, principal.validUntil, sessionExpiry, finalSession.expiresAt);
        if (instant < principal.verifiedAt || instant >= expiresAt) return denyTenant();
        return {
          proof: finalSession,
          principal,
          expiresAt,
          sessionExpiresAt: Math.min(sessionExpiry, finalSession.expiresAt),
        };
      }
    }
    // Admission in the target's own realm: a tenant's issuer, or the platform's.
    const admit = (narrowed: typeof guard): Promise<Principal> =>
      target.realm === 'platform'
        ? deployment.withPlatformContext(request, (context) => context.principal, narrowed)
        : deployment.withContext(request, target.selectors, (context) => context.principal, narrowed);
    // Compared with the second admission's only, and released by none: that admission's snapshot is its fence.
    const first = await admit(tenantInvocationAdmittedAgain(guard));
    const finalSession = await session(request);
    if (finalSession.identity.id !== proof.identity.id || finalSession.sessionId !== proof.sessionId) return denyTenant();
    const principal = await admit(
      tenantInvocationHeadless(
        narrowTenantInvocation<Principal>(guard, (member) => {
          if (!same(first, member)) denyTenant();
        }),
      ),
    );
    const instant = clock(),
      expiresAt = Math.min(started + lifetime, first.validUntil, principal.validUntil, sessionExpiry, finalSession.expiresAt);
    if (instant < principal.verifiedAt || instant >= expiresAt) return denyTenant();
    return { proof: finalSession, principal, expiresAt, sessionExpiresAt: Math.min(sessionExpiry, finalSession.expiresAt) };
  };
  const leaseFor = (value: Awaited<ReturnType<typeof candidate>>, realm: Lease['realm']): Lease => ({
    token: randomUUID(),
    realm,
    principal: value.principal,
    window: Object.freeze({ expiresAt: value.expiresAt, revision: 1 }),
    active: true,
    pending: new Set(),
  });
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
  const execute = <T, A>(
    family: Family,
    request: Request,
    inputSelectors: readonly string[],
    inputAssertion: TenantContextAssertion,
    input: A,
    run: (
      bound: ReturnType<typeof bindTenantDeploymentContext<Request>>,
      selectors: readonly string[],
      captured: A,
      options: TenantCommandExecutionOptions | undefined,
      lease: TenantContextReply,
    ) => Promise<T>,
    options?: TenantCommandExecutionOptions,
  ): Promise<TenantContextResult<T>> => {
    let completed = false,
      entered = false,
      lost = false,
      invalidInput = false,
      leaseProblem: LeaseCode | undefined,
      commandOptions: ReturnType<typeof captureTenantCommandExecution> | undefined;
    return tracked(async () => {
      let captured: A;
      try {
        captured = captureTenantData(input);
        if (commandFamily(family)) commandOptions = captureTenantCommandExecution(options ?? {});
      } catch (error) {
        invalidInput = true;
        throw error;
      }
      const selectors = captureTenantData(inputSelectors),
        selected = parseTenantSelector(selectors),
        expected = assertion(inputAssertion);
      const tab = await resolveTabForAssertion(expected),
        lease = tab?.lease;
      // A support session reads its dealer's rows through its own read family,
      // which runs on the support owner's evidence and whose caller ledgers the
      // read before releasing a body. Everything that acts — Save, New, Delete,
      // Undo, a command — is refused here. The trail itself is built and proven
      // (tenantWriteKindSupport.ts); what is missing is this door, not the
      // record, so refusing is the only honest answer while nothing carries
      // support evidence into a write. A read never reaches this shared body: the transport
      // routes one by the lease's realm, because only it can ledger the read
      // once the body is in hand. One arriving here would be a read nothing
      // ledgered, so it is refused rather than quietly served.
      if (onSupport(tab, expected.expectedContext)) throw new TenantSupportUnavailable();
      // A tenant operation runs only on a tenant's lease; a platform lease reads through its own owner.
      if (!tab || !lease || lease.realm !== 'tenant' || expected.expectedContext !== lease.token || selected !== tenantOf(lease)) {
        lost = true;
        return denyTenant();
      }
      // Capture before authentication yields. A later renewal neither grants
      // this request a later deadline nor invalidates its admitted revision.
      const window = lease.window,
        matchingRevision = expected.expectedRevision === window.revision;
      const current = (principal?: TenantMembershipEvidence) => {
        try {
          live(tab, lease, window, principal);
        } catch (error) {
          leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
          throw error;
        }
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        const proof = await session(request);
        belongs(tab, proof);
        generation(tab, lease);
        if (!matchingRevision) throw new TenantLeaseError('tenant_lease_stale');
        current();
        if (proof.expiresAt < window.expiresAt) return denyTenant();
        const guard = tenantInvocationGuard(
          (member) => current(member),
          async (member) => {
            const verified = await session(request);
            belongs(tab, verified);
            current(member);
            if (verified.expiresAt < window.expiresAt) return denyTenant();
          },
        );
        const bound = bindTenantDeploymentContext(deployment, guard);
        entered = true;
        const returned = await run(bound, selectors, captured, commandOptions?.options, reply(tab, lease, window));
        completed = true;
        const value = captureTenantData(returned);
        const released = await session(request);
        belongs(tab, released);
        current();
        if (released.expiresAt < window.expiresAt) return denyTenant();
        // Fresh member evidence after final authentication, without allowing a
        // changed membership to reinterpret this already selected generation.
        // A read has it already: its runtime's release fence ran this lease's
        // own guard (this session, the generation, `same` evidence) and then
        // observed the membership in a fresh snapshot, after its last read.
        // Admitting again would only repeat both. Everything that acts is
        // fenced again here.
        // A committed write's answer is not: its transaction held the membership from BEGIN to COMMIT (tenantRequestRuntime.ts).
        // Nor is availability's, which acts on nothing: it is advice read in one snapshot, and its runtime's release
        // fence ran this lease's guard and observed the membership after it, as a read's does. Asking again was
        // a second admitted context and a third membership snapshot on every record page.
        if (family !== 'read' && !tenantAnswerProvenByCommit(request) && !(family === 'availability' && tenantAnswerProvenByFence(request)))
          await deployment.withContext(request, selectors, () => undefined, tenantInvocationHeadless(guard));
        current();
        return captureTenantData({ context: reply(tab, lease, window), value });
      } finally {
        lease.pending.delete(held);
        finish();
      }
    })
      .catch((error) => {
        leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
        // Refused before anything ran: never an unknown outcome.
        const supported = error instanceof TenantSupportUnavailable;
        const tagged = <T extends Error>(failure: T): T => {
          if (leaseProblem) leaseFailures.set(failure, leaseProblem);
          if (lost && !entered) lostContexts.add(failure);
          if (supported) markSupportRefusal(failure, error as TenantSupportUnavailable);
          return failure;
        };
        if (commandFamily(family)) {
          if (error instanceof BusinessCommandExecutionError) throw tagged(error);
          /* An execute whose lease was refused at the door (a renewal landed between the page's prepare and
             execute), or whose context this server does not hold (a restart forgot it), ran nothing, so it says
             not_applied: the page may renew or re-enter and send the same envelope once more. A status check stays
             unknown: what it answers for is the command, which may have run before. */
          const door = !entered && (leaseProblem !== undefined || lost) && family !== 'status';
          throw tagged(
            recordRefusalCause(
              new BusinessCommandExecutionError(
                invalidInput ? 'invalid_input' : 'forbidden',
                family !== 'prepare' && family !== 'availability' && !supported && !door ? 'unknown' : 'not_applied',
              ),
              error,
            ),
          );
        }
        if (family === 'write' || family === 'preview') {
          const outcome =
            (completed && family === 'write') || (error instanceof TenantWriteFailure && error.outcome === 'unknown')
              ? 'unknown'
              : 'not_applied';
          /* The App's rules refusing the record travel on, by field name and fixed sentence (tenantWriteFailed):
             without them the transport could only answer a person's fixable draft as a denial. */
          throw tagged(
            recordRefusalCause(new TenantWriteFailure(outcome, outcome === 'not_applied' ? refusedFields(error) : undefined), error),
          );
        }
        if (supported) throw error;
        if (leaseProblem) throw new TenantLeaseError(leaseProblem);
        // The request's own fault, with the context revalidated (tenantReadRuntime.ts): the lease stands.
        if (error instanceof TenantRequestFault) throw error;
        /* Classified, not flattened: a database that could not answer stays
         unavailable (a 503 the browser retries), where a flat denial told it
         the tenant context was gone. The reason stays for the operator. */
        return denyTenantFor(error);
      })
      .finally(() => commandOptions?.close());
  };
  /** The platform lease's one family: a read, with the same revision, lifetime,
   * session bracketing and fresh final evidence as a tenant's read. */
  const readPlatform = <T>(
    request: Request,
    inputAssertion: TenantContextAssertion,
    run: (context: PlatformReadContext, lease: TenantContextReply) => T | Promise<T>,
  ): Promise<TenantContextResult<T>> => {
    let leaseProblem: LeaseCode | undefined;
    return tracked(async () => {
      const expected = assertion(inputAssertion);
      const tab = await resolveTabForAssertion(expected),
        lease = tab?.lease;
      if (onSupport(tab, expected.expectedContext)) throw new TenantSupportUnavailable();
      if (!tab || !lease || lease.realm !== 'platform' || expected.expectedContext !== lease.token) return denyTenant();
      const window = lease.window,
        matchingRevision = expected.expectedRevision === window.revision;
      const current = (principal?: PlatformMembershipEvidence) => {
        try {
          live(tab, lease, window, principal);
        } catch (error) {
          leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
          throw error;
        }
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        const proof = await session(request);
        belongs(tab, proof);
        generation(tab, lease);
        if (!matchingRevision) throw new TenantLeaseError('tenant_lease_stale');
        current();
        if (proof.expiresAt < window.expiresAt) return denyTenant();
        const guard = tenantInvocationGuard<PlatformMembershipEvidence>(
          (member) => current(member),
          async (member) => {
            const verified = await session(request);
            belongs(tab, verified);
            current(member);
            if (verified.expiresAt < window.expiresAt) return denyTenant();
          },
        );
        const value = captureTenantData(
          await deployment.withPlatformContext(request, (context) => run(context, reply(tab, lease, window)), guard),
        );
        const released = await session(request);
        belongs(tab, released);
        current();
        if (released.expiresAt < window.expiresAt) return denyTenant();
        // Nothing more is asked of the source: the runtime's release fence ran
        // this lease's own guard (this session, the generation, `same`
        // evidence) and then observed the membership in a fresh snapshot,
        // after its last read, as a tenant's read does. Observing it once more
        // in a snapshot of its own would only repeat both.
        current();
        return captureTenantData({ context: reply(tab, lease, window), value });
      } finally {
        lease.pending.delete(held);
        finish();
      }
    }).catch((error) => {
      if (error instanceof TenantSupportUnavailable) throw error;
      leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
      if (leaseProblem) throw new TenantLeaseError(leaseProblem);
      // Classified as a tenant's read is (above): a database that could not answer is a 503, not a denial.
      return denyTenantFor(error);
    });
  };
  /** A support session's one family: a read inside the dealer it entered, with
   * the same revision, lifetime, session bracketing and fresh final evidence as
   * a tenant's read. It runs on the support owner's own evidence, which this
   * family never mints — the fence that admitted the session is the support row
   * itself. The session may look; nothing here acts, and the caller ledgers the
   * read before it releases a body. */
  const readSupport = <T>(
    request: Request,
    inputSelectors: readonly string[],
    inputAssertion: TenantContextAssertion,
    run: (context: SupportReadContext) => T | Promise<T>,
  ): Promise<TenantContextResult<T>> => {
    let leaseProblem: LeaseCode | undefined;
    return tracked(async () => {
      const selectors = captureTenantData(inputSelectors),
        selected = parseTenantSelector(selectors);
      const expected = assertion(inputAssertion);
      const tab = tabs.get(expected.tabId),
        lease = tab?.lease;
      // The named dealer must be the one this session entered: a support lease
      // reads that tenant's rows and no other's.
      if (!tab || !lease || lease.realm !== 'support' || expected.expectedContext !== lease.token || selected !== tenantOf(lease))
        return denyTenant();
      const principal = lease.principal as SupportMembershipEvidence;
      const window = lease.window,
        matchingRevision = expected.expectedRevision === window.revision;
      const current = (member?: SupportMembershipEvidence) => {
        try {
          live(tab, lease, window, member);
        } catch (error) {
          leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
          throw error;
        }
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        const proof = await session(request);
        belongs(tab, proof);
        generation(tab, lease);
        if (!matchingRevision) throw new TenantLeaseError('tenant_lease_stale');
        current();
        if (proof.expiresAt < window.expiresAt) return denyTenant();
        const guard = tenantInvocationGuard<SupportMembershipEvidence>(
          (member) => current(member),
          async (member) => {
            const verified = await session(request);
            belongs(tab, verified);
            current(member);
            if (verified.expiresAt < window.expiresAt) return denyTenant();
          },
        );
        const value = captureTenantData(await deployment.withSupportContext(request, principal, run, guard));
        const released = await session(request);
        belongs(tab, released);
        current();
        if (released.expiresAt < window.expiresAt) return denyTenant();
        // Nothing more is asked of the source: the support read runtime's
        // release fence ran this lease's own guard and observed the support
        // lease in a fresh snapshot after its last read, as tenant and platform
        // reads do.
        current();
        return captureTenantData({ context: reply(tab, lease, window), value });
      } finally {
        lease.pending.delete(held);
        finish();
      }
    }).catch((error) => {
      leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
      if (leaseProblem) throw new TenantLeaseError(leaseProblem);
      // Its runtime classifies (tenantSupportReadRuntime.ts); flattened here, a busy database still read as a denial.
      return denyTenantFor(error);
    });
  };
  /** A command or a generic edit on this tab's platform lease: a read's
   * revision, lifetime and session bracketing, with a command's option capture
   * and failure classes, or a write's as a tenant's are. */
  const commandPlatform = <T>(
    family: 'availability' | 'prepare' | 'execute' | 'status' | 'write' | 'preview',
    request: Request,
    inputAssertion: TenantContextAssertion,
    input: unknown,
    run: (
      bound: ReturnType<typeof bindPlatformDeploymentContext<Request>>,
      captured: unknown,
      options?: TenantCommandExecutionOptions,
    ) => Promise<T>,
    options?: TenantCommandExecutionOptions,
  ): Promise<TenantContextResult<T>> => {
    const editing = family === 'write' || family === 'preview';
    let leaseProblem: LeaseCode | undefined,
      invalidInput = false,
      entered = false,
      lost = false,
      completed = false,
      commandOptions: ReturnType<typeof captureTenantCommandExecution> | undefined;
    return tracked(async () => {
      let captured: unknown;
      try {
        captured = captureTenantData(input);
        if (!editing) commandOptions = captureTenantCommandExecution(options ?? {});
      } catch (error) {
        invalidInput = true;
        throw error;
      }
      const expected = assertion(inputAssertion);
      const tab = await resolveTabForAssertion(expected),
        lease = tab?.lease;
      // Platform commands and edits never run under support, not even later.
      if (onSupport(tab, expected.expectedContext)) throw new TenantSupportUnavailable();
      if (!tab || !lease || lease.realm !== 'platform' || expected.expectedContext !== lease.token) {
        lost = true;
        return denyTenant();
      }
      const window = lease.window,
        matchingRevision = expected.expectedRevision === window.revision;
      const current = (principal?: PlatformMembershipEvidence) => {
        try {
          live(tab, lease, window, principal);
        } catch (error) {
          leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
          throw error;
        }
      };
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        const proof = await session(request);
        belongs(tab, proof);
        generation(tab, lease);
        if (!matchingRevision) throw new TenantLeaseError('tenant_lease_stale');
        current();
        if (proof.expiresAt < window.expiresAt) return denyTenant();
        // The tab check above is not enough: a live support session anywhere on
        // this account refuses the platform realm's commands, so an operator
        // inside a dealer cannot act as the platform in another tab at the same
        // time. The owner's answer fails closed, and it is asked only once a
        // genuine platform lease and login have been proved, so an unauthorized
        // caller never reaches its transaction.
        // A generic edit is held the same way: it acts as the platform too.
        // Availability is not asked: it acts on nothing, and the command it
        // advises on meets this refusal when it runs. The answer is a writer
        // transaction of its own, which put forty-odd statements and the one
        // writer in front of every record a lender opened.
        if (family !== 'availability' && supportHolds && (await supportHolds(request))) throw new TenantSupportActive();
        current();
        const guard = tenantInvocationGuard<PlatformMembershipEvidence>(
          (member) => current(member),
          async (member) => {
            const verified = await session(request);
            belongs(tab, verified);
            current(member);
            if (verified.expiresAt < window.expiresAt) return denyTenant();
          },
        );
        const bound = bindPlatformDeploymentContext(deployment, guard);
        entered = true;
        const value = captureTenantData(await run(bound, captured, commandOptions?.options));
        completed = true;
        const released = await session(request);
        belongs(tab, released);
        current();
        if (released.expiresAt < window.expiresAt) return denyTenant();
        if (!platformAnswerProvenByCommit(request) && !(family === 'availability' && platformAnswerProvenByFence(request)))
          await deployment.withPlatformContext(request, () => undefined, tenantInvocationHeadless(guard));
        current();
        return captureTenantData({ context: reply(tab, lease, window), value });
      } finally {
        lease.pending.delete(held);
        finish();
      }
    })
      .catch((error) => {
        leaseProblem = tenantLeaseFailureCode(error) ?? leaseProblem;
        const supported = error instanceof TenantSupportUnavailable;
        if (editing) {
          // A write's classes, as a tenant's write says them (execute above).
          const outcome =
            (completed && family === 'write') || (error instanceof TenantWriteFailure && error.outcome === 'unknown')
              ? 'unknown'
              : 'not_applied';
          const refused = recordRefusalCause(
            new TenantWriteFailure(outcome, outcome === 'not_applied' ? refusedFields(error) : undefined),
            error,
          );
          if (leaseProblem) leaseFailures.set(refused, leaseProblem);
          if (lost && !entered) lostContexts.add(refused);
          if (supported) markSupportRefusal(refused, error as TenantSupportUnavailable);
          throw refused;
        }
        const failure =
          error instanceof BusinessCommandExecutionError
            ? error
            : new BusinessCommandExecutionError(
                invalidInput ? 'invalid_input' : 'forbidden',
                // Refused at the door, as a tenant's command is (execute above): nothing ran.
                family !== 'prepare' &&
                  family !== 'availability' &&
                  !supported &&
                  !(!entered && (leaseProblem || lost) && family !== 'status')
                  ? 'unknown'
                  : 'not_applied',
              );
        if (leaseProblem) leaseFailures.set(failure, leaseProblem);
        if (lost && !entered) lostContexts.add(failure);
        if (supported) markSupportRefusal(failure, error as TenantSupportUnavailable);
        throw failure;
      })
      .finally(() => commandOptions?.close());
  };
  const body = <T>(value: T) => captureTenantData(value);
  const open = (request: Request, target: Target, input: Record<string, never>, discovered?: object): Promise<TenantContextReply> =>
    control(async () => {
      tenantRecord(body(input), []);
      const chosen = captureTarget(target);
      const started = clock();
      if (started > Number.MAX_SAFE_INTEGER - lifetime) return denyTenant();
      // Do not reserve context capacity for an unverified caller. Keep this
      // first proof as candidate's authority, including its session identity.
      const proof = await session(request),
        accountId = proof.identity.id;
      const instant = clock();
      pruneAccount(accountId, instant);
      if (tabs.size + opening >= maximum) prune();
      // At the account's limit an idle context makes way rather than the new
      // page being refused: a context whose page never let it go (a killed
      // mobile tab, a closed browser) used to hold its slot for its lease and
      // the dormant window, about 35 minutes, and every new page was refused
      // as a forged session. Only the openings this many idle contexts can
      // cover are reserved here; the eviction itself waits for admission
      // below, so a caller the membership refuses lets nothing go.
      const owned = accountTabs.get(accountId);
      let occupied = accountOpenings.get(accountId) ?? 0,
        idle = 0,
        globalReclaimable = 0;
      if (owned) {
        for (const tab of owned) {
          occupied++;
          if (evictable(tab)) idle++;
        }
      }
      const l2Backed = Boolean(l2()?.canSeal);
      if (tabs.size + opening >= maximum) {
        if (l2Backed) {
          for (const tab of tabs.values()) if (evictable(tab)) globalReclaimable++;
        } else {
          for (const tab of releasedTabs) if (evictable(tab)) globalReclaimable++;
        }
      }
      // No provider, clock callback or await between the checks and reservation.
      if (tabs.size + opening - globalReclaimable >= maximum) return denyTenant();
      if (occupied - idle >= accountMaximum) throw new TenantContextsBusy();
      opening++;
      accountOpenings.set(accountId, (accountOpenings.get(accountId) ?? 0) + 1);
      try {
        const value = await candidate(request, chosen, { started, proof, ...(discovered ? { discovered } : {}) }),
          lease = leaseFor(value, chosen.realm),
          id = randomUUID();
        if (tabs.has(id)) return denyTenant();
        const tab: Tab = {
          id,
          accountId: value.proof.identity.id,
          sessionId: value.proof.sessionId,
          sessionExpiresAt: value.sessionExpiresAt,
          expiresAt: 0,
          lease,
        };
        tab.expiresAt = retainUntil(tab, lease.window);
        live(tab, lease);
        // Admitted: make room, synchronously with the insertion, by letting
        // the account's oldest idle contexts go (a released one first).
        let held = accountTabs.get(accountId)?.size ?? 0;
        while (held >= accountMaximum) {
          const victim = oldestIdle(accountId);
          if (!victim) throw new TenantContextsBusy();
          if (victim.lease) victim.lease.active = false;
          removeTab(victim);
          held--;
        }
        // If global capacity is full, reclaim the oldest already-released tab (or oldest idle tab when L2 can re-hydrate it).
        while (tabs.size >= maximum) {
          let victim: Tab | undefined;
          for (const candidateTab of releasedTabs) {
            if (evictable(candidateTab)) {
              victim = candidateTab;
              break;
            }
          }
          if (!victim && l2()?.canSeal) {
            for (const candidateTab of tabs.values()) {
              if (evictable(candidateTab)) {
                victim = candidateTab;
                break;
              }
            }
          }
          if (!victim) return denyTenant();
          if (victim.lease) victim.lease.active = false;
          removeTab(victim);
        }
        addTab(tab);
        syncSharedTab(tab);
        return reply(tab, lease);
      } finally {
        opening--;
        const remaining = accountOpenings.get(accountId)! - 1;
        if (remaining) accountOpenings.set(accountId, remaining);
        else accountOpenings.delete(accountId);
      }
    });
  const switchTo = (request: Request, target: Target, input: TenantContextAssertion): Promise<TenantContextReply> =>
    control(async () => {
      const chosen = captureTarget(target);
      const expected = assertion(input);
      const tab = await resolveTabForAssertion(expected),
        old = tab?.lease;
      // A support lease is left by exiting it, never by switching to another
      // tenant or the platform; nor is a support lease reached by switching.
      if (!tab || !old || old.token !== expected.expectedContext || old.realm === 'support' || chosen.realm === 'support')
        return denyTenant();
      belongs(tab, await session(request));
      if (expected.expectedRevision !== old.window.revision) throw new TenantLeaseError('tenant_lease_stale');
      const window = old.window;
      live(tab, old);
      const next = await candidate(request, chosen);
      belongs(tab, next.proof);
      live(tab, old); // CAS after target verification; a racing winner invalidates this check.
      if (old.window !== window) throw new TenantLeaseError('tenant_lease_stale');
      let finish!: () => void;
      tab.switching = new Promise<void>((resolve) => {
        finish = resolve;
      });
      old.active = false;
      dropSharedTab(tab.id);
      try {
        await Promise.allSettled([...old.pending]);
        active();
        const confirmed = await candidate(request, chosen);
        belongs(tab, confirmed.proof);
        if (!same(next.principal, confirmed.principal)) return denyTenant();
        const lease = leaseFor(confirmed, chosen.realm);
        tab.lease = lease;
        tab.sessionExpiresAt = Math.min(tab.sessionExpiresAt, confirmed.sessionExpiresAt);
        tab.expiresAt = retainUntil(tab, lease.window);
        tab.switching = undefined;
        live(tab, lease);
        syncSharedTab(tab, true);
        return reply(tab, lease);
      } catch (error) {
        tab.lease = undefined;
        dropSharedTab(tab.id);
        throw error;
      } finally {
        tab.switching = undefined;
        finish();
      }
    });
  const renew = (request: Request, target: Target, input: TenantContextAssertion): Promise<TenantContextReply> =>
    control(async () => {
      const chosen = captureTarget(target),
        expected = assertion(input);
      const tab = await resolveTabForAssertion(expected),
        lease = tab?.lease;
      // A renewal keeps the lease's own realm and tenant; it never changes either.
      if (!tab) {
        await session(request);
        try {
          return denyTenant();
        } catch (error) {
          if (error instanceof Error) lostContexts.add(error);
          throw error;
        }
      }
      if (
        !lease ||
        lease.token !== expected.expectedContext ||
        lease.realm !== chosen.realm ||
        (chosen.realm === 'tenant' && parseTenantSelector(chosen.selectors) !== tenantOf(lease))
      )
        return denyTenant();
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      lease.pending.add(held);
      try {
        belongs(tab, await session(request));
        retained(tab, lease);
        const window = lease.window;
        const replay = lease.receipt?.expectedRevision === expected.expectedRevision && lease.receipt.window === window;
        if (expected.expectedRevision !== window.revision && !replay) throw new TenantLeaseError('tenant_lease_stale');
        const value = await candidate(request, chosen);
        belongs(tab, value.proof);
        retained(tab, lease);
        generation(tab, lease, value.principal);
        tab.sessionExpiresAt = Math.min(tab.sessionExpiresAt, value.sessionExpiresAt);
        retained(tab, lease);
        // Concurrent identical attempts share only the winning receipt. A
        // loser cannot issue another extension or damage a newer generation.
        if (lease.window !== window) {
          if (lease.receipt?.expectedRevision !== expected.expectedRevision || lease.receipt.window !== lease.window)
            throw new TenantLeaseError('tenant_lease_stale');
          if (value.expiresAt < lease.window.expiresAt) return denyTenant();
          return reply(tab, lease);
        }
        if (replay) {
          if (value.expiresAt < window.expiresAt) return denyTenant();
          // An expired exact receipt is metadata only. The browser remains
          // suspended and must request the next revision before accessing data.
          return reply(tab, lease, window);
        }
        if (window.revision >= Number.MAX_SAFE_INTEGER) return denyTenant();
        const next = Object.freeze({ revision: window.revision + 1, expiresAt: Math.min(value.expiresAt, tab.sessionExpiresAt) });
        if (generation(tab, lease, value.principal) >= Math.min(next.expiresAt, tab.expiresAt)) return denyTenant();
        if (lease.window !== window) throw new TenantLeaseError('tenant_lease_stale');
        lease.window = next;
        lease.receipt = Object.freeze({ expectedRevision: window.revision, window: next });
        tab.expiresAt = retainUntil(tab, next);
        live(tab, lease);
        syncSharedTab(tab, true);
        return reply(tab, lease);
      } finally {
        lease.pending.delete(held);
        finish();
      }
    });
  /**
   * A page letting its context go (pagehide): its lease stays what it is, but
   * the context is kept only RELEASE_GRACE more, and counts against the
   * account's contexts no longer after that. Contexts used to stay a
   * half-hour after their page was gone, and an account that reloaded or
   * opened tabs through a morning met the 32-context limit as "The
   * selection was not confirmed".
   */
  const release = (request: Request, input: TenantContextAssertion): Promise<{ tabId: string; status: 'released' }> =>
    control(async () => {
      const expected = assertion(input);
      const tab = await resolveTabForAssertion(expected),
        lease = tab?.lease;
      if (!tab || !lease || lease.token !== expected.expectedContext || lease.realm === 'support') return denyTenant();
      belongs(tab, await session(request));
      if (tab.lease !== lease) return denyTenant();
      markReleased(tab, true);
      tab.expiresAt = Math.min(tab.expiresAt, clock() + grace);
      syncSharedTab(tab, true);
      return captureTenantData({ tabId: tab.id, status: 'released' as const });
    });
  /**
   * The same browser tab's next page taking back the context its last page
   * let go, for the tenant the reader chose again: the session proven, the
   * membership admitted afresh, and the context kept as long as a live one
   * is. Only a released context resumes, and only once: a context another
   * page still holds is never shared.
   */
  const resume = (request: Request, target: Target, input: { tabId: string }, discovered?: object): Promise<TenantContextReply> =>
    control(async () => {
      const value = body(input);
      tenantRecord(value, ['tabId']);
      token(value.tabId);
      const chosen = captureTarget(target);
      let tab = tabs.get(value.tabId) ?? (await hydrateTab(value.tabId));
      if (tab && !tab.released && tab.lease?.realm !== 'support' && !tab.switching && !tab.lease?.pending.size) {
        tab = (await hydrateTab(value.tabId, true)) ?? tab;
      }
      const lease = tab?.lease;
      if (
        !tab ||
        !tab.released ||
        !lease ||
        tab.switching ||
        !lease.active ||
        lease.realm !== chosen.realm ||
        (chosen.realm === 'tenant' && parseTenantSelector(chosen.selectors) !== tenantOf(lease))
      )
        return denyTenant();
      belongs(tab, await session(request));
      if (clock() >= Math.min(lease.window.expiresAt, tab.expiresAt)) return denyTenant();
      const current = await candidate(request, targetOf(lease), discovered ? { discovered } : undefined);
      belongs(tab, current.proof);
      if (!tab.released || tab.lease !== lease || tab.switching || current.expiresAt < lease.window.expiresAt) return denyTenant();
      live(tab, lease, lease.window, current.principal);
      markReleased(tab, false);
      tab.expiresAt = retainUntil(tab, lease.window);
      syncSharedTab(tab, true);
      return reply(tab, lease);
    });
  /**
   * A reload taking back its tab's released context with no admission of its own (`/api/tenant/enter` with
   * `reenter`, tenantEnter.ts): the session proven and the tab its own, released, unexpired and in the tenant asked,
   * as `resume` holds it, but the membership not read here. That is the next request's to read, and the caller makes
   * one at once — the page's boot on this lease, whose snapshot fences the lease's evidence against the membership
   * as it stands, as every read on a lease does — and lets the context go again, unanswered, where it is refused.
   * Admission's own read repeats that fence (tenantAdmissionCache.ts); the window it would bound is the lease's
   * already, which this never lengthens. Only a released context, and only once.
   */
  const reclaim = (request: Request, inputSelectors: readonly string[], input: { tabId: string }): Promise<TenantContextReply> =>
    control(async () => {
      const value = body(input);
      tenantRecord(value, ['tabId']);
      token(value.tabId);
      const chosen = captureTarget({ realm: 'tenant', selectors: inputSelectors });
      let tab = tabs.get(value.tabId) ?? (await hydrateTab(value.tabId));
      if (tab && !tab.released && tab.lease?.realm !== 'support' && !tab.switching && !tab.lease?.pending.size) {
        tab = (await hydrateTab(value.tabId, true)) ?? tab;
      }
      const lease = tab?.lease;
      if (
        !tab ||
        !tab.released ||
        !lease ||
        tab.switching ||
        !lease.active ||
        lease.realm !== 'tenant' ||
        chosen.realm !== 'tenant' ||
        parseTenantSelector(chosen.selectors) !== tenantOf(lease)
      )
        return denyTenant();
      /* A tenant's own host takes back its tenant's context alone, as it admits that tenant alone (`admittedCandidate`). */
      const onHost = tenantHostIntentOf(request);
      if (onHost && onHost.tenant !== tenantOf(lease)) return denyTenant();
      belongs(tab, await session(request));
      if (!tab.released || tab.lease !== lease || tab.switching) return denyTenant();
      live(tab, lease);
      if (clock() >= Math.min(lease.window.expiresAt, tab.expiresAt)) return denyTenant();
      markReleased(tab, false);
      tab.expiresAt = retainUntil(tab, lease.window);
      syncSharedTab(tab, true);
      return reply(tab, lease);
    });
  /** Roles held by a live, non-switching lease matching `expected` (never authoritative on its own: used only
   * to avoid a redundant read context right before a command whose own admission proves `same(lease.principal, member)`). */
  const peekRoles = (
    platform: boolean,
    inputSelectors: readonly string[],
    inputAssertion: TenantContextAssertion,
  ): readonly string[] | undefined => {
    try {
      if (retired) return undefined;
      const expected = assertion(inputAssertion);
      const tab = tabs.get(expected.tabId),
        lease = tab?.lease;
      if (!tab || !lease || tab.switching || !lease.active || expected.expectedContext !== lease.token) return undefined;
      if (expected.expectedRevision !== lease.window.revision) return undefined;
      if (platform) {
        if (lease.realm !== 'platform') return undefined;
      } else {
        if (lease.realm !== 'tenant') return undefined;
        if (parseTenantSelector(captureTenantData(inputSelectors)) !== tenantOf(lease)) return undefined;
      }
      return lease.principal.roles;
    } catch {
      return undefined;
    }
  };
  const manager = Object.freeze({
    peekRoles,
    release,
    reclaim,
    resume: (request: Request, inputSelectors: readonly string[], input: { tabId: string }): Promise<TenantContextReply> =>
      resume(request, { realm: 'tenant', selectors: inputSelectors }, input),
    resumePlatform: (request: Request, input: { tabId: string }): Promise<TenantContextReply> =>
      resume(request, { realm: 'platform' }, input),
    open: (request: Request, inputSelectors: readonly string[], input: Record<string, never> = {}): Promise<TenantContextReply> =>
      open(request, { realm: 'tenant', selectors: inputSelectors }, input),
    /** Open this tab in the platform realm: admission by platform membership only. */
    openPlatform: (request: Request, input: Record<string, never> = {}): Promise<TenantContextReply> =>
      open(request, { realm: 'platform' }, input),
    switch: (request: Request, inputSelectors: readonly string[], input: TenantContextAssertion): Promise<TenantContextReply> =>
      switchTo(request, { realm: 'tenant', selectors: inputSelectors }, input),
    switchToPlatform: (request: Request, input: TenantContextAssertion): Promise<TenantContextReply> =>
      switchTo(request, { realm: 'platform' }, input),
    /** A new tab on a support session this login opened: admitted only through
     * the support owner's fence, and good for nothing but status and exit yet. */
    openSupport: (request: Request, target: { readonly tenantId: string; readonly supportId: string }): Promise<TenantContextReply> =>
      open(request, { realm: 'support', tenantId: target.tenantId, supportId: target.supportId }, {}),
    renew: (request: Request, inputSelectors: readonly string[], input: TenantContextAssertion): Promise<TenantContextReply> =>
      renew(request, { realm: 'tenant', selectors: inputSelectors }, input),
    renewPlatform: (request: Request, input: TenantContextAssertion): Promise<TenantContextReply> =>
      renew(request, { realm: 'platform' }, input),
    recover: (request: Request, input: { tabId: string }): Promise<TenantContextRecovery> =>
      control(async () => {
        const value = body(input);
        tenantRecord(value, ['tabId']);
        token(value.tabId);
        const tab = tabs.get(value.tabId) ?? (await hydrateTab(value.tabId));
        if (!tab) return denyTenant();
        belongs(tab, await session(request));
        await tab.switching;
        active();
        belongs(tab, await session(request));
        if (tab.switching) return denyTenant();
        const lease = tab.lease;
        const window = lease?.window;
        if (!lease || !lease.active || clock() >= lease.window.expiresAt) {
          if (lease) await Promise.allSettled([...lease.pending]);
          belongs(tab, await session(request));
          if (tab.switching || tab.lease !== lease || lease?.window !== window) return denyTenant();
          return captureTenantData({ tabId: tab.id, status: 'inactive' as const });
        }
        const current = await candidate(request, targetOf(lease));
        belongs(tab, current.proof);
        if (current.expiresAt < lease.window.expiresAt) return denyTenant();
        live(tab, lease, lease.window, current.principal);
        return reply(tab, lease);
      }),
    withContext<T>(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      run: (context: TenantReadContext, lease: TenantContextReply) => T | Promise<T>,
    ) {
      return execute('read', request, selectors, expected, undefined, (bound, captured, _input, _options, lease) =>
        bound.withContext(request, captured, (context) => run(context, lease)),
      );
    },
    /** A read on this tab's platform lease. */
    withPlatformContext<T>(
      request: Request,
      expected: TenantContextAssertion,
      run: (context: PlatformReadContext, lease: TenantContextReply) => T | Promise<T>,
    ) {
      return readPlatform(request, expected, run);
    },
    /** A read on this tab's support lease, inside the dealer it entered. Its
     * caller ledgers the read before releasing a body; a read that cannot be
     * ledgered is refused, never truncated. */
    withSupportContext<T>(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      run: (context: SupportReadContext) => T | Promise<T>,
    ) {
      return readSupport(request, selectors, expected, run);
    },
    /** The platform realm's commands, on this tab's platform lease. */
    preparePlatform(request: Request, expected: TenantContextAssertion, value: unknown, options?: TenantCommandExecutionOptions) {
      return commandPlatform(
        'prepare',
        request,
        expected,
        value,
        (bound, captured, options) => bound.prepare(request, captured, options),
        options,
      );
    },
    availabilityPlatform(request: Request, expected: TenantContextAssertion, value: unknown, options?: TenantCommandExecutionOptions) {
      return commandPlatform(
        'availability',
        request,
        expected,
        value,
        (bound, captured, options) => bound.availability(request, captured, options),
        options,
      );
    },
    executePlatform(request: Request, expected: TenantContextAssertion, value: unknown, options?: TenantCommandExecutionOptions) {
      return commandPlatform(
        'execute',
        request,
        expected,
        value,
        (bound, captured, options) => bound.execute(request, captured, options),
        options,
      );
    },
    statusPlatform(request: Request, expected: TenantContextAssertion, value: unknown, options?: TenantCommandExecutionOptions) {
      return commandPlatform(
        'status',
        request,
        expected,
        value,
        (bound, captured, options) => bound.status(request, captured, options),
        options,
      );
    },
    /** Generic Save, New and Delete on this tab's platform lease: the platform's own rows alone. */
    updatePlatform(request: Request, expected: TenantContextAssertion, value: Parameters<TenantDeployment<Request>['updatePlatform']>[1]) {
      return commandPlatform('write', request, expected, value, (bound, captured) =>
        bound.update(request, captured as Parameters<TenantDeployment<Request>['updatePlatform']>[1]),
      );
    },
    insertPlatform(request: Request, expected: TenantContextAssertion, value: Parameters<TenantDeployment<Request>['insertPlatform']>[1]) {
      return commandPlatform('write', request, expected, value, (bound, captured) =>
        bound.insert(request, captured as Parameters<TenantDeployment<Request>['insertPlatform']>[1]),
      );
    },
    removePlatform(request: Request, expected: TenantContextAssertion, value: Parameters<TenantDeployment<Request>['removePlatform']>[1]) {
      return commandPlatform('write', request, expected, value, (bound, captured) =>
        bound.remove(request, captured as Parameters<TenantDeployment<Request>['removePlatform']>[1]),
      );
    },
    previewRemovePlatform(
      request: Request,
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['previewRemovePlatform']>[1],
    ) {
      return commandPlatform('preview', request, expected, value, (bound, captured) =>
        bound.previewRemove(request, captured as Parameters<TenantDeployment<Request>['previewRemovePlatform']>[1]),
      );
    },
    update(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['update']>[2],
    ) {
      return execute('write', request, selectors, expected, value, (bound, selected, captured) =>
        bound.update(request, selected, captured),
      );
    },
    insert(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['insert']>[2],
    ) {
      return execute('write', request, selectors, expected, value, (bound, selected, captured) =>
        bound.insert(request, selected, captured),
      );
    },
    importRows(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['importRows']>[2],
    ) {
      return execute('write', request, selectors, expected, value, (bound, selected, captured) =>
        bound.importRows(request, selected, captured),
      );
    },
    remove(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['remove']>[2],
    ) {
      return execute('write', request, selectors, expected, value, (bound, selected, captured) =>
        bound.remove(request, selected, captured),
      );
    },
    previewRemove(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['previewRemove']>[2],
    ) {
      return execute('preview', request, selectors, expected, value, (bound, selected, captured) =>
        bound.previewRemove(request, selected, captured),
      );
    },
    /* A record's live links are counted in the writer's transaction a revoke would take, so the record page asks
       only where the member may revoke them: answered as a preview is, which changes nothing. */
    countLinks(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['countLinks']>[2],
    ) {
      return execute('preview', request, selectors, expected, value, (bound, selected, captured) =>
        bound.countLinks(request, selected, captured),
      );
    },
    revokeLinks(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['revokeLinks']>[2],
    ) {
      return execute('write', request, selectors, expected, value, (bound, selected, captured) =>
        bound.revokeLinks(request, selected, captured),
      );
    },
    preview(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['preview']>[2] = {},
    ) {
      return execute('preview', request, selectors, expected, value, (bound, selected, captured) =>
        bound.preview(request, selected, captured),
      );
    },
    undo(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: Parameters<TenantDeployment<Request>['undo']>[2],
    ) {
      return execute('write', request, selectors, expected, value, (bound, selected, captured) => bound.undo(request, selected, captured));
    },
    prepare(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'prepare',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.prepare(request, selected, captured, options),
        options,
      );
    },
    /* A multistep form's step: prepare's family, since it acts on nothing and its failures are prepare's. */
    check(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'prepare',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.check(request, selected, captured, options),
        options,
      );
    },
    availability(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'availability',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.availability(request, selected, captured, options),
        options,
      );
    },
    execute(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'execute',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.execute(request, selected, captured, options),
        options,
      );
    },
    status(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'status',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.status(request, selected, captured, options),
        options,
      );
    },
    /** A signed-in saved form's step, resume, review, submit or discard (forms/draftHttp.ts): a command family,
     * since a step writes the draft through the command transaction under the actor's grant. */
    draft(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'draft',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.draft(request, selected, captured, options),
        options,
      );
    },
    /** A file held for a signed-in form's command (commands/stagedFiles.ts), in the tenant's own journal store. */
    stage(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'stage',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.stage(request, selected, captured, options),
        options,
      );
    },
    /** One step of a proposal route (commands/proposals.ts `runProposalStep`), under the actor's grant in the tenant's
     * own journal rows: a command family, since an approval's run is a command's run. */
    proposals(
      request: Request,
      selectors: readonly string[],
      expected: TenantContextAssertion,
      value: unknown,
      options?: TenantCommandExecutionOptions,
    ) {
      return execute(
        'proposals',
        request,
        selectors,
        expected,
        value,
        (bound, selected, captured, options) => bound.proposals(request, selected, captured, options),
        options,
      );
    },
    retire(): Promise<void> {
      if (retirement) return retirement;
      retired = true;
      unsubContext();
      unsubSession();
      for (const tab of tabs.values()) if (tab.lease) tab.lease.active = false;
      retirement = Promise.allSettled([...pending]).then(() => {
        tabs.clear();
        accountTabs.clear();
        sessionHashTabs.clear();
        unindexedTabs.clear();
        releasedTabs.clear();
      });
      void retirement.catch(() => {});
      return retirement;
    },
  });
  discoveryEnterers.set(manager, {
    openFromDiscovery: (request, selectors, discovered) => open(request as Request, { realm: 'tenant', selectors }, {}, discovered),
    resumeFromDiscovery: (request, selectors, input, discovered) =>
      resume(request as Request, { realm: 'tenant', selectors }, input, discovered),
  });
  return manager;
}
