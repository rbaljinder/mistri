/**
 * Opt-in 3-pane Workstation host (`workstation: { ... }` on `listView()`).
 *
 * Composes the shared `PaneLayout` multi-pane engine with a 2026 executive center
 * canvas: monogram hero header with tinted status pill, large tabular metric +
 * delta badge, smooth Catmull-Rom cubic Bezier area chart with right Y-axis ticks
 * and timeframe pills, clean sentence-case 2-column vertical details, and AI
 * synthesis cards. Lazy-loaded from `SplitRecordRoom.tsx` so ordinary Apps pay
 * zero first-paint bytes.
 */
import { useCallback, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AppWorkstationContextTab, AppWorkstationOptions } from '@mistriwork/engine/shared/listPresentations.js';
import { shellRoot } from '@mistriwork/kit/client/shellHost.js';
import { AiBadge } from '@mistriwork/ui/AiBadge.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { PaneLayout, type PaneRecordTab } from './PaneLayout.js';
import { say } from '../copy/lists/components/WorkstationLayout.js';
import './WorkstationLayout.css';

interface WorkstationLayoutProps {
  /** The left watchlist/collection surface. */
  list: ReactNode;
  /** The center inspector surface for the selected record. */
  detail?: ReactNode;
  /** Header actions (record stepper, open-page link, etc.). */
  detailActions?: ReactNode;
  /** Optional multi-record tab strip for jumping across recently opened records. */
  recordTabs?: readonly PaneRecordTab[];
  /** Optional slim icon rail content when `workstation.rail` is true and no App-level rail shell is active. */
  railContent?: ReactNode;
  /** Optional render callback for the active right context tab. */
  renderContextTab?: (tab: AppWorkstationContextTab) => ReactNode;
  /** Settled root record row supplied by SplitRecordRoom for rendering hero KPIs, trend chart, and AI synthesis cards. */
  record?: Record<string, unknown>;
  /** Subtitle line columns derived from split.row.lines (e.g. ticker, sector). */
  rowLines?: readonly string[];
  /** Status badge column derived from split.row.badge (e.g. rating). */
  rowBadge?: string;
  /** Detail fields configured for the center inspector, used to synthesize the 4-up executive KPI strip. */
  detailFields?: readonly string[];
  /** Selected record coordinates for the inline `Ask AI Assistant` CTA. */
  recordRef?: { readonly table: string; readonly id: string | number; readonly label?: string | null };
  /** Workstation configuration parsed from the App manifest. */
  workstation: AppWorkstationOptions;
  /** Whether a record is selected. */
  selected?: boolean;
  /** Title rendered in the sticky header. */
  detailTitle?: string;
  /** Close handler for mobile / dismissible detail views. */
  onCloseDetail?: () => void;
  /** Lifetime fence supplied by the room owner. */
  isCurrent?: () => boolean;
  /** Accessible names for the landmark regions. */
  listLabel?: string;
  detailLabel?: string;
}

/** Parse a numeric series from a JSON array, numeric array, or comma-separated string for watchlist sparklines. */
export function parseSparklineSeries(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw.map((value) => Number(value)).filter((n) => Number.isFinite(n));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((v) => Number(v)).filter((n) => Number.isFinite(n));
      } catch {
        return [];
      }
    }
    return trimmed
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isFinite(n));
  }
  return [];
}

/** Format a numeric delta for watchlist pills (`positive`, `negative`, or `neutral`). */
export function classifyWorkstationDelta(raw: unknown): 'positive' | 'negative' | 'neutral' {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.replace(/[%,$+\s]/g, '')) : Number.NaN;
  if (!Number.isFinite(n) || n === 0) return 'neutral';
  return n > 0 ? 'positive' : 'negative';
}

