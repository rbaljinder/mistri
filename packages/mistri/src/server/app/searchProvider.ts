/**
 * The seam a search provider plugs into: the four things App search asks of
 * an index (appSearchRuntime.ts) and nothing of any engine's own shape.
 *
 * Core rides on the database. A resource's `search` block names a connection
 * and the fields an index holds; what answers it is a provider, and the
 * providers are packs (`@mistriwork/search-sqlite`, `@mistriwork/search-postgres`,
 * `@mistriwork/search-typesense`), not core, so a deployment that wants
 * Typesense, SQLite FTS5, Postgres tsvector or another engine chooses it and
 * core never carries a vendor's client or config. Without a provider plugged
 * in, a `search` block is refused at startup and a text filter runs on the
 * database.
 *
 * Exported through `@mistriwork/mistri/search`.
 */
import type { Registry } from '@mistriwork/engine/server/connections.js';

/** The index did not answer: the search falls back to the database, and the message names the connection, never its key. */
export class SearchUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchUnavailable';
  }
}

/** One indexed record: the key as `id`, the declared fields as text. */
export type SearchDocument = { id: string } & Record<string, string>;

/** Only the documents whose `field` holds `value` exactly: a tenant's. The provider writes it in its engine's terms. */
export interface SearchScope {
  field: string;
  value: string;
}

/** One ranked search hit with relevance score and optional highlighted snippet. */
export interface SearchHit {
  readonly id: string;
  readonly score: number;
  readonly snippet?: string;
}

/** Ranked search response with total hit count. */
export interface SearchResultPage {
  readonly hits: readonly SearchHit[];
  readonly total: number;
}

/** Optional query pagination and typeahead prefix matching controls for `SearchIndex.search` and `searchRanked`. */
export interface SearchQueryOptions {
  /** Number of ranked hits to skip before returning `limit` hits (used for iterative ACL backfill). */
  readonly offset?: number;
  /** Enable typeahead prefix matching (`:*` in Postgres, `*` in SQLite FTS5, `prefix: true` in Typesense). */
  readonly prefix?: boolean;
}

/** One search connection's index. */
export interface SearchIndex {
  /** Collections are `<prefix>_<app>_<resource>` (appSearch.ts), so deployments can share one engine. */
  readonly collectionPrefix: string;
  /** The collection exists and holds every field named, each optional text; a field added later is added. */
  ensureCollection(name: string, fields: readonly string[]): Promise<void>;
  upsert(collection: string, document: SearchDocument): Promise<void>;
  /** Optional bulk upsert for high-throughput reindexing (falls back to `upsert` when omitted). */
  upsertBatch?(collection: string, documents: readonly SearchDocument[]): Promise<void>;
  /** Gone from the index; a document that was never there is gone already. With `scope`, only the document of that tenant: tenants may share a key, and another's must stay. */
  remove(collection: string, id: string, scope?: SearchScope): Promise<void>;
  /** The keys of the best matches for `phrase` across `fields`, best first, at most `limit`; a collection never indexed matches nothing. */
  search(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: SearchQueryOptions,
  ): Promise<string[]>;
  /** Optional ranked search returning scores, snippets, and total matching document count. */
  searchRanked?(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: SearchQueryOptions,
  ): Promise<SearchResultPage>;
  /** Optional orphan pruning invoked at the end of a full reindex. Keys are `id` (or `${tenant}\0${id}` when tenanted). */
  pruneOrphans?(collection: string, keepKeys: ReadonlySet<string>, scope?: SearchScope): Promise<number>;
  /** Optional explicit embedding storage for hybrid / semantic vector retrieval. */
  upsertEmbedding?(collection: string, id: string, vector: readonly number[], scope?: SearchScope): Promise<void>;
  /** Optional hybrid lexical + semantic vector search using Reciprocal Rank Fusion (RRF). */
  searchHybrid?(
    collection: string,
    phrase: string,
    fields: readonly string[],
    limit: number,
    scope?: SearchScope,
    options?: import('./hybridSearch.js').HybridSearchOptions & SearchQueryOptions,
  ): Promise<SearchResultPage>;
}

/** What a pack hands core: the index a `search.connection` names, or undefined when it has none of that name. */
export interface SearchProvider {
  index(connection: string): SearchIndex | undefined;
  /** Release open handles or pools when the server or `--reindex` shuts down. */
  close?(): Promise<void> | void;
}

const held = (registry: Registry) =>
  registry.serviceState('search-provider', () => ({ provider: undefined as SearchProvider | undefined }), {
    resetOnClose: true,
    close: (state) => state.provider?.close?.(),
  });

/** Plug a provider into this registry: every App it serves searches through it. */
export function plugSearch(registry: Registry, provider: SearchProvider): void {
  held(registry).provider = provider;
}

/** The registry's provider; undefined when none is plugged in, and then every search runs on the database. */
export function searchProviderOf(registry: Registry): SearchProvider | undefined {
  return held(registry).provider;
}

/** Said when a `search` block meets a registry with no provider. */
export const NO_SEARCH_PROVIDER =
  'no search provider is plugged in. Search providers are packs (SQLite FTS5 is @mistriwork/search-sqlite, Postgres tsvector is @mistriwork/search-postgres, Typesense is @mistriwork/search-typesense); ' +
  'install a pack and declare it under top-level "search" in mistri.json, pass it to createHandler({ search }) or plugSearch(registry, provider) from @mistriwork/mistri/search, name the connection "memory" for the built-in in-memory provider, or remove the "search" block to search the database.';
