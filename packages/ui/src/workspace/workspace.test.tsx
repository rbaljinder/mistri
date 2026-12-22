/** Cross-presentation selection, spreadsheet boundaries and edits. */
import { it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, renderHook, fireEvent, screen } from '@testing-library/react';
import { act } from 'react';
import { useDataViews, RangeGrid, copyRange, readCells, prepareEdits, summarize, type RangeGridProps } from '../workspace.js';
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

it('keeps record selection separate from clipboard cells and clears the rectangle when the order changes', () => {
  const select = vi.fn();
  const subject = (data: typeof rows) => (
    <RangeGrid
      label="Tasks"
      rows={data}
      columns={columns}
      getId={id}
      initialRange={range}
      selectedIds={['elsewhere']}
      onSelectedIdsChange={select}
    />
  );
  const page = render(subject(rows));
  fireEvent.click(screen.getByText('Select rows'));
  expect(select).toHaveBeenCalledWith(['elsewhere', 'a', 'b']);
  page.rerender(subject([...rows].reverse()));
  expect(screen.getByText('1 cell')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('grid'), { key: ' ', ctrlKey: true });
  expect(select).toHaveBeenLastCalledWith(['elsewhere', 'b']);
});
it('supports touch editing and protects an inline draft against a remote change', async () => {
  const commit = vi.fn();
  const subject = (data: typeof rows) => (
    <RangeGrid label="Tasks" rows={data} columns={columns} getId={id} onCommit={commit} initialRange={range} />
  );
  const page = render(subject(rows));
  fireEvent.click(screen.getByText('Edit cell'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '9' } });
  page.rerender(subject([{ id: 'a', n: 8 }, rows[1]]));
  fireEvent.click(screen.getByText('Save cell'));
  expect(screen.getByText(/Changed by another editor/)).toBeTruthy();
  expect(commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Cancel'));
  fireEvent.click(screen.getByText('Edit cell'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '9' } });
  await act(async () => {
    fireEvent.click(screen.getByText('Save cell'));
  });
  expect(commit).toHaveBeenCalledWith([{ column: 'n', row: { id: 'a', n: 8 }, value: 9 }]);
});

