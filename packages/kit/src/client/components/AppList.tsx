/**
 * An app's list page: the table through the app's own words.
 *
 * This is the middle of the shape an app is made of — filters → lists →
 * detail pages — and it is deliberately the *real* table view underneath:
 * the vanilla grid with the explorer chrome off, drawn into a host, not a
 * lesser grid. Sorting, the header filter menus, the pager all still work;
 * what changes is the dressing: the app's heading, its filter tabs with live
 * counts, the reader's own views after them, and a filter bar in place of
 * the hidden query bar — a search, a picker per filter and the applied
 * filters said as chips in the same row (ListFilterBar.tsx) — or, where the
 * view says `filterBar: 'rail'`, a rail of facets beside the rows
 * (FilterRail.tsx), a sheet on a phone.
 *
 * The counts and the saved views are Queries: a tab's badge is a minute's
 * cache shared by every list on the connection, and a saved view
 * (myViews.ts) is written through a fresh read of the server's list — never
 * a stale cache — so what is shown is what the server agreed to. Each view is
 * the list's question as text, so opening one is the ordinary list address.
 */
import { filterLabel } from '@mistriwork/engine/shared/listFilters.js';
import { BoardNewForm, BoardTotal } from './boardNew.js';
import { useMessageLanguage } from './useMessageLanguage.js';
import { createPortal } from 'react-dom';
import { listActionsRef, listControlsRef, listHeadRef, useCrumbSlots } from './crumbSlot.js';
import { FavoriteStar } from './FavoriteStar.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, columnLabel, labelPath, pageSize, recordLabel, state as walk, toast } from '../core.js';
import { say } from '../copy/lists/components/AppList.js';
import { choiceEntries, subscribeChoiceEntries } from '../choiceEntries.js';
import { choicesNamed } from '@mistriwork/engine/shared/queryOperands.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { LABEL_SEGMENT } from '@mistriwork/engine/shared/recordLabel.js';

/* The walk's state, with the field core.js's JSDoc does not declare. */
const state = walk as typeof walk & { activeConnection?: string | null };
import { mayRunAny } from '../actionGrants.js';
import { shell } from '../shellMode.js';
import { splitConditions, splitQuery } from '../clauses.js';
import { promptFor } from '../prompt.js';
import { canonicalize, conditionTail, deriveFilterNames, mentionsColumn, ownedTails, squeeze, withCondition } from '../filterbar.js';
import { exportOffered } from '@mistriwork/engine/shared/listPresentations.js';
import { pluralOf, recordNoun } from '@mistriwork/engine/shared/appNoun.js';
import type { ResourceHttpSuccess } from '@mistriwork/engine/shared/resourceHttp.js';
import { columnKind, primaryKey, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { findTable } from '../core.js';
import { sameReads } from '../liveReads.js';
import {
  appListQuery,
  litTabFor,
  tabPinnedColumns,
  residueOf,
  searchColumn,
  shownTabs,
  visibleQuestion,
  wholeQuery,
  expandResourceSearchQuery,
  type ListEntry,
  type ListSpec,
  subtitleColumns,
  editedReferences,
  listReferenceNames,
} from './appListModel.js';
import { boxTail, boxesFor, type Box, type BoxEdit } from './FilterBoxes.js';
import { onDemand } from './onDemand.js';
import { useGridGroups } from './useGridGroups.js';
import { ListSubtitles } from './listSubtitles.js';
import { LayoutSwitch, useListLayout } from './LayoutSwitch.js';
import { ListColumns, useListColumns } from './ListColumns.js';
import { personFacing } from '../audience.js';

const DefinedBoxes = onDemand(() => import('./DefinedFields.js'), 'DefinedBoxes', { quiet: true });
const NestedFilterBuilder = onDemand(() => import('./NestedFilterBuilder.js'), 'NestedFilterBuilder', { quiet: true });

/* A list's single `per` value (`category_id = 3`), which picks the fields a row-defined column's boxes are. */
function oneValue(tail: string): string | undefined {
  const match = /^=\s*(?:"([^"]*)"|'([^']*)'|(\S+))$/.exec(tail.trim());
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}
import { useConditionWords } from './useConditionWords.js';
import { message } from '../messages.js';
import { FilterTabs, TabCount, type Counted } from './FilterTabs.js';
import { DropGroup, DropItem, DropMenu } from '@mistriwork/ui/DropMenu.js';
import { FilterRail, FilterSheet, type FacetUnit } from './FilterRail.js';
import { clearFacets, facetActive } from './filterRailModel.js';
import { FilterPicker, ListFilterBar } from './ListFilterBar.js';
import { AppColumnMenuContext, returnFocusTo, type AppColumnMenuHost } from './AppColumnMenu.js';
import { resourceOf } from './appRooms.js';
import { renamedView, useSavedViews, withView, withoutView, writeSavedViews, type SavedView } from './myViews.js';
import { PHONE_QUERY, RAIL_QUERY, useMediaQuery } from './useMediaQuery.js';
import { TableRoom } from './TableRoom.js';
import { RowOpensContext } from './rowOpens.js';
import { RowTitleContext } from './rowTitle.js';
import { ListEmpty } from './ListEmpty.js';
import { useListNavigation } from './listNavigation.js';
import { Empty } from './Notes.js';
import { Button } from '@mistriwork/ui/Button.js';
import { SortMenu } from './SortMenu.js';
import { QuickAdd } from './QuickAddOnDemand.js';
import { defaultCurrency, formatLocale, formatNumber } from '../locale.js';

interface AppListProps {
  entry: ListEntry;
  spec: ListSpec;
  /** Where a new question goes: the walk, or an embedding page's own redraw. */
  navigate: (query: string) => void;
  /** Embedded in a page's chooser, the grid's own navigation is off. */
  embedded?: boolean;
  /** The app's New button, when the page offers one. */
  newButton?: ReactNode;
  /** In a dashboard's section that opted in (`interactive`): the list works — its search, its filters,
      its selection and the bulk actions its room offers — under the section's own heading, with no
      heading, saved views, quick add or rail of its own. */
  inDashboard?: boolean;
  /** Rows the list matched, once known, for a heading drawn outside the list (a dashboard section's count). */
  onTotal?: (total: number | undefined) => void;
  /** The list's summary strip, drawn between its heading and its tabs (Rooms.tsx, through the shell's slot). */
  summary?: ReactNode;
}

/* What the next paint should hand focus back to. The redraw replaces the
   control the person just used and focus fell to <body> — twenty Tab stops
   from where they were — so the box or tab that spoke is remembered, and
   the next list puts focus back on its twin. */
let refocus: { column?: string; value?: string; tab?: string } | null = null;

/** The questions a list's tab strip asks the counts of: every tab but the one the grid's own total answers, and each of
 * the reader's saved views; none where the strip has nothing but the one tab. Said once, for the list that draws the
 * badges and for the press that begins them (listRowsPress.ts). */
export function badgeQuestions(spec: ListSpec, table: string, gridTab: number, yours: readonly SavedView[]): string[] {
  if (spec.tabCounts !== true) return [];
  const tabs = shownTabs(spec);
  return tabs.length > 1 || yours.length > 0
    ? [...tabs.flatMap((_, i) => (i === gridTab ? [] : [appListQuery(spec, i)])), ...yours.map((f) => squeeze(`${table} ${f.query}`))]
    : [];
}

/** The badges' read as the query that asks it: its key and its ask, for the list that draws them and for a press on the
 * menu entry that opens it (listRowsPress.ts), which begins the same batch while the button is still down. */
