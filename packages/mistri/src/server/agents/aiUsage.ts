/**
 * Refusal-safe AI usage metering (`@mistriwork/mistri/agents`).
 *
 * Uses `AsyncLocalStorage` so AI calls executed inside a database transaction or
 * command handler remain recorded even when the command rolls back or calls
 * `refuse({ keep })`. All log lines are strictly zero-PII: only provider/model
 * identifiers, token counts, latency, cost estimates, and opaque IDs are kept.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface ModelPricingRate {
  /** USD per 1,000,000 input tokens. */
  readonly inputPerMillion: number;
  /** USD per 1,000,000 output tokens. */
  readonly outputPerMillion: number;
  /** Optional USD per 1,000,000 cached input tokens (defaults to 10% of input rate). */
  readonly cachedInputPerMillion?: number;
}

const DEFAULT_PRICING: Readonly<Record<string, ModelPricingRate>> = {
  'claude-sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 },
  'claude-sonnet-4-5': { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 },
  'claude-opus-4-6': { inputPerMillion: 15, outputPerMillion: 75, cachedInputPerMillion: 1.5 },
  'claude-haiku-4-5': { inputPerMillion: 0.8, outputPerMillion: 4, cachedInputPerMillion: 0.08 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10, cachedInputPerMillion: 1.25 },
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedInputPerMillion: 0.075 },
  'gpt-5': { inputPerMillion: 2.5, outputPerMillion: 10, cachedInputPerMillion: 0.25 },
  'gemini-2.5-pro': { inputPerMillion: 1.25, outputPerMillion: 10, cachedInputPerMillion: 0.31 },
  'gemini-2.5-flash': { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedInputPerMillion: 0.0375 },
};

const FALLBACK_RATE: ModelPricingRate = { inputPerMillion: 3, outputPerMillion: 15, cachedInputPerMillion: 0.3 };

type PricingIndex = Readonly<{
  exact: ReadonlyMap<string, ModelPricingRate>;
  prefixes: readonly (readonly [string, ModelPricingRate])[];
}>;

function buildPricingIndex(table: Readonly<Record<string, ModelPricingRate>>): PricingIndex {
  const exact = new Map<string, ModelPricingRate>();
  const prefixes: Array<readonly [string, ModelPricingRate]> = [];
  const entries = Object.entries(table).sort((a, b) => b[0].length - a[0].length);
  for (const [key, rate] of entries) {
    const lower = key.toLowerCase();
    exact.set(lower, rate);
    prefixes.push([`${lower}-`, rate]);
  }
  return { exact, prefixes };
}

const DEFAULT_PRICING_INDEX = buildPricingIndex(DEFAULT_PRICING);
const OVERRIDE_PRICING_CACHE = new WeakMap<object, PricingIndex>();

function lookupPricingIndex(index: PricingIndex, normalized: string): ModelPricingRate | undefined {
  const exactHit = index.exact.get(normalized);
  if (exactHit) return exactHit;
  for (let i = 0; i < index.prefixes.length; i++) {
    const [prefix, rate] = index.prefixes[i]!;
    if (normalized.startsWith(prefix)) return rate;
  }
  return undefined;
}

function resolvePricingRate(model: string, overrides?: Readonly<Record<string, ModelPricingRate>>): ModelPricingRate {
  const normalized = model.trim().toLowerCase();
  if (overrides) {
    let idx = OVERRIDE_PRICING_CACHE.get(overrides);
    if (!idx) {
      idx = buildPricingIndex(overrides);
      OVERRIDE_PRICING_CACHE.set(overrides, idx);
    }
    const hit = lookupPricingIndex(idx, normalized);
    if (hit) return hit;
  }
  return lookupPricingIndex(DEFAULT_PRICING_INDEX, normalized) ?? FALLBACK_RATE;
}

/** Estimate USD cost for an LLM call given model name and token counts. */
export function estimateModelCost(
  model: string,
  usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens?: number;
  },
  pricingOverrides?: Readonly<Record<string, ModelPricingRate>>,
): number {
  const rate = resolvePricingRate(model, pricingOverrides);
  const input = Math.max(0, usage.inputTokens);
  const cached = Math.max(0, Math.min(input, usage.cachedInputTokens ?? 0));
  const billableInput = Math.max(0, input - cached);
  const output = Math.max(0, usage.outputTokens);
  const cachedRate = rate.cachedInputPerMillion ?? rate.inputPerMillion * 0.1;
  const usd =
    (billableInput / 1_000_000) * rate.inputPerMillion + (cached / 1_000_000) * cachedRate + (output / 1_000_000) * rate.outputPerMillion;
  return Number(usd.toFixed(6));
}

export interface AiUsageInput {
  readonly provider: string;
  readonly model: string;
  readonly operation?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly latencyMs?: number;
  readonly status?: 'ok' | 'refused' | 'error';
  readonly tenantId?: string;
  readonly requestId?: string;
  readonly recordedAt?: string;
}

/** Zero-PII structured AI usage telemetry record. */
export interface AiUsageRecord {
  readonly provider: string;
  readonly model: string;
  readonly operation: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly totalTokens: number;
  readonly latencyMs: number;
  readonly status: 'ok' | 'refused' | 'error';
  readonly estimatedCostUsd: number;
  readonly tenantId?: string;
  readonly requestId?: string;
  readonly recordedAt: string;
}

export interface AiUsageSummary {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly totalTokens: number;
  readonly totalLatencyMs: number;
  readonly estimatedCostUsd: number;
}

