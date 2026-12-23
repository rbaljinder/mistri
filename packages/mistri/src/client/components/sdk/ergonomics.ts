/**
 * Client ergonomic hooks and cross-bundle page stores (`@mistriwork/mistri/ui` & `/page`):
 * - `useBlocker`: guards `beforeunload`, SPA anchor clicks, and `popstate` (Back/Forward).
 * - `useSessionKeepAlive`: periodic session heartbeat while active + idle-warning event seam.
 * - `createPageStore` / `usePageStore`: cross-bundle SPA tab state via `Symbol.for` registry.
 * - `usePersistedParam`: URL param synchronized with `localStorage` and optional default omission.
 * - `useShortcuts`: WCAG 2.1.4 keyboard shortcuts ignoring inputs, contenteditable, dialogs, and unintended modifiers.
 * - `useBulkCommand`: sequential/batched row command runner with live progress and aggregate summary.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { herePath } from '@mistriwork/kit/client/addressMount.js';
import { addHostListener, navPush, navReplace, navState, onNavigate, shellQuery } from '@mistriwork/kit/client/shellHost.js';
import { UiPageContext, type UiCommandOutcome, type UiCommandRef } from './context.js';
import { useCommand } from './hooks.js';

/* ---------- useBlocker ---------- */

export interface BlockerOptions {
  /** Optional message passed to confirmation handler when a navigation is intercepted. */
  readonly message?: string;
  /** Optional custom confirmation handler; when omitted, navigation transitions `state` to `'blocked'` until `proceed()` or `reset()` is called. */
  readonly confirm?: (message?: string) => boolean | Promise<boolean>;
  /** Optional callback fired whenever navigation is blocked. */
  /* host-global: BlockerOptions callback tag describing browser history back/forward navigation */
  readonly onBlocked?: (info: { readonly kind: 'link' | 'popstate'; readonly href?: string }) => void;
}

export interface BlockerState {
  readonly state: 'unblocked' | 'blocked';
  readonly pendingHref: string | null;
  proceed(): void;
  reset(): void;
}

/**
 * Guard unsaved work across browser `beforeunload`, same-origin SPA `<a>` clicks, and `popstate` (Back/Forward).
 * Passing `when` as a boolean or predicate enables interception while dirty.
 */
export function useBlocker(when: boolean | (() => boolean), options: BlockerOptions = {}): BlockerState {
  const [state, setState] = useState<'unblocked' | 'blocked'>('unblocked');
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  const whenRef = useRef(when);
  whenRef.current = when;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const resumeRef = useRef<(() => void) | null>(null);
  const bypassRef = useRef(false);
  /* A Back the reader has agreed to, until the browser says it went: `history.back()` returns first, and its `popstate`
     comes in a later task, after the bypass a link's click needs has ended. */
  const leavingRef = useRef(false);
  const lastHrefRef = useRef(typeof window !== 'undefined' ? window.location.href : '');

  const isBlocked = useCallback((): boolean => {
    if (bypassRef.current) return false;
    return typeof whenRef.current === 'function' ? Boolean(whenRef.current()) : Boolean(whenRef.current);
  }, []);

  const reset = useCallback(() => {
    resumeRef.current = null;
    setPendingHref(null);
    setState('unblocked');
  }, []);

  const proceed = useCallback(() => {
    const resume = resumeRef.current;
    resumeRef.current = null;
    setPendingHref(null);
    setState('unblocked');
    if (resume) {
      bypassRef.current = true;
      try {
        resume();
      } finally {
        queueMicrotask(() => {
          bypassRef.current = false;
        });
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    lastHrefRef.current = window.location.href;

    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isBlocked()) return;
      event.preventDefault();
      event.returnValue = '';
    };

    const onClickCapture = (event: MouseEvent) => {
      if (!isBlocked()) return;
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!target || target.getAttribute('target') === '_blank' || target.hasAttribute('download')) return;
      const href = target.getAttribute('href');
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
      let resolved: URL;
      try {
        resolved = new URL(href, window.location.href);
      } catch {
        return;
      }
      if (resolved.origin !== window.location.origin || resolved.href === window.location.href) return;

      event.preventDefault();
      event.stopPropagation();

      const follow = () => {
        if (target instanceof HTMLAnchorElement) target.click();
        else window.location.assign(resolved.href);
      };

      const confirmFn = optionsRef.current.confirm;
      if (confirmFn) {
        void Promise.resolve(confirmFn(optionsRef.current.message)).then((ok) => {
          if (ok) {
            bypassRef.current = true;
            try {
              follow();
            } finally {
              queueMicrotask(() => {
                bypassRef.current = false;
              });
            }
          }
        });
        return;
      }

      resumeRef.current = follow;
      setPendingHref(resolved.href);
      setState('blocked');
      optionsRef.current.onBlocked?.({ kind: 'link', href: resolved.href });
    };

    const onPopState = () => {
      const targetHref = window.location.href;
      if (leavingRef.current || !isBlocked()) {
        leavingRef.current = false;
        lastHrefRef.current = targetHref;
        return;
      }
      const stayHref = lastHrefRef.current;
      // Restore current URL in history so the user stays on the dirty page until confirmed.
      if (stayHref && stayHref !== targetHref) {
        navPush(stayHref, navState());
      }
      const confirmFn = optionsRef.current.confirm;
      const follow = () => {
        leavingRef.current = true;
        /* host-global: step back in browser history after user confirms leaving dirty page */
        window.history.back();
      };
      if (confirmFn) {
        void Promise.resolve(confirmFn(optionsRef.current.message)).then((ok) => {
          if (ok) {
            bypassRef.current = true;
            try {
              follow();
            } finally {
              queueMicrotask(() => {
                bypassRef.current = false;
              });
            }
          }
        });
        return;
      }
      resumeRef.current = follow;
      setPendingHref(targetHref);
      setState('blocked');
      /* host-global: event discriminator tag for history back/forward navigation */
      optionsRef.current.onBlocked?.({ kind: 'popstate', href: targetHref });
    };

    const offBeforeUnload = addHostListener(window, 'beforeunload', onBeforeUnload);
    const offClick = addHostListener(document, 'click', onClickCapture, true);
    const offNav = onNavigate(onPopState);
    return () => {
      offBeforeUnload();
      offClick();
      offNav();
    };
  }, [isBlocked]);

  return useMemo(() => ({ state, pendingHref, proceed, reset }), [state, pendingHref, proceed, reset]);
}

