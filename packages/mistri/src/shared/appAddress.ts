/**
 * An App's addresses: one canonical URI per thing it shows.
 *
 * A record is `/{app}/{route}/{id}` — `/compass/leads/127` — where the route
 * is the view that shows its table, so following a reference from a lead to
 * its account opens `/compass/accounts/13`, the account's own address, not a
 * path that grows with every hop. The walk that got there rides in history
 * state (client url.js), so Back and the crumbs still know it, and a link
 * pasted into chat is the record alone.
 *
 * The route a table's records are addressed through is decided once, here,
 * the same way for the client, the server and `mistri check`, over the
 * views the person reading is served — so a resident's repair is
 * `/my-requests/12` and the office's the same record at `/repairs/12`:
 *
 *   1. the resource's `view`, when it names one of the list views over it
 *      that this reader is served — a preference, passed over quietly for a
 *      person whose role is not served that view;
 *   2. else the first list view over the table in the menu's order that has
 *      no standing query and is not a split — the plain list of them — then
 *      the first without a standing query, then the first;
 *   3. else the page its records open through, by its `path` or key;
 *   4. else the table's own name.
 *
 * A view's route is its `path`, or its key; a page's likewise. Dashboards,
 * free-form pages and forms are their route alone. What the room on screen is showing
 * rides the address's parameters (client publicAddress.ts writes and reads
 * them; `mistri check --routes` lists each one a route reads):
 *
 *   list       `tab=` (a tab's label as a word; none is the first), `search=`
 *              (the name column's box), one per filter column
 *              (`make=Toyota`, `make=Toyota,Honda`, `price=..10000`,
 *              `year=2018..`), `sort=-price,year`, and `q=` for a question
 *              those cannot say, whole
 *   dashboard  `period=` (one of its windows, as a word; `all-time` where it
 *              opens on a `window` of its own), one per pick column
 *              (`owner_id=12`), and `period.<section>=` for a section with
 *              windows of its own, the section named by its title
 *   free-form  the parameters its `definePage` declares (`params: ['list',
 *   page       'line']` → `?list=12&line=3`), and nothing else
 *
 * A parameter a route does not offer is not read: a link naming a window or
 * a column the view no longer has lands on the view as it opens.
 *
 * The id segment is the primary key's value, or — where the resource says
 * `address: '<column>'` — that column's (a natural key the check proves NOT
 * NULL and unique). Composite keys are said under their parent where one of
 * their two columns is a reference to it (`/orders/12/lines/3`), otherwise
 * by name (`order_id=12,line=3`). A slug (`slug: true`) follows a numeric id
 * on a public page — `/forecourt/vehicles/1-2021-toyota-corolla` — and only
 * the leading id is read back, so any spelling of the rest finds the record.
 *
 * Values stay text end to end: an id past 2^53 is a string from the adapter
 * and a string here, never run through Number().
 *
 * Pure and dependency-light on purpose: the server's canonical redirect,
 * the check's route table and the browser's address bar must never disagree
 * about what an address means.
 */
import { filterAddressWord } from '@mistriwork/engine/shared/listFilters.js';
import { slug as slugOf } from '@mistriwork/engine/shared/slug.js';
import { tabKey } from '@mistriwork/engine/shared/addressParams.js';
import { SERVER_SEGMENTS } from '@mistriwork/engine/shared/mount.js';
import { ASSISTANT_ROOM, DIRECTORY_ROOM, REVIEW_ROOM, SETTINGS_ROOM } from '@mistriwork/engine/shared/servedApp.js';
export { ASSISTANT_ROOM, DIRECTORY_ROOM, REVIEW_ROOM, SETTINGS_ROOM } from '@mistriwork/engine/shared/servedApp.js';

/** Words an App route may not take: `new` is the New form's, the rest the server's own (mount.ts). */
export const RESERVED_PATHS: readonly string[] = ['new', ...SERVER_SEGMENTS, '_components', 'sign-in', 'welcome', 'form'];

/** The signed-in person's notifications, in an App that keeps an inbox (appNotify.ts). */
export const INBOX_SEGMENT = 'notifications';

/** One route segment as an author spells it in `path:`: the letters a view key allows. */
const ROUTE_PATH = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** One registered multi-segment or dynamic `definePage({ path })` route in the address book. */
interface PatternRoute {
  readonly view: string;
  readonly target: Extract<RouteTarget, { kind: 'dashboard' }>;
  /** Normalized pattern without leading slash (e.g. `'pieces/:category/:id'`, `'docs/*slug'`). */
  readonly pattern: string;
  /** Normalized segments (`'pieces'`, `':category'`, `'*slug'`). */
  readonly segments: readonly string[];
  readonly params: readonly string[];
  readonly catchAll: boolean;
  readonly literalCount: number;
}

interface ColumnLike {
  name: string;
  primaryKey: boolean;
  references?: { table: string; column: string };
}
interface TableLike {
  id: string;
  name: string;
  columns: readonly ColumnLike[];
}
interface ViewLike {
  table?: string;
  path?: string;
  query?: string;
  presentation?: { kind?: string };
  open?: import('@mistriwork/engine/shared/servedApp.js').OpenTarget;
  sections?: unknown;
  command?: unknown;
  /** A free-form page's manifest: `record` marks a record tab; `recordQuery` marks a `definePage({ record })` detail page. */
  page?: { params?: readonly string[]; record?: unknown; recordQuery?: { from: string; param?: string } };
}

export interface AddressBookInput {
  /** The App's views by key: a list names its `table`, a dashboard has `sections`, a form a `command`. */
  views: Readonly<Record<string, ViewLike>>;
  /** View keys in the menu's order (viewOrder): which list is a table's first. */
  order: readonly string[];
  /** What each resource says about its addresses, by resolved table id. */
  resources: Readonly<Record<string, { view?: string; address?: string; slug?: boolean }>>;
  /** The App's pages in load order — the first over a base is the one its records open through. */
  pages: readonly { id: string; base: string; path?: string; document?: unknown }[];
  tables: readonly TableLike[];
  /** The App keeps an inbox, whose room is `/{app}/notifications`. */
  inbox?: boolean;
  /** The assistant has a page of its own, `/{app}/assistant`, for the person served (appPayload.ts). */
  assistant?: boolean;
  /** The menu is long enough for a Directory, `/{app}/all-pages` (appPayload.ts), where no view or page took the word. */
  directory?: boolean;
  /** The views are what one person is served, not the whole App's: a resource's `view` naming one they are not
   * served is that person's to pass over, not a problem (the whole App's book still says a misnamed one). */
  projected?: boolean;
}

