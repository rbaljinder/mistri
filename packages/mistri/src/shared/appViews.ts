/**
 * Content: everything a visitor can open, keyed in `views`, and the `nav`
 * that only arranges references to them. A view is one of:
 *
 *   - `list`: the rows of one resource — how they read (`show`, `tabs`,
 *     `filters`), how they draw (`presentation`), how they open (`open`);
 *   - `dashboard`: sections about whole tables, which may embed a list view;
 *   - `form`: one command's form, signed in or public (appForms.ts);
 *   - `landing`: the public front page (appLanding.ts).
 *
 * Nav holds a view id, `{ to, label }` for a menu-only word, or a
 * `navGroup` — never an inline definition — and is optional: an App
 * without it has no menu. Every list, dashboard and signed-in form view
 * must be reachable (nav, home, a landing, or a reachable dashboard's embed or
 * note action); a view appears in nav at most once; public views are not in
 * nav, which is signed-in chrome.
 *
 * The App keeps the views it opens as rooms — every view nav references,
 * every list or dashboard a home rule names (the one room of an App without
 * nav), and every list or dashboard a reachable dashboard embeds or names in
 * a note action — under their keys, nav as the tree it was written as, and the home rules as written, for the server
 * to evaluate per visitor. A list view keeps its own words, with its action
 * selector; the New form, the actions and the captions stay the resource's.
 * A dashboard keeps its sections, an embed drawn as the list or board
 * section its view reads as and naming that view, whose room its "open →"
 * opens. Every form is kept under its key, public ones too; the landing
 * under its own.
 */
import { tabKey, tabSlug } from '@mistriwork/engine/shared/addressParams.js';
import type { OpenTarget } from '@mistriwork/engine/shared/servedApp.js';
import { filterAddressWord, listFilterKey } from '@mistriwork/engine/shared/listFilters.js';
import { parseViewImport } from './appImport.js';
import { collectSiteAndOpenReachable } from './appSiteRefs.js';
import { parseCaption } from '@mistriwork/engine/shared/appMessages.js';
import { segmentBookOf, unfoldSegments } from './appSegments.js';
import { type SectionWidth } from '@mistriwork/engine/shared/page.js';
import { parseTableSizing } from '@mistriwork/engine/shared/tableSizing.js';
import { parseListEmpty, parseListLink } from '@mistriwork/engine/shared/listEmpty.js';
import { ASSISTANT_ROOM, parseRoutePath } from './appAddress.js';
import { destinationProblem, destinationTabProblem, type DestinationKind } from './appDestinations.js';
import {
  FILTER_BARS,
  OPEN_MODES,
  navViewKeys,
  parseRealm,
  resourceCeiling,
  type AppAuth,
  type AppDashSection,
  type FilterBar,
  type AppDashboardView,
  type AppFormView,
  type AppHomeRule,
  type AppLanding,
  type AppSurface,
  type AppListView,
  type AppNavNode,
} from './appModel.js';
import { VIEW_KEY, allowKeys, isRecord, optionalText } from '@mistriwork/engine/shared/model.js';
import { type AppListPresentation, type AppListTab } from '@mistriwork/engine/shared/listPresentations.js';
import { parseEditable } from './appListEditable.js';
import { parseFormView } from './appForms.js';
import { landingViews, parseLandingView } from './appLanding.js';
import { checkDeclaredResource, checkResourceSlot, type ParsedData } from './appResourceBlocks.js';
import { parseHome, type HomeView } from './appHome.js';
import { LIST_VIEW_RENAMED as LIST_VIEW_RENAMES, renamedMessages } from './renamedWords.js';
import { OVERVIEW } from './appOverview.js';
import { parseIcon } from '@mistriwork/engine/shared/appIcons.js';
import { unknownKey } from '@mistriwork/engine/shared/suggest.js';
import { readEach } from '@mistriwork/engine/shared/refusal.js';
import { conditionsOnly } from './appDashShapes.js';
import { AppProblems, gather } from './appProblems.js';
import { parseOpenRoles } from './appViewRoles.js';
import { parseNav } from './appNav.js';
import { favoriteFlag, parsePageView } from './appPageViews.js';
import { parseSurfaces, type SurfaceFile } from './appSurfaces.js';
import { DASHBOARD_VIEW_KEYS, metricCohortQuery, parseDashboardView, parseListSummary, type DashboardView } from './appViewDashboard.js';
import { PRESENTATION_KEYS, parsePresentation, parseShow } from './appViewPresentations.js';

export { DASHBOARD_VIEW_KEYS, metricCohortQuery, type DashboardView };
export { PRESENTATION_KEYS, parsePresentation };

/* Each view as parsed: the AppDef view itself, beside what only parsing
   needs — its key and where it was written, and a dashboard's tables and
   embeds, which the home and reachability checks read. */
interface ListView {
  kind: 'list';
  key: string;
  at: string;
  view: AppListView;
}
interface LandingView {
  kind: 'landing';
  key: string;
  at: string;
  raw: Record<string, unknown>;
}
export interface FormView {
  kind: 'form';
  key: string;
  at: string;
  form: AppFormView;
}
export type ParsedView = ListView | DashboardView | LandingView | FormView;

/** A parsed view's kind, as a destination reads it (appDestinations.ts). */
const parsedKind = (view: ParsedView | undefined): DestinationKind | undefined =>
  view === undefined ? undefined : view.kind === 'form' ? (view.form.public ? 'public form' : 'form') : view.kind;

export interface ContentContext {
  data: ParsedData;
  name: string;
  auth?: AppAuth;
  api?: import('./appApi.js').AppApiDef;
  /** The App's surfaces/ files, judged once the views are (appSurfaces.ts). */
  surfaces?: readonly SurfaceFile[];
}
interface ParsedContent {
  views: Record<string, AppListView | AppDashboardView | AppFormView>;
  nav: AppNavNode[];
  home: AppHomeRule[];
  landing?: { view: string; content: AppLanding };
  surfaces?: Record<string, AppSurface>;
}

/* Spellings renamed before 1.0, refused with the word that replaced them (allowKeys' `refused`). */
const LIST_VIEW_RENAMED = renamedMessages(LIST_VIEW_RENAMES);
export const LIST_VIEW_KEYS = [
  'kind',
  'from',
  'label',
  'path',
  'icon',
  'query',
  // Read before the view is (appSegments.ts unfoldSegments): the segment's word joins `query`.
  'segment',
  'show',
  'presentation',
  'board',
  'split',
  'workstation',
  'inbox',
  'docs',
  'empty',
  'link',
  'tabs',
  'filters',
  'filterBar',
  'suggest',
  'advancedFilters',
  'primary',
  'quickAdd',
  'favorite',
  'totals',
  // Parsed after every list is (appViews.ts, the second pass): its figures may open another list.
  'summary',
  'group',
  'density',
  'rowActions',
  'editable',
  'open',
  'opens',
  'sizing',
  'actions',
  'sort',
  'order',
  'import',
  'shortcuts',
  'heading',
  'roles',
  'count',
  'tabCounts',
  'savedViews',
] as const;
/* A sort as the query bar writes one: columns or label paths, each with an optional direction. */
const SORT_TEXT = /^\s*[A-Za-z_][\w.]*(\s+(asc|desc))?(\s*,\s*[A-Za-z_][\w.]*(\s+(asc|desc))?)*\s*$/i;

