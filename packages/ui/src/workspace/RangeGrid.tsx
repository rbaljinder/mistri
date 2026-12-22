/** Windowed spreadsheet for controlled data. The host commits one fully validated request. */
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  cellDisplayValue,
  cellEditValue,
  colLetter,
  columnSummary,
  computeRangeDragFill,
  copyRange,
  readCells,
  prepareEdits,
  rectangle,
  summarize,
  type Coordinate,
  type GridColumn,
  type GridEdit,
  type GridRange,
} from './ranges.js';

export interface RangeGridSheet {
  readonly id: string;
  readonly label: string;
}

export interface RangeGridSort {
  readonly column: string;
  readonly direction: 'asc' | 'desc';
}

export interface RangeGridWords {
  readonly empty: string;
  readonly formulaBar: string;
  readonly activeCell: string;
  readonly filterPlaceholder: string;
  readonly worksheets: string;
  readonly addSheet: string;
  readonly saving: string;
  readonly editHint: string;
  readonly selectHint: string;
  readonly cancel: string;
  readonly saveCell: string;
  readonly undo: string;
  readonly redo: string;
  readonly selectRow: string;
  readonly selectRows: string;
  readonly deselectRow: string;
  readonly deselectRows: string;
  readonly openRecord: string;
  readonly editCell: string;
  readonly cell: string;
  readonly cells: string;
  readonly sum: string;
  readonly average: string;
  readonly noChanges: string;
  readonly editRefused: string;
  readonly conflict: string;
  readonly finishEditPrompt: string;
  readonly copied: (count: number) => string;
  readonly updated: (count: number) => string;
  readonly undid: (count: number) => string;
  readonly redid: (count: number) => string;
}

const defaultRangeGridWords: RangeGridWords = {
  empty: 'No rows to display.',
  formulaBar: 'Formula bar',
  activeCell: 'Active cell',
  filterPlaceholder: 'Filter…',
  worksheets: 'Worksheets',
  addSheet: 'Add sheet',
  saving: 'Saving…',
  editHint: 'Enter to save · Escape to cancel',
  selectHint: 'Shift + arrows to select',
  cancel: 'Cancel',
  saveCell: 'Save cell',
  undo: 'Undo',
  redo: 'Redo',
  selectRow: 'Select row',
  selectRows: 'Select rows',
  deselectRow: 'Deselect row',
  deselectRows: 'Deselect rows',
  openRecord: 'Open record',
  editCell: 'Edit cell',
  cell: 'cell',
  cells: 'cells',
  sum: 'Sum',
  average: 'Average',
  noChanges: 'No changes',
  editRefused: 'Edit refused.',
  conflict: 'Changed by another editor. Cancel and review the new value.',
  finishEditPrompt: 'Finish editing with Enter or cancel with Escape.',
  copied: (n) => `Copied ${n} cells`,
  updated: (n) => `${n} ${n === 1 ? 'cell updated' : 'cells updated'}`,
  undid: (n) => `Undid ${n} ${n === 1 ? 'change' : 'changes'}`,
  redid: (n) => `Redid ${n} ${n === 1 ? 'change' : 'changes'}`,
};

function isElementRtl(el: Element | null): boolean {
  if (!el) return false;
  const dirHost = el.closest('[dir]');
  const dirAttr = dirHost?.getAttribute('dir')?.toLowerCase();
  if (dirAttr === 'rtl') return true;
  if (dirAttr === 'ltr') return false;
  return typeof getComputedStyle === 'function' && getComputedStyle(el).direction === 'rtl';
}

