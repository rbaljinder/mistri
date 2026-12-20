/**
 * `<BudgetMeter>`: compact, accessible token & USD cost budget meter for
 * `@mistriwork/agent-ui`, built on `@mistriwork/ui`'s `<Meter>` primitive.
 */
import { Badge, type BadgeTone as Tone } from '@mistriwork/ui/HeroBlocks.js';
import { Meter } from '@mistriwork/ui/primitives/meter.js';

export interface BudgetUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly costUsd?: number;
}

export interface BudgetLimits {
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  /** Utilization fraction (0..1) at which the meter switches to warning tone (default `0.75`). */
  readonly warningThreshold?: number;
  /** Utilization fraction (0..1) at which the meter switches to critical tone (default `0.95`). */
  readonly criticalThreshold?: number;
}

export interface BudgetMeterLabels {
  readonly ariaLabel?: string;
  readonly tokensLabel?: string;
  readonly cachedLabel?: string;
  readonly costLabel?: string;
  readonly budgetExceeded?: string;
}

export interface BudgetMeterProps {
  readonly usage: BudgetUsage;
  readonly budget?: BudgetLimits;
  readonly labels?: BudgetMeterLabels;
  readonly compact?: boolean;
  readonly className?: string;
}

function formatTokenCount(count: number): string {
  const safe = Math.max(0, Math.round(count));
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1)}M`;
  if (safe >= 10_000) return `${(safe / 1_000).toFixed(1)}k`;
  return safe.toLocaleString('en-US');
}

function formatUsd(amount: number): string {
  const safe = Math.max(0, amount);
  if (safe > 0 && safe < 0.01) return `$${safe.toFixed(4)}`;
  return `$${safe.toFixed(2)}`;
}

export function BudgetMeter({ usage, budget, labels, compact = false, className }: BudgetMeterProps) {
  const input = Math.max(0, usage.inputTokens);
  const output = Math.max(0, usage.outputTokens);
  const cached = Math.max(0, usage.cachedInputTokens ?? 0);
  const totalTokens = Math.max(input, cached) + output;
  const costUsd = usage.costUsd !== undefined && Number.isFinite(usage.costUsd) ? Math.max(0, usage.costUsd) : undefined;

  const tokenRatio = budget?.maxTokens && budget.maxTokens > 0 ? totalTokens / budget.maxTokens : 0;
  const costRatio = budget?.maxCostUsd && budget.maxCostUsd > 0 && costUsd !== undefined ? costUsd / budget.maxCostUsd : 0;
  const hasLimit = Boolean((budget?.maxTokens && budget.maxTokens > 0) || (budget?.maxCostUsd && budget.maxCostUsd > 0));
  const rawRatio = hasLimit ? Math.max(tokenRatio, costRatio) : 0;
  const percent = hasLimit ? Math.min(100, Math.max(0, Math.round(rawRatio * 100))) : 0;

  const warnAt = budget?.warningThreshold ?? 0.75;
  const critAt = budget?.criticalThreshold ?? 0.95;
  const exceeded = hasLimit && rawRatio >= 1;
  const tone: Tone = !hasLimit ? 'info' : rawRatio >= critAt ? 'critical' : rawRatio >= warnAt ? 'warning' : 'good';

  const tokensWord = labels?.tokensLabel ?? 'tokens';
  const cachedWord = labels?.cachedLabel ?? 'cached';
  const tokenSummary =
    budget?.maxTokens && budget.maxTokens > 0
      ? `${formatTokenCount(totalTokens)} / ${formatTokenCount(budget.maxTokens)} ${tokensWord}`
      : `${formatTokenCount(totalTokens)} ${tokensWord}`;
  const costSummary =
    costUsd !== undefined
      ? budget?.maxCostUsd && budget.maxCostUsd > 0
        ? `${formatUsd(costUsd)} / ${formatUsd(budget.maxCostUsd)}`
        : formatUsd(costUsd)
      : undefined;

  const valueTextParts = [tokenSummary];
  if (cached > 0) valueTextParts.push(`${formatTokenCount(cached)} ${cachedWord}`);
  if (costSummary) valueTextParts.push(labels?.costLabel ? `${labels.costLabel} ${costSummary}` : costSummary);
  if (hasLimit) valueTextParts.push(`${Math.round(rawRatio * 100)}%`);
  const valueText = valueTextParts.join(' · ');

  return (
    <div
      className={className ? `aui-budget-meter ${className}` : 'aui-budget-meter'}
      data-compact={compact ? 'true' : undefined}
      data-tone={tone}
      data-exceeded={exceeded ? 'true' : undefined}
    >
      <div className="aui-budget-meter-stats">
        <span className="aui-budget-meter-tokens">{tokenSummary}</span>
        {cached > 0 ? <Badge tone="info">{`${formatTokenCount(cached)} ${cachedWord}`}</Badge> : null}
        {costSummary ? (
          <span className="aui-budget-meter-cost">{labels?.costLabel ? `${labels.costLabel} ${costSummary}` : costSummary}</span>
        ) : null}
        {exceeded ? <Badge tone="critical">{labels?.budgetExceeded ?? 'Budget limit'}</Badge> : null}
      </div>
      <Meter
        value={hasLimit ? percent : totalTokens > 0 ? 100 : 0}
        min={0}
        max={100}
        tone={tone}
        size="sm"
        ariaLabel={labels?.ariaLabel ?? 'Token and cost budget'}
        valueLabel={valueText}
      />
    </div>
  );
}