export function parseContent(a: Record<string, unknown>, where: string, ctx: ContentContext): ParsedContent {
  if (a.views !== undefined && !isRecord(a.views)) throw new Error(`${where}: "views" must be an object of views keyed by id.`);
  const entries = Object.entries((a.views ?? {}) as Record<string, unknown>);
  const views = new Map<string, ParsedView>();
  /* Two passes: a dashboard's embeds read the list views, so every other
     view is parsed first. */
  /* Each view is judged on its own, so one run names every view's refusal
     (appProblems.ts); the checks across views wait until all of them parse. */
  const problems: string[] = [];
  const failed = new Set<string>();
  const book = segmentBookOf(ctx.data.resources);
  const unfolded = new Map<string, Record<string, unknown>>();
  for (const [key, authored] of entries) {
    const at = `${where}: views "${key}"`;
    const parsed = gather(problems, () => {
      if (!VIEW_KEY.test(key)) throw new Error(`${at}: a view key is its address, and must be lowercase letters, digits and hyphens.`);
      if (!isRecord(authored)) throw new Error(`${at} is not an object.`);
      // A segment named anywhere in the view is its word in a query from here on (appSegments.ts).
      const value = unfoldSegments(authored, book, at) as Record<string, unknown>;
      unfolded.set(key, value);
      const kind = viewKind(value, at);
      if (kind === 'list')
        views.set(key, {
          kind,
          key,
          at,
          view: withOpenRoles(parseListView(value, at, ctx.data), value, at, ctx),
        });
      else if (kind === 'form')
        views.set(key, {
          kind,
          key,
          at,
          form: withOpenRoles(parseFormView(value, at), value, at, ctx),
        });
      else if (kind === 'landing') views.set(key, { kind, key, at, raw: value });
      return true;
    });
    if (!parsed) failed.add(key);
  }
  for (const [key, value] of entries) {
    if (failed.has(key)) continue;
    const said: string[] = [];
    gather(said, () => {
      const at = `${where}: views "${key}"`;
      const raw = unfolded.get(key) ?? (value as Record<string, unknown>);
      const parsed =
        raw.kind === 'dashboard'
          ? parseDashboardView(raw, key, at, ctx.data, views, Boolean(ctx.auth))
          : raw.kind === 'page'
            ? parsePageView(raw, key, at, ctx, views)
            : undefined;
      if (parsed)
        views.set(key, {
          ...parsed,
          view: withOpenRoles(parsed.view, raw, at, ctx),
        });
      /* A list's summary is a dashboard's metrics, so it is parsed where a dashboard's are: once every list is known. */
      const listed = views.get(key);
      if (listed?.kind === 'list' && raw.summary !== undefined)
        views.set(key, {
          ...listed,
          view: { ...listed.view, summary: parseListSummary(raw.summary, at, listed.view.table, ctx.data, views) },
        });
    });
    /* A dashboard over a list that did not parse would only restate that list's refusal. */
    problems.push(...said.filter((problem) => ![...failed].some((bad) => problem.includes(`"${bad}"`))));
  }
  if (problems.length) throw new AppProblems(problems);
  /* The checks across views are independent of each other too: each is gathered, so the menu's typo and the home's
     are said in one run, and only the reachability walk, which reads both, waits until they parse. */
  const across: string[] = [];
  const order = entries.map(([key]) => key);
  /* An App that names no home starts on an overview of its main table (appOverview.ts): a room of its own, which nav
     may name as `overview` like any view. Its sections wait for the catalog; an App with no list has nothing to show
     on one, and is still asked where a visitor starts. */
  const overview = a.home === undefined && order.some((key) => views.get(key)?.kind === 'list') && !views.has(OVERVIEW);
  if (overview) {
    views.set(OVERVIEW, {
      kind: 'dashboard',
      key: OVERVIEW,
      at: `${where}: the overview (no "home")`,
      embeds: [],
      tables: [],
      view: { label: 'Overview', icon: 'house', sections: [], overview: true },
    });
    /* The menu's first room, as home is the first place a reader lands: a menu drawn from the views lists it first. */
    order.unshift(OVERVIEW);
  }
  const apiViews = ctx.api?.views.map((entry) => entry.view) ?? [];
  for (const key of apiViews) {
    if (views.get(key)?.kind !== 'list') across.push(`${where}: api.views.${key} must reference an existing list view.`);
  }
  const ofKind = <K extends ParsedView['kind']>(kind: K) =>
    order.map((key) => views.get(key)!).filter((view): view is Extract<ParsedView, { kind: K }> => view.kind === kind);

  const forms = ofKind('form');
  if (forms.length && !ctx.auth?.roles) {
    across.push(`${where}: form views require "auth" and "auth.roles". A form runs a command, and commands need both.`);
  } else gather(across, () => checkForms(forms, ctx));
  for (const source of ofKind('list')) {
    const said = [
      { at: `${source.at}, "empty.action.view"`, action: source.view.empty?.action },
      { at: `${source.at}, "link.to"`, action: source.view.link },
      ...(source.view.tabs ?? []).map((tab, i) => ({ at: `${source.at}, tab ${i + 1}, "empty.action.view"`, action: tab.empty?.action })),
    ];
    for (const { at, action } of said) {
      if (!action) continue;
      /* A room, by the one rule every action's destination answers to (appDestinations.ts): "No canned responses:
         write one" opens the signed-in form that writes one. */
      const target = views.get(action.view);
      const problem =
        destinationProblem(at, action.view, parsedKind(target)) ??
        destinationTabProblem(at, action.view, action.tab, parsedKind(target), target?.kind === 'list' ? target.view.tabs : undefined);
      if (problem) across.push(problem);
    }
  }
  /* A dashboard's note, a banner too, opens a room by the same rule. Its target becomes a room only when this
     dashboard is reached from nav, home, a landing or a reachable dashboard; final payload projection still
     removes lost targets. */
  for (const source of ofKind('dashboard')) {
    const placed = [
      ...source.view.sections.map((section, i) => ({ section, at: `${source.at}, section ${i + 1}` })),
      ...(source.view.aside ?? []).map((section, i) => ({ section, at: `${source.at}, "aside", section ${i + 1}` })),
    ];
    for (const { section, at } of placed) {
      /* An embedded list's empty action names a tab the same way; only the tab is judged here, the view as before. */
      const empty = 'empty' in section && section.empty && typeof section.empty === 'object' ? section.empty.action : undefined;
      if (empty) {
        const target = views.get(empty.view);
        const problem = destinationTabProblem(
          `${at}, empty action`,
          empty.view,
          empty.tab,
          parsedKind(target),
          target?.kind === 'list' ? target.view.tabs : undefined,
        );
        if (problem) across.push(problem);
      }
      if (section.kind !== 'note' || !section.action || 'to' in section.action) continue;
      const { view, tab } = section.action;
      const target = views.get(view);
      const problem =
        destinationProblem(`${at}, note action`, view, parsedKind(target)) ??
        destinationTabProblem(`${at}, note action`, view, tab, parsedKind(target), target?.kind === 'list' ? target.view.tabs : undefined);
      if (problem) across.push(problem);
    }
  }
  const publicForms = new Set(forms.filter((view) => view.form.public).map((view) => view.key));
  /* What a landing may open and show: the public forms, and — with
     `auth.public` — every list and dashboard whose tables the public reads
     all of, as a signed-out home may name (appHome.ts). */
  const byKey = new Set(ctx.auth?.public?.byKey ?? []);
  /* A byKey table is opened one record at a time by its key (server/app/publicByKey.ts): no landing lists it. */
  const publicReads = new Set((ctx.auth?.public?.read ?? []).filter((table) => !byKey.has(table)));
  const openLists = new Map(
    ofKind('list')
      .filter((view) => publicReads.has(view.view.table))
      .map((view) => [view.key, view.view]),
  );
  const openViews = new Set([
    ...openLists.keys(),
    ...ofKind('dashboard')
      .filter((view) => view.tables.length && view.tables.every((table) => publicReads.has(table)))
      .map((view) => view.key),
  ]);
  const images = new Set(
    Object.entries(ctx.data.resources ?? {})
      .filter(([name, resource]) => resource.file && publicReads.has(name))
      .map(([name]) => name),
  );
  const landingsSaid = across.length;
  const landings = ofKind('landing').flatMap((view) => {
    const landing = gather(across, () =>
      parseLandingView(view.raw, view.at, {
        forms: publicForms,
        views: openViews,
        lists: openLists,
        images,
      }),
    );
    return landing ? [{ key: view.key, landing }] : [];
  });
  /* A landing that did not parse names nothing: what it would have opened is not known, so nothing is judged unreached. */
  const landingsRead = across.length === landingsSaid;
  const landingKeys = landings.flatMap(({ landing }) => landingViews(landing));
  /* A landing is the signed-out front page: what it shows or opens is for visitors who hold no role. */
  for (const key of landingKeys) {
    const view = views.get(key);
    const roles =
      view?.kind === 'form' ? view.form.roles : view?.kind === 'list' || view?.kind === 'dashboard' ? view.view.roles : undefined;
    if (roles)
      across.push(
        `${view!.at} names "roles", and the landing opens it to signed-out visitors, who hold none. Remove "roles", or the landing's link to it.`,
      );
  }
  /* A list or dashboard that names no roles is served to a signed-out visitor too, and would list a table the
     visitor may read only by a record's key: every read of it would be refused, so say it here instead. */
  for (const view of [...ofKind('list'), ...ofKind('dashboard')]) {
    if (view.view.roles) continue;
    const listed = (view.kind === 'list' ? [view.view.table] : view.tables).find((table) => byKey.has(table));
    if (listed)
      across.push(
        `${view.at} lists "${listed}", which auth.public opens to signed-out visitors only by a record's key ("byKey"), and names no "roles", so they are served it. Name the roles that may open it.`,
      );
  }
  if (landings.length > 1)
    across.push(`${where}: views "${landings[0].key}" and "${landings[1].key}" are both landings. An App has one front page.`);
  if (landings.length && !ctx.auth) {
    across.push(
      `${where}: a landing view requires "auth". An App without sign-in has no signed-out front door — every visitor already sees the App.`,
    );
  }

  /* An assistant with a page of its own is a room nav may place, by its word, as a view is (appAssistant.ts). */
  const assistantPage =
    isRecord(a.assistant) && Array.isArray(a.assistant.placement) && (a.assistant.placement as unknown[]).includes('page');
  if (assistantPage && views.has(ASSISTANT_ROOM))
    across.push(
      `${where}: views "${ASSISTANT_ROOM}" takes the word the assistant's page is placed by (assistant placement 'page'). Give the view another key.`,
    );
  const nav = gather(across, () => parseNav(a.nav, where, views, order, parsedKind, assistantPage, Object.keys(ctx.auth?.roles ?? {})));
  /* Workspaces stand in a band across the window (the header's switcher), which a header held in the sidebar's head cannot hold. */
  if (nav?.some((node) => 'group' in node && node.workspace) && isRecord(a.ui) && isRecord(a.ui.shell) && a.ui.shell.header === 'sidebar')
    across.push(
      `${where}: ui.shell.header 'sidebar' draws no bar across the window, and nav workspaces are picked in one: their tabs stand in the bar after the App's mark. Remove header, or say 'bar'.`,
    );
  /* A menu the App wrote leads with the overview it did not: the room every reader starts on is one they can go back to. */
  if (overview && nav?.length && !navViewKeys(nav).includes(OVERVIEW)) nav.unshift({ view: OVERVIEW });
  /* A record's tab is opened on its record (pages/<view>/[id]/<tab>.page.tsx): no visitor starts on one, and nothing
     else need reach it. */
  const recordTabKeys = order.filter((key) => {
    const view = views.get(key);
    return view?.kind === 'dashboard' && view.view.page?.record !== undefined;
  });
  const homeViews = new Map<string, HomeView>(
    order
      .filter((key) => !recordTabKeys.includes(key))
      .map((key) => {
        const view = views.get(key)!;
        if (view.kind === 'form') {
          return [
            key,
            {
              kind: 'form',
              tables: [],
              command: view.form.command.id,
              ...(view.form.public ? { public: true as const } : {}),
              ...(view.form.roles ? { roles: view.form.roles } : {}),
            },
          ];
        }
        const roles = view.kind === 'landing' ? undefined : view.view.roles;
        return [
          key,
          {
            kind: view.kind,
            tables: view.kind === 'list' ? [view.view.table] : view.kind === 'dashboard' ? view.tables : [],
            ...(roles ? { roles } : {}),
          },
        ];
      }),
  );
  const rules = gather(across, () =>
    parseHome(overview ? OVERVIEW : a.home, where, homeViews, ctx.auth, resourceCeiling(ctx.data).read, ctx.name),
  );
  /* What nothing opens is judged only once the menu, the home and the landing are all known: one that did not parse
     would make every room it names look orphaned. */
  if (!nav || !rules || !landingsRead) throw new AppProblems(across);
  // The assistant's room is nav's to place and no view's: nothing below serves it as one.
  const navKeys = navViewKeys(nav).filter((key) => views.has(key));

  /* A list, dashboard or signed-in form view nothing can open is a typo or
     an orphan; either way it would go unserved without a word. A public
     form is opened at its own address. Dashboard embeds, the lists metrics
     open and note actions are
     traversed only after a root reaches their dashboard: two orphan notes
     pointing at each other never manufacture a room. */
  /* A list a record's page embeds is opened by that page: a thread's posts, drawn only on the thread. */
  const pageEmbeds = Object.values(isRecord(a.pages) ? a.pages : {}).flatMap((page) =>
    (isRecord(page) && Array.isArray(page.sections) ? page.sections : []).flatMap((section) =>
      isRecord(section) && section.kind === 'view' && typeof section.view === 'string' ? [section.view] : [],
    ),
  );
  /* The header's New menu opens its views and the forms of its commands (ui.shell.new; app.ts checks the names). */
  const rawNew = (isRecord(a.ui) && isRecord(a.ui.shell) && Array.isArray(a.ui.shell.new) ? a.ui.shell.new.filter(isRecord) : []).flatMap(
    (entry) => (Array.isArray(entry.children) ? entry.children.filter(isRecord) : [entry]),
  );
  const newKeys = [
    ...rawNew.flatMap((entry) => (typeof entry.view === 'string' && views.has(entry.view) ? [entry.view] : [])),
    ...forms.filter(({ form }) => !form.public && rawNew.some((entry) => entry.command === form.command.id)).map(({ key }) => key),
  ];
  /* A free-form page is always served at its address, so a signed-in form it opens (`forms`) is reached from it. */
  const pageFormKeys = order.flatMap((key) => {
    const view = views.get(key);
    return view?.kind === 'dashboard' ? (view.view.page?.forms ?? []) : [];
  });
  /* A public page is the signed-out door's: opened at its address, never from the signed-in menu, which leaves it out
     unless it says `nav` (appPages.ts). Its address is its reference. */
  const publicPageKeys = order.filter((key) => {
    const view = views.get(key);
    return view?.kind === 'dashboard' && view.view.page?.public === true;
  });
  const siteAndOpenKeys = collectSiteAndOpenReachable(a, where, views, ofKind('list'), landings, across);
  const reachable = new Set([
    ...navKeys,
    ...rules.map((rule) => rule.view),
    ...landingKeys,
    ...apiViews,
    ...pageEmbeds,
    ...newKeys,
    ...pageFormKeys,
    ...publicPageKeys,
    ...recordTabKeys,
    ...siteAndOpenKeys,
  ]);
  for (const key of reachable) {
    const view = views.get(key);
    if (view?.kind !== 'dashboard') continue;
    for (const target of [
      ...view.embeds,
      ...[...view.view.sections, ...(view.view.aside ?? [])].flatMap((section) =>
        section.kind === 'note' && section.action && 'view' in section.action
          ? [section.action.view]
          : section.kind === 'metric' && section.view
            ? [section.view]
            : section.kind === 'firstRun'
              ? (section.steps ?? []).map((step) => step.view)
              : [],
      ),
    ])
      reachable.add(target);
  }
  for (const key of order) {
    const view = views.get(key)!;
    if (view.kind === 'form' && !view.form.public && !reachable.has(key)) {
      across.push(
        `${view.at} is a signed-in form referenced by nothing — not nav, not home, not the New menu (ui.shell.new), not a page's forms — so nothing could open it. Reference it, or remove it.`,
      );
    }
    /* A free-form page is served at its address, and a `nav: false` one is reached by the pages and components that
       link to it (`pageHref`, `openPage`), which this declaration cannot see: refusing it here refused pages other
       pages link to (a field report). Check reads their sources for those links and warns when it finds none
       ([page-unlinked], componentLint.ts). */
    if (view.kind === 'dashboard' && !view.view.page && !reachable.has(key)) {
      across.push(
        `${view.at} is referenced by nothing — not nav, not home, not a reachable dashboard's embed, metric or note action, or a landing's { kind: 'view' } section — so nothing could open it. Reference it, or remove it.`,
      );
    }
  }
  if (across.length) throw new AppProblems(across);
  /* A list nothing links to is still a list: a view is everything a visitor
     can open, and `nav` arranges the menu over some of them. An unlinked one
     is served at its address and offered by ⌘K, and no menu lists it — the
     lookup lists an ops App keeps (a code table, a log) without crowding the
     side menu. A dashboard stays refused: what it opens is only reached
     through it, and an orphan pair must not manufacture rooms. */
  for (const key of order) if (views.get(key)!.kind === 'list') reachable.add(key);
  /* So is a free-form page: served at its address, which another page or a component may link to with nav: false. */
  for (const key of order) {
    const view = views.get(key)!;
    if (view.kind === 'dashboard' && view.view.page) reachable.add(key);
  }

  /* The served set includes every ordinary root and every room a reachable
     dashboard opens. Navigation still decides the sidebar; an action target
     is a room only after its source dashboard is independently reachable. */
  const served: Record<string, AppListView | AppDashboardView | AppFormView> = {};
  for (const key of reachable) {
    const view = views.get(key)!;
    if (view.kind === 'landing' || (view.kind === 'form' && view.form.public)) continue;
    served[key] = view.kind === 'form' ? view.form : view.view;
  }
  /* Then the public forms, which no menu names: each is served at its own address. */
  for (const view of forms) if (view.form.public) served[view.key] = view.form;
  const [landing] = landings;
  const surfaces = ctx.surfaces?.length ? parseSurfaces(ctx.surfaces, ctx, views) : undefined;
  return {
    ...(surfaces ? { surfaces } : {}),
    views: served,
    nav,
    home: rules.map(({ at: _at, ...rule }) => rule),
    ...(landing ? { landing: { view: landing.key, content: landing.landing } } : {}),
  };
}

