import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  AreaChart,
  BarChart,
  ComposedChart,
  DonutChart,
  HeatmapMatrix,
  LineChart,
  ScatterChart,
  exportChartCsv,
  exportChartSvg,
  type ChartCsvColumn,
  type ComposedChartProps,
  type ComposedSeries,
  type ScatterChartProps,
  type ScatterPoint,
} from '../charts.js';

describe('v1.25.0 charts extensions & interactivity', () => {
  it('renders ScatterChart bubbles and invokes onPointClick', () => {
    const onPointClick = vi.fn();
    const data: ScatterPoint[] = [
      { x: 10, y: 20, size: 5, label: 'Alpha', series: 'A' },
      { x: 40, y: 80, size: 20, label: 'Beta', series: 'B' },
    ];
    const scatterProps: ScatterChartProps = { data, xLabel: 'Latency', yLabel: 'Throughput', onPointClick };
    const { container } = render(<ScatterChart {...scatterProps} />);
    const circles = container.querySelectorAll('svg circle');
    expect(circles.length).toBe(2);
    fireEvent.click(circles[1]!);
    expect(onPointClick).toHaveBeenCalledWith(data[1], 1);
  });

  it('renders ComposedChart bars, line overlay, reference lines, and handles click drill-down', () => {
    const onPointClick = vi.fn();
    const data = [
      { month: 'Jan', revenue: 120, target: 100 },
      { month: 'Feb', revenue: 180, target: 150 },
    ];
    const series: ComposedSeries[] = [
      { key: 'revenue', label: 'Revenue', type: 'bar' },
      { key: 'target', label: 'Target', type: 'line' },
    ];
    const composedProps: ComposedChartProps = {
      data,
      xKey: 'month',
      series,
      referenceLines: [{ value: 140, label: 'Goal' }],
      onPointClick,
    };
    const { container } = render(<ComposedChart {...composedProps} />);
    expect(container.querySelector('[data-reference-line="true"]')).toBeTruthy();
    expect(screen.getByText('Goal')).toBeTruthy();
    const rects = container.querySelectorAll('svg rect');
    expect(rects.length).toBe(2);
    fireEvent.click(rects[0]!);
    expect(onPointClick).toHaveBeenCalledWith(data[0], 0, 'revenue');
  });

  it('supports dual Y-axes on ComposedChart and LineChart without flattening low-magnitude series', () => {
    const data = [
      { service: 'api', spans: 2, p95: 420 },
      { service: 'auth', spans: 3, p95: 1840 },
      { service: 'worker', spans: 1, p95: 85 },
    ];
    const { container } = render(
      <ComposedChart
        data={data}
        xKey="service"
        rightUnit="ms"
        series={[
          { key: 'spans', label: 'Spans', type: 'bar', axis: 'left' },
          { key: 'p95', label: 'p95', type: 'line', axis: 'right' },
        ]}
      />,
    );
    const leftTicks = [...container.querySelectorAll('text[data-axis="left"]')].map((n) => n.textContent);
    const rightTicks = [...container.querySelectorAll('text[data-axis="right"]')].map((n) => n.textContent);
    expect(leftTicks.length).toBeGreaterThan(0);
    expect(rightTicks.length).toBeGreaterThan(0);
    expect(rightTicks.some((t) => t?.includes('ms'))).toBe(true);
    // Max bar (`spans = 3`) spans a substantial fraction of plot height (> 100px out of ~198px), not flattened near 0.
    const rectHeights = [...container.querySelectorAll('svg rect')].map((r) => Number(r.getAttribute('height') ?? '0'));
    expect(Math.max(...rectHeights)).toBeGreaterThan(100);

    const { container: lineContainer } = render(
      <LineChart
        data={data}
        xKey="service"
        rightUnit="ms"
        showDots
        series={[
          { key: 'spans', label: 'Spans', axis: 'left' },
          { key: 'p95', label: 'p95', axis: 'right' },
        ]}
      />,
    );
    const lineRightTicks = [...lineContainer.querySelectorAll('text[data-axis="right"]')].map((n) => n.textContent);
    expect(lineRightTicks.some((t) => t?.includes('ms'))).toBe(true);
    // Both left (`spans = 3`) and right (`p95 = 1840`) peaks reach near the top of the plot (y < 80).
    const dotYs = [...lineContainer.querySelectorAll('circle.nx-chart-dot')].map((c) => Number(c.getAttribute('cy') ?? '999'));
    expect(dotYs.filter((y) => y < 80).length).toBeGreaterThanOrEqual(2);
  });

  it('supports referenceLines, onPointClick, and drag brush onRangeSelect on AreaChart & LineChart', () => {
    const onPointClick = vi.fn();
    const onRangeSelect = vi.fn();
    const data = [
      { day: 'Mon', val: 10 },
      { day: 'Tue', val: 25 },
      { day: 'Wed', val: 40 },
      { day: 'Thu', val: 30 },
    ];
    const { container } = render(
      <AreaChart
        data={data}
        xKey="day"
        series={[{ key: 'val', label: 'Metric' }]}
        referenceLines={[{ value: 20, label: 'SLA' }]}
        onPointClick={onPointClick}
        onRangeSelect={onRangeSelect}
      />,
    );
    expect(container.querySelector('[data-reference-line="true"]')).toBeTruthy();
    const svg = container.querySelector('svg')!;
    Object.defineProperty(svg, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 560, height: 240, right: 560, bottom: 240 }),
    });
    // Drag across range triggers onRangeSelect
    fireEvent.pointerDown(svg, { clientX: 60 });
    fireEvent.mouseMove(svg, { clientX: 480 });
    fireEvent.pointerUp(svg, { clientX: 480 });
    expect(onRangeSelect).toHaveBeenCalledTimes(1);
    const [startIdx, endIdx, rows] = onRangeSelect.mock.calls[0]!;
    expect(endIdx).toBeGreaterThan(startIdx);
    expect(rows.length).toBe(endIdx - startIdx + 1);

    // Single click without drag triggers onPointClick
    const { container: lineContainer } = render(
      <LineChart data={data} xKey="day" series={[{ key: 'val', label: 'Metric' }]} showDots onPointClick={onPointClick} />,
    );
    const dot = lineContainer.querySelector('circle.nx-chart-dot')!;
    fireEvent.click(dot);
    expect(onPointClick).toHaveBeenCalledWith(data[0], 0, 'val');
  });

  it('supports onBarClick on BarChart, onSliceClick on DonutChart, and onCellClick on HeatmapMatrix', () => {
    const onBarClick = vi.fn();
    const onSliceClick = vi.fn();
    const onCellClick = vi.fn();

    const barData = [
      { name: 'Q1', sales: 100 },
      { name: 'Q2', sales: 200 },
    ];
    const { container: barEl } = render(
      <BarChart
        data={barData}
        xKey="name"
        series={[{ key: 'sales', label: 'Sales' }]}
        referenceLines={[{ value: 150, label: 'Quota' }]}
        onBarClick={onBarClick}
      />,
    );
    expect(barEl.querySelector('[data-reference-line="true"]')).toBeTruthy();
    fireEvent.click(barEl.querySelectorAll('.nx-chart-bar-group path')[1]!);
    expect(onBarClick).toHaveBeenCalledWith(barData[1], 1, 'sales');

    const donutData = [
      { id: 'a', label: 'Direct', value: 60 },
      { id: 'b', label: 'Referral', value: 40 },
    ];
    const { container: donutEl } = render(<DonutChart data={donutData} onSliceClick={onSliceClick} />);
    fireEvent.click(donutEl.querySelectorAll('.nx-donut-segment')[0]!);
    expect(onSliceClick).toHaveBeenCalledWith(donutData[0], 0);

    const { container: heatEl } = render(
      <HeatmapMatrix rows={['Mon']} columns={['AM', 'PM']} values={[[12, 48]]} onCellClick={onCellClick} />,
    );
    fireEvent.click(heatEl.querySelectorAll('button.nx-heatmap-cell')[1]!);
    expect(onCellClick).toHaveBeenCalledWith({ rowIndex: 0, colIndex: 1, rowLabel: 'Mon', colLabel: 'PM', value: 48 });
  });

  it('exports chart CSV and SVG cleanly', () => {
    const csvCols: ChartCsvColumn[] = [
      { key: 'month', label: 'Month' },
      { key: 'revenue', label: 'Revenue' },
    ];
    const csv = exportChartCsv(
      [
        { month: 'Jan, 2026', revenue: 1200 },
        { month: 'Feb "Q1"', revenue: 1500 },
      ],
      csvCols,
    );
    expect(csv).toBe('Month,Revenue\r\n"Jan, 2026",1200\r\n"Feb ""Q1""",1500');

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const serialized = exportChartSvg(svg);
    expect(serialized).toContain('xmlns="http://www.w3.org/2000/svg"');
  });
});
