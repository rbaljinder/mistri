/**
 * Free-form pages: `pages/<path>.page.tsx`, one page per file, each
 * `export default definePage({ label, reads, commands, component })`
 * from `@mistriwork/mistri/page`; the file's name is the page's path. The suffix tells one apart from a record page's
 * `pages/<key>.json` beside it.
 *
 * The definition is one file, so what the server needs of it — the path,
 * the label, the reads, the commands, the loader — is read without drawing
 * anything: the module is compiled as a component is (appComponents.ts) and
 * evaluated in a throwaway worker, where `react`, `react-dom`, `@mistriwork/mistri/ui`
 * and `@mistriwork/mistri/page` are inert stand-ins and `definePage` hands back its
 * fields. The component is never called on the server. The worker is handed
 * no environment at all: a page is drawn in the reader's browser, and what
 * it says of itself is data.
 *
 * What it says becomes a view of kind `page` (shared/appViews.ts) under its
 * path, placed in the App's nav where it asks, before the App is parsed — so
 * a page is checked, gated and recorded in authority.lock by the rules every
 * view is. Its module is then compiled for the browser with the App's other
 * components, as the component of kind `page`.
 */
import { Worker } from 'node:worker_threads';
import { readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { isRecord, VIEW_KEY } from '@mistriwork/engine/shared/model.js';
import { COMPONENT_ID, type ComponentDecl } from '@mistriwork/engine/shared/appComponents.js';
import { isMessageRef } from '@mistriwork/engine/shared/appMessages.js';
import { RESERVED_PATHS } from '../../shared/appAddress.js';
import {
  HOST_MODULES,
  PAGE_EXPORTS,
  SERVED_MODULES,
  uiBreakdownText,
  uiRowsQuery,
  uiViewRunBody,
  type HostModule,
} from '../../shared/uiSdk.js';
import { tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { strayRead } from '../http/tablesReached.js';
import { PAGE_NAV_RENAMED, PAGE_RENAMED, renamedMessages } from '../../shared/renamedWords.js';
import { compilePageModule } from './appComponents.js';
import { exportNames } from './componentSdk.js';
import { moduleLoadTimedOut, moduleLoadTimeout } from './moduleLoadTimeout.js';

/** A page's file name: its path, then the suffix. */
const PAGE_FILE = /^(.+)\.page\.(tsx|jsx)$/;
/** A nested layout's file name: `pages/_layout.tsx` (root) or `pages/<dir>/_layout.tsx`. */
const LAYOUT_FILE = /^(?:(.+)\/)?_layout\.(tsx|jsx)$/;
/** A record's tab: `accounts/[id]/map.page.tsx`, the list view its records open from, then the tab's word. */
const RECORD_TAB_FILE = /^([^/]+)\/\[id\]\/([^/]+)\.page\.(tsx|jsx)$/;
/** The keys `definePage` takes, beside `component`. */
const PAGE_KEYS = [
  'label',
  'path',
  'icon',
  'nav',
  'roles',
  'reads',
  'optionalReads',
  'commands',
  'actions',
  'params',
  'loader',
  'loaders',
  'forms',
  'public',
  'capability',
  'description',
  'favorite',
  'head',
  'layout',
  'viewport',
  'cache',
  'seo',
  'dynamicSeo',
  'render',
  'recordQuery',
  'rowsQuery',
];
/** The keys `defineLayout` takes, beside `component`. */
const LAYOUT_KEYS = ['reads', 'optionalReads', 'bare'];
const NAV_KEYS = ['group', 'position'];
/* Spellings renamed before 1.0, refused with the word that replaced them. */
const RENAMED = renamedMessages(PAGE_RENAMED);
const NAV_RENAMED = renamedMessages(PAGE_NAV_RENAMED);
/** The key `definePage` keeps its fields under, for the worker to find them on the default export. */
const FIELDS = 'mistri.page';
/** The key `defineLayout` keeps its fields under, for the worker to find them on the default export. */
const LAYOUT_FIELDS = 'mistri.layout';
/** The key `defineSurface` keeps its fields under (appSurfaces.ts). */
const SURFACE_FIELDS = 'mistri.surface';
/** The key `defineUiKit` keeps a kit's slots under, each as what its value is (`function`, `object`, …), for the
    worker to hand back: a component cannot cross a worker, and a slot's name and kind are all a check needs. */
const UI_KIT_SLOTS = 'mistri.uiKit';

/** One page file, read. */
interface PageFile {
  /** Its path, which is its view key and its address: `/{app}/<path>`. */
  key: string;
  /** Where it lives, from the App directory: `./pages/pick-walk.page.tsx`. */
  module: string;
  /** What `definePage` was given, but its component. */
  fields: Record<string, unknown>;
  /** A record's tab: the list view whose records it is under, and its word after a record's address. */
  record?: { view: string; tab: string };
}

/** One nested layout file (`pages/_layout.tsx` or `pages/<dir>/_layout.tsx`), read. */
interface LayoutFile {
  /** Folder prefix under `pages/` (`""` for root `pages/_layout.tsx`, `"blog"` for `pages/blog/_layout.tsx`). */
  dir: string;
  /** Compiled component ID (`layout-root`, `layout-blog`, etc.). */
  id: string;
  /** Where it lives, from the App directory: `./pages/_layout.tsx`. */
  module: string;
  reads: string[];
  optionalReads: string[];
  /** When `true`, also wraps `layout: 'bare'` pages in its subtree (default `false`). */
  bare?: boolean;
}

/** The page files an App directory holds, by their path under pages/ (`accounts/[id]/map.page.tsx` for a record's tab);
    none without a pages/ folder. A folder holds no page but a record's tab, which readPageFiles holds to its place. */
export async function pageFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, 'pages'), { recursive: true }))
      .map((file) => file.split(sep).join('/'))
      .filter((file) => PAGE_FILE.test(file.slice(file.lastIndexOf('/') + 1)) && !file.split('/').includes('node_modules'))
      .sort();
  } catch {
    return [];
  }
}

/** The nested layout files an App directory holds under `pages/` (`_layout.tsx`, `<dir>/_layout.tsx`). */
export async function layoutFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, 'pages'), { recursive: true }))
      .map((file) => file.split(sep).join('/'))
      .filter((file) => LAYOUT_FILE.test(file) && !file.split('/').includes('node_modules'))
      .sort();
  } catch {
    return [];
  }
}

/** The compiled component ID of a nested layout: `layout-root` at `pages/`, `layout-<dir>` under subfolders. */
const layoutComponentId = (dir: string) => (dir === '' ? 'layout-root' : `layout-${dir.split('/').join('-')}`);

function checkedLayoutFields(raw: unknown, at: string): { reads: string[]; optionalReads: string[]; bare?: boolean } {
  if (!isRecord(raw))
    throw new Error(`[layout-file] ${at} has no default export made by defineLayout: export default defineLayout({ … }).`);
  for (const name of Object.keys(raw)) {
    if (!LAYOUT_KEYS.includes(name))
      throw new Error(`[layout-file] ${at}: defineLayout has no "${name}". It takes ${LAYOUT_KEYS.join(', ')} and component.`);
  }
  const list = (name: 'reads' | 'optionalReads'): string[] => {
    const val = raw[name];
    if (val === undefined) return [];
    if (!Array.isArray(val) || !val.every((item) => typeof item === 'string' && item.trim().length > 0))
      throw new Error(`[layout-file] ${at}: "${name}" must be an array of resource names.`);
    return val;
  };
  if (raw.bare !== undefined && typeof raw.bare !== 'boolean') {
    throw new Error(`[layout-file] ${at}: "bare" must be true or false.`);
  }
  return { reads: list('reads'), optionalReads: list('optionalReads'), ...(raw.bare === true ? { bare: true } : {}) };
}

