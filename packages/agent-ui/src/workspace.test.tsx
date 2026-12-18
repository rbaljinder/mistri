import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import {
  AgentActivity,
  AgentComposer,
  AgentThread,
  SessionHeader,
  SessionTree,
  ApprovalQueue,
  streamStateToApprovals,
  type AgentSessionNode,
} from './index.js';
afterEach(cleanup);

const child: AgentSessionNode = { id: 'sub', title: 'Inspect changes', status: 'waiting_approval', pendingApprovals: 1 };
const parent: AgentSessionNode = {
  id: 'run',
  title: 'Build',
  model: 'Test',
  status: 'running',
  children: [child],
  repositories: [
    { id: 'left', name: 'api', path: '/one/api' },
    { id: 'right', name: 'api', path: '/two/api' },
  ],
};
const last: AgentSessionNode = { id: 'end', title: 'Publish', status: 'completed' };

test('tree navigation stays on the same session across a prepend, and nested actions do not select', () => {
  const select = vi.fn(),
    pin = vi.fn(),
    more = vi.fn();
  const props = {
    onSelect: select,
    onPin: pin,
    defaultCollapsed: true,
    slots: {
      leading: () => 'Avatar',
      trailing: () => (
        <button type="button" onClick={more}>
          More
        </button>
      ),
    },
  };
  const { rerender } = render(<SessionTree sessions={[parent, last]} {...props} />);
  const item = screen.getByRole('treeitem', { name: 'Build' });
  expect(screen.getByTitle('1 child')).toBeTruthy();
  expect(screen.getByText('1 approval')).toBeTruthy();
  expect(screen.getByLabelText('api /one/api')).toBeTruthy();
  expect(screen.getByLabelText('api /two/api')).toBeTruthy();
  fireEvent.click(screen.getAllByText('More')[0]!);
  fireEvent.click(screen.getByLabelText('Pin Build'));
  expect(pin).toHaveBeenCalledWith('run', true);
  expect(more).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByLabelText('Expand Build'));
  expect(select).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByText('Avatar')[0]!);
  expect(select).toHaveBeenCalledWith('run');
  fireEvent.keyDown(item, { key: 'ArrowRight' });
  const sub = screen.getByRole('treeitem', { name: 'Inspect changes' });
  expect(globalThis.document.activeElement).toBe(sub);
  rerender(<SessionTree sessions={[{ ...last, id: 'new', title: 'Prep' }, parent, last]} {...props} />);
  expect(globalThis.document.activeElement).toBe(sub);
  fireEvent.keyDown(sub, { key: 'Enter' });
  expect(select).toHaveBeenLastCalledWith('sub');
  fireEvent.keyDown(sub, { key: 'ArrowLeft' });
  expect(globalThis.document.activeElement).toBe(item);
  fireEvent.keyDown(item, { key: 'ArrowLeft' });
  expect(screen.queryByText('Inspect changes')).toBeNull();
  fireEvent.keyDown(item, { key: 'ArrowDown' });
  expect(globalThis.document.activeElement).toBe(screen.getByRole('treeitem', { name: 'Publish' }));
});

test('a host can reveal a selection, control expansion and filter by checkout with search closed', () => {
  const expand = vi.fn(),
    query = vi.fn();
  const props = {
    onSelect: vi.fn(),
    selectedId: 'sub',
    revealSelected: true,
    onExpandedIdsChange: expand,
    sessions: [parent, last],
    density: 'compact' as const,
    onQueryChange: query,
  };
  const { rerender } = render(<SessionTree {...props} expandedIds={[]} searchable />);
  expect(expand).toHaveBeenCalledWith(['run']);
  expect(screen.queryByText('Inspect changes')).toBeNull();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '/two/api' } });
  expect(query).toHaveBeenCalledWith('/two/api');
  rerender(<SessionTree {...props} expandedIds={['run']} query="/two/api" toolbar={<button>Find</button>} />);
  expect(screen.getByText('Build')).toBeTruthy();
  expect(screen.queryByText('Publish')).toBeNull();
  rerender(<SessionTree {...props} expandedIds={['run']} query="" filter="waiting" />);
  expect(screen.getByRole('treeitem', { name: 'Inspect changes' }).getAttribute('aria-selected')).toBe('true');
});

test('a capability change during dispatch preserves the draft and focus, including transitions to read-only', async () => {
  const reset = vi.fn();
  let finish!: (value: boolean) => void;
  const props = {
    value: 'keep',
    variant: 'integrated' as const,
    onValueChange: reset,
    onIntent: () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  };
  const { rerender } = render(<AgentComposer {...props} capabilities={{ reply: true }} />);
  const editor = screen.getByRole('textbox');
  editor.focus();
  fireEvent.keyDown(editor, { key: 'Enter' });
  rerender(<AgentComposer {...props} capabilities={{}} action="readOnly" />);
  await act(async () => finish(true));
  expect(reset).not.toHaveBeenCalled();
  expect(globalThis.document.activeElement).toBe(editor);
  expect(screen.queryByRole('button')).toBeNull();
  const submit = vi.fn();
  rerender(<AgentComposer {...props} onSubmit={submit} action="review" capabilities={{ resume: true }} />);
  fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
  expect(submit).not.toHaveBeenCalled();
  rerender(<AgentComposer {...props} onSubmit={submit} action="resume" capabilities={{ resume: true }} />);
  fireEvent.click(screen.getByText('Resume'));
  expect(submit).toHaveBeenCalledWith('keep');
});

