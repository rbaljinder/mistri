/**
 * `GET /api/search?q=<query>&limit=<n>`: live cross-resource record search
 * powering the `Cmd+K` command palette across both plain/row-policy Apps and
 * tenant Apps.
 *
 * Security invariants:
 * - Enforces `GET` only (`405` + `Allow: GET` otherwise) and `doorRefusal`
 *   Host/origin hygiene (`403` on refusal).
 * - Refuses unauthenticated callers (`401`) unless explicit public read grants
 *   apply to the App.
 * - Validates `q` (rejects NUL bytes `\u0000`, enforces trimmed min/max length
 *   bounds with `400`) and caps `limit` (default 20, max 50 total; per-resource
 *   cap default 5).
 * - Iterates strictly over resources and columns the current viewer has read
 *   grants for, never querying or leaking unreadable tables, hidden/masked
 *   columns, `byKey`-only public tables, out-of-scope rows, or another
 *   tenant's records.
 * - Treats any `SearchIndex` strictly as an index, never as a security
 *   boundary: index hit IDs are always re-read through the viewer's own
 *   authorized / row-policy / tenant-scoped `adapter.query(...)`, and index
 *   queries only reference fields readable by the current viewer.
 * - Emits `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on
 *   every response.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Refusal, type Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { Registry } from '@mistriwork/engine/server/connections.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { HttpError, send } from '@mistriwork/engine/server/http/reply.js';
import { doorRefusal, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import { isLabelTemplate, parseLabelTemplate } from '@mistriwork/engine/shared/recordLabel.js';
import {
  columnKind,
  labelColumn,
  primaryKey,
  tableNamed,
  type ColumnMeta,
  type DatabaseSchema,
  type TableMeta,
} from '@mistriwork/engine/shared/schema.js';
import { resolvePath } from '@mistriwork/engine/shared/viewPaths.js';
import { isRowPolicyApp, type AppDef } from '../../shared/app.js';
import { appAddressBook, recordSegments, type AddressBook } from '../../shared/appAddress.js';
import { viewOrder } from '../../shared/appModel.js';
type AppResource = NonNullable<AppDef['resources']>[string];
import { decodeSearchKey, encodeSearchKey, searchCollection, searchDocField } from '../../shared/appSearch.js';
import { AppAccessDenied, type ResourceAccess } from '../app/appAccess.js';
import type { AppHost } from '../app/apps.js';
import { MEMORY_SEARCH_CONNECTION, memorySearchProvider } from '../app/memorySearch.js';
import {
  SearchUnavailable,
  searchProviderOf,
  type SearchHit,
  type SearchIndex,
  type SearchProvider,
  type SearchScope,
} from '../app/searchProvider.js';
import type { AppPolicyContext } from '../policy/appPolicyContext.js';
import { httpPolicyReads } from '../policy/appPolicyHttpHelpers.js';
import { resolveSource } from './source.js';

export const GLOBAL_SEARCH_PATH = '/api/search';
const GLOBAL_SEARCH_DEFAULT_LIMIT = 20;
const GLOBAL_SEARCH_MAX_LIMIT = 50;
const GLOBAL_SEARCH_DEFAULT_PER_RESOURCE = 5;
const GLOBAL_SEARCH_MIN_QUERY_LENGTH = 2;
const GLOBAL_SEARCH_MAX_QUERY_LENGTH = 200;

const MAX_SEARCHED_RESOURCES = 32;
const MAX_SEARCH_COLUMNS_PER_TABLE = 8;
const MAX_SUBTITLE_LENGTH = 100;
const MAX_SNIPPET_LENGTH = 160;
const TENANT_FIELD = 'mistri_tenant';

const PREFERRED_TEXT_COLUMNS = new Set([
  'name',
  'title',
  'subject',
  'label',
  'display_name',
  'full_name',
  'email',
  'slug',
  'code',
  'sku',
  'reference',
  'summary',
  'description',
  'notes',
  'body',
]);

interface GlobalSearchItem {
  readonly key: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly snippet?: string;
  readonly path: string;
}

interface GlobalSearchGroup {
  readonly resource: string;
  readonly label: string;
  readonly items: readonly GlobalSearchItem[];
}

export interface GlobalSearchResponse {
  readonly query: string;
  readonly groups: readonly GlobalSearchGroup[];
  readonly truncated: boolean;
}

/** Authorized search execution scope for a single viewer request. */
export interface GlobalSearchScope {
  readonly app: AppDef;
  readonly schema: DatabaseSchema;
  readonly adapter: Pick<Adapter, 'query'>;
  /** Optional explicit resource/column grants for defense-in-depth checks. */
  readonly access?: Pick<ResourceAccess, 'readable' | 'fields' | 'byKey'>;
  /** Optional loaded App pages for canonical record path resolution. */
  readonly pages?: readonly PageDef[];
  /** Optional explicit search provider (takes precedence over `registry`). */
  readonly searchProvider?: SearchProvider;
  /** Optional connection registry used to locate plugged search providers. */
  readonly registry?: Registry;
  /** Verified tenant ID for tenant-scoped Apps (never derived from untrusted params). */
  readonly tenantId?: string;
  /** Logical resource -> tenant column name for multi-tenant shared search indexes. */
  readonly tenantColumns?: Readonly<Record<string, string>>;
  /** Optional extra headers to emit on the HTTP response (e.g. tenant owner headers). */
  readonly headers?: Readonly<Record<string, string>>;
}

