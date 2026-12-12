/**
 * Dashboard view, dashboard section, free-form page manifest, and section-key
 * allowlist types and enumerations shared by `appModel.ts`, dashboard parsers,
 * and schema tests.
 *
 * Leaf module: imports only `appAuthModel.ts` and engine shared types, never
 * `appModel.ts`.
 */
import type { SectionWidth } from '@mistriwork/engine/shared/page.js';
import type { TableSizing } from '@mistriwork/engine/shared/tableSizing.js';
import type { AppIconName } from '@mistriwork/engine/shared/appIcons.js';
import { CHART_SHAPES, type FigureFormat } from '@mistriwork/engine/shared/model.js';
import type { AppListEmpty } from '@mistriwork/engine/shared/listPresentations.js';
import type { FunnelStage } from '@mistriwork/engine/shared/funnel.js';
import type { AppFirstRunStep, LandingImage, ServedDashboardView } from '@mistriwork/engine/shared/servedApp.js';
import type { AppRealm } from './appAuthModel.js';

/**
 * One section of a dashboard: a rootless metric, breakdown or rows of a table, narrowed by a
 * query, laid out with the page sections' widths. What a page composes
 * about one record, a dashboard composes about the whole table.
 */
/** A metric's goal read from data: a measure over a table and a query, the metric's own three words.
    Resolved: `table` is the table id (the metric's when unwritten), `measure` the metric's when unwritten. */
export interface DashTarget {
  table: string;
  query?: string;
  measure: string;
  /** A breakdown's: the target table's column whose value matches each group's key (G76). */
  by?: string;
  /** A breakdown's: the target table's date column the reader's window narrows, as the section's `over`. */
  over?: string;
  /** A whole (`targetWhole`): the goal's query without the author's own window phrase, so the reader's window replaces
      it as it does the metric's (dashboardAsks.ts, windowed). */
  windowBase?: string;
}

/** One resource an activity section reads: its mark, and its word in the feed where not its noun. */
export interface AppActivityResource {
  icon?: AppIconName;
  label?: string;
}

