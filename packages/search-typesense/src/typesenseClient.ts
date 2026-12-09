/**
 * A Typesense client, over egress.
 *
 * Search is an index, never a source of truth: it holds a copy of the fields
 * a resource declares searchable, keyed by the record's primary key, and
 * answers a phrase with keys — the rows themselves are re-read from the
 * database under the reader's own grants. Every request goes through egress
 * (egress.ts), so the service is reached under the same address policy,
 * deadline and byte cap as any API, and a failure is a `SearchUnavailable`
 * whose message names the service and never its key.
 *
 * It is core's `SearchIndex` (`@mistriwork/mistri/search`), and nothing
 * of Typesense's own shape leaves this file: a tenant's scope becomes a
 * `filter_by` here, not in core.
 */
import { request, HttpSourceError, type EgressPolicy, type EgressReply } from '@mistriwork/engine/adapters/http/egress.js';
import {
  SearchUnavailable,
  type SearchDocument,
  type SearchHit,
  type SearchIndex,
  type SearchResultPage,
  type SearchScope,
} from '@mistriwork/mistri/search';

interface TypesenseConnection {
  /** Ends in "/". */
  base: URL;
  label: string;
  apiKey?: string;
  policy: EgressPolicy;
  /** Default `mistri`. */
  collectionPrefix?: string;
}

interface TypesenseSearchOptions {
  /** 1-based page number to fetch directly; when omitted and `limit > perPage`, pages are fetched automatically. */
  readonly page?: number;
  /** Results per Typesense page (clamped to 1..250). */
  readonly perPage?: number;
}

interface TypesenseRawHit {
  document?: Record<string, unknown>;
  text_match?: unknown;
  text_match_info?: { score?: unknown };
  score?: unknown;
  highlight?: Record<string, { snippet?: unknown; value?: unknown }>;
  highlights?: Array<{ field?: unknown; snippet?: unknown; value?: unknown }>;
}

