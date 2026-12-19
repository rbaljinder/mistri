import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApprovalQueue, CommandPalette, ContextPicker, DiffView, diffTextsToFile, type ContextItem } from './index.js';

afterEach(cleanup);

test('ContextPicker composes Chip sources, Meter tokens, separates search from suggestions, and keeps selected excerpts fixed across async refresh', () => {
  const initialItems: ContextItem[] = [
    {
      id: 'f1',
      label: 'src/auth.ts',
      sourceId: 'repo',
      sourceLabel: 'mistri',
      excerpt: 'verifySession()',
      tokens: 420,
      kind: 'suggestion',
    },
    { id: 't1', label: 'Ticket #42', sourceId: 'proj', sourceLabel: 'Relax', excerpt: 'Broken pipe repro', tokens: 280, kind: 'search' },
  ];
  const onSelectedChange = vi.fn();
  const onActiveSourceChange = vi.fn();
  const { rerender } = render(
    <ContextPicker
      selected={[initialItems[0]!]}
      onSelectedChange={onSelectedChange}
      items={initialItems}
      sources={[
        { id: 'repo', label: 'Repository', count: 1 },
        { id: 'proj', label: 'Project', count: 1 },
      ]}
      onActiveSourceChange={onActiveSourceChange}
      maxTokens={4000}
    />,
  );

  expect(screen.getByText('Search results')).toBeTruthy();
  expect(screen.getByText('Suggestions')).toBeTruthy();
  expect(screen.getByText('420 / 4,000 tokens')).toBeTruthy();
  expect(screen.getByText('mistri: src/auth.ts')).toBeTruthy();

  // Keyboard toggle selects option via ArrowDown + Enter.
  const combo = screen.getByRole('combobox');
  fireEvent.keyDown(combo, { key: 'Enter' });
  expect(onSelectedChange).toHaveBeenCalledWith([initialItems[0], initialItems[1]]);

  // Async refresh replacing candidate items keeps selected excerpt fixed.
  rerender(
    <ContextPicker
      selected={[initialItems[0]!]}
      onSelectedChange={onSelectedChange}
      items={[{ id: 'f2', label: 'src/other.ts', sourceId: 'repo', sourceLabel: 'mistri', tokens: 100, kind: 'search' }]}
      loading
      maxTokens={4000}
    />,
  );
  expect(screen.getByText('Refreshing…')).toBeTruthy();
  expect(screen.getByText('mistri: src/auth.ts')).toBeTruthy();
  expect(screen.getByText('Selected context (1)')).toBeTruthy();
});

test('ApprovalQueue respects labels.deny with once, omits unset risk badge, and renders command/diffs/rawRequest evidence slots', () => {
  const diffFile = diffTextsToFile({
    path: 'src/index.ts',
    oldText: 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n',
    newText: 'line1\nline2-edited\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10-edited\n',
    contextLines: 1,
  });
  expect(diffFile.additions).toBe(2);
  expect(diffFile.deletions).toBe(2);
  expect((diffFile.lines ?? []).filter((l) => l.kind === 'hunk').length).toBe(2);

  render(
    <ApprovalQueue
      approvals={[
        {
          id: 'a1',
          tool: 'shell.exec',
          summary: 'Apply patch and run tests',
          once: ['allow', 'deny'],
          command: 'npm test',
          diffs: [diffFile],
          rawRequest: { method: 'session/request_permission', id: 7 },
        },
      ]}
      labels={{ approve: 'Allow once', deny: 'Decline' }}
      onApprove={() => {}}
      onDeny={() => {}}
    />,
  );

  // Risk badge omitted when risk is undefined (no 'medium' default).
  expect(screen.queryByText('medium')).toBeNull();
  // Custom deny label respected even with once: ['allow', 'deny'].
  expect(screen.getByRole('button', { name: 'Decline' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Deny once' })).toBeNull();
  // Structured evidence slots rendered inline.
  expect(screen.getByText('npm test')).toBeTruthy();
  expect(screen.getByText('src/index.ts')).toBeTruthy();
  expect(screen.getByText('Exact raw request')).toBeTruthy();
  // Hunk dividers rendered in DiffView without interactive review callbacks.
  const { container } = render(<DiffView files={[diffFile]} />);
  expect(container.querySelectorAll('tr[data-kind="hunk"]').length).toBe(2);
});

test('CommandPalette accepts custom match predicate for multi-field matching', () => {
  const items = [
    { id: 'd', label: 'Discovery', group: 'Agents', keywords: ['handoffs'] },
    { id: 'r', label: 'Review', group: 'Delivery' },
  ];
  render(
    <CommandPalette
      open
      items={items}
      onSelect={() => {}}
      onOpenChange={() => {}}
      match={(item, q) => {
        const hay = `${item.group ?? ''} ${item.label} ${(item.keywords ?? []).join(' ')}`.toLowerCase();
        return q
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .every((w) => hay.includes(w));
      }}
    />,
  );
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'agents handoffs' } });
  expect(screen.getByRole('option', { name: 'Discovery' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'Review' })).toBeNull();
});