/** Every nested layout file's metadata, read under stand-ins in a worker without running its component. */
export async function readLayoutFiles(dir: string, files: readonly string[]): Promise<LayoutFile[]> {
  if (!files.length) return [];
  const read: LayoutFile[] = [];
  const byId = new Map<string, string>();
  const items: Array<{ at: string; folder: string; id: string; module: string; code: string }> = [];
  for (const file of files) {
    const at = `pages/${file}`;
    const match = LAYOUT_FILE.exec(file);
    if (!match) continue;
    const folder = match[1] ?? '';
    if (folder !== '' && !folder.split('/').every((part) => VIEW_KEY.test(part))) {
      throw new Error(`[layout-file] ${at}: layout folder segments must be lowercase letters, digits and hyphens.`);
    }
    const id = layoutComponentId(folder);
    if (!COMPONENT_ID.test(id)) {
      throw new Error(`[layout-file] ${at}: layout component id "${id}" is too long (at most 64 characters).`);
    }
    const other = byId.get(id);
    if (other !== undefined) {
      throw new Error(`[layout-file] ${other} and ${at} share the layout id "${id}". Rename one of the folders.`);
    }
    byId.set(id, at);
    const module = `./pages/${file}`;
    const decl: ComponentDecl = { id, module, kind: 'page' };
    const code = await compilePageModule(dir, decl);
    if (code === undefined)
      throw new Error('has nested layouts, which are compiled with rolldown: install it beside mistri (`npm i -D rolldown`).');
    items.push({ at, folder, id, module, code });
  }
  if (!items.length) return [];
  const parser = await astParser();
  const standIns = items.map((item) => withStandIns(parser, item.code));
  const results = await evaluateBatch(standIns, 'layout');
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const res = results[i]!;
    if (!res.ok) throw new Error(`[layout-file] ${item.at}: ${res.error}`);
    const { reads, optionalReads, bare } = checkedLayoutFields(res.value, item.at);
    read.push({ dir: item.folder, id: item.id, module: item.module, reads, optionalReads, ...(bare ? { bare: true } : {}) });
  }
  return read;
}

/**
 * Every page file's fields, read under stand-ins. Throws naming the file and
 * the fix: a module that does not compile, one with no `definePage` default,
 * a file name that is not a page's path.
 */
const DYNAMIC_LEAF = /^\[([a-z][a-zA-Z0-9_]{0,31})\]$/;
const CATCH_ALL_LEAF = /^\[(?:\[\.\.\.|\.\.\.)([a-z][a-zA-Z0-9_]{0,31})\]\]?$/;

function paramToKeySegment(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/_/g, '-')
    .toLowerCase();
}

function parseDynamicLeaf(rawPath: string): { key: string; inferredPath: string } | undefined {
  const parts = rawPath.split('/');
  const leaf = parts[parts.length - 1]!;
  const folders = parts.slice(0, -1);
  if (!folders.every((part) => VIEW_KEY.test(part))) return undefined;
  const catchAll = CATCH_ALL_LEAF.exec(leaf);
  if (catchAll) {
    const param = catchAll[1]!;
    if (param === 'period') return undefined;
    const keyParts = [...folders, paramToKeySegment(param)];
    return {
      key: keyParts.join('-'),
      inferredPath: `/${[...folders, `*${param}`].join('/')}`,
    };
  }
  const dynamic = DYNAMIC_LEAF.exec(leaf);
  if (dynamic) {
    const param = dynamic[1]!;
    if (param === 'period') return undefined;
    const keyParts = [...folders, paramToKeySegment(param)];
    return {
      key: keyParts.join('-'),
      inferredPath: `/${[...folders, `:${param}`].join('/')}`,
    };
  }
  return undefined;
}

export async function readPageFiles(dir: string, files: readonly string[]): Promise<PageFile[]> {
  if (!files.length) return [];
  /* The file each key came from: a folder's page and a dashed name meet on one key (pages/ops/dispatch.page.tsx and
     pages/ops-dispatch.page.tsx are both `ops-dispatch`, as a tab pages/leads/[id]/map.page.tsx and pages/leads-map.page.tsx
     are both `leads-map`), and a key is one view, one address and one compiled component. */
  const keyed = new Map<string, string>();
  const specs: Array<{
    at: string;
    key: string;
    module: string;
    decl: ComponentDecl;
    inferredPath?: string;
    record?: { view: string; tab: string };
  }> = [];
  for (const file of files) {
    const at = `pages/${file}`;
    const tab = RECORD_TAB_FILE.exec(file);
    const rawPath = PAGE_FILE.exec(file)![1];
    const dynamicLeaf = !tab && (file.includes('[') || file.includes(']')) ? parseDynamicLeaf(rawPath) : undefined;
    if ((file.includes('[') || file.includes(']')) && !tab && !dynamicLeaf)
      throw new Error(
        `[page-file] ${at} is misplaced: a page is pages/<path>.page.tsx, pages/<dir>/[param].page.tsx, pages/<dir>/[...segments].page.tsx, or a record's tab pages/<list view>/[id]/<tab>.page.tsx.`,
      );
    const record = tab ? { view: tab[1], tab: tab[2] } : undefined;
    const parts = rawPath.split('/');
    /* A tab's view key joins its list's and its word; a dynamic leaf derives a kebab key + route pattern; a static folder path joins its valid segments with hyphens. */
    const key = record
      ? `${record.view}-${record.tab}`
      : dynamicLeaf
        ? dynamicLeaf.key
        : parts.every((part) => VIEW_KEY.test(part))
          ? parts.join('-')
          : rawPath;
    const other = keyed.get(key);
    if (other !== undefined)
      throw new Error(
        `[page-file] ${other} and ${at} are both the page "${key}": a folder joins its page's name with a dash, so the two are one key and one address. Rename one of them.`,
      );
    keyed.set(key, at);
    const module = `./pages/${file}`;
    const decl: ComponentDecl = { id: pageComponentId(key), module, kind: 'page' };
    specs.push({
      at,
      key,
      module,
      decl,
      ...(dynamicLeaf ? { inferredPath: dynamicLeaf.inferredPath } : {}),
      ...(record ? { record } : {}),
    });
  }
  const parser = await astParser();
  const standIns = Array.from<string>({ length: specs.length });
  let next = 0;
  const concurrency = Math.min(4, specs.length);
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < specs.length) {
        const index = next++;
        const spec = specs[index]!;
        const code = await compilePageModule(dir, spec.decl);
        if (code === undefined)
          throw new Error('has free-form pages, which are compiled with rolldown: install it beside mistri (`npm i -D rolldown`).');
        standIns[index] = withStandIns(parser, code);
      }
    }),
  );
  const evaluated = await evaluateBatch(standIns, 'page');
  const read: PageFile[] = [];
  for (let index = 0; index < specs.length; index++) {
    const spec = specs[index]!;
    const res = evaluated[index]!;
    if (!res.ok) throw new Error(`[page-file] ${spec.at}: ${res.error}`);
    const checked = checkedFields(res.value, spec.key, spec.at, Boolean(spec.record));
    if (spec.inferredPath && checked.path === undefined) {
      checked.path = spec.inferredPath;
    }
    read.push({
      key: spec.key,
      module: spec.module,
      fields: checked,
      ...(spec.record ? { record: spec.record } : {}),
    });
  }
  return read;
}

/** The component a page is drawn by: its path, prefixed so it never meets a component the App names. */
const pageComponentId = (key: string) => `page-${key}`;

function checkedFields(raw: unknown, key: string, at: string, tab = false): Record<string, unknown> {
  if (!isRecord(raw)) throw new Error(`[page-file] ${at} has no default export made by definePage: export default definePage({ … }).`);
  for (const name of Object.keys(raw)) {
    if (Object.hasOwn(RENAMED, name)) throw new Error(`[page-file] ${at}: definePage has "${name}", which is now ${RENAMED[name]}.`);
    /* An archetype arranges a record page's sections; a free-form page has none to arrange. */
    if (name === 'layout' && raw.layout !== 'bare')
      throw new Error(
        `[page-layout] ${at}: definePage has "layout", which is a record page's (page(…, { layout })): a free-form page lays itself out in its component. Remove it. The one word a free-form page takes is 'bare' (no sidebar and no top bar).`,
      );
    if (!PAGE_KEYS.includes(name))
      throw new Error(`[page-file] ${at}: definePage has no "${name}". It takes ${PAGE_KEYS.join(', ')} and component.`);
  }
  /* A tab is drawn on its record's page: it has no menu entry, and its place is its file's. */
  if (tab && raw.nav !== undefined)
    throw new Error(`[page-nav] ${at} is a record's tab and has "nav": a tab is reached from its record's page, so it takes none.`);
  if (tab && raw.path !== undefined)
    throw new Error(
      `[page-path] ${at} is a record's tab and has "path": a tab is drawn on its record's page, at its record's address, so it takes none.`,
    );
  if (!VIEW_KEY.test(key) || !COMPONENT_ID.test(pageComponentId(key)) || RESERVED_PATHS.includes(key)) {
    throw new Error(
      `[page-path] ${at}: "${key}" is not a page's path — lowercase letters, digits and hyphens, at most 43 characters, and not one the server answers itself (${RESERVED_PATHS.join(', ')}).`,
    );
  }
  /* A label or description is text or a message of the catalogs, said in the reader's language with every
     view's captions once the page is placed (appMessages.ts localizeDefinition). */
  if (!isMessageRef(raw.label) && (typeof raw.label !== 'string' || !raw.label.trim()))
    throw new Error(`[page-file] ${at} has no "label": what the menu and the heading call it, as text or msg('…').`);
  if (raw.description !== undefined && !isMessageRef(raw.description) && typeof raw.description !== 'string')
    throw new Error(`[page-file] ${at}: "description" is text or msg('…').`);
  if (raw.nav !== undefined && raw.nav !== false) {
    const renamed = isRecord(raw.nav) ? Object.keys(raw.nav).find((name) => Object.hasOwn(NAV_RENAMED, name)) : undefined;
    if (renamed) throw new Error(`[page-nav] ${at}: nav.${renamed} is now ${NAV_RENAMED[renamed]}.`);
    if (!isRecord(raw.nav) || Object.keys(raw.nav).some((name) => !NAV_KEYS.includes(name)))
      throw new Error(`[page-nav] ${at} has a "nav" that is not false or { group?, position? }.`);
    const { group } = raw.nav;
    if (
      group !== undefined &&
      !(typeof group === 'string' || (Array.isArray(group) && group.length && group.every((id) => typeof id === 'string')))
    )
      throw new Error(`[page-nav] ${at}: nav.group is a nav group's id, or a list of them.`);
    if (Array.isArray(group)) {
      const twice = group.find((id, i) => group.indexOf(id) !== i);
      if (twice !== undefined) throw new Error(`[page-nav] ${at}: nav.group names "${twice}" twice.`);
    }
    if (raw.nav.position !== undefined && (!Number.isSafeInteger(raw.nav.position) || (raw.nav.position as number) < 0))
      throw new Error(`[page-nav] ${at}: nav.position is the page's place among its neighbors, from 0.`);
  }
  return raw;
}