interface GlobalSearchRefusal {
  readonly status: number;
  readonly error: string;
  readonly headers?: Readonly<Record<string, string>>;
}

interface GlobalSearchHandlerOptions {
  /** HTTP route pathname (default `'/api/search'`). */
  readonly path?: string;
  /** Listener binding used by `doorRefusal` for Host/origin hygiene. */
  readonly bound: Bound | (() => Bound);
  /** Default total result limit (default 20, clamped to 1..50). */
  readonly defaultLimit?: number;
  /** Default per-resource result cap (default 5, clamped to 1..50). */
  readonly perResourceLimit?: number;
  /** Minimum trimmed query length (default 2, clamped to >= 1). */
  readonly minQueryLength?: number;
  /** Resolve the viewer's authorized search scope, or return `null` (401) / refusal status. */
  readonly resolve: (
    req: IncomingMessage,
    url: URL,
  ) => GlobalSearchScope | GlobalSearchRefusal | null | Promise<GlobalSearchScope | GlobalSearchRefusal | null>;
}

interface SearchCandidate {
  readonly resourceName: string;
  readonly resourceDef?: AppResource;
  readonly label: string;
  readonly table: TableMeta;
  readonly pk: readonly string[];
  readonly readableColumns: readonly ColumnMeta[];
  readonly readableNames: ReadonlySet<string>;
  readonly unmaskedNames: ReadonlySet<string>;
}

function writeSearchJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>): void {
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (!res.headersSent) res.setHeader(name, value);
    }
  }
  if (!res.headersSent) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
  }
  send(res, status, body);
}

function clampBound(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/** Validate `q` and `limit` query parameters strictly. */
function parseGlobalSearchParams(
  url: URL,
  options?: { readonly defaultLimit?: number; readonly minQueryLength?: number },
): { readonly query: string; readonly limit: number } | { readonly error: string } {
  const minLength = clampBound(options?.minQueryLength, GLOBAL_SEARCH_MIN_QUERY_LENGTH, 1, GLOBAL_SEARCH_MAX_QUERY_LENGTH);
  const defaultLimit = clampBound(options?.defaultLimit, GLOBAL_SEARCH_DEFAULT_LIMIT, 1, GLOBAL_SEARCH_MAX_LIMIT);

  const rawQuery = url.searchParams.get('q');
  if (rawQuery === null) return { error: 'Query parameter "q" is required.' };
  if (rawQuery.includes('\u0000')) return { error: 'Search query contains invalid characters.' };

  const query = rawQuery.trim();
  if (query.length < minLength) {
    return { error: `Search query must be at least ${minLength} character${minLength === 1 ? '' : 's'}.` };
  }
  if (query.length > GLOBAL_SEARCH_MAX_QUERY_LENGTH) {
    return { error: `Search query must be at most ${GLOBAL_SEARCH_MAX_QUERY_LENGTH} characters.` };
  }

  const rawLimit = url.searchParams.get('limit');
  let limit = defaultLimit;
  if (rawLimit !== null && rawLimit !== '') {
    if (rawLimit.includes('\u0000') || !/^\d+$/.test(rawLimit.trim())) {
      return { error: 'Search limit must be a positive integer.' };
    }
    const parsed = Number(rawLimit.trim());
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { error: 'Search limit must be a positive integer.' };
    }
    limit = Math.min(parsed, GLOBAL_SEARCH_MAX_LIMIT);
  }

  return { query, limit };
}

function isInternalTable(table: TableMeta): boolean {
  return table.id.startsWith('_mistri') || table.name.startsWith('_mistri');
}

function isColumnMasked(resourceDef: AppResource | undefined, columnName: string): boolean {
  return resourceDef?.display?.[columnName]?.masked === true;
}

