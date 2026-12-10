/**
 * Tests for streaming-safe GFM markdown, file references, zero-box unified
 * quiet traces, compact headers, and turn ergonomics in `@mistriwork/agent-ui`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  AgentThread,
  normalizeStreamingMarkdown,
  parseFileReference,
  parseStreamingMarkdownSegments,
  type AgentThreadCodeBlock,
} from './index.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('streamingMarkdown helpers', () => {
  it('parseStreamingMarkdownSegments yields unclosed code fences immediately during streaming', () => {
    const partial = 'Before code:\n\n```ts\nexport function run() {\n  return 1;';
    const segments = parseStreamingMarkdownSegments(partial, true);
    expect(segments).toEqual([
      { kind: 'text', text: 'Before code:' },
      { kind: 'code', lang: 'ts', code: 'export function run() {\n  return 1;', unclosed: true },
    ]);

    const closed = parseStreamingMarkdownSegments(`${partial}\n}\n\`\`\`\n\nAfter **bold`, true);
    expect(closed).toEqual([
      { kind: 'text', text: 'Before code:' },
      { kind: 'code', lang: 'ts', code: 'export function run() {\n  return 1;\n}' },
      { kind: 'text', text: 'After **bold**' },
    ]);
  });

  it('normalizeStreamingMarkdown closes trailing unbalanced inline delimiters without breaking closed spans', () => {
    expect(normalizeStreamingMarkdown('Reading `server/worktree.ts')).toBe('Reading `server/worktree.ts`');
    expect(normalizeStreamingMarkdown('Status is **running')).toBe('Status is **running**');
    expect(normalizeStreamingMarkdown('Old ~~removed')).toBe('Old ~~removed~~');
    expect(normalizeStreamingMarkdown('Note: *important')).toBe('Note: *important*');
    expect(normalizeStreamingMarkdown('Already **closed** text')).toBe('Already **closed** text');
  });

  it('parseFileReference detects coding-agent file paths with optional line/column and ignores plain tokens', () => {
    expect(parseFileReference('server/worktree.ts:142')).toEqual({ path: 'server/worktree.ts', line: 142 });
    expect(parseFileReference('packages/mistri/src/index.ts:12:4')).toEqual({
      path: 'packages/mistri/src/index.ts',
      line: 12,
      column: 4,
    });
    expect(parseFileReference('README.md')).toEqual({ path: 'README.md' });
    expect(parseFileReference('https://example.com/a.ts')).toBeNull();
    expect(parseFileReference('plainIdentifier')).toBeNull();
    expect(parseFileReference('--flag')).toBeNull();
  });
});

describe('AgentThread streaming GFM, file refs, quiet traces & ergonomics', () => {
  it('renders live unclosed code blocks, full GFM (h4, task lists, blockquotes, strikethrough, hr), and clickable file refs', () => {
    const blocks: AgentThreadCodeBlock[] = [];
    const onFileRefClick = vi.fn();
    const onStop = vi.fn();

    const md = [
      '#### Summary',
      '',
      '> Quoted **context** with ~~old~~ text',
      '',
      '- [x] Updated `server/worktree.ts:142`',
      '- [ ] Check `plain_token`',
      '',
      '---',
      '',
      '```tsx',
      'export const live = true;',
    ].join('\n');

    const { container } = render(
      <AgentThread
        messages={[{ id: 'm1', role: 'assistant', content: md, streaming: true }]}
        renderCodeBlock={(block) => {
          blocks.push(block);
          return <pre data-testid="custom-code">{block.code}</pre>;
        }}
        onFileRefClick={onFileRefClick}
        onStop={onStop}
      />,
    );

    expect(container.querySelector('h6')?.textContent).toBe('Summary');
    expect(container.querySelector('blockquote')?.textContent).toContain('Quoted context with old text');
    expect(container.querySelector('del')?.textContent).toBe('old');
    expect(container.querySelector('hr')).toBeTruthy();
    expect(container.querySelectorAll('.kit-agent-msg-task').length).toBe(2);
    expect(container.querySelector('.kit-agent-msg-task[data-checked="true"]')).toBeTruthy();
    expect(container.querySelector('.kit-agent-msg-task[data-checked="false"]')).toBeTruthy();

    // Unclosed code fence rendered immediately via renderCodeBlock with unclosed: true
    expect(blocks.length).toBe(1);
    expect(blocks[0]).toMatchObject({ lang: 'tsx', code: 'export const live = true;', unclosed: true });
    expect(screen.getByTestId('custom-code').textContent).toBe('export const live = true;');

    // File reference becomes a clickable button; plain inline code stays <code>
    fireEvent.click(screen.getByRole('button', { name: 'server/worktree.ts:142' }));
    expect(onFileRefClick).toHaveBeenCalledWith('server/worktree.ts', 142);
    expect(screen.queryByRole('button', { name: 'plain_token' })).toBeNull();
    expect(screen.getByText('plain_token').tagName).toBe('CODE');

    // Streaming caret + inline Stop button
    expect(container.querySelector('.aui-streaming-caret')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('defaults to a single zero-box quiet trace combining reasoning and tool steps, and supports compactHeader + cards opt-in', () => {
    const { container, rerender } = render(
      <AgentThread
        compactHeader
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            model: 'claude-sonnet',
            timestamp: '10:02',
            reasoning: 'Inspecting git diff first.',
            content: 'Done refactoring.',
            toolCalls: [
              { id: 't1', name: 'read_file', status: 'completed', output: 'file contents' },
              { id: 't2', name: 'run_tests', status: 'running' },
            ],
            approvals: [{ id: 'a1', tool: 'git_push', summary: 'Push branch to origin' }],
          },
        ]}
      />,
    );

    // Single unified quiet trace, zero bordered .kit-agent-tool cards
    expect(container.querySelectorAll('.aui-trace').length).toBe(1);
    expect(container.querySelectorAll('.kit-agent-tool').length).toBe(0);
    expect(container.querySelector('.aui-trace-summary')?.textContent).toContain('Running run_tests · 2 steps');
    // compactHeader hides redundant model/timestamp on completed turn
    expect(screen.queryByText('claude-sonnet')).toBeNull();
    expect(screen.queryByText('10:02')).toBeNull();
    // Compact single-row approval bar when approval.input is omitted
    expect(container.querySelector('.kit-agent-approval[data-compact="true"]')).toBeTruthy();
    // Completed message exposes Copy button
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeTruthy();

    // Explicit traceStyle="cards" restores bordered cards layout
    rerender(
      <AgentThread
        traceStyle="cards"
        defaultExpandTrace
        messages={[
          {
            id: 'm1',
            role: 'assistant',
            reasoning: 'Inspecting git diff first.',
            content: 'Done refactoring.',
            toolCalls: [{ id: 't1', name: 'read_file', status: 'completed', output: 'file contents' }],
          },
        ]}
      />,
    );
    expect(container.querySelectorAll('.aui-trace').length).toBe(0);
    expect(container.querySelectorAll('.kit-agent-tool').length).toBe(1);
    expect(container.querySelector('.kit-agent-reasoning')?.hasAttribute('open')).toBe(true);
  });
});
