/**
 * A result grid, for anything that has rows and columns.
 *
 * One grid for the explorer's table view, an app's list, a record's related
 * rows, a dashboard's list card and an expanded row's children — two
 * renderers would drift, and a work order's parts showing `1`/`0` where
 * the table above shows ✓/✗ is the kind of small inconsistency that makes a
 * tool feel assembled rather than built.
 *
 * Sorting and filtering here work by rewriting the query text — that is
 * the design, and it is why a filter built by clicking can be edited by
 * typing, saved, shared as a link and read back later. So the grid holds
 * no sort state of its own: the walk's query is read for what is sorted,
 * and the header's clicks write to it.
 *
 * TanStack Table holds the column and row model; TanStack Virtual does the
 * window arithmetic for a long result, rendered as a real table with two
 * spacer rows, so column widths, sticky headers, text selection and
 * Find-in-page all keep working. Below a few hundred rows windowing costs
 * more than it saves and every row is drawn.
 *
 * The reader arranges the columns they see (gridArrange.ts): each head
 * carries move buttons and a resizer, one step or one drag at a time,
 * and the arrangement lives only in this grid — a refetch never moves a
 * column the reader placed, and another reader never sees it.
 */
import { useMessageLanguage } from './useMessageLanguage.js';
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  columnDisplay,
  columnLabel,
  currentEntry,
  keyOf,
  openRecord,
  peekRecord,
  prefersPages,
  primaryKey,
  rowLabel,
  state,
  viewportBox,
  viewportScale,
} from '../core.js';
import { opensRecord } from '../recordIntent.js';
import { SumsAway, TotalsRow, TotalValue, totalWords, type AwaySum } from './GridTotals.js';
import { ListSubtitles } from './listSubtitles.js';
import { datesAmong, dressFor, leadTonePath, subtitlePath, type DisplayRule } from './valueModel.js';
import { currencyPath } from '@mistriwork/engine/shared/money.js';
import { LABEL_SEGMENT } from '@mistriwork/engine/shared/recordLabel.js';
import { headingOf, recordNoun } from '@mistriwork/engine/shared/appNoun.js';
import { dueOpen } from './dueOpen.js';
import { formatNumber } from '../locale.js';
import { sortDirection } from '../clauses.js';
import { planColumn, sortableFromHeader } from '../columns.js';
import { pinnedFor, pinsVersion, subscribePins } from '../pins.js';
import { hasChildren } from '../nested.js';
import { openFilterMenu, sortBy } from '../thmenu.js';
import { AppColumnMenuButton, useAppColumnMenu } from './AppColumnMenu.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { DetailRow, Expander } from './Nested.js';
import { Icon } from './Icon.js';
import {
  createRowHosts,
  RowDecoration,
  RowHostScope,
  RowTrailScope,
  rowKeyString,
  useRowHostScope,
  useRowTrailScope,
  type RowHostStore,
} from './RowHost.js';
import type { TrailList } from '../recordTrail.js';
import { useGridKeyboard } from './useGridKeyboard.js';
import { useChangedRows } from '../liveState.js';
import { clearTextMeasures, fontLoaded, textMeasure } from './textMeasure.js';
import { presentationColumns } from './columnPresentation.js';
import { usePins } from './usePins.js';
import { useStickyHead } from './useStickyHead.js';
import { buildGroupedVirtualItems } from './gridVirtualItems.js';
import type { TableSizing } from '@mistriwork/engine/shared/tableSizing.js';
import {
  columnFloor,
  fitGridColumns,
  keepFitting,
  GRID_EXPANDER_WIDTH,
  GRID_HEAD_CHAR,
  GRID_SIZE_SAMPLE,
  holdFold,
  type FoldHeld,
  GRID_TRAIL_WIDTH,
} from './gridSizing.js';
import {
  applyColumnOrder,
  applyColumnWidths,
  applyVisibleColumns,
  clampColumnWidth,
  clearGridArrangement,
  columnResizeStep,
  isCustomArrangement,
  MIN_COLUMN_WIDTH,
  moveColumn,
  readGridArrangement,
  writeGridArrangement,
} from './gridArrange.js';
import { VISUAL_THEME_EVENT } from '../visualTheme.js';
import { AvatarPhotoContext, AvatarPhotos, avatarOwner } from './avatarPhotos.js';
import { jsonValueOf, previewOf } from './jsonModel.js';
import { shell } from '../shellMode.js';
import type { CellDraw } from './gridCellModel.js';
import { say } from '../copy/lists/components/Grid.js';
import { TAGS_TYPE, tagChips } from '@mistriwork/engine/shared/tagLists.js';
import { addHostListener, removeHostListener } from '../shellHost.js';
import { rowOpensTarget, useRowOpens } from './rowOpens.js';

/* A column narrower than this does not take a folded detail line: it would wrap inside it. */
const FOLD_ROOM = 150;

/* The mark a reference's head draws after its label, and its sizing counts. */
const REFERENCE_MARK = '→';
/** A head's caret and each of its move buttons: 24px (style.css, `.th-filter`, `.th-move`). */
const HEAD_CONTROL = 24;
/** A device that cannot hover keeps a head's caret and moves in the head's flow, beside its label (style.css). */
const touchHeads = () => typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;

export interface GridData {
  table?: string;
  columns?: string[];
  rows: Row[];
  total?: number;
  exactTotal?: boolean;
  /** The total stopped at its bound: at least `total` rows, not exactly. */
  cappedTotal?: boolean;
  /** The page this is, as the run answered it; a record opened from it steps through the list with them (recordTrail.ts). */
  limit?: number;
  offset?: number;
  ms?: number;
  order?: {
    implicit?: boolean;
    order: Array<{ column: string; direction: 'asc' | 'desc' }>;
  };
  /** The first and last rows' order values, where the list pages by key (pageStep.ts). */
  bounds?: {
    first: Record<string, string | number | boolean | null>;
    last: Record<string, string | number | boolean | null>;
  };
  errors?: unknown[];
}

interface GridProps {
  sizing?: TableSizing;
  table?: TableMeta;
  data: GridData;
  /** Ride-along columns — the keys a list fetches so rows can open — dropped from the drawing only. */
  hide?: string[];
  /** A caller's own words over columns; the label seam answers otherwise. */
  labels?: Record<string, string>;
  /** Column → its total over the whole query, drawn in a footer row; undefined while it is asked. */
  totals?: Record<string, unknown>;
  /** The footer's caption: "Total", or what it is a total of when the grid shows fewer rows than it sums. */
  totalsLabel?: string;
  /** Row height: 'compact' tightens the rows of a list read as a ledger. */
  density?: 'comfortable' | 'compact';
  /** Visible raw-key column -> hidden joined label column. Keys remain untouched. */
  referenceLabels?: Record<string, string>;
  /** Whether this grid may navigate the walk: header sort, filter menus, expanders. */
  interactive?: boolean;
  /** Whether a long result is windowed. */
  virtual?: boolean;
  onRowClick?: (row: Row) => void;
  /** The list this grid's rows are a page of, when it is a room's own list: a record opened from it steps past the page (recordTrail.ts). An embedded grid hands its rows only. */
  list?: TrailList;
  /** The record the reader is on beside this list — a split's detail — marked and kept in view as it steps. */
  current?: Record<string, unknown>;
  emptyText?: string;
  compact?: boolean;
  /** The result's first row number in the whole, for the keyboard's aria. */
  firstRow?: number;
  /** An embedded grid keeps to its width: columns past it are left out rather than scrolled to. */
  dropColumns?: boolean;
  /** A cell's editor in place of its value, where the list edits it (GridCellEditor.tsx); undefined leaves the cell as drawn. */
  /** `label` is the reference's name the cell already draws, so an editor opens on it rather than on the key. */
  editCell?: (row: Row, column: string, draw: CellDraw, label?: unknown) => ReactNode | undefined;
  /** What the host draws in an empty cell in place of its empty mark (a suggestion waiting on it); undefined leaves the mark. One line: no row grows. */
  adornCell?: (row: Row, column: string) => ReactNode | undefined;
  /** The rows' groups, where the list has them: the rows arrive in the group's order, and each run of one value is drawn under its head. */
  group?: GridGroup;
}

/** What a group's head says: its value, in words; how many rows it holds; each `totals` column's subtotal. */
export interface GroupHead {
  label: string;
  /** Every row of the group the list's conditions match, not the page's; absent while it is counted. */
  count?: number;
  sums?: Record<string, unknown>;
}

/** A grid's groups (a list view's `group`): the column whose value each row stands under, and the head for a value. */
export interface GridGroup {
  column: string;
  head: (value: unknown) => GroupHead;
}

/** A group's value as the folded set and the head's identity hold it: the rows with no value are one group. */
/** Two measured records alike, so a measure that found nothing new sets no state and draws nothing again. */
const sameRecord = <T,>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && a[key] === b[key]);
};
const groupKey = (value: unknown): string => (value === null || value === undefined ? '\u0000' : String(value));
/** A group head's host in the row hosts' store: no row's key can spell it (a row's is a JSON array). */
export const groupHostKey = (value: unknown): string => `group:${groupKey(value)}`;

/** Beyond a hundred rows the DOM, not the database, is the bottleneck. */
const VIRTUAL_THRESHOLD = 150;
const OVERSCAN = 12;
/** Rows started per batch when every row is expanded at once, and the pause between. */
const BATCH = 4;
const BREATH_MS = 60;