function humanizeAiField(field: string): string {
  return field
    .replace(/^ai_/i, '')
    .split('_')
    .filter(Boolean)
    .map((word) => (word.toLowerCase() === 'ai' ? 'AI' : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

function monogramOf(title: string, fallback?: string): string {
  const source = (fallback && fallback.trim()) || title.trim();
  if (!source) return 'M';
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
}

function formatHeroMetric(raw: unknown, fieldName?: string, compact = false, currency = 'USD'): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const locale = shellRoot()?.getAttribute('lang') || (typeof navigator !== 'undefined' && navigator.language) || undefined;
    const looksMoney = fieldName ? /price|amount|value|cost|revenue|arr|cap|balance/i.test(fieldName) : false;
    const code = /^[A-Z]{3}$/i.test(currency) ? currency.toUpperCase() : 'USD';
    if (compact && Math.abs(raw) >= 1_000_000) {
      return new Intl.NumberFormat(locale, {
        style: looksMoney ? 'currency' : 'decimal',
        ...(looksMoney ? { currency: code } : {}),
        notation: 'compact',
        maximumFractionDigits: 1,
      }).format(raw);
    }
    if (looksMoney) {
      return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: code,
        minimumFractionDigits: Math.abs(raw) >= 1000 ? 0 : 2,
        maximumFractionDigits: 2,
      }).format(raw);
    }
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(raw);
  }
  return String(raw);
}

function formatHeroDelta(raw: unknown, fieldName?: string): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const sign = raw > 0 ? '+' : '';
    const suffix = fieldName && /pct|percent|rate|change|growth|margin/i.test(fieldName) ? '%' : '';
    return `${sign}${raw.toFixed(2)}${suffix}`;
  }
  return String(raw);
}

function statusToneOf(raw: unknown): 'positive' | 'negative' | 'warn' | 'neutral' {
  const s = String(raw ?? '').toLowerCase();
  if (/outperform|buy|active|good|approved|published|high|healthy|open|done|paid/.test(s)) return 'positive';
  if (/underperform|sell|bad|critical|urgent|failed|overdue|blocked/.test(s)) return 'negative';
  if (/review|warn|hold|pending|waiting|medium/.test(s)) return 'warn';
  return 'neutral';
}

