/**
 * A free-form page as a view: the keys the App loader writes from a
 * `pages/*.page.tsx` file (packages/mistri/src/server/app/appPages.ts), the
 * roles it is offered to, the forms it opens, and the dashboard of one custom
 * section it is served as. Split from appViews.ts, which parses every other
 * kind of view and calls parsePageView for this one; the head and the star are
 * a dashboard's too, so they live here and appViews imports them back.
 */
import type { AppPageRecord, AppPageRecordQuery, AppPageRowsEntry, AppPageRowsQuery, AppRoleGrant } from './appModel.js';
import { allowKeys, isRecord, optionalText } from '@mistriwork/engine/shared/model.js';
import { splitInclude, type ViewIncludeSpec } from '@mistriwork/engine/shared/viewInclude.js';
import { checkDeclaredResource, checkResourceSlot } from './appResourceBlocks.js';
import { parseIcon } from '@mistriwork/engine/shared/appIcons.js';
import { parseComponentDecl, parsePage, type ComponentDecl } from '@mistriwork/engine/shared/appComponents.js';
import { parseOpenRoles } from './appViewRoles.js';
import { isRegisteredCommand, registeredCommand } from './command.js';
import { parsePageRender, parsePageSeo, parsePublicCache } from './appPublicCache.js';
import { RESERVED_PATHS } from './appAddress.js';
import type { ContentContext, DashboardView, FormView, ParsedView } from './appViews.js';

/** A view's Favorites star is opt-in: true, or false, which is the same as leaving it out. */
export function favoriteFlag(value: unknown, at: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error(`${at}: "favorite" must be true (a star on the view) or false.`);
  return value;
}

/**
 * The keys of a free-form page as the App loader writes it from a
 * `pages/*.page.tsx` file (packages/mistri/src/server/app/appPages.ts) — never authored in
 * `views`, which refuses the kind. `heading` and `props` are the internal
 * Console's, whose pages are written as data.
 */
const PAGE_VIEW_KEYS = [
  'kind',
  'label',
  'path',
  'icon',
  'description',
  'heading',
  'head',
  'layout',
  'viewport',
  'favorite',
  'component',
  'reads',
  'optionalReads',
  'commands',
  'actions',
  'params',
  'loader',
  'loaders',
  'forms',
  'props',
  'roles',
  'public',
  'cache',
  'seo',
  'dynamicSeo',
  'render',
  'layouts',
  'record',
  'recordQuery',
  'rowsQuery',
] as const;

/**
 * `head`: the form a dashboard's or a page's head takes. `'compact'` is the title alone on one line with its verbs,
 * with no intro; `false` is a page that draws its own head, its title kept for a screen reader so the room keeps its
 * one h1, and the label still the document title, the crumb and the palette's word. Absent is the full head.
 */
export function parseHead(value: unknown, at: string): { head?: 'compact' | 'own'; headingHidden?: true } {
  if (value === undefined) return {};
  if (value === false) return { head: 'own', headingHidden: true };
  if (value === 'compact') return { head: 'compact' };
  throw new Error(`${at}: "head" is 'compact' (the title on one line with its verbs, no intro) or false (the page draws its own head).`);
}

/**
 * A free-form page: the whole page drawn by the author's component. It is
 * served as a dashboard of one full-width custom section — so its menu
 * entry, its home rule, its address and its favorite star are a
 * dashboard's, with nothing to learn twice — which says `page`: the
 * resources it reads, which gate it like a section's table gates a
 * dashboard (a reader who cannot read one is not served the page), the
 * commands it runs, the address parameters it keeps its place in and the
 * loader that reads for it on the server.
 *
 * Who is offered it is said once, here, by what it reads: every role a page
 * names must be granted every read, or the page is a mistake some role would
 * meet broken; one that names none is offered to the people's roles that
 * are — never a service role, which no person holds — and never to a
 * signed-out visitor unless it says `public: true`, when every read must be
 * one `auth.public` opens. A command is not a door: a reader the page is
 * offered to who may not run one of its commands meets the page without it
 * (the command's handle says `granted: false`, and the server refuses it as
 * it refuses any command not granted). A command no role offered the page
 * may run is a mistake, as an unreadable read is.
 */