/** What a route's segment names. */
export type RouteTarget =
  | {
      kind: 'list';
      view: string;
      table: string;
      /** The words of the tabs after the first, which is the list as it opens (`?tab=decided`). */
      tabs?: string[];
      /** The filter columns it is refined by (`?make=Toyota`). */
      filters?: string[];
    }
  | {
      kind: 'dashboard';
      view: string;
      /** The dashboard offers windows of its own (`?period=`). */
      window?: true;
      /** The columns its picks are said by (`?owner_id=12`). */
      picks?: string[];
      /** Sections with windows of their own, by the name each rides the address under (`?period.<name>=`). */
      periods?: string[];
      /** A free-form page (`definePage`), drawn as a dashboard of its one component. */
      freeForm?: true;
      /** A free-form page's parameters it keeps its place in (`?list=12&line=3`). */
      params?: string[];
      /** When a list opens records into this free-form page (`open: { page }`), the table, param, and list it serves. */
      recordTable?: string;
      recordParam?: string;
      listView?: string;
    }
  | { kind: 'form'; view: string }
  | { kind: 'page'; page: string; table: string }
  | { kind: 'table'; table: string }
  | { kind: 'inbox' }
  | { kind: 'assistant' }
  | { kind: 'directory' }
  | { kind: 'settings' }
  | { kind: 'review' };

/** How one table's records are addressed. */
interface RecordRoute {
  segment: string;
  table: string;
  target: RouteTarget;
  /** The natural key column (`address:`), when the resource names one. */
  column?: string;
  /** A cosmetic slug follows a numeric id on public pages. */
  slug?: true;
  /** A two-column key one of whose columns references its parent: said under the parent's address. */
  parent?: { column: string; table: string; child: string };
}

export interface AddressBook {
  /** Segment → what it names. */
  routes: Map<string, RouteTarget>;
  /** View key → its single static segment (never contains `/` or `:`). */
  views: Map<string, string>;
  /** Multi-segment and dynamic `definePage({ path })` routes, ordered most-specific first. */
  patterns: PatternRoute[];
  /** View key → its multi-segment or dynamic `PatternRoute`. */
  viewPatterns: Map<string, PatternRoute>;
  /** Page id → its segment, where it has one of its own. */
  pages: Map<string, string>;
  /** Page id → its base table. */
  pageBase: Map<string, string>;
  /** Table id → the page its records open through. */
  defaultPage: Map<string, string>;
  /** Table id → how its records are addressed. */
  records: Map<string, RecordRoute>;
  tables: Map<string, TableLike>;
  /** Collisions and misnamed routes, for the check and the shell's count. */
  problems: string[];
}

/** An authored `path:` — one route segment, not a reserved word — or a refusal that names the fix. */
export function parseRoutePath(value: unknown, at: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !ROUTE_PATH.test(value)) {
    throw new Error(`${at}: "path" must be one address segment — lowercase letters, digits and hyphens, like "sales-dashboard".`);
  }
  if (RESERVED_PATHS.includes(value)) throw new Error(`${at}: "path" cannot be "${value}"; ${RESERVED_PATHS.join(', ')} are reserved.`);
  return value;
}

const isParamSeg = (s: string) => s[0] === ':' || s[0] === '*';

const isDashboard = (view: ViewLike) => Object.hasOwn(view, 'sections');
const words = (value: unknown): string[] => (Array.isArray(value) ? value.filter((word): word is string => typeof word === 'string') : []);
/* What a dashboard's address may say beyond its route: its window, its picks,
   each windowed section's own window — or, for a free-form page, the place it keeps. */
function parametersOf(
  view: ViewLike & { aside?: unknown; windows?: unknown; filters?: unknown; page?: { params?: unknown } },
): Omit<Extract<RouteTarget, { kind: 'dashboard' }>, 'kind' | 'view'> {
  if (view.page) {
    const params = words(view.page.params);
    return { freeForm: true as const, ...(params.length ? { params } : {}) };
  }
  const periods = [view.sections, view.aside]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .flatMap((section: { windowKey?: unknown }) => (typeof section?.windowKey === 'string' ? [section.windowKey] : []));
  const picks = words(view.filters);
  return {
    ...(words(view.windows).length ? { window: true as const } : {}),
    ...(picks.length ? { picks } : {}),
    ...(periods.length ? { periods } : {}),
  };
}
/** A list's parameters as the route table says them: its tabs by their words, and its filter columns. */
function listParametersOf(
  view: ViewLike & { tabs?: unknown; filters?: unknown },
): Omit<Extract<RouteTarget, { kind: 'list' }>, 'kind' | 'view' | 'table'> {
  const tabs = (Array.isArray(view.tabs) ? view.tabs : [])
    .slice(1)
    .flatMap((tab: { label?: unknown; slug?: string }) =>
      typeof tab?.label === 'string' && tabKey({ label: tab.label, slug: tab.slug }) ? [tabKey({ label: tab.label, slug: tab.slug })] : [],
    );
  // Each by its address word: a `has` filter's is `has.<table>.<column>` (listFilters.ts).
  const filters = words(view.filters).map(filterAddressWord);
  return { ...(tabs.length ? { tabs } : {}), ...(filters.length ? { filters } : {}) };
}
const isForm = (view: ViewLike) => Object.hasOwn(view, 'command');
const isList = (view: ViewLike | undefined): view is ViewLike & { table: string } =>
  Boolean(view && !isDashboard(view) && !isForm(view) && typeof view.table === 'string');

const describe = (target: RouteTarget): string => {
  switch (target.kind) {
    case 'list':
      return `the list view "${target.view}"`;
    case 'dashboard':
      return target.freeForm ? `the free-form page "${target.view}"` : `the dashboard "${target.view}"`;
    case 'form':
      return `the form "${target.view}"`;
    case 'page':
      return `the page "${target.page}"`;
    case 'inbox':
      return 'the notifications inbox';
    case 'assistant':
      return "the assistant's page";
    case 'directory':
      return 'the directory';
    case 'settings':
      return 'the settings';
    case 'review':
      return 'the review queue';
    default:
      return `the table "${target.table}"`;
  }
};

const primaryKeyOf = (table: TableLike | undefined): string[] =>
  table ? table.columns.filter((c) => c.primaryKey).map((c) => c.name) : [];

type AddressProblem =
  | { kind: 'reserved'; what: string; segment: string }
  | { kind: 'collision'; what: string; segment: string; held: RouteTarget }
  | { kind: 'patternCollision'; key: string; path: string; held: PatternRoute }
  | { kind: 'badView'; table: string; view: string }
  | { kind: 'badAddress'; table: string; address: string };