/** Match nested layouts outer-to-inner for one free-form page (skipped for record tabs; `layout: 'bare'` only matches layouts with `bare: true`). */
function layoutsForPage(page: PageFile, layoutByDir: ReadonlyMap<string, LayoutFile>): LayoutFile[] {
  if (page.record || !layoutByDir.size) return [];
  const barePage = page.fields.layout === 'bare';
  const rel = page.module.startsWith('./pages/') ? page.module.slice('./pages/'.length) : page.module;
  const slash = rel.lastIndexOf('/');
  const folder = slash >= 0 ? rel.slice(0, slash) : '';
  const prefixes = [''];
  if (folder !== '') {
    const parts = folder.split('/');
    for (let i = 0; i < parts.length; i++) prefixes.push(parts.slice(0, i + 1).join('/'));
  }
  const matched: LayoutFile[] = [];
  for (const prefix of prefixes) {
    const found = layoutByDir.get(prefix);
    if (found && (!barePage || found.bare === true)) matched.push(found);
  }
  return matched;
}

/**
 * The App's raw definition with its pages in it: each a view of kind `page`
 * under its path, and in nav where it asks to be, or where the App's own nav
 * names it (the order nav declares). A path a view already has is refused.
 */
export function placePages(
  raw: Record<string, unknown>,
  pages: readonly PageFile[],
  where: string,
  layouts: readonly LayoutFile[] = [],
): Record<string, unknown> {
  if (!pages.length) return raw;
  const layoutByDir = new Map(layouts.map((layout) => [layout.dir, layout]));
  const views: Record<string, unknown> = { ...(isRecord(raw.views) ? raw.views : {}) };
  let nav = Array.isArray(raw.nav) ? structuredClone(raw.nav as unknown[]) : undefined;
  const named = new Set(navKeys(nav ?? []));
  const placements = new Map<unknown[], Array<{ key: string; position: number }>>();
  for (const page of pages) {
    const at = `${where}: pages/${page.module.slice('./pages/'.length)}`;
    const { fields } = page;
    if (Object.hasOwn(views, page.key)) {
      /* A page never replaces a view's address: one key would mean two things in nav, the palette, the canonical
         address and the lock. */
      const other = pages.find((each) => each !== page && each.key === page.key);
      if (other && (other.record || page.record)) {
        const [tab, top] = page.record ? [page, other] : [other, page];
        throw new Error(
          `[page-tab] ${where}: pages/${tab.record!.view}/[id]/${tab.record!.tab}.page.tsx: its key "${tab.key}" is also the page ` +
            `${top.module.replace('./', '')}. Rename one of them.`,
        );
      }
      throw new Error(
        `[page-path] ${at}: the App already has a view "${page.key}", and a page's path is its address. ` +
          `Rename the file (pages/<another path>.page.tsx), or remove the view from the App's views and let the page take its place.`,
      );
    }
    /* A page the App's own nav names is placed where nav says, in the order nav declares, as a view is; its own
       `nav: { group, position }` would be a second place, so the two are refused together, in words. */
    const listed = named.has(page.key);
    if (listed && (fields.nav === false || (isRecord(fields.nav) && Object.keys(fields.nav).length > 0))) {
      throw new Error(
        `[page-nav] ${where}: nav names "${page.key}", and the page says where it stands itself (${fields.nav === false ? 'nav: false' : 'nav: { group, position }'}). ` +
          `Say it in one place: name the page in the App's nav and leave the page's \`nav\` out, or remove it from the App's nav.`,
      );
    }
    /* A public page that says nothing of nav is the signed-out door's: the signed-in menu is not where it belongs
       (a field report: a kiosk's check-in page showed in the staff sidebar). Saying `nav` still places it. */
    const placing =
      page.record || listed
        ? undefined
        : isRecord(fields.nav)
          ? fields.nav
          : fields.nav === false || (fields.nav === undefined && fields.public === true)
            ? undefined
            : {};
    const matchedLayouts = layoutsForPage(page, layoutByDir);
    const extraReads = matchedLayouts.flatMap((layout) => layout.reads);
    const extraOptionalReads = matchedLayouts.flatMap((layout) => layout.optionalReads);
    const mergedReads =
      extraReads.length > 0
        ? [...new Set([...(Array.isArray(fields.reads) ? (fields.reads as unknown[]) : []), ...extraReads])]
        : fields.reads;
    const mergedOptionalReads =
      extraOptionalReads.length > 0
        ? [...new Set([...(Array.isArray(fields.optionalReads) ? (fields.optionalReads as unknown[]) : []), ...extraOptionalReads])]
        : fields.optionalReads;
    if (page.record && (fields.recordQuery !== undefined || fields.rowsQuery !== undefined)) {
      throw new Error(
        `[page-file] ${at} is a record's tab (pages/<view>/[id]/<tab>.page.tsx) and cannot also declare definePage({ record }) or definePage({ rows }).`,
      );
    }
    views[page.key] = {
      kind: 'page',
      label: fields.label,
      component: { id: pageComponentId(page.key), module: page.module, kind: 'page' },
      ...(page.record ? { record: page.record } : {}),
      ...pick(fields, [
        'path',
        'icon',
        'description',
        'favorite',
        'head',
        'layout',
        'viewport',
        'reads',
        'optionalReads',
        'commands',
        'actions',
        'params',
        'loader',
        'loaders',
        'forms',
        'roles',
        'public',
        'capability',
        'cache',
        'seo',
        'dynamicSeo',
        'render',
        'recordQuery',
        'rowsQuery',
      ]),
      ...(mergedReads !== undefined ? { reads: mergedReads } : {}),
      ...(mergedOptionalReads !== undefined ? { optionalReads: mergedOptionalReads } : {}),
      ...(matchedLayouts.length
        ? { layouts: matchedLayouts.map((layout) => ({ id: layout.id, module: layout.module, kind: 'page' as const })) }
        : {}),
    };
    if (!placing) continue;
    if (!nav) {
      /* A page that did not declare `nav` is not asking for a menu slot when the App has no nav at all. */
      if (fields.nav === undefined) continue;
      throw new Error(`[page-nav] ${at} asks for a place in nav, and the App has no nav. Say nav: false, or give the App a nav.`);
    }
    /* A menu split into workspaces has nothing at its top but them (appNav.ts): a page stands in one, by its id. */
    const spaces = nav.flatMap((node) => (isRecord(node) && node.workspace === true ? [String(node.id)] : []));
    if (placing.group === undefined && spaces.length) {
      throw new Error(
        `[page-nav] ${at}: the App's nav is split into workspaces, and a page stands in one: ` +
          `definePage({ nav: { group: '${spaces[0]}' } }), or nav: false. The workspaces: ${spaces.join(', ')}.`,
      );
    }
    /* A page can stand in several workspaces, as a view can: its key is spliced into each group it names. */
    const groups = placing.group === undefined ? [undefined] : ([] as string[]).concat(placing.group as string | string[]);
    for (const group of groups) {
      const siblings = group === undefined ? nav : groupChildren(nav, group);
      if (!siblings) throw new Error(`[page-nav] ${at}: nav has no group "${String(group)}".`);
      const waiting = placements.get(siblings) ?? [];
      waiting.push({ key: page.key, position: typeof placing.position === 'number' ? placing.position : Infinity });
      placements.set(siblings, waiting);
    }
  }
  /* A page's `position` counts the App's own entries in its group, never other pages, so the menu does not depend on
     what the page files are called: pages go in by position (file order breaks a tie), each shifted past the pages
     already placed in the group, and one with no position goes to the end. */
  for (const [siblings, waiting] of placements) {
    const sorted = waiting
      .map((entry, order) => ({ ...entry, order }))
      .sort((a, b) => (a.position === b.position ? a.order - b.order : a.position - b.position));
    sorted.forEach((entry, placed) => siblings.splice(Math.min(entry.position + placed, siblings.length), 0, entry.key));
  }
  return { ...raw, views, ...(nav ? { nav } : {}) };
}

