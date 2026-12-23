/** A copy the browser refuses is said, wherever it was asked for: a cell copied from the keyboard, a rich text as Markdown. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../core.js', async (original) => ({ ...(await original<object>()), toast }));
const { useGridKeyboard } = await import('./useGridKeyboard.js');
const { RichTextEditor } = await import('./RichTextEditor.js');

beforeEach(() => {
  toast.mockReset();
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('a cell', async () => {
  const Sheet = () => {
    const table = useRef<HTMLTableElement>(null);
    const wrap = useRef<HTMLDivElement>(null);
    useGridKeyboard(table as never, wrap as never, { rowCount: 1, columnCount: 1, offset: 0, firstRow: 0 });
    return (
      <div ref={wrap}>
        <table ref={table} tabIndex={0}>
          <tbody>
            <tr data-row="0">
              <td>Stonebridge</td>
            </tr>
          </tbody>
        </table>
      </div>
    );
  };
  render(<Sheet />);
  const table = screen.getByRole('grid');
  fireEvent.focus(table);
  fireEvent.keyDown(table, { key: 'ArrowDown' });
  fireEvent.keyDown(table, { key: 'c', ctrlKey: true });
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/refused clipboard access/), 'error'));
});

test('a rich text', async () => {
  render(<RichTextEditor value="<p>Call back</p>" label="Notes" allowExport onChange={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: /markdown/i }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/refused clipboard access/);
});
