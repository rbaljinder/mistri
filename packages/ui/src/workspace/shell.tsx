/** Local, account-scoped preferences. Avoid storing record contents, queries or authorization decisions. */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { DataTableDensity } from '../views/DataTable.js';

export type WorkspaceDensity = DataTableDensity;

const VALID_DENSITIES = new Set<WorkspaceDensity>(['compact', 'comfortable', 'spacious']);

function isWorkspaceDensity(value: unknown): value is WorkspaceDensity {
  return typeof value === 'string' && VALID_DENSITIES.has(value as WorkspaceDensity);
}

interface Preferences {
  width: number;
  recent: string[];
  shortcut: string;
  view: string;
  density: WorkspaceDensity;
}

export interface WorkspacePreferencesOptions {
  /** Default display density when no valid density has been saved yet (defaults to `'comfortable'`). */
  defaultDensity?: WorkspaceDensity;
  /** Called when reading or writing `localStorage` fails (e.g. blocked storage or quota exceeded). */
  onPersistenceError?: (error: unknown, operation: 'read' | 'write') => void;
}

export interface WorkspacePreferences extends Preferences {
  /** `false` when the last storage read or write threw; in-memory state remains usable for the current session. */
  storageAvailable: boolean;
  remember: (id: string) => void;
  update: (patch: Partial<Omit<Preferences, 'recent'>>) => void;
}

function load(
  key: string,
  defaultDensity: WorkspaceDensity,
  onError?: (error: unknown, operation: 'read' | 'write') => void,
): { prefs: Preferences; available: boolean } {
  const fallbackDensity: WorkspaceDensity = isWorkspaceDensity(defaultDensity) ? defaultDensity : 'comfortable';
  const defaults: Preferences = { width: 370, recent: [], shortcut: 'k', view: 'list', density: fallbackDensity };
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (
      raw &&
      typeof raw === 'object' &&
      Number.isFinite(raw.width) &&
      Array.isArray(raw.recent) &&
      raw.recent.every((s: unknown) => typeof s === 'string') &&
      typeof raw.shortcut === 'string' &&
      /^[a-z]$/.test(raw.shortcut) &&
      typeof raw.view === 'string'
    ) {
      return {
        prefs: {
          width: Math.max(300, Math.min(620, raw.width)),
          recent: raw.recent.slice(0, 6),
          shortcut: raw.shortcut,
          view: raw.view,
          density: isWorkspaceDensity(raw.density) ? raw.density : fallbackDensity,
        },
        available: true,
      };
    }
    return { prefs: defaults, available: true };
  } catch (error) {
    /* Storage may be disabled or blocked. */
    onError?.(error, 'read');
    return { prefs: defaults, available: false };
  }
}

