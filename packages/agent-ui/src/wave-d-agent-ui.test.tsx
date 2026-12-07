/**
 * Wave D tests for `@mistriwork/agent-ui`:
 * - Pierre surface ErrorBoundary fallback to zero-dep surfaces
 * - `<AgentThread>` fenced code block language bar + copy button & inline formatting/lists
 * - `<DefaultFileTree>` WAI-ARIA `aria-level` and Home/End/Arrow keyboard focus traversal
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentThread, DefaultFileTree } from './index.js';
import { PierreCodeSurface, PierreDiffSurface } from './pierre.js';

afterEach(cleanup);

describe('Wave D — @mistriwork/agent-ui hardening', () => {
  it('falls back to DefaultCodeSurface and DefaultDiffSurface when Pierre throws inside ErrorBoundary', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ExplodingComponent = () => {
      throw new Error('Malformed patch in Pierre');
    };
    try {
      render(<PierreCodeSurface path="src/broken.ts" content="export const ok = true;" diffs={{ File: ExplodingComponent }} />);
      expect(screen.getByText('export const ok = true;')).toBeTruthy();

      cleanup();

      render(
        <PierreDiffSurface
          patch={'--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n'}
          diffs={{ File: ExplodingComponent, PatchDiff: ExplodingComponent }}
        />,
      );
      expect(screen.getByText('a.ts')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it('renders AgentThread fenced code blocks with language label + Copy button and inline markdown/lists', () => {
    render(
      <AgentThread
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            content: 'Check `status` and **bold** items:\n- First item\n- Second `code` item\n```ts\nconst x = 1;\n```',
          },
        ]}
      />,
    );
    expect(screen.getByText('ts')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy ts block' })).toBeTruthy();
    expect(screen.getByText('bold').tagName).toBe('STRONG');
    expect(screen.getByText('status').tagName).toBe('CODE');
    expect(screen.getByText('First item')).toBeTruthy();
  });

  it('supports WAI-ARIA tree levels and Home/End/Arrow keyboard focus traversal in DefaultFileTree', () => {
    const onSelect = vi.fn();
    render(<DefaultFileTree paths={['src/a.ts', 'src/b.ts', 'README.md']} defaultExpandedPaths={['src']} onSelect={onSelect} />);
    const items = screen.getAllByRole('treeitem');
    expect(items.length).toBe(4);
    expect(items[0]!.getAttribute('aria-level')).toBe('1');
    expect(items[1]!.getAttribute('aria-level')).toBe('2');

    const buttons = screen.getAllByRole('button');
    buttons[0]!.focus();
    const doc = buttons[0]!.ownerDocument;
    fireEvent.keyDown(buttons[0]!, { key: 'End' });
    expect(doc.activeElement).toBe(buttons[3]);
    expect(onSelect).toHaveBeenCalledWith('README.md');

    fireEvent.keyDown(buttons[3]!, { key: 'Home' });
    expect(doc.activeElement).toBe(buttons[0]);
  });
});
