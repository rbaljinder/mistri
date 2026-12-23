import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DescriptionList } from '@mistriwork/ui/primitives/display.js';
import { WorkstationLayout, classifyWorkstationDelta, parseSparklineSeries, parseTrend, rangesOf } from './WorkstationLayout.js';
import { holdAssistantDoor } from './assistantDoor.js';

const COMPANY = {
  id: 'company',
  name: 'company',
  columns: [
    { name: 'id', type: 'INTEGER', primaryKey: true },
    { name: 'price', type: 'REAL' },
    { name: 'trend', type: 'TEXT' },
    { name: 'rating', type: 'TEXT' },
    { name: 'headcount', type: 'INTEGER' },
    { name: 'raised', type: 'REAL' },
  ],
};
/* What the App says of its columns: a price in euros, and a `hold` it calls neutral. */
const RULES: Record<string, object> = {
  price: { format: 'money', currency: 'EUR' },
  raised: { format: 'money', currency: 'EUR' },
  rating: { tone: { hold: 'neutral' }, humanize: true },
};
vi.mock('@mistriwork/kit/client/core.js', async (original) => ({
  ...(await original<object>()),
  findTable: (id: string) => (id === 'company' ? COMPANY : undefined),
  columnDisplay: (_table: string, column: string) => RULES[column] ?? null,
  columnLabel: (_table: string, column: string) => (column === 'trend' ? 'Closing price' : null),
}));
const REF = { table: 'company', id: 42, label: 'Meridian Semi' };

afterEach(() => {
  cleanup();
  // The panes keep their widths and their open tab in the browser, and the next case would start from them.
  localStorage.clear();
});

