import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppShell, PageHeader } from './AppShell.js';
import { KanbanBoard } from './KanbanBoard.js';

afterEach(cleanup);
const columns = [
  { id: 'new', title: 'New' },
  { id: 'done', title: 'Done' },
];
const cards = [
  { id: 'a', title: 'Design', code: 'D-1', tags: [{ label: 'Art' }], metric: 3, dueDate: 'Dec 16', assignee: { name: 'Ana Smith' } },
];
const lanes = { new: ['a'], done: [] };
const base = { columns, cards, value: lanes };
const settle = () =>
  act(async () => {
    await Promise.resolve();
  });

it('keeps the standard grip, fields and click behavior when extending a card', () => {
  const open = vi.fn();
  const detail = { ...cards[0]!, cover: <img alt="Design draft" src="/draft.png" />, metadata: <button>Comments</button> };
  const view = render(<KanbanBoard {...base} cards={[detail]} cardLayout="detailed" onCardClick={open} />);
  expect(view.getAllByRole('button', { name: 'Move D-1 Design' })).toHaveLength(1);
  expect(view.getByAltText('Design draft')).toBeTruthy();
  expect(view.container.querySelector('.nx-kanban-card-metric')?.textContent).toBe('3');
  for (const name of ['Art', 'D-1', 'AS', 'Dec 16']) expect(view.getByText(name)).toBeTruthy();
  fireEvent.click(view.getByText('Comments'));
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(view.getByText('Design'));
  expect(open).toHaveBeenCalledTimes(1);
  view.rerender(<KanbanBoard {...base} cards={[detail]} renderCard={() => 'Override'} />);
  expect(view.queryByAltText('Design draft')).toBeNull();
  expect(view.getByText('Override')).toBeTruthy();
});

it('keeps detailed tags above the footer without adding empty flex items', () => {
  const card = { id: 'a', title: 'Design', tags: [{ label: 'Art' }] };
  const assignee = { name: 'Ana Smith' };
  const view = render(<KanbanBoard {...base} cardLayout="detailed" cards={[card]} />);
  const bottom = () => view.container.querySelector('.nx-kanban-card-bottom');
  expect(bottom()).toBeNull();
  for (const extra of [{ assignee }, { metadata: 'Comments' }, { assignee, metadata: 'Comments' }]) {
    view.rerender(<KanbanBoard {...base} cardLayout="detailed" cards={[{ ...card, ...extra }]} />);
    expect(bottom()).toBeTruthy();
    expect(bottom()!.querySelector('.nx-kanban-card-tags')).toBeNull();
    expect(view.getAllByText('Art')).toHaveLength(1);
  }
  view.rerender(<KanbanBoard {...base} cardLayout="detailed" cards={[{ ...card, metric: 0 }]} />);
  expect(bottom()!.textContent).toBe('0');
  view.rerender(<KanbanBoard {...base} cardLayout="detailed" cards={[{ ...card, dueDate: 'Dec 16' }]} />);
  expect(bottom()!.textContent).toBe('Dec 16');
  view.rerender(<KanbanBoard {...base} cards={[card]} />);
  expect(bottom()!.textContent).toBe('Art');
});

it('allows one host submission in flight and accepts only the canonical card', async () => {
  let resolve!: (ok: boolean) => void;
  const pending = new Promise<boolean>((done) => {
    resolve = done;
  });
  const create = vi.fn(() => pending);
  const notify = vi.fn();
  const props = { ...base, onCreateRequest: create, onCreateCard: notify };
  const view = render(<KanbanBoard {...props} />);
  fireEvent.click(view.getByLabelText('Add item to Done'));
  const input = view.getByLabelText('Card title') as HTMLInputElement;
  fireEvent.change(input, { target: { value: '  Review  ' } });
  fireEvent.submit(input.form!);
  fireEvent.submit(input.form!);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith('done', 'Review');
  expect(input.readOnly).toBe(true);
  expect(view.container.querySelectorAll('[data-slot="transfer-item"]')).toHaveLength(1);
  resolve(true);
  await settle();
  expect(view.queryByLabelText('Card title')).toBeNull();
  view.rerender(
    <KanbanBoard {...props} cards={[...cards, { id: 'b', code: 'D-2', title: 'Review' }]} value={{ new: ['a'], done: ['b'] }} />,
  );
  expect(view.getAllByText('Review')).toHaveLength(1);
  expect(view.container.querySelectorAll('[data-slot="transfer-item"]')).toHaveLength(2);
  expect(notify).not.toHaveBeenCalled();
  view.rerender(<KanbanBoard {...props} />);
  expect(view.queryByText('Review')).toBeNull();
});

