/**
 * How a page's sections are laid out: which are shown in which region, and
 * how neighbors group — a run of metrics is one strip, a run of lists is a
 * tab strip whose tabs are fetched when opened, and sections named into tabs (`tab`) are one strip of
 * panels standing where the first of them stands. Each section is a Slot:
 * gated by its `when`, then handed to the module that draws its kind.
 */
import { tabMatches } from '@mistriwork/engine/shared/addressParams.js';
import { shell } from '../shellMode.js';
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { findTable } from '../core.js';
import { gatherReads } from '../readGathering.js';
import { HISTORY_TAB, isInferredPage } from '@mistriwork/engine/shared/pageModel.js';
import { tabbedSection } from '@mistriwork/engine/shared/recordReads.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { rootMatches, sectionClass, type PageDef, type PageEntry, type PageSection, type SectionPlan } from './pageModel.js';
import { PageRenderContext, inAppPage, spoken, usePageApi, type SlotProps } from './pageContext.js';
import { Loading, SectionBox, historyWord } from './PageSectionBox.js';
import { FieldsSection } from './PageFields.js';
import { DashboardNote } from './DashboardNote.js';
import type { HistoryApi } from './PageHistory.js';
import type { FlowsApi } from './PageFlows.js';
import { ListSection, RelatedCount, relatedDoor, useRelatedCounts, type Counting } from './PageRelated.js';
import { EmptyRun, useStandings } from './PageEmptyRun.js';
import { useMessageLanguage } from './useMessageLanguage.js';
import { useTabFold } from './useTabFold.js';
import { DropItem, DropMenu } from '@mistriwork/ui/DropMenu.js';
import { message } from '../messages.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { onDemand, useArrived } from './onDemand.js';
import { assertNever } from '@mistriwork/engine/shared/model.js';
import { appTargetFields } from '@mistriwork/engine/shared/appLinks.js';
import { readPageFields } from './pageFieldsRead.js';
import { pathEqualityFilter } from '../resourceRequests.js';
import { recordTabs, resourceOf } from './appRooms.js';
import type { DashboardDef } from './dashboardModel.js';

/* A record's history, fetched the first time a page holds one. */
const RecordHistory = onDemand(() => import('./PageHistory.js'), 'RecordHistory');
/* A record's flow runs, fetched the first time a page holds one. */
const RecordFlows = onDemand(() => import('./PageFlows.js'), 'RecordFlows');
/* A flow's steps drawn, fetched the first time a page holds one: no first page carries it. */
const FlowDiagram = onDemand(() => import('./PageFlowDiagram.js'), 'FlowDiagram');
/* A record's timeline, fetched the first time a page holds one: no first page carries it. */
const TimelineSection = onDemand(() => import('./PageTimeline.js'), 'TimelineSection');
/* A record page's metric, breakdown, and chart sections, fetched the first time a page holds one. */
const loadPageMetrics = () => import('./PageMetrics.js');
const MetricSection = onDemand(loadPageMetrics, 'MetricSection');
const BreakdownSection = onDemand(loadPageMetrics, 'BreakdownSection');
const ChartSection = onDemand(loadPageMetrics, 'ChartSection');

/* The page's request and its section chrome, handed to the custom section: an author's component, and the page's
   side of @mistriwork/mistri/ui with it (sdk/CustomSection.tsx), drawn through the shell's slot. */
function CustomSlot(props: SlotProps) {
  const pageApi = usePageApi();
  const { preview } = useContext(PageRenderContext);
  const { CustomSection } = shell().slots;
  return CustomSection ? <CustomSection {...props} frame={{ pageApi, preview, Loading, SectionBox }} /> : null;
}

