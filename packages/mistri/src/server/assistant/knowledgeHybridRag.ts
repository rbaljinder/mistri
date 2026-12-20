/**
 * Hybrid lexical + semantic RAG decorator for Assistant `KnowledgeDocStore` (Epic 2.1).
 *
 * Wraps any `KnowledgeDocStore` (SQLite or PostgreSQL) with a strictly
 * `(app_id, tenant_id)`-partitioned vector store (`Float32Array` BLOBs in SQLite
 * or in-memory map) and fuses lexical `base.search(...)` results with cosine
 * similarity hits via Reciprocal Rank Fusion (RRF), preserving strict tenant
 * isolation so a document from another tenant can never enter a query's candidate set.
 */
import { DatabaseSync } from 'node:sqlite';
import {
  cosineSimilarity,
  decodeFloat32Vector,
  encodeFloat32Vector,
  fuseReciprocalRank,
  type SearchEmbedder,
} from '../app/hybridSearch.js';
import type { SearchHit } from '../app/searchProvider.js';
import type { KnowledgeDocStore, KnowledgeScope } from './knowledgeStore.js';

interface HybridKnowledgeRagOptions {
  /** Embedding function used to index knowledge documents and embed queries. */
  readonly embedder: SearchEmbedder;
  /** Optional SQLite path for persistent vector storage (defaults to `:memory:`). */
  readonly vectorDbPath?: string;
  /** Optional RRF weights and smoothing constant. */
  readonly lexicalWeight?: number;
  readonly vectorWeight?: number;
  readonly rrfK?: number;
  /** Minimum cosine similarity threshold for semantic hits (default `0.05`). */
  readonly minSimilarity?: number;
}

const VECTOR_TABLE = '__mistri_knowledge_vectors';

/**
 * Wrap a `KnowledgeDocStore` with hybrid lexical + vector RRF retrieval.
 * Every vector read/write is keyed by `(app_id, tenant_id, doc_id)`.
 */
export function createHybridKnowledgeStore(base: KnowledgeDocStore, options: HybridKnowledgeRagOptions): KnowledgeDocStore {
  const db = new DatabaseSync(options.vectorDbPath ?? ':memory:');
  db.exec(`
    CREATE TABLE IF NOT EXISTS "${VECTOR_TABLE}" (
      app_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vec BLOB NOT NULL,
      PRIMARY KEY (app_id, tenant_id, doc_id)
    );
    CREATE INDEX IF NOT EXISTS "${VECTOR_TABLE}_scope_idx" ON "${VECTOR_TABLE}" (app_id, tenant_id);
  `);

  const upsertVec = db.prepare(`INSERT OR REPLACE INTO "${VECTOR_TABLE}" (app_id, tenant_id, doc_id, dims, vec) VALUES (?, ?, ?, ?, ?)`);
  const deleteVec = db.prepare(`DELETE FROM "${VECTOR_TABLE}" WHERE app_id = ? AND tenant_id = ? AND doc_id = ?`);
  const listScopeVecs = db.prepare(`SELECT doc_id, dims, vec FROM "${VECTOR_TABLE}" WHERE app_id = ? AND tenant_id = ?`);
  const minSimilarity = options.minSimilarity ?? 0.05;

  const indexDocument = async (scope: KnowledgeScope, docId: string, title: string, contentText: string): Promise<void> => {
    const text = `${title}\n${contentText}`.trim().slice(0, 8000);
    if (!text) return;
    const vectors = await options.embedder([text]);
    const vec = vectors[0];
    if (!vec?.length) return;
    upsertVec.run(scope.appId.trim(), scope.tenantId.trim(), docId, vec.length, encodeFloat32Vector(vec));
  };

  return {
    list: (scope) => base.list(scope),
    get: (scope, id) => base.get(scope, id),
    quota: (scope) => base.quota(scope),

    async upsert(scope, input) {
      const result = await base.upsert(scope, input);
      await indexDocument(scope, result.doc.id, result.doc.title, result.doc.contentText);
      return result;
    },

    async remove(scope, id) {
      const removed = await base.remove(scope, id);
      deleteVec.run(scope.appId.trim(), scope.tenantId.trim(), id);
      return removed;
    },

    async search(scope, queryText, limit = 6) {
      const bounded = Math.max(1, Math.min(12, Math.floor(limit)));
      const candidateLimit = Math.min(12, Math.max(bounded * 2, 6));
      const lexicalHits = await base.search(scope, queryText, candidateLimit);
      const trimmed = queryText.trim();
      if (!trimmed) return lexicalHits.slice(0, bounded);

      const embedded = await options.embedder([trimmed]);
      const queryVec = embedded[0];
      if (!queryVec?.length) return lexicalHits.slice(0, bounded);

      const appId = scope.appId.trim();
      const tenantId = scope.tenantId.trim();
      const rows = listScopeVecs.all(appId, tenantId) as Array<{ doc_id: string; dims: number; vec: Uint8Array }>;

      const vectorHits: SearchHit[] = [];
      for (const row of rows) {
        if (row.dims !== queryVec.length || !(row.vec instanceof Uint8Array)) continue;
        const sim = cosineSimilarity(queryVec, decodeFloat32Vector(row.vec));
        if (sim > minSimilarity) {
          vectorHits.push({ id: String(row.doc_id), score: Number(sim.toFixed(8)) });
        }
      }
      vectorHits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      const lexicalSearchHits: SearchHit[] = lexicalHits.map((hit) => ({
        id: hit.id,
        score: hit.score,
        snippet: hit.excerpt,
      }));
      const fused = fuseReciprocalRank(lexicalSearchHits, vectorHits.slice(0, candidateLimit), {
        lexicalWeight: options.lexicalWeight,
        vectorWeight: options.vectorWeight,
        rrfK: options.rrfK,
        limit: bounded,
      });

      const lexicalById = new Map(lexicalHits.map((hit) => [hit.id, hit]));
      const results = [];
      for (const hit of fused) {
        const existing = lexicalById.get(hit.id);
        if (existing) {
          results.push({ ...existing, score: hit.score });
          continue;
        }
        const doc = await base.get(scope, hit.id);
        if (!doc) continue;
        const excerpt = doc.contentText.replace(/\s+/g, ' ').trim().slice(0, 180);
        results.push({
          id: doc.id,
          title: doc.title,
          filename: doc.filename,
          mimeType: doc.mimeType,
          excerpt,
          score: hit.score,
          updatedAt: doc.updatedAt,
        });
      }
      return results;
    },

    async close() {
      db.close();
      await base.close?.();
    },
  };
}