test('scoped approvals do not offer persistent or batch decisions, including after stream conversion', () => {
  const deny = vi.fn(),
    approve = vi.fn();
  const approvals = streamStateToApprovals({
    status: 'streaming',
    text: '',
    reasoning: '',
    toolCalls: [],
    diffs: [],
    error: null,
    pendingApprovals: [
      {
        id: 'a',
        tool: 'Edit',
        summary: 'Review',
        once: ['deny'],
        risk: 'low',
        checkout: '/one/api',
        scope: 'Current turn',
        patch: '-old\n+new',
      },
      { id: 'b', tool: 'Edit', summary: 'Observe', once: [] },
    ],
  });
  render(
    <ApprovalQueue
      approvals={approvals}
      onApprove={approve}
      onDeny={deny}
      onAlwaysAllow={approve}
      onApproveAll={approve}
      onApproveAllLowRisk={approve}
    />,
  );
  expect(screen.queryByText(/Always allow|Approve all/)).toBeNull();
  expect(screen.getByText('/one/api')).toBeTruthy();
  expect(screen.getByText('Full diff').parentElement?.textContent).toContain('-old\n+new');
  fireEvent.click(screen.getAllByText('Allow once')[0]!);
  fireEvent.click(screen.getAllByText('Deny once')[0]!);
  expect(approve).not.toHaveBeenCalled();
  expect(deny).toHaveBeenCalledWith('a');
});

test('detail tabs keep the draft, expose unknown usage and replace stale streaming while waiting', () => {
  const select = vi.fn();
  function Detail() {
    const [activity, setActivity] = useState(true);
    const [value, setValue] = useState('');
    return (
      <>
        <SessionHeader
          title="Build"
          usage={activity ? 'Usage unavailable' : 0}
          tabs={<button onClick={() => setActivity(!activity)}>View</button>}
        />
        {activity ? (
          <AgentActivity
            onSelectSession={select}
            events={[{ id: 'a', title: 'Edit', detail: <pre>Patch</pre>, child: { id: 'sub', label: 'Inspect' } }]}
          />
        ) : (
          <AgentThread
            density="compact"
            renderRole={() => 'Worker'}
            messages={[
              {
                id: 'a',
                role: 'assistant',
                turnState: 'streaming',
                streaming: true,
                content: 'Hello',
                approvals: [{ id: 'a', tool: 'Edit', summary: 'Change' }],
              },
            ]}
          />
        )}
        <AgentComposer value={value} onValueChange={setValue} />
      </>
    );
  }
  render(<Detail />);
  expect(screen.getByText('Usage unavailable')).toBeTruthy();
  fireEvent.click(screen.getByText('Inspect'));
  expect(select).toHaveBeenCalledWith('sub');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep' } });
  fireEvent.click(screen.getByText('View'));
  expect(screen.getByText('0')).toBeTruthy();
  expect(screen.getByDisplayValue('Keep')).toBeTruthy();
  expect(screen.getByText('Worker')).toBeTruthy();
  expect(screen.getByText('Awaiting decision')).toBeTruthy();
  expect(screen.queryByText(/Streaming/)).toBeNull();
});

test('search reveals matching children temporarily and restores the selection path without discarding other expanded IDs', () => {
  const change = vi.fn();
  const props = {
    sessions: [parent, { ...last, children: [{ ...child, id: 'aux', title: 'Other' }] }],
    expandedIds: ['end'],
    onExpandedIdsChange: change,
    onSelect: vi.fn(),
    revealSelected: true,
  };
  const { rerender } = render(<SessionTree {...props} query="inspect" />);
  expect(screen.getByText('Inspect changes')).toBeTruthy();
  expect(change).not.toHaveBeenCalled();
  rerender(<SessionTree {...props} query="" />);
  expect(screen.queryByText('Inspect changes')).toBeNull();
  expect(screen.getByText('Other')).toBeTruthy();
  rerender(<SessionTree {...props} query="inspect" selectedId="sub" />);
  expect(change).not.toHaveBeenCalled();
  rerender(<SessionTree {...props} query="" selectedId="sub" />);
  expect(change).toHaveBeenCalledWith(['end', 'run']);
});

test('polling with a custom activity renderer retains an open patch and keyboard focus', () => {
  const view = (text: string) => (
    <AgentActivity
      events={[{ id: 'edit', title: text }]}
      renderEvent={(item) => (
        <details>
          <summary>Patch</summary>
          {item.title}
        </details>
      )}
    />
  );
  const { rerender } = render(view('Before'));
  const summary = screen.getByText('Patch');
  summary.focus();
  fireEvent.click(summary);
  rerender(view('After'));
  expect(globalThis.document.activeElement).toBe(summary);
  expect(summary.closest('details')!.open).toBe(true);
  expect(screen.getByText('After')).toBeTruthy();
});
