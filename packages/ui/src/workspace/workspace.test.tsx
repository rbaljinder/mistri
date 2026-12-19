/** Cross-presentation selection, spreadsheet boundaries and edits. */
import { it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, renderHook, fireEvent, screen } from '@testing-library/react';
import { act } from 'react';
import { useDataViews, RangeGrid, copyRange, readCells, prepareEdits, summarize } from '../workspace.js';
afterEach(cleanup);
const rows = [
  { id: 'a', n: 0 },
  { id: 'b', n: 7 },
];
const id = (row: (typeof rows)[number]) => row.id;
const columns = [
  { id: 'id', label: 'Key', value: id },
  {
    id: 'n',
    label: 'Estimate',
    value: (r: (typeof rows)[number]) => r.n,
    parse: (s: string) => {
      if (!/^\d+$/.test(s)) throw Error('Invalid estimate');
      return Number(s);
    },
  },
];
const range = { anchor: { row: 1, col: 1 }, focus: { row: 0, col: 1 } };
it('retains hidden selection without acting on it', () => {
  const { result } = renderHook(() => useDataViews({ rows, getId: id, searchText: id, initialView: 'list' }));
  act(() => result.current.selectVisible(['a', 'b']));
  act(() => result.current.update({ view: 'calendar', query: 'a', active: 'a' }));
  expect(result.current.visibleSelection).toEqual(['a']);
  expect(result.current.activeRow?.id).toBe('a');
  act(() => result.current.selectVisible([]));
  expect(result.current.selected).toEqual(['b']);
});
it('copies reversed ranges, protects formulas and preserves zero', () => {
  expect(copyRange(rows, columns, range)).toBe('0\n7');
  expect(summarize(rows, columns, range)).toEqual({ cells: 2, count: 2, total: 7, average: 3.5 });
  expect(readCells('"Maya\tChen"\t"line\n""two"""\r\n')).toEqual([['Maya\tChen', 'line\n"two"']]);
  expect(copyRange([{ id: '=A1', n: 0 }], columns, { focus: { row: 0, col: 0 }, anchor: { row: 0, col: 0 } })).toBe("'=A1");
  expect(() => readCells('a\tb\nc')).toThrow();
  expect(() => prepareEdits(rows, columns, range, [['1'], ['x']])).toThrow('Invalid');
  expect(() => prepareEdits(rows, columns, range, [['1', '2']])).toThrow();
  expect(prepareEdits(rows, columns, range, [['8']])).toHaveLength(2);
});
it('windows long grids and refuses a whole invalid paste', () => {
  const onCommit = vi.fn();
  render(
    <RangeGrid
      label="Grid"
      columns={columns}
      getId={id}
      rows={Array.from({ length: 10000 }, (_, i) => ({ id: String(i), n: i }))}
      onCommit={onCommit}
    />,
  );
  expect(screen.getAllByRole('row').length).toBeLessThan(30);
  const grid = screen.getByRole('grid');
  fireEvent.keyDown(grid, { key: 'ArrowRight' });
  fireEvent.keyDown(grid, { key: 'ArrowDown', shiftKey: true });
  fireEvent.paste(grid, { clipboardData: { getData: () => '4\nno' } });
  expect(onCommit).not.toHaveBeenCalled();
  fireEvent.paste(grid, { clipboardData: { getData: () => '6' } });
  expect(onCommit.mock.calls[0][0]).toHaveLength(2);
});
