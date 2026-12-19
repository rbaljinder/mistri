/** Local, account-scoped preferences. Avoid storing record contents, queries or authorization decisions. */
import { useEffect, useState, type ReactNode } from 'react';
interface Preferences {
  width: number;
  recent: string[];
  shortcut: string;
  view: string;
}
function load(key: string): Preferences {
  const defaults = { width: 370, recent: [], shortcut: 'k', view: 'list' };
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (
      raw &&
      Number.isFinite(raw.width) &&
      Array.isArray(raw.recent) &&
      raw.recent.every((s: unknown) => typeof s === 'string') &&
      typeof raw.shortcut === 'string' &&
      /^[a-z]$/.test(raw.shortcut) &&
      typeof raw.view === 'string'
    )
      return { width: Math.max(300, Math.min(620, raw.width)), recent: raw.recent.slice(0, 6), shortcut: raw.shortcut, view: raw.view };
  } catch {
    /* Storage may be disabled. */
  }
  return defaults;
}
/** Mount once per active account. Resolve recent IDs through the current authorized rows before rendering. */
export function useWorkspacePreferences(storageKey: string, onSearch: () => void) {
  const [saved, set] = useState(() => load(storageKey));
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(saved));
    } catch {
      /* private browsing */
    }
  }, [storageKey, saved]);
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        e.repeat ||
        e.defaultPrevented ||
        e.shiftKey ||
        e.altKey ||
        !(e.ctrlKey || e.metaKey) ||
        e.key.toLowerCase() !== saved.shortcut
      )
        return;
      if (document.querySelector('dialog[open],[aria-modal="true"]')) return;
      e.preventDefault();
      onSearch();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [saved.shortcut, onSearch]);
  return {
    ...saved,
    remember: (id: string) => set((old) => ({ ...old, recent: [id, ...old.recent.filter((s) => s !== id)].slice(0, 6) })),
    update: (patch: Partial<Omit<Preferences, 'recent'>>) => set((old) => ({ ...old, ...patch })),
  };
}

export function WorkspaceSplit({
  children,
  inspector,
  width,
  onResize,
  label,
}: {
  children: ReactNode;
  inspector?: ReactNode;
  width: number;
  onResize: (width: number) => void;
  label: string;
}) {
  return (
    <div className="mw-host">
      <div className="mw-split">
        <div className="mw-main">{children}</div>
        {inspector && (
          <aside aria-label={label} style={{ width }}>
            {inspector}
            <label className="mw-resize">
              Panel width
              <input type="range" min={300} max={620} step={10} value={width} onChange={(e) => onResize(Number(e.target.value))} />
            </label>
          </aside>
        )}
      </div>
    </div>
  );
}