export interface AppDashSection {
  sizing?: TableSizing;
  /** A rows section: the shown column a row is titled by, in place of the record's name (a list view's `primary`). */
  primary?: string;
  /** A rows section's guidance when it has no row: what belongs there, and where to start. */
  empty?: AppListEmpty;
  /** Authored `empty: 'hide'` (a metric takes none): the section is left out of the dashboard while it has nothing. */
  emptyMode?: 'hide';
  /** Served only, never authored: a rows section that reads its rows and no total (the overview's, appOverview.ts). */
  counted?: false;
  kind:
    | 'metric'
    | 'breakdown'
    | 'rows'
    | 'chart'
    | 'note'
    | 'matrix'
    | 'funnel'
    | 'board'
    | 'firstRun'
    | 'custom'
    | 'activity'
    | 'find'
    | 'branding'
    | 'integrations'
    | 'webhooks'
    | 'domains'
    | 'usage'
    | 'auditLog'
    | 'sso'
    | 'dataExport'
    | 'knowledge'
    | 'command';
  /** command: the command its button runs, one that names no record and needs no input (appDashSections.ts). */
  command?: string;
  /** command: the button's words; the command's own name where not said. */
  label?: string;
  /** find: the resources one box searches by their records' names (config `resources`), served as table ids. */
  searched?: string[];
  /** integrations: the ones the settings form shows, by name, in this order (config `integrations`); every one without it. */
  integrations?: string[];
  /** find: the box's words before anything is typed. */
  placeholder?: string;
  /** activity: the resources whose record history the feed reads, each with its mark and, where the
      resource's noun is not what the feed should call it, its word. Each keeps a history, as a page's
      `history()` makes its resource keep one. */
  resources?: Record<string, AppActivityResource>;
  /** custom: the author's component (appComponents.ts). */
  component?: import('@mistriwork/engine/shared/appComponents.js').ComponentDecl;
  /** custom: its named reads of rows (config `rows`), each a rows section's words. */
  reads?: Record<string, import('@mistriwork/engine/shared/appComponents.js').DashCustomRead>;
  /** custom: its named aggregate reads (config `totals`), each a metric or breakdown in all but drawing. */
  aggregates?: Record<string, import('@mistriwork/engine/shared/appComponents.js').DashCustomTotal>;
  /** custom: its props, checked against the declaration, defaults filled. */
  props?: Record<string, unknown>;
  title?: string;
  /** firstRun: what a new App asks of its first reader, in order — each a list view to add the first
      record to. Served with each view's table, which says whether the step is done (it has a row). */
  steps?: AppFirstRunStep[];
  /** Every kind but a note is about a table. */
  table?: string;
  /** note: the words. Plain text; blank lines separate paragraphs. */
  text?: string;
  /** A curated mark: above a note's guidance, or in any other section's
      heading row, beside its title (a metric's label, a chart's, a list's). */
  icon?: AppIconName;
  /** note: one link to one of the App's rooms: a list, a dashboard or a signed-in form view (appDestinations.ts). */
  action?: import('@mistriwork/engine/shared/appLinks.js').AppLinkAction;
  /** note: 'quiet' or 'callout'; a banner (`banner()`, the dashboard's introduction, dressed by the look's `banner`
      recipe) is served as a note of variant 'banner'. */
  variant?: 'quiet' | 'callout' | 'banner';
  /** A banner's short tag over the title. */
  eyebrow?: string;
  /** A banner's picture, one row of a file resource. */
  image?: LandingImage;
  /** The query language, without the leading table name. */
  query?: string;
  /** metric: the breakdown grammar's words — "count", "sum amount as pipeline". */
  measure?: string;
  /** metric: a second query for the same measure; the card shows the delta. Unsaid with an `over`, the period before
      the window (app.ts, `followsClock`). */
  compare?: string;
  /** metric: which way is good news, so the delta can say so — a fall in
      "won" is bad, a fall in "overdue" is good, and the card cannot know
      without being told. Absent means the delta stays neutral. */
  better?: 'up' | 'down';
  /** metric: draw the measure's last twelve months inside the card while no window stands. Needs `over`. A windowed
      metric draws its trend across the window unless this is false (dashboardTrend.ts, sparkText). */
  spark?: boolean;
  /** metric, breakdown, chart and matrix: the measure counts a currency's minor units (cents), said in its major unit.
      Money where `format` is unsaid; for a measure whose column has no money rule to say so (a component's). */
  minor?: true;
  /** metric, breakdown, chart and matrix: how its figures are said where the measure is not one column's (a computed
      or averaged one has no display rule): percent — the figure is 0–100, said with % — number, money in the
      App's currency, or duration — the figure is seconds, said as "10h 2m". */
  format?: FigureFormat;
  /** metric, breakdown, chart and matrix: a word said after each figure ("days", "/mo"). */
  unit?: string;
  /** metric: money said exact, to the currency's minor digits at any size (the default: a balance is read to the
      cent), or `compact` from a thousand ("$28.1K"), for a revenue card glanced at. */
  figure?: 'exact' | 'compact' | 'whole';
  /** metric and chart: a goal — a meter and the share reached on a card, a
      rule in the ink on a line or stacked bars. Never on a donut, which has
      no scale to rule. A metric's goal may be read from data: a second
      measure, said in the metric's own words (DashTarget). */
  target?: number | DashTarget;
  /** A metric whose data `target` counts the same measure over the same table with no more conditions: the target is
      the whole this figure is a share of, said "118 of 159 (74%)" rather than as a goal (resolveDashboard). */
  targetWhole?: true;
  /** breakdown/chart: what to group by — "status", "month opened_on". A chart may say "auto created_at": the unit then
      follows the window and the data (autoBucket.ts). */
  by?: string;
  /** funnel: the stages a row passes in order, 2 to 8 (funnel.ts). */
  stages?: FunnelStage[];
  /** board: ordered subset of exact lane values (1..8). Omit to discover lanes. */
  lanes?: string[];
  /** chart: how it draws. A line wants a bucketed by; bars, a bucketed by or
      categories, one series with the current bar marked; a donut, categories;
      stacked bars, a two-key by — a bar per group of the first, divided by the second.
      scatter: a dot per group of a one-key by, placed by `x` across and `measure` up; heatmap: a two-key by
      as a grid of cells shaded by the measure; waterfall: a one-key by's values as rises and falls from zero to
      a total; treemap: a one-key by's groups as tiles sized by the measure.
      breakdown: "bars" (the default), or "steps": a card per value of the column, in its order, joined by arrows. */
  shape?: 'line' | 'bar' | 'donut' | 'stacked' | 'scatter' | 'heatmap' | 'waterfall' | 'treemap' | 'bars' | 'steps';
  /** chart, a scatter: the measure that places each dot across, in the breakdown grammar's words ("count"). */
  x?: string;
  /** breakdown, steps: a line under a step, by the value it counts. */
  notes?: Record<string, string>;
  /** chart, a line: "smooth" draws a monotone curve through the points (it never overshoots one). */
  curve?: 'smooth' | 'straight';
  /** chart, a donut: what the figure in its middle counts — "Total visitors" — said under it. */
  total?: string;
  /** chart: the drawing's height in CSS pixels (120 or more). Absent means
      a third of the width, capped — a sparse series on a wide screen is
      better short. */
  height?: number;
  /** The date column the dashboard's time window narrows this section by.
      Absent means the window passes this section over. */
  over?: string;
  /** The section's own windows, in the query grammar's words: the reader picks this section's period in
      its heading, apart from the dashboard's, and the first is where it starts. Needs `over`. */
  windows?: string[];
  /** Served, never authored: the section's name in the address when it has its own windows —
      `?period.lines-moved-by-day=last-7-days` — the slug of its title, one per dashboard. */
  windowKey?: string;
  /** An embed: the list works as its room does — its search, its filters and, for a reader offered one,
      its selection and bulk actions — rather than drawing read-only. */
  interactive?: true;
  /**
   * Served, never authored: the query with its own `over = last N …` phrase
   * removed, for the reader's window to stand in its place. A reader picking
   * "last 12 months" on a metric authored `close_date = last 90 days` means
   * twelve months, not the ninety days the two windows have in common.
   */
  windowBase?: string;
  /**
   * Served, never authored: the compare was derived from "previous period",
   * so the client may re-derive it against the reader's window — `last 30
   * days` picked means `previous 30 days` compared — instead of comparing the
   * reader's window with the author's.
   */
  comparePeriod?: boolean;
  /** rows: columns, label paths welcome. */
  show?: string[];
  /** rows: column path → the app's word for it, for the show entries that
      carried a label. Served beside `show`, which stays the bare paths the
      query is built from. */
  labels?: Record<string, string>;
  /** rows: query-bar text. */
  sort?: string;
  limit?: number;
  width?: SectionWidth;
  /** The area of the dashboard's `layout` this section stands in. Absent without a layout; every section names one with it. */
  area?: string;
  /** An embed (`{ kind: 'view' }`): the key of the list view this section
      draws, whose room its "open →" opens. A metric: the key of the list view
      over its own table that the card opens, narrowed by the metric's query. A breakdown, chart, matrix or funnel: the list its
      groups (a funnel's stages) open (`to`); absent, the one list over its table that the reader is served. Absent on every other section. */
  view?: string;
  /** A metric, breakdown, chart, matrix or funnel whose authored `to` is false: its card or its groups are text, not doorways. */
  noDrill?: true;
}