export function parsePageView(
  v: Record<string, unknown>,
  key: string,
  at: string,
  ctx: ContentContext,
  views: ReadonlyMap<string, ParsedView>,
): DashboardView {
  allowKeys(v, PAGE_VIEW_KEYS, `${at} (a free-form page)`);
  if (typeof v.label !== 'string' || !v.label.trim()) throw new Error(`[page-file] ${at} is a free-form page and has no "title".`);
  const parsedPath = parsePagePath(v.path, `[page-path] ${at}`);
  const recordQuery = parsePageRecordQuery(v.recordQuery, at);
  const rowsQuery = parsePageRowsQuery(v.rowsQuery, at);
  const autoReads: string[] = [];
  if (recordQuery) autoReads.push(recordQuery.from);
  if (rowsQuery) {
    const sources = 'kind' in rowsQuery ? Object.values(rowsQuery.queries).map((q) => q.from) : [rowsQuery.from];
    for (const src of sources) if (!autoReads.includes(src)) autoReads.push(src);
  }
  const autoParams: Array<readonly [string, 'id' | 'text']> = [];
  if (recordQuery) autoParams.push([recordQuery.param, 'id']);
  if (parsedPath?.params.length) {
    for (const name of parsedPath.params) autoParams.push([name, 'text']);
  }
  const augmented: Record<string, unknown> =
    autoReads.length || autoParams.length
      ? {
          ...v,
          ...(autoReads.length
            ? {
                reads: Array.isArray(v.reads) ? [...new Set([...v.reads, ...autoReads])] : v.reads === undefined ? autoReads : v.reads,
              }
            : {}),
          ...(autoParams.length ? { params: mergePageParams(v.params, autoParams) } : {}),
        }
      : v;
  const page = parsePage(augmented, at);
  const forms = pageForms(v, at, views);
  for (const resource of page.reads) {
    checkResourceSlot(resource, `${at}, "reads"`, ctx.data);
    checkDeclaredResource(resource, `${at}, "reads"`, ctx.data);
  }
  for (const resource of page.optionalReads ?? []) {
    checkResourceSlot(resource, `${at}, "optionalReads"`, ctx.data);
    checkDeclaredResource(resource, `${at}, "optionalReads"`, ctx.data);
  }
  /* A signed-out visitor holds no role a read could be optional by: a public page reads what `auth.public` opens, all of it. */
  if (v.public === true && page.optionalReads?.length)
    throw new Error(
      `[page-public] ${at} is public and names "optionalReads": a public page reads only what "auth.public" opens, and every visitor reads all of it.`,
    );
  for (const command of page.commands) {
    if (!isRegisteredCommand(command)) {
      throw new Error(`[page-commands] ${at} runs the command "${command}", which the commands module does not register.`);
    }
  }
  if (v.public !== undefined && v.public !== true) throw new Error(`[page-public] ${at} has a "public" that is not true.`);
  if (v.public === true && page.actions.length)
    throw new Error(`[page-public] ${at}: a public page runs public commands, not actions: a signed-out visitor holds no role to run one.`);
  /* A fixed action (a machine's verb, `action(label, { set })`) is the resource's own, run by the reader the way its record page
     runs it, so it is found on a resource the page reads; a command is not one and is named in "commands". */
  for (const id of page.actions) {
    const offered = page.reads.flatMap((resource) => ctx.data.resources?.[resource]?.actions ?? []);
    const found = offered.find((action) => action.id === id);
    if (found?.command || (!found && offered.some((action) => action.command?.id === id)))
      throw new Error(`[page-action] ${at}: "${id}" is a command; name it in commands.`);
    if (!found) {
      const fixed = offered.filter((action) => !action.command).map((action) => `"${action.id}"`);
      throw new Error(
        `[page-action] ${at}: "${id}" is not a fixed action of ${page.reads.map((resource) => `"${resource}"`).join(', ')}, the resources it reads. Their fixed actions: ${fixed.join(', ') || 'none'}.`,
      );
    }
  }
  /* A public page's commands are run by a signed-out visitor through the page's own door (http/pageCommandRoutes.ts),
     as the public principal: only a command that is itself public, and one that makes its record rather than naming
     one, the way a public form's is. A signed-in page's need roles to be granted to. */
  if (v.public === true) {
    for (const command of page.commands) {
      const entry = registeredCommand(command);
      if (entry?.public !== true)
        throw new Error(
          `[page-commands] ${at} is public and runs "${command}", which is not public: a public page runs only commands that say public: true.`,
        );
      if (entry.targets === 'many')
        throw new Error(
          `[page-commands] ${at} is public and runs "${command}", which targets many records; a public command targets one or none.`,
        );
      if (entry.targets === 'one' && !(ctx.auth?.public?.read ?? []).includes(entry.target))
        throw new Error(`[page-commands] ${at} is public and runs "${command}" on "${entry.target}", which is not in auth.public.read.`);
    }
    if (page.commands.length && !ctx.auth)
      throw new Error(`[page-commands] ${at} runs public commands, and a public command needs "auth" (with "auth.public").`);
  } else if (page.commands.length && !ctx.auth?.roles)
    throw new Error(`[page-commands] ${at} runs commands, and commands need "auth" and "auth.roles".`);
  const record = pageRecord(v, page.reads, at, views);
  const roles = pageRoles(v, page, at, ctx);
  pageFormCoverage(forms, roles, at, ctx);
  const description = optionalText(v, 'description', at);
  if (v.heading !== undefined && v.heading !== false) throw new Error(`${at}: a page's "heading" is false, to draw it without its title.`);
  /* A bare page owns the window, so it has no head to shape: its title stays for a screen reader, as `head: false` keeps it. */
  if (v.layout !== undefined && v.layout !== 'bare')
    throw new Error(
      `[page-layout] ${at}: a free-form page's "layout" is 'bare' (no sidebar and no top bar); leave it out for the App's own frame.`,
    );
  if (v.layout === 'bare' && v.head !== undefined)
    throw new Error(
      `[page-layout] ${at} is bare and names "head": a bare page draws no head of the platform's (its title stays for a screen reader). Remove "head".`,
    );
  if (v.viewport !== undefined && v.viewport !== 'fixed')
    throw new Error(
      `[page-layout] ${at}: a free-form page's "viewport" is 'fixed' (locks the outer shell to 100dvh without outer scrollbars); leave it out for normal document scrolling.`,
    );
  if (v.cache !== undefined && v.public !== true) {
    throw new Error(`[page-cache] ${at} declares "cache", which is only allowed on a public page (public: true).`);
  }
  if ((v.seo !== undefined || v.dynamicSeo === true) && v.public !== true) {
    throw new Error(`[page-seo] ${at} declares "seo", which is only allowed on a public page (public: true).`);
  }
  const cache = v.cache === undefined ? undefined : parsePublicCache(v.cache, `[page-cache] ${at}`);
  const seo = v.seo === undefined ? undefined : parsePageSeo(v.seo, `[page-seo] ${at}`);
  const dynamicSeo = v.dynamicSeo === true ? true : undefined;
  const render = v.render === undefined ? undefined : parsePageRender(v.render, `[page-render] ${at}`);
  if (render === 'static' && v.public !== true) {
    throw new Error(
      `[page-render] ${at} declares render: 'static' (zero client JavaScript), which is only allowed on a public page (public: true).`,
    );
  }
  if (render === 'static' && (page.commands.length || forms.length)) {
    throw new Error(
      `[page-render] ${at} declares render: 'static' (zero client JavaScript) and also declares commands or forms, which require client hydration.`,
    );
  }
  const layouts: ComponentDecl[] | undefined =
    v.layouts === undefined
      ? undefined
      : Array.isArray(v.layouts)
        ? v.layouts.map((entry, i) => parseComponentDecl(entry, `${at}, layouts[${i}]`, 'page'))
        : (() => {
            throw new Error(`[page-layout] ${at}: "layouts" must be an array of layout component declarations.`);
          })();
  return {
    kind: 'dashboard',
    key,
    at,
    embeds: [],
    tables: page.reads,
    view: {
      ...(parsedPath ? { path: parsedPath.normalized } : {}),
      ...(v.heading === false ? { headingHidden: true as const } : {}),
      ...(v.layout === 'bare' ? { ...parseHead(false, at), layout: 'bare' as const } : parseHead(v.head, at)),
      ...(v.viewport === 'fixed' ? { viewport: 'fixed' as const } : {}),
      label: v.label.trim(),
      ...(description === undefined ? {} : { description }),
      sections: [
        {
          kind: 'custom',
          component: page.component,
          props: page.props,
          width: 'full',
        },
      ],
      page: {
        reads: page.reads,
        ...(page.optionalReads ? { optionalReads: page.optionalReads } : {}),
        commands: page.commands,
        ...(page.actions.length ? { actions: page.actions } : {}),
        params: page.params,
        ...(page.loader ? { loader: page.loader } : {}),
        ...(page.loaders?.length ? { loaders: page.loaders } : {}),
        ...(forms.length ? { forms: forms.map((form) => form.key) } : {}),
        ...(v.public === true ? { public: true as const } : {}),
        ...(cache ? { cache } : {}),
        ...(seo ? { seo } : {}),
        ...(dynamicSeo ? { dynamicSeo } : {}),
        ...(render && render !== 'stream' ? { render } : {}),
        ...(layouts?.length ? { layouts } : {}),
        ...(record ? { record } : {}),
        ...(recordQuery ? { recordQuery } : {}),
        ...(rowsQuery ? { rowsQuery } : {}),
      },
      ...(v.icon === undefined ? {} : { icon: parseIcon(v.icon, at) }),
      ...(favoriteFlag(v.favorite, at) ? { favorite: true as const } : {}),
      ...(roles ? { roles } : {}),
    },
  };
}

