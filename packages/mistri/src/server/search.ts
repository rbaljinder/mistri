/**
 * Public entry point `@mistriwork/mistri/search`: the seam a search provider
 * pack (`@mistriwork/search-sqlite`, `@mistriwork/search-postgres`,
 * `@mistriwork/search-typesense`, or a custom implementation) implements and
 * plugs into mistri.
 */
export {
  SearchUnavailable,
  plugSearch,
  searchProviderOf,
  type SearchDocument,
  type SearchHit,
  type SearchIndex,
  type SearchProvider,
  type SearchQueryOptions,
  type SearchResultPage,
  type SearchScope,
} from './app/searchProvider.js';
export { SearchIndexOutbox, type SearchIndexOutboxOptions, type SearchOutboxEntry } from './app/searchOutbox.js';
export { MEMORY_SEARCH_CONNECTION, memorySearchProvider } from './app/memorySearch.js';
export {
  cosineSimilarity,
  createEmbeddingProvider,
  decodeFloat32Vector,
  documentEmbeddingText,
  encodeFloat32Vector,
  fuseReciprocalRank,
  type EmbeddingProviderConfig,
  type HybridSearchOptions,
  type SearchEmbedder,
} from './app/hybridSearch.js';