const formatAddressProblem = (problem: AddressProblem): string => {
  switch (problem.kind) {
    case 'reserved':
      return `${problem.what}: its address "${problem.segment}" is reserved (${RESERVED_PATHS.join(', ')}). Give it another "path".`;
    case 'collision':
      return `${problem.what}: its address "/${problem.segment}" is already ${describe(problem.held)}'s. Two routes cannot share a path; give one of them another "path".`;
    case 'patternCollision':
      return `views "${problem.key}": its path "/${problem.path}" collides with ${describe(problem.held.target)}'s "/${problem.held.pattern}".`;
    case 'badView':
      return `resources "${problem.table}": "view" names "${problem.view}", which is not a list view over "${problem.table}". It names the view its records are addressed through.`;
    case 'badAddress':
      return `resources "${problem.table}": "address" names "${problem.address}", which is not a column of "${problem.table}".`;
  }
};

function buildAddressBook(input: AddressBookInput, report: (problem: AddressProblem) => string): AddressBook {
  const book: AddressBook = {
    routes: new Map(),
    views: new Map(),
    patterns: [],
    viewPatterns: new Map(),
    pages: new Map(),
    pageBase: new Map(),
    defaultPage: new Map(),
    records: new Map(),
    tables: new Map(input.tables.map((table) => [table.id, table])),
    problems: [],
  };
  const reserved = new Set(RESERVED_PATHS);
  const seenPatterns = new Map<string, PatternRoute>();
  /* Claimed in a fixed order — views in the menu's, then pages, then the
     tables nothing else shows — so which of two claimants a collision keeps
     never depends on object key order. */
  const claim = (segment: string, target: RouteTarget, what: string, said: boolean): boolean => {
    if (reserved.has(segment)) {
      if (said) book.problems.push(report({ kind: 'reserved', what, segment }));
      return false;
    }

    const held = book.routes.get(segment);
    if (held) {
      if (said) book.problems.push(report({ kind: 'collision', what, segment, held }));
      return false;
    }
    book.routes.set(segment, target);
    return true;
  };
  /* Claimed first: an App that keeps an inbox has it at one address in
     every App, and a view that would take the word is told to take another. */
  if (input.inbox) book.routes.set(INBOX_SEGMENT, { kind: 'inbox' });
  if (input.assistant) book.routes.set(ASSISTANT_ROOM, { kind: 'assistant' });

  for (const key of input.order) {
    const view = input.views[key];
    if (!view) continue;
    /* A record's tab page is said under its record (`/compass/accounts/13/pipeline`, appPages.ts), as a
       document is: no route of its own. */
    if (view.page?.record) continue;
    const target: RouteTarget | undefined = isDashboard(view)
      ? { kind: 'dashboard', view: key, ...parametersOf(view) }
      : isForm(view)
        ? { kind: 'form', view: key }
        : isList(view)
          ? { kind: 'list', view: key, table: view.table, ...listParametersOf(view) }
          : undefined;
    if (!target) continue;
    const cleanPath = target.kind === 'dashboard' && target.freeForm && view.path ? view.path.replace(/^\/+|\/+$/g, '') : undefined;
    const segs = cleanPath ? cleanPath.split('/') : undefined;
    if (segs && segs.every(Boolean) && target.kind === 'dashboard' && (segs.length > 1 || isParamSeg(segs[0]!))) {
      const sig = segs.map((s) => (s[0] === ':' ? 'P' : s[0] === '*' ? 'W' : `L:${s}`)).join('/');
      const held = seenPatterns.get(sig);
      if (held) {
        book.problems.push(report({ kind: 'patternCollision', key, path: cleanPath!, held }));
        continue;
      }
      const route: PatternRoute = {
        view: key,
        target,
        pattern: cleanPath!,
        segments: segs,
        params: segs.filter(isParamSeg).map((s) => s.slice(1)),
        catchAll: segs[segs.length - 1]![0] === '*',
        literalCount: segs.filter((s) => !isParamSeg(s)).length,
      };
      seenPatterns.set(sig, route);
      book.patterns.push(route);
      book.viewPatterns.set(key, route);
      continue;
    }
    const segment = cleanPath || (view.path ?? key);
    // A key is always said: a view is its address, and a collision there is the author's to resolve.
    if (claim(segment, target, `views "${key}"`, true)) book.views.set(key, segment);
  }
  book.patterns.sort(
    (a, b) => Number(a.catchAll) - Number(b.catchAll) || b.literalCount - a.literalCount || b.segments.length - a.segments.length,
  );
  const listed = new Set([...book.views.keys()].flatMap((key) => (isList(input.views[key]) ? [input.views[key].table] : [])));
  for (const page of input.pages) {
    /* A document is said under its record (`/orders/12/invoice`, appDocuments.ts): no route, and never the page a
       record opens through. */
    if (page.document !== undefined) continue;
    book.pageBase.set(page.id, page.base);
    const first = !book.defaultPage.has(page.base);
    if (first) book.defaultPage.set(page.base, page.id);
    const segment = page.path ?? page.id;
    /* A page answers to its own address only where it needs one: its `path`
       is written, its base has no list to be addressed through, or it is a
       second page over the base. Otherwise `/compass/lead` stays what it
       always was — the lead table, read the older way — and the lead page's
       records are `/compass/leads/127`. A key a view already answers to is
       no collision the author made; a `path` they wrote is theirs, and said. */
    if (page.path === undefined && (!ROUTE_PATH.test(segment) || (first && listed.has(page.base)))) continue;
    if (claim(segment, { kind: 'page', page: page.id, table: page.base }, `pages "${page.id}"`, page.path !== undefined))
      book.pages.set(page.id, segment);
  }

  /* Claimed after every view and page: the Directory is the platform's own room, and an App that already uses the
     word keeps it, with no Directory address (its link still opens the room). */
  if (input.directory) claim(DIRECTORY_ROOM, { kind: 'directory' }, 'the directory', false);
  /* The reader's settings are every App's, claimed the same way: a view or page called "settings" is the App's own
     and keeps the word. */
  claim(SETTINGS_ROOM, { kind: 'settings' }, 'the settings', false);
  /* For review too: whether a reader is offered it is their grants' answer (the payload's `review`), but its address
     is the App's, so a link to it is one address for everyone and the room says when there is nothing for them. */
  claim(REVIEW_ROOM, { kind: 'review' }, 'the review queue', false);

  /* Free-form pages declaring `definePage({ record: { from, param? } })` receive clean record path segments
     (`/{app}/{page}/{id}` or `/{app}/{page}/{id}-{slug}` when the resource enables `slug: true`), including
     custom dynamic routes such as `path: '/pieces/:category/:id'`. */
  const recordPagesByTable = new Map<string, { segment: string; target: Extract<RouteTarget, { kind: 'dashboard' }> }>();
  for (const key of input.order) {
    const v = input.views[key];
    const recQuery = v?.page?.recordQuery;
    if (!recQuery?.from) continue;
    const matchedTable = input.tables.find((t) => t.id === recQuery.from || t.name === recQuery.from);
    if (!matchedTable) continue;
    const recParam = recQuery.param || primaryKeyOf(matchedTable)[0] || 'id';
    const seg = book.views.get(key);
    const target = seg ? book.routes.get(seg) : undefined;
    if (seg && target?.kind === 'dashboard' && target.freeForm) {
      target.recordTable = matchedTable.id;
      target.recordParam = recParam;
      if (!recordPagesByTable.has(matchedTable.id)) recordPagesByTable.set(matchedTable.id, { segment: seg, target });
      continue;
    }
    const pattern = book.viewPatterns.get(key);
    if (pattern && pattern.target.freeForm) {
      pattern.target.recordTable = matchedTable.id;
      pattern.target.recordParam = recParam;
    }
  }

  for (const table of input.tables) {
    const resource = Object.hasOwn(input.resources, table.id) ? input.resources[table.id] : undefined;
    const lists = input.order.filter((key) => book.views.has(key) && isList(input.views[key]) && input.views[key].table === table.id);
    let view: string | undefined;
    if (resource?.view !== undefined) {
      if (lists.includes(resource.view)) view = resource.view;
      else if (input.projected && !Object.hasOwn(input.views, resource.view)) view = undefined;
      else book.problems.push(report({ kind: 'badView', table: table.name, view: resource.view }));
    }
    view ??=
      lists.find((key) => !input.views[key].query && input.views[key].presentation?.kind !== 'split') ??
      lists.find((key) => !input.views[key].query) ??
      lists[0];
    let route: RecordRoute | undefined;
    if (view) {
      const openSpec = input.views[view]?.open;
      const openPageKey = openSpec && typeof openSpec === 'object' ? openSpec.page : undefined;
      const openPageSeg = openPageKey ? book.views.get(openPageKey) : undefined;
      const openPageTarget = openPageSeg ? book.routes.get(openPageSeg) : undefined;
      if (openPageSeg && openPageTarget?.kind === 'dashboard' && openPageTarget.freeForm) {
        openPageTarget.recordTable = table.id;
        openPageTarget.recordParam =
          openSpec && typeof openSpec === 'object' && openSpec.param ? openSpec.param : (primaryKeyOf(table)[0] ?? 'id');
        openPageTarget.listView = view;
        route = { segment: openPageSeg, table: table.id, target: openPageTarget };
      } else {
        route = { segment: book.views.get(view)!, table: table.id, target: { kind: 'list', view, table: table.id } };
      }
    }
    const recPage = recordPagesByTable.get(table.id);
    if (!route && recPage) route = { segment: recPage.segment, table: table.id, target: recPage.target };
    const page = book.defaultPage.get(table.id);
    if (!route && page && book.pages.has(page))
      route = { segment: book.pages.get(page)!, table: table.id, target: { kind: 'page', page, table: table.id } };
    if (!route) {
      const target: RouteTarget = { kind: 'table', table: table.id };
      /* Only a resource the App declares is the author's to be told about; one that serves nothing of its own (`{}`, or
         only access and ownership, which the served map drops) asks for no address, so losing one is not news. */
      const told = resource !== undefined && Object.keys(resource).length > 0;
      if (claim(table.id, target, `resources "${table.name}"`, told)) route = { segment: table.id, table: table.id, target };
    }
    if (!route) continue;
    if (resource?.address !== undefined) {
      if (table.columns.some((column) => column.name === resource.address)) route.column = resource.address;
      else book.problems.push(report({ kind: 'badAddress', table: table.name, address: resource.address }));
    }
    if (resource?.slug) route.slug = true;
    book.records.set(table.id, route);
  }

  /* Second pass: a parent must itself have an address said by its primary
     key, or the child's could not be written before the parent's name is
     known. */
  for (const route of book.records.values()) {
    if (route.column) continue;
    const key = book.tables.get(route.table)!.columns.filter((column) => column.primaryKey);
    if (key.length !== 2) continue;
    for (const [i, column] of key.entries()) {
      const reference = column.references;
      if (!reference || reference.table === route.table) continue;
      const parent = book.records.get(reference.table);
      const parentKey = primaryKeyOf(book.tables.get(reference.table));
      if (!parent || parent.column || parentKey.length !== 1 || parentKey[0] !== reference.column) continue;
      route.parent = { column: column.name, table: reference.table, child: key[1 - i].name };
      break;
    }
  }
  return book;
}