/* ---------- useSessionKeepAlive ---------- */

/** CustomEvent name dispatched on `window` when an idle session approaches expiry. */
export const MISTRI_IDLE_WARNING_EVENT = 'mistri:idle-warning';

export interface SessionKeepAliveOptions {
  /** Heartbeat interval in milliseconds (default 240_000 = 4 minutes; minimum 5_000). */
  readonly intervalMs?: number;
  /** Optional idle timeout duration in milliseconds; emits `mistri:idle-warning` before expiry. */
  readonly idleTimeoutMs?: number;
  /** Advance warning lead time before `idleTimeoutMs` (default 60_000 = 1 minute). */
  readonly warnBeforeMs?: number;
  /** Optional callback fired when idle warning threshold is reached or `mistri:idle-warning` fires. */
  readonly onIdleWarning?: (detail: { readonly remainingMs: number }) => void;
  /** Optional custom ping function (defaults to GET `/api/me` under the App mount). */
  readonly ping?: (signal: AbortSignal) => Promise<unknown>;
  /** Set true to keep pinging even while `document.hidden` (default false). */
  readonly background?: boolean;
}

/**
 * Keeps an active session alive at a steady cadence while `active` is true (pausing when hidden unless `background: true`),
 * and optionally emits an advance `mistri:idle-warning` event before an idle timeout expires.
 */
