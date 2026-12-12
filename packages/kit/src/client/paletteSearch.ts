/**
 * Debounced cross-resource record search for the `Cmd+K` palette (`GET /api/search`).
 *
 * Keeps a single monotonic request counter + `AbortController` so every new
 * keystroke or palette close cancels any in-flight HTTP request and drops
 * out-of-order responses. Fails silently on 401/403/404/offline so static
 * navigation search in `Cmd+K` never breaks.
 */
import { assertSessionCurrent, captureSessionIdentity } from './sessionIdentity.js';
import { invalidateSession } from './sessionLifecycle.js';
import { fetchServer } from './transport.js';

export const PALETTE_SEARCH_DEBOUNCE_MS = 180;
export const PALETTE_SEARCH_MIN_LENGTH = 2;
const PALETTE_SEARCH_DEFAULT_LIMIT = 20;

interface PaletteSearchItem {
  readonly key: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly snippet?: string;
  readonly path: string;
}

interface PaletteSearchGroup {
  readonly resource: string;
  readonly label: string;
  readonly items: readonly PaletteSearchItem[];
}

export interface PaletteRecordEntry {
  readonly kind: 'record';
  readonly resource: string;
  readonly resourceLabel: string;
  readonly key: string;
  readonly label: string;
  readonly detail: string;
  readonly snippet?: string;
  readonly path: string;
}

type PaletteSearchFailure = 'unauthorized' | 'unavailable';

export interface PaletteSearchState {
  readonly query: string;
  readonly pending: boolean;
  readonly items: readonly PaletteRecordEntry[];
  readonly truncated: boolean;
  /** True when `/api/search` answered cleanly (or has not failed); false on 401/404/network failure. */
  readonly available: boolean;
  readonly failure?: PaletteSearchFailure;
}

export type PaletteSearchFetcher = (
  url: string,
  init: {
    readonly signal: AbortSignal;
    readonly credentials: RequestCredentials;
    readonly cache: RequestCache;
    readonly headers?: Record<string, string>;
  },
) => Promise<Response>;

interface PaletteSearcherOptions {
  /** Debounce delay in ms (default 180). */
  readonly debounceMs?: number;
  /** Minimum trimmed query length to issue a search (default 2). */
  readonly minLength?: number;
  /** Maximum total records requested (default 20). */
  readonly limit?: number;
  /** Fetch function (defaults to `fetchServer`). */
  readonly fetcher?: PaletteSearchFetcher;
  /** Optional resolver returning the active App ID for `?app=<id>`. */
  readonly appId?: () => string | null | undefined;
  /** Optional resolver returning extra request headers (session / tenant / chosen). */
  readonly headers?: () => Record<string, string> | undefined;
  /** Invoked whenever searching or result state changes. */
  readonly onState: (state: PaletteSearchState) => void;
}

interface PaletteSearcher {
  /** Schedule a debounced record search for `rawQuery` (or run immediately when `immediate` is true). */
  search(rawQuery: string, immediate?: boolean): void;
  /** Cancel any pending debounce timer and abort any in-flight request. */
  cancel(): void;
}

/** Build the canonical `GET /api/search` URL for a trimmed query. */
export function buildSearchUrl(query: string, limit = PALETTE_SEARCH_DEFAULT_LIMIT, appId?: string | null): string {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  if (appId && appId.trim()) params.set('app', appId.trim());
  return `/api/search?${params.toString()}`;
}

/** Format the secondary line beside a record hit: resource badge + optional subtitle or snippet. */
export function formatSearchDetail(resourceLabel: string, subtitle?: string, snippet?: string): string {
  const badge = resourceLabel.trim();
  const extra = subtitle?.trim() || snippet?.trim() || '';
  if (badge && extra) return `${badge} · ${extra}`;
  return badge || extra;
}