/** Every route the App answers to, and how each table's records are addressed (with author-facing diagnostics). */
export function appAddressBook(input: AddressBookInput): AddressBook {
  return buildAddressBook(input, formatAddressProblem);
}

/** Browser-lean address book (omits server check prose so bundlers tree-shake diagnostic strings out of client chunks). */
export function clientAddressBook(input: AddressBookInput): AddressBook {
  return buildAddressBook(input, () => '');
}

/** A view's own address, `/compass/leads` (or `/foundry/collections/featured`); undefined for a dynamic pattern or unknown key. */
export function viewAddress(book: AddressBook, appId: string, view: string): string | undefined {
  const segment = book.views.get(view);
  if (segment) return `/${encodeURIComponent(appId)}/${encodeURIComponent(segment)}`;
  const pattern = book.viewPatterns.get(view);
  return pattern && !pattern.params.length
    ? `/${encodeURIComponent(appId)}/${pattern.segments.map(encodeURIComponent).join('/')}`
    : undefined;
}

/** A public form's address, `/compass/form/inquiry`: never one of the App's rooms, so it needs no book. */
export const publicFormAddress = (appId: string, view: string): string => `/${encodeURIComponent(appId)}/form/${encodeURIComponent(view)}`;

/* ---------- ids ---------- */

/* The walk's own form spells a page `@page~id`, a list `view:query` and a
   New form `!new`: an App address escapes those marks inside a value, so a
   raw one in a segment always means the older form (readAppSegments). */
