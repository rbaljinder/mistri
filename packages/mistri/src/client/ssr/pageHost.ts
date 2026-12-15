/**
 * Server-side rendering host for public custom pages (`definePage({ public: true })`).
 *
 * Implements `UiHost` backed by the server's in-process loopback reader and the pre-fetched
 * `firstPaint` answers, collects React Query reads during a fast prefetch pass, and evaluates
 * Rolldown-compiled page modules against the SSR bundle's own React and SDK instances so any
 * custom public site page (home, catalog, directory, article, detail, booking, storefront) arrives
 * fully rendered in the first HTML response — photographs, headings, formatted values, and site
 * chrome included.
 */
import { PageReadUnavailable } from '@mistriwork/engine/shared/pageReadUnavailable.js';
import type { ComponentType } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { DatabaseSchema, TableMeta, ColumnMeta } from '@mistriwork/engine/shared/schema.js';
import { findTable, primaryKey, tableNamed } from '@mistriwork/engine/shared/schema.js';
import { COVER_COLUMN } from '@mistriwork/engine/shared/coverPhotos.js';
import { compileWhere } from '@mistriwork/engine/shared/pageWhere.js';
import { andQuery } from '@mistriwork/engine/shared/query.js';
import { readKey } from '@mistriwork/engine/shared/firstPaint.js';
import { PAGE_LOAD_PATH } from '@mistriwork/engine/shared/pageRoutes.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { outward, readMountJson, serverPath } from '@mistriwork/engine/shared/mount.js';
import {
  parentIncludePaths,
  shapeIncludedRows,
  splitInclude,
  type IncludedChildPayload,
  type ViewIncludeSpec,
} from '@mistriwork/engine/shared/viewInclude.js';
import { rowLabel } from '@mistriwork/kit/client/core.js';
import type { DisplayRule } from '@mistriwork/kit/client/components/valueModel.js';
import type { DashboardDef } from '@mistriwork/kit/client/components/dashboardModel.js';
import type { AppPayloadApp } from '../../shared/appPayload.js';
import { viewOrder } from '../../shared/appModel.js';
import { appAddressBook, resolveAppHref, viewAddress } from '../../shared/appAddress.js';
import { HOST_MODULES, SDK_PATH, uiBreakdownText, uiRowsQuery, uiViewRunBody } from '../../shared/uiSdk.js';
import type { UiAddress, UiHost, UiPageFrame, UiRow } from '../components/sdk/context.js';
import { noTeamAccess } from '../teamTypes.js';
import { noAccountProfileAccess } from '../accountProfileTypes.js';
import { noReadAuditAccess } from '../readAuditTypes.js';
import { sayAppMessage } from '../components/sdk/appMessage.js';
import { rowsByPath } from '../components/sdk/rows.js';
import { pruneOptionalIncludes } from '../components/sdk/optionalIncludes.js';