/** Flatten and defensively validate a `GET /api/search` response into deduplicated palette entries. */
export function flattenSearchGroups(payload: unknown): PaletteRecordEntry[] {
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { groups?: unknown }).groups)) return [];
  const groups = (payload as { groups: unknown[] }).groups;
  const seen = new Set<string>();
  const out: PaletteRecordEntry[] = [];
  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const group = rawGroup as Partial<PaletteSearchGroup>;
    if (typeof group.resource !== 'string' || !group.resource || !Array.isArray(group.items)) continue;
    const resourceLabel = typeof group.label === 'string' && group.label.trim() ? group.label.trim() : group.resource;
    for (const rawItem of group.items) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Partial<PaletteSearchItem>;
      if (typeof item.key !== 'string' || typeof item.title !== 'string' || typeof item.path !== 'string') continue;
      const dedupeKey = `${group.resource}\0${item.key}\0${item.path}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const subtitle = typeof item.subtitle === 'string' && item.subtitle.trim() ? item.subtitle.trim() : undefined;
      const snippet = typeof item.snippet === 'string' && item.snippet.trim() ? item.snippet.trim() : undefined;
      out.push({
        kind: 'record',
        resource: group.resource,
        resourceLabel,
        key: item.key,
        label: item.title,
        detail: formatSearchDetail(resourceLabel, subtitle, snippet),
        ...(snippet ? { snippet } : {}),
        path: item.path,
      });
    }
  }
  return out;
}

/** Create a debounced, abort-safe `GET /api/search` controller for the command palette. */
export function createPaletteSearcher(options: PaletteSearcherOptions): PaletteSearcher {
  const debounceMs = options.debounceMs ?? PALETTE_SEARCH_DEBOUNCE_MS;
  const minLength = options.minLength ?? PALETTE_SEARCH_MIN_LENGTH;
  const limit = options.limit ?? PALETTE_SEARCH_DEFAULT_LIMIT;
  const fetcher: PaletteSearchFetcher = options.fetcher ?? ((url, init) => fetchServer(url, init));

  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;

  const stopPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (controller) {
      controller.abort();
      controller = undefined;
    }
  };

  const run = async (mine: number, query: string) => {
    const identity = captureSessionIdentity();
    if (identity.mode === 'locked') return;
    const ctrl = new AbortController();
    controller = ctrl;
    const url = buildSearchUrl(query, limit, options.appId?.());
    const extraHeaders = options.headers?.();
    const requestHeaders: Record<string, string> = {
      ...(identity.mode === 'authenticated' && identity.accountId ? { 'x-mistri-account': identity.accountId } : {}),
      ...extraHeaders,
    };
    try {
      const res = await fetcher(url, {
        signal: ctrl.signal,
        credentials: 'same-origin',
        cache: 'no-store',
        ...(Object.keys(requestHeaders).length ? { headers: requestHeaders } : {}),
      });
      if (mine !== seq || ctrl.signal.aborted) return;
      if (identity.mode === 'authenticated' || identity.mode === 'anonymous') {
        try {
          assertSessionCurrent(identity);
        } catch {
          return;
        }
        if (res.status === 401 && identity.mode === 'authenticated') {
          invalidateSession('expired');
          options.onState({ query, pending: false, items: [], truncated: false, available: false, failure: 'unauthorized' });
          return;
        }
        const responseAccount = res.headers?.get('x-mistri-account');
        if (res.ok || responseAccount) {
          try {
            assertSessionCurrent(identity, responseAccount);
            if (identity.mode === 'anonymous' && responseAccount) {
              throw new Error('account-changed');
            }
          } catch {
            invalidateSession('account-changed');
            options.onState({ query, pending: false, items: [], truncated: false, available: false, failure: 'unauthorized' });
            return;
          }
        }
      }
      if (!res.ok) {
        const failure: PaletteSearchFailure = res.status === 401 || res.status === 403 ? 'unauthorized' : 'unavailable';
        options.onState({ query, pending: false, items: [], truncated: false, available: false, failure });
        return;
      }
      let data: unknown;
      try {
        data = await res.json();
      } catch {
        if (mine !== seq || ctrl.signal.aborted) return;
        options.onState({ query, pending: false, items: [], truncated: false, available: false, failure: 'unavailable' });
        return;
      }
      if (mine !== seq || ctrl.signal.aborted) return;
      if (identity.mode === 'authenticated' || identity.mode === 'anonymous') {
        try {
          assertSessionCurrent(identity);
        } catch {
          return;
        }
      }
      const items = flattenSearchGroups(data);
      const truncated = Boolean(data && typeof data === 'object' && (data as { truncated?: unknown }).truncated);
      options.onState({ query, pending: false, items, truncated, available: true });
    } catch {
      if (mine !== seq || ctrl.signal.aborted) return;
      options.onState({ query, pending: false, items: [], truncated: false, available: false, failure: 'unavailable' });
    } finally {
      if (controller === ctrl) controller = undefined;
    }
  };

  return {
    search(rawQuery: string, immediate = false) {
      stopPending();
      const mine = ++seq;
      const query = rawQuery.trim();
      if (query.length < minLength) {
        options.onState({ query, pending: false, items: [], truncated: false, available: true });
        return;
      }
      options.onState({ query, pending: true, items: [], truncated: false, available: true });
      const delay = immediate ? 0 : debounceMs;
      timer = setTimeout(() => {
        timer = undefined;
        void run(mine, query);
      }, delay);
    },
    cancel() {
      stopPending();
      seq += 1;
    },
  };
}
