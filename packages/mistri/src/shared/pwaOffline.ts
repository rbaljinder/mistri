/**
 * Offline PWA configuration normalization and durable FIFO mutation sync queue.
 *
 * `normalizePwaConfig` translates `ui.pwa` (`boolean | PwaConfig | undefined`)
 * into a single canonical shape shared by `appPwa.ts` and `pwaRoutes.ts`.
 *
 * `createOfflineMutationQueue` provides a tenant/session-scoped durable FIFO
 * queue for offline writes (`/api/update`, `/api/run`):
 * - Every enqueued mutation is assigned an idempotency `requestKey` (when
 *   omitted) and persisted immediately through a pluggable storage adapter
 *   (IndexedDB in browsers, `localStorage` fallback, or in-memory in tests).
 * - `flush(fetcher)` replays pending items sequentially in FIFO order with the
 *   `idempotency-key` header, removes 2xx successes, pauses and retains
 *   remaining items on network errors or 5xx/401/408/429 responses, and
 *   quarantines validation/conflict failures (400, 403, 409, 422, etc.) into
 *   the `conflicts` list while invoking `onConflict(item, response)`.
 * - `resolveConflict(id, 'retry' | 'discard')` lets the UI retry a quarantined
 *   item with its original idempotency key or discard it cleanly.
 * - `purge(scopeKey?)` wipes queued mutations and conflicts on sign-out or
 *   tenant switch so data never leaks across sessions.
 */
import type { PwaConfig } from './appModel.js';

export const DEFAULT_PWA_OFFLINE_MAX_ENTRIES = 200;
export const DEFAULT_PWA_OFFLINE_MAX_AGE_MS = 86_400_000;

export interface NormalizedPwaOfflineConfig {
  readonly reads: boolean;
  readonly queue: boolean;
  readonly maxEntries: number;
  readonly maxAgeMs: number;
}

export interface NormalizedPwaConfig {
  readonly enabled: boolean;
  readonly offline: NormalizedPwaOfflineConfig;
}

/** Normalizes `ui.pwa` (`false | true | PwaConfig | undefined`) with defaults applied. */
export function normalizePwaConfig(pwa: boolean | PwaConfig | undefined): NormalizedPwaConfig {
  if (!pwa) {
    return {
      enabled: false,
      offline: {
        reads: false,
        queue: false,
        maxEntries: DEFAULT_PWA_OFFLINE_MAX_ENTRIES,
        maxAgeMs: DEFAULT_PWA_OFFLINE_MAX_AGE_MS,
      },
    };
  }
  if (pwa === true) {
    return {
      enabled: true,
      offline: {
        reads: false,
        queue: false,
        maxEntries: DEFAULT_PWA_OFFLINE_MAX_ENTRIES,
        maxAgeMs: DEFAULT_PWA_OFFLINE_MAX_AGE_MS,
      },
    };
  }
  const offline = pwa.offline;
  return {
    enabled: true,
    offline: {
      reads: offline?.reads === true,
      queue: offline?.queue === true,
      maxEntries: offline?.maxEntries ?? DEFAULT_PWA_OFFLINE_MAX_ENTRIES,
      maxAgeMs: offline?.maxAgeMs ?? DEFAULT_PWA_OFFLINE_MAX_AGE_MS,
    },
  };
}

/** Whether the App's pages keep writes on the device while it is offline, and send them again. */
export const queuesOffline = (app: { readonly ui?: { readonly pwa?: boolean | PwaConfig } }): boolean =>
  normalizePwaConfig(app.ui?.pwa).offline.queue;

export interface OfflineMutationInput {
  readonly url: string;
  readonly method?: string;
  readonly body?: unknown;
  readonly requestKey?: string;
  readonly headers?: Record<string, string>;
  readonly label?: string;
}

export interface OfflineMutationItem {
  readonly id: string;
  readonly appId: string;
  readonly scopeKey: string;
  readonly url: string;
  readonly method: string;
  readonly body?: unknown;
  readonly requestKey: string;
  readonly headers?: Record<string, string>;
  readonly label?: string;
  readonly createdAt: number;
  readonly attempts: number;
}