/** Declarative single-record binding (`definePage({ record: { from, param?, show?, include? } })`). */
export interface AppPageRecordQuery {
  readonly from: string;
  readonly param: string;
  readonly show?: readonly string[];
  readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
}

/** One declarative collection query (`definePage({ rows: { from, ... } })` or one entry of a named `rows` map). */
export interface AppPageRowsEntry {
  readonly from: string;
  readonly where?: Readonly<Record<string, unknown>>;
  readonly dynamicWhere?: true;
  readonly query?: string;
  readonly show?: readonly string[];
  readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
  readonly sort?: string;
  readonly limit?: number;
}

/** Declarative collection binding: a single query (`{ from, ... }`) or a named map (`{ kind: 'map', queries }`). */
export type AppPageRowsQuery = AppPageRowsEntry | { readonly kind: 'map'; readonly queries: Readonly<Record<string, AppPageRowsEntry>> };

/** Where a page that is a record's tab is drawn. */
export interface AppPageRecord {
  view: string;
  table: string;
  tab: string;
}

/** What a free-form page declares it reads, runs, keeps in its address and loads: its manifest, held to on both sides. */
interface AppPageManifest {
  reads: string[];
  /** What it reads only with `optional: true`: no part of who is offered it; a reader not granted one is answered `refused`. */
  optionalReads?: string[];
  commands: string[];
  /** The fixed actions it runs on what it reads; left out when it runs none. */
  actions?: string[];
  params: string[];
  /** The loader whose result is the page's `data`. */
  loader?: string;
  /** More loaders the page runs by name, beside `loader` (`useLoader`): the page's allowlist is both. */
  loaders?: string[];
  /** Served, never authored: the address parameters each of its loaders says it reads (`defineLoader({ params })`),
      by loader, so the page asks one again only when a parameter it reads moves (pageLoaderCheck.ts). */
  loaderParams?: Record<string, string[]>;
  /** The App's form views it opens (`page.useForm`); left out when it opens none. */
  forms?: string[];
  public?: true;
  /** True when this page is opened via a capability link (`resources.<r>.links.<name>.page`). */
  capability?: true;
  /** Optional ISR / CDN caching policy on a public free-form page (Preview). */
  cache?: import('./appPublicCache.js').AppPublicCache;
  /** Optional static SEO and JSON-LD overrides on a public free-form page (Preview). */
  seo?: import('./appPublicCache.js').AppPageSeo;
  /** True when the page declares a dynamic `seo: ({ data, params }) => ({ ... })` function resolved from its loader during SSR (Preview). */
  dynamicSeo?: true;
  /** Render mode on a free-form page: `'stream'` (default SSR + Suspense for public and signed-in), `'static'` (zero-JS public SSR), or `'client'` (SPA-only opt-out; Preview). */
  render?: import('./appPublicCache.js').PageRenderMode;
  /** Nested layouts (`pages/_layout.tsx`, `pages/<dir>/_layout.tsx`) wrapping this page outer-to-inner (Preview). */
  layouts?: import('@mistriwork/engine/shared/appComponents.js').ComponentDecl[];
  /** Declarative single-record (+ joined parent/child includes) binding resolved during SSR and client navigation (Preview). */
  recordQuery?: AppPageRecordQuery;
  /** Declarative collection binding (`definePage({ rows })`) preloaded during SSR and client navigation (Preview). */
  rowsQuery?: AppPageRowsQuery;
  /** A record's tab (`pages/accounts/[id]/map.page.tsx`): the list view whose records it is under, their table, and its word
      after the record's address (`/compass/accounts/13/map`). Such a page has no address or menu entry of its own. */
  record?: AppPageRecord;
}