/*
 * A form's command is granted like any other, and for a signed-in form the
 * grant is its whole audience: one whose command no role holds could be
 * opened by nobody. A command a form runs creates its rows and names none,
 * so no action runs it on a record too.
 */
function checkForms(forms: readonly FormView[], ctx: ContentContext): void {
  const grants = Object.values(ctx.auth?.roles ?? {});
  const actions = Object.entries(ctx.data.resources ?? {}).flatMap(([name, resource]) =>
    (resource.actions ?? []).flatMap((action) => (action.command ? [{ name, id: action.command.id }] : [])),
  );
  for (const { at, form } of forms) {
    const id = form.command.id;
    const acting = actions.find((action) => action.id === id);
    if (acting) {
      throw new Error(
        `${at} runs the command "${id}", which an action on resources "${acting.name}" also runs. ` +
          "A form's command creates records and names none; an action's names the record it acts on. Register a command for each.",
      );
    }
    if (form.public) continue;
    /* Under "auth.rows" a signed-in form is served too: its command runs in
       the member's scope, so a row it inserts must land inside it (the scoped
       transaction refuses one that does not), and a tenant's owner column is
       the runtime's to fill, never the handler's. */
    if (!grants.some((grant) => grant.commands?.includes(id))) {
      throw new Error(
        `${at} runs the command "${id}", which no role in auth.roles is granted, so nobody could open the form. Grant it in auth.roles.<role>.commands.`,
      );
    }
  }
}

