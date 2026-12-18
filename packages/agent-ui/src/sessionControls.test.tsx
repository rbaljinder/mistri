import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentComposer, AgentThread, SessionTree, ApprovalQueue, streamStateToThreadMessage } from './index.js';
afterEach(cleanup);

test('changing run controls preserves the draft and gates each keyboard intent', async () => {
  const onIntent = vi.fn(() => false);
  const props = { value: 'Keep this draft', onValueChange: vi.fn(), onIntent, onStop: vi.fn(), running: true };
  const { rerender } = render(<AgentComposer {...props} capabilities={{}} />);
  const editor = screen.getByRole('textbox');
  const enter = (ctrlKey = false) => fireEvent.keyDown(editor, { key: 'Enter', ctrlKey });
  enter();
  enter(true);
  expect(onIntent).not.toHaveBeenCalled();
  expect(screen.queryByText('Stop')).toBeNull();
  rerender(<AgentComposer {...props} capabilities={{ steer: true, cancel: true }} />);
  fireEvent.click(screen.getByText('Stop'));
  expect(props.onStop).toHaveBeenCalledOnce();
  enter();
  expect(onIntent).not.toHaveBeenCalled();
  enter(true);
  expect(onIntent).toHaveBeenCalledWith(expect.objectContaining({ intent: 'steer' }));
  await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Steer' })).toBeEnabled());
  rerender(<AgentComposer {...props} capabilities={{ queue: true }} />);
  enter(true);
  expect(onIntent).toHaveBeenCalledTimes(1);
  enter();
  expect(onIntent).toHaveBeenLastCalledWith(expect.objectContaining({ intent: 'queue' }));
  await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Queue' })).toBeEnabled());
  rerender(<AgentComposer {...props} running={false} capabilities={{ reply: true }} pendingDecision />);
  enter();
  expect(onIntent).toHaveBeenCalledTimes(2);
  rerender(<AgentComposer {...props} running={false} capabilities={{ reply: true }} />);
  enter();
  expect(onIntent).toHaveBeenLastCalledWith(expect.objectContaining({ intent: 'send' }));
  expect(editor).toHaveValue(props.value);
  expect(props.onValueChange).not.toHaveBeenCalled();
});

test('an observed session cannot be stopped, while a resumable child exposes Resume', () => {
  const resume = vi.fn();
  render(
    <SessionTree
      sessions={[
        {
          id: 'log',
          title: 'Log',
          status: 'running',
          capabilities: {},
          children: [{ id: 'acp', title: 'ACP', status: 'paused', capabilities: { resume: true } }],
        },
      ]}
      onSelect={vi.fn()}
      onResume={resume}
      onCancel={vi.fn()}
    />,
  );
  expect(screen.queryByText('Stop')).toBeNull();
  fireEvent.click(screen.getByText('Resume'));
  expect(resume).toHaveBeenCalledWith('acp');
});

test('waiting and stopped turns take precedence over stale streaming flags', () => {
  const approval = { id: 'a', tool: 'Edit', summary: 'Review edit' };
  const waiting = streamStateToThreadMessage({
    status: 'streaming',
    text: '',
    reasoning: '',
    toolCalls: [],
    pendingApprovals: [approval],
    diffs: [],
    error: null,
  })!;
  expect(waiting.streaming).toBe(false);
  const { container } = render(
    <AgentThread messages={[waiting, { id: 'stop', role: 'assistant', content: 'Done', streaming: true, turnState: 'stopped' }]} />,
  );
  expect(container.querySelector('.aui-streaming-caret')).toBeNull();
  expect(screen.getByText('Awaiting decision')).toBeTruthy();
  expect(screen.getByText('Stopped')).toBeTruthy();
});
test('permission fields show a safe summary and the exact supplied raw source', () => {
  const raw = ' { "key" : "<input>" }\n';
  const { container } = render(
    <ApprovalQueue
      approvals={[{ id: 'a', tool: 'Edit', summary: 'Review', details: [{ label: 'File', value: 'index.ts' }], rawInput: raw }]}
      onApprove={vi.fn()}
      onDeny={vi.fn()}
    />,
  );
  expect(screen.getByText('index.ts')).toBeTruthy();
  expect(container.querySelector('details code')?.textContent).toBe(raw);
  expect(container.querySelector('details input')).toBeNull();
});