function resourceEntryForTable(
  app: AppDef,
  schema: DatabaseSchema,
  table: TableMeta,
): { readonly name: string; readonly def?: AppResource } | undefined {
  const resources = app.resources;
  if (!resources || !Object.keys(resources).length) {
    return { name: table.id };
  }
  if (Object.hasOwn(resources, table.id)) {
    return { name: table.id, def: resources[table.id] };
  }
  for (const [name, def] of Object.entries(resources)) {
    const resolved = tableNamed(schema, name);
    if (resolved && resolved.id === table.id) return { name, def };
  }
  return undefined;
}

function safeViewOrder(app: AppDef): readonly string[] {
  if (Array.isArray(app.nav)) return viewOrder(app);
  return Object.keys(app.views ?? {});
}

function groupLabelFor(app: AppDef, resourceName: string, resourceDef: AppResource | undefined, table: TableMeta): string {
  const nounMany = resourceDef?.noun?.many?.trim();
  if (nounMany) return nounMany;
  for (const key of safeViewOrder(app)) {
    const view = app.views?.[key] as { table?: string; label?: string } | undefined;
    if (view && view.table === table.id && typeof view.label === 'string' && view.label.trim()) {
      return view.label.trim();
    }
  }
  return humanName(resourceName || table.name);
}

function buildSearchAddressBook(scope: GlobalSearchScope): AddressBook {
  const { app, schema, pages = [] } = scope;
  const tableIds = new Set(schema.tables.map((t) => t.id));
  const views: Record<string, { table?: string; path?: string; query?: string; presentation?: { kind?: string } }> = {};
  for (const [key, rawView] of Object.entries(app.views ?? {})) {
    const view = rawView as { table?: string; path?: string; query?: string; presentation?: { kind?: string } };
    if (view.table && !tableIds.has(view.table)) {
      const matched = tableNamed(schema, view.table);
      if (!matched) continue;
      views[key] = { ...view, table: matched.id };
      continue;
    }
    views[key] = view;
  }
  const resources: Record<string, { view?: string; address?: string; slug?: boolean }> = {};
  for (const table of schema.tables) {
    const entry = resourceEntryForTable(app, schema, table);
    if (entry?.def) {
      resources[table.id] = {
        ...(entry.def.view ? { view: entry.def.view } : {}),
        ...(entry.def.address ? { address: entry.def.address } : {}),
        ...(entry.def.slug ? { slug: entry.def.slug } : {}),
      };
    }
  }
  return appAddressBook({
    views,
    order: safeViewOrder(app).filter((key) => Object.hasOwn(views, key)),
    resources,
    pages: pages
      .filter((page) => tableIds.has(page.base))
      .map((page) => ({ id: page.id, base: page.base, ...(page.path ? { path: page.path } : {}) })),
    tables: schema.tables,
    projected: true,
  });
}

function resolveSearchIndex(scope: GlobalSearchScope, connection: string): SearchIndex | undefined {
  if (scope.searchProvider) {
    const idx = scope.searchProvider.index(connection);
    if (idx) return idx;
  }
  if (scope.registry) {
    const idx = searchProviderOf(scope.registry)?.index(connection);
    if (idx) return idx;
  }
  return memorySearchProvider.index(connection);
}

function isFieldReadable(schema: DatabaseSchema, candidate: SearchCandidate, field: string, app: AppDef): boolean {
  if (!field.includes('.')) {
    return candidate.unmaskedNames.has(field);
  }
  const firstHop = field.slice(0, field.indexOf('.'));
  if (!candidate.unmaskedNames.has(firstHop)) return false;
  try {
    const resolved = resolvePath(schema, candidate.table.id, field);
    const targetResource = resourceEntryForTable(app, schema, resolved.table)?.def;
    return !isColumnMasked(targetResource, resolved.column.name);
  } catch {
    return false;
  }
}

function coerceKeyValue(table: TableMeta, pkCol: string, raw: string): string | number {
  const column = table.columns.find((col) => col.name === pkCol);
  if (column && columnKind(column.type ?? '') === 'number' && /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) {
    return Number(raw);
  }
  return raw;
}

function formatKeyString(row: Record<string, unknown>, pk: readonly string[]): string | undefined {
  if (!pk.length) return undefined;
  for (const col of pk) {
    if (row[col] === undefined || row[col] === null) return undefined;
  }
  if (pk.length === 1) return String(row[pk[0]!]);
  return pk.map((col) => `${col}=${String(row[col])}`).join(',');
}

function keyObjectOf(row: Record<string, unknown>, pk: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of pk) out[col] = row[col];
  return out;
}