it('separates stored formula expressions from evaluated results, copies as values, supports undo, and exposes controlled range with rowIds', async () => {
  type SheetRow = { id: string; a: number; b: number; expr: string };
  const evaluate = (expr: string, row: SheetRow): number => {
    const body = expr.startsWith('=') ? expr.slice(1).replaceAll('A1', String(row.a)).replaceAll('B1', String(row.b)) : expr;
    const [lhs, rhs] = body.split('+').map(Number);
    return rhs !== undefined ? lhs + rhs : Number(body);
  };

  const history: string[] = [];
  let state: SheetRow[] = [
    { id: 'r1', a: 2, b: 3, expr: '=2+3' },
    { id: 'r2', a: 10, b: 20, expr: '=A1+B1' },
  ];

  const formulaColumns = [
    { id: 'a', label: 'A', value: (r: SheetRow) => r.a },
    { id: 'b', label: 'B', value: (r: SheetRow) => r.b },
    {
      id: 'c',
      label: 'C',
      value: (r: SheetRow) => evaluate(r.expr, r),
      displayValue: (r: SheetRow) => evaluate(r.expr, r),
      editValue: (r: SheetRow) => r.expr,
      parse: (raw: string) => raw.trim(),
    },
  ];

  const onRangeChange = vi.fn();
  const committed: Array<{ column: string; value: string | number | null }> = [];
  let activeRange = { anchor: { row: 0, col: 2 }, focus: { row: 0, col: 2 } };

  const renderSheet = () => {
    const gridProps: RangeGridProps<SheetRow> = {
      label: 'Budget',
      rows: state,
      columns: formulaColumns,
      getId: (r) => r.id,
      range: activeRange,
      onRangeChange: (next, rowIds) => {
        activeRange = next;
        onRangeChange(next, rowIds);
      },
    };
    return (
      <RangeGrid
        {...gridProps}
        onCommit={(changes) => {
          for (const change of changes) {
            committed.push({ column: change.column, value: change.value });
            if (change.column === 'c' && typeof change.value === 'string') {
              history.push(change.row.expr);
              state = state.map((r) => (r.id === change.row.id ? { ...r, expr: change.value as string } : r));
            }
          }
        }}
      />
    );
  };

  const view = render(renderSheet());

  // Cell C1 displays evaluated 5 while editor opens with raw expression "=2+3".
  const cells = screen.getAllByRole('gridcell');
  expect(cells[2].textContent).toBe('5');

  fireEvent.click(screen.getByText('Edit cell'));
  const input = screen.getByRole('textbox') as HTMLInputElement;
  expect(input.value).toBe('=2+3');

  // Replace =2+3 with =4+1 (both evaluate to 5): commit must NOT be dropped as unchanged.
  fireEvent.change(input, { target: { value: '=4+1' } });
  await act(async () => {
    fireEvent.click(screen.getByText('Save cell'));
  });
  expect(committed).toEqual([{ column: 'c', value: '=4+1' }]);

  view.rerender(renderSheet());
  expect(screen.getAllByRole('gridcell')[2].textContent).toBe('5');

  // Reopen editor: expression "=4+1" is preserved.
  fireEvent.click(screen.getByText('Edit cell'));
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('=4+1');
  fireEvent.click(screen.getByText('Cancel'));

  // Copy copies evaluated display values ("5"), not the formula string.
  let copied = '';
  fireEvent.copy(screen.getByRole('grid'), {
    clipboardData: {
      setData: (_type: string, data: string) => {
        copied = data;
      },
    },
  });
  expect(copied).toBe('5');

  // Undo restores "=2+3" and controlled range navigation reports rowIds.
  const prev = history.pop()!;
  state = state.map((r) => (r.id === 'r1' ? { ...r, expr: prev } : r));
  view.rerender(renderSheet());
  fireEvent.click(screen.getByText('Edit cell'));
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('=2+3');
  fireEvent.click(screen.getByText('Cancel'));

  fireEvent.keyDown(screen.getByRole('grid'), { key: 'ArrowDown', shiftKey: true });
  expect(onRangeChange).toHaveBeenLastCalledWith({ anchor: { row: 0, col: 2 }, focus: { row: 1, col: 2 } }, ['r1', 'r2']);
});

it('keeps an undo or a redo the host refused, to be tried again, and never steps past it', async () => {
  type Row = { id: string; n: number };
  let rows: Row[] = [{ id: 'a', n: 1 }];
  let refuse = false;
  const draw = () => (
    <RangeGrid
      label="Undo"
      rows={rows}
      columns={[{ id: 'n', label: 'N', value: (r: Row) => r.n, parse: Number }]}
      getId={(r) => r.id}
      onCommit={async (changes) => {
        if (refuse) throw Error('The host is away.');
        rows = rows.map((r) => ({ ...r, n: changes[0].value as number }));
      }}
    />
  );
  const view = render(draw());
  const press = async (key: string, more = {}) => {
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('grid'), { key, ctrlKey: true, ...more });
    });
    view.rerender(draw());
  };
  for (const value of ['2', '3']) {
    fireEvent.click(screen.getByText('Edit cell'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });
    await act(async () => {
      fireEvent.click(screen.getByText('Save cell'));
    });
    view.rerender(draw());
  }
  refuse = true;
  await press('z');
  expect(screen.getByText('The host is away.')).toBeTruthy();
  expect(rows[0].n).toBe(3);
  refuse = false;
  // The step refused is the next one undone: 3 goes back to 2, and only then to 1.
  await press('z');
  expect(rows[0].n).toBe(2);
  refuse = true;
  await press('y');
  refuse = false;
  await press('y');
  expect(rows[0].n).toBe(3);
});
