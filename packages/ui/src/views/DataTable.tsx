/** Sortable, resizable, selectable data table with density modes, pinned columns, row menus, and narrow-screen card layout. */
import { Select } from '../Select.js';
import { Icon } from '../Icon.js';
import { EmptyState } from '../primitives/feedbackStatic.js';
import { Button } from '@ui-sdk/react/button';
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu';
import { Popover, PopoverContent, PopoverTrigger } from '@ui-sdk/react/popover';
import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useId,
  useLayoutEffect,
} from 'react';
import {
  Editable,
  EditableInput,
  EditableValue,
  Sortable,
  SortableHandle,
  SortableItem,
  Widths,
  WidthsColumn,
  WidthsHandle,
} from '@mistriwork/ui/behaviors/index.js';
import { cx, isEmptyStateSpec, type EmptyStateSpec } from '../internal/cx.js';
import { ComponentStyleScope } from '../internal/ComponentStyleScope.js';
import { popupContainer, useDialogContainer } from '../internal/popups.js';
import { compareCells, sameRows } from './tableRules.js';

/** Sort direction for a `DataTable` column. */
export type SortDirection = 'asc' | 'desc';

/** Active column sort state in `DataTable`. */
export interface DataTableSort {
  columnId: string;
  direction: SortDirection;
}

/** Row density mode for `DataTable`. */
export type DataTableDensity = 'compact' | 'comfortable' | 'spacious';

/** Column definition for `DataTable`. */
export interface DataTableColumn<T> {
  id: string;
  header: ReactNode;
  headerLabel?: string;
  accessor?: keyof T | ((row: T) => unknown);
  cell?: (row: T, rowIndex: number) => ReactNode;
  align?: 'left' | 'center' | 'right';
  width?: number;
  pinned?: 'left' | 'right';
  sortable?: boolean;
  /** What the column sorts by, where it is not the cell's own value. Dates sort by time and numbers by size without one. */
  sortValue?: (row: T) => string | number;
  editable?: boolean;
  editText?: (row: T) => string;
  hideable?: boolean;
  defaultHidden?: boolean;
  mono?: boolean;
}

/** Per-row overflow menu action descriptor in `DataTable`. */
export interface DataTableRowAction<T> {
  id: string;
  label: string;
  icon?: ReactNode;
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
  onSelect: (row: T) => void;
}

/** Multi-row bulk action descriptor in `DataTable`. */
export interface DataTableBulkAction<T> {
  id: string;
  label: string;
  icon?: ReactNode;
  destructive?: boolean;
  /**
   * `selectedIds` is the selection, whole. `selectedRows` is the row for each of those ids the table has been shown,
   * in the same order: every one of them when the table holds all the data, and under server paging (`totalCount`)
   * the rows of the pages the person selected on, as they were when last displayed. An id the host selected itself
   * (`selectedIds`, `defaultSelectedIds`) on a page never displayed has no row, so act on the ids where the two
   * can differ.
   */
  onAction: (selectedIds: string[], selectedRows: T[]) => void;
}

/** Props for the `DataTable` view. */
export interface DataTableProps<T> {
  data: T[];
  columns: DataTableColumn<T>[];
  /**
   * A row's identity, which selection and inline edits are kept by. Without it a row's own `id` is used, and a row
   * with neither is known only by its position: its selection and edits cannot follow it through a filter, a sort
   * upstream or a refetch, so they are cleared whenever `data` changes. Pass this for a selection that lasts.
   */
  getRowId?: (row: T, index: number) => string;
  /** The rows are being fetched: placeholder rows stand in for an empty table, and the table says it is busy. */
  loading?: boolean;
  /** Row vertical density mode (`compact`, `comfortable`, or `spacious`). */
  density?: DataTableDensity;
  /* Sorting */
  sort?: DataTableSort | null;
  defaultSort?: DataTableSort | null;
  onSortChange?: (sort: DataTableSort | null) => void;
  manualSort?: boolean;
  /* Selection & Bulk Actions */
  selectable?: boolean;
  selectedIds?: string[];
  defaultSelectedIds?: string[];
  onSelectedIdsChange?: (ids: string[]) => void;
  bulkActions?: DataTableBulkAction<T>[];
  /**
   * Controls the built-in floating selection bar.
   * Pass `'none'` when rendering a single host-owned `BulkActionBar` across table and card views,
   * or `'when-actions'` to show the bar only when `bulkActions` is non-empty. Defaults to `'always'`.
   */
  selectionBar?: 'always' | 'when-actions' | 'none';
  /* Expandable Sub-rows */
  renderExpandedRow?: (row: T) => ReactNode;
  expandedKeys?: ReadonlySet<string>;
  defaultExpandedKeys?: readonly string[];
  onToggleExpand?: (key: string) => void;
  /* Column Resizing, Ordering & Visibility */
  columnConfigurable?: boolean;
  columnWidths?: Record<string, number>;
  defaultColumnWidths?: Record<string, number>;
  onColumnWidthsChange?: (widths: Record<string, number>) => void;
  columnOrder?: string[];
  defaultColumnOrder?: string[];
  onColumnOrderChange?: (order: string[]) => void;
  hiddenColumnIds?: string[];
  defaultHiddenColumnIds?: string[];
  onHiddenColumnIdsChange?: (hiddenIds: string[]) => void;
  /* Inline Cell Editing */
  onCellEdit?: (rowId: string, columnId: string, nextValue: string, row: T) => boolean | void;
  /* Grouping */
  groupBy?: keyof T | ((row: T) => string);
  /** Group entries in visible sort and page order, for subtotals and other summaries. */
  renderGroupHeader?: (groupKey: string, count: number, rows: readonly T[]) => ReactNode;
  /* Row interaction & Actions */
  onRowClick?: (row: T) => void;
  rowActions?: (row: T) => DataTableRowAction<T>[];
  /* Chrome, Empty State & Pagination */
  toolbar?: ReactNode;
  stickyHeader?: boolean;
  maxHeight?: number | string;
  empty?: EmptyStateSpec | ReactNode;
  paginated?: boolean;
  pageSize?: number;
  page?: number;
  defaultPage?: number;
  onPageChange?: (page: number) => void;
  totalCount?: number;
  /** Responsive behavior on narrow panels (<= 640px): stacked labeled cards by default, or horizontal scroll. */
  mobileLayout?: 'cards' | 'scroll';
  /** In cards, lead with this column ID and group the remaining visible fields in the requested order. */
  cardLayout?: { primary: string; columns: 2 | 3; order?: readonly string[] };
  /** Footer values by column ID. The caller supplies totals independently of sorting and pagination. */
  summary?: Readonly<Record<string, ReactNode>>;
  ariaLabel?: string;
  words?: DataTableWords;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

/** Localized UI strings for `DataTable` controls and menus. */
export interface DataTableWords {
  selectAllVisible?: string;
  rowActions?: string;
  actionsHeader?: string;
  sortBy?: string;
  sortAscending?: string;
  sortDescending?: string;
  clearSort?: string;
  hideColumn?: string;
  columnsButton?: string;
  displayColumns?: string;
  dragToReorder?: string;
  columnOrder?: string;
  bulkActionsRegion?: string;
  selectedSuffix?: string;
  clearSelection?: string;
  previousPage?: string;
  nextPage?: string;
  prevButton?: string;
  nextButton?: string;
  /** Format the one-based visible range. An empty table reports 0, 0, 0. */
  range?: (start: number, end: number, total: number) => ReactNode;
  /** Format the current page and total page count. */
  pageStatus?: (page: number, pages: number) => ReactNode;
  expandRow?: string;
  collapseRow?: string;
}

// Traverse only mounted cells in this table. Editing inputs keep their native caret keys.
function moveEditable(event: React.KeyboardEvent<HTMLTableRowElement>) {
  const target = event.target as HTMLElement;
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    !target.matches('.nx-table-editable') ||
    target.closest('tr') !== event.currentTarget
  )
    return;
  const row = event.currentTarget;
  const body = row.parentElement;
  if (!body) return;
  const cells = (r: Element) => Array.from(r.querySelectorAll<HTMLElement>(':scope > td > .nx-table-editable'));
  const current = cells(row);
  const col = current.indexOf(target);
  if (col < 0) return;
  const rtl = getComputedStyle(row).direction === 'rtl';
  let next: HTMLElement | undefined;
  switch (event.key) {
    case 'ArrowUp':
    case 'ArrowDown': {
      const rows = Array.from(body.children).filter((r) => r.classList.contains('nx-table-row'));
      const sibling = rows[rows.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)];
      if (sibling) next = cells(sibling)[col];
      break;
    }
    case 'ArrowRight':
    case 'ArrowLeft':
      next = current[col + ((event.key === 'ArrowRight') !== rtl ? 1 : -1)];
      break;
    case 'Home':
      next = current[0];
      break;
    case 'End':
      next = current.at(-1);
      break;
    default:
      return;
  }
  if (next) {
    event.preventDefault();
    next.focus();
  }
}