export interface RangeGridProps<T> {
  label: string;
  rows: readonly T[];
  columns: readonly GridColumn<T>[];
  getId: (row: T) => string;
  onCommit?: (changes: GridEdit<T>[]) => Promise<void> | void;
  onOpen?: (row: T) => void;
  /** Record selection is independent of the transient clipboard range. */
  selectedIds?: readonly string[];
  onSelectedIdsChange?: (ids: string[]) => void;
  groupBy?: (row: T) => string;
  frozen?: number;
  height?: number;
  initialRange?: GridRange;
  /** Controlled active cell or selection rectangle. */
  range?: GridRange;
  /** Fired whenever the active cell or range changes, along with the covered row IDs. */
  onRangeChange?: (range: GridRange, rowIds: string[]) => void;
  /** Show the top `fx` formula/value inspection bar (auto-enabled when any column supplies `editValue`). */
  showFormulaBar?: boolean;
  /** Controlled per-column pixel widths (by `column.id`). */
  columnWidths?: Readonly<Record<string, number>>;
  /** Initial per-column widths when uncontrolled. */
  defaultColumnWidths?: Readonly<Record<string, number>>;
  /** Fired when a column is resized via pointer drag, keyboard, or double-click reset. */
  onColumnWidthsChange?: (widths: Record<string, number>) => void;
  /** Enable interactive column resize handles (defaults to true when `onColumnWidthsChange` or `defaultColumnWidths` is passed, or explicitly set). */
  resizableColumns?: boolean;
  /** Optional multi-sheet tab strip rendered along the bottom edge. */
  sheets?: readonly RangeGridSheet[];
  activeSheetId?: string;
  onSheetChange?: (sheetId: string) => void;
  onAddSheet?: () => void;
  /** Optional pinned summary footer values by `column.id` (overrides per-column `column.summary`). */
  summaryRow?: Readonly<Record<string, string | number | null>>;
  /** Controlled column sort state and change callback. */
  sort?: RangeGridSort | null;
  onSortChange?: (next: RangeGridSort | null) => void;
  /** Controlled inline per-column filter text map and change callback. */
  filters?: Readonly<Record<string, string>>;
  onFilterChange?: (next: Record<string, string>) => void;
  /** Optional custom cell renderer when not actively editing. */
  renderCell?: (value: string | number | null, row: T, column: GridColumn<T>) => ReactNode;
  /** Localized UI labels and status copy. */
  words?: Partial<RangeGridWords>;
}

interface HistoryStep<T> {
  readonly undo: GridEdit<T>[];
  readonly redo: GridEdit<T>[];
}

const MAX_HISTORY = 40;
const MIN_COL_WIDTH = 72;
const MAX_COL_WIDTH = 640;
const rowHeight = 44;
const single = (c: Coordinate) => ({ anchor: c, focus: c });
const clamp = (x: number, max: number) => Math.max(0, Math.min(x, max));

