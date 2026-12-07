/**
 * A grid's own arrangement: the order its reader put its columns in, and
 * the widths they dragged them to. Both live only in the grid that drew
 * them — a reader's arrangement, never the query's, so a refetch, a sort
 * or a page never moves a column the reader placed, and another reader
 * never sees it. The query's columns stay the source of truth: an order
 * that names a column no longer drawn is dropped, and a column the order
 * never named stands after the arranged ones, in the query's order.
 *
 * Widths are layout pixels, the units a column's `width` style speaks
 * (Grid.tsx divides the pointer's screen pixels by the zoom-aware ruler
 * before they arrive here). A column narrower than this does not take a
 * head: its label would be a sliver and its sort a guess.
 */
export const MIN_COLUMN_WIDTH = 48;

/** One arrow-key step on a column's resizer, and the step with Shift held. */
const RESIZE_STEP = 16;
const RESIZE_SHIFT_STEP = 64;

/** The step an arrow key moves a resizer, larger with Shift held. */
export function columnResizeStep(shiftKey: boolean): number {
  return shiftKey ? RESIZE_SHIFT_STEP : RESIZE_STEP;
}

/** A width a column may actually be given: whole pixels, never below its floor — the grid's own, or the wider one its
    type asks (gridSizing.ts columnFloor: a date, a figure or a status chip is never dragged under its value). */
export function clampColumnWidth(width: number, floor = 0): number {
  const least = Math.max(MIN_COLUMN_WIDTH, Math.ceil(floor));
  if (!Number.isFinite(width)) return least;
  return Math.max(least, Math.round(width));
}

/**
 * The columns as drawn, in the reader's order: the order's names first,
 * in the order's order, then every drawn column the order never named,
 * in the order they were drawn. With no order, the drawn order stands.
 */
export function applyColumnOrder(drawn: readonly string[], order: readonly string[] | null): string[] {
  if (!order) return [...drawn];
  const kept = order.filter((name) => drawn.includes(name));
  const placed = new Set(kept);
  return [...kept, ...drawn.filter((name) => !placed.has(name))];
}

/**
 * The order with one column stepped one place left or right, as the
 * header's move buttons and Alt+arrows ask. At either edge, or naming a
 * column the order does not hold, the order stands unchanged.
 */
export function moveColumn(order: readonly string[], name: string, direction: 'left' | 'right'): string[] {
  const at = order.indexOf(name);
  const to = direction === 'left' ? at - 1 : at + 1;
  if (at < 0 || to < 0 || to >= order.length) return [...order];
  const next = [...order];
  const [moved] = next.splice(at, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** The fitted widths, with every width the reader dragged standing in place of its fitted one. */
export function applyColumnWidths(
  fitted: readonly number[],
  columns: readonly string[],
  overrides: Readonly<Record<string, number>>,
  floors: Readonly<Record<string, number>> = {},
): number[] {
  return columns.map((name, index) => {
    const override = overrides[name];
    return override === undefined ? (fitted[index] ?? 0) : clampColumnWidth(override, floors[name]);
  });
}

/** Persisted per-list reader column arrangement: order, dragged widths, and hidden column names. */
interface GridArrangement {
  readonly order: readonly string[] | null;
  readonly widths: Readonly<Record<string, number>>;
  readonly hidden: readonly string[];
}

const ARRANGE_STORAGE_PREFIX = 'mistri.grid.arrange.';

/** Filter out hidden columns while guaranteeing at least one column remains visible. */
export function applyVisibleColumns(drawn: readonly string[], hidden: readonly string[]): string[] {
  if (!hidden.length || drawn.length <= 1) return [...drawn];
  const hiddenSet = new Set(hidden);
  const visible = drawn.filter((name) => !hiddenSet.has(name));
  return visible.length > 0 ? visible : [drawn[0]!];
}

/** Whether a grid arrangement carries any reader-customized order, width, or hidden column. */
export function isCustomArrangement(arrangement: GridArrangement): boolean {
  return Boolean(
    (arrangement.order && arrangement.order.length > 0) || Object.keys(arrangement.widths).length > 0 || arrangement.hidden.length > 0,
  );
}

/** Read a saved grid arrangement from browser localStorage; returns empty defaults when absent or blocked. */
export function readGridArrangement(listKey: string | undefined): GridArrangement {
  const empty: GridArrangement = { order: null, widths: {}, hidden: [] };
  if (!listKey || typeof window === 'undefined') return empty;
  try {
    const raw = window.localStorage.getItem(`${ARRANGE_STORAGE_PREFIX}${encodeURIComponent(listKey)}`);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<GridArrangement> | null;
    if (!parsed || typeof parsed !== 'object') return empty;
    const order = Array.isArray(parsed.order) && parsed.order.every((item) => typeof item === 'string') ? parsed.order : null;
    const hidden = Array.isArray(parsed.hidden) && parsed.hidden.every((item) => typeof item === 'string') ? parsed.hidden : [];
    const widths: Record<string, number> = {};
    if (parsed.widths && typeof parsed.widths === 'object') {
      for (const [col, val] of Object.entries(parsed.widths)) {
        if (typeof val === 'number' && Number.isFinite(val) && val >= MIN_COLUMN_WIDTH) {
          widths[col] = Math.round(val);
        }
      }
    }
    return { order, widths, hidden };
  } catch {
    return empty;
  }
}

/** Save a grid arrangement to browser localStorage, clearing the key when back to defaults. */
export function writeGridArrangement(listKey: string | undefined, arrangement: GridArrangement): void {
  if (!listKey || typeof window === 'undefined') return;
  const key = `${ARRANGE_STORAGE_PREFIX}${encodeURIComponent(listKey)}`;
  try {
    if (!isCustomArrangement(arrangement)) {
      window.localStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(key, JSON.stringify(arrangement));
  } catch {
    /* Storage blocked or full — arrangement still stands in memory. */
  }
}

/** Remove any persisted grid arrangement for `listKey`. */
export function clearGridArrangement(listKey: string | undefined): void {
  if (!listKey || typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(`${ARRANGE_STORAGE_PREFIX}${encodeURIComponent(listKey)}`);
  } catch {
    /* Ignore blocked storage. */
  }
}