function stripTagsAndNormalize(text: string, maxLength: number): string {
  const cleaned = text
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function excerptAround(text: string, needle: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  const idx = normalized.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
  const half = Math.floor((maxLength - needle.length) / 2);
  const start = Math.max(0, idx - Math.max(20, half));
  const end = Math.min(normalized.length, start + maxLength);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
}

function candidateSearchColumns(candidate: SearchCandidate): string[] {
  const { table, resourceDef, readableColumns, unmaskedNames } = candidate;
  const textCols = readableColumns.filter((col) => unmaskedNames.has(col.name) && columnKind(col.type ?? '') === 'text');
  if (!textCols.length) return [];

  const ordered: string[] = [];
  const push = (name: string | undefined) => {
    if (!name || ordered.includes(name)) return;
    if (textCols.some((col) => col.name === name)) ordered.push(name);
  };

  if (typeof resourceDef?.recordLabel === 'string') {
    const recLabel: string = resourceDef.recordLabel;
    const isTemplate: boolean = isLabelTemplate(recLabel);
    if (isTemplate) {
      const parsed = parseLabelTemplate(recLabel);
      if (!('problem' in parsed)) {
        for (const path of parsed.paths) {
          if (!path.includes('.')) push(path);
        }
      }
    } else if (!recLabel.includes('.')) {
      push(recLabel);
    }
  }
  push(labelColumn(table));
  for (const col of textCols) {
    if (PREFERRED_TEXT_COLUMNS.has(col.name.toLowerCase())) push(col.name);
  }
  for (const col of textCols) push(col.name);
  return ordered.slice(0, MAX_SEARCH_COLUMNS_PER_TABLE);
}

function candidateSelectColumns(candidate: SearchCandidate, searchCols: readonly string[]): string[] {
  const selected = new Set<string>();
  const addReadable = (name: string | undefined) => {
    if (name && candidate.readableNames.has(name)) selected.add(name);
  };
  for (const col of candidate.pk) addReadable(col);
  addReadable(candidate.resourceDef?.address);
  if (typeof candidate.resourceDef?.recordLabel === 'string') {
    const recLabel: string = candidate.resourceDef.recordLabel;
    const isTemplate: boolean = isLabelTemplate(recLabel);
    if (isTemplate) {
      const parsed = parseLabelTemplate(recLabel);
      if (!('problem' in parsed)) {
        for (const path of parsed.paths) {
          if (!path.includes('.') && candidate.unmaskedNames.has(path)) addReadable(path);
        }
      }
    } else if (!recLabel.includes('.') && candidate.unmaskedNames.has(recLabel)) {
      addReadable(recLabel);
    }
  }
  const lc = labelColumn(candidate.table);
  if (lc && candidate.unmaskedNames.has(lc)) addReadable(lc);
  for (const col of searchCols) {
    if (candidate.unmaskedNames.has(col)) addReadable(col);
  }
  return [...selected];
}

function resolveTitle(
  candidate: SearchCandidate,
  row: Record<string, unknown>,
  keyStr: string,
  searchCols: readonly string[],
): { readonly title: string; readonly usedColumns: ReadonlySet<string> } {
  const { resourceDef, table, unmaskedNames } = candidate;
  const used = new Set<string>();
  const fallbackTitle = `${resourceDef?.noun?.one?.trim() || humanName(candidate.resourceName || table.name)} #${keyStr}`;

  if (resourceDef?.recordLabel === false) {
    return { title: fallbackTitle, usedColumns: used };
  }

  if (typeof resourceDef?.recordLabel === 'string') {
    const recLabel: string = resourceDef.recordLabel;
    const isTemplate: boolean = isLabelTemplate(recLabel);
    if (isTemplate) {
      const parsed = parseLabelTemplate(recLabel);
      if (!('problem' in parsed)) {
        const directOnly = parsed.paths.every((path) => !path.includes('.') && unmaskedNames.has(path));
        if (directOnly) {
          let rendered = '';
          let hadValue = false;
          for (const part of parsed.parts) {
            if ('text' in part) {
              rendered += part.text;
            } else {
              const candidates = [part.path, ...(part.or?.map((o) => o.path) ?? [])];
              const picked = candidates.find((col) => row[col] !== undefined && row[col] !== null && String(row[col]).trim() !== '');
              if (picked) {
                used.add(picked);
                rendered += String(row[picked]).trim();
                hadValue = true;
              }
            }
          }
          const clean = rendered.replace(/\s+/g, ' ').trim();
          if (hadValue && clean) return { title: stripTagsAndNormalize(clean, 140), usedColumns: used };
        }
      }
    } else if (!recLabel.includes('.') && unmaskedNames.has(recLabel)) {
      const val = row[recLabel];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        used.add(recLabel);
        return { title: stripTagsAndNormalize(String(val), 140), usedColumns: used };
      }
    }
  }

  const lc = labelColumn(table);
  if (lc && unmaskedNames.has(lc) && row[lc] !== undefined && row[lc] !== null && String(row[lc]).trim() !== '') {
    used.add(lc);
    return { title: stripTagsAndNormalize(String(row[lc]), 140), usedColumns: used };
  }

  for (const col of searchCols) {
    const val = row[col];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      used.add(col);
      return { title: stripTagsAndNormalize(String(val), 140), usedColumns: used };
    }
  }

  return { title: fallbackTitle, usedColumns: used };
}