const pick = (from: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(names.filter((name) => from[name] !== undefined).map((name) => [name, from[name]]));

/* The view keys nav names, as authored: a key, `{ view }`, or a group's children. */
function navKeys(nodes: readonly unknown[]): string[] {
  return nodes.flatMap((node): string[] =>
    typeof node === 'string'
      ? [node]
      : isRecord(node) && typeof node.view === 'string'
        ? [node.view]
        : isRecord(node) && Array.isArray(node.children)
          ? navKeys(node.children)
          : [],
  );
}

function groupChildren(nodes: unknown[], id: string): unknown[] | undefined {
  for (const node of nodes) {
    if (!isRecord(node) || !Array.isArray(node.children)) continue;
    if (node.id === id) return node.children;
    const inner = groupChildren(node.children, id);
    if (inner) return inner;
  }
  return undefined;
}

/* ---------- the stand-ins ---------- */

/* Anything a module's top level may touch of a host module, answering with itself: drawn, called, built or read. */
const INERT = `const inert = new Proxy(function inert() {}, {
  get(_, key) { return key === Symbol.toPrimitive ? () => '' : key === 'then' ? undefined : inert; },
  apply() { return inert; },
  construct() { return inert; },
});
export default inert;`;

function standIn(module: HostModule): string {
  if (module === '@mistriwork/mistri/page') {
    const others = PAGE_EXPORTS.filter(
      (name) => name !== 'definePage' && name !== 'defineLayout' && name !== 'defineSurface' && name !== 'defineUiKit',
    );
    return [
      INERT,
      `export const ${others.map((name) => `${name} = inert`).join(', ')};`,
      `export function definePage(definition) {
  if (!definition || typeof definition !== 'object') throw new Error('definePage takes the page: definePage({ label, reads, component }).');
  const { component, loading, ...fields } = definition;
  if (typeof component !== 'function') throw new Error('definePage has no "component": the function that draws the page.');
  if (loading !== undefined && typeof loading !== 'function') throw new Error('definePage "loading" must be a function.');
  if (typeof fields.seo === 'function') {
    delete fields.seo;
    fields.dynamicSeo = true;
  }
  if (fields.record !== undefined) {
    fields.recordQuery = fields.record;
    delete fields.record;
  }
  if (fields.rows !== undefined) {
    const stripRows = (entry) => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.where === 'function') {
        const { where: _where, ...rest } = entry;
        return { ...rest, dynamicWhere: true };
      }
      return entry;
    };
    if (fields.rows && typeof fields.rows === 'object' && !Array.isArray(fields.rows)) {
      if (typeof fields.rows.from === 'string') {
        fields.rowsQuery = stripRows(fields.rows);
      } else {
        fields.rowsQuery = {
          kind: 'map',
          queries: Object.fromEntries(Object.entries(fields.rows).map(([k, v]) => [k, stripRows(v)])),
        };
      }
    } else {
      fields.rowsQuery = fields.rows;
    }
    delete fields.rows;
  }
  return { [Symbol.for(${JSON.stringify(FIELDS)})]: fields, component };
}`,
      `export function defineLayout(definition) {
  if (!definition || typeof definition !== 'object') throw new Error('defineLayout takes a layout: defineLayout({ component, reads }).');
  const { component, ...fields } = definition;
  if (typeof component !== 'function') throw new Error('defineLayout has no "component": the function that wraps child pages.');
  return { [Symbol.for(${JSON.stringify(LAYOUT_FIELDS)})]: fields, component };
}`,
      `export function defineSurface(definition) {
  if (!definition || typeof definition !== 'object') throw new Error('defineSurface takes the surface: defineSurface({ label, reads }).');
  return { [Symbol.for(${JSON.stringify(SURFACE_FIELDS)})]: { ...definition } };
}`,
      `export function defineUiKit(kit) {
  const kinds = kit && typeof kit === 'object' && !Array.isArray(kit)
    ? Object.fromEntries(Object.entries(kit).map(([slot, value]) => [slot, value === null ? 'null' : typeof value]))
    : null;
  return { [Symbol.for(${JSON.stringify(UI_KIT_SLOTS)})]: kinds };
}`,
    ].join('\n');
  }
  const names = exportNames(module);
  return [INERT, names.length ? `export const ${names.map((name) => `${name} = inert`).join(', ')};` : ''].join('\n');
}

const standIns = new Map<HostModule, string>();
export const dataUrl = (source: string) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
function standInUrl(module: HostModule): string {
  let url = standIns.get(module);
  if (!url) standIns.set(module, (url = dataUrl(standIn(module))));
  return url;
}

/* Node names a stand-in by its address, a data: URL several kilobytes long, when a named import is not among its
   exports. Said as the host module the author wrote, and, where another host module exports the name (a hook that
   moved from /ui to /page), as the import that works (a field report). */
const MISSING_EXPORT = /The requested module '(data:[^']*)' does not provide an export named '([^']+)'/;
function hostImportMessage(message: string): string {
  const missing = MISSING_EXPORT.exec(message);
  const module = missing && [...standIns].find(([, url]) => url === missing[1])?.[0];
  if (!missing || !module) return message;
  const name = missing[2];
  const home = SERVED_MODULES.find((other) => other !== module && exportNames(other).includes(name));
  return home
    ? `\`${name}\` is exported by ${home}, not ${module}: import { ${name} } from '${home}'.`
    : `${module} has no export named \`${name}\`.`;
}

/** Rolldown's parser: an optional peer, so asked for only by an App that has pages. */
type Parse = (code: string, options: { lang: 'ts' | 'tsx' | 'js' | 'jsx' }) => unknown;
export async function astParser(): Promise<Parse> {
  try {
    return ((await import('rolldown/parseAst')) as { parseAst: Parse }).parseAst;
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException)?.code === 'ERR_MODULE_NOT_FOUND' && /rolldown/.test(String(error));
    if (missing) {
      throw new Error(
        'Free-form pages (*.page.tsx) and custom components are compiled with rolldown: install peer dependencies beside mistri (`npm i -D rolldown react react-dom @types/react`).',
      );
    }
    throw error;
  }
}

/** The compiled module with each host module's import pointed at its stand-in; nothing else is left bare. */
export function withStandIns(parseAst: Parse, code: string): string {
  const program = parseAst(code, { lang: 'js' }) as unknown as { body: AstNode[] };
  const edits: Array<{ start: number; end: number; text: string }> = [];
  walk(program, (node) => {
    const source = node.source as AstNode | undefined;
    if (
      (node.type === 'ImportDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration' ||
        node.type === 'ImportExpression') &&
      source?.type === 'Literal' &&
      typeof source.value === 'string' &&
      Object.hasOwn(HOST_MODULES, source.value)
    ) {
      edits.push({
        start: source.start as number,
        end: source.end as number,
        text: JSON.stringify(standInUrl(source.value as HostModule)),
      });
    }
  });
  let out = code;
  for (const edit of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

/** The fields `definePage`, `defineLayout`, `defineSurface`, or `defineUiKit` was given, read in a worker with no environment; the
    component is never called. */
export function evaluate(code: string, kind: 'page' | 'layout' | 'surface' | 'UI kit' = 'page'): Promise<unknown> {
  const symbol = kind === 'page' ? FIELDS : kind === 'layout' ? LAYOUT_FIELDS : kind === 'surface' ? SURFACE_FIELDS : UI_KIT_SLOTS;
  const maker = kind === 'page' ? 'definePage' : kind === 'layout' ? 'defineLayout' : kind === 'surface' ? 'defineSurface' : 'defineUiKit';
  return new Promise((resolveValue, reject) => {
    const limit = moduleLoadTimeout();
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       import(workerData.href).then(
         (mod) => {
           const page = mod.default;
           const fields = page && typeof page === 'object' ? page[Symbol.for(${JSON.stringify(symbol)})] : undefined;
           if (!fields) return parentPort.postMessage({ ok: false, message: 'has no default export made by ${maker}: export default ${maker}({ … }).' });
           try { parentPort.postMessage({ ok: true, value: fields }); } catch (err) {
             parentPort.postMessage({ ok: false, message: "a page's definition is data beside its component — " + err.message });
           }
         },
         (err) => parentPort.postMessage({ ok: false, message: String((err && err.message) || err) }),
       );`,
      { eval: true, workerData: { href: dataUrl(code) }, env: {} },
    );
    const done = (fn: () => void) => {
      void worker.terminate();
      fn();
    };
    worker.once('message', (m: { ok: boolean; value?: unknown; message?: string }) =>
      done(() => (m.ok ? resolveValue(m.value) : reject(new Error(hostImportMessage(m.message ?? ''))))),
    );
    worker.once('error', (err) => done(() => reject(err)));
    const timer = setTimeout(() => done(() => reject(new Error(moduleLoadTimedOut(`${kind} module`, limit.seconds)))), limit.ms);
    timer.unref();
  });
}

/** Evaluate multiple page or layout modules inside one throwaway Worker isolate to avoid N worker startups. */
async function evaluateBatch(
  codes: readonly string[],
  kind: 'page' | 'layout',
): Promise<Array<{ ok: true; value: unknown } | { ok: false; error: string }>> {
  if (!codes.length) return [];
  if (codes.length === 1) {
    try {
      return [{ ok: true, value: await evaluate(codes[0]!, kind) }];
    } catch (error) {
      return [{ ok: false, error: (error as Error).message }];
    }
  }
  const symbol = kind === 'page' ? FIELDS : LAYOUT_FIELDS;
  const maker = kind === 'page' ? 'definePage' : 'defineLayout';
  return new Promise((resolveValue, reject) => {
    const limit = moduleLoadTimeout();
    const hrefs = codes.map((code) => dataUrl(code));
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       (async () => {
         const sym = Symbol.for(${JSON.stringify(symbol)});
         const out = [];
         for (const href of workerData.hrefs) {
           try {
             const mod = await import(href);
             const page = mod.default;
             const fields = page && typeof page === 'object' ? page[sym] : undefined;
             if (!fields) {
               out.push({ ok: false, message: 'has no default export made by ${maker}: export default ${maker}({ … }).' });
             } else {
               try {
                 structuredClone(fields);
                 out.push({ ok: true, value: fields });
               } catch (err) {
                 out.push({ ok: false, message: "a page's definition is data beside its component — " + err.message });
               }
             }
           } catch (err) {
             out.push({ ok: false, message: String((err && err.message) || err) });
           }
         }
         parentPort.postMessage(out);
       })();`,
      { eval: true, workerData: { hrefs }, env: {} },
    );
    const done = (fn: () => void) => {
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    worker.once('message', (list: Array<{ ok: boolean; value?: unknown; message?: string }>) =>
      done(() =>
        resolveValue(
          list.map((m) =>
            m.ok ? { ok: true as const, value: m.value } : { ok: false as const, error: hostImportMessage(m.message ?? '') },
          ),
        ),
      ),
    );
    worker.once('error', (err) => done(() => reject(err)));
    const timer = setTimeout(() => done(() => reject(new Error(moduleLoadTimedOut(`${kind} module`, limit.seconds)))), limit.ms);
    timer.unref();
  });
}

/**
 * What is wrong with an App's compiled control kit, each a sentence tail after the kit's name, read the way a page's
 * definition is: its module run under stand-ins in a worker, `defineUiKit` answering with each slot's kind. The
 * names are held to the slots by `uiKitProblems`, the very rule the browser's `defineUiKit` applies.
 */
export async function uiKitModuleProblems(code: string): Promise<string[]> {
  let kinds: unknown;
  try {
    kinds = await evaluate(withStandIns(await astParser(), code), 'UI kit');
  } catch (error) {
    const message = (error as Error).message;
    return [message.startsWith('has ') ? message : `does not load: ${message}`];
  }
  const { uiKitProblems } = await import('@mistriwork/ui/uiKitSlots.js');
  if (!isRecord(kinds)) return uiKitProblems(undefined);
  /* A stand-in for each slot's value, of the kind it was: what `uiKitProblems` judges is the kind. */
  const component = () => null;
  return uiKitProblems(
    Object.fromEntries(
      Object.entries(kinds).map(([slot, kind]) => [
        slot,
        kind === 'function' ? component : kind === 'object' ? {} : kind === 'null' ? null : kind,
      ]),
    ),
  );
}

/* ---------- the manifest, held to the module ---------- */

type AstNode = { type: string; start?: number; end?: number; [key: string]: unknown };

function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const each of node) walk(each, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (typeof (node as AstNode).type === 'string') visit(node as AstNode);
  for (const [key, value] of Object.entries(node)) if (key !== 'type' && value && typeof value === 'object') walk(value, visit);
}

/** The hooks whose first argument names a resource the page must read, or a command it must run. */
const READ_HOOKS = new Set(['useRows', 'useRecord', 'useRecordKey', 'useBreakdown', 'useFile']);
const COMMAND_HOOKS = new Set(['useCommand']);
const ACTION_HOOKS = new Set(['useAction']);
const LOADER_HOOKS = new Set(['useLoader']);
/* The props by which a block names what it reads or runs: a block's, a `<Scope>`'s and a `<List>`'s `from` (a block
   that names none reads its Scope's, held where the Scope names it), `<CommandForm>`'s and `<CommandButton>`'s
   `command`, `<ActionButton>`'s `action` (`<Empty action>` is a button, not a name). `resource` is the word blocks
   took before `from`; they refuse it, and it is held here too so an author hears the resource as well as the rename —
   except on `<Value>`, where it names whose display rules dress a value and reads nothing. */
const BLOCK_NAMES: Readonly<
  Record<string, { what: 'reads' | 'commands' | 'actions'; on?: ReadonlySet<string>; off?: ReadonlySet<string> }>
> = {
  from: { what: 'reads' },
  resource: { what: 'reads', off: new Set(['Value', 'DescriptionList']) },
  command: { what: 'commands', on: new Set(['CommandForm', 'CommandButton', 'Steps']) },
  action: { what: 'actions', on: new Set(['ActionButton']) },
};
/* The blocks that take a `show`, `query`, `sort`, `where` or `include` the host sends as one read of the resource they name. */
const PATH_BLOCKS = new Set([
  'Rows',
  'RecordList',
  'RecordSplit',
  'RecordCard',
  'Board',
  'Calendar',
  'Gallery',
  'Timeline',
  'Tree',
  'Gantt',
]);
/** What a JSX attribute is given: the expression inside its braces, or its quoted text. */
function jsxAttribute(opening: AstNode, name: string): AstNode | undefined {
  const attribute = ((opening.attributes as AstNode[]) ?? []).find(
    (each) => each.type === 'JSXAttribute' && (each.name as AstNode).name === name,
  );
  const value = attribute?.value as AstNode | undefined;
  return value?.type === 'JSXExpressionContainer' ? (value.expression as AstNode) : value;
}
const SDK = new Set(['@mistriwork/mistri/ui', '@mistriwork/mistri/page', '@mistriwork/mistri/ui', '@mistriwork/mistri/page']);
/* Names an author reaches for from other frameworks' permission hooks. A name is refused only when it is in this table
   and not exported: a type imported without `type` is no concern of the scan, and the bundler says every other miss. */
const SDK_ALIASES: Readonly<Record<string, string>> = {
  useGranted: "useCommand('x').granted",
  usePermission: "useCommand('x').granted",
  useCan: "useCommand('x').granted",
};

/** What a page's sources ask of its manifest, by file and line: what it does not declare, and what check cannot read. */
interface PageScan {
  undeclared: Array<{ line: number; text: string }>;
  unread: Array<{ line: number; text: string }>;
}

/**
 * One source file of a page's graph, held to the page's manifest: every
 * literal resource a read hook or a block's, Scope's or List's `from` names
 * is one of its reads, every literal command `useCommand`, `<CommandForm
 * command>`, `<CommandButton command>` or `<Steps command>` names one of its commands, and every
 * action `useAction` or `<ActionButton action>` names one of its actions. A name written as an expression is said as a
 * warning, with its line: check cannot read it, and the browser still
 * refuses it if it is not declared. Types catch most of this; this is for
 * a widget the page draws and JavaScript without types.
 *
 * With the App's catalog, a literal `show`, `query`, `sort`, `where` or `include` of `useRows`,
 * `useRecord` or `useBreakdown` is held to the page's reads as well: a path
 * across a reference or rollup reads the table it lands on, which the types allow and
 * the server refuses (http/tablesReached.ts strayRead).
 */
export function scanPageSource(
  parseAst: Parse,
  code: string,
  lang: 'ts' | 'tsx' | 'js' | 'jsx',
  manifest: {
    key: string;
    reads: readonly string[];
    commands: readonly string[];
    actions?: readonly string[];
    loaders?: readonly string[];
  },
  schema?: DatabaseSchema,
): PageScan {
  const scan: PageScan = { undeclared: [], unread: [] };
  let program: unknown;
  try {
    program = parseAst(code, { lang });
  } catch {
    return scan;
  }
  const lineOf = (offset: number | undefined) => (offset === undefined ? 1 : code.slice(0, offset).split('\n').length);
  /* The SDK's names as this file imports them: `import { useRows as rows } from '@mistriwork/mistri/ui'`. */
  const imported = new Map<string, string>();
  walk(program, (node) => {
    if (node.type !== 'ImportDeclaration') return;
    const source = (node.source as AstNode).value;
    if (typeof source !== 'string' || !SDK.has(source)) return;
    for (const spec of (node.specifiers as AstNode[]) ?? []) {
      const local = (spec.local as AstNode | undefined)?.name;
      const name = ((spec.imported as AstNode | undefined)?.name ?? local) as string | undefined;
      if (typeof local === 'string' && typeof name === 'string') imported.set(local, name);
      const instead = typeof name === 'string' && Object.hasOwn(SDK_ALIASES, name) ? SDK_ALIASES[name] : undefined;
      if (instead && !(PAGE_EXPORTS as readonly string[]).includes(name as string))
        scan.undeclared.push({
          line: lineOf(spec.start as number | undefined),
          text: `${name} is not exported by ${source}; write ${instead}. Declaring the command in definePage({ commands: [...] }) grants nothing: .granted says whether this reader may run it.`,
        });
    }
  });
  const literal = (node: AstNode | undefined): string | undefined => {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && !(node.expressions as unknown[]).length)
      return ((node.quasis as AstNode[])[0]?.value as { cooked?: string })?.cooked;
    return undefined;
  };
  const hold = (what: 'reads' | 'commands' | 'actions' | 'loaders', said: string, node: AstNode | undefined, at: number | undefined) => {
    const name = literal(node);
    if (name === undefined) {
      scan.unread.push({
        line: lineOf(at),
        text: `[page-dynamic-name] ${said} names its ${what === 'reads' ? 'resource' : what === 'actions' ? 'action' : what === 'loaders' ? 'loader' : 'command'} with an expression, which check cannot hold to the page "${manifest.key}"'s ${what}`,
      });
      return;
    }
    if (!(manifest[what] ?? []).includes(name)) {
      scan.undeclared.push({
        line: lineOf(at),
        text: `[page-undeclared] ${said} ${what === 'reads' ? 'reads' : what === 'loaders' ? 'loads' : 'runs'} "${name}", which the page "${manifest.key}" does not declare in its ${what === 'loaders' ? 'loader or loaders' : what}${what === 'commands' ? `. Add it to definePage({ commands: [...] }). Declaring grants nothing: useCommand('${name}').granted then says whether this reader may run it` : ''}`,
      });
    }
  };
  /* Static `const` bindings in the file (unshadowed names only), so a read's paths are held whether defined at
     module top level or as a local `const cols = [...]` inside the page component. */
  const constants = new Map<string, AstNode>();
  const constCounts = new Map<string, number>();
  walk(program, (node) => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    for (const each of (node.declarations as AstNode[]) ?? []) {
      const id = each.id as AstNode;
      if (id.type === 'Identifier' && each.init) {
        const name = id.name as string;
        constCounts.set(name, (constCounts.get(name) ?? 0) + 1);
        constants.set(name, each.init as AstNode);
      }
    }
  });
  for (const [name, count] of constCounts) {
    if (count > 1) constants.delete(name);
  }
  const WRAPPERS = new Set([
    'TSAsExpression',
    'TSSatisfiesExpression',
    'TSNonNullExpression',
    'TSTypeAssertion',
    'ParenthesizedExpression',
  ]);
  const resolved = (node: AstNode | undefined, depth = 0): AstNode | undefined => {
    if (!node || depth > 8) return node;
    if (WRAPPERS.has(node.type)) return resolved(node.expression as AstNode, depth + 1);
    if (node.type === 'Identifier' && constants.has(node.name as string)) return resolved(constants.get(node.name as string), depth + 1);
    return node;
  };
  const propKey = (prop: AstNode): string | undefined => {
    if (prop.type !== 'Property' || prop.computed) return undefined;
    const key = prop.key as AstNode;
    if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return undefined;
  };
  const wherePaths = (given: AstNode | undefined, depth = 0): string[] => {
    if (depth > 8) return [];
    const node = resolved(given);
    if (!node) return [];
    if (node.type === 'ArrayExpression') return (node.elements as AstNode[]).flatMap((each) => wherePaths(each, depth + 1));
    if (node.type !== 'ObjectExpression') return [];
    const found: string[] = [];
    for (const prop of (node.properties as AstNode[]) ?? []) {
      const key = propKey(prop);
      if (!key) continue;
      if (key === 'and' || key === 'or' || key === 'not') {
        found.push(...wherePaths(prop.value as AstNode | undefined, depth + 1));
      } else {
        found.push(key);
      }
    }
    return found;
  };
  const includeTables = (given: AstNode | undefined): string[] => {
    const node = resolved(given);
    if (!node) return [];
    if (node.type === 'ArrayExpression') {
      return (node.elements as AstNode[]).flatMap((each) => {
        const item = resolved(each);
        const text = literal(item);
        if (text !== undefined) return [text];
        if (item?.type === 'ObjectExpression') {
          const tableProp = (item.properties as AstNode[]).find((prop) => {
            const k = propKey(prop);
            return k === 'from' || k === 'table';
          });
          const tableName = literal(resolved(tableProp?.value as AstNode | undefined));
          return tableName !== undefined ? [tableName] : [];
        }
        return [];
      });
    }
    if (node.type === 'ObjectExpression') {
      return ((node.properties as AstNode[]) ?? []).flatMap((prop) => {
        const key = propKey(prop);
        if (!key) return [];
        const val = resolved(prop.value as AstNode | undefined);
        if (val?.type === 'ObjectExpression') {
          const fromProp = (val.properties as AstNode[]).find((inner) => propKey(inner) === 'from');
          const fromName = literal(resolved(fromProp?.value as AstNode | undefined));
          if (fromName !== undefined) return [fromName];
        }
        return [key];
      });
    }
    return [];
  };
  /* The pieces of a literal read the host sends as one request (shared/uiSdk.ts), each asked alone, so a finding names
     the path that crossed into a table the page does not read. A piece written as any other expression is the types' to judge. */
  const crossings = (
    hook: string,
    resource: string | undefined,
    args: AstNode[],
    at: number | undefined,
    as = `${hook}("${resource}")`,
  ) => {
    const table = schema && resource !== undefined && manifest.reads.includes(resource) ? tableNamed(schema, resource) : undefined;
    if (!table) return;
    const option = (given: AstNode | undefined, key: string) => {
      const node = resolved(given);
      return node?.type === 'ObjectExpression'
        ? resolved(
            (node.properties as AstNode[]).find(
              (prop) =>
                prop.type === 'Property' && !prop.computed && ((prop.key as AstNode).name === key || (prop.key as AstNode).value === key),
            )?.value as AstNode | undefined,
          )
        : undefined;
    };
    const paths = (given: AstNode | undefined) => {
      const node = resolved(given);
      return node?.type === 'ArrayExpression' ? (node.elements as AstNode[]).flatMap((each) => literal(resolved(each)) ?? []) : [];
    };
    const view = (paths: string[], query: string) => ['/api/view/run', uiViewRunBody(table.id, table.name, paths, query, 1)] as const;
    const pieces: Array<[string, readonly [string, Record<string, unknown>]]> = [];
    if (hook === 'useBreakdown') {
      const by = literal(option(args[1], 'by'));
      if (by === undefined) return;
      const asked = (query?: string, measure?: string) =>
        ['/api/breakdown', { text: uiBreakdownText(table.id, query, measure, by) }] as const;
      pieces.push([`by "${by}"`, asked()]);
      const measure = literal(option(args[1], 'measure'));
      if (measure !== undefined) pieces.push([`measure "${measure}"`, asked(undefined, measure)]);
      const query = literal(option(args[1], 'query'));
      if (query !== undefined) pieces.push([`query "${query}"`, asked(query)]);
    } else {
      const options = hook === 'useRows' ? args[1] : undefined;
      for (const path of paths(hook === 'useRecord' ? args[2] : option(options, 'show'))) pieces.push([`show "${path}"`, view([path], '')]);
      const query = literal(option(options, 'query'));
      if (query !== undefined) pieces.push([`query "${query}"`, view([], uiRowsQuery(query, undefined))]);
      const sort = literal(option(options, 'sort'));
      if (sort !== undefined) pieces.push([`sort "${sort}"`, view([], uiRowsQuery(undefined, sort))]);
      for (const field of wherePaths(option(options, 'where'))) pieces.push([`where "${field}"`, view([field], '')]);
    }
    const said = new Set<string>();
    for (const [piece, [path, body]] of pieces) {
      const stray = strayRead(schema, manifest.reads, path, body);
      if (stray === undefined || said.has(stray)) continue;
      said.add(stray);
      scan.undeclared.push({
        line: lineOf(at),
        text: `[page-undeclared] ${as} reads "${stray}" through its ${piece}, which the page "${manifest.key}" does not declare in its reads`,
      });
    }
    if (hook === 'useRows' && schema) {
      for (const included of includeTables(option(args[1], 'include'))) {
        const target = tableNamed(schema, included)?.id ?? included;
        if (manifest.reads.includes(target) || manifest.reads.includes(included) || said.has(target)) continue;
        said.add(target);
        scan.undeclared.push({
          line: lineOf(at),
          text: `[page-undeclared] ${as} reads "${target}" through its include "${included}", which the page "${manifest.key}" does not declare in its reads`,
        });
      }
    }
  };
  /* A `<Scope from>` held where it names its resource; a block with none of its own reads the innermost one around it. */
  const scopes: Array<{ from: string; start: number; end: number }> = [];
  walk(program, (node) => {
    if (node.type !== 'JSXElement') return;
    const opening = node.openingElement as AstNode;
    const tag = opening.name as AstNode;
    if (tag.type !== 'JSXIdentifier' || imported.get(tag.name as string) !== 'Scope') return;
    const from = jsxAttribute(opening, 'from');
    const name = literal(from);
    if (name !== undefined && typeof node.start === 'number' && typeof node.end === 'number')
      scopes.push({ from: name, start: node.start, end: node.end });
  });
  walk(program, (node) => {
    if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode;
      const name =
        callee.type === 'Identifier'
          ? imported.get(callee.name as string)
          : callee.type === 'MemberExpression' && !callee.computed
            ? ((callee.property as AstNode).name as string | undefined)
            : undefined;
      if (!name) return;
      const first = (node.arguments as AstNode[])[0];
      if (READ_HOOKS.has(name)) {
        hold('reads', `${name}(…)`, first, node.start);
        crossings(name, literal(first), node.arguments as AstNode[], node.start);
      } else if (COMMAND_HOOKS.has(name)) hold('commands', `${name}(…)`, first, node.start);
      else if (ACTION_HOOKS.has(name)) hold('actions', `${name}(…)`, first, node.start);
      else if (LOADER_HOOKS.has(name)) hold('loaders', `${name}(…)`, first, node.start);
      return;
    }
    if (node.type === 'JSXOpeningElement') {
      const tag = node.name as AstNode;
      const block = tag.type === 'JSXIdentifier' ? imported.get(tag.name as string) : undefined;
      if (!block) return;
      for (const attribute of (node.attributes as AstNode[]) ?? []) {
        if (attribute.type !== 'JSXAttribute') continue;
        const prop = (attribute.name as AstNode).name as string;
        const named = Object.hasOwn(BLOCK_NAMES, prop) ? BLOCK_NAMES[prop] : undefined;
        if (!named || (named.on && !named.on.has(block)) || named.off?.has(block)) continue;
        const value = attribute.value as AstNode | undefined;
        const given = value?.type === 'JSXExpressionContainer' ? (value.expression as AstNode) : value;
        hold(named.what, `<${block} ${prop}>`, given, attribute.start);
      }
      /* A literal `show`, `query`, `sort`, `where` or `include` of a block that reads rows is held as `useRows` holds it:
         a path across a reference or rollup reads the table it lands on (the same server refusal), and check said ok to it. */
      if (PATH_BLOCKS.has(block)) {
        const value = (name: string) => jsxAttribute(node, name);
        const own = literal(value('from'));
        const at = typeof node.start === 'number' ? node.start : -1;
        const around = scopes.filter((scope) => scope.start <= at && at < scope.end).sort((a, b) => b.start - a.start)[0];
        const properties = ['show', 'query', 'sort', 'where', 'include'].flatMap((key) => {
          const each = value(key);
          return each ? [{ type: 'Property', computed: false, key: { name: key }, value: each } as AstNode] : [];
        });
        if (properties.length)
          crossings(
            'useRows',
            own ?? around?.from,
            [{} as AstNode, { type: 'ObjectExpression', properties } as AstNode],
            node.start,
            `<${block} from="${own ?? around?.from}">`,
          );
      } else if (block === 'Breakdown' || block === 'Chart' || block === 'Metric') {
        const value = (name: string) => jsxAttribute(node, name);
        const own = literal(value('from'));
        const at = typeof node.start === 'number' ? node.start : -1;
        const around = scopes.filter((scope) => scope.start <= at && at < scope.end).sort((a, b) => b.start - a.start)[0];
        const target = own ?? around?.from;
        const properties = (block === 'Metric' ? ['query', 'measure'] : ['by', 'measure', 'query']).flatMap((key) => {
          const each = value(key);
          return each ? [{ type: 'Property', computed: false, key: { name: key }, value: each } as AstNode] : [];
        });
        if (block === 'Metric') {
          const query = value('query');
          const measure = literal(value('measure'));
          const measureCol = measure ? /^(?:sum|avg|min|max)\s+([A-Za-z_][A-Za-z0-9_.]*)$/.exec(measure.trim())?.[1] : undefined;
          const metricProps: AstNode[] = [];
          if (query) metricProps.push({ type: 'Property', computed: false, key: { name: 'query' }, value: query } as AstNode);
          if (measureCol)
            metricProps.push({
              type: 'Property',
              computed: false,
              key: { name: 'show' },
              value: { type: 'ArrayExpression', elements: [{ type: 'Literal', value: measureCol }] },
            } as AstNode);
          if (metricProps.length)
            crossings(
              'useRows',
              target,
              [{} as AstNode, { type: 'ObjectExpression', properties: metricProps } as AstNode],
              node.start,
              `<Metric from="${target}">`,
            );
        } else if (properties.length) {
          crossings(
            'useBreakdown',
            target,
            [{} as AstNode, { type: 'ObjectExpression', properties } as AstNode],
            node.start,
            `<${block} from="${target}">`,
          );
        }
      }
      /* `<Choose param="..." count />` without an enclosing `<Scope>` or explicit `count={{ of, by }}` cannot tell which
         resource to count when the page reads more than one (or none); catch it at `mistri check` time instead of letting
         it throw during render and blank the section. */
      if (block === 'Choose') {
        const countAttr = ((node.attributes as AstNode[]) ?? []).find(
          (each) => each.type === 'JSXAttribute' && (each.name as AstNode).name === 'count',
        );
        if (countAttr) {
          const countVal = countAttr.value as AstNode | null | undefined;
          const expr = countVal?.type === 'JSXExpressionContainer' ? resolved(countVal.expression as AstNode) : countVal;
          const isShorthandTrue = countVal === null || (expr?.type === 'Literal' && expr.value === true);
          if (isShorthandTrue) {
            const at = typeof node.start === 'number' ? node.start : -1;
            const around = scopes.find((scope) => scope.start <= at && at < scope.end);
            if (!around && manifest.reads.length !== 1) {
              const paramName = literal(jsxAttribute(node, 'param')) ?? '';
              const readsList = manifest.reads.length ? manifest.reads.map((r) => `"${r}"`).join(', ') : 'none';
              scan.undeclared.push({
                line: lineOf(countAttr.start as number | undefined),
                text: `[page-choose-count] <Choose${paramName ? ` param="${paramName}"` : ''} count> needs one resource to count, and page "${manifest.key}" reads ${readsList}: put it in a <Scope from="..."> or pass count={{ of: '${manifest.reads[0] ?? 'resource'}', by: '${paramName || 'column'}' }}`,
              });
            }
          } else if (expr?.type === 'ObjectExpression') {
            const ofProp = (expr.properties as AstNode[]).find(
              (prop) =>
                prop.type === 'Property' && !prop.computed && ((prop.key as AstNode).name === 'of' || (prop.key as AstNode).value === 'of'),
            );
            if (ofProp) hold('reads', '<Choose count.of>', resolved(ofProp.value as AstNode), ofProp.start as number | undefined);
          }
        }
      }
    }
  });
  return scan;
}

