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

function resolvePricingRate(model: string, overrides?: Readonly<Record<string, ModelPricingRate>>): ModelPricingRate {
  const normalized = model.trim().toLowerCase();
  const lookup = (table: Readonly<Record<string, ModelPricingRate>>): ModelPricingRate | undefined => {
    const entries = Object.entries(table).sort((a, b) => b[0].length - a[0].length);
    for (const [key, rate] of entries) {
      if (normalized === key.toLowerCase()) return rate;
    }
    for (const [key, rate] of entries) {
      if (normalized.startsWith(`${key.toLowerCase()}-`)) return rate;
    }
    return undefined;
  };
  if (overrides) {
    const hit = lookup(overrides);
    if (hit) return hit;
  }
  return lookup(DEFAULT_PRICING) ?? FALLBACK_RATE;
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
  /** Optional sink invoked immediately on every recorded call (survives caller rollback). */
  readonly onRecord?: (record: AiUsageRecord) => void | Promise<void>;
}

export interface AiUsageTracker {
  record(entry: AiUsageInput): AiUsageRecord;
  records(): readonly AiUsageRecord[];
  summary(): AiUsageSummary;
  clear(): void;
}

const usageStorage = new AsyncLocalStorage<AiUsageTracker>();

/** Create an isolated AI usage tracker that accumulates zero-PII records across async operations. */
export function createAiUsageTracker(options: AiUsageTrackerOptions = {}): AiUsageTracker {
  const entries: AiUsageRecord[] = [];

  const record = (input: AiUsageInput): AiUsageRecord => {
    const inputTokens = Math.max(0, Math.floor(input.inputTokens));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens));
    const cachedInputTokens = Math.max(0, Math.min(inputTokens, Math.floor(input.cachedInputTokens ?? 0)));
    const estimatedCostUsd = estimateModelCost(input.model, { inputTokens, outputTokens, cachedInputTokens }, options.pricing);
    const sanitized: AiUsageRecord = {
      provider: String(input.provider).slice(0, 64),
      model: String(input.model).slice(0, 128),
      operation: String(input.operation ?? 'generate').slice(0, 64),
      inputTokens,
      outputTokens,
      cachedInputTokens,
      totalTokens: inputTokens + outputTokens,
      latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
      status: input.status ?? 'ok',
      estimatedCostUsd,
      ...((input.tenantId ?? options.defaultTenantId) ? { tenantId: String(input.tenantId ?? options.defaultTenantId).slice(0, 128) } : {}),
      ...((input.requestId ?? options.defaultRequestId)
        ? { requestId: String(input.requestId ?? options.defaultRequestId).slice(0, 128) }
        : {}),
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    };
    entries.push(sanitized);
    if (options.onRecord) {
      void Promise.resolve(options.onRecord(sanitized)).catch(() => {});
    }
    return sanitized;
  };

  const summary = (): AiUsageSummary => {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let totalLatencyMs = 0;
    let cost = 0;
    for (const r of entries) {
      inputTokens += r.inputTokens;
      outputTokens += r.outputTokens;
      cachedInputTokens += r.cachedInputTokens;
      totalLatencyMs += r.latencyMs;
      cost += r.estimatedCostUsd;
    }
    return {
      calls: entries.length,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      totalTokens: inputTokens + outputTokens,
      totalLatencyMs,
      estimatedCostUsd: Number(cost.toFixed(6)),
    };
  };

  return {
    record,
    records: () => [...entries],
    summary,
    clear: () => {
      entries.length = 0;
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
