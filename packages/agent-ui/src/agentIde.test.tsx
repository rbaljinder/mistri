/**
 * Component tests for `@mistriwork/agent-ui`: `<AgentThread>`, `<AgentComposer>`, and `<DiffView>`.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Activity, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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

  test('renders multi-root diff groups with collapsible headers and truncates large files with maxLinesPerFile', () => {
    const onSelectInRoot = vi.fn();
    const bigLines = Array.from({ length: 25 }, (_, i) => ({
      kind: 'add' as const,
      newLine: i + 1,
      content: `line-${i + 1}`,
    }));

    render(
      <DiffView
        maxLinesPerFile={10}
        onSelectInRoot={onSelectInRoot}
        roots={[
          {
            id: 'api',
            label: 'api',
            badge: 'main',
            files: [
              { path: 'src/server.ts', status: 'M', additions: 25, deletions: 0, lines: bigLines },
              { path: 'src/routes.ts', status: 'A', additions: 1, deletions: 0, lines: [{ kind: 'add', newLine: 1, content: 'route()' }] },
            ],
          },
          {
            id: 'web',
            label: 'web',
            diff: 'diff --git a/src/App.tsx b/src/App.tsx\n--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-old\n+new',
          },
        ]}
      />,
    );

    expect(screen.getByRole('region', { name: 'api' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'web' })).toBeTruthy();
    expect(screen.getByText('+line-10')).toBeTruthy();
    expect(screen.queryByText('+line-11')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show all 25 lines' }));
    expect(screen.getByText('+line-25')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'A src/routes.ts' }));
    expect(onSelectInRoot).toHaveBeenCalledWith('api', 'src/routes.ts');

    // Collapse the web root header.
    fireEvent.click(screen.getByRole('button', { name: /web/ }));
    expect(screen.queryByText('+new')).toBeNull();
  });
});

describe('AgentThread long-session performance', () => {
  test('windows long histories, lazy-mounts tool input JSON, and caps inline tool output', () => {
    const messages = Array.from({ length: 8 }, (_, idx) => ({
      id: `m-${idx + 1}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn message #${idx + 1}`,
      ...(idx === 7
        ? {
            toolCalls: [
              {
                id: 'tc-big',
                name: 'read_log',
                status: 'completed' as const,
                input: { secretKey: 'LAZY_PAYLOAD_MARKER' },
                output: 'A'.repeat(40) + 'TAIL_END_MARKER',
              },
            ],
          }
        : {}),
    }));

    render(<AgentThread messages={messages} initialVisibleCount={3} loadMoreStep={2} maxToolOutputChars={20} />);

    // Only latest 3 messages (6, 7, 8) are rendered initially.
    expect(screen.queryByText('Turn message #1')).toBeNull();
    expect(screen.queryByText('Turn message #5')).toBeNull();
    expect(screen.getByText('Turn message #6')).toBeTruthy();
    expect(screen.getByText('Turn message #8')).toBeTruthy();

    // Tool input JSON is NOT mounted while details is closed.
    expect(screen.queryByText(/LAZY_PAYLOAD_MARKER/)).toBeNull();
    const details = screen.getByText('Input').closest('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(screen.getByText(/LAZY_PAYLOAD_MARKER/)).toBeTruthy();

    // Tool output is truncated until "Show full output" is clicked.
    expect(screen.queryByText(/TAIL_END_MARKER/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show full output' }));
    expect(screen.getByText(/TAIL_END_MARKER/)).toBeTruthy();

    // Reveal 2 earlier messages (4 & 5), then Show all.
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 earlier' }));
    expect(screen.getByText('Turn message #4')).toBeTruthy();
    expect(screen.queryByText('Turn message #3')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText('Turn message #1')).toBeTruthy();
  });

  test('renders tabular durationMs pills on quiet and card tool call rows', () => {
    render(
      <AgentThread
        defaultExpandTrace
        messages={[
          {
            id: 'm-dur',
            role: 'assistant',
            content: 'Audited export handler.',
            toolCalls: [
              { id: 't-1', name: 'read_file', label: 'Read TenantAuditLog.tsx', status: 'completed', durationMs: 142 },
              {
                id: 't-2',
                name: 'search',
                label: 'Search IntegrationsForm.css',
                status: 'completed',
                durationMs: 38,
                output: 'Matched 2 lines',
              },
            ],
          },
        ]}
      />,
    );

    expect(screen.getByText('Read TenantAuditLog.tsx')).toBeTruthy();
    expect(screen.getByText('142ms')).toBeTruthy();
    expect(screen.getByText('Search IntegrationsForm.css')).toBeTruthy();
    expect(screen.getByText('38ms')).toBeTruthy();
  });
});

test('composer keeps rejected drafts, prioritizes suggestions and takes one immutable intent', async () => {
  const onIntent = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const onValueChange = vi.fn();
  const props = {
    value: 'ninth',
    onValueChange,
    onIntent,
    attachments: [{ id: 'a', label: 'file', text: 'original' }],
    running: true,
    onStop: vi.fn(),
  };
  const { rerender } = render(<AgentComposer {...props} />);
  const editor = screen.getByRole('textbox');
  const enter = (options = {}) => fireEvent.keyDown(editor, { key: 'Enter', ...options });
  expect(enter({ shiftKey: true })).toBe(true);
  enter({ isComposing: true });
  rerender(<AgentComposer {...props} onComposerKeyDown={(event) => event.preventDefault()} />);
  enter();
  expect(onIntent).not.toHaveBeenCalled();
  rerender(<AgentComposer {...props} />);
  await act(async () => {
    enter();
    enter();
  });
  expect(onIntent).toHaveBeenCalledTimes(1);
  expect(onValueChange).not.toHaveBeenCalled();
  const first = onIntent.mock.calls[0]![0];
  props.attachments[0]!.text = 'changed';
  expect(first.intent).toBe('queue');
  expect(first.attachments[0].text).toBe('original');
  expect(Object.isFrozen(first.attachments[0])).toBe(true);
  await act(async () => {
    enter({ ctrlKey: true });
  });
  expect(onIntent.mock.calls[1]![0].intent).toBe('steer');
  expect(onValueChange).toHaveBeenCalledWith('');
  rerender(<AgentComposer {...props} submitDisabled />);
  enter();
  expect(onIntent).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(props.onStop).toHaveBeenCalledOnce();
});
test('accepting an earlier send preserves newer edits', async () => {
  let accept!: () => void;
  const onIntent = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        accept = () => resolve(true);
      }),
  );
  const change = vi.fn();
  const view = (text: string) => <AgentComposer value={text} onValueChange={change} onIntent={onIntent} />;
  const { rerender } = render(view('first'));
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(onIntent).toHaveBeenCalledWith(expect.objectContaining({ intent: 'send' }));
  rerender(view('second'));
  await act(async () => accept());
  expect(change).not.toHaveBeenCalled();
});
test('accepting a send still clears the draft across equivalent attachment array rerenders', async () => {
  let accept!: () => void;
  const onIntent = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        accept = () => resolve(true);
      }),
  );
  const change = vi.fn();
  const renderWithFreshArray = () => (
    <AgentComposer value="ship it" onValueChange={change} onIntent={onIntent} attachments={[{ id: 'a1', label: 'notes.md' }]} />
  );
  const { rerender } = render(renderWithFreshArray());
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  rerender(renderWithFreshArray());
  await act(async () => accept());
  expect(change).toHaveBeenCalledWith('');
});
test('a saved thread anchor restores the message and reports the visible offset', () => {
  const anchor = vi.fn();
  const bounds = vi.spyOn(globalThis.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this.dataset.messageId === 'm2' ? 120 : 20;
    return { top, bottom: top + 90 } as DOMRect;
  });
  try {
    const { container } = render(
      <AgentThread
        stickyScroll
        initialAnchor={{ messageId: 'm2', offset: -5 }}
        onAnchorChange={anchor}
        messages={[
          { id: 'm1', role: 'user', content: 'one' },
          { id: 'm2', role: 'assistant', content: 'two' },
        ]}
      />,
    );
    const thread = container.querySelector('.kit-agent-thread')!;
    expect(thread.scrollTop).toBe(105);
    Object.defineProperty(thread, 'scrollHeight', { value: 600 });
    fireEvent.scroll(thread);
    expect(anchor).toHaveBeenCalledWith({ messageId: 'm1', offset: 0 });
  } finally {
    bounds.mockRestore();
  }
});

test('a message accepted while the composer is hidden is gone from the box when it is shown again', async () => {
  let accept!: (accepted: boolean) => void;
  const Chat = () => {
    const [text, setText] = useState('Ship it');
    return <AgentComposer value={text} onValueChange={setText} onIntent={() => new Promise<boolean>((done) => (accept = done))} />;
  };
  const at = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Chat />
    </Activity>
  );
  const view = render(at('visible'));
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  view.rerender(at('hidden'));
  await act(async () => accept(true));
  await act(async () => view.rerender(at('visible')));
  expect(screen.getByRole('textbox').textContent).not.toContain('Ship it');
});
