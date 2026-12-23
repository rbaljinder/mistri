/**
 * High-performance virtualized spreadsheet grid for Mistri tables (`TableView` Sheet mode).
 *
 * Built on `@tanstack/react-virtual` (row + horizontal column windowing), memoized rows,
 * O(1) rectangular selection math, Excel/Google Sheets TSV/CSV copy & paste, drag-fill
 * progression, per-column write-grant skipping, inline per-cell validation, teammate field
 * lock badges, and single-transaction atomic `$batch` commits with optimistic `If-Match`.
 */
import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { columnKind, primaryKey, type ColumnMeta, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { HttpValues } from '@mistriwork/engine/shared/resourceHttp.js';
import {
  computeDragFill,
  normalizeGridRange,
  parseGridClipboard,
  planGridBatchEdits,
  serializeGridRange,
  summarizeGridSelection,
  type GridBatchPlan,
  type GridCellCoord,
  type GridCellValidationError,
  type GridColumnSpec,
  type GridRowRecord,
  type GridSelectionRange,
} from '../../shared/gridBulkEdit.js';
import { api, columnLabel, keyOf, state, toast } from '../core.js';
import { ownedBy } from '../requestIdentity.js';
import { recordKey as wireKey } from '../resourceRequests.js';
import { updateAttempts } from '../updateAttempts.js';
import { formatNumber } from '../locale.js';
import { liveKeyText, useRecordPresenceViewers, type LivePresenceViewer } from '../liveState.js';
import { addHostListener, removeHostListener, shellRoot } from '../shellHost.js';
import { say } from '../copy/lists/components/SheetGrid.js';
import './SheetGrid.css';

const ROW_HEIGHT = 40;
const ROW_GUTTER_WIDTH = 44;
const DEFAULT_COL_WIDTH = 142;
const MIN_COL_WIDTH = 84;
const MAX_COL_WIDTH = 520;
const WIDE_COL_THRESHOLD = 16;

interface SheetGridProps {
  readonly table: TableMeta;
  readonly rows: readonly Record<string, unknown>[];
  readonly columns: readonly string[];
  readonly editableColumns: ReadonlySet<string>;
  readonly labels?: Readonly<Record<string, string>>;
  /** Optional commit seam for tests or custom hosts; defaults to Mistri's batched update API. */
  readonly onCommitBatch?: (plan: GridBatchPlan) => Promise<void> | void;
  /** Optional explicit viewport height in px (defaults to 520). */
  readonly height?: number;
  /** Number of leading columns pinned horizontally while scrolling (defaults to 1). */
  readonly frozenColumns?: number;
  /** Optional per-column summary totals rendered as a sticky footer row inside the sheet viewport. */
  readonly totals?: Readonly<Record<string, unknown>>;
  /** Optional active sort state reflected via `aria-sort` on column headers. */
  readonly sort?: { readonly column: string; readonly direction: 'asc' | 'desc' } | null;
  /** Optional column sort handler wired to clickable column headers. */
  readonly onSort?: (column: string) => void;
  /** Optional quick add-row callback surfaced in the sheet footer bar. */
  readonly onAddRow?: () => void;
}

function mapColumnSpec(colName: string, meta: ColumnMeta | undefined, editable: boolean): GridColumnSpec {
  const kind = meta ? columnKind(meta.type) : 'text';
  const type: GridColumnSpec['type'] =
    kind === 'number'
      ? /\bint/i.test(meta?.type ?? '')
        ? 'integer'
        : 'number'
      : kind === 'boolean'
        ? 'boolean'
        : kind === 'date'
          ? 'date'
          : 'text';
  const allowed = meta?.allowed?.length ? meta.allowed : undefined;
  return {
    name: colName,
    writable: editable && meta?.writable !== false && meta?.changesBy !== 'actions' && !meta?.primaryKey,
    type,
    required: meta ? meta.nullable === false && !meta.primaryKey : false,
    ...(allowed ? { allowed } : {}),
  };
}

/** A range's worth of nothing, to clear it with. */
const emptyRange = (range: { top: number; bottom: number; left: number; right: number }) =>
  Array.from({ length: range.bottom - range.top + 1 }, () => Array.from({ length: range.right - range.left + 1 }, () => ''));

function cellKey(rowIndex: number, colIndex: number): string {
  return `${rowIndex}:${colIndex}`;
}

function activeLocale(): string | undefined {
  const rootLang = shellRoot()?.getAttribute('lang');
  if (rootLang) return rootLang;
  if (typeof navigator !== 'undefined' && navigator.language) return navigator.language;
  return undefined;
}

function formatCellValue(value: unknown, colName?: string, meta?: ColumnMeta, row?: Record<string, unknown>): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value) && colName) {
    const display = (meta as { display?: { format?: string; currency?: string | { column?: string }; whole?: boolean } } | undefined)
      ?.display;
    const locale = activeLocale();
    if (display?.format === 'percent') {
      return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
        value > 1 || value < -1 ? value / 100 : value,
      );
    }
    const explicitCurrency =
      typeof display?.currency === 'string'
        ? display.currency
        : display?.currency?.column && row && typeof row[display.currency.column] === 'string'
          ? String(row[display.currency.column])
          : undefined;
    const isMoney =
      display?.format === 'money' ||
      (!display?.format && /price|cap|arr|mrr|budget|actual|forecast|amount|revenue|cost|salary|balance/i.test(colName));
    if (isMoney) {
      const currency = explicitCurrency && /^[A-Z]{3}$/i.test(explicitCurrency) ? explicitCurrency.toUpperCase() : 'USD';
      if (Math.abs(value) >= 1_000_000) {
        return new Intl.NumberFormat(locale, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 }).format(value);
      }
      return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        minimumFractionDigits: display?.whole || Math.abs(value) >= 1000 ? 0 : 2,
        maximumFractionDigits: display?.whole ? 0 : 2,
      }).format(value);
    }
  }
  return String(value);
}

function sheetStatusTone(colName: string, value: unknown): 'good' | 'warn' | 'bad' | 'neutral' | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (!/rating|conviction|status|priority|stage/i.test(colName)) return null;
  const s = value.trim().toLowerCase();
  if (/outperform|high|approved|published|active|won|paid|done|open/.test(s)) return 'good';
  if (/underperform|urgent|critical|blocked|failed|rejected|overdue/.test(s)) return 'bad';
  if (/review|medium|waiting|pending|in_review|draft|proposal|hold/.test(s)) return 'warn';
  return 'neutral';
}

