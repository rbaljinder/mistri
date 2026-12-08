/**
 * Deterministic post-LLM guardrails, strict JSON schema closing, review feedback
 * metrics, and fail-closed zero-PII provider routing (`@mistriwork/mistri/agents`).
 */

/* ---------- Verbatim quote verification ---------- */

export interface VerifyQuotesOptions {
  /** Collapse consecutive whitespace before matching (default `true`). */
  readonly normalizeWhitespace?: boolean;
  /** Perform case-insensitive matching (default `false`). */
  readonly ignoreCase?: boolean;
  /** Minimum character length required for a non-empty quote (default `1`). */
  readonly minLength?: number;
}

export interface VerifyQuotesResult {
  readonly ok: boolean;
  readonly verified: readonly string[];
  readonly missing: readonly string[];
}

function normalizeText(text: string, opts: { normalizeWhitespace: boolean; ignoreCase: boolean }): string {
  let out = text;
  if (opts.normalizeWhitespace) out = out.replace(/\s+/g, ' ').trim();
  if (opts.ignoreCase) out = out.toLowerCase();
  return out;
}

/** Verify that every claimed quote appears verbatim inside `sourceText`. */
export function verifyVerbatimQuotes(quotes: readonly string[], sourceText: string, options: VerifyQuotesOptions = {}): VerifyQuotesResult {
  const normOpts = {
    normalizeWhitespace: options.normalizeWhitespace ?? true,
    ignoreCase: options.ignoreCase ?? false,
  };
  const minLength = Math.max(1, options.minLength ?? 1);
  const haystack = normalizeText(sourceText, normOpts);
  const verified: string[] = [];
  const missing: string[] = [];

  for (const raw of quotes) {
    const needle = normalizeText(raw, normOpts);
    if (needle.length < minLength) {
      missing.push(raw);
      continue;
    }
    if (haystack.includes(needle)) verified.push(raw);
    else missing.push(raw);
  }

  return { ok: missing.length === 0, verified, missing };
}

/* ---------- Facts subset verification ---------- */

export interface VerifyFactsOptions {
  /** Case-insensitive comparison (default `true`). */
  readonly ignoreCase?: boolean;
  /** Optional canonicalizer applied to both claimed and allowed facts. */
  readonly normalize?: (fact: string) => string;
}

export interface VerifyFactsResult {
  readonly ok: boolean;
  readonly accepted: readonly string[];
  readonly ungrounded: readonly string[];
}

/** Verify that every claimed fact/identifier is a member of the grounded `allowed` set. */
export function verifyFactsSubset(
  claimed: readonly string[],
  allowed: Iterable<string>,
  options: VerifyFactsOptions = {},
): VerifyFactsResult {
  const ignoreCase = options.ignoreCase ?? true;
  const canonical = (value: string) => {
    const trimmed = value.trim().replace(/\s+/g, ' ');
    const mapped = options.normalize ? options.normalize(trimmed) : trimmed;
    return ignoreCase ? mapped.toLowerCase() : mapped;
  };
  const allowedSet = new Set<string>();
  for (const fact of allowed) {
    const key = canonical(fact);
    if (key) allowedSet.add(key);
  }

  const accepted: string[] = [];
  const ungrounded: string[] = [];
  for (const item of claimed) {
    const key = canonical(item);
    if (key && allowedSet.has(key)) accepted.push(item);
    else ungrounded.push(item);
  }

  return { ok: ungrounded.length === 0, accepted, ungrounded };
}

/* ---------- Strict JSON Schema closing ---------- */

const DEFAULT_STRIP_KEYWORDS = new Set([
  '$schema',
  '$id',
  '$comment',
  'examples',
  'default',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
]);

export interface CloseJsonSchemaOptions {
  /** Require every declared property key on every object node (default `true`). */
  readonly strictRequired?: boolean;
  /** Strip provider-unsupported validation keywords (default `true`). */
  readonly stripUnsupportedKeywords?: boolean;
  /** Additional keywords to strip when `stripUnsupportedKeywords` is enabled. */
  readonly extraStripKeywords?: readonly string[];
}

/**
 * Recursively closes a JSON Schema for strict structured-output APIs:
 * sets `additionalProperties: false` on every object node, optionally fills `required`
 * with all declared property keys, and strips unsupported validation keywords.
 */