function viewKind(value: Record<string, unknown>, at: string): ParsedView['kind'] {
  const kind = value.kind;
  if (kind === undefined) {
    /* A view without its kind: say which one its keys suggest. */
    if (Object.hasOwn(value, 'sections')) throw new Error(`${at} has no "kind"; a dashboard view says kind: 'dashboard'.`);
    if (Object.hasOwn(value, 'from')) throw new Error(`${at} has no "kind"; a list view says kind: 'list'.`);
    throw new Error(
      `${at} has no "kind". A view is one of: list, dashboard, form or landing, written with listView(), dashboard(), commandForm() or landing(); a free-form page is a pages/*.page.tsx file.`,
    );
  }
  if (kind !== 'list' && kind !== 'dashboard' && kind !== 'landing' && kind !== 'form' && kind !== 'page') {
    throw new Error(
      `${at} has a "kind" of "${String(kind)}". A view is one of: list, dashboard, form or landing, written with listView(), dashboard(), commandForm() or landing(); a free-form page is a pages/*.page.tsx file.`,
    );
  }
  /* A free-form page is served as the dashboard that draws it (parsePageView). */
  return kind === 'page' ? 'dashboard' : kind;
}

/* ---------- list views ---------- */

/* A board or a split is a key of the list view that carries its options, so the view says which it is by the key and
   the two cannot be written together; the rest draw through `presentation`, written with their helpers. Both parse to
   the one `presentation` the rest of the platform reads. */