export function RangeGrid<T>({
  rows,
  columns,
  label,
  getId,
  onCommit,
  onOpen,
  selectedIds = [],
  onSelectedIdsChange,
  groupBy,
  frozen = 1,
  height = 440,
  initialRange,
  range: controlledRange,
  onRangeChange,
  showFormulaBar,
  columnWidths: controlledWidths,
  defaultColumnWidths,
  onColumnWidthsChange,
  resizableColumns,
  sheets,
  activeSheetId,
  onSheetChange,
  onAddSheet,
  summaryRow,
  sort,
  onSortChange,
  filters,
  onFilterChange,
  renderCell,
  words: wordOverrides,
}: RangeGridProps<T>) {
  const w: RangeGridWords = { ...defaultRangeGridWords, ...wordOverrides };
  const model = useMemo(() => {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
      const key = groupBy?.(row) ?? '';
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }
    const data: T[] = [],
      offsets: number[] = [],
      lines: Array<{ label: string; count: number } | number> = [];
    for (const [name, list] of groups) {
      if (groupBy) lines.push({ label: name, count: list.length });
      for (const row of list) {
        offsets.push(lines.length);
        lines.push(data.length);
        data.push(row);
      }
    }
    const ids = data.map(getId);
    if (new Set(ids).size !== ids.length || new Set(columns.map((c) => c.id)).size !== columns.length)
      throw Error('Grid row and column IDs must be unique.');
    return { data, lines, offsets, ids };
  }, [rows, groupBy, getId, columns]);
  const { data, lines, offsets, ids } = model;
  const [firstRow, setFirstRow] = useState(0);
  const [message, say] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, edit] = useState<{ id: string; column: string; value: string; original: T } | null>(null);
  const [internalWidths, setInternalWidths] = useState<Record<string, number>>(() => ({ ...defaultColumnWidths }));
  const [undoStack, setUndoStack] = useState<HistoryStep<T>[]>([]);
  const [redoStack, setRedoStack] = useState<HistoryStep<T>[]>([]);
  const [fillTarget, setFillTarget] = useState<Coordinate | null>(null);
  const [fxDraft, setFxDraft] = useState<string | null>(null);
  const normalize = (p: Coordinate) => ({ row: clamp(p.row, data.length - 1), col: clamp(p.col, columns.length - 1) });
  const [internalRange, setInternalRange] = useState<GridRange>(() =>
    initialRange ? { anchor: normalize(initialRange.anchor), focus: normalize(initialRange.focus) } : single({ row: 0, col: 0 }),
  );
  const range: GridRange = controlledRange
    ? { anchor: normalize(controlledRange.anchor), focus: normalize(controlledRange.focus) }
    : internalRange;
  const [order, setOrder] = useState({ ids, columns: columns.map((c) => c.id) });
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef(false),
    filling = useRef(false),
    focus = useRef(false),
    pending = useRef(false);
  // Never apply a selection to different records after filtering, grouping or sorting.
  if (
    order.ids.length !== ids.length ||
    order.ids.some((id, i) => ids[i] !== id) ||
    order.columns.length !== columns.length ||
    order.columns.some((id, i) => id !== columns[i].id)
  ) {
    setOrder({ ids, columns: columns.map((c) => c.id) });
    if (controlledRange === undefined) setInternalRange(single({ row: 0, col: 0 }));
    edit(null);
    setFxDraft(null);
    setFillTarget(null);
  }
  const activeWidthMap = controlledWidths ?? internalWidths;
  const canResize =
    resizableColumns ?? (controlledWidths !== undefined || defaultColumnWidths !== undefined || onColumnWidthsChange !== undefined);
  const widths = columns.map((c) => Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, activeWidthMap[c.id] ?? c.width ?? 152)));
  const starts = widths.map((_, i) => widths.slice(0, i).reduce((x, y) => x + y, 0));
  const totalWidth = widths.reduce((a, b) => a + b, 0);
  const from = Math.max(0, firstRow - 5),
    to = from + Math.ceil(height / rowHeight) + 11;
  const { row, col } = range.focus;
  const bounds = rectangle({ anchor: normalize(range.anchor), focus: normalize(range.focus) });
  const fillPreview = useMemo(() => {
    if (!fillTarget) return null;
    const plan = computeRangeDragFill(data, columns, range, fillTarget);
    return plan ? rectangle(plan.targetRange) : null;
  }, [data, columns, range, fillTarget]);
  const limits = useMemo(
    () =>
      data.length && columns.length ? summarize(data, columns, { anchor: normalize(range.anchor), focus: normalize(range.focus) }) : null,
    [data, columns, range],
  );
  const hasSummaryRow = useMemo(() => Boolean(summaryRow || columns.some((c) => c.summary !== undefined)), [summaryRow, columns]);
  const summaryValues = useMemo(() => {
    if (!hasSummaryRow) return null;
    return columns.map((c) => {
      if (summaryRow && Object.hasOwn(summaryRow, c.id)) return summaryRow[c.id];
      return columnSummary(c, data);
    });
  }, [hasSummaryRow, summaryRow, columns, data]);
  const hasFilterRow = Boolean(onFilterChange && columns.some((c) => c.filterable !== false));
  const formulaBarVisible = Boolean(showFormulaBar);

  useLayoutEffect(() => {
    const root = box.current;
    if (!root || !focus.current || !offsets.length) return;
    const y = offsets[row] * rowHeight;
    if (y < root.scrollTop) root.scrollTop = y;
    else if (y + 2 * rowHeight > root.scrollTop + root.clientHeight) root.scrollTop = y + 2 * rowHeight - root.clientHeight;
    const cell = root.querySelector<HTMLElement>('[data-current]');
    if (!cell) {
      setFirstRow(Math.floor(root.scrollTop / rowHeight));
      return;
    }
    const inset = starts[frozen] ?? 0;
    if (col >= frozen) {
      const rtl = isElementRtl(root);
      if (rtl) {
        const offsetFromStart = Math.abs(root.scrollLeft);
        if (starts[col] < offsetFromStart + inset) root.scrollLeft = -(starts[col] - inset);
        else if (starts[col] + widths[col] > offsetFromStart + root.clientWidth)
          root.scrollLeft = -(starts[col] + widths[col] - root.clientWidth);
      } else {
        if (starts[col] < root.scrollLeft + inset) root.scrollLeft = starts[col] - inset;
        else if (starts[col] + widths[col] > root.scrollLeft + root.clientWidth)
          root.scrollLeft = starts[col] + widths[col] - root.clientWidth;
      }
    }
    cell.focus({ preventScroll: true });
    focus.current = false;
  }, [range, firstRow, editing]);

  if (!limits) return <div role="status">{w.empty}</div>;

  const setColumnWidth = (colId: string, nextWidth: number) => {
    const clamped = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(nextWidth)));
    const nextMap = { ...activeWidthMap, [colId]: clamped };
    if (controlledWidths === undefined) setInternalWidths(nextMap);
    onColumnWidthsChange?.(nextMap);
  };

  const resetColumnWidth = (colId: string) => {
    const nextMap = { ...activeWidthMap };
    delete nextMap[colId];
    if (controlledWidths === undefined) setInternalWidths(nextMap);
    onColumnWidthsChange?.(nextMap);
  };

  const startResizeColumn = (e: ReactPointerEvent<HTMLDivElement>, colId: string, currentWidth: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const rtl = isElementRtl(target);
    const onMove = (ev: PointerEvent) => {
      const delta = rtl ? startX - ev.clientX : ev.clientX - startX;
      setColumnWidth(colId, currentWidth + delta);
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

  const applyRange = (nextRange: GridRange) => {
    const normalized: GridRange = { anchor: normalize(nextRange.anchor), focus: normalize(nextRange.focus) };
    if (controlledRange === undefined) setInternalRange(normalized);
    if (onRangeChange) {
      const rect = rectangle(normalized);
      onRangeChange(normalized, ids.slice(rect.top, rect.bottom + 1));
    }
  };
  const select = (point: Coordinate, extend = false) => {
    if (pending.current) return;
    const next = normalize(point);
    focus.current = true;
    edit(null);
    setFxDraft(null);
    applyRange(extend ? { anchor: range.anchor, focus: next } : single(next));
    say('');
  };

  /* `taken` is what the host having taken the changes does to the history: a step it refused stays where it was, to be
     tried again. */
  const applyChanges = async (changes: GridEdit<T>[], taken: 'record' | (() => void), nextCoord?: Coordinate, notice?: string) => {
    if (pending.current || !onCommit) return;
    try {
      const colById = new Map(columns.map((c) => [c.id, c]));
      const undoEdits: GridEdit<T>[] =
        taken === 'record'
          ? changes.map((ch) => {
              const c = colById.get(ch.column);
              return { row: ch.row, column: ch.column, value: c ? cellEditValue(c, ch.row) : null };
            })
          : [];
      pending.current = true;
      setBusy(true);
      if (changes.length) await onCommit(changes);
      pending.current = false;
      if (taken !== 'record') taken();
      else if (changes.length) {
        setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), { undo: undoEdits, redo: changes }]);
        setRedoStack([]);
      }
      if (nextCoord) select(nextCoord);
      else {
        focus.current = true;
        edit(null);
        setFxDraft(null);
      }
      say(notice ?? (changes.length ? w.updated(changes.length) : w.noChanges));
    } catch (error) {
      say(error instanceof Error ? error.message : w.editRefused);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const commit = async (values: string[][], target = range, next?: Coordinate) => {
    if (pending.current || !onCommit) return;
    try {
      const changes = prepareEdits(data, columns, target, values);
      await applyChanges(changes, 'record', next ?? target.focus);
    } catch (error) {
      say(error instanceof Error ? error.message : w.editRefused);
    }
  };

  const performUndo = async () => {
    if (!undoStack.length || busy || !onCommit) return;
    const step = undoStack[undoStack.length - 1];
    const taken = () => {
      setUndoStack((prev) => prev.slice(0, -1));
      setRedoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), step]);
    };
    await applyChanges(step.undo, taken, undefined, w.undid(step.undo.length));
  };

  const performRedo = async () => {
    if (!redoStack.length || busy || !onCommit) return;
    const step = redoStack[redoStack.length - 1];
    const taken = () => {
      setRedoStack((prev) => prev.slice(0, -1));
      setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), step]);
    };
    await applyChanges(step.redo, taken, undefined, w.redid(step.redo.length));
  };

  const commitDragFill = (target: Coordinate) => {
    const plan = computeRangeDragFill(data, columns, range, target);
    setFillTarget(null);
    if (!plan) return;
    const union: GridRange = {
      anchor: {
        row: Math.min(bounds.top, rectangle(plan.targetRange).top),
        col: Math.min(bounds.left, rectangle(plan.targetRange).left),
      },
      focus: {
        row: Math.max(bounds.bottom, rectangle(plan.targetRange).bottom),
        col: Math.max(bounds.right, rectangle(plan.targetRange).right),
      },
    };
    void commit(plan.values, plan.targetRange, union.focus).then(() => applyRange(union));
  };

  const currentColumn = columns[col],
    currentRow = data[row];
  const editable = !!(onCommit && currentColumn?.parse && currentRow && currentColumn.editable?.(currentRow) !== false);
  const currentEditText = currentColumn && currentRow ? String(cellEditValue(currentColumn, currentRow) ?? '') : '';
  const activeCoordLabel = `${colLetter(col)}${row + 1}`;

  function begin(value?: string) {
    if (!editable || busy) return;
    say('');
    edit({
      id: ids[row],
      column: currentColumn.id,
      value: value ?? currentEditText,
      original: currentRow,
    });
  }
  function finish(next?: Coordinate) {
    if (!editing || busy) return;
    if (!editable || cellEditValue(currentColumn, editing.original) !== cellEditValue(currentColumn, currentRow)) {
      say(w.conflict);
      return;
    }
    void commit([[editing.value]], single({ row, col }), next);
  }
  const selected = new Set(selectedIds);
  const allSelected = ids.slice(bounds.top, bounds.bottom + 1).every((id) => selected.has(id));
  function toggleRows() {
    for (let i = bounds.top; i <= bounds.bottom; i++) {
      if (allSelected) selected.delete(ids[i]);
      else selected.add(ids[i]);
    }
    onSelectedIdsChange?.([...selected]);
  }
  const cycleSort = (colId: string) => {
    if (!onSortChange) return;
    if (!sort || sort.column !== colId) onSortChange({ column: colId, direction: 'asc' });
    else if (sort.direction === 'asc') onSortChange({ column: colId, direction: 'desc' });
    else onSortChange(null);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || busy || editing) return;
    const mod = e.ctrlKey || e.metaKey;
    const lower = e.key.toLowerCase();
    if (mod && lower === 'z') {
      e.preventDefault();
      if (e.shiftKey) void performRedo();
      else void performUndo();
      return;
    }
    if (mod && lower === 'y') {
      e.preventDefault();
      void performRedo();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (onCommit) {
        e.preventDefault();
        void commit([['']], range);
      }
      return;
    }
    const dir = isElementRtl(e.currentTarget) ? -1 : 1;
    const steps: Record<string, [number, number]> = {
      ArrowRight: [0, dir],
      ArrowLeft: [0, -dir],
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      Home: [0, -col],
      End: [0, columns.length - 1 - col],
      PageUp: [-Math.floor(height / rowHeight) + 1, 0],
      PageDown: [Math.floor(height / rowHeight) - 1, 0],
    };
    if (Object.hasOwn(steps, e.key)) {
      e.preventDefault();
      const [dy, dx] = steps[e.key];
      select({ row: row + dy, col: col + dx }, e.shiftKey);
    } else if (mod && e.key === ' ' && onSelectedIdsChange) {
      e.preventDefault();
      toggleRows();
    } else if (e.key === 'Escape') {
      select({ row, col });
    } else if (mod && lower === 'a') {
      e.preventDefault();
      applyRange({ anchor: { row: data.length - 1, col: columns.length - 1 }, focus: { row: 0, col: 0 } });
      focus.current = true;
    } else if (e.key === 'F2' || e.key === 'Enter' || (!mod && !e.altKey && e.key.length === 1)) {
      e.preventDefault();
      if (editable) begin(e.key.length === 1 ? e.key : undefined);
      else if (e.key === 'Enter') onOpen?.(currentRow);
    }
  };
  const columnStyle = (i: number): CSSProperties => ({
    width: widths[i],
    ...(i < frozen ? { position: 'sticky', insetInlineStart: starts[i], zIndex: 1 } : {}),
  });
  const windowStart = Math.min(from, Math.max(0, lines.length - 1));
  const mounted = Array.from({ length: Math.max(0, Math.min(to, lines.length) - windowStart) }, (_, i) => windowStart + i);
  if (offsets[row] !== undefined && !mounted.includes(offsets[row])) mounted.push(offsets[row]);

  return (
    <div className="mw-grid-wrap">
      {formulaBarVisible && (
        <div className="mw-grid-fx" role="region" aria-label={w.formulaBar}>
          <span className="mw-grid-fx-ref" aria-label={w.activeCell}>
            {activeCoordLabel}
            {currentColumn ? ` · ${currentColumn.label}` : ''}
          </span>
          <span className="mw-grid-fx-glyph" aria-hidden="true">
            {editable ? 'fx' : '🔒'}
          </span>
          <input
            className="mw-grid-fx-input"
            aria-label={currentColumn ? `Formula for ${activeCoordLabel} (${currentColumn.label})` : w.formulaBar}
            value={fxDraft ?? (editing ? editing.value : currentEditText)}
            readOnly={!editable || busy}
            onFocus={() => setFxDraft(editing ? editing.value : currentEditText)}
            onChange={(e) => {
              setFxDraft(e.target.value);
              if (editing) edit({ ...editing, value: e.target.value });
            }}
            onBlur={() => setFxDraft(null)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setFxDraft(null);
                focus.current = true;
                box.current?.querySelector<HTMLElement>('[data-current]')?.focus();
              } else if (e.key === 'Enter' && editable) {
                e.preventDefault();
                const nextVal = fxDraft ?? currentEditText;
                setFxDraft(null);
                void commit([[nextVal]], single({ row, col }), { row: row + 1, col });
              }
            }}
          />
        </div>
      )}
      <div
        ref={box}
        className="mw-grid"
        role="grid"
        aria-multiselectable="true"
        aria-label={label}
        aria-rowcount={lines.length + 1 + (hasSummaryRow ? 1 : 0)}
        aria-colcount={columns.length}
        aria-busy={busy}
        style={{ height, '--mw-row': rowHeight + 'px' } as CSSProperties}
        onScroll={(e) => setFirstRow(Math.floor(e.currentTarget.scrollTop / rowHeight))}
        onKeyDown={key}
        onCopy={(e) => {
          if (!editing) {
            e.preventDefault();
            e.clipboardData.setData('text/plain', copyRange(data, columns, range));
            say(w.copied(limits.cells));
          }
        }}
        onCut={(e) => {
          if (!editing && onCommit) {
            e.preventDefault();
            e.clipboardData.setData('text/plain', copyRange(data, columns, range));
            void commit([['']], range);
          }
        }}
        onPaste={(e) => {
          if (!editing && onCommit) {
            e.preventDefault();
            try {
              void commit(readCells(e.clipboardData.getData('text/plain')));
            } catch (error) {
              say(String(error));
            }
          }
        }}
        onPointerUp={() => {
          if (filling.current && fillTarget) commitDragFill(fillTarget);
          filling.current = false;
          drag.current = false;
        }}
      >
        <div role="row" aria-rowindex={1} className="mw-grid-head" style={{ width: totalWidth }}>
          {columns.map((c, i) => {
            const isSorted = sort?.column === c.id;
            const ariaSort =
              onSortChange && c.sortable !== false
                ? isSorted
                  ? sort.direction === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none'
                : undefined;
            return (
              <div key={c.id} role="columnheader" aria-sort={ariaSort} style={columnStyle(i)} className="mw-grid-colhead">
                {onSortChange && c.sortable !== false ? (
                  <button type="button" className="mw-grid-sort" onClick={() => cycleSort(c.id)}>
                    <span>{c.label}</span>
                    {isSorted && <span aria-hidden="true">{sort.direction === 'asc' ? '↑' : '↓'}</span>}
                  </button>
                ) : (
                  <span className="mw-grid-head-label">{c.label}</span>
                )}
                {canResize && (
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={`Resize ${c.label}`}
                    aria-valuemin={MIN_COL_WIDTH}
                    aria-valuemax={MAX_COL_WIDTH}
                    aria-valuenow={widths[i]}
                    tabIndex={0}
                    className="mw-grid-colresize"
                    onPointerDown={(e) => startResizeColumn(e, c.id, widths[i])}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      resetColumnWidth(c.id);
                    }}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      const step = e.shiftKey ? 64 : 16;
                      const dir = isElementRtl(e.currentTarget) ? -1 : 1;
                      if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        setColumnWidth(c.id, widths[i] + step * dir);
                      } else if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        setColumnWidth(c.id, widths[i] - step * dir);
                      } else if (e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Home') {
                        e.preventDefault();
                        resetColumnWidth(c.id);
                      }
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
        {hasFilterRow && (
          <div className="mw-grid-filters" role="row" style={{ width: totalWidth }}>
            {columns.map((c, i) => (
              <div key={c.id} className="mw-grid-filter-cell" style={columnStyle(i)}>
                {c.filterable !== false ? (
                  <input
                    type="search"
                    aria-label={`Filter ${c.label}`}
                    placeholder={w.filterPlaceholder}
                    value={filters?.[c.id] ?? ''}
                    onKeyDown={(e) => e.stopPropagation()}
                    onChange={(e) => onFilterChange?.({ ...(filters ?? {}), [c.id]: e.target.value })}
                  />
                ) : null}
              </div>
            ))}
          </div>
        )}
        <div role="presentation" style={{ height: lines.length * rowHeight, position: 'relative', width: totalWidth }}>
          {mounted.map((index) => {
            const line = lines[index];
            const style: CSSProperties = { position: 'absolute', top: index * rowHeight };
            if (typeof line !== 'number')
              return (
                <div role="row" aria-rowindex={index + 2} key={'group:' + line.label} style={style}>
                  <div role="rowheader" aria-colspan={columns.length}>
                    {line.label} · {line.count}
                  </div>
                </div>
              );
            const r = data[line];
            return (
              <div
                key={'row:' + ids[line]}
                role="row"
                data-picked={selected.has(ids[line]) || undefined}
                aria-rowindex={index + 2}
                style={style}
              >
                {columns.map((c, i) => {
                  const current = line === row && i === col,
                    inRange = line >= bounds.top && line <= bounds.bottom && i >= bounds.left && i <= bounds.right,
                    inFill = Boolean(
                      fillPreview &&
                      line >= fillPreview.top &&
                      line <= fillPreview.bottom &&
                      i >= fillPreview.left &&
                      i <= fillPreview.right,
                    ),
                    isFillCorner = Boolean(onCommit && !editing && line === bounds.bottom && i === bounds.right);
                  const rawDisplay = cellDisplayValue(c, r);
                  const val = String(rawDisplay ?? '—');
                  const editRaw = String(cellEditValue(c, r) ?? '');
                  const writable = !!(onCommit && c.parse && c.editable?.(r) !== false);
                  return (
                    <div
                      key={c.id}
                      role="gridcell"
                      aria-selected={inRange}
                      aria-readonly={!writable}
                      title={val}
                      tabIndex={current ? 0 : -1}
                      style={columnStyle(i)}
                      data-current={current ? '' : undefined}
                      data-fill-target={inFill ? '' : undefined}
                      onPointerDown={(e) => {
                        if (e.button !== 0 || editing || e.pointerType === 'touch') return;
                        drag.current = true;
                        select({ row: line, col: i }, e.shiftKey);
                      }}
                      onPointerEnter={(e) => {
                        if (filling.current && e.buttons === 1) setFillTarget({ row: line, col: i });
                        else if (drag.current && e.buttons === 1 && !editing) select({ row: line, col: i }, true);
                        else if (!e.buttons) {
                          drag.current = false;
                          filling.current = false;
                        }
                      }}
                      onPointerUp={() => {
                        if (filling.current && fillTarget) commitDragFill(fillTarget);
                        filling.current = false;
                        drag.current = false;
                      }}
                      onClick={(e) => {
                        if (editing && !current) {
                          say(w.finishEditPrompt);
                          box.current?.querySelector('input')?.focus();
                          return;
                        }
                        if (!editing && (!current || e.detail === 0)) select({ row: line, col: i }, e.shiftKey);
                      }}
                      onDoubleClick={() => {
                        if (writable && current && !editing && !busy) begin();
                        else if (!editing) onOpen?.(r);
                      }}
                    >
                      {editing && current && editing.id === ids[line] && editing.column === c.id ? (
                        <input
                          autoFocus
                          onDoubleClick={(e) => e.stopPropagation()}
                          aria-label={'Edit ' + c.label}
                          value={editing.value}
                          readOnly={busy}
                          onFocus={(e) => {
                            if (editing.value === editRaw) e.currentTarget.select();
                          }}
                          onChange={(e) => edit({ ...editing, value: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            e.stopPropagation();
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              select({ row, col });
                            }
                            if (e.key === 'Enter' || e.key === 'Tab') {
                              e.preventDefault();
                              finish(e.key === 'Enter' ? { row: row + 1, col } : { row, col: col + (e.shiftKey ? -1 : 1) });
                            }
                          }}
                        />
                      ) : renderCell ? (
                        renderCell(rawDisplay, r, c)
                      ) : (
                        val
                      )}
                      {isFillCorner && (
                        <span
                          className="mw-grid-fill-handle"
                          aria-hidden="true"
                          onPointerDown={(e) => {
                            if (e.button !== 0) return;
                            e.preventDefault();
                            e.stopPropagation();
                            filling.current = true;
                            setFillTarget({ row: line, col: i });
                          }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        {summaryValues && (
          <div role="row" aria-rowindex={lines.length + 2} className="mw-grid-summary" style={{ width: totalWidth }}>
            {columns.map((c, i) => (
              <div key={c.id} role="gridcell" style={columnStyle(i)}>
                {summaryValues[i] ?? ''}
              </div>
            ))}
          </div>
        )}
      </div>
      {sheets && sheets.length > 0 && (
        <div className="mw-grid-tabs" role="tablist" aria-label={w.worksheets}>
          {sheets.map((sheet) => {
            const active = sheet.id === activeSheetId;
            return (
              <button
                key={sheet.id}
                type="button"
                role="tab"
                aria-selected={active}
                className="mw-grid-tab"
                onClick={() => onSheetChange?.(sheet.id)}
              >
                {sheet.label}
              </button>
            );
          })}
          {onAddSheet && (
            <button type="button" className="mw-grid-tab-add" aria-label={w.addSheet} onClick={onAddSheet}>
              +
            </button>
          )}
        </div>
      )}
      <div className="mw-stats">
        <span role="status">{busy ? w.saving : message || (editing ? w.editHint : w.selectHint)}</span>
        {editing ? (
          <>
            <button type="button" disabled={busy} onClick={() => select({ row, col })}>
              {w.cancel}
            </button>
            <button type="button" disabled={busy} onClick={() => finish()}>
              {w.saveCell}
            </button>
          </>
        ) : (
          <>
            {onCommit && (undoStack.length > 0 || redoStack.length > 0) && (
              <>
                <button type="button" disabled={busy || !undoStack.length} onClick={() => void performUndo()}>
                  {w.undo}
                </button>
                <button type="button" disabled={busy || !redoStack.length} onClick={() => void performRedo()}>
                  {w.redo}
                </button>
              </>
            )}
            {onSelectedIdsChange && (
              <button type="button" disabled={busy} onClick={toggleRows}>
                {allSelected
                  ? bounds.top === bounds.bottom
                    ? w.deselectRow
                    : w.deselectRows
                  : bounds.top === bounds.bottom
                    ? w.selectRow
                    : w.selectRows}
              </button>
            )}
            {onOpen && (
              <button type="button" disabled={busy} onClick={() => onOpen(currentRow)}>
                {w.openRecord}
              </button>
            )}
            {editable && (
              <button type="button" disabled={busy} onClick={() => begin()}>
                {w.editCell}
              </button>
            )}
          </>
        )}
        <b>
          {limits.cells} {limits.cells === 1 ? w.cell : w.cells}
        </b>
        {limits.count > 0 && (
          <>
            <span>
              {w.sum} <b>{limits.total}</b>
            </span>
            <span>
              {w.average} <b>{Number(limits.average?.toFixed(2))}</b>
            </span>
          </>
        )}
      </div>
    </div>
  );
}