export function closeJsonSchema<T extends Readonly<Record<string, unknown>>>(
  schema: T,
  options: CloseJsonSchemaOptions = {},
): Record<string, unknown> {
  const strictRequired = options.strictRequired ?? true;
  const stripUnsupported = options.stripUnsupportedKeywords ?? true;
  const stripSet = stripUnsupported ? new Set([...DEFAULT_STRIP_KEYWORDS, ...(options.extraStripKeywords ?? [])]) : new Set<string>();

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;

    const src = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src)) {
      if (stripSet.has(key)) continue;
      if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
        const closedProps: Record<string, unknown> = {};
        for (const [propKey, propSchema] of Object.entries(value as Record<string, unknown>)) {
          closedProps[propKey] = walk(propSchema);
        }
        out.properties = closedProps;
      } else if (key === '$defs' || key === 'definitions') {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const closedDefs: Record<string, unknown> = {};
          for (const [defKey, defSchema] of Object.entries(value as Record<string, unknown>)) {
            closedDefs[defKey] = walk(defSchema);
          }
          out[key] = closedDefs;
        }
      } else if (key === 'items' || key === 'additionalProperties') {
        out[key] = typeof value === 'boolean' ? value : walk(value);
      } else if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
        out[key] = Array.isArray(value) ? value.map(walk) : walk(value);
      } else {
        out[key] = value;
      }
    }

    const isObjectNode = out.type === 'object' || (Array.isArray(out.type) && out.type.includes('object')) || out.properties !== undefined;

    if (isObjectNode) {
      out.additionalProperties = false;
      if (strictRequired && out.properties && typeof out.properties === 'object') {
        out.required = Object.keys(out.properties as Record<string, unknown>);
      }
    }

    return out;
  };

  return walk(schema) as Record<string, unknown>;
}

/* ---------- Edit distance & review outcome classification ---------- */

export interface EditDistanceOptions {
  /** Compare by `'char'` (default) or whitespace-delimited `'word'` tokens. */
  readonly unit?: 'char' | 'word';
  /** Collapse consecutive whitespace before computing distance (default `true`). */
  readonly normalizeWhitespace?: boolean;
}

export interface EditDistanceResult {
  readonly distance: number;
  readonly maxLength: number;
  /** Ratio `distance / maxLength` in `[0, 1]` (`0` = identical, `1` = completely different). */
  readonly normalized: number;
  /** `1 - normalized` similarity score in `[0, 1]`. */
  readonly similarity: number;
}