function columnHeaderIcon(col: GridColumnSpec, isFrozen: boolean): ComponentProps<typeof Icon>['name'] {
  if (isFrozen) return 'push-pin';
  if (col.type === 'date' || /date|_at$/i.test(col.name)) return 'calendar';
  if (col.type === 'number' || col.type === 'integer') {
    return /price|cap|arr|mrr|budget|actual|forecast|amount|revenue|cost|salary|balance/i.test(col.name) ? 'currency-dollar' : 'hash';
  }
  if (/rating|conviction|status|priority|stage/i.test(col.name)) return 'tag';
  if (/owner|assignee|author|user|lead|rep/i.test(col.name)) return 'user';
  if (/sector|account|company|org|department/i.test(col.name)) return 'buildings';
  if (/note|body|summary|description|thesis/i.test(col.name)) return 'file-text';
  return 'list';
}

function colLetter(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

interface SheetRowProps {
  readonly rowIndex: number;
  readonly row: GridRowRecord;
  readonly tableId: string;
  readonly recordKeyText: string;
  readonly columns: readonly GridColumnSpec[];
  readonly visibleColIndices: readonly number[];
  readonly colWidths: readonly number[];
  readonly frozenCount: number;
  readonly frozenOffsets: readonly number[];
  readonly topOffset: number;
  readonly selection: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number } | null;
  readonly fillBounds: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number } | null;
  readonly active: GridCellCoord | null;
  readonly editingCoord: GridCellCoord | null;
  readonly editDraft: string;
  readonly pendingRow: Readonly<Record<string, unknown>> | undefined;
  readonly rowErrors: ReadonlyMap<string, string> | undefined;
  readonly onEditDraftChange: (value: string) => void;
  readonly onCommitEdit: (moveDir?: 'down' | 'right' | 'left', explicitValue?: string) => void;
  readonly onCancelEdit: () => void;
  readonly onCellPointerDown: (row: number, col: number, shift: boolean) => void;
  readonly onCellPointerEnter: (row: number, col: number) => void;
  readonly onCellDoubleClick: (row: number, col: number) => void;
  readonly onFillHandleDown: (e: PointerEvent<HTMLSpanElement>) => void;
}

/** A record's unsaved cells. Kept by record, never by place: rows move (one is added, a page is turned) while a
    person types, and a change kept by place was saved to whatever record had come to stand there. */
interface PendingRow {
  readonly row: GridRowRecord;
  /** What each cell held when it was changed: what the save expects to find, so a colleague's newer value is not written over unseen. */
  readonly was: Readonly<Record<string, unknown>>;
  readonly input: Readonly<Record<string, unknown>>;
}
type Pending = ReadonlyMap<string, PendingRow>;

const toHttpValues = (record: Readonly<Record<string, unknown>>): HttpValues => {
  const out: HttpValues = {};
  for (const [k, v] of Object.entries(record)) {
    if (v === null || v === undefined) out[k] = null;
    else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else out[k] = String(v);
  }
  return out;
};

/** What is left unsaved once `saved` is: a cell changed again meanwhile, now against the value that was saved. */
function without(pending: Pending, saved: Pending): Pending {
  const left = new Map(pending);
  for (const [id, done] of saved) {
    const now = left.get(id);
    if (!now) continue;
    const input = Object.fromEntries(Object.entries(now.input).filter(([name, value]) => !Object.is(done.input[name], value)));
    if (Object.keys(input).length) left.set(id, { row: now.row, was: { ...now.was, ...done.input }, input });
    else left.delete(id);
  }
  return left;
}

function sameBounds(
  a: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number } | null,
  b: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number } | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.top === b.top && a.bottom === b.bottom && a.left === b.left && a.right === b.right;
}

function sameRowProps(prev: SheetRowProps, next: SheetRowProps): boolean {
  return (
    prev.rowIndex === next.rowIndex &&
    prev.row === next.row &&
    prev.topOffset === next.topOffset &&
    prev.pendingRow === next.pendingRow &&
    prev.rowErrors === next.rowErrors &&
    prev.colWidths === next.colWidths &&
    prev.frozenCount === next.frozenCount &&
    prev.frozenOffsets === next.frozenOffsets &&
    prev.visibleColIndices === next.visibleColIndices &&
    prev.active?.col === next.active?.col &&
    prev.active?.row === next.active?.row &&
    prev.editingCoord?.col === next.editingCoord?.col &&
    prev.editingCoord?.row === next.editingCoord?.row &&
    prev.editDraft === next.editDraft &&
    sameBounds(prev.selection, next.selection) &&
    sameBounds(prev.fillBounds, next.fillBounds)
  );
}

