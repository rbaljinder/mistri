/**
 * A dashboard: the app's own screen, composed like a page but about the
 * whole table instead of one record.
 *
 * Every section rides machinery that already exists — a metric is the
 * home card's one-group breakdown with a width, a breakdown is the same
 * def the page sections run, a list is the real table view with the
 * chrome off — so this module is composition, not a new engine. The
 * sections wear the page's own layout classes, because a dashboard and a
 * page are the same room at two zoom levels and should read as such.
 *
 * Every fetch is a Query. That is what makes a refresh a refetch — the
 * numbers change in place, the reader never sees a loading state — and
 * what makes fifteen sections on one screen fifteen cache entries rather
 * than fifteen requests per paint: a pick changes the sections it lands
 * on and the rest keep what they have.
 */
import { shell } from '@mistriwork/kit/client/shellMode.js';
import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  columnDisplay,
  columnLabel,
  findTable,
  go,
  labelColumn,
  openRecord,
  primaryKey,
  quote,
  refsFrom,
  tableView,
} from '@mistriwork/kit/client/core.js';
import { splitQuery } from '@mistriwork/kit/client/clauses.js';
import { batchedRun } from '@mistriwork/kit/client/breakdownBatch.js';
import { ListEmpty } from '@mistriwork/kit/client/components/ListEmpty.js';
import { andQuery } from '@mistriwork/engine/shared/query.js';
import { LaidOut, type DashboardAreaGate } from './DashboardGrid.js';
import { exportOffered, type AppListEmpty } from '@mistriwork/engine/shared/listPresentations.js';
import { layoutGrid } from '@mistriwork/engine/shared/dashLayout.js';
import { boardCountText, dashboardListQuery, pickQuery } from '@mistriwork/engine/shared/dashboardAsks.js';
import type { ColumnMeta, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { message, messageLanguage, subscribeMessages } from '@mistriwork/kit/client/messages.js';
import { activeApp, inAppMode } from '../appState.js';
import { tenantContextEntry } from '../tenantContextEntry.js';
import { mayRunAny } from '@mistriwork/kit/client/actionGrants.js';
import { isListRoom, offeredBy, resourceOf, viewRoom } from '@mistriwork/kit/client/components/appRooms.js';
import { listEntry } from '@mistriwork/kit/client/components/viewLink.js';
import { TableRoom } from '@mistriwork/kit/client/components/TableRoom.js';
import { referenceNames } from '@mistriwork/kit/client/components/appListModel.js';
import { namedCell } from '@mistriwork/kit/client/components/listColumn.js';
import { datesAmong, dressFor, groupLabel, maskedText, ruleSays, type DisplayRule } from '@mistriwork/kit/client/components/valueModel.js';
import { AvatarText, Dressed, Value } from '@mistriwork/kit/client/components/Value.js';
import { avatarOwner, useAvatarPhotos } from '@mistriwork/kit/client/components/avatarPhotos.js';
import { Dropdown } from '@mistriwork/kit/client/components/Dropdown.js';
import { DashboardNote } from '@mistriwork/kit/client/components/DashboardNote.js';
import { Icon } from '@mistriwork/kit/client/components/Icon.js';
import { FirstRun, useFirstRun } from './FirstRun.js';
import { ErrorBoundary } from '@mistriwork/kit/client/components/ErrorBoundary.js';
import { Empty, Problem, ProblemScopeProvider } from '@mistriwork/kit/client/components/Notes.js';
import { landingImage } from './LandingData.js';
import {
  allSections,
  boardSection,
  figure,
  fullQuery,
  picked,
  sectionPeriod,
  windowed,
  windowTitle,
  metricWindow,
  type DashboardDef,
  type DashboardProps,
  type Periods,
  type Picks,
  type Section,
} from '@mistriwork/kit/client/components/dashboardModel.js';
import { DashboardBars } from './DashboardBars.js';
import { formatApprox, formatDate, formatRelativeDay } from '@mistriwork/kit/client/locale.js';
/* The dashboard's own blocks' sheet travels with this chunk (onDemand), not in the first stylesheet. */
import './DashboardBlocks.css';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { say as sayCopy } from '../copy/dashboards/components/Dashboard.js';
import { WindowRow, ownWindowOf } from './DashboardWindow.js';
import { TILE_FRESH, minuteTick } from './dashboardClock.js';
import { EAGER_SECTION_COUNT, SectionVisibleContext, useSectionVisible, useViewportGate } from './dashboardViewport.js';

import { Mark, Metric, drillTarget, untitled, useBreakdown } from './DashboardMetric.js';
import {
  AllTimeOffer,
  BreakdownRows,
  Chart,
  FunnelSection,
  LeaveOut,
  LeaveOutContext,
  Matrix,
  StepCards,
  lookups,
  noGroups,
} from './DashboardCharts.js';
export { Metric };

const TRIMMED_EN = /^(?:your|my|our|their|the|all)\s+(?=\S)|[.!?:]+$/gi;
const TRIMMED_PUNCT = /[.!?:]+$/g;
/** What a section with nothing in it says, from its own title: "No leases ending soon" under "Leases ending soon", where
    the grid's "No rows match." named neither the section nor why. In English, the title's first word is lower-cased
    unless it is a name or an acronym (a capital past its first letter), and a leading possessive goes: "Your charges"
    says "No charges". Other languages preserve original casing and wording. */
function nothingIn(title: string): string {
  const lang = messageLanguage().toLowerCase();
  if (lang === 'en' || lang.startsWith('en-')) {
    const said = title.trim().replace(TRIMMED_EN, '');
    const first = said.split(/\s+/)[0] ?? '';
    const word = /[A-Z]/.test(first.slice(1)) ? first : first.charAt(0).toLowerCase() + first.slice(1);
    return sayCopy('noneIn', { title: `${word}${said.slice(first.length)}` });
  }
  const said = title.trim().replace(TRIMMED_PUNCT, '');
  return sayCopy('noneIn', { title: said });
}

const CustomDashSection = onDemand(() => import('./sdk/CustomSection.js'), 'CustomDashSection');
/* A list that works as its room does, and the feed of recent changes: each fetched the first time a dashboard holds one. */
const InteractiveList = onDemand(() => import('@mistriwork/kit/client/components/DashboardList.js'), 'InteractiveList');
const ActivityFeed = onDemand(() => import('./DashboardActivity.js'), 'ActivityFeed');
const FindSection = onDemand(() => import('./DashboardFind.js'), 'FindSection');
const BrandingForm = onDemand(() => import('./BrandingForm.js'), 'BrandingForm');
const IntegrationsForm = onDemand(() => import('./IntegrationsForm.js'), 'IntegrationsForm');
const TenantWebhooks = onDemand(() => import('./TenantWebhooks.js'), 'TenantWebhooks');
const TenantCustomDomains = onDemand(() => import('./TenantCustomDomains.js'), 'TenantCustomDomains');
const TenantUsage = onDemand(() => import('./TenantUsage.js'), 'TenantUsage');
const TenantAuditLog = onDemand(() => import('./TenantAuditLog.js'), 'TenantAuditLog');
const TenantSso = onDemand(() => import('./TenantSso.js'), 'TenantSso');
const TenantDataExport = onDemand(() => import('./TenantDataExport.js'), 'TenantDataExport');
const TenantKnowledge = onDemand(() => import('./TenantKnowledge.js'), 'TenantKnowledge');
const DashboardCommand = onDemand(() => import('./DashboardCommand.js'), 'DashboardCommand');
/* A section's own period picker, with the rules of the heading row that holds it. */
const SectionPeriod = onDemand(() => import('@mistriwork/kit/client/components/SectionPeriod.js'), 'SectionPeriod');

interface Rows {
  rows?: Array<Record<string, unknown>>;
}
type Row = Record<string, unknown>;

function useRows(q: string | null, limit: number, table?: string) {
  const visible = useSectionVisible();
  return useQuery<Rows>({
    queryKey: ['run', q, limit],
    queryFn: () => {
      if (!q) throw new Error(sayCopy('thisSectionHasNoRecord'));
      // With the section's numbers, in one request (breakdownBatch.ts).
      return batchedRun<Rows>({ q, limit, offset: 0, count: 'none' });
    },
    enabled: visible && Boolean(q),
    refetchInterval: minuteTick(q, table),
    staleTime: TILE_FRESH,
    placeholderData: keepPreviousData,
  });
}

/**
 * One dashboard section's own box, hidden while the section inside it has asked to be left out. On a layout the grid
 * decides when (`report` says what each section asks, `hidden` is what the grid has settled on): a section that left
 * out the moment its own answer arrived would move the areas round it once for every tile that answers.
 */
function SectionShell({
  className,
  children,
  at,
  report,
  hidden,
  defer = false,
}: {
  className: string;
  children: ReactNode;
  at?: number;
  report?: (at: number, gone: boolean) => void;
  hidden?: boolean;
  defer?: boolean;
}) {
  const hostRef = useRef<HTMLElement>(null);
  const visible = useViewportGate(hostRef, defer);
  const [gone, setGone] = useState(false);
  const leave = useCallback(
    (now: boolean) => {
      setGone(now);
      if (at !== undefined) report?.(at, now);
    },
    [at, report],
  );
  return (
    <section ref={hostRef} className={className} hidden={(report ? hidden : gone) || undefined}>
      <SectionVisibleContext.Provider value={visible}>
        <LeaveOutContext.Provider value={leave}>{children}</LeaveOutContext.Provider>
      </SectionVisibleContext.Provider>
    </section>
  );
}

/* ---------- list and board ---------- */

/**
 * The full list, with its tabs and filters. An embed opens its view's own
 * room — its tabs, its presentation, its actions — on the rows the section
 * shows; any other section, the list its table and query suggest.
 */
function OpenFull({ section }: { section: Section }) {
  useSyncExternalStore(subscribeMessages, messageLanguage, messageLanguage);
  const view = section.view ?? (drillTarget(section) || undefined);
  const open = () =>
    go(
      (view && listEntry(view, fullQuery(section))) || { ...tableView(section.table, fullQuery(section)), ...(view ? { view } : {}) },
      'push',
    );
  return (
    <button type="button" className="ghost dash-open" title={sayCopy('theFullListWithItsTabs')} onClick={open}>
      {message('list.viewAll')}
    </button>
  );
}

/** A column a list says, a label path dressed as the column it ends in. */
function columnAt(table: TableMeta | undefined, name: string): ColumnMeta | undefined {
  if (!table) return undefined;
  if (!name.includes('.')) return table.columns.find((column) => column.name === name);
  const [reference, terminal] = name.split('.');
  const fk = (refsFrom(table.id) as Array<{ from: { columns: string[] }; to: { table: string } }>).find(
    (candidate) => candidate.from.columns.length === 1 && candidate.from.columns[0] === reference,
  );
  const target = fk ? (findTable(fk.to.table) as TableMeta | undefined) : undefined;
  const column = target?.columns.find((candidate) => candidate.name === terminal);
  return column ? { ...column, name } : undefined;
}

/**
 * A list as names, not a table. The aside is a narrow column,
 * and a grid there cut its names short ("Riley C…") to keep columns nobody
 * compares. Each row is its first column, whole and wrapping; the second a
 * quiet line under it; a third a value at the row's end. The row opens its
 * record, the month's other rows its neighbours.
 *
 * In the main column the same rows are a worklist (`worklist`) where they lead
 * with the record's name: what a reader came to act on, each row led by the
 * section's mark in a soft tile and closed by a caret that says it opens. A
 * name, a line and a value there were a three-column grid with a head row,
 * drawn for comparing what nobody compares.
 */
/** A rows question's closing `show a, b` clause, with the `limit` that may follow it. */
const SHOWN = / show ([\w.,$ ]+?)( limit \d+)?$/;

/** Whether a column's display rule colours its values. */
const tonedBy = (table: string | undefined, column: string) => Boolean((columnDisplay(table ?? '', column) as DisplayRule | null)?.tone);

/**
 * What a worklist row's tile wears: the strongest alarm any of the record's toned columns says for this row — `bad`
 * over `warn` — and nothing otherwise. The tile is never the App's colour (it would speak for the colour: fine under
 * a green brand, a warning under an orange one), and a row that is merely good, new or informed stays quiet, so the
 * tiles that are coloured are the ones to look at.
 */
function alarmOf(table: string | undefined, toned: string[], row: Row): 'bad' | 'warn' | undefined {
  let alarm: 'bad' | 'warn' | undefined;
  for (const column of toned) {
    const { tone } = ruleSays(columnDisplay(table ?? '', column) as DisplayRule | null, row[column]);
    if (tone === 'bad') return 'bad';
    if (tone === 'warn') alarm = 'warn';
  }
  return alarm;
}

function AsideRows({
  section,
  table,
  query,
  empty,
  onRows,
  worklist = false,
}: {
  section: Section;
  table: TableMeta | undefined;
  query: string;
  empty?: ReactNode;
  onRows: (data: { total?: number; exactTotal?: boolean; rows?: unknown[] }) => void;
  worklist?: boolean;
}) {
  /* A worklist row's tile wears the row's own alarm (below), which may stand in a column the section does not show:
     the record's toned columns are read beside the shown ones, in the one statement. */
  const toned = worklist && table ? table.columns.map((c) => c.name).filter((c) => tonedBy(section.table, c)) : [];
  const asked =
    toned.length && SHOWN.test(query)
      ? query.replace(SHOWN, (_all, named: string, limit = '') => {
          const have = named.split(',').map((one) => one.trim());
          return ` show ${[...have, ...toned.filter((c) => !have.includes(c))].join(', ')}${limit}`;
        })
      : query;
  const visible = useSectionVisible();
  const rows = useQuery<Rows & { total?: number; exactTotal?: boolean; errors?: Array<{ message: string }> }>({
    queryKey: ['run', asked, section.limit ?? 5],
    queryFn: () =>
      batchedRun({ q: asked, limit: section.limit ?? 5, offset: 0, ...(section.counted === false ? { count: 'none' as const } : {}) }),
    enabled: visible,
    refetchInterval: minuteTick(query, section.table),
    staleTime: TILE_FRESH,
    placeholderData: keepPreviousData,
  });
  const data = rows.data;
  useEffect(() => {
    if (data && !data.errors?.length) onRows(data);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  /* The section's own title for a row (`primary`) leads, whichever place `show` gave it; the rest keep their order. */
  const shown =
    section.primary && section.show?.includes(section.primary)
      ? [section.primary, ...section.show.filter((one) => one !== section.primary)]
      : section.show;
  const [first, second, third] = shown?.length ? shown : table ? [labelColumn(table) ?? primaryKey(table)[0]] : [];
  /* A person named first wears their photo where the rule names one (avatarPhotos.tsx). */
  const nameRule = first ? (columnDisplay(section.table, first) as DisplayRule | null) : null;
  const photoOwner = first ? avatarOwner(table, first, nameRule, data?.rows?.length ? Object.keys(data.rows[0]) : undefined) : undefined;
  const photoOf = useAvatarPhotos(first ? [{ name: first, display: nameRule, photoOwner }] : [], data?.rows ?? []);
  if (rows.isError || data?.errors?.length) return <Problem text={(rows.error as Error | null)?.message ?? data!.errors![0].message} />;
  if (!data) return <div className="dash-mini" />;
  const got = data.rows ?? [];
  if (!got.length) return <>{empty ?? <Empty text={message('list.nothing')} />}</>;
  const [name, line, value] = [first, second, third].map((path) => (path ? columnAt(table, path) : undefined));
  const pk: string[] = table ? primaryKey(table) : [];
  /* A reference says its record's name, which the section fetched beside it (List). */
  const referenceLabels = table && section.show?.length ? referenceNames(section.table as string, section.show) : undefined;
  const said = (column: ColumnMeta | undefined, row: Row) => {
    if (!column || !table) return null;
    const { column: drawn, value } = namedCell(table, column.name, row, referenceLabels);
    if (value == null || value === '') return null;
    /* A worklist row's `relative` day is said from today however far it is ("5 months ago"), its date the title: a
       column of dates falls back to dates together (datesAmong), but a row of work waiting says how long it has
       waited, which a bare "May 30, 2026" among August's left the reader to work out. */
    const from =
      worklist && (columnDisplay(section.table, column.name) as DisplayRule | null)?.format === 'relative'
        ? formatRelativeDay(String(value))
        : null;
    if (from) return <span title={formatDate(String(value))}>{from}</span>;
    /* Moments that are all of today say their time alone, as a list's column does (datesAmong). */
    const rule = columnDisplay(section.table, column.name) as DisplayRule | null;
    const together = datesAmong(
      rule,
      got.map((one) => one[column.name]),
    );
    if (together?.format === 'time' && rule?.format !== 'time') {
      const clock = dressFor(together, value);
      if (clock?.text) return <span title={formatDate(String(value))}>{clock.text}</span>;
    }
    return <Value tableId={section.table} col={drawn} value={value} compact />;
  };
  const named = (row: Row) => {
    const photo = photoOwner && name ? photoOf(first, row[photoOwner]) : undefined;
    return photo && name && row[name.name] != null ? <AvatarText text={String(row[name.name])} photo={photo} /> : said(name, row);
  };
  const keyed = got.map((row) => ({ row, key: Object.fromEntries(pk.map((k) => [k, row[k]])), label: String(row[first] ?? '') }));
  const records = keyed.map(({ key, label }) => ({ key, label }));
  return (
    <ul className={worklist ? 'dash-mini dash-worklist' : 'dash-mini'} aria-label={section.title ?? untitled(section)}>
      {keyed.map(({ row, key, label }, i) => (
        <li key={i}>
          <button
            type="button"
            className="dash-mini-row"
            disabled={!pk.length}
            onClick={() => void openRecord(section.table, key, label, 'push', { records })}
          >
            {/* A person named first is their own mark (the initials disc); anything else wears the section's. */}
            {worklist && section.icon && !photoOwner && !nameRule?.avatar && (
              <span className="dash-mini-mark" data-tone={alarmOf(section.table, toned, row)} aria-hidden="true">
                <Icon name={section.icon} size={16} />
              </span>
            )}
            <span className="dash-mini-text">
              <span className="dash-mini-name">{named(row) ?? label}</span>
              {said(line, row) && <span className="dash-mini-line">{said(line, row)}</span>}
            </span>
            {said(value, row) && <span className="dash-mini-value">{said(value, row)}</span>}
            {worklist && pk.length > 0 && <Icon name="caret-right" size={14} className="dash-mini-caret" />}
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * A list is the real table view with the chrome off — the vanilla grid,
 * drawn into a host. Its own stat row (count, timing, Export) is hidden
 * by CSS in here; the one number worth keeping — how many there are in
 * all — moves up beside the title once the answer knows it. In the aside
 * it is names instead (AsideRows), unless it embeds a view drawn its own way.
 */
const List = memo(function List({ section, aside = false, period }: { section: Section; aside?: boolean; period?: ReactNode }) {
  const [count, setCount] = useState('');
  /* How many the section matched, once known: "View all" over none is a door to an empty room. */
  const [matched, setMatched] = useState<number | undefined>();
  const table = findTable(section.table) as TableMeta | undefined;
  /* An explicit view embed keeps the dashboard's already-resolved question,
     but borrows the served view's dress and every column that dress reads.
     A raw dashboard list has no source view, so it stays the vanilla grid. */
  const app = activeApp();
  const room = section.view === undefined || !app ? undefined : viewRoom(app, section.view);
  const source = room && isListRoom(room) && room.table === section.table ? room : undefined;
  // A narrower dashboard question cannot promise the whole source list is empty.
  /* The section's own guidance first: a rows section may say what belongs in it, as a list view does. */
  const authoredEmpty = (section as { empty?: AppListEmpty }).empty;
  const sourceEmpty = authoredEmpty ? (
    <ListEmpty spec={authoredEmpty} />
  ) : source?.empty &&
    splitQuery(`rows ${source.query ?? ''}`).filter.trim() === splitQuery(`rows ${section.query ?? ''}`).filter.trim() ? (
    <ListEmpty spec={source.empty} />
  ) : undefined;
  /* The key columns ride along unseen when the section projects, the same
     bargain the app list strikes: a row with no key on it is a row that
     cannot open, and "see the record" is the whole point of a list. A
     reference is drawn by its record's name, fetched beside it and kept out
     of sight (shared/dashboardAsks.ts, whose words a first page is asked in). */
  const { query, keys, named, referenceLabels } = dashboardListQuery(lookups, section, source?.presentation);
  const onRows = (data: { total?: number; exactTotal?: boolean; rows?: unknown[] }) => {
    /* A section that asked no total knows only whether it has rows, which is all its leaving out reads. */
    if (section.counted === false) {
      setMatched(data.rows?.length);
      setCount('');
      return;
    }
    setMatched(data.total);
    if (!data.total) {
      setCount('');
      return;
    }
    setCount(data.exactTotal === false ? `~${formatApprox(data.total)}` : sayCopy('figureInAll', { figure: figure(data.total) }));
  };
  const presented = source?.presentation && source.presentation.kind !== 'split';
  /* Names, not a table, wherever the section is the rows of a few columns: always in the aside, and in the main column
     where the author named one to three columns of a plain `rows` that lead with the record's own name (a name, a
     line, a value). Three columns that lead with anything else — a date, an amount, a reference — are figures to
     compare under their heads, and a section that embeds a view, works as its room or offers row actions is that
     view's table. */
  const few = (section.show?.length ?? 0) <= 3;
  /* The record's own name: the table's label column, or the one column the App's `recordLabel` says it by. */
  const said = app ? (resourceOf(app, section.table as string) as { recordLabel?: unknown } | undefined)?.recordLabel : undefined;
  const namesRecord = (column: string) =>
    (table !== undefined && labelColumn(table) === column) || said === column || said === `{${column}}`;
  const worklist =
    !aside &&
    few &&
    /* Rows the section titles itself (`primary`) are named rows too, by that column. */
    Boolean(table && section.show?.length && (section.primary !== undefined || namesRecord(section.show[0]))) &&
    !source &&
    !section.interactive &&
    !section.rowActions;
  const mini = !presented && few && (aside || worklist);
  /* An embed that opted in works as its room does, under this heading (DashboardList.tsx). */
  const works = section.interactive && source && table;
  return (
    <>
      {section.emptyMode === 'hide' && matched === 0 && <LeaveOut />}
      <div className="dash-list-head">
        <h2 className="page-section-title">
          <Mark section={section} />
          {section.title ?? untitled(section)}
        </h2>
        <span className="stat dash-count">{count}</span>
        {period}
        {matched !== 0 && <OpenFull section={section} />}
      </div>
      {works ? (
        <div className="dash-list dash-list-works">
          <InteractiveList section={section} source={source} onTotal={(total: number | undefined) => onRows({ total })} />
        </div>
      ) : mini ? (
        <AsideRows section={section} table={table} query={query} empty={sourceEmpty} onRows={onRows} worklist={worklist} />
      ) : (
        <div className="dash-list">
          <TableRoom
            entry={{
              kind: 'table',
              table: section.table as string,
              query,
              ...(section.counted === false ? { counted: false as const } : {}),
            }}
            sizing={section.sizing}
            rowTitle={section.primary}
            chrome={false}
            interactive={false}
            embedded
            hide={[...keys, ...named]}
            referenceLabels={referenceLabels}
            labels={section.labels}
            recordNavigation={source?.presentation?.kind === 'cards' || source?.presentation?.kind === 'queue'}
            {...(section.rowActions &&
            app &&
            mayRunAny(app, section.table as string, offeredBy(resourceOf(app, section.table as string)).actions ?? [])
              ? { rowActions: true, actions: offeredBy(resourceOf(app, section.table as string)).actions }
              : {})}
            presentation={source?.presentation}
            present={shell().present ?? undefined}
            listLabel={source?.label}
            order={source?.order}
            empty={sourceEmpty ?? <ListEmpty spec={{ title: nothingIn(section.title ?? untitled(section)) }} />}
            export={exportOffered(app, section.table as string | undefined) ? undefined : false}
            onResult={onRows}
          />
        </div>
      )}
    </>
  );
});

/**
 * A board: lanes of cards by a column's values — the pipeline read every
 * CRM and queue screen is built around, here as one word of config. The
 * lanes are the column's declared vocabulary when the schema states one
 * (every stage shows, empty ones included — an empty lane is a fact),
 * and the observed values by weight when it does not. Read-only on
 * purpose: this layer curates reading, and a drag that writes belongs
 * to the write arc.
 */
const Board = memo(function Board({ section: authored }: { section: Section }) {
  const section = boardSection(authored);
  const table = findTable(section.table) as TableMeta | undefined;
  const counts = useBreakdown(boardCountText(section), section.table);
  const pk: string[] = table ? primaryKey(table) : [];
  const naming = table && labelColumn(table);
  const shown: string[] = section.show?.length ? section.show : naming ? [naming] : pk;
  const rule = columnDisplay(section.table, section.by);
  let lanes: ReactNode;
  if (counts.isError) lanes = <Problem text={(counts.error as Error).message} />;
  else if (counts.data) {
    const [keyName, countName] = counts.data.columns ?? [];
    const byValue = new Map(
      (counts.data.rows ?? []).filter((r) => r[keyName] != null).map((r) => [String(r[keyName]), Number(r[countName]) || 0] as const),
    );
    const vocabulary = (table?.columns.find((c) => c.name === section.by) as (ColumnMeta & { allowed?: string[] }) | undefined)?.allowed;
    const values = section.lanes ?? (vocabulary ?? [...byValue.keys()]).slice(0, 8);
    lanes = values.length ? (
      values.map((value) => (
        <Lane key={value} section={section} value={value} count={byValue.get(value) ?? 0} rule={rule} pk={pk} shown={shown} />
      ))
    ) : (
      <Empty text={inAppMode() ? sayCopy('nothingToLayOut') : sayCopy('noToLayOut', { table: section.table ?? '' })} />
    );
  }
  const nothingOnIt =
    Boolean(counts.data) && [...(counts.data?.rows ?? [])].every((r) => !(Number(r[counts.data?.columns?.[1] ?? '']) || 0));
  return (
    <>
      {authored.emptyMode === 'hide' && nothingOnIt && <LeaveOut />}
      <div className="board-head">
        <h2 className="page-section-title">
          <Mark section={section} />
          {section.title ?? untitled(section)}
        </h2>
        <OpenFull section={section} />
      </div>
      <div className="dash-board">{lanes}</div>
    </>
  );
});

function Lane({
  section,
  value,
  count,
  rule,
  pk,
  shown,
}: {
  section: Section;
  value: string;
  count: number;
  rule: unknown;
  pk: string[];
  shown: string[];
}) {
  const laneLimit = section.limit ?? 7;
  const laneQuery = andQuery(section.query, `${section.by} = ${quote(value)}`);
  const q = count
    ? [section.table, laneQuery, section.sort ? `sort ${section.sort}` : '', `show ${[...new Set([...shown, ...pk])].join(', ')}`]
        .filter(Boolean)
        .join(' ')
    : null;
  const rows = useRows(q, laneLimit, section.table);
  const got = rows.data?.rows ?? [];
  const [head, ...rest] = shown;
  return (
    <div className="board-lane">
      <div className="board-lane-head">
        {dressFor(rule as DisplayRule | null, value) ? (
          <Dressed dress={dressFor(rule as DisplayRule | null, value)!} compact={(rule as DisplayRule | null)?.format === 'richText'} />
        ) : (
          <span className="board-lane-name">{value}</span>
        )}
        <span className="board-lane-count">{figure(count)}</span>
      </div>
      <div className="board-cards">
        {got.map((row: Row, i) => {
          const key = Object.fromEntries(pk.map((k) => [k, row[k]]));
          const said =
            row[head] == null
              ? '—'
              : (maskedText(columnDisplay(section.table, head) as DisplayRule | null, row[head]) ?? String(row[head]));
          return (
            <button key={i} type="button" className="board-card" onClick={() => void openRecord(section.table, key, said, 'push')}>
              <span className="board-card-title">{said}</span>
              {rest.map((path) => {
                const v = row[path];
                if (v === null || v === undefined) return null;
                const dress = dressFor(columnDisplay(section.table, path) as DisplayRule | null, v);
                return (
                  <span key={path} className="board-card-line">
                    {dress ? <Dressed dress={dress} compact={dress.kind === 'richText'} /> : <span>{String(v)}</span>}
                  </span>
                );
              })}
            </button>
          );
        })}
        {count > got.length && rows.data && (
          <button
            type="button"
            className="ghost board-more"
            onClick={() => go(tableView(section.table, `${section.table} ${laneQuery}`), 'push')}
          >
            {sayCopy('moreCount', { figure: figure(count - got.length) })}
          </button>
        )}
      </div>
    </div>
  );
}

/* ---------- the controls ---------- */

/**
 * The pick controls: one quiet dropdown per configured column. A
 * vocabulary column offers its own values; a whole single-column
 * reference offers the records it points at, said by name and filtered
 * by id — nobody picks an owner by remembering 7.
 */
function Pick({
  dashboard,
  column,
  picks,
  onChange,
}: {
  dashboard: DashboardDef;
  column: string;
  picks: Picks;
  onChange: (column: string, value: string) => void;
}) {
  const home = [...dashboard.sections, ...(dashboard.aside ?? [])].find(
    (s) => s.table && (findTable(s.table) as TableMeta | undefined)?.columns.some((c) => c.name === column),
  );
  const table = home && (findTable(home.table) as TableMeta | undefined);
  const meta = table?.columns.find((c) => c.name === column) as (ColumnMeta & { allowed?: string[] }) | undefined;
  /* A reference: the values are the target's records. Fifty at most —
     a filter over more rows than a dropdown holds wants the list page's
     boxes, not this control. */
  const fk =
    table && !meta?.allowed?.length
      ? (refsFrom(table.id) as Array<{ from: { columns: string[] }; to: { table: string } }>).find(
          (f) => f.from.columns.length === 1 && f.from.columns[0] === column,
        )
      : undefined;
  const target = fk && (findTable(fk.to.table) as TableMeta | undefined);
  const naming = target ? labelColumn(target) : undefined;
  const pk = target ? primaryKey(target)[0] : undefined;
  const q = pickQuery(lookups, [...dashboard.sections, ...(dashboard.aside ?? [])], column);
  const records = useRows(q, 50);
  if (!meta || !table) return null;
  if (!meta.allowed?.length && !naming) return null;
  /* The choice "Any ..." is named from the column's own label ("Any assigned to"), as the person reads the field
     everywhere else, never from the table the reference points at. A label that opens with an acronym keeps its case. */
  const named = columnLabel(table.id, column);
  const label = named
    ? /^[A-Z]{2}/.test(named)
      ? named
      : named.charAt(0).toLowerCase() + named.slice(1)
    : (labelColumn(table) === column ? column : column.replace(/_id$/, '')).replace(/_/g, ' ');
  const items = meta.allowed?.length
    ? meta.allowed.map((v) => ({ value: v, label: groupLabel(columnDisplay(table!.id, column) as DisplayRule | null, v, meta.allowed) }))
    : (records.data?.rows ?? []).map((r) => ({ value: String(r[pk!]), label: String(r[naming!] ?? r[pk!]) }));
  return (
    <span className="dash-pick">
      <Dropdown
        items={[{ value: '', label: sayCopy('any', { label }) }, ...items]}
        value={picks[column] ?? ''}
        ariaLabel={sayCopy('filter', { label })}
        onValueChange={(value) => onChange(column, value)}
      />
    </span>
  );
}

/* ---------- the screen ---------- */

const NO_PERIODS: Periods = {};

const Sections = memo(function Sections({
  dashboard,
  sections,
  windowNow,
  picks,
  periods,
  onPeriod,
  onAllTime,
  served,
  aside = false,
}: {
  dashboard: DashboardDef;
  sections: Section[];
  windowNow: string | null;
  picks: Picks;
  /** The periods picked on sections with windows of their own, and where a new pick goes. */
  periods: Periods;
  onPeriod: (key: string, phrase: string) => void;
  /** The window picker's unpicked state, which is all time where no section keeps a window of its own. */
  onAllTime: () => void;
  /** Each authored section's place among the dashboard's as served, which is how an activity names itself to the server. */
  served: ReadonlyMap<Section, number>;
  aside?: boolean;
}) {
  /* Each tile is memoized and handed the section it draws, so that section
     is made once per window and pick, not on every paint: a dashboard redrew
     all its tiles each time any one of them answered, some 4,000 component
     renders to draw ten figures. */
  const resolved = useMemo(
    () =>
      sections.map((raw) => {
        /* A section with windows of its own is over the period picked in its
       heading, and its picker says which, so its title says nothing more. */
        if (raw.windows?.length) return picked(windowed(raw, sectionPeriod(raw, periods)), picks);
        /* The title says the window the figure is over (dashboardModel.ts,
       windowTitle): the reader's pick stands where the author's window was
       named, and a section the author windowed says nothing more until then. */
        const said = raw.kind === 'metric' ? metricWindow(raw.title ?? untitled(raw), raw, windowNow) : undefined;
        const scoped = said
          ? { ...raw, title: said.title, ...(said.note ? { windowNote: said.note } : {}) }
          : raw.over
            ? { ...raw, title: windowTitle(raw.title ?? untitled(raw), raw, windowNow) }
            : raw;
        return picked(windowed(scoped, windowNow), picks);
      }),
    [sections, windowNow, picks, periods],
  );
  /* Where the reader's window is what a section is over, and unpicking it is all time (the picker says "Default" over a
     section that keeps a window of its own), an empty section offers to widen it. */
  const widened = (section: Section) =>
    windowNow !== null && Boolean(section.over) && section.windowBase === undefined && !section.windows?.length
      ? { window: windowNow, showAll: onAllTime }
      : null;
  /* A layout places every section in an area of a grid (the aside is never beside one: the parser refuses both). */
  const layout = !aside && dashboard.areas?.length ? layoutGrid(dashboard.areas) : undefined;
  /* Sections flow into the page's rows, or into an area of the layout: the same walk over the sections of one flow. */
  const flow = (indices: number[], pairing: boolean, gate?: DashboardAreaGate): ReactNode[] => {
    /* Consecutive metrics coalesce into one KPI strip — the way every
     operations screen reads its top row — and everything else keeps the
     page grid's widths. */
    const out: ReactNode[] = [];
    let strip: ReactNode[] | null = null;
    const there = indices.map((i) => resolved[i]!);
    /* Charts and breakdowns the author gave no width stand two to a row where two come together: one chart a
     page wide under another a page wide made a dashboard a long scroll of short plots with white either side.
     A pair is a pair; a third alone keeps the page's width rather than standing half-empty beside nothing.
     Tables, heat maps, boards and notes keep theirs. Narrow, every half stacks (page.css). In an area nothing
     pairs: the author placed the sections, and the area is as wide as the author made it. */
    const paired = new Set<number>();
    for (let k = 0; pairing && k < there.length; k++) {
      const pairs = (section: Section | undefined) =>
        Boolean(section && (section.kind === 'chart' || section.kind === 'breakdown' || section.kind === 'funnel') && !section.width);
      if (pairs(there[k]) && pairs(there[k + 1])) {
        paired.add(indices[k]!).add(indices[k + 1]!);
        k++;
      }
    }
    /* The rows of metrics in which some card is over a time (see MetricProps.dated), by each card's index. */
    const dated = new Set<number>();
    for (let start = 0; start < there.length; start++) {
      if (there[start]!.kind !== 'metric') continue;
      let end = start;
      while (end < there.length && there[end]!.kind === 'metric') end++;
      if (there.slice(start, end).some((card) => card.windowNote)) for (let k = start; k < end; k++) dated.add(indices[k]!);
      start = end;
    }
    indices.forEach((i) => {
      const section = resolved[i]!;
      const current = sectionPeriod(section, periods);
      const period =
        current && section.windowKey ? (
          <SectionPeriod section={section} current={current} onPick={(phrase) => onPeriod(section.windowKey!, phrase)} />
        ) : undefined;
      if (section.kind === 'metric') {
        if (!strip) {
          strip = [];
          out.push(
            <section key={`strip-${i}`} className="page-section width-full dash-strip">
              <div className="home-cards">{strip}</div>
            </section>,
          );
        }
        /* A card that throws stands as its note in the strip; its neighbours stay. */
        strip.push(
          <ErrorBoundary key={i} fallback={(note) => <div className="home-card home-card-broken">{note}</div>}>
            <Metric
              section={section}
              period={period}
              windowed={Boolean(dashboard.windows?.length) && windowNow !== null && !section.windows}
              dated={dated.has(i)}
            />
          </ErrorBoundary>,
        );
        return;
      }
      strip = null;
      const width = section.kind === 'board' ? 'full' : (section.width ?? (paired.has(i) ? 'half' : 'full'));
      let body: ReactNode;
      if (section.kind === 'note') {
        const image = section.image ? landingImage(section.image) : undefined;
        body = (
          <DashboardNote
            title={section.title}
            text={String(section.text ?? '')}
            icon={section.icon}
            action={section.action}
            variant={section.variant}
            eyebrow={section.eyebrow}
            image={image && section.image ? { src: image, alt: section.image.alt } : undefined}
          />
        );
      } else if (section.kind === 'breakdown' || section.kind === 'chart' || section.kind === 'matrix' || section.kind === 'funnel') {
        const heading = (
          <h2 className="page-section-title">
            <Mark section={section} />
            {section.title ?? untitled(section)}
          </h2>
        );
        body = (
          <>
            {period ? (
              <div className="dash-section-head">
                {heading}
                {period}
              </div>
            ) : (
              heading
            )}
            {section.kind === 'chart' ? (
              <Chart section={section} />
            ) : section.kind === 'funnel' ? (
              <FunnelSection section={section} />
            ) : section.shape === 'steps' ? (
              <StepCards section={section} />
            ) : section.kind === 'matrix' ? (
              <Matrix section={section} />
            ) : section.shape === 'bars' ? (
              <DashboardBars section={section} nothing={noGroups(section)} />
            ) : (
              <BreakdownRows section={section} />
            )}
          </>
        );
      } else if (section.kind === 'board') {
        body = <Board section={section} />;
      } else if (section.kind === 'custom') {
        body = <CustomDashSection section={section} windowNow={windowNow} picks={picks} aside={aside} />;
      } else if (section.kind === 'activity') {
        body = (
          <>
            <h2 className="page-section-title">
              <Mark section={section} />
              {section.title ?? sayCopy('latestChanges')}
            </h2>
            <ActivityFeed section={section} dashboard={dashboard.id} at={served.get(sections[i]) ?? -1} />
          </>
        );
      } else if (section.kind === 'find') {
        body = (
          <>
            {section.title ? (
              <h2 className="page-section-title">
                <Mark section={section} />
                {section.title}
              </h2>
            ) : null}
            <FindSection section={section} />
          </>
        );
      } else if (
        section.kind === 'branding' ||
        section.kind === 'integrations' ||
        section.kind === 'webhooks' ||
        section.kind === 'domains' ||
        section.kind === 'usage' ||
        section.kind === 'auditLog' ||
        section.kind === 'sso' ||
        section.kind === 'dataExport' ||
        section.kind === 'knowledge'
      ) {
        /* Alone on its page, the form is the page: the page's heading already names it, and "Branding" said twice
         read as two things. A title of its own that the page does not say is still drawn. */
        const alone = allSections(dashboard).length === 1 && (!section.title || section.title === dashboard.label);
        const isTenantApp = Boolean(tenantContextEntry());
        body = (
          <>
            {alone ? null : (
              <h2 className="page-section-title">
                <Mark section={section} />
                {section.title ??
                  (section.kind === 'branding'
                    ? sayCopy('branding')
                    : section.kind === 'integrations'
                      ? sayCopy('integrations')
                      : section.kind === 'webhooks'
                        ? sayCopy('webhooks')
                        : section.kind === 'domains'
                          ? sayCopy('domains')
                          : section.kind === 'usage'
                            ? sayCopy('usage')
                            : section.kind === 'auditLog'
                              ? sayCopy('auditLog')
                              : section.kind === 'sso'
                                ? sayCopy('sso')
                                : section.kind === 'dataExport'
                                  ? sayCopy('dataExport')
                                  : sayCopy('knowledge'))}
              </h2>
            )}
            {section.kind === 'branding' ? (
              <BrandingForm />
            ) : section.kind === 'integrations' ? (
              <IntegrationsForm {...(section.integrations ? { only: section.integrations } : {})} />
            ) : section.kind === 'webhooks' ? (
              <TenantWebhooks />
            ) : section.kind === 'domains' ? (
              <TenantCustomDomains />
            ) : section.kind === 'usage' ? (
              <TenantUsage />
            ) : section.kind === 'auditLog' ? (
              <TenantAuditLog />
            ) : section.kind === 'sso' ? (
              <TenantSso />
            ) : section.kind === 'dataExport' ? (
              <TenantDataExport />
            ) : (
              <TenantKnowledge basePath={isTenantApp ? '/api/tenant/knowledge' : '/api/assistant/knowledge'} />
            )}
          </>
        );
      } else {
        body =
          section.kind === 'command' ? <DashboardCommand section={section} /> : <List section={section} aside={aside} period={period} />;
      }
      const app = activeApp();
      const source = section.view && app ? viewRoom(app, section.view) : undefined;
      const cards = source && isListRoom(source) && source.presentation?.kind === 'cards';
      out.push(
        <SectionShell
          key={i}
          defer={!gate && section.emptyMode !== 'hide' && i >= EAGER_SECTION_COUNT}
          {...(gate ? { at: i, report: gate.report, hidden: gate.settled.has(i) } : {})}
          className={`page-section width-${width}${section.kind === 'note' ? ` dash-note${section.variant ? ` dash-${section.variant}` : ''}` : ''}${cards ? ' dash-cards-section' : ''}${section.kind === 'custom' ? ' dash-custom' : ''}`}
        >
          {/* A section that throws says so under its title; the rest of the dashboard stays. */}
          <ErrorBoundary
            fallback={(note) => (
              <>
                {section.title ? <h2 className="page-section-title">{section.title}</h2> : null}
                {note}
              </>
            )}
          >
            <AllTimeOffer.Provider value={widened(section)}>{body}</AllTimeOffer.Provider>
          </ErrorBoundary>
        </SectionShell>,
      );
    });
    return out;
  };
  if (!layout)
    return (
      <>
        {flow(
          resolved.map((_, i) => i),
          true,
        )}
      </>
    );
  const inArea = new Map<string, number[]>();
  resolved.forEach((section, i) => {
    if (section.area) inArea.set(section.area, [...(inArea.get(section.area) ?? []), i]);
  });
  const epoch = `${windowNow}|${JSON.stringify(picks)}|${JSON.stringify(periods)}`;
  return <LaidOut layout={layout} inArea={inArea} epoch={epoch} flow={flow} />;
});

/* A free-form page's block (sdk/blocks.tsx): one section, as a dashboard draws it, standing among the page's own. */
const BLOCK_DASHBOARD = { id: 'page-block', label: '', sections: [] } as unknown as DashboardDef;
const NO_PICKS: Picks = {};
const NO_SERVED: ReadonlyMap<Section, number> = new Map();
const noPeriod = () => {};

/**
 * One section drawn where a page places it: its own `page-section`, with no dashboard around it, so a page's grid
 * lays it out with its neighbours. A metric is its card in a strip of its own width (a third, unless it says).
 */
export function DashboardBlock({ section }: { section: Section }) {
  const sections = useMemo(() => [section], [section]);
  return (
    <ProblemScopeProvider>
      {section.kind === 'metric' ? (
        <section className={`page-section width-${section.width ?? 'third'} dash-strip`}>
          <div className="home-cards">
            <ErrorBoundary fallback={(note) => <div className="home-card home-card-broken">{note}</div>}>
              <Metric section={section} />
            </ErrorBoundary>
          </div>
        </section>
      ) : (
        <Sections
          dashboard={BLOCK_DASHBOARD}
          sections={sections}
          windowNow={null}
          picks={NO_PICKS}
          periods={NO_PERIODS}
          onPeriod={noPeriod}
          onAllTime={noPeriod}
          served={NO_SERVED}
        />
      )}
    </ProblemScopeProvider>
  );
}

/**
 * The sections and the reader's controls over them. The window is the
 * query grammar's own phrase, landing on every section that declared
 * `over`; a metric's `compare` is the author's chosen window and stays
 * out of the reader's — two hands on one clock would tell no time. The
 * picks are column → chosen value, landing on every section whose table
 * has the column. Both arrive from a link and every change is reported
 * the same way, so a picked board is a place worth sending someone too.
 */
export function Dashboard({
  dashboard,
  window: fromLink = null,
  picks: pickedFromLink = {},
  periods: periodsFromLink = NO_PERIODS,
  onWindow,
  onPick,
  onPeriods,
}: DashboardProps) {
  const [windowNow, setWindow] = useState<string | null>(fromLink);
  const [picks, setPicks] = useState<Picks>(pickedFromLink);
  const [periods, setPeriods] = useState<Periods>(periodsFromLink);
  /* Where each section stands among the dashboard's as it was served, before a first run is taken out below. */
  const served = useMemo(() => new Map(allSections(dashboard).map((section, at) => [section, at])), [dashboard]);
  /* What was said last, before it is drawn: a change is drawn in a transition, so a second one made meanwhile starts
     from here and not from what is still on the screen. */
  const periodsNow = useRef(periods);
  const picksNow = useRef(picks);
  const onPeriod = useMemo(
    () => (key: string, phrase: string) => {
      const next = { ...periodsNow.current, [key]: phrase };
      periodsNow.current = next;
      startTransition(() => setPeriods(next));
      onPeriods?.(next);
    },
    [onPeriods],
  );
  /* A first run leads the dashboard until its steps are done; while none is,
     it is the dashboard — charts of empty tables say nothing but "broken". */
  const firstRun = dashboard.sections.find((section) => section.kind === 'firstRun');
  const run = useFirstRun(firstRun);
  const shownDashboard = useMemo(
    () => (firstRun ? { ...dashboard, sections: dashboard.sections.filter((section) => section !== firstRun) } : dashboard),
    [dashboard, firstRun],
  );
  const onAllTime = useMemo(
    () => () => {
      startTransition(() => setWindow(null));
      onWindow?.(null);
    },
    [onWindow],
  );
  if (firstRun && run.stage === 'unknown') return <div className="page-body dash-body" aria-busy="true" />;
  if (firstRun && run.stage === 'fresh') {
    return (
      <div className="page-body dash-body">
        <FirstRun section={firstRun} done={run.done} fresh />
      </div>
    );
  }
  const lead = firstRun && run.stage === 'started' ? <FirstRun section={firstRun} done={run.done} fresh={false} /> : null;
  dashboard = shownDashboard;
  /* A period picker over figures that each say their own time moves nothing: it is drawn only where some section is
     over a date the reader's window stands on (`over`, with no periods of its own). */
  const windowMoves = Boolean(dashboard.windows?.length) && allSections(dashboard).some((one) => Boolean(one.over) && !one.windows?.length);
  const controls = windowMoves || Boolean(dashboard.filters?.length);
  return (
    <ProblemScopeProvider>
      <div>
        {lead && <div className="page-body dash-body">{lead}</div>}
        {controls && (
          <div className="dash-controls">
            {windowMoves && dashboard.windows?.length ? (
              <WindowRow
                windows={dashboard.windows}
                current={windowNow}
                onPick={(w) => {
                  startTransition(() => setWindow(w));
                  onWindow?.(w);
                }}
                ownWindow={ownWindowOf(allSections(dashboard))}
                control={dashboard.windowControl}
              />
            ) : null}
            {dashboard.filters?.length ? (
              <div className="dash-picks">
                {dashboard.filters.map((column) => (
                  <Pick
                    key={column}
                    dashboard={dashboard}
                    column={column}
                    picks={picks}
                    onChange={(c, value) => {
                      const next = { ...picksNow.current };
                      if (value === '') delete next[c];
                      else next[c] = value;
                      picksNow.current = next;
                      startTransition(() => setPicks(next));
                      onPick?.(next);
                    }}
                  />
                ))}
              </div>
            ) : null}
          </div>
        )}
        {dashboard.aside?.length ? (
          <div className="dashboard-layout page-layout">
            <div className="page-body page-main dash-body">
              <Sections
                dashboard={dashboard}
                sections={dashboard.sections}
                windowNow={windowNow}
                picks={picks}
                periods={periods}
                onPeriod={onPeriod}
                onAllTime={onAllTime}
                served={served}
              />
            </div>
            <aside className="page-body page-aside dash-body" aria-label={sayCopy('dashboardContext')}>
              <Sections
                dashboard={dashboard}
                sections={dashboard.aside}
                windowNow={windowNow}
                picks={picks}
                periods={periods}
                onPeriod={onPeriod}
                onAllTime={onAllTime}
                served={served}
                aside
              />
            </aside>
          </div>
        ) : (
          <div className={`page-body dash-body${dashboard.areas?.length ? ' dash-laid' : ''}`}>
            <Sections
              dashboard={dashboard}
              sections={dashboard.sections}
              windowNow={windowNow}
              picks={picks}
              periods={periods}
              onPeriod={onPeriod}
              onAllTime={onAllTime}
              served={served}
            />
          </div>
        )}
      </div>
    </ProblemScopeProvider>
  );
}
