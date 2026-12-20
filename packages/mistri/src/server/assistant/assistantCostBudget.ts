/**
 * Per-tenant and per-role AI token & USD dollar cost governance for the Mistri
 * assistant runtime (Epic 4.4).
 *
 * Enforces rolling-day and per-run ceilings with deduplicated soft-warning
 * events (`budget_warning`) when consumption crosses `softWarningRatio`
 * (default 80%) and hard-stop guards (`budget_exceeded`) before dispatching
 * further model calls.
 */

interface AssistantCostLimit {
  readonly maxTokensPerDay?: number;
  readonly maxUsdPerDay?: number;
  readonly maxTokensPerRun?: number;
  readonly maxUsdPerRun?: number;
  /** Fraction of limit (0 < r < 1) at which a soft warning event is emitted (default 0.8). */
  readonly softWarningRatio?: number;
}

interface AssistantCostBudgetConfig {
  readonly default?: AssistantCostLimit;
  readonly tenants?: Readonly<Record<string, AssistantCostLimit>>;
  readonly roles?: Readonly<Record<string, AssistantCostLimit>>;
}

interface AssistantCostScope {
  readonly tenantId?: string;
  readonly roles?: readonly string[];
  readonly runId?: string;
}

interface AssistantCostWarningEvent {
  readonly kind: 'budget_warning';
  readonly scopeKey: string;
  readonly metric: 'tokens_day' | 'usd_day' | 'tokens_run' | 'usd_run';
  readonly used: number;
  readonly limit: number;
  readonly ratio: number;
  readonly tenantId?: string;
  readonly role?: string;
  readonly runId?: string;
  readonly at: string;
}

interface AssistantCostDecision {
  readonly allowed: boolean;
  readonly code?: 'budget_exceeded';
  readonly reason?: string;
  readonly retryAfterSec?: number;
  readonly warnings: readonly AssistantCostWarningEvent[];
  readonly snapshot: Readonly<{
    readonly dayTokens: number;
    readonly dayUsd: number;
    readonly runTokens: number;
    readonly runUsd: number;
    readonly limit: AssistantCostLimit;
  }>;
}

interface AssistantCostGuardOptions {
  readonly config: AssistantCostBudgetConfig;
  readonly now?: () => number;
  readonly onWarning?: (event: AssistantCostWarningEvent) => void;
}

interface UsageBucket {
  dayKey: string;
  tokens: number;
  usd: number;
  warnedMetrics: Set<string>;
}

const DEFAULT_SOFT_WARNING_RATIO = 0.8;

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function secondsUntilNextUtcDay(ms: number): number {
  const d = new Date(ms);
  const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return Math.max(1, Math.ceil((nextMidnight - ms) / 1000));
}