const PAGE_PATH_SEGMENT = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PAGE_PATH_PARAM = /^[a-z][a-zA-Z0-9_]{0,31}$/;
const MAX_PAGE_PATH_SEGMENTS = 16;

/**
 * Validate and normalize `definePage({ path })`: accepts static single- or multi-segment paths (`'/pieces'`,
 * `'/collections/featured'`), dynamic `:param` segments (`'/category/:slug'`, `'/pieces/:category/:id'`), and a
 * trailing catch-all `*rest` segment (`'/docs/*slug'`).
 */
export function parsePagePath(
  value: unknown,
  at: string,
):
  | {
      readonly normalized: string;
      readonly segments: ReadonlyArray<
        | { readonly kind: 'literal'; readonly value: string }
        | { readonly kind: 'param'; readonly name: string }
        | { readonly kind: 'catchAll'; readonly name: string }
      >;
      readonly params: readonly string[];
      readonly isPattern: boolean;
    }
  | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`${at}: "path" must be a route pattern string like "/category/:slug" or "/docs/*slug".`);
  }
  if (/\s/.test(value)) {
    throw new Error(`${at}: "path" ("${value}") cannot contain spaces.`);
  }
  const stripped = value.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!stripped) {
    throw new Error(
      `${at}: "path" cannot be empty or "/". To make this page the App's home page, set "home" or "publicHome" in the App manifest.`,
    );
  }
  const rawParts = stripped.split('/');
  if (rawParts.length > MAX_PAGE_PATH_SEGMENTS) {
    throw new Error(`${at}: "path" has too many segments (at most ${MAX_PAGE_PATH_SEGMENTS}).`);
  }
  const segments: Array<
    | { readonly kind: 'literal'; readonly value: string }
    | { readonly kind: 'param'; readonly name: string }
    | { readonly kind: 'catchAll'; readonly name: string }
  > = [];
  const params: string[] = [];
  const seenParams = new Set<string>();
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i]!;
    if (!part) {
      throw new Error(`${at}: "path" ("${value}") has an empty segment ("//").`);
    }
    if (part.startsWith(':')) {
      const name = part.slice(1);
      if (!PAGE_PATH_PARAM.test(name) || name === 'period') {
        throw new Error(
          `${at}: dynamic segment "${part}" must be a lowercase parameter name starting with a letter (letters, digits, underscores; not "period").`,
        );
      }
      if (seenParams.has(name)) {
        throw new Error(`${at}: "path" repeats parameter ":${name}". Each dynamic segment must have a unique name.`);
      }
      seenParams.add(name);
      params.push(name);
      segments.push({ kind: 'param', name });
    } else if (part.startsWith('*')) {
      if (i !== rawParts.length - 1) {
        throw new Error(`${at}: catch-all segment "${part}" must be the final segment of "path".`);
      }
      const name = part.slice(1);
      if (!PAGE_PATH_PARAM.test(name) || name === 'period') {
        throw new Error(
          `${at}: catch-all segment "${part}" must name a lowercase parameter starting with a letter (letters, digits, underscores; not "period").`,
        );
      }
      if (seenParams.has(name)) {
        throw new Error(`${at}: "path" repeats parameter "*${name}". Each dynamic segment must have a unique name.`);
      }
      seenParams.add(name);
      params.push(name);
      segments.push({ kind: 'catchAll', name });
    } else {
      if (!PAGE_PATH_SEGMENT.test(part)) {
        throw new Error(
          `${at}: segment "${part}" in "path" must be lowercase letters, digits and hyphens, a dynamic ":param", or a trailing "*rest" catch-all.`,
        );
      }
      if (i === 0 && RESERVED_PATHS.includes(part)) {
        throw new Error(`${at}: "path" cannot start with "${part}"; ${RESERVED_PATHS.join(', ')} are reserved.`);
      }
      segments.push({ kind: 'literal', value: part });
    }
  }
  const normalized = segments.map((s) => (s.kind === 'literal' ? s.value : s.kind === 'param' ? `:${s.name}` : `*${s.name}`)).join('/');
  const isPattern = segments.length > 1 || segments[0]!.kind !== 'literal';
  return { normalized, segments, params, isPattern };
}

