import { it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, renderHook, act } from '@testing-library/react';
import {
  activePeers,
  mentions,
  Discussion,
  DraftWizard,
  PlanReview,
  validatedFields,
  useWorkspacePreferences,
  type DiscussionProps,
  type DraftStep,
} from '../workspace.js';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
});
it('expires peers and removes people that moved elsewhere, including the signed-in editor', () => {
  const peer = { id: 'other', name: 'Sky', record: '1', seenAt: 90, editing: true };
  expect(
    activePeers(
      [peer, { ...peer, id: 'self' }, { ...peer, id: 'gone', seenAt: 10 }, { ...peer, record: '2', seenAt: 95 }],
      '1',
      'self',
      100,
      20,
    ),
  ).toEqual([]);
  expect(activePeers([peer, peer], '1', 'self', 100, 20)).toEqual([peer]);
});
it('recognizes visible people by full name and keeps failed comments for retry', async () => {
  expect(
    mentions('a@Sky @Skye @Sky Ray!', ['Sky', 'Sky Ray'])
      .filter((p) => p.name)
      .map((p) => p.name),
  ).toEqual(['Sky Ray']);
  const send = vi.fn().mockRejectedValueOnce(Error('Offline')).mockResolvedValue(undefined);
  render(<Discussion names={['Sky Ray']} messages={[]} onSend={send} />);
  const field = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: 'Hi @S' } });
  fireEvent.click(screen.getByText('Sky Ray'));
  fireEvent.click(screen.getByText('Send comment'));
  await screen.findByText(/Message not sent/);
  expect(field.value.trim()).toBe('Hi @Sky Ray');
  fireEvent.click(screen.getByText('Send comment'));
  await waitFor(() => expect(field.value).toBe(''));
  expect(send.mock.calls[1][1]).toEqual(['Sky Ray']);
});
it('supports composerOnly, message action slots, threaded parentId/resolved state, and preserves drafts when a thread resolves concurrently', async () => {
  const onResolve = vi.fn();
  const rejectResolved = vi.fn().mockRejectedValue(new Error('Thread already resolved'));

  const composerProps: DiscussionProps = {
    composerOnly: true,
    names: ['Ada'],
    placeholder: 'Start a new thread',
    submitLabel: 'Start thread',
    onSend: async () => {},
  };

  const view = render(
    <>
      <Discussion {...composerProps} />
      <Discussion
        header={false}
        names={['Ada']}
        messages={[
          { id: 'root-1', author: 'Ada', text: 'Check totals in Q3', time: '2m ago', resolved: false },
          { id: 'reply-1', parentId: 'root-1', author: 'Sam', text: 'Updated formula', time: '1m ago' },
        ]}
        renderActions={(m) =>
          !m.parentId ? (
            <button type="button" onClick={() => onResolve(m.id)}>
              Resolve
            </button>
          ) : null
        }
        onSend={rejectResolved}
      />
    </>,
  );

  // Composer-only thread starter omits the built-in empty prompt and header.
  expect(screen.queryByText('No messages yet.')).toBeNull();
  expect(screen.getByPlaceholderText('Start a new thread')).toBeTruthy();

  // Root action slot fires for root message and reply carries data-reply.
  fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
  expect(onResolve).toHaveBeenCalledWith('root-1');
  const articles = view.container.querySelectorAll('article');
  expect(articles[1]?.getAttribute('data-reply')).toBe('true');

  // If someone resolves the thread concurrently while replying, rejection keeps the draft intact.
  const replyBox = screen.getByPlaceholderText('Comment or @mention a teammate') as HTMLTextAreaElement;
  fireEvent.change(replyBox, { target: { value: 'One more note before resolving' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send comment' }));
  await screen.findByText(/Message not sent/);
  expect(replyBox.value).toBe('One more note before resolving');
});
const steps: DraftStep[] = [
  { title: 'Basic', fields: [{ id: 'title', label: 'Title', required: true }] },
  { title: 'Next', fields: [{ id: 'extra', label: 'Extra', kind: 'lines', when: (v) => v.title !== 'Hide' }] },
];
it('filters hidden fields and restores only edited fields over a later revision', async () => {
  expect(validatedFields(steps, { title: 'Hide', extra: 'secret' }).visible).toEqual({ title: 'Hide' });
  const save = vi.fn().mockResolvedValue(undefined);
  const page = (revision: string, extra: string) => (
    <DraftWizard steps={steps} initial={{ title: '', extra }} revision={revision} storageKey="user:1" onSave={save} onCancel={() => {}} />
  );
  const first = render(page('1', 'first'));
  fireEvent.click(screen.getByText('Continue'));
  expect(screen.getByRole('textbox')).toBe(document.activeElement);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New title' } });
  first.unmount();
  render(page('2', 'second'));
  expect((screen.getByText('Continue') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Reapply my edits'));
  fireEvent.click(screen.getByText('Continue'));
  fireEvent.click(screen.getByText('+ Add line'));
  fireEvent.change(screen.getByLabelText('Extra 2'), { target: { value: 'third' } });
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(sessionStorage.getItem('user:1')).toBe(null));
  expect(save).toHaveBeenCalledWith({ title: 'New title', extra: 'second\nthird' }, '2');
});
it('resumes after successful steps, retries only the failed step and honors a stop', async () => {
  const steps = ['a', 'b', 'c'].map((id) => ({ id, title: id, reason: '', changes: [{ field: 'Stage', before: 'A', after: 'B' }] }));
  const apply = vi.fn().mockRejectedValueOnce(Error('Conflict')).mockResolvedValue('Saved');
  const receipt = vi.fn();
  render(
    <PlanReview
      title="Handoff"
      steps={steps}
      history={[{ step: 'a', status: 'applied', message: 'applied' }]}
      apply={apply}
      onReceipt={receipt}
    />,
  );
  fireEvent.click(screen.getByText('Approve step 2'));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('Retry step'));
  await screen.findByText('Approve step 3');
  fireEvent.click(screen.getByText('Stop plan'));
  expect(screen.queryByText('Approve step 3')).toBe(null);
  expect(apply.mock.calls.map(([step]) => step.id)).toEqual(['b', 'b']);
  expect(receipt.mock.calls.map(([r]) => r.status)).toEqual(['refused', 'applied', 'declined']);
});
it('keeps preferences scoped, recent IDs bounded and detaches the shortcut', () => {
  const open = vi.fn();
  const { result, unmount } = renderHook(() => useWorkspacePreferences('user-A', open));
  act(() => {
    for (let i = 0; i < 9; i++) result.current.remember(String(i));
    result.current.update({ shortcut: 'j' });
  });
  expect(result.current.recent).toEqual(['8', '7', '6', '5', '4', '3']);
  fireEvent.keyDown(window, { ctrlKey: true, key: 'j' });
  unmount();
  fireEvent.keyDown(window, { ctrlKey: true, key: 'j' });
  expect(open).toHaveBeenCalledTimes(1);
  expect(renderHook(() => useWorkspacePreferences('user-B', open)).result.current.recent).toEqual([]);
});

it('remembers typed density across grid/list switches, reloads, legacy objects, account switches, and blocked storage', () => {
  localStorage.clear();
  const open = vi.fn();

  // Older saved object missing density (or with unknown density) keeps width, recent, shortcut, view valid.
  localStorage.setItem(
    'acct-legacy',
    JSON.stringify({ width: 440, recent: ['doc-1', 'doc-2'], shortcut: 'p', view: 'grid', density: 'unknown-density' }),
  );
  const legacyOpts: import('./shell.js').WorkspacePreferencesOptions = { defaultDensity: 'spacious' };
  const legacy = renderHook(() => useWorkspacePreferences('acct-legacy', open, legacyOpts));
  const legacyPrefs: import('./shell.js').WorkspacePreferences = legacy.result.current;
  expect(legacyPrefs.width).toBe(440);
  expect(legacyPrefs.recent).toEqual(['doc-1', 'doc-2']);
  expect(legacyPrefs.shortcut).toBe('p');
  expect(legacyPrefs.view).toBe('grid');
  expect(legacyPrefs.density).toBe('spacious');
  expect(legacyPrefs.storageAvailable).toBe(true);
  legacy.unmount();

  // Change density while in grid view, return to list, refresh, then switch accounts in place.
  const first = renderHook(({ key }: { key: string }) => useWorkspacePreferences(key, open, { defaultDensity: 'comfortable' }), {
    initialProps: { key: 'acct-1' },
  });
  act(() => {
    first.result.current.remember('file-9');
    first.result.current.update({ width: 480, view: 'grid' });
  });
  const compact: import('./shell.js').WorkspaceDensity = 'compact';
  act(() => {
    first.result.current.update({ density: compact });
  });
  act(() => {
    first.result.current.update({ view: 'list' });
  });
  expect(first.result.current.density).toBe('compact');
  expect(first.result.current.view).toBe('list');
  first.unmount();

  // Simulated browser refresh on acct-1 restores density + view + recent + inspector width.
  const refreshed = renderHook(({ key }: { key: string }) => useWorkspacePreferences(key, open, { defaultDensity: 'comfortable' }), {
    initialProps: { key: 'acct-1' },
  });
  expect(refreshed.result.current.density).toBe('compact');
  expect(refreshed.result.current.view).toBe('list');
  expect(refreshed.result.current.recent).toEqual(['file-9']);
  expect(refreshed.result.current.width).toBe(480);

  // Switch accounts in place without unmounting: acct-2 starts with defaults and does NOT inherit or overwrite acct-1.
  refreshed.rerender({ key: 'acct-2' });
  expect(refreshed.result.current.density).toBe('comfortable');
  expect(refreshed.result.current.view).toBe('list');
  expect(refreshed.result.current.recent).toEqual([]);
  expect(refreshed.result.current.width).toBe(370);
  expect(JSON.parse(localStorage.getItem('acct-1') ?? '{}')).toMatchObject({
    density: 'compact',
    view: 'list',
    recent: ['file-9'],
    width: 480,
  });
  refreshed.unmount();

  // Blocked storage: signals onPersistenceError & storageAvailable=false while keeping in-memory updates usable.
  const onPersistenceError = vi.fn();
  vi.stubGlobal('localStorage', {
    getItem() {
      throw new Error('storage blocked');
    },
    setItem() {
      throw new Error('storage blocked');
    },
    removeItem() {
      throw new Error('storage blocked');
    },
    clear() {
      throw new Error('storage blocked');
    },
    key() {
      return null;
    },
    length: 0,
  });
  try {
    const blocked = renderHook(() => useWorkspacePreferences('acct-blocked', open, { onPersistenceError }));
    expect(blocked.result.current.storageAvailable).toBe(false);
    expect(onPersistenceError).toHaveBeenCalledWith(expect.any(Error), 'read');
    act(() => {
      blocked.result.current.update({ density: 'compact', view: 'grid' });
    });
    expect(blocked.result.current.density).toBe('compact');
    expect(blocked.result.current.view).toBe('grid');
    expect(blocked.result.current.storageAvailable).toBe(false);
    expect(onPersistenceError).toHaveBeenCalledWith(expect.any(Error), 'write');
    blocked.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});