/** One section: gated by its `when`, loading until its data is here, broken in place if it cannot run. */
function Slot(props: SlotProps) {
  const { connection } = useContext(PageRenderContext);
  const { section, base, recordKey: key, plan } = props;
  const gate = useQuery({
    queryKey: ['when', base.id, key, section.when],
    queryFn: () => rootMatches(base, key, section.when!, connection),
    enabled: Boolean(section.when),
    staleTime: 0,
  });
  if (section.when && gate.data !== true) return null;
  if (plan.error && section.kind !== 'fields') return <SectionBox section={section} body={null} foldable={false} broken={plan.error} />;
  switch (section.kind) {
    case 'fields':
      return <FieldsSection {...props} />;
    case 'metric':
      return <LazySection part={MetricSection} {...props} />;
    case 'breakdown':
      return <LazySection part={BreakdownSection} {...props} />;
    case 'chart':
      return <LazySection part={ChartSection} {...props} />;
    case 'note':
      return <NoteSection {...props} />;
    case 'timeline':
      return <LazySection part={TimelineSection} {...props} />;
    case 'history':
      return <HistorySlot {...props} />;
    case 'flows':
      return <FlowsSlot {...props} />;
    case 'diagram':
      return <DiagramSlot {...props} />;
    case 'custom':
      return <CustomSlot {...props} />;
    case 'list':
      return <ListSection {...props} />;
    default:
      return assertNever(section.kind);
  }
}

/* Waits in the section's own skeleton until an on-demand section module has landed. */
function LazySection({
  part: Part,
  ...props
}: SlotProps & { part: typeof MetricSection | typeof BreakdownSection | typeof ChartSection | typeof TimelineSection }) {
  const here = useArrived(Part);
  if (!here) return <Loading section={props.section} />;
  return <Part {...props} />;
}

/* The history section is handed the page's reads and frame, so it need not
   import them (PageHistory.tsx says why). */
function HistorySlot({ section, base, recordKey }: SlotProps) {
  const api = usePageApi() as unknown as HistoryApi;
  const { preview } = useContext(PageRenderContext);
  /* Until its module is here the section waits as its first read does, in its own skeleton. */
  const here = useArrived(RecordHistory);
  /* A record's history is the operator's, and its route is behind sign-in:
     asked for a public visitor, its 401 drew the sign-in screen over a page
     the visitor may read. The storefront leaves it out (docs/design.md). */
  if (shell().publicVisitor() && !preview) return null;
  if (!here) return <Loading section={section} />;
  return (
    <RecordHistory
      section={section}
      base={base}
      recordKey={recordKey}
      api={api}
      preview={preview}
      loading={<Loading section={section} />}
      frame={(body, broken) => <SectionBox section={section} body={body} foldable={false} broken={broken} />}
    />
  );
}

/* The flows section is handed the page's reads and frame as the history's is. Its route is the operator's too,
   behind sign-in, so a public visitor's page leaves it out. */
function FlowsSlot({ section, base, recordKey }: SlotProps) {
  const api = usePageApi() as unknown as FlowsApi;
  const { preview } = useContext(PageRenderContext);
  const here = useArrived(RecordFlows);
  if (shell().publicVisitor() && !preview) return null;
  if (!here) return <Loading section={section} />;
  return (
    <RecordFlows
      base={base}
      recordKey={recordKey}
      api={api}
      preview={preview}
      loading={<Loading section={section} />}
      frame={(body, broken) => <SectionBox section={section} body={body} foldable={false} broken={broken} />}
    />
  );
}

/* A flow's diagram reads its steps as the reader's rows, through the page's own reads, and is framed as the flows
   are. The steps table is the one the App's flows binding names for this page's table (shared/app.ts), as this
   reader's catalog has it: a reader who cannot read the steps is shown none. On a record's page it draws the
   record's run, whose route is the operator's, behind sign-in, so a public visitor's page leaves it out. */
