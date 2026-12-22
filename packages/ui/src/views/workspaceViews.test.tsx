import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CommentComposer } from './ActivityTimeline.js';
import { CardGridView } from './CardGridView.js';
import { SplitView } from './SplitView.js';

afterEach(cleanup);

it('keeps the caret in a drawer composer until the mouse click submits', async () => {
  const send = vi.fn();
  const view = render(<CommentComposer onSubmit={send} />);
  const box = view.getByLabelText('Write a comment');
  box.focus();
  fireEvent.change(box, { target: { value: 'Review Tuesday' } });
  const submit = view.getByRole('button', { name: 'Comment' });
  expect(fireEvent.mouseDown(submit, { button: 0 })).toBe(false);
  expect(fireEvent.mouseDown(submit, { button: 2 })).toBe(true);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(submit);
  expect(send).toHaveBeenCalledWith('Review Tuesday');
  await vi.waitFor(() => expect(box).toHaveValue(''));
});

it('keeps a comment begun while the last one is being sent', async () => {
  let answer!: () => void;
  const view = render(<CommentComposer onSubmit={() => new Promise<void>((done) => (answer = done))} />);
  const box = view.getByLabelText('Write a comment');
  fireEvent.change(box, { target: { value: 'Review Tuesday' } });
  fireEvent.click(view.getByRole('button', { name: 'Comment' }));
  fireEvent.change(box, { target: { value: 'And Wednesday' } });
  await act(async () => answer());
  expect(box).toHaveValue('And Wednesday');
});

it('lets card controls act independently of pointer and keyboard activation on the grid card', () => {
  const open = vi.fn();
  const pin = vi.fn();
  const item = {
    id: 'p',
    title: 'Project',
    cover: <span>Site artwork</span>,
    status: (
      <button onClick={pin}>
        <span>Pin</span>
      </button>
    ),
    meta: <a href="#details">Details</a>,
  };
  const view = render(<CardGridView items={[item]} onCardClick={open} />);
  fireEvent.click(view.getByText('Pin'));
  fireEvent.keyDown(view.getByText('Pin'), { key: 'Enter' });
  fireEvent.click(view.getByText('Details'));
  expect(pin).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(view.getByText('Site artwork'));
  fireEvent.keyDown(view.getByRole('listitem'), { key: 'Enter' });
  expect(open).toHaveBeenCalledTimes(2);
});

it('keeps the grid toolbar available when filtering yields no records', () => {
  const view = render(<CardGridView items={[]} toolbar={<button>Reset filters</button>} empty={<span>No results</span>} selectable />);
  expect(view.getByText('Reset filters')).toBeTruthy();
  expect(view.getByText('No results')).toBeTruthy();
  expect(view.queryByRole('checkbox')).toBeNull();
});

it('keeps a filtered selection out of the detail pane and restores it when search clears', () => {
  const change = vi.fn();
  const view = render(
    <SplitView
      items={[
        { id: 'a', title: 'Alpha' },
        { id: 'b', title: 'Beta' },
      ]}
      searchable
      value="a"
      onValueChange={change}
      renderDetail={(item) => <span>{item.title} details</span>}
      detailEmpty={<span>Pick a result</span>}
    />,
  );
  const input = view.getByRole('searchbox');
  expect(view.getByText('Alpha details')).toBeTruthy();
  fireEvent.change(input, { target: { value: 'Beta' } });
  expect(view.queryByText('Alpha details')).toBeNull();
  expect(view.getByText('Pick a result')).toBeTruthy();
  fireEvent.click(view.getByLabelText('Clear search'));
  expect(view.getByText('Alpha details')).toBeTruthy();
  expect(change).not.toHaveBeenCalled();
});

it('can replace just the grid footer and let the page scroll while retaining the built-in card', () => {
  const item = { id: 'p', title: 'Project', meta: 'Original' };
  const view = render(<CardGridView items={[item]} />);
  expect(view.getByText('Original')).toBeTruthy();
  expect(view.getByRole('list').hasAttribute('data-grid-height')).toBe(false);
  view.rerender(
    <CardGridView gridHeight="content" items={[{ ...item, footer: <progress aria-label="Completion" value={2} max={5} /> }]} />,
  );
  expect(view.getByRole('list').getAttribute('data-grid-height')).toBe('content');
  expect(view.getByRole('heading').textContent).toBe('Project');
  expect(view.queryByText('Original')).toBeNull();
  expect(view.getByRole('progressbar')).toBeTruthy();
});

it('allows explicit split heights above and below the embedded limits', () => {
  const props = { items: [{ id: 'p', title: 'Project' }], renderDetail: () => 'Details' };
  const view = render(<SplitView {...props} />);
  const root = view.container.firstElementChild as HTMLElement;
  expect(root.style.maxHeight).toBe('');
  view.rerender(<SplitView {...props} height={800} />);
  expect(root.style.height).toBe('800px');
  expect(root.style.maxHeight).toBe('none');
  view.rerender(<SplitView {...props} height="12rem" />);
  expect(root.style.height).toBe('12rem');
  expect(parseInt(root.style.minHeight)).toBe(0);
});
