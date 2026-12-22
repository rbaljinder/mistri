/** Responsive SVG scatter/bubble chart and composed bar+line chart using existing Mistri chart tokens. */
import { type Ref, useCallback, useMemo, useState } from 'react';
import { cx } from '../internal/cx.js';
import { formatChartNumber, readChartValue } from './chartFormat.js';
import { linePath as pathThrough } from './chartPath.js';
import { bandsAlong, barSpan, extentOf, valueScale } from './chartScale.js';
import {
  ChartAccessibleTable,
  SeriesLegend,
  chartColorAt,
  pageValueGutter,
  pickAxisLabels,
  useContainerWidth,
  type ChartSeries,
} from './chartShared.js';
import type { ChartReferenceLine } from './charts.js';

export interface ScatterPoint {
  readonly x: number;
  readonly y: number;
  readonly size?: number;
  readonly label?: string;
  readonly series?: string;
  readonly color?: string;
  readonly raw?: Record<string, unknown>;
}

export interface ScatterChartProps {
  readonly data: ReadonlyArray<ScatterPoint>;
  readonly height?: number;
  readonly showGrid?: boolean;
  readonly xLabel?: string;
  readonly yLabel?: string;
  readonly locale?: string;
  readonly ariaLabel?: string;
  readonly formatX?: (v: number) => string;
  readonly formatY?: (v: number) => string;
  readonly onPointClick?: (point: ScatterPoint, index: number) => void;
  readonly className?: string;
  readonly ref?: Ref<HTMLDivElement>;
}

/** Responsive SVG scatter & bubble chart with hover/focus readout, click drill-down, and accessible table. */
export function ScatterChart({
  data = [],
  height = 240,
  showGrid = true,
  xLabel = 'X',
  yLabel = 'Y',
  locale,
  ariaLabel = 'Scatter chart',
  formatX: explicitFormatX,
  formatY: explicitFormatY,
  onPointClick,
  className,
  ref: externalRef,
}: ScatterChartProps) {
  const formatX = useMemo(() => explicitFormatX ?? ((v: number) => formatChartNumber(v, locale)), [explicitFormatX, locale]);
  const formatY = useMemo(() => explicitFormatY ?? ((v: number) => formatChartNumber(v, locale)), [explicitFormatY, locale]);
  const { ref, width } = useContainerWidth(560);
  const setHostRef = useCallback(
    (node: HTMLDivElement | null) => {
      ref.current = node;
      if (typeof externalRef === 'function') externalRef(node);
      else if (externalRef) (externalRef as { current: HTMLDivElement | null }).current = node;
    },
    [externalRef, ref],
  );
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  const { xScale, yScale, sizeMin, sizeSpan, seriesColor } = useMemo(() => {
    const xs = data.map((p) => p.x).filter(Number.isFinite);
    const ys = data.map((p) => p.y).filter(Number.isFinite);
    const sizes = data.map((p) => p.size).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const sx = valueScale(extentOf(xs, 0, 10), { intervals: 4 });
    const sy = valueScale(extentOf(ys, 0, 10), { intervals: 4 });
    const sMin = sizes.length ? Math.min(...sizes) : 1;
    const sMax = sizes.length ? Math.max(...sizes) : 1;
    const names = [...new Set(data.map((p) => p.series ?? 'default'))];
    const colorMap = new Map(names.map((n, i) => [n, chartColorAt(i)]));
    return { xScale: sx, yScale: sy, sizeMin: sMin, sizeSpan: Math.max(1e-9, sMax - sMin), seriesColor: colorMap };
  }, [data]);

  const gutter = useMemo(() => pageValueGutter(yScale.levels, formatY, width, locale), [yScale.levels, formatY, width, locale]);
  const padLeft = gutter.pad;
  const padRight = 18;
  const padTop = 14;
  const padBottom = 28;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);

  const px = (v: number) => padLeft + ((v - xScale.min) / xScale.span) * plotW;
  const py = (v: number) => padTop + plotH - ((v - yScale.min) / yScale.span) * plotH;
  const activePoint = activeIdx !== null ? data[activeIdx] : undefined;

  return (
    <div ref={setHostRef} className={cx('nx-chart-host', className)}>
      <div className="nx-chart-stage">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} className="nx-chart-svg">
          {yScale.levels.map((tick) => {
            const y = py(tick);
            return (
              <g key={`y-${tick}`}>
                {showGrid && <line x1={padLeft} y1={y} x2={padLeft + plotW} y2={y} className="nx-chart-gridline" strokeDasharray="3 3" />}
                <text x={padLeft - 8} y={y + 3.5} textAnchor="end" className="nx-chart-axis-text">
                  {gutter.say(tick)}
                </text>
              </g>
            );
          })}
          {xScale.levels.map((tick) => {
            const x = px(tick);
            return (
              <text key={`x-${tick}`} x={x} y={height - 6} textAnchor="middle" className="nx-chart-axis-text">
                {formatX(tick)}
              </text>
            );
          })}
          {data.map((pt, idx) => {
            const cxPos = px(pt.x);
            const cyPos = py(pt.y);
            const radius = pt.size !== undefined ? 4 + ((pt.size - sizeMin) / sizeSpan) * 10 : 5;
            const color = pt.color ?? seriesColor.get(pt.series ?? 'default') ?? chartColorAt(0);
            const isActive = activeIdx === idx;
            return (
              <circle
                key={`${pt.label ?? idx}-${idx}`}
                cx={cxPos}
                cy={cyPos}
                r={isActive ? radius + 2 : radius}
                fill={color}
                fillOpacity={activeIdx === null || isActive ? 0.78 : 0.35}
                stroke="var(--surface)"
                strokeWidth={1.5}
                style={onPointClick ? { cursor: 'pointer' } : undefined}
                onMouseEnter={() => setActiveIdx(idx)}
                onMouseLeave={() => setActiveIdx(null)}
                onClick={() => onPointClick?.(pt, idx)}
              >
                <title>{`${pt.label ?? `#${idx + 1}`}: ${xLabel} ${formatX(pt.x)}, ${yLabel} ${formatY(pt.y)}`}</title>
              </circle>
            );
          })}
        </svg>
        {activePoint && (
          <div className="nx-chart-tooltip" style={{ left: Math.min(width - 140, Math.max(12, px(activePoint.x) + 10)), top: padTop + 4 }}>
            <div className="nx-chart-tooltip-title">{activePoint.label ?? `${xLabel}: ${formatX(activePoint.x)}`}</div>
            <div className="nx-chart-tooltip-row">
              <span>{xLabel}</span>
              <strong>{formatX(activePoint.x)}</strong>
            </div>
            <div className="nx-chart-tooltip-row">
              <span>{yLabel}</span>
              <strong>{formatY(activePoint.y)}</strong>
            </div>
          </div>
        )}
      </div>
      <ChartAccessibleTable
        headers={['Point', xLabel, yLabel]}
        rows={data.map((p, idx) => [p.label ?? String(idx + 1), formatX(p.x), formatY(p.y)])}
      />
    </div>
  );
}

