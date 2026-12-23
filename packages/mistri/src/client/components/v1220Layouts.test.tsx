import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { PaneLayout } from './PaneLayout.js';
import { CompareMatrix, findBestIndices, rowHasDifference } from './CompareMatrix.js';
import { InboxLayout } from './InboxLayout.js';
import { DocsLayout, extractDocOutline } from './DocsLayout.js';
import { DocsTree } from './DocsTree.js';
import { DeckView } from './DeckView.js';
import { holdAssistantDoor } from './assistantDoor.js';

afterEach(() => {
  cleanup();
  delete document.body.dataset.shellLayout;
});

const VENDOR_TABLE: TableMeta = {
  id: 'vendor',
  name: 'vendor',
  schema: 'main',
  isView: false,
  columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'tier', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'annual_cost', type: 'REAL', nullable: false, primaryKey: false },
    { name: 'uptime_pct', type: 'REAL', nullable: false, primaryKey: false },
    { name: 'soc2', type: 'TEXT', nullable: true, primaryKey: false },
  ],
};

const SLIDE_TABLE: TableMeta = {
  id: 'slide',
  name: 'slide',
  schema: 'main',
  isView: false,
  columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'heading', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'eyebrow', type: 'TEXT', nullable: true, primaryKey: false },
    { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
    { name: 'notes', type: 'TEXT', nullable: true, primaryKey: false },
    { name: 'position', type: 'INTEGER', nullable: false, primaryKey: false },
    { name: 'arr', type: 'REAL', nullable: true, primaryKey: false },
  ],
};

const DOC_TABLE: TableMeta = {
  id: 'doc',
  name: 'doc',
  schema: 'main',
  isView: false,
  columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
    { name: 'parent_id', type: 'INTEGER', nullable: true, primaryKey: false },
    { name: 'status', type: 'TEXT', nullable: true, primaryKey: false },
  ],
};