const PAGE_RECORD_QUERY_KEYS = ['from', 'param', 'show', 'include'] as const;

function mergePageParams(params: unknown, extra: ReadonlyArray<readonly [string, 'id' | 'text']>): unknown {
  if (!extra.length) return params;
  if (params === undefined) {
    const out: Record<string, 'id' | 'text'> = {};
    for (const [name, kind] of extra) {
      if (!Object.hasOwn(out, name)) out[name] = kind;
    }
    return out;
  }
  if (Array.isArray(params)) {
    const out = [...params];
    for (const [name] of extra) {
      if (!out.includes(name)) out.push(name);
    }
    return out;
  }
  if (isRecord(params)) {
    const out: Record<string, unknown> = { ...params };
    for (const [name, kind] of extra) {
      if (!Object.hasOwn(out, name)) out[name] = kind;
    }
    return out;
  }
  return params;
}

/**
 * Declarative primary record binding (`definePage({ record: { from, param?, show?, include? } })`): preloaded during
 * SSR (alongside any loader), fed into dynamic `seo({ record })`, and passed as the component's `record` prop.
 * Automatically implies `from` in `reads` and `param` (default `'id'`) in `params`.
 */
function parsePageRecordQuery(raw: unknown, at: string): AppPageRecordQuery | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new Error(`[page-record] ${at}: "record" must be an object: { from, param?, show?, include? }.`);
  }
  allowKeys(raw, PAGE_RECORD_QUERY_KEYS, `[page-record] ${at}.record`);
  if (typeof raw.from !== 'string' || !raw.from.trim()) {
    throw new Error(`[page-record] ${at}: record.from must be a non-empty resource name.`);
  }
  const from = raw.from.trim();
  const param = raw.param === undefined ? 'id' : raw.param;
  if (typeof param !== 'string' || !param.trim()) {
    throw new Error(`[page-record] ${at}: record.param must be a non-empty parameter name.`);
  }
  let show: string[] | undefined;
  if (raw.show !== undefined) {
    if (!Array.isArray(raw.show) || raw.show.some((col) => typeof col !== 'string' || !col.trim())) {
      throw new Error(`[page-record] ${at}: record.show must be a list of column names.`);
    }
    show = raw.show.map((col) => col.trim());
  }
  let include: ViewIncludeSpec | undefined;
  if (raw.include !== undefined) {
    if (!isRecord(raw.include)) {
      throw new Error(`[page-record] ${at}: record.include must be an object mapping alias names to parent or child specs.`);
    }
    /* Validate include structure at parse time using the same splitInclude parser as /api/view/run. */
    splitInclude(raw.include as ViewIncludeSpec);
    include = raw.include as ViewIncludeSpec;
  }
  return {
    from,
    param,
    ...(show ? { show } : {}),
    ...(include ? { include } : {}),
  };
}

