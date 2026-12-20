/**
 * Per-tenant and per-role AI token & USD dollar cost governance for the Mistri
 * assistant runtime (Epic 4.4).
 *
 * Enforces rolling-day and per-run ceilings with deduplicated soft-warning
 * events (`budget_warning`) when consumption crosses `softWarningRatio`
 * (default 80%) and hard-stop guards (`budget_exceeded`) before dispatching
 * further model calls.
 */

import { DatabaseSync } from 'node:sqlite';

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

interface AssistantCostLedger {
  /** Synchronously read persisted day usage if available (SQLite / memory cache). */
  readDaySync?(scopeKey: string, dayKey: string): { readonly tokens: number; readonly usd: number } | undefined;
  /** Persist an incremental usage delta for `(scopeKey, dayKey)`. */
  addDay(scopeKey: string, dayKey: string, tokens: number, usd: number): void | Promise<void>;
  /** Optional async warm-up hydration (for PostgreSQL-backed ledgers). */
  hydrateDay?(scopeKey: string, dayKey: string): Promise<{ readonly tokens: number; readonly usd: number } | undefined>;
  close?(): void | Promise<void>;
}

interface AssistantCostGuardOptions {
  readonly config: AssistantCostBudgetConfig;
  readonly now?: () => number;
  readonly onWarning?: (event: AssistantCostWarningEvent) => void;
  /** Optional persistent rolling-day usage ledger (SQLite or PostgreSQL) so ceilings survive restarts. */
  readonly ledger?: AssistantCostLedger;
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
      const persisted = options.ledger?.readDaySync?.(scopeKey, dayKey);
      bucket = {
        dayKey,
        tokens: persisted?.tokens ?? 0,
        usd: persisted?.usd ?? 0,
        warnedMetrics: new Set(),
      };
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
    /** Hydrate current-day usage from an async ledger (e.g. PostgreSQL) before pre-flight checks. */
    async hydrate(scope: AssistantCostScope): Promise<void> {
      if (!options.ledger?.hydrateDay) return;
      const dayKey = utcDayKey(now());
      const { scopeKey } = resolveAssistantCostLimit(options.config, scope);
      const persisted = await options.ledger.hydrateDay(scopeKey, dayKey);
      if (persisted) {
        const day = getDayBucket(scopeKey, dayKey);
        day.tokens = Math.max(day.tokens, persisted.tokens);
        day.usd = Math.max(day.usd, persisted.usd);
      }
    },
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
      const addTokens = Math.max(0, tokens);
      const addUsd = Math.max(0, usd);
      day.tokens += addTokens;
      day.usd += addUsd;
      if (addTokens > 0 || addUsd > 0) {
        void Promise.resolve(options.ledger?.addDay(scopeKey, dayKey, addTokens, addUsd)).catch(() => {});
      }
      if (scope.runId) {
        const run = getRunBucket(scope.runId);
        run.tokens += addTokens;
        run.usd += addUsd;
      }
      return evaluate(scope, 0, 0);
    },
    /** Release tracked per-run counters once a run terminates. */
    clearRun(runId: string): void {
      runBuckets.delete(runId);
    },
  });
}

/** Durable SQLite-backed rolling-day usage ledger so AI budgets survive server restarts. */
export function createSqliteAssistantCostLedger(dbPath = ':memory:'): AssistantCostLedger {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mistri_assistant_cost_day (
      scope_key TEXT NOT NULL,
      day_key TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      usd REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope_key, day_key)
    );
  `);
  const readStmt = db.prepare(`SELECT tokens, usd FROM mistri_assistant_cost_day WHERE scope_key = ? AND day_key = ?`);
  const addStmt = db.prepare(`
    INSERT INTO mistri_assistant_cost_day (scope_key, day_key, tokens, usd, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (scope_key, day_key) DO UPDATE SET
      tokens = mistri_assistant_cost_day.tokens + excluded.tokens,
      usd = mistri_assistant_cost_day.usd + excluded.usd,
      updated_at = excluded.updated_at
  `);
  return {
    readDaySync(scopeKey, dayKey) {
      const row = readStmt.get(scopeKey, dayKey) as { tokens?: number; usd?: number } | undefined;
      if (!row) return undefined;
      return { tokens: Number(row.tokens ?? 0), usd: Number(row.usd ?? 0) };
    },
    addDay(scopeKey, dayKey, tokens, usd) {
      addStmt.run(scopeKey, dayKey, Math.round(tokens), usd, new Date().toISOString());
    },
    close() {
      db.close();
    },
  };
}

/** Durable PostgreSQL-backed rolling-day usage ledger for multi-replica AI budget enforcement. */
export async function createPostgresAssistantCostLedger(pg: {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
}): Promise<AssistantCostLedger> {
  await pg.query(`
    CREATE TABLE IF NOT EXISTS mistri_assistant_cost_day (
      scope_key TEXT NOT NULL,
      day_key TEXT NOT NULL,
      tokens BIGINT NOT NULL DEFAULT 0,
      usd DOUBLE PRECISION NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (scope_key, day_key)
    )
  `);
  return {
    async hydrateDay(scopeKey, dayKey) {
      const res = await pg.query(`SELECT tokens, usd FROM mistri_assistant_cost_day WHERE scope_key = $1 AND day_key = $2`, [
        scopeKey,
        dayKey,
      ]);
      const row = res.rows[0];
      if (!row) return undefined;
      return { tokens: Number(row.tokens ?? 0), usd: Number(row.usd ?? 0) };
    },
    async addDay(scopeKey, dayKey, tokens, usd) {
      await pg.query(
        `INSERT INTO mistri_assistant_cost_day (scope_key, day_key, tokens, usd, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (scope_key, day_key) DO UPDATE SET
           tokens = mistri_assistant_cost_day.tokens + EXCLUDED.tokens,
           usd = mistri_assistant_cost_day.usd + EXCLUDED.usd,
           updated_at = NOW()`,
        [scopeKey, dayKey, Math.round(tokens), usd],
      );
    },
  };
}