it('keeps rejected drafts editable, announces errors and retries without phantom cards', async () => {
  const create = vi.fn().mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce(false).mockResolvedValue(true);
  const view = render(<KanbanBoard {...base} onCreateRequest={create} words={{ createError: 'Please retry' }} />);
  fireEvent.click(view.getByLabelText('Add item to New'));
  const input = view.getByLabelText('Card title') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'Review' } });
  for (let n = 0; n < 2; n++) {
    fireEvent.submit(input.form!);
    await settle();
    expect(view.getByRole('alert').textContent).toBe('Please retry');
    expect(input.value).toBe('Review');
    expect(input.readOnly).toBe(false);
    expect(view.queryByText('Review')).toBeNull();
  }
  fireEvent.change(input, { target: { value: 'Review again' } });
  fireEvent.submit(input.form!);
  await settle();
  expect(view.queryByRole('alert')).toBeNull();
  expect(view.queryByLabelText('Card title')).toBeNull();
  expect(create).toHaveBeenLastCalledWith('new', 'Review again');
});

it('keeps local quick-add and WIP limits for existing boards', () => {
  const notify = vi.fn();
  const view = render(<KanbanBoard cards={[]} columns={[{ id: 'new', title: 'New', wipLimit: 1 }]} onCreateCard={notify} />);
  fireEvent.click(view.getByLabelText('Add item to New'));
  const input = view.getByLabelText('Card title') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'Test' } });
  fireEvent.submit(input.form!);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(view.getByText('Test')).toBeTruthy();
  expect((view.getByLabelText('Add item to New') as HTMLButtonElement).disabled).toBe(true);
});

it('keeps trailing actions outside arrow navigation and the default layout opt-in', () => {
  const view = render(
    <AppShell sidebarProps={{}}>
      <PageHeader
        title="Work"
        tabs={[
          { id: 'a', label: 'Board' },
          { id: 'b', label: 'List' },
        ]}
        tabActions={<button>Filter</button>}
      />
    </AppShell>,
  );
  expect(view.getByRole('tablist').contains(view.getByText('Filter'))).toBe(false);
  const last = view.getByRole('tab', { name: 'List' });
  last.focus();
  fireEvent.keyDown(last, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(view.getByRole('tab', { name: 'Board' }));
  expect(view.container.querySelector('[data-layout="workspace"]')).toBeNull();
});

it('shows only the main actions when the header has no tabs', () => {
  const props = { title: 'Work', actions: <button>Create</button>, tabActions: <button>Filter</button> };
  const view = render(<PageHeader {...props} />);
  expect(view.queryByText('Filter')).toBeNull();
  view.rerender(<PageHeader {...props} tabs={[]} />);
  expect(view.queryByText('Filter')).toBeNull();
  expect(view.queryByRole('tablist')).toBeNull();
  expect(view.getByRole('button', { name: 'Create' })).toBeTruthy();
});

it('distinguishes palette categories from status badges', () => {
  const tags = [
    { label: 'Illustration', series: 4, tone: 'info' },
    { label: 'Blocked', tone: 'critical' },
  ] as const;
  const view = render(<KanbanBoard {...base} cards={[{ ...cards[0]!, tags: [...tags] }]} cardLayout="detailed" />);
  expect(view.getByText('Illustration').getAttribute('data-series')).toBe('4');
  expect(view.getByText('Illustration').hasAttribute('data-tone')).toBe(false);
  expect(view.getByText('Blocked').getAttribute('data-tone')).toBe('critical');
  expect(view.getByText('Blocked').hasAttribute('data-series')).toBe(false);
});