/** A view that is a screen, not a table: a named set of sections, keyed in
    `AppDef.views` by its view key. Its address is `dash-<key>`, the page
    token it rides. The payload serves the same shape resolved against a
    catalog (resolveViews): sections with resolved table ids, or a reason. */
export interface AppDashboardView extends ServedDashboardView {
  label: string;
  /** Its address after the App's, when not its key. */
  path?: string;
  /** The words over the sections, when not its label (which the menu and the tab keep): "Hello, {me.name}".
      `{me.name}` is the signed-in reader's name, said by the server (appGreeting.ts). */
  heading?: string;
  /** `heading: false`: the title is not drawn, and stays for a screen reader. */
  headingHidden?: true;
  /** `head: 'compact'`: the title alone on one line with its verbs, no intro; `head: false` is served as `own`, a page
      that draws its own head (appViews.ts parseHead). */
  head?: 'compact' | 'own';
  /** `layout: 'bare'` (a free-form page): no sidebar and no top bar, the page's component owns the whole window; its title
      stays for a screen reader and the tab (appViews.ts). */
  layout?: 'bare';
  /** `viewport: 'fixed'` (a free-form page): lock html/body and the room container to 100dvh with no outer browser scrollbars (for full-bleed IDEs/workbenches). */
  viewport?: 'fixed';
  /** A short plain-text introduction shown under the dashboard heading; it may greet `{me.name}` too. */
  description?: string;
  /** The menu's mark for it, one of the App icons (appIcons.ts). */
  icon?: AppIconName;
  /** With the platform realm, whose context the dashboard serves; its menu group's by default. */
  realm?: AppRealm;
  /** The roles that may open it (a room's too), beside its tables' grants (appViewRoles.ts). */
  roles?: string[];
  sections: AppDashSection[];
  /** An independent right-hand flow on wide screens; stacks below the main flow when narrow. */
  aside?: AppDashSection[];
  /** The sections placed on a grid: one string per row, each the same 1 to 4 space-separated cells, a cell an area's
      name (a section's `area`) or `.` for none. An area covering cells in two rows spans them; sections in one area stack
      in source order. Never with an `aside`. */
  areas?: string[];
  /** The time windows offered when any section declares `over`, in the
      query grammar's own words. Default: last 30 days / 90 days / 12 months,
      served filled in whenever any section has `over`, so the client never
      re-declares the default list. */
  windows?: string[];
  /** The window the dashboard opens on, one of `windows`; unsaid, it opens on all time. An address's `?period=` wins. */
  window?: string;
  /** How the window is picked: "segmented", a button per window (the default), or "button", one date-range button —
      the calendar, the dates the window covers, a menu of the windows — where the control row is tight. */
  windowControl?: 'segmented' | 'button';
  /**
   * Pick-filters: column names offered as selectors in the control row.
   * A pick narrows every section whose table has the column — a
   * vocabulary column becomes its values, a whole single-column
   * reference becomes the records it points at, said by name.
   */
  filters?: string[];
  /** Whether the view carries a Favorites star. Opt-in. */
  favorite?: true;
  /**
   * A free-form page (`definePage` in `pages/*.page.tsx`): the one custom
   * section drawing the whole page, the resources it reads — a reader who
   * cannot read one is not served the page — the commands it runs, the
   * address parameters it keeps its place in and the loader that reads for
   * it on the server.
   */
  page?: AppPageManifest;
  /** Never authored: the overview an App that names no `home` starts on (appOverview.ts). Its sections are drawn from
      each reader's own catalog when the App is served; parsed, it has none. */
  overview?: true;
  /** Served, never authored: the first problem, for the screen; `errors` has all of them. */
  error?: string;
  errors?: string[];
}

