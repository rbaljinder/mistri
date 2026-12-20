/**
 * Dashboard view and section parsing for App manifests: parses `dashboard` views,
 * their `sections` and `aside` entries, embedded list views (`embed`), and a list
 * view's `summary` metric strip. Split from `appViews.ts` to keep view-level
 * orchestration and list parsing separate from dashboard section validation.
 */
import { namesTab, tabKey } from '@mistriwork/engine/shared/addressParams.js';
import { parseIcon } from '@mistriwork/engine/shared/appIcons.js';
import { parseAppLinkAction } from '@mistriwork/engine/shared/appLinks.js';
import { headingOf } from '@mistriwork/engine/shared/appNoun.js';
import { autoKeyOf } from '@mistriwork/engine/shared/autoBucket.js';
import { isAreaName } from '@mistriwork/engine/shared/dashLayout.js';
import { parseListEmpty } from '@mistriwork/engine/shared/listEmpty.js';
import {
  FIGURE_FORMATS,
  FIGURE_FORMAT_WORDS,
  allowKeys,
  humanName,
  isRecord,
  keyHomesOf,
  optionalText,
} from '@mistriwork/engine/shared/model.js';
import { WIDTHS, type SectionWidth } from '@mistriwork/engine/shared/page.js';
import { andQuery, splitClauseTail } from '@mistriwork/engine/shared/query.js';
import { unknownKey } from '@mistriwork/engine/shared/suggest.js';
import { parseTableSizing } from '@mistriwork/engine/shared/tableSizing.js';
import { parseRoutePath } from './appAddress.js';
import {
  embedInteractive,
  firstRunSection,
  integrationNames,
  nameSectionWindows,
  parseActivitySection,
  parseCommandSection,
  parseCustomDashSection,
  parseFindSection,
  parseSectionWindows,
} from './appDashSections.js';
import { conditionsOnly, parseAreas, parseChartShape, parseFunnelStages, parseNoteBanner, parseStepsShape } from './appDashShapes.js';
import { checkGreeting } from './appGreeting.js';
import {
  BETTER,
  DASH_CHART_SHAPES,
  DASH_KINDS,
  DEFAULT_WINDOWS,
  SECTION_KEYS,
  VIEW_SECTION_KEYS,
  parseRealm,
  type AppDashSection,
  type AppDashboardView,
  type DashTarget,
} from './appModel.js';
import { favoriteFlag, parseHead } from './appPageViews.js';
import { AppProblems, gather } from './appProblems.js';
import { checkDeclaredResource, checkResourceSlot, type ParsedData } from './appResourceBlocks.js';
import { parseShow } from './appViewPresentations.js';
import type { ParsedView } from './appViews.js';
import { PREVIOUS_PERIOD } from './dashWindow.js';
import {
  CUSTOM_SECTION_RENAMED,
  DASHBOARD_VIEW_RENAMED as DASHBOARD_VIEW_RENAMES,
  METRIC_SECTION_RENAMED,
  VIEW_SECTION_RENAMED,
  renamedMessages,
} from './renamedWords.js';

export interface DashboardView {
  kind: 'dashboard';
  key: string;
  at: string;
  view: AppDashboardView;
  /** Every table a section reads, embeds included: what a home rule's roles must read. */
  tables: string[];
  embeds: string[];
}

const DASHBOARD_VIEW_RENAMED = renamedMessages(DASHBOARD_VIEW_RENAMES);
const VIEW_SECTION_REFUSED = renamedMessages(VIEW_SECTION_RENAMED);

export const DASHBOARD_VIEW_KEYS = [
  'kind',
  'label',
  'path',
  'heading',
  'head',
  'description',
  'icon',
  'from',
  'sections',
  'aside',
  'areas',
  'windows',
  'window',
  'windowControl',
  'filters',
  'favorite',
  'roles',
] as const;

/** Keys a dashboard section kind took under another name, with what they are now. */
const RENAMED_SECTION_KEYS: Record<string, Record<string, string>> = {
  metric: renamedMessages(METRIC_SECTION_RENAMED),
  custom: renamedMessages(CUSTOM_SECTION_RENAMED),
};

/** A section kind as a noun: "a metric", "a rows section" — "a rows" is not English. */
const sectionWord = (kind: string) => (kind === 'rows' ? 'rows section' : kind);

/** What a list that names nothing is called: its records, several of them, as the resource's noun says, else its table's name. */
function listLabel(table: string, data: ParsedData): string {
  const noun = data.resources?.[table]?.noun;
  return noun ? headingOf(noun.many) : humanName(table);
}

/** A dashboard section's captions: the resource's word for each shown column it has one for. */
function labelsFor(show: readonly string[] | undefined, labels: Record<string, string> | undefined): Record<string, string> | undefined {
  const named = (show ?? []).filter((column) => labels !== undefined && Object.hasOwn(labels, column));
  return named.length ? Object.fromEntries(named.map((column) => [column, labels![column]])) : undefined;
}

/** The target's standing filter stays ahead of a metric's own refinement,
    both when parsed and when its compare/window is derived (app.ts). */
export function metricCohortQuery(standingQuery: string | undefined, refinement: string | undefined): string | undefined {
  const standing = andQuery(splitClauseTail(standingQuery ?? '').head);
  const own = andQuery(splitClauseTail(refinement ?? '').head);
  // A normalized section may be parsed again. Only a whole leading
  // conjunction counts as already scoped; an `or` is bracketed above.
  return (standing && own !== standing && !own.startsWith(`${standing} and `) ? andQuery(standing, own) : own) || undefined;
}

