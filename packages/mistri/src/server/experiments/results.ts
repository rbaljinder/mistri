/** Bounded aggregate-to-evidence projection. No raw unit/event IDs leave here. */
import {
  computeContinuousMetricStatistics,
  computeExperimentStatistics,
  computeSequentialMSprt,
  type ContinuousMetricResult,
  type ContinuousSummary,
  type ExperimentStatisticsInput,
  type Interval,
  type SequentialMSprtResult,
} from './statistics.js';
import {
  addTime,
  ensure,
  identifier,
  integer,
  normalizeEpoch,
  normalizeReference,
  record,
  time,
  type DeliveryCompleteness,
  type EpochReference,
  type ExperimentEpoch,
  type ExperimentResult,
} from './contracts.js';

export interface ArmAggregate {
  readonly arm: string;
  readonly exposed: number;
  readonly mature: number;
  readonly primary: number;
  readonly guardrails: readonly number[];
}
export function normalizeDelivery(input: unknown): DeliveryCompleteness {
  const raw = record(input, ['throughMs', 'pending', 'failed', 'incomplete']);
  return Object.freeze({
    throughMs: time(raw.throughMs),
    pending: integer(raw.pending),
    failed: integer(raw.failed),
    incomplete: integer(raw.incomplete),
  });
}
export function buildExperimentResult(input: {
  readonly epoch: EpochReference;
  readonly declaration: ExperimentEpoch;
  readonly dataRevision: number;
  readonly evidenceRevision: number;
  readonly capturedAtMs: number;
  readonly delivery: DeliveryCompleteness;
  readonly diagnostics: ExperimentResult['diagnostics'];
  readonly aggregates: readonly ArmAggregate[];
}): ExperimentResult {
  const epoch = normalizeReference(input.epoch),
    declaration = normalizeEpoch(input.declaration);
  const capturedAtMs = time(input.capturedAtMs),
    delivery = normalizeDelivery(input.delivery);
  const dataRevision = integer(input.dataRevision),
    evidenceRevision = integer(input.evidenceRevision, 1);
  ensure(delivery.throughMs <= capturedAtMs);
  ensure(Array.isArray(input.aggregates) && input.aggregates.length === declaration.arms.length);
  const diagnostics = Object.freeze({
    pendingConversions: integer(input.diagnostics.pendingConversions),
    unattributedConversions: integer(input.diagnostics.unattributedConversions),
    lateConversions: integer(input.diagnostics.lateConversions),
    lateExposures: integer(input.diagnostics.lateExposures),
  });
  const finalizesAtMs = addTime(declaration.endsAtMs, declaration.conversionWindowMs, declaration.deliveryGraceMs);
  const seen = new Set<string>();
  const arms = Object.freeze(
    input.aggregates.map((aggregate: ArmAggregate) => {
      const declared = declaration.arms.find((arm) => arm.id === aggregate.arm);
      ensure(declared && !seen.has(aggregate.arm));
      seen.add(aggregate.arm);
      const exposed = integer(aggregate.exposed),
        mature = integer(aggregate.mature, 0, exposed);
      ensure(aggregate.guardrails.length === declaration.guardrails.length);
      return Object.freeze({
        id: aggregate.arm,
        weight: declared.weight,
        exposed,
        mature,
        immature: exposed - mature,
        primary: integer(aggregate.primary, 0, mature),
        guardrails: Object.freeze(aggregate.guardrails.map((value) => integer(value, 0, mature))),
      });
    }),
  );
  const statistics: ExperimentStatisticsInput = Object.freeze({
    epochId: epoch.key,
    evidenceRevision,
    control: declaration.control,
    startsAtMs: declaration.startsAtMs,
    endsAtMs: declaration.endsAtMs,
    conversionWindowMs: declaration.conversionWindowMs,
    deliveryGraceMs: declaration.deliveryGraceMs,
    nowMs: capturedAtMs,
    guardrails: declaration.guardrails,
    completeness: Object.freeze({
      pending: integer(delivery.pending + diagnostics.pendingConversions),
      failed: delivery.failed,
      incomplete: integer(delivery.incomplete + (delivery.throughMs < Math.min(capturedAtMs, finalizesAtMs) ? 1 : 0)),
    }),
    arms,
  });
  // Validate every aggregate before persisting its immutable evidence revision.
  const evidence = computeExperimentStatistics(statistics);
  return Object.freeze({
    epoch,
    declaration,
    dataRevision,
    evidenceRevision,
    capturedAtMs,
    delivery,
    diagnostics,
    input: statistics,
    statisticsVersion: 'an2-binary-v1',
    statistics: evidence,
  });
}
export function experimentResultStatistics(result: ExperimentResult): ExperimentResult['statistics'] {
  ensure(result.statisticsVersion === 'an2-binary-v1');
  return result.statistics;
}

/** Per-metric sufficient statistics supplied to the Suite Console for Welch continuous comparisons. */
export interface ConsoleContinuousMetricInput {
  readonly id: string;
  readonly label?: string;
  readonly unit?: string;
  readonly control: ContinuousSummary;
  readonly arms: readonly { readonly arm: string; readonly summary: ContinuousSummary }[];
}