/** Mount once per active account. Resolve recent IDs through the current authorized rows before rendering. */
export function useWorkspacePreferences(
  storageKey: string,
  onSearch: () => void,
  options?: WorkspacePreferencesOptions,
): WorkspacePreferences {
  const defaultDensity: WorkspaceDensity = isWorkspaceDensity(options?.defaultDensity) ? options.defaultDensity : 'comfortable';
  const onPersistenceErrorRef = useRef(options?.onPersistenceError);
  onPersistenceErrorRef.current = options?.onPersistenceError;

  const [state, setState] = useState<{ key: string; prefs: Preferences; available: boolean; dirty: boolean }>(() => {
    const loaded = load(storageKey, defaultDensity, onPersistenceErrorRef.current);
    return { key: storageKey, prefs: loaded.prefs, available: loaded.available, dirty: false };
  });

  // Reload cleanly when switching accounts in place without writing the previous account's values into the new key.
  useEffect(() => {
    if (state.key === storageKey) return;
    const loaded = load(storageKey, defaultDensity, onPersistenceErrorRef.current);
    setState({ key: storageKey, prefs: loaded.prefs, available: loaded.available, dirty: false });
  }, [storageKey, defaultDensity, state.key]);

  useEffect(() => {
    if (state.key !== storageKey || !state.dirty) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(state.prefs));
      setState((prev) => (prev.key === storageKey && !prev.available ? { ...prev, available: true } : prev));
    } catch (error) {
      /* Storage may be blocked or full; keep in-memory state usable. */
      onPersistenceErrorRef.current?.(error, 'write');
      setState((prev) => (prev.key === storageKey && prev.available ? { ...prev, available: false } : prev));
    }
  }, [storageKey, state.key, state.prefs, state.dirty]);

  const activePrefs = state.key === storageKey ? state.prefs : load(storageKey, defaultDensity).prefs;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        e.repeat ||
        e.defaultPrevented ||
        e.shiftKey ||
        e.altKey ||
        !(e.ctrlKey || e.metaKey) ||
        e.key.toLowerCase() !== activePrefs.shortcut
      )
        return;
      if (document.querySelector('dialog[open],[aria-modal="true"]')) return;
      e.preventDefault();
      onSearch();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [activePrefs.shortcut, onSearch]);

  const remember = useCallback(
    (id: string) => {
      setState((prev) => {
        const base = prev.key === storageKey ? prev.prefs : load(storageKey, defaultDensity, onPersistenceErrorRef.current).prefs;
        return {
          key: storageKey,
          available: prev.available,
          dirty: true,
          prefs: { ...base, recent: [id, ...base.recent.filter((s) => s !== id)].slice(0, 6) },
        };
      });
    },
    [storageKey, defaultDensity],
  );

  const update = useCallback(
    (patch: Partial<Omit<Preferences, 'recent'>>) => {
      setState((prev) => {
        const base = prev.key === storageKey ? prev.prefs : load(storageKey, defaultDensity, onPersistenceErrorRef.current).prefs;
        const next: Preferences = { ...base };
        if (patch.width !== undefined && Number.isFinite(patch.width)) {
          next.width = Math.max(300, Math.min(620, patch.width));
        }
        if (patch.shortcut !== undefined && /^[a-z]$/.test(patch.shortcut)) {
          next.shortcut = patch.shortcut;
        }
        if (patch.view !== undefined && typeof patch.view === 'string') {
          next.view = patch.view;
        }
        if (patch.density !== undefined && isWorkspaceDensity(patch.density)) {
          next.density = patch.density;
        }
        return { key: storageKey, available: prev.available, dirty: true, prefs: next };
      });
    },
    [storageKey, defaultDensity],
  );

  return {
    ...activePrefs,
    storageAvailable: state.available,
    remember,
    update,
  };
}

export function WorkspaceSplit({
  children,
  inspector,
  width,
  onResize,
  label,
  minWidth = 300,
  maxWidth = 620,
  defaultWidth = 370,
}: {
  children: ReactNode;
  inspector?: ReactNode;
  width: number;
  onResize: (width: number) => void;
  label: string;
  minWidth?: number;
  maxWidth?: number;
  defaultWidth?: number;
}) {
  const clampWidth = (next: number) => Math.max(minWidth, Math.min(maxWidth, Math.round(next)));
  const startDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const startWidth = width;
    const rtl = typeof getComputedStyle === 'function' && getComputedStyle(target).direction === 'rtl';
    const onMove = (ev: PointerEvent) => {
      const delta = rtl ? ev.clientX - startX : startX - ev.clientX;
      onResize(clampWidth(startWidth + delta));
    };
    const stop = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  };

  return (
    <div className="mw-host">
      <div className="mw-split">
        <div className="mw-main">{children}</div>
        {inspector && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={`Resize ${label}`}
              aria-valuemin={minWidth}
              aria-valuemax={maxWidth}
              aria-valuenow={width}
              tabIndex={0}
              className="mw-split-handle"
              onPointerDown={startDrag}
              onDoubleClick={() => onResize(clampWidth(defaultWidth))}
              onKeyDown={(e) => {
                const step = e.shiftKey ? 40 : 10;
                if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  onResize(clampWidth(width + step));
                } else if (e.key === 'ArrowRight') {
                  e.preventDefault();
                  onResize(clampWidth(width - step));
                } else if (e.key === 'Home') {
                  e.preventDefault();
                  onResize(minWidth);
                } else if (e.key === 'End') {
                  e.preventDefault();
                  onResize(maxWidth);
                } else if (e.key === 'Backspace' || e.key === 'Delete') {
                  e.preventDefault();
                  onResize(clampWidth(defaultWidth));
                }
              }}
            />
            <aside aria-label={label} style={{ width }}>
              {inspector}
            </aside>
          </>
        )}
      </div>
    </div>
  );
}
