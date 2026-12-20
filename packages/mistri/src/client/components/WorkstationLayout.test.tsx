import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DescriptionList } from '@mistriwork/ui/primitives/display.js';
import { WorkstationLayout, classifyWorkstationDelta, parseSparklineSeries } from './WorkstationLayout.js';
import { holdAssistantDoor } from './assistantDoor.js';

afterEach(cleanup);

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
