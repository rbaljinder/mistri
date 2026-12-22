/**
 * Zero-glue browser bridge between Mistri's session/tenant identity lifecycle
 * and the opt-in PWA offline runtime (`appPwa.ts`: `__mistriPwaSetScope`,
 * `__mistriPwaPurge`, `mistri:sign-out`, and `__mistriOfflineQueue`).
 *
 * Loaded lazily only for Apps that opt into `ui.pwa.offline` (or when the PWA
 * offline host hooks are present on the page), so Apps without offline PWA
 * support pay zero first-paint bytes. All DOM event listeners are registered
 * exclusively through `@mistriwork/kit/client/shellHost.js`, and PWA window
 * globals are accessed through the dedicated host-bridge helpers below.
 */
import { sessionIdentity, subscribeSessionIdentity, type SessionIdentitySnapshot } from '@mistriwork/kit/client/sessionIdentity.js';
import { addHostListener } from '@mistriwork/kit/client/shellHost.js';
import type { OfflineFlushResult, OfflineMutationConflict, OfflineMutationItem } from '../shared/pwaOffline.js';

/** Browser offline queue runtime exposed by `/{app}/pwa/offline.js`. */
export interface BrowserOfflineQueue {
  readonly appId?: string;
  setScope(scopeKey: string | null): void;
  getScope?(): string | null;
  enqueue(input: {
    url: string;
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    requestKey?: string;
    label?: string;
  }): Promise<OfflineMutationItem>;
  flush(fetcher?: (url: string, init: RequestInit) => Promise<Response>): Promise<OfflineFlushResult>;
  purge(scopeKey?: string): Promise<void>;
  list(): Promise<OfflineMutationItem[]>;
  conflicts(): Promise<OfflineMutationConflict[]>;
  cancel?(id: string): Promise<boolean>;
  resolveConflict(id: string, action: 'retry' | 'discard'): Promise<boolean>;
}

interface PwaOfflineWindowHost {
  __mistriPwaSetScope?: (scope: string | null) => void;
  __mistriPwaPurge?: (scope?: string) => void;
  __mistriOfflineQueue?: BrowserOfflineQueue;
}

/** Reactive state snapshot consumed by `OfflineSyncIndicator`. */
export interface OfflineSyncSnapshot {
  readonly enabled: boolean;
  readonly online: boolean;
  readonly syncing: boolean;
  readonly scope: string | null;
  readonly pending: readonly OfflineMutationItem[];
  readonly conflicts: readonly OfflineMutationConflict[];
  readonly lastFlushedAt: number | null;
}

/** Dedicated host-bridge helper reading the PWA offline globals without touching raw DOM APIs. */
function readPwaHost(): PwaOfflineWindowHost {
  return globalThis as unknown as PwaOfflineWindowHost;
}

/** Whether the page's PWA offline host hooks (`__mistriPwaSetScope`, `__mistriPwaPurge`, or `__mistriOfflineQueue`) are present. */
export function hasPwaOfflineHost(): boolean {
  const host = readPwaHost();
  return (
    typeof host.__mistriPwaSetScope === 'function' || typeof host.__mistriPwaPurge === 'function' || Boolean(host.__mistriOfflineQueue)
  );
}

/** Browser online state, defaulting to online in non-browser runtimes. */
function hostOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

/** Dispatches a custom lifecycle event on the host window (falling back to globalThis) when supported. */
function dispatchHostEvent(name: string): void {
  const target = typeof window !== 'undefined' ? window : globalThis;
  if (typeof CustomEvent !== 'function' || typeof target.dispatchEvent !== 'function') return;
  try {
    target.dispatchEvent(new CustomEvent(name));
  } catch {
    /* Non-browser or sandboxed host. */
  }
}

/**
 * Computes the canonical offline cache/queue isolation scope for one session snapshot.
 * Returns `null` when signed out, locked, anonymous, or awaiting tenant selection so
 * data is never cached or queued without an authenticated owner.
 */