export function parseDashboardView(
  v: Record<string, unknown>,
  key: string,
  at: string,
  data: ParsedData,
  views: ReadonlyMap<string, ParsedView>,
  signsIn: boolean,
): DashboardView {
  allowKeys(v, [...DASHBOARD_VIEW_KEYS, 'realm'], at, DASHBOARD_VIEW_RENAMED);
  if (typeof v.label !== 'string' || !v.label.trim()) throw new Error(`${at} is a dashboard and has no "label".`);
  /* A dashboard-level "from" is the sections' default — a board over one
     table should not repeat its name six times. A section that names its
     own still wins. */
  const description = optionalText(v, 'description', at);
  /* The words over the sections when they are not the menu's: "Hello, {me.name}". */
  /* false: the title is not drawn (it stays for a screen reader); the menu and the tab keep the label. */
  const heading = v.heading === false ? undefined : optionalText(v, 'heading', at);
  checkGreeting(heading, `${at}, "heading"`, signsIn);
  checkGreeting(description, `${at}, "description"`, signsIn);
  const table = optionalText(v, 'from', at);
  if (table) {
    checkResourceSlot(table, `${at}, "from"`, data);
    checkDeclaredResource(table, `${at}, "from"`, data);
  }
  if (
    v.windows !== undefined &&
    (!Array.isArray(v.windows) || !v.windows.length || v.windows.some((w) => typeof w !== 'string' || !w.trim()))
  ) {
    throw new Error(`${at} has "windows" that are not a list of phrases like "last 30 days".`);
  }
  /* The window it opens on, one of the windows it offers; an address's `?period=` still wins. */
  const offered = ((v.windows as string[] | undefined) ?? DEFAULT_WINDOWS).map((w) => w.trim().replace(/\s+/g, ' '));
  const opensOn = typeof v.window === 'string' ? v.window.trim().replace(/\s+/g, ' ') : undefined;
  if (v.window !== undefined && (!opensOn || !offered.includes(opensOn)))
    throw new Error(
      `${at} has a "window" of ${JSON.stringify(v.window)}, which is not one of the windows it offers: ${offered.map((w) => JSON.stringify(w)).join(', ')}.`,
    );
  if (v.windowControl !== undefined && v.windowControl !== 'segmented' && v.windowControl !== 'button')
    throw new Error(`${at} has a "windowControl" of ${JSON.stringify(v.windowControl)}. Use "segmented" or "button".`);
  if (v.filters !== undefined && (!Array.isArray(v.filters) || v.filters.some((f) => typeof f !== 'string' || !f.trim()))) {
    throw new Error(`${at} has "filters" that are not a list of column names.`);
  }
  if (!Array.isArray(v.sections)) throw new Error(`${at} needs "sections": a list of at least one section.`);
  if (v.aside !== undefined && !Array.isArray(v.aside)) throw new Error(`${at} has an "aside" that is not a list of sections.`);
  const embeds: string[] = [];
  const sections = parseDashSections(v.sections, at, table, data, views, embeds);
  const aside = Array.isArray(v.aside) ? parseDashSections(v.aside, `${at}, "aside"`, table, data, views, embeds, true) : undefined;
  nameSectionWindows([...sections, ...(aside ?? [])], at);
  const areas = parseAreas(v.areas, at, sections, aside !== undefined);
  /* The sections' default is one only while a section inherits it: a table
     every section names again for itself is read by nothing. */
  if (
    table &&
    ![...(v.sections as unknown[]), ...((v.aside as unknown[] | undefined) ?? [])].some(
      (s) =>
        isRecord(s) &&
        s.kind !== 'note' &&
        s.kind !== 'banner' &&
        s.kind !== 'view' &&
        s.kind !== 'firstRun' &&
        s.kind !== 'activity' &&
        s.kind !== 'find' &&
        s.kind !== 'branding' &&
        s.kind !== 'integrations' &&
        s.kind !== 'webhooks' &&
        s.kind !== 'domains' &&
        s.kind !== 'usage' &&
        s.kind !== 'auditLog' &&
        s.kind !== 'sso' &&
        s.kind !== 'dataExport' &&
        s.kind !== 'knowledge' &&
        s.kind !== 'command' &&
        s.from === undefined,
    )
  ) {
    throw new Error(`${at} has a "from" that no section inherits: every section names its own "from". Remove it.`);
  }
  return {
    kind: 'dashboard',
    key,
    at,
    embeds,
    tables: [...new Set([...sections, ...(aside ?? [])].map((section) => section.table).filter((name): name is string => Boolean(name)))],
    view: {
      label: v.label.trim(),
      ...(heading === undefined ? {} : { heading }),
      ...(v.heading === false ? { headingHidden: true as const } : {}),
      ...parseHead(v.head, at),
      ...(description === undefined ? {} : { description }),
      sections,
      ...(aside === undefined ? {} : { aside }),
      ...(areas === undefined ? {} : { areas }),
      ...(v.path === undefined ? {} : { path: parseRoutePath(v.path, at) }),
      ...(v.icon === undefined ? {} : { icon: parseIcon(v.icon, at) }),
      ...(v.realm === undefined ? {} : { realm: parseRealm(v.realm, at) }),
      ...(v.windows === undefined ? {} : { windows: (v.windows as string[]).map((w) => w.trim()) }),
      ...(opensOn === undefined ? {} : { window: opensOn }),
      ...(v.windowControl === 'button' ? { windowControl: 'button' as const } : {}),
      ...(v.filters === undefined ? {} : { filters: (v.filters as string[]).map((f) => f.trim()) }),
      ...(favoriteFlag(v.favorite, at) ? { favorite: true as const } : {}),
    },
  };
}

/**
 * A list's summary: up to four of a dashboard's metrics in one strip over its tabs, in a dashboard's own words
 * (`summary: [metric('Vacant', { query: 'available' })]`). Each is parsed as a dashboard's section is, over the list's
 * resource where it names none, so there is one vocabulary for a figure wherever it stands.
 */