export interface ComposedSeries extends ChartSeries {
  /** Render this series as bars or a smooth/linear line overlay (default `'bar'`). */
  readonly type?: 'bar' | 'line';
}

export interface ComposedChartProps {
  readonly data: ReadonlyArray<Record<string, string | number>>;
  readonly xKey: string;
  readonly series: ReadonlyArray<ComposedSeries>;
  readonly height?: number;
  readonly showGrid?: boolean;
  readonly showLegend?: boolean;
  readonly locale?: string;
  readonly ariaLabel?: string;
  readonly seriesLabel?: string;
  readonly formatValue?: (v: number) => string;
  /** Optional formatter for the secondary right-hand Y-axis (used when at least one series sets `axis: 'right'`). */
  readonly formatRightValue?: (v: number) => string;
  /** Optional unit suffix for default right-hand Y-axis labels (e.g. `'ms'`, `'%'`) when `formatRightValue` is omitted. */
  readonly rightUnit?: string;
  readonly formatX?: (v: string | number) => string;
  readonly referenceLines?: ReadonlyArray<ChartReferenceLine>;
  readonly onPointClick?: (datum: Record<string, string | number>, index: number, seriesKey?: string) => void;
  readonly className?: string;
  readonly ref?: Ref<HTMLDivElement>;
}