type SsrLoopReader = (
  method: 'GET' | 'POST',
  target: string,
  body?: unknown,
  headers?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<{ status: number; body: unknown }>;

export interface SsrPageInput {
  kind: 'page';
  mount: string;
  app: AppPayloadApp;
  schema: DatabaseSchema;
  viewKey: string;
  dashboard: DashboardDef;
  page: NonNullable<DashboardDef['page']>;
  place: Record<string, string>;
  code: string;
  /** Compiled nested layout components (`pages/_layout.tsx`, `pages/<dir>/_layout.tsx`), outer-to-inner. */
  layouts?: ReadonlyArray<{ id: string; code: string }>;
  /** Code-split JS chunk sources referenced by this page or its layouts, for static chunk import resolution. */
  chunks?: Readonly<Record<string, string>>;
  answers?: Readonly<Record<string, { body: unknown }>>;
  read: SsrLoopReader;
  /** True when rendering a signed-in user's custom page (omits visitor-only site chrome and never caches). */
  signedIn?: boolean;
  /** Receives validated dynamic SEO metadata computed by `definePage({ seo: ({ data, params }) => ({ ... }) })`. */
  onSeo?: (seo: import('../../shared/appPublicCache.js').AppPageSeo) => void;
  /** Receives XSS-escaped dehydrated TanStack Query JSON for public custom-page hydration. */
  onHydrationState?: (json: string) => void;
  /** Optional per-request UI kit isolated via `<UiKitProvider alone>` so concurrent SSR renders never share global state. */
  uiKit?: import('@mistriwork/ui').UiKit;
  signal?: AbortSignal;
}

const HOST_REGISTRY = Symbol.for('mistri.ssr.host');
const MODULE_CACHE_CAP = 64;
const moduleCache = new Map<string, Promise<ComponentType<Record<string, unknown>>>>();
const resolvedModuleCache = new Map<string, ComponentType<Record<string, unknown>>>();

function hashText(text: string): string {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}_${text.length}`;
}

const HOST_BY_FILE = new Map<string, string>(Object.entries(HOST_MODULES).map(([spec, file]) => [file, spec]));

function resolveHostSpec(spec: string): string | undefined {
  if (Object.hasOwn(HOST_MODULES, spec)) return spec;
  const idx = spec.indexOf(SDK_PATH);
  if (idx !== -1) {
    const rest = spec.slice(idx + SDK_PATH.length);
    const file = rest.includes('/') ? rest.slice(rest.lastIndexOf('/') + 1) : rest;
    return HOST_BY_FILE.get(file);
  }
  return undefined;
}

/** Rewrite static ESM imports of Mistri host modules (bare or compiled `/_mistri/sdk/...` URLs) and static relative chunk imports to load inside SSR. */
export function rewriteHostImports(
  code: string,
  chunks?: Readonly<Record<string, string>>,
  visiting: ReadonlySet<string> = new Set(),
  memo: Map<string, string> = new Map(),
): string {
  const access = (spec: string) => `globalThis[Symbol.for('mistri.ssr.host')][${JSON.stringify(spec)}]`;
  let counter = 0;
  const chunkDataUrl = (spec: string): string | undefined => {
    if (!chunks || !spec.startsWith('./')) return undefined;
    const name = spec.slice(2);
    if (visiting.has(name) || !Object.hasOwn(chunks, name)) return undefined;
    const cached = memo.get(name);
    if (cached !== undefined) return cached;
    const nextVisiting = new Set(visiting);
    nextVisiting.add(name);
    const rewrittenChunk = rewriteHostImports(chunks[name]!, chunks, nextVisiting, memo);
    const dataUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(rewrittenChunk)}`;
    memo.set(name, dataUrl);
    return dataUrl;
  };
  /* Side-effect imports: `import "@mistriwork/mistri/views";` or `import "/_mistri/sdk/.../views.js";`
     Use a non-consuming lookbehind so minified consecutive imports (`import"a";import{x}from"b";`) all match. */
  let out = code.replace(/(?<=^|[\n;])\s*import\s*(['"])([^'"]+)\1\s*;?/g, (full, q: string, spec: string) => {
    const resolved = resolveHostSpec(spec);
    if (resolved) return `/* ssr-host:${resolved} */;`;
    const inlineUrl = chunkDataUrl(spec);
    return inlineUrl ? `import ${q}${inlineUrl}${q};` : full;
  });
  /* Binding imports: default, namespace, named, or default + named. Clause excludes `;` so non-host side-effect imports cannot be spanned. */
  out = out.replace(
    /(?<=^|[\n;])\s*import(?:\s+|(?=[{*]))([^;]*?)\s*from\s*(['"])([^'"]+)\2\s*;?/g,
    (full, clause: string, q: string, spec: string) => {
      const resolved = resolveHostSpec(spec);
      if (!resolved) {
        const inlineUrl = chunkDataUrl(spec);
        return inlineUrl ? `import ${clause.trim()} from ${q}${inlineUrl}${q};` : full;
      }
      const trimmed = clause.trim();
      const mod = access(resolved);
      const ns = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
      if (ns) return `const ${ns[1]} = ${mod};`;
      const destructure = (named: string) => named.replace(/\b([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\b/g, '$1: $2');
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        return `const ${destructure(trimmed)} = ${mod};`;
      }
      const combo = /^([A-Za-z_$][\w$]*)\s*,\s*(\{[\s\S]*\})$/.exec(trimmed);
      if (combo) {
        const tmp = `__ssrMod${counter++}`;
        return `const ${tmp} = ${mod}; const ${combo[1]} = ${tmp}.default ?? ${tmp}; const ${destructure(combo[2])} = ${tmp};`;
      }
      const def = /^([A-Za-z_$][\w$]*)$/.exec(trimmed);
      if (def) {
        const tmp = `__ssrMod${counter++}`;
        return `const ${tmp} = ${mod}; const ${def[1]} = ${tmp}.default ?? ${tmp};`;
      }
      return full;
    },
  );
  return out;
}

const chunkFingerprintCache = new WeakMap<object, string>();
function chunksFingerprint(chunks?: Readonly<Record<string, string>>): string {
  if (!chunks) return '';
  let fp = chunkFingerprintCache.get(chunks);
  if (fp === undefined) {
    const names = Object.keys(chunks).sort();
    let acc = '';
    for (const name of names) acc += `${name}:${hashText(chunks[name]!)};`;
    fp = names.length ? hashText(acc) : '';
    chunkFingerprintCache.set(chunks, fp);
  }
  return fp;
}

const codeHashCache = new Map<string, string>();
const CODE_HASH_CAP = 256;

function cachedHashText(code: string): string {
  let h = codeHashCache.get(code);
  if (h === undefined) {
    h = hashText(code);
    if (codeHashCache.size >= CODE_HASH_CAP) codeHashCache.delete(codeHashCache.keys().next().value!);
    codeHashCache.set(code, h);
  }
  return h;
}

/** Stable cache key for one compiled page/layout ESM bundle and its chunk graph. */
export function ssrCodeKey(code: string, chunks?: Readonly<Record<string, string>>): string {
  return `${cachedHashText(code)}:${chunksFingerprint(chunks)}`;
}

/** Synchronous fast-path lookup for a previously evaluated SSR page component. */
export function getCachedSsrPageComponent(
  code: string,
  hostModules: Readonly<Record<string, unknown>>,
  chunks?: Readonly<Record<string, string>>,
): ComponentType<Record<string, unknown>> | undefined {
  (globalThis as Record<PropertyKey, unknown>)[HOST_REGISTRY] = hostModules;
  return resolvedModuleCache.get(ssrCodeKey(code, chunks));
}

/** Evaluate a compiled page ESM bundle against the SSR bundle's own host modules (cached by content hash). */
export function loadSsrPageComponent(
  code: string,
  hostModules: Readonly<Record<string, unknown>>,
  chunks?: Readonly<Record<string, string>>,
): Promise<ComponentType<Record<string, unknown>>> {
  (globalThis as Record<PropertyKey, unknown>)[HOST_REGISTRY] = hostModules;
  const key = ssrCodeKey(code, chunks);
  const existing = moduleCache.get(key);
  if (existing) return existing;
  const rewritten = rewriteHostImports(code, chunks);
  const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(rewritten)}`;
  const loaded = import(/* @vite-ignore */ url).then((mod: { default?: ComponentType<Record<string, unknown>> }) => {
    if (typeof mod?.default !== 'function') throw new Error('Compiled page module has no default component export.');
    resolvedModuleCache.set(key, mod.default);
    if (resolvedModuleCache.size > MODULE_CACHE_CAP) {
      const oldest = resolvedModuleCache.keys().next().value;
      if (oldest !== undefined) resolvedModuleCache.delete(oldest);
    }
    return mod.default;
  });
  moduleCache.set(key, loaded);
  if (moduleCache.size > MODULE_CACHE_CAP) {
    const oldest = moduleCache.keys().next().value;
    if (oldest !== undefined) moduleCache.delete(oldest);
  }
  loaded.catch(() => {
    if (moduleCache.get(key) === loaded) moduleCache.delete(key);
    resolvedModuleCache.delete(key);
  });
  return loaded;
}

function resolveSsrColumnTarget(
  schema: DatabaseSchema,
  table: TableMeta,
  path: string,
): { targetTable: TableMeta; leaf: string; meta: ColumnMeta } | undefined {
  const parts = path.split('.');
  let current: TableMeta | undefined = table;
  for (let i = 0; i < parts.length - 1; i++) {
    const col = current.columns.find((c) => c.name === parts[i]);
    const fk = schema.foreignKeys.find(
      (each) => each.from.table === current!.id && each.from.columns.length === 1 && each.from.columns[0] === parts[i],
    );
    const targetId = col?.references?.table ?? fk?.to.table;
    if (!targetId) return undefined;
    current = findTable(schema, targetId);
    if (!current) return undefined;
  }
  const leaf = parts[parts.length - 1]!;
  const own = current.columns.find((c) => c.name === leaf);
  if (own) return { targetTable: current, leaf, meta: own };
  const computed = current.computed && Object.hasOwn(current.computed, leaf) ? current.computed[leaf] : undefined;
  if (computed)
    return {
      targetTable: current,
      leaf,
      meta: { name: leaf, type: computed.type === 'text' ? 'text' : 'numeric', nullable: true, primaryKey: false },
    };
  const rollup = current.rollups && Object.hasOwn(current.rollups, leaf) ? current.rollups[leaf] : undefined;
  if (rollup)
    return {
      targetTable: current,
      leaf,
      meta: { name: leaf, type: rollup.fn === 'latest' ? 'text' : 'numeric', nullable: true, primaryKey: false },
    };
  return undefined;
}

const NOOP_FLAGS_READER = Object.freeze({ ready: true, get: () => undefined });
const NOOP_FLAGS = {
  ready: () => true,
  snapshot: () => NOOP_FLAGS_READER,
  load: async () => {},
  get: () => undefined,
  subscribe: () => () => {},
} as unknown as UiHost['flags'];

const NOOP_ANALYTICS = {
  emit: () => {},
};

interface CachedSsrAddressBook {
  readonly resources: unknown;
  readonly pages: unknown;
  readonly inbox: boolean;
  readonly assistant: boolean;
  readonly directory: boolean;
  readonly book: ReturnType<typeof appAddressBook>;
}

const ssrAddressBookCache = new WeakMap<object, WeakMap<DatabaseSchema, CachedSsrAddressBook>>();

function cachedSsrAddressBook(app: SsrPageInput['app'], schema: DatabaseSchema): ReturnType<typeof appAddressBook> {
  /* Key by `app.views` so shallow `{ ...servedApp, name: worn }` tenant-branding clones keep hitting the cache. */
  const cacheRoot = (app.views ?? app) as object;
  let bySchema = ssrAddressBookCache.get(cacheRoot);
  if (!bySchema) {
    bySchema = new WeakMap();
    ssrAddressBookCache.set(cacheRoot, bySchema);
  }
  const inbox = app.inbox === true;
  const assistant = app.assistant?.page === true;
  const directory = app.directory !== undefined;
  const hit = bySchema.get(schema);
  if (
    hit &&
    hit.resources === app.resources &&
    hit.pages === app.pages &&
    hit.inbox === inbox &&
    hit.assistant === assistant &&
    hit.directory === directory
  ) {
    return hit.book;
  }
  const book = appAddressBook({
    views: app.views as never,
    order: viewOrder(app),
    resources: app.resources,
    pages: app.pages ?? [],
    tables: schema.tables,
    inbox,
    assistant,
    directory,
    projected: true,
  });
  bySchema.set(schema, { resources: app.resources, pages: app.pages, inbox, assistant, directory, book });
  return book;
}

const MAX_LEARNED_PREFETCHES = 16;
const PLACE_TOKEN = '__mistriSsrPlaceParam';

interface PlaceParamToken {
  readonly [PLACE_TOKEN]: string;
  readonly numeric?: true;
}

function isPlaceToken(value: unknown): value is PlaceParamToken {
  return typeof value === 'object' && value !== null && PLACE_TOKEN in value;
}

function templateValue(value: unknown, placeEntries: ReadonlyArray<readonly [string, string]>): unknown {
  if (!placeEntries.length) return value;
  if (typeof value === 'string') {
    for (const [param, raw] of placeEntries) {
      if (raw !== '' && value === raw) return { [PLACE_TOKEN]: param } satisfies PlaceParamToken;
    }
    return value;
  }
  if (typeof value === 'number') {
    const asText = String(value);
    for (const [param, raw] of placeEntries) {
      if (raw !== '' && asText === raw) return { [PLACE_TOKEN]: param, numeric: true } satisfies PlaceParamToken;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => templateValue(item, placeEntries));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = templateValue(v, placeEntries);
    return out;
  }
  return value;
}

function materializeValue(value: unknown, place: Readonly<Record<string, string>>): { ok: true; value: unknown } | { ok: false } {
  if (isPlaceToken(value)) {
    const raw = place[value[PLACE_TOKEN]];
    if (raw === undefined || raw === '') return { ok: false };
    if (value.numeric) {
      const n = Number(raw);
      if (!Number.isSafeInteger(n)) return { ok: false };
      return { ok: true, value: n };
    }
    return { ok: true, value: raw };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const next = materializeValue(item, place);
      if (!next.ok) return next;
      out.push(next.value);
    }
    return { ok: true, value: out };
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const next = materializeValue(v, place);
      if (!next.ok) return next;
      out[k] = next.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
}

/** Replayable descriptor learned from Pass-0 hook reads so warm dynamic SSR requests render in one pass. */
export type SsrLearnedPrefetchEntry =
  | { readonly kind: 'rows'; readonly resource: string; readonly asked: Readonly<Record<string, unknown>> }
  | {
      readonly kind: 'record';
      readonly resource: string;
      readonly key: unknown;
      readonly show: readonly string[] | undefined;
      readonly include: ViewIncludeSpec | undefined;
      readonly page: string | undefined;
    }
  | { readonly kind: 'breakdown'; readonly resource: string; readonly asked: Readonly<Record<string, unknown>> }
  | { readonly kind: 'load'; readonly view: string; readonly loader: string; readonly place: Readonly<Record<string, unknown>> };

function learnFromQueryKey(
  queryKey: readonly unknown[],
  appId: string,
  placeEntries: ReadonlyArray<readonly [string, string]>,
): SsrLearnedPrefetchEntry | undefined {
  if (queryKey[0] === 'mistri-ui' && queryKey[2] === 'ssr' && queryKey[3] === appId) {
    const kind = queryKey[1];
    if (kind === 'rows' && typeof queryKey[4] === 'string' && queryKey[5] && typeof queryKey[5] === 'object') {
      return {
        kind: 'rows',
        resource: queryKey[4],
        asked: templateValue(queryKey[5], placeEntries) as Readonly<Record<string, unknown>>,
      };
    }
    if (kind === 'record' && typeof queryKey[4] === 'string') {
      return {
        kind: 'record',
        resource: queryKey[4],
        key: templateValue(queryKey[5], placeEntries),
        show: Array.isArray(queryKey[6]) ? (queryKey[6] as readonly string[]) : undefined,
        include: queryKey[7] as ViewIncludeSpec | undefined,
        page: typeof queryKey[8] === 'string' ? queryKey[8] : undefined,
      };
    }
    if (kind === 'breakdown' && typeof queryKey[4] === 'string' && queryKey[5] && typeof queryKey[5] === 'object') {
      return {
        kind: 'breakdown',
        resource: queryKey[4],
        asked: templateValue(queryKey[5], placeEntries) as Readonly<Record<string, unknown>>,
      };
    }
  }
  if (
    queryKey[0] === 'mistri-page' &&
    queryKey[1] === 'load' &&
    queryKey[2] === 'ssr' &&
    queryKey[3] === appId &&
    typeof queryKey[4] === 'string' &&
    typeof queryKey[5] === 'string' &&
    queryKey[6] &&
    typeof queryKey[6] === 'object'
  ) {
    return {
      kind: 'load',
      view: queryKey[4],
      loader: queryKey[5],
      place: templateValue(queryKey[6], placeEntries) as Readonly<Record<string, unknown>>,
    };
  }
  return undefined;
}

/** Create a per-request SSR `UiHost` + `UiPageFrame` + `drain()` prefetch runner for one public custom page. */
export function createSsrPageHost(
  input: SsrPageInput,
  queryClient: QueryClient,
  signal?: AbortSignal,
  parsedMount?: ReturnType<typeof readMountJson>,
) {
  const { app, schema, viewKey, dashboard, page, place, answers, read } = input;
  const mount = parsedMount ?? readMountJson(input.mount);
  const activeSignal = signal ?? input.signal;
  const pending: Array<Promise<unknown>> = [];
  const queued = new Set<string>();
  // A learned query can be skipped on this request. Only fail the page if the hook actually runs.
  const unavailable = new Set<string>();
  let requiredReadFailed = false;
  const rememberFailure = (key: readonly unknown[]) => (error: unknown) => {
    if (PageReadUnavailable.is(error)) unavailable.add(JSON.stringify(key));
  };
  const accessed = new Set<string>();
  const discoveredEntries: SsrLearnedPrefetchEntry[] = [];
  const placeEntries = Object.entries(place);

  const book = cachedSsrAddressBook(app, schema);

  const tableOf = (resource: string): TableMeta => {
    const table = tableNamed(schema, resource);
    if (!table) throw new Error(`Unknown resource "${resource}" during SSR.`);
    return table;
  };

  const fileAddress: UiHost['fileAddress'] = (resource, key, options = {}) => {
    const table = tableOf(resource);
    return serverPath(
      mount,
      `/api/file?${new URLSearchParams({
        app: app.id,
        table: table.id,
        key: JSON.stringify(key),
        inline: '1',
        ...(options.thumbnail ? { variant: 'thumb' } : {}),
      })}`,
    );
  };

  const viewRows = async (
    table: TableMeta,
    show: readonly string[] | undefined,
    query: string,
    limit: number,
    askingPage?: string,
    where?: unknown,
    offset?: number,
    include?: ViewIncludeSpec,
    passedOptionalReads?: readonly string[],
  ): Promise<UiRow[]> => {
    if (activeSignal?.aborted) return [];
    const { parents, children } = splitInclude(include);
    const basePaths = show?.length ? [...show] : table.columns.map((c) => c.name);
    const optionalList = [...(page.optionalReads ?? []), ...(passedOptionalReads ?? [])];
    const declared = [...(page.reads ?? []), ...optionalList];
    const optionalReads = new Set(optionalList);
    const { readableBasePaths, readableParents, readableChildren, droppedChildAliases } = pruneOptionalIncludes(
      schema,
      table,
      basePaths,
      parents,
      children,
      optionalReads,
    );
    const hasReadableChildren = Object.keys(readableChildren).length > 0;
    const parentPaths = parentIncludePaths(readableParents);
    const coverDeclared = !askingPage || (table.cover !== undefined && declared.includes(table.cover.from));
    const attachCover =
      Boolean(table.cover) &&
      coverDeclared &&
      !table.columns.some((c) => c.name === COVER_COLUMN) &&
      !readableBasePaths.includes(COVER_COLUMN);
    const paths = [...new Set([...readableBasePaths, ...parentPaths, ...(attachCover ? [COVER_COLUMN] : [])])];
    const body = {
      ...uiViewRunBody(table.id, table.name, paths, query, limit),
      app: app.id,
      ...(where === undefined ? {} : { where }),
      ...(offset ? { offset } : {}),
      ...(hasReadableChildren ? { include: readableChildren } : {}),
    };
    const reply = await read('POST', '/api/view/run', body, askingPage ? { 'x-mistri-page': askingPage } : undefined, activeSignal);
    if (reply.status >= 500) throw new PageReadUnavailable();
    if (reply.status === 401 || reply.status === 403) {
      throw Object.assign(new Error(`Read refused (${reply.status})`), { status: reply.status });
    }
    if (reply.status >= 400) return [];
    const got = reply.body as Parameters<typeof rowsByPath>[1] & { included?: Readonly<Record<string, IncludedChildPayload>> };
    const rawRows = rowsByPath(paths, got, `Could not read ${table.name}`, { schema, base: table.id });
    const cover = table.cover;
    if (cover && (attachCover || readableBasePaths.includes(COVER_COLUMN))) {
      for (const row of rawRows) {
        const raw = row[COVER_COLUMN];
        row[COVER_COLUMN] =
          raw === null || raw === undefined
            ? null
            : (fileAddress(cover.from, { [cover.photoKey]: raw }, cover.thumbnail ? { thumbnail: true } : undefined) ?? null);
      }
    }
    const pkCol = primaryKey(table)[0];
    const rows = shapeIncludedRows(rawRows, parents, got.included, pkCol, show?.length ? readableBasePaths : undefined);
    if (droppedChildAliases.length) {
      for (const row of rows) for (const alias of droppedChildAliases) row[alias] = [];
    }
    return rows;
  };

  const href = (to: UiAddress): string | undefined => {
    const inside = resolveAppHref(book, app.id, to, (table) => {
      const r = Object.hasOwn(app.resources, table) ? app.resources[table] : undefined;
      return typeof r?.recordLabel === 'string' ? r.recordLabel : undefined;
    });
    return inside ? outward(mount, inside) : undefined;
  };

  const theme = app.ui.theme as
    | {
        preset?: string;
        scheme?: string;
        density?: string;
        accent?: unknown;
        branding?: { content?: { name?: string }; mark?: { src?: string }; theme?: { light?: { accent?: unknown } } };
      }
    | undefined;
  const lookPreset = theme?.preset ?? 'workshop';
  const lookMode = theme?.scheme === 'dark' ? 'dark' : 'light';
  const lookDensity = (theme?.density === 'compact' || theme?.density === 'spacious' ? theme.density : 'comfortable') as
    | 'compact'
    | 'comfortable'
    | 'spacious';

  const logo = app.ui.logo as string | { href?: string; markHref?: string } | undefined;
  const deploymentInfo = {
    name: app.name,
    mark: logo && typeof logo === 'object' ? (logo.markHref ?? logo.href ?? null) : null,
    theme: theme?.preset ?? null,
    locale: app.ui.locale ?? null,
    basePath: outward(mount, ''),
  };
  const tenantBrand = theme?.branding;
  const rawAccent = tenantBrand?.theme?.light?.accent ?? theme?.accent;
  const lightAccent = rawAccent && typeof rawAccent === 'object' ? (rawAccent as { light?: unknown }).light : rawAccent;
  const brandingInfo = {
    name: tenantBrand?.content?.name ?? deploymentInfo.name,
    logo: tenantBrand?.mark?.src ?? deploymentInfo.mark,
    accent: typeof lightAccent === 'string' ? lightAccent : null,
  };

  const signedIn = input.signedIn === true;
  const whoamiBody = signedIn
    ? ((answers?.[readKey('GET', `/api/whoami?${new URLSearchParams({ app: app.id })}`)]?.body ??
        answers?.[readKey('GET', '/api/whoami')]?.body) as { signedIn?: unknown; accountId?: unknown } | undefined)
    : undefined;
  const viewerAccount =
    signedIn && typeof whoamiBody?.accountId === 'string' && whoamiBody.accountId.trim() ? whoamiBody.accountId : undefined;
  const viewerInfo = Object.freeze({
    signedIn,
    ...(viewerAccount ? { account: viewerAccount } : {}),
    roles: signedIn ? (app.viewerRoles ?? []) : [],
  });

  const host: UiHost = {
    flags: NOOP_FLAGS,
    analytics: NOOP_ANALYTICS,
    scope: ['ssr', app.id],
    schema,
    app: true,
    ssrPrefetch(queryKey, queryFn, enabled, infinite) {
      if (enabled === false || activeSignal?.aborted) return;
      const k = JSON.stringify(queryKey);
      accessed.add(k);
      if (queryClient.getQueryData(queryKey) !== undefined) return;
      if (unavailable.has(k)) {
        requiredReadFailed = true;
        return;
      }
      if (queued.has(k)) return;
      queued.add(k);
      if (discoveredEntries.length < MAX_LEARNED_PREFETCHES) {
        const learned = learnFromQueryKey(queryKey, app.id, placeEntries);
        if (learned) discoveredEntries.push(learned);
      }
      pending.push(
        Promise.resolve()
          .then(queryFn)
          .then((value) => {
            queryClient.setQueryData(queryKey, infinite ? { pages: [value], pageParams: [0] } : value);
          })
          .catch((error: unknown) => {
            if (PageReadUnavailable.is(error)) requiredReadFailed = true;
          }),
      );
    },
    served(resource) {
      return Boolean(tableNamed(schema, resource));
    },
    async rows(resource, options) {
      if (options.signal?.aborted || activeSignal?.aborted) return { rows: [], more: false };
      const table = tableOf(resource);
      const limit = options.limit ?? 20;
      const show = options.show?.length ? (options.keys ? [...new Set([...primaryKey(table), ...options.show])] : options.show) : undefined;
      const query = uiRowsQuery(options.query, options.sort);
      const rows = await viewRows(
        table,
        show,
        query,
        limit + 1,
        options.page,
        options.where,
        options.offset,
        options.include,
        options.optionalReads,
      );
      const more = rows.length > limit;
      return { rows: more ? rows.slice(0, limit) : rows, more };
    },
    async record(resource, key, show, asking = {}) {
      if (asking.signal?.aborted || activeSignal?.aborted) return undefined;
      const table = tableOf(resource);
      const pk = primaryKey(table);
      const keyObj = typeof key === 'object' && key !== null ? key : { [pk[0]!]: key };
      const paths = show?.length ? [...new Set([...pk, ...show])] : undefined;
      const rows = await viewRows(table, paths, '', 1, asking.page, keyObj, undefined, asking.include, asking.optionalReads);
      return rows[0];
    },
    async breakdown(resource, { by, measure, query, limit, page: askingPage, where, signal: reqSignal }) {
      const effectiveSignal = reqSignal ?? activeSignal;
      if (effectiveSignal?.aborted) return [];
      const table = tableOf(resource);
      const compiled = compileWhere(where, table);
      if ('error' in compiled) return [];
      const text = uiBreakdownText(table.id, andQuery(compiled.text, query), measure, by);
      const reply = await read(
        'POST',
        '/api/breakdown',
        { text, limit, app: app.id },
        askingPage ? { 'x-mistri-page': askingPage } : undefined,
        effectiveSignal,
      );
      if (reply.status >= 500) throw new PageReadUnavailable();
      if (reply.status === 401 || reply.status === 403) {
        throw Object.assign(new Error(`Breakdown refused (${reply.status})`), { status: reply.status });
      }
      if (reply.status >= 400) return [];
      return ((reply.body as { rows?: UiRow[] } | undefined)?.rows ?? []) as UiRow[];
    },
    async load(pageName, params, loader, reqSignal) {
      const effectiveSignal = reqSignal ?? activeSignal;
      if (effectiveSignal?.aborted) return undefined;
      const bodyScoped = { page: pageName, params, ...(loader === undefined ? {} : { loader }), app: app.id };
      const bodyPlain = { page: pageName, params, ...(loader === undefined ? {} : { loader }) };
      const carried =
        answers?.[readKey('POST', PAGE_LOAD_PATH, bodyScoped)]?.body ?? answers?.[readKey('POST', PAGE_LOAD_PATH, bodyPlain)]?.body;
      if (carried && typeof carried === 'object' && 'data' in carried) {
        return (carried as { data?: unknown }).data;
      }
      const reply = await read('POST', PAGE_LOAD_PATH, bodyScoped, { 'x-mistri-page': pageName }, effectiveSignal);
      if (reply.status >= 500) throw new PageReadUnavailable();
      if (reply.status === 401 || reply.status === 403) {
        throw Object.assign(new Error(`Loader refused (${reply.status})`), { status: reply.status });
      }
      if (reply.status >= 400) return undefined;
      return (reply.body as { data?: unknown } | undefined)?.data;
    },
    openRecord() {},
    openView() {},
    follow() {},
    openForm() {},
    form: (view) => ({
      state: async () => ({ label: view, granted: false, steps: [], draft: null, pending: false }),
      open: async () => ({ status: 'closed' as const }),
      startOver: async () => false,
    }),
    publicLink: () => undefined,
    fillComposer: () => false,
    assistantOffered: () => false,
    openAssistant: () => false,
    fileAddress,
    command(ref) {
      const pub = app.publicCommands && Object.hasOwn(app.publicCommands, ref) ? app.publicCommands[ref] : undefined;
      const formCmd = signedIn && app.formCommands && Object.hasOwn(app.formCommands, ref) ? app.formCommands[ref] : undefined;
      const granted = Boolean(pub) || (signedIn && (app.grantedCommands ?? []).includes(ref));
      return {
        label: pub?.label ?? formCmd?.label ?? humanName(ref),
        granted,
        available: async () => granted,
        run: async () => ({ status: 'refused' as const, message: '' }),
        open: async () => ({ status: 'refused' as const, message: '' }),
      };
    },
    action(ref) {
      return {
        label: humanName(ref),
        granted: false,
        available: async () => false,
        run: async () => ({ status: 'refused' as const, message: '' }),
        open: async () => ({ status: 'refused' as const, message: '' }),
      };
    },
    choices: async () => ({ options: [], more: false }),
    choiceName: async () => null,
    viewer: () => viewerInfo,
    subscribeViewer: () => () => {},
    column(resource, column) {
      const table = tableNamed(schema, resource);
      if (!table) return undefined;
      const resolved = resolveSsrColumnTarget(schema, table, column);
      if (!resolved) return undefined;
      const baseRes = Object.hasOwn(app.resources, table.id) ? app.resources[table.id] : undefined;
      const targetRes =
        resolved.targetTable.id !== table.id && Object.hasOwn(app.resources, resolved.targetTable.id)
          ? app.resources[resolved.targetTable.id]
          : undefined;
      const label = baseRes?.labels?.[column] ?? targetRes?.labels?.[resolved.leaf] ?? humanName(resolved.leaf);
      const rule = ((baseRes?.display?.[column] ?? targetRes?.display?.[resolved.leaf]) as DisplayRule | undefined) ?? undefined;
      return { label, meta: resolved.meta, ...(rule ? { rule } : {}) };
    },
    announce() {},
    href,
    rowTitle: (resource, row) => {
      const table = tableNamed(schema, resource);
      if (table) return rowLabel(table, row) as string;
      const first = Object.values(row).find((v) => typeof v === 'string' && v.trim());
      return typeof first === 'string' ? first : undefined;
    },
    message: (key, args) =>
      sayAppMessage(app.messages as Readonly<Record<string, string | readonly unknown[]>> | undefined, key, args, app.ui?.locale),
    look: () => ({ look: lookPreset, preset: lookPreset, mode: lookMode, density: lookDensity }),
    subscribeLook: () => () => {},
    token: () => '',
    team: noTeamAccess,
    accountProfile: noAccountProfileAccess,
    reads: noReadAuditAccess,
    branding: () => brandingInfo,
    deployment: () => deploymentInfo,
  };

  const frame: UiPageFrame = {
    view: viewKey,
    label: dashboard.label,
    reads: page.reads,
    ...(page.optionalReads ? { optionalReads: page.optionalReads } : {}),
    commands: page.commands,
    ...(page.actions ? { actions: page.actions } : {}),
    params: page.params,
    ...(page.loader ? { loader: page.loader } : {}),
    ...(page.loader || page.loaders?.length ? { loaders: [...(page.loader ? [page.loader] : []), ...(page.loaders ?? [])] } : {}),
    ...(page.loaderParams ? { loaderParams: page.loaderParams } : {}),
    get: (name) => place[name],
    set: () => {},
  };

  const resolveSiteLinkHref = (link: { view?: string; href?: string }): string => {
    if (link.href) {
      return link.href.startsWith('/') && !link.href.startsWith('//') ? outward(mount, link.href) : link.href;
    }
    if (link.view) {
      const found = viewAddress(book, app.id, link.view);
      if (found) return outward(mount, found);
    }
    return outward(mount, `/${encodeURIComponent(app.id)}/${encodeURIComponent(link.view ?? '')}`);
  };

  async function drain(): Promise<boolean> {
    if (requiredReadFailed) throw new PageReadUnavailable();
    if (!pending.length || activeSignal?.aborted) return false;
    const batch = pending.splice(0);
    if (!activeSignal) {
      await Promise.allSettled(batch);
      if (requiredReadFailed) throw new PageReadUnavailable();
      return true;
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      if (activeSignal.aborted) {
        resolve();
        return;
      }
      onAbort = () => resolve();
      activeSignal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([Promise.allSettled(batch), aborted]);
    } finally {
      if (onAbort) activeSignal.removeEventListener('abort', onAbort);
    }
    if (requiredReadFailed) throw new PageReadUnavailable();
    return !activeSignal.aborted;
  }

  const markAccessed = (queryKey: readonly unknown[]) => {
    accessed.add(JSON.stringify(queryKey));
  };

  const wasAccessed = (queryKey: readonly unknown[]) => accessed.has(JSON.stringify(queryKey));

  /** Pre-run previously learned Pass-0 hook reads in parallel before the first renderToString pass. */
  async function prewarm(entries: readonly SsrLearnedPrefetchEntry[]): Promise<void> {
    if (!entries.length || activeSignal?.aborted) return;
    const tasks: Array<Promise<unknown>> = [];
    for (const entry of entries) {
      if (entry.kind === 'rows') {
        if (!host.served?.(entry.resource)) continue;
        const mat = materializeValue(entry.asked, place);
        if (!mat.ok || !mat.value || typeof mat.value !== 'object') continue;
        const asked = mat.value as Record<string, unknown>;
        const queryKey = ['mistri-ui', 'rows', ...host.scope, entry.resource, asked] as const;
        if (queryClient.getQueryData(queryKey) !== undefined) continue;
        const hostAsked = page.optionalReads?.length ? { ...asked, optionalReads: page.optionalReads } : asked;
        tasks.push(
          host
            .rows(entry.resource, hostAsked as never)
            .then((value) => {
              queryClient.setQueryData(queryKey, { pages: [value], pageParams: [0] });
            })
            .catch(rememberFailure(queryKey)),
        );
      } else if (entry.kind === 'record') {
        if (!host.served?.(entry.resource)) continue;
        const mat = materializeValue(entry.key, place);
        if (!mat.ok || mat.value === undefined || mat.value === null) continue;
        const keyVal = mat.value as Readonly<Record<string, unknown>> | string | number;
        const queryKey = ['mistri-ui', 'record', ...host.scope, entry.resource, keyVal, entry.show, entry.include, entry.page] as const;
        if (queryClient.getQueryData(queryKey) !== undefined) continue;
        tasks.push(
          host
            .record(entry.resource, keyVal, entry.show, {
              ...(entry.page ? { page: entry.page } : {}),
              ...(page.optionalReads?.length ? { optionalReads: page.optionalReads } : {}),
              ...(entry.include ? { include: entry.include } : {}),
            })
            .then((value) => {
              queryClient.setQueryData(queryKey, value ?? null);
            })
            .catch(rememberFailure(queryKey)),
        );
      } else if (entry.kind === 'breakdown') {
        if (!host.served?.(entry.resource)) continue;
        const mat = materializeValue(entry.asked, place);
        if (!mat.ok || !mat.value || typeof mat.value !== 'object') continue;
        const asked = mat.value as Record<string, unknown>;
        const queryKey = ['mistri-ui', 'breakdown', ...host.scope, entry.resource, asked] as const;
        if (queryClient.getQueryData(queryKey) !== undefined) continue;
        tasks.push(
          host
            .breakdown(entry.resource, asked as never)
            .then((value) => {
              queryClient.setQueryData(queryKey, value);
            })
            .catch(rememberFailure(queryKey)),
        );
      } else if (entry.kind === 'load') {
        const mat = materializeValue(entry.place, place);
        if (!mat.ok || !mat.value || typeof mat.value !== 'object') continue;
        const loadPlace = mat.value as Record<string, string>;
        const queryKey = ['mistri-page', 'load', ...host.scope, entry.view, entry.loader, loadPlace] as const;
        if (queryClient.getQueryData(queryKey) !== undefined) continue;
        tasks.push(
          host
            .load(entry.view, loadPlace, entry.loader)
            .then((value) => {
              if (value !== undefined) queryClient.setQueryData(queryKey, value);
            })
            .catch(rememberFailure(queryKey)),
        );
      }
    }
    if (!tasks.length) return;
    await Promise.allSettled(tasks);
  }

  return {
    host,
    frame,
    drain,
    resolveSiteLinkHref,
    prewarm,
    discovered: (): readonly SsrLearnedPrefetchEntry[] => discoveredEntries,
    markAccessed,
    wasAccessed,
  };
}