export function pwaScopeFor(snapshot: SessionIdentitySnapshot): string | null {
  if (snapshot.mode !== 'authenticated') return null;
  if (snapshot.tenantRequired) {
    if (!snapshot.tenant) return null;
    return `tenant:${snapshot.tenant.tenantId}:account:${snapshot.tenant.accountId}`;
  }
  return snapshot.accountId ? `account:${snapshot.accountId}` : null;
}

const EMPTY_ITEMS: readonly OfflineMutationItem[] = Object.freeze([]);
const EMPTY_CONFLICTS: readonly OfflineMutationConflict[] = Object.freeze([]);

function initialSnapshot(): OfflineSyncSnapshot {
  return Object.freeze({
    enabled: hasPwaOfflineHost(),
    online: hostOnline(),
    syncing: false,
    scope: pwaScopeFor(sessionIdentity()),
    pending: EMPTY_ITEMS,
    conflicts: EMPTY_CONFLICTS,
    lastFlushedAt: null,
  });
}

let state: OfflineSyncSnapshot = initialSnapshot();
const listeners = new Set<() => void>();
let activeStop: (() => void) | undefined;
let onSyncedCallback: (() => void) | undefined;
let lastMode: SessionIdentitySnapshot['mode'] = 'unknown';
let lastAccountId: string | null = null;
let lastScope: string | null = null;
let flushingPromise: Promise<OfflineFlushResult | null> | undefined;
let flushingScope: string | null = null;
let refreshToken = 0;

function publish(patch: Partial<OfflineSyncSnapshot>): OfflineSyncSnapshot {
  const next: OfflineSyncSnapshot = Object.freeze({
    ...state,
    ...patch,
  });
  if (
    next.enabled === state.enabled &&
    next.online === state.online &&
    next.syncing === state.syncing &&
    next.scope === state.scope &&
    next.pending === state.pending &&
    next.conflicts === state.conflicts &&
    next.lastFlushedAt === state.lastFlushedAt
  ) {
    return state;
  }
  state = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* Observers cannot interrupt offline bridge updates. */
    }
  }
  return state;
}

/** Subscribe to offline sync status, queue, and conflict changes (`useSyncExternalStore`). */
export function subscribeOfflineSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Current immutable offline sync snapshot. */
export function offlineSyncSnapshot(): OfflineSyncSnapshot {
  return state;
}

function applyScopeToHost(scope: string | null): void {
  const host = readPwaHost();
  if (typeof host.__mistriPwaSetScope === 'function') {
    try {
      host.__mistriPwaSetScope(scope);
    } catch {
      /* Best-effort worker notification. */
    }
  }
  if (host.__mistriOfflineQueue && typeof host.__mistriOfflineQueue.setScope === 'function') {
    try {
      host.__mistriOfflineQueue.setScope(scope);
    } catch {
      /* Best-effort queue scope update. */
    }
  }
}

/**
 * Purges scoped offline read caches and queued mutations on sign-out, session expiry,
 * or account replacement. Dispatches `mistri:sign-out`, calls `__mistriPwaPurge`, and
 * awaits `__mistriOfflineQueue.purge()` so storage cleanup finishes before reload.
 */
export async function purgePwaOfflineData(scope?: string): Promise<void> {
  const host = readPwaHost();
  if (scope === undefined) {
    lastScope = null;
  }
  dispatchHostEvent('mistri:sign-out');
  if (typeof host.__mistriPwaPurge === 'function') {
    try {
      host.__mistriPwaPurge(scope);
    } catch {
      /* Best-effort worker cache purge. */
    }
  }
  const queue = host.__mistriOfflineQueue;
  if (queue && typeof queue.purge === 'function') {
    try {
      await queue.purge(scope);
    } catch {
      /* Best-effort storage purge. */
    }
    /* A purge waits its turn behind a send still out, and someone may sign in meanwhile: the scope is theirs now, and
       so is what there is to say. */
    if (scope === undefined && lastScope !== null) {
      await refreshOfflineSyncState();
      return;
    }
    if (scope === undefined && typeof queue.setScope === 'function') {
      try {
        queue.setScope(null);
      } catch {
        /* Ignore scope reset failure. */
      }
    }
  }
  refreshToken += 1;
  publish({
    enabled: hasPwaOfflineHost(),
    online: hostOnline(),
    syncing: false,
    ...(scope === undefined ? { scope: null } : {}),
    pending: EMPTY_ITEMS,
    conflicts: EMPTY_CONFLICTS,
  });
}