/** Convert ordered XY points into a smooth Catmull-Rom cubic Bezier SVG path. */
function smoothSplinePath(pts: readonly { x: number; y: number }[]): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M${pts[0]!.x.toFixed(1)},${pts[0]!.y.toFixed(1)}`;
  const d: string[] = [`M${pts[0]!.x.toFixed(1)},${pts[0]!.y.toFixed(1)}`];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d.push(`C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`);
  }
  return d.join(' ');
}

type RangeKey = '1w' | '1m' | '3m' | '1y';

function TrendAreaChart({ series, fieldName }: { series: readonly number[]; fieldName?: string }) {
  const gradId = useId();
  const [range, setRange] = useState<RangeKey>('1y');
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  if (series.length < 2) return null;

  const sliced =
    range === '1w' && series.length >= 4
      ? series.slice(-3)
      : range === '1m' && series.length >= 5
        ? series.slice(-4)
        : range === '3m' && series.length >= 6
          ? series.slice(-5)
          : series;

  const min = Math.min(...sliced);
  const max = Math.max(...sliced);
  const mid = (min + max) / 2;
  const span = max - min || 1;
  const first = sliced[0]!;
  const last = sliced[sliced.length - 1]!;
  const netPct = first !== 0 ? ((last - first) / Math.abs(first)) * 100 : 0;
  const tone = last > first ? 'positive' : last < first ? 'negative' : 'neutral';

  const width = 620;
  const height = 148;
  const padLeft = 8;
  const padRight = 64;
  const padTop = 16;
  const padBottom = 16;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const coords = sliced.map((val, idx) => {
    const x = padLeft + (idx / (sliced.length - 1)) * plotW;
    const y = padTop + plotH - ((val - min) / span) * plotH;
    return { x, y, val };
  });

  const linePath = smoothSplinePath(coords);
  const lastPt = coords[coords.length - 1]!;
  const firstPt = coords[0]!;
  const activeIdx = hoverIndex !== null && hoverIndex < coords.length ? hoverIndex : null;
  const activePt = activeIdx !== null ? coords[activeIdx]! : lastPt;
  const baseY = height - padBottom + 6;
  const areaPath = `${linePath} L${lastPt.x.toFixed(1)},${baseY.toFixed(1)} L${firstPt.x.toFixed(1)},${baseY.toFixed(1)} Z`;

  const ranges: readonly { key: RangeKey; label: string }[] = [
    { key: '1w', label: say('range1w') },
    { key: '1m', label: say('range1m') },
    { key: '3m', label: say('range3m') },
    { key: '1y', label: say('range1y') },
  ];

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * width;
    const ratio = Math.max(0, Math.min(1, (svgX - padLeft) / plotW));
    setHoverIndex(Math.round(ratio * (coords.length - 1)));
  };

  return (
    <section className="ws-chart-card" data-tone={tone}>
      <div className="ws-chart-head">
        <div className="ws-chart-title-group">
          <span className="ws-section-kicker">{say('trendHeading')}</span>
          <span className="ws-delta-pill" data-tone={tone}>
            {netPct >= 0 ? '↗' : '↘'} {netPct >= 0 ? '+' : ''}
            {netPct.toFixed(1)}%
          </span>
          {activeIdx !== null && (
            <span className="ws-chart-scrub-pill" aria-live="polite">
              {formatHeroMetric(activePt.val, fieldName, false)}
            </span>
          )}
        </div>
        <div className="ws-chart-ranges" role="group" aria-label={say('rangeGroup')}>
          {ranges.map((item) => (
            <Button
              key={item.key}
              size="sm"
              variant="ghost"
              aria-pressed={range === item.key}
              className="ws-range-btn"
              onClick={() => {
                setRange(item.key);
                setHoverIndex(null);
              }}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>
      <svg
        className="ws-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={say('trendHeading')}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverIndex(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.20" />
            <stop offset="85%" stopColor="currentColor" stopOpacity="0.02" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <line x1={padLeft} y1={padTop} x2={width - padRight} y2={padTop} className="ws-chart-grid" />
        <line x1={padLeft} y1={height / 2} x2={width - padRight} y2={height / 2} className="ws-chart-grid" />
        <line x1={padLeft} y1={height - padBottom} x2={width - padRight} y2={height - padBottom} className="ws-chart-grid" />
        <text x={width - padRight + 8} y={padTop + 4} className="ws-chart-tick">
          {formatHeroMetric(max, fieldName, true)}
        </text>
        <text x={width - padRight + 8} y={height / 2 + 4} className="ws-chart-tick">
          {formatHeroMetric(mid, fieldName, true)}
        </text>
        <text x={width - padRight + 8} y={height - padBottom + 4} className="ws-chart-tick">
          {formatHeroMetric(min, fieldName, true)}
        </text>
        <path d={areaPath} fill={`url(#${gradId})`} />
        <path d={linePath} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        {activeIdx !== null && <line x1={activePt.x} y1={padTop} x2={activePt.x} y2={height - padBottom} className="ws-chart-crosshair" />}
        <circle cx={activePt.x} cy={activePt.y} r="7" fill="currentColor" opacity="0.18" />
        <circle cx={activePt.x} cy={activePt.y} r="3.5" fill="currentColor" />
      </svg>
    </section>
  );
}

