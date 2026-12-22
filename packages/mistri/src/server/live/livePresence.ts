/**
 * Scoped in-memory presence registry for live record viewers and editors.
 *
 * Active viewers are strictly partitioned by `(appId, scopeKey, table, recordKey)`
 * where `scopeKey` isolates tenants (`tenant:<tenantId>`) or standalone Apps
 * (`app:<appId>`). Entries expire automatically after `ttlMs` (30 s by default)
 * and are removed immediately on explicit leave or SSE stream disconnect.
 *
 * Multiple tabs belonging to the same account are deduplicated when listing
 * viewers, promoting `'editing'` over `'viewing'` so soft-lock indicators stay
 * accurate without repeating the same person.
 */
import { canonicalText } from '@mistriwork/engine/shared/recordReadKeys.js';
import type { AppDef } from '../../shared/appModel.js';
import { activeSharedCache, type SharedCacheHandle } from '../cache/sharedCache.js';
import { liveSyncOn } from './liveBinding.js';

type PresenceMode = 'viewing' | 'editing';
type PresenceSurface = 'record' | 'board';

/** Stored presence entry for one tab viewing or editing a record or board card. */
interface PresenceEntry {
  readonly accountId: string;
  readonly tabId: string;
  readonly displayName: string;
  readonly initials: string;
  readonly mode: PresenceMode;
  /** Optional column/field currently focused for editing (soft field lock indicator). */
  readonly activeField?: string;
  /** Optional UI surface (`record` form or `board` card). */
  readonly surface?: PresenceSurface;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

/** Active soft field lock reported to collaborators editing the same record. */
interface PresenceFieldLock {
  readonly field: string;
  readonly accountId: string;
  readonly displayName: string;
  readonly initials: string;
  readonly updatedAt: number;
}

/** Input passed to `heartbeat(...)`. */
interface PresenceHeartbeatInput {
  readonly documentId?: string;
  readonly appId: string;
  readonly scopeKey: string;
  readonly table: string;
  readonly recordKey: string;
  readonly accountId: string;
  readonly tabId: string;
  readonly displayName: string;
  readonly initials?: string;
  readonly mode: PresenceMode;
  readonly activeField?: string | null;
  readonly surface?: PresenceSurface;
}

/** Input passed to `leave(...)`. Omitting `table`/`recordKey` leaves all records in `(appId, scopeKey)` for that identity. */
interface PresenceLeaveInput {
  readonly documentId?: string;
  readonly appId: string;
  readonly scopeKey: string;
  readonly accountId: string;
  readonly tabId?: string;
  readonly table?: string;
  readonly recordKey?: string;
}

/** Query passed to `viewersFor(...)`. */
interface PresenceQuery {
  readonly appId: string;
  readonly scopeKey: string;
  readonly table: string;
  readonly recordKey: string;
  readonly excludeAccountId?: string;
  readonly excludeTabId?: string;
}

/** Event emitted whenever the active viewer set for a scoped record changes. */
export interface PresenceEvent {
  readonly appId: string;
  readonly scopeKey: string;
  readonly table: string;
  readonly recordKey: string;
  readonly viewers: readonly PresenceEntry[];
}

type PresenceListener = (event: PresenceEvent) => void;

interface PresenceSubscribeFilter {
  readonly appId?: string;
  readonly scopeKey?: string;
  readonly table?: string;
  readonly recordKey?: string;
}

interface LivePresenceRegistryOptions {
  /** Entry time-to-live in milliseconds (default 30_000). */
  readonly ttlMs?: number;
  /** Clock seam for deterministic testing. */
  readonly now?: () => number;
  /** Periodic prune interval in milliseconds; defaults to `clamp(ttlMs / 3, 1_000, 10_000)`. */
  readonly pruneIntervalMs?: number;
  /** Maximum simultaneous record buckets one `(app, scope, account, tab)` session may occupy (default 64). */
  readonly maxBucketsPerSession?: number;
  /** Optional shared cache handle (Valkey/Redis Pub/Sub) for cross-pod presence fanout. Pass `null` to disable auto-binding. */
  readonly sharedCache?: SharedCacheHandle | null;
}

export interface LivePresenceRegistry {
  heartbeat(entry: PresenceHeartbeatInput): PresenceEntry;
  leave(input: PresenceLeaveInput): number;
  viewersFor(query: PresenceQuery): PresenceEntry[];
  /** Active per-field soft locks held by collaborators currently editing fields on this record. */
  fieldLocksFor(query: PresenceQuery): readonly PresenceFieldLock[];
  subscribe(listener: PresenceListener, filter?: PresenceSubscribeFilter): () => void;
  prune(): number;
  close(): void;
}

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MAX_BUCKETS_PER_SESSION = 64;
const PRESENCE_PUBSUB_TOPIC = 'live.presence';

/** Scope key isolating a standalone (non-tenant) App. */
export function appScopeKey(appId: string): string {
  return `app:${appId}`;
}

/** Scope key isolating one tenant inside a tenant App. */
export function tenantScopeKey(tenantId: string): string {
  return `tenant:${tenantId}`;
}

/**
 * Canonicalize a record key (object or JSON string) the same way client `liveKeyText` does,
 * so `{ id: 1 }` and `{ id: "1" }` always address the exact same presence bucket.
 */
export function canonicalPresenceKey(key: Readonly<Record<string, unknown>> | string): string {
  if (typeof key === 'string') {
    const trimmed = key.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return canonicalPresenceKey(parsed as Record<string, unknown>);
        }
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  const entries = Object.entries(key);
  if (!entries.length) return '';
  return canonicalText(Object.fromEntries(entries.map(([column, value]) => [column, value == null ? null : String(value)])));
}

/** Compute 1-2 uppercase initials from a viewer's display name (mirrors kit `initialsOf`). */
export function presenceInitials(displayName: string): string {
  const words = displayName
    .trim()
    .split(/[\s._-]+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  return (
    words
      .slice(0, 2)
      .map((word) => [...word.replace(/[^\p{L}\p{N}]/gu, '')][0] ?? '')
      .join('')
      .toUpperCase() || '?'
  );
}

/**
 * Whether real-time record presence is enabled for an App.
 * Honors `--no-live` (`liveSyncOn()`), `app.live === true`, object-form `live.presence`,
 * and any future top-level `presence` option.
 */
export function livePresenceEnabled(app: AppDef | undefined): boolean {
  if (!liveSyncOn() || !app) return false;
  const rawLive = (app as { live?: unknown }).live;
  const rawPresence = (app as { presence?: unknown }).presence;
  if (rawPresence === false) return false;
  if (rawPresence === true) return rawLive !== false;
  if (rawLive === true) return true;
  if (rawLive && typeof rawLive === 'object') {
    const presence = (rawLive as { presence?: unknown }).presence;
    return presence !== false;
  }
  return false;
}

interface Bucket {
  readonly appId: string;
  readonly scopeKey: string;
  readonly table: string;
  readonly recordKey: string;
  readonly entries: Map<string, PresenceEntry>;
}

function requireToken(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`Presence ${field} must be a non-empty string.`);
  return trimmed;
}

function bucketId(appId: string, scopeKey: string, table: string, recordKey: string): string {
  return JSON.stringify([appId, scopeKey, table, recordKey]);
}

function entryKey(accountId: string, tabId: string): string {
  return JSON.stringify([accountId, tabId]);
}

function dedupeAndSort(entries: Iterable<PresenceEntry>, now: number, excludeAccountId?: string, excludeTabId?: string): PresenceEntry[] {
  const byAccount = new Map<string, PresenceEntry>();
  for (const entry of entries) {
    if (entry.expiresAt <= now) continue;
    if (excludeAccountId !== undefined && entry.accountId === excludeAccountId) continue;
    if (excludeTabId !== undefined && entry.tabId === excludeTabId) continue;
    const existing = byAccount.get(entry.accountId);
    if (!existing) {
      byAccount.set(entry.accountId, entry);
      continue;
    }
    const mode: PresenceMode = existing.mode === 'editing' || entry.mode === 'editing' ? 'editing' : 'viewing';
    const preferIncoming =
      (entry.mode === 'editing' && existing.mode !== 'editing') || (entry.mode === existing.mode && entry.updatedAt >= existing.updatedAt);
    const chosen = preferIncoming ? entry : existing;
    const activeField = chosen.activeField ?? (preferIncoming ? existing.activeField : entry.activeField);
    const surface = chosen.surface ?? (preferIncoming ? existing.surface : entry.surface);
    byAccount.set(
      entry.accountId,
      Object.freeze({
        accountId: chosen.accountId,
        tabId: chosen.tabId,
        displayName: chosen.displayName,
        initials: chosen.initials,
        mode,
        ...(activeField ? { activeField } : {}),
        ...(surface ? { surface } : {}),
        updatedAt: Math.max(existing.updatedAt, entry.updatedAt),
        expiresAt: Math.max(existing.expiresAt, entry.expiresAt),
      }),
    );
  }
  return [...byAccount.values()].sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === 'editing' ? -1 : 1;
    const byName = a.displayName.localeCompare(b.displayName);
    if (byName !== 0) return byName;
    return a.accountId.localeCompare(b.accountId);
  });
}