export function tabCountsRead(items: string[]) {
  return {
    queryKey: ['count', state.activeConnection ?? '', 'tabs', items] as unknown[],
    queryFn: async (): Promise<Map<string, Counted | null>> => {
      const said = (data: { total?: unknown; cappedTotal?: unknown; errors?: unknown[] } | undefined): Counted | null =>
        data && !data.errors?.length && typeof data.total === 'number' ? { total: data.total, capped: data.cappedTotal === true } : null;
      try {
        const data = (await api('/api/counts', { items })) as {
          results?: Array<{
            total?: number;
            cappedTotal?: boolean;
            errors?: unknown[];
          }>;
        };
        if (!Array.isArray(data.results) || data.results.length !== items.length) throw new Error(say('theCountsCameBack'));
        return sameReads(new Map(items.map((q, i) => [q, said(data.results![i])])), data);
      } catch {
        return new Map(
          await Promise.all(
            items.map(async (q): Promise<[string, Counted | null]> => {
              try {
                return [
                  q,
                  said(
                    (await api('/api/run', { q, limit: 1 })) as {
                      total?: number;
                      cappedTotal?: boolean;
                      errors?: unknown[];
                    },
                  ),
                ];
              } catch {
                return [q, null];
              }
            }),
          ),
        );
      }
    },
  };
}

/**
 * Every tab's badge, asked in one request (`/api/counts`) and counted in one
 * statement where the server can: a list with six tabs was six requests, each
 * running the whole list's read — joins, sort, a page of rows — to use its
 * count. Each is bounded as a list's total is ("10,000+"). A minute's cache,
 * shared by every list on the connection that shows the same tabs. A server
 * that refuses the batch is asked tab by tab, as before.
 */
function useTabCounts(questions: string[]): Map<string, Counted | null> | undefined {
  const items = [...new Set(questions)].sort();
  const client = useQueryClient();
  return useQuery<Map<string, Counted | null>>({
    ...tabCountsRead(items),
    /* While a new batch is on the way each badge says what it last said — a batch's answer, or the grid's total
       when its tab was on screen (gridCount) — so swapping tabs never empties the badges and shifts the row. */
    placeholderData: () => knownCounts(client),
    enabled: items.length > 0,
    staleTime: 60_000,
  }).data;
}

/* The last placeholder handed out, handed out again while it says the same. Query asks for a placeholder on
   every render of a batch not yet answered — and of one never asked, a list with no tabs — and a fresh Map each
   time is a new result: the list rendered again, which asked again, every frame for as long as it stood. Each
   render woke the navigation hold, which then held every list to its 1.5 s cap (navigationHold.ts). */
let lastKnown: Map<string, Counted | null> | undefined;
const sameCount = (a: Counted | null | undefined, b: Counted | null | undefined) =>
  a === b || (a != null && b != null && a.total === b.total && a.capped === b.capped);

/** Every count this connection's badges have been told, newest last: the placeholder for a batch on the way. */
function knownCounts(client: ReturnType<typeof useQueryClient>): Map<string, Counted | null> | undefined {
  const known = new Map<string, Counted | null>();
  for (const [, data] of client.getQueriesData<Map<string, Counted | null>>({ queryKey: ['count', state.activeConnection ?? ''] }))
    if (data instanceof Map) for (const [question, counted] of data) known.set(question, counted);
  if (!known.size) return undefined;
  const last = lastKnown;
  if (
    last &&
    last.size === known.size &&
    [...known].every(([question, counted]) => last.has(question) && sameCount(last.get(question), counted))
  )
    return last;
  lastKnown = known;
  return known;
}

/* The switch's width where a list has drawn one, by the list's table: a list is made again on a change of tab, and
   the room it held would be forgotten with it. */
const switchRoom = new Map<string, number>();

/**
 * Where a phone's Records/Table switch is drawn, at the end of the tabs' line. The list draws the switch once it has
 * rows (TableView), so on every change of tab it left the line while the rows came and took its place again after:
 * the strip beside it was a switch wider for those frames, and a tab came out from under More and went back. Once
 * the switch has stood here its room is held (`data-held`, and its width) for as long as the page lives.
 */
function PresentationHost({ list }: { list: string }) {
  const host = useRef<HTMLSpanElement | null>(null);
  const [room, setRoom] = useState(() => switchRoom.get(list));
  useEffect(() => {
    const node = host.current;
    if (!node) return;
    const hold = () => {
      const drawn = node.firstElementChild as HTMLElement | null;
      // Layout pixels in, layout pixels out: nothing of the screen's is read.
      const width = drawn?.offsetWidth;
      if (!width) return;
      switchRoom.set(list, width);
      setRoom(width);
    };
    hold();
    const seen = new MutationObserver(hold);
    seen.observe(node, { childList: true });
    return () => seen.disconnect();
  }, [list]);
  // One function for the element's life: the slot is told of the element when it comes and when it goes, not on every draw.
  const place = useCallback((node: HTMLSpanElement | null) => {
    host.current = node;
    listControlsRef(node);
  }, []);
  return (
    <span className="applist-presentation" ref={place} data-held={room ? '' : undefined} style={room ? { minWidth: room } : undefined} />
  );
}