export interface AiUsageTrackerOptions {
  readonly pricing?: Readonly<Record<string, ModelPricingRate>>;
  readonly defaultTenantId?: string;
  readonly defaultRequestId?: string;
  /** Maximum in-memory entries retained for `records()` (summary counters remain exact across all calls; default 10_000). */
  readonly maxEntries?: number;
  /** Optional sink invoked immediately on every recorded call (survives caller rollback). */
  readonly onRecord?: (record: AiUsageRecord) => void | Promise<void>;
}

export interface AiUsageTracker {
  record(entry: AiUsageInput): AiUsageRecord;
  records(): readonly AiUsageRecord[];
  summary(): AiUsageSummary;
  clear(): void;
}

const DEFAULT_MAX_USAGE_ENTRIES = 10_000;
const usageStorage = new AsyncLocalStorage<AiUsageTracker>();

/** Create an isolated AI usage tracker that accumulates zero-PII records across async operations. */
export function createAiUsageTracker(options: AiUsageTrackerOptions = {}): AiUsageTracker {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_USAGE_ENTRIES));
  const entries: AiUsageRecord[] = [];
  let calls = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  let totalLatency = 0;
  let totalCost = 0;

  const record = (input: AiUsageInput): AiUsageRecord => {
    const inputTokens = Math.max(0, Math.floor(input.inputTokens));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens));
    const cachedInputTokens = Math.max(0, Math.min(inputTokens, Math.floor(input.cachedInputTokens ?? 0)));
    const estimatedCostUsd = estimateModelCost(input.model, { inputTokens, outputTokens, cachedInputTokens }, options.pricing);
    const latencyMs = Math.max(0, Math.round(input.latencyMs ?? 0));
    const sanitized: AiUsageRecord = {
      provider: String(input.provider).slice(0, 64),
      model: String(input.model).slice(0, 128),
      operation: String(input.operation ?? 'generate').slice(0, 64),
      inputTokens,
      outputTokens,
      cachedInputTokens,
      totalTokens: inputTokens + outputTokens,
      latencyMs,
      status: input.status ?? 'ok',
      estimatedCostUsd,
      ...((input.tenantId ?? options.defaultTenantId) ? { tenantId: String(input.tenantId ?? options.defaultTenantId).slice(0, 128) } : {}),
      ...((input.requestId ?? options.defaultRequestId)
        ? { requestId: String(input.requestId ?? options.defaultRequestId).slice(0, 128) }
        : {}),
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    };
    calls += 1;
    totalInput += inputTokens;
    totalOutput += outputTokens;
    totalCached += cachedInputTokens;
    totalLatency += latencyMs;
    totalCost += estimatedCostUsd;
    if (entries.length >= maxEntries) entries.shift();
    entries.push(sanitized);
    if (options.onRecord) {
      void Promise.resolve(options.onRecord(sanitized)).catch(() => {});
    }
    return sanitized;
  };

  const summary = (): AiUsageSummary => ({
    calls,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cachedInputTokens: totalCached,
    totalTokens: totalInput + totalOutput,
    totalLatencyMs: totalLatency,
    estimatedCostUsd: Number(totalCost.toFixed(6)),
  });

  return {
    record,
    records: () => [...entries],
    summary,
    clear: () => {
      entries.length = 0;
      calls = 0;
      totalInput = 0;
      totalOutput = 0;
      totalCached = 0;
      totalLatency = 0;
      totalCost = 0;
    },
  };
}

/**
 * Run an async operation under an `AsyncLocalStorage`-bound `AiUsageTracker`.
 * Even if `fn` throws or returns a refusal that rolls back a database transaction,
 * all usage recorded during execution remains available on the tracker (and via `onFinish`).
 */
export async function withAiUsageTracking<T>(
  fn: (tracker: AiUsageTracker) => Promise<T> | T,
  options: AiUsageTrackerOptions & {
    readonly tracker?: AiUsageTracker;
    readonly onFinish?: (summary: AiUsageSummary, records: readonly AiUsageRecord[], error?: unknown) => void | Promise<void>;
  } = {},
): Promise<T> {
  const tracker = options.tracker ?? createAiUsageTracker(options);
  return usageStorage.run(tracker, async () => {
    let caught: unknown;
    let threw = false;
    try {
      return await fn(tracker);
    } catch (err) {
      caught = err;
      threw = true;
      throw err;
    } finally {
      if (options.onFinish) {
        await options.onFinish(tracker.summary(), tracker.records(), threw ? caught : undefined);
      }
    }
  });
}

/**
 * Record AI usage into the current `withAiUsageTracking` context (or an explicit tracker).
 * Returns the sanitized record, or `null` if no tracker is active.
 */
export function recordAiUsage(entry: AiUsageInput, tracker?: AiUsageTracker): AiUsageRecord | null {
  const target = tracker ?? usageStorage.getStore();
  if (!target) return null;
  return target.record(entry);
}

/** Format an `AiUsageRecord` as a single-line, zero-PII structured JSON telemetry string. */
export function formatAiUsageLog(record: AiUsageRecord): string {
  return JSON.stringify({
    event: 'ai.usage',
    provider: record.provider,
    model: record.model,
    operation: record.operation,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cachedInputTokens: record.cachedInputTokens,
    totalTokens: record.totalTokens,
    latencyMs: record.latencyMs,
    status: record.status,
    estimatedCostUsd: record.estimatedCostUsd,
    ...(record.tenantId ? { tenantId: record.tenantId } : {}),
    ...(record.requestId ? { requestId: record.requestId } : {}),
    recordedAt: record.recordedAt,
  });
}
