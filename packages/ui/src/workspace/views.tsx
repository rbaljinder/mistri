/** A record set shared across presentations. IDs, never rendered indexes, carry selection and inspection. */
import { useState, useRef, useLayoutEffect, type ReactNode } from 'react';

interface ViewState {
  view: string;
  query: string;
  filters: Readonly<Record<string, string>>;
  selected: string[];
  active: string | null;
}

export function useDataViews<T>(options: {
  rows: readonly T[];
  getId: (row: T) => string;
  searchText: (row: T) => string;
  facets?: Record<string, (row: T) => string>;
  initialView: string;
  initialState?: Partial<ViewState>;
}) {
  const { rows, getId, searchText, facets } = options;
  const [state, set] = useState<ViewState>(() => ({
    view: options.initialView,
    query: '',
    filters: {},
    selected: [],
    active: null,
    ...options.initialState,
  }));
  const update = (patch: Partial<ViewState>) => set((prev) => ({ ...prev, ...patch }));
  const index = new Map(rows.map((row) => [getId(row), row]));
  if (index.size !== rows.length) throw Error('Data views need unique record IDs.');
  const words = state.query.toLocaleLowerCase().trim().split(/\s+/);
  const filters = Object.entries(state.filters);
  const visible = rows.filter((row) => {
    if (!filters.every(([key, value]) => !value || facets?.[key]?.(row) === value)) return false;
    if (!state.query) return true;
    const hay = searchText(row).toLocaleLowerCase();
    return words.every((word) => hay.includes(word));
  });
  const ids = new Set(visible.map(getId));
  const selected = state.selected.filter((id) => index.has(id));
  const visibleSelection = selected.filter((id) => ids.has(id));
  const selectVisible = (keys: readonly string[]) =>
    update({ selected: [...new Set([...selected.filter((id) => !ids.has(id)), ...keys.filter((id) => ids.has(id))])] });
  const toggle = (key: string) =>
    set((prev) => ({
      ...prev,
      selected: prev.selected.includes(key) ? prev.selected.filter((id) => id !== key) : [...prev.selected, key],
    }));
  return {
    ...state,
    selected,
    visibleSelection,
    visible,
    activeRow: state.active === null ? undefined : index.get(state.active),
    selectVisible,
    toggle,
    update,
    resetFilters: () => update({ query: '', filters: {} }),
    clear: () => update({ selected: [] }),
  };
}

/** Only mount the active presentation. Restore its scroll offsets when returning. */
export function ViewSwitcher({
  views,
  value,
  onChange,
  label,
  children,
}: {
  views: readonly { id: string; label: string; icon?: ReactNode }[];
  value: string;
  onChange: (id: string) => void;
  label: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const offsets = useRef(new Map<string, [number, number]>());
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const saved = offsets.current.get(value);
    if (saved) {
      el.scrollTop = saved[0];
      el.scrollLeft = saved[1];
    }
    return () => {
      offsets.current.set(value, [el.scrollTop, el.scrollLeft]);
    };
  }, [value]);
  return (
    <div className="mw-views">
      <div className="mw-switch" role="group" aria-label={label}>
        {views.map((v, i) => (
          <button
            key={v.id}
            type="button"
            aria-pressed={v.id === value}
            onClick={() => onChange(v.id)}
            onKeyDown={(e) => {
              const delta = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
              if (!delta && e.key !== 'Home' && e.key !== 'End') return;
              e.preventDefault();
              const next = delta ? (i + delta + views.length) % views.length : e.key === 'Home' ? 0 : views.length - 1;
              e.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
              onChange(views[next].id);
            }}
          >
            {v.icon}
            {v.label}
          </button>
        ))}
      </div>
      <div className="mw-panel" key={value} ref={panel}>
        {children}
      </div>
    </div>
  );
}