const MAX_PER_PAGE = 250;
const PRUNE_BATCH_SIZE = 100;

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export class TypesenseClient implements SearchIndex {
  constructor(private readonly connection: TypesenseConnection) {}

  get label(): string {
    return this.connection.label;
  }

  get collectionPrefix(): string {
    return this.connection.collectionPrefix ?? 'mistri';
  }

  /**
   * The collection exists and indexes every declared field. Created when
   * missing; a field added to the declaration is added to the collection.
   * Each field is optional text: a record with an empty value is still found
   * by its other fields.
   */
  async ensureCollection(name: string, fields: readonly string[]): Promise<void> {
    const found = await this.call('GET', `collections/${encodeURIComponent(name)}`);
    if (found.status === 404) {
      const created = await this.call('POST', 'collections', undefined, {
        name,
        fields: fields.map((field) => ({ name: field, type: 'string', optional: true })),
      });
      // Another instance may have created it a moment earlier.
      if (created.status === 409) return;
      this.expect(created, `create the collection "${name}"`);
      return;
    }
    this.expect(found, `read the collection "${name}"`);
    const have = new Set(((found.json as { fields?: Array<{ name?: string }> })?.fields ?? []).map((field) => field.name));
    const missing = fields.filter((field) => !have.has(field));
    if (missing.length) {
      this.expect(
        await this.call('PATCH', `collections/${encodeURIComponent(name)}`, undefined, {
          fields: missing.map((field) => ({ name: field, type: 'string', optional: true })),
        }),
        `add ${missing.join(', ')} to the collection "${name}"`,
      );
    }
  }

  async upsert(collection: string, document: SearchDocument): Promise<void> {
    const reply = await this.call(
      'POST',
      `collections/${encodeURIComponent(collection)}/documents`,
      new URLSearchParams({ action: 'upsert' }),
      withScopedId(document),
    );
    this.expect(reply, `index a record in "${collection}"`);
  }

  async upsertBatch(collection: string, documents: readonly SearchDocument[]): Promise<void> {
    if (!documents.length) return;
    if (documents.length === 1) return this.upsert(collection, documents[0]!);
    const jsonl = documents.map((doc) => JSON.stringify(withScopedId(doc))).join('\n');
    const url = new URL(`collections/${encodeURIComponent(collection)}/documents/import`, this.connection.base);
    url.search = new URLSearchParams({ action: 'upsert' }).toString();
    const headers: Record<string, string> = { accept: 'text/plain' };
    if (this.connection.apiKey) headers['x-typesense-api-key'] = this.connection.apiKey;
    let reply: EgressReply;
    try {
      reply = await request(
        url,
        { method: 'POST', headers, text: { type: 'text/plain', body: jsonl }, expectText: true, kind: 'search' },
        this.connection.policy,
      );
    } catch (error) {
      throw new SearchUnavailable(
        `search "${this.connection.label}": ${error instanceof HttpSourceError ? error.message : 'the request failed.'}`,
      );
    }
    if (reply.status === 404) {
      for (const document of documents) await this.upsert(collection, document);
      return;
    }
    this.expect(reply, `bulk-index records in "${collection}"`);
    const lines = (reply.text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new SearchUnavailable(
          `search "${this.connection.label}" could not bulk-index records in "${collection}": unexpected non-JSON import line.`,
        );
      }
      const result = parsed as { success?: boolean; error?: string } | undefined;
      if (result && typeof result === 'object' && result.success === false) {
        throw new SearchUnavailable(
          `search "${this.connection.label}" could not bulk-index records in "${collection}": ${result.error ?? 'rejected.'}`,
        );
      }
    }
  }

  /** Gone from the index; a document that was never there is gone already. With `scope`, only if it is that tenant's (a delete by filter, so it is one step). */
  async remove(collection: string, id: string, scope?: SearchScope): Promise<void> {
    if (scope) {
      if (id.includes('`')) throw new SearchUnavailable('the record cannot be named to the engine.');
      const scopedId = encodeScopedId(scope.value, id);
      const query = new URLSearchParams({ filter_by: `id:=\`${scopedId}\` && ${filterBy(scope)}` });
      const scoped = await this.call('DELETE', `collections/${encodeURIComponent(collection)}/documents`, query);
      if (scoped.status === 404) return;
      this.expect(scoped, `remove a record from "${collection}"`);
      return;
    }
    const reply = await this.call('DELETE', `collections/${encodeURIComponent(collection)}/documents/${encodeURIComponent(id)}`);
    if (reply.status === 404) return;
    this.expect(reply, `remove a record from "${collection}"`);
  }

  /** The keys of the best matches for `phrase` across `fields`, best first;
   * with `scope`, only among the documents it admits (a tenant's). Automatically
   * paginates past Typesense's 250-per-page cap when `limit > 250`. */
  async search(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: TypesenseSearchOptions,
  ): Promise<string[]> {
    const page = await this.fetchPages(collection, phrase, fields, limit, scope, options, false);
    return page.hits.map((hit) => hit.id);
  }

  /** Ranked search returning relevance scores, `<mark>`-highlighted snippets with multi-field fallback, and total hit count. */
  async searchRanked(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: TypesenseSearchOptions,
  ): Promise<SearchResultPage> {
    return this.fetchPages(collection, phrase, fields, limit, scope, options, true);
  }

  /** Prune indexed documents whose key (`id` or `${tenant}\0${id}`) is absent from `keepKeys`. */
  async pruneOrphans(collection: string, keepKeys: ReadonlySet<string>, scope?: SearchScope): Promise<number> {
    const indexed = await this.listIndexedKeys(collection, scope);
    if (!indexed.length) return 0;
    const staleRawIds: string[] = [];
    for (const entry of indexed) {
      const decodedId = decodeScopedId(entry.rawId);
      const tenant = entry.tenant || decodeScopedTenant(entry.rawId);
      const composite = tenant ? `${tenant}\0${decodedId}` : decodedId;
      if (!keepKeys.has(composite) && !keepKeys.has(decodedId)) staleRawIds.push(entry.rawId);
    }
    if (!staleRawIds.length) return 0;

    let deleted = 0;
    const safeBatchIds = staleRawIds.filter((id) => !id.includes('`'));
    const unsafeIds = staleRawIds.filter((id) => id.includes('`'));

    for (let start = 0; start < safeBatchIds.length; start += PRUNE_BATCH_SIZE) {
      const chunk = safeBatchIds.slice(start, start + PRUNE_BATCH_SIZE);
      const idList = chunk.map((id) => `\`${id}\``).join(',');
      const filter = scope ? `id:=[${idList}] && ${filterBy(scope)}` : `id:=[${idList}]`;
      const reply = await this.call(
        'DELETE',
        `collections/${encodeURIComponent(collection)}/documents`,
        new URLSearchParams({ filter_by: filter }),
      );
      if (reply.status >= 200 && reply.status <= 299) {
        const numDeleted = (reply.json as { num_deleted?: unknown } | undefined)?.num_deleted;
        deleted += typeof numDeleted === 'number' && Number.isFinite(numDeleted) ? numDeleted : chunk.length;
        continue;
      }
      if (reply.status === 400 || reply.status === 404) {
        // Fallback for servers that do not parse array `id:=[...]` filter syntax.
        for (const rawId of chunk) {
          const single = await this.call('DELETE', `collections/${encodeURIComponent(collection)}/documents/${encodeURIComponent(rawId)}`);
          if (single.status === 404) continue;
          this.expect(single, `prune orphan "${rawId}" from "${collection}"`);
          deleted += 1;
        }
        continue;
      }
      this.expect(reply, `prune orphans from "${collection}"`);
    }

    for (const rawId of unsafeIds) {
      const single = await this.call('DELETE', `collections/${encodeURIComponent(collection)}/documents/${encodeURIComponent(rawId)}`);
      if (single.status === 404) continue;
      this.expect(single, `prune orphan "${rawId}" from "${collection}"`);
      deleted += 1;
    }

    return deleted;
  }

  /** Whether the service answers at all. */
  async health(): Promise<boolean> {
    try {
      return (await this.call('GET', 'health')).status === 200;
    } catch {
      return false;
    }
  }

  private async fetchPages(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope: SearchScope | undefined,
    options: TypesenseSearchOptions | undefined,
    ranked: boolean,
  ): Promise<SearchResultPage> {
    const target = Math.floor(limit);
    if (target <= 0 || !fields.length) return { hits: [], total: 0 };
    const filter = scope ? filterBy(scope) : undefined;
    const explicitPage = options?.page !== undefined ? Math.max(1, Math.floor(options.page)) : undefined;
    // Keep `per_page` fixed across auto-paginated requests so Typesense's `(page - 1) * per_page` offset never skips or duplicates rows.
    const pageSize = Math.max(
      1,
      Math.min(MAX_PER_PAGE, Math.floor(options?.perPage ?? (explicitPage !== undefined ? target : Math.min(target, MAX_PER_PAGE)))),
    );
    const maxPages = explicitPage !== undefined ? 1 : Math.ceil(target / pageSize);
    const collected: SearchHit[] = [];
    let total = 0;

    for (let offset = 0; offset < maxPages; offset++) {
      const pageNum = (explicitPage ?? 1) + offset;
      const query = new URLSearchParams({
        q: phrase,
        query_by: fields.join(','),
        per_page: String(pageSize),
        include_fields: 'id',
        ...(ranked
          ? {
              highlight_fields: fields.join(','),
              highlight_start_tag: '<mark>',
              highlight_end_tag: '</mark>',
            }
          : {}),
        ...(pageNum > 1 || explicitPage !== undefined ? { page: String(pageNum) } : {}),
        ...(filter ? { filter_by: filter } : {}),
      });
      const reply = await this.call('GET', `collections/${encodeURIComponent(collection)}/documents/search`, query);
      // A collection nobody has indexed yet matches nothing; the reindex command fills it.
      if (reply.status === 404) return offset === 0 ? { hits: [], total: 0 } : { hits: collected.slice(0, target), total };
      this.expect(reply, `search "${collection}"`);
      const body = reply.json as { hits?: TypesenseRawHit[]; found?: unknown } | undefined;
      const rawHits = body?.hits;
      if (!Array.isArray(rawHits))
        throw new SearchUnavailable(`search "${this.connection.label}" answered a search in an unexpected shape.`);
      if (offset === 0) {
        total = typeof body?.found === 'number' && Number.isFinite(body.found) ? body.found : rawHits.length;
      }
      for (const hit of rawHits) {
        const rawId = hit.document?.id;
        if (typeof rawId !== 'string') continue;
        const id = decodeScopedId(rawId);
        if (!ranked) {
          collected.push({ id, score: 0 });
        } else {
          const score = extractScore(hit, collected.length);
          const snippet = extractSnippet(hit, fields);
          collected.push({ id, score, ...(snippet ? { snippet } : {}) });
        }
        if (collected.length >= target) break;
      }
      if (rawHits.length < pageSize || collected.length >= target) break;
      if (typeof body?.found === 'number' && Number.isFinite(body.found) && pageNum * pageSize >= body.found) break;
    }

    if (total === 0 && collected.length > 0) total = collected.length;
    return { hits: collected.slice(0, target), total };
  }

  private async listIndexedKeys(collection: string, scope?: SearchScope): Promise<Array<{ rawId: string; tenant: string }>> {
    const filter = scope ? filterBy(scope) : undefined;
    const exportQuery = new URLSearchParams({
      include_fields: `id,${TENANT_FIELD}`,
      ...(filter ? { filter_by: filter } : {}),
    });
    const exportUrl = new URL(`collections/${encodeURIComponent(collection)}/documents/export`, this.connection.base);
    exportUrl.search = exportQuery.toString();
    const headers: Record<string, string> = { accept: 'text/plain' };
    if (this.connection.apiKey) headers['x-typesense-api-key'] = this.connection.apiKey;
    let exportReply: EgressReply;
    try {
      exportReply = await request(exportUrl, { method: 'GET', headers, expectText: true, kind: 'search' }, this.connection.policy);
    } catch (error) {
      throw new SearchUnavailable(
        `search "${this.connection.label}": ${error instanceof HttpSourceError ? error.message : 'the request failed.'}`,
      );
    }
    if (exportReply.status >= 200 && exportReply.status <= 299) {
      const out: Array<{ rawId: string; tenant: string }> = [];
      for (const line of (exportReply.text ?? '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          throw new SearchUnavailable(
            `search "${this.connection.label}" could not export documents from "${collection}": unexpected non-JSON line.`,
          );
        }
        if (typeof parsed.id === 'string') {
          out.push({
            rawId: parsed.id,
            tenant: typeof parsed[TENANT_FIELD] === 'string' ? parsed[TENANT_FIELD] : '',
          });
        }
      }
      return out;
    }
    if (exportReply.status !== 404) {
      this.expect(exportReply, `export documents from "${collection}"`);
    }

    // Fallback: paginated wildcard search when `documents/export` is unavailable or collection is absent.
    const out: Array<{ rawId: string; tenant: string }> = [];
    for (let pageNum = 1; ; pageNum++) {
      const query = new URLSearchParams({
        q: '*',
        per_page: String(MAX_PER_PAGE),
        page: String(pageNum),
        include_fields: `id,${TENANT_FIELD}`,
        ...(filter ? { filter_by: filter } : {}),
      });
      const reply = await this.call('GET', `collections/${encodeURIComponent(collection)}/documents/search`, query);
      if (reply.status === 404) return pageNum === 1 ? [] : out;
      this.expect(reply, `list documents in "${collection}"`);
      const body = reply.json as { hits?: TypesenseRawHit[]; found?: unknown } | undefined;
      const rawHits = body?.hits;
      if (!Array.isArray(rawHits) || rawHits.length === 0) break;
      for (const hit of rawHits) {
        const doc = hit.document;
        if (typeof doc?.id === 'string') {
          out.push({
            rawId: doc.id,
            tenant: typeof doc[TENANT_FIELD] === 'string' ? doc[TENANT_FIELD] : '',
          });
        }
      }
      if (rawHits.length < MAX_PER_PAGE) break;
      if (typeof body?.found === 'number' && Number.isFinite(body.found) && pageNum * MAX_PER_PAGE >= body.found) break;
    }
    return out;
  }

  private async call(method: Method, path: string, query?: URLSearchParams, body?: unknown): Promise<EgressReply> {
    const url = new URL(path, this.connection.base);
    if (query) url.search = query.toString();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.connection.apiKey) headers['x-typesense-api-key'] = this.connection.apiKey;
    try {
      return await request(url, { method, headers, ...(body === undefined ? {} : { body }), kind: 'search' }, this.connection.policy);
    } catch (error) {
      throw new SearchUnavailable(
        `search "${this.connection.label}": ${error instanceof HttpSourceError ? error.message : 'the request failed.'}`,
      );
    }
  }

  private expect(reply: EgressReply, doing: string): void {
    if (reply.status >= 200 && reply.status <= 299) return;
    const why = reply.status === 401 || reply.status === 403 ? " (check the connection's apiKey)" : '';
    throw new SearchUnavailable(`search "${this.connection.label}" could not ${doing}: it answered ${reply.status}${why}.`);
  }
}

