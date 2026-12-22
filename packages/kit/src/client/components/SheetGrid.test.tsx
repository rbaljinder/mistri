import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render as draw, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { GridBatchPlan } from '../../shared/gridBulkEdit.js';
import { liveKeyText, resetLiveState, setRecordPresenceViewers } from '../liveState.js';
import { SheetGrid } from './SheetGrid.js';

const { api, toast } = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn() }));
/* What an App says of its columns; none of them, for a test that says nothing. */
let rules: Record<string, object> = {};
vi.mock(import('../core.js'), async (original) => ({
  ...(await original()),
  api: api as never,
  toast: toast as never,
  columnDisplay: ((_table: string, column: string) => rules[column] ?? null) as never,
}));

const client = new QueryClient();
const render = (ui: ReactElement) =>
  draw(ui, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });

const dealsTable: TableMeta = {
  id: 'deals',
  schema: 'main',
  name: 'deals',
  isView: false,
  columns: [
    { name: 'id', type: 'TEXT', nullable: false, primaryKey: true, writable: false },
    { name: 'title', type: 'TEXT', nullable: false, primaryKey: false, writable: true },
    { name: 'stage', type: 'TEXT', nullable: false, primaryKey: false, writable: true, allowed: ['Qualified', 'Proposal', 'Won'] },
    { name: 'amount', type: 'INTEGER', nullable: false, primaryKey: false, writable: true },
  ],
};

const sampleRows = [
  { id: 'd1', title: 'Acme Expansion', stage: 'Proposal', amount: 48000, _etag: '"v1"' },
  { id: 'd2', title: 'Stripe Tier', stage: 'Qualified', amount: 52000, _etag: '"v2"' },
  { id: 'd3', title: 'Airbnb APAC', stage: 'Won', amount: 42500, _etag: '"v3"' },
];

afterEach(() => {
  cleanup();
  resetLiveState();
  rules = {};
});