export function useSessionKeepAlive(active: boolean, options: SessionKeepAliveOptions = {}): void {
  const intervalMs = Math.max(5_000, options.intervalMs ?? 240_000);
  const { idleTimeoutMs, warnBeforeMs = 60_000, background = false } = options;
  const pingRef = useRef(options.ping);
  pingRef.current = options.ping;
  const warnRef = useRef(options.onIdleWarning);
  warnRef.current = options.onIdleWarning;

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    let controller: AbortController | null = null;
    const doPing = () => {
      if (!background && typeof document !== 'undefined' && document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      const fn =
        pingRef.current ??
        ((signal: AbortSignal) =>
          fetch(`${herePath()}/api/me`, {
            method: 'GET',
            credentials: 'same-origin',
            headers: { 'x-mistri-keepalive': '1' },
            signal,
          }));
      void Promise.resolve(fn(controller.signal)).catch(() => {});
    };
    const timer = window.setInterval(doPing, intervalMs);
    return () => {
      window.clearInterval(timer);
      controller?.abort();
    };
  }, [active, intervalMs, background]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onExternalWarn = (event: Event) => {
      const detail = (event as CustomEvent<{ remainingMs?: number }>).detail;
      warnRef.current?.({ remainingMs: typeof detail?.remainingMs === 'number' ? detail.remainingMs : warnBeforeMs });
    };
    const offWarn = addHostListener(window, MISTRI_IDLE_WARNING_EVENT, onExternalWarn);

    let idleTimer: number | undefined;
    const resetIdle = () => {
      if (!active || !idleTimeoutMs || idleTimeoutMs <= 0) return;
      if (idleTimer !== undefined) window.clearTimeout(idleTimer);
      const delay = Math.max(0, idleTimeoutMs - warnBeforeMs);
      idleTimer = window.setTimeout(() => {
        const remainingMs = Math.min(idleTimeoutMs, warnBeforeMs);
        window.dispatchEvent(new CustomEvent(MISTRI_IDLE_WARNING_EVENT, { detail: { remainingMs } }));
      }, delay);
    };

    const activityEvents = ['pointerdown', 'keydown', 'scroll'] as const;
    const offs: Array<() => void> = [];
    if (active && idleTimeoutMs && idleTimeoutMs > 0) {
      resetIdle();
      for (const name of activityEvents) offs.push(addHostListener(window, name, resetIdle, { passive: true }));
    }
    return () => {
      offWarn();
      if (idleTimer !== undefined) window.clearTimeout(idleTimer);
      for (const off of offs) off();
    };
  }, [active, idleTimeoutMs, warnBeforeMs]);
}

/* ---------- createPageStore / usePageStore ---------- */

export interface PageStore<T> {
  readonly key: string;
  get(): T;
  set(next: T | ((previous: T) => T)): void;
  reset(): void;
  subscribe(listener: () => void): () => void;
}

const PAGE_STORE_REGISTRY = Symbol.for('mistri.pageStores.v1');
type StoreRegistry = Map<string, PageStore<unknown>>;

function pageStoreRegistry(): StoreRegistry {
  const host = globalThis as typeof globalThis & { [PAGE_STORE_REGISTRY]?: StoreRegistry };
  let registry = host[PAGE_STORE_REGISTRY];
  if (!registry) {
    registry = new Map();
    Object.defineProperty(host, PAGE_STORE_REGISTRY, { value: registry, configurable: true });
  }
  return registry;
}

/**
 * Create (or attach to) a cross-bundle SPA store keyed in `globalThis[Symbol.for('mistri.pageStores.v1')]`.
 * Separate page bundles referencing the same key share one live state without React context coupling.
 */