export function parseListSummary(
  raw: unknown,
  at: string,
  table: string,
  data: ParsedData,
  views: ReadonlyMap<string, ParsedView>,
): AppDashSection[] {
  if (!Array.isArray(raw) || !raw.length)
    throw new Error(`${at} has a "summary" that is not a list of metrics: summary: [metric('Vacant', { query: 'available' })].`);
  if (raw.length > 4)
    throw new Error(
      `${at} has a "summary" of ${raw.length} figures. A list's summary is one strip over its tabs, four at most; more belong on a dashboard.`,
    );
  const sections = parseDashSections(raw, `${at}, "summary"`, table, data, views, []);
  sections.forEach((section, i) => {
    const here = `${at}, "summary", section ${i + 1}`;
    if (section.kind !== 'metric')
      throw new Error(`${here} is a ${section.kind}. A list's summary holds metrics; a ${section.kind} belongs on a dashboard.`);
    if (section.over !== undefined)
      throw new Error(
        `${here} has an "over". A list has no window to pick: say the period in the metric's "query" ("due_on = this month").`,
      );
  });
  return sections;
}

function parseDashSections(
  raw: unknown[],
  at: string,
  defaultTable: string | undefined,
  data: ParsedData,
  views: ReadonlyMap<string, ParsedView>,
  embeds: string[],
  aside = false,
): AppDashSection[] {
  if (!raw.length) throw new Error(`${at}: a dashboard needs at least one section.`);
  /* Each section is judged on its own: one run names every section's refusal (appProblems.ts). */
  const problems: string[] = [];
  const sections = raw.map((entry, i) =>
    gather(problems, (): AppDashSection => {
      const here = `${at}, section ${i + 1}`;
      if (!isRecord(entry)) throw new Error(`${here} is not an object.`);
      const s = entry;
      if (s.kind === 'view') {
        const section = embedSection(s, here, views, data, aside);
        embeds.push(s.view as string);
        return section;
      }
      const authored = String(s.kind ?? '');
      /* A banner is a note drawn as one: its own kind to the author, a note of variant 'banner' once read. */
      const banner = authored === 'banner';
      const kind = banner ? 'note' : authored;
      if (!(DASH_KINDS as readonly string[]).includes(authored)) {
        throw new Error(
          `${here} has an unknown kind "${authored}". Use "metric", "breakdown", "rows", "chart", "note", "banner", "matrix", "funnel", "board", "firstRun", "custom", "activity", "find", "branding", "integrations", "webhooks", "domains", "usage", "auditLog", "sso", "dataExport", "knowledge", "command" or "view", each written with its helper: metric(), breakdown(), rows(), chart(), note(), banner(), matrix(), funnel(), board(), firstRun(), custom(), activity(), find(), brandingForm(), integrationsForm(), webhooksForm(), domainsForm(), usageForm(), auditLog(), ssoForm(), exportForm(), knowledgeForm(), commandButton(), embed().`,
        );
      }
      if (kind === 'firstRun') {
        if (aside) throw new Error(`${here} is a first run, which stands in the dashboard's main flow: move it into "sections".`);
        if (raw.filter((other) => isRecord(other) && other.kind === 'firstRun').length > 1) {
          throw new Error(`${at} has more than one first run. One list of first steps is the start; put every step in it.`);
        }
        return firstRunSection(s, here, views);
      }
      /* Per kind, so `show` on a metric or `over` on a note is refused rather
       than read by nothing — `over` on a note used to switch the whole
       dashboard's window controls on for a section the window never reached.
       A key another kind reads is named as that kind's ("only a chart
       carries"); a key no kind reads is a typo and gets the list. */
      const takes = SECTION_KEYS[authored as keyof typeof SECTION_KEYS];
      for (const key of Object.keys(s)) {
        if (takes.includes(key) || /^[$_]/.test(key)) continue;
        /* A key renamed within its own kind is told as the rename: "only a view carries" for a metric's `view` sent the
           author to the embed, when the card's destination is `to`. */
        const renamed = RENAMED_SECTION_KEYS[kind]?.[key];
        if (renamed) throw new Error(`${here} has "${key}", which is now ${renamed}.`);
        const owners = (Object.keys(SECTION_KEYS) as Array<AppDashSection['kind']>).filter((k) => SECTION_KEYS[k].includes(key));
        if (owners.length) throw new Error(`${here} has "${key}", which only a ${owners.map(sectionWord).join(' or ')} carries.`);
        throw new Error(`${here} (a ${sectionWord(authored)}) ${unknownKey(key, takes, keyHomesOf(key))}.`);
      }
      if (kind === 'custom') return parseCustomDashSection(s, here, data);
      if (kind === 'command') return parseCommandSection(s, here);
      if (kind === 'activity') return parseActivitySection(s, here, data);
      if (kind === 'find') return parseFindSection(s, here, data);
      /* The tenant's own Branding form: what it may change is the App's `branding` (checked at the root). The
         integrations, tenant webhooks, custom domains, usage/quotas, security audit log, SSO/SCIM, data export, and knowledge sections share the same shape. */
      if (
        kind === 'branding' ||
        kind === 'integrations' ||
        kind === 'webhooks' ||
        kind === 'domains' ||
        kind === 'usage' ||
        kind === 'auditLog' ||
        kind === 'sso' ||
        kind === 'dataExport' ||
        kind === 'knowledge'
      ) {
        if (s.title !== undefined && (typeof s.title !== 'string' || !s.title.trim()))
          throw new Error(`${here} has a "title" that is not text.`);
        if (s.width !== undefined && !WIDTHS.includes(String(s.width) as SectionWidth))
          throw new Error(`${here} has a "width" of "${String(s.width)}". Use ${WIDTHS.join(', ')}.`);
        return {
          kind,
          ...(s.title === undefined ? {} : { title: (s.title as string).trim() }),
          ...(s.icon === undefined ? {} : { icon: parseIcon(s.icon, here) }),
          ...(s.width === undefined ? {} : { width: s.width as SectionWidth }),
          ...(kind === 'integrations' && s.integrations !== undefined ? { integrations: integrationNames(s.integrations, here) } : {}),
        };
      }
      let bannerKeys: Pick<AppDashSection, 'variant' | 'eyebrow' | 'image'> = {};
      if (kind === 'note') {
        if (typeof s.text !== 'string' || !s.text.trim()) throw new Error(`${here} is a note and has no "text".`);
        if (s.action !== undefined) {
          parseAppLinkAction(s.action, `${here}, "action"`);
        }
        bannerKeys = parseNoteBanner(s, here, data, banner);
      } else if (s.from === undefined ? !defaultTable : typeof s.from !== 'string' || !s.from.trim()) {
        throw new Error(
          `${here} has no "from"${
            defaultTable === undefined ? ' — name one, or set a dashboard-level "from" for every section to inherit' : ''
          }.`,
        );
      }
      if (typeof s.from === 'string') {
        checkResourceSlot(s.from.trim(), `${here}, "from"`, data);
        checkDeclaredResource(s.from.trim(), `${here}, "from"`, data);
      }
      if ((kind === 'breakdown' || kind === 'chart') && (typeof s.by !== 'string' || !s.by.trim())) {
        throw new Error(`${here} has no "by" — the column its groups are counted under.`);
      }
      let card: string[] | undefined;
      if (kind === 'board') {
        /* Lanes come from values of one of the table's own columns; a
         bucketed or dotted by has no value a card could sit under. */
        if (typeof s.by !== 'string' || !s.by.trim())
          throw new Error(`${here} is a board and has no "by" — the column whose values are its lanes.`);
        if (/[\s.,]/.test(s.by.trim())) {
          throw new Error(
            `${here} has a "by" of "${String(s.by).trim()}" — a board's lanes come from a bare column of its own table, like "status".`,
          );
        }
        if (s.lanes !== undefined) {
          if (
            !Array.isArray(s.lanes) ||
            s.lanes.length < 1 ||
            s.lanes.length > 8 ||
            s.lanes.some((lane) => typeof lane !== 'string' || !lane.trim())
          ) {
            throw new Error(`${here} has "lanes" that are not a list of 1 to 8 nonblank strings.`);
          }
          if (new Set(s.lanes).size !== s.lanes.length)
            throw new Error(`${here} has duplicate "lanes". Each exact lane value may appear only once.`);
        }
        /* The one card vocabulary: a primary line, then its lines, label
         paths welcome. Absent, the card is the table's label column alone;
         lines beneath an unnamed primary would take its place. */
        if (s.primary !== undefined && (typeof s.primary !== 'string' || !s.primary.trim()))
          throw new Error(`${here} has a "primary" that is not a column or a label path.`);
        if (s.lines !== undefined && (!Array.isArray(s.lines) || s.lines.some((line) => typeof line !== 'string' || !line.trim()))) {
          throw new Error(`${here} has "lines" that are not a list of columns or label paths.`);
        }
        const lines = ((s.lines ?? []) as string[]).map((line) => line.trim());
        if (lines.length && s.primary === undefined) {
          throw new Error(
            `${here} has "lines" and no "primary": name the card's first line — the label column stands alone only on a card with no lines.`,
          );
        }
        if (s.primary !== undefined) card = [(s.primary as string).trim(), ...lines];
      }
      if (kind === 'matrix' && (typeof s.by !== 'string' || !s.by.trim() || !s.by.includes(','))) {
        throw new Error(
          `${here} is a matrix and needs a two-key "by" — "stage, month close_date": rows by the first, columns by the second.`,
        );
      }
      if (s.shape === 'funnel')
        throw new Error(
          `${here} has shape: 'funnel', which is now funnel(title, from, stages): ordered stages counted in one statement. Where rows stand now, by one column's values, is breakdown(title, from, column, { shape: 'steps' }).`,
        );
      const stages = kind === 'funnel' ? parseFunnelStages(s, here) : undefined;
      if (kind === 'breakdown') parseStepsShape(s, here);
      else if (s.shape !== undefined && !(DASH_CHART_SHAPES as readonly string[]).includes(String(s.shape))) {
        throw new Error(
          `${here} has a "shape" of "${String(s.shape)}". Use "line", "bar", "donut", "stacked", "scatter", "heatmap", "waterfall" or "treemap".`,
        );
      }
      if (kind === 'chart') parseChartShape(s, here);
      /* `auto` is a chart's word (autoBucket.ts): a breakdown lists its groups and a matrix crosses two fixed keys, and
         neither can have its unit move with the window; a heatmap's grid is a fixed grid of cells. */
      if (typeof s.by === 'string' && /(^|,)\s*auto\b/i.test(s.by)) {
        if (kind === 'matrix' || s.shape === 'heatmap') {
          throw new Error(
            `${here} is a ${kind === 'matrix' ? 'matrix' : 'heatmap'}, whose keys must both be fixed: "auto" picks a unit from the window, and a grid's cells cannot move with it. Write the unit, like "month close_date".`,
          );
        }
        if (kind !== 'chart') {
          throw new Error(
            `${here} has an "auto" key, which only a chart takes: its unit follows the window. Write the unit, like "month close_date".`,
          );
        }
        if (!autoKeyOf(s.by)) throw new Error(`${here} has a "by" of "${s.by.trim()}": "auto" cuts a date column, like "auto created_at".`);
      }
      if (s.shape === 'stacked' && (typeof s.by !== 'string' || !s.by.trim() || !s.by.includes(','))) {
        throw new Error(`${here} is a stacked chart and needs a two-key "by" — "region, stage": a bar for each region, divided by stage.`);
      }
      /* A goal a line or a bar can be measured against; a donut has no scale to rule it on. */
      /* A metric's goal may be read from data — a measure over a table and a query, in the metric's own words;
       a chart's rule is a number. */
      let target: number | DashTarget | undefined;
      /* A breakdown's goal is a row per group (G76): a seller's won against their quota, the target table's `by`
         matching each group's key, windowed by its own `over` as the section is by its. */
      const grouped = kind === 'breakdown';
      if (grouped && s.target !== undefined && (s.target === null || typeof s.target !== 'object' || Array.isArray(s.target)))
        throw new Error(
          `${here} has a "target" that is not a goal per group: { from, by, measure, over? }, a quota's amount by its owner.`,
        );
      if (grouped && s.target !== undefined && s.shape === 'steps')
        throw new Error(`${here} is drawn as steps, which have no bar to measure a "target" on.`);
      if (
        s.target !== undefined &&
        (kind === 'metric' || grouped) &&
        s.target !== null &&
        typeof s.target === 'object' &&
        !Array.isArray(s.target)
      ) {
        const t = s.target as Record<string, unknown>;
        const keys = grouped ? ['from', 'query', 'measure', 'by', 'over'] : ['from', 'query', 'measure'];
        if (t.table !== undefined)
          throw new Error(`${here} has a "target" with "table", which is now "from": the resource its goal is read from.`);
        const unknown = Object.keys(t).filter((key) => !keys.includes(key));
        if (unknown.length)
          throw new Error(
            grouped
              ? `${here} has a "target" with ${unknown.map((key) => `"${key}"`).join(', ')}. A breakdown's target says "from", "by", "measure", "query" and "over".`
              : `${here} has a "target" with ${unknown.map((key) => `"${key}"`).join(', ')}. A target from data says "from", "query" and "measure", as the metric does.`,
          );
        for (const key of keys) {
          if (t[key] !== undefined && (typeof t[key] !== 'string' || !(t[key] as string).trim()))
            throw new Error(`${here} has a "target" whose "${key}" is not a non-empty string.`);
        }
        if (grouped && (t.by === undefined || /\s|,/.test((t.by as string).trim())))
          throw new Error(`${here} has a "target" with no single "by": the column of its table each group's key is matched on.`);
        if (grouped && typeof s.by === 'string' && /\s|,/.test(s.by.trim()))
          throw new Error(`${here} groups by "${s.by.trim()}"; a target is matched on one plain column's value.`);
        if (t.query === undefined && t.measure === undefined && t.from === undefined)
          throw new Error(`${here} has an empty "target": give a number, or the "from", "query" and "measure" its goal is read from.`);
        if (t.from !== undefined) checkDeclaredResource((t.from as string).trim(), `${here}, "target", "from"`, data);
        if (typeof t.query === 'string') conditionsOnly(t.query, here, 'target');
        target = {
          table: (t.from as string | undefined)?.trim() ?? (typeof s.from === 'string' ? s.from.trim() : defaultTable) ?? '',
          ...(t.query === undefined ? {} : { query: (t.query as string).trim() }),
          measure: ((t.measure ?? s.measure ?? 'count') as string).trim(),
          ...(t.by === undefined ? {} : { by: (t.by as string).trim() }),
          ...(t.over === undefined ? {} : { over: (t.over as string).trim() }),
        };
      } else if (s.target !== undefined) {
        if (typeof s.target !== 'number' || !Number.isFinite(s.target)) {
          throw new Error(
            `${here} has a "target" that is not a number${kind === 'metric' ? ', or the "from", "query" and "measure" its goal is read from' : ''}.`,
          );
        }
        target = s.target;
      }
      if (s.curve !== undefined) {
        if (s.curve !== 'smooth' && s.curve !== 'straight')
          throw new Error(`${here} has a "curve" of ${JSON.stringify(s.curve)}. Use "smooth" or "straight".`);
        if (s.shape !== undefined && s.shape !== 'line')
          throw new Error(`${here} is a ${String(s.shape)} chart; only a line has a "curve".`);
      }
      if (s.total !== undefined) {
        if (s.shape !== 'donut') throw new Error(`${here} has a "total", which names a donut's middle figure; it is not a donut.`);
        if (typeof s.total !== 'string' || !s.total.trim() || s.total.trim().length > 40)
          throw new Error(`${here} has a "total" that is not a few words (at most 40 characters): what the middle figure counts.`);
      }
      if (s.target !== undefined && s.shape === 'donut')
        throw new Error(`${here} is a donut, which has no scale to draw a "target" on. Use a line or stacked bars.`);
      if (kind === 'chart' && s.sort !== undefined) {
        if (s.shape !== 'bar' && s.shape !== 'donut')
          throw new Error(`${here} has a "sort", which orders the categories of a bar chart or a donut; a line runs along its key.`);
        if (s.sort !== 'value' && s.sort !== 'category')
          throw new Error(
            `${here} has a "sort" of ${JSON.stringify(s.sort)}. Use "value" (largest first) or "category" (the key's own order).`,
          );
      }
      for (const key of ['title', 'query', 'measure', 'x', 'compare', 'by', 'sort', 'over'] as const) {
        if (s[key] !== undefined && (typeof s[key] !== 'string' || !(s[key] as string).trim())) {
          throw new Error(`${here} has a "${key}" that is not a non-empty string.`);
        }
      }
      for (const key of ['query', 'compare'] as const) {
        if (typeof s[key] === 'string' && s[key] !== PREVIOUS_PERIOD) conditionsOnly(s[key] as string, here, key);
      }
      const table = kind === 'note' ? undefined : typeof s.from === 'string' ? s.from.trim() : defaultTable;
      const columns = s.show === undefined ? undefined : parseShow(s.show, here);
      const labels = labelsFor(columns, table ? data.resources?.[table]?.labels : undefined);
      if (s.limit !== undefined && (typeof s.limit !== 'number' || !Number.isInteger(s.limit) || s.limit < 1)) {
        throw new Error(`${here} has a "limit" that is not a positive whole number.`);
      }
      if (s.height !== undefined && (typeof s.height !== 'number' || !Number.isFinite(s.height) || s.height < 120)) {
        throw new Error(`${here} has a "height" that is not a number of pixels (120 or more).`);
      }
      if (s.width !== undefined && !WIDTHS.includes(String(s.width) as SectionWidth)) {
        throw new Error(`${here} has a "width" of "${String(s.width)}". Use ${WIDTHS.join(', ')}.`);
      }
      if (s.better !== undefined) {
        if (!(BETTER as readonly string[]).includes(String(s.better)))
          throw new Error(`${here} has a "better" of "${String(s.better)}". Use "up" or "down".`);
        /* Without "compare" there is no change to colour: advice (appAdvisories), not a refusal. */
      }
      if (s.spark !== undefined && typeof s.spark !== 'boolean') throw new Error(`${here} has a "spark" that is not true or false.`);
      if (s.minor !== undefined && s.minor !== true)
        throw new Error(`${here} has a "minor" that is not true: say it where the measure counts cents, else leave it out.`);
      if (s.minor === true && s.format !== undefined && s.format !== 'money')
        throw new Error(`${here} says "minor" with a "format" of "${String(s.format)}": minor units are money's.`);
      if (s.format !== undefined && !(FIGURE_FORMATS as readonly string[]).includes(String(s.format)))
        throw new Error(`${here} has a "format" of "${String(s.format)}". Use ${FIGURE_FORMAT_WORDS}.`);
      if (s.unit !== undefined && (typeof s.unit !== 'string' || !s.unit.trim() || s.unit.length > 24))
        throw new Error(`${here} has a "unit" that is not a short word said after the figure, like "days".`);
      if (s.figure !== undefined && s.figure !== 'exact' && s.figure !== 'compact' && s.figure !== 'whole')
        throw new Error(
          `${here} has a "figure" of ${JSON.stringify(s.figure)}. Use "exact" (to the cent, the default), "compact" ("$28.1K") or "whole" (to the major unit, "$28,123").`,
        );
      const windows = parseSectionWindows(s, here);
      /* A metric counts its own query. The list it opens (`to:`) adds only its
       standing conditions — the rows that list can show at all, so the drill
       holds every row counted — never a tab: a tab is where a reader starts,
       not what the list is, and a metric with no query counted the first
       tab's open rows where it meant every row. The drill opens
       the list on exactly the counted rows (its "All" tab, where it has one).
       List plumbing is not part of a measure. Resolve this before windows and
       comparisons are derived, so every read and the drill share a cohort. */
      let opens: string | undefined;
      let query = s.query === undefined ? undefined : (s.query as string).trim();
      let compare = s.compare === undefined ? undefined : (s.compare as string).trim();
      /* A breakdown, chart or matrix says where its groups open the same way (`to: 'view-id'`, or `false` for groups that
         are text); a metric's card is the one doorway of its own. A group's list is judged as a metric's is. */
      const drills = kind === 'breakdown' || kind === 'chart' || kind === 'matrix' || kind === 'funnel';
      /* A metric's card takes false the same way: a figure read where it stands, opening nothing. */
      const doorway = drills || kind === 'metric';
      if (doorway && s.to !== undefined && s.to !== false && typeof s.to !== 'string')
        throw new Error(`${here} has a "to" that is not a list view's key or false.`);
      if ((kind === 'metric' || drills) && s.to !== undefined && s.to !== false) {
        const target = typeof s.to === 'string' ? views.get(s.to.trim()) : undefined;
        if (!target || target.kind !== 'list') {
          const lists = [...views.values()].filter((view) => view.kind === 'list').map((view) => view.key);
          throw new Error(
            `${here} opens "${String(s.to)}", which is not a list view this App declares. Its list views: ${lists.join(', ') || 'none'}.`,
          );
        }
        if (table !== undefined && target.view.table !== table) {
          throw new Error(
            `${here} counts ${table} and opens "${target.key}", a list of ${target.view.table}. ${drills ? 'A group opens a list of the rows it counted.' : 'A metric opens a list of the rows it counted.'}`,
          );
        }
        // An authored clause-only query must not become absent: parsing that
        // section again would silently count every row instead.
        for (const [key, value] of [
          ['query', query],
          ['compare', compare],
        ] as const) {
          if (value !== undefined && !splitClauseTail(value).head) {
            throw new Error(
              `${here} has a "${key}" with no filter conditions. A metric opening a list needs conditions, not only sort, show or limit clauses. ` +
                (key === 'query'
                  ? 'Omit "query" to count every row the target view shows.'
                  : 'Omit "compare" to leave out the comparison.'),
            );
          }
        }
        opens = target.key;
        query = metricCohortQuery(target.view.query, query);
        // A full compare is its own refinement; previous period is derived
        // later from the effective query.
        if (compare && compare !== PREVIOUS_PERIOD) compare = metricCohortQuery(target.view.query, compare);
      }
      /* What a row is called in this section, as on a list view: one of the columns it shows. A resident's own
         repairs are titled by what is wrong, not by the resident on every row. */
      let rowTitle: string | undefined;
      if (s.primary !== undefined && kind === 'rows') {
        if (typeof s.primary !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.primary.trim()))
          throw new Error(`${here}: "primary" must name one of the section's own columns, the one a row is titled by: primary: 'title'.`);
        rowTitle = s.primary.trim();
        if (!(card ?? columns)?.some((one) => one === rowTitle))
          throw new Error(
            `${here}: "primary" names "${rowTitle}", which "show" does not list: a row is titled by a column the section shows.`,
          );
      }
      /* The aside is a narrow column: rows there read as names, each with a
       quiet line under it and a value at its end — never a table's columns. */
      if (aside && kind === 'rows' && columns && columns.length > 3) {
        throw new Error(
          `${here} shows ${columns.length} columns. Rows in the aside draw as a name, a line under it and a value at its end: show at most three, or move them into "sections".`,
        );
      }
      /* What a section with nothing does: a rows section says so in place (guidance) or leaves itself out; the others
         leave themselves out. A dashboard has no 'collapse': the sections do not sit in a run of empty lists. */
      if (s.empty === false) throw new Error(`${here} has "empty: false", which is now "empty: 'hide'".`);
      if (s.empty === 'collapse')
        throw new Error(
          `${here} has "empty: 'collapse'", which only a record page's related lists take. A dashboard section that has nothing says so in place (rows take guidance) or is left out with "empty: 'hide'".`,
        );
      if (s.empty !== undefined && s.empty !== 'hide' && kind !== 'rows')
        throw new Error(
          `${here} (a ${sectionWord(kind)}) takes "empty: 'hide'", which leaves it out while it has nothing; guidance is a rows section's.`,
        );
      const emptyMode = s.empty === 'hide' ? ('hide' as const) : undefined;
      return {
        ...(opens === undefined ? {} : { view: opens }),
        ...(doorway && s.to === false ? { noDrill: true as const } : {}),
        kind: kind as AppDashSection['kind'],
        title: s.title === undefined ? undefined : String(s.title).trim(),
        table,
        text: s.text === undefined ? undefined : (s.text as string).trim(),
        /* A section's mark: beside its title, or a note's over its guidance. */
        ...(s.icon !== undefined ? { icon: parseIcon(s.icon, here) } : {}),
        ...(kind === 'note' && s.action !== undefined ? { action: parseAppLinkAction(s.action, `${here}, "action"`) } : {}),
        ...bannerKeys,
        query,
        measure: s.measure === undefined ? undefined : (s.measure as string).trim(),
        compare,
        better: s.better as AppDashSection['better'],
        spark: s.spark as boolean | undefined,
        ...(s.minor === true ? { minor: true as const } : {}),
        ...(s.format === undefined ? {} : { format: s.format as AppDashSection['format'] }),
        ...(s.unit === undefined ? {} : { unit: (s.unit as string).trim() }),
        ...(s.figure === undefined ? {} : { figure: s.figure as 'exact' | 'compact' | 'whole' }),
        by: s.by === undefined ? undefined : (s.by as string).trim(),
        ...(stages ? { stages } : {}),
        ...(s.lanes === undefined ? {} : { lanes: [...(s.lanes as string[])] }),
        shape: s.shape as AppDashSection['shape'],
        ...(typeof s.x === 'string' ? { x: s.x.trim() } : {}),
        ...(s.curve === undefined ? {} : { curve: s.curve as 'smooth' | 'straight' }),
        ...(typeof s.total === 'string' ? { total: s.total.trim() } : {}),
        ...(s.notes === undefined
          ? {}
          : {
              notes: Object.fromEntries(Object.entries(s.notes as Record<string, string>).map(([k, v]) => [k, v.trim()])),
            }),
        over: s.over === undefined ? undefined : (s.over as string).trim(),
        ...(windows ? { windows } : {}),
        show: card ?? columns,
        ...(rowTitle === undefined ? {} : { primary: rowTitle }),
        ...(labels ? { labels } : {}),
        sort: s.sort === undefined ? undefined : (s.sort as string).trim(),
        ...(s.sizing === undefined ? {} : { sizing: parseTableSizing(s.sizing, here) }),
        ...(kind === 'rows' && s.empty !== undefined && !emptyMode ? { empty: parseListEmpty(s.empty, here) } : {}),
        ...(emptyMode ? { emptyMode } : {}),
        limit: s.limit as number | undefined,
        width: s.width as SectionWidth | undefined,
        ...(s.height === undefined ? {} : { height: s.height as number }),
        ...(target === undefined ? {} : { target }),
      };
    }),
  );
  /* Where a section stands on the layout is read beside its kind's keys, since every kind takes it the same way. */
  raw.forEach((entry, i) => {
    if (!isRecord(entry) || entry.area === undefined) return;
    gather(problems, () => {
      const here = `${at}, section ${i + 1}`;
      if (aside) throw new Error(`${here} has an "area", and the aside is not on the areas: an aside is a column of its own.`);
      if (entry.kind === 'firstRun')
        throw new Error(`${here} is a first run, which leads the dashboard outside its areas: it takes no "area".`);
      if (typeof entry.area !== 'string' || !isAreaName(entry.area.trim()))
        throw new Error(
          `${here} has an "area" that is not an area name: a lowercase word like "trend" (letters, digits and hyphens, at most 24).`,
        );
      if (entry.width !== undefined)
        throw new Error(`${here} has a "width" beside its "area": the area sets its width. Remove the "width".`);
      const section = sections[i];
      if (section) section.area = entry.area.trim();
    });
  });
  if (problems.length) throw new AppProblems(problems);
  return sections as AppDashSection[];
}