const SheetRow = memo(function SheetRow({
  rowIndex,
  row,
  tableId,
  recordKeyText,
  columns,
  visibleColIndices,
  colWidths,
  frozenCount,
  frozenOffsets,
  topOffset,
  selection,
  fillBounds,
  active,
  editingCoord,
  editDraft,
  pendingRow,
  rowErrors,
  onEditDraftChange,
  onCommitEdit,
  onCancelEdit,
  onCellPointerDown,
  onCellPointerEnter,
  onCellDoubleClick,
  onFillHandleDown,
}: SheetRowProps) {
  const viewers: readonly LivePresenceViewer[] = useRecordPresenceViewers(tableId, recordKeyText);
  const locksByField = useMemo(() => {
    if (!viewers.length) return null;
    const map = new Map<string, LivePresenceViewer>();
    for (const v of viewers) {
      if (v.mode === 'editing' && v.activeField) map.set(v.activeField, v);
    }
    return map.size ? map : null;
  }, [viewers]);

  return (
    <div className="sheet-grid-row" role="row" aria-rowindex={rowIndex + 2} style={{ transform: `translateY(${topOffset}px)` }}>
      <div className={`sheet-grid-gutter${active !== null ? ' is-active-row' : ''}`} aria-hidden="true">
        {rowIndex + 1}
      </div>
      {visibleColIndices.map((colIndex) => {
        const col = columns[colIndex]!;
        const isFrozen = colIndex < frozenCount;
        const isFrozenEdge = isFrozen && colIndex === frozenCount - 1;
        const inSelection =
          selection !== null &&
          rowIndex >= selection.top &&
          rowIndex <= selection.bottom &&
          colIndex >= selection.left &&
          colIndex <= selection.right;
        const isActive = active !== null && active.row === rowIndex && active.col === colIndex;
        const isFillTarget =
          fillBounds !== null &&
          rowIndex >= fillBounds.top &&
          rowIndex <= fillBounds.bottom &&
          colIndex >= fillBounds.left &&
          colIndex <= fillBounds.right &&
          !inSelection;
        const isBottomRight = selection !== null && rowIndex === selection.bottom && colIndex === selection.right;
        const isEditing = editingCoord !== null && editingCoord.row === rowIndex && editingCoord.col === colIndex;
        const hasPending = Boolean(pendingRow && Object.hasOwn(pendingRow, col.name));
        const errorMsg = rowErrors?.get(col.name);
        const fieldLock = locksByField?.get(col.name);
        const value = hasPending ? pendingRow![col.name] : row.values[col.name];
        const isNumeric = col.type === 'integer' || col.type === 'number';
        const cls = [
          'sheet-grid-cell',
          isFrozen ? 'is-frozen' : '',
          isFrozenEdge ? 'is-frozen-edge' : '',
          isNumeric ? 'is-numeric' : '',
          !col.writable ? 'is-readonly' : '',
          inSelection ? 'is-selected' : '',
          isActive ? 'is-active' : '',
          isFillTarget ? 'is-fill-target' : '',
          hasPending ? 'is-pending' : '',
          errorMsg ? 'is-invalid' : '',
          fieldLock ? 'is-locked' : '',
        ]
          .filter(Boolean)
          .join(' ');

        return (
          <div
            key={col.name}
            role="gridcell"
            aria-colindex={colIndex + 1}
            aria-selected={inSelection || undefined}
            aria-readonly={!col.writable || undefined}
            aria-invalid={errorMsg ? true : undefined}
            title={errorMsg ?? (!col.writable ? say('readOnlyColumn') : undefined)}
            data-sheet-row={rowIndex}
            data-sheet-col={colIndex}
            data-field-lock={fieldLock ? 'active' : undefined}
            className={cls}
            style={{
              width: `${colWidths[colIndex] ?? DEFAULT_COL_WIDTH}px`,
              ...(isFrozen ? { left: `${frozenOffsets[colIndex] ?? ROW_GUTTER_WIDTH}px` } : {}),
            }}
            onPointerDown={(e) => {
              if (isEditing) return;
              onCellPointerDown(rowIndex, colIndex, e.shiftKey);
            }}
            onPointerEnter={() => onCellPointerEnter(rowIndex, colIndex)}
            onDoubleClick={() => onCellDoubleClick(rowIndex, colIndex)}
          >
            {isEditing ? (
              col.allowed?.length ? (
                <select
                  className="sheet-grid-input sheet-grid-select"
                  autoFocus
                  value={editDraft}
                  aria-label={col.name}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    onEditDraftChange(nextVal);
                    onCommitEdit(undefined, nextVal);
                  }}
                  onBlur={() => onCommitEdit()}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      onCancelEdit();
                    }
                  }}
                >
                  {col.allowed.map((opt) => (
                    <option key={String(opt)} value={String(opt)}>
                      {String(opt).replace(/_/g, ' ')}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="sheet-grid-input"
                  autoFocus
                  value={editDraft}
                  aria-label={col.name}
                  onChange={(e) => onEditDraftChange(e.target.value)}
                  onBlur={() => onCommitEdit()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      onCommitEdit('down');
                    } else if (e.key === 'Tab') {
                      e.preventDefault();
                      e.stopPropagation();
                      onCommitEdit(e.shiftKey ? 'left' : 'right');
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      onCancelEdit();
                    }
                  }}
                />
              )
            ) : (
              <>
                {(() => {
                  const pillTone = sheetStatusTone(col.name, value);
                  if (pillTone) {
                    return (
                      <span className="sheet-grid-pill" data-tone={pillTone}>
                        <span className="sheet-grid-pill-dot" aria-hidden="true" />
                        <span>{String(value).replace(/_/g, ' ')}</span>
                      </span>
                    );
                  }
                  return <span className="sheet-grid-cell-text">{formatCellValue(value, col.name)}</span>;
                })()}
                {fieldLock && <span className="sheet-grid-lock-pill">{say('editingBy', { initials: fieldLock.initials })}</span>}
              </>
            )}
            {isBottomRight && !isEditing && (
              <span
                className="sheet-grid-fill-handle"
                role="presentation"
                data-drag-fill-handle="true"
                title={say('dragFillHandle')}
                onPointerDown={onFillHandleDown}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}, sameRowProps);

export function SheetGrid({
  table,
  rows,
  columns,
  editableColumns,
  labels,
  onCommitBatch,
  height = 520,
  frozenColumns = 1,
  totals,
  sort,
  onSort,
  onAddRow,
}: SheetGridProps) {
  const client = useQueryClient();
  const pkCols = useMemo(() => primaryKey(table), [table]);
  const keyCol = pkCols[0] ?? 'id';

  const colSpecs = useMemo<readonly GridColumnSpec[]>(() => {
    const byName = new Map(table.columns.map((c) => [c.name, c]));
    return columns.map((name) => mapColumnSpec(name, byName.get(name), editableColumns.has(name)));
  }, [table.columns, columns, editableColumns]);

  const [colWidthOverrides, setColWidthOverrides] = useState<Readonly<Record<string, number>>>(() => ({}));
  const colWidths = useMemo(
    () =>
      colSpecs.map(
        (c, idx) => colWidthOverrides[c.name] ?? (idx === 0 ? 144 : c.type === 'number' || c.type === 'integer' ? 116 : DEFAULT_COL_WIDTH),
      ),
    [colSpecs, colWidthOverrides],
  );
  const frozenCount = Math.max(0, Math.min(frozenColumns, colSpecs.length));
  const frozenOffsets = useMemo<readonly number[]>(() => {
    const out: number[] = [];
    let left = ROW_GUTTER_WIDTH;
    for (let i = 0; i < frozenCount; i++) {
      out.push(left);
      left += colWidths[i] ?? DEFAULT_COL_WIDTH;
    }
    return out;
  }, [frozenCount, colWidths]);

  const gridRows = useMemo<readonly GridRowRecord[]>(
    () =>
      rows.map((row, idx) => {
        const key = keyOf(table, row) as Record<string, unknown> | null;
        const id = key && key[keyCol] !== undefined ? String(key[keyCol]) : String(row[keyCol] ?? idx);
        const etag = typeof row._etag === 'string' ? row._etag : typeof row.etag === 'string' ? row.etag : undefined;
        return { id, ...(etag ? { etag } : {}), values: row };
      }),
    [rows, table, keyCol],
  );
  const recordIds = useMemo<readonly string[]>(
    () =>
      rows.map((row, idx) => {
        const key = keyOf(table, row) as Record<string, unknown> | null;
        return key ? liveKeyText(key) : `#${idx}`;
      }),
    [rows, table],
  );

  const [range, setRange] = useState<GridSelectionRange>({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } });
  const [dragging, setDragging] = useState<'select' | 'fill' | null>(null);
  const [fillEnd, setFillEnd] = useState<GridCellCoord | null>(null);
  const [editing, setEditing] = useState<{ readonly id: string; readonly col: number } | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [pending, setPending] = useState<Pending>(() => new Map());
  const [undoStack, setUndoStack] = useState<readonly Pending[]>(() => []);
  const [redoStack, setRedoStack] = useState<readonly Pending[]>(() => []);
  const [errors, setErrors] = useState<readonly GridCellValidationError[]>([]);
  const [skippedReadOnly, setSkippedReadOnly] = useState(0);
  const [saving, setSaving] = useState(false);

  const editingCoord = useMemo<GridCellCoord | null>(() => {
    const row = editing ? recordIds.indexOf(editing.id) : -1;
    return editing && row >= 0 ? { row, col: editing.col } : null;
  }, [editing, recordIds]);

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const rowVirtualizer = useVirtualizer({
    count: gridRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
    initialRect: { width: 960, height },
  });

  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: colSpecs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => colWidths[index] ?? DEFAULT_COL_WIDTH,
    overscan: 4,
    initialRect: { width: 960, height },
    enabled: colSpecs.length > WIDE_COL_THRESHOLD,
  });

  const visibleColIndices = useMemo<readonly number[]>(() => {
    if (colSpecs.length <= WIDE_COL_THRESHOLD) return colSpecs.map((_, idx) => idx);
    const virtual = colVirtualizer.getVirtualItems().map((v) => v.index);
    const pinned: number[] = [];
    for (let i = 0; i < frozenCount; i++) {
      if (!virtual.includes(i)) pinned.push(i);
    }
    return pinned.length ? [...pinned, ...virtual] : virtual;
  }, [colSpecs, colVirtualizer, frozenCount]);

  const effectiveRows = useMemo<readonly GridRowRecord[]>(() => {
    if (!pending.size) return gridRows;
    return gridRows.map((row, idx) => {
      const patch = pending.get(recordIds[idx]!)?.input;
      return patch ? { ...row, values: { ...row.values, ...patch } } : row;
    });
  }, [gridRows, recordIds, pending]);

  const normRange = useMemo(
    () => (gridRows.length && colSpecs.length ? normalizeGridRange(range, gridRows.length, colSpecs.length) : null),
    [range, gridRows.length, colSpecs.length],
  );

  const fillBounds = useMemo(() => {
    if (dragging !== 'fill' || !normRange || !fillEnd) return null;
    return {
      top: Math.min(normRange.top, fillEnd.row),
      bottom: Math.max(normRange.bottom, fillEnd.row),
      left: Math.min(normRange.left, fillEnd.col),
      right: Math.max(normRange.right, fillEnd.col),
    };
  }, [dragging, normRange, fillEnd]);

  const errorsByRow = useMemo(() => {
    const map = new Map<number, Map<string, string>>();
    for (const err of errors) {
      let inner = map.get(err.rowIndex);
      if (!inner) {
        inner = new Map();
        map.set(err.rowIndex, inner);
      }
      inner.set(err.column, err.message);
    }
    return map;
  }, [errors]);

  const stats = useMemo(
    () => (normRange ? summarizeGridSelection(effectiveRows, colSpecs, range) : { cellCount: 0, numericCount: 0, sum: 0, avg: 0 }),
    [effectiveRows, colSpecs, range, normRange],
  );

  const pendingCellCount = useMemo(() => {
    let n = 0;
    for (const { input } of pending.values()) n += Object.keys(input).length;
    return n;
  }, [pending]);

  const applyMatrixAt = useCallback(
    (anchor: GridCellCoord, matrix: readonly (readonly string[])[]) => {
      if (!matrix.length) return;
      const plan = planGridBatchEdits({
        resource: table.id,
        keyColumn: keyCol,
        rows: effectiveRows,
        columns: colSpecs,
        anchor,
        matrix,
      });
      setSkippedReadOnly(plan.skippedReadOnlyCells);
      if (!plan.ok) {
        setErrors(plan.errors);
        return;
      }
      setErrors([]);
      if (!plan.operations.length) return;
      setUndoStack((hist) => [...hist.slice(-39), pending]);
      setRedoStack([]);
      setPending((prev) => {
        const next = new Map(prev);
        for (const op of plan.operations) {
          const rowIdx = Number(op.id.split('-')[1]);
          if (!Number.isInteger(rowIdx)) continue;
          const id = recordIds[rowIdx]!;
          const row = gridRows[rowIdx]!;
          const before = next.get(id);
          const was = Object.fromEntries(Object.keys(op.input).map((name) => [name, row.values[name]]));
          next.set(id, { row: before?.row ?? row, was: { ...was, ...before?.was }, input: { ...before?.input, ...op.input } });
        }
        return next;
      });
    },
    [table.id, keyCol, gridRows, recordIds, effectiveRows, colSpecs, pending],
  );

  const undoPending = useCallback(() => {
    if (!undoStack.length) return;
    const prevSnapshot = undoStack[undoStack.length - 1]!;
    setUndoStack((hist) => hist.slice(0, -1));
    setRedoStack((hist) => [...hist.slice(-39), pending]);
    setPending(prevSnapshot);
    setErrors([]);
  }, [undoStack, pending]);

  const redoPending = useCallback(() => {
    if (!redoStack.length) return;
    const nextSnapshot = redoStack[redoStack.length - 1]!;
    setRedoStack((hist) => hist.slice(0, -1));
    setUndoStack((hist) => [...hist.slice(-39), pending]);
    setPending(nextSnapshot);
    setErrors([]);
  }, [redoStack, pending]);

  const beginEdit = useCallback(
    (rowIdx: number, colIdx: number, initialValue?: string) => {
      const col = colSpecs[colIdx];
      const row = effectiveRows[rowIdx];
      if (!col || !row || !col.writable) return;
      setEditing({ id: recordIds[rowIdx]!, col: colIdx });
      setEditDraft(initialValue !== undefined ? initialValue : formatCellValue(row.values[col.name]));
    },
    [colSpecs, recordIds, effectiveRows],
  );

  const [fxDraft, setFxDraft] = useState<string | null>(null);

  const commitInlineEdit = useCallback(
    (moveDir?: 'down' | 'right' | 'left', explicitValue?: string) => {
      if (!editingCoord) return;
      const { row, col } = editingCoord;
      applyMatrixAt({ row, col }, [[explicitValue !== undefined ? explicitValue : editDraft]]);
      setEditing(null);
      if (moveDir === 'down') {
        const nextRow = Math.min(gridRows.length - 1, row + 1);
        setRange({ anchor: { row: nextRow, col }, focus: { row: nextRow, col } });
      } else if (moveDir === 'right') {
        const nextCol = Math.min(colSpecs.length - 1, col + 1);
        setRange({ anchor: { row, col: nextCol }, focus: { row, col: nextCol } });
      } else if (moveDir === 'left') {
        const nextCol = Math.max(0, col - 1);
        setRange({ anchor: { row, col: nextCol }, focus: { row, col: nextCol } });
      }
      rootRef.current?.focus();
    },
    [editingCoord, editDraft, applyMatrixAt, gridRows.length, colSpecs.length],
  );

  const startColumnResize = useCallback((colName: string, startWidth: number, e: PointerEvent<HTMLSpanElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const onMove = (ev: Event) => {
      const pe = ev as globalThis.PointerEvent;
      const nextWidth = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(startWidth + (pe.clientX - startX))));
      setColWidthOverrides((prev) => (prev[colName] === nextWidth ? prev : { ...prev, [colName]: nextWidth }));
    };
    const onUp = () => {
      removeHostListener(window, 'pointermove', onMove);
      removeHostListener(window, 'pointerup', onUp);
      removeHostListener(window, 'pointercancel', onUp);
    };
    addHostListener(window, 'pointermove', onMove);
    addHostListener(window, 'pointerup', onUp);
    addHostListener(window, 'pointercancel', onUp);
  }, []);

  const onCellPointerDown = useCallback((row: number, col: number, shift: boolean) => {
    setEditing(null);
    setDragging('select');
    setRange((prev) => (shift ? { anchor: prev.anchor, focus: { row, col } } : { anchor: { row, col }, focus: { row, col } }));
  }, []);

  const onCellPointerEnter = useCallback(
    (row: number, col: number) => {
      if (dragging === 'select') {
        setRange((prev) => ({ anchor: prev.anchor, focus: { row, col } }));
      } else if (dragging === 'fill') {
        setFillEnd({ row, col });
      }
    },
    [dragging],
  );

  const onFillHandleDown = useCallback((e: PointerEvent<HTMLSpanElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging('fill');
    setFillEnd(null);
  }, []);

  const finishPointerDrag = useCallback(() => {
    if (dragging === 'fill' && normRange && fillBounds) {
      const srcValues: string[][] = [];
      for (let r = normRange.top; r <= normRange.bottom; r++) {
        const line: string[] = [];
        for (let c = normRange.left; c <= normRange.right; c++) {
          line.push(formatCellValue(effectiveRows[r]!.values[colSpecs[c]!.name]));
        }
        srcValues.push(line);
      }
      const targetRows = fillBounds.bottom - fillBounds.top + 1;
      const targetCols = fillBounds.right - fillBounds.left + 1;
      const filled = computeDragFill(srcValues, targetRows, targetCols);
      applyMatrixAt({ row: fillBounds.top, col: fillBounds.left }, filled);
      setRange({
        anchor: { row: fillBounds.top, col: fillBounds.left },
        focus: { row: fillBounds.bottom, col: fillBounds.right },
      });
    }
    setDragging(null);
    setFillEnd(null);
  }, [dragging, normRange, fillBounds, effectiveRows, colSpecs, applyMatrixAt]);

  const sheetNow = useRef({ apply: applyMatrixAt, ids: recordIds });
  sheetNow.current = { apply: applyMatrixAt, ids: recordIds };
  const handleCopy = useCallback(
    /** Whether the clipboard took the cells: a cut takes them off the sheet only then. */
    async (e?: ClipboardEvent<HTMLDivElement>): Promise<boolean> => {
      if (!normRange) return false;
      const tsv = serializeGridRange(effectiveRows, colSpecs, range, 'tsv');
      if (e?.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData('text/plain', tsv);
      } else {
        try {
          await navigator.clipboard.writeText(tsv);
        } catch {
          toast(say('common.theBrowserRefusedClipboard'), 'error');
          return false;
        }
      }
      toast(say('copiedCells', { count: stats.cellCount }));
      return true;
    },
    [normRange, effectiveRows, colSpecs, range, stats.cellCount],
  );

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      if (editingCoord) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!text || !normRange) return;
      e.preventDefault();
      const matrix = parseGridClipboard(text);
      applyMatrixAt({ row: normRange.top, col: normRange.left }, matrix);
    },
    [editingCoord, normRange, applyMatrixAt],
  );

  const resetColumnWidth = useCallback((colName: string) => {
    setColWidthOverrides((prev) => {
      if (!(colName in prev)) return prev;
      const next = { ...prev };
      delete next[colName];
      return next;
    });
  }, []);

  const nudgeColumnWidth = useCallback((colName: string, currentWidth: number, delta: number) => {
    const nextWidth = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(currentWidth + delta)));
    setColWidthOverrides((prev) => (prev[colName] === nextWidth ? prev : { ...prev, [colName]: nextWidth }));
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (editingCoord || !gridRows.length || !colSpecs.length) return;
      const { focus } = range;
      const move = (dRow: number, dCol: number) => {
        e.preventDefault();
        const nextRow = Math.max(0, Math.min(gridRows.length - 1, focus.row + dRow));
        const nextCol = Math.max(0, Math.min(colSpecs.length - 1, focus.col + dCol));
        setRange((prev) =>
          e.shiftKey
            ? { anchor: prev.anchor, focus: { row: nextRow, col: nextCol } }
            : { anchor: { row: nextRow, col: nextCol }, focus: { row: nextRow, col: nextCol } },
        );
        rowVirtualizer.scrollToIndex(nextRow, { align: 'auto' });
      };
      const jumpTo = (nextRow: number, nextCol: number) => {
        e.preventDefault();
        const r = Math.max(0, Math.min(gridRows.length - 1, nextRow));
        const c = Math.max(0, Math.min(colSpecs.length - 1, nextCol));
        setRange((prev) =>
          e.shiftKey ? { anchor: prev.anchor, focus: { row: r, col: c } } : { anchor: { row: r, col: c }, focus: { row: r, col: c } },
        );
        rowVirtualizer.scrollToIndex(r, { align: 'auto' });
      };
      const clearSelection = () => {
        if (!normRange) return;
        applyMatrixAt({ row: normRange.top, col: normRange.left }, emptyRange(normRange));
      };
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === 'ArrowDown') move(1, 0);
      else if (e.key === 'ArrowUp') move(-1, 0);
      else if (e.key === 'ArrowRight') move(0, 1);
      else if (e.key === 'ArrowLeft') move(0, -1);
      else if (e.key === 'PageDown') move(10, 0);
      else if (e.key === 'PageUp') move(-10, 0);
      else if (e.key === 'Home') jumpTo(mod ? 0 : focus.row, 0);
      else if (e.key === 'End') jumpTo(mod ? gridRows.length - 1 : focus.row, colSpecs.length - 1);
      else if (e.key === 'Tab') move(0, e.shiftKey ? -1 : 1);
      else if (e.key === 'Enter' || e.key === 'F2') {
        e.preventDefault();
        beginEdit(focus.row, focus.col);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && normRange) {
        e.preventDefault();
        clearSelection();
      } else if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setRange({ anchor: { row: 0, col: 0 }, focus: { row: gridRows.length - 1, col: colSpecs.length - 1 } });
      } else if (mod && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        void handleCopy();
      } else if (mod && e.key.toLowerCase() === 'x' && normRange) {
        e.preventDefault();
        /* Cleared once the clipboard has them, and only where the same records still stand: other rows may have arrived
           in their place while it answered. */
        const { top, bottom, left } = normRange;
        const cut = String(recordIds.slice(top, bottom + 1));
        void handleCopy().then((took) => {
          const { apply, ids } = sheetNow.current;
          if (took && String(ids.slice(top, bottom + 1)) === cut) apply({ row: top, col: left }, emptyRange(normRange));
        });
      } else if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redoPending();
        else undoPending();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redoPending();
      } else if (!mod && !e.altKey && e.key.length === 1) {
        const col = colSpecs[focus.col];
        if (col?.writable) {
          e.preventDefault();
          beginEdit(focus.row, focus.col, e.key);
        }
      }
    },
    [
      editingCoord,
      gridRows.length,
      colSpecs,
      range,
      normRange,
      rowVirtualizer,
      beginEdit,
      applyMatrixAt,
      handleCopy,
      recordIds,
      undoPending,
      redoPending,
    ],
  );

  const commitPending = useCallback(async () => {
    if (!pending.size || errors.length > 0 || saving) return;
    setSaving(true);
    /* In the order they stand; a record on another page is saved with the rest, after them. */
    const place = (id: string) => (recordIds.includes(id) ? recordIds.indexOf(id) : recordIds.length);
    const asked = [...pending].sort(([a], [b]) => place(a) - place(b));
    const saved = new Map<string, PendingRow>();
    const connection = state.activeConnection ?? null;
    try {
      if (onCommitBatch) {
        await onCommitBatch(
          Object.freeze({
            ok: true,
            operations: Object.freeze(
              asked.map(([id, { row, input }]) =>
                Object.freeze({
                  id: `row-${place(id)}-${row.id}`,
                  op: 'update' as const,
                  resource: table.id,
                  target: Object.freeze({ [keyCol]: row.id }),
                  input: Object.freeze({ ...input }),
                  ...(row.etag ? { ifMatch: row.etag } : {}),
                }),
              ),
            ),
            errors: Object.freeze([]),
            skippedReadOnlyCells: skippedReadOnly,
            changedCellCount: pendingCellCount,
          }),
        );
        for (const [id, each] of asked) saved.set(id, each);
      } else {
        for (const [id, each] of asked) {
          const key = keyOf(table, each.row.values) as Record<string, unknown> | null;
          if (!key) continue;
          const values = toHttpValues(each.input);
          const listed = gridRows[recordIds.indexOf(id)] ?? each.row;
          const expected = Object.fromEntries(
            Object.keys(each.input).map((name) => [name, Object.hasOwn(each.was, name) ? each.was[name] : listed.values[name]]),
          );
          let conflicted = false;
          const outcome = await updateAttempts.run({ connection, table: table.id, key }, values, () =>
            api('/api/update', {
              ...ownedBy(connection),
              table: table.id,
              key: wireKey(key),
              values,
              expected: toHttpValues(expected),
            }).catch((error: { status?: number }) => {
              conflicted = error.status === 409;
              throw error;
            }),
          );
          if (outcome.kind !== 'applied') {
            /* Told that the record is not what it was, a person who saves again means it for what the list holds now. */
            if (conflicted) setPending((now) => (now.has(id) ? new Map(now).set(id, { ...now.get(id)!, was: {} }) : now));
            throw new Error(outcome.message);
          }
          saved.set(id, each);
        }
      }
      toast(say('savedRows', { count: saved.size }));
    } catch (error) {
      toast(say('saveFailed', { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      /* The rows alone are read again: the room drawn afresh would put the sheet away, and what is still unsaved with
         it. What was saved stays drawn until they have come. */
      const read = onCommitBatch ? undefined : client.invalidateQueries({ queryKey: ['run', connection] });
      if (saved.size) {
        void client.invalidateQueries({ queryKey: ['count', connection] });
        await read;
        setPending((now) => without(now, saved));
        setUndoStack([]);
        setRedoStack([]);
        setSkippedReadOnly(0);
      }
      setSaving(false);
    }
  }, [client, pending, errors.length, saving, gridRows, recordIds, table, keyCol, skippedReadOnly, pendingCellCount, onCommitBatch]);

  const discardPending = useCallback(() => {
    setPending(new Map());
    setUndoStack([]);
    setRedoStack([]);
    setErrors([]);
    setSkippedReadOnly(0);
  }, []);

  if (!gridRows.length) {
    return <p className="checklist-empty">{say('emptySheet')}</p>;
  }

  const totalWidth = ROW_GUTTER_WIDTH + visibleColIndices.reduce((acc, idx) => acc + (colWidths[idx] ?? DEFAULT_COL_WIDTH), 0);
  const showToolbar = pendingCellCount > 0 || skippedReadOnly > 0 || errors.length > 0 || undoStack.length > 0 || redoStack.length > 0;

  return (
    <div
      ref={rootRef}
      className="sheet-grid-root"
      tabIndex={0}
      role="grid"
      aria-label={say('sheetLabel', { table: table.name })}
      aria-rowcount={gridRows.length + 1}
      aria-colcount={colSpecs.length}
      onKeyDown={handleKeyDown}
      onCopy={(e) => void handleCopy(e)}
      onPaste={handlePaste}
      onPointerUp={finishPointerDrag}
    >
      {showToolbar && (
        <div className="sheet-grid-toolbar">
          <div className="sheet-grid-toolbar-group">
            {pendingCellCount > 0 && (
              <span className="sheet-grid-badge is-pending">{say('pendingChanges', { count: pendingCellCount })}</span>
            )}
            {skippedReadOnly > 0 && <span className="sheet-grid-badge">{say('skippedReadOnly', { count: skippedReadOnly })}</span>}
            {errors.length > 0 && (
              <span className="sheet-grid-badge is-error" role="alert">
                {say('validationErrors', { count: errors.length })}
              </span>
            )}
          </div>
          <div className="sheet-grid-toolbar-group">
            {undoStack.length > 0 && (
              <Button variant="ghost" size="sm" onClick={undoPending} disabled={saving}>
                {say('undo')}
              </Button>
            )}
            {redoStack.length > 0 && (
              <Button variant="ghost" size="sm" onClick={redoPending} disabled={saving}>
                {say('redo')}
              </Button>
            )}
            {(pending.size > 0 || errors.length > 0) && (
              <Button variant="ghost" size="sm" onClick={discardPending} disabled={saving}>
                {say('discard')}
              </Button>
            )}
            {pending.size > 0 && (
              <Button variant="primary" size="sm" onClick={() => void commitPending()} disabled={saving || errors.length > 0}>
                {saving ? say('saving') : say('saveChanges', { count: pending.size })}
              </Button>
            )}
          </div>
        </div>
      )}

      {errors.length > 0 && (
        <div className="sheet-grid-error-bar" role="alert">
          {errors.slice(0, 5).map((err) => (
            <div
              key={cellKey(
                err.rowIndex,
                colSpecs.findIndex((c) => c.name === err.column),
              )}
            >
              {err.column}: {err.message}
            </div>
          ))}
        </div>
      )}

      <div className="sheet-grid-frame">
        {(() => {
          const activeCol = colSpecs[range.focus.col];
          const activeRow = effectiveRows[range.focus.row];
          if (!activeCol || !activeRow) return null;
          const activeLabel = labels?.[activeCol.name] ?? columnLabel(table, activeCol.name) ?? activeCol.name;
          const rawVal = activeRow.values[activeCol.name];
          const activeRawText = rawVal === null || rawVal === undefined ? '' : String(rawVal);
          const displayFx = fxDraft !== null ? fxDraft : activeRawText;
          const cellAddress = `${colLetter(range.focus.col)}${range.focus.row + 1}`;
          return (
            <div className="sheet-grid-fx" role="group" aria-label={say('fxBarLabel')}>
              <span className="sheet-grid-fx-ref">
                <span>{cellAddress}</span>
                <span className="sheet-grid-fx-col">· {activeLabel}</span>
              </span>
              <span className="sheet-grid-fx-glyph" aria-hidden="true">
                {activeCol.writable ? say('fxSymbol') : <Icon name="lock" size={12} />}
              </span>
              {activeCol.writable && activeCol.allowed?.length ? (
                <select
                  className="sheet-grid-fx-input sheet-grid-select"
                  aria-label={say('fxInputLabel', { column: activeLabel })}
                  value={activeRawText}
                  onChange={(e) => {
                    applyMatrixAt(range.focus, [[e.target.value]]);
                  }}
                >
                  {activeCol.allowed.map((opt) => (
                    <option key={String(opt)} value={String(opt)}>
                      {String(opt).replace(/_/g, ' ')}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="sheet-grid-fx-input"
                  aria-label={say('fxInputLabel', { column: activeLabel })}
                  title={!activeCol.writable ? say('fxReadOnly') : undefined}
                  readOnly={!activeCol.writable}
                  value={displayFx}
                  onFocus={() => {
                    if (activeCol.writable) setFxDraft(activeRawText);
                  }}
                  onChange={(e) => {
                    if (activeCol.writable) setFxDraft(e.target.value);
                  }}
                  onBlur={() => {
                    if (fxDraft !== null && fxDraft !== activeRawText && activeCol.writable) {
                      applyMatrixAt(range.focus, [[fxDraft]]);
                    }
                    setFxDraft(null);
                  }}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === 'Enter' && activeCol.writable) {
                      e.preventDefault();
                      if (fxDraft !== null && fxDraft !== activeRawText) {
                        applyMatrixAt(range.focus, [[fxDraft]]);
                      }
                      setFxDraft(null);
                      rootRef.current?.focus();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setFxDraft(null);
                      rootRef.current?.focus();
                    }
                  }}
                />
              )}
            </div>
          );
        })()}

        <div ref={scrollRef} className="sheet-grid-viewport" style={{ maxHeight: `${height}px` }}>
          <div className="sheet-grid-header" role="row" aria-rowindex={1} style={{ width: `${totalWidth}px` }}>
            <div className="sheet-grid-gutter sheet-grid-gutter-head" aria-hidden="true" />
            {visibleColIndices.map((colIndex) => {
              const col = colSpecs[colIndex]!;
              const label = labels?.[col.name] ?? columnLabel(table, col.name) ?? col.name;
              const width = colWidths[colIndex] ?? DEFAULT_COL_WIDTH;
              const isNumeric = col.type === 'number' || col.type === 'integer';
              const isActiveCol = range.focus.col === colIndex;
              const isFrozen = colIndex < frozenCount;
              const isFrozenEdge = isFrozen && colIndex === frozenCount - 1;
              const colSortDir = sort?.column === col.name ? sort.direction : null;
              const headerInner = (
                <>
                  <span className="sheet-grid-th-letter" aria-hidden="true">
                    {colLetter(colIndex)}
                  </span>
                  <Icon name={columnHeaderIcon(col, isFrozen)} size={13} />
                  <span>{label}</span>
                  {colSortDir && <span aria-hidden="true">{colSortDir === 'asc' ? '↑' : '↓'}</span>}
                </>
              );
              return (
                <div
                  key={col.name}
                  role="columnheader"
                  aria-colindex={colIndex + 1}
                  aria-sort={colSortDir ? (colSortDir === 'asc' ? 'ascending' : 'descending') : undefined}
                  className={`sheet-grid-th${isFrozen ? ' is-frozen' : ''}${isFrozenEdge ? ' is-frozen-edge' : ''}${isNumeric ? ' is-numeric' : ''}${!col.writable ? ' is-readonly' : ''}${isActiveCol ? ' is-active-col' : ''}`}
                  style={{
                    width: `${width}px`,
                    ...(isFrozen ? { left: `${frozenOffsets[colIndex] ?? ROW_GUTTER_WIDTH}px` } : {}),
                  }}
                  title={!col.writable ? say('readOnlyColumn') : undefined}
                >
                  {onSort ? (
                    <button
                      type="button"
                      className="sheet-grid-th-label sheet-grid-th-sort"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSort(col.name);
                      }}
                    >
                      {headerInner}
                    </button>
                  ) : (
                    <span className="sheet-grid-th-label">{headerInner}</span>
                  )}
                  {!col.writable && (
                    <span className="sheet-grid-th-lock" aria-hidden="true">
                      <Icon name="lock" size={11} />
                    </span>
                  )}
                  <span
                    className="sheet-grid-col-resizer"
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label={say('resizeColumn', { column: label })}
                    aria-valuenow={width}
                    aria-valuemin={MIN_COL_WIDTH}
                    aria-valuemax={MAX_COL_WIDTH}
                    title={say('resizeColumn', { column: label })}
                    onPointerDown={(e) => startColumnResize(col.name, width, e)}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      resetColumnWidth(col.name);
                    }}
                    onKeyDown={(e) => {
                      const step = e.shiftKey ? 30 : 10;
                      if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        e.stopPropagation();
                        nudgeColumnWidth(col.name, width, step);
                      } else if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        e.stopPropagation();
                        nudgeColumnWidth(col.name, width, -step);
                      } else if (e.key === 'Home') {
                        e.preventDefault();
                        e.stopPropagation();
                        nudgeColumnWidth(col.name, MIN_COL_WIDTH, 0);
                      } else if (e.key === 'End') {
                        e.preventDefault();
                        e.stopPropagation();
                        nudgeColumnWidth(col.name, MAX_COL_WIDTH, 0);
                      } else if (e.key === 'Backspace' || e.key === 'Delete') {
                        e.preventDefault();
                        e.stopPropagation();
                        resetColumnWidth(col.name);
                      }
                    }}
                  />
                </div>
              );
            })}
          </div>

          <div
            className="sheet-grid-body"
            style={{ height: `${Math.max(rowVirtualizer.getTotalSize(), effectiveRows.length * ROW_HEIGHT)}px`, width: `${totalWidth}px` }}
          >
            {(rowVirtualizer.getVirtualItems().length > 0
              ? rowVirtualizer.getVirtualItems().map((vRow) => ({ index: vRow.index, start: vRow.start }))
              : Array.from({ length: Math.min(effectiveRows.length, Math.ceil(height / ROW_HEIGHT) + 8) }, (_, index) => ({
                  index,
                  start: index * ROW_HEIGHT,
                }))
            ).map((vRow) => {
              const rowIndex = vRow.index;
              const row = effectiveRows[rowIndex]!;
              const recordId = recordIds[rowIndex]!;
              const rowInSel = normRange && rowIndex >= normRange.top && rowIndex <= normRange.bottom ? normRange : null;
              const rowInFill = fillBounds && rowIndex >= fillBounds.top && rowIndex <= fillBounds.bottom ? fillBounds : null;
              const rowActive = range.focus.row === rowIndex ? range.focus : null;
              const rowEditing = editingCoord?.row === rowIndex ? editingCoord : null;
              return (
                <SheetRow
                  key={recordId}
                  rowIndex={rowIndex}
                  row={row}
                  tableId={table.id}
                  recordKeyText={recordId}
                  columns={colSpecs}
                  visibleColIndices={visibleColIndices}
                  colWidths={colWidths}
                  frozenCount={frozenCount}
                  frozenOffsets={frozenOffsets}
                  topOffset={vRow.start}
                  selection={rowInSel}
                  fillBounds={rowInFill}
                  active={rowActive}
                  editingCoord={rowEditing}
                  editDraft={rowEditing ? editDraft : ''}
                  pendingRow={pending.get(recordId)?.input}
                  rowErrors={errorsByRow.get(rowIndex)}
                  onEditDraftChange={setEditDraft}
                  onCommitEdit={commitInlineEdit}
                  onCancelEdit={() => setEditing(null)}
                  onCellPointerDown={onCellPointerDown}
                  onCellPointerEnter={onCellPointerEnter}
                  onCellDoubleClick={beginEdit}
                  onFillHandleDown={onFillHandleDown}
                />
              );
            })}
          </div>

          {totals && visibleColIndices.some((idx) => totals[colSpecs[idx]!.name] !== undefined && totals[colSpecs[idx]!.name] !== null) && (
            <div className="sheet-grid-summary-row" role="row" aria-rowindex={gridRows.length + 2} style={{ width: `${totalWidth}px` }}>
              <div className="sheet-grid-gutter" aria-hidden="true">
                Σ
              </div>
              {visibleColIndices.map((colIndex) => {
                const col = colSpecs[colIndex]!;
                const width = colWidths[colIndex] ?? DEFAULT_COL_WIDTH;
                const isFrozen = colIndex < frozenCount;
                const isFrozenEdge = isFrozen && colIndex === frozenCount - 1;
                const isNumeric = col.type === 'number' || col.type === 'integer';
                const totalVal = totals[col.name];
                return (
                  <div
                    key={col.name}
                    role="gridcell"
                    aria-colindex={colIndex + 1}
                    className={`sheet-grid-cell sheet-grid-summary-cell${isFrozen ? ' is-frozen' : ''}${isFrozenEdge ? ' is-frozen-edge' : ''}${isNumeric ? ' is-numeric' : ''}`}
                    style={{
                      width: `${width}px`,
                      ...(isFrozen ? { left: `${frozenOffsets[colIndex] ?? ROW_GUTTER_WIDTH}px` } : {}),
                    }}
                  >
                    <span className="sheet-grid-cell-text">
                      {totalVal !== undefined && totalVal !== null ? formatCellValue(totalVal, col.name) : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="sheet-grid-footer" role="status" aria-live="polite">
          <span className="sheet-grid-stats">
            <span>{say('cellsSelected', { count: stats.cellCount })}</span>
            {stats.numericCount > 0 && (
              <>
                <span className="sheet-grid-sep" aria-hidden="true">
                  ·
                </span>
                <span>{say('sumStat', { sum: formatNumber(Number(stats.sum.toFixed(2))) })}</span>
                <span className="sheet-grid-sep" aria-hidden="true">
                  ·
                </span>
                <span>{say('avgStat', { avg: formatNumber(Number(stats.avg.toFixed(2))) })}</span>
              </>
            )}
          </span>
          <span className="sheet-grid-footer-actions">
            {onAddRow && (
              <>
                <Button variant="ghost" size="sm" className="sheet-grid-footer-btn" onClick={onAddRow}>
                  <Icon name="plus" size={12} />
                  <span>{say('addRow')}</span>
                </Button>
                <span className="sheet-grid-sep" aria-hidden="true">
                  ·
                </span>
              </>
            )}
            <Button variant="ghost" size="sm" className="sheet-grid-footer-btn" onClick={() => void handleCopy()}>
              {say('copyHint')}
            </Button>
            <span className="sheet-grid-sep" aria-hidden="true">
              ·
            </span>
            <span>{say('pasteHint')}</span>
          </span>
        </div>
      </div>
    </div>
  );
}
