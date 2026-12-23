/**
 * The three chart shapes: what they draw from rows, what they say, and
 * the one interaction the line has.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import {
  BarChart,
  DonutChart,
  LineChart,
  Sparkline,
  StackedBars,
  StackedColumns,
  axisMarks,
  namesAtEnds,
  periodTick,
  sliceRing,
} from './Chart.js';
import { installShell } from '../shellMode.js';
import { groupLabel } from './valueModel.js';

afterEach(cleanup);
const money = (v: unknown) => `$${Number(v)}`;

describe('the bars', () => {
  const months = [
    { key: '2026-01', value: 10 },
    { key: '2026-03', value: 30 },
    { key: '2026-04', value: 20 },
  ];

  test('one bar per period, the missing ones at zero, the last one current with its value said over it', () => {
    const { container } = render(<BarChart rows={months} say={money} wide={600} />);
    const bars = [...container.querySelectorAll('.chart-bar')];
    expect(bars.map((bar) => bar.querySelector('title')!.textContent)).toEqual([
      'Jan 2026: $10',
      'Feb 2026: $0',
      'Mar 2026: $30',
      'Apr 2026: $20',
    ]);
    expect(bars.map((bar) => bar.classList.contains('is-active'))).toEqual([false, false, false, true]);
    expect(container.querySelector('.chart-bar-tip text')).toHaveTextContent('Apr 2026 · $20');
    // At rest it is the plot's headline, not a pill over a bar: a pill is drawn only where the pointer names one.
    expect(container.querySelector('.chart-bar-tip.is-rest')).not.toBeNull();
    expect(container.querySelector('.chart-bar-tip rect')).toBeNull();
    // The guide runs across the levels at the current bar's top.
    const guide = container.querySelector('.chart-bar-guide')!;
    expect(guide.getAttribute('y1')).toBe(bars[3].getAttribute('y'));
    expect(screen.getByRole('img')).toHaveAttribute('aria-label', '4 bars; highest $30; Apr 2026 $20');
    // Every bar is a row assistive technology reads.
    expect([...container.querySelectorAll('.chart-data tr')].map((row) => row.textContent)).toEqual([
      'Jan 2026$10',
      'Feb 2026$0',
      'Mar 2026$30',
      'Apr 2026$20',
    ]);
  });

  test('periods stand in time order however the answer ranked them', () => {
    /* A record page's chart comes back ranked by its measure, newest first on a tie. */
    const ranked = [
      { key: '2026-06', value: 1 },
      { key: '2026-04', value: 3 },
      { key: '2025-10', value: 2 },
    ];
    const { container } = render(<BarChart rows={ranked} say={money} wide={600} />);
    const said = [...container.querySelectorAll('.chart-bar title')].map((t) => t.textContent);
    expect(said[0]).toBe('Oct 2025: $2');
    expect(said.at(-1)).toBe('Jun 2026: $1');
    expect(said).toHaveLength(9);
  });

  test('the table assistive technology reads is hidden inside a block, so its rows cannot stretch the page', () => {
    const days = Array.from({ length: 40 }, (_, i) => ({ key: `2026-08-${String((i % 28) + 1).padStart(2, '0')}`, value: i }));
    const { container } = render(<BarChart rows={days} say={money} wide={600} />);
    const table = container.querySelector('table.chart-data')!;
    expect(table.classList.contains('visually-hidden')).toBe(false);
    expect(table.parentElement!.tagName).toBe('DIV');
    expect(table.parentElement!.classList.contains('visually-hidden')).toBe(true);
  });

  test('the pointer names another bar, and leaving gives the current one back', () => {
    const { container } = render(<BarChart rows={months} say={money} wide={600} />);
    const svg = screen.getByRole('img');
    svg.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 600,
      height: 200,
      right: 600,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const first = Number(container.querySelector('.chart-bar')!.getAttribute('x'));
    fireEvent.pointerMove(svg, { clientX: first + 2 });
    expect(container.querySelector('.chart-bar.is-active title')).toHaveTextContent('Jan 2026: $10');
    expect(container.querySelector('.chart-bar-tip text')).toHaveTextContent('Jan 2026 · $10');
    fireEvent.pointerLeave(svg);
    expect(container.querySelector('.chart-bar-tip text')).toHaveTextContent('Apr 2026 · $20');
  });

  test('categories keep the order they are given and are named in the reader’s words', () => {
    const { container } = render(
      <BarChart
        rows={[
          { key: 'won', value: 3 },
          { key: 'lost', value: 5 },
        ]}
        label={(key) => `Stage ${String(key)}`}
        wide={600}
      />,
    );
    expect([...container.querySelectorAll('.chart-x-tick')].map((tick) => tick.textContent)).toEqual(['Stage won', 'Stage lost']);
  });

  test('over categories no bar is the one in hand: none is inked at rest, and the pointer names one', () => {
    const { container } = render(
      <BarChart
        rows={[
          { key: 'prospecting', value: 3 },
          { key: 'negotiation', value: 5 },
        ]}
        wide={600}
      />,
    );
    expect(container.querySelectorAll('.chart-bar.is-active, .chart-x-tick.is-active')).toHaveLength(0);
    expect(container.querySelector('.chart-bar-tip')).toBeNull();
    expect(container.querySelector('.chart-bar-guide')).toBeNull();
    const svg = screen.getByRole('img');
    svg.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 600,
      height: 200,
      right: 600,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const first = Number(container.querySelector('.chart-bar')!.getAttribute('x'));
    fireEvent.pointerMove(svg, { clientX: first + 2 });
    expect(container.querySelector('.chart-bar-tip text')).toHaveTextContent('prospecting · 3');
    expect(container.querySelector('.chart-bar-guide')).not.toBeNull();
    fireEvent.pointerLeave(svg);
    expect(container.querySelector('.chart-bar-tip')).toBeNull();
  });

  test('a target is ruled across the bars and kept in view', () => {
    const { container } = render(<BarChart rows={months} say={money} target={50} wide={600} />);
    expect(container.querySelector('.chart-target-label')).toHaveTextContent('Target $50');
    // The scale is ruled at round levels, the highest at or over the target ($0 / $20 / $40 / $60).
    const ticks = [...container.querySelectorAll('.chart-y-tick')].map((tick) => Number(tick.textContent!.replace(/[$,]/g, '')));
    expect(Math.max(...ticks)).toBeGreaterThanOrEqual(50);
  });

  test('nothing to draw says so', () => {
    render(<BarChart rows={[]} />);
    expect(screen.getByText('Nothing to draw.')).toBeInTheDocument();
  });
});