describe('v1.22.0 Shell-First Layouts & Presentations', () => {
  test('PaneLayout supports multi-record tabs, context drawer switching, Escape close, and suppresses duplicate inner rail', () => {
    document.body.dataset.shellLayout = 'workstation';
    const onSelectTab = vi.fn();
    const onCloseDetail = vi.fn();

    const { container } = render(
      <PaneLayout
        sidebar={<div>Sidebar List</div>}
        main={<div>Main Inspector</div>}
        selected
        title="Doc A"
        rail={<div>Inner Rail</div>}
        sidebarLabel="List"
        mainLabel="Details"
        contextLabel="Context"
        emptyMessage="Select a record"
        recordTabs={[
          { id: '1', label: 'Doc A', active: true, onSelect: () => onSelectTab('1') },
          { id: '2', label: 'Doc B', active: false, onSelect: () => onSelectTab('2') },
        ]}
        onClose={onCloseDetail}
        contextTabs={[
          { id: 'outline', label: 'Outline' },
          { id: 'comments', label: 'Comments' },
        ]}
        renderContextTab={(tab) => <div>Drawer:{tab.id}</div>}
        labels={{
          showContext: 'Show context',
          hideContext: 'Hide context',
          close: 'Close',
          contextTabs: 'Context tabs',
          closeTab: 'Close tab',
        }}
      />,
    );

    // Inner rail is automatically suppressed when an app-level rail shell is active.
    expect(container.querySelector('.pane-rail')).toBeNull();
    expect(screen.getByText('Drawer:outline')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Comments' }));
    expect(screen.getByText('Drawer:comments')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Doc B' }));
    expect(onSelectTab).toHaveBeenCalledWith('2');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseDetail).toHaveBeenCalledTimes(1);
  });

  test('pinning a record adds it beside those shown, when a filter has taken away the ones pinned first', () => {
    const rows = [1, 2, 3, 4, 5].map((id) => ({ id, name: `Vendor ${id}` }));
    const at = (ids: number[]) => (
      <CompareMatrix
        table={VENDOR_TABLE}
        rows={rows.filter((row) => ids.includes(row.id))}
        spec={{ kind: 'compare', primary: 'name', maxPinned: 3, groups: [{ label: 'About', fields: ['name'] }] } as never}
      />
    );
    const heads = () => screen.getAllByRole('button', { name: /^Vendor \d$/ }).map((button) => button.textContent);
    const view = render(at([1, 2, 3, 4, 5]));
    expect(heads()).toEqual(['Vendor 1', 'Vendor 2', 'Vendor 3']);
    view.rerender(at([3, 4, 5]));
    expect(heads()).toEqual(['Vendor 3']);
    fireEvent.click(screen.getByRole('button', { name: /Pin/ }));
    expect(heads()).toEqual(['Vendor 3', 'Vendor 4']);
    // None of the pins left: the first records stand in, and one of those can be taken out.
    view.rerender(at([1, 2]));
    expect(heads()).toEqual(['Vendor 1', 'Vendor 2']);
    fireEvent.click(screen.getByRole('button', { name: 'Unpin Vendor 1' }));
    expect(heads()).toEqual(['Vendor 2']);
  });

  test('a pane let go by a touch the browser took over is not moved by the next one', () => {
    const { container } = render(
      <PaneLayout
        sidebar={<div>List</div>}
        main={<div>Record</div>}
        selected
        title="Doc A"
        sidebarLabel="List"
        mainLabel="Details"
        contextLabel="Context"
        emptyMessage="Select a record"
        resizable
        labels={{ showContext: 'Show', hideContext: 'Hide', close: 'Close', contextTabs: 'Tabs', closeTab: 'Close tab' }}
      />,
    );
    const width = () => container.querySelector<HTMLElement>('[style*="--pane-sidebar-w"]')!.style.getPropertyValue('--pane-sidebar-w');
    fireEvent.pointerDown(container.querySelector('.pane-resize-handle')!, { clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 130 });
    const held = width();
    fireEvent.pointerCancel(window);
    fireEvent.pointerMove(window, { clientX: 180 });
    expect(width()).toBe(held);
  });

  test('CompareMatrix computes best-in-row, highlights differences, toggles pinned columns, and triggers AI trade-off', () => {
    expect([...findBestIndices([120, 95, 140], 'min')]).toEqual([1]);
    expect([...findBestIndices(['99.9%', '99.99%', '99.5%'], 'max')]).toEqual([1]);
    expect([...findBestIndices([50, 50], 'max')]).toEqual([]);
    expect(rowHasDifference(['SOC 2', 'SOC 2'])).toBe(false);
    expect(rowHasDifference(['SOC 2', 'ISO 27001'])).toBe(true);

    const onOpenAssistant = vi.fn();
    const release = holdAssistantDoor(onOpenAssistant);
    try {
      render(
        <CompareMatrix
          table={VENDOR_TABLE}
          rows={[
            { id: 1, name: 'Vertex DB', tier: 'Enterprise', annual_cost: 42000, uptime_pct: 99.99, soc2: 'Type II' },
            { id: 2, name: 'Pulse Store', tier: 'Growth', annual_cost: 28000, uptime_pct: 99.9, soc2: 'Type II' },
          ]}
          spec={{
            kind: 'compare',
            primary: 'name',
            subtitle: 'tier',
            highlightDifferences: true,
            aiSummary: true,
            groups: [
              {
                label: 'Economics',
                fields: [
                  { field: 'annual_cost', best: 'min' },
                  { field: 'uptime_pct', best: 'max' },
                ],
              },
              { label: 'Compliance', fields: ['soc2'] },
            ],
          }}
        />,
      );

      expect(screen.getByText('Vertex DB')).toBeTruthy();
      expect(screen.getByText('Pulse Store')).toBeTruthy();
      expect(screen.getAllByText('Best').length).toBeGreaterThanOrEqual(2);

      fireEvent.click(screen.getByRole('button', { name: 'Compare with AI' }));
      expect(onOpenAssistant).toHaveBeenCalledWith({
        text: 'Compare Vertex DB and Pulse Store. What are the trade-offs?',
        mode: 'sidebar',
      });
    } finally {
      release();
    }
  });

  test('CompareMatrix promises no AI comparison where there is no assistant to make it', () => {
    render(
      <CompareMatrix
        table={VENDOR_TABLE}
        rows={[
          { id: 1, name: 'Vertex DB', tier: 'Enterprise' },
          { id: 2, name: 'Pulse Store', tier: 'Growth' },
        ]}
        spec={{ kind: 'compare', primary: 'name', aiSummary: true, groups: [{ label: 'Plan', fields: ['tier'] }] }}
      />,
    );
    expect(document.querySelector('.cmp-ai-banner')).toBeNull();
  });

  test('InboxLayout submits replies via onReply, preserves draft on failure, and omits stub composer without onReply', async () => {
    const onOpenAssistant = vi.fn();
    const onReply = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce(undefined);
    const release = holdAssistantDoor(onOpenAssistant);
    try {
      render(
        <InboxLayout
          list={<div>Thread List</div>}
          detail={<div>Thread Body</div>}
          contextBody={<div>Customer Metadata</div>}
          record={{ id: 7, sender: 'Ada Lovelace', priority: 'High' }}
          onReply={onReply}
          selected
          detailTitle="Billing invoice mismatch"
          recordRef={{ table: 'thread', id: 7, label: 'Billing invoice mismatch' }}
          inbox={{ sender: 'sender', priority: 'priority', askAi: true, contextFields: ['owner'] }}
        />,
      );

      expect(screen.getByText('Thread List')).toBeTruthy();
      expect(screen.getByText('Thread Body')).toBeTruthy();
      expect(screen.getByText('Customer Metadata')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));
      expect(onOpenAssistant).toHaveBeenCalledWith({ about: { table: 'thread', id: 7 }, mode: 'sidebar' });

      const input = screen.getByRole('textbox') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: 'Checking invoice #7 now.' } });
      fireEvent.click(screen.getByRole('button', { name: /send reply/i }));
      await screen.findByRole('alert');
      expect(input.value).toBe('Checking invoice #7 now.');

      fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
      await vi.waitFor(() => expect(input.value).toBe(''));
      expect(onReply).toHaveBeenCalledTimes(2);
      expect(onReply).toHaveBeenLastCalledWith('Checking invoice #7 now.');
    } finally {
      release();
    }
  });

  test('DocsLayout extracts h1-h4 HTML & Markdown headings and renders interactive Comments tab', async () => {
    expect(extractDocOutline('<h1>Overview</h1><h2>Rollout Plan</h2><h4>Details</h4>')).toEqual([
      { level: 1, text: 'Overview' },
      { level: 2, text: 'Rollout Plan' },
      { level: 4, text: 'Details' },
    ]);
    expect(extractDocOutline('# Architecture\n### Phase 2\n#### Substep')).toEqual([
      { level: 1, text: 'Architecture' },
      { level: 3, text: 'Phase 2' },
      { level: 4, text: 'Substep' },
    ]);

    const layout = (comments?: ReactNode) => (
      <DocsLayout
        list={
          <DocsTree
            table={DOC_TABLE}
            rows={[
              { id: 1, title: 'Engineering Handbook', parent_id: null, status: 'published' },
              { id: 2, title: 'Onboarding Guide', parent_id: 1, status: 'draft' },
            ]}
            docs={{ body: 'body', parent: 'parent_id', status: 'status' }}
          />
        }
        detail={<div>Editorial Document Canvas</div>}
        selected
        detailTitle="Engineering Handbook"
        bodySource={'# Architecture\n## Storage Engine\n#### WAL Checkpoints'}
        commentsContent={comments}
        record={{ status: 'published', owner: 'Ada Lovelace', updated_at: null }}
        docs={{ body: 'body', status: 'status', owner: 'owner', updatedAt: 'updated_at', drawer: ['outline', 'comments', 'assistant'] }}
      />
    );
    const view = render(layout(<p>Looks sharp!</p>));

    expect(screen.getAllByText('Engineering Handbook').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Onboarding Guide')).toBeTruthy();
    expect(screen.getByText('Architecture')).toBeTruthy();
    expect(screen.getByText('Storage Engine')).toBeTruthy();
    expect(screen.getByText('WAL Checkpoints')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /comments/i }));
    expect(screen.getByText('Looks sharp!')).toBeTruthy();

    // Its status and owner stand under the title; a date it does not have is not said.
    expect(document.querySelector('.docs-meta')?.textContent).toBe('publishedOwnerAda Lovelace');
    // A tab with nothing behind it is not offered.
    view.rerender(layout());
    expect(screen.queryByRole('tab', { name: /comments/i })).toBeNull();
  });

  test('a search holds the document tree open: a fold pressed meanwhile folds nothing, then or after', () => {
    render(
      <DocsTree
        table={DOC_TABLE}
        rows={[
          { id: 1, title: 'Engineering Handbook', parent_id: null },
          { id: 2, title: 'Onboarding Guide', parent_id: 1 },
        ]}
        docs={{ body: 'body', parent: 'parent_id' }}
        searchable
      />,
    );
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'onboarding' } });
    const parent = screen.getByText('Engineering Handbook').closest('button')!;
    fireEvent.keyDown(parent, { key: 'ArrowLeft' });
    fireEvent.click(screen.getByRole('button', { name: /Toggle.*Engineering Handbook/ }));
    fireEvent.keyDown(parent, { key: 'ArrowLeft' });
    expect(screen.getByText('Onboarding Guide')).toBeTruthy();
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByText('Onboarding Guide')).toBeTruthy();
    // With no search the same key folds it.
    fireEvent.keyDown(screen.getByText('Engineering Handbook').closest('button')!, { key: 'ArrowLeft' });
    expect(screen.queryByText('Onboarding Guide')).toBeNull();
  });

  test('DeckView orders slides, steps with keyboard arrows, displays KPI cards, and toggles Present mode', () => {
    render(
      <DeckView
        table={SLIDE_TABLE}
        rows={[
          {
            id: 2,
            heading: 'Q4 Unit Economics',
            eyebrow: 'Financials',
            body: 'Gross margin reached 81%.',
            notes: 'Highlight cloud savings.',
            position: 2,
            arr: 18500000,
          },
          {
            id: 1,
            heading: 'Executive Summary',
            eyebrow: 'Q4 Board Deck',
            body: 'Net retention at 128%.',
            notes: 'Open with customer wins.',
            position: 1,
            arr: 14200000,
          },
        ]}
        spec={{
          kind: 'deck',
          title: 'heading',
          subtitle: 'eyebrow',
          body: 'body',
          notes: 'notes',
          order: 'position',
          metrics: ['arr'],
          present: true,
        }}
      />,
    );

    // Ordered by position: slide 1 is active first.
    expect(screen.getAllByText('Executive Summary').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Open with customer wins.')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByText('Gross margin reached 81%.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Present' }));
    expect(screen.getByRole('button', { name: 'Exit presentation' })).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Present' })).toBeTruthy();
  });

  test('storefront shell layout defaults placement to top and respects explicit side placement', async () => {
    const { shellPlacement } = await import('../appTheme.js');
    expect(shellPlacement({ ui: { shell: { layout: 'storefront' } } })).toBe('top');
    expect(shellPlacement({ ui: { shell: { layout: 'storefront', placement: 'side' } } })).toBe('side');
    expect(shellPlacement({ ui: { shell: { layout: 'workstation' } } })).toBeUndefined();
  });
});