function DiagramSlot({ section, base, recordKey }: SlotProps) {
  const api = usePageApi() as unknown as FlowsApi;
  const { preview } = useContext(PageRenderContext);
  const here = useArrived(FlowDiagram);
  const diagram = resourceOf(shell().app(), base.id)?.flowDiagram;
  if (diagram?.run && shell().publicVisitor() && !preview) return null;
  if (!here) return <Loading section={section} />;
  return (
    <FlowDiagram
      base={base}
      recordKey={recordKey}
      diagram={diagram}
      steps={diagram ? findTable(diagram.steps) : undefined}
      api={api}
      preview={preview}
      loading={<Loading section={section} />}
      frame={(body, broken) => <SectionBox section={section} body={body} foldable={false} broken={broken} />}
    />
  );
}

const noTargetLinks = () => null;

/* Bound navigation reads only its explicit, schema-visible source fields, through the page's ordinary reader. */
function NoteSection({ section, page, base, recordKey }: SlotProps) {
  useMessageLanguage();
  const api = usePageApi();
  const { connection, preview, isCurrent } = useContext(PageRenderContext);
  /* The suite's links are the App framework's (shellMode.ts `useTargetLinks`): none where the shell has none, and nothing read for them. */
  const scope = (shell().slots.useTargetLinks ?? noTargetLinks)();
  const columns = section.action && 'to' in section.action ? appTargetFields(section.action.to) : [];
  const keys = base.columns.filter((column) => column.primaryKey).map((column) => column.name);
  const readable =
    Boolean(scope) &&
    !preview &&
    columns.length > 0 &&
    columns.every((name) => base.columns.some((column) => column.name === name)) &&
    keys.length > 0 &&
    keys.every((name) => Object.hasOwn(recordKey, name) && recordKey[name] !== null && recordKey[name] !== undefined);
  const data = useQuery({
    queryKey: ['page-link-fields', scope?.owner.epoch, page.id, base.id, recordKey, columns],
    enabled: readable,
    queryFn: () =>
      readPageFields(
        {
          owner: connection ?? '',
          pageId: page.id,
          base,
          filter: pathEqualityFilter(Object.fromEntries(keys.map((name) => [name, recordKey[name]]))),
          columns,
        },
        (body) => api('/api/view/run', body),
      ),
    staleTime: 0,
  });
  const row = readable && (!isCurrent || isCurrent()) && data.data && 'view' in data.data ? data.data.rows[0] : undefined;
  return (
    <section className={sectionClass(section)}>
      <DashboardNote
        title={section.title}
        text={section.text ?? ''}
        icon={section.icon}
        variant={section.variant}
        action={preview && section.action && 'to' in section.action ? undefined : section.action}
        row={row}
      />
    </section>
  );
}

interface Shown {
  section: PageSection;
  index: number;
}
interface Tab {
  key: string | number;
  token: string;
  label: ReactNode;
  /** Folds under More before the others (useTabFold.ts): a list with no rows, kept for its Add. */
  yields?: true;
}
/** A free-form page that is a tab of this record (pages/<list view>/[id]/<tab>.page.tsx): a tab that draws itself. */
interface PageTab extends Tab {
  draw: () => ReactNode;
}
/** A strip's own tabs, then the record's page tabs after them: one strip, each panel drawn by whichever owns it. */
const withPageTabs = (tabs: Tab[], draw: (i: number) => ReactNode, pages: PageTab[] = []) => ({
  tabs: [...tabs, ...pages.map(({ key, token, label }) => ({ key, token, label }))],
  draw: (i: number) => (i < tabs.length ? draw(i) : pages[i - tabs.length].draw()),
});

