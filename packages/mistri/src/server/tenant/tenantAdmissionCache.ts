/**
 * Admission evidence kept between one login's requests.
 *
 * Admission (tenantMembership.ts, tenantPlatform.ts) verifies the session and
 * reads the membership in a read snapshot of its own, to mint the evidence
 * every later fence compares against. Those fences — each read's own
 * snapshot, the release fence, the writer's FOR SHARE rows held to COMMIT —
 * are what refuse a revoked member, not admission; so admission's own read
 * repeats one that follows anyway. This keeps the evidence an earlier request
 * minted and hands it to the next, and nothing else:
 *
 * - Evidence only. Never grants, row scopes or refusals: those are computed
 *   from the evidence on every request, and a refusal is never kept, so a
 *   membership that becomes valid is seen at once.
 * - Keyed by App, deployment, store, database, source, account, the native
 *   session instance and the tenant (or `@platform`). A request whose login
 *   has no session instance — an App API token — is never served from it,
 *   nor kept in it; another login, even the same account's, never meets
 *   another's evidence; each deployment has its own, so a restart onto
 *   another database or store starts empty.
 * - Served only before the evidence's own `validUntil`, and never before its
 *   `verifiedAt`. The session is verified before the lookup every time.
 * - Dropped on sign-out (`endAdmissionSession`) and on any refusal that
 *   evidence met, and the request is then admitted afresh at most once, and
 *   only where nothing could have been written yet (the issuers and the
 *   request runtimes say where).
 * - A context's open, switch and renewal always admit afresh
 *   (`requireFreshAdmission`): the lease window they set is bounded by the
 *   evidence, and kept evidence would never lengthen it. Only while they
 *   admit: a read the same request makes on the lease once it is open (an
 *   entry's boot, tenantHttp.ts) is admitted as its own request would be a
 *   moment later, on the evidence the open has just kept.
 */
import { captureTenantData, TenantContextError, TenantUnavailableError } from '@mistriwork/engine/server/evidence.js';
import { metrics } from '@mistriwork/engine/adapters/telemetry/metrics.js';
import { activeSharedCache, onSharedInvalidation, type SharedCacheHandle } from '../cache/sharedCache.js';
import type { TenantMembershipEvidence } from './tenantMembership.js';
import type { PlatformMembershipEvidence } from './tenantPlatform.js';
import type { TenantSourceIdentity } from './tenantSourceIdentity.js';

type Evidence = TenantMembershipEvidence | PlatformMembershipEvidence;
/* Far above one host's open contexts (tenantContexts.ts allows 1,024 tabs),
   so eviction only bounds memory. */
const MAXIMUM = 16_384;
/* Longer than any admission evidence lifetime (max 300s), so a signed-out session's L2 evidence can never be served. */
const SESSION_REVOCATION_TTL_MS = 3_600_000;

/* The native session instance a request's login was verified as, noted by
   the host verifier that resolved it (tenantAuthenticatedHttp.ts). */
const sessions = new WeakMap<object, string>();
/* How many admissions in each request must be fresh at once: an entry may open a second lease after letting a first go. */
const fresh = new WeakMap<object, number>();
const live = new Set<(sessionId: string) => void>();