import {
  besideWords,
  Cell,
  drawnWords,
  drawsWords,
  foldedOf,
  keyName,
  leadOf,
  numberShown,
  rowNameColumn,
  useKeptColumns,
  type CellColumn,
  type Plan,
  type Row,
} from './GridCell.js';
export { foldedOf, rowNameColumn, type Row } from './GridCell.js';

const NO_ROWS: Row[] = [];

type RowHostRef = ReturnType<RowHostStore['ref']>;

/* A vocabulary column that says where a row stands, kept when a narrow grid leaves columns out. */
const STATUS_NAME = /(^|_)(status|state|stage|phase)$/i;

export function Grid({
  table,
  data,
  hide,
  labels,
  totals,
  totalsLabel = say('total'),
  density,
  referenceLabels,
  sizing = 'fit',
  interactive = true,
  virtual: mayVirtualise = true,
  onRowClick,
  list,
  current,
  emptyText,
  compact = false,
  firstRow = 0,
  dropColumns = false,
  editCell,
  adornCell,
  group,
}: GridProps) {
  const captionLanguage = useMessageLanguage();
  const wrap = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const rows = data.rows ?? NO_ROWS;
  const byName = useMemo(() => presentationColumns(state.schema, table, data.columns ?? []), [table, data.columns, state.schema]);
  /* The columns asked to be drawn; an embedded grid may leave out those past its width (`drawn`, below). */
  const asked = useMemo(
    () => (hide?.length ? (data.columns ?? []).filter((name) => !hide.includes(name)) : (data.columns ?? [])),
    [data.columns, hide?.join(',')], // eslint-disable-line react-hooks/exhaustive-deps
  );
  /* A second line is read from the row only where the row carries it: a
     subtitle the list did not fetch is left out rather than read from a
     column of the same name on another table. */
  /* A list whose columns were inferred says a second line of its own where the column's rule names none. */
  const ownLines = useContext(ListSubtitles);
  const displayOf = (name: string): DisplayRule | null => {
    const rule = columnDisplay(table?.id, name) as DisplayRule | null;
    const line = ownLines && Object.hasOwn(ownLines, name) ? ownLines[name] : undefined;
    return line && !rule?.subtitle ? { ...rule, subtitle: line } : rule;
  };
  const subtitleOf = (name: string, row: Row) => {
    const path = subtitlePath(displayOf(name), name);
    return path && Object.hasOwn(row, path) ? row[path] : undefined;
  };
  const plans = useMemo(
    () =>
      new Map(
        asked.map((name) => [
          name,
          {
            ...planColumn(byName.get(name), name, rows),
            ...(referenceLabels?.[name] ? { align: 'left' } : {}),
            // A key the App names ('SO-{id}') is drawn as that name: text, read from the left.
            ...(table?.keyLabel && table.labelTemplate && byName.get(name)?.primaryKey ? { kind: 'text', align: 'left' } : {}),
          } as Plan,
        ]),
      ),
    [asked, byName, rows, referenceLabels, table],
  );
  /* Each row's identity: the string its host is published under and the key
     React keeps it by, so a refetch that reorders or drops rows moves the
     survivors instead of redrawing them. A row that cannot name itself — no
     key, a result that dropped a key column, a duplicate — is kept by
     position and has no host. */
  const keyed = Boolean(table && primaryKey(table).length && primaryKey(table).every((c: string) => (data.columns ?? []).includes(c)));
  const outerHosts = useRowHostScope();
  const [ownHosts] = useState(createRowHosts);
  const hosts = outerHosts ?? ownHosts;
  /* The trailing cell, drawn only when something around the grid asked to
     put a row's own menu there — and only on rows that can name themselves. */
  const trailHosts = useRowTrailScope();
  const rowKeys = useMemo(() => {
    if (!keyed) return rows.map(() => null);
    const seen = new Set<string>();
    return rows.map((row) => {
      const key = rowKeyString(table, row);
      if (key === null || seen.has(key)) return null;
      seen.add(key);
      return key;
    });
  }, [keyed, table, rows]);
  /* Rows another person just changed, tinted for a moment (liveState.ts, docs/design.md rule 11). */
  const changedRows = useChangedRows(table?.id, rows, (row) => (table ? (keyOf(table, row) as Record<string, unknown> | null) : null));
  const openable = useMemo(() => rowKeys.filter((key): key is string => key !== null), [rowKeys]);

  /* The groups the reader folded, by value: kept across a page turn, so a group folded on one page stays folded on the
     next it continues on. */
  const [shutGroups, setShutGroups] = useState<ReadonlySet<string>>(() => new Set());
  /* Grouped grids flatten visible group heads and unfolded rows into one linear item list so large grouped pages
     virtualize with the same uniform-row window as ungrouped grids. */
  const groupedItems = useMemo(
    () => (group ? buildGroupedVirtualItems(rows, group.column, shutGroups, groupKey) : null),
    [group, rows, shutGroups],
  );
  const totalVirtual = groupedItems ? groupedItems.length : rows.length;
  const virtual = mayVirtualise && totalVirtual > VIRTUAL_THRESHOLD;
  const foldedRow = useCallback(
    (index: number) => Boolean(group) && shutGroups.has(groupKey(rows[index]?.[group!.column])),
    [group, shutGroups, rows],
  );
  /* Not where rows open as pages: the expander is the explorer's way of
     seeing what points at a row, and an app's list gets that on the page
     the row opens as. Nor on a windowed table: an opened detail is many
     times a row's height, and the window's whole model is uniform rows. Nor
     on a result without the key: what points at a row is asked by its key,
     and a projection that dropped it has nothing to ask with. */
  const expandable = interactive && !prefersPages() && rows.length <= VIRTUAL_THRESHOLD && hasChildren(table) && keyed;
  /* The leading cell is each row's host (components/RowHost.tsx): drawn when
     the grid has an expander to put there, or when a presentation around
     the grid has asked to decorate its rows. */
  const slotted = expandable || Boolean(outerHosts);
  const shift = slotted ? 1 : 0;
  const trailing = Boolean(trailHosts) && keyed;
  const language = interactive && Boolean(table);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [headChar, setHeadChar] = useState(GRID_HEAD_CHAR);
  /* How a head sets its label (font, case, tracking), so a column is sized by the label as drawn and not by a
     count of its characters: seven pixels a character kept "Listed online" 125px wide at 1280, and the table
     that did not fit cut the last column off. */
  const [headFace, setHeadFace] = useState<{ font: string; upper: boolean; tracking: number } | null>(null);
  /* The fonts the first row's cells set in, one per cell, so a column is sized
     by what its words measure there rather than a count of their characters
     (gridSizing.ts). Per cell: a look sets the first column heavier, and
     measured in the others' weight its names ran past the width they got. By column name, read off the head above
     each cell: the cells drawn are the columns kept and in the reader's order, and read by position against the
     asked columns a fold moved every later column's font and chip onto its neighbour (a field report). */
  const [cellFonts, setCellFonts] = useState<Readonly<Record<string, string>>>({});
  /* What a tone chip in the first row draws beyond its words, per cell (its dot, gap, padding): a look that says a
     status as a pill spends 41px there, one that says it as a dot and a word 12, and sizing every column for the
     wider kept 30px of every table's room in a status that never used it. -1: the cell holds no chip. */
  const [cellChips, setCellChips] = useState<Readonly<Record<string, number>>>({});
  /* Each column's cell padding as its first row draws it, a pixel spare: what a value is stood off its edges by. */
  const [cellPads, setCellPads] = useState<Readonly<Record<string, number>>>({});
  /* What each head stands its label off its edges by: its own padding and its sort's leading one (gridSizing.ts). */
  const [headPads, setHeadPads] = useState<Readonly<Record<string, number>>>({});
  /* Counts the times a face arrived after the columns were sized in its fallback: the sizes are read again, once for
     each, so a table's columns never stay as the fallback face set them (textMeasure.ts). */
  const [faceEpoch, setFaceEpoch] = useState(0);
  useLayoutEffect(() => {
    if (sizing !== 'fit' || !wrap.current) return;
    const element = wrap.current;
    /* The look says how wide its heads' characters set (gridSizing.ts); read
       again when the reader picks another look, which moves no width. */
    let sizedInFallback = false;
    /* The fonts the last measure was made in, to know a face that arrives later as one of them. */
    let measuredIn = '';
    const measure = (contentWidth?: number) => {
      sizedInFallback = false;
      measuredIn = '';
      const style = getComputedStyle(element);
      /* clientWidth rounds up fractional layout widths. At density zoom that
         can create a one-screen-pixel scroll range even when scrollWidth and
         clientWidth agree. Preserve the fraction until fitGridColumns floors
         it; neither clip real overflow nor subtract space from column minima. */
      const inset =
        style.boxSizing === 'border-box'
          ? [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth].reduce(
              (sum, value) => sum + (parseFloat(value) || 0),
              0,
            )
          : 0;
      setAvailableWidth(contentWidth ?? Math.max(0, parseFloat(style.width) - inset));
      setHeadChar(parseFloat(style.getPropertyValue('--grid-head-char')) || GRID_HEAD_CHAR);
      const label = element.querySelector('thead th .th-sort');
      if (label) {
        const face = getComputedStyle(label);
        const next = {
          font: `${face.fontStyle} ${face.fontWeight} ${face.fontSize} ${face.fontFamily}`,
          upper: face.textTransform === 'uppercase',
          tracking: parseFloat(face.letterSpacing) || 0,
        };
        sizedInFallback = sizedInFallback || !fontLoaded(next.font);
        measuredIn += next.font;
        setHeadFace((was) => (was && was.font === next.font && was.upper === next.upper && was.tracking === next.tracking ? was : next));
      }
      const around: Record<string, number> = {};
      for (const th of element.querySelector('thead tr')?.children ?? []) {
        const name = th.getAttribute('data-col');
        const sort = th.querySelector('.th-sort');
        if (!name || !sort) continue;
        const box = getComputedStyle(th);
        around[name] =
          (parseFloat(box.paddingLeft) || 0) + (parseFloat(box.paddingRight) || 0) + (parseFloat(getComputedStyle(sort).paddingLeft) || 0);
      }
      setHeadPads((was) => (sameRecord(was, around) ? was : around));
      /* A group's head is not a row of values: the first row that is one is sampled. */
      const valueRowSelector = 'tbody tr:not(.grid-group-head):not(.virtual-spacer):not(.grid-totals)';
      const first = element.querySelector(valueRowSelector);
      const heads = [...(element.querySelector('thead tr')?.children ?? [])].map((th) => th.getAttribute('data-col'));
      const cells = first ? [...first.querySelectorAll(':scope > td')] : [];
      if (cells.length) {
        /* The font of what draws the value, which is not always the cell's: a look sets a telephone number or a code in
           its data face on a span inside the cell, and measured in the cell's sans a column came out too narrow for
           the monospace drawn in it, so Mono broke every number over two lines. The longest text in the cell is the
           value (an avatar's initials beside a name are not). */
        const drawing = (cell: Element): Element => {
          const texts = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          let longest: Element = cell;
          let length = 0;
          for (let node = texts.nextNode(); node; node = texts.nextNode()) {
            const said = node.textContent?.trim().length ?? 0;
            if (said > length && node.parentElement) {
              length = said;
              longest = node.parentElement;
            }
          }
          return longest;
        };
        const fonts = cells.map((cell) => {
          const font = getComputedStyle(drawing(cell));
          return `${font.fontStyle} ${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
        });
        sizedInFallback = sizedInFallback || !fonts.every(fontLoaded);
        measuredIn += fonts.join(' ');
        const byColumn = (values: readonly string[]) =>
          Object.fromEntries(heads.flatMap((name, index) => (name && values[index] !== undefined ? [[name, values[index]]] : [])));
        const named = byColumn(fonts);
        setCellFonts((was) => (sameRecord(was, named) ? was : named));
        /* Never more than the allowance a column had before it was measured: a look that pads a cell wider is
           sized as it was. */
        const pads: Record<string, number> = {};
        heads.forEach((name, index) => {
          const cell = cells[index];
          if (!name || !cell) return;
          const box = getComputedStyle(cell);
          pads[name] = Math.min(24, Math.ceil((parseFloat(box.paddingLeft) || 0) + (parseFloat(box.paddingRight) || 0)) + 1);
        });
        setCellPads((was) => (sameRecord(was, pads) ? was : pads));
        /* The widest chip of the sampled rows, not the first row's: a look may draw a neutral state as a bare word
           and the rest as pills, and sized by a first-row "Ready" Sage cut every "In review" pill to "In rev…". */
        const rows = [...element.querySelectorAll(valueRowSelector)].slice(0, GRID_SIZE_SAMPLE);
        const chips = cells.map((_, index) => {
          let extra = -1;
          for (const row of rows) {
            const chip = row.children[index]?.querySelector<HTMLElement>('.tone:not(.tone-figure)');
            const words = chip?.textContent?.trim();
            const said = words ? textMeasure(fonts[index])?.(words) : undefined;
            if (chip && words && said !== undefined) {
              const cs = getComputedStyle(chip);
              const chipFont = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
              sizedInFallback = sizedInFallback || !fontLoaded(chipFont);
              measuredIn += ` ${chipFont}`;
              const chipWords = cs.textTransform === 'uppercase' ? words.toUpperCase() : words;
              const chipText = (textMeasure(chipFont)?.(chipWords) ?? said) + (parseFloat(cs.letterSpacing) || 0) * words.length;
              const padAndBorder =
                (parseFloat(cs.paddingLeft) || 0) +
                (parseFloat(cs.paddingRight) || 0) +
                (parseFloat(cs.borderLeftWidth) || 0) +
                (parseFloat(cs.borderRightWidth) || 0);
              const before = getComputedStyle(chip, '::before');
              const hasDot = before.content !== 'none' && before.content !== 'normal' && before.display !== 'none';
              const dotAndGap = hasDot
                ? (parseFloat(before.width) || 0) +
                  (parseFloat(before.marginLeft) || 0) +
                  (parseFloat(before.marginRight) || 0) +
                  (parseFloat(cs.columnGap) || parseFloat(cs.gap) || 0)
                : 0;
              extra = Math.max(extra, Math.max(0, Math.ceil(padAndBorder + dotAndGap + (chipText - said))));
            }
          }
          return extra;
        });
        /* A row with no chip in the cell (a sort moved the empty ones to the top) keeps what was known: the
           columns must not move because of which row happens to be first. */
        setCellChips((was) => {
          const next: Record<string, number> = { ...was };
          heads.forEach((name, index) => {
            if (name && (chips[index] ?? -1) >= 0) next[name] = chips[index]!;
          });
          return sameRecord(was, next) ? was : next;
        });
      }
    };
    let stylesMeasured = false;
    const measureAll = (contentWidth?: number) => {
      measure(contentWidth);
      stylesMeasured = true;
    };
    measureAll();
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (stylesMeasured && width !== undefined) {
        setAvailableWidth(width);
        return;
      }
      measureAll(width);
    });
    observer.observe(element);
    const themeChanged = () => measureAll();
    addHostListener(window, VISUAL_THEME_EVENT, themeChanged);
    /* A face that arrives after the first measure: sized again with it, once, and only if the last measure was made
       without it (a face already here moves nothing). "Without it" is also a face not yet declared when the grid
       measured — its sheet was still on its way, so nothing said to wait for it (textMeasure.ts): the arrival names
       its family, and a family the grid measured in is measured again. */
    const faces = globalThis.document?.fonts;
    let frame = 0;
    let disposed = false;
    const scheduleRemeasure = () => {
      if (disposed || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (disposed) return;
        clearTextMeasures();
        measureAll();
        setFaceEpoch((was) => was + 1);
      });
    };
    const arrived = (event: Event) => {
      const families = ((event as Partial<FontFaceSetLoadEvent>).fontfaces ?? []).map((face) =>
        face.family.replace(/["']/g, '').toLowerCase(),
      );
      const used = measuredIn.toLowerCase();
      if (!sizedInFallback && !families.some((family) => family && used.includes(family))) return;
      scheduleRemeasure();
      void faces?.ready?.then?.(scheduleRemeasure);
    };
    faces?.addEventListener?.('loadingdone', arrived);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      faces?.removeEventListener?.('loadingdone', arrived);
      observer.disconnect();
      removeHostListener(window, VISUAL_THEME_EVENT, themeChanged);
    };
  }, [sizing]);
  /* The column that names the row is read whole before the others (gridSizing.ts). */
  const recordLabel = table ? shell().recordLabel(table.id) : undefined;
  const titleName = useMemo(
    () =>
      rowNameColumn(
        table && { schema: state.schema, table, authored: recordLabel },
        asked,
        (name) => plans.get(name)?.kind === 'text' || Boolean(referenceLabels?.[name]),
      ),
    [table, state.schema, recordLabel, asked, plans, referenceLabels],
  );
  const headCaption = (name: string): string => {
    const resolved = labels?.[name] ?? columnLabel(table?.id, name);
    if (resolved) return String(resolved);
    if (name === LABEL_SEGMENT) {
      const noun = table ? shell().app()?.resources[table.id]?.noun : undefined;
      return noun ? headingOf(recordNoun(noun, table!.name)) : say('common.name');
    }
    return name;
  };
  const sizeHints = useMemo(
    () =>
      asked.map((name) => {
        const plan = plans.get(name)!;
        const labelColumn = referenceLabels?.[name];
        const display = datesAmong(
          displayOf(name),
          rows.map((row) => row[name]),
        );
        const label = headCaption(name);
        const headText = byName.get(name)?.primaryKey && !shell().inApp() ? `${label} ${say('common.key')}` : label;
        const headMeasure = headFace ? textMeasure(headFace.font) : undefined;
        const headSet = (text: string) => headMeasure!(headFace!.upper ? text.toUpperCase() : text) + headFace!.tracking * text.length;
        return {
          headWidth: headMeasure ? headSet(headText) : undefined,
          /* The head's key badge is words too, where it is drawn (an App hides it, features.css): once a
             number was sized by its figures, the Workbench's "id KEY ↓" lost its "id" under the badge. */
          label: byName.get(name)?.primaryKey && !shell().inApp() ? `${label} ${say('common.key')}` : label,
          title: name === titleName,
          avatar: Boolean(display?.avatar),
          chipExtra: cellChips[name],
          pad: cellPads[name],
          headPad: headPads[name],
          arrow: headMeasure ? headMeasure('↑') : undefined,
          kind: labelColumn ? 'text' : plan.kind,
          controls: language || Boolean(byName.get(name)?.primaryKey || byName.get(name)?.references),
          /* A reference's arrow stands beside its label in the sort (the head, below), after the sort's 4px gap:
             uncounted, it took the room past the label that the resizer's strip is (style.css). An App's head draws
             none: a reference there is its record's name, and the arrow is the Workbench's word for a foreign key. */
          mark: byName.get(name)?.references && !shell().inApp() ? 4 + (headMeasure ? headSet(REFERENCE_MARK) : GRID_HEAD_CHAR) : undefined,
          /* On touch the head's caret and moves stand beside its label, which gives way to them. The key's label is the
             shortest and gave way whole: a phone drew the Workbench's "id KEY ↓" as "KEY ↓". Its column keeps their
             room; any other head's label may still give way, as it was designed to. */
          touchControls:
            byName.get(name)?.primaryKey && !shell().inApp() && touchHeads()
              ? HEAD_CONTROL * ((interactive ? 2 : 0) + (language && (!table?.filterable || table.filterable.includes(name)) ? 1 : 0))
              : undefined,
          showTime: plan.showTime,
          values: rows.slice(0, GRID_SIZE_SAMPLE).map((row) => {
            if (labelColumn && row[labelColumn] != null) return row[labelColumn];
            /* A tags cell keeps at least its first chip whole, and the count beside it (TagsCellList). */
            if (byName.get(name)?.type === TAGS_TYPE) {
              const chips = tagChips(row[name]);
              return chips.length
                ? `${chips[0]!.label}${chips.length > 1 ? ` ${say('moreTags', { count: chips.length - 1 })}` : ''}`
                : null;
            }
            const json = jsonValueOf(byName.get(name), row[name]);
            if (json) return previewOf(json.value);
            // Sized by what is drawn: a tone chip draws its label, a bare number its formatted figures.
            return drawnWords(display, plan, row[name]);
          }),
          subValues: display?.subtitle ? rows.slice(0, GRID_SIZE_SAMPLE).map((row) => subtitleOf(name, row)) : undefined,
          /* The totals row is a figure no row is as wide as: sized by its rows alone, a sum was cut to "$102,795....". */
          total: totals && rows.length > 0 && Object.hasOwn(totals, name) ? totalWords(display, totals[name]) : undefined,
          chip:
            byName.get(name)?.type === TAGS_TYPE ||
            (!labelColumn &&
              rows.slice(0, GRID_SIZE_SAMPLE).some((row) => {
                const dress = dressFor(display, row[name]);
                return dress?.kind === 'tone' && !dress.figure;
              })),
          /* A number with no rule is sized by the figures its cell draws ("1,249.50"), measured as they
             are; an App's own renderer draws something the words do not measure. */
          dressed:
            !labelColumn &&
            !display?.component &&
            rows.slice(0, GRID_SIZE_SAMPLE).every((row) => {
              if (row[name] == null) return true;
              const dress = dressFor(display, row[name]);
              return dress ? drawsWords(dress) || besideWords(dress) > 0 : plan.kind === 'number' && numberShown(row[name], plan) != null;
            }),
          beside:
            labelColumn || display?.component
              ? undefined
              : rows.slice(0, GRID_SIZE_SAMPLE).reduce((most, row) => {
                  const dress = row[name] == null ? undefined : dressFor(display, row[name]);
                  return Math.max(most, dress ? besideWords(dress) : 0);
                }, 0) || undefined,
          /* A date no rule dresses is drawn as the cell formats it, and sized by that. */
          drawnDate: plan.kind === 'date' && !labelColumn && !display?.component,
          status:
            !labelColumn &&
            plan.kind !== 'number' &&
            (Boolean(display?.tone && !display.format && !display.bar) ||
              (Boolean(byName.get(name)?.allowed?.length) && STATUS_NAME.test(name))),
        };
      }),
    [
      asked,
      plans,
      referenceLabels,
      table?.id,
      table?.filterable,
      labels,
      interactive,
      language,
      captionLanguage,
      byName,
      rows,
      totals,
      titleName,
      headFace,
      cellChips,
      cellPads,
      headPads,
      faceEpoch,
      ownLines,
    ],
  );
  /* A column's words in its own cell's font. The sizing reads a column by its place in the list it was handed: the
     asked columns when it decides what folds, the drawn ones in the reader's order when it fits them. A column not
     yet drawn (folded) measures in the first one's font. */
  const measureIn = useCallback(
    (names: readonly string[]) => {
      const fallback = Object.values(cellFonts)[0];
      return fallback === undefined
        ? undefined
        : (text: string, column: number) => textMeasure(cellFonts[names[column] ?? ''] ?? fallback)?.(text) ?? text.length * 8;
    },
    /* faceEpoch: a face that arrived measures again under the same font string. */
    [cellFonts, faceEpoch], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const measureAsked = useMemo(() => measureIn(asked), [measureIn, asked]);
  /* An App's own list folds the columns its room cannot hold under the row's name, as a detail line, once its
     secondary text has given way to its floor (gridSizing.ts): they are moved, not lost, and the list does not scroll
     sideways. An embedded grid leaves them out, as it did. */
  const folds = !dropColumns && sizing === 'fit' && shell().inApp();
  /* What folded, and the width it folded at (gridSizing.ts holdFold): a fold changes the rows' height, and the
     scrollbar that brings or takes away must not unfold it again. */
  const foldHeld = useRef<FoldHeld | null>(null);
  const kept = useMemo(() => {
    if (!((dropColumns || folds) && sizing === 'fit')) return null;
    const next = keepFitting(sizeHints, availableWidth, slotted, trailing, headChar, measureAsked, folds);
    const decided = holdFold(foldHeld.current, next, availableWidth, [asked.join('\u0000'), rows]);
    foldHeld.current = decided.held;
    return decided.kept;
  }, [dropColumns, folds, sizing, sizeHints, availableWidth, slotted, trailing, headChar, measureAsked, asked, rows]);
  const drawn = useMemo(() => (kept ? asked.filter((_, index) => kept[index]) : asked), [asked, kept]);
  const drawnHints = useMemo(() => (kept ? sizeHints.filter((_, index) => kept[index]) : sizeHints), [sizeHints, kept]);
  /* In an App list the header's ⌄ is the App's short menu (AppColumnMenu.tsx), and the list's pins and arrangement are its own. */
  const appMenu = useAppColumnMenu();
  const pinList = appMenu?.current?.listKey;
  const arrangeKey = interactive ? pinList : undefined;
  /* The reader's arrangement, over the drawn columns (gridArrange.ts): an
     order the reader put the columns in, dragged widths, and any hidden columns.
     Persisted per App list key and dropped for columns no longer drawn. */
  const [columnOrder, setColumnOrder] = useState<string[] | null>(() => {
    const saved = readGridArrangement(arrangeKey);
    return saved.order ? [...saved.order] : null;
  });
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => ({ ...readGridArrangement(arrangeKey).widths }));
  const [hiddenColumns, setHiddenColumns] = useState<string[]>(() => [...readGridArrangement(arrangeKey).hidden]);
  const arrangeKeyRef = useRef(arrangeKey);
  useEffect(() => {
    if (arrangeKeyRef.current === arrangeKey) return;
    arrangeKeyRef.current = arrangeKey;
    const saved = readGridArrangement(arrangeKey);
    setColumnOrder(saved.order ? [...saved.order] : null);
    setColumnWidths({ ...saved.widths });
    setHiddenColumns([...saved.hidden]);
  }, [arrangeKey]);
  useEffect(() => {
    if (!arrangeKey) return;
    writeGridArrangement(arrangeKey, { order: columnOrder, widths: columnWidths, hidden: hiddenColumns });
  }, [arrangeKey, columnOrder, columnWidths, hiddenColumns]);
  const visibleDrawn = useMemo(() => applyVisibleColumns(drawn, hiddenColumns), [drawn, hiddenColumns]);
  const ordered = useMemo(() => applyColumnOrder(visibleDrawn, columnOrder), [visibleDrawn, columnOrder]);
  const orderedHints = useMemo(() => ordered.map((name) => drawnHints[drawn.indexOf(name)]!), [ordered, drawn, drawnHints]);
  const measureOrdered = useMemo(() => measureIn(ordered), [measureIn, ordered]);
  const squeezeFit = (dropColumns || folds) && sizing === 'fit';
  const fit = useMemo(
    () => fitGridColumns(orderedHints, availableWidth, slotted, trailing, headChar, measureOrdered, squeezeFit),
    [orderedHints, availableWidth, slotted, trailing, headChar, measureOrdered, squeezeFit],
  );
  /* A dragged width stands in place of its fitted one. A scrolled grid has
     no colgroup until a width is dragged: then it takes one, and the fixed
     layout that makes a dragged width hold, with the fitted widths for the
     columns untouched — a grid that was never arranged draws exactly as it
     did. */
  const hasWidthOverrides = Object.keys(columnWidths).length > 0;
  /* What a dragged column may not go under: a date, a figure or a status pill holds its value's width, text keeps its
     ellipsis (gridSizing.ts columnFloor). */
  const floors = useMemo(
    () =>
      Object.fromEntries(
        ordered.map((name, index) => [
          name,
          columnFloor(orderedHints[index]!, headChar, measureOrdered && ((text) => measureOrdered(text, index))),
        ]),
      ),
    [ordered, orderedHints, headChar, measureOrdered],
  );
  const colWidths = useMemo(
    () => (hasWidthOverrides ? applyColumnWidths(fit.columns, ordered, columnWidths, floors) : fit.columns),
    [hasWidthOverrides, fit.columns, ordered, columnWidths, floors],
  );
  const useColgroup = sizing === 'fit' || hasWidthOverrides;
  const tableWidth = hasWidthOverrides
    ? colWidths.reduce((sum, width) => sum + width, 0) + (slotted ? GRID_EXPANDER_WIDTH : 0) + (trailing ? GRID_TRAIL_WIDTH : 0)
    : fit.width;
  const moveColumnBy = useCallback(
    (name: string, direction: 'left' | 'right') =>
      setColumnOrder((current) => moveColumn(applyColumnOrder(visibleDrawn, current), name, direction)),
    [visibleDrawn],
  );
  const setColumnWidth = useCallback(
    (name: string, width: number) =>
      setColumnWidths((current) => {
        const next = clampColumnWidth(width, floors[name]);
        return current[name] === next ? current : { ...current, [name]: next };
      }),
    [floors],
  );
  const resetColumnWidth = useCallback(
    (name: string) =>
      setColumnWidths((current) => {
        if (!(name in current)) return current;
        const next = { ...current };
        delete next[name];
        return next;
      }),
    [],
  );
  const hasCustomArrangement = isCustomArrangement({ order: columnOrder, widths: columnWidths, hidden: hiddenColumns });
  const resetArrangement = useCallback(() => {
    setColumnOrder(null);
    setColumnWidths({});
    setHiddenColumns([]);
    clearGridArrangement(arrangeKey);
  }, [arrangeKey]);
  /* The widths a scrolled grid's columns are drawn at now. A scrolled grid is laid out by its content and holds no
     width of its own, so the first one dragged would otherwise switch it to a fixed layout with every other column
     at its estimated minimum, and the dragged one would start from the estimate rather than from what the reader
     grabbed. The heads are measured instead, and the whole row becomes the first arrangement: the switch moves
     nothing but the column being dragged. A head not laid out yet (no width) is left to its fitted width. */
  const measureDrawn = useCallback((from: Element): Record<string, number> => {
    const measured: Record<string, number> = {};
    for (const th of from.closest('table')?.querySelectorAll<HTMLElement>('thead th[data-col]') ?? []) {
      const width = th.getBoundingClientRect().width / viewportScale();
      if (width > 0) measured[th.dataset.col!] = clampColumnWidth(width);
    }
    return measured;
  }, []);
  /* One resizer drag at a time: where it started, the width it started
     from, and the override it started over, so a cancelled drag puts
     back exactly what was there — including no override at all. `seed` is
     the measured row of a scrolled grid not yet arranged, spent by the
     first move (a press that never moves arranges nothing). */
  const resizeDrag = useRef<{
    name: string;
    startX: number;
    startWidth: number;
    hadOverride: boolean;
    prevWidth: number | undefined;
    seed: Record<string, number> | null;
    seeded: boolean;
  } | null>(null);
  const pinChange = useSyncExternalStore(subscribePins, pinsVersion);
  const pinned = useMemo(
    () => (interactive ? (pinnedFor(table, ordered, pinList) as string[]) : []),
    [interactive, table, ordered, pinList, pinChange],
  ); // eslint-disable-line react-hooks/exhaustive-deps
  /* A pinned column keeps the block at the left that its sticky offsets are measured over (usePins.ts), so a
     column steps only among its own kind: a move across the boundary would leave a scrolling column between two
     frozen ones. The buttons and Alt+arrows both ask. */
  const canMove = (name: string, direction: 'left' | 'right') => {
    const next = ordered[ordered.indexOf(name) + (direction === 'left' ? -1 : 1)];
    return next !== undefined && pinned.includes(next) === pinned.includes(name);
  };
  const stepColumn = (name: string, direction: 'left' | 'right') => {
    if (canMove(name, direction)) moveColumnBy(name, direction);
  };
  const navigable = Boolean(onRowClick) || keyed;
  const query = currentEntry()?.query ?? '';

  /* The records on this page, and the list they are a page of when the room
     hands one (TableView): a record opened from this grid steps through the
     list past this page too (recordTrail.ts). An embedded grid hands its
     rows only. */
  const records = useMemo(
    () =>
      rows.flatMap((item) => {
        const itemKey = table && (keyOf(table, item) as Record<string, unknown> | null);
        return itemKey ? [{ key: itemKey, label: rowLabel(table, item) }] : [];
      }),
    [table, rows],
  );

  /* The record the reader is on beside this list — a split's detail — is
     marked, and brought into view as J and K step it along. */
  const currentKey = current && table ? rowKeyString(table, current) : null;
  useLayoutEffect(() => {
    if (currentKey === null) return;
    const rowNodes = tableRef.current?.querySelectorAll<HTMLElement>('tbody tr[data-row-key]') ?? [];
    [...rowNodes].find((node) => node.dataset.rowKey === currentKey)?.scrollIntoView?.({ block: 'nearest' });
  }, [currentKey]);

  const opens = useRowOpens();
  const openRow = useCallback(
    (row: Row) => {
      if (onRowClick) {
        onRowClick(row);
        return;
      }
      /* A row that opens what it is about opens that, with no neighbors to step to: they are rows of this list. */
      if (opens && table) {
        const target = rowOpensTarget(table, row, opens);
        if (target) void openRecord(target.table, target.key, target.label, 'push');
        return;
      }
      const key = table && (keyOf(table, row) as Record<string, unknown> | null);
      if (!key) return;
      void openRecord(table!.id, key, rowLabel(table, row), 'push', {
        records,
        list,
      });
    },
    [onRowClick, opens, table, records, list],
  );

  /* Space glances at the row's record without leaving the list (peekpanel.js), its neighbors a J or K away. */
  const peekRow = useCallback(
    (row: Row) => {
      if (opens && table) {
        const target = rowOpensTarget(table, row, opens);
        if (target) peekRecord(target.table, target.key, target.label);
        return;
      }
      const key = table && (keyOf(table, row) as Record<string, unknown> | null);
      if (key) peekRecord(table!.id, key, rowLabel(table, row), records, list);
    },
    [opens, table, records, list],
  );

  /* ---------- expansion ---------- */
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [expandingAll, setExpandingAll] = useState(false);
  /* An open row stays open for as long as it is in the result. A sort or a
     page re-asks in place (core.js `refine`) and a refetch moves rows by key,
     so a row still on screen keeps its detail; one that left is forgotten,
     and coming back to it is coming back to a closed row. */
  useEffect(() => {
    setExpanded((s) => {
      const kept = new Set(openable.filter((key) => s.has(key)));
      return kept.size === s.size ? s : kept;
    });
  }, [openable]);
  const toggle = (key: string) =>
    setExpanded((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const anyClosed = openable.some((key) => !expanded.has(key));
  const expandAll = async () => {
    if (expandingAll) return;
    if (!anyClosed) {
      setExpanded(new Set());
      return;
    }
    /* A few at a time — the top of the table fills in immediately, the
       rest follows, and the database is never asked for everything at once. */
    setExpandingAll(true);
    try {
      for (let i = 0; i < openable.length; i += BATCH) {
        const batch = openable.slice(i, i + BATCH);
        setExpanded((s) => new Set([...s, ...batch]));
        if (i + BATCH < openable.length) await new Promise((r) => setTimeout(r, BREATH_MS));
      }
    } finally {
      setExpandingAll(false);
    }
  };

  /* ---------- windowing ---------- */
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [rowHeight, setRowHeight] = useState(26);
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    if (!virtual || !wrap.current) return;
    setScroller((wrap.current.closest('.content') as HTMLElement | null) ?? (document.scrollingElement as HTMLElement | null));
  }, [virtual]);
  const virtualizer = useVirtualizer({
    count: virtual ? totalVirtual : 0,
    getScrollElement: () => scroller,
    estimateSize: () => rowHeight,
    overscan: OVERSCAN,
    scrollMargin: margin,
    enabled: virtual && Boolean(scroller),
  });
  const items = virtualizer.getVirtualItems();
  /* Measured from a rendered row rather than assumed: row height depends on
     font, zoom and content, and a wrong guess is wrong by a pixel per row —
     a scrollbar disagreeing with its content by a screenful. Sampled after
     each paint and corrected once the disagreement is real. */
  useLayoutEffect(() => {
    if (!virtual || !tableRef.current || !scroller) return;
    const sample = tableRef.current.querySelector('tbody tr[data-row]');
    const actual = sample ? viewportBox(sample).height : 0;
    if (actual && Math.abs(actual - rowHeight) >= 0.5) setRowHeight(actual);
    const top = tableRef.current.offsetTop;
    if (top !== margin) setMargin(top);
  }, [virtual, scroller, totalVirtual, rowHeight, margin, sizing]);
  useEffect(() => {
    if (virtual) virtualizer.measure();
  }, [rowHeight, virtual, totalVirtual]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = virtual ? items.map((it) => it.index) : rows.map((_, i) => i);
  const padTop = virtual && items.length ? items[0].start - margin : 0;
  const padBottom = virtual && items.length ? Math.max(0, totalVirtual - items[items.length - 1].index - 1) * rowHeight : 0;

  /* ---------- pins and the keyboard ---------- */
  const lefts = usePins(wrap, ordered, pinned, shift, `${rows.length > 0}:${sizing}:${fit.columns.join(',')}`);
  useStickyHead(wrap, `${ordered.join(',')}:${sizing}:${rows.length > 0}`);
  const lastPinned = pinned.length ? ordered.filter((n) => pinned.includes(n)).pop() : undefined;
  /* Read on every paint, as the cells always read them — an App's display
     rules can change under the grid — and kept while they are equal. */
  const folded = folds && kept ? asked.filter((_, index) => !kept[index]) : [];
  const dropped = dropColumns && kept ? asked.filter((_, index) => !kept[index]) : [];
  /* Under the row's name, unless that column is a short key ("AC-105"): a line folded into it wraps word by word and
     reads as part of the key. Then the widest column of plain words (not a state's chip), else the name after all. */
  const foldsInto = (() => {
    if (!folded.length) return undefined;
    const named = titleName && ordered.includes(titleName) ? titleName : ordered[0]!;
    const width = (name: string) => fit.columns[ordered.indexOf(name)] ?? 0;
    if (width(named) >= FOLD_ROOM) return named;
    const words = ordered.filter(
      (name) =>
        (plans.get(name)?.kind === 'text' || Boolean(referenceLabels?.[name])) &&
        !(columnDisplay(table?.id, name) as DisplayRule | null)?.tone,
    );
    return words.reduce((best, name) => (width(name) > width(best) ? name : best), named);
  })();
  /* The totalled columns among the folded: their sums are said in the footer's caption and each group's head. */
  const sumsAway: AwaySum[] = totals
    ? folded.filter((name) => Object.hasOwn(totals, name)).map((name) => ({ name, head: headCaption(name) }))
    : [];
  const columnValuesKey = `${ordered.join(',')}\u0000${folded.join(',')}`;
  const columnValues = useMemo(
    () => new Map([...ordered, ...folded].map((name) => [name, rows.map((row) => row[name])])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, columnValuesKey],
  );
  const cellColumns = useKeptColumns(
    ordered.map((name) => {
      /* A column of relative dates is said one way down its length (datesAmong). */
      const display = datesAmong(displayOf(name), columnValues.get(name) ?? []);
      return {
        name,
        meta: byName.get(name),
        plan: plans.get(name)!,
        display,
        label: referenceLabels?.[name],
        subtitle: subtitlePath(display, name),
        ...(currencyPath(display, name) ? { currency: currencyPath(display, name) } : {}),
        ...(leadTonePath(display, name)
          ? {
              leadTone: {
                path: leadTonePath(display, name)!,
                rule: columnDisplay(table?.id, leadTonePath(display, name)!) as DisplayRule | null,
              },
            }
          : {}),
        photoOwner: avatarOwner(table, name, display, data.columns),
        pin: lefts.get(name),
        edge: name === lastPinned,
        ...(name === foldsInto
          ? {
              more: folded.map((other) => ({
                name: other,
                head: headCaption(other),
                meta: byName.get(other),
                plan: plans.get(other)!,
                display: datesAmong(columnDisplay(table?.id, other) as DisplayRule | null, columnValues.get(other) ?? []),
                label: referenceLabels?.[other],
              })),
            }
          : {}),
        ...(table?.keyLabel && table.labelTemplate && byName.get(name)?.primaryKey ? { named: table.labelTemplate } : {}),
      };
    }),
  );
  const photoColumns = useMemo(() => cellColumns.filter((column) => column.photoOwner), [cellColumns]);
  /* One callback for every row and every paint: the one it calls is read
     when a row is opened, so a caller's fresh onRowClick redraws nothing. */
  const opener = useRef(openRow);
  opener.current = openRow;
  const openOne = useCallback((row: Row) => opener.current(row), []);
  useGridKeyboard(tableRef, wrap, {
    rowCount: rows.length,
    columnCount: ordered.length,
    offset: shift,
    onOpen: navigable ? (index) => openRow(rows[index]) : undefined,
    onPeek: keyed ? (index) => peekRow(rows[index]) : undefined,
    totalRows: data.exactTotal === false || data.cappedTotal ? undefined : data.total,
    firstRow,
    ...(group ? { skip: foldedRow } : {}),
  });

  /* Whatever the column clipped gets its whole value on hover, decided at hover time, once, from its own overflow:
     the cell, or the line inside it that cuts its own text (a row's name over its detail, a lead mark's body, a
     component's text), which the cell never sees overflow. A long summary ended in "…" with no way to read it (G210). */
  const hoverCheckedRef = useRef<{ width: number; rows: Row[]; seen: WeakSet<Element> }>({
    width: -1,
    rows,
    seen: new WeakSet(),
  });
  const onMouseOver = (e: React.MouseEvent) => {
    if (!(e.target instanceof Element)) return;
    const cache = hoverCheckedRef.current;
    if (cache.width !== availableWidth || cache.rows !== rows) {
      cache.width = availableWidth;
      cache.rows = rows;
      cache.seen = new WeakSet();
    }
    if (cache.seen.has(e.target)) return;
    const td = e.target.closest('td') as HTMLTableCellElement | null;
    if (!td) return;
    for (let at: Element | null = e.target; at; at = at === td ? null : at.parentElement) {
      if (at instanceof HTMLElement && at.title) {
        cache.seen.add(e.target);
        return;
      }
      if (at.scrollWidth > at.clientWidth) {
        (at as HTMLElement).title = at.textContent ?? '';
        cache.seen.add(e.target);
        return;
      }
    }
    cache.seen.add(e.target);
  };

  if (!rows.length && !(emptyText && data.columns?.length)) {
    /* "No rows match" claims a filter did it. On `customer` with no
       conditions, nothing was excluded — the table is empty, which is a
       different thing to be told. */
    const entry = currentEntry();
    const filtered = !entry || entry.kind !== 'table' || entry.query.trim() !== entry.table || Boolean(data.errors?.length);
    return (
      <div className={`table-wrap${compact ? ' grid-compact' : ''}`} ref={wrap}>
        <p className="note">{filtered ? say('noRowsMatch') : say('thisTableIsEmpty')}</p>
      </div>
    );
  }

  const inApp = shell().inApp();
  const droppedTip = dropped.length > 0 ? say('moreColumnsHidden', { columns: dropped.map(headCaption).join(', ') }) : undefined;
  const droppedBadge =
    dropped.length > 0 ? (
      <span className="grid-dropped-cols rows" title={droppedTip} aria-label={droppedTip}>
        +{dropped.length}
      </span>
    ) : null;
  const header = (name: string, index: number) => {
    const meta = byName.get(name);
    const plan = plans.get(name)!;
    const headLabel = headCaption(name);
    /* The width this head's column is actually drawn at: its fitted width
       in a fitted grid, its dragged width in a scrolled one once it has
       one — a scrolled column with no dragged width is drawn by its
       content, so it has no width to say. */
    const appliedWidth = sizing === 'fit' ? colWidths[index] : columnWidths[name];
    /* Sorting from the header is offered only on columns the database can
       sort cheaply: indexed, or small enough that it does not matter. Over an
       API, only on the columns its documented sort values name (`sortable`). */
    const sortable = table
      ? table.sortable
        ? table.sortable.includes(name)
        : !table.indexed || table.indexed.includes(name) || sortableFromHeader(table)
      : false;
    const explicit = language ? (sortDirection(query, name) as 'asc' | 'desc' | null) : null;
    const implied = !explicit && data.order?.implicit ? (data.order.order.find((o) => o.column === name)?.direction ?? null) : null;
    const sorted = explicit ?? implied;
    const pin = lefts.get(name);
    return (
      <th
        key={name}
        scope="col"
        className={`align-${plan.align}${explicit ? ' sorted' : ''}${implied ? ' sorted-default' : ''}${pin !== undefined ? ` pinned${name === lastPinned ? ' pinned-edge' : ''}` : ''}`}
        style={pin !== undefined ? { left: `${pin}px` } : undefined}
        data-col={name}
        /* Alt+arrows move the column, as they move a field in the
           arranger (FieldArranger.tsx): the head already owns its click
           for sorting, so a drag would fight it, and a drag's drop target
           is geometry a test cannot see. */
        onKeyDown={(e) => {
          if (!interactive) return;
          if (e.altKey && e.key === '0' && hasCustomArrangement) {
            e.preventDefault();
            resetArrangement();
            return;
          }
          if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'Home' || e.key === 'End')) {
            const buttons = [...(e.currentTarget.closest('thead')?.querySelectorAll<HTMLElement>('th[data-col] button') ?? [])];
            if (buttons.length > 1) {
              e.preventDefault();
              (e.key === 'Home' ? buttons[0] : buttons[buttons.length - 1])?.focus();
            }
            return;
          }
          if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
          e.preventDefault();
          stepColumn(name, e.key === 'ArrowLeft' ? 'left' : 'right');
        }}
        aria-sort={explicit ? (explicit === 'desc' ? 'descending' : 'ascending') : undefined}
        title={
          inApp
            ? implied
              ? say('defaultOrderRowsHaveToCome')
              : undefined
            : implied
              ? `${meta ? `${meta.type} · ` : ''}${say('defaultOrderRowsHaveToCome')}`
              : meta?.type
                ? `${meta.type}${meta.nullable ? '' : ' NOT NULL'}`
                : name
        }
      >
        <span className="th-controls">
          <button
            type="button"
            className={`th-sort${language && !sortable ? ' not-sortable' : ''}`}
            aria-disabled={!language || !sortable}
            /* An App has no statement to edit and no query bar to type into: its words say what is so. */
            title={
              !language
                ? say(inApp ? 'notSortableHere' : 'sortingAResultLike', {
                    name: inApp ? headLabel : name,
                  })
                : sortable
                  ? say('sortBy', { name: inApp ? headLabel : name })
                  : table?.sortable
                    ? say('theApiDocumentsNoSort', { name: inApp ? headLabel : name })
                    : say(inApp ? 'isNotIndexedSortingInApp' : 'isNotIndexedSorting', { name: inApp ? headLabel : name })
            }
            onClick={(e) => {
              if (!language || !sortable) return;
              if (e.shiftKey) sortBy(name, sortDirection(currentEntry()?.query ?? '', name) === 'asc' ? 'desc' : 'asc', true);
              else sortBy(name);
            }}
          >
            <span className="th-label">{headLabel}</span>
            {meta?.primaryKey && <span className="pk">{say('common.key')}</span>}
            {meta?.references && !inApp && <span className="fk">{REFERENCE_MARK}</span>}
            {sorted && <span className="th-arrow">{sorted === 'desc' ? '↓' : '↑'}</span>}
          </button>
          {/* The column's own order, beside its sort: one step at a time,
             at either edge — and at the edge of the pinned block — the
             step that way is not offered. Quiet until the head is hovered
             or holds focus, and out of the head's flow there (style.css),
             as the filter caret is — a row of marks down every head
             otherwise. The arrows are drawn by the stylesheet, so the
             head's text stays its label. They are out of the tab order: a
             head already costs a stop for its sort, one for its filter and
             one for its resizer, and five per head is sixty Tabs across a
             twelve-column grid. A keyboard moves a column with Alt+arrows
             on the head (below); a pointer and a screen reader's cursor
             still reach the buttons. */}
          {interactive && (
            <span className="th-moves">
              <button
                type="button"
                className="th-move th-move-left"
                tabIndex={-1}
                disabled={!canMove(name, 'left')}
                title={say('moveColumnLeft', { name: headLabel })}
                aria-label={say('moveColumnLeft', { name: headLabel })}
                onClick={(e) => {
                  e.stopPropagation();
                  stepColumn(name, 'left');
                }}
              />
              <button
                type="button"
                className="th-move th-move-right"
                tabIndex={-1}
                disabled={!canMove(name, 'right')}
                title={say('moveColumnRight', { name: headLabel })}
                aria-label={say('moveColumnRight', { name: headLabel })}
                onClick={(e) => {
                  e.stopPropagation();
                  stepColumn(name, 'right');
                }}
              />
            </span>
          )}
          {language && appMenu && (
            <AppColumnMenuButton
              host={appMenu}
              name={name}
              label={headLabel}
              kind={plan.kind}
              meta={meta}
              sortable={sortable}
              current={sorted}
              columns={ordered}
              drawnBy={referenceLabels?.[name]}
            />
          )}
          {/* Over an API, only where it documents a filter (`filterable`): a menu the source refuses is a control that lies. */}
          {language && !appMenu && (!table?.filterable || table.filterable.includes(name)) && (
            <button
              type="button"
              className="th-filter"
              title={say('filterOn', { name })}
              aria-label={say('filterOn', { name })}
              onClick={(e) => {
                e.stopPropagation();
                openFilterMenu(e.currentTarget, meta, name, rows, plan);
              }}
            >
              <span className="th-filter-icon" aria-hidden="true" />
            </button>
          )}
          {!trailing && index === ordered.length - 1 && droppedBadge}
        </span>
        {/* The column's width, on its trailing edge: dragged with a
            pointer, stepped with arrow keys, restored with a double-click
            or Alt+Backspace. No transition and no slide: a width lands
            where it is put, so reduced motion needs nothing special. */}
        {interactive && (
          <span
            role="separator"
            aria-orientation="vertical"
            aria-label={say('resizeColumn', { name: headLabel })}
            title={say('resizeColumnHint', { name: headLabel })}
            tabIndex={0}
            className="th-resizer"
            {...(appliedWidth !== undefined ? { 'aria-valuenow': appliedWidth, 'aria-valuemin': MIN_COLUMN_WIDTH } : {})}
            onPointerDown={(e) => {
              if (e.pointerType === 'mouse' && e.button !== 0) return;
              const seed = sizing !== 'fit' && !hasWidthOverrides ? measureDrawn(e.currentTarget) : null;
              resizeDrag.current = {
                name,
                startX: e.clientX,
                startWidth: seed?.[name] ?? appliedWidth ?? colWidths[index] ?? 0,
                hadOverride: name in columnWidths,
                prevWidth: columnWidths[name],
                seed,
                seeded: false,
              };
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* A renderer without capture still delivers the moves to the handle. */
              }
            }}
            onPointerMove={(e) => {
              const drag = resizeDrag.current;
              if (!drag || drag.name !== name) return;
              /* The pointer speaks screen pixels; the column's width
                 speaks layout pixels (ruler.ts), so the drag is divided
                 by the root's zoom before it becomes a width. */
              const width = drag.startWidth + (e.clientX - drag.startX) / viewportScale();
              if (drag.seed) {
                const seed = drag.seed;
                drag.seed = null;
                drag.seeded = true;
                setColumnWidths({ ...seed, [name]: clampColumnWidth(width, floors[name]) });
                return;
              }
              setColumnWidth(name, width);
            }}
            onPointerUp={() => {
              if (resizeDrag.current?.name === name) resizeDrag.current = null;
            }}
            onPointerCancel={() => {
              const drag = resizeDrag.current;
              if (drag?.name !== name) return;
              resizeDrag.current = null;
              /* A drag that arranged a scrolled grid undoes all of it: the grid goes back to no arrangement. */
              if (drag.seeded) {
                setColumnWidths({});
                return;
              }
              setColumnWidths((current) => {
                const next = { ...current };
                if (drag.hadOverride && drag.prevWidth !== undefined) next[name] = drag.prevWidth;
                else delete next[name];
                return next;
              });
            }}
            onKeyDown={(e) => {
              if (e.altKey && e.key === 'Backspace') {
                e.preventDefault();
                resetColumnWidth(name);
                return;
              }
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              const seed = sizing !== 'fit' && !hasWidthOverrides ? measureDrawn(e.currentTarget) : null;
              const current = seed?.[name] ?? appliedWidth ?? colWidths[index] ?? 0;
              const width = current + (e.key === 'ArrowRight' ? 1 : -1) * columnResizeStep(e.shiftKey);
              if (seed) setColumnWidths({ ...seed, [name]: clampColumnWidth(width, floors[name]) });
              else setColumnWidth(name, width);
            }}
            onDoubleClick={() => resetColumnWidth(name)}
          />
        )}
      </th>
    );
  };

  const colSpan = ordered.length + shift + (trailing ? 1 : 0);
  return (
    <div className={`table-wrap${compact ? ' grid-compact' : ''}${density === 'compact' ? ' grid-dense' : ''}`} ref={wrap}>
      <table
        ref={tableRef}
        onMouseOver={onMouseOver}
        className={useColgroup ? 'grid-fit' : undefined}
        style={useColgroup ? { width: tableWidth } : undefined}
      >
        {useColgroup && (
          <colgroup>
            {slotted && <col style={{ width: GRID_EXPANDER_WIDTH }} />}
            {ordered.map((name, index) => (
              <col key={name} style={{ width: colWidths[index] }} />
            ))}
            {trailing && <col style={{ width: GRID_TRAIL_WIDTH }} />}
          </colgroup>
        )}
        <thead>
          <tr>
            {slotted && (
              <th className="expander-cell row-host" ref={hosts.headRef}>
                {expandable && !virtual && (
                  <button
                    type="button"
                    className={`expander expand-all${expandingAll ? ' working' : ''}`}
                    title={anyClosed ? say('expandEveryRow') : say('collapseEveryRow')}
                    aria-label={anyClosed ? say('expandEveryRow') : say('collapseEveryRow')}
                    aria-expanded={!anyClosed}
                    onClick={(e) => {
                      e.stopPropagation();
                      void expandAll();
                    }}
                  >
                    {anyClosed ? '▸' : '▾'}
                  </button>
                )}
              </th>
            )}
            {ordered.map((name, index) => header(name, index))}
            {trailing && (
              <th className="row-trail">
                {droppedBadge}
                <span className="visually-hidden">{say('actions')}</span>
              </th>
            )}
          </tr>
        </thead>
        {(() => {
          const toggleGroup = (named: string) =>
            setShutGroups((was) => {
              const next = new Set(was);
              if (!next.delete(named)) next.add(named);
              return next;
            });
          const drawRow = (i: number) => {
            const record = rows[i];
            if (!record) return null;
            const key = rowKeys[i];
            const open = expandable && key !== null && expanded.has(key);
            return (
              <Row
                key={key === null ? `at:${i}` : `key:${key}`}
                index={i}
                rowKey={key}
                slot={slotted}
                hostRef={key === null ? undefined : hosts.ref(key)}
                trail={trailing}
                trailRef={key === null || !trailHosts ? undefined : trailHosts.ref(key)}
                record={record}
                navigable={navigable}
                opensPage={navigable && !onRowClick && !opens}
                onOpen={openOne}
                open={open}
                current={key !== null && key === currentKey}
                changed={changedRows.get(record)}
                table={table}
                colSpan={colSpan}
                columns={cellColumns}
                editCell={editCell}
                adornCell={adornCell}
              />
            );
          };
          const drawHead = (named: string, value: unknown, shut: boolean, reactKey?: string) => (
            <GroupHeadRow
              key={reactKey}
              head={group!.head(value)}
              hostRef={hosts.ref(groupHostKey(named))}
              folded={shut}
              onToggle={() => toggleGroup(named)}
              slot={slotted}
              trail={trailing}
              columns={ordered}
              away={sumsAway}
              table={table}
            />
          );
          const body = (
            <tbody>
              {virtual && (
                <tr className="virtual-spacer" aria-hidden="true">
                  <td
                    colSpan={colSpan}
                    style={{
                      height: `${padTop}px`,
                      padding: 0,
                      border: 'none',
                    }}
                  />
                </tr>
              )}
              {virtual && groupedItems
                ? shown.map((itemIndex) => {
                    const item = groupedItems[itemIndex];
                    if (!item) return null;
                    return item.kind === 'head'
                      ? drawHead(item.named, item.value, item.folded, `head:${item.named}:${item.firstRow}`)
                      : drawRow(item.rowIndex);
                  })
                : shown.map((i, at) => {
                    const record = rows[i];
                    if (!record) return null;
                    const drawn = drawRow(i);
                    if (!group) return drawn;
                    /* A head where a run of one value begins: the first row drawn, or one whose group the row above is not. */
                    const key = rowKeys[i];
                    const value = record[group.column];
                    const named = groupKey(value);
                    const starts = at === 0 || groupKey(rows[shown[at - 1]]?.[group.column]) !== named;
                    const shut = shutGroups.has(named);
                    return (
                      <Fragment key={key === null ? `at:${i}` : `key:${key}`}>
                        {starts && drawHead(named, value, shut)}
                        {shut ? null : drawn}
                      </Fragment>
                    );
                  })}
              {virtual && (
                <tr className="virtual-spacer" aria-hidden="true">
                  <td
                    colSpan={colSpan}
                    style={{
                      height: `${padBottom}px`,
                      padding: 0,
                      border: 'none',
                    }}
                  />
                </tr>
              )}
            </tbody>
          );
          return photoColumns.length ? (
            <AvatarPhotos columns={photoColumns} rows={rows}>
              {body}
            </AvatarPhotos>
          ) : (
            body
          );
        })()}
        {totals && rows.length > 0 && (
          <tfoot>
            <TotalsRow
              columns={ordered}
              totals={totals}
              label={totalsLabel}
              away={sumsAway}
              slot={slotted}
              trail={trailing}
              table={table}
            />
          </tfoot>
        )}
      </table>
      {/* The first decoration: the expander, declared here beside the table
          and portalled into each row's leading cell — the same place and the
          same button it always was, now drawn from outside the row. */}
      {expandable &&
        openable.map((key) => (
          <RowDecoration key={key} rowKey={key} store={hosts}>
            <Expander open={expanded.has(key)} onToggle={() => toggle(key)} />
          </RowDecoration>
        ))}
      {virtual && <p className="note virtual-note">{say('rowsDrawnAsYouScroll', { count: rows.length })}</p>}
      {!rows.length && <p className="note grid-empty">{emptyText}</p>}
    </div>
  );
}

/**
 * A group's head (a list view's `group`): a hairline row, not a box, that says the value, how many rows it holds and,
 * under each `totals` column, its subtotal — the breakdown's figures, so a group a page divides is counted whole. The
 * value is a button that folds the group's rows away and opens them again.
 */
function GroupHeadRow({
  head,
  hostRef,
  folded,
  onToggle,
  slot,
  trail,
  columns,
  away,
  table,
}: {
  head: GroupHead;
  /** The head's leading cell is a host as a row's is, under the group's key (`groupHostKey`): a selection puts its
      "all in this group" box there. */
  hostRef: (element: HTMLElement | null) => (() => void) | undefined;
  folded: boolean;
  onToggle: () => void;
  slot: boolean;
  trail: boolean;
  columns: string[];
  /** The totalled columns folded under the row's name: their subtotals are said beside the count. */
  away: readonly AwaySum[];
  table: TableMeta | undefined;
}) {
  const sums = head.sums ?? {};
  /* The value spans the columns before the first subtotal, so each figure stands under the column it sums. */
  const first = columns.findIndex((name) => Object.hasOwn(sums, name));
  const lead = first < 0 ? columns.length : Math.max(1, first);
  return (
    <tr className={`grid-group-head${folded ? ' is-folded' : ''}`}>
      {slot && <td className="expander-cell row-host" ref={hostRef} />}
      <td colSpan={lead} className="grid-group-cell">
        <button type="button" className="grid-group-toggle" aria-expanded={!folded} onClick={onToggle}>
          <Icon name={folded ? 'caret-right' : 'caret-down'} size={14} className="grid-group-caret" />
          <span className="grid-group-name">{head.label}</span>
          {head.count !== undefined && <span className="grid-group-count">{formatNumber(head.count)}</span>}
          {head.sums && away.length > 0 && (
            <span>
              <SumsAway sums={sums} away={away} table={table} />
            </span>
          )}
        </button>
      </td>
      {columns.slice(lead).map((name) =>
        Object.hasOwn(sums, name) ? (
          <td key={name} className="align-right num grid-group-sum">
            <TotalValue value={sums[name]} display={columnDisplay(table?.id, name) as DisplayRule | null} />
          </td>
        ) : (
          <td key={name} />
        ),
      )}
      {trail && <td />}
    </tr>
  );
}

/**
 * One row, and its detail row when it is open. The leading cell, when the
 * grid draws one, is the row's host: React never gives it children of its
 * own, so what a decoration portals there is left alone by every repaint.
 */
const Row = memo(function Row({
  index,
  rowKey,
  slot,
  hostRef,
  trail = false,
  trailRef,
  record,
  navigable,
  opensPage = false,
  onOpen,
  open,
  current = false,
  changed,
  table,
  colSpan,
  columns,
  editCell,
  adornCell,
}: {
  index: number;
  rowKey: string | null;
  slot: boolean;
  hostRef?: RowHostRef;
  trail?: boolean;
  trailRef?: RowHostRef;
  record: Row;
  navigable: boolean;
  onOpen: (row: Row) => void;
  open: boolean;
  /** The row opens its record (not a caller's own click): a press on it begins reading the record's page (recordCompose.ts). */
  opensPage?: boolean;
  /** The record shown beside the list (a split's detail). */
  current?: boolean;
  /** Another person's change to this row, just announced: which of two tints it wears. */
  changed?: 1 | 2;
  table: TableMeta | undefined;
  colSpan: number;
  columns: CellColumn[];
  editCell?: GridProps['editCell'];
  adornCell?: GridProps['adornCell'];
}) {
  const photoOf = useContext(AvatarPhotoContext);
  /* A click inside a dialog one of its cells opened reaches the row through
     React's tree, not the page's: only a click on the row opens it. */
  const row = (
    <tr
      className={
        `${navigable ? 'clickable' : ''}${open ? ' expanded' : ''}${current ? ' is-current' : ''}${changed ? ` row-changed-${changed}` : ''}`.trim() ||
        undefined
      }
      aria-current={current ? 'true' : undefined}
      data-row={index}
      data-row-key={rowKey ?? undefined}
      data-opens={opensPage && table ? opensRecord(table.id, keyOf(table, record)) : undefined}
      onClick={
        navigable
          ? (e) => {
              if (e.currentTarget.contains(e.target as Node)) onOpen(record);
            }
          : undefined
      }
    >
      {slot && <td className="expander-cell row-host" ref={hostRef} />}
      {columns.map((column) => (
        <Cell
          key={column.name}
          meta={column.meta}
          plan={column.plan}
          value={column.named ? keyName(column.named, record[column.name]) : record[column.name]}
          label={column.label ? record[column.label] : undefined}
          display={column.display}
          pin={column.pin}
          edge={column.edge}
          more={column.more ? foldedOf(column.more, record) : undefined}
          sub={column.subtitle && Object.hasOwn(record, column.subtitle) ? record[column.subtitle] : undefined}
          currency={column.currency ? record[column.currency] : undefined}
          open={(column.display as DisplayRule | null)?.format === 'relative' && dueOpen(table?.id, column.name, record) ? true : undefined}
          lead={leadOf(column, record)}
          name={column.name}
          editCell={editCell}
          adornCell={adornCell}
          record={editCell || adornCell ? record : undefined}
          photo={column.photoOwner ? photoOf(column.name, record[column.photoOwner]) : undefined}
          row={column.display?.component ? record : undefined}
          table={table?.id}
        />
      ))}
      {trail && <td className="row-trail" ref={trailRef} />}
    </tr>
  );
  if (!open || !table) return row;
  return (
    <>
      {row}
      {/* Its grids publish nowhere: a presentation decorating this grid must
          never find a nested row under one of its keys. */}
      <RowHostScope store={null}>
        <RowTrailScope store={null}>
          <DetailRow table={table} row={record} colSpan={colSpan} grid={Grid} />
        </RowTrailScope>
      </RowHostScope>
    </>
  );
});