export function createPageStore<T>(key: string, initial: T): PageStore<T> {
  const registry = pageStoreRegistry();
  const existing = registry.get(key) as PageStore<T> | undefined;
  if (existing) return existing;

  let value = initial;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const store: PageStore<T> = Object.freeze({
    key,
    get: () => value,
    set: (next: T | ((previous: T) => T)) => {
      const updated = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
      if (Object.is(updated, value)) return;
      value = updated;
      notify();
    },
    reset: () => {
      if (Object.is(initial, value)) return;
      value = initial;
      notify();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
  registry.set(key, store as PageStore<unknown>);
  return store;
}

/** Subscribe to a `PageStore<T>` (or look up/create one by `(key, initial)`), returning `[value, setValue, reset]`. */
export function usePageStore<T>(store: PageStore<T>): [T, (next: T | ((previous: T) => T)) => void, () => void];
export function usePageStore<T>(key: string, initial: T): [T, (next: T | ((previous: T) => T)) => void, () => void];
export function usePageStore<T>(storeOrKey: PageStore<T> | string, initial?: T): [T, (next: T | ((previous: T) => T)) => void, () => void] {
  const store = useMemo(
    () => (typeof storeOrKey === 'string' ? createPageStore<T>(storeOrKey, initial as T) : storeOrKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [typeof storeOrKey === 'string' ? storeOrKey : storeOrKey.key],
  );
  const value = useSyncExternalStore(store.subscribe, store.get, store.get);
  return [value, store.set, store.reset];
}

/* ---------- usePersistedParam ---------- */

export interface PersistedParamOptions {
  /** Key used in `window.localStorage`. */
  readonly storageKey: string;
  /** Default value used when neither URL param nor `localStorage` has a value. */
  readonly defaultValue?: string;
  /** Omit the query parameter from the URL when the value matches `defaultValue` (default `true`); a `push` step says it. */
  readonly omitDefault?: boolean;
}

function readStorage(key: string): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? undefined : raw;
  } catch {
    return undefined;
  }
}

function writeStorage(key: string, value: string | undefined): void {
  if (typeof window === 'undefined') return;
  try {
    if (value === undefined || value === '') window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* ignore quota/private-mode storage refusals */
  }
}

/**
 * Synchronize a page URL parameter with `localStorage` so user scope picks (e.g. site/office/lens)
 * survive reloads while deep-linked URLs take precedence.
 */
export function usePersistedParam(
  name: string,
  options: PersistedParamOptions,
): [string | undefined, (value: string | undefined, opts?: { push?: boolean }) => void] {
  const page = useContext(UiPageContext);
  const hasPageParam = Boolean(page && page.params.includes(name));
  const { storageKey, defaultValue, omitDefault = true } = options;

  const urlValue = hasPageParam
    ? page!.get(name)
    : typeof window !== 'undefined'
      ? (new URLSearchParams(window.location.search).get(name) ?? undefined)
      : undefined;

  const [fallbackValue, setFallbackValue] = useState<string | undefined>(() => urlValue ?? readStorage(storageKey) ?? defaultValue);

  const value = urlValue ?? fallbackValue ?? defaultValue;

  // Hydrate URL from persisted storage on first mount when URL omits the param and stored differs from default.
  useEffect(() => {
    if (urlValue !== undefined) {
      writeStorage(storageKey, urlValue);
      setFallbackValue(urlValue);
      return;
    }
    const stored = readStorage(storageKey);
    if (stored !== undefined) {
      setFallbackValue(stored);
      if (hasPageParam && (!omitDefault || stored !== defaultValue)) {
        page!.set(name, stored, { push: false });
      }
    }
  }, [urlValue, storageKey, hasPageParam, page, name, omitDefault, defaultValue]);

  const set = useCallback(
    (next: string | undefined, setOpts?: { push?: boolean }) => {
      const normalized = next === '' ? undefined : next;
      const effective = normalized ?? defaultValue;
      writeStorage(storageKey, effective);
      setFallbackValue(effective);
      /* A step says its pick in full, the default too, and so does the place it leaves: an address without the param is
         read as a page just opened and is filled from storage, so Back to one put the pick straight back. */
      const step = setOpts?.push === true;
      const urlNext = omitDefault && !step && effective === defaultValue ? undefined : effective;
      const leaves = step && urlValue === undefined && effective !== value ? value : undefined;
      if (hasPageParam) {
        if (leaves !== undefined) page!.set(name, leaves);
        page!.set(name, urlNext, setOpts);
      } else if (typeof window !== 'undefined') {
        const url = new URL(window.location.href);
        if (leaves !== undefined) {
          url.searchParams.set(name, leaves);
          navReplace(url.toString(), navState());
        }
        if (urlNext === undefined) url.searchParams.delete(name);
        else url.searchParams.set(name, urlNext);
        if (setOpts?.push) navPush(url.toString(), navState());
        else navReplace(url.toString(), navState());
      }
    },
    [value, urlValue, defaultValue, storageKey, omitDefault, hasPageParam, page, name],
  );

  return [value, set];
}

/* ---------- useShortcuts (WCAG 2.1.4 compliant) ---------- */

export interface ShortcutsOptions {
  /** Restrict shortcut activation to when focus is inside this element (or globally if omitted). */
  readonly scopeRef?: { readonly current: HTMLElement | null };
  /** Enable/disable all bindings (default `true`). */
  readonly enabled?: boolean;
  /** Allow shortcuts to fire while an open `<dialog>` or `[role="dialog"]` is active (default `false`). */
  readonly allowInEditable?: boolean;
  readonly allowInDialog?: boolean;
}

interface ParsedCombo {
  readonly key: string;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly mod: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly hasModifier: boolean;
}

function parseCombo(spec: string): ParsedCombo {
  const parts = spec
    .toLowerCase()
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  let ctrl = false,
    meta = false,
    mod = false,
    alt = false,
    shift = false;
  let key = '';
  for (const part of parts) {
    if (part === 'ctrl' || part === 'control') ctrl = true;
    else if (part === 'meta' || part === 'cmd' || part === 'command') meta = true;
    else if (part === 'mod') mod = true;
    else if (part === 'alt' || part === 'option') alt = true;
    else if (part === 'shift') shift = true;
    else key = part === 'space' ? ' ' : part === 'esc' ? 'escape' : part;
  }
  return { key, ctrl, meta, mod, alt, shift, hasModifier: ctrl || meta || mod || alt };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"]')) {
    return true;
  }
  return (target as HTMLElement).isContentEditable === true;
}

function hasOpenDialog(target: EventTarget | null): boolean {
  if (typeof document === 'undefined') return false;
  if (target instanceof Element && target.closest('dialog[open], [role="dialog"], [role="alertdialog"]')) return true;
  return Boolean(shellQuery('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'));
}

function comboMatches(event: KeyboardEvent, combo: ParsedCombo): boolean {
  const key = event.key.toLowerCase();
  if (key !== combo.key) return false;
  if (combo.mod) {
    if (!(event.metaKey || event.ctrlKey)) return false;
  } else {
    if (event.ctrlKey !== combo.ctrl) return false;
    if (event.metaKey !== combo.meta) return false;
  }
  if (event.altKey !== combo.alt) return false;
  // For single printable characters like '?' where shift produces the character itself, allow shiftKey.
  if (combo.shift && !event.shiftKey) return false;
  if (combo.hasModifier && combo.shift !== event.shiftKey) return false;
  if (!combo.shift && !combo.hasModifier && event.shiftKey && combo.key.length === 1 && /^[a-z0-9]$/.test(combo.key)) return false;
  return true;
}

interface ShortcutLayer {
  readonly scope?: { readonly current: HTMLElement | null };
  handle(event: KeyboardEvent): boolean;
}

// Page bundles can share a document. Delegate after the target has had a chance to consume the event.
const shortcuts = Symbol.for('mistri.shortcuts.v1');
function registerLayer(layer: ShortcutLayer) {
  const host = document as Document & { [shortcuts]?: { layers: Set<ShortcutLayer>; release: () => void } };
  if (!host[shortcuts]) {
    const layers = new Set<ShortcutLayer>();
    const release = addHostListener(document, 'keydown', (event) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const active = document.activeElement;
      const candidates = [...layers].reverse().filter(({ scope }) => !scope || (active && scope.current?.contains(active)));
      candidates.sort((a, b) => {
        const left = a.scope?.current;
        const right = b.scope?.current;
        if (left === right) return 0;
        if (!left || (right && left.contains(right))) return 1;
        return -1;
      });
      for (const candidate of candidates) if (candidate.handle(event)) break;
    });
    host[shortcuts] = { layers, release };
  }
  const { layers, release } = host[shortcuts];
  layers.add(layer);
  return () => {
    layers.delete(layer);
    if (!layers.size) {
      release();
      delete host[shortcuts];
    }
  };
}