/**
 * The commands one source file of a component that is not a page runs by a literal name: `useCommand('x')` and a
 * `<CommandForm>`'s, `<CommandButton>`'s or `<Steps>`' `command`, the SDK's names as the file imports them. A section
 * declares no commands, so these are held to what the App offers instead (componentLint.ts).
 */
export function componentCommands(
  parseAst: Parse,
  code: string,
  lang: 'ts' | 'tsx' | 'js' | 'jsx',
): Array<{ name: string; line: number; said: string }> {
  let program: unknown;
  try {
    program = parseAst(code, { lang });
  } catch {
    return [];
  }
  const lineOf = (offset: number | undefined) => (offset === undefined ? 1 : code.slice(0, offset).split('\n').length);
  const imported = new Map<string, string>();
  walk(program, (node) => {
    if (node.type !== 'ImportDeclaration') return;
    const source = (node.source as AstNode).value;
    if (typeof source !== 'string' || !SDK.has(source)) return;
    for (const spec of (node.specifiers as AstNode[]) ?? []) {
      const local = (spec.local as AstNode | undefined)?.name;
      const name = ((spec.imported as AstNode | undefined)?.name ?? local) as string | undefined;
      if (typeof local === 'string' && typeof name === 'string') imported.set(local, name);
    }
  });
  const literal = (node: AstNode | undefined): string | undefined => {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && !(node.expressions as unknown[]).length)
      return ((node.quasis as AstNode[])[0]?.value as { cooked?: string })?.cooked;
    return undefined;
  };
  const found: Array<{ name: string; line: number; said: string }> = [];
  walk(program, (node) => {
    if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode;
      const hook = callee.type === 'Identifier' ? imported.get(callee.name as string) : undefined;
      const name = hook && COMMAND_HOOKS.has(hook) ? literal((node.arguments as AstNode[])[0]) : undefined;
      if (name !== undefined) found.push({ name, line: lineOf(node.start), said: `${hook}('${name}')` });
      return;
    }
    if (node.type !== 'JSXOpeningElement') return;
    const tag = node.name as AstNode;
    const block = tag.type === 'JSXIdentifier' ? imported.get(tag.name as string) : undefined;
    if (!block || !BLOCK_NAMES.command.on!.has(block)) return;
    const name = literal(jsxAttribute(node, 'command'));
    if (name !== undefined) found.push({ name, line: lineOf(node.start), said: `<${block} command="${name}">` });
  });
  return found;
}