function listPresentation(v: Record<string, unknown>, at: string): AppListPresentation | undefined {
  const keyed = (['board', 'split', 'workstation', 'inbox', 'docs'] as const).filter((key) => v[key] !== undefined);
  const kind = isRecord(v.presentation) ? v.presentation.kind : undefined;
  if (kind === 'board' || kind === 'split' || kind === 'workstation' || kind === 'inbox' || kind === 'docs') {
    throw new Error(
      `${at} has a "presentation" of kind "${kind}". A ${kind} is a key of the list view: ${kind}: { ${kind === 'board' ? "by: 'status', primary: 'name'" : kind === 'docs' ? "body: 'content'" : "detail: ['name']"} }.`,
    );
  }
  if (keyed.length + (v.presentation === undefined ? 0 : 1) > 1) {
    throw new Error(
      `${at} has ${[...keyed.map((key) => `"${key}"`), ...(v.presentation === undefined ? [] : ['"presentation"'])].join(' and ')}. A list draws its rows one way: a board, a split, a workstation, an inbox, docs or a presentation.`,
    );
  }
  if (keyed.length === 0) return v.presentation === undefined ? undefined : parsePresentation(v.presentation, at);
  const key = keyed[0];
  if (!isRecord(v[key])) throw new Error(`${at}: "${key}" must be an object${key === 'board' ? ' with at least "by"' : ''}.`);
  allowKeys(
    v[key] as Record<string, unknown>,
    PRESENTATION_KEYS[key].filter((name) => name !== 'kind'),
    `${at}, "${key}"`,
  );
  return parsePresentation({ ...(v[key] as object), kind: key }, at);
}

/* A text filter's suggestions: the distinct values of a few of the list's own columns, offered as the reader types.
   Keyed by the filter they fill, which the list must declare: a suggestion for a box nobody draws is a typo. */
function parseSuggest(raw: unknown, filters: string[] | undefined, at: string): Record<string, string[]> {
  const where = `${at}, "suggest"`;
  if (!isRecord(raw) || !Object.keys(raw).length)
    throw new Error(
      `${where} must name a text filter and the columns whose values it suggests, like suggest: { title: ['make', 'model'] }.`,
    );
  const declared = (filters ?? []).map((name) => name.trim());
  return Object.fromEntries(
    Object.entries(raw).map(([filter, columns]) => {
      if (!declared.includes(filter))
        throw new Error(`${where} names "${filter}", which is not one of this list's "filters". Suggestions fill a filter the list draws.`);
      if (
        !Array.isArray(columns) ||
        !columns.length ||
        columns.some((column) => typeof column !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column.trim()))
      )
        throw new Error(`${where}, "${filter}" must be a list of the resource's own column names, like ['make', 'model'].`);
      return [filter, [...new Set((columns as string[]).map((column) => column.trim()))]];
    }),
  );
}