export interface OfflineMutationResponse {
  readonly status: number;
  readonly ok?: boolean;
  readonly statusText?: string;
  readonly body?: unknown;
  text?(): Promise<string>;
  json?(): Promise<unknown>;
}

export interface OfflineMutationConflict {
  readonly id: string;
  readonly item: OfflineMutationItem;
  readonly status: number;
  readonly detail?: string;
  readonly quarantinedAt: number;
}

export type OfflineMutationFetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<OfflineMutationResponse>;

export interface OfflineFlushResult {
  readonly succeeded: OfflineMutationItem[];
  readonly conflicts: OfflineMutationConflict[];
  readonly remaining: OfflineMutationItem[];
  readonly paused: boolean;
}

export interface OfflineQueueSnapshot {
  pending: OfflineMutationItem[];
  conflicts: OfflineMutationConflict[];
}

export interface OfflineQueueStorage {
  read(storageKey: string): Promise<OfflineQueueSnapshot | undefined> | OfflineQueueSnapshot | undefined;
  write(storageKey: string, snapshot: OfflineQueueSnapshot): Promise<void> | void;
  remove(storageKey: string): Promise<void> | void;
  /** Read and written in one step, null to remove. Without it another tab's change may fall between the two. */
  update?(storageKey: string, change: (snapshot: OfflineQueueSnapshot | undefined) => OfflineQueueSnapshot | null): Promise<void> | void;
}

export interface OfflineMutationQueueOptions {
  readonly appId: string;
  readonly scopeKey: string;
  readonly storage?: OfflineQueueStorage;
  readonly onConflict?: (item: OfflineMutationItem, response: OfflineMutationResponse) => void | Promise<void>;
  readonly now?: () => number;
  readonly generateKey?: () => string;
}

export interface OfflineMutationQueue {
  readonly appId: string;
  readonly scopeKey: string;
  enqueue(input: OfflineMutationInput): Promise<OfflineMutationItem>;
  flush(fetcher: OfflineMutationFetcher): Promise<OfflineFlushResult>;
  purge(scopeKey?: string): Promise<void>;
  list(): Promise<OfflineMutationItem[]>;
  conflicts(): Promise<OfflineMutationConflict[]>;
  resolveConflict(id: string, action: 'discard' | 'retry'): Promise<boolean>;
}

const cloneSnapshot = (snapshot: OfflineQueueSnapshot): OfflineQueueSnapshot =>
  JSON.parse(JSON.stringify(snapshot)) as OfflineQueueSnapshot;

/** In-memory storage adapter for tests and non-browser environments. */
export function createMemoryOfflineStorage(): OfflineQueueStorage {
  const store = new Map<string, OfflineQueueSnapshot>();
  return {
    read(storageKey) {
      const value = store.get(storageKey);
      return value ? cloneSnapshot(value) : undefined;
    },
    write(storageKey, snapshot) {
      store.set(storageKey, cloneSnapshot(snapshot));
    },
    remove(storageKey) {
      store.delete(storageKey);
    },
  };
}

/** `localStorage`-backed storage adapter (also accepts a custom Storage-like fake). */
export function createLocalStorageOfflineStorage(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): OfflineQueueStorage {
  return {
    read(storageKey) {
      const raw = storage.getItem(storageKey);
      if (!raw) return undefined;
      try {
        const parsed = JSON.parse(raw) as Partial<OfflineQueueSnapshot>;
        return {
          pending: Array.isArray(parsed.pending) ? parsed.pending : [],
          conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : [],
        };
      } catch {
        return undefined;
      }
    },
    write(storageKey, snapshot) {
      storage.setItem(storageKey, JSON.stringify(snapshot));
    },
    remove(storageKey) {
      storage.removeItem(storageKey);
    },
  };
}