/** One treatment-versus-control continuous metric comparison rendered by the Suite Console. */
export interface ConsoleContinuousMetricRow {
  readonly metric: string;
  readonly label?: string;
  readonly unit?: string;
  readonly arm: string;
  readonly controlMean: number;
  readonly controlN: number;
  readonly mean: number;
  readonly n: number;
  readonly difference: number;
  readonly relativeLift: number | null;
  readonly standardError: number;
  readonly statistic: number;
  readonly degreesOfFreedom: number;
  readonly pValue: number;
  readonly interval: Interval;
  readonly significance: ContinuousMetricResult['significance'];
}

/** Always-valid sequential mSPRT monitoring summary for one treatment arm versus control. */
export interface ConsoleSequentialArmResult {
  readonly arm: string;
  readonly difference: number;
  readonly standardError: number;
  /** Finite e-value (mixture likelihood ratio λ), or null when λ overflows IEEE-754 infinity. */
  readonly eValue: number | null;
  readonly alwaysValidPValue: number;
  readonly alpha: number;
  readonly tau: number;
  readonly boundary: number;
  readonly crossed: boolean;
  readonly decision: SequentialMSprtResult['decision'];
}

/**
 * Compute Suite Console supplemental statistics from bounded aggregate evidence:
 *   1. Always-valid sequential mSPRT monitoring over primary binary counts per positive-allocation treatment arm.
 *   2. Welch two-sample comparisons over any supplied continuous / revenue metric summaries with Bonferroni adjustment.
 * Leaves the canonical fixed-horizon `ExperimentResult` untouched.
 */
export function computeConsoleExperimentSupplements(
  statistics: ExperimentResult['statistics'],
  options?: {
    readonly continuousMetrics?: readonly ConsoleContinuousMetricInput[];
    readonly sequential?: { readonly tau?: number; readonly alpha?: number };
    readonly continuousAlpha?: number;
  },
): {
  readonly sequential: readonly ConsoleSequentialArmResult[];
  readonly continuous: readonly ConsoleContinuousMetricRow[];
} {
  const control = statistics.arms.find((arm) => arm.id === statistics.control);
  const sequential: ConsoleSequentialArmResult[] = [];
  if (control && control.primary.converted !== null) {
    const controlCounts = { converted: control.primary.converted, total: control.primary.total };
    for (const arm of statistics.arms) {
      if (arm.id === statistics.control || arm.weight <= 0 || arm.primary.converted === null) continue;
      const msprt = computeSequentialMSprt(
        { converted: arm.primary.converted, total: arm.primary.total },
        controlCounts,
        options?.sequential,
      );
      sequential.push(
        Object.freeze({
          arm: arm.id,
          difference: msprt.difference,
          standardError: msprt.standardError,
          eValue: Number.isFinite(msprt.likelihoodRatio) ? msprt.likelihoodRatio : null,
          alwaysValidPValue: msprt.alwaysValidPValue,
          alpha: msprt.alpha,
          tau: msprt.tau,
          boundary: 1 / msprt.alpha,
          crossed: msprt.decision === 'positive' || msprt.decision === 'negative',
          decision: msprt.decision,
        }),
      );
    }
  }

  const continuous: ConsoleContinuousMetricRow[] = [];
  const metrics = options?.continuousMetrics ?? [];
  if (metrics.length > 0) {
    ensure(metrics.length <= 16, 'Too many continuous metrics.');
    const totalComparisons = metrics.reduce((sum, entry) => sum + entry.arms.filter((item) => item.arm !== statistics.control).length, 0);
    const familySize = Math.max(1, Math.min(255, totalComparisons));
    for (const metric of metrics) {
      const id = identifier(metric.id);
      const label = typeof metric.label === 'string' && metric.label.trim() ? metric.label.trim().slice(0, 128) : undefined;
      const unit = typeof metric.unit === 'string' && metric.unit.trim() ? metric.unit.trim().slice(0, 32) : undefined;
      for (const entry of metric.arms) {
        if (entry.arm === statistics.control) continue;
        const armId = identifier(entry.arm);
        const welch = computeContinuousMetricStatistics(entry.summary, metric.control, {
          alpha: options?.continuousAlpha,
          familySize,
        });
        continuous.push(
          Object.freeze({
            metric: id,
            ...(label ? { label } : {}),
            ...(unit ? { unit } : {}),
            arm: armId,
            controlMean: metric.control.mean,
            controlN: metric.control.n,
            mean: entry.summary.mean,
            n: entry.summary.n,
            difference: welch.difference,
            relativeLift: welch.relativeLift,
            standardError: welch.standardError,
            statistic: Number.isFinite(welch.statistic) ? welch.statistic : 0,
            degreesOfFreedom: welch.degreesOfFreedom,
            pValue: welch.pValue,
            interval: welch.interval,
            significance: welch.significance,
          }),
        );
      }
    }
  }

  return Object.freeze({
    sequential: Object.freeze(sequential),
    continuous: Object.freeze(continuous),
  });
}