/** Composed cartesian SVG chart combining bar and line series with optional dual Y-axes, reference lines, and click drill-down. */
export function ComposedChart({
  data = [],
  xKey,
  series = [],
  height = 240,
  showGrid = true,
  showLegend = true,
  locale,
  ariaLabel = 'Composed chart',
  seriesLabel = 'Chart series',
  formatValue: explicitFormatValue,
  formatRightValue: explicitFormatRightValue,
  rightUnit,
  formatX = String,
  referenceLines,
  onPointClick,
  className,
  ref: externalRef,
}: ComposedChartProps) {
  const formatValue = useMemo(() => explicitFormatValue ?? ((v: number) => formatChartNumber(v, locale)), [explicitFormatValue, locale]);
  const formatRightValue = useMemo(
    () =>
      explicitFormatRightValue ??
      (rightUnit
        ? (v: number) => {
            const num = formatChartNumber(v, locale);
            return rightUnit === '%' ? `${num}%` : `${num} ${rightUnit}`;
          }
        : formatValue),
    [explicitFormatRightValue, rightUnit, locale, formatValue],
  );
  const { ref, width } = useContainerWidth(560);
  const setHostRef = useCallback(
    (node: HTMLDivElement | null) => {
      ref.current = node;
      if (typeof externalRef === 'function') externalRef(node);
      else if (externalRef) (externalRef as { current: HTMLDivElement | null }).current = node;
    },
    [externalRef, ref],
  );
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set());

  const visibleSeries = useMemo(
    () =>
      series.map((s, idx) => ({ ...s, type: s.type ?? 'bar', color: chartColorAt(idx, s.color) })).filter((s) => !hiddenKeys.has(s.key)),
    [series, hiddenKeys],
  );
  const leftSeries = useMemo(() => visibleSeries.filter((s) => (s.axis ?? 'left') === 'left'), [visibleSeries]);
  const rightSeries = useMemo(() => visibleSeries.filter((s) => s.axis === 'right'), [visibleSeries]);
  const hasRightAxis = rightSeries.length > 0;
  const barSeries = useMemo(() => visibleSeries.filter((s) => s.type === 'bar'), [visibleSeries]);
  const lineSeries = useMemo(() => visibleSeries.filter((s) => s.type === 'line'), [visibleSeries]);

  const scale = useMemo(() => {
    const vals: number[] = [];
    const target = leftSeries.length > 0 ? leftSeries : visibleSeries;
    for (const row of data) {
      for (const s of target) {
        const v = readChartValue(row[s.key]).value;
        if (v !== null) vals.push(v);
      }
    }
    if (referenceLines) {
      for (const refLine of referenceLines) {
        if ((refLine.axis ?? 'y') === 'y' && Number.isFinite(refLine.value)) vals.push(refLine.value);
      }
    }
    return valueScale(extentOf(vals, 0, 0), { intervals: 4 });
  }, [data, leftSeries, visibleSeries, referenceLines]);

  const rightScale = useMemo(() => {
    if (!hasRightAxis) return null;
    const vals: number[] = [];
    for (const row of data) {
      for (const s of rightSeries) {
        const v = readChartValue(row[s.key]).value;
        if (v !== null) vals.push(v);
      }
    }
    return valueScale(extentOf(vals, 0, 0), { intervals: 4 });
  }, [data, hasRightAxis, rightSeries]);

  const gutter = useMemo(() => pageValueGutter(scale.levels, formatValue, width, locale), [scale.levels, formatValue, width, locale]);
  const rightGutter = useMemo(
    () => (rightScale ? pageValueGutter(rightScale.levels, formatRightValue, width, locale) : null),
    [rightScale, formatRightValue, width, locale],
  );
  const padLeft = gutter.pad;
  const padRight = rightGutter ? rightGutter.pad : 18;
  const padTop = 14;
  const padBottom = 28;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);
  const bands = bandsAlong(data.length, padLeft, plotW, { share: 0.64 });
  const yAt = (v: number) => padTop + plotH - ((v - scale.min) / scale.span) * plotH;
  const yRightAt = (v: number) => (rightScale ? padTop + plotH - ((v - rightScale.min) / rightScale.span) * plotH : yAt(v));
  const yFor = (s: { axis?: 'left' | 'right' }, v: number) => (s.axis === 'right' && rightScale ? yRightAt(v) : yAt(v));
  const zeroY = yAt(0);
  const rightZeroY = rightScale ? yRightAt(0) : zeroY;
  const zeroFor = (s: { axis?: 'left' | 'right' }) => (s.axis === 'right' && rightScale ? rightZeroY : zeroY);
  const labels = useMemo(() => data.map((row) => formatX(row[xKey] ?? '')), [data, formatX, xKey]);
  const xPicks = useMemo(() => pickAxisLabels(labels, bands.mid, 0, width), [labels, bands.mid, width]);

  return (
    <div ref={setHostRef} className={cx('nx-chart-host', className)}>
      {showLegend && series.length > 1 && (
        <SeriesLegend
          series={[...series]}
          hiddenKeys={hiddenKeys}
          ariaLabel={seriesLabel}
          onToggle={(key) =>
            setHiddenKeys((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else if (next.size < series.length - 1) next.add(key);
              return next;
            })
          }
        />
      )}
      <div className="nx-chart-stage">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} className="nx-chart-svg">
          {scale.levels.map((tick) => {
            const y = yAt(tick);
            return (
              <g key={tick}>
                {showGrid && <line x1={padLeft} y1={y} x2={padLeft + plotW} y2={y} className="nx-chart-gridline" strokeDasharray="3 3" />}
                {leftSeries.length > 0 || !hasRightAxis ? (
                  <text x={padLeft - 8} y={y + 3.5} textAnchor="end" className="nx-chart-axis-text" data-axis="left">
                    {gutter.say(tick)}
                  </text>
                ) : null}
              </g>
            );
          })}
          {rightScale && rightGutter
            ? rightScale.levels.map((tick) => {
                const y = yRightAt(tick);
                return (
                  <text
                    key={`r-${tick}`}
                    x={padLeft + plotW + 8}
                    y={y + 3.5}
                    textAnchor="start"
                    className="nx-chart-axis-text"
                    data-axis="right"
                  >
                    {rightGutter.say(tick)}
                  </text>
                );
              })
            : null}
          {referenceLines?.map((line, i) => {
            if ((line.axis ?? 'y') !== 'y') return null;
            const y = yAt(line.value);
            return (
              <g key={`ref-${i}`} data-reference-line="true">
                <line
                  x1={padLeft}
                  y1={y}
                  x2={padLeft + plotW}
                  y2={y}
                  stroke={line.color ?? 'var(--status-warning)'}
                  strokeWidth={1.25}
                  strokeDasharray={line.dashed === false ? undefined : '4 3'}
                />
                {line.label && (
                  <text x={padLeft + plotW - 4} y={y - 4} textAnchor="end" className="nx-chart-axis-text">
                    {line.label}
                  </text>
                )}
              </g>
            );
          })}
          {xPicks.map(({ index, anchor }) => (
            <text key={index} x={bands.mid(index)} y={height - 6} textAnchor={anchor} className="nx-chart-axis-text">
              {labels[index]}
            </text>
          ))}
          {data.map((row, rowIdx) => {
            const barOrigin = bands.barStart(rowIdx);
            const count = Math.max(1, barSeries.length);
            const singleW = Math.max(2, (bands.bar - (count - 1) * 3) / count);
            return (
              <g key={rowIdx}>
                {barSeries.map((s, bIdx) => {
                  const val = readChartValue(row[s.key]).value ?? 0;
                  const { start, length } = barSpan(yFor(s, val), zeroFor(s));
                  return (
                    <rect
                      key={s.key}
                      x={barOrigin + bIdx * (singleW + 3)}
                      y={start}
                      width={singleW}
                      height={length}
                      rx={3}
                      fill={s.color}
                      style={onPointClick ? { cursor: 'pointer' } : undefined}
                      onClick={() => onPointClick?.(row, rowIdx, s.key)}
                    />
                  );
                })}
              </g>
            );
          })}
          {lineSeries.map((s) => {
            const pts: Array<readonly [number, number]> = [];
            data.forEach((row, idx) => {
              const val = readChartValue(row[s.key]).value;
              if (val !== null) pts.push([bands.mid(idx), yFor(s, val)]);
            });
            const d = pts.length > 1 ? pathThrough(pts, true, 2) : '';
            return (
              <g key={`line-${s.key}`}>
                {d && <path d={d} fill="none" stroke={s.color} strokeWidth={2.2} strokeLinecap="round" />}
                {data.map((row, idx) => {
                  const val = readChartValue(row[s.key]).value;
                  if (val === null) return null;
                  return (
                    <circle
                      key={idx}
                      cx={bands.mid(idx)}
                      cy={yFor(s, val)}
                      r={3.25}
                      fill="var(--surface)"
                      stroke={s.color}
                      strokeWidth={1.75}
                      style={onPointClick ? { cursor: 'pointer' } : undefined}
                      onClick={() => onPointClick?.(row, idx, s.key)}
                    />
                  );
                })}
              </g>
            );
          })}
        </svg>
      </div>
      <ChartAccessibleTable
        headers={[xKey, ...visibleSeries.map((s) => s.label)]}
        rows={data.map((row) => [formatX(row[xKey] ?? ''), ...visibleSeries.map((s) => String(row[s.key] ?? ''))])}
      />
    </div>
  );
}