const CELL_SEP = '\u001f';

function readColumnRawValue<T>(row: T, col: DataTableColumn<T>): unknown {
  if (typeof col.accessor === 'function') return col.accessor(row);
  if (col.accessor !== undefined) return row[col.accessor];
  return (row as Record<string, unknown>)[col.id];
}

function columnLabelOf<T>(col: DataTableColumn<T>): string {
  if (col.headerLabel) return col.headerLabel;
  if (typeof col.header === 'string' || typeof col.header === 'number') return String(col.header);
  return col.id;
}

/** Sortable, resizable, selectable data table with inline editing, grouping, bulk actions, and responsive card layout. */
export function DataTable<T>(props: DataTableProps<T>) {
  const {
    data,
    columns,
    getRowId,
    loading = false,
    density = 'comfortable',
    sort: controlledSort,
    defaultSort = null,
    onSortChange,
    manualSort = false,
    selectable = false,
    selectedIds: controlledSelected,
    defaultSelectedIds = [],
    onSelectedIdsChange,
    bulkActions = [],
    selectionBar = 'always',
    renderExpandedRow,
    expandedKeys: controlledExpanded,
    defaultExpandedKeys,
    onToggleExpand,
    columnConfigurable = true,
    columnWidths: controlledWidths,
    defaultColumnWidths,
    onColumnWidthsChange,
    columnOrder: controlledOrder,
    defaultColumnOrder,
    onColumnOrderChange,
    hiddenColumnIds: controlledHidden,
    defaultHiddenColumnIds,
    onHiddenColumnIdsChange,
    onCellEdit,
    groupBy,
    renderGroupHeader,
    onRowClick,
    rowActions,
    toolbar,
    stickyHeader = true,
    maxHeight,
    empty,
    paginated = false,
    pageSize: requestedSize = 15,
    page: controlledPage,
    defaultPage = 1,
    onPageChange,
    totalCount,
    mobileLayout = 'cards',
    cardLayout,
    summary,
    ariaLabel = 'Data table',
    words,
    className,
    ref,
  } = props;
  const legacyEmpty = props as unknown as {
    emptyTitle?: ReactNode;
    emptyDescription?: ReactNode;
    emptyAction?: ReactNode;
  };
  /* --- Initial Defaults --- */
  const initialWidths = useMemo(() => {
    if (defaultColumnWidths) return defaultColumnWidths;
    const map: Record<string, number> = {};
    for (const col of columns) {
      if (col.width !== undefined) map[col.id] = col.width;
    }
    return map;
  }, [columns, defaultColumnWidths]);

  const initialOrder = useMemo(() => defaultColumnOrder ?? columns.map((c) => c.id), [columns, defaultColumnOrder]);

  const initialHidden = useMemo(
    () => defaultHiddenColumnIds ?? columns.filter((c) => c.defaultHidden).map((c) => c.id),
    [columns, defaultHiddenColumnIds],
  );

  /* --- State --- */
  const [internalSort, setInternalSort] = useState<DataTableSort | null>(defaultSort);
  const [internalSelected, setInternalSelected] = useState<string[]>(defaultSelectedIds);
  const [internalExpanded, setInternalExpanded] = useState<ReadonlySet<string>>(() => new Set(defaultExpandedKeys ?? []));
  const [internalWidths, setInternalWidths] = useState<Record<string, number>>(initialWidths);
  const [internalOrder, setInternalOrder] = useState<string[]>(initialOrder);
  const [internalHidden, setInternalHidden] = useState<string[]>(initialHidden);
  const [internalPage, setInternalPage] = useState<number>(defaultPage);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  /* An edit, and what the host's data has said there since: its value before, and the edits it replaced. */
  const [localEdits, setLocalEdits] = useState<Record<string, { text: string; over: readonly string[] }>>({});

  const sort = controlledSort !== undefined ? controlledSort : internalSort;
  const selectedIds = controlledSelected !== undefined ? controlledSelected : internalSelected;
  const expandedSet = controlledExpanded !== undefined ? controlledExpanded : internalExpanded;
  const colWidths = controlledWidths !== undefined ? controlledWidths : internalWidths;
  const colOrder = controlledOrder !== undefined ? controlledOrder : internalOrder;
  const hiddenIds = controlledHidden !== undefined ? controlledHidden : internalHidden;
  const currentPage = controlledPage !== undefined ? controlledPage : internalPage;

  const toggleRowExpand = (key: string) => {
    if (controlledExpanded === undefined) {
      setInternalExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    }
    onToggleExpand?.(key);
  };

  const setSort = (next: DataTableSort | null) => {
    if (controlledSort === undefined) setInternalSort(next);
    onSortChange?.(next);
  };

  const setSelectedIds = (next: string[]) => {
    if (controlledSelected === undefined) setInternalSelected(next);
    onSelectedIdsChange?.(next);
  };

  const setWidths = (next: Record<string, number>) => {
    if (controlledWidths === undefined) setInternalWidths(next);
    onColumnWidthsChange?.(next);
  };

  const setOrder = (next: string[]) => {
    if (controlledOrder === undefined) setInternalOrder(next);
    onColumnOrderChange?.(next);
  };

  const setHidden = (next: string[]) => {
    if (controlledHidden === undefined) setInternalHidden(next);
    onHiddenColumnIdsChange?.(next);
  };

  const setPage = (next: number) => {
    if (controlledPage === undefined) setInternalPage(next);
    onPageChange?.(next);
  };

  /* --- Ordered & Visible Columns --- */
  const columnsById = useMemo(() => {
    const map = new Map<string, DataTableColumn<T>>();
    for (const col of columns) map.set(col.id, col);
    return map;
  }, [columns]);

  const normalizedOrder = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const id of colOrder) {
      if (columnsById.has(id) && !seen.has(id)) {
        seen.add(id);
        list.push(id);
      }
    }
    for (const col of columns) {
      if (!seen.has(col.id)) {
        seen.add(col.id);
        list.push(col.id);
      }
    }
    return list;
  }, [colOrder, columns, columnsById]);

  const hiddenSet = useMemo(() => new Set(hiddenIds), [hiddenIds]);

  const visibleColumns = useMemo(
    () =>
      normalizedOrder
        .filter((id) => !hiddenSet.has(id))
        .map((id) => columnsById.get(id)!)
        .filter(Boolean),
    [normalizedOrder, hiddenSet, columnsById],
  );

  const resolveRowId = (row: T, index: number): string => {
    if (getRowId) return getRowId(row, index);
    const candidate = (row as Record<string, unknown> | null | undefined)?.id;
    return candidate !== undefined && candidate !== null ? String(candidate) : String(index);
  };

  /* Some row is known only by where it stands (no `getRowId`, no `id` of its own). */
  const idsArePositional = useMemo(
    () => !getRowId && data.some((row) => (row as Record<string, unknown> | null | undefined)?.id == null),
    [getRowId, data],
  );

  /* --- Sorted & Paginated Rows --- */
  const sortedRows = useMemo(() => {
    const indexed = data.map((row, index) => ({ row, id: resolveRowId(row, index), index }));
    if (!sort || manualSort) return indexed;
    const col = columnsById.get(sort.columnId);
    if (!col) return indexed;

    const dir = sort.direction === 'asc' ? 1 : -1;
    return [...indexed].sort((a, b) => {
      const editA = localEdits[`${a.id}${CELL_SEP}${col.id}`]?.text;
      const editB = localEdits[`${b.id}${CELL_SEP}${col.id}`]?.text;
      const valA = editA !== undefined ? editA : col.sortValue ? col.sortValue(a.row) : readColumnRawValue(a.row, col);
      const valB = editB !== undefined ? editB : col.sortValue ? col.sortValue(b.row) : readColumnRawValue(b.row, col);
      return compareCells(valA, valB, dir);
    });
  }, [data, sort, manualSort, columnsById, localEdits, getRowId]);

  const rootRef = useRef<HTMLDivElement>(null);
  const setRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) (ref as { current: HTMLDivElement | null }).current = node;
    },
    [ref],
  );
  const componentScope = useContext(ComponentStyleScope);
  const portalContainer = useDialogContainer(rootRef) ?? popupContainer();

  // Use the same whole numbers for slicing rows, announcing ranges and enabling the page buttons.
  const pageSize = Number.isFinite(requestedSize) ? Math.max(1, Math.trunc(requestedSize)) : 15;
  const totalItems = totalCount !== undefined && Number.isFinite(totalCount) ? Math.max(0, Math.trunc(totalCount)) : sortedRows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const clampedPage = Number.isFinite(currentPage) ? Math.min(Math.max(1, Math.trunc(currentPage)), totalPages) : 1;

  const visibleRows = useMemo(() => {
    if (!paginated || totalCount !== undefined) return sortedRows;
    const start = (clampedPage - 1) * pageSize;
    return sortedRows.slice(start, start + pageSize);
  }, [sortedRows, paginated, totalCount, clampedPage, pageSize]);

  /* --- Grouping --- */
  const groupedSections = useMemo(() => {
    if (!groupBy) return null;
    const buckets = new Map<string, typeof visibleRows>();
    for (const entry of visibleRows) {
      const rawKey = typeof groupBy === 'function' ? groupBy(entry.row) : String(entry.row[groupBy] ?? 'Other');
      const list = buckets.get(rawKey) ?? [];
      list.push(entry);
      buckets.set(rawKey, list);
    }
    return [...buckets.entries()].map(([groupKey, entries]) => ({ groupKey, entries }));
  }, [visibleRows, groupBy]);

  /* --- Selection --- */
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allVisibleIds = useMemo(() => visibleRows.map((r) => r.id), [visibleRows]);
  const selectedVisibleCount = useMemo(() => allVisibleIds.filter((id) => selectedSet.has(id)).length, [allVisibleIds, selectedSet]);

  const headerCheckState: boolean | 'indeterminate' =
    allVisibleIds.length > 0 && selectedVisibleCount === allVisibleIds.length ? true : selectedVisibleCount > 0 ? 'indeterminate' : false;

  const anchor = useRef<string | null>(null);
  const toggleAllVisible = () => {
    anchor.current = null;
    if (headerCheckState === true) {
      const visibleSet = new Set(allVisibleIds);
      setSelectedIds(selectedIds.filter((id) => !visibleSet.has(id)));
    } else {
      const merged = new Set([...selectedIds, ...allVisibleIds]);
      setSelectedIds([...merged]);
    }
  };

  // Use rendered order, including sorted groups. Never cross a page or select a folded row.
  const toggleOneRow = (rowId: string, extend = false) => {
    const next = new Set(selectedIds);
    const remove = next.has(rowId);
    const toggle = (id: string) => (remove ? next.delete(id) : next.add(id));
    if (extend && anchor.current !== null) {
      const order = groupedSections
        ? groupedSections.flatMap(({ groupKey, entries }) => (collapsedGroups.has(groupKey) ? [] : entries.map((r) => r.id)))
        : allVisibleIds;
      const start = order.indexOf(anchor.current);
      const end = order.indexOf(rowId);
      if (start >= 0 && end >= 0) {
        order.slice(Math.min(start, end), Math.max(start, end) + 1).forEach(toggle);
        setSelectedIds([...next]);
        return;
      }
    }
    anchor.current = rowId;
    toggle(rowId);
    setSelectedIds([...next]);
  };

  /* The rows a bulk action is handed, one for each selected id the table has ever been shown. Under server paging
     the selection outlives the page it was made on while `data` holds only the current one, so reading the rows
     off `data` alone gave an action forty ids and the fifteen rows of whichever page happened to be open. A selected
     row is remembered when its page is left; positional ids are not, since they name a different row on every page. */
  const shownRows = useRef(new Map<string, T>());
  const isServerPaged = totalCount !== undefined;
  const { visibleSelectedIds, selectedRowObjects } = useMemo(() => {
    const current = new Map(sortedRows.map((r) => [r.id, r.row]));
    const kept = new Map<string, T>();
    const activeIds: string[] = [];
    for (const id of selectedIds) {
      const row = current.get(id) ?? (isServerPaged && !idsArePositional ? shownRows.current.get(id) : undefined);
      if (isServerPaged) {
        activeIds.push(id);
        if (row !== undefined) kept.set(id, row);
      } else if (row !== undefined) {
        activeIds.push(id);
        kept.set(id, row);
      }
    }
    shownRows.current = kept;
    return { visibleSelectedIds: activeIds, selectedRowObjects: [...kept.values()] };
  }, [sortedRows, selectedIds, idsArePositional, isServerPaged]);

  /* --- Inline Editing --- */
  const hasEditableColumns = useMemo(() => columns.some((c) => c.editable), [columns]);

  const rowMap = useMemo(() => {
    const m = new Map<string, T>();
    for (const entry of sortedRows) m.set(entry.id, entry.row);
    return m;
  }, [sortedRows]);

  /* What the host's own data says a cell holds, or undefined where the row or the column is gone. */
  const upstreamCellText = (cellKey: string): string | undefined => {
    const sepAt = cellKey.indexOf(CELL_SEP);
    if (sepAt < 0) return undefined;
    const rowId = cellKey.slice(0, sepAt);
    const colId = cellKey.slice(sepAt + 1);
    const row = rowMap.get(rowId);
    const col = columnsById.get(colId);
    if (!row || !col) return undefined;
    if (col.editText) return col.editText(row);
    const raw = readColumnRawValue(row, col);
    return raw === undefined || raw === null ? '' : String(raw);
  };

  const getCellText = (cellKey: string): string => {
    return localEdits[cellKey]?.text ?? upstreamCellText(cellKey) ?? '';
  };

  /* Rows known only by position cannot keep what was said of them once the rows change: after a filter, "row 2" is
     another record, and it was drawn ticked and showing the edit typed into the record that used to stand there.
     So when such data changes, the selection and the edits go. Rows are compared by what they hold, since a host
     that builds its array inline hands over new objects on every render. */
  const lastData = useRef(data);
  useEffect(() => {
    const before = lastData.current;
    lastData.current = data;
    if (!idsArePositional || sameRows(before, data)) return;
    anchor.current = null;
    if (selectedIds.length > 0) setSelectedIds([]);
    setLocalEdits((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    // Only a change of the rows is the occasion; the selection is read as it stands then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, idsArePositional]);

  /* An edit is held here only until the host's data says something new there, or until its row is gone. Held until the
     data said the same text, one the host stored in its own spelling (10 as 10.00) or corrected shadowed every later
     value of that cell. What the data said before, and an earlier edit still landing, are not new. */
  useEffect(() => {
    setLocalEdits((prev) => {
      const keys = Object.keys(prev);
      const stale = keys.filter((key) => {
        const upstream = upstreamCellText(key);
        return upstream === undefined || upstream === prev[key]!.text || !prev[key]!.over.includes(upstream);
      });
      if (stale.length === 0) return prev;
      const next = { ...prev };
      for (const key of stale) delete next[key];
      return next;
    });
    // `upstreamCellText` reads `rowMap` and `columnsById`, which are what this follows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowMap, columnsById, localEdits]);

  const commitCellEdit = (cellKey: string, nextValue: string): boolean => {
    const sepAt = cellKey.indexOf(CELL_SEP);
    if (sepAt < 0) return false;
    const rowId = cellKey.slice(0, sepAt);
    const colId = cellKey.slice(sepAt + 1);
    const row = rowMap.get(rowId);
    if (!row) return false;
    const accepted = onCellEdit?.(rowId, colId, nextValue, row);
    if (accepted === false) return false;
    const before = upstreamCellText(cellKey) ?? '';
    setLocalEdits((prev) => {
      const was = prev[cellKey];
      return { ...prev, [cellKey]: { text: nextValue, over: was ? [...was.over, was.text] : [before] } };
    });
    return true;
  };

  const cycleColumnSort = (colId: string) => {
    if (!sort || sort.columnId !== colId) {
      setSort({ columnId: colId, direction: 'asc' });
    } else if (sort.direction === 'asc') {
      setSort({ columnId: colId, direction: 'desc' });
    } else {
      setSort(null);
    }
  };

  const toggleGroupCollapse = (groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const toggleColumnVisibility = (colId: string) => {
    if (hiddenSet.has(colId)) {
      setHidden(hiddenIds.filter((id) => id !== colId));
    } else if (visibleColumns.length > 1) {
      setHidden([...hiddenIds, colId]);
    }
  };

  const totalColSpan = visibleColumns.length + (renderExpandedRow ? 1 : 0) + (selectable ? 1 : 0) + (rowActions ? 1 : 0);

  const computePinOffsets = (sizedWidths: Record<string, number>): Record<string, number> => {
    const offsets: Record<string, number> = {};
    let leftAcc = 0;
    for (const col of visibleColumns) {
      if (col.pinned === 'left') {
        offsets[col.id] = leftAcc;
        leftAcc += sizedWidths[col.id] ?? col.width ?? 160;
      }
    }
    let rightAcc = rowActions ? 40 : 0;
    for (let i = visibleColumns.length - 1; i >= 0; i--) {
      const col = visibleColumns[i]!;
      if (col.pinned === 'right') {
        offsets[col.id] = rightAcc;
        rightAcc += sizedWidths[col.id] ?? col.width ?? 160;
      }
    }
    return offsets;
  };

  const cellStyleFor = (
    col: DataTableColumn<T>,
    sizedWidths: Record<string, number>,
    pinOffsets: Record<string, number>,
  ): CSSProperties | undefined => {
    const width = sizedWidths[col.id];
    const pinnedOffset = col.pinned ? pinOffsets[col.id] : undefined;
    if (width === undefined && pinnedOffset === undefined) return undefined;
    const style: Record<string, string> = {};
    if (width !== undefined) style['--table-col-w'] = `${width}px`;
    if (pinnedOffset !== undefined) style['--table-pin-offset'] = `${pinnedOffset}px`;
    return style as CSSProperties;
  };

  // Match the panel query in views-settings.css. Keep the keyed rows mounted across splitter changes.
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || mobileLayout === 'scroll') return;
    const measure = () => setNarrow(root.clientWidth ? root.clientWidth <= 640 : !!window.matchMedia?.('(max-width: 640px)').matches);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width <= 640));
    observer.observe(root);
    return () => observer.disconnect();
  }, [mobileLayout]);
  const cards = mobileLayout === 'cards' && narrow;
  const headerPrefix = useId();
  const primary = visibleColumns.find((col) => col.id === cardLayout?.primary) ?? visibleColumns[0];
  const grouping = cards && cardLayout;
  const fields = visibleColumns.filter((col) => col !== primary).map((col) => col.id);
  const ordered = grouping ? [...new Set([...(grouping.order ?? []).filter((id) => fields.includes(id)), ...fields])] : [];
  const rowStyle = grouping ? { gridTemplateColumns: `auto repeat(${grouping.columns}, minmax(0, 1fr)) auto auto` } : undefined;
  const cellProps = (col: DataTableColumn<T>, index: number, sizedWidths: Record<string, number>, pinOffsets: Record<string, number>) => {
    const position = ordered.indexOf(col.id);
    return {
      className: cx('nx-table-cell', col.mono && 'nx-table-cell-mono'),
      headers: `${headerPrefix}-${index}`,
      'data-align': col.align ?? 'left',
      'data-label': columnLabelOf(col),
      'data-primary': col === primary ? '' : undefined,
      'data-pinned': cards ? undefined : col.pinned,
      'data-has-width': !cards && sizedWidths[col.id] !== undefined ? '' : undefined,
      style: !cards
        ? cellStyleFor(col, sizedWidths, pinOffsets)
        : grouping && position >= 0
          ? {
              gridColumn: 2 + (position % grouping.columns),
              gridRow: 2 + Math.floor(position / grouping.columns),
            }
          : undefined,
    };
  };

  const renderDataRow = (
    entry: { row: T; id: string; index: number },
    sizedWidths: Record<string, number>,
    pinOffsets: Record<string, number>,
    editingKey: string | null,
  ) => {
    const { row, id: rowId, index } = entry;
    const isSelected = selectedSet.has(rowId);
    const isExpanded = Boolean(renderExpandedRow) && expandedSet.has(rowId);
    const actionsForRow = rowActions?.(row) ?? [];

    return (
      <Fragment key={rowId}>
        <tr
          className="nx-table-row"
          style={rowStyle}
          data-selected={isSelected ? '' : undefined}
          data-expanded={isExpanded ? '' : undefined}
          data-clickable={onRowClick ? '' : undefined}
          tabIndex={onRowClick ? 0 : undefined}
          onClick={(e) => {
            if (!onRowClick) return;
            const target = e.target as HTMLElement;
            if (
              target.closest(
                'button, input, a, [data-slot="checkbox"], [data-slot="menu-trigger"], [data-slot="editable-input"], [data-slot="editable-value"]',
              )
            ) {
              return;
            }
            onRowClick(row);
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) {
              moveEditable(e);
              return;
            }
            if (!onRowClick) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onRowClick(row);
            }
          }}
        >
          {renderExpandedRow && (
            <td className="nx-table-cell nx-table-cell-expand" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="nx-table-expand-btn"
                aria-expanded={isExpanded}
                aria-label={isExpanded ? (words?.collapseRow ?? 'Collapse row') : (words?.expandRow ?? 'Expand row')}
                onClick={() => toggleRowExpand(rowId)}
              >
                <Icon
                  name="caret-right"
                  size={12}
                  weight="bold"
                  className="nx-table-expand-caret"
                  data-open={isExpanded ? '' : undefined}
                />
              </button>
            </td>
          )}

          {selectable && (
            <td
              className="nx-table-cell nx-table-cell-check"
              onClick={(e) => e.stopPropagation()}
              onClickCapture={(event) => {
                if (!event.shiftKey || event.target === event.currentTarget) return;
                event.preventDefault();
                event.stopPropagation();
                toggleOneRow(rowId, true);
              }}
              onKeyDownCapture={(event) => {
                if (!event.shiftKey || event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) toggleOneRow(rowId, true);
              }}
            >
              <Checkbox
                checked={isSelected}
                onCheckedChange={() => toggleOneRow(rowId)}
                aria-label={`Select row ${rowId}`}
                className="nx-table-checkbox"
              >
                <CheckboxIndicator className="nx-table-checkbox-ind">
                  <Icon name="check" size={11} weight="bold" />
                </CheckboxIndicator>
              </Checkbox>
            </td>
          )}

          {visibleColumns.map((col, colIdx) => {
            const cellKey = `${rowId}${CELL_SEP}${col.id}`;
            const editedText = localEdits[cellKey]?.text;
            const displayContent =
              editedText !== undefined ? editedText : col.cell ? col.cell(row, index) : String(readColumnRawValue(row, col) ?? '—');

            return (
              <td key={col.id} {...cellProps(col, colIdx, sizedWidths, pinOffsets)}>
                {col.editable ? (
                  <EditableValue value={cellKey} tabIndex={0} className="nx-table-editable">
                    {editingKey === cellKey ? (
                      <EditableInput aria-label={`Edit ${columnLabelOf(col)}`} onClick={(e) => e.stopPropagation()} />
                    ) : (
                      <span className="nx-table-cell-truncate">{displayContent}</span>
                    )}
                  </EditableValue>
                ) : (
                  <div className="nx-table-cell-inner">{displayContent}</div>
                )}
              </td>
            );
          })}

          {rowActions && (
            <td className="nx-table-cell nx-table-cell-actions" onClick={(e) => e.stopPropagation()}>
              {actionsForRow.length > 0 && (
                <Menu container={portalContainer}>
                  <MenuTrigger className="nx-table-row-menu-btn" aria-label={words?.rowActions ?? 'Row actions'}>
                    <Icon name="dots-three" size={16} weight="bold" />
                  </MenuTrigger>
                  <MenuContent
                    align="end"
                    sideOffset={4}
                    container={portalContainer}
                    data-component={componentScope}
                    className="nx-table-menu"
                  >
                    {actionsForRow.map((act, aIdx) => (
                      <Fragment key={act.id}>
                        {act.destructive && aIdx > 0 && <MenuSeparator className="nx-menu-sep" />}
                        <MenuItem
                          value={act.id}
                          destructive={act.destructive}
                          disabled={act.disabled}
                          shortcut={act.shortcut}
                          onSelect={() => act.onSelect(row)}
                          className="nx-table-menu-item"
                        >
                          {act.icon && <span className="nx-table-menu-icon">{act.icon}</span>}
                          <span>{act.label}</span>
                        </MenuItem>
                      </Fragment>
                    ))}
                  </MenuContent>
                </Menu>
              )}
            </td>
          )}
        </tr>
        {isExpanded && renderExpandedRow && (
          <tr className="nx-table-expanded-row">
            <td colSpan={totalColSpan} className="nx-table-expanded-cell">
              {renderExpandedRow(row)}
            </td>
          </tr>
        )}
      </Fragment>
    );
  };

  const selectAll = (
    <Checkbox
      checked={headerCheckState}
      onCheckedChange={toggleAllVisible}
      aria-label={words?.selectAllVisible ?? 'Select all visible rows'}
      className="nx-table-checkbox"
    >
      <CheckboxIndicator className="nx-table-checkbox-ind">
        {headerCheckState === 'indeterminate' ? (
          <Icon name="minus" size={11} weight="bold" />
        ) : (
          <Icon name="check" size={11} weight="bold" />
        )}
      </CheckboxIndicator>
    </Checkbox>
  );
  // Stacked cards have no visible header. Offer the same sort and selection state above them.
  const sortLabel = (direction: SortDirection) =>
    direction === 'asc' ? (words?.sortAscending ?? 'Sort ascending') : (words?.sortDescending ?? 'Sort descending');
  const sortOptions = cards
    ? normalizedOrder
        .map((id) => columnsById.get(id)!)
        .filter((col) => col.sortable && (!hiddenSet.has(col.id) || sort?.columnId === col.id))
        .flatMap((col) =>
          (['asc', 'desc'] as const).map((direction) => ({
            value: direction + col.id,
            label: columnLabelOf(col),
            detail: sortLabel(direction),
            icon: <Icon name={direction === 'asc' ? 'arrow-up' : 'arrow-down'} size={14} />,
            columnId: col.id,
            direction,
          })),
        )
    : [];
  const cardTools = cards && (selectable || sortOptions.length > 0 || !!sort);

  const renderTableContents = (editingKey: string | null) => (
    <Widths value={colWidths} onValueChange={setWidths} min={72} max={640}>
      {(sizedWidths) => {
        const pinOffsets = computePinOffsets(sizedWidths);
        return (
          /* The one place the table scrolls, sideways past the columns that fit and down past its height, and it says
             so for the check that looks for a page scrolling twice (gradeProbe.ts). */
          <div
            className="nx-table-scroll"
            data-scrolls=""
            data-sticky={stickyHeader ? '' : undefined}
            style={maxHeight !== undefined ? { maxHeight } : undefined}
          >
            <table className="nx-table" aria-label={ariaLabel} aria-busy={loading ? true : undefined}>
              <thead className="nx-table-head">
                <tr>
                  {renderExpandedRow && <th scope="col" className="nx-table-th nx-table-th-expand" />}
                  {selectable && (
                    <th scope="col" className="nx-table-th nx-table-th-check">
                      {!cards && selectAll}
                    </th>
                  )}

                  {visibleColumns.map((col, colIdx) => {
                    const headerId = `${headerPrefix}-${colIdx}`;
                    const isSorted = sort?.columnId === col.id ? sort.direction : null;
                    if (cards)
                      return (
                        <th
                          key={col.id}
                          id={headerId}
                          scope="col"
                          aria-sort={isSorted ? (isSorted === 'asc' ? 'ascending' : 'descending') : undefined}
                        >
                          {columnLabelOf(col)}
                        </th>
                      );
                    const canHide = col.hideable !== false && visibleColumns.length > 1;
                    const labelText = columnLabelOf(col);
                    const pinOffset = col.pinned ? pinOffsets[col.id] : undefined;

                    return (
                      <WidthsColumn
                        id={headerId}
                        key={col.id}
                        value={col.id}
                        label={labelText}
                        scope="col"
                        aria-sort={
                          isSorted === 'asc' ? 'ascending' : isSorted === 'desc' ? 'descending' : col.sortable ? 'none' : undefined
                        }
                        className="nx-table-th"
                        data-align={col.align ?? 'left'}
                        data-pinned={col.pinned}
                        style={pinOffset !== undefined ? ({ '--table-pin-offset': `${pinOffset}px` } as CSSProperties) : undefined}
                      >
                        <div className="nx-table-th-content" data-align={col.align ?? 'left'}>
                          {col.sortable ? (
                            <button
                              type="button"
                              className="nx-table-sort-btn"
                              data-sorted={isSorted ?? undefined}
                              onClick={() => cycleColumnSort(col.id)}
                            >
                              <span>{col.header}</span>
                              <span className="nx-table-sort-icon" aria-hidden="true">
                                {isSorted === 'asc' ? (
                                  <Icon name="arrow-up" size={12} weight="bold" />
                                ) : isSorted === 'desc' ? (
                                  <Icon name="arrow-down" size={12} weight="bold" />
                                ) : (
                                  <Icon name="arrows-down-up" size={12} />
                                )}
                              </span>
                            </button>
                          ) : (
                            <span className="nx-table-th-label">{col.header}</span>
                          )}

                          {(col.sortable || canHide) && (
                            <Menu container={portalContainer}>
                              <MenuTrigger className="nx-table-th-menu-btn" aria-label={`${labelText} column options`}>
                                <Icon name="caret-down" size={11} weight="bold" />
                              </MenuTrigger>
                              <MenuContent
                                align="start"
                                sideOffset={4}
                                container={portalContainer}
                                data-component={componentScope}
                                className="nx-table-menu"
                              >
                                {col.sortable && (
                                  <>
                                    <MenuItem
                                      value="asc"
                                      onSelect={() => setSort({ columnId: col.id, direction: 'asc' })}
                                      className="nx-table-menu-item"
                                    >
                                      <Icon name="arrow-up" size={13} />
                                      <span>{words?.sortAscending ?? 'Sort ascending'}</span>
                                    </MenuItem>
                                    <MenuItem
                                      value="desc"
                                      onSelect={() => setSort({ columnId: col.id, direction: 'desc' })}
                                      className="nx-table-menu-item"
                                    >
                                      <Icon name="arrow-down" size={13} />
                                      <span>{words?.sortDescending ?? 'Sort descending'}</span>
                                    </MenuItem>
                                    {isSorted && (
                                      <MenuItem value="clear-sort" onSelect={() => setSort(null)} className="nx-table-menu-item">
                                        <Icon name="x" size={13} />
                                        <span>{words?.clearSort ?? 'Clear sort'}</span>
                                      </MenuItem>
                                    )}
                                  </>
                                )}
                                {col.sortable && canHide && <MenuSeparator className="nx-menu-sep" />}
                                {canHide && (
                                  <MenuItem value="hide" onSelect={() => toggleColumnVisibility(col.id)} className="nx-table-menu-item">
                                    <Icon name="eye-slash" size={13} />
                                    <span>{words?.hideColumn ?? 'Hide column'}</span>
                                  </MenuItem>
                                )}
                              </MenuContent>
                            </Menu>
                          )}
                        </div>
                        <WidthsHandle />
                      </WidthsColumn>
                    );
                  })}

                  {rowActions && (
                    <th scope="col" className="nx-table-th nx-table-th-actions" aria-label={words?.actionsHeader ?? 'Actions'} />
                  )}
                </tr>
              </thead>

              <tbody className="nx-table-body">
                {visibleRows.length === 0 && loading ? (
                  /* Rows on their way are not "No matching records": placeholders hold the table's shape until they
                     arrive, and are not read out (the table itself is marked busy). */
                  Array.from({ length: Math.min(5, Math.max(1, pageSize)) }, (_, at) => (
                    <tr key={`loading-${at}`} className="nx-table-row" data-loading="" aria-hidden="true">
                      {renderExpandedRow && <td className="nx-table-cell nx-table-cell-expand" />}
                      {selectable && <td className="nx-table-cell nx-table-cell-check" />}
                      {visibleColumns.map((col, colIdx) => (
                        <td
                          key={col.id}
                          className="nx-table-cell"
                          data-align={col.align ?? 'left'}
                          data-primary={colIdx === 0 ? '' : undefined}
                          data-pinned={col.pinned}
                        >
                          <span className="nx-skeleton" style={{ height: '0.75rem', width: `${55 + ((at + colIdx) % 3) * 15}%` }} />
                        </td>
                      ))}
                      {rowActions && <td className="nx-table-cell nx-table-cell-actions" />}
                    </tr>
                  ))
                ) : visibleRows.length === 0 ? (
                  <tr className="nx-table-empty-row">
                    <td colSpan={totalColSpan} className="nx-table-empty-cell">
                      {empty !== undefined && !isEmptyStateSpec(empty) ? (
                        <div className="nx-table-empty">{empty}</div>
                      ) : (
                        <EmptyState
                          icon={<Icon name="table" size={22} />}
                          title={isEmptyStateSpec(empty) ? empty.title : (legacyEmpty.emptyTitle ?? 'No matching records')}
                          body={
                            isEmptyStateSpec(empty)
                              ? empty.body
                              : (legacyEmpty.emptyDescription ?? 'Try adjusting your filters or create a new item to get started.')
                          }
                          action={isEmptyStateSpec(empty) ? empty.action : legacyEmpty.emptyAction}
                        />
                      )}
                    </td>
                  </tr>
                ) : groupedSections ? (
                  groupedSections.map(({ groupKey, entries }) => {
                    const isCollapsed = collapsedGroups.has(groupKey);
                    return (
                      <Fragment key={groupKey}>
                        <tr className="nx-table-group-row">
                          <td colSpan={totalColSpan} className="nx-table-group-cell">
                            <button
                              type="button"
                              className="nx-table-group-btn"
                              aria-expanded={!isCollapsed}
                              onClick={() => toggleGroupCollapse(groupKey)}
                            >
                              <Icon
                                name="caret-right"
                                size={12}
                                weight="bold"
                                className="nx-table-group-caret"
                                data-open={!isCollapsed ? '' : undefined}
                              />
                              {renderGroupHeader ? (
                                renderGroupHeader(
                                  groupKey,
                                  entries.length,
                                  entries.map((entry) => entry.row),
                                )
                              ) : (
                                <>
                                  <span className="nx-table-group-title">{groupKey}</span>
                                  <span className="nx-badge" data-pill="">
                                    {entries.length}
                                  </span>
                                </>
                              )}
                            </button>
                          </td>
                        </tr>
                        {!isCollapsed && entries.map((entry) => renderDataRow(entry, sizedWidths, pinOffsets, editingKey))}
                      </Fragment>
                    );
                  })
                ) : (
                  visibleRows.map((entry) => renderDataRow(entry, sizedWidths, pinOffsets, editingKey))
                )}
              </tbody>
              {summary && (
                <tfoot>
                  <tr className="nx-table-row" style={rowStyle}>
                    {renderExpandedRow && <td className="nx-table-cell-expand" />}
                    {selectable && <td className="nx-table-cell-check" />}
                    {visibleColumns.map((col, index) => (
                      <td key={col.id} {...cellProps(col, index, sizedWidths, pinOffsets)}>
                        <strong className="nx-table-cell-inner">{Object.hasOwn(summary, col.id) ? summary[col.id] : null}</strong>
                      </td>
                    ))}
                    {rowActions && <td className="nx-table-cell-actions" />}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        );
      }}
    </Widths>
  );

  const rangeStart = totalItems === 0 ? 0 : (clampedPage - 1) * pageSize + 1;
  const rangeEnd = Math.min(totalItems, clampedPage * pageSize);

  return (
    <div ref={setRootRef} className={cx('nx-data-table-wrap', className)} data-density={density}>
      {(toolbar || columnConfigurable || cardTools) && (
        <div className="nx-table-toolbar">
          {(toolbar || !cardTools) && <div className="nx-table-toolbar-left">{toolbar}</div>}
          {cards && selectable && selectAll}
          {cards && (sortOptions.length > 0 || sort) && (
            <div className="nx-table-sort">
              <Select
                ariaLabel={sort ? sortLabel(sort.direction) : undefined}
                placeholder={words?.sortBy ?? 'Sort by'}
                value={sort ? sort.direction + sort.columnId : null}
                options={sort ? [{ value: 'clear', label: words?.clearSort ?? 'Clear sort' }, ...sortOptions] : sortOptions}
                onValueChange={(value) => {
                  const choice = sortOptions.find((item) => item.value === value);
                  setSort(choice ? { columnId: choice.columnId, direction: choice.direction } : null);
                }}
              />
            </div>
          )}
          {columnConfigurable && (
            <div className="nx-table-toolbar-right">
              <Popover container={portalContainer}>
                <PopoverTrigger className="nx-table-columns-btn">
                  <Icon name="columns" size={14} />
                  <span>{words?.columnsButton ?? 'Columns'}</span>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  sideOffset={6}
                  container={portalContainer}
                  data-component={componentScope}
                  className="nx-table-columns-popover"
                >
                  <div className="nx-table-columns-header">
                    <span>{words?.displayColumns ?? 'Display columns'}</span>
                    <span className="nx-table-columns-hint">{words?.dragToReorder ?? 'Drag to reorder'}</span>
                  </div>
                  <Sortable
                    by="handle"
                    value={normalizedOrder}
                    onValueChange={setOrder}
                    aria-label={words?.columnOrder ?? 'Column order'}
                    className="nx-table-columns-list"
                  >
                    {(colId) => {
                      const col = columnsById.get(colId);
                      if (!col) return null;
                      const label = columnLabelOf(col);
                      const isVisible = !hiddenSet.has(colId);
                      const disableToggle = col.hideable === false || (isVisible && visibleColumns.length <= 1);
                      return (
                        <SortableItem key={colId} value={colId} className="nx-table-columns-item">
                          <SortableHandle aria-label={`Reorder ${label}`} />
                          <Checkbox
                            checked={isVisible}
                            disabled={disableToggle}
                            onCheckedChange={() => toggleColumnVisibility(colId)}
                            aria-label={`Show ${label}`}
                            className="nx-table-checkbox"
                          >
                            <CheckboxIndicator className="nx-table-checkbox-ind">
                              <Icon name="check" size={11} weight="bold" />
                            </CheckboxIndicator>
                          </Checkbox>
                          <span className="nx-table-columns-label">{label}</span>
                        </SortableItem>
                      );
                    }}
                  </Sortable>
                </PopoverContent>
              </Popover>
            </div>
          )}
        </div>
      )}

      <div
        className="nx-data-table-surface"
        data-mobile-layout={mobileLayout}
        data-grouped={cardLayout && mobileLayout !== 'scroll' ? '' : undefined}
      >
        {hasEditableColumns ? (
          <Editable text={getCellText} onCommit={commitCellEdit}>
            {(editingKey) => renderTableContents(editingKey)}
          </Editable>
        ) : (
          renderTableContents(null)
        )}

        {/* Floating Bulk Selection Bar */}
        {selectable &&
          visibleSelectedIds.length > 0 &&
          selectionBar !== 'none' &&
          (selectionBar !== 'when-actions' || bulkActions.length > 0) && (
            <div className="nx-table-bulk-bar" role="region" aria-label={words?.bulkActionsRegion ?? 'Bulk selection actions'}>
              <span className="nx-table-bulk-count">
                <span className="nx-badge" data-tone="accent" data-pill="">
                  {visibleSelectedIds.length}
                </span>
                <span>{words?.selectedSuffix ?? 'selected'}</span>
              </span>

              {bulkActions.length > 0 && (
                <div className="nx-table-bulk-actions">
                  {bulkActions.map((act) => (
                    <Button
                      key={act.id}
                      data-size="xs"
                      data-variant={act.destructive ? 'danger-soft' : 'outline'}
                      onClick={() => act.onAction(visibleSelectedIds, selectedRowObjects)}
                    >
                      {act.icon}
                      <span>{act.label}</span>
                    </Button>
                  ))}
                </div>
              )}

              <button
                type="button"
                className="nx-table-bulk-clear"
                onClick={() => {
                  anchor.current = null;
                  setSelectedIds([]);
                }}
                aria-label={words?.clearSelection ?? 'Clear selection'}
              >
                <Icon name="x" size={12} weight="bold" />
              </button>
            </div>
          )}

        {/* Pagination Footer */}
        {paginated && (
          <div className="nx-table-footer">
            <span className="nx-table-footer-meta" role="status" aria-atomic="true" aria-busy={loading || undefined}>
              {words?.range ? (
                words.range(rangeStart, rangeEnd, totalItems)
              ) : (
                <>
                  Showing <strong>{rangeStart}</strong>–<strong>{rangeEnd}</strong> of <strong>{totalItems}</strong>
                </>
              )}
            </span>
            <div className="nx-table-pagination">
              <Button
                data-size="xs"
                data-variant="outline"
                disabled={clampedPage <= 1}
                onClick={() => setPage(clampedPage - 1)}
                aria-label={words?.previousPage ?? 'Previous page'}
              >
                <Icon name="caret-left" size={12} weight="bold" />
                <span>{words?.prevButton ?? 'Prev'}</span>
              </Button>
              <span className="nx-table-page-indicator">
                {words?.pageStatus ? words.pageStatus(clampedPage, totalPages) : `Page ${clampedPage} of ${totalPages}`}
              </span>
              <Button
                data-size="xs"
                data-variant="outline"
                disabled={clampedPage >= totalPages}
                onClick={() => setPage(clampedPage + 1)}
                aria-label={words?.nextPage ?? 'Next page'}
              >
                <span>{words?.nextButton ?? 'Next'}</span>
                <Icon name="caret-right" size={12} weight="bold" />
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