function parseListView(v: Record<string, unknown>, at: string, data: ParsedData): AppListView {
  allowKeys(v, [...LIST_VIEW_KEYS, 'realm'], at, LIST_VIEW_RENAMED);
  if (typeof v.from !== 'string' || !v.from.trim()) throw new Error(`${at} has no "from": a list view shows the rows of one resource.`);
  const table = v.from.trim();
  checkResourceSlot(table, `${at}, "from"`, data);
  checkDeclaredResource(table, `${at}, "from"`, data);
  const resource = data.resources![table];
  if (v.advancedFilters !== undefined && typeof v.advancedFilters !== 'boolean') {
    throw new Error(`${at}: "advancedFilters" must be true or false.`);
  }
  /* What a row is called in this list, where the record's own name says more than this reader needs: a patient's
     visits are titled by the therapist, not "Ana Ruiz with Maya Okafor" on every row. One of the columns the list
     shows, so nothing more is read; a reference says the record it names. */
  if (v.primary !== undefined) {
    if (typeof v.primary !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.primary.trim()))
      throw new Error(`${at}: "primary" must name one of the list's own columns, the one a row is titled by: primary: 'therapist_id'.`);
    const shown = Array.isArray(v.show) ? (v.show as unknown[]).map((one) => (typeof one === 'string' ? one : '')) : undefined;
    if (shown && !shown.includes(v.primary.trim()))
      throw new Error(
        `${at}: "primary" names "${v.primary.trim()}", which "show" does not list: a row is titled by a column the list shows.`,
      );
  }
  if (typeof v.filterBar === 'boolean')
    throw new Error(`${at}: "filterBar" is now one of 'bar', 'rail' or 'none': ${v.filterBar ? "true is 'bar'" : "false is 'none'"}.`);
  if (v.filterBar !== undefined && !FILTER_BARS.includes(v.filterBar as FilterBar)) {
    throw new Error(`${at}: "filterBar" must be 'bar', 'rail' (the filters as a rail of facets beside the rows) or 'none'.`);
  }
  if (v.quickAdd !== undefined && typeof v.quickAdd !== 'boolean') {
    throw new Error(`${at}: "quickAdd" must be true (inline resources.${table}.form, or the schema's New form) or false.`);
  }
  if (v.open === 'peek') throw new Error(`${at} has an "open" of "peek", which is now "drawer", as the New form's is.`);
  let openTarget: OpenTarget | undefined;
  if (v.open !== undefined) {
    if ((OPEN_MODES as readonly unknown[]).includes(v.open)) {
      openTarget = v.open as (typeof OPEN_MODES)[number];
    } else if (isRecord(v.open)) {
      for (const key of Object.keys(v.open)) {
        if (key !== 'page' && key !== 'param') throw new Error(`${at} "open" ${unknownKey(key, ['page', 'param'])}.`);
      }
      if (typeof v.open.page !== 'string' || !v.open.page.trim())
        throw new Error(`${at} has "open.page" that is not a non-empty page key.`);
      if (v.open.param !== undefined && (typeof v.open.param !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(v.open.param)))
        throw new Error(`${at} has "open.param" that is not a parameter name like "id".`);
      openTarget = { page: v.open.page.trim(), ...(typeof v.open.param === 'string' ? { param: v.open.param } : {}) };
    } else {
      throw new Error(`${at} has an "open" of "${String(v.open)}". Use "page", "drawer", "modal", or { page, param? }.`);
    }
  }
  if (v.filters !== undefined && !Array.isArray(v.filters)) throw new Error(`${at} has "filters" that are not a list of column names.`);
  /* A filter across a reference or over the rows that point at the record is held as the words its condition
     starts with (listFilters.ts), so everything downstream reads one kind of filter. */
  const filters = (v.filters as unknown[] | undefined)?.map((filter) => listFilterKey(filter, at));
  const words = new Map<string, string>();
  for (const filter of filters ?? []) {
    const word = filterAddressWord(filter);
    if (words.has(word)) throw new Error(`${at} names the filter "${words.get(word)}" twice.`);
    words.set(word, filter);
  }
  const suggest = v.suggest === undefined ? undefined : parseSuggest(v.suggest, filters, at);
  const importing = v.import === undefined ? undefined : parseViewImport(v.import, at);
  if (importing && !importing.command && resource.access !== 'write') {
    throw new Error(
      `${at} has "import" over resources "${table}", which the App does not write; importing creates records, which needs access 'write'.`,
    );
  }
  const presentation = listPresentation(v, at);
  if (presentation?.kind === 'calendar')
    for (const [i, span] of (presentation.backdrop ?? []).entries()) {
      const here = `${at}, presentation, backdrop${(presentation.backdrop?.length ?? 0) > 1 ? ` ${i + 1}` : ''}, "from"`;
      checkResourceSlot(span.from, here, data);
      checkDeclaredResource(span.from, here, data);
    }
  const empty = v.empty === undefined ? undefined : parseListEmpty(v.empty, at);
  const link = v.link === undefined ? undefined : parseListLink(v.link, `${at}, "link"`);
  if (empty && (presentation?.kind === 'calendar' || presentation?.kind === 'tree' || presentation?.kind === 'gantt')) {
    throw new Error(
      `${at} has "empty" and a ${presentation.kind} presentation. A ${presentation.kind} reads its own rows, so use its ordinary empty state.`,
    );
  }
  /* A split's list is the narrow pane beside a record; a rail beside it would leave the rows no room. */
  if (v.filterBar === 'rail' && presentation?.kind === 'split') {
    throw new Error(
      `${at} has filterBar 'rail' and a split presentation. A rail sits beside a full list; a split's list keeps the bar (or filterBar: 'none').`,
    );
  }
  /* A board over a machine's column defaults its lanes from the machine (app.ts withMachineLanes),
     and when the author supplies explicit "lanes", every lane must name a declared state of that machine. */
  if (presentation?.kind === 'board' && presentation.lanes !== undefined && resource?.machine?.column === presentation.by) {
    const known = new Set(resource.machine.states.map((state) => state.name));
    const unknown = presentation.lanes.filter((lane) => !known.has(lane));
    if (unknown.length) {
      throw new Error(
        `${at}: presentation "lanes" names ${unknown.map((lane) => JSON.stringify(lane)).join(', ')}, ` +
          `which ${unknown.length === 1 ? 'is not a state' : 'are not states'} of resources.${table}'s machine (${[...known].join(', ')}).`,
      );
    }
  }
  /* A card's place is the reader's to change by hand; a column the resource moves only through its actions never is. */
  if (presentation?.kind === 'board' && presentation.order !== undefined && resource?.machine?.column === presentation.order) {
    throw new Error(
      `${at}: presentation "order" names "${presentation.order}", which the machine of resources.${table} moves. ` +
        "A card's place is the reader's to change; name another numeric column.",
    );
  }
  let totals: string[] | undefined;
  if (v.totals !== undefined) {
    if (
      !Array.isArray(v.totals) ||
      !v.totals.length ||
      v.totals.some((c) => typeof c !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(c))
    ) {
      throw new Error(`${at} has "totals" that are not a list of the resource's own numeric columns.`);
    }
    if (new Set(v.totals).size !== v.totals.length) throw new Error(`${at} has "totals" that name one column twice.`);
    if (presentation) throw new Error(`${at} has "totals" and a ${presentation.kind} presentation; a footer of totals belongs to a grid.`);
    totals = v.totals as string[];
  }
  /* A grid's groups, by one of its own columns: the heads are a breakdown of that column, and the rows are read in its
     order (listQuestion.ts groupedQuestion). A record page's related list groups with an object, `{ by }`, because it
     pages its groups and reads the grouped record's facts; a list view's groups are its rows', so a column says it. */
  let group: string | undefined;
  if (v.group !== undefined) {
    if (typeof v.group !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.group.trim()))
      throw new Error(`${at}: "group" must name one of the resource's own columns: group: 'stage'.`);
    if (presentation)
      throw new Error(`${at} has "group" and a ${presentation.kind} presentation; heads over groups of rows belong to a grid.`);
    if (v.order !== undefined)
      throw new Error(
        `${at} has "group" and "order": a hand order ranks the whole list, and grouped rows stand by their group first. Keep one.`,
      );
    group = v.group.trim();
  }
  if (v.rowActions !== undefined) {
    if (typeof v.rowActions !== 'boolean') throw new Error(`${at}: "rowActions" must be true (a ⋯ menu on each row) or false.`);
    if (v.rowActions && presentation)
      throw new Error(`${at} has "rowActions" and a ${presentation.kind} presentation; a row menu belongs to a grid.`);
  }
  const editable = parseEditable(v, at, table, resource, presentation);
  if (v.density !== undefined && v.density !== 'comfortable' && v.density !== 'compact' && v.density !== 'workstation') {
    throw new Error(`${at} has a "density" of "${String(v.density)}". Use "comfortable", "compact" or "workstation".`);
  }
  /* Row height and column sizing are a grid's. A split's list is drawn as
     one; the card presentations draw no grid for either to reach. */
  for (const key of ['density', 'sizing'] as const) {
    if (v[key] !== undefined && presentation && presentation.kind !== 'split') {
      throw new Error(
        `${at} has "${key}" and a ${presentation.kind} presentation; ${key === 'density' ? 'a row height' : 'column sizing'} belongs to a grid.`,
      );
    }
  }
  /* A join table's list opens the record each row is about. The grid's rows only: a card, a lane or a
     split's pick is drawn and acted on as the row it is. */
  if (v.opens !== undefined) {
    if (typeof v.opens !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.opens.trim())) {
      throw new Error(`${at}: "opens" must name one of the resource's reference columns, whose record a row opens.`);
    }
    if (presentation)
      throw new Error(`${at} has "opens" and a ${presentation.kind} presentation; a row opens another record from a grid only.`);
  }
  if (presentation?.kind === 'split' && v.open !== undefined) {
    throw new Error(`${at} has "open" and a split presentation, which opens its rows in its own detail pane. Remove "open".`);
  }
  let actions: string[] | undefined;
  if (v.actions !== undefined) {
    if (!Array.isArray(v.actions)) throw new Error(`${at} has "actions" that are not a list of action ids.`);
    if (presentation?.kind !== 'queue' && presentation?.kind !== 'board' && presentation?.kind !== 'custom') {
      throw new Error(
        `${at} has "actions", which only a queue, a board or a custom list takes: a grid, a checklist or a split draws no actions, and a record page offers every one of resources.${table}.actions.`,
      );
    }
    const declared = (resource.actions ?? []).map((action) => action.id);
    actions = v.actions.map((id, i) => {
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error(`${at}, "actions" entry ${i + 1} is not an action id: a view lists the ids of resources.${table}.actions.`);
      }
      if (!declared.includes(id.trim())) {
        throw new Error(
          `${at}, "actions" names "${id.trim()}", which resources.${table}.actions does not declare. ` +
            (declared.length ? `It declares: ${declared.join(', ')}.` : 'It declares no actions.'),
        );
      }
      return id.trim();
    });
    if (new Set(actions).size !== actions.length) throw new Error(`${at} has "actions" that name one action twice.`);
  }
  /* The list's order, one key: "created_on desc" is how it reads when
     nothing else says one, and a list of named orders is the Sort menu a
     reader chooses from, the first of them the order the list opens in.
     Written like the query bar, so a chosen one is the query's own sort
     clause and the address carries it; the opening one is kept out of the
     bar, as a hand order is: it is the view's reading, not a question
     anyone asked. A tab's sort clause wins over it, and the menu over both.
     A hand order already is one, and a sort in the standing query would
     read every tab its own way. */
  let sort: string | undefined;
  let sorts: Array<{ label: string; sort: string }> | undefined;
  if (v.sort !== undefined) {
    if (Array.isArray(v.sort)) {
      if (v.sort.length < 2 || v.sort.length > 8)
        throw new Error(`${at} has a "sort" list that is not two to eight { label, sort }: one order is a string, "created_on desc".`);
      sorts = v.sort.map((entry, i) => {
        const here = `${at}, sort ${i + 1}`;
        if (!isRecord(entry)) throw new Error(`${here} is not an object { label, sort }.`);
        allowKeys(entry, ['label', 'sort'], here);
        if (typeof entry.label !== 'string' || !entry.label.trim() || entry.label.trim().length > 40)
          throw new Error(`${here} needs a "label" of at most 40 characters.`);
        if (typeof entry.sort !== 'string' || !SORT_TEXT.test(entry.sort)) {
          throw new Error(`${here} has a "sort" that is not written like the query bar: "price", "price desc", "year desc, mileage".`);
        }
        return {
          label: entry.label.trim(),
          sort: entry.sort.trim().replace(/\s+/g, ' '),
        };
      });
      if (new Set(sorts.map((entry) => entry.label)).size !== sorts.length)
        throw new Error(`${at} has a "sort" list with one label twice.`);
      sort = sorts[0]!.sort;
    } else if (typeof v.sort !== 'string' || !SORT_TEXT.test(v.sort)) {
      throw new Error(
        `${at} has a "sort" that is not written like the query bar ("created_on desc", "year desc, mileage") or a list of named orders, [{ label: 'Newest', sort: 'listed_on desc' }, …].`,
      );
    } else sort = v.sort.trim().replace(/\s+/g, ' ');
    if (v.order !== undefined) {
      throw new Error(
        `${at} has "sort" and "order": a hand order is the list's own reading already, kept in "${String(v.order).trim()}". Keep one.`,
      );
    }
    if (presentation?.kind === 'board' || presentation?.kind === 'calendar') {
      throw new Error(`${at} has "sort" and a ${presentation.kind} presentation, which orders its cards itself.`);
    }
  }
  /* A hand order: the numeric column each row's place is kept in, read
     ascending wherever nothing else sorts the question. A sort in the
     standing query would win on every tab, so the order could never be read
     and is refused; a tab's own sort, a header and the Sort menu are readings
     of their own, and hide the handles while they last. */
  let order: string | undefined;
  if (v.order !== undefined) {
    if (typeof v.order !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.order.trim())) {
      throw new Error(`${at}: "order" must name one of the resource's own numeric columns, holding each row's place in the list.`);
    }
    order = v.order.trim();
    if (presentation?.kind === 'board') {
      throw new Error(`${at} has "order" and a board presentation; a board keeps its cards' places in its presentation's "order".`);
    }
    if (
      presentation?.kind === 'calendar' ||
      presentation?.kind === 'split' ||
      presentation?.kind === 'tree' ||
      presentation?.kind === 'gantt'
    ) {
      const which = {
        calendar: 'puts each record on its day',
        split: 'reads its list beside a record',
        tree: 'puts each record under its parent',
        gantt: 'puts each record on its dates',
      }[presentation.kind];
      throw new Error(
        `${at} has "order" and a ${presentation.kind} presentation, which ${which}. ` +
          'A hand order is for a grid, a checklist, a queue or cards.',
      );
    }
    if (resource?.machine?.column === order) {
      throw new Error(
        `${at}: "order" names "${order}", which the machine of resources.${table} moves. ` +
          "A row's place is the reader's to change; name another numeric column.",
      );
    }
  }
  /* Single keys for the picked record's actions, in a split: the pane's header shows each beside its verb.
     Authored `shortcuts`; kept as the view's `keys`. */
  let keys: Record<string, string> | undefined;
  if (v.shortcuts !== undefined) {
    if (presentation?.kind !== 'split')
      throw new Error(`${at} has "shortcuts", which a split takes: they act on the record picked beside the list.`);
    if (!isRecord(v.shortcuts) || !Object.keys(v.shortcuts).length)
      throw new Error(`${at}: "shortcuts" must be an object of one key to an action id: { e: 'escalate' }.`);
    const declared = (resource?.actions ?? []).map((action) => action.id);
    keys = {};
    for (const [key, id] of Object.entries(v.shortcuts)) {
      if (!/^[a-z0-9]$/.test(key) || key === 'j' || key === 'k') {
        throw new Error(`${at}, "shortcuts" has "${key}": a key is one lowercase letter or digit, and J and K are the walk's own.`);
      }
      if (typeof id !== 'string' || !declared.includes(id.trim())) {
        throw new Error(
          `${at}, "shortcuts" maps "${key}" to ${JSON.stringify(id)}, which resources.${table}.actions does not declare. ` +
            (declared.length ? `It declares: ${declared.join(', ')}.` : 'It declares no actions.'),
        );
      }
      keys[key] = id.trim();
    }
    if (new Set(Object.values(keys)).size !== Object.keys(keys).length)
      throw new Error(`${at} has "shortcuts" that give one action two keys.`);
  }
  if (v.heading !== undefined && v.heading !== false) throw new Error(`${at}: "heading" is false, to draw the list without its title.`);
  /* A standing query is the conditions every tab reads under: the order is `sort`, the columns `show`. */
  const standingQuery = optionalText(v, 'query', at);
  if (standingQuery !== undefined) conditionsOnly(standingQuery, at);
  return {
    table,
    ...(sorts ? { sorts } : {}),
    ...(sort ? { sort } : {}),
    ...(order ? { order } : {}),
    ...(v.label === undefined ? {} : { label: parseCaption(v.label, `${at}.label`) }),
    ...(v.path === undefined ? {} : { path: parseRoutePath(v.path, at) }),
    ...(v.icon === undefined ? {} : { icon: parseIcon(v.icon, at) }),
    ...(v.realm === undefined ? {} : { realm: parseRealm(v.realm, at) }),
    ...(standingQuery === undefined ? {} : { query: standingQuery }),
    ...(v.show === undefined ? {} : { show: parseShow(v.show, at) }),
    ...(presentation ? { presentation } : {}),
    ...(empty ? { empty } : {}),
    ...(link ? { link } : {}),
    ...(v.tabs === undefined ? {} : { tabs: parseTabs(v.tabs, at) }),
    ...(filters === undefined ? {} : { filters }),
    ...(v.filterBar === undefined ? {} : { filterBar: v.filterBar as FilterBar }),
    ...(suggest ? { suggest } : {}),
    ...(v.advancedFilters === undefined ? {} : { advancedFilters: v.advancedFilters as boolean }),
    ...(v.primary === undefined ? {} : { primary: (v.primary as string).trim() }),
    ...(v.quickAdd === true ? { quickAdd: true as const } : {}),
    ...(favoriteFlag(v.favorite, at) ? { favorite: true as const } : {}),
    ...(totals ? { totals } : {}),
    ...(group ? { group } : {}),
    ...(v.density === undefined ? {} : { density: v.density as 'comfortable' | 'compact' | 'workstation' }),
    ...(v.rowActions === true ? { rowActions: true as const } : {}),
    ...(editable ? { editable } : {}),
    ...(openTarget === undefined ? {} : { open: openTarget }),
    ...(v.opens === undefined ? {} : { opens: (v.opens as string).trim() }),
    ...(v.sizing === undefined ? {} : { sizing: parseTableSizing(v.sizing, at) }),
    ...(actions ? { actions } : {}),
    ...(importing === undefined ? {} : { import: importing }),
    ...(keys ? { keys } : {}),
    ...(v.heading === false ? { heading: false as const } : {}),
    ...(countFlag(v.count, at) === undefined ? {} : { count: countFlag(v.count, at) }),
    ...(tabCountsFlag(v.tabCounts, at) === undefined ? {} : { tabCounts: tabCountsFlag(v.tabCounts, at) }),
    ...(savedViewsOff(v.savedViews, at) ? { savedViews: false as const } : {}),
  };
}