function extractScore(hit: TypesenseRawHit, index: number): number {
  if (typeof hit.text_match === 'number' && Number.isFinite(hit.text_match)) return hit.text_match;
  if (hit.text_match_info?.score !== undefined) {
    const parsed = Number(hit.text_match_info.score);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof hit.score === 'number' && Number.isFinite(hit.score)) return hit.score;
  return 1 / (index + 1);
}

function extractSnippet(hit: TypesenseRawHit, fields: readonly string[]): string | undefined {
  let firstNonEmpty: string | undefined;
  const consider = (candidate: unknown): string | undefined => {
    if (typeof candidate !== 'string' || !candidate) return undefined;
    if (candidate.includes('<mark>')) return candidate;
    if (firstNonEmpty === undefined) firstNonEmpty = candidate;
    return undefined;
  };
  if (hit.highlight && typeof hit.highlight === 'object') {
    for (const field of fields) {
      const entry = hit.highlight[field];
      const matched = consider(entry?.snippet) ?? consider(entry?.value);
      if (matched) return matched;
    }
  }
  if (Array.isArray(hit.highlights)) {
    for (const field of fields) {
      const entry = hit.highlights.find((item) => item?.field === field);
      const matched = consider(entry?.snippet) ?? consider(entry?.value);
      if (matched) return matched;
    }
    for (const entry of hit.highlights) {
      const matched = consider(entry?.snippet) ?? consider(entry?.value);
      if (matched) return matched;
    }
  }
  return firstNonEmpty;
}