function createIndexedDbOfflineStorage(dbName = 'mistri-pwa-offline'): OfflineQueueStorage {
  const storeName = 'queues';
  let dbPromise: Promise<IDBDatabase> | undefined;
  const openDb = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = globalThis.indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed.'));
      });
    }
    return dbPromise;
  };
  return {
    async read(storageKey) {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(storageKey);
        req.onsuccess = () => resolve(req.result as OfflineQueueSnapshot | undefined);
        req.onerror = () => reject(req.error);
      });
    },
    async write(storageKey, snapshot) {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(cloneSnapshot(snapshot), storageKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async update(storageKey, change) {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const req = store.get(storageKey);
        req.onsuccess = () => {
          const next = change(req.result as OfflineQueueSnapshot | undefined);
          if (next) store.put(cloneSnapshot(next), storageKey);
          else store.delete(storageKey);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async remove(storageKey) {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(storageKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  };
}

function defaultOfflineStorage(): OfflineQueueStorage {
  if (typeof globalThis.indexedDB !== 'undefined') return createIndexedDbOfflineStorage();
  if (typeof globalThis.localStorage !== 'undefined') return createLocalStorageOfflineStorage(globalThis.localStorage);
  return createMemoryOfflineStorage();
}

function defaultGenerateKey(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

const storageKeyFor = (appId: string, scopeKey: string): string =>
  `mistri:pwa:queue:${encodeURIComponent(appId)}:${encodeURIComponent(scopeKey)}`;

function isQuarantineStatus(status: number): boolean {
  if (status === 400 || status === 403 || status === 409 || status === 422) return true;
  return status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
}

async function extractConflictDetail(response: OfflineMutationResponse): Promise<string | undefined> {
  if (typeof response.body === 'string' && response.body.trim()) return response.body.trim();
  if (response.body && typeof response.body === 'object') {
    const record = response.body as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim()) return record.error.trim();
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
    try {
      return JSON.stringify(response.body);
    } catch {
      /* ignore serialization failures */
    }
  }
  if (typeof response.text === 'function') {
    try {
      const text = (await response.text()).trim();
      if (text) return text;
    } catch {
      /* ignore read failures */
    }
  }
  return response.statusText?.trim() || undefined;
}

function buildRequestInit(item: OfflineMutationItem): { method: string; headers: Record<string, string>; body?: string } {
  const headers: Record<string, string> = {};
  let hasContentType = false;
  if (item.headers) {
    for (const [key, value] of Object.entries(item.headers)) {
      const lower = key.toLowerCase();
      if (lower === 'idempotency-key') continue;
      if (lower === 'content-type') hasContentType = true;
      headers[key] = value;
    }
  }
  headers['idempotency-key'] = item.requestKey;
  if (item.body === undefined) {
    return { method: item.method, headers };
  }
  const serialized = typeof item.body === 'string' ? item.body : JSON.stringify(item.body);
  if (typeof item.body !== 'string' && !hasContentType) {
    headers['content-type'] = 'application/json';
  }
  return { method: item.method, headers, body: serialized };
}

/** Creates a durable, scope-isolated FIFO offline mutation queue for one `(appId, scopeKey)`. */
export function createOfflineMutationQueue(options: OfflineMutationQueueOptions): OfflineMutationQueue {
  const appId = options.appId.trim();
  const scopeKey = options.scopeKey.trim();
  if (!appId) throw new Error('Offline mutation queue requires a non-empty appId.');
  if (!scopeKey) throw new Error('Offline mutation queue requires a non-empty scopeKey.');

  const storage = options.storage ?? defaultOfflineStorage();
  const now = options.now ?? (() => Date.now());
  const generateKey = options.generateKey ?? defaultGenerateKey;
  const ownKey = storageKeyFor(appId, scopeKey);

  let chain: Promise<void> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const load = async (key = ownKey): Promise<OfflineQueueSnapshot> => {
    const raw = await storage.read(key);
    return {
      pending: raw?.pending ? [...raw.pending] : [],
      conflicts: raw?.conflicts ? [...raw.conflicts] : [],
    };
  };

  /* Made to the queue as it is stored now, never to a copy read earlier: another tab keeps the same one (appPwa.ts). */
  const change = async <T>(fn: (snapshot: OfflineQueueSnapshot) => T): Promise<T> => {
    let answer!: T;
    const apply = (raw: OfflineQueueSnapshot | null | undefined): OfflineQueueSnapshot | null => {
      const snapshot = { pending: [...(raw?.pending ?? [])], conflicts: [...(raw?.conflicts ?? [])] };
      answer = fn(snapshot);
      return snapshot.pending.length === 0 && snapshot.conflicts.length === 0 ? null : snapshot;
    };
    if (storage.update) await storage.update(ownKey, apply);
    else {
      const next = apply(await storage.read(ownKey));
      await (next ? storage.write(ownKey, next) : storage.remove(ownKey));
    }
    return answer;
  };
  const take = <T extends { readonly id: string }>(list: T[], id: string): T | undefined => {
    const index = list.findIndex((entry) => entry.id === id);
    return index < 0 ? undefined : list.splice(index, 1)[0];
  };
  /* One tab sends at a time; the one that waited finds what the other left. */
  const alone = <T>(fn: () => Promise<T>): Promise<T> => {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    return locks ? (locks.request(`${ownKey}:flush`, fn) as Promise<T>) : fn();
  };

  return {
    appId,
    scopeKey,

    enqueue(input: OfflineMutationInput): Promise<OfflineMutationItem> {
      return serialize(async () => {
        const url = input.url.trim();
        if (!url) throw new Error('Offline mutation requires a non-empty url.');
        const method = (input.method ?? 'POST').trim().toUpperCase();
        const requestKey = input.requestKey?.trim() || generateKey();
        const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : undefined;
        const item: OfflineMutationItem = {
          id: generateKey(),
          appId,
          scopeKey,
          url,
          method,
          ...(input.body === undefined ? {} : { body: input.body }),
          requestKey,
          ...(input.headers ? { headers: { ...input.headers } } : {}),
          ...(label ? { label } : {}),
          createdAt: now(),
          attempts: 0,
        };
        await change((snapshot) => snapshot.pending.push(item));
        return item;
      });
    },

    flush(fetcher: OfflineMutationFetcher): Promise<OfflineFlushResult> {
      return serialize(() =>
        alone(async () => {
          const succeeded: OfflineMutationItem[] = [];
          const quarantined: OfflineMutationConflict[] = [];
          const ended = async (paused: boolean): Promise<OfflineFlushResult> => ({
            succeeded,
            conflicts: quarantined,
            remaining: (await load()).pending,
            paused,
          });
          const pause = async (attempted: OfflineMutationItem): Promise<OfflineFlushResult> => {
            await change((snapshot) => {
              const at = snapshot.pending.findIndex((item) => item.id === attempted.id);
              if (at >= 0) snapshot.pending[at] = attempted;
            });
            return ended(true);
          };

          for (;;) {
            const current = (await load()).pending[0];
            if (!current) return ended(false);
            const attempted: OfflineMutationItem = { ...current, attempts: current.attempts + 1 };
            let response: OfflineMutationResponse;
            try {
              response = await fetcher(attempted.url, buildRequestInit(attempted));
            } catch {
              return pause(attempted);
            }

            if (response.status >= 200 && response.status < 300) {
              succeeded.push(attempted);
              await change((snapshot) => take(snapshot.pending, attempted.id));
              continue;
            }
            if (!isQuarantineStatus(response.status)) return pause(attempted);
            const detail = await extractConflictDetail(response);
            const conflict: OfflineMutationConflict = {
              id: attempted.id,
              item: attempted,
              status: response.status,
              ...(detail ? { detail } : {}),
              quarantinedAt: now(),
            };
            quarantined.push(conflict);
            // One whose queue was purged while it was out is not brought back.
            await change((snapshot) => {
              if (take(snapshot.pending, attempted.id)) snapshot.conflicts.push(conflict);
            });
            await options.onConflict?.(attempted, response);
          }
        }),
      );
    },

    purge(targetScopeKey?: string): Promise<void> {
      return serialize(async () => {
        const key = targetScopeKey === undefined ? ownKey : storageKeyFor(appId, targetScopeKey.trim());
        await storage.remove(key);
      });
    },

    list(): Promise<OfflineMutationItem[]> {
      return serialize(async () => (await load()).pending);
    },

    conflicts(): Promise<OfflineMutationConflict[]> {
      return serialize(async () => (await load()).conflicts);
    },

    resolveConflict(id: string, action: 'discard' | 'retry'): Promise<boolean> {
      return serialize(async () => {
        return change((snapshot) => {
          const conflict = take(snapshot.conflicts, id);
          if (action === 'retry' && conflict) snapshot.pending.push(conflict.item);
          return conflict !== undefined;
        });
      });
    },
  };
}