/* A list's say on its menu count (shared/menuCounts.ts): true or false over the rule. */
function countFlag(value: unknown, at: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${at}: "count" is true or false: whether the menu counts this list.`);
  return value;
}

/* A list's say on its tab badges: off by default; true counts each tab and saved view. */
function tabCountsFlag(value: unknown, at: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${at}: "tabCounts" is true or false: whether the tab strip counts each tab.`);
  return value;
}

/* A list's say on the views its readers save: on by default; false offers no Save and keeps none. */
function savedViewsOff(value: unknown, at: string): boolean {
  if (value !== undefined && typeof value !== 'boolean')
    throw new Error(`${at}: "savedViews" is true (the default) or false: whether readers may save views of this list.`);
  return value === false;
}

function parseTabs(raw: unknown, at: string): AppListTab[] {
  if (!Array.isArray(raw)) throw new Error(`${at} has "tabs" that are not an array.`);
  const tabs = parseEachTab(raw, at);
  /* An address word is matched without regard to case (namesTab), so an `Open` segment and a tab labelled "open" are one
     word: the first would win and the second never open. Refused with both, rather than left to the order. */
  const said = new Map<string, number>();
  tabs.forEach((tab, i) => {
    const word = tabSlug(tabKey(tab));
    if (!word) return;
    const first = said.get(word);
    if (first === undefined) said.set(word, i);
    else
      throw new Error(
        `${at}, tab ${first + 1} ("${tabs[first].label}") and tab ${i + 1} ("${tab.label}") are both the address word "${word}", ` +
          `which is matched without regard to case, so the second could never open. Rename one: a tab's label, or the segment it names.`,
      );
  });
  return tabs;
}