const SCOPED_ID_PREFIX = '__mistri_t__:';
const TENANT_FIELD = 'mistri_tenant';

function encodeScopedId(tenant: string, id: string): string {
  return `${SCOPED_ID_PREFIX}${encodeURIComponent(tenant)}:${id}`;
}

function decodeScopedId(rawId: string): string {
  if (!rawId.startsWith(SCOPED_ID_PREFIX)) return rawId;
  const sep = rawId.indexOf(':', SCOPED_ID_PREFIX.length);
  return sep === -1 ? rawId : rawId.slice(sep + 1);
}

function decodeScopedTenant(rawId: string): string {
  if (!rawId.startsWith(SCOPED_ID_PREFIX)) return '';
  const sep = rawId.indexOf(':', SCOPED_ID_PREFIX.length);
  if (sep === -1) return '';
  try {
    return decodeURIComponent(rawId.slice(SCOPED_ID_PREFIX.length, sep));
  } catch {
    return rawId.slice(SCOPED_ID_PREFIX.length, sep);
  }
}

function withScopedId(document: SearchDocument): SearchDocument {
  const tenant = document[TENANT_FIELD];
  if (typeof tenant !== 'string' || !tenant) return document;
  return { ...document, id: encodeScopedId(tenant, document.id) };
}

/* A scope as Typesense's exact match. Tenant ids are identifiers (evidence.ts),
   so a backtick never needs escaping; one that had one would be refused rather than quoted. */
function filterBy(scope: SearchScope): string {
  if (/[`]/.test(scope.value) || !/^\w+$/.test(scope.field)) throw new SearchUnavailable('the tenant cannot be named to the engine.');
  return `${scope.field}:=\`${scope.value}\``;
}