const ROWS_MAP_KEY = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;
const MAX_ROWS_MAP_ENTRIES = 12;

function parsePageRowsEntry(raw: unknown, at: string): AppPageRowsEntry {
  if (!isRecord(raw)) {
    throw new Error(`[page-rows] ${at}: must be an object { from, where?, query?, show?, include?, sort?, limit? }.`);
  }
  allowKeys(raw, ['from', 'where', 'dynamicWhere', 'query', 'show', 'include', 'sort', 'limit'], `[page-rows] ${at}`);
  if (typeof raw.from !== 'string' || !raw.from.trim()) {
    throw new Error(`[page-rows] ${at}: "from" must name the resource whose rows this page reads.`);
  }
  const from = raw.from.trim();
  let where: Readonly<Record<string, unknown>> | undefined;
  if (raw.where !== undefined) {
    if (!isRecord(raw.where)) {
      throw new Error(`[page-rows] ${at}: "where" must be a filter object or a function ({ params }) => Where | false | undefined.`);
    }
    where = raw.where;
  }
  const dynamicWhere = raw.dynamicWhere === true ? (true as const) : undefined;
  let query: string | undefined;
  if (raw.query !== undefined) {
    if (typeof raw.query !== 'string') throw new Error(`[page-rows] ${at}: "query" must be a query string.`);
    if (raw.query.trim()) query = raw.query.trim();
  }
  let show: string[] | undefined;
  if (raw.show !== undefined) {
    if (!Array.isArray(raw.show) || raw.show.some((col) => typeof col !== 'string' || !col.trim())) {
      throw new Error(`[page-rows] ${at}: "show" must be a list of column names.`);
    }
    show = raw.show.map((col) => col.trim());
  }
  let include: ViewIncludeSpec | undefined;
  if (raw.include !== undefined) {
    if (!isRecord(raw.include)) {
      throw new Error(`[page-rows] ${at}: "include" must be an object mapping alias names to parent or child specs.`);
    }
    splitInclude(raw.include as ViewIncludeSpec);
    include = raw.include as ViewIncludeSpec;
  }
  let sort: string | undefined;
  if (raw.sort !== undefined) {
    if (typeof raw.sort !== 'string' || !raw.sort.trim()) throw new Error(`[page-rows] ${at}: "sort" must be a non-empty sort string.`);
    sort = raw.sort.trim();
  }
  let limit: number | undefined;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 500) {
      throw new Error(`[page-rows] ${at}: "limit" must be an integer between 1 and 500.`);
    }
    limit = raw.limit;
  }
  return {
    from,
    ...(where ? { where } : {}),
    ...(dynamicWhere ? { dynamicWhere } : {}),
    ...(query ? { query } : {}),
    ...(show ? { show } : {}),
    ...(include ? { include } : {}),
    ...(sort ? { sort } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/**
 * Validate `definePage({ rows })`: accepts either a single collection query
 * (`{ from, where?, query?, show?, include?, sort?, limit? }`) or a named map of queries
 * (`{ listings: { from, ... }, sellers: { from, ... } }`), preloaded in parallel during SSR and SPA navigation.
 */
function parsePageRowsQuery(raw: unknown, at: string): AppPageRowsQuery | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new Error(`[page-rows] ${at}: "rows" must be a query object { from, ... } or a named map { name: { from, ... } }.`);
  }
  if (raw.kind === 'map' && isRecord(raw.queries)) {
    allowKeys(raw, ['kind', 'queries'], `[page-rows] ${at}, rows`);
    const entries = Object.entries(raw.queries);
    if (!entries.length || entries.length > MAX_ROWS_MAP_ENTRIES) {
      throw new Error(`[page-rows] ${at}: "rows" map must declare between 1 and ${MAX_ROWS_MAP_ENTRIES} named queries.`);
    }
    const queries: Record<string, AppPageRowsEntry> = {};
    for (const [name, entry] of entries) {
      if (!ROWS_MAP_KEY.test(name) || name === 'from') {
        throw new Error(`[page-rows] ${at}: rows key "${name}" must be a valid identifier and cannot be "from".`);
      }
      queries[name] = parsePageRowsEntry(entry, `${at}, rows.${name}`);
    }
    return { kind: 'map', queries };
  }
  return parsePageRowsEntry(raw, `${at}, rows`);
}