function pickTighter(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/** Resolve the effective strictest cost limit for a tenant + role set. */
function resolveAssistantCostLimit(
  config: AssistantCostBudgetConfig,
  scope: AssistantCostScope,
): { readonly limit: AssistantCostLimit; readonly scopeKey: string; readonly matchedRole?: string } {
  let effective: AssistantCostLimit = config.default ? { ...config.default } : {};
  let matchedRole: string | undefined;

  if (scope.tenantId && config.tenants && Object.hasOwn(config.tenants, scope.tenantId)) {
    const t = config.tenants[scope.tenantId]!;
    effective = {
      maxTokensPerDay: t.maxTokensPerDay ?? effective.maxTokensPerDay,
      maxUsdPerDay: t.maxUsdPerDay ?? effective.maxUsdPerDay,
      maxTokensPerRun: t.maxTokensPerRun ?? effective.maxTokensPerRun,
      maxUsdPerRun: t.maxUsdPerRun ?? effective.maxUsdPerRun,
      softWarningRatio: t.softWarningRatio ?? effective.softWarningRatio,
    };
  }

  if (scope.roles?.length && config.roles) {
    for (const role of scope.roles) {
      if (!Object.hasOwn(config.roles, role)) continue;
      const r = config.roles[role]!;
      matchedRole ??= role;
      effective = {
        maxTokensPerDay: pickTighter(effective.maxTokensPerDay, r.maxTokensPerDay),
        maxUsdPerDay: pickTighter(effective.maxUsdPerDay, r.maxUsdPerDay),
        maxTokensPerRun: pickTighter(effective.maxTokensPerRun, r.maxTokensPerRun),
        maxUsdPerRun: pickTighter(effective.maxUsdPerRun, r.maxUsdPerRun),
        softWarningRatio: pickTighter(effective.softWarningRatio, r.softWarningRatio),
      };
    }
  }

  const scopeKey = `${scope.tenantId ?? '@default'}::${matchedRole ?? '*'}`;
  return { limit: Object.freeze(effective), scopeKey, ...(matchedRole ? { matchedRole } : {}) };
}

/** Create a stateful per-tenant / per-role AI token & USD cost guard with soft warnings and hard stops. */
export function createAssistantCostGuard(options: AssistantCostGuardOptions) {
  const now = options.now ?? (() => Date.now());
  const dayBuckets = new Map<string, UsageBucket>();
  const runBuckets = new Map<string, { tokens: number; usd: number; warnedMetrics: Set<string> }>();

  const getDayBucket = (scopeKey: string, dayKey: string): UsageBucket => {
    let bucket = dayBuckets.get(scopeKey);
    if (!bucket || bucket.dayKey !== dayKey) {
      bucket = { dayKey, tokens: 0, usd: 0, warnedMetrics: new Set() };
      dayBuckets.set(scopeKey, bucket);
    }
    return bucket;
  };

  const getRunBucket = (runId: string) => {
    let bucket = runBuckets.get(runId);
    if (!bucket) {
      bucket = { tokens: 0, usd: 0, warnedMetrics: new Set() };
      runBuckets.set(runId, bucket);
    }
    return bucket;
  };

  const evaluate = (scope: AssistantCostScope, pendingTokens = 0, pendingUsd = 0): AssistantCostDecision => {
    const ms = now();
    const dayKey = utcDayKey(ms);
    const { limit, scopeKey, matchedRole } = resolveAssistantCostLimit(options.config, scope);
    const day = getDayBucket(scopeKey, dayKey);
    const run = scope.runId ? getRunBucket(scope.runId) : { tokens: 0, usd: 0, warnedMetrics: new Set<string>() };
    const ratioThreshold =
      limit.softWarningRatio !== undefined && limit.softWarningRatio > 0 && limit.softWarningRatio < 1
        ? limit.softWarningRatio
        : DEFAULT_SOFT_WARNING_RATIO;

    const projDayTokens = day.tokens + pendingTokens;
    const projDayUsd = day.usd + pendingUsd;
    const projRunTokens = run.tokens + pendingTokens;
    const projRunUsd = run.usd + pendingUsd;

    const warnings: AssistantCostWarningEvent[] = [];
    const checkMetric = (
      metric: AssistantCostWarningEvent['metric'],
      used: number,
      cap: number | undefined,
      warnedSet: Set<string>,
    ): string | undefined => {
      if (cap === undefined || !Number.isFinite(cap) || cap <= 0) return undefined;
      if (used >= cap) {
        return `AI budget ceiling reached for ${metric} (${used} / ${cap}).`;
      }
      const ratio = used / cap;
      if (ratio >= ratioThreshold && !warnedSet.has(metric)) {
        warnedSet.add(metric);
        const event: AssistantCostWarningEvent = Object.freeze({
          kind: 'budget_warning',
          scopeKey,
          metric,
          used,
          limit: cap,
          ratio: Number(ratio.toFixed(4)),
          ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
          ...(matchedRole ? { role: matchedRole } : {}),
          ...(scope.runId ? { runId: scope.runId } : {}),
          at: new Date(ms).toISOString(),
        });
        warnings.push(event);
        options.onWarning?.(event);
      }
      return undefined;
    };

    const exceeded =
      checkMetric('tokens_day', projDayTokens, limit.maxTokensPerDay, day.warnedMetrics) ??
      checkMetric('usd_day', projDayUsd, limit.maxUsdPerDay, day.warnedMetrics) ??
      checkMetric('tokens_run', projRunTokens, limit.maxTokensPerRun, run.warnedMetrics) ??
      checkMetric('usd_run', projRunUsd, limit.maxUsdPerRun, run.warnedMetrics);

    const snapshot = Object.freeze({
      dayTokens: day.tokens,
      dayUsd: Number(day.usd.toFixed(6)),
      runTokens: run.tokens,
      runUsd: Number(run.usd.toFixed(6)),
      limit,
    });

    if (exceeded) {
      return Object.freeze({
        allowed: false,
        code: 'budget_exceeded',
        reason: exceeded,
        retryAfterSec: secondsUntilNextUtcDay(ms),
        warnings: Object.freeze(warnings),
        snapshot,
      });
    }

    return Object.freeze({
      allowed: true,
      warnings: Object.freeze(warnings),
      snapshot,
    });
  };

  return Object.freeze({
    /** Pre-flight guard before calling the model for a turn or step. */
    check(scope: AssistantCostScope, estimatedTokens = 0, estimatedUsd = 0): AssistantCostDecision {
      return evaluate(scope, estimatedTokens, estimatedUsd);
    },
    /** Record actual token & USD usage after a model response and emit any crossed soft-warning events. */
    record(scope: AssistantCostScope, tokens: number, usd: number): AssistantCostDecision {
      const ms = now();
      const dayKey = utcDayKey(ms);
      const { scopeKey } = resolveAssistantCostLimit(options.config, scope);
      const day = getDayBucket(scopeKey, dayKey);
      day.tokens += Math.max(0, tokens);
      day.usd += Math.max(0, usd);
      if (scope.runId) {
        const run = getRunBucket(scope.runId);
        run.tokens += Math.max(0, tokens);
        run.usd += Math.max(0, usd);
      }
      return evaluate(scope, 0, 0);
    },
    /** Release tracked per-run counters once a run terminates. */
    clearRun(runId: string): void {
      runBuckets.delete(runId);
    },
  });
}