export function AppList({ entry, spec, navigate, embedded = false, newButton, inDashboard = false, onTotal, summary }: AppListProps) {
  useMessageLanguage();
  /* A refusal standing in place of the rows titles the room (TableRoom.tsx): the label made from an address that
     names nothing the reader may see is not a name. */
  const [refusedAs, setRefusedAs] = useState<string | null>(null);
  const caption = refusedAs ?? spec.label;
  /* A list whose machine has a handful of open states may be read as a board too (listInference.ts): the reader's
     choice, kept in their browser per view, as a board's folds are. */
  const boardable = Boolean(spec.asBoard && !spec.presentation && !embedded && !inDashboard);
  const [layout, setLayout] = useListLayout(spec.id, boardable);
  const presented = boardable && layout === 'board' ? spec.asBoard : spec.presentation;
  const client = useQueryClient();
  const table = findTable(entry.table) as TableMeta | undefined;
  const tabs = shownTabs(spec);
  const refinement = visibleQuestion(spec, entry.query);
  // The name column's box, where one can be drawn (appListModel.ts).
  const naming = searchColumn(table);
  const declared = [...new Set([...(naming ? [naming] : []), ...(spec.filters ?? (table ? deriveFilterNames(table) : []))])];
  /* A row-defined column among the filters is its fields' boxes, once its definitions are read (DefinedFields.tsx). */
  const bound = table ? resourceOf(shell().app(), table.id)?.defined : undefined;
  const boundNames = bound ? declared.filter((name) => Object.hasOwn(bound, name)) : [];
  const [definedBoxes, setDefinedBoxes] = useState<Record<string, Box[]>>({});
  const onDefinedBoxes = useCallback((column: string, next: Box[]) => setDefinedBoxes((previous) => ({ ...previous, [column]: next })), []);
  const names = declared.flatMap((name) => (boundNames.includes(name) ? (definedBoxes[name] ?? []).map((box) => box.column) : [name]));
  /* The resource's caption, through the label source every surface reads (appLabels.ts). A name the catalog
     computes from a template (`$label`, the search box's column for such a table) is the record's name. */
  const captionOf = (name: string) => {
    const labeled = columnLabel(spec.table, name);
    if (name === LABEL_SEGMENT) return labeled && labeled !== LABEL_SEGMENT && labeled !== 'Name' ? labeled : say('common.name');
    return labeled ?? humanName(name);
  };
  const near = [...declared, ...(table?.columns.map((column) => column.name) ?? [])];
  const labelOf = (name: string) => filterLabel(name, captionOf, near);
  const form = useRef<HTMLFormElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const crumbs = useCrumbSlots();
  const openLink = useListNavigation();
  const ownList = !embedded && !inDashboard;
  /* The page's own list names itself in the crumb bar where one is drawn over it; where none is (a room reached
     from the menu, `shell.breadcrumbs`), in its own heading row, whose end holds the same verbs. Either way its
     New and Export stand together at the end of the row with its title, and its range is said in the pager. */
  const inBar = ownList && Boolean(crumbs.note && crumbs.tools);
  const inCrumbs = inBar || (ownList && Boolean(crumbs.head));
  const [gridResult, setGridResult] = useState<{
    query: string;
    connection: string | null | undefined;
    total: number | null;
    capped: boolean;
  }>();
  const connection = state.activeConnection;
  const gridCurrent = gridResult?.query === entry.query && gridResult.connection === connection ? gridResult : undefined;
  /* A board reads no total; it says its lanes' sum here once they are counted (boardNew.ts). */
  const [boardTotal, setBoardTotal] = useState<number | null>(null);
  const gridTotal = gridCurrent?.total;
  const titleTotal = presented?.kind === 'board' ? (boardTotal ?? undefined) : gridTotal;
  const gridCapped = gridCurrent?.capped === true;
  const [advancedOpen, setAdvanced] = useState(false);
  const rail = useRef<HTMLElement>(null);
  const phone = useMediaQuery(PHONE_QUERY);
  /* The rail needs more room than a phone query describes: see RAIL_QUERY. */
  const railNarrow = useMediaQuery(RAIL_QUERY);
  /* An embedded list is a page's chooser, too narrow for a rail: it keeps the bar. */
  const railed = spec.filterBar === 'rail' && !embedded && !inDashboard;
  const [sheet, setSheet] = useState(false);

  /* What the person set by hand, box by box, since this question was
     drawn. Only a touched box speaks on submit — in the bar, that is the
     search box; every picker applies itself. */
  const boxes = useMemo(
    () =>
      table
        ? declared
            .flatMap((name) => (boundNames.includes(name) ? (definedBoxes[name] ?? []) : boxesFor(table, [name], labelOf)))
            .map((box) => (box.kind === 'text' && spec.suggest?.[box.column] ? { ...box, suggest: spec.suggest[box.column] } : box))
        : [],
    [table, names.join(','), spec, definedBoxes], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [edits, setEdits] = useState<Record<string, BoxEdit>>({});
  /* A new question keeps the room (Rooms.tsx), so what was typed toward the last one is let go here, as a room
     started over let it go: a chip's × must not leave its words standing in the box. */
  const [editsAsked, setEditsAsked] = useState(entry.query);
  if (editsAsked !== entry.query) {
    setEditsAsked(entry.query);
    setEdits({});
  }
  const editsNow = useRef(edits);
  editsNow.current = edits;
  const touched = (column: string) => column in editsNow.current;
  const tailOf = (box: (typeof boxes)[number]) =>
    boxTail(box, editsNow.current[box.column], conditionTail(refinement, box.column) as string);
  const litTab = litTabFor(tabs, refinement, names);
  /* The name column's box is the bar's search; every other box is a picker. */
  const searchBox = boxes.find((box) => box.column === naming && box.kind === 'text');

  /* The saved views of this list, by the view's key: two views over one
     table are two lists with their own working sets. The server says whose
     they are — the App's shared list, or the signed-in account's own — or
     that this reader cannot save (a row policy, a tenant, signed out). */
  const viewKey = spec.id ?? `table:${entry.table}`;
  const saved = useSavedViews(viewKey);
  // A dashboard's list keeps the dashboard's question: views are the list room's to save, where the list keeps any.
  const keepsViews = !inDashboard && spec.savedViews !== false;
  const yours = keepsViews ? saved.views : [];
  const store = saved.store;
  const savable = keepsViews && (store === 'shared' || store === 'account');
  const yourLit = yours.findIndex((f) => canonicalize(f.query) === canonicalize(refinement));
  const writeViews = useMutation({
    mutationFn: (change: (views: SavedView[]) => SavedView[]) => writeSavedViews(client, viewKey, change),
    onError: (err: Error) => toast(err.message, 'error'),
  });

  /* Every control funnels here: one composition, one navigation. A control
     that knows where the focus belongs next — a picker in a popover, a chip's
     way out — says which column's control takes it. */
  const apply = (typed: string, focus?: string) => {
    const active = document.activeElement as HTMLElement | null;
    const boxHome = active?.closest?.('[data-column]') as HTMLElement | null;
    refocus = focus
      ? { column: focus }
      : boxHome
        ? { column: boxHome.dataset.column, value: active?.dataset?.value }
        : active?.getAttribute?.('role') === 'tab'
          ? { tab: active.textContent ?? '' }
          : null;
    state.page = 0;
    navigate(wholeQuery(spec, typed));
  };

  const currentText = () => filter.current?.value ?? refinement;

  /* Everything applied, as chips — each condition with its own way out, and
     the leftover clauses (a sort, a hand-written group) as one chip
     when no tab explains them. The bar says them in its own row
     (ListFilterBar.tsx); a list without one says them here. */
  const residue = litTab === -1 ? residueOf(refinement, names) : '';
  /* Said in the App's words — the column's label, the rule's word for a
     value — never the language the controls wrote (conditionWords.ts). */
  const { speaker, andWords, sayCondition, sayFilter, sayQuestion, sayTails } = useConditionWords(table, [
    refinement,
    ...yours.map((view) => view.query),
  ]);
  const residueChip = residue
    ? {
        text: andWords(sayQuestion(speaker, residue)),
        remove: () => {
          let text = '';
          for (const box of boxes) text = withCondition(text, box.column, tailOf(box));
          apply(text);
        },
      }
    : undefined;
  const chips: Array<{ text: string; remove: () => void }> = [];
  for (const box of boxes) {
    const tails = ownedTails(refinement, box.column);
    if (!tails.length) continue;
    // The lit tab already says its own conditions; a chip would repeat it.
    if (litTab >= 0 && mentionsColumn(tabs[litTab].query ?? '', box.column)) continue;
    chips.push({
      text: sayTails(speaker, box.column, tails),
      remove: () => apply(withCondition(currentText(), box.column, '')),
    });
  }
  if (residueChip) chips.push(residueChip);

  /* A choice that narrows this list (`chosen.site` in its query) is said beside what the reader applied, so a link
     shared with someone who has picked another site reads as different. It has no x: the way out is another pick,
     which the chip opens. Drawn from the App's declaration, so the row does not wait on the chooser mounting. */
  const choosers = useSyncExternalStore(subscribeChoiceEntries, choiceEntries, () => []);
  const declaredChoices = shell().app()?.choose;
  const chosenChips = declaredChoices
    ? choicesNamed(entry.query, appListQuery(spec, 0), ...tabs.map((_, i) => appListQuery(spec, i)))
        .filter((name) => declaredChoices[name])
        .map((name) => {
          const chooser = choosers.find((c) => c.choice === name);
          const thing = humanName(name);
          const value = chooser?.picked ?? (chooser ? say('chosenNone') : '');
          const text = say('chosen', { thing, value });
          return (
            <span key={`chosen-${name}`} className="applist-chip applist-chip-chosen" data-choice={name} title={text}>
              <button
                type="button"
                className="applist-chip-text applist-chip-open"
                aria-haspopup="dialog"
                aria-label={`${text}. ${say('chosenChange', { thing: thing.toLowerCase() })}`}
                disabled={!chooser}
                onClick={chooser?.open}
              >
                <span className="applist-chip-label">{`${thing}: `}</span>
                <span className="applist-chip-value">{value}</span>
              </button>
            </span>
          );
        })
    : [];

  const chipList = [
    ...chosenChips,
    ...chips.map((c) => (
      <span key={c.text} className="applist-chip" title={c.text}>
        <span className="applist-chip-text">{c.text}</span>
        <button type="button" className="applist-chip-x" aria-label={say('common.remove2', { text: c.text })} onClick={c.remove}>
          ×
        </button>
      </span>
    )),
  ];

  const isDefault = canonicalize(entry.query) === canonicalize(appListQuery(spec, 0));
  const exactTab = litTab >= 0 && canonicalize(refinement) === canonicalize(tabs[litTab].query ?? '');
  const offerSave = savable && !(isDefault || exactTab || yourLit >= 0 || !refinement);
  /* A board reads no total (TableRoom.tsx): its tab's badge is counted with the others. */
  const gridTab = presented?.kind === 'board' ? -1 : tabs.findIndex((_, i) => squeeze(appListQuery(spec, i)) === squeeze(entry.query));
  const showTabCounts = spec.tabCounts === true;
  /* The badges not already on screen: the grid's own total answers the tab
     it shows, so that one is never asked twice (and a list whose grid is
     still loading does not ask again once it lands). Off by default unless `tabCounts: true`. */
  const tabCounts = useTabCounts(badgeQuestions(spec, entry.table, gridTab, yours));

  /* The grid's own total is a count its tab's badge said: kept with the batches, for the placeholder. */
  useEffect(() => {
    if (!showTabCounts || typeof gridTotal !== 'number' || gridTab < 0) return;
    const question = appListQuery(spec, gridTab);
    client.setQueryData(['count', connection ?? '', 'grid', question], new Map([[question, { total: gridTotal, capped: gridCapped }]]));
  }, [showTabCounts, gridTotal, gridCapped, gridTab, connection]); // eslint-disable-line react-hooks/exhaustive-deps

  /* A tab's count: the grid's own total for the tab it shows, else the counts read for the strip. While the grid of
     the tab just chosen is on its way, its badge says what it last said, as every other badge does while its batch
     is: the strip's batch leaves that tab out, and once it was answered the badge stood empty until the rows came.
     An emptied badge is a narrower tab, and a strip at the edge of its fold took its last tab out of More for those
     few frames and put it back, on every visit to the list and every switch to a tab (a service-desk App's Inbox
     flickered at a desk); where nothing folds, the search box beside the strip jumped instead. */
  const countOf = (i: number) => {
    if (!showTabCounts) return undefined;
    const question = appListQuery(spec, i);
    if (i !== gridTab) return tabCounts?.get(question) ?? null;
    if (typeof gridTotal === 'number') return { total: gridTotal, capped: gridCapped };
    if (gridCurrent) return null;
    return (tabCounts?.has(question) ? tabCounts.get(question) : knownCounts(client)?.get(question)) ?? null;
  };
  const pickTab = (i: number) => {
    if (i === litTab) return;
    state.page = 0;
    /* Swapping tabs swaps the tab's clause and keeps the boxes: the reader
       who narrowed to one customer and flips from Open to Done is asking
       about the same customer. Only what the person set by hand travels;
       and the tab wins over a box for its own columns. */
    let text = tabs[i].query ?? '';
    for (const box of boxes) {
      if (!touched(box.column)) continue;
      if (mentionsColumn(text, box.column)) continue;
      text = withCondition(text, box.column, tailOf(box));
    }
    apply(text);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    /* Touched boxes fold into the text on the way out; untouched ones stay
       silent — the text already says what they would. */
    let text = currentText();
    for (const box of boxes) {
      if (touched(box.column)) text = withCondition(text, box.column, tailOf(box));
    }
    apply(text);
  };

  /* A view is the question on screen — tab, filters and sort — as text. */
  /* A view's name starts as what it asks, in the reader's words: "Status is Open and Owner is me". */
  const viewWords = (query: string) => {
    const conditions = sayFilter(speaker, splitQuery(`rows ${query}`).filter);
    return andWords(conditions.length ? conditions : sayQuestion(speaker, query));
  };
  const save = async () => {
    const name = await promptFor({
      title: say('saveThisView'),
      label: say('common.name'),
      value: viewWords(refinement),
      placeholder: say('mineDueThisWeek'),
    });
    if (!name || !String(name).trim()) return;
    writeViews.mutate((views) => withView(views, String(name), refinement));
  };
  const rename = async (view: SavedView) => {
    const name = await promptFor({
      title: say('renameThisView'),
      label: say('common.name'),
      value: view.name,
      hint: viewWords(view.query),
      confirmLabel: say('common.rename'),
    });
    if (!name || !String(name).trim()) return;
    writeViews.mutate((views) => renamedView(views, view.name, String(name)));
  };

  /* The paint that answered the control this person was using: put focus back
     on the twin of the control they used — in a rail, the very value. */
  useEffect(() => {
    if (!refocus) return;
    const root = form.current?.parentElement;
    if (refocus.column) {
      const at = `[data-column="${CSS.escape(refocus.column)}"]`;
      const exact = refocus.value ? `${at} input[data-value="${CSS.escape(refocus.value)}"]` : '';
      for (const home of [rail.current, root]) {
        const twin = (exact && home?.querySelector(exact)) || home?.querySelector(`${at} input, ${at} button`);
        if (twin) {
          (twin as HTMLElement).focus();
          break;
        }
      }
    } else if (refocus.tab && root) {
      for (const t of root.querySelectorAll('[role="tab"]')) {
        if ((t.textContent ?? '') === refocus.tab) {
          (t as HTMLElement).focus();
          break;
        }
      }
    }
    refocus = null;
  }, [entry.query]);

  /* The grid: rows only — an entry can carry a workbench tab (diagram,
     definition) across the mode flip, and the diagram under the app's
     filter boxes was a surface those controls cannot filter. The keys the
     app did not choose to show ride along hidden. */
  const chosen = new Set(spec.show ?? []);
  /* A reference is drawn by its record's name, read beside it (appListModel's referenceNames). */
  const referenceLabels = useMemo(() => listReferenceNames(spec), [spec]);
  const named = Object.values(referenceLabels).filter((name) => !chosen.has(name));
  const hide =
    chosen.size && table
      ? [
          ...new Set([
            ...primaryKey(table),
            ...(recordLabel(table) && labelPath(table) ? [labelPath(table)!] : []),
            ...(spec.order ? [spec.order] : []),
            ...subtitleColumns(entry.table, [...chosen]),
            ...[...chosen].flatMap((name) => (spec.subtitles && Object.hasOwn(spec.subtitles, name) ? [spec.subtitles[name]!] : [])),
            ...editedReferences(spec),
            ...(spec.opens ? [spec.opens] : []),
            ...(spec.group ? [spec.group] : []),
            ...named,
          ]),
        ].filter((name) => !chosen.has(name))
      : named;
  /* The columns the reader left out (ListColumns.tsx): offered where the view names its columns and draws them as a
     table on its own page. A choice of how to read the list, so the rows are asked for as they were. */
  const choosable = !embedded && !inDashboard && !presented && table && (spec.show?.length ?? 0) > 2 ? spec.show! : [];
  const [leftOut, setLeftOut] = useListColumns(spec.id, choosable);
  /* A join table's list opens what each row is about, by its name where the list shows it. */
  const rowOpens = useMemo(
    () =>
      spec.opens
        ? {
            column: spec.opens,
            label:
              referenceLabels[spec.opens] ??
              spec.show?.find((name) => name.startsWith(`${spec.opens}.`) && !name.slice(spec.opens!.length + 1).includes('.')),
          }
        : null,
    [spec.opens, spec.show, referenceLabels],
  );
  const resourceSearchFields = table
    ? (resourceOf(shell().app(), table.id) as { search?: { fields?: readonly string[] } } | undefined)?.search?.fields
    : undefined;
  const effectiveQuery = useMemo(
    () => expandResourceSearchQuery(entry.query, naming, resourceSearchFields),
    [entry.query, naming, resourceSearchFields],
  );
  const gridEntry = useMemo(() => ({ kind: 'table' as const, table: entry.table, query: effectiveQuery }), [entry.table, effectiveQuery]);
  /* Totals are over everything the conditions match, not the page: one
     measure per column, asked in the list's own query family so a write
     that refreshes the rows refreshes the sums too. */
  // The conditions alone: a sort, a column list or a limit is the page's, not the sum's.
  const totalText = (column: string) => [entry.table, splitQuery(effectiveQuery).filter, `sum ${column}`].filter(Boolean).join(' ');
  const totalAnswers = useQueries({
    queries: (spec.presentation ? [] : (spec.totals ?? [])).map((column) => ({
      queryKey: ['run', connection ?? '', 'total', totalText(column)],
      queryFn: async () => {
        const data = (await api('/api/breakdown', {
          text: totalText(column),
          limit: 1,
        })) as { rows?: Array<Record<string, unknown>> };
        const row = data.rows?.[0];
        return row ? row[Object.keys(row)[0]] : null;
      },
    })),
  });
  const totals =
    spec.totals?.length && !spec.presentation
      ? Object.fromEntries(spec.totals.map((column, i) => [column, totalAnswers[i]?.data]))
      : undefined;
  /* A grouped grid's heads: one breakdown over what the conditions match, never a read per group (useGridGroups.ts). */
  const gridGroup = useGridGroups({
    column: presented ? undefined : spec.group,
    table,
    query: entry.query,
    totals: spec.totals,
    connection,
  });
  const onGrid = (result: ResourceHttpSuccess<'/api/run'>) => {
    setGridResult({
      query: entry.query,
      connection,
      total: typeof result.total === 'number' ? result.total : null,
      capped: 'cappedTotal' in result && result.cappedTotal === true,
    });
    onTotal?.(typeof result.total === 'number' ? result.total : undefined);
    /* "Fix the query above" must not point at a control the redraw hid. */
    if (result.errors?.length) setAdvanced(true);
  };

  // A failed query can still expose its recovery editor; ordinary browsing is opt-in.
  const showAdvanced = advancedOpen || (spec.advancedFilters === true && !boxes.length);
  const tabQuery = litTab >= 0 ? (tabs[litTab].query ?? '') : '';
  /* A range's figures in the App's own dress: the resource's currency before them (the App's
     `ui.currency` when the rule names none, as every other money figure), its unit after. */
  const display =
    (
      resourceOf(shell().app(), entry.table) as
        | {
            display?: Record<string, { format?: string; currency?: string; unit?: string }>;
          }
        | undefined
    )?.display ?? {};
  const unitOf = (column: string): FacetUnit | undefined => {
    const rule = display[column];
    if (rule?.format === 'money')
      return {
        currency: rule.currency ?? defaultCurrency(),
        ...(rule.unit ? { unit: rule.unit } : {}),
      };
    return rule?.unit ? { unit: rule.unit } : undefined;
  };
  /* The view's own `query` is its standing condition: hidden from the reader's question, but every facet count stands on it. */
  const railProps = table ? { table, boxes, refinement, tabQuery, standing: spec.query ?? '', unitOf } : undefined;
  /* Beside the rows, the chips head the results — where the eye is on the
     rows, with the Sort and one Clear all — not under the heading, a column
     away from the facets that set them. The phone's sheet keeps them above. */
  const beside = railed && !railNarrow && Boolean(railProps);
  /* The rail stays beside the rows as they scroll while it fits the room; taller, it scrolls with them (`data-long`,
     FilterRail.css), so the room is the one box that scrolls. A rail held to the window's height and scrolling on its
     own was a second scroller in every room it was taller than: 900px under a 50px bar, so the room scrolled for it
     too (grade's double-scroll on Compass's tasks). */
  useLayoutEffect(() => {
    const box = rail.current;
    const room = box?.closest<HTMLElement>('.content');
    if (!box || !room) return;
    /* Its own top (Lumen stands it 12px down) is room it does not have. */
    const fit = () => box.toggleAttribute('data-long', box.offsetHeight + (parseFloat(getComputedStyle(box).top) || 0) > room.clientHeight);
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(fit);
    watch.observe(box);
    watch.observe(room);
    return () => watch.disconnect();
  }, [beside]);
  /* The bar says what is applied in its own row, where it was set. */
  const chipsInBar = spec.filterBar !== 'none' && !railed && Boolean(table);
  const narrowed = boxes.filter((box) => facetActive(refinement, box.column, tabQuery)).length;
  /* What the grid's column menus write through (AppColumnMenu.tsx): read when
     a menu is used, so the grid is not redrawn each time it changes. */
  const menuHost = useRef<AppColumnMenuHost | null>(null);
  menuHost.current = table
    ? {
        table,
        query: entry.query,
        refinement,
        tabQuery,
        standing: spec.query ?? '',
        listKey: viewKey,
        unitOf,
        Picker: FilterPicker,
        boxFor: (column) =>
          boxes.find((box) => box.column === column && box.meta) ?? boxesFor(table, [column], labelOf).find((box) => box.meta),
        apply: (text, column) => {
          refocus = null;
          returnFocusTo(column);
          state.page = 0;
          navigate(wholeQuery(spec, text));
        },
        navigate: (query, column) => {
          refocus = null;
          returnFocusTo(column);
          state.page = 0;
          navigate(query);
        },
        /* Beside the rows the rail already shows the column's control: the menu goes there rather than drawing a second one. */
        railFacet: (column) =>
          beside ? (rail.current?.querySelector<HTMLElement>(`.facet[data-column="${CSS.escape(column)}"]`) ?? null) : null,
      }
    : null;
  const matched =
    typeof gridTotal === 'number'
      ? say('match', {
          gridTotal: new Intl.NumberFormat(formatLocale()).format(gridTotal),
        })
      : undefined;

  /* Narrowed past the tab — a search, a filter — to nothing: said as that,
     with the way back beside it. "No rows match." alone left the reader to
     find each chip's × (or the rail's Clear all) to see the list again.
     Clear keeps the tab and the order and drops the rest. */
  const refinedFilter = splitQuery(`rows ${refinement}`) as {
    filter: string;
    sort?: string;
  };
  /* The tab the conditions stand under, read without the order: a sort from
     the Sort menu lights no tab, and Clear must not drop the tab with it. */
  /* Each tab read without its order too: a tab carries its sort (`on_notice sort available_on`), and held against a
     filter with the order taken out it lit no tab, so a tab with no rows was said as a search that matched nothing,
     its own condition named as what narrowed it, with a Clear that left the tab. */
  const tabFilters = tabs.map((tab) => ({ ...tab, query: splitQuery(`rows ${tab.query ?? ''}`).filter }));
  const filterTab = litTabFor(tabFilters, refinedFilter.filter, names);
  const filterTabQuery = filterTab >= 0 ? (tabFilters[filterTab].query ?? '') : '';
  const narrowedPast =
    Boolean(refinedFilter.filter.trim()) &&
    canonicalize(refinedFilter.filter) !== canonicalize(splitQuery(`rows ${filterTabQuery}`).filter);
  const clearTo = [filterTabQuery, refinedFilter.sort].filter(Boolean).join(' ');
  const applyNow = useRef(apply);
  applyNow.current = apply;
  /* Kept while its words and target are unchanged, so the rows below (kept by
     `grid`) are not redrawn for a keystroke. */
  /* What narrowed it, said as the chips say it: the conditions past the tab's own. */
  const tabConditions = new Set(splitConditions(splitQuery(`rows ${filterTabQuery}`).filter).map((c: string) => canonicalize(c)));
  const pastTab = splitConditions(refinedFilter.filter).filter((c: string) => !tabConditions.has(canonicalize(c)));
  /* Said by the records' own noun where the resource names one ("No homes match"), not the list's caption, which may
     name a ledger ("No rent roll match"). */
  const listNoun = table ? resourceOf(shell().app(), entry.table)?.noun : undefined;
  const things = listNoun?.many ?? caption.toLowerCase();
  const narrowedBy = pastTab.length ? andWords(pastTab.map((c: string) => sayCondition(speaker, c))) : '';
  const noMatchText = narrowedBy
    ? message('filter.noMatches', { things, conditions: narrowedBy })
    : message('filter.noMatchesPlain', { things });
  const noMatches = useMemo(
    () => (
      <Empty
        className="list-empty list-no-matches"
        text={<span className="empty-note-title">{say('noMatches')}</span>}
        detail={noMatchText}
        action={
          <Button size="sm" onClick={() => applyNow.current(clearTo)}>
            {say('common.clear')}
          </Button>
        }
      />
    ),
    [noMatchText, clearTo],
  );

  /* The page's own list names itself in the crumb bar — title, count, star —
     with New at the bar's end, instead of a heading band of its own. An
     embedded list, or a list with no bar over it, keeps the heading row. */
  /* The rows, kept as one element for as long as what they are drawn from is
     unchanged. The search box is this room's state, so each character typed
     redrew the room and, with it, the whole grid under the box; now a
     keystroke redraws the box and the chips, and the rows are left alone. */
  /* A column the lit tab pins to one value repeats it on every row; the tab says it once. A view with two columns or
     fewer keeps what it has, so the tab never empties the grid. */
  const pinned = litTab >= 0 && (spec.show?.length ?? 0) > 2 ? tabPinnedColumns(spec, tabs[litTab].query ?? '', spec.show!) : [];
  const hideKey = [...hide, ...leftOut, ...pinned].join('\n');
  const keptHide = useMemo(() => [...hide, ...leftOut, ...pinned], [hideKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const totalsKey = totals ? JSON.stringify(totals) : '';
  const keptTotals = useMemo(() => totals, [totalsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const onGridNow = useRef(onGrid);
  onGridNow.current = onGrid;
  const keptOnGrid = useCallback((result: ResourceHttpSuccess<'/api/run'>) => onGridNow.current(result), []);
  const unrefined = !splitQuery(`rows ${refinement}`).filter.trim();
  /* The words an empty tab says when nothing narrows it past its own condition: the tab's own, else on the first
     tab (where the list opens) the list's, so a list whose first tab is "Open" no longer said its authored empty
     only after the reader took the tab away. Other tabs fall back to "No {things} in {tab}". */
  const tabOwnEmpty = filterTab >= 0 ? tabs[filterTab].empty : undefined;
  const authoredEmpty = embedded || narrowedPast ? undefined : (tabOwnEmpty ?? (unrefined || filterTab === 0 ? spec.empty : undefined));
  /* A list that says nothing of its own empty state says what belongs in it, by its noun, and offers New where the
     room does: "No work orders yet. Use New to add the first work order." A narrowed list keeps its own words. */
  const noun = resourceOf(shell().app(), entry.table)?.noun;
  const nothingYet =
    !embedded && !spec.empty && unrefined && table ? (
      <ListEmpty
        spec={{
          title: message('common.noYet', { things: noun?.many ?? pluralOf(recordNoun(noun, table.name)) }),
          ...(newButton && !inDashboard ? { description: say('addTheFirst', { thing: recordNoun(noun, table.name) }) } : {}),
        }}
      />
    ) : undefined;
  /* A tab with nothing under it is not a search that missed: it says the tab is empty, by the records' noun and the
     tab's own word, with nothing to clear. Left to the grid, it said nothing at all. */
  const allTab = tabs.find((tab) => !tab.query?.trim());
  const tabEmpty =
    !embedded && !unrefined && !narrowedPast && filterTab >= 0 && table ? (
      <Empty
        className="list-empty"
        action={
          allTab && (
            <Button size="sm" onClick={() => applyNow.current('')}>
              {message('list.viewAll')}
            </Button>
          )
        }
        text={say('noneInTab', { things: noun?.many ?? pluralOf(recordNoun(noun, table.name)), tab: tabs[filterTab].label ?? '' })}
      />
    ) : undefined;
  const exportOff = !exportOffered(shell().app(), entry.table);
  /* A board's lanes offer New where the room does (BoardList): a boolean, so the room's fresh button each render does
     not redraw the rows. */
  const offersNew = Boolean(newButton) && !embedded && !inDashboard;
  const gridPage = state.page,
    gridSize = pageSize();
  const grid = useMemo(
    () => (
      <div className={`applist-grid${embedded ? '' : ' applist-room'}`}>
        {spec.quickAdd && table && !embedded && !inDashboard && (
          <div className="grid-inset">
            <QuickAdd
              table={table}
              form={spec.form}
              onAdded={() => {
                void client.invalidateQueries({
                  queryKey: ['run', connection ?? ''],
                });
                void client.invalidateQueries({
                  queryKey: ['count', connection ?? ''],
                });
              }}
            />
          </div>
        )}
        <BoardTotal.Provider value={ownList ? setBoardTotal : null}>
          <BoardNewForm.Provider value={offersNew ? (spec.form ?? {}) : null}>
            <RowOpensContext.Provider value={rowOpens}>
              <RowTitleContext.Provider value={spec.primary}>
                <ListSubtitles.Provider value={spec.subtitles}>
                  <TableRoom
                    entry={gridEntry}
                    sizing={spec.sizing}
                    chrome={false}
                    summaries
                    inset={!inDashboard}
                    embedded={inDashboard}
                    hide={keptHide}
                    referenceLabels={referenceLabels}
                    totals={keptTotals}
                    {...(gridGroup ? { group: gridGroup } : {})}
                    density={spec.density}
                    /* A ⋯ with nothing a reader may run is a dead control and a reserved column; the App payload already says what they may run. */
                    rowActions={Boolean(
                      spec.rowActions && !presented && !embedded && mayRunAny(shell().app(), entry.table, spec.actions ?? []),
                    )}
                    editable={presented || embedded ? undefined : spec.editable}
                    inCrumbs={inCrumbs}
                    onResult={keptOnGrid}
                    onRefused={setRefusedAs}
                    presentation={embedded ? undefined : presented}
                    present={shell().present ?? undefined}
                    empty={
                      embedded ? undefined : narrowedPast ? (
                        noMatches
                      ) : authoredEmpty ? (
                        <ListEmpty spec={authoredEmpty} />
                      ) : (
                        (nothingYet ?? tabEmpty)
                      )
                    }
                    actions={embedded ? undefined : spec.actions}
                    listLabel={caption}
                    order={embedded ? undefined : spec.order}
                    export={exportOff ? false : undefined}
                    interactive={embedded ? false : undefined}
                  />
                </ListSubtitles.Provider>
              </RowTitleContext.Provider>
            </RowOpensContext.Provider>
          </BoardNewForm.Provider>
        </BoardTotal.Provider>
      </div>
    ),
    [
      gridPage,
      gridSize,
      embedded,
      inDashboard,
      spec,
      presented,
      table,
      client,
      connection,
      gridEntry,
      keptHide,
      referenceLabels,
      keptTotals,
      gridGroup,
      inCrumbs,
      keptOnGrid,
      authoredEmpty,
      narrowedPast,
      noMatches,
      filterTab,
      caption,
      exportOff,
      offersNew,
      rowOpens,
    ],
  );
  /* A signed-out visitor reads the storefront, not the tool (docs/design.md,
     public pages): a favourites star is an operator's furniture there. How
     many homes or cars there are is the storefront's own fact, so the count
     stays beside the title for a visitor too. */
  const visitor = shell().publicVisitor();
  const scopeCount = narrowedPast && litTab >= 0 && yourLit === -1 ? countOf(litTab) : undefined;
  const scopeTotal = scopeCount && !scopeCount.capped ? scopeCount.total : undefined;
  const title = (
    <>
      <h1 className={`applist-title${spec.heading === false ? ' visually-hidden' : ''}`}>{caption}</h1>
      {typeof titleTotal === 'number' && spec.heading !== false && (
        <span className="applist-count" title={say('rowsTheTabAndFilters')}>
          {formatNumber(titleTotal)}
          {gridCapped ? '+' : ''}
        </span>
      )}
      {/* Narrowed past its tab, the count is said against the tab's own, quiet beside it: "23" beside a lit
          "All 400" read as two counts that disagreed. */}
      {typeof titleTotal === 'number' && spec.heading !== false && typeof scopeTotal === 'number' && scopeTotal !== titleTotal && (
        <span className="applist-count-of">{say('ofTotal', { total: formatNumber(scopeTotal) })}</span>
      )}
      {spec.favorite && spec.id && !visitor && <FavoriteStar favorite={{ kind: 'view', view: spec.id, label: caption }} name={caption} />}
    </>
  );
  /* The list's kept questions and the two verbs that keep one, at the head of the page's verbs: what a reader has
     saved, then Save and Rename. The saved ones are tabs too, after the list's own; the verbs stood at the end of
     the filter bar, where they came and went with the question and moved the controls beside them. */
  const viewsMenu =
    ownList && savable && !refusedAs ? (
      <DropMenu
        className="applist-views"
        triggerClassName="export-summary"
        label={
          <>
            <svg className="applist-verb-mark" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path d="M4.5 2.5h7v11L8 11l-3.5 2.5z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
            <span className="export-word">{say('views')}</span>
          </>
        }
        popupClassName="page-actions-popup"
        align="end"
      >
        {yours.length > 0 && (
          <DropGroup labelClassName="more-group-label" label={store === 'account' ? say('myViews') : say('savedViews')}>
            {yours.map((view) => (
              <DropItem
                key={view.name}
                className="page-actions-item"
                onClick={() => {
                  state.page = 0;
                  apply(view.query);
                }}
              >
                {view.name}
              </DropItem>
            ))}
          </DropGroup>
        )}
        <DropItem
          className="page-actions-item"
          disabled={!offerSave}
          title={store === 'account' ? say('keepThisTabIts') : say('keepThisTabItsFilters')}
          onClick={() => void save()}
        >
          {say('saveView')}
          {/* Nothing refined yet: the menu's one gray line says what would make it work. */}
          {!offerSave && yourLit < 0 && <span className="page-actions-note">{say('filterFirst')}</span>}
        </DropItem>
        {yourLit >= 0 && (
          <DropItem className="page-actions-item" onClick={() => void rename(yours[yourLit])}>
            {say('renameView')}
          </DropItem>
        )}
      </DropMenu>
    ) : null;
  const pageVerbs = !spec.quickAdd && newButton;
  /* The list's way to another room (its view's `link`), first among the head's verbs and there with rows or without:
     the server serves it only to a reader who may open the room (appPayload.ts), as an empty state's action. */
  const headTo = ownList && spec.link ? openLink?.(spec.link.view, 'reset', { tab: spec.link.tab }) : undefined;
  const headLink =
    headTo && spec.link ? (
      <a className="applist-link" {...headTo}>
        {spec.link.label}
      </a>
    ) : null;
  return (
    <>
      {boundNames.map((name) => (
        <DefinedBoxes
          key={name}
          column={name}
          binding={bound![name]}
          per={bound![name].per ? oneValue(conditionTail(refinement, bound![name].per!) as string) : undefined}
          onBoxes={onDefinedBoxes}
        />
      ))}
      {inBar && createPortal(title, crumbs.note!)}
      {inBar &&
        createPortal(
          <>
            {headLink}
            {viewsMenu}
            {pageVerbs}
          </>,
          crumbs.tools!,
        )}
      <div className={`applist-head${inBar ? ' in-crumbs' : ''}`}>
        {!inBar && !inDashboard && (
          <div className="applist-head-row" ref={head}>
            {title}
            {/* One family, in one order: Views, Export (the rows draw it into the place between, TableView.tsx),
                Import, and New last, where the primary action is looked for. */}
            {ownList ? (
              <div className="applist-head-tools">
                {headLink}
                {viewsMenu}
                <span className="applist-head-slot" ref={listHeadRef} />
                {pageVerbs}
              </div>
            ) : (
              pageVerbs
            )}
          </div>
        )}
        {/* In the layout under a heading, chips or none: a row that appears with the
            first filter shoves everything down a line under a reader's eyes.
            Beside a title in the crumb bar the empty row folds away (features.css). */}
        {!beside && !chipsInBar && <div className="applist-chips">{chipList}</div>}
      </div>
      {/* The list's summary, between its name and its tabs: what the whole list comes to, before it is narrowed. */}
      {summary}
      <div className="applist-controls" role="group" aria-label={say('listControls', { caption })}>
        {(tabs.length > 1 || yours.length > 0) && (
          <FilterTabs
            tabs={tabs.map((tab, i) => ({ key: tab.label, label: tab.label, count: countOf(i) }))}
            lit={yourLit === -1 ? litTab : -1}
            onPick={pickTab}
            extra={{
              count: yours.length ? yours.length + 1 : 0,
              lit: yourLit === -1 ? -1 : 1 + yourLit,
              row: (foldMark) => (
                <>
                  {yours.length > 0 && (
                    <span className="tab-group" {...foldMark(0)} aria-hidden="true">
                      {tabs.length > 1 && <span className="tab-divider" />}
                      <span className="tab-group-label">{store === 'account' ? say('myViews') : say('savedViews')}</span>
                    </span>
                  )}
                  {/* The × is a real button *beside* the tab, not a span inside it:
                  interactive-inside-interactive is invalid ARIA. */}
                  {yours.map((f, i) => (
                    <span key={f.name} className="tab-wrap" role="presentation" {...foldMark(1 + i)}>
                      <button
                        type="button"
                        role="tab"
                        className="tab tab-yours"
                        aria-selected={i === yourLit}
                        title={`${viewWords(f.query) || say('everything')} — ${store === 'account' ? say('yourView') : say('aSavedView')}`}
                        onClick={() => {
                          if (i !== yourLit) {
                            state.page = 0;
                            apply(f.query);
                          }
                        }}
                      >
                        <span>{f.name}</span>
                        {showTabCounts && <TabCount counted={tabCounts?.get(squeeze(`${entry.table} ${f.query}`)) ?? null} />}
                      </button>
                      {savable && (
                        <button
                          type="button"
                          className="tab-x"
                          title={say('common.removeName', { name: f.name })}
                          aria-label={say('removeTheView', { name: f.name })}
                          onClick={() => writeViews.mutate((views) => withoutView(views, f.name))}
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                </>
              ),
              more: (folded) =>
                yours.some((_, i) => folded(1 + i)) && (
                  <DropGroup labelClassName="more-group-label" label={store === 'account' ? say('myViews') : say('savedViews')}>
                    {yours.map((f, i) =>
                      folded(1 + i) ? (
                        <DropItem
                          key={f.name}
                          className="page-actions-item"
                          onClick={() => {
                            state.page = 0;
                            apply(f.query);
                          }}
                        >
                          {f.name}
                        </DropItem>
                      ) : null,
                    )}
                  </DropGroup>
                ),
            }}
          />
        )}
        {spec.filterBar !== 'none' && (
          <form className="applist-filterbar" ref={form} onSubmit={submit}>
            <div className="applist-fields">
              {chipsInBar && table && (
                <ListFilterBar
                  table={table}
                  boxes={boxes}
                  search={searchBox}
                  refinement={refinement}
                  tabQuery={tabQuery}
                  standing={spec.query ?? ''}
                  unitOf={unitOf}
                  typed={searchBox ? edits[searchBox.column]?.raw : undefined}
                  onType={(raw) => {
                    if (!searchBox) return;
                    /* Now, not on the next paint: the search field's own × asks in the same event. */
                    editsNow.current = {
                      ...editsNow.current,
                      [searchBox.column]: { raw },
                    };
                    setEdits(editsNow.current);
                  }}
                  onSearch={() => form.current?.requestSubmit()}
                  apply={apply}
                  current={currentText}
                  residue={residueChip}
                  chosen={chosenChips}
                  listLabel={caption}
                  phone={phone}
                  onSheet={() => setSheet(true)}
                />
              )}
              {/* Beside a rail the Sort heads the results with the chips instead. */}
              {spec.sorts?.length && !beside ? (
                <SortMenu
                  sorts={spec.sorts}
                  sort={spec.sort}
                  query={entry.query}
                  onPick={(query) => {
                    walk.page = 0;
                    navigate(query);
                  }}
                />
              ) : null}
              {/* The view's own verbs — how to ask, keep and forget the question —
              together at the bar's end, not strewn between the filters. */}
              <div className="applist-actions">
                {boardable && <LayoutSwitch layout={layout} onChange={setLayout} label={say('layout', { caption })} />}
                {railed && railNarrow && railProps && boxes.length > 0 && (
                  <button type="button" className="applist-toggle" aria-haspopup="dialog" onClick={() => setSheet(true)}>
                    {narrowed ? say('common.filters', { narrowed }) : say('common.filtersButton')}
                  </button>
                )}
                {spec.advancedFilters === true && boxes.length > 0 && (
                  <button
                    type="button"
                    className="applist-toggle"
                    aria-expanded={showAdvanced}
                    onClick={() => {
                      setAdvanced(!showAdvanced);
                      // Opening an inline editor must not scroll its toggle beneath
                      // the sticky trail, leaving the same control impossible to close.
                      if (!showAdvanced) setTimeout(() => filter.current?.focus({ preventScroll: true }), 0);
                    }}
                  >
                    {say('advanced')}
                  </button>
                )}
                {inCrumbs && <span className="applist-actions-slot" ref={listActionsRef} />}
                {choosable.length > 0 && !personFacing() && (
                  <ListColumns
                    columns={choosable.map((name) => ({ name, label: captionOf(name) }))}
                    hidden={leftOut}
                    onChange={setLeftOut}
                    caption={caption}
                  />
                )}
              </div>
            </div>
            <div className="applist-advanced" hidden={!showAdvanced}>
              <input
                ref={filter}
                /* Drawn afresh for each question: a refinement keeps the room (Rooms.tsx), and a kept box would go on
                   holding the last one's words, which every control composes from (`currentText`). */
                key={refinement}
                type="text"
                className="applist-filter"
                defaultValue={refinement}
                placeholder={
                  naming
                    ? say('contains', { naming: naming === LABEL_SEGMENT ? captionOf(naming).toLocaleLowerCase() : naming })
                    : say('filterRecords')
                }
                aria-label={say('filter', { caption })}
                /* The form has no submit button and, beside the search box, two
               fields, so Enter submits by hand rather than by implicit submission. */
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    form.current?.requestSubmit();
                  }
                }}
              />
              {showAdvanced && table && (
                <NestedFilterBuilder
                  columns={table.columns.map((c) => ({
                    name: c.name,
                    label: captionOf(c.name),
                    type:
                      columnKind(c.type) === 'number'
                        ? 'number'
                        : columnKind(c.type) === 'date'
                          ? 'date'
                          : columnKind(c.type) === 'boolean'
                            ? 'boolean'
                            : 'text',
                    ...(c.allowed?.length ? { allowed: c.allowed.map(String) } : {}),
                  }))}
                  savedViewQuery={yourLit >= 0 ? yours[yourLit]?.query : undefined}
                  onApply={(compiled) => apply(compiled)}
                  onClose={() => setAdvanced(false)}
                  onRepairSavedView={
                    savable && yourLit >= 0 && yours[yourLit]
                      ? (repaired) => {
                          const target = yours[yourLit]!;
                          writeViews.mutate((views) => withView(views, target.name, repaired));
                          apply(repaired);
                        }
                      : undefined
                  }
                />
              )}
            </div>
          </form>
        )}
        {/* A phone's Records/Table switch, drawn here by the list (TableView): its own row over the rows cost a
            line of every list's first screen. */}
        {inCrumbs && <PresentationHost list={viewKey} />}
      </div>
      {beside && railProps ? (
        <div className="applist-body has-rail">
          <aside className="filter-rail" ref={rail} aria-label={say('captionFilters', { caption })}>
            <FilterRail {...railProps} clearAll={false} onChange={apply} status={matched} />
          </aside>
          <div className="applist-results">
            <div className="applist-results-head">
              <div className="applist-chips" role="group" aria-label={say('filtersApplied', { caption })}>
                {chipList}
                {narrowed > 0 && (
                  <button
                    type="button"
                    className="applist-chips-clear"
                    onClick={() =>
                      apply(
                        clearFacets(
                          refinement,
                          boxes.map((box) => box.column),
                          tabQuery,
                        ),
                      )
                    }
                  >
                    {say('list.clearAll')}
                  </button>
                )}
              </div>
              {spec.sorts?.length ? (
                <SortMenu
                  sorts={spec.sorts}
                  sort={spec.sort}
                  query={entry.query}
                  onPick={(query) => {
                    walk.page = 0;
                    navigate(query);
                  }}
                />
              ) : null}
            </div>
            <AppColumnMenuContext.Provider value={menuHost}>{grid}</AppColumnMenuContext.Provider>
          </div>
        </div>
      ) : (
        <AppColumnMenuContext.Provider value={menuHost}>{grid}</AppColumnMenuContext.Provider>
      )}
      {/* The phone's pickers: the rail's sheet — for a bar, every filter but the search it keeps in view. */}
      {sheet && railProps && (
        <FilterSheet
          {...railProps}
          boxes={railed ? boxes : boxes.filter((box) => box !== searchBox)}
          onClose={() => setSheet(false)}
          /* The sheet goes in the click's own frame and the list is asked after it is painted: the rows stand
             as they were until the new answer arrives either way, and asked inside the click, the sheet stood
             over the list while the whole list redrew under it (a phone's filter, test/built-client-vitals.mjs). */
          onApply={(text) => {
            setSheet(false);
            requestAnimationFrame(() => setTimeout(() => apply(text), 0));
          }}
        />
      )}
    </>
  );
}