describe('the line', () => {
  test('puts the months a breakdown left out back at zero, and labels the gridlines in the caller’s words', () => {
    const { container } = render(
      <LineChart
        rows={[
          { key: '2026-01', value: 10 },
          { key: '2026-03', value: 30 },
        ]}
        say={money}
      />,
    );
    const dots = container.querySelectorAll('.chart-dot title');
    expect([...dots].map((t) => t.textContent)).toEqual(['Jan 2026: $10', 'Feb 2026: $0', 'Mar 2026: $30']);
    expect([...container.querySelectorAll('.chart-tick')].map((t) => t.textContent)).toContain('$20');
    expect(screen.getByRole('img')).toHaveAttribute('aria-label', '3 points, from $10 to $30; peak $30');
  });

  test('a crosshair follows the pointer and leaves with it', () => {
    const { container } = render(
      <LineChart
        rows={[
          { key: 'a', value: 1 },
          { key: 'b', value: 2 },
        ]}
        say={money}
      />,
    );
    const cursor = container.querySelector('.chart-cursor')!;
    expect(cursor).toHaveAttribute('hidden');
    fireEvent.pointerMove(screen.getByRole('img'), { clientX: 0 });
    expect(cursor).not.toHaveAttribute('hidden');
    expect(cursor.querySelector('.chart-cursor-text')).toHaveTextContent('a · $1');
    fireEvent.pointerLeave(screen.getByRole('img'));
    expect(cursor).toHaveAttribute('hidden');
  });

  test('a point itself drills, by click and by keyboard, and the figure holding buttons is a group', async () => {
    const user = userEvent.setup();
    const picked: unknown[] = [];
    const { container } = render(
      <LineChart
        rows={[
          { key: 'a', value: 1 },
          { key: 'b', value: 2 },
        ]}
        say={money}
        onPick={(v) => picked.push(v)}
      />,
    );
    const points = screen.getAllByRole('button', { name: /: \$/ });
    expect(points).toHaveLength(2);
    await user.click(points[1]);
    expect(picked).toEqual(['b']);
    fireEvent.keyDown(points[0], { key: 'Enter' });
    expect(picked).toEqual(['b', 'a']);
    fireEvent.keyDown(points[0], { key: ' ' });
    expect(picked).toEqual(['b', 'a', 'a']);
    /* The figure holding buttons is a group, not an image: a button
       inside role="img" fails axe's nested-interactive, as a donut's does. */
    expect(container.querySelector('.chart-line')).toHaveAttribute('role', 'group');
  });

  test('a line chart keeps one tab stop across its drillable points, roving with the arrows', () => {
    const picked: unknown[] = [];
    render(
      <LineChart
        rows={[
          { key: 'a', value: 1 },
          { key: 'b', value: 2 },
          { key: 'c', value: 3 },
        ]}
        say={money}
        onPick={(v) => picked.push(v)}
      />,
    );
    const points = screen.getAllByRole('button', { name: /: \$/ });
    expect(points).toHaveLength(3);
    /* One tab stop for the line: the first drillable point, the rest -1. */
    expect(points.map((p) => p.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    fireEvent.keyDown(points[0], { key: 'ArrowRight' });
    expect(points.map((p) => p.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
    fireEvent.keyDown(points[1], { key: 'End' });
    expect(points.map((p) => p.getAttribute('tabindex'))).toEqual(['-1', '-1', '0']);
    fireEvent.keyDown(points[2], { key: 'Home' });
    expect(points.map((p) => p.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    /* The roved-to point still drills. */
    fireEvent.keyDown(points[0], { key: 'Enter' });
    expect(picked).toEqual(['a']);
  });

  test('a line with nothing to drill stays an image, and a gap-filled bucket is no door', () => {
    const picked: unknown[] = [];
    const { container } = render(
      <LineChart
        rows={[
          { key: '2026-01', value: 10 },
          { key: '2026-03', value: 30 },
        ]}
        say={money}
        onPick={(v) => picked.push(v)}
      />,
    );
    /* Jan and Mar drill; the Feb bucket fillGaps invented holds no raw key. */
    expect(screen.getAllByRole('button', { name: /: \$/ })).toHaveLength(2);
    expect(container.querySelector('.chart-line')).toHaveAttribute('role', 'group');
    const { container: plain } = render(
      <LineChart
        rows={[
          { key: 'a', value: 1 },
          { key: 'b', value: 2 },
        ]}
        say={money}
      />,
    );
    expect(plain.querySelector('.chart-line')).toHaveAttribute('role', 'img');
    expect(picked).toEqual([]);
  });

  test('one point plots its dot cleanly; empty rows say there is not enough to draw', () => {
    const { container } = render(<LineChart rows={[{ key: 'a', value: 1 }]} />);
    expect(container.querySelectorAll('.chart-dot')).toHaveLength(1);
    expect(container.querySelector('.chart-stroke')).toBeNull();
    cleanup();
    render(<LineChart rows={[]} />);
    expect(screen.getByText('Not enough points to draw a line.')).toBeInTheDocument();
  });

  test('narrow charts retain readable height and reduce date ticks while keeping the endpoints', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ key: `2026-${String(i + 1).padStart(2, '0')}`, value: i }));
    const { container, rerender } = render(<LineChart rows={rows} wide={600} />);
    const count = container.querySelectorAll('.chart-x-tick').length;
    rerender(<LineChart rows={rows} wide={240} />);
    expect(screen.getByRole('img')).toHaveAttribute('viewBox', '0 0 240 120');
    const ticks = [...container.querySelectorAll('.chart-x-tick')];
    expect(ticks.length).toBeLessThan(count);
    expect(ticks[0]).toHaveTextContent('Jan 2026');
    expect(ticks.at(-1)).toHaveTextContent(/^Dec$/);
    // The final tick is inward-aligned; its neighbour needs more than a half-label of room.
    for (let i = 1; i < ticks.length; i++) {
      expect(Number(ticks[i].getAttribute('x')) - Number(ticks[i - 1].getAttribute('x'))).toBeGreaterThan(60);
    }
  });
});

describe('a line with too little to join', () => {
  const two = [
    { key: '2026-10-10', value: 4 },
    { key: '2026-10-12', value: 6 },
  ];

  test('keeps its shape and stands its points alone: no stroke, no fill, solid where the bucket holds something', () => {
    const { container } = render(<LineChart rows={two} say={money} dots />);
    expect(container.querySelector('svg.chart-line')).not.toBeNull();
    expect(container.querySelector('.chart-stroke')).toBeNull();
    expect(container.querySelector('.chart-area')).toBeNull();
    const dots = [...container.querySelectorAll('.chart-dot')];
    // The day between them is a real zero: still a point, drawn hollow.
    expect(dots.map((d) => d.classList.contains('chart-dot-solid'))).toEqual([true, false, true]);
    // Every point is still a row assistive technology reads.
    expect(container.querySelectorAll('.chart-data tr')).toHaveLength(3);
  });

  test('one point is drawn in the middle whether or not dots was requested', () => {
    const one = [{ key: '2026-10-10', value: 4 }];
    const { container, rerender } = render(<LineChart rows={one} say={money} wide={600} dots />);
    expect(container.querySelectorAll('.chart-dot')).toHaveLength(1);
    rerender(<LineChart rows={one} say={money} wide={600} />);
    expect(container.querySelectorAll('.chart-dot')).toHaveLength(1);
    expect(container.querySelector('.chart-stroke')).toBeNull();
  });

  test('a line that has enough is still a line', () => {
    const { container } = render(<LineChart rows={two} say={money} />);
    expect(container.querySelector('.chart-stroke')).not.toBeNull();
    expect(container.querySelector('.chart-dot-solid')).toBeNull();
  });
});

describe('the levels', () => {
  test('are said on one side, in a gutter left of the line, whatever the line does', () => {
    const { container } = render(
      <LineChart
        rows={[
          { key: 'a', value: 2 },
          { key: 'b', value: 4 },
          { key: 'c', value: 9 },
        ]}
      />,
    );
    const levels = [...container.querySelectorAll('.chart-y-tick')];
    // Round levels over the figures, never the figures' own min/mid/max ("4.5").
    expect(levels.map((t) => t.textContent)).toEqual(['0', '5', '10']);
    const firstDot = Number(container.querySelector('.chart-dot')!.getAttribute('cx'));
    for (const level of levels) {
      expect(level.getAttribute('text-anchor')).toBe('end');
      expect(Number(level.getAttribute('x'))).toBeLessThan(firstDot);
    }
  });

  test('every point is a row of a table assistive technology can read', () => {
    render(
      <LineChart
        rows={[
          { key: '2026-01', value: 10 },
          { key: '2026-02', value: 30 },
        ]}
        say={money}
      />,
    );
    const table = screen.getByRole('table');
    expect(table.parentElement).toHaveClass('visually-hidden');
    expect(
      within(table)
        .getAllByRole('row')
        .map((row) => row.textContent),
    ).toEqual(['Jan 2026$10', 'Feb 2026$30']);
  });
});

describe('the months on the axis', () => {
  test('are budgeted at what they say, so a month with room is not dropped for a year it would not show', () => {
    const keys = [
      '2025-09',
      '2025-10',
      '2025-11',
      '2025-12',
      '2026-01',
      '2026-02',
      '2026-03',
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08',
    ];
    const at = (i: number) => 40 + i * 105;
    expect(axisMarks(keys, at).map((mark) => mark.text)).toEqual([
      'Sep 2025',
      'Oct',
      'Nov',
      'Dec',
      'Jan 2026',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
    ]);
    const narrow = axisMarks(keys, (i) => 30 + i * 28);
    expect(narrow[0]).toEqual({ index: 0, text: 'Sep 2025' });
    expect(narrow.at(-1)!.index).toBe(11);
    expect(narrow.length).toBeLessThan(keys.length);
  });

  test('under bars are budgeted centred, as drawn, and a clash further in tries a longer stride rather than naming only the ends', () => {
    // Seven months under a half-width card's bars: 26px apart, centred under each bar.
    const keys = ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'];
    const at = (i: number) => 90 + i * 26;
    const bars = axisMarks(keys, at, { centered: true });
    expect(bars.length).toBeGreaterThan(2);
    expect(bars[0]).toEqual({ index: 0, text: 'Mar 2026' });
    expect(bars.at(-1)!.index).toBe(6);
    // No two named months overlap or crowd, measured where each is drawn.
    const width = (text: string) => text.length * 6.6 + 4;
    for (let k = 1; k < bars.length; k++) {
      expect(at(bars[k].index) - width(bars[k].text) / 2 - (at(bars[k - 1].index) + width(bars[k - 1].text) / 2)).toBeGreaterThanOrEqual(
        12,
      );
    }
  });
});

describe('a month on the axis', () => {
  test('is its short name, with the year on the first tick and wherever the year turns', () => {
    const rows = ['2025-11', '2025-12', '2026-01', '2026-02'].map((key, i) => ({ key, value: i + 1 }));
    const { container } = render(<LineChart rows={rows} wide={900} />);
    expect([...container.querySelectorAll('.chart-x-tick')].map((t) => t.textContent)).toEqual(['Nov 2025', 'Dec', 'Jan 2026', 'Feb']);
    expect(container.querySelector('.chart-x-tick')!.textContent).not.toMatch(/\d{4}-\d{2}/);
  });

  test('is said in the App’s locale, and a key that is not a month is said as it came', () => {
    installShell({ format: () => ({ locale: 'es-ES' }) });
    try {
      expect(periodTick('2026-03')).toMatch(/^mar/i);
      expect(periodTick('2026-03')).toMatch(/2026/);
      expect(periodTick('2026-04', '2026-03')).not.toMatch(/2026/);
    } finally {
      installShell({ format: () => null });
    }
    expect(periodTick('2026-Q3')).toBe('2026-Q3');
    expect(periodTick('Vacation')).toBe('Vacation');
  });
});

describe('a day on the axis', () => {
  test('says the date, with its year where the year starts or turns', () => {
    installShell({ format: () => ({ locale: 'en-US' }) });
    try {
      expect(periodTick('2026-09-10')).toBe('Sep 10, 2026');
      expect(periodTick('2026-09-11', '2026-09-10')).toBe('Sep 11');
      expect(periodTick('2027-01-01', '2026-12-31')).toBe('Jan 1, 2027');
    } finally {
      installShell({ format: () => null });
    }
  });

  test('a week is said by its first day, "Oct 5", its year where the year starts', () => {
    installShell({ format: () => ({ locale: 'en-US' }) });
    try {
      const rows = ['2026-09-28', '2026-10-05', '2026-10-12'].map((key, i) => ({ key, value: i + 1 }));
      const { container } = render(<LineChart rows={rows} wide={900} />);
      expect([...container.querySelectorAll('.chart-x-tick')].map((t) => t.textContent)).toEqual(['Sep 28, 2026', 'Oct 5', 'Oct 12']);
    } finally {
      installShell({ format: () => null });
    }
  });
});

describe('the donut', () => {
  test('keeps each categorical slice and its legend swatch on the same theme token', () => {
    const { container } = render(
      <DonutChart
        rows={[
          { key: 'a', value: 3 },
          { key: 'b', value: 2 },
        ]}
      />,
    );
    const slices = [...container.querySelectorAll<SVGCircleElement>('.chart-slice')];
    const swatches = [...container.querySelectorAll<HTMLElement>('.chart-swatch')];
    for (let i = 0; i < slices.length; i++) {
      const token = `var(--chart-${i + 1}, var(--accent))`;
      expect(slices[i].style.stroke).toBe(token);
      expect(swatches[i].style.background).toBe(token);
      expect(slices[i].style.opacity).toBe(swatches[i].style.opacity);
      expect(slices[i].style.opacity).toContain('var(--chart-series-opacity,');
    }
  });

  test('says the centre total and every slice in one number format when a legend speaker is given', () => {
    const { container } = render(
      <DonutChart
        rows={[
          { key: 'a', value: 1500 },
          { key: 'b', value: 500 },
        ]}
        say={(n) => String(n)}
        sayLegend={() => (n) => `$${Number(n) / 1000}k`}
      />,
    );
    expect(container.querySelector('.chart-donut-total')?.textContent).toBe('$2k');
    expect([...container.querySelectorAll('.chart-legend-value')].map((e) => e.textContent)).toEqual(['$1.5k', '$0.5k']);
  });

  test('gathers the tail into others, and only a named slice is a door', async () => {
    const user = userEvent.setup();
    const picked: unknown[] = [];
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((key, i) => ({ key, value: 8 - i }));
    const { container } = render(<DonutChart rows={rows} say={money} onPick={(v) => picked.push(v)} />);
    expect(container.querySelectorAll('.chart-slice')).toHaveLength(7);
    expect(container.querySelector('.chart-donut-total')).toHaveTextContent('$36');
    const items = screen.getAllByRole('listitem');
    expect(items[6]).toHaveTextContent('others (2)');
    expect(items[6].querySelector('button')).toBeNull();
    await user.click(container.querySelector('.chart-legend-drill')!);
    expect(picked).toEqual(['a']);
  });

  test('a slice itself drills, by click and by keyboard, and others stays a picture', async () => {
    const user = userEvent.setup();
    const picked: unknown[] = [];
    const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((key, i) => ({ key, value: 8 - i }));
    const { container } = render(<DonutChart rows={rows} say={money} onPick={(v) => picked.push(v)} />);
    const slices = screen.getAllByRole('button', { name: /: \$/ });
    expect(slices).toHaveLength(6);
    await user.click(slices[1]);
    expect(picked).toEqual(['b']);
    fireEvent.keyDown(slices[0], { key: 'Enter' });
    expect(picked).toEqual(['b', 'a']);
    expect(container.querySelectorAll('.chart-slice')).toHaveLength(7);
    expect(container.querySelectorAll('.chart-slice-drill')).toHaveLength(6);
    /* The figure holding buttons is a group, not an image: a button
       inside role="img" fails axe's nested-interactive. */
    expect(container.querySelector('.chart-donut')).toHaveAttribute('role', 'group');
  });

  test('a slice that drills is a door holding its arc and the ring it wears in focus, drawn round its own arc', () => {
    const { container } = render(
      <DonutChart
        rows={[
          { key: 'a', value: 3 },
          { key: 'b', value: 1 },
        ]}
        onPick={() => {}}
      />,
    );
    const doors = [...container.querySelectorAll('.chart-slice-door')];
    expect(doors).toHaveLength(2);
    for (const door of doors) {
      expect(door).toHaveAttribute('role', 'button');
      expect(door).toHaveAttribute('tabindex', '0');
      expect(door.querySelector('.chart-slice-drill')).not.toBeNull();
      expect(door.querySelector('[data-focus-ring]')).not.toBeNull();
    }
    /* A quarter from 12 o'clock (75 hundredths on from 3): the ring's outer arc starts just before the top, past the
       slice's 7-unit stroke and 2px of ground, and ends just past 3 o'clock; under half the circle, its small arc. */
    const quarter = sliceRing(21, 15.9155, 75, 25);
    expect(quarter).toMatch(/^M 19\.651 0\.579 A 20\.46\d 20\.46\d 0 0 1 /);
    expect(quarter.split('A')).toHaveLength(3);
    // The whole circle has no ends: two circles, outside and inside the stroke.
    expect(sliceRing(21, 15.9155, 75, 100).match(/M /g)).toHaveLength(2);
    /* Off the stroke the look draws: Lumen's line charts draw it at 4.5 units, and a ring off a 7-unit stroke stood
       1.25 units (about 4px) further out, 6px off the slice. */
    expect(sliceRing(21, 15.9155, 75, 25, 4.5)).toMatch(/ A 19\.21\d 19\.21\d 0 0 1 /);
    expect(sliceRing(21, 15.9155, 75, 25, 4.5)).toMatch(/ A 12\.61\d 12\.61\d 0 0 0 /);
  });

  test("a slice's ring is drawn off the stroke the look gives the slice, read as the slice takes focus", async () => {
    const style = document.createElement('style');
    style.textContent = '.chart-slice { stroke-width: 4.5px }';
    document.head.append(style);
    try {
      const { container } = render(
        <DonutChart
          rows={[
            { key: 'a', value: 3 },
            { key: 'b', value: 1 },
          ]}
          onPick={() => {}}
        />,
      );
      const door = container.querySelector<SVGGElement>('.chart-slice-door')!;
      const outer = () => Number(/ A ([\d.]+)/.exec(door.querySelector('.chart-slice-ring')!.getAttribute('d')!)?.[1]);
      expect(outer()).toBeCloseTo(15.9155 + 3.5 + 1.05, 2);
      await act(async () => door.focus());
      expect(outer()).toBeCloseTo(15.9155 + 2.25 + 1.05, 2);
    } finally {
      style.remove();
    }
  });

  test('a donut with nothing to drill stays an image', () => {
    const { container } = render(
      <DonutChart
        rows={[
          { key: 'a', value: 30 },
          { key: 'b', value: 10 },
        ]}
        say={money}
      />,
    );
    expect(container.querySelector('.chart-donut')).toHaveAttribute('role', 'img');
  });

  test('a total label sits under the summed figure, and the legend says each share', () => {
    const { container } = render(
      <DonutChart
        rows={[
          { key: 'a', value: 30 },
          { key: 'b', value: 10 },
        ]}
        total="Total visitors"
      />,
    );
    expect(container.querySelector('.chart-donut-total')).toHaveTextContent('40');
    expect(container.querySelector('.chart-donut-caption')).toHaveTextContent('Total visitors');
    expect([...container.querySelectorAll('.chart-legend-share')].map((n) => n.textContent)).toEqual(['75%', '25%']);
  });

  test('nothing positive is nothing to divide', () => {
    render(<DonutChart rows={[{ key: 'a', value: 0 }]} />);
    expect(screen.getByText('Nothing to divide.')).toBeInTheDocument();
  });
});

describe("a field's word for a missing value", () => {
  /* A field report: a field declared `empty: 'No decision yet'` read so in its list and on its record, and as a dash in
     every chart that broke down by it. A bucket of no value is the field's missing value, said as the field says it. */
  const said = (key: unknown) => groupLabel({ empty: 'No decision yet' }, key);
  const rows = [
    { key: 'approved', value: 4 },
    { key: null, value: 3 },
  ];

  test('names the bars, the slices and the stacks', () => {
    const bars = render(<BarChart rows={rows} label={said} wide={600} />);
    expect([...bars.container.querySelectorAll('.chart-data tr')].map((row) => row.textContent)).toEqual(['approved4', 'No decision yet3']);
    bars.unmount();
    render(<DonutChart rows={rows} label={said} />);
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringContaining('approved'),
      expect.stringContaining('No decision yet'),
    ]);
    cleanup();
    const stacked = render(
      <StackedBars
        rows={[
          { key: null, series: 'north', value: 2 },
          { key: 'approved', series: null, value: 5 },
        ]}
        label={said}
        seriesLabel={said}
      />,
    );
    expect(stacked.container.textContent).toContain('No decision yet');
    expect(stacked.container.textContent).not.toContain('—');
  });
});

