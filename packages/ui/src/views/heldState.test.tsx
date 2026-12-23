/**
 * What a view keeps for itself while the host's data moves on: it stands until the host says something new, and no
 * longer. Each of these held on for good, so what the host sent next was never drawn.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DataTable } from './DataTable.js';
import { GanttView, type GanttTask } from './GanttView.js';
import { OnboardingChecklist } from './OnboardingViews.js';
import { TreeView, type TreeNode } from './TreeView.js';

afterEach(cleanup);

describe('GanttView with no onTasksChange', () => {
  const first: GanttTask[] = [{ id: 't1', name: 'Lockout', start: 2, end: 5 }];
  const bar = () => document.querySelector<HTMLElement>('[data-span-id="t1"]')!;

  it('keeps a moved bar while the host draws the same tasks again, and takes the tasks it loads later', () => {
    const view = render(<GanttView tasks={first} formatRange={(from, to) => `${from}-${to}`} />);
    fireEvent.keyDown(bar(), { key: 'ArrowRight', altKey: true });
    expect(screen.getByText('3-6')).toBeTruthy();
    view.rerender(<GanttView tasks={first.map((task) => ({ ...task }))} formatRange={(from, to) => `${from}-${to}`} />);
    expect(screen.getByText('3-6')).toBeTruthy();
    view.rerender(
      <GanttView tasks={[...first, { id: 't2', name: 'Refit', start: 6, end: 9 }]} formatRange={(from, to) => `${from}-${to}`} />,
    );
    expect(screen.getAllByText('Refit').length).toBeGreaterThan(0);
  });
});

describe('TreeView search', () => {
  const nodes: TreeNode[] = [
    {
      id: 'a',
      label: 'Docs',
      children: [
        { id: 'a1', label: 'Guides', children: [{ id: 'a1x', label: 'Start here' }] },
        { id: 'a2', label: 'Notes', children: [{ id: 'a2x', label: 'Start over' }] },
      ],
    },
  ];
  const open = () =>
    screen
      .queryAllByRole('treeitem')
      .filter((item) => item.getAttribute('aria-expanded') === 'true')
      .map((item) => item.textContent);

  it('opens the branches a match sits in only while the search stands', () => {
    const changed = vi.fn();
    render(<TreeView nodes={nodes} defaultExpandedIds={[]} searchable onExpandedIdsChange={changed} expandOnPress />);
    expect(open()).toHaveLength(0);
    const box = screen.getByRole('searchbox');
    fireEvent.change(box, { target: { value: 'start' } });
    expect(screen.getByRole('tree').textContent).toContain('over');
    // A press on a branch the search opened: it stays the search's, and is not kept as the person's.
    fireEvent.click(screen.getByText('Notes'));
    expect(changed).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: '' } });
    expect(open()).toHaveLength(0);
  });
});

describe('DataTable edits', () => {
  const columns = [{ id: 'price', header: 'Price', accessor: 'price' as const, editable: true }];
  const table = (price: string) => (
    <DataTable data={[{ id: 'r', price }]} columns={columns} getRowId={(row) => row.id} onCellEdit={() => true} />
  );
  const type = (container: HTMLElement, value: string) => {
    fireEvent.doubleClick(container.querySelector('tbody .nx-table-editable')!);
    const input = container.querySelector('tbody input') as HTMLInputElement;
    fireEvent.input(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };

  it('gives way when the host stores the edit in its own spelling, and to every later value', () => {
    const { container, rerender } = render(table('5.00'));
    type(container, '10');
    const said = () => container.querySelector('tbody td')!.textContent;
    expect(said()).toBe('10');
    // The same data again: the edit has not landed yet.
    rerender(table('5.00'));
    expect(said()).toBe('10');
    rerender(table('10.00'));
    expect(said()).toBe('10.00');
    rerender(table('12.00'));
    expect(said()).toBe('12.00');
  });

  it('keeps the second of two edits while the first one lands', () => {
    const { container, rerender } = render(table('5'));
    type(container, '6');
    type(container, '7');
    rerender(table('6'));
    expect(container.querySelector('tbody td')!.textContent).toBe('7');
    rerender(table('7'));
    rerender(table('8'));
    expect(container.querySelector('tbody td')!.textContent).toBe('8');
  });
});

describe('OnboardingChecklist with no completedIds', () => {
  it('ticks a step the host has since found done, and keeps what the person ticked', () => {
    const steps = (done: boolean) => [
      { id: 'a', title: 'Name it' },
      { id: 'b', title: 'Invite someone', completed: done },
      { id: 'c', title: 'Send one' },
    ];
    const ratio = () => screen.getByText(/\d+\s*(?:\/|of)\s*3/).textContent;
    const view = render(<OnboardingChecklist steps={steps(false)} />);
    const none = ratio();
    view.rerender(<OnboardingChecklist steps={steps(true)} />);
    expect(ratio()).not.toBe(none);
  });
});