/**
 * WCAG 2.1.4 keyboard shortcut hook: ignores events originating from form inputs, `contenteditable` elements,
 * open modal dialogs (unless `allowInDialog: true`), and unintended modifier combinations.
 */
export function useShortcuts(bindings: Readonly<Record<string, (event: KeyboardEvent) => void>>, options: ShortcutsOptions = {}): void {
  const { scopeRef, enabled = true, allowInDialog = false, allowInEditable = false } = options;
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return;
    return registerLayer({
      scope: scopeRef,
      handle(event) {
        if (!allowInEditable && isEditableTarget(event.target)) return false;
        if (!allowInDialog && hasOpenDialog(event.target)) return false;
        for (const [spec, handler] of Object.entries(bindingsRef.current)) {
          const combo = parseCombo(spec);
          if (!combo.key) continue;
          if (comboMatches(event, combo)) {
            event.preventDefault();
            handler(event);
            return true;
          }
        }
        return false;
      },
    });
  }, [enabled, allowInDialog, allowInEditable, scopeRef]);
}

/* ---------- useBulkCommand ---------- */

interface BulkCommandOptions {
  /** Number of rows processed concurrently (default 1 = sequential, clamped 1..8). */
  readonly concurrency?: number;
  /** Stop launching further rows after the first refused/failed outcome (default `false`). */
  readonly stopOnError?: boolean;
}

interface BulkCommandItemResult<R> {
  readonly row: R;
  readonly outcome: UiCommandOutcome;
}

interface BulkCommandSummary<R> {
  readonly total: number;
  readonly completed: number;
  readonly succeeded: number;
  readonly queued: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly outcomes: readonly BulkCommandItemResult<R>[];
}