const encode = (value: unknown) =>
  encodeURIComponent(String(value)).replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const OLDER_MARKS = /[@~!:]/;

/** A key named column by column: `order_id=12,line=3`, each value escaped so a `,` or `=` in one is data. */
function namedKey(key: Readonly<Record<string, unknown>>, columns: readonly string[]): string | undefined {
  if (!columns.length || columns.some((column) => key[column] === undefined || key[column] === null)) return undefined;
  return columns.map((column) => `${column}=${encode(key[column])}`).join(',');
}

/** The text a record's name becomes after its id: "2021 Toyota Corolla" → "2021-toyota-corolla". */
export function addressSlug(label: string | undefined): string {
  return label ? slugOf(label, '') : '';
}

/**
 * Extract a human-readable slug source from a row object using `recordLabel` (e.g. `"{title}"`)
 * or common non-PK label columns (`title`, `name`, `label`), never falling back to a bare primary key.
 */
export function rowSlugText(
  row: Readonly<Record<string, unknown>>,
  recordLabel: string | undefined,
  pkColumns: readonly string[],
): string | undefined {
  if (recordLabel) {
    let missing = false;
    const formatted = recordLabel.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const value = row[name.trim()];
      if (value === undefined || value === null || String(value).trim() === '') {
        missing = true;
        return '';
      }
      return String(value);
    });
    if (!missing && formatted.trim()) return formatted.trim();
  }
  const pks = new Set(pkColumns);
  for (const col of ['title', 'name', 'label']) {
    if (pks.has(col)) continue;
    const value = row[col];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

type AppHrefTarget =
  | { kind: 'signIn' }
  | { kind: 'home' }
  | { kind: 'view'; view: string; params?: Readonly<Record<string, string>>; slug?: string }
  | { kind: 'record'; view: string; key: Readonly<Record<string, unknown>>; tab?: string; slug?: string }
  | { kind: 'page'; path: string; params?: Readonly<Record<string, string>>; slug?: string };

/**
 * Interpolate a `PatternRoute`'s segments from `params` (and optional `recordKey` / `slug`), returning the
 * URL-encoded path segments and the set of parameter names consumed by the path. Returns `undefined` if any
 * required `:param` or `*rest` segment has no value.
 */
export function patternSegments(
  book: AddressBook,
  pattern: PatternRoute,
  params: Readonly<Record<string, string | number | undefined>>,
  options?: { readonly slug?: string; readonly recordKey?: Readonly<Record<string, unknown>> },
): { readonly segments: string[]; readonly consumed: Set<string> } | undefined {
  const consumed = new Set<string>();
  const out: string[] = [];
  const { recordTable: recTable, recordParam = 'id' } = pattern.target;
  const recRoute = recTable ? book.records.get(recTable) : undefined;
  const pk0 = recTable ? primaryKeyOf(book.tables.get(recTable))[0] : undefined;
  const recKey = options?.recordKey;
  const formatId = (val: unknown) => {
    const s = String(val);
    return single(s, pk0) + (recRoute?.slug && options?.slug && /^\d+$/.test(s) ? `-${options.slug}` : '');
  };
  for (const seg of pattern.segments) {
    if (!isParamSeg(seg)) {
      out.push(encodeURIComponent(seg));
      continue;
    }
    const name = seg.slice(1);
    const val =
      params[name] ??
      (recKey && Object.hasOwn(recKey, name) ? recKey[name] : undefined) ??
      (name === recordParam && pk0 && recKey ? recKey[pk0] : undefined);
    if (val === undefined || val === null || String(val) === '') return undefined;
    consumed.add(name);
    if (seg[0] === ':') {
      out.push(recTable && name === recordParam ? formatId(val) : encode(val));
    } else {
      const parts = String(val).split('/').filter(Boolean);
      if (!parts.length) return undefined;
      for (const part of parts) out.push(encode(part));
    }
  }
  if (recTable && !pattern.catchAll && !pattern.params.includes(recordParam)) {
    const rawRec = params[recordParam] ?? (pk0 && recKey ? recKey[pk0] : undefined);
    if (rawRec !== undefined && rawRec !== null && String(rawRec) !== '') {
      consumed.add(recordParam);
      out.push(formatId(rawRec));
    }
  }
  return { segments: out, consumed };
}

/**
 * Resolve one canonical inside-App path (`/{app}/...`) for `useHref` across client SPA and SSR.
 * Record-backed free-form pages (`definePage({ record })` or `open: { page }`) fold their record param into
 * a clean path segment (`/item/1` or `/item/1-leica-m3-double-stroke` when `slug: true` and a slug/row is given).
 * Pattern-routed pages (`definePage({ path: '/pieces/:category/:id' })`) interpolate `:param` and `*rest`
 * segments cleanly and leave any remaining params in the query string.
 */
export function resolveAppHref(
  book: AddressBook,
  appId: string,
  to: AppHrefTarget,
  options?: { readonly slugForRow?: (table: string, row: Readonly<Record<string, unknown>>) => string | undefined },
): string | undefined {
  const root = `/${encodeURIComponent(appId)}`;
  const withParams = (path: string, params: Readonly<Record<string, string>> | undefined) => {
    const query = params ? new URLSearchParams(params).toString() : '';
    return query ? `${path}?${query}` : path;
  };
  if (to.kind === 'signIn') return `${root}/sign-in`;
  if (to.kind === 'home') return root;
  if (to.kind === 'view' || to.kind === 'page') {
    const key = to.kind === 'view' ? to.view : to.path;
    const slug = to.slug ? addressSlug(to.slug) : undefined;
    const pattern = book.viewPatterns.get(key);
    if (pattern) {
      const built = patternSegments(book, pattern, to.params ?? {}, slug ? { slug } : undefined);
      if (!built) return undefined;
      const rest = Object.fromEntries(Object.entries(to.params ?? {}).filter(([k]) => !built.consumed.has(k)));
      return withParams(`${root}/${built.segments.join('/')}`, Object.keys(rest).length ? rest : undefined);
    }
    const segment = book.views.get(key);
    if (!segment) return undefined;
    const target = book.routes.get(segment);
    if (target?.kind === 'dashboard' && target.recordTable && to.params) {
      const paramName = target.recordParam ?? 'id';
      const rawId = to.params[paramName];
      if (rawId) {
        const pkCol = primaryKeyOf(book.tables.get(target.recordTable))[0] ?? paramName;
        const segments = recordSegments(book, target.recordTable, { key: { [pkCol]: rawId }, via: segment, ...(slug ? { slug } : {}) });
        if (segments) {
          const rest = Object.fromEntries(Object.entries(to.params).filter(([k]) => k !== paramName));
          return withParams(`${root}/${segments.join('/')}`, Object.keys(rest).length ? rest : undefined);
        }
      }
    }
    return withParams(`${root}/${encodeURIComponent(segment)}`, to.params);
  }
  const pattern = book.viewPatterns.get(to.view);
  const segment = pattern ? undefined : book.views.get(to.view);
  const target = pattern ? pattern.target : segment ? book.routes.get(segment) : undefined;
  const table =
    target?.kind === 'list' ? target.table : target?.kind === 'dashboard' && target.recordTable ? target.recordTable : undefined;
  if (!table) return undefined;
  const slug = addressSlug(to.slug ?? options?.slugForRow?.(table, to.key)) || undefined;
  if (pattern) {
    const built = patternSegments(book, pattern, {}, { recordKey: to.key, slug });
    return built ? `${root}/${built.segments.join('/')}` : undefined;
  }
  const segments = recordSegments(book, table, {
    key: to.key,
    ...(target?.kind === 'dashboard' ? { via: segment } : {}),
    ...(to.tab ? { tab: to.tab } : {}),
    ...(slug ? { slug } : {}),
  });
  return segments ? `${root}/${segments.join('/')}` : undefined;
}

interface RecordAddress {
  /** The record's key: its primary key, as the walk holds it. */
  key: Readonly<Record<string, unknown>>;
  /** The natural key's value, when the route has one and it is known. */
  natural?: unknown;
  /** The record's name, for a slug where the route takes one. */
  slug?: string;
  /** The tab open on it, as its word. */
  tab?: string;
  /** The segment to say it under, when not the table's own: a split's, a second page's. */
  via?: string;
}

/**
 * A record's address after the App's id: `['leads', '127']`. Undefined when
 * the table has no route, or the key is incomplete — the caller writes the
 * walk's own form then. A natural-key route whose value is not known yet is
 * said by its primary key, named (`id=12`), which reads back without doubt.
 */
export function recordSegments(book: AddressBook, table: string, at: RecordAddress): string[] | undefined {
  const route = book.records.get(table);
  if (!route) return undefined;
  const pk = primaryKeyOf(book.tables.get(table));
  if (!pk.length) return undefined;
  const tab = at.tab ? [encode(at.tab)] : [];
  const segment = encode(at.via ?? route.segment);
  if (route.column) {
    if (
      at.natural !== undefined &&
      at.natural !== null &&
      String(at.natural) !== '' &&
      !String(at.natural).includes('=') &&
      String(at.natural) !== 'new'
    ) {
      return [segment, encode(at.natural), ...tab];
    }
    const named = namedKey(at.key, pk);
    return named ? [segment, named, ...tab] : undefined;
  }
  if (route.parent && at.via === undefined) {
    const parent = book.records.get(route.parent.table)!;
    const up = at.key[route.parent.column],
      down = at.key[route.parent.child];
    if (up !== undefined && up !== null && down !== undefined && down !== null) {
      return [encode(parent.segment), single(up), segment, single(down), ...tab];
    }
  }
  if (pk.length === 1) {
    const value = at.key[pk[0]];
    if (value === undefined || value === null) return undefined;
    let id = single(value, pk[0]);
    const words = route.slug && at.slug && /^\d+$/.test(String(value)) ? at.slug : '';
    if (words) id += `-${words}`;
    return [segment, id, ...tab];
  }
  const named = namedKey(at.key, pk);
  return named ? [segment, named, ...tab] : undefined;
}

/** One id, bare — unless bare would be read as something else: `new`, or nothing. */
function single(value: unknown, column?: string): string {
  const text = String(value);
  if (column && (text === 'new' || text === '')) return `${column}=${encode(text)}`;
  return encode(text);
}

/* ---------- reading ---------- */

type ParsedAddress =
  | { kind: 'route'; target: RouteTarget; params?: Record<string, string> }
  | { kind: 'new'; target: RouteTarget & { table: string } }
  /** One of the person's conversations with the assistant: `/assistant/{id}`. */
  | { kind: 'conversation'; target: RouteTarget; id: string }
  | {
      kind: 'record';
      target: RouteTarget;
      table: string;
      key: Record<string, string>;
      natural?: { column: string; value: string };
      tab?: string;
      slugged?: boolean;
      params?: Record<string, string>;
    };

const decode = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/** Match one `PatternRoute` against raw URL segments, decoding `:param`, `*rest`, and optional record key/slug. */
function matchPatternRoute(
  book: AddressBook,
  pattern: PatternRoute,
  raw: readonly string[],
  head: string | undefined,
): ParsedAddress | undefined {
  if (isParamSeg(pattern.segments[0] ?? '') && head !== undefined && RESERVED_PATHS.includes(head)) return undefined;
  const { recordTable: recTable, recordParam = 'id' } = pattern.target;
  const len = pattern.segments.length;
  const trailingRecord = Boolean(recTable && !pattern.catchAll && !pattern.params.includes(recordParam));
  if (pattern.catchAll ? raw.length < len : trailingRecord ? raw.length !== len && raw.length !== len + 1 : raw.length !== len)
    return undefined;
  const params: Record<string, string> = {};
  let recordRead: ReturnType<typeof readKey>;
  const takeRecord = (rawSeg: string, name: string) => {
    const read = readKey(book, recTable!, rawSeg);
    if (!read) return false;
    recordRead = read;
    const pkVal = Object.values(read.key)[0];
    if (pkVal !== undefined) params[name] = String(pkVal);
    return true;
  };
  for (let i = 0; i < len; i++) {
    const seg = pattern.segments[i]!;
    if (seg[0] === ':') {
      const name = seg.slice(1);
      if (recTable && name === recordParam) {
        if (!takeRecord(raw[i]!, name)) return undefined;
      } else {
        const val = decode(raw[i]!);
        if (!val) return undefined;
        params[name] = val;
      }
    } else if (seg[0] === '*') {
      const tail = raw.slice(i).map(decode);
      if (tail.some((v) => !v)) return undefined;
      params[seg.slice(1)] = tail.join('/');
    } else if (decode(raw[i]!) !== seg) return undefined;
  }
  if (trailingRecord && raw.length === len + 1 && !takeRecord(raw[len]!, recordParam)) return undefined;
  const extra = Object.keys(params).length ? { params } : {};
  return recordRead && recTable
    ? { kind: 'record', target: pattern.target, table: recTable, ...recordRead, ...extra }
    : { kind: 'route', target: pattern.target, ...extra };
}

/** Static single-segment route matching (views, records, child records, built-in rooms). */
function readStaticSegments(book: AddressBook, raw: readonly string[], head: string | undefined): ParsedAddress | undefined {
  /* A table's own name over a record (`/desk/incident/BLU-201`, where the
     incident's view is `tickets`) is read under the route its records are
     addressed through, and so said there — never as the older reading's
     table and question, which made a list of the id. The name alone stays
     the older reading's: `/compass/lead` is the lead table. */
  const named =
    head === undefined || raw.length < 2
      ? undefined
      : book.tables.has(head)
        ? book.records.get(head)
        : /* A page's id over a record is the same: a page that had no list view was `/deal/1270`, and a list view
             over its table, added later, moved the records to the list's address; the old one still opens them. */
          book.records.get(book.pageBase.get(head) ?? '');
  const target = head === undefined ? undefined : (book.routes.get(head) ?? (named && book.routes.get(named.segment)));
  if (!target) return undefined;
  if (raw.length === 1) return { kind: 'route', target };
  if (target.kind === 'assistant') {
    const id = raw.length === 2 ? decode(raw[1]) : undefined;
    return id ? { kind: 'conversation', target, id } : undefined;
  }
  if (target.kind === 'dashboard' && target.recordTable) {
    const read = readKey(book, target.recordTable, raw[1]);
    if (!read || raw.length > 2) return undefined;
    return { kind: 'record', target, table: target.recordTable, ...read };
  }
  if (
    target.kind === 'dashboard' ||
    target.kind === 'form' ||
    target.kind === 'inbox' ||
    target.kind === 'directory' ||
    target.kind === 'settings' ||
    target.kind === 'review'
  )
    return undefined;
  if (raw.length === 2 && raw[1] === 'new') return target.kind === 'page' ? undefined : { kind: 'new', target };
  const table = target.table;
  const read = readKey(book, table, raw[1]);
  if (!read) return undefined;
  if (raw.length === 2 || raw.length === 3) {
    const tab = raw.length === 3 ? decode(raw[2]) : undefined;
    if (raw.length === 3 && !tab) return undefined;
    return { kind: 'record', target, table, ...read, ...(tab ? { tab } : {}) };
  }
  if (raw.length > 5 || read.natural) return undefined;
  // A child keyed under this record: `/orders/12/lines/3`.
  const under = decode(raw[2]);
  const childTarget = under === undefined ? undefined : book.routes.get(under);
  const childTable = childTarget && 'table' in childTarget ? childTarget.table : undefined;
  const child = childTable ? book.records.get(childTable) : undefined;
  const pk = primaryKeyOf(book.tables.get(table));
  const down = decode(raw[3]);
  if (!childTarget || !child?.parent || child.parent.table !== table || pk.length !== 1 || down === undefined) return undefined;
  const tab = raw.length === 5 ? decode(raw[4]) : undefined;
  if (raw.length === 5 && !tab) return undefined;
  return {
    kind: 'record',
    target: childTarget,
    table: child.table,
    key: { [child.parent.column]: read.key[pk[0]], [child.parent.child]: down },
    ...(tab ? { tab } : {}),
  };
}

/**
 * An address after the App's id, read: the segments as the browser sent
 * them, still escaped. Undefined for anything that is not an App address —
 * a query-language segment, the walk's `@`/`~` forms — which the caller
 * reads the older way and rewrites.
 */
export function readAppSegments(book: AddressBook, raw: readonly string[]): ParsedAddress | undefined {
  if (!raw.length || raw.some((segment) => OLDER_MARKS.test(segment))) return undefined;
  const head = decode(raw[0]);
  const matchAny = (exact: boolean) => {
    for (const p of book.patterns) {
      if ((p.params.length === 0) !== exact) continue;
      const m = matchPatternRoute(book, p, raw, head);
      if (m) return m;
    }
    return undefined;
  };
  return (raw.length > 1 ? matchAny(true) : undefined) ?? readStaticSegments(book, raw, head) ?? matchAny(false);
}

/** An id segment as the table's route reads it. */
function readKey(
  book: AddressBook,
  table: string,
  raw: string,
): { key: Record<string, string>; natural?: { column: string; value: string }; slugged?: boolean } | undefined {
  const route = book.records.get(table);
  const pk = primaryKeyOf(book.tables.get(table));
  if (!pk.length) return undefined;
  if (raw.includes('=')) {
    const key: Record<string, string> = {};
    for (const pair of raw.split(',')) {
      const eq = pair.indexOf('=');
      const column = decode(pair.slice(0, eq)),
        value = decode(pair.slice(eq + 1));
      if (eq <= 0 || column === undefined || value === undefined || Object.hasOwn(key, column)) return undefined;
      key[column] = value;
    }
    const names = Object.keys(key);
    if (names.length === pk.length && pk.every((column) => Object.hasOwn(key, column))) return { key };
    if (route?.column && names.length === 1 && names[0] === route.column)
      return { key, natural: { column: route.column, value: key[route.column] } };
    return undefined;
  }
  const value = decode(raw);
  if (value === undefined || value === '') return undefined;
  if (route?.column) return { key: { [route.column]: value }, natural: { column: route.column, value } };
  if (pk.length !== 1) return undefined;
  if (route?.slug) {
    const leading = /^(\d+)(?:-.*)?$/s.exec(value);
    if (leading) return { key: { [pk[0]]: leading[1] }, ...(leading[1] !== value ? { slugged: true } : {}) };
  }
  return { key: { [pk[0]]: value } };
}

/* ---------- the check ---------- */

interface CatalogColumn extends ColumnLike {
  nullable: boolean;
}
interface CatalogTable extends TableLike {
  columns: readonly CatalogColumn[];
  unique?: readonly string[];
  uniquePairs?: ReadonlyArray<readonly [string, string]>;
}

/**
 * A natural key is an address only where the database keeps it one: NOT
 * NULL and unique by a constraint or a unique index the catalog reports.
 * Two rows under one key would make a shared link open whichever the
 * database found first, and a null would have no address at all, so the
 * check refuses rather than warns. The primary key alone proves itself.
 */
export function naturalKeyProblems(book: AddressBook, tenantOwned: (table: string) => boolean = () => false): string[] {
  const problems: string[] = [];
  for (const route of book.records.values()) {
    if (!route.column) continue;
    const table = book.tables.get(route.table) as CatalogTable | undefined;
    const column = table?.columns.find((candidate) => candidate.name === route.column);
    if (!table || !column) continue;
    const at = `resources "${table.name}": "address" names "${column.name}"`;
    if (column.nullable) problems.push(`${at}, which can be null. A natural key must be NOT NULL: a record without one has no address.`);
    const pk = primaryKeyOf(table);
    /* A tenant's rows are addressed within the tenant (every read is the
       session's tenant's), so a key unique beside one other column is one:
       `UNIQUE (tenant_id, number)` gives each customer its own ticket 1.
       Which column that is, the tenant policy says, not the App; but a
       tenant-owned table's every unique index must include its tenant
       column or the deployment refuses to start (tenantUniqueRefusal), so a
       pair that holds here, there holds with the tenant column. */
    const tenant = tenantOwned(table.id);
    const proven =
      (pk.length === 1 && pk[0] === column.name) ||
      Boolean(table.unique?.includes(column.name)) ||
      (tenant && Boolean(table.uniquePairs?.some((pair) => pair.includes(column.name) && pair[0] !== pair[1])));
    if (!proven)
      problems.push(
        `${at}, which the database does not keep unique. ${
          tenant
            ? `Add a UNIQUE constraint on it within its tenant, "UNIQUE (<tenant column>, ${column.name})"`
            : `Add a UNIQUE constraint or a unique index on "${column.name}" alone`
        }, so two records can never share an address.`,
      );
  }
  return problems;
}

/* ---------- the route table ---------- */

/**
 * An App mounted at the root beside other Apps (mount.ts): `/billing` is the
 * Billing App's before it is any route of this one, so a route of that name
 * could never be reached. `taken` is each other App's segment, by its id.
 */
export function mountClashes(book: AddressBook, taken: Readonly<Record<string, string>>): string[] {
  return Object.entries(taken).flatMap(([app, segment]) => {
    const out: string[] = [];
    const target = book.routes.get(segment);
    if (target) {
      out.push(
        `${describe(target)}: its address "/${segment}" is where the App "${app}" is mounted, beside this one at the root. ` +
          `Give it another "path", or mount "${app}" elsewhere (--mount ${app}=/<segment>).`,
      );
    }
    for (const pattern of book.patterns) {
      const first = pattern.segments[0];
      if (first && !isParamSeg(first) && first === segment) {
        out.push(
          `${describe(pattern.target)}: its path "/${pattern.pattern}" starts with "/${segment}", where the App "${app}" is mounted, beside this one at the root. ` +
            `Give it another "path", or mount "${app}" elsewhere (--mount ${app}=/<segment>).`,
        );
      }
    }
    return out;
  });
}

/**
 * Every route, one line each, as `mistri check --routes` prints it.
 * `home` is the App's home as the browser shows it (mount.ts `appHome`):
 * `/` at the root, `/compass` under its id, `/tools/` under a base path.
 */
export function routeTable(book: AddressBook, home: string): Array<{ path: string; what: string }> {
  const rows: Array<{ path: string; what: string }> = [{ path: home, what: 'home' }];
  const under = home.replace(/\/$/, '');
  const records = [...book.records.values()];
  for (const [segment, target] of book.routes) {
    const at = `${under}/${segment}`;
    const what = describe(target);
    if (target.kind === 'dashboard') {
      /* The route itself, then one line per parameter it reads, each said
         only where the dashboard offers it: a room's place, a window, a pick. */
      rows.push({ path: at, what });
      if (target.params)
        rows.push({ path: `${at}?${target.params.map((name) => `${name}=…`).join('&')}`, what: `${what}, at the place it keeps` });
      if (target.window) rows.push({ path: `${at}?period=…`, what: `${what}, over one of its windows` });
      for (const column of target.picks ?? []) rows.push({ path: `${at}?${column}=…`, what: `${what}, picked by "${column}"` });
      for (const key of target.periods ?? [])
        rows.push({ path: `${at}?period.${key}=…`, what: `${what}, the section "${key}"'s own window` });
      continue;
    }
    rows.push({ path: at, what });
    if (target.kind === 'list') {
      if (target.tabs) rows.push({ path: `${at}?tab=…`, what: `${what}, on one of its tabs (${target.tabs.join(', ')})` });
      if (target.filters) rows.push({ path: `${at}?{filter}=…`, what: `${what}, refined by its filters (${target.filters.join(', ')})` });
    }
    if (target.kind === 'list' || target.kind === 'table') rows.push({ path: `${at}/new`, what: `the New form over "${target.table}"` });
    for (const route of records.filter((route) => route.segment === segment)) {
      const table = book.tables.get(route.table)!;
      const id = route.column
        ? `{${route.column}}`
        : route.parent
          ? undefined
          : primaryKeyOf(table).length === 1
            ? `{${primaryKeyOf(table)[0]}}${route.slug ? '[-slug]' : ''}`
            : primaryKeyOf(table)
                .map((column) => `${column}={…}`)
                .join(',');
      if (id) rows.push({ path: `${at}/${id}`, what: `one record of "${table.name}"` });
      if (route.parent) {
        const parent = book.records.get(route.parent.table)!;
        rows.push({
          path: `${under}/${parent.segment}/{${route.parent.column}}/${segment}/{${route.parent.child}}`,
          what: `one record of "${table.name}", under its "${book.tables.get(parent.table)!.name}"`,
        });
      }
    }
  }
  for (const pattern of book.patterns) {
    const target = pattern.target;
    const what = describe(target);
    const recTable = target.recordTable;
    const recParam = target.recordParam ?? 'id';
    const recRoute = recTable ? book.records.get(recTable) : undefined;
    const displayPattern = pattern.segments
      .map((s) => (s[0] === ':' && recTable && s.slice(1) === recParam && recRoute?.slug ? `${s}[-slug]` : s))
      .join('/');
    const at = `${under}/${displayPattern}`;
    rows.push({ path: at, what });
    if (recTable && !pattern.catchAll && !pattern.params.includes(recParam)) {
      const table = book.tables.get(recTable);
      const pk = primaryKeyOf(table);
      const id = pk.length === 1 ? `{${pk[0]}}${recRoute?.slug ? '[-slug]' : ''}` : `{${recParam}}`;
      rows.push({ path: `${at}/${id}`, what: `one record of "${table?.name ?? recTable}"` });
    }
    const pathParamSet = new Set(pattern.params);
    if (recTable) pathParamSet.add(recParam);
    const queryParams = (target.params ?? []).filter((name) => !pathParamSet.has(name));
    if (queryParams.length) {
      rows.push({ path: `${at}?${queryParams.map((name) => `${name}=…`).join('&')}`, what: `${what}, at the place it keeps` });
    }
  }
  return rows;
}