describe('WorkstationLayout & rich DescriptionList (v1.21.0)', () => {
  test('parses sparkline series and classifies signed deltas', () => {
    expect(parseSparklineSeries([10, 12.5, '14', Number.NaN])).toEqual([10, 12.5, 14]);
    expect(parseSparklineSeries('[100, 104, 108]')).toEqual([100, 104, 108]);
    expect(parseSparklineSeries('12, 15, 11')).toEqual([12, 15, 11]);
    expect(parseSparklineSeries('')).toEqual([]);
    expect(classifyWorkstationDelta(2.4)).toBe('positive');
    expect(classifyWorkstationDelta('-1.8%')).toBe('negative');
    expect(classifyWorkstationDelta(0)).toBe('neutral');
  });

  const desk = (record: Record<string, unknown>, detailFields?: string[]) => (
    <WorkstationLayout
      list={<div />}
      detail={<div />}
      selected
      detailTitle="Meridian Semi"
      recordRef={REF}
      record={record}
      rowBadge="rating"
      detailFields={detailFields}
      workstation={{ metric: 'price', sparkline: 'trend' }}
    />
  );

  test('the trend runs over its own readings, in the App\u2019s words and money', () => {
    const { container } = render(desk({ price: 184.4, trend: '168,171,170,175,179,181,184.4' }));
    const levels = [...container.querySelectorAll('.ws-chart-card [data-axis="left"]')].map((level) => level.textContent);
    expect(levels).toEqual(['€165.00', '€170.00', '€175.00', '€180.00', '€185.00']);
    expect(container.querySelector('.ws-chart-card .nx-chart-area')).toBeNull();
    expect(container.querySelector('.ws-chart-card .ws-section-kicker')?.textContent).toBe('Closing price');
    expect(container.querySelector('.ws-hero-metric')?.textContent).toBe('€184.40');
  });

  test('a trend is ranged over only where it is dated, and only by spans it holds', () => {
    expect(rangesOf(parseTrend('1,2,3,4,5'))).toEqual([]);
    const weekly = parseTrend(
      JSON.stringify(
        Array.from({ length: 20 }, (_, week) => ({ date: new Date(Date.UTC(2026, 0, 2 + week * 7)).toISOString(), value: week })),
      ),
    );
    // Nineteen weeks: a month and a quarter are shorter than it, and a year is not.
    expect(rangesOf(weekly)).toEqual(['week', 'month', 'quarter']);
    // One reading with no day, and there is no calendar to count back over.
    expect(parseTrend('[{"date":"2026-01-01","value":1},{"value":2}]')).toEqual([{ value: 1 }, { value: 2 }]);
    // A reading left blank is no reading, rather than a fall to zero.
    expect(parseTrend('4,,6').map((point) => point.value)).toEqual([4, 6]);

    const { container } = render(desk({ trend: '1,2,3' }));
    expect(screen.queryByRole('group')).toBeNull();
    expect(container.querySelector('.ws-chart-card')?.hasAttribute('data-dated')).toBe(false);
  });

  test('a status keeps the tone the App gave it, and a figure the App\u2019s format, however long', () => {
    const { container } = render(desk({ rating: 'hold', headcount: 1200, raised: '48200000000' }, ['rating', 'headcount', 'raised']));
    expect(container.querySelector('.ws-hero-name-row [data-tone="warn"]')).toBeNull();
    expect(screen.getAllByText('Hold').length).toBe(1);
    const figures = [...container.querySelectorAll('.ws-kpi-card')].map((card) => card.textContent);
    expect(figures).toEqual(['Headcount1,200', 'Raised€48.2B']);
  });

  test('renders 3-pane workstation with rail, AI field badges, Ask AI CTA, and collapsible tabbed context pane', () => {
    const onOpenAssistant = vi.fn();
    const release = holdAssistantDoor(onOpenAssistant);
    try {
      render(
        <WorkstationLayout
          list={<div>Watchlist Sidebar</div>}
          detail={<div>Inspector Body</div>}
          selected
          detailTitle="Meridian Semi"
          recordRef={{ table: 'company', id: 42, label: 'Meridian Semi' }}
          workstation={{
            rail: true,
            askAi: true,
            aiFields: ['ai_thesis', 'risk_summary'],
            contextPane: {
              defaultTab: 'activity',
              tabs: [
                { id: 'activity', label: 'Activity', kind: 'activity' },
                { id: 'notes', label: 'Notes', kind: 'fields', fields: ['ai_thesis'] },
                { id: 'assistant', label: 'AI', kind: 'assistant' },
              ],
            },
          }}
          renderContextTab={(tab) => <div>Panel:{tab.id}</div>}
        />,
      );

      expect(screen.getByText('Watchlist Sidebar')).toBeTruthy();
      expect(screen.getByText('Inspector Body')).toBeTruthy();
      expect(screen.getByText('Panel:activity')).toBeTruthy();
      expect(screen.getByText('Thesis')).toBeTruthy();

      fireEvent.click(screen.getByRole('tab', { name: 'Notes' }));
      expect(screen.getByText('Panel:notes')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Ask AI Assistant' }));
      expect(onOpenAssistant).toHaveBeenCalledWith({ about: { table: 'company', id: 42 }, mode: 'sidebar' });

      fireEvent.click(screen.getAllByRole('button', { name: 'Hide context pane' })[0]!);
      expect(screen.queryByRole('tablist')).toBeNull();
    } finally {
      release();
    }
  });

  test('DescriptionList renders rich cell metadata (AI badge, safe links, badges, tabular tone, copy)', () => {
    const { container } = render(
      <DescriptionList
        variant="grid"
        density="workstation"
        columns={2}
        items={[
          { id: 'cap', label: 'Market Cap', value: '$42.8B', tabular: true, tone: 'good' },
          { id: 'thesis', label: 'AI Thesis', value: 'Expanding gross margin', ai: true },
          { id: 'site', label: 'Filings', value: 'SEC 10-K', href: 'https://example.com/10k', copyable: true },
        ]}
      />,
    );
    const dl = container.querySelector('dl.nx-dl');
    expect(dl?.getAttribute('data-variant')).toBe('grid');
    expect(dl?.getAttribute('data-density')).toBe('workstation');
    expect(screen.getByText('AI')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'SEC 10-K' });
    expect(link.getAttribute('href')).toBe('https://example.com/10k');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
