/**
 * Component tests for `@mistriwork/agent-ui`: `<AgentThread>`, `<AgentComposer>`, and `<DiffView>`.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentComposer, AgentThread, DiffView, parseUnifiedDiff } from './index.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AgentThread', () => {
  test('renders messages, fenced code blocks, reasoning, tool calls, and interactive approval cards', () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    render(
      <AgentThread
        onApprove={onApprove}
        onDeny={onDeny}
        messages={[
          { id: 'm1', role: 'user', content: 'Refactor the parser' },
          {
            id: 'm2',
            role: 'assistant',
            model: 'claude-sonnet',
            reasoning: 'Checking AST nodes first.',
            content: 'Here is the updated helper:\n\n```ts\nexport const ok = true;\n```',
            toolCalls: [{ id: 'tc1', name: 'git_diff', status: 'completed', output: '1 file changed' }],
            approvals: [
              {
                id: 'ap1',
                tool: 'write_file',
                risk: 'high',
                summary: 'Write src/parser.ts',
                input: { path: 'src/parser.ts' },
              },
            ],
          },
        ]}
      />,
    );

    expect(screen.getByText('Refactor the parser')).toBeTruthy();
    expect(screen.getByText('claude-sonnet')).toBeTruthy();
    expect(screen.getByText('Checking AST nodes first.')).toBeTruthy();
    expect(screen.getByText('export const ok = true;')).toBeTruthy();
    expect(screen.getByText('git_diff')).toBeTruthy();
    expect(screen.getByText('1 file changed')).toBeTruthy();
    expect(screen.getByText('Write src/parser.ts')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onApprove).toHaveBeenCalledWith('ap1');

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onDeny).toHaveBeenCalledWith('ap1');
  });
});

describe('AgentComposer', () => {
  test('submits via button and Cmd/Ctrl+Enter, renders slots and stop control when busy', () => {
    const onValueChange = vi.fn();
    const onSubmit = vi.fn();
    const onStop = vi.fn();

    const { rerender } = render(
      <AgentComposer value="Run tests" onValueChange={onValueChange} onSubmit={onSubmit} slots={<span>model: gpt-5</span>} />,
    );

    expect(screen.getByText('model: gpt-5')).toBeTruthy();
    const textarea = screen.getByRole('textbox');
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith('Run tests');

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSubmit).toHaveBeenCalledTimes(2);

    rerender(<AgentComposer value="Run tests" onValueChange={onValueChange} onSubmit={onSubmit} busy onStop={onStop} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe('DiffView', () => {
  const SAMPLE_DIFF = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    '-export const x = 1;',
    '+export const x = 2;',
    ' export const y = 3;',
    'diff --git a/src/b.ts b/src/b.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/b.ts',
    '@@ -0,0 +1,1 @@',
    '+export const z = 4;',
  ].join('\n');

  test('parses unified diff, filters files, and invokes onLineComment', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    expect(parsed.length).toBe(2);
    expect(parsed[0]?.additions).toBe(1);
    expect(parsed[0]?.deletions).toBe(1);
    expect(parsed[1]?.status).toBe('A');

    const onSelectFile = vi.fn();
    const onLineComment = vi.fn();

    render(<DiffView diff={SAMPLE_DIFF} onSelectFile={onSelectFile} onLineComment={onLineComment} />);

    expect(screen.getByText('src/a.ts')).toBeTruthy();
    expect(screen.getByText('src/b.ts')).toBeTruthy();
    expect(screen.getByText('+export const x = 2;')).toBeTruthy();
    expect(screen.getByText('+export const z = 4;')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'A src/b.ts' }));
    expect(onSelectFile).toHaveBeenCalledWith('src/b.ts');

    fireEvent.click(screen.getByRole('button', { name: 'Comment on line 1 of src/b.ts' }));
    expect(onLineComment).toHaveBeenCalledWith('src/b.ts', 1, 'export const z = 4;');
  });
});