/** Reads the latest pending and quarantined conflict entries from `window.__mistriOfflineQueue`. */
export async function refreshOfflineSyncState(): Promise<OfflineSyncSnapshot> {
  const token = ++refreshToken;
  const host = readPwaHost();
  const queue = host.__mistriOfflineQueue;
  const enabled = hasPwaOfflineHost();
  const online = hostOnline();
  const scope = pwaScopeFor(sessionIdentity());
  if (!queue || typeof queue.list !== 'function' || typeof queue.conflicts !== 'function') {
    return publish({
      enabled,
      online,
      scope,
      pending: EMPTY_ITEMS,
      conflicts: EMPTY_CONFLICTS,
    });
  }
  try {
    const [pending, conflicts] = await Promise.all([queue.list(), queue.conflicts()]);
    if (token !== refreshToken) return state;
    return publish({
      enabled,
      online,
      scope,
      pending: Object.freeze([...pending]),
      conflicts: Object.freeze([...conflicts]),
    });
  } catch {
    if (token !== refreshToken) return state;
    return publish({ enabled, online, scope });
  }
}

/**
 * Flushes all pending offline mutations for the active scope, updating UI subscribers
 * and invoking `onSynced` when any queued writes succeed on the server.
 */
export async function flushOfflineQueue(): Promise<OfflineFlushResult | null> {
  const host = readPwaHost();
  const queue = host.__mistriOfflineQueue;
  if (!queue || typeof queue.flush !== 'function') {
    await refreshOfflineSyncState();
    return null;
  }
  const scope = pwaScopeFor(sessionIdentity());
  if (flushingPromise) {
    if (flushingScope === scope) return flushingPromise;
    // The send still out is another person's (or organization's): this one's writes go after it.
    await flushingPromise;
    return flushOfflineQueue();
  }
  const run = (async (): Promise<OfflineFlushResult | null> => {
    publish({ enabled: true, online: hostOnline(), syncing: true });
    try {
      const result = await queue.flush();
      const [pending, conflicts] = await Promise.all([
        typeof queue.list === 'function' ? queue.list() : Promise.resolve(result.remaining),
        typeof queue.conflicts === 'function' ? queue.conflicts() : Promise.resolve(result.conflicts),
      ]);
      refreshToken += 1;
      publish({
        enabled: hasPwaOfflineHost(),
        online: hostOnline(),
        syncing: false,
        pending: Object.freeze([...pending]),
        conflicts: Object.freeze([...conflicts]),
        ...(result.succeeded.length > 0 ? { lastFlushedAt: Date.now() } : {}),
      });
      if (result.succeeded.length > 0) {
        try {
          onSyncedCallback?.();
        } catch {
          /* Refresh callbacks cannot break sync settlement. */
        }
      }
      return result;
    } catch {
      publish({ online: hostOnline(), syncing: false });
      await refreshOfflineSyncState();
      return null;
    } finally {
      flushingPromise = undefined;
    }
  })();
  flushingPromise = run;
  flushingScope = scope;
  return run;
}

/**
 * Resolves a quarantined offline conflict by retrying it (and flushing immediately if online)
 * or discarding it cleanly from the durable queue.
 */
export async function resolveOfflineConflict(id: string, action: 'retry' | 'discard'): Promise<boolean> {
  const queue = readPwaHost().__mistriOfflineQueue;
  if (!queue || typeof queue.resolveConflict !== 'function') return false;
  const resolved = await queue.resolveConflict(id, action);
  if (!resolved) {
    await refreshOfflineSyncState();
    return false;
  }
  if (action === 'retry' && hostOnline()) {
    await flushOfflineQueue();
  } else {
    await refreshOfflineSyncState();
  }
  return true;
}