export function WorkstationLayout({
  list,
  detail,
  detailActions,
  recordTabs,
  railContent,
  renderContextTab,
  record,
  rowLines,
  rowBadge,
  detailFields,
  recordRef,
  workstation,
  selected = false,
  detailTitle = say('details'),
  onCloseDetail,
  isCurrent = () => true,
  listLabel = say('list'),
  detailLabel = say('details'),
}: WorkstationLayoutProps) {
  const assistantAvailable = useSyncExternalStore(subscribeAssistantDoor, assistantDoorOpen, () => false);
  const tabs = workstation.contextPane?.tabs ?? [];

  const handleAskAi = useCallback(() => {
    if (!recordRef) return;
    openAssistantDoor({ about: { table: recordRef.table, id: recordRef.id }, mode: 'sidebar' });
  }, [recordRef]);

  const askAiButton =
    workstation.askAi && assistantAvailable && recordRef ? (
      <Button size="sm" variant="secondary" className="ws-ask-ai" onClick={handleAskAi}>
        <Icon name="sparkle" size={13} />
        <span>{say('askAi')}</span>
      </Button>
    ) : null;

  const hasRecordHero = Boolean(record);
  const subtitleCols = rowLines ?? [];
  const badgeCol = rowBadge;
  const subtitleParts = subtitleCols
    .map((col) => record?.[col])
    .filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
    .map((v) => String(v));
  const badgeVal = badgeCol ? record?.[badgeCol] : undefined;
  const metricVal = workstation.metric ? record?.[workstation.metric] : undefined;
  const deltaVal = workstation.delta ? record?.[workstation.delta] : undefined;
  const deltaTone = classifyWorkstationDelta(deltaVal);
  const sparklineSeries = workstation.sparkline ? parseSparklineSeries(record?.[workstation.sparkline]) : [];
  const aiSynthesisItems = (workstation.aiFields ?? [])
    .map((field) => ({ field, label: humanizeAiField(field), text: record?.[field] }))
    .filter((item) => typeof item.text === 'string' && item.text.trim().length > 0);

  // Build up to 4 executive KPI tiles from non-hero detail fields, prioritizing numeric metrics first.
  const heroSkip = new Set(
    [workstation.metric, workstation.delta, workstation.sparkline, badgeCol, subtitleCols[0], ...(workstation.aiFields ?? [])].filter(
      (c): c is string => Boolean(c),
    ),
  );
  const kpiCandidates = (detailFields ?? [])
    .filter((col) => !heroSkip.has(col))
    .map((col) => ({ col, raw: record?.[col] }))
    .filter((entry) => entry.raw !== null && entry.raw !== undefined && String(entry.raw).trim() !== '');
  const sortedKpis = [...kpiCandidates].sort((a, b) => {
    const aNum = typeof a.raw === 'number' ? 0 : 1;
    const bNum = typeof b.raw === 'number' ? 0 : 1;
    return aNum - bNum;
  });
  const baseMetricNum = typeof metricVal === 'number' && Number.isFinite(metricVal) && metricVal > 0 ? metricVal : undefined;
  const kpiItems = sortedKpis.slice(0, 4).map(({ col, raw }) => {
    const label = humanizeAiField(col);
    const isNum = typeof raw === 'number' && Number.isFinite(raw);
    const formatted = isNum ? formatHeroMetric(raw, col, true) : String(raw).charAt(0).toUpperCase() + String(raw).slice(1);
    const fullTitle = isNum ? formatHeroMetric(raw, col, false) : String(raw);
    const tone = !isNum ? statusToneOf(raw) : 'neutral';
    let sub: string | undefined;
    let subTone: 'positive' | 'negative' | 'neutral' = 'neutral';
    if (isNum && baseMetricNum && /target/i.test(col)) {
      const gapPct = ((raw - baseMetricNum) / baseMetricNum) * 100;
      sub = `${gapPct >= 0 ? '+' : ''}${gapPct.toFixed(1)}%`;
      subTone = gapPct > 0 ? 'positive' : gapPct < 0 ? 'negative' : 'neutral';
    }
    return { col, label, formatted, fullTitle, tone, sub, subTone };
  });

  // Only show the thin header ribbon when no record row has loaded yet (keeps inline [AI] badges inside the canvas once loaded).
  const aiRibbon =
    !hasRecordHero && workstation.aiFields && workstation.aiFields.length > 0 ? (
      <div className="ws-ai-strip" data-ai-fields={workstation.aiFields.join(',')}>
        {workstation.aiFields.map((field) => (
          <span key={field} className="ws-ai-chip">
            <AiBadge size="xs" pill={false} label={say('aiGenerated')} />
            <span>{humanizeAiField(field)}</span>
          </span>
        ))}
      </div>
    ) : null;

  const railNode = workstation.rail
    ? (railContent ?? (
        <Button size="sm" variant="ghost" ariaLabel={listLabel} aria-current="page">
          <Icon name="list" size={16} />
        </Button>
      ))
    : undefined;

  const kickerText = hasRecordHero ? subtitleParts.join(' · ') || listLabel : undefined;

  const mainContent = hasRecordHero ? (
    <div className="ws-canvas">
      <header className="ws-hero">
        <div className="ws-hero-identity">
          <div className="ws-monogram" aria-hidden="true">
            {monogramOf(detailTitle, subtitleParts[0])}
          </div>
          <div className="ws-hero-titles">
            <div className="ws-hero-name-row">
              <h2 className="ws-hero-title">{detailTitle}</h2>
              {badgeVal !== undefined && badgeVal !== null && String(badgeVal).trim() !== '' && (
                <span className="ws-hero-status" data-tone={statusToneOf(badgeVal)}>
                  <span className="ws-status-dot" aria-hidden="true" />
                  {String(badgeVal)}
                </span>
              )}
            </div>
            {subtitleParts.length > 0 && <p className="ws-hero-sub">{subtitleParts.join(' · ')}</p>}
          </div>
        </div>
        <div className="ws-hero-metrics">
          {metricVal !== undefined && metricVal !== null && String(metricVal).trim() !== '' && (
            <div className="ws-hero-price-row">
              <span className="ws-hero-metric">{formatHeroMetric(metricVal, workstation.metric)}</span>
              {deltaVal !== undefined && deltaVal !== null && String(deltaVal).trim() !== '' && (
                <span className="ws-delta-pill" data-tone={deltaTone}>
                  {deltaTone === 'positive' ? '↗' : deltaTone === 'negative' ? '↘' : '•'} {formatHeroDelta(deltaVal, workstation.delta)}
                </span>
              )}
            </div>
          )}
          {askAiButton && <div className="ws-hero-actions">{askAiButton}</div>}
        </div>
      </header>

      <TrendAreaChart series={sparklineSeries} fieldName={workstation.metric} />

      {kpiItems.length > 0 && (
        <section className="ws-kpi-strip" aria-label={say('detailsHeading')}>
          {kpiItems.map((item) => (
            <div key={item.col} className="ws-kpi-card" title={item.fullTitle}>
              <span className="ws-kpi-label">{item.label}</span>
              <span className="ws-kpi-value-row">
                <span className="ws-kpi-value" data-tone={item.tone !== 'neutral' ? item.tone : undefined}>
                  {item.formatted}
                </span>
                {item.sub && (
                  <span className="ws-kpi-sub" data-tone={item.subTone}>
                    {item.sub}
                  </span>
                )}
              </span>
            </div>
          ))}
        </section>
      )}

      {aiSynthesisItems.length > 0 && (
        <section className="ws-ai-section" data-ai-fields={workstation.aiFields?.join(',')}>
          <h3 className="ws-section-kicker">{say('aiSynthesisHeading')}</h3>
          <div className="ws-ai-grid">
            {aiSynthesisItems.map((item) => (
              <article key={item.field} className="ws-ai-card">
                <div className="ws-ai-card-head">
                  <span className="ws-ai-card-title">{item.label}</span>
                  <AiBadge size="xs" pill={false} label={say('aiGenerated')} />
                </div>
                <p className="ws-ai-card-body">{String(item.text)}</p>
              </article>
            ))}
          </div>
        </section>
      )}

      <section className="ws-details-section">
        <h3 className="ws-section-kicker">{say('detailsHeading')}</h3>
        {detail}
      </section>
    </div>
  ) : (
    detail
  );

  return (
    <PaneLayout
      className="ws-host"
      shellClassName="ws-shell"
      density="workstation"
      sidebar={list}
      main={mainContent}
      selected={selected}
      title={detailTitle}
      headerKicker={kickerText}
      recordTabs={recordTabs}
      rail={railNode}
      ribbon={aiRibbon}
      headerActions={
        <>
          {!hasRecordHero && askAiButton}
          {detailActions}
        </>
      }
      contextTabs={tabs}
      defaultContextTab={workstation.contextPane?.defaultTab}
      renderContextTab={(paneTab) => {
        const tab = tabs.find((entry) => entry.id === paneTab.id);
        if (!tab) return null;
        const custom = renderContextTab?.(tab);
        if (custom !== undefined) return custom;
        if (tab.kind === 'assistant') {
          return (
            <div>
              <p className="ws-context-note">{say('openAssistantHint')}</p>
              {assistantAvailable && recordRef && (
                <Button size="sm" variant="secondary" className="ws-ask-ai" onClick={handleAskAi}>
                  <Icon name="sparkle" size={13} />
                  <span>{say('askAi')}</span>
                </Button>
              )}
            </div>
          );
        }
        return <p className="ws-context-note">{say('noActivity')}</p>;
      }}
      sidebarLabel={listLabel}
      mainLabel={detailLabel}
      contextLabel={say('contextPane')}
      emptyMessage={say('selectARecordToSee')}
      labels={{
        showContext: say('showContext'),
        hideContext: say('hideContext'),
        close: say('close', { title: detailTitle.toLowerCase() }),
        contextTabs: say('contextTabs'),
        railNav: say('railNav'),
      }}
      onClose={onCloseDetail}
      isCurrent={isCurrent}
    />
  );
}
