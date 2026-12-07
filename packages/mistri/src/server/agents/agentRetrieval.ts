/**
 * Grounded retrieval & memory helper for programmable Mistri agents (`createAgentRetriever`).
 *
 * Unifies Mistri's full-text search runtime (`SearchIndex`) and optional PostgreSQL `pgvector`
 * cosine-similarity queries behind one tenant-scoped retrieval contract so agents can pull
 * ranked, cited context without leaking across tenant boundaries.
 */
import type { SearchIndex } from '../app/searchProvider.js';
import type { AgentPrincipal } from './agentPrimitives.js';

export interface RetrievalHit {
  readonly id: string;
  readonly source: 'search' | 'pgvector';
  readonly score: number;
  readonly title?: string;
  readonly text?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RetrievalQueryOptions {
  readonly principal: AgentPrincipal;
  readonly collection?: string;
  readonly fields?: readonly string[];
  readonly limit?: number;
  readonly minScore?: number;
  readonly embedding?: readonly number[];
  readonly signal?: AbortSignal;
}

export interface PgVectorQueryAdapter {
  /**
   * Execute a tenant-scoped vector similarity query (e.g. `ORDER BY embedding <=> $1 LIMIT $2`).
   * The adapter is responsible for applying `tenantId` isolation in SQL.
   */
  searchVector(input: {
    readonly embedding: readonly number[];
    readonly limit: number;
    readonly tenantId?: string;
    readonly collection?: string;
    readonly signal?: AbortSignal;
  }): Promise<readonly Omit<RetrievalHit, 'source'>[]>;
}

export interface AgentRetrieverOptions {
  readonly search?: SearchIndex;
  readonly defaultCollection?: string;
  readonly defaultFields?: readonly string[];
  readonly pgvector?: PgVectorQueryAdapter;
  readonly embed?: (text: string, signal?: AbortSignal) => Promise<readonly number[]>;
  readonly maxResults?: number;
  readonly minScore?: number;
}

export interface AgentRetriever {
  retrieve(query: string, options: RetrievalQueryOptions): Promise<readonly RetrievalHit[]>;
  formatContext(hits: readonly RetrievalHit[], maxChars?: number): string;
}

/**
 * Create a hybrid search + optional `pgvector` retriever scoped strictly to `principal.tenantId`.
 */
export function createAgentRetriever(options: AgentRetrieverOptions): AgentRetriever {
  const defaultLimit = Math.max(1, Math.min(50, options.maxResults ?? 8));
  const defaultMinScore = options.minScore ?? 0;

  return Object.freeze({
    async retrieve(query: string, req: RetrievalQueryOptions): Promise<readonly RetrievalHit[]> {
      const trimmed = query.trim();
      if (!trimmed && !req.embedding?.length) return [];
      const limit = Math.max(1, Math.min(50, req.limit ?? defaultLimit));
      const minScore = req.minScore ?? defaultMinScore;
      const tenantId = req.principal.tenantId;
      const collection = req.collection ?? options.defaultCollection;
      const fields = req.fields ?? options.defaultFields;

      const merged = new Map<string, RetrievalHit>();
      const recordHit = (hit: RetrievalHit) => {
        if (!Number.isFinite(hit.score) || hit.score < minScore) return;
        const existing = merged.get(hit.id);
        if (!existing) {
          merged.set(hit.id, hit);
          return;
        }
        // Combine reciprocal-rank / hybrid hits by keeping the highest score and preserving richer text.
        merged.set(hit.id, {
          ...existing,
          score: Math.max(existing.score, hit.score) + Math.min(existing.score, hit.score) * 0.25,
          text: existing.text ?? hit.text,
          title: existing.title ?? hit.title,
          metadata: existing.metadata ?? hit.metadata,
        });
      };

      const tasks: Promise<void>[] = [];

      if (options.search && collection && fields?.length && trimmed) {
        const scope = tenantId ? { field: 'mistri_tenant', value: tenantId } : undefined;
        if (options.search.searchRanked) {
          tasks.push(
            options.search.searchRanked(collection, trimmed, fields, limit, scope).then((page) => {
              page.hits.forEach((hit, rank) => {
                recordHit({
                  id: hit.id,
                  source: 'search',
                  score: hit.score > 0 ? hit.score : 1 / (rank + 1),
                  ...(hit.snippet ? { text: hit.snippet } : {}),
                });
              });
            }),
          );
        } else {
          tasks.push(
            options.search.search(collection, trimmed, fields, limit, scope).then((ids) => {
              ids.forEach((id, rank) => {
                // Convert rank order to a monotonic (0, 1] score so hybrid merging stays well-scaled.
                recordHit({ id, source: 'search', score: 1 / (rank + 1) });
              });
            }),
          );
        }
      }

      if (options.pgvector) {
        tasks.push(
          (async () => {
            const vector = req.embedding ?? (options.embed && trimmed ? await options.embed(trimmed, req.signal) : undefined);
            if (!vector?.length) return;
            const hits = await options.pgvector!.searchVector({
              embedding: vector,
              limit,
              ...(tenantId ? { tenantId } : {}),
              ...(collection ? { collection } : {}),
              ...(req.signal ? { signal: req.signal } : {}),
            });
            for (const hit of hits) {
              recordHit({ ...hit, source: 'pgvector' });
            }
          })(),
        );
      }

      await Promise.all(tasks);
      return [...merged.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
    },

    formatContext(hits: readonly RetrievalHit[], maxChars = 6_000): string {
      const parts: string[] = [];
      let used = 0;
      for (const hit of hits) {
        const header = `[${hit.id}${hit.title ? ` — ${hit.title}` : ''}] (${hit.source}, score=${hit.score.toFixed(2)})`;
        const body = hit.text ? `\n${hit.text.trim()}` : '';
        const block = `${header}${body}`;
        if (used + block.length > maxChars) break;
        parts.push(block);
        used += block.length + 2;
      }
      return parts.join('\n\n');
    },
  });
}
