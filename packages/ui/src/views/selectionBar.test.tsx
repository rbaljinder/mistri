import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BulkActionBar, Button } from '../primitives.js';
import { CardGridView, DataTable } from '../views.js';

afterEach(() => {
  cleanup();
});

interface FileRow {
  id: string;
  name: string;
  folder: string;
}

const RECORDS: FileRow[] = [
  { id: 'f1', name: 'Budget.sheet', folder: 'Finance' },
  { id: 'f2', name: 'Roadmap.doc', folder: 'Product' },
  { id: 'f3', name: 'Launch.deck', folder: 'Product' },
];

describe('Host-owned selection bar across CardGridView and DataTable', () => {
  it('preserves selection across card and table views, affects only visible records when filtered, and renders a single Clear selection action', () => {
    const onArchive = vi.fn();

    function HostViewHarness() {
      const [mode, setMode] = useState<'cards' | 'list'>('cards');
      const [folder, setFolder] = useState<'All' | 'Finance'>('All');
      const [selectedIds, setSelectedIds] = useState<string[]>([]);

      const visible = folder === 'All' ? RECORDS : RECORDS.filter((r) => r.folder === folder);
      const visibleIds = new Set(visible.map((r) => r.id));
      const visibleSelected = selectedIds.filter((id) => visibleIds.has(id));

      return (
        <div>
          <button type="button" onClick={() => setMode(mode === 'cards' ? 'list' : 'cards')}>
            Switch view
          </button>
          <button type="button" onClick={() => setFolder(folder === 'All' ? 'Finance' : 'All')}>
            Toggle finance filter
          </button>

          {visibleSelected.length > 0 && (
            <BulkActionBar selectedCount={visibleSelected.length} onClearSelection={() => setSelectedIds([])}>
              <Button size="sm" onClick={() => onArchive(visibleSelected)}>
                Archive visible
              </Button>
            </BulkActionBar>
          )}

          {mode === 'cards' ? (
            <CardGridView
              selectable
              selectionBar="none"
              selectedIds={selectedIds}
              onSelectedIdsChange={setSelectedIds}
              items={visible.map((r) => ({ id: r.id, title: r.name, subtitle: r.folder, data: r }))}
            />
          ) : (
            <DataTable
              selectable
              selectionBar="none"
              selectedIds={selectedIds}
              onSelectedIdsChange={setSelectedIds}
              data={visible}
              getRowId={(row) => row.id}
              columns={[
                { id: 'name', header: 'Name', accessor: 'name' },
                { id: 'folder', header: 'Folder', accessor: 'folder' },
              ]}
            />
          )}
        </div>
      );
    }

    render(<HostViewHarness />);

    // Select two cards in grid mode.
    fireEvent.click(screen.getByLabelText('Select Budget.sheet'));
    fireEvent.click(screen.getByLabelText('Select Roadmap.doc'));
    expect(screen.getAllByRole('button', { name: 'Clear selection' })).toHaveLength(1);

    // Switch to table view: the same IDs stay checked and only one Clear selection button exists.
    fireEvent.click(screen.getByRole('button', { name: 'Switch view' }));
    expect(screen.getByLabelText('Select row f1').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByLabelText('Select row f2').getAttribute('aria-checked')).toBe('true');
    expect(screen.getAllByRole('button', { name: 'Clear selection' })).toHaveLength(1);

    // Filter one selected record away: only the visible record (f1) is affected.
    fireEvent.click(screen.getByRole('button', { name: 'Toggle finance filter' }));
    expect(screen.getAllByRole('button', { name: 'Clear selection' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Archive visible' }));
    expect(onArchive).toHaveBeenCalledWith(['f1']);

    // Clear selection via the single keyboard-accessible button.
    const clearBtn = screen.getByRole('button', { name: 'Clear selection' });
    clearBtn.focus();
    expect(document.activeElement).toBe(clearBtn);
    fireEvent.click(clearBtn);
    expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull();
  });

  it('scopes built-in DataTable bulkActions to visible rows when client-side data is filtered and supports selectionBar="when-actions"', () => {
    const onAction = vi.fn();
    const { rerender } = render(
      <DataTable
        selectable
        selectionBar="when-actions"
        defaultSelectedIds={['f1', 'f2']}
        data={RECORDS}
        getRowId={(row) => row.id}
        columns={[{ id: 'name', header: 'Name', accessor: 'name' }]}
      />,
    );
    // Hidden when bulkActions is empty and selectionBar="when-actions".
    expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull();

    // When bulkActions are provided and one selected row is filtered away, only the visible row is passed.
    rerender(
      <DataTable
        selectable
        selectionBar="when-actions"
        defaultSelectedIds={['f1', 'f2']}
        bulkActions={[{ id: 'archive', label: 'Archive', onAction }]}
        data={[RECORDS[0]]}
        getRowId={(row) => row.id}
        columns={[{ id: 'name', header: 'Name', accessor: 'name' }]}
      />,
    );
    expect(screen.getAllByRole('button', { name: 'Clear selection' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(onAction).toHaveBeenCalledWith(['f1'], [RECORDS[0]]);
  });
});