/** The calls by which a component sends the reader to a free-form page by its key (`useNavigate()`, sdk/hooks.ts). */
const PAGE_LINKS = new Set(['pageHref', 'openPage']);

/**
 * The pages one source file links to: the literal first argument of each
 * `pageHref(…)` and `openPage(…)`, called bare (destructured from
 * `useNavigate()`) or on an object. `unseen` says one named its page with an
 * expression, which check cannot follow. Read so a `nav: false` page is held
 * to the links that reach it rather than refused for having no menu entry.
 */
export function pageLinks(parseAst: Parse, code: string, lang: 'ts' | 'tsx' | 'js' | 'jsx'): { pages: string[]; unseen: boolean } {
  const found = { pages: [] as string[], unseen: false };
  let program: unknown;
  try {
    program = parseAst(code, { lang });
  } catch {
    return found;
  }
  walk(program, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee as AstNode;
    const name =
      callee.type === 'Identifier'
        ? callee.name
        : callee.type === 'MemberExpression' && !callee.computed
          ? (callee.property as AstNode).name
          : undefined;
    if (typeof name !== 'string' || !PAGE_LINKS.has(name)) return;
    const first = (node.arguments as AstNode[])[0];
    const page =
      first?.type === 'Literal' && typeof first.value === 'string'
        ? first.value
        : first?.type === 'TemplateLiteral' && !(first.expressions as unknown[]).length
          ? ((first.quasis as AstNode[])[0]?.value as { cooked?: string })?.cooked
          : undefined;
    if (page === undefined) found.unseen = true;
    else found.pages.push(page);
  });
  return found;
}

