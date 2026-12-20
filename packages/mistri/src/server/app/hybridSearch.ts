/**
 * Hybrid lexical + vector search primitives shared across `@mistriwork/search-sqlite`,
 * `@mistriwork/search-postgres`, and Assistant Knowledge RAG retrieval:
 * - Compact `Float32Array` serialization for BLOB vector storage
 * - Deterministic cosine similarity and Reciprocal Rank Fusion (RRF)
 * - Pluggable embedding providers (OpenAI, Google, or custom callback)
 */
import type { SearchDocument, SearchHit } from './searchProvider.js';

/** Batch text-to-vector embedder returning one dense float vector per input text. */
export type SearchEmbedder = (texts: readonly string[]) => Promise<readonly (readonly number[])[]>;

/** Hybrid lexical + semantic search configuration shared by SQLite and Postgres packs. */
export interface HybridSearchOptions {
  /** Retrieval mode: lexical-only (default), semantic vector-only, or RRF hybrid. */
  readonly mode?: 'lexical' | 'vector' | 'hybrid';
  /** Weight multiplier applied to lexical RRF contribution (default `1`). */
  readonly lexicalWeight?: number;
  /** Weight multiplier applied to semantic vector RRF contribution (default `1`). */
  readonly vectorWeight?: number;
  /** RRF smoothing constant `k` in `weight / (k + rank)` (default `60`). */
  readonly rrfK?: number;
  /** Optional embedding callback used during `upsert` and hybrid/vector queries. */
  readonly embedder?: SearchEmbedder;
  /** Optional pre-computed query embedding for `searchHybrid` calls. */
  readonly queryVector?: readonly number[];
  /** Optional minimum cosine similarity threshold for vector hits (default `0`). */
  readonly minSimilarity?: number;
}

/** Declarative embedding provider config supporting OpenAI, Google, or a custom local function. */
export type EmbeddingProviderConfig =
  | {
      readonly provider: 'openai';
      readonly apiKeyEnv?: string;
      readonly model?: string;
      readonly baseUrl?: string;
    }
  | {
      readonly provider: 'google';
      readonly apiKeyEnv?: string;
      readonly model?: string;
      readonly baseUrl?: string;
    }
  | {
      readonly provider: 'custom';
      readonly embed: SearchEmbedder;
    };

/** Document field reserved for tenant scoping; excluded from embedding text. */
const TENANT_FIELD = 'mistri_tenant';

/** Concatenate a document's searchable text fields into a single normalized string for embedding. */
export function documentEmbeddingText(document: SearchDocument, fields?: readonly string[]): string {
  const keys = fields ? fields : Object.keys(document).filter((key) => key !== 'id' && key !== TENANT_FIELD);
  const parts: string[] = [];
  for (const key of keys) {
    const value = document[key];
    if (typeof value === 'string' && value.trim()) parts.push(value.trim());
  }
  return parts.join('\n');
}

/** Encode a numeric embedding vector into compact little-endian IEEE-754 float32 bytes. */
export function encodeFloat32Vector(vector: readonly number[]): Uint8Array {
  const floats = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i]!;
    floats[i] = Number.isFinite(v) ? v : 0;
  }
  return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** Decode a float32 byte buffer back into a `Float32Array` view (copying if unaligned). */
export function decodeFloat32Vector(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) return new Float32Array(0);
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

/** Compute exact cosine similarity in `[-1, 1]` between two equal-length vectors (`0` on mismatch or zero norm). */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Combine ranked lexical and semantic hit lists using Reciprocal Rank Fusion (RRF):
 * `score(doc) = lexicalWeight / (k + rank_lex) + vectorWeight / (k + rank_vec)`.
 * Ties break deterministically by `id` ascending.
 */
export function fuseReciprocalRank(
  lexical: readonly SearchHit[],
  vector: readonly SearchHit[],
  options?: {
    readonly lexicalWeight?: number;
    readonly vectorWeight?: number;
    readonly rrfK?: number;
    readonly limit?: number;
  },
): SearchHit[] {
  const lexicalWeight = options?.lexicalWeight ?? 1;
  const vectorWeight = options?.vectorWeight ?? 1;
  const k = Math.max(1, options?.rrfK ?? 60);
  const scores = new Map<string, { score: number; snippet?: string }>();

  for (let i = 0; i < lexical.length; i++) {
    const hit = lexical[i]!;
    const prev = scores.get(hit.id);
    const add = lexicalWeight / (k + i + 1);
    scores.set(hit.id, {
      score: (prev?.score ?? 0) + add,
      snippet: prev?.snippet ?? hit.snippet,
    });
  }

  for (let i = 0; i < vector.length; i++) {
    const hit = vector[i]!;
    const prev = scores.get(hit.id);
    const add = vectorWeight / (k + i + 1);
    scores.set(hit.id, {
      score: (prev?.score ?? 0) + add,
      snippet: prev?.snippet ?? hit.snippet,
    });
  }

  const fused: SearchHit[] = [];
  for (const [id, entry] of scores) {
    fused.push({
      id,
      score: Number(entry.score.toFixed(8)),
      ...(entry.snippet ? { snippet: entry.snippet } : {}),
    });
  }
  fused.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return options?.limit !== undefined ? fused.slice(0, Math.max(0, Math.floor(options.limit))) : fused;
}

/**
 * Create a pluggable `SearchEmbedder` backed by OpenAI Embeddings API, Google Gemini Embeddings API,
 * or a local/custom callback.
 */
export function createEmbeddingProvider(
  config: EmbeddingProviderConfig,
  options?: { readonly fetch?: typeof fetch; readonly env?: NodeJS.ProcessEnv },
): SearchEmbedder {
  if (config.provider === 'custom') return config.embed;
  const fetcher = options?.fetch ?? fetch;
  const env = options?.env ?? process.env;

  if (config.provider === 'openai') {
    const apiKeyEnv = config.apiKeyEnv ?? 'OPENAI_API_KEY';
    const model = config.model ?? 'text-embedding-3-small';
    const baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    return async (texts) => {
      if (!texts.length) return [];
      const apiKey = env[apiKeyEnv];
      if (!apiKey) throw new Error(`OpenAI embeddings require ${apiKeyEnv} to be set.`);
      const response = await fetcher(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model, input: [...texts] }),
      });
      if (!response.ok) {
        throw new Error(`OpenAI embeddings request failed with HTTP ${response.status}.`);
      }
      const payload = (await response.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
      const rows = (payload.data ?? []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return rows.map((row) => row.embedding ?? []);
    };
  }

  const apiKeyEnv = config.apiKeyEnv ?? 'GOOGLE_API_KEY';
  const model = config.model ?? 'text-embedding-004';
  const baseUrl = (config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  return async (texts) => {
    if (!texts.length) return [];
    const apiKey = env[apiKeyEnv];
    if (!apiKey) throw new Error(`Google embeddings require ${apiKeyEnv} to be set.`);
    const modelPath = model.startsWith('models/') ? model : `models/${model}`;
    const response = await fetcher(`${baseUrl}/${modelPath}:batchEmbedContents?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requests: texts.map((text) => ({
          model: modelPath,
          content: { parts: [{ text }] },
        })),
      }),
    });
    if (!response.ok) {
      throw new Error(`Google embeddings request failed with HTTP ${response.status}.`);
    }
    const payload = (await response.json()) as { embeddings?: Array<{ values?: number[] }> };
    return (payload.embeddings ?? []).map((entry) => entry.values ?? []);
  };
}
