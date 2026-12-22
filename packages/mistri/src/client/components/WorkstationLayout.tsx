/**
 * Opt-in 3-pane Workstation host (`workstation: { ... }` on `listView()`).
 *
 * Composes the shared `PaneLayout` multi-pane engine with a 2026 executive center
 * canvas: monogram hero header with tinted status pill, large tabular metric +
 * delta badge, smooth Catmull-Rom cubic Bezier line chart with value-axis ticks
 * and timeframe pills, clean sentence-case 2-column vertical details, and AI
 * synthesis cards. Lazy-loaded from `SplitRecordRoom.tsx` so ordinary Apps pay
 * zero first-paint bytes.
 */
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AppWorkstationContextTab, AppWorkstationOptions } from '@mistriwork/engine/shared/listPresentations.js';
import { AiBadge } from '@mistriwork/ui/AiBadge.js';
import { Button } from '@mistriwork/ui/Button.js';
/* What dresses this chart and the watchlist's sparkline. Without it the axis is black on a dark page. */
import './sdk/sheetCharts.js';
import { formatDate, formatPercent } from '@mistriwork/kit/client/locale.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { LineChart } from '@mistriwork/ui/charts.js';
import { Icon } from '@mistriwork/ui/Icon.js';
import { assistantDoorOpen, openAssistantDoor, subscribeAssistantDoor } from './assistantDoor.js';
import { PaneLayout, type PaneRecordTab } from './PaneLayout.js';
import { Said, changeText, columnWord, isBlank, isFigure, tableOf, valueText } from './workspaceValue.js';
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

/** One reading of a trend: its figure, and the day it was taken where the series says one. */
interface TrendPoint {
  value: number;
  at?: string;
}

const figureOf = (raw: unknown): number =>
  raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim()) ? Number.NaN : Number(raw);

/**
 * A stored series: comma-separated figures, a JSON array of them, or a JSON array of `{ date, value }`. A series is
 * dated only when every reading is: half a calendar cannot be ranged over.
 */
export function parseTrend(raw: unknown): TrendPoint[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text.startsWith('[')) {
      try {
        list = JSON.parse(text);
      } catch {
        return [];
      }
    } else list = text.split(',');
  }
  if (!Array.isArray(list)) return [];
  const points = list
    .map((entry: unknown): TrendPoint => {
      if (entry === null || typeof entry !== 'object') return { value: figureOf(entry) };
      const { date, value } = entry as { date?: unknown; value?: unknown };
      return { value: figureOf(value), ...(typeof date === 'string' && Number.isFinite(Date.parse(date)) ? { at: date } : {}) };
    })
    .filter((point) => Number.isFinite(point.value));
  if (!points.every((point) => point.at !== undefined)) return points.map(({ value }) => ({ value }));
  return points.sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!));
}

/** A stored series' figures alone, for a watchlist row's sparkline. */
export const parseSparklineSeries = (raw: unknown): number[] => parseTrend(raw).map((point) => point.value);

/** Format a numeric delta for watchlist pills (`positive`, `negative`, or `neutral`). */
export function classifyWorkstationDelta(raw: unknown): 'positive' | 'negative' | 'neutral' {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.replace(/[%,$+\s]/g, '')) : Number.NaN;
  if (!Number.isFinite(n) || n === 0) return 'neutral';
  return n > 0 ? 'positive' : 'negative';
}

/* Beside an AI mark, "AI thesis" says it twice. */
const besideAiMark = (word: string): string => {
  const rest = word.replace(/^ai\s+/i, '');
  return rest.charAt(0).toUpperCase() + rest.slice(1);
};

function monogramOf(title: string, fallback?: string): string {
  const source = (fallback && fallback.trim()) || title.trim();
  if (!source) return 'M';
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
}

const DAY = 86_400_000;
const RANGES = [
  { key: 'week', days: 7 },
  { key: 'month', days: 30 },
  { key: 'quarter', days: 91 },
  { key: 'year', days: 365 },
] as const;
type RangeKey = (typeof RANGES)[number]['key'];