/* The tab words a record's page says itself after a record's address: a page tab named one would never be reached. */
const RECORD_WORDS = new Set(['new', 'edit']);
const TAB_WORD = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * A page that is a record's tab (`pages/accounts/[id]/map.page.tsx`, placed by appPages.ts): under a list view the App
 * declares, reading that view's resource, so the record the tab is drawn on is one the page may read.
 */
function pageRecord(
  v: Record<string, unknown>,
  reads: readonly string[],
  at: string,
  views: ReadonlyMap<string, ParsedView>,
): AppPageRecord | undefined {
  if (v.record === undefined) return undefined;
  const record = v.record;
  if (!isRecord(record) || typeof record.view !== 'string' || typeof record.tab !== 'string')
    throw new Error(`[page-file] ${at}: "record" is where a record's tab is drawn, { view, tab }, and comes from its file's place.`);
  const list = views.get(record.view);
  if (list?.kind !== 'list') {
    const lists = [...views.values()].filter((each) => each.kind === 'list').map((each) => each.key);
    throw new Error(
      `[page-file] ${at} is a record's tab under "${record.view}", which is not a list view this App declares. A record's tab lives at pages/<list view>/[id]/<tab>.page.tsx; the list views: ${lists.join(', ') || 'none'}.`,
    );
  }
  if (!TAB_WORD.test(record.tab) || RECORD_WORDS.has(record.tab))
    throw new Error(
      `[page-file] ${at}: "${record.tab}" is not a record's tab word — lowercase letters, digits and hyphens, and not ${[...RECORD_WORDS].join(' or ')}.`,
    );
  for (const name of ['path', 'params', 'loader', 'loaders', 'public', 'favorite', 'head', 'layout', 'rowsQuery'] as const)
    if (v[name] !== undefined)
      throw new Error(
        `[page-file] ${at} is a record's tab and has "${name}": a tab is drawn on its record's page, at its record's address, so it takes none.`,
      );
  const table = list.view.table;
  if (!reads.includes(table))
    throw new Error(
      `[page-file] ${at} is a tab of a "${table}" record and does not read "${table}": add it to reads, so the record it is drawn on is one it may read.`,
    );
  return { view: record.view, table, tab: record.tab };
}