/** Compute Levenshtein edit distance and normalized change ratio between two strings. */
export function computeEditDistance(a: string, b: string, options: EditDistanceOptions = {}): EditDistanceResult {
  const norm = (s: string) => ((options.normalizeWhitespace ?? true) ? s.replace(/\s+/g, ' ').trim() : s);
  const s1 = norm(a);
  const s2 = norm(b);

  const seq1 = options.unit === 'word' ? (s1 ? s1.split(' ') : []) : [...s1];
  const seq2 = options.unit === 'word' ? (s2 ? s2.split(' ') : []) : [...s2];
  const m = seq1.length;
  const n = seq2.length;
  const maxLength = Math.max(m, n);

  if (maxLength === 0) return { distance: 0, maxLength: 0, normalized: 0, similarity: 1 };
  if (m === 0) return { distance: n, maxLength, normalized: 1, similarity: 0 };
  if (n === 0) return { distance: m, maxLength, normalized: 1, similarity: 0 };

  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const tokenA = seq1[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = tokenA === seq2[j - 1] ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const distance = prev[n]!;
  const normalized = Number((distance / maxLength).toFixed(4));
  const similarity = Number((1 - normalized).toFixed(4));
  return { distance, maxLength, normalized, similarity };
}

export type ReviewOutcomeClass = 'accepted_unchanged' | 'accepted_minor_edit' | 'accepted_major_edit' | 'rejected';

export interface ClassifyReviewOutcomeOptions {
  /** Explicit rejection flag (e.g., reviewer discarded the draft). */
  readonly rejected?: boolean;
  /** Maximum normalized edit distance classified as `'accepted_minor_edit'` (default `0.2`). */
  readonly minorThreshold?: number;
  readonly unit?: 'char' | 'word';
}

export interface ReviewOutcomeClassification {
  readonly outcome: ReviewOutcomeClass;
  readonly editDistance: EditDistanceResult;
}

/** Classify an AI draft vs human-reviewed final text into unchanged / minor edit / major edit / rejected. */
export function classifyReviewOutcome(
  draft: string,
  finalText: string | null | undefined,
  options: ClassifyReviewOutcomeOptions = {},
): ReviewOutcomeClassification {
  const editDistance = computeEditDistance(draft, finalText ?? '', { unit: options.unit });
  if (options.rejected || finalText === null || finalText === undefined) {
    return { outcome: 'rejected', editDistance };
  }
  if (editDistance.distance === 0) {
    return { outcome: 'accepted_unchanged', editDistance };
  }
  const threshold = options.minorThreshold ?? 0.2;
  return {
    outcome: editDistance.normalized <= threshold ? 'accepted_minor_edit' : 'accepted_major_edit',
    editDistance,
  };
}

/* ---------- Fail-closed Zero-PII Model Router ---------- */

export interface ZeroPiiRouteEntry {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly host: string;
  /** Whether this route is approved for sensitive/regulated payloads (zero data retention / BAA). */
  readonly zeroRetention: boolean;
  readonly capabilities?: readonly string[];
}

export interface ZeroPiiRouterConfig {
  readonly routes: readonly ZeroPiiRouteEntry[];
  /** When true, only routes with `zeroRetention: true` may be selected (default `true`). */
  readonly requireZeroRetention?: boolean;
  /** Explicit hostname allowlist; when provided, any route host outside this list is refused. */
  readonly allowedHosts?: readonly string[];
}

export interface ZeroPiiRouter {
  /** Select the first approved route matching optional capability/provider/model filters, or throw fail-closed. */
  select(criteria?: {
    readonly capability?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly sensitive?: boolean;
  }): ZeroPiiRouteEntry;
  /** Check whether a specific provider/model/host tuple is permitted under the router's policy. */
  isAllowed(target: { readonly provider: string; readonly model: string; readonly host: string; readonly sensitive?: boolean }): boolean;
  /** List all currently permitted routes. */
  allowedRoutes(sensitive?: boolean): readonly ZeroPiiRouteEntry[];
}

/**
 * Create a fail-closed zero-PII model router that guarantees sensitive workloads only
 * route to explicitly approved, zero-retention provider endpoints.
 */
export function createZeroPiiRouter(config: ZeroPiiRouterConfig): ZeroPiiRouter {
  const requireZero = config.requireZeroRetention ?? true;
  const hostAllow = config.allowedHosts ? new Set(config.allowedHosts.map((h) => h.trim().toLowerCase())) : null;

  const permits = (entry: ZeroPiiRouteEntry, sensitive: boolean): boolean => {
    const host = entry.host.trim().toLowerCase();
    if (!host) return false;
    if (hostAllow && !hostAllow.has(host)) return false;
    if ((requireZero || sensitive) && !entry.zeroRetention) return false;
    return true;
  };

  const allowedRoutes = (sensitive = true): readonly ZeroPiiRouteEntry[] => config.routes.filter((entry) => permits(entry, sensitive));

  return {
    allowedRoutes,
    isAllowed(target) {
      const sensitive = target.sensitive ?? true;
      const host = target.host.trim().toLowerCase();
      return config.routes.some(
        (entry) =>
          entry.provider === target.provider &&
          entry.model === target.model &&
          entry.host.trim().toLowerCase() === host &&
          permits(entry, sensitive),
      );
    },
    select(criteria = {}) {
      const sensitive = criteria.sensitive ?? true;
      const match = config.routes.find((entry) => {
        if (!permits(entry, sensitive)) return false;
        if (criteria.provider && entry.provider !== criteria.provider) return false;
        if (criteria.model && entry.model !== criteria.model) return false;
        if (criteria.capability && !(entry.capabilities ?? []).includes(criteria.capability)) return false;
        return true;
      });
      if (!match) {
        throw new Error(
          `ZeroPiiRouter: no permitted route matched criteria (${JSON.stringify({
            provider: criteria.provider,
            model: criteria.model,
            capability: criteria.capability,
            sensitive,
          })}).`,
        );
      }
      return match;
    },
  };
}