/**
 * A list view drawn inside a dashboard, read-only like any dashboard list:
 * the rows the view's room opens on (its standing query and a tab, or the
 * split's list query), drawn as its presentation reads — a grid or split as
 * a list of its show, a checklist or queue as a list of its card, a board as
 * a board. The dashboard's window and pick filters apply as to any section.
 */
function embedSection(
  s: Record<string, unknown>,
  at: string,
  views: ReadonlyMap<string, ParsedView>,
  data: ParsedData,
  aside: boolean,
): AppDashSection {
  allowKeys(s, VIEW_SECTION_KEYS, `${at} (a view)`, VIEW_SECTION_REFUSED);
  const listViews = [...views.values()].filter((view) => view.kind === 'list').map((view) => view.key);
  const parsed = typeof s.view === 'string' ? views.get(s.view) : undefined;
  if (!parsed || parsed.kind !== 'list') {
    throw new Error(
      `${at} embeds "${String(s.view)}", which is not a list view this App declares. Its list views: ${listViews.join(', ') || 'none'}.`,
    );
  }
  const { key, view } = parsed;
  const title = optionalText(s, 'title', at);
  const over = optionalText(s, 'over', at);
  if (s.width !== undefined && !WIDTHS.includes(String(s.width) as SectionWidth)) {
    throw new Error(`${at} has a "width" of "${String(s.width)}". Use ${WIDTHS.join(', ')}.`);
  }
  if (s.limit !== undefined && (typeof s.limit !== 'number' || !Number.isInteger(s.limit) || s.limit < 1)) {
    throw new Error(`${at} has a "limit" that is not a positive whole number.`);
  }
  let tab = view.tabs?.[0];
  if (s.listTab !== undefined) {
    /* A tab is named by its address word, the one its URL carries (`?tab=`): a label is said in the reader's
       language and changes with `msg()`, the word does not. */
    tab = view.tabs?.find((candidate) => namesTab(candidate, s.listTab as string));
    if (!tab) {
      const byLabel = view.tabs?.find((candidate) => candidate.label === s.listTab);
      throw new Error(
        byLabel
          ? `${at} names the tab "${String(s.listTab)}" by its label. Name a tab by its address word: "${tabKey(byLabel)}".`
          : `${at} names the tab "${String(s.listTab)}", which the view "${key}" does not have. ` +
              (view.tabs?.length ? `Its tabs: ${view.tabs.map((candidate) => tabKey(candidate)).join(', ')}.` : 'It has no tabs.'),
      );
    }
  }
  const presentation = view.presentation;
  const windows = parseSectionWindows(s, at);
  if (windows && presentation?.kind === 'board')
    throw new Error(`${at} embeds "${key}", a board, which takes the dashboard's window; its own "windows" are for a list.`);
  const interactive = embedInteractive(s, at, key, presentation?.kind, aside);
  /* What the embed says while it has nothing: its own guidance or 'hide', as a rows section takes; else the tab's,
     and on the first tab (the list as it opens) the list's own. A board says 'hide' or nothing: its lanes are its
     empty state. */
  if (s.empty === false) throw new Error(`${at} has "empty: false", which is now "empty: 'hide'".`);
  const own = s.empty === undefined || s.empty === 'hide' ? undefined : parseListEmpty(s.empty, at);
  if (own && presentation?.kind === 'board')
    throw new Error(`${at} embeds "${key}", a board, which takes "empty: 'hide'"; its lanes say it has nothing.`);
  const empty = own ?? tab?.empty ?? (tab === view.tabs?.[0] ? view.empty : undefined);
  const query = andQuery(view.query, tab?.query) || undefined;
  // The view's default order, where its tab says none of its own.
  const tabSorts = Boolean(tab?.query && /(^|\s)(sort|order\s+by)\b/i.test(splitClauseTail(tab.query).tail));
  const base = {
    title: title ?? view.label ?? listLabel(view.table, data),
    table: view.table,
    ...(s.icon === undefined ? {} : { icon: parseIcon(s.icon, at) }),
    ...(query ? { query } : {}),
    ...(view.sort && !tabSorts ? { sort: view.sort } : {}),
    ...(s.width === undefined ? {} : { width: s.width as SectionWidth }),
    ...(s.limit === undefined ? {} : { limit: s.limit as number }),
    ...(over ? { over } : {}),
    ...(windows ? { windows } : {}),
    ...(interactive ? { interactive } : {}),
    ...(s.empty === 'hide' ? { emptyMode: 'hide' as const } : empty && presentation?.kind !== 'board' ? { empty } : {}),
    view: key,
  };
  if (!presentation || presentation.kind === 'split') {
    const show = view.show;
    const labels = labelsFor(show, data.resources?.[view.table]?.labels);
    return {
      kind: 'rows',
      ...base,
      ...(show ? { show } : {}),
      ...(labels ? { labels } : {}),
      ...(view.sizing === undefined ? {} : { sizing: view.sizing }),
    };
  }
  /* A custom list embedded is still its component's to draw (the rows section hands the view's presentation on). */
  if (presentation.kind === 'custom') return { kind: 'rows', ...base, show: [...presentation.show] };
  if (presentation.kind === 'compare') {
    const show = [
      ...(presentation.primary ? [presentation.primary] : []),
      ...presentation.groups.flatMap((g) => g.fields.map((f) => (typeof f === 'string' ? f : f.field))),
    ];
    return { kind: 'rows', ...base, ...(show.length ? { show } : {}) };
  }
  if (presentation.kind === 'deck') {
    const show = [presentation.title, ...(presentation.subtitle ? [presentation.subtitle] : []), ...(presentation.metrics ?? [])];
    return { kind: 'rows', ...base, show };
  }
  const card = [presentation.primary, ...('lines' in presentation ? (presentation.lines ?? []) : [])];
  if (presentation.kind === 'board') {
    if (s.width !== undefined) throw new Error(`${at} embeds "${key}", a board, which a dashboard draws full width. Remove "width".`);
    return {
      kind: 'board',
      ...base,
      by: presentation.by,
      ...(presentation.lanes ? { lanes: [...presentation.lanes] } : {}),
      show: card,
    };
  }
  return { kind: 'rows', ...base, show: card };
}