/* The enumerations the parsers check against, exported so the JSON schema is
   pinned to them (test/schema.test.ts) instead of repeating them by hand. */
export const DASH_KINDS = [
  'metric',
  'breakdown',
  'rows',
  'chart',
  'note',
  'banner',
  'matrix',
  'funnel',
  'board',
  'firstRun',
  'custom',
  'activity',
  'find',
  'branding',
  'integrations',
  'webhooks',
  'domains',
  'usage',
  'auditLog',
  'sso',
  'dataExport',
  'knowledge',
  'command',
] as const;

/** A dashboard's charts draw these as well; a record page's chart keeps to CHART_SHAPES. */
export const DASH_CHART_SHAPES = [...CHART_SHAPES, 'scatter', 'heatmap', 'waterfall', 'treemap'] as const;
export const BETTER = ['up', 'down'] as const;

/** The windows offered when a dashboard declares none of its own. */
export const DEFAULT_WINDOWS = ['last 30 days', 'last 90 days', 'last 12 months'];

/** The keys each authored section kind takes. Anything else is refused by
    name. Exported so the JSON schema's per-kind objects are pinned to it. A
    board's card is `primary` plus `lines` (the one card vocabulary); it is
    read into the section's `show`. A board takes no `width`: its lanes
    always have the dashboard's whole width. A `segment` is read before the
    section is (appSegments.ts unfoldSegments), as its word in `query`. */
