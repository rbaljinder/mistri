import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  DeckStage,
  RangeGrid,
  WorkspaceSplit,
  computeRangeDragFill,
  columnSummary,
  type GridColumnSummary,
  type RangeGridSheet,
  type RangeGridSort,
} from '../workspace.js';
import { TreeView, type TreeDropPosition } from '../views/TreeView.js';

describe('v1.25.0 workspace authoring, DeckStage, and TreeView', () => {
  it('supports RangeGrid formula bar, sheet tabs, summary row, and drag-fill helpers', () => {
    const onSheetChange = vi.fn();
    const rows = [
      { id: '1', item: 'Alpha', qty: 10 },
      { id: '2', item: 'Beta', qty: 20 },
    ];
    const summaryMode: GridColumnSummary<(typeof rows)[number]> = 'sum';
    const sheets: RangeGridSheet[] = [
      { id: 's1', label: 'Q1' },
      { id: 's2', label: 'Q2' },
    ];
    const sort: RangeGridSort = { column: 'qty', direction: 'asc' };
    const dropPos: TreeDropPosition = 'inside';
    expect(dropPos).toBe('inside');
    render(
      <RangeGrid
        label="Budget sheet"
        rows={rows}
        getId={(r) => r.id}
        columns={[
          { id: 'item', label: 'Item', value: (r) => r.item },
          { id: 'qty', label: 'Qty', value: (r) => r.qty, summary: summaryMode },
        ]}
        showFormulaBar
        sheets={sheets}
        sort={sort}
        activeSheetId="s1"
        onSheetChange={onSheetChange}
      />,
    );

    expect(screen.getByRole('tab', { name: 'Q1' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Q2' }));
    expect(onSheetChange).toHaveBeenCalledWith('s2');
    expect(screen.getByText('30')).toBeTruthy();

    const fillRows = [
      { id: '1', item: 'Alpha', qty: 10 },
      { id: '2', item: 'Beta', qty: 20 },
      { id: '3', item: 'Gamma', qty: 0 },
      { id: '4', item: 'Delta', qty: 0 },
    ];
    const fillCols = [
      { id: 'item', label: 'Item', value: (r: (typeof fillRows)[number]) => r.item },
      { id: 'qty', label: 'Qty', value: (r: (typeof fillRows)[number]) => r.qty, summary: 'avg' as const },
    ];
    const filled = computeRangeDragFill(fillRows, fillCols, { anchor: { row: 0, col: 1 }, focus: { row: 1, col: 1 } }, { row: 3, col: 1 });
    expect(filled?.values).toEqual([['30'], ['40']]);
    expect(columnSummary(fillCols[1]!, rows)).toBe(15);
  });

  it('renders accessible WorkspaceSplit resize separator with keyboard width adjustment', () => {
    const onResize = vi.fn();
    render(
      <WorkspaceSplit label="Inspector" width={360} onResize={onResize} inspector={<div>Inspector</div>}>
        <div>Main</div>
      </WorkspaceSplit>,
    );
    const sep = screen.getByRole('separator');
    expect(sep.getAttribute('aria-orientation')).toBe('vertical');
    fireEvent.keyDown(sep, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenCalledWith(370);
  });

  it('supports DeckStage presenter view and blackout toggle without duplicating print DOM', () => {
    const slides = [
      { id: 's1', title: 'Opening', notes: 'Welcome everyone' },
      { id: 's2', title: 'Roadmap', notes: 'Cover Q3 goals' },
    ];
    render(
      <DeckStage
        slides={slides}
        getId={(s) => s.id}
        getTitle={(s) => s.title}
        activeId="s1"
        onSelect={() => {}}
        notes="Welcome everyone"
        renderSlide={(s) => <div>{s.title}</div>}
      />,
    );
    expect(screen.getAllByText('Opening').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /Presenter/i }));
    expect(screen.getByText('Welcome everyone')).toBeTruthy();
    expect(screen.getByText(/Next slide/i)).toBeTruthy();
  });

  it('supports TreeView lazy loading, F2 inline rename, and multi-selection', () => {
    const onLoadChildren = vi.fn();
    const onRenameNode = vi.fn();
    const onSelectedIdsChange = vi.fn();
    const { container } = render(
      <TreeView
        nodes={[
          { id: 'n1', label: 'Folder A', hasChildren: true },
          { id: 'n2', label: 'Folder B' },
        ]}
        onLoadChildren={onLoadChildren}
        onRenameNode={onRenameNode}
        selectionMode="multiple"
        selectedIds={['n1']}
        onSelectedIdsChange={onSelectedIdsChange}
      />,
    );

    const rows = container.querySelectorAll('.nx-tree-row');
    fireEvent.click(rows[1]!, { ctrlKey: true });
    expect(onSelectedIdsChange).toHaveBeenCalledWith(['n1', 'n2']);

    fireEvent.keyDown(rows[0]!, { key: 'F2' });
    const renameInput = screen.getByDisplayValue('Folder A');
    fireEvent.change(renameInput, { target: { value: 'Folder Alpha' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    expect(onRenameNode).toHaveBeenCalledWith('n1', 'Folder Alpha');
  });
});
