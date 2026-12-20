import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { GridBatchPlan } from '../../shared/gridBulkEdit.js';
import { liveKeyText, resetLiveState, setRecordPresenceViewers } from '../liveState.js';
import { SheetGrid } from './SheetGrid.js';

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
});

describe('SheetGrid', () => {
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
});