function parseEachTab(raw: unknown[], at: string): AppListTab[] {
  return readEach(raw, (entry, i) => {
    const here = `${at}, tab ${i + 1}`;
    if (!isRecord(entry)) throw new Error(`${here} is not an object.`);
    /* A tab's own order is its `sort`, kept as a sort clause after its conditions —
       "status = open sort due_on" — which every reader of the tab (its
       count, the address, a dashboard's embed) takes as it is, and which
       wins over the view's `sort`. */
    // `segment` is what a tab naming one unfolds to (appSegments.ts); its name is the tab's address.
    allowKeys(entry, ['label', 'query', 'segment', 'sort', 'empty'], here);
    if (typeof entry.label !== 'string' || !entry.label.trim()) throw new Error(`${here} has no "label".`);
    const query = optionalText(entry, 'query', here);
    const segment = typeof entry.segment === 'string' ? entry.segment : undefined;
    if (query !== undefined) conditionsOnly(query, here);
    if (entry.sort !== undefined && (typeof entry.sort !== 'string' || !SORT_TEXT.test(entry.sort))) {
      throw new Error(`${here} has a "sort" that is not written like the query bar: "due_on", "created_on desc", "year desc, mileage".`);
    }
    const sort = typeof entry.sort === 'string' ? entry.sort.trim().replace(/\s+/g, ' ') : undefined;
    /* What the tab says while nothing is under it, as a list's `empty` says it for the list as it opens. */
    const empty = entry.empty === undefined ? undefined : parseListEmpty(entry.empty, here);
    return {
      label: entry.label.trim(),
      query: sort === undefined ? query : `${query ? `${query} ` : ''}sort ${sort}`,
      ...(segment ? { segment, slug: segment } : {}),
      ...(empty ? { empty } : {}),
    };
  });
}

/** A view with the roles it names, checked against the App's (appViewRoles.ts). */
function withOpenRoles<V extends object>(view: V, raw: Record<string, unknown>, at: string, ctx: ContentContext): V & { roles?: string[] } {
  const roles = parseOpenRoles(raw.roles, at, ctx.auth);
  return roles ? { ...view, roles } : view;
}

/** Dashboard section helper: self-serve tenant webhooks Settings room (`webhooksForm('Webhooks')`). */
export function webhooksForm(
  title?: string,
  opts: Partial<Pick<AppDashSection, 'icon' | 'width'>> & { area?: string } = {},
): { kind: 'webhooks'; title?: string; icon?: AppDashSection['icon']; width?: SectionWidth; area?: string } {
  return {
    kind: 'webhooks',
    ...(title === undefined ? {} : { title }),
    ...opts,
  };
}

/** Dashboard section helper: self-serve tenant custom domains Settings room (`domainsForm('Custom domains')`). */
export function domainsForm(
  title?: string,
  opts: Partial<Pick<AppDashSection, 'icon' | 'width'>> & { area?: string } = {},
): { kind: 'domains'; title?: string; icon?: AppDashSection['icon']; width?: SectionWidth; area?: string } {
  return {
    kind: 'domains',
    ...(title === undefined ? {} : { title }),
    ...opts,
  };
}

/** Dashboard section helper: self-serve tenant usage, quotas & billing portal Settings room (`usageForm('Usage & billing')`). */
export function usageForm(
  title?: string,
  opts: Partial<Pick<AppDashSection, 'icon' | 'width'>> & { area?: string } = {},
): { kind: 'usage'; title?: string; icon?: AppDashSection['icon']; width?: SectionWidth; area?: string } {
  return {
    kind: 'usage',
    ...(title === undefined ? {} : { title }),
    ...opts,
  };
}

/** Dashboard section helper: self-serve tenant security & audit log viewer (`auditLog('Audit log')`). */
export function auditLog(
  title?: string,
  opts: Partial<Pick<AppDashSection, 'icon' | 'width'>> & { area?: string } = {},
): { kind: 'auditLog'; title?: string; icon?: AppDashSection['icon']; width?: SectionWidth; area?: string } {
  return {
    kind: 'auditLog',
    ...(title === undefined ? {} : { title }),
    ...opts,
  };
}

/** Dashboard section helper: self-serve tenant SSO (SAML/OIDC) & SCIM provisioning Settings room (`ssoForm('Single sign-on')`). */
export function ssoForm(
  title?: string,
  opts: Partial<Pick<AppDashSection, 'icon' | 'width'>> & { area?: string } = {},
): { kind: 'sso'; title?: string; icon?: AppDashSection['icon']; width?: SectionWidth; area?: string } {
  return {
    kind: 'sso',
    ...(title === undefined ? {} : { title }),
    ...opts,
  };
}

/** Dashboard section helper: verifiable tenant GDPR/portability archive export Settings room (`exportForm('Data export')`). */
export function exportForm(
  title?: string,
  opts: Partial<Pick<AppDashSection, 'icon' | 'width'>> & { area?: string } = {},
): { kind: 'dataExport'; title?: string; icon?: AppDashSection['icon']; width?: SectionWidth; area?: string } {
  return {
    kind: 'dataExport',
    ...(title === undefined ? {} : { title }),
    ...opts,
  };
}

/** Dashboard section helper: self-serve assistant knowledge base upload & management Settings room (`knowledgeForm('Knowledge base')`). */
export function knowledgeForm(
  title?: string,
  opts: Partial<Pick<AppDashSection, 'icon' | 'width'>> & { area?: string } = {},
): { kind: 'knowledge'; title?: string; icon?: AppDashSection['icon']; width?: SectionWidth; area?: string } {
  return {
    kind: 'knowledge',
    ...(title === undefined ? {} : { title }),
    ...opts,
  };
}