describe('a target', () => {
  test('a line keeps its target in view as a rule, and says it', () => {
    const { container } = render(
      <LineChart
        rows={[
          { key: 'a', value: 10 },
          { key: 'b', value: 20 },
        ]}
        say={money}
        target={50}
      />,
    );
    expect(container.querySelector('.chart-target-label')).toHaveTextContent('Target $50');
    const rule = container.querySelector('.chart-target-line')!;
    // The target is inside the scale, over the line's highest point.
    const peak = Math.min(...[...container.querySelectorAll('.chart-dot')].map((dot) => Number(dot.getAttribute('cy'))));
    expect(Number(rule.getAttribute('y1'))).toBeGreaterThanOrEqual(14);
    expect(Number(rule.getAttribute('y1'))).toBeLessThan(peak);
    expect(screen.getByRole('img')).toHaveAttribute('aria-label', '2 points, from $10 to $20; peak $20; target $50');
  });
});

describe('stacked bars', () => {
  const rows = [
    { key: 'north', series: 'won', value: 6 },
    { key: 'north', series: 'lost', value: 2 },
    { key: 'south', series: 'won', value: 1 },
    { key: 'south', series: 'lost', value: 3 },
    { key: 'south', series: 'open', value: 4 },
    { key: 'east', series: 'won', value: 0 },
  ];

  test('each bar divides by the second key, longest first, one token per series in every bar and the legend', () => {
    const { container } = render(<StackedBars rows={rows} say={money} />);
    const bars = [...container.querySelectorAll('.chart-stacked-row')];
    expect(bars.map((bar) => bar.querySelector('.chart-stacked-label')?.textContent)).toEqual(['north', 'south']);
    expect(bars.map((bar) => bar.querySelector('.chart-stacked-total')?.textContent)).toEqual(['$8', '$8']);
    const legend = [...container.querySelectorAll('.chart-stacked-legend li')];
    expect(legend.map((item) => item.querySelector('.chart-legend-key')?.textContent)).toEqual(['won', 'lost', 'open']);
    const won = legend[0].querySelector<HTMLElement>('.chart-swatch')!.style.background;
    expect(won).toBe('var(--chart-1, var(--accent))');
    for (const bar of bars) expect(bar.querySelector<HTMLElement>('.chart-stacked-part')!.style.background).toBe(won);
    expect(bars[1].querySelectorAll('.chart-stacked-part')).toHaveLength(3);
    expect(bars[0]).toHaveTextContent('won $6, lost $2');
  });

  test("the legend, each bar's total and the target are said by one sayer, given all of those figures; the titles stay exact", () => {
    const given: (readonly number[])[] = [];
    const sayLegend = (figures: readonly number[]) => {
      given.push(figures);
      return (v: unknown) => `~${Number(v)}`;
    };
    const { container } = render(<StackedBars rows={rows} say={money} sayLegend={sayLegend} target={20} />);
    expect(given).toEqual([[7, 5, 4, 8, 8, 20]]);
    expect([...container.querySelectorAll('.chart-stacked-legend .chart-legend-value')].map((n) => n.textContent)).toEqual([
      '~7',
      '~5',
      '~4',
      '~20',
    ]);
    expect([...container.querySelectorAll('.chart-stacked-total')].map((n) => n.textContent)).toEqual(['~8', '~8']);
    // The hover title and the text a screen reader hears are exact, as ever.
    expect(container.querySelector('.chart-stacked-part')?.getAttribute('title')).toBe('won: $6');
    expect(container.querySelector('.chart-stacked-row')).toHaveTextContent('won $6, lost $2');
  });

  describe('over periods', () => {
    const days = ['2026-09-10', '2026-09-14', '2026-08-27', '2026-09-02'].flatMap((key, i) => [
      { key, series: 'pick', value: 40 - i * 5 },
      { key, series: 'receipt', value: 2 },
    ]);

    test('time runs across the page: a column a day in time order, the latest kept, the empty days at zero', () => {
      installShell({ format: () => ({ locale: 'en-US' }) });
      try {
        const { container } = render(<StackedBars rows={days} limit={3} say={money} />);
        // Not rows: the figure is the bars' own, and the legend stays over it.
        expect(container.querySelector('.chart-stacked-rows')).toBeNull();
        const figure = container.querySelector('svg.chart-bars')!;
        expect(
          container.querySelector('.chart-stacked-legend')!.compareDocumentPosition(figure) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        // The three latest days kept (Sep 2, 10 and 14), and the days between them filled in at zero.
        const named = [...container.querySelectorAll('.chart-data th')].map((cell) => cell.textContent);
        expect(named).toHaveLength(13);
        expect(named[0]).toBe('Sep 2, 2026');
        expect(named[12]).toBe('Sep 14, 2026');
        const held = [...container.querySelectorAll('.chart-column')].map((column) => column.querySelectorAll('.chart-column-part').length);
        expect(held.map(Boolean)).toEqual([true, false, false, false, false, false, false, false, true, false, false, false, true]);
        // Each column is divided by the second key, and every one is a row for assistive technology.
        expect(container.querySelector('.chart-data tr')).toHaveTextContent('Sep 2, 2026pick $25 · receipt $2');
      } finally {
        installShell({ format: () => null });
      }
    });

    test('the figure is a fixed height, whatever the number of days', () => {
      const heights = (rows: typeof days) => {
        const { container, unmount } = render(<StackedBars rows={rows} limit={30} />);
        const box = container.querySelector('svg.chart-bars')!.getAttribute('viewBox');
        unmount();
        return box?.split(' ').at(-1);
      };
      expect(heights(days)).toBe('180');
      expect(heights(days.slice(0, 4))).toBe('180');
    });

    test('a column drills where it has a key, and a day nothing happened on is no door', async () => {
      const picked: unknown[] = [];
      const { container } = render(<StackedBars rows={days} limit={3} onPick={(value) => picked.push(value)} />);
      // A picture holds no buttons: the figure is a group once it has doors.
      expect(container.querySelector('svg.chart-bars')).toHaveAttribute('role', 'group');
      const doors = screen.getAllByRole('button');
      expect(doors).toHaveLength(3);
      expect(doors.map((door) => door.tabIndex)).toEqual([0, -1, -1]);
      await userEvent.setup().click(doors[1]);
      expect(picked).toEqual(['2026-09-10']);
      doors[0].focus();
      fireEvent.keyDown(doors[0], { key: 'End' });
      expect(doors[2]).toHaveFocus();
      fireEvent.keyDown(doors[2], { key: 'Enter' });
      expect(picked).toEqual(['2026-09-10', '2026-09-14']);
    });

    test('the series keep their tokens and their tones in the columns as in the legend', () => {
      const states = ['2026-09-01', '2026-09-08'].flatMap((key) => [
        { key, series: 'paid', value: 5 },
        { key, series: 'open', value: 3 },
      ]);
      const { container } = render(<StackedBars rows={states} seriesTone={(key) => (key === 'paid' ? 'good' : 'warn')} />);
      const swatches = [...container.querySelectorAll<HTMLElement>('.chart-stacked-legend .chart-swatch')].map(
        (swatch) => swatch.style.background,
      );
      const filled = [...container.querySelectorAll<SVGElement>('.chart-column:first-of-type .chart-column-part')].map(
        (part) => part.style.fill,
      );
      expect(new Set(filled)).toEqual(new Set(swatches));
    });

    test('a category stack keeps its rows', () => {
      const { container } = render(<StackedBars rows={rows} say={money} />);
      expect(container.querySelector('.chart-stacked-rows')).not.toBeNull();
      expect(container.querySelector('svg.chart-bars')).toBeNull();
    });
  });

  test('a target past every bar sets the scale and is ruled across each track', () => {
    const { container } = render(<StackedBars rows={rows} say={money} target={16} />);
    expect(container.querySelector<HTMLElement>('.chart-stacked-fill')!.style.width).toBe('50.00%');
    expect([...container.querySelectorAll<HTMLElement>('.chart-stacked-target')].map((rule) => rule.style.left)).toEqual([
      '100.00%',
      '100.00%',
    ]);
    expect(container.querySelector('.chart-stacked-goal')).toHaveTextContent('Target$16');
  });

  test('the tail of the series is gathered into others, and only a named bar is a door', async () => {
    const user = userEvent.setup();
    const picked: unknown[] = [];
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((series, i) => ({ key: 'north', series, value: 9 - i }));
    const { container } = render(<StackedBars rows={[...many, { key: null, series: 'a', value: 1 }]} onPick={(v) => picked.push(v)} />);
    const legend = [...container.querySelectorAll('.chart-stacked-legend .chart-legend-key')].map((key) => key.textContent);
    expect(legend).toHaveLength(8);
    expect(legend.at(-1)).toBe('others (2)');
    expect(container.querySelector('.chart-stacked-row')!.querySelectorAll('.chart-stacked-part')).toHaveLength(8);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await user.click(screen.getByRole('button'));
    expect(picked).toEqual(['north']);
  });

  test('nothing positive is nothing to stack', () => {
    render(<StackedBars rows={[{ key: 'a', series: 'x', value: 0 }]} />);
    expect(screen.getByText('Nothing to stack.')).toBeInTheDocument();
  });
});

describe('the spark', () => {
  test('stretches a path across the card with a dot on the last point, plots a single point as a dot, and draws nothing for empty data', () => {
    const rows = [
      { key: 'w1', value: 1 },
      { key: 'w2', value: 2 },
      { key: 'w3', value: 2 },
      { key: 'w4', value: 3 },
    ];
    const { container } = render(<Sparkline rows={rows} say={money} />);
    expect(container.querySelector('.spark')).toHaveAttribute('preserveAspectRatio', 'none');
    expect(container.querySelector('.spark-stroke')).toHaveAttribute(
      'd',
      expect.stringMatching(/^M1\.0,\d+\.\d( L[\d.]+,[\d.]+){2} L99\.0,3\.0$/),
    );
    expect(container.querySelector('.spark-dot')).toHaveAttribute('d', 'M99.0,3.0 h0');
    // The wash under the trend closes along the foot; a look chooses whether to show it.
    expect(container.querySelector('.spark-area')).toHaveAttribute('d', expect.stringMatching(/ L99\.0,28 L1\.0,28 Z$/));
    expect(screen.getByRole('img')).toHaveAttribute('aria-label', 'trend: $1, $2, $2, $3');
    cleanup();
    const { container: single } = render(<Sparkline rows={[rows[0]]} say={money} />);
    expect(single.querySelector('.spark-dot')).toHaveAttribute('d', 'M50.0,3.0 h0');
    expect(single.querySelector('.spark-stroke')).toBeNull();
    cleanup();
    const { container: short } = render(<Sparkline rows={rows.slice(0, 3)} />);
    expect(short.querySelector('.spark')).toHaveClass('spark-sparse');
    expect(short.querySelectorAll('.spark-bar')).toHaveLength(3);
    cleanup();
    const { container: empty } = render(<Sparkline rows={[]} />);
    expect(empty.innerHTML).toBe('');
  });

  test('under four periods above zero it is thin bars over a baseline, kept short, and a run of nothing draws none', () => {
    const sparse = [
      { key: 'w1', value: 0 },
      { key: 'w2', value: 4 },
      { key: 'w3', value: 0 },
      { key: 'w4', value: 0 },
      { key: 'w5', value: 2 },
      { key: 'w6', value: 0 },
    ];
    const { container } = render(<Sparkline rows={sparse} say={money} />);
    // No line to read a fall and a climb into: a bar for each period that held something.
    expect(container.querySelector('.spark-stroke')).toBeNull();
    expect(container.querySelector('.spark-dot')).toBeNull();
    expect(container.querySelector('.spark')).toHaveClass('spark-sparse');
    expect(container.querySelectorAll('.spark-bar')).toHaveLength(2);
    // A bar on either end stands in from it: drawn round its middle on the edge, half of it was cut off.
    const { container: ends } = render(<Sparkline rows={[1, 0, 0, 2].map((value, at) => ({ key: `e${at}`, value }))} />);
    expect([...ends.querySelectorAll('.spark-bar')].map((bar) => bar.getAttribute('d')!.split(',')[0])).toEqual(['M4.0', 'M96.0']);
    expect(container.querySelector('.spark-base')).not.toBeNull();
    expect(container.querySelector('.spark')).toHaveAttribute('aria-label', 'trend: $0, $4, $0, $0, $2, $0');
    cleanup();
    const { container: none } = render(<Sparkline rows={sparse.map((row) => ({ ...row, value: 0 }))} />);
    expect(none.innerHTML).toBe('');
    cleanup();
    // Four periods above zero is a trend again.
    const { container: busy } = render(<Sparkline rows={sparse.map((row, at) => ({ ...row, value: at < 4 ? 1 + at : 0 }))} />);
    expect(busy.querySelector('.spark-stroke')).not.toBeNull();
    expect(busy.querySelector('.spark')).not.toHaveClass('spark-sparse');
  });
});

describe('a line per series', () => {
  const months = ['2026-01', '2026-02', '2026-03'];
  const rows = months.flatMap((key, i) => [
    { key, series: 'web', value: 10 + i },
    { key, series: 'email', value: 5 },
    { key, series: 'ads', value: 1 + i },
  ]);

  test('draws a stroke and a legend entry for each, and the picker narrows to one', async () => {
    const { container } = render(<LineChart rows={rows} say={money} wide={600} />);
    expect(container.querySelectorAll('.chart-series-stroke')).toHaveLength(3);
    // Largest first when nothing says another order.
    expect([...container.querySelectorAll('.chart-multi-legend .chart-legend-key')].map((n) => n.textContent)).toEqual([
      'web',
      'email',
      'ads',
    ]);
    await userEvent.setup().selectOptions(container.querySelector('select.chart-series-pick') as HTMLSelectElement, 'email');
    expect(container.querySelectorAll('.chart-series-stroke')).toHaveLength(1);
    expect([...container.querySelectorAll('.chart-multi-legend .chart-legend-key')].map((n) => n.textContent)).toEqual(['email']);
  });

  test('plots dots cleanly when a multi-series chart has only one period, and preserves signed totals in StackedColumns', () => {
    const onePeriod = [
      { key: '2026-01', series: 'web', value: 10 },
      { key: '2026-01', series: 'email', value: 4 },
    ];
    const { container } = render(<LineChart rows={onePeriod} say={money} wide={600} />);
    expect(container.querySelectorAll('.chart-series-dot')).toHaveLength(2);
    expect(container.querySelectorAll('.chart-series-stroke')).toHaveLength(0);
    cleanup();
    const { container: stacked } = render(
      <StackedColumns
        rows={[
          { key: '2026-01', values: { gain: 10, refund: -4 } },
          { key: '2026-02', values: { gain: 8, refund: -2 } },
        ]}
        series={[
          { key: 'gain', label: 'Gain' },
          { key: 'refund', label: 'Refund' },
        ]}
        say={money}
      />,
    );
    expect([...stacked.querySelectorAll('.chart-columns-legend .chart-legend-value')].map((n) => n.textContent)).toEqual(['$18', '$-6']);
    expect(stacked.querySelector('svg.chart-bars')?.getAttribute('aria-label')).toContain('$6');
  });

  test('three lines are named where they end, the key above hidden; more, or names too long for the width, keep it', () => {
    const { container } = render(<LineChart rows={rows} say={money} wide={600} />);
    expect([...container.querySelectorAll('.chart-end-name')].map((n) => n.textContent)).toEqual(['web', 'email', 'ads']);
    expect(container.querySelector('.chart-multi-legend')!.hasAttribute('hidden')).toBe(true);
    cleanup();
    const four = render(
      <LineChart rows={[...rows, ...months.map((key) => ({ key, series: 'print', value: 2 }))]} say={money} wide={600} />,
    );
    expect(four.container.querySelectorAll('.chart-end-name')).toHaveLength(0);
    expect(four.container.querySelector('.chart-multi-legend')!.hasAttribute('hidden')).toBe(false);
    cleanup();
    const long = rows.map((row) => ({ ...row, series: `${row.series} campaigns across every region` }));
    const narrow = render(<LineChart rows={long} say={money} wide={360} />);
    expect(narrow.container.querySelectorAll('.chart-end-name')).toHaveLength(0);
  });

  test('names at the ends are pushed apart where their lines end close together, and kept inside the plot', () => {
    expect(namesAtEnds([50, 52, 120], 10, 200)).toEqual([50, 64, 120]);
    expect(namesAtEnds([199, 200], 10, 200), 'the column moves up rather than past the bottom').toEqual([186, 200]);
    expect(namesAtEnds([30, 10], 10, 200)).toEqual([30, 10]);
  });

  test("a vocabulary sets the legend's order and each line's color", () => {
    const { container } = render(<LineChart rows={rows} say={money} wide={600} seriesVocabulary={['ads', 'email', 'web']} />);
    expect([...container.querySelectorAll('.chart-multi-legend .chart-legend-key')].map((n) => n.textContent)).toEqual([
      'ads',
      'email',
      'web',
    ]);
    const strokes = [...container.querySelectorAll<SVGPathElement>('.chart-series-stroke')];
    expect(strokes.map((path) => path.style.stroke)).toEqual([
      'var(--chart-1, var(--accent))',
      'var(--chart-2, var(--accent))',
      'var(--chart-3, var(--accent))',
    ]);
  });
});

describe('a smooth line', () => {
  const rows = [
    { key: '2026-01', value: 1 },
    { key: '2026-02', value: 5 },
    { key: '2026-03', value: 2 },
    { key: '2026-04', value: 8 },
  ];
  test('is drawn with cubic segments, and a straight one with none', () => {
    const smooth = render(<LineChart rows={rows} say={money} wide={600} smooth />);
    expect(smooth.container.querySelector('.chart-stroke')!.getAttribute('d')).toContain('C');
    cleanup();
    const straight = render(<LineChart rows={rows} say={money} wide={600} />);
    expect(straight.container.querySelector('.chart-stroke')!.getAttribute('d')).not.toContain('C');
  });
});

describe('categories that carry a tone (a state)', () => {
  const states = [
    { key: 'open', value: 5 },
    { key: 'on_hold', value: 3 },
    { key: 'closed', value: 2 },
  ];
  const tones: Record<string, string> = { open: 'info', on_hold: 'warn', closed: 'neutral' };

  test("bars wear the ink their state's dot wears, and keep the look's hue where a category has no tone", () => {
    const { container } = render(<BarChart rows={states} wide={600} tone={(key) => tones[String(key)]} />);
    const bars = [...container.querySelectorAll<SVGRectElement>('.chart-bar')];
    expect(bars.map((bar) => bar.classList.contains('is-toned'))).toEqual([true, true, true]);
    expect(bars.map((bar) => bar.style.getPropertyValue('--bar-ink'))).toEqual([
      'var(--status-info)',
      'var(--status-warning)',
      'var(--ink-subtle)',
    ]);
    cleanup();
    const partial = render(<BarChart rows={states} wide={600} tone={(key) => (key === 'open' ? 'info' : undefined)} />);
    expect(partial.container.querySelector('.is-toned')).toBeNull();
  });

  test('a donut wears tones only where every slice has its own', () => {
    const { container } = render(<DonutChart rows={states} tone={(key) => tones[String(key)]} />);
    expect([...container.querySelectorAll<SVGCircleElement>('.chart-slice')].map((slice) => slice.style.stroke)).toEqual([
      'var(--status-info)',
      'var(--status-warning)',
      'var(--ink-subtle)',
    ]);
    cleanup();
    const shared = render(<DonutChart rows={states} tone={() => 'info'} />);
    expect(shared.container.querySelector<SVGCircleElement>('.chart-slice')!.style.stroke).toBe('var(--chart-1, var(--accent))');
  });
});

describe('the buckets a window cuts through', () => {
  const weeks = [
    { key: '2026-09-14', value: 4 },
    { key: '2026-09-21', value: 9 },
    { key: '2026-09-28', value: 8 },
    { key: '2026-10-05', value: 7 },
    { key: '2026-10-12', value: 2 },
  ];
  const partial = { keys: new Set(['2026-09-14', '2026-10-12']), unit: 'week' as const };

  test('a short first week and a week still in hand are drawn and named as partial bars, the whole ones are not', () => {
    const { container } = render(<BarChart rows={weeks} say={money} wide={600} partial={partial} />);
    const bars = [...container.querySelectorAll('.chart-bar')];
    expect(bars.map((bar) => bar.classList.contains('is-partial'))).toEqual([true, false, false, false, true]);
    expect(bars[0].querySelector('title')!.textContent).toMatch(/\(partial week\): \$4$/);
    expect(bars[1].querySelector('title')!.textContent).not.toMatch(/partial/);
    // The table assistive technology reads says it too.
    expect(container.querySelectorAll('.chart-data tr')[4].textContent).toMatch(/partial week/);
  });

  test('a line is dashed to and from a partial point and solid through the whole ones', () => {
    const { container } = render(<LineChart rows={weeks} say={money} wide={600} partial={partial} />);
    expect(container.querySelectorAll('.chart-stroke:not(.is-partial)')).toHaveLength(1);
    expect(container.querySelectorAll('.chart-stroke.is-partial')).toHaveLength(2);
    expect([...container.querySelectorAll('.chart-dot')].map((dot) => dot.classList.contains('is-partial'))).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
  });

  test('with no partial bucket nothing changes', () => {
    const { container } = render(<LineChart rows={weeks} say={money} wide={600} />);
    expect(container.querySelectorAll('.is-partial')).toHaveLength(0);
  });
});

describe('a stacked chart narrower than its readout', () => {
  /* The readout is one line of an SVG and cannot wrap: on a phone it ran off the plot's left edge. */
  test('says the parts that hold something, then the total, and never more than the plot is wide', () => {
    const series = ['Wedding', 'Conference', 'Gala', 'Launch', 'Workshop', 'Party'].map((label) => ({ key: label.toLowerCase(), label }));
    const rows = [{ key: '2027-02', values: { wedding: 0, conference: 34950, gala: 9300, launch: 0, workshop: 0, party: 17350 } }];
    const said = (wide: number) => {
      const { container } = render(<StackedColumns rows={rows} series={series} say={money} wide={wide} />);
      const text = container.querySelector('.chart-bar-tip text')!.textContent!;
      cleanup();
      return text;
    };
    expect(said(1200)).toContain('Wedding $0');
    expect(said(480)).toMatch(/Conference \S+ · Gala \S+ · Party \S+$/);
    expect(said(480)).not.toContain('Wedding');
    expect(said(250)).toMatch(/^[^·]+ · \$61600$/);
  });
});

describe('a measure as the shared chart rules read it', () => {
  /* The dashboard's charts and the page charts read a value by one rule now (@mistriwork/ui/charts/core.js). Each of
     these is a case where the dashboard's own copy said something else. */
  const rowsOf = (container: HTMLElement) =>
    [...container.querySelectorAll('table.chart-data tbody tr')].map((tr) => [...tr.children].map((cell) => cell.textContent));

  test('a group with no measure is no bar, not a bar at zero', () => {
    const { container } = render(
      <BarChart
        rows={[
          { key: 'Won', value: 4 },
          { key: 'Lost', value: null },
          { key: 'Open', value: '' },
          { key: 'Held', value: 0 },
        ]}
      />,
    );
    expect(container.querySelectorAll('.chart-bar')).toHaveLength(2);
    expect(rowsOf(container)).toEqual([
      ['Won', '4'],
      ['Held', '0'],
    ]);
  });

  test('a period nothing was measured in is still a point at zero between its neighbours', () => {
    const { container } = render(
      <LineChart
        rows={[
          { key: '2026-01', value: 3 },
          { key: '2026-02', value: null },
          { key: '2026-03', value: 5 },
        ]}
      />,
    );
    expect(rowsOf(container)).toEqual([
      ['Jan 2026', '3'],
      ['Feb 2026', '0'],
      ['Mar 2026', '5'],
    ]);
  });

  test('a count past 2^53 is said digit for digit by the bar, the line, the donut and the spark', () => {
    const big = '9007199254740993';
    const rows = [
      { key: 'a', value: big },
      { key: 'b', value: 2 },
    ];
    const bars = render(<BarChart rows={rows} />);
    expect(rowsOf(bars.container)[0]).toEqual(['a', big]);
    expect(bars.container.querySelector('.chart-bar title')).toHaveTextContent(`a: ${big}`);
    cleanup();
    const line = render(<LineChart rows={rows} />);
    expect(rowsOf(line.container)[0]).toEqual(['a', big]);
    expect(line.container.querySelector('svg')!.getAttribute('aria-label')).toContain(big);
    cleanup();
    const donut = render(<DonutChart rows={rows} />);
    expect(donut.container.querySelector('.chart-legend-value')).toHaveTextContent(big);
    cleanup();
    const spark = render(<Sparkline rows={rows} />);
    expect(spark.container.querySelector('svg')!.getAttribute('aria-label')).toContain(big);
  });

  test('a series too long to spread into Math.max still draws', () => {
    const long = Array.from({ length: 200_000 }, (_, i) => ({ key: `k${i}`, value: i % 97 }));
    expect(() => render(<Sparkline rows={long} />)).not.toThrow();
  });
});

describe('a figure read again under the pointer', () => {
  /* A live dashboard, or a filter picked by the keyboard, brings fewer points while the pointer rests on the last. */
  const weeks = (count: number) => Array.from({ length: count }, (_, i) => ({ key: `2026-0${i + 1}`, value: 10 + i, series: 'Email' }));
  const shapes = {
    'a line': (rows: ReturnType<typeof weeks>) => (
      <LineChart rows={rows.map(({ key, value }) => ({ key, value }))} say={money} wide={600} />
    ),
    'lines by a second key': (rows: ReturnType<typeof weeks>) => <LineChart rows={rows} say={money} wide={600} />,
    bars: (rows: ReturnType<typeof weeks>) => <BarChart rows={rows} say={money} wide={600} />,
    'stacked columns': (rows: ReturnType<typeof weeks>) => (
      <StackedColumns
        rows={rows.map(({ key, value }) => ({ key, values: { mail: value } }))}
        series={[{ key: 'mail', label: 'Email' }]}
        say={money}
        wide={600}
      />
    ),
  };
  test.each(Object.entries(shapes))('%s of fewer points says nothing of the one that went', (_name, draw) => {
    const { container, rerender } = render(draw(weeks(6)));
    const svg = container.querySelector('svg')!;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 200 }) as DOMRect;
    fireEvent.pointerMove(svg, { clientX: 580 });
    expect(container.textContent).toContain('Jun');
    rerender(draw(weeks(3)));
    expect(container.textContent).not.toContain('Jun');
    expect(container.innerHTML).not.toMatch(/NaN|undefined/);
  });
});
