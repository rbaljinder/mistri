/** Windowed spreadsheet for controlled data. The host commits one fully validated request. */
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import {
  cellDisplayValue,
  cellEditValue,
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
}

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
}: RangeGridProps<T>) {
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
  }
  const widths = columns.map((c) => Math.max(88, c.width ?? 152));
  const starts = widths.map((_, i) => widths.slice(0, i).reduce((x, y) => x + y, 0));
  const from = Math.max(0, firstRow - 5),
    to = from + Math.ceil(height / rowHeight) + 11;
  const { row, col } = range.focus;
  const bounds = rectangle({ anchor: normalize(range.anchor), focus: normalize(range.focus) });
  const limits = useMemo(
    () =>
      data.length && columns.length ? summarize(data, columns, { anchor: normalize(range.anchor), focus: normalize(range.focus) }) : null,
    [data, columns, range],
  );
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
      if (starts[col] < root.scrollLeft + inset) root.scrollLeft = starts[col] - inset;
      else if (starts[col] + widths[col] > root.scrollLeft + root.clientWidth)
        root.scrollLeft = starts[col] + widths[col] - root.clientWidth;
    }
    cell.focus({ preventScroll: true });
    focus.current = false;
  }, [range, firstRow, editing]);
  if (!limits) return <div role="status">No rows to display.</div>;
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
    applyRange(extend ? { anchor: range.anchor, focus: next } : single(next));
    say('');
  };
  const commit = async (values: string[][], target = range, next?: Coordinate) => {
    if (pending.current || !onCommit) return;
    try {
      const changes = prepareEdits(data, columns, target, values);
      pending.current = true;
      setBusy(true);
      if (changes.length) await onCommit(changes);
      pending.current = false;
      select(next ?? target.focus);
      say(changes.length ? changes.length + (changes.length === 1 ? ' cell updated' : ' cells updated') : 'No changes');
    } catch (error) {
      say(error instanceof Error ? error.message : 'Edit refused.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const currentColumn = columns[col],
    currentRow = data[row];
  const editable = !!(onCommit && currentColumn?.parse && currentRow && currentColumn.editable?.(currentRow) !== false);
  function begin(value?: string) {
    if (!editable || busy) return;
    say('');
    edit({
      id: ids[row],
      column: currentColumn.id,
      value: value ?? String(cellEditValue(currentColumn, currentRow) ?? ''),
      original: currentRow,
    });
  }
  function finish(next?: Coordinate) {
    if (!editing || busy) return;
    if (!editable || cellEditValue(currentColumn, editing.original) !== cellEditValue(currentColumn, currentRow)) {
      say('Changed by another editor. Cancel and review the new value.');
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
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || busy || editing) return;
    const steps: Record<string, [number, number]> = {
      ArrowRight: [0, 1],
      ArrowLeft: [0, -1],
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
    } else if ((e.ctrlKey || e.metaKey) && e.key === ' ' && onSelectedIdsChange) {
      e.preventDefault();
      toggleRows();
    } else if (e.key === 'Escape') {
      select({ row, col });
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      applyRange({ anchor: { row: data.length - 1, col: columns.length - 1 }, focus: { row: 0, col: 0 } });
      focus.current = true;
    } else if (e.key === 'F2' || e.key === 'Enter' || (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1)) {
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
      <div
        ref={box}
        className="mw-grid"
        role="grid"
        aria-multiselectable="true"
        aria-label={label}
        aria-rowcount={lines.length + 1}
        aria-colcount={columns.length}
        aria-busy={busy}
        style={{ height, '--mw-row': rowHeight + 'px' } as CSSProperties}
        onScroll={(e) => setFirstRow(Math.floor(e.currentTarget.scrollTop / rowHeight))}
        onKeyDown={key}
        onCopy={(e) => {
          if (!editing) {
            e.preventDefault();
            e.clipboardData.setData('text/plain', copyRange(data, columns, range));
            say('Copied ' + limits.cells + ' cells');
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
      >
        <div role="row" aria-rowindex={1} className="mw-grid-head">
          {columns.map((c, i) => (
            <div key={c.id} role="columnheader" style={columnStyle(i)}>
              {c.label}
            </div>
          ))}
        </div>
        <div
          role="presentation"
          style={{ height: lines.length * rowHeight, position: 'relative', width: widths.reduce((a, b) => a + b, 0) }}
        >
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
                    inRange = line >= bounds.top && line <= bounds.bottom && i >= bounds.left && i <= bounds.right;
                  const val = String(cellDisplayValue(c, r) ?? '—');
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
                      onPointerDown={(e) => {
                        if (e.button !== 0 || editing || e.pointerType === 'touch') return;
                        drag.current = true;
                        select({ row: line, col: i }, e.shiftKey);
                      }}
                      onPointerEnter={(e) => {
                        if (drag.current && e.buttons === 1 && !editing) select({ row: line, col: i }, true);
                        else if (!e.buttons) drag.current = false;
                      }}
                      onPointerUp={() => (drag.current = false)}
                      onClick={(e) => {
                        if (editing && !current) {
                          say('Finish editing with Enter or cancel with Escape.');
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
                      ) : (
                        val
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
      <div className="mw-stats">
        <span role="status">
          {busy ? 'Saving…' : message || (editing ? 'Enter to save · Escape to cancel' : 'Shift + arrows to select')}
        </span>
        {editing ? (
          <>
            <button type="button" disabled={busy} onClick={() => select({ row, col })}>
              Cancel
            </button>
            <button type="button" disabled={busy} onClick={() => finish()}>
              Save cell
            </button>
          </>
        ) : (
          <>
            {onSelectedIdsChange && (
              <button type="button" disabled={busy} onClick={toggleRows}>
                {allSelected ? 'Deselect' : 'Select'} {bounds.top === bounds.bottom ? 'row' : 'rows'}
              </button>
            )}
            {onOpen && (
              <button type="button" disabled={busy} onClick={() => onOpen(currentRow)}>
                Open record
              </button>
            )}
            {editable && (
              <button type="button" disabled={busy} onClick={() => begin()}>
                Edit cell
              </button>
            )}
          </>
        )}
        <b>
          {limits.cells} {limits.cells === 1 ? 'cell' : 'cells'}
        </b>
        {limits.count > 0 && (
          <>
            <span>
              Sum <b>{limits.total}</b>
            </span>
            <span>
              Average <b>{Number(limits.average?.toFixed(2))}</b>
            </span>
          </>
        )}
      </div>
    </div>
  );
}