/**
 * `forms: ['apply']`: the App's form views a page opens (`page.useForm('apply')`). Each is a form view the App
 * declares. A public page may name a signed-in one too, for the members who read it: a visitor is not served that
 * form's view, so `useForm` reads it as not granted and the page draws no door, and the server checks the grant on
 * every submit. A signed-in form a page names is reached from that page, so it needs no menu entry of its own.
 */
function pageForms(v: Record<string, unknown>, at: string, views: ReadonlyMap<string, ParsedView>): FormView[] {
  if (v.forms === undefined) return [];
  if (!Array.isArray(v.forms) || v.forms.some((name) => typeof name !== 'string' || !name.trim()))
    throw new Error(`[page-forms] ${at} has "forms" that are not a list of form view keys: forms: ['apply'].`);
  return [...new Set((v.forms as string[]).map((name) => name.trim()))].map((name) => {
    const view = views.get(name);
    if (view?.kind !== 'form') {
      const declared = [...views.values()].filter((each) => each.kind === 'form').map((each) => `"${each.key}"`);
      throw new Error(
        `[page-forms] ${at} opens the form "${name}", which is not a form view this App declares. Its form views: ${declared.join(', ') || 'none'}.`,
      );
    }
    return view;
  });
}

/* A signed-in form a page opens is some offered role's to submit, or the page offers a door no reader could use: the
   same mistake as a command no offered role is granted. The server still checks the grant on every submit. */
function pageFormCoverage(forms: readonly FormView[], roles: readonly string[] | undefined, at: string, ctx: ContentContext): void {
  const grants = ctx.auth?.roles;
  if (!grants || !roles) return;
  for (const { key, form } of forms) {
    if (form.public) continue;
    const offered = form.roles ? roles.filter((role) => form.roles!.includes(role)) : roles;
    if (!offered.some((role) => (grants[role]?.commands ?? []).includes(form.command.id)))
      throw new Error(
        `[page-coverage] ${at} opens the form "${key}", whose command "${form.command.id}" no role the page is offered to is granted. Grant it to one, or leave the form out of "forms".`,
      );
  }
}

