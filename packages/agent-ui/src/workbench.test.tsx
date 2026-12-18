/**
 * Component & helper tests for `@mistriwork/agent-ui` shell, orchestrator,
 * tooling, enhanced thread/composer, and stream bridge primitives.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  AgentComposer,
  AgentThread,
  ApprovalQueue,
  CommandPalette,
  ModeSwitcher,
  ModelPicker,
  PlanView,
  RaceCompare,
  SessionTree,
  StatusBar,
  TabStrip,
  TerminalOutput,
  ToolCallInspector,
  WorkbenchLayout,
  mergeStreamingTurn,
  parseAnsiLine,
  streamStateToApprovals,
  streamStateToDiffFiles,
  streamStateToThreadMessage,
  streamStateToToolCalls,
} from './index.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Workbench shell primitives', () => {
  test('WorkbenchLayout renders panes, supports collapse, and resizes via keyboard separator', () => {
    const onLayoutChange = vi.fn();
    const { rerender } = render(
      <WorkbenchLayout
        header={<div>Header bar</div>}
        sidebar={<div>Sidebar rail</div>}
        main={<div>Main editor</div>}
        inspector={<div>Inspector rail</div>}
        bottom={<div>Bottom logs</div>}
        statusBar={<StatusBar items={[{ id: 'branch', label: 'git', value: 'main', tone: 'good' }]} />}
        defaultSidebarWidth={240}
        onLayoutChange={onLayoutChange}
      />,
    );

    expect(screen.getByText('Header bar')).toBeTruthy();
    expect(screen.getByText('Sidebar rail')).toBeTruthy();
    expect(screen.getByText('Main editor')).toBeTruthy();
    expect(screen.getByText('Inspector rail')).toBeTruthy();
    expect(screen.getByText('Bottom logs')).toBeTruthy();
    expect(screen.getByText('git: main')).toBeTruthy();

    const sidebarHandle = screen.getByRole('separator', { name: 'Resize sidebar' });
    fireEvent.keyDown(sidebarHandle, { key: 'ArrowRight' });
    expect(onLayoutChange).toHaveBeenCalledWith(expect.objectContaining({ sidebarWidth: 256 }));

    rerender(<WorkbenchLayout sidebar={<div>Sidebar rail</div>} main={<div>Main editor</div>} sidebarCollapsed />);
    expect(screen.queryByText('Sidebar rail')).toBeNull();
  });

  test('TabStrip supports selection, close action, dirty marker, and arrow navigation', () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <TabStrip
        activeId="t1"
        onSelect={onSelect}
        onClose={onClose}
        tabs={[
          { id: 't1', label: 'index.ts', dirty: true },
          { id: 't2', label: 'parser.ts', badge: 'M', tone: 'warning' },
        ]}
      />,
    );

    const firstTab = screen.getByRole('tab', { name: /index\.ts/ });
    expect(firstTab.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(firstTab, { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenCalledWith('t2');

    fireEvent.click(screen.getByRole('button', { name: 'Close parser.ts' }));
    expect(onClose).toHaveBeenCalledWith('t2');
  });

  test('CommandPalette filters commands, selects on Enter, and toggles on Cmd/Ctrl+K', () => {
    const onOpenChange = vi.fn();
    const onSelect = vi.fn();
    render(
      <CommandPalette
        open
        bindHotkey
        onOpenChange={onOpenChange}
        onSelect={onSelect}
        items={[
          { id: 'c1', label: 'Open diff view', group: 'View', shortcut: '⌘D' },
          { id: 'c2', label: 'Start race run', group: 'Agents', description: 'Compare 3 models' },
        ]}
      />,
    );

    const input = screen.getByRole('combobox', { name: 'Search commands' });
    fireEvent.change(input, { target: { value: 'race' } });
    expect(screen.queryByText('Open diff view')).toBeNull();
    expect(screen.getByText('Start race run')).toBeTruthy();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'c2' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('Orchestrator primitives', () => {
  test('SessionTree renders nested sessions, collapses children, and invokes select/fork/cancel', () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const onFork = vi.fn();
    render(
      <SessionTree
        selectedId="s1"
        filterable
        onSelect={onSelect}
        onCancel={onCancel}
        onFork={onFork}
        sessions={[
          {
            id: 's1',
            title: 'Refactor auth',
            status: 'running',
            model: 'claude-sonnet',
            children: [{ id: 's1-sub', title: 'Write unit tests', status: 'waiting_approval', pendingApprovals: 1 }],
          },
        ]}
      />,
    );

    expect(screen.getByText('Refactor auth')).toBeTruthy();
    expect(screen.getByText('Write unit tests')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Write unit tests' }));
    expect(onSelect).toHaveBeenCalledWith('s1-sub');

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onCancel).toHaveBeenCalledWith('s1');

    fireEvent.click(screen.getAllByRole('button', { name: 'Fork' })[0]!);
    expect(onFork).toHaveBeenCalledWith('s1');

    fireEvent.click(screen.getByRole('button', { name: 'Collapse Refactor auth' }));
    expect(screen.queryByText('Write unit tests')).toBeNull();
  });

  test('RaceCompare displays candidates, metrics, checks, and winner selection', () => {
    const onPickWinner = vi.fn();
    const onInspect = vi.fn();
    render(
      <RaceCompare
        winnerId="r1"
        onPickWinner={onPickWinner}
        onInspect={onInspect}
        candidates={[
          {
            id: 'r1',
            label: 'Run A',
            model: 'claude-sonnet',
            status: 'completed',
            durationLabel: '14s',
            additions: 42,
            deletions: 9,
            checks: [{ label: 'tests', passed: true }],
          },
          {
            id: 'r2',
            label: 'Run B',
            model: 'gpt-5',
            status: 'completed',
            durationLabel: '11s',
            checks: [{ label: 'tests', passed: false }],
          },
        ]}
      />,
    );

    expect(screen.getByText('Winner')).toBeTruthy();
    expect(screen.getByText('+42')).toBeTruthy();
    expect(screen.getByText('✓ tests')).toBeTruthy();
    expect(screen.getByText('✗ tests')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Pick winner' }));
    expect(onPickWinner).toHaveBeenCalledWith('r2');

    fireEvent.click(screen.getAllByRole('button', { name: 'Inspect diff' })[0]!);
    expect(onInspect).toHaveBeenCalledWith('r1');
  });

  test('ApprovalQueue handles single approve/deny, always allow, and batch approve low-risk', () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const onAlwaysAllow = vi.fn();
    const onApproveAllLowRisk = vi.fn();
    render(
      <ApprovalQueue
        onApprove={onApprove}
        onDeny={onDeny}
        onAlwaysAllow={onAlwaysAllow}
        onApproveAllLowRisk={onApproveAllLowRisk}
        approvals={[
          { id: 'a1', tool: 'read_file', risk: 'low', summary: 'Read package.json', agentLabel: 'Researcher' },
          { id: 'a2', tool: 'run_shell', risk: 'high', summary: 'Run deploy script', input: { cmd: 'deploy' } },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Approve all low-risk (1)' }));
    expect(onApproveAllLowRisk).toHaveBeenCalledWith(['a1']);

    fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[0]!);
    expect(onApprove).toHaveBeenCalledWith('a1');

    fireEvent.click(screen.getAllByRole('button', { name: 'Deny' })[1]!);
    expect(onDeny).toHaveBeenCalledWith('a2');

    fireEvent.click(screen.getAllByRole('button', { name: 'Always allow' })[0]!);
    expect(onAlwaysAllow).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }));
  });

  test('PlanView displays completion ratio and step statuses', () => {
    render(
      <PlanView
        title="Migration plan"
        steps={[
          { id: '1', title: 'Inspect schema', status: 'completed' },
          { id: '2', title: 'Generate migration', status: 'in_progress', detail: 'Adding indexes' },
          { id: '3', title: 'Run verification', status: 'pending' },
        ]}
      />,
    );

    expect(screen.getByText('Migration plan')).toBeTruthy();
    expect(screen.getByText('1/3')).toBeTruthy();
    expect(screen.getByText('Adding indexes')).toBeTruthy();
  });
});

describe('Tools, terminal, controls, enhanced thread/composer & streamBridge', () => {
  test('ToolCallInspector renders calls, filters by status, and displays input/output', () => {
    render(
      <ToolCallInspector
        calls={[
          { id: 'c1', name: 'read_file', status: 'completed', durationMs: 12, input: { path: 'a.ts' }, output: 'ok' },
          { id: 'c2', name: 'run_tests', status: 'failed', durationMs: 450, error: 'AssertionError' },
        ]}
      />,
    );

    expect(screen.getByText('read_file')).toBeTruthy();
    expect(screen.getByText('AssertionError')).toBeTruthy();
    expect(screen.getByText('450ms')).toBeTruthy();
  });

  test('TerminalOutput parses ANSI colors safely and filters lines', () => {
    const esc = String.fromCharCode(0x1b);
    const segs = parseAnsiLine(`${esc}[1;32mPASS${esc}[0m src/a.test.ts`);
    expect(segs).toEqual([
      { text: 'PASS', className: 'aui-ansi-bold aui-ansi-green' },
      { text: ' src/a.test.ts', className: undefined },
    ]);

    const onClear = vi.fn();
    render(
      <TerminalOutput
        title="vitest"
        running
        searchable
        onClear={onClear}
        text={`${esc}[32mPASS${esc}[0m alpha\n${esc}[31mFAIL${esc}[0m beta`}
      />,
    );

    expect(screen.getByText('Running')).toBeTruthy();
    const filter = screen.getByRole('textbox', { name: 'Filter output' });
    fireEvent.change(filter, { target: { value: 'beta' } });
    expect(screen.queryByText(/alpha/)).toBeNull();
    expect(screen.getByText(/beta/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  test('ModeSwitcher and ModelPicker emit selection updates', () => {
    const onMode = vi.fn();
    const onModel = vi.fn();
    render(
      <div>
        <ModeSwitcher value="agent" onValueChange={onMode} />
        <ModelPicker
          value="claude-sonnet"
          onValueChange={onModel}
          models={[
            { id: 'claude-sonnet', label: 'Claude Sonnet', provider: 'Anthropic' },
            { id: 'gpt-5', label: 'GPT-5', provider: 'OpenAI' },
          ]}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Plan' }));
    expect(onMode).toHaveBeenCalledWith('plan');
    expect(screen.getByText(/Claude Sonnet/)).toBeTruthy();
  });

  test('AgentThread renderCodeBlock and AgentComposer attachments + slash commands work', () => {
    render(
      <AgentThread
        messages={[{ id: 'm1', role: 'assistant', content: '```ts\nconst n = 1;\n```' }]}
        renderCodeBlock={(block) => <div data-testid="custom-code">{`${block.lang}:${block.code}`}</div>}
      />,
    );
    expect(screen.getByTestId('custom-code').textContent).toBe('ts:const n = 1;');

    const onValueChange = vi.fn();
    const onRemoveAttachment = vi.fn();
    const onSelectSlashCommand = vi.fn();
    render(
      <AgentComposer
        value="/pl"
        onValueChange={onValueChange}
        onSubmit={() => {}}
        attachments={[{ id: 'att1', label: 'src/index.ts', range: 'L10-20' }]}
        onRemoveAttachment={onRemoveAttachment}
        slashCommands={[
          { name: 'plan', description: 'Create an execution plan' },
          { name: 'review', description: 'Review current diff' },
        ]}
        onSelectSlashCommand={onSelectSlashCommand}
      />,
    );

    expect(screen.getByText('src/index.ts:L10-20')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove src/index.ts' }));
    expect(onRemoveAttachment).toHaveBeenCalledWith('att1');

    expect(screen.getByText('/plan')).toBeTruthy();
    expect(screen.queryByText('/review')).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /\/plan/ }));
    expect(onSelectSlashCommand).toHaveBeenCalledWith(expect.objectContaining({ name: 'plan' }));
    expect(onValueChange).toHaveBeenCalledWith('/plan ');
  });

  test('streamBridge converts AgentStreamState to thread messages, approvals, tool calls, and diffs', () => {
    const stream = {
      status: 'streaming' as const,
      text: 'Patching parser…',
      reasoning: 'Checking AST',
      toolCalls: [{ id: 'tc1', name: 'edit_file', status: 'completed' as const, input: { path: 'a.ts' }, output: 'ok' }],
      pendingApprovals: [{ id: 'ap1', tool: 'run_shell', risk: 'medium' as const, summary: 'Run tests' }],
      diffs: [{ path: 'src/a.ts', patch: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-1\n+2' }],
      error: null,
    };

    const msg = streamStateToThreadMessage(stream, { id: 'live-1', model: 'claude-sonnet' });
    expect(msg?.streaming).toBe(false);
    expect(msg?.turnState).toBe('pending_decision');
    expect(msg?.model).toBe('claude-sonnet');
    expect(msg?.toolCalls?.[0]?.name).toBe('edit_file');

    const merged = mergeStreamingTurn([{ id: 'u1', role: 'user', content: 'Fix bug' }], stream, { id: 'live-1' });
    expect(merged.length).toBe(2);
    expect(merged[1]?.id).toBe('live-1');

    expect(streamStateToToolCalls(stream)[0]?.input).toEqual({ path: 'a.ts' });
    expect(streamStateToApprovals(stream, { sessionId: 's1', agentLabel: 'Coder' })[0]?.agentLabel).toBe('Coder');
    expect(streamStateToDiffFiles(stream)[0]?.path).toBe('src/a.ts');

    // Idle open SSE connection with empty payload must NOT render a phantom "Streaming..." assistant card.
    const idleOpen = {
      status: 'idle' as const,
      connectionStatus: 'open' as const,
      turnStatus: 'idle' as const,
      text: '',
      reasoning: '',
      toolCalls: [],
      pendingApprovals: [],
      diffs: [],
      error: null,
    };
    expect(streamStateToThreadMessage(idleOpen)).toBeNull();
    expect(mergeStreamingTurn([{ id: 'u1', role: 'user', content: 'Hi' }], idleOpen)).toHaveLength(1);

    // Even a legacy snapshot with status: 'streaming' and zero payload/turnStatus must not render a phantom card.
    expect(streamStateToThreadMessage({ ...idleOpen, status: 'streaming', turnStatus: undefined })).toBeNull();

    // Once turnStatus is explicitly 'streaming' (e.g. turn.start received), render the active assistant turn.
    const started = streamStateToThreadMessage({ ...idleOpen, status: 'streaming', turnStatus: 'streaming' });
    expect(started?.streaming).toBe(true);
    expect(started?.content).toBe('');

    // Paused approval turn renders without streaming spinner.
    const paused = streamStateToThreadMessage({
      ...idleOpen,
      status: 'streaming',
      turnStatus: 'paused',
      pendingApprovals: [{ id: 'ap1', tool: 'exec', summary: 'Run tests' }],
    });
    expect(paused?.streaming).toBe(false);
    expect(paused?.approvals).toHaveLength(1);
  });

  test('SessionTree supports repos pills, pinned-first ordering, archived tab, inline rename, watch/pin/archive, and custom slots', () => {
    const onSelect = vi.fn();
    const onRename = vi.fn();
    const onWatch = vi.fn();
    const onPin = vi.fn();
    const onArchive = vi.fn();

    render(
      <SessionTree
        filterable
        searchable
        onSelect={onSelect}
        onRename={onRename}
        onWatch={onWatch}
        onPin={onPin}
        onArchive={onArchive}
        renderNodeBadges={(node) => <span data-testid={`badge-${node.id}`}>{`custom:${node.id}`}</span>}
        renderNodeActions={(node) => (
          <button type="button" onClick={() => onSelect(`extra:${node.id}`)}>
            {`Extra ${node.id}`}
          </button>
        )}
        sessions={[
          { id: 's-regular', title: 'Regular task', status: 'running', repos: ['api', 'web'] },
          { id: 's-pinned', title: 'Pinned task', status: 'idle', pinned: true, watched: true },
          { id: 's-archived', title: 'Old task', status: 'completed', archived: true },
        ]}
      />,
    );

    // Archived session is hidden by default until Archived filter is selected.
    expect(screen.queryByText('Old task')).toBeNull();
    expect(screen.getByText('api')).toBeTruthy();
    expect(screen.getByText('web')).toBeTruthy();
    expect(screen.getByTestId('badge-s-pinned').textContent).toBe('custom:s-pinned');

    // Pinned session sorts ahead of regular sibling.
    const titles = screen.getAllByRole('treeitem').map((el) => el.textContent ?? '');
    expect(titles[0]).toContain('Pinned task');
    expect(titles[1]).toContain('Regular task');

    // Watch / Pin / Archive callbacks.
    fireEvent.click(screen.getByRole('button', { name: 'Watch Regular task' }));
    expect(onWatch).toHaveBeenCalledWith('s-regular', true);

    fireEvent.click(screen.getByRole('button', { name: 'Unwatch Pinned task' }));
    expect(onWatch).toHaveBeenCalledWith('s-pinned', false);

    fireEvent.click(screen.getByRole('button', { name: 'Pin Regular task' }));
    expect(onPin).toHaveBeenCalledWith('s-regular', true);

    fireEvent.click(screen.getByRole('button', { name: 'Archive Regular task' }));
    expect(onArchive).toHaveBeenCalledWith('s-regular', true);

    // Inline rename flow.
    fireEvent.click(screen.getByRole('button', { name: 'Rename Regular task' }));
    const renameInput = screen.getByRole('textbox', { name: 'Rename Regular task' });
    fireEvent.change(renameInput, { target: { value: 'Renamed API task' } });
    fireEvent.keyDown(renameInput, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('s-regular', 'Renamed API task');

    // Switch to Archived filter tab to reveal archived sessions.
    fireEvent.click(screen.getByRole('radio', { name: 'Archived' }));
    expect(screen.getByText('Old task')).toBeTruthy();
  });

  test('ToolCallInspector lazy-mounts closed details, windows large call lists, and truncates huge outputs', () => {
    const calls = Array.from({ length: 5 }, (_, idx) => ({
      id: `call-${idx + 1}`,
      name: `tool_${idx + 1}`,
      status: 'completed' as const,
      input: { marker: `INPUT_MARKER_${idx + 1}` },
      output: idx === 4 ? 'X'.repeat(40) + 'END_OF_OUTPUT' : `out-${idx + 1}`,
    }));

    render(<ToolCallInspector calls={calls} initialVisibleCount={2} loadMoreStep={2} maxOutputChars={20} />);

    // Only the latest 2 calls (tool_4, tool_5) render initially.
    expect(screen.queryByText('tool_1')).toBeNull();
    expect(screen.getByText('tool_4')).toBeTruthy();
    expect(screen.getByText('tool_5')).toBeTruthy();

    // Closed card does NOT mount input or output into the DOM.
    expect(screen.queryByText(/INPUT_MARKER_5/)).toBeNull();
    expect(screen.queryByText(/END_OF_OUTPUT/)).toBeNull();

    // Opening tool_5 mounts input and truncated output.
    const details = screen.getByText('tool_5').closest('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(screen.getByText(/INPUT_MARKER_5/)).toBeTruthy();
    expect(screen.queryByText(/END_OF_OUTPUT/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show full output' }));
    expect(screen.getByText(/END_OF_OUTPUT/)).toBeTruthy();

    // Windowing controls reveal earlier calls.
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText('tool_1')).toBeTruthy();
  });

  test('TerminalOutput virtualizes long logs above virtualizeThreshold and renders only a bounded slice', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `log-line-${i + 1}`);
    const { container } = render(<TerminalOutput title="build" lines={lines} virtualizeThreshold={200} overscan={5} />);

    expect(screen.getByText('1,000 lines')).toBeTruthy();
    const renderedRows = container.querySelectorAll('.aui-terminal-line');
    // Must render far fewer DOM nodes than the 1,000 total lines.
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(80);
  });
});

test('fits saved rails, constrains keyboard and pointer bounds and restores preferences', () => {
  let resize!: (width: number) => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = (width) => act(() => callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver));
      }
      observe() {}
      disconnect() {}
    },
  );
  const key = 'desktop-fit';
  localStorage.setItem(key, JSON.stringify({ sidebarWidth: 280, inspectorWidth: 820 }));
  const layout = (
    <WorkbenchLayout
      sidebar="Files"
      main="Patch"
      inspector="Chat"
      minMainWidth={480}
      minInspectorWidth={380}
      maxInspectorWidth={820}
      maxReadingWidth={780}
      storageKey={key}
    />
  );
  try {
    const view = render(layout);
    const rail = () => screen.getByRole('separator', { name: 'Resize inspector' });
    for (const width of [3440, 2560, 1920, 1536, 1440, 1366]) {
      resize(width);
      const limit = Math.min(820, width - 280 - 480 - 2);
      expect(rail().getAttribute('aria-valuemax')).toBe(String(limit));
      expect(rail().getAttribute('aria-valuenow')).toBe(String(limit));
    }
    expect(screen.getByText('Chat').style.maxWidth).toBe('780px');
    resize(980);
    expect(screen.queryByText('Chat')).toBeNull();
    resize(500);
    expect(screen.queryByText('Files')).toBeNull();
    view.unmount();
    render(layout);
    resize(1366);
    expect(rail().getAttribute('aria-valuenow')).toBe('604');
    resize(1920);
    expect(rail().getAttribute('aria-valuenow')).toBe('820');
    resize(1366);
    fireEvent.keyDown(rail(), { key: 'ArrowRight' });
    expect(rail().getAttribute('aria-valuenow')).toBe('588');
    fireEvent.pointerDown(rail(), { clientX: 500 });
    fireEvent.pointerMove(globalThis.window, { clientX: 100 });
    fireEvent.pointerUp(globalThis.window);
    expect(rail().getAttribute('aria-valuenow')).toBe('604');
  } finally {
    vi.unstubAllGlobals();
    localStorage.removeItem(key);
  }
});

test('palette respects the editor opt-in, IME and focus return', () => {
  const change = vi.fn();
  const view = (open: boolean, allowInEditable = false) => (
    <>
      <textarea defaultValue="draft" />
      <CommandPalette open={open} onOpenChange={change} items={[]} onSelect={vi.fn()} bindHotkey allowInEditable={allowInEditable} />
    </>
  );
  const { rerender } = render(view(false));
  const editor = screen.getByRole('textbox');
  editor.focus();
  fireEvent.keyDown(editor, { key: 'k', ctrlKey: true });
  rerender(view(false, true));
  fireEvent.keyDown(editor, { key: 'k', ctrlKey: true, isComposing: true });
  expect(change).not.toHaveBeenCalled();
  fireEvent.keyDown(editor, { key: 'k', ctrlKey: true });
  expect(change).toHaveBeenCalledTimes(1);
  rerender(view(true, true));
  expect(screen.getByRole('dialog').contains(globalThis.document.activeElement)).toBe(true);
  fireEvent.keyDown(globalThis.document.activeElement!, { key: 'Escape' });
  expect(change).toHaveBeenLastCalledWith(false);
  rerender(view(false, true));
  expect(globalThis.document.activeElement).toBe(editor);
  expect(screen.getByDisplayValue('draft')).toBe(editor);
});

test('palette preserves focus moved intentionally by onSelect', () => {
  let target: HTMLButtonElement | null = null;
  const items = [{ id: 'jump', label: 'Jump to target' }];
  const view = (open: boolean) => (
    <>
      <textarea defaultValue="draft" />
      <button
        type="button"
        ref={(el) => {
          target = el;
        }}
      >
        Destination
      </button>
      <CommandPalette open={open} onOpenChange={vi.fn()} items={items} onSelect={() => target?.focus()} />
    </>
  );
  const { rerender } = render(view(false));
  const editor = screen.getByRole('textbox');
  editor.focus();
  rerender(view(true));
  fireEvent.keyDown(globalThis.document.activeElement!, { key: 'Enter' });
  rerender(view(false));
  expect(globalThis.document.activeElement).toBe(target);
});