export interface UiBulkCommand<R extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly label: string;
  readonly granted: boolean;
  readonly running: boolean;
  readonly total: number;
  readonly completed: number;
  readonly succeeded: number;
  readonly queued: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly progress: number;
  readonly summary: BulkCommandSummary<R> | null;
  run(
    rows: readonly R[],
    buildInput?: (row: R, index: number) => Readonly<Record<string, unknown>> | undefined,
    options?: BulkCommandOptions,
  ): Promise<BulkCommandSummary<R>>;
  cancel(): void;
  reset(): void;
}

/**
 * Sequential/batched runner for executing one business command across a selected set of rows
 * with live progress tracking, cancellation, and an aggregate outcome summary.
 */
export function useBulkCommand<R extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
  ref: UiCommandRef,
): UiBulkCommand<R> {
  const command = useCommand(ref);
  const commandRef = useRef(command);
  commandRef.current = command;

  /* Each run has its own word for "cancelled", so starting another does not take back what was said to the last one;
     only the newest is drawn. */
  const runsRef = useRef<Set<{ cancelled: boolean }>>(new Set());
  const shownRef = useRef<{ cancelled: boolean } | null>(null);
  const [state, setState] = useState<{
    running: boolean;
    total: number;
    completed: number;
    succeeded: number;
    queued: number;
    failed: number;
    cancelled: number;
    summary: BulkCommandSummary<R> | null;
  }>({
    running: false,
    total: 0,
    completed: 0,
    succeeded: 0,
    queued: 0,
    failed: 0,
    cancelled: 0,
    summary: null,
  });

  const cancel = useCallback(() => {
    for (const each of runsRef.current) each.cancelled = true;
  }, []);

  const reset = useCallback(() => {
    shownRef.current = null;
    setState({ running: false, total: 0, completed: 0, succeeded: 0, queued: 0, failed: 0, cancelled: 0, summary: null });
  }, []);

  const run = useCallback(
    async (
      rows: readonly R[],
      buildInput?: (row: R, index: number) => Readonly<Record<string, unknown>> | undefined,
      options: BulkCommandOptions = {},
    ): Promise<BulkCommandSummary<R>> => {
      const mine = { cancelled: false };
      runsRef.current.add(mine);
      shownRef.current = mine;
      // The command it was started with, to the last row: the page may name another meanwhile.
      const { run: send } = commandRef.current;
      const total = rows.length;
      const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? 1)));
      const stopOnError = options.stopOnError === true;
      setState({ running: true, total, completed: 0, succeeded: 0, queued: 0, failed: 0, cancelled: 0, summary: null });

      const outcomes: BulkCommandItemResult<R>[] = [];
      let nextIndex = 0;
      let completed = 0;
      let succeeded = 0;
      let queued = 0;
      let failed = 0;
      let stopped = false;

      const worker = async () => {
        while (nextIndex < total) {
          if (mine.cancelled || stopped) return;
          const idx = nextIndex++;
          const row = rows[idx]!;
          const input = buildInput ? buildInput(row, idx) : undefined;
          const outcome = await send(row, input);
          outcomes[idx] = { row, outcome };
          completed++;
          if (outcome.status === 'applied') succeeded++;
          else if (outcome.status === 'queued') queued++;
          else {
            failed++;
            if (stopOnError) stopped = true;
          }
          if (shownRef.current === mine) setState((prev) => ({ ...prev, completed, succeeded, queued, failed }));
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, Math.max(1, total)) }, () => worker());
      try {
        await Promise.all(workers);
      } finally {
        runsRef.current.delete(mine);
      }

      const denseOutcomes = outcomes.filter((_, i) => i in outcomes);
      const cancelled = Math.max(0, total - completed);
      const summary: BulkCommandSummary<R> = Object.freeze({
        total,
        completed,
        succeeded,
        queued,
        failed,
        cancelled,
        outcomes: Object.freeze(denseOutcomes),
      });
      if (shownRef.current === mine) setState({ running: false, total, completed, succeeded, queued, failed, cancelled, summary });
      return summary;
    },
    [],
  );

  const progress = state.total > 0 ? state.completed / state.total : 0;

  return useMemo(
    () => ({
      label: command.label,
      granted: command.granted,
      running: state.running,
      total: state.total,
      completed: state.completed,
      succeeded: state.succeeded,
      queued: state.queued,
      failed: state.failed,
      cancelled: state.cancelled,
      progress,
      summary: state.summary,
      run,
      cancel,
      reset,
    }),
    [command.label, command.granted, state, progress, run, cancel, reset],
  );
}
