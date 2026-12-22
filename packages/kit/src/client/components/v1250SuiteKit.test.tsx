import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  compileNestedFilterToQuery,
  findBrokenViewColumns,
  stripBrokenViewColumns,
  type FilterGroup,
} from '../../shared/nestedFilterModel.js';
import { NestedFilterBuilder } from './NestedFilterBuilder.js';
import { computeTextDiff, isDiffableTextChange } from './pageHistoryDiff.js';
import { FilePreview } from './FilePreview.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('v1.25.0 kit nested filter builder, diff helper, and FilePreview gallery', () => {
  it('compiles nested filter groups including relative date presets and repairs broken view columns', () => {
    const group: FilterGroup = {
      kind: 'group',
      id: 'root',
      combinator: 'all',
      items: [
        { kind: 'rule', id: 'r1', column: 'status', op: 'eq', value: 'active' },
        { kind: 'rule', id: 'r2', column: 'created_at', op: 'relative_date', value: 'last_7_days' },
        {
          kind: 'group',
          id: 'g1',
          combinator: 'any',
          items: [{ kind: 'rule', id: 'r3', column: 'amount', op: 'gte', value: '100' }],
        },
      ],
    };
    const now = new Date('2026-06-15T12:00:00Z');
    const compiled = compileNestedFilterToQuery(
      group,
      [
        { name: 'status', label: 'Status', type: 'text' },
        { name: 'created_at', label: 'Created', type: 'date' },
        { name: 'amount', label: 'Amount', type: 'number' },
      ],
      now,
    );
    expect(compiled).toContain('status = "active"');
    expect(compiled).toContain('created_at >= "2026-06-09"');
    expect(compiled).toContain('amount >= 100');

    const broken = findBrokenViewColumns('status = "active" and retired_col = "x"', new Set(['title', 'status']));
    expect(broken).toEqual(['retired_col']);
    const repaired = stripBrokenViewColumns('status = "active" and retired_col = "x"', broken);
    expect(repaired).toContain('status = "active"');
    expect(repaired).not.toContain('retired_col');
  });

  it('renders NestedFilterBuilder groups and broken-column repair banner', () => {
    const onApply = vi.fn();
    const onRepairSavedView = vi.fn();
    render(
      <NestedFilterBuilder
        columns={[
          { name: 'status', label: 'Status', type: 'text' },
          { name: 'amount', label: 'Amount', type: 'number' },
        ]}
        savedViewQuery='status = "open" and legacy_col = "foo"'
        onRepairSavedView={onRepairSavedView}
        onApply={onApply}
      />,
    );

    expect(screen.getByText(/legacy_col/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Repair/i }));
    expect(onRepairSavedView).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('Filter value'), { target: { value: 'open' } });
    fireEvent.click(screen.getByRole('button', { name: /\+ Rule/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ Group/i }));
    fireEvent.click(screen.getByRole('button', { name: /Apply rules/i }));
    expect(onApply).toHaveBeenCalledWith('status = "open"', expect.any(Object));
  });

  it('computes word-level LCS text diffs stripping rich-text HTML', () => {
    expect(isDiffableTextChange('<p>Hello old world</p>', '<p>Hello new world</p>')).toBe(true);
    const tokens = computeTextDiff('<p>Hello old world</p>', '<p>Hello new world</p>');
    expect(tokens.some((t) => t.kind === 'removed' && t.text.includes('old'))).toBe(true);
    expect(tokens.some((t) => t.kind === 'added' && t.text.includes('new'))).toBe(true);
    expect(tokens.some((t) => t.kind === 'same' && t.text.includes('Hello'))).toBe(true);
  });

  it('supports gallery stepping, JSON pretty-print, CSV table view, and image zoom/rotate in FilePreview', async () => {
    const onSelectFile = vi.fn();
    const payloads: Record<string, string> = {
      '/files/1': '{"a":1,"b":2}',
      '/files/2': 'Col,Val\nAlpha,10\nBeta,20',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const key = String(input);
        return new Response(payloads[key] ?? '', { status: 200 });
      }),
    );

    const files = [
      { name: 'config.json', href: '/files/1', kind: 'text' as const },
      { name: 'ledger.csv', href: '/files/2', kind: 'text' as const },
      { name: 'photo.png', href: '/files/3', kind: 'image' as const },
    ];
    const { rerender } = render(<FilePreview file={files[0]!} files={files} onSelectFile={onSelectFile} onClose={() => {}} />);
    await screen.findByText(/"a": 1/);
    expect(screen.getByText(/\(1\/3\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Next file/i }));
    expect(onSelectFile).toHaveBeenCalledWith(files[1]);

    rerender(<FilePreview file={files[1]!} files={files} onSelectFile={onSelectFile} onClose={() => {}} />);
    await screen.findByText('Alpha');
    expect(screen.getByText('20')).toBeTruthy();

    rerender(<FilePreview file={files[2]!} files={files} onSelectFile={onSelectFile} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Zoom in/i }));
    fireEvent.click(screen.getByRole('button', { name: /Rotate image/i }));
    const img = screen.getByAltText('photo.png') as HTMLImageElement;
    expect(img.style.transform).toBe('scale(1.25) rotate(90deg)');
  });
});