/** The readings of the last `days` days, counted back from the last reading. */
function within(points: readonly TrendPoint[], days: number): readonly TrendPoint[] {
  const from = Date.parse(points[points.length - 1]!.at!) - days * DAY;
  return points.filter((point) => Date.parse(point.at!) >= from);
}

/** The spans a series can be narrowed to: dated, and each one shorter than the whole and holding a line. */
export function rangesOf(points: readonly TrendPoint[]): readonly RangeKey[] {
  if (points.length < 2 || points[0]!.at === undefined) return [];
  return RANGES.filter(({ days }) => {
    const { length } = within(points, days);
    return length >= 2 && length < points.length;
  }).map(({ key }) => key);
}

function TrendChart({
  points,
  table,
  title,
  metric,
  record,
}: {
  points: readonly TrendPoint[];
  table: TableMeta | undefined;
  title: string;
  metric: string | undefined;
  record: Record<string, unknown> | undefined;
}) {
  const [picked, setPicked] = useState<RangeKey | null>(null);
  const [selectedValue, setSelectedValue] = useState<number | null>(null);
  const ranges = useMemo(() => rangesOf(points), [points]);
  const range = picked && ranges.includes(picked) ? picked : null;
  const shown = useMemo(() => (range ? within(points, RANGES.find(({ key }) => key === range)!.days) : points), [range, points]);
  const dated = points[0]?.at !== undefined;
  /* The column over the readings in the chart's table for a screen reader, so a word and not a key. */
  const along = say(dated ? 'date' : 'reading');
  const chartData = useMemo(
    () => shown.map((point, index) => ({ [along]: point.at ?? String(index + 1), value: point.value })),
    [shown, along],
  );
  if (points.length < 2) return null;

  const first = shown[0]!.value;
  const last = shown[shown.length - 1]!.value;
  const netPct = first !== 0 ? ((last - first) / Math.abs(first)) * 100 : null;
  const tone = last > first ? 'positive' : last < first ? 'negative' : 'neutral';
  const strokeColor = tone === 'positive' ? 'var(--status-good)' : tone === 'negative' ? 'var(--status-critical)' : 'var(--accent)';

  return (
    <section className="ws-chart-card" data-tone={tone} data-dated={dated ? '' : undefined}>
      <div className="ws-chart-head">
        <div className="ws-chart-title-group">
          <span className="ws-section-kicker">{title}</span>
          {netPct !== null && (
            <span className="ws-delta-pill" data-tone={tone}>
              {tone === 'positive' ? '↗ +' : tone === 'negative' ? '↘ ' : ''}
              {formatPercent(Number(netPct.toFixed(1)))}
            </span>
          )}
          {selectedValue !== null && (
            <span className="ws-chart-scrub-pill" aria-live="polite">
              {valueText(table, metric, selectedValue, record)}
            </span>
          )}
        </div>
        {ranges.length > 0 && (
          <div className="ws-chart-ranges" role="group" aria-label={say('rangeGroup')}>
            {[...ranges, null].map((key) => (
              <Button
                key={key ?? 'all'}
                size="sm"
                variant="ghost"
                aria-pressed={range === key}
                className="ws-range-btn"
                onClick={() => {
                  setPicked(key);
                  setSelectedValue(null);
                }}
              >
                {key === 'week'
                  ? say('rangeWeek')
                  : key === 'month'
                    ? say('rangeMonth')
                    : key === 'quarter'
                      ? say('rangeQuarter')
                      : key === 'year'
                        ? say('rangeYear')
                        : say('rangeAll')}
              </Button>
            ))}
          </div>
        )}
      </div>
      {/* A line on its own range: a price's movement is the news, and over an axis from zero it was flat. */}
      <LineChart
        className="ws-chart-svg"
        data={chartData}
        xKey={along}
        series={[{ key: 'value', label: title, color: strokeColor }]}
        height={156}
        curve="smooth"
        valueAxis="fit"
        showGrid
        showLegend={false}
        ariaLabel={title}
        formatValue={(v) => valueText(table, metric, v, record, true)}
        formatX={(at) => (dated ? formatDate(String(at)) : String(at))}
        onPointClick={(datum) => {
          const val = Number(datum.value);
          if (Number.isFinite(val)) setSelectedValue(val);
        }}
      />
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
  const table = tableOf(recordRef?.table);
  const series = workstation.sparkline ? record?.[workstation.sparkline] : undefined;
  const trend = useMemo(() => parseTrend(series), [series]);
  const aiSynthesisItems = (workstation.aiFields ?? [])
    .map((field) => ({ field, label: besideAiMark(columnWord(table, field)), text: record?.[field] }))
    .filter((item) => typeof item.text === 'string' && item.text.trim().length > 0);

  /* The record's other figures, up to four: its words are among its details below, and said twice were noise. */
  const heroSkip = new Set([workstation.metric, workstation.delta, workstation.sparkline, ...(workstation.aiFields ?? [])]);
  const figures = (detailFields ?? []).filter((col) => !heroSkip.has(col) && isFigure(table, col) && !isBlank(record?.[col])).slice(0, 4);

  // Only show the thin header ribbon when no record row has loaded yet (keeps inline [AI] badges inside the canvas once loaded).
  const aiRibbon =
    !hasRecordHero && workstation.aiFields && workstation.aiFields.length > 0 ? (
      <div className="ws-ai-strip" data-ai-fields={workstation.aiFields.join(',')}>
        {workstation.aiFields.map((field) => (
          <span key={field} className="ws-ai-chip">
            <AiBadge size="xs" pill={false} label={say('aiGenerated')} />
            <span>{besideAiMark(columnWord(table, field))}</span>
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
              {badgeCol && !isBlank(badgeVal) && <Said table={table} name={badgeCol} value={badgeVal} row={record} />}
            </div>
            {subtitleParts.length > 0 && <p className="ws-hero-sub">{subtitleParts.join(' · ')}</p>}
          </div>
        </div>
        <div className="ws-hero-metrics">
          {workstation.metric && !isBlank(metricVal) && (
            <div className="ws-hero-price-row">
              <span className="ws-hero-metric">{valueText(table, workstation.metric, metricVal, record)}</span>
              {workstation.delta && !isBlank(deltaVal) && (
                <span className="ws-delta-pill" data-tone={deltaTone}>
                  {deltaTone === 'positive' ? '↗ ' : deltaTone === 'negative' ? '↘ ' : ''}
                  {changeText(table, workstation.delta, deltaVal, record)}
                </span>
              )}
            </div>
          )}
          {askAiButton && <div className="ws-hero-actions">{askAiButton}</div>}
        </div>
      </header>

      {workstation.sparkline && (
        <TrendChart
          points={trend}
          table={table}
          title={columnWord(table, workstation.sparkline)}
          metric={workstation.metric}
          record={record}
        />
      )}

      {figures.length > 0 && (
        <section className="ws-kpi-strip" aria-label={say('figures')}>
          {figures.map((col) => (
            <div key={col} className="ws-kpi-card">
              <span className="ws-kpi-label">{columnWord(table, col)}</span>
              <span className="ws-kpi-value">
                <Said table={table} name={col} value={record?.[col]} row={record} />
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
      storageKey="workstation"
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
              <p className="ws-context-note">{say(assistantAvailable ? 'openAssistantHint' : 'noAssistant')}</p>
              {assistantAvailable && recordRef && (
                <Button size="sm" variant="secondary" className="ws-ask-ai" onClick={handleAskAi}>
                  <Icon name="sparkle" size={13} />
                  <span>{say('askAi')}</span>
                </Button>
              )}
            </div>
          );
        }
        return <p className="ws-context-note">{say('nothingHere')}</p>;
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