describe('SheetGrid', () => {
  test('a cell is dressed as the App says, and never by what its column is called', () => {
    const sheet = () => (
      <SheetGrid
        table={dealsTable}
        rows={sampleRows}
        columns={['title', 'stage', 'amount']}
        editableColumns={new Set()}
        totals={{ amount: '14250000' }}
      />
    );
    const drawn = (container: HTMLElement) => [...container.querySelectorAll('.sheet-grid-row')[2]!.querySelectorAll('[role=gridcell]')];
    const plain = render(sheet());
    // `stage` and `amount` are only names: no dollar and no green for a word that sounds good.
    expect(drawn(plain.container).map((cell) => cell.textContent)).toEqual(['Airbnb APAC', 'Won', '42,500']);
    expect(plain.container.querySelector('.sheet-grid-pill')).toBeNull();
    plain.unmount();

    rules = { stage: { tone: { Won: 'info' } }, amount: { format: 'money', currency: 'EUR', whole: true } };
    const { container } = render(sheet());
    expect(drawn(container).map((cell) => cell.textContent)).toEqual(['Airbnb APAC', 'Won', '€42,500']);
    expect(drawn(container)[1]!.querySelector('.sheet-grid-pill')?.getAttribute('data-tone')).toBe('info');
    // A total Postgres hands back as text is a figure all the same.
    expect(container.querySelector('.sheet-grid-summary-row')?.textContent).toContain('€14.3M');
  });

  test('supports TSV paste with read-only skipping, inline validation, undo/redo, and atomic batch commit', async () => {
    const committed: GridBatchPlan[] = [];
    render(
      <SheetGrid
        table={dealsTable}
        rows={sampleRows}
        columns={['id', 'title', 'stage', 'amount']}
        editableColumns={new Set(['title', 'stage', 'amount'])}
        onCommitBatch={(plan) => {
          committed.push(plan);
        }}
      />,
    );

    const grid = screen.getByRole('grid', { name: 'deals spreadsheet' });
    // Paste across read-only `id` + writable `title`, `stage`, `amount`
    fireEvent.paste(grid, {
      clipboardData: {
        getData: () => 'IGNORED_ID\tAcme Updated\tWon\t60000\nIGNORED_ID_2\tStripe Updated\tProposal\t70000',
      },
    });

    expect(screen.getByText('6 cells changed')).toBeInTheDocument();
    expect(screen.getByText('2 read-only skipped')).toBeInTheDocument();

    // Undo and Redo via keyboard
    fireEvent.keyDown(grid, { key: 'z', ctrlKey: true });
    expect(screen.queryByText('6 cells changed')).toBeNull();
    fireEvent.keyDown(grid, { key: 'z', ctrlKey: true, shiftKey: true });
    expect(screen.getByText('6 cells changed')).toBeInTheDocument();

    // Commit calls onCommitBatch with If-Match ETags
    fireEvent.click(screen.getByRole('button', { name: 'Save 2 rows' }));
    await vi.waitFor(() => expect(committed.length).toBe(1));
    expect(committed[0]!.ok).toBe(true);
    expect(committed[0]!.operations.length).toBe(2);
    expect(committed[0]!.operations[0]!.ifMatch).toBe('"v1"');
    expect(committed[0]!.operations[0]!.input).toEqual({ title: 'Acme Updated', stage: 'Won', amount: 60000 });
  });

  test('blocks commit and highlights inline error when pasted enum/integer values fail validation', () => {
    const onCommit = vi.fn();
    render(
      <SheetGrid
        table={dealsTable}
        rows={sampleRows}
        columns={['id', 'title', 'stage', 'amount']}
        editableColumns={new Set(['title', 'stage', 'amount'])}
        onCommitBatch={onCommit}
      />,
    );

    const grid = screen.getByRole('grid', { name: 'deals spreadsheet' });
    fireEvent.paste(grid, {
      clipboardData: {
        getData: () => 'd1\tAcme\tINVALID_STAGE\tnot_a_number',
      },
    });

    expect(screen.getByText('2 validation errors · 0 writes sent')).toBeInTheDocument();
    expect(onCommit).not.toHaveBeenCalled();
  });

  test('a cut clears its cells only once the clipboard has them', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const write = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } });
    try {
      toast.mockClear();
      const clearable = { ...dealsTable, columns: dealsTable.columns.map((c) => (c.name === 'title' ? { ...c, nullable: true } : c)) };
      render(
        <SheetGrid
          table={clearable}
          rows={sampleRows}
          columns={['title', 'stage', 'amount']}
          editableColumns={new Set(['title', 'stage', 'amount'])}
          onCommitBatch={vi.fn()}
        />,
      );
      const grid = screen.getByRole('grid', { name: 'deals spreadsheet' });
      // A browser refuses the clipboard on an address without https.
      write.mockRejectedValueOnce(new Error('denied'));
      fireEvent.keyDown(grid, { key: 'x', ctrlKey: true });
      await vi.waitFor(() => expect(toast).toHaveBeenCalled());
      expect(toast.mock.calls).toEqual([['The browser refused clipboard access, so nothing was copied.', 'error']]);
      expect(screen.getByText('Acme Expansion')).toBeInTheDocument();
      fireEvent.keyDown(grid, { key: 'x', ctrlKey: true });
      await vi.waitFor(() => expect(screen.queryByText('Acme Expansion')).toBeNull());
      expect(write).toHaveBeenLastCalledWith('Acme Expansion');
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  test('displays live teammate field-lock pill on the matching row and column', () => {
    const { container } = render(
      <SheetGrid
        table={dealsTable}
        rows={sampleRows}
        columns={['id', 'title', 'stage', 'amount']}
        editableColumns={new Set(['title', 'stage', 'amount'])}
      />,
    );

    act(() => {
      setRecordPresenceViewers('deals', liveKeyText({ id: 'd2' }), [
        {
          accountId: 'alice',
          tabId: 'tab-alice',
          displayName: 'Alice Ng',
          initials: 'AN',
          mode: 'editing',
          activeField: 'stage',
          surface: 'record',
          updatedAt: Date.now(),
          expiresAt: Date.now() + 30_000,
        },
      ]);
    });

    const lockedCell = container.querySelector('[data-field-lock="active"]');
    expect(lockedCell).not.toBeNull();
    expect(lockedCell?.textContent).toContain('AN editing');
  });

  test('virtualizes 10,000 rows without mounting offscreen DOM nodes', () => {
    const tenThousand = Array.from({ length: 10_000 }, (_, i) => ({
      id: `row-${i}`,
      title: `Deal ${i}`,
      stage: 'Qualified',
      amount: (i + 1) * 100,
    }));

    const start = performance.now();
    const { container } = render(
      <SheetGrid
        table={dealsTable}
        rows={tenThousand}
        columns={['id', 'title', 'stage', 'amount']}
        editableColumns={new Set(['title', 'stage', 'amount'])}
      />,
    );
    const elapsedMs = performance.now() - start;

    const mountedRows = container.querySelectorAll('.sheet-grid-row').length;
    // Only viewport rows (+ overscan) should exist in the DOM — never 10,000
    expect(mountedRows).toBeGreaterThan(0);
    expect(mountedRows).toBeLessThan(60);
    expect(elapsedMs).toBeLessThan(2000);
  });

  /* Rows move under a person who is typing: a colleague adds one, the list is sorted again, a page is turned. */
  describe('when the rows move', () => {
    const props = {
      table: dealsTable,
      columns: ['id', 'title', 'stage', 'amount'],
      editableColumns: new Set(['title', 'stage', 'amount']),
    };
    const newer = { id: 'd0', title: 'Brand New', stage: 'Qualified', amount: 1, _etag: '"v0"' };
    const write = (row: number, title: string) => {
      const cell = screen.getAllByRole('row')[row]!.querySelectorAll('[role=gridcell]')[1]!;
      fireEvent.doubleClick(cell);
      const input = cell.querySelector('input')!;
      fireEvent.change(input, { target: { value: title } });
      return input;
    };
    const saves = () => api.mockImplementation(async (_path, body) => ({ affected: 1, applied: body.values }));
    const sent = () => api.mock.calls.map(([, body]) => [body.key, body.values, body.expected]);
    afterEach(() => {
      api.mockReset();
    });

    test('an unsaved change stays with its record, and is saved to it', async () => {
      saves();
      const view = render(<SheetGrid {...props} rows={sampleRows} />);
      fireEvent.keyDown(write(1, 'Acme Renamed'), { key: 'Enter' });
      view.rerender(<SheetGrid {...props} rows={[newer, ...sampleRows]} />);
      expect(screen.getByText('Brand New')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Save 1 row' }));
      await vi.waitFor(() => expect(api).toHaveBeenCalled());
      expect(sent()).toEqual([[{ id: 'd1' }, { title: 'Acme Renamed' }, { title: 'Acme Expansion' }]]);
    });

    test('a page turned saves the change to the record it was made on, not to the one in its place', async () => {
      saves();
      const view = render(<SheetGrid {...props} rows={sampleRows} />);
      fireEvent.keyDown(write(1, 'Acme Renamed'), { key: 'Enter' });
      view.rerender(<SheetGrid {...props} rows={[newer]} />);
      expect(screen.getByText('Brand New')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Save 1 row' }));
      await vi.waitFor(() => expect(sent()).toEqual([[{ id: 'd1' }, { title: 'Acme Renamed' }, { title: 'Acme Expansion' }]]));
    });

    test('a cell being typed in stays with its record', () => {
      const view = render(<SheetGrid {...props} rows={sampleRows} />);
      write(1, 'Acme Renamed');
      view.rerender(<SheetGrid {...props} rows={[newer, ...sampleRows]} />);
      fireEvent.keyDown(document.querySelector('.sheet-grid-cell input')!, { key: 'Enter' });
      expect(screen.getByText('Brand New')).toBeInTheDocument();
      expect(screen.queryByText('Acme Expansion')).toBeNull();
      expect(screen.getByText('Acme Renamed')).toBeInTheDocument();
    });

    test('a colleague’s newer value is not written over unseen: what was there when it was changed is what is expected', async () => {
      api.mockRejectedValueOnce(Object.assign(new Error('It changed'), { status: 409 }));
      saves();
      const view = render(<SheetGrid {...props} rows={sampleRows} />);
      fireEvent.keyDown(write(1, 'Acme Renamed'), { key: 'Enter' });
      view.rerender(<SheetGrid {...props} rows={[{ ...sampleRows[0]!, title: 'Theirs' }, ...sampleRows.slice(1)]} />);
      fireEvent.click(screen.getByRole('button', { name: 'Save 1 row' }));
      await vi.waitFor(() => expect(sent()).toEqual([[{ id: 'd1' }, { title: 'Acme Renamed' }, { title: 'Acme Expansion' }]]));
      // Told so, a second save is on what the list holds now.
      fireEvent.click(await screen.findByRole('button', { name: 'Save 1 row' }));
      await vi.waitFor(() => expect(sent()[1]).toEqual([{ id: 'd1' }, { title: 'Acme Renamed' }, { title: 'Theirs' }]));
    });

    test('a change made while others are being saved is kept', async () => {
      let answer!: (value: unknown) => void;
      api.mockReturnValueOnce(new Promise((done) => (answer = done)));
      render(<SheetGrid {...props} rows={sampleRows} />);
      fireEvent.keyDown(write(1, 'Acme Renamed'), { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: 'Save 1 row' }));
      fireEvent.keyDown(write(1, 'Acme Again'), { key: 'Enter' });
      fireEvent.keyDown(write(2, 'Stripe Renamed'), { key: 'Enter' });
      await act(async () => answer({ affected: 1, applied: { title: 'Acme Renamed' } }));
      saves();
      fireEvent.click(await screen.findByRole('button', { name: 'Save 2 rows' }));
      await vi.waitFor(() =>
        expect(sent().slice(1)).toEqual([
          [{ id: 'd1' }, { title: 'Acme Again' }, { title: 'Acme Renamed' }],
          [{ id: 'd2' }, { title: 'Stripe Renamed' }, { title: 'Stripe Tier' }],
        ]),
      );
    });

    test('a row a rule refuses is said to be refused, and its change kept', async () => {
      api.mockResolvedValue({ outcome: 'rejected', errors: [{ message: 'A title must say who it is for' }] });
      render(<SheetGrid {...props} rows={sampleRows} />);
      fireEvent.keyDown(write(1, 'Acme Renamed'), { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: 'Save 1 row' }));
      await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('Could not save changes: A title must say who it is for'));
      expect(await screen.findByRole('button', { name: 'Save 1 row' })).toBeInTheDocument();
    });
  });
});
