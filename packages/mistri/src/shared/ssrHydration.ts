/**
 * Compact, XSS-safe TanStack Query dehydration & rehydration for public custom pages (`definePage({ public: true })`).
 *
 * SSR seeds the page's primary loader, bound record/rows, and any `useRows`/`useRecord`/`useBreakdown`/`useLoader`
 * queries into a per-request `QueryClient` keyed under `['ssr', appId]`. Dehydrating successful entries into
 * `<script type="application/json" id="mistri-ssr-state">` and rehydrating them into the client's `QueryClient`
 * under the client's active `[appId, sessionEpoch]` scope eliminates the double-fetch and loading flash on boot.
 */

/** DOM element id for the non-executable JSON script carrying SSR-dehydrated public queries. */
export const SSR_STATE_ELEMENT = 'mistri-ssr-state';

/** Soft ceiling (UTF-8 bytes) for inline SSR hydration state; larger payloads degrade cleanly to client fetching. */
const SSR_STATE_MAX_BYTES = 256 * 1024;

interface SsrHydrationQuery {
  readonly queryKey: readonly unknown[];
  readonly data: unknown;
}

interface SsrHydrationPayload {
  readonly appId: string;
  readonly viewKey: string;
  readonly queries: readonly SsrHydrationQuery[];
}

const ESCAPE_MAP: Readonly<Record<string, string>> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

/** Serialize any JSON-safe value for embedding inside `<script type="application/json">` without HTML/script breakout. */
export function escapeSsrJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => ESCAPE_MAP[ch] ?? ch);
}

/**
 * Serialize successful SSR queries into a bounded, XSS-escaped JSON string.
 * Returns `undefined` when there are no serializable queries or the payload exceeds `maxBytes`.
 */
export function serializeSsrHydration(
  appId: string,
  viewKey: string,
  queries: readonly SsrHydrationQuery[],
  maxBytes = SSR_STATE_MAX_BYTES,
): string | undefined {
  if (!queries.length) return undefined;
  const kept: SsrHydrationQuery[] = [];
  for (const entry of queries) {
    if (!Array.isArray(entry.queryKey) || entry.data === undefined) continue;
    try {
      // Ensure individual entries are JSON-serializable without circular references.
      JSON.stringify(entry);
      kept.push({ queryKey: entry.queryKey, data: entry.data });
    } catch {
      /* Skip non-serializable query data (e.g. functions, symbols, circular values). */
    }
  }
  if (!kept.length) return undefined;
  let candidate = kept;
  while (candidate.length > 0) {
    const serialized = escapeSsrJson({ appId, viewKey, queries: candidate });
    const byteLength = new TextEncoder().encode(serialized).length;
    if (byteLength <= maxBytes) return serialized;
    // Drop the last query and retry so smaller primary loader/record data still hydrates if one list is huge.
    candidate = candidate.slice(0, -1);
  }
  return undefined;
}

/**
 * Remap an SSR query key whose scope segment is `['ssr', appId]` to the client's active scope (`[appId, epoch]`).
 */
export function remapSsrQueryKey(queryKey: readonly unknown[], appId: string, clientScope: readonly unknown[]): readonly unknown[] {
  for (let i = 0; i < queryKey.length - 1; i++) {
    if (queryKey[i] === 'ssr' && queryKey[i + 1] === appId) {
      return [...queryKey.slice(0, i), ...clientScope, ...queryKey.slice(i + 2)];
    }
  }
  return queryKey;
}

/**
 * Parse and validate an inline SSR hydration script block for `expectedAppId`.
 */
export function parseSsrHydration(raw: string | null | undefined, expectedAppId: string): SsrHydrationPayload | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<SsrHydrationPayload> | null;
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (parsed.appId !== expectedAppId || typeof parsed.viewKey !== 'string' || !Array.isArray(parsed.queries)) return undefined;
    const queries = parsed.queries.filter((entry): entry is SsrHydrationQuery =>
      Boolean(entry && typeof entry === 'object' && Array.isArray((entry as SsrHydrationQuery).queryKey) && 'data' in entry),
    );
    return { appId: parsed.appId, viewKey: parsed.viewKey, queries };
  } catch {
    return undefined;
  }
}
