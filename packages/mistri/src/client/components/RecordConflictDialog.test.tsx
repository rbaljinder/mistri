/**
 * RecordConflictDialog component and 3-way merge model unit tests:
 *   - 3-way diff classification (`auto_yours`, `auto_theirs`, `conflict`, converged edits, nulls)
 *   - Per-field Keep mine / Take theirs toggles and aria-pressed state
 *   - Bulk Keep all mine / Take all theirs actions
 *   - Apply & save callback payload with merged values, expected guards, and version token
 *   - Non-conflicting server change summary and Cancel callback
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { RecordConflictResolution } from '../../../../kit/src/client/shellMode.js';
import { buildMergedRecordPayload, computeRecordFieldDiffs } from '../recordConflictModel.js';
import { RecordConflictDialog } from './RecordConflictDialog.js';

afterEach(() => {
  cleanup();
});

describe('recordConflictModel', () => {
  test('classifies auto_yours, auto_theirs, conflict, and converged edits cleanly', () => {
    const base = {
      id: 1,
      title: 'Original title',
      status: 'open',
      priority: 'low',
      owner: 'Sam',
      notes: null,
      version: 1,
    };
    const yours = {
      ...base,
      title: 'Bob title', // conflict
      status: 'in_progress', // auto_yours
      owner: 'Alex', // converged with theirs
      notes: 'Draft note', // auto_yours (null -> string)
    };
    const theirs = {
      ...base,
      title: 'Alice title', // conflict
      priority: 'high', // auto_theirs
      owner: 'Alex', // converged with yours
      version: 2,
    };

    const result = computeRecordFieldDiffs(
      base,
      yours,
      theirs,
      { title: 'Title', status: 'Status', priority: 'Priority', notes: 'Notes' },
      { ignoreFields: ['version'] },
    );

    expect(result.hasConflicts).toBe(true);
    expect(result.hasServerChanges).toBe(true);
    expect(result.conflicts.map((d) => d.field)).toEqual(['title']);
    expect(result.autoYours.map((d) => d.field)).toEqual(['status', 'notes']);
    expect(result.autoTheirs.map((d) => d.field)).toEqual(['priority']);
    expect(result.diffs.some((d) => d.field === 'owner')).toBe(false);
    expect(result.diffs.some((d) => d.field === 'version')).toBe(false);
  });

  test('builds merged payload with per-field choices and optional incrementVersion guard', () => {
    const base = { title: 'Original', status: 'open', priority: 'low', version: 1 };
    const yours = { title: 'Mine', status: 'closed', priority: 'low', version: 1 };
    const theirs = { title: 'Theirs', status: 'open', priority: 'urgent', version: 2 };
    const diff = computeRecordFieldDiffs(base, yours, theirs, {}, { ignoreFields: ['version'] });

    const keepMine = buildMergedRecordPayload(diff, { title: 'yours' }, { theirs, versionColumn: 'version' });
    expect(keepMine).toEqual({
      values: { status: 'closed', title: 'Mine' },
      expected: { status: 'open', title: 'Theirs' },
      resolved: { status: 'closed', priority: 'urgent', title: 'Mine' },
      hasChangesToSave: true,
    });

    const takeTheirs = buildMergedRecordPayload(diff, { title: 'theirs' }, { theirs, versionColumn: 'version', incrementVersion: true });
    expect(takeTheirs).toEqual({
      values: { status: 'closed', version: 3 },
      expected: { status: 'open', version: 2 },
      resolved: { status: 'closed', priority: 'urgent', title: 'Theirs' },
      hasChangesToSave: true,
    });
  });

  test('marks hasChangesToSave false when every conflict chooses theirs and no auto_yours exist', () => {
    const base = { title: 'Original', version: 1 };
    const yours = { title: 'Mine', version: 1 };
    const theirs = { title: 'Theirs', version: 2 };
    const diff = computeRecordFieldDiffs(base, yours, theirs, {}, { ignoreFields: ['version'] });

    const payload = buildMergedRecordPayload(diff, { title: 'theirs' }, { theirs, versionColumn: 'version' });
    expect(payload.hasChangesToSave).toBe(false);
    expect(payload.values).toEqual({});
    expect(payload.expected).toEqual({});
    expect(payload.resolved).toEqual({ title: 'Theirs' });
  });
});

describe('RecordConflictDialog', () => {
  const base = { title: 'Original title', summary: 'Original summary', notes: 'Original note', priority: 'low', version: 1 };
  const yours = { title: 'My title', summary: 'My summary', notes: 'My note', priority: 'low', version: 1 };
  const theirs = { title: 'Saved title', summary: 'Saved summary', notes: 'Original note', priority: 'high', version: 2 };
  const fieldLabels = { title: 'Title', summary: 'Summary', notes: 'Notes', priority: 'Priority' };

  test('renders conflicting fields, auto-merged sections, and per-field Keep mine / Take theirs toggles', () => {
    const onApply = vi.fn<(resolution: RecordConflictResolution) => void>();
    const onCancel = vi.fn();

    render(
      <RecordConflictDialog
        tableName="ticket"
        base={base}
        yours={yours}
        theirs={theirs}
        fieldLabels={fieldLabels}
        versionColumn="version"
        latestVersion={2}
        onApply={onApply}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Resolve save conflict' })).toBeInTheDocument();
    expect(screen.getByText(/version 2/i)).toBeInTheDocument();
    expect(screen.getByText('2 conflicting fields')).toBeInTheDocument();

    const titleField = document.querySelector('[data-conflict-field="title"]') as HTMLElement;
    expect(within(titleField).getByText('My title')).toBeInTheDocument();
    expect(within(titleField).getByText('Saved title')).toBeInTheDocument();
    expect(within(titleField).getByText('Original title')).toBeInTheDocument();

    // Toggle Title to Take theirs while keeping Summary as Keep mine.
    const titleTheirsBtn = within(titleField).getByRole('button', { name: 'Take theirs' });
    fireEvent.click(titleTheirsBtn);
    expect(titleTheirsBtn).toHaveAttribute('aria-pressed', 'true');

    // Non-conflicting auto-merged summaries are shown.
    expect(document.querySelector('[data-conflict-auto="yours"]')).toHaveTextContent('My note');
    expect(document.querySelector('[data-conflict-auto="theirs"]')).toHaveTextContent('high');

    fireEvent.click(screen.getByRole('button', { name: 'Apply & save' }));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({
      values: { notes: 'My note', summary: 'My summary' },
      expected: { notes: 'Original note', summary: 'Saved summary' },
      resolved: { notes: 'My note', priority: 'high', title: 'Saved title', summary: 'My summary' },
      hasChangesToSave: true,
    });
  });

  test('supports bulk Keep all mine and Take all theirs actions and Cancel', () => {
    const onApply = vi.fn<(resolution: RecordConflictResolution) => void>();
    const onCancel = vi.fn();

    render(
      <RecordConflictDialog
        tableName="ticket"
        base={base}
        yours={yours}
        theirs={theirs}
        fieldLabels={fieldLabels}
        versionColumn="version"
        latestVersion={2}
        onApply={onApply}
        onCancel={onCancel}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Take all theirs' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply & save' }));
    expect(onApply).toHaveBeenLastCalledWith({
      values: { notes: 'My note' },
      expected: { notes: 'Original note' },
      resolved: { notes: 'My note', priority: 'high', title: 'Saved title', summary: 'Saved summary' },
      hasChangesToSave: true,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Keep all mine' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply & save' }));
    expect(onApply).toHaveBeenLastCalledWith({
      values: { notes: 'My note', title: 'My title', summary: 'My summary' },
      expected: { notes: 'Original note', title: 'Saved title', summary: 'Saved summary' },
      resolved: { notes: 'My note', priority: 'high', title: 'My title', summary: 'My summary' },
      hasChangesToSave: true,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  test('renders error alert and non-conflicting server change notice when no fields directly conflict', () => {
    const onApply = vi.fn();
    render(
      <RecordConflictDialog
        tableName="ticket"
        base={{ title: 'Original', notes: 'Old', priority: 'low', version: 1 }}
        yours={{ title: 'Original', notes: 'Updated note', priority: 'low', version: 1 }}
        theirs={{ title: 'Original', notes: 'Old', priority: 'high', version: 2 }}
        fieldLabels={fieldLabels}
        versionColumn="version"
        latestVersion={2}
        error="Another update landed while you were reviewing."
        onApply={onApply}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText(/No fields conflict directly/i)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Another update landed while you were reviewing.');

    fireEvent.click(screen.getByRole('button', { name: 'Apply & save' }));
    expect(onApply).toHaveBeenCalledWith({
      values: { notes: 'Updated note' },
      expected: { notes: 'Old' },
      resolved: { notes: 'Updated note', priority: 'high' },
      hasChangesToSave: true,
    });
  });

  test('supports clicking side-by-side diff cards directly and summarizes auto-merged fields in toolbar', () => {
    const onApply = vi.fn<(resolution: RecordConflictResolution) => void>();

    render(
      <RecordConflictDialog
        tableName="ticket"
        base={base}
        yours={yours}
        theirs={theirs}
        fieldLabels={fieldLabels}
        versionColumn="version"
        latestVersion={2}
        onApply={onApply}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByText('2 auto-merged fields (Notes, Priority)')).toBeInTheDocument();

    const titleField = document.querySelector('[data-conflict-field="title"]') as HTMLElement;
    const theirsCard = titleField.querySelector('[data-conflict-side="theirs"]') as HTMLElement;
    const yoursCard = titleField.querySelector('[data-conflict-side="yours"]') as HTMLElement;
    expect(yoursCard).toHaveAttribute('data-selected', 'true');
    expect(theirsCard).toHaveAttribute('data-selected', 'false');

    fireEvent.click(theirsCard);
    expect(theirsCard).toHaveAttribute('data-selected', 'true');
    expect(yoursCard).toHaveAttribute('data-selected', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Apply & save' }));
    expect(onApply).toHaveBeenCalledWith({
      values: { notes: 'My note', summary: 'My summary' },
      expected: { notes: 'Original note', summary: 'Saved summary' },
      resolved: { notes: 'My note', priority: 'high', title: 'Saved title', summary: 'My summary' },
      hasChangesToSave: true,
    });
  });
});