/**
 * The roles a free-form page is offered to. Named, each must be granted
 * what the page reads (`page-coverage`); unnamed, the roles that are, but
 * a service role. Either way each command it runs must be some offered
 * role's. A public page names none: it is everyone's, a signed-out
 * visitor's too, and reads only what `auth.public` opens.
 */
function pageRoles(
  v: Record<string, unknown>,
  page: { reads: string[]; optionalReads?: string[]; commands: string[] },
  at: string,
  ctx: ContentContext,
): string[] | undefined {
  const grants = ctx.auth?.roles;
  if (v.public === true) {
    if (v.roles !== undefined) throw new Error(`[page-public] ${at} is public and names "roles": a public page is everyone's.`);
    const open = new Set(ctx.auth?.public?.read ?? []);
    if (!ctx.auth?.public)
      throw new Error(`[page-public] ${at} is public, and the App opens nothing to signed-out visitors (auth.public).`);
    const closed = page.reads.find((resource) => !open.has(resource));
    if (closed) throw new Error(`[page-public] ${at} is public and reads "${closed}", which "auth.public" does not open.`);
    /* A byKey table is read one record at a time by its key (server/app/publicByKey.ts); a page's reads list theirs. */
    const keyed = page.reads.find((resource) => ctx.auth?.public?.byKey?.includes(resource));
    if (keyed)
      throw new Error(
        `[page-public] ${at} is public and reads "${keyed}", which "auth.public" opens only by a record's key ("byKey"): a page's reads list their rows.`,
      );
    return undefined;
  }
  if (!grants) return parseOpenRoles(v.roles, at, ctx.auth);
  const reads = (grant: AppRoleGrant, resource: string) =>
    grant.read === true || (Array.isArray(grant.read) && grant.read.includes(resource));
  const unread = (grant: AppRoleGrant): string | undefined => page.reads.find((resource) => !reads(grant, resource));
  /* Each command is some offered role's to run, or no one could: a mistake, as an unreadable read is. */
  const runnable = (offered: readonly string[]) => {
    const stray = page.commands.find((command) => !offered.some((role) => (grants[role].commands ?? []).includes(command)));
    if (stray !== undefined) {
      throw new Error(
        `[page-coverage] ${at} runs "${stray}", which no role it is offered to is granted. Grant it to one, or leave it out of "commands".`,
      );
    }
  };
  /* An optional read (`optionalReads`) is no part of who is offered the page: a role without the grant opens the page
     and that read answers `refused`, before anything is read (http/pageLoad.ts). One that no offered role is granted
     is a read nobody could make: a mistake, as a command no offered role may run is. */
  const someoneReads = (offered: readonly string[]) => {
    const dead = (page.optionalReads ?? []).find((resource) => !offered.some((role) => reads(grants[role], resource)));
    if (dead !== undefined) {
      throw new Error(
        `[page-coverage] ${at} names "${dead}" in "optionalReads", which no role it is offered to is granted. Grant it to one, or leave it out.`,
      );
    }
  };
  const named = parseOpenRoles(v.roles, at, ctx.auth);
  if (named) {
    for (const role of named) {
      const missing = unread(grants[role]);
      if (missing !== undefined) {
        throw new Error(
          `[page-coverage] ${at} is offered to the role "${role}", which is not granted "${missing}". ` +
            `Every role a page names reads all its "reads": grant it, leave the role out, or move "${missing}" to "optionalReads" and read it with { optional: true }.`,
        );
      }
    }
    runnable(named);
    someoneReads(named);
    return named;
  }
  const able = Object.keys(grants).filter((role) => !grants[role].service && unread(grants[role]) === undefined);
  if (!able.length) {
    throw new Error(
      `[page-coverage] ${at} reads what no person's role is granted all of, so no one could open it. Grant a role, or narrow the page.`,
    );
  }
  runnable(able);
  someoneReads(able);
  return able;
}