/** The props whose quoted text a person reads, for the word AI said bare (`aiWordIn`). */
const TEXT_PROPS = new Set(['label', 'title', 'text', 'placeholder', 'aria-label', 'alt', 'description']);
const AI_WORD = /\bAI\b/;

/**
 * The text in one source file's markup that says the word AI as a whole word, case-sensitive, outside `<AiBadge>`: a
 * JSX text, a string in braces, or a quoted `label`, `title`, `text`, `placeholder`, `aria-label`, `alt` or
 * `description`. Text an expression builds, or a helper returns, is not seen.
 */
export function aiWordsIn(parseAst: Parse, code: string, lang: 'ts' | 'tsx' | 'js' | 'jsx'): Array<{ line: number; text: string }> {
  let program: unknown;
  try {
    program = parseAst(code, { lang });
  } catch {
    return [];
  }
  const lineOf = (offset: number | undefined) => (offset === undefined ? 1 : code.slice(0, offset).split('\n').length);
  const found: Array<{ line: number; text: string }> = [];
  const said = (node: AstNode, text: string) => {
    if (AI_WORD.test(text)) found.push({ line: lineOf(node.start), text: text.trim().replace(/\s+/g, ' ').slice(0, 60) });
  };
  const literal = (node: AstNode | undefined): AstNode | undefined =>
    node?.type === 'Literal' && typeof node.value === 'string'
      ? node
      : node?.type === 'TemplateLiteral' && !(node.expressions as unknown[]).length
        ? node
        : undefined;
  const textOf = (node: AstNode): string =>
    node.type === 'Literal' ? (node.value as string) : (((node.quasis as AstNode[])[0]?.value as { cooked?: string })?.cooked ?? '');
  const visit = (node: unknown, inMark: boolean): void => {
    if (Array.isArray(node)) {
      for (const each of node) visit(each, inMark);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const here = node as AstNode;
    if (typeof here.type !== 'string') return;
    let marked = inMark;
    if (here.type === 'JSXElement') {
      const tag = (here.openingElement as AstNode).name as AstNode;
      if (tag.type === 'JSXIdentifier' && tag.name === 'AiBadge') marked = true;
    }
    if (!marked) {
      if (here.type === 'JSXText') said(here, String(here.value ?? ''));
      else if (here.type === 'JSXExpressionContainer') {
        const inside = literal(here.expression as AstNode);
        if (inside) said(inside, textOf(inside));
      } else if (here.type === 'JSXAttribute' && TEXT_PROPS.has(String((here.name as AstNode).name))) {
        const value = here.value as AstNode | undefined;
        const inside = literal(value?.type === 'JSXExpressionContainer' ? (value.expression as AstNode) : value);
        if (inside) said(inside, textOf(inside));
      }
    }
    for (const [key, value] of Object.entries(here)) if (key !== 'type' && value && typeof value === 'object') visit(value, marked);
  };
  visit(program, false);
  return found;
}

/* The layout a form may sit in without being anything but the form: no text, no read, no other action. */
const FORM_WRAPPERS = new Set(['Stack', 'Card', 'Panel', 'PageGrid', 'Grid', 'FormColumns', 'Columns', 'Page', 'Section']);

/**
 * Whether a page's markup is one command form and nothing else: a single `<CommandForm>` (or `page.CommandForm`), in
 * at most layout wrappers and fragments, with no text of its own. Its command's id, where it is quoted. A page that
 * holds a second block, a heading or a line of text, or builds its form elsewhere, is not this.
 */
export function onlyCommandForm(parseAst: Parse, code: string, lang: 'ts' | 'tsx' | 'js' | 'jsx'): { command?: string } | undefined {
  let program: unknown;
  try {
    program = parseAst(code, { lang });
  } catch {
    return undefined;
  }
  let forms = 0,
    others = 0,
    text = false;
  let command: string | undefined;
  walk(program, (node) => {
    if (node.type === 'JSXText' && String(node.value ?? '').trim()) text = true;
    if (node.type !== 'JSXOpeningElement') return;
    const tag = node.name as AstNode;
    const name =
      tag.type === 'JSXIdentifier'
        ? (tag.name as string)
        : tag.type === 'JSXMemberExpression'
          ? ((tag.property as AstNode).name as string)
          : undefined;
    if (name === 'CommandForm') {
      forms++;
      const value = jsxAttribute(node, 'command');
      if (value?.type === 'Literal' && typeof value.value === 'string') command = value.value;
    } else if (!(tag.type === 'JSXIdentifier' && FORM_WRAPPERS.has(name!))) others++;
  });
  return forms === 1 && others === 0 && !text ? { ...(command ? { command } : {}) } : undefined;
}