/** Names across the top, one panel under them, each panel drawn the first time it is opened (or at once, where `eager`). */
export function TabStrip({
  tabs,
  name,
  entry,
  onTab,
  draw,
  scoped,
  eager = [],
  className = '',
}: {
  tabs: Tab[];
  name: string;
  entry: PageEntry;
  onTab: (tab: string | undefined) => void;
  draw: (i: number) => ReactNode;
  scoped: boolean;
  eager?: number[];
  className?: string;
}) {
  const id = useId();
  // An address says a tab as its word (appAddress.ts): matched by the token or by it.
  const asked = tabs.findIndex((tab) => tabMatches(tab.token, entry.tab));
  /* The reader's pick is held as the tab's key, not its place: a list's tab comes and goes with its `when` and its rows
     (ListTabs), and a place held across that named another tab, or none. A pick that has left falls back to the tab the
     address names, else the first one standing (a field report). */
  const [chosen, setChosen] = useState<string | number | undefined>(undefined);
  const picked = tabs.findIndex((tab) => tab.key === chosen);
  const active = picked !== -1 ? picked : asked === -1 ? 0 : asked;
  /* The tab the page opened on is seen from the start: left for another, its panel stays drawn and hidden, holding the
     page's height, so a shorter tab picked at the bottom of a phone's page does not pull the strip up under the reader. */
  const [seen, setSeen] = useState<Set<string | number>>(() => new Set(tabs[active] ? [tabs[active].key] : []));
  const drawn = { has: (i: number) => i === active || eager.includes(i) || seen.has(tabs[i]?.key) };
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  /* The tabs that do not fit go under More (useTabFold.ts); the chosen one is never among them. */
  const yields = new Set(tabs.flatMap((tab, i) => (tab.yields ? [i] : [])));
  const { strip, folded } = useTabFold(tabs.length, active, yields);
  /* A tab reached by the keyboard or picked from More may have been folded: it is focused once the fold has made room for it. */
  const focusing = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (focusing.current === undefined || folded.has(focusing.current)) return;
    buttons.current[focusing.current]?.focus();
    focusing.current = undefined;
  });
  const prewarmTab = (tab: Tab) => {
    if (tab.token === HISTORY_TAB) void RecordHistory.ready();
    else if (tab.token === 'flows') void RecordFlows.ready();
  };
  const show = (i: number) => {
    if (folded.has(i)) focusing.current = i;
    gatherReads();
    setChosen(tabs[i].key);
    setSeen((s) => new Set(s).add(tabs[i].key));
    /* Written into the address bar without re-rendering: what you are looking
       at is what a link should carry. The first tab writes nothing. */
    onTab(!scoped && i === 0 ? undefined : tabs[i].token);
  };
  return (
    <div className={`page-tabs${className}`}>
      {/* The strip is the row that is measured; the tabs are its tablist, and More stands beside them, not among them. */}
      <div className="page-tabstrip folds" ref={strip}>
        <div className="page-tablist" role="tablist" aria-label={name}>
          {tabs.map((tab, i) => (
            <button
              key={tab.key}
              type="button"
              className="page-tab"
              data-fold={i}
              data-folded={folded.has(i) ? '' : undefined}
              aria-hidden={folded.has(i) || undefined}
              role="tab"
              id={`${id}-tab-${i}`}
              aria-controls={`${id}-tabpanel-${i}`}
              aria-selected={i === active}
              tabIndex={i === active ? 0 : -1}
              ref={(el) => {
                buttons.current[i] = el;
              }}
              onPointerDown={() => prewarmTab(tab)}
              onClick={() => show(i)}
              onKeyDown={(e) => {
                const right = e.currentTarget.closest('[dir]')?.getAttribute('dir') === 'rtl' ? -1 : 1;
                const step = e.key === 'ArrowRight' ? right : e.key === 'ArrowLeft' ? -right : 0;
                const to = step ? (i + step + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
                if (to < 0) return;
                e.preventDefault();
                show(to);
                if (!folded.has(to)) buttons.current[to]?.focus();
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="page-tab-more" data-fold-more="" data-folded={folded.size ? undefined : ''} aria-hidden={!folded.size || undefined}>
          <DropMenu
            className="page-tab-more-menu"
            triggerClassName="page-tab"
            label={message('common.more')}
            popupClassName="page-actions-popup"
            align="end"
          >
            {tabs.map((tab, i) =>
              folded.has(i) ? (
                <DropItem key={tab.key} className="page-actions-item" onClick={() => show(i)}>
                  {tab.label}
                </DropItem>
              ) : null,
            )}
          </DropMenu>
        </div>
      </div>
      <div className="page-tabpanels">
        {tabs.map((tab, i) => (
          <div
            key={tab.key}
            className="page-tabpanel"
            role="tabpanel"
            id={`${id}-tabpanel-${i}`}
            aria-labelledby={`${id}-tab-${i}`}
            tabIndex={i === active ? 0 : -1}
            hidden={i !== active}
            inert={i !== active}
            aria-hidden={i !== active}
          >
            {drawn.has(i) ? draw(i) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

/** A run of lists as tabs: the names across the top, one table under them, fetched when opened. */
function ListTabs({
  items: run,
  plans,
  base,
  recordKey,
  entry,
  onTab,
  draw,
  scoped,
  counting,
  countEach,
  pages,
}: {
  items: Shown[];
  plans: SectionPlan[];
  base: TableMeta;
  recordKey: Record<string, unknown>;
  entry: PageEntry;
  onTab: (tab: string | undefined) => void;
  draw: (item: Shown) => ReactNode;
  scoped: boolean;
  /** The record whose rows each tab counts. */
  counting?: Counting;
  /** Each tab asks for its own count: the lists stand alone to the server, which composed a count for each. */
  countEach?: boolean;
  pages?: PageTab[];
}) {
  useMessageLanguage();
  const context = useContext(PageRenderContext);
  /* A list stands in a strip as it stands outside one: its `when` unmet leaves it no tab, and one that hides while empty
     has none until it has rows, unless the reader may add to it (a door is never taken away). A list the page is still
     asking about is left out until it is known, so a tab arrives rather than goes. */
  const hiding = (item: Shown) => item.section.kind === 'list' && item.section.emptyMode === 'hide';
  const standing = useStandings(run, plans, base, recordKey, hiding);
  /* One kept only for its Add is the first to wait under More, so a list with rows keeps its place in the row. */
  const forTheDoor = new Set<Shown>();
  const items = run.filter((item, i) => {
    const hides = hiding(item);
    if (standing[i] === 'gone') return false;
    if (standing[i] === 'wait') return !item.section.when && !hides;
    if (standing[i] === 'empty' && hides) {
      if (!relatedDoor(item.section, base, recordKey, { preview: context.preview, actions: context.actions }).door) return false;
      forTheDoor.add(item);
    }
    return true;
  });
  /* The token is the source's words (apps.ts keepAddresses), so an address names one tab in every language. */
  const named = (item: Shown) =>
    item.section.kind === 'history'
      ? HISTORY_TAB
      : (item.section.addressWords?.title ??
        item.section.title ??
        (findTable(item.section.from ?? '') as TableMeta | undefined)?.name ??
        item.section.from ??
        '');
  /* Asked of the whole run, not of the tabs that stand now: a list that hides while empty comes and goes with its
     rows, and the server composed one count for the run as it was written (recordReads.ts). A body that followed the
     tabs was a second request the moment one arrived. */
  const counts = useRelatedCounts(
    run.map((item) => item.section),
    counting,
    countEach,
  );
  const word = (item: Shown) =>
    item.section.kind === 'history' && item.section.title === undefined
      ? historyWord()
      : (item.section.title ?? spoken((findTable(item.section.from ?? '') as TableMeta | undefined)?.name ?? item.section.from ?? ''));
  const counted = (item: Shown) => (counting ? <RelatedCount section={item.section} counting={counting} counts={counts} /> : null);
  // Read as the strip renders: the run is still being gathered when the strip is created.
  const tabs = items.map((item) => ({
    key: item.index,
    ...(forTheDoor.has(item) ? { yields: true as const } : {}),
    token: scoped ? `section:${item.index}` : named(item),
    label: (
      <>
        {word(item)}
        {counted(item)}
      </>
    ),
  }));
  const strip = withPageTabs(tabs, (i) => draw(items[i]), pages);
  if (!strip.tabs.length) return null;
  return <TabStrip tabs={strip.tabs} name="Related lists" entry={entry} onTab={onTab} draw={strip.draw} scoped={scoped} />;
}

/** The record's sections as tabs: a panel is sections again, laid out as the page lays them out. */
function SectionTabs({
  groups,
  entry,
  onTab,
  lay,
  scoped,
  pages,
}: {
  groups: Array<{ name: string; items: Shown[] }>;
  entry: PageEntry;
  onTab: (tab: string | undefined) => void;
  lay: (items: Shown[]) => ReactNode[];
  scoped: boolean;
  pages?: PageTab[];
}) {
  useMessageLanguage();
  /* Tokened by the tab's source words (apps.ts keepAddresses): an address names one tab in every language. */
  const tabs = groups.map((group) => ({
    key: group.name,
    token: `tab:${group.items.find(({ section }) => section.addressWords?.tab)?.section.addressWords?.tab ?? group.name}`,
    label: group.name,
  }));
  /* A panel holding the record's own fields is drawn at once, hidden: those
     fields are what name the record in its head, and one row costs nothing.
     A panel of lists still costs nothing until it is opened. */
  const eager = groups.flatMap((group, i) => (group.items.some(({ section }) => section.kind === 'fields') ? [i] : []));
  const strip = withPageTabs(tabs, (i) => <div className="page-tab-sections">{lay(groups[i].items)}</div>, pages);
  return (
    <TabStrip
      tabs={strip.tabs}
      name="Record sections"
      entry={entry}
      onTab={onTab}
      scoped={scoped}
      eager={eager}
      className=" page-tabs-sections"
      draw={strip.draw}
    />
  );
}

export function Sections({
  page,
  base,
  recordKey: key,
  plans,
  entry,
  onLabel,
  onEdit,
  onTab,
  region,
  onSectionLabel,
  titleOwner,
  onTitleEditor,
  only,
}: {
  page: PageDef;
  base: TableMeta;
  recordKey: Record<string, unknown>;
  plans: SectionPlan[];
  entry: PageEntry;
  onLabel: (label: string) => void;
  onEdit: (opts?: { inPlace?: boolean }) => void;
  onTab: (tab: string | undefined) => void;
  region?: 'main' | 'aside';
  onSectionLabel: (index: number, label: string | undefined) => void;
  titleOwner?: number;
  onTitleEditor?: (index: number, render: (() => ReactNode) | undefined) => void;
  /** A part of the region, by section index: a listing draws its photos and its body as two bands (PageLayout.tsx). */
  only?: (index: number) => boolean;
}) {
  /* Hidden sections are dropped here: hiding is a layout decision, and the
     original index travels with each one, because that is what the plan is
     keyed by. */
  const shown: Shown[] = page.sections
    .map((section, index) => ({ section, index }))
    /* A record header is drawn in the head (PageHead.tsx), not where it is written. */
    .filter(
      ({ section, index }) =>
        !section.hidden &&
        (!only || only(index)) &&
        !(section.kind === 'fields' && section.presentation === 'header') &&
        (!region || (section.region ?? 'main') === region),
    );
  const firstFields = shown.find(({ section }) => section.kind === 'fields')?.index;
  /* The App's free-form pages placed as this record's tabs (pages/<list view>/[id]/<tab>.page.tsx), in the main
     column only. They join the record's first strip of tabs, its named sections' or else its lists'; a record with
     no strip gets one of its own after its sections. Each is said by its word in the address
     (/compass/accounts/13/pipeline), and is drawn the first time it is opened, as any tab is. */
  const RecordTab = shell().rooms.RecordTab;
  const app = shell().inApp() ? shell().app() : null;
  let pageTabs: PageTab[] =
    RecordTab && app && region !== 'aside' && !only
      ? recordTabs(app, base.id).map((dashboard) => ({
          key: `page:${dashboard.id}`,
          token: dashboard.page.record.tab,
          label: dashboard.label,
          draw: () => <RecordTab dashboard={dashboard as unknown as DashboardDef} recordKey={key} />,
        }))
      : [];
  /** The page tabs, handed once to the first strip that asks: no record says one of them twice. */
  const takePageTabs = (): PageTab[] | undefined => {
    if (!pageTabs.length) return undefined;
    const taken = pageTabs;
    pageTabs = [];
    return taken;
  };
  /* Only the aside's strips are scoped: the main column is the page, with or
     without an aside beside it, so its tabs keep their words in the address
     (/accounts/26/opportunities), never an index. */
  const scoped = region === 'aside';
  /* Each section stands behind its own boundary: one that throws while
     drawing says so under its heading, and the rest of the page stays. */
  const draw = (item: Shown, collapsed?: boolean, counted?: boolean | 'seen') => (
    <ErrorBoundary
      key={`${item.index}${collapsed ? '-add' : ''}`}
      fallback={(note) => <SectionBox section={item.section} body={null} foldable={false} crashed={note} />}
    >
      <Slot
        page={page}
        section={item.section}
        index={item.index}
        plan={plans.find((p) => p.index === item.index) ?? { index: item.index }}
        base={base}
        recordKey={key}
        foldable={item.section.kind === 'fields' && item.index !== firstFields && !shell().publicVisitor()}
        entry={entry}
        onLabel={region ? undefined : onLabel}
        onSectionLabel={region ? onSectionLabel : undefined}
        onEdit={onEdit}
        titleOwner={titleOwner}
        onTitleEditor={onTitleEditor}
        collapsed={collapsed}
        counted={counted}
      />
    </ErrorBoundary>
  );
  /* A sequence of sections as the page draws them. `listTabs` is off inside
     a section's tab: a strip of lists inside a strip of sections is tabs in
     tabs, so there a panel's lists stack. */
  /* An App's page is laid out as its author wrote it: lists side by side
     become a tab strip only where the page says `listTabs: true` (or names
     tabs). A strip made on its own put two half-width lists in one
     full-width box. The Workbench's pages, built from the schema or by
     drag, keep the strip unless they say `listTabs: false`. A record that has a page of the App's as a tab is the other
     case: that tab joins the first strip, so with no word from the page its lists make one, rather than stack above a
     tab standing alone at the bottom. */
  const autoTabs = inAppPage() ? page.listTabs === true || (page.listTabs === undefined && pageTabs.length > 0) : page.listTabs !== false;
  /* The page an App infers for a record counts its tabs and ends them with the history (pageAnatomy.ts); a page an
     author wrote is drawn as written. */
  const inferred = isInferredPage(page, inAppPage());
  const lay = (items: Shown[], listTabs: boolean, grouped = false): ReactNode[] => {
    /* How long the run of lists containing each section is, so a run of one
       stays a plain section: one tab is a heading with a border around it. */
    const listRuns = new Map<number, number>();
    /* A gallery is a picture, not a table: it stands on its own, never a tab.
       Nor does a list an App's author gave a width: `width: 'half'` is a
       place on the page, and a tab strip spans it whole. The Workbench's
       builder gives every list it adds a width, so there a width is not a
       placement anyone chose, and its lists keep the strip. */
    /* A list that says what it does while empty (`empty: 'hide' | 'collapse'`) is a tab like any other. The strip then
       follows the list's own answers (ListTabs): `hide` leaves no tab while it has no rows, `collapse` keeps the tab. */
    const tabbed = (section: PageSection) => tabbedSection(section, inAppPage(), inferred);
    /* Outside a strip, such a list is left out or said in one line with its neighbours (PageEmptyRun.tsx). */
    const emptyable = (section: PageSection) =>
      section.kind === 'list' && Boolean(section.emptyMode) && (section.presentation !== 'card' || section.emptyMode === 'hide');
    /* Where a tab holds nothing but such lists, it never ends up with nothing. */
    const onlyEmptyable = items.length > 0 && items.every(({ section }) => emptyable(section));
    for (let i = 0; i < items.length; i += 1) {
      if (!tabbed(items[i].section)) continue;
      let end = i;
      while (end + 1 < items.length && tabbed(items[end + 1].section)) end += 1;
      for (let at = i; at <= end; at += 1) listRuns.set(at, end - i + 1);
      i = end;
    }
    const laid: ReactNode[] = [];
    let run: Shown[] | null = null;
    let strip: Shown[] | null = null;
    let leave: Shown[] | null = null;
    items.forEach((item, i) => {
      if (item.section.kind === 'metric') {
        strip = null;
        leave = null;
        if (!run) {
          run = [];
          laid.push(<MetricRun key={`run-${i}`} items={run} draw={draw} />);
        }
        run.push(item);
        return;
      }
      run = null;
      if (listTabs && autoTabs && listRuns.has(i) && (listRuns.get(i) ?? 0) >= (pageTabs.length ? 1 : 2)) {
        if (!strip) {
          strip = [];
          laid.push(
            <ListTabs
              key={`tabs-${i}`}
              items={strip}
              plans={plans}
              base={base}
              recordKey={key}
              entry={entry}
              onTab={onTab}
              draw={draw}
              scoped={scoped}
              counting={inferred ? { base, recordKey: key } : inAppPage() ? { base, recordKey: key, seen: true } : undefined}
              /* A strip the record's page tabs made, on a page that did not ask for one: the server stood these
                 lists alone and composed a count to each (recordReads.ts), so each is asked as it was composed. */
              countEach={!inferred && page.listTabs !== true}
              pages={grouped ? undefined : takePageTabs()}
            />,
          );
        }
        strip.push(item);
        leave = null;
        return;
      }
      strip = null;
      if (emptyable(item.section)) {
        if (!leave) {
          leave = [];
          laid.push(
            <EmptyRun
              key={`empty-${i}`}
              items={leave}
              plans={plans}
              base={base}
              recordKey={key}
              draw={draw}
              rescue={grouped && onlyEmptyable}
            />,
          );
        }
        leave.push(item);
        return;
      }
      leave = null;
      /* A related list alone says its count in its head, as it would on its tab: on an inferred page where it would
         have been a tab, and on a page an author wrote wherever it stands ("Charges 7"). */
      laid.push(
        draw(
          item,
          false,
          item.section.kind !== 'list'
            ? false
            : inferred
              ? Boolean(listTabs && autoTabs && tabbed(item.section))
              : inAppPage()
                ? 'seen'
                : false,
        ),
      );
    });
    return laid;
  };
  /* Sections named into tabs: one strip per region, standing where the first
     of them stands, its tabs in the order their names first appear. The
     sections without a tab keep their order around it. One name alone is no
     strip — the parser refuses it, and a hidden section can still leave one —
     so its sections are drawn as they are. */
  const groups: Array<{ name: string; items: Shown[] }> = [];
  for (const item of shown) {
    const name = item.section.tab;
    if (!name) continue;
    const group = groups.find((g) => g.name === name);
    if (group) group.items.push(item);
    else groups.push({ name, items: [item] });
  }
  if (groups.length < 2) {
    const laid = lay(shown, true);
    const own = takePageTabs();
    if (own)
      laid.push(
        <TabStrip key="page-tabs" tabs={own} name="Record pages" entry={entry} onTab={onTab} scoped={scoped} draw={(i) => own[i].draw()} />,
      );
    return <>{laid}</>;
  }
  const first = shown.findIndex((item) => item.section.tab);
  const pages = takePageTabs();
  return (
    <>
      {lay(shown.slice(0, first), true)}
      <SectionTabs groups={groups} entry={entry} onTab={onTab} scoped={scoped} lay={(items) => lay(items, false, true)} pages={pages} />
      {lay(
        shown.slice(first).filter((item) => !item.section.tab),
        true,
      )}
    </>
  );
}

/** A run of metrics is one item, not several: a strip with a line of its own. */
function MetricRun({ items, draw }: { items: Shown[]; draw: (item: Shown) => ReactNode }) {
  return <div className="page-metric-row">{items.map(draw)}</div>;
}