function resolveSubtitleAndSnippet(
  candidate: SearchCandidate,
  row: Record<string, unknown>,
  query: string,
  title: string,
  usedColumns: ReadonlySet<string>,
  searchCols: readonly string[],
  rankedSnippet?: string,
): { readonly subtitle?: string; readonly snippet?: string } {
  const pkSet = new Set(candidate.pk);
  const needle = query.toLowerCase();
  let subtitle: string | undefined;
  let subtitleCol: string | undefined;

  for (const col of searchCols) {
    if (usedColumns.has(col) || pkSet.has(col) || !candidate.unmaskedNames.has(col)) continue;
    const raw = row[col];
    if (raw === undefined || raw === null) continue;
    const text = String(raw).replace(/\s+/g, ' ').trim();
    if (!text || text === title) continue;
    subtitle = stripTagsAndNormalize(text, MAX_SUBTITLE_LENGTH);
    subtitleCol = col;
    break;
  }

  let snippet: string | undefined;
  if (rankedSnippet) {
    const cleaned = stripTagsAndNormalize(rankedSnippet, MAX_SNIPPET_LENGTH);
    if (cleaned && cleaned !== title && cleaned !== subtitle) {
      snippet = cleaned;
    }
  }
  if (!snippet) {
    for (const col of searchCols) {
      if (usedColumns.has(col) || col === subtitleCol || !candidate.unmaskedNames.has(col)) continue;
      const raw = row[col];
      if (raw === undefined || raw === null) continue;
      const text = String(raw);
      if (text.toLowerCase().includes(needle)) {
        const excerpt = excerptAround(text, query, MAX_SNIPPET_LENGTH);
        if (excerpt && excerpt !== title && excerpt !== subtitle) {
          snippet = excerpt;
          break;
        }
      }
    }
  }

  return {
    ...(subtitle ? { subtitle } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

function resolveCanonicalRecordPath(book: AddressBook, candidate: SearchCandidate, row: Record<string, unknown>, keyStr: string): string {
  const explicitPath = (candidate.resourceDef as (AppResource & { path?: unknown }) | undefined)?.path;
  if (typeof explicitPath === 'string') {
    const clean = explicitPath.trim().replace(/^\/+|\/+$/g, '');
    if (clean) {
      const encodedSegs = clean.split('/').filter(Boolean).map(encodeURIComponent).join('/');
      return `/${encodedSegs}/${encodeURIComponent(keyStr)}`;
    }
  }

  const naturalCol = candidate.resourceDef?.address;
  const naturalVal =
    naturalCol && candidate.unmaskedNames.has(naturalCol) && row[naturalCol] !== undefined && row[naturalCol] !== null
      ? String(row[naturalCol])
      : undefined;

  const segments = recordSegments(book, candidate.table.id, {
    key: keyObjectOf(row, candidate.pk),
    ...(naturalVal ? { natural: naturalVal } : {}),
  });
  if (segments?.length) {
    return `/${segments.join('/')}`;
  }
  return `/${encodeURIComponent(candidate.resourceName)}/${encodeURIComponent(keyStr)}`;
}

async function searchSingleResource(
  scope: GlobalSearchScope,
  book: AddressBook,
  candidate: SearchCandidate,
  query: string,
  perResource: number,
): Promise<{ readonly items: readonly GlobalSearchItem[]; readonly truncated: boolean }> {
  const searchCols = candidateSearchColumns(candidate);
  const selectCols = candidateSelectColumns(candidate, searchCols);
  if (!selectCols.length) return { items: [], truncated: false };

  let rows: Record<string, unknown>[] | undefined;
  let snippetByKey: Map<string, string> | undefined;
  let truncated = false;

  // 1. Prefer the App's configured search index when declared for this resource and at least one indexed field is readable.
  const searchDecl = candidate.resourceDef?.search;
  if (searchDecl && candidate.pk.length >= 1) {
    const index = resolveSearchIndex(scope, searchDecl.connection);
    const readableDeclaredFields = searchDecl.fields.filter((field: string) => isFieldReadable(scope.schema, candidate, field, scope.app));
    if (index && readableDeclaredFields.length > 0) {
      if (searchDecl.connection === MEMORY_SEARCH_CONNECTION && !scope.searchProvider && scope.registry) {
        const namedConn = scope.app.connection;
        const connId =
          (namedConn ? scope.registry.list().find((each) => each.id === namedConn || each.name === namedConn)?.id : undefined) ??
          scope.registry.active;
        if (connId) {
          const { warmMemorySearch } = await import('../app/appSearchRuntime.js');
          await warmMemorySearch(scope.registry, scope.app, connId, candidate.resourceName, scope.tenantColumns).catch(() => {});
        }
      }
      const docFields = readableDeclaredFields.map(searchDocField);
      const collection = searchCollection(index.collectionPrefix, scope.app.id, candidate.resourceName);
      const isTenantOwned =
        scope.tenantId !== undefined && (scope.tenantColumns === undefined || Object.hasOwn(scope.tenantColumns, candidate.resourceName));
      const searchScope: SearchScope | undefined = isTenantOwned ? { field: TENANT_FIELD, value: scope.tenantId! } : undefined;
      const batchSize = Math.min(Math.max(perResource * 4, 25), 100);
      const maxBatches = 5;
      try {
        const rankOrder = new Map<string, number>();
        const snippets = new Map<string, string>();
        const seenRowKeys = new Set<string>();
        const collectedRows: Record<string, unknown>[] = [];
        let offset = 0;

        for (let batch = 0; batch < maxBatches; batch += 1) {
          let hits: readonly SearchHit[];
          let totalHits: number | undefined;
          const queryOpts = { offset, prefix: true } as const;
          if (typeof index.searchRanked === 'function') {
            const page = await index.searchRanked(collection, query, docFields, batchSize, searchScope, queryOpts);
            hits = page.hits;
            totalHits = page.total;
          } else {
            const ids = await index.search(collection, query, docFields, batchSize, searchScope, queryOpts);
            hits = ids.map((id, idx) => ({ id, score: ids.length - idx }));
          }
          if (hits.length === 0) break;

          const batchNewIds: string[] = [];
          for (const hit of hits) {
            const idKey = String(hit.id);
            if (rankOrder.has(idKey)) continue;
            rankOrder.set(idKey, rankOrder.size);
            if (hit.snippet) snippets.set(idKey, hit.snippet);
            batchNewIds.push(idKey);
          }

          if (batchNewIds.length > 0) {
            const remaining = perResource + 1 - collectedRows.length;
            let filter: { groups: Array<Array<{ column: string; op: 'in' | '='; value: unknown }>> };
            if (candidate.pk.length === 1) {
              const pkCol = candidate.pk[0]!;
              filter = {
                groups: [[{ column: pkCol, op: 'in', value: batchNewIds.map((idKey) => coerceKeyValue(candidate.table, pkCol, idKey)) }]],
              };
            } else {
              const groups: Array<Array<{ column: string; op: '='; value: unknown }>> = [];
              for (const idKey of batchNewIds) {
                const decoded = decodeSearchKey(candidate.pk, idKey);
                if (!decoded) continue;
                groups.push(
                  candidate.pk.map((col) => ({
                    column: col,
                    op: '=' as const,
                    value: coerceKeyValue(candidate.table, col, decoded[col]!) as string | number | boolean,
                  })),
                );
              }
              if (!groups.length) break;
              filter = { groups };
            }
            const result = await scope.adapter.query({
              table: candidate.table.id,
              columns: selectCols,
              filter: filter as Parameters<typeof scope.adapter.query>[0]['filter'],
              limit: remaining,
              offset: 0,
            });
            for (const row of result.rows as Record<string, unknown>[]) {
              const encodedKey = encodeSearchKey(candidate.pk, row);
              if (!encodedKey || seenRowKeys.has(encodedKey)) continue;
              seenRowKeys.add(encodedKey);
              collectedRows.push(row);
            }
          }

          offset += hits.length;
          if (collectedRows.length >= perResource + 1) {
            truncated = true;
            break;
          }
          if (hits.length < batchSize) break;
          if (totalHits !== undefined && offset >= totalHits) break;
        }

        collectedRows.sort(
          (a, b) =>
            (rankOrder.get(encodeSearchKey(candidate.pk, a) ?? '') ?? 1e9) - (rankOrder.get(encodeSearchKey(candidate.pk, b) ?? '') ?? 1e9),
        );
        if (collectedRows.length > perResource) truncated = true;
        rows = collectedRows;
        snippetByKey = snippets;
      } catch (error) {
        if (!(error instanceof SearchUnavailable) && !(error instanceof Refusal) && !(error instanceof AppAccessDenied)) {
          // Treat transient search engine failures as unavailable and fall back to database substring matching.
        }
        rows = undefined;
      }
    }
  }

  // 2. Fallback: bounded, parameterized case-insensitive substring matching (`contains` -> SQLite LIKE / Postgres ILIKE with ESCAPE '#').
  if (rows === undefined) {
    if (!searchCols.length) return { items: [], truncated: false };
    try {
      const result = await scope.adapter.query({
        table: candidate.table.id,
        columns: selectCols,
        filter: { groups: searchCols.map((column) => [{ column, op: 'contains' as const, value: query }]) },
        limit: perResource + 1,
        offset: 0,
      });
      rows = result.rows as Record<string, unknown>[];
    } catch (error) {
      if (error instanceof AppAccessDenied || error instanceof Refusal) {
        return { items: [], truncated: false };
      }
      throw error;
    }
  }

  if (rows.length > perResource) {
    truncated = true;
    rows = rows.slice(0, perResource);
  }

  const items: GlobalSearchItem[] = [];
  for (const row of rows) {
    const keyStr = formatKeyString(row, candidate.pk);
    if (!keyStr) continue;
    const { title, usedColumns } = resolveTitle(candidate, row, keyStr, searchCols);
    const { subtitle, snippet } = resolveSubtitleAndSnippet(
      candidate,
      row,
      query,
      title,
      usedColumns,
      searchCols,
      snippetByKey?.get(keyStr),
    );
    const path = resolveCanonicalRecordPath(book, candidate, row, keyStr);
    items.push({
      key: keyStr,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(snippet ? { snippet } : {}),
      path,
    });
  }

  return { items, truncated };
}

/**
 * Execute a cross-resource global search strictly within `scope`.
 * Only tables present in `scope.schema` (and allowed by `scope.access`, if
 * supplied) are searched, using only readable non-masked columns.
 */
export async function executeGlobalSearch(
  scope: GlobalSearchScope,
  query: string,
  options?: { readonly limit?: number; readonly perResourceLimit?: number },
): Promise<GlobalSearchResponse> {
  const limit = clampBound(options?.limit, GLOBAL_SEARCH_DEFAULT_LIMIT, 1, GLOBAL_SEARCH_MAX_LIMIT);
  const perResource = Math.min(
    limit,
    clampBound(options?.perResourceLimit, GLOBAL_SEARCH_DEFAULT_PER_RESOURCE, 1, GLOBAL_SEARCH_MAX_LIMIT),
  );

  const book = buildSearchAddressBook(scope);
  const candidates: SearchCandidate[] = [];

  for (const table of scope.schema.tables) {
    if (candidates.length >= MAX_SEARCHED_RESOURCES) break;
    if (isInternalTable(table)) continue;
    if (scope.access && !scope.access.readable.has(table.id)) continue;
    if (scope.access?.byKey?.has(table.id)) continue;
    const pk = primaryKey(table);
    if (!pk.length) continue;

    const entry = resourceEntryForTable(scope.app, scope.schema, table);
    if (!entry) continue;

    const grantedFields = scope.access?.fields?.get(table.id)?.read;
    const readableColumns = grantedFields ? table.columns.filter((col) => grantedFields.has(col.name)) : table.columns;
    const readableNames = new Set(readableColumns.map((col) => col.name));
    if (pk.some((col) => !readableNames.has(col))) continue;

    const unmaskedNames = new Set(readableColumns.filter((col) => !isColumnMasked(entry.def, col.name)).map((col) => col.name));

    candidates.push({
      resourceName: entry.name,
      resourceDef: entry.def,
      label: groupLabelFor(scope.app, entry.name, entry.def, table),
      table,
      pk,
      readableColumns,
      readableNames,
      unmaskedNames,
    });
  }

  const perTableResults = await Promise.all(
    candidates.map((candidate) => searchSingleResource(scope, book, candidate, query, perResource)),
  );

  const groups: GlobalSearchGroup[] = [];
  let total = 0;
  let truncated = false;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const result = perTableResults[i]!;
    if (result.truncated) truncated = true;
    if (!result.items.length) continue;

    const remaining = limit - total;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    const slice = result.items.length > remaining ? result.items.slice(0, remaining) : result.items;
    if (result.items.length > remaining) truncated = true;
    groups.push({
      resource: candidate.resourceName,
      label: candidate.label,
      items: slice,
    });
    total += slice.length;
  }

  return { query, groups, truncated };
}

/**
 * Reusable HTTP handler factory for `GET /api/search?q=<query>&limit=<n>`.
 * Returns `true` when the request path matches and a response was written,
 * or `false` when the request is for another route.
 */
export function createGlobalSearchHandler(
  options: GlobalSearchHandlerOptions,
): (req: IncomingMessage, res: ServerResponse, url?: URL) => Promise<boolean> {
  const targetPath = options.path ?? GLOBAL_SEARCH_PATH;
  return async (req: IncomingMessage, res: ServerResponse, providedUrl?: URL): Promise<boolean> => {
    const url = providedUrl ?? new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== targetPath) return false;

    const method = req.method ?? 'GET';
    if (method !== 'GET') {
      if (!res.headersSent) res.setHeader('allow', 'GET');
      writeSearchJson(res, 405, { error: 'Search uses GET.' });
      return true;
    }

    const bound = typeof options.bound === 'function' ? options.bound() : options.bound;
    const refused = doorRefusal(req, bound, { writing: false });
    if (refused) {
      writeSearchJson(res, 403, { error: refused.error });
      return true;
    }

    let resolved: GlobalSearchScope | GlobalSearchRefusal | null;
    try {
      resolved = await options.resolve(req, url);
    } catch (error) {
      if (error instanceof HttpError) {
        writeSearchJson(res, error.status, { error: error.message });
        return true;
      }
      if (error instanceof AppAccessDenied) {
        writeSearchJson(res, 403, { error: 'You do not have permission to search this application.' });
        return true;
      }
      throw error;
    }

    if (resolved === null) {
      writeSearchJson(res, 401, { error: 'Sign in to continue.' });
      return true;
    }
    if ('status' in resolved && 'error' in resolved) {
      writeSearchJson(res, resolved.status, { error: resolved.error }, resolved.headers);
      return true;
    }

    const parsed = parseGlobalSearchParams(url, {
      defaultLimit: options.defaultLimit,
      minQueryLength: options.minQueryLength,
    });
    if ('error' in parsed) {
      writeSearchJson(res, 400, { error: parsed.error }, resolved.headers);
      return true;
    }

    const payload = await executeGlobalSearch(resolved, parsed.query, {
      limit: parsed.limit,
      perResourceLimit: options.perResourceLimit,
    });
    writeSearchJson(res, 200, payload, resolved.headers);
    return true;
  };
}

function hostForRequest(ctx: RequestContext): AppHost {
  const id = ctx.url.searchParams.get('app');
  const hosts = (ctx.appHosts ?? []) as AppHost[];
  const host = id ? hosts.find((each) => each.app.app.id === id) : hosts.length === 1 ? hosts[0] : undefined;
  if (!host) throw new HttpError(id ? 404 : 400, id ? 'Application not found.' : 'Choose an application.');
  return host;
}

/**
 * Drop-in HTTP route for standalone & row-policy Apps (`handler.ts` `ROUTES`).
 * Returns `false` for any path other than `/api/search`.
 */
export async function globalSearchRoute(ctx: RequestContext): Promise<boolean> {
  if (ctx.path !== GLOBAL_SEARCH_PATH) return false;
  const handler = createGlobalSearchHandler({
    bound: ctx.bound,
    resolve: async (_req, url) => {
      if (!ctx.appHosts?.length) {
        return { status: 404, error: 'No App is served here.' };
      }
      const host = hostForRequest(ctx);
      const app = host.app.app;
      const signedIn = typeof ctx.identity.id === 'string' && ctx.identity.id.trim().length > 0;
      const publicReadAllowed = Boolean(app.auth?.public);

      if (app.auth && !signedIn && !publicReadAllowed) {
        return null;
      }

      const precheck = parseGlobalSearchParams(url);
      if ('error' in precheck) {
        return { status: 400, error: precheck.error };
      }

      if (isRowPolicyApp(app)) {
        const policyContext = ctx.policyContext as AppPolicyContext | undefined;
        if (!policyContext) return { status: 403, error: 'Application policy context is required.' };
        const { adapter, access } = httpPolicyReads(policyContext);
        return {
          app,
          schema: policyContext.schema,
          adapter,
          access,
          pages: host.app.pages,
          registry: ctx.registry,
        };
      }

      const source = await resolveSource(ctx, app.id);
      return {
        app,
        schema: source.schema,
        adapter: source.adapter,
        access: source.access,
        pages: host.app.pages,
        registry: ctx.registry,
      };
    },
  });

  return handler(ctx.req, ctx.res, ctx.url);
}