export function noteAdmissionSession(request: unknown, sessionId: string | null): void {
  if (!request || typeof request !== 'object') return;
  if (sessionId === null) sessions.delete(request);
  else sessions.set(request, sessionId);
}
/** This request is opening, switching or renewing a context: never served kept evidence until the returned call says it is done. */
export function requireFreshAdmission(request: unknown): () => void {
  if (!request || typeof request !== 'object') return () => {};
  fresh.set(request, (fresh.get(request) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (fresh.get(request) ?? 1) - 1;
    if (left > 0) fresh.set(request, left);
    else fresh.delete(request);
  };
}
/** A refusal kept evidence met, not a database that could not answer: only
 * the first is worth admitting afresh for. */
export function evidenceRefused(error: unknown): boolean {
  return error instanceof TenantContextError && !(error instanceof TenantUnavailableError);
}
/** Sign-out: every deployment's evidence for that session instance goes, locally and across shared L2 instances. */
export function endAdmissionSession(sessionId: string, l2Override?: SharedCacheHandle): void {
  if (!l2Override) {
    for (const endLocal of live) endLocal(sessionId);
  }
  const cache = l2Override ?? activeSharedCache();
  if (cache) {
    const sessionHash = cache.hashKey(sessionId);
    void cache.setMarker(`adm:rev:${sessionHash}`, '1', SESSION_REVOCATION_TTL_MS);
    void cache.publish('admission.evict', { kind: 'endSession', sessionHash });
  }
}

export interface AdmissionCache {
  /** The kept evidence for this request's login in `realm`, and its key; no key when nothing may be kept. */
  find(request: unknown, accountId: string, realm: string): { key?: string; evidence?: Evidence };
  /** Async L2 fallback when L1 missed; returns the L1 result synchronously when no shared L2 cache is active. */
  findShared?(request: unknown, accountId: string, realm: string): Promise<{ key?: string; evidence?: Evidence }>;
  keep(key: string | undefined, evidence: Evidence): void;
  drop(key: string | undefined): void;
  retire(): void;
}

function sessionFromKey(key: string): string {
  const colon = key.indexOf(':');
  const len = Number(key.slice(0, colon));
  return key.slice(colon + 1, colon + 1 + len);
}

export function createAdmissionCache(identity: TenantSourceIdentity, deployment: string, l2Override?: SharedCacheHandle): AdmissionCache {
  const entries = new Map<string, { session: string; evidence: Evidence; keyHash?: string; sessionHash?: string }>();
  const byKeyHash = new Map<string, string>();
  const bySessionHash = new Map<string, Set<string>>();
  let indexedCache: SharedCacheHandle | undefined;
  const scopePrefix = [identity.appId, deployment, identity.storeId, identity.canonicalPath, identity.source.id, identity.source.connection]
    .map((part) => `${part.length}:${part}`)
    .join('|');
  const l2 = (): SharedCacheHandle | undefined => l2Override ?? activeSharedCache();
  let retired = false;

  const unindex = (key: string, entry?: { keyHash?: string; sessionHash?: string }) => {
    const existing = entry ?? entries.get(key);
    if (!existing) return;
    if (existing.keyHash !== undefined && byKeyHash.get(existing.keyHash) === key) byKeyHash.delete(existing.keyHash);
    if (existing.sessionHash !== undefined) {
      const group = bySessionHash.get(existing.sessionHash);
      if (group) {
        group.delete(key);
        if (group.size === 0) bySessionHash.delete(existing.sessionHash);
      }
    }
  };
  const deleteLocal = (key: string): boolean => {
    const existing = entries.get(key);
    if (!existing) return false;
    unindex(key, existing);
    entries.delete(key);
    return true;
  };
  let l2FloorAt = 0;
  const droppedKeyAt = new Map<string, number>();
  const revokedSessionAt = new Map<string, number>();
  const recordFloor = (map: Map<string, number>, key: string, at: number) => {
    const prev = map.get(key);
    if (prev !== undefined && prev >= at) return;
    map.delete(key);
    if (map.size >= MAXIMUM) map.delete(map.keys().next().value!);
    map.set(key, at);
  };
  const endLocalSession = (sessionId: string) => {
    const cache = l2();
    if (cache) recordFloor(revokedSessionAt, cache.hashKey(sessionId), Date.now());
    for (const [key, entry] of entries) if (entry.session === sessionId) deleteLocal(key);
  };
  if (!l2Override) live.add(endLocalSession);
  const clearIndexes = () => {
    byKeyHash.clear();
    bySessionHash.clear();
    indexedCache = undefined;
  };
  const keepLocal = (key: string, session: string, evidence: Evidence) => {
    deleteLocal(key);
    if (entries.size >= MAXIMUM) deleteLocal(entries.keys().next().value!);
    const cache = l2();
    if (cache && cache !== indexedCache) {
      clearIndexes();
      indexedCache = cache;
      for (const [existingKey, existing] of entries) {
        const kh = cache.hashKey(existingKey);
        const sh = cache.hashKey(existing.session);
        existing.keyHash = kh;
        existing.sessionHash = sh;
        byKeyHash.set(kh, existingKey);
        let group = bySessionHash.get(sh);
        if (!group) {
          group = new Set();
          bySessionHash.set(sh, group);
        }
        group.add(existingKey);
      }
    }
    const keyHash = cache ? cache.hashKey(key) : undefined;
    const sessionHash = cache ? cache.hashKey(session) : undefined;
    entries.set(key, { session, evidence, keyHash, sessionHash });
    if (keyHash !== undefined) byKeyHash.set(keyHash, key);
    if (sessionHash !== undefined) {
      let group = bySessionHash.get(sessionHash);
      if (!group) {
        group = new Set();
        bySessionHash.set(sessionHash, group);
      }
      group.add(key);
    }
  };

  const handleInvalidation = (payload: unknown) => {
    if (retired || !payload || typeof payload !== 'object') return;
    const msg = payload as { kind?: unknown; keyHash?: unknown; sessionHash?: unknown; at?: unknown };
    const cache = l2();
    if (!cache) return;
    if (msg.kind === 'drop' && typeof msg.keyHash === 'string') {
      const now = Date.now();
      const dropAt = typeof msg.at === 'number' && Number.isFinite(msg.at) ? Math.min(msg.at, now) : now;
      recordFloor(droppedKeyAt, msg.keyHash, dropAt);
      if (indexedCache === cache) {
        const key = byKeyHash.get(msg.keyHash);
        if (key !== undefined && deleteLocal(key)) metrics.cacheOps.record(1, { layer: 'admission_l1', result: 'evict' });
        return;
      }
      for (const key of entries.keys()) {
        if (cache.hashKey(key) === msg.keyHash) {
          deleteLocal(key);
          metrics.cacheOps.record(1, { layer: 'admission_l1', result: 'evict' });
        }
      }
    } else if (msg.kind === 'endSession' && typeof msg.sessionHash === 'string') {
      recordFloor(revokedSessionAt, msg.sessionHash, Date.now());
      if (indexedCache === cache) {
        const group = bySessionHash.get(msg.sessionHash);
        if (group) {
          for (const key of [...group]) {
            if (deleteLocal(key)) metrics.cacheOps.record(1, { layer: 'admission_l1', result: 'evict' });
          }
        }
        return;
      }
      for (const [key, entry] of entries) {
        if (cache.hashKey(entry.session) === msg.sessionHash) {
          deleteLocal(key);
          metrics.cacheOps.record(1, { layer: 'admission_l1', result: 'evict' });
        }
      }
    }
  };
  const flushLocal = () => {
    const at = Date.now();
    if (at > l2FloorAt) l2FloorAt = at;
    if (entries.size > 0) metrics.cacheOps.record(entries.size, { layer: 'admission_l1', result: 'evict' });
    entries.clear();
    clearIndexes();
  };
  const unsubscribe = l2Override
    ? l2Override.subscribe('admission.evict', handleInvalidation, flushLocal)
    : onSharedInvalidation('admission.evict', handleInvalidation, flushLocal);

  const findLocal = (request: unknown, accountId: string, realm: string): { key?: string; session?: string; evidence?: Evidence } => {
    const session = request && typeof request === 'object' ? sessions.get(request) : undefined;
    if (session === undefined) return {};
    const key = `${session.length}:${session}|${accountId.length}:${accountId}|${realm.length}:${realm}|${scopePrefix}`;
    const kept = fresh.has(request as object) ? undefined : entries.get(key);
    if (!fresh.has(request as object)) {
      metrics.cacheOps.record(1, { layer: 'admission_l1', result: kept ? 'hit' : 'miss' });
    }
    return kept ? { key, session, evidence: kept.evidence } : { key, session };
  };

  return Object.freeze({
    find(request: unknown, accountId: string, realm: string) {
      const found = findLocal(request, accountId, realm);
      return found.evidence ? { key: found.key, evidence: found.evidence } : found.key ? { key: found.key } : {};
    },
    async findShared(request: unknown, accountId: string, realm: string) {
      const found = findLocal(request, accountId, realm);
      if (found.evidence || found.key === undefined || found.session === undefined) {
        return found.evidence ? { key: found.key, evidence: found.evidence } : found.key ? { key: found.key } : {};
      }
      if (retired || fresh.has(request as object)) return { key: found.key };
      const cache = l2();
      if (!cache?.canSeal) return { key: found.key };
      const keyHash = cache.hashKey(found.key);
      const sessionHash = cache.hashKey(found.session);
      const entryKey = `adm:e:${keyHash}`;
      const revKey = `adm:rev:${sessionHash}`;
      const [rawEntry, rawRev] = await cache.mgetRaw([entryKey, revKey]);
      if (retired || rawRev !== undefined || rawEntry === undefined) {
        metrics.cacheOps.record(1, { layer: 'admission_l2', result: 'miss' });
        return { key: found.key };
      }
      const opened = cache.openSealed<{ evidence?: unknown; at?: unknown }>('admission', entryKey, rawEntry);
      if (!opened || !opened.evidence || typeof opened.evidence !== 'object') {
        metrics.cacheOps.record(1, { layer: 'admission_l2', result: 'miss' });
        return { key: found.key };
      }
      const sealedAt = typeof opened.at === 'number' && Number.isFinite(opened.at) ? opened.at : 0;
      if (
        (l2FloorAt > 0 && sealedAt <= l2FloorAt) ||
        (droppedKeyAt.get(keyHash) ?? -1) >= sealedAt ||
        (revokedSessionAt.get(sessionHash) ?? -1) >= sealedAt
      ) {
        metrics.cacheOps.record(1, { layer: 'admission_l2', result: 'miss' });
        return { key: found.key };
      }
      let captured: Evidence;
      try {
        captured = captureTenantData(opened.evidence) as Evidence;
      } catch {
        metrics.cacheOps.record(1, { layer: 'admission_l2', result: 'miss' });
        return { key: found.key };
      }
      if (typeof captured.validUntil !== 'number' || captured.validUntil <= Date.now()) {
        metrics.cacheOps.record(1, { layer: 'admission_l2', result: 'miss' });
        return { key: found.key };
      }
      metrics.cacheOps.record(1, { layer: 'admission_l2', result: 'hit' });
      keepLocal(found.key, found.session, captured);
      return { key: found.key, evidence: captured };
    },
    keep(key: string | undefined, evidence: Evidence) {
      if (key === undefined || retired) return;
      const session = sessionFromKey(key);
      keepLocal(key, session, evidence);
      const cache = l2();
      if (cache?.canSeal) {
        const now = Date.now();
        const keyHash = cache.hashKey(key);
        const prevDrop = droppedKeyAt.get(keyHash) ?? -1;
        const at = Math.max(now, prevDrop + 1);
        const ttlMs = evidence.validUntil - now;
        if (ttlMs > 0) {
          void cache.setSealed('admission', `adm:e:${keyHash}`, { evidence, at }, ttlMs);
        }
      }
    },
    drop(key: string | undefined) {
      if (key === undefined) return;
      if (deleteLocal(key)) metrics.cacheOps.record(1, { layer: 'admission_l1', result: 'evict' });
      const cache = l2();
      if (cache) {
        const keyHash = cache.hashKey(key);
        const at = Date.now();
        recordFloor(droppedKeyAt, keyHash, at);
        void cache.deleteKey(`adm:e:${keyHash}`);
        void cache.publish('admission.evict', { kind: 'drop', keyHash, at });
      }
    },
    retire() {
      retired = true;
      unsubscribe();
      entries.clear();
      clearIndexes();
      live.delete(endLocalSession);
    },
  });
}