function syncScopeFromSession(): void {
  const snapshot = sessionIdentity();
  const nextScope = pwaScopeFor(snapshot);
  const leavingAuthenticated =
    snapshot.mode === 'locked' ||
    (lastMode === 'authenticated' && snapshot.mode !== 'authenticated') ||
    (lastMode === 'authenticated' && Boolean(lastAccountId) && Boolean(snapshot.accountId) && lastAccountId !== snapshot.accountId);

  lastMode = snapshot.mode;
  lastAccountId = snapshot.accountId;

  if (leavingAuthenticated) {
    void purgePwaOfflineData().then(() => {
      if (nextScope && pwaScopeFor(sessionIdentity()) === nextScope) {
        lastScope = nextScope;
        applyScopeToHost(nextScope);
        publish({ enabled: hasPwaOfflineHost(), online: hostOnline(), scope: nextScope });
        void refreshOfflineSyncState();
      }
    });
    return;
  }

  if (nextScope !== lastScope) {
    lastScope = nextScope;
    applyScopeToHost(nextScope);
    publish({ enabled: hasPwaOfflineHost(), online: hostOnline(), scope: nextScope });
    void refreshOfflineSyncState();
    return;
  }

  // Re-apply scope if the host queue came online after the session snapshot was established.
  const queue = readPwaHost().__mistriOfflineQueue;
  if (nextScope && queue && typeof queue.getScope === 'function' && queue.getScope() !== nextScope) {
    applyScopeToHost(nextScope);
    void refreshOfflineSyncState();
  }
}

/**
 * Starts the singleton zero-glue PWA offline bridge for the active browser tab.
 * Safe to call repeatedly (subsequent calls update `onSynced` without duplicating listeners).
 */
export function startPwaOfflineBridge(options?: { onSynced?: () => void }): () => void {
  if (options?.onSynced) onSyncedCallback = options.onSynced;
  if (activeStop) {
    syncScopeFromSession();
    void refreshOfflineSyncState();
    return activeStop;
  }

  const initial = sessionIdentity();
  lastMode = initial.mode;
  lastAccountId = initial.accountId;
  lastScope = pwaScopeFor(initial);
  if (lastScope) applyScopeToHost(lastScope);
  publish({ enabled: hasPwaOfflineHost(), online: hostOnline(), scope: lastScope });

  const unsubSession = subscribeSessionIdentity(syncScopeFromSession);
  const target = typeof window !== 'undefined' ? window : undefined;
  const removers: Array<() => void> = [unsubSession];

  if (target) {
    removers.push(
      addHostListener(target, 'online', () => {
        publish({ online: true });
        void flushOfflineQueue();
      }),
      addHostListener(target, 'offline', () => {
        publish({ online: false });
        void refreshOfflineSyncState();
      }),
      addHostListener(target, 'mistri:offline-queue-change', () => {
        void refreshOfflineSyncState();
      }),
      addHostListener(target, 'mistri:pwa-register-ready', () => {
        const currentScope = pwaScopeFor(sessionIdentity());
        lastScope = currentScope;
        if (currentScope) applyScopeToHost(currentScope);
        publish({ enabled: hasPwaOfflineHost(), online: hostOnline(), scope: currentScope });
        void refreshOfflineSyncState();
      }),
      addHostListener(target, 'mistri:pwa-offline-ready', () => {
        const currentScope = pwaScopeFor(sessionIdentity());
        lastScope = currentScope;
        if (currentScope) applyScopeToHost(currentScope);
        publish({ enabled: hasPwaOfflineHost(), online: hostOnline(), scope: currentScope });
        void refreshOfflineSyncState();
      }),
    );
  }

  void refreshOfflineSyncState();

  const stop = () => {
    if (activeStop !== stop) return;
    activeStop = undefined;
    for (const remove of removers) remove();
  };
  activeStop = stop;
  return stop;
}

/** Tears down listeners and resets module state (for isolated unit tests). */
export function resetPwaOfflineBridge(): void {
  activeStop?.();
  activeStop = undefined;
  onSyncedCallback = undefined;
  flushingPromise = undefined;
  refreshToken += 1;
  lastMode = 'unknown';
  lastAccountId = null;
  lastScope = null;
  state = initialSnapshot();
  for (const listener of [...listeners]) listener();
}