/** Per authored kind: a `banner` is served as a note, so it is a key here and not a kind of the served section. */
export const SECTION_KEYS: Record<AppDashSection['kind'] | 'banner', readonly string[]> = {
  metric: [
    'kind',
    'area',
    'title',
    'icon',
    'from',
    'query',
    'segment',
    'measure',
    'compare',
    'better',
    'spark',
    'over',
    'windows',
    'width',
    'target',
    'to',
    'minor',
    'format',
    'unit',
    'figure',
  ],
  breakdown: [
    'kind',
    'area',
    'title',
    'icon',
    'from',
    'query',
    'segment',
    'measure',
    'by',
    'shape',
    'notes',
    'over',
    'windows',
    'limit',
    'width',
    'minor',
    'format',
    'unit',
    'target',
    'to',
    'empty',
  ],
  chart: [
    'kind',
    'area',
    'title',
    'icon',
    'from',
    'query',
    'segment',
    'measure',
    'x',
    'by',
    'shape',
    'curve',
    'total',
    'sort',
    'over',
    'windows',
    'limit',
    'width',
    'height',
    'target',
    'minor',
    'format',
    'unit',
    'to',
    'empty',
  ],
  funnel: ['kind', 'area', 'title', 'icon', 'from', 'query', 'segment', 'stages', 'over', 'windows', 'width', 'to', 'empty'],
  matrix: [
    'kind',
    'area',
    'title',
    'icon',
    'from',
    'query',
    'segment',
    'measure',
    'by',
    'over',
    'windows',
    'width',
    'minor',
    'format',
    'unit',
    'to',
    'empty',
  ],
  rows: [
    'kind',
    'area',
    'title',
    'icon',
    'from',
    'query',
    'segment',
    'show',
    'primary',
    'sort',
    'limit',
    'over',
    'windows',
    'width',
    'sizing',
    'empty',
  ],
  board: ['kind', 'area', 'title', 'icon', 'from', 'query', 'segment', 'by', 'lanes', 'primary', 'lines', 'sort', 'limit', 'over', 'empty'],
  note: ['kind', 'area', 'title', 'text', 'icon', 'action', 'width', 'variant'],
  banner: ['kind', 'area', 'title', 'text', 'icon', 'action', 'width', 'eyebrow', 'image'],
  firstRun: ['kind', 'area', 'title', 'description', 'steps'],
  custom: ['kind', 'area', 'title', 'width', 'component', 'rows', 'figures', 'props'],
  activity: ['kind', 'area', 'title', 'icon', 'resources', 'limit', 'width'],
  find: ['kind', 'area', 'title', 'icon', 'resources', 'placeholder', 'width'],
  branding: ['kind', 'area', 'title', 'icon', 'width'],
  integrations: ['kind', 'area', 'title', 'icon', 'width', 'integrations'],
  webhooks: ['kind', 'area', 'title', 'icon', 'width'],
  domains: ['kind', 'area', 'title', 'icon', 'width'],
  usage: ['kind', 'area', 'title', 'icon', 'width'],
  auditLog: ['kind', 'area', 'title', 'icon', 'width'],
  sso: ['kind', 'area', 'title', 'icon', 'width'],
  dataExport: ['kind', 'area', 'title', 'icon', 'width'],
  knowledge: ['kind', 'area', 'title', 'icon', 'width'],
  command: ['kind', 'area', 'title', 'description', 'icon', 'command', 'label', 'width'],
};

/** The keys a dashboard's embed of a list view takes (`{ kind: 'view', view }`). */
export const VIEW_SECTION_KEYS = [
  'kind',
  'view',
  'area',
  'title',
  'icon',
  'width',
  'listTab',
  'limit',
  'over',
  'windows',
  'interactive',
  'empty',
] as const;