/** Create a scoped live presence registry. */
export function createLivePresenceRegistry(options: LivePresenceRegistryOptions = {}): LivePresenceRegistry {
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTL_MS);
  const now = options.now ?? Date.now;
  const pruneIntervalMs = options.pruneIntervalMs ?? Math.max(1_000, Math.min(10_000, Math.floor(ttlMs / 3)));
  const maxBucketsPerSession = Math.max(1, options.maxBucketsPerSession ?? DEFAULT_MAX_BUCKETS_PER_SESSION);

  // Private lifecycle metadata never leaves the registry in viewer lists.
  const documents = new WeakMap<PresenceEntry, string>();
  const buckets = new Map<string, Bucket>();
  const bucketsBySession = new Map<string, Set<string>>();

  const globalListeners = new Set<PresenceListener>();
  const scopeListeners = new Map<string, Set<PresenceListener>>();
  const bucketListeners = new Map<string, Set<PresenceListener>>();
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const scopeIndexKey = (appId: string, scopeKey: string) => `${appId}\0${scopeKey}`;
  const sessionKeyOf = (appId: string, scopeKey: string, accountId: string, tabId: string) =>
    `${appId}\0${scopeKey}\0${accountId}\0${tabId}`;

  const untrackSessionBucket = (appId: string, scopeKey: string, accountId: string, tabId: string, id: string) => {
    const sk = sessionKeyOf(appId, scopeKey, accountId, tabId);
    const set = bucketsBySession.get(sk);
    if (!set) return;
    set.delete(id);
    if (!set.size) bucketsBySession.delete(sk);
  };

  function removeTab(id: string, bucket: Bucket, account: string, tab: string, documentId?: string) {
    const key = entryKey(account, tab);
    const current = bucket.entries.get(key);
    if (!current || (documentId && documents.get(current) !== documentId)) return false;
    bucket.entries.delete(key);
    untrackSessionBucket(bucket.appId, bucket.scopeKey, account, tab, id);
    return true;
  }

  const ensureTimer = () => {
    if (closed || pruneTimer || !buckets.size) return;
    pruneTimer = setInterval(() => {
      try {
        registry.prune();
      } catch {
        /* never crash the process from a background prune tick */
      }
    }, pruneIntervalMs);
    pruneTimer.unref?.();
  };

  const stopTimerIfEmpty = () => {
    if (!buckets.size && pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = undefined;
    }
  };

  const emit = (bucket: Bucket, currentTime: number) => {
    if (closed) return;
    const bId = bucketId(bucket.appId, bucket.scopeKey, bucket.table, bucket.recordKey);
    const byBucket = bucketListeners.get(bId);
    const byScope = scopeListeners.get(scopeIndexKey(bucket.appId, bucket.scopeKey));
    if (!globalListeners.size && !byScope?.size && !byBucket?.size) return;
    const event: PresenceEvent = Object.freeze({
      appId: bucket.appId,
      scopeKey: bucket.scopeKey,
      table: bucket.table,
      recordKey: bucket.recordKey,
      viewers: Object.freeze(dedupeAndSort(bucket.entries.values(), currentTime)),
    });
    const targets: PresenceListener[] = [];
    for (const l of globalListeners) targets.push(l);
    if (byScope) for (const l of byScope) targets.push(l);
    if (byBucket) for (const l of byBucket) targets.push(l);
    for (const listener of targets) {
      try {
        listener(event);
      } catch {
        /* isolate one listener failure from other subscribers */
      }
    }
  };

  const pruneBucket = (id: string, bucket: Bucket, currentTime: number): number => {
    let removed = 0;
    for (const [key, entry] of bucket.entries) {
      if (entry.expiresAt <= currentTime) {
        bucket.entries.delete(key);
        untrackSessionBucket(bucket.appId, bucket.scopeKey, entry.accountId, entry.tabId, id);
        removed += 1;
      }
    }
    if (!bucket.entries.size) buckets.delete(id);
    return removed;
  };

  const applyHeartbeat = (input: PresenceHeartbeatInput, broadcast: boolean): PresenceEntry => {
    if (closed) throw new Error('Presence registry is closed.');
    const appId = requireToken(input.appId, 'appId');
    const scopeKey = requireToken(input.scopeKey, 'scopeKey');
    const table = requireToken(input.table, 'table');
    const recordKey = requireToken(input.recordKey, 'recordKey');
    const accountId = requireToken(input.accountId, 'accountId');
    const tabId = requireToken(input.tabId, 'tabId');
    const displayName = input.displayName.trim() || 'Member';
    const initials = input.initials?.trim() || presenceInitials(displayName);
    const mode: PresenceMode = input.mode === 'editing' ? 'editing' : 'viewing';
    const activeField =
      typeof input.activeField === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(input.activeField.trim())
        ? input.activeField.trim()
        : undefined;
    const surface: PresenceSurface | undefined = input.surface === 'board' || input.surface === 'record' ? input.surface : undefined;
    const updatedAt = now();
    const expiresAt = updatedAt + ttlMs;
    const stored: PresenceEntry = Object.freeze({
      accountId,
      tabId,
      displayName,
      initials,
      mode,
      ...(activeField ? { activeField } : {}),
      ...(surface ? { surface } : {}),
      updatedAt,
      expiresAt,
    });

    const id = bucketId(appId, scopeKey, table, recordKey);
    const sk = sessionKeyOf(appId, scopeKey, accountId, tabId);
    let sessionBuckets = bucketsBySession.get(sk);
    if (!sessionBuckets) {
      sessionBuckets = new Set();
      bucketsBySession.set(sk, sessionBuckets);
    }
    if (!sessionBuckets.has(id) && sessionBuckets.size >= maxBucketsPerSession) {
      const oldestId = sessionBuckets.values().next().value;
      if (oldestId !== undefined) {
        sessionBuckets.delete(oldestId);
        const oldBucket = buckets.get(oldestId);
        if (oldBucket) {
          oldBucket.entries.delete(entryKey(accountId, tabId));
          pruneBucket(oldestId, oldBucket, updatedAt);
          emit(oldBucket, updatedAt);
        }
      }
    }
    sessionBuckets.add(id);

    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = { appId, scopeKey, table, recordKey, entries: new Map() };
      buckets.set(id, bucket);
    }
    if (input.documentId) documents.set(stored, input.documentId);
    bucket.entries.set(entryKey(accountId, tabId), stored);
    pruneBucket(id, bucket, updatedAt);
    ensureTimer();
    emit(bucket, updatedAt);
    if (broadcast && sharedCache) {
      sharedCache
        .publish(
          PRESENCE_PUBSUB_TOPIC,
          JSON.stringify({
            op: 'heartbeat',
            appId,
            scopeKey,
            table,
            recordKey,
            accountId,
            tabId,
            displayName,
            initials,
            mode,
            ...(activeField ? { activeField } : {}),
            ...(surface ? { surface } : {}),
          }),
        )
        .catch(() => {});
    }
    return stored;
  };

  const applyLeave = (input: PresenceLeaveInput, broadcast: boolean): number => {
    if (closed) return 0;
    const appId = input.appId.trim();
    const scopeKey = input.scopeKey.trim();
    const accountId = input.accountId.trim();
    const tabId = input.tabId?.trim();
    if (!appId || !scopeKey || !accountId) return 0;

    const currentTime = now();
    let removed = 0;
    const changed: Bucket[] = [];

    if (input.table !== undefined && input.recordKey !== undefined) {
      const id = bucketId(appId, scopeKey, input.table.trim(), input.recordKey.trim());
      const bucket = buckets.get(id);
      if (bucket) {
        let hit = false;
        if (tabId !== undefined) {
          if (removeTab(id, bucket, accountId, tabId, input.documentId)) {
            removed += 1;
            hit = true;
          }
        } else {
          for (const [key, entry] of bucket.entries) {
            if (entry.accountId === accountId) {
              bucket.entries.delete(key);
              untrackSessionBucket(bucket.appId, bucket.scopeKey, entry.accountId, entry.tabId, id);
              removed += 1;
              hit = true;
            }
          }
        }
        if (pruneBucket(id, bucket, currentTime) > 0) hit = true;
        if (hit) changed.push(bucket);
      }
    } else {
      const wantedTable = input.table?.trim();
      for (const [id, bucket] of [...buckets]) {
        if (bucket.appId !== appId || bucket.scopeKey !== scopeKey) continue;
        if (wantedTable !== undefined && bucket.table !== wantedTable) continue;
        let hit = false;
        if (tabId !== undefined) {
          if (removeTab(id, bucket, accountId, tabId, input.documentId)) {
            removed += 1;
            hit = true;
          }
        } else {
          for (const [key, entry] of bucket.entries) {
            if (entry.accountId === accountId) {
              bucket.entries.delete(key);
              untrackSessionBucket(bucket.appId, bucket.scopeKey, entry.accountId, entry.tabId, id);
              removed += 1;
              hit = true;
            }
          }
        }
        if (pruneBucket(id, bucket, currentTime) > 0) hit = true;
        if (hit) changed.push(bucket);
      }
    }

    stopTimerIfEmpty();
    for (const bucket of changed) emit(bucket, currentTime);
    if (broadcast && removed > 0 && sharedCache) {
      sharedCache
        .publish(
          PRESENCE_PUBSUB_TOPIC,
          JSON.stringify({
            op: 'leave',
            appId,
            scopeKey,
            accountId,
            ...(tabId !== undefined ? { tabId } : {}),
            ...(input.table !== undefined ? { table: input.table.trim() } : {}),
            ...(input.recordKey !== undefined ? { recordKey: input.recordKey.trim() } : {}),
          }),
        )
        .catch(() => {});
    }
    return removed;
  };

  const sharedCache = options.sharedCache === null ? undefined : (options.sharedCache ?? activeSharedCache());
  const unsubscribeCache = sharedCache?.subscribe(PRESENCE_PUBSUB_TOPIC, (payload) => {
    if (closed) return;
    try {
      const msg = (typeof payload === 'string' ? JSON.parse(payload) : payload) as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.op === 'heartbeat') {
        applyHeartbeat(
          {
            appId: String(msg.appId ?? ''),
            scopeKey: String(msg.scopeKey ?? ''),
            table: String(msg.table ?? ''),
            recordKey: String(msg.recordKey ?? ''),
            accountId: String(msg.accountId ?? ''),
            tabId: String(msg.tabId ?? ''),
            displayName: String(msg.displayName ?? ''),
            ...(typeof msg.initials === 'string' ? { initials: msg.initials } : {}),
            mode: msg.mode === 'editing' ? 'editing' : 'viewing',
            ...(typeof msg.activeField === 'string' ? { activeField: msg.activeField } : {}),
            ...(msg.surface === 'board' || msg.surface === 'record' ? { surface: msg.surface } : {}),
          },
          false,
        );
      } else if (msg.op === 'leave') {
        applyLeave(
          {
            appId: String(msg.appId ?? ''),
            scopeKey: String(msg.scopeKey ?? ''),
            accountId: String(msg.accountId ?? ''),
            ...(typeof msg.tabId === 'string' ? { tabId: msg.tabId } : {}),
            ...(typeof msg.table === 'string' ? { table: msg.table } : {}),
            ...(typeof msg.recordKey === 'string' ? { recordKey: msg.recordKey } : {}),
          },
          false,
        );
      }
    } catch {
      /* ignore malformed cross-pod presence payloads */
    }
  });

  const registry: LivePresenceRegistry = {
    heartbeat(input: PresenceHeartbeatInput): PresenceEntry {
      return applyHeartbeat(input, true);
    },

    leave(input: PresenceLeaveInput): number {
      return applyLeave(input, true);
    },

    viewersFor(query: PresenceQuery): PresenceEntry[] {
      if (closed) return [];
      const appId = query.appId.trim();
      const scopeKey = query.scopeKey.trim();
      const table = query.table.trim();
      const recordKey = query.recordKey.trim();
      if (!appId || !scopeKey || !table || !recordKey) return [];
      const id = bucketId(appId, scopeKey, table, recordKey);
      const bucket = buckets.get(id);
      if (!bucket) return [];
      const currentTime = now();
      pruneBucket(id, bucket, currentTime);
      stopTimerIfEmpty();
      return dedupeAndSort(bucket.entries.values(), currentTime, query.excludeAccountId, query.excludeTabId);
    },

    fieldLocksFor(query: PresenceQuery): readonly PresenceFieldLock[] {
      const viewers = registry.viewersFor(query);
      const byField = new Map<string, PresenceFieldLock>();
      for (const viewer of viewers) {
        if (viewer.mode !== 'editing' || !viewer.activeField) continue;
        const existing = byField.get(viewer.activeField);
        if (!existing || viewer.updatedAt > existing.updatedAt) {
          byField.set(
            viewer.activeField,
            Object.freeze({
              field: viewer.activeField,
              accountId: viewer.accountId,
              displayName: viewer.displayName,
              initials: viewer.initials,
              updatedAt: viewer.updatedAt,
            }),
          );
        }
      }
      return Object.freeze([...byField.values()].sort((a, b) => a.field.localeCompare(b.field)));
    },

    subscribe(listener: PresenceListener, filter?: PresenceSubscribeFilter): () => void {
      if (closed) return () => {};
      if (filter?.appId && filter.scopeKey && filter.table && filter.recordKey) {
        const key = bucketId(filter.appId, filter.scopeKey, filter.table, filter.recordKey);
        let set = bucketListeners.get(key);
        if (!set) {
          set = new Set();
          bucketListeners.set(key, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
          if (set && !set.size) bucketListeners.delete(key);
        };
      }
      if (filter?.appId && filter.scopeKey) {
        const key = scopeIndexKey(filter.appId, filter.scopeKey);
        let set = scopeListeners.get(key);
        if (!set) {
          set = new Set();
          scopeListeners.set(key, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
          if (set && !set.size) scopeListeners.delete(key);
        };
      }
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },

    prune(): number {
      if (closed) return 0;
      const currentTime = now();
      let removed = 0;
      const changed: Bucket[] = [];
      for (const [id, bucket] of [...buckets]) {
        const n = pruneBucket(id, bucket, currentTime);
        if (n > 0) {
          removed += n;
          changed.push(bucket);
        }
      }
      stopTimerIfEmpty();
      for (const bucket of changed) emit(bucket, currentTime);
      return removed;
    },

    close(): void {
      if (closed) return;
      closed = true;
      unsubscribeCache?.();
      if (pruneTimer) {
        clearInterval(pruneTimer);
        pruneTimer = undefined;
      }
      buckets.clear();
      bucketsBySession.clear();
      globalListeners.clear();
      scopeListeners.clear();
      bucketListeners.clear();
    },
  };

  return registry;
}

let sharedRegistry: LivePresenceRegistry | undefined;

/** Process-wide default presence registry shared by `/api/live` SSE streams and `/api/live/presence` routes. */
export function defaultLivePresenceRegistry(): LivePresenceRegistry {
  sharedRegistry ??= createLivePresenceRegistry();
  return sharedRegistry;
}
