// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import {
  createPageStore,
  MISTRI_IDLE_WARNING_EVENT,
  useBlocker,
  useBulkCommand,
  useFormat,
  useHref,
  usePageStore,
  usePersistedParam,
  useSessionKeepAlive,
  useShortcuts,
} from './index.js';
import { UiHostContext, type UiHost } from './context.js';
import { interpolateConfirm } from '../../../shared/appMachine.js';
import { dressFor } from '@mistriwork/kit/client/components/valueModel.js';
import { checkShellNew, servedShellNew } from '../../../shared/appNewMenu.js';
import { newMenuEntries } from '@mistriwork/engine/shared/servedApp.js';

// A blocker left mounted by one test would answer the next one's Back.
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeWrapper(hostOverrides: Partial<UiHost> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = {
    scope: ['test'],
    href: (to: { kind: string; view?: string; path?: string }) => {
      if (to.kind === 'home') return '/app';
      if (to.kind === 'view' && to.view === 'orders') return '/app/orders';
      if (to.kind === 'page' && to.path === 'board') return '/app/board';
      if (to.kind === 'record' && to.view === 'orders') return '/app/orders/1';
      return undefined;
    },
    command: () => ({
      label: 'Archive',
      granted: true,
      confirm: false,
      available: async () => true,
      run: async (record: Record<string, unknown>) =>
        record.queued
          ? { status: 'queued' as const, queueId: 'id', requestKey: 'key', message: 'Queued' }
          : record.fail
            ? { status: 'refused' as const, message: 'Cannot archive' }
            : { status: 'applied' as const },
      open: async () => ({ status: 'closed' as const }),
    }),
    viewer: () => ({ signedIn: true, account: 'u1', roles: ['admin'] }),
    subscribeViewer: () => () => {},
    ...hostOverrides,
  } as unknown as UiHost;

  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, createElement(UiHostContext.Provider, { value: host }, children));
}

describe('Wave 3: client SDK hooks, confirm formatting, zero display & +New pages', () => {
  test('useHref().maybeView / maybeRecord / maybePage return null without throwing', () => {
    const { result } = renderHook(() => useHref(), { wrapper: makeWrapper() });
    expect(result.current.maybeView('orders')).toBe('/app/orders');
    expect(result.current.maybeView('missing')).toBeNull();
    expect(result.current.maybePage('board')).toBe('/app/board');
    expect(result.current.maybePage('missing')).toBeNull();
    expect(result.current.maybeRecord('orders', { id: 1 })).toBe('/app/orders/1');
    expect(result.current.maybeRecord('missing', { id: 1 })).toBeNull();
  });

  test('createPageStore / usePageStore share state across consumers via Symbol.for registry', () => {
    const storeA = createPageStore('wave3:counter', 0);
    const storeB = createPageStore('wave3:counter', 999);
    expect(storeA).toBe(storeB);
    expect(storeA.get()).toBe(0);

    const { result } = renderHook(() => usePageStore(storeA));
    expect(result.current[0]).toBe(0);
    act(() => result.current[1]((n) => n + 2));
    expect(result.current[0]).toBe(2);
    expect(storeB.get()).toBe(2);
    act(() => result.current[2]());
    expect(result.current[0]).toBe(0);
  });

  test('usePersistedParam syncs URL param and localStorage with omitDefault', () => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/app/board');
    const { result } = renderHook(() => usePersistedParam('lens', { storageKey: 'wave3:lens', defaultValue: 'all', omitDefault: true }));
    expect(result.current[0]).toBe('all');
    act(() => result.current[1]('active'));
    expect(result.current[0]).toBe('active');
    expect(window.localStorage.getItem('wave3:lens')).toBe('active');
    expect(new URLSearchParams(window.location.search).get('lens')).toBe('active');
    act(() => result.current[1]('all'));
    expect(new URLSearchParams(window.location.search).get('lens')).toBeNull();
  });

  test('a pushed usePersistedParam pick is a step Back undoes, though the pick is stored', () => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/app/board');
    const steps: string[] = [];
    const push = window.history.pushState.bind(window.history);
    vi.spyOn(window.history, 'pushState').mockImplementation((...given) => {
      steps.push(window.location.search);
      push(...given);
    });
    const draw = () => renderHook(() => usePersistedParam('lens', { storageKey: 'wave3:back', defaultValue: 'all' }));
    const first = draw();
    act(() => first.result.current[1]('active', { push: true }));
    expect(new URLSearchParams(window.location.search).get('lens')).toBe('active');
    first.unmount();
    // Back: the room is drawn afresh at the address the step left, which says the pick it was left with.
    window.history.replaceState(null, '', `/app/board${steps[0]}`);
    const back = draw();
    expect(back.result.current[0]).toBe('all');
    expect(window.localStorage.getItem('wave3:back')).toBe('all');
    // Picked back to the default as a step, that address says so too: Forward returns to it.
    act(() => back.result.current[1]('active', { push: true }));
    act(() => back.result.current[1]('all', { push: true }));
    expect(new URLSearchParams(window.location.search).get('lens')).toBe('all');
  });

  test('useShortcuts honors WCAG 2.1.4 (ignores inputs and dialogs, supports modifiers)', () => {
    const onN = vi.fn();
    const onModK = vi.fn();
    function Harness() {
      useShortcuts({ n: onN, 'mod+k': onModK });
      return createElement(
        'div',
        null,
        createElement('input', { 'data-testid': 'box' }),
        createElement('button', { 'data-testid': 'btn' }, 'Go'),
      );
    }
    const { getByTestId } = render(createElement(Harness));
    // Ignored inside text input
    fireEvent.keyDown(getByTestId('box'), { key: 'n' });
    expect(onN).not.toHaveBeenCalled();
    // Ignored with unintended Shift on single letter
    fireEvent.keyDown(getByTestId('btn'), { key: 'n', shiftKey: true });
    expect(onN).not.toHaveBeenCalled();
    // Fires on non-editable element
    fireEvent.keyDown(getByTestId('btn'), { key: 'n' });
    expect(onN).toHaveBeenCalledTimes(1);
    // Modifier shortcut works
    fireEvent.keyDown(getByTestId('btn'), { key: 'k', ctrlKey: true });
    expect(onModK).toHaveBeenCalledTimes(1);
  });

  test('useBlocker intercepts SPA anchor clicks when dirty and allows proceed/reset', () => {
    const onBlocked = vi.fn();
    let blocker!: ReturnType<typeof useBlocker>;
    function Harness({ dirty }: { dirty: boolean }) {
      blocker = useBlocker(dirty, { onBlocked });
      return createElement('a', { href: '/other', 'data-testid': 'nav-link' }, 'Leave');
    }
    const { getByTestId } = render(createElement(Harness, { dirty: true }));
    fireEvent.click(getByTestId('nav-link'));
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(blocker.state).toBe('blocked');
    act(() => blocker.reset());
    expect(blocker.state).toBe('unblocked');
  });

  test('useSessionKeepAlive dispatches idle warning event', async () => {
    const warned = vi.fn();
    renderHook(() =>
      useSessionKeepAlive(true, {
        intervalMs: 60_000,
        idleTimeoutMs: 60,
        warnBeforeMs: 40,
        onIdleWarning: warned,
        ping: async () => {},
      }),
    );
    await waitFor(() => expect(warned).toHaveBeenCalledTimes(1), { timeout: 500 });
    expect(MISTRI_IDLE_WARNING_EVENT).toBe('mistri:idle-warning');
  });

  test('useBulkCommand runs across rows and reports aggregate summary', async () => {
    const { result } = renderHook(() => useBulkCommand<{ id: number; fail?: boolean; queued?: boolean }>('archive'), {
      wrapper: makeWrapper(),
    });
    let summary!: Awaited<ReturnType<typeof result.current.run>>;
    await act(async () => {
      summary = await result.current.run([{ id: 1 }, { id: 2, fail: true }, { id: 3, queued: true }]);
    });
    expect(summary.total).toBe(3);
    expect(summary.completed).toBe(3);
    expect(summary.succeeded).toBe(1);
    expect(summary.queued).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.cancelled).toBe(0);
  });

  test('useBulkCommand: a cancelled run stays cancelled when another starts, and only the newest is shown', async () => {
    const sent: Array<{ id: unknown; land: () => void }> = [];
    const { result } = renderHook(() => useBulkCommand<{ id: number }>('archive'), {
      wrapper: makeWrapper({
        command: () =>
          ({
            label: 'Archive',
            granted: true,
            available: async () => true,
            run: (record: Record<string, unknown>) =>
              new Promise((done) => sent.push({ id: record.id, land: () => done({ status: 'applied' }) })),
            open: async () => ({ status: 'closed' }),
          }) as never,
      }),
    });
    const land = (id: number) => act(async () => sent.find((each) => each.id === id)!.land());
    let first!: ReturnType<typeof result.current.run>;
    let second!: ReturnType<typeof result.current.run>;
    act(() => void (first = result.current.run([{ id: 1 }, { id: 2 }])));
    act(() => result.current.cancel());
    act(() => void (second = result.current.run([{ id: 8 }, { id: 9 }])));
    await land(1);
    expect((await first).cancelled).toBe(1);
    expect(sent.map((each) => each.id)).toEqual([1, 8]);
    expect(result.current).toMatchObject({ running: true, total: 2, completed: 0 });
    await land(8);
    await land(9);
    expect((await second).succeeded).toBe(2);
    expect(result.current).toMatchObject({ running: false, completed: 2 });
  });

  test('useBulkCommand sends every row to the command it was started with, whatever the page names meanwhile', async () => {
    const sent: string[] = [];
    let land!: () => void;
    const wrapper = makeWrapper({
      command: (ref: unknown) =>
        ({
          label: String(ref),
          granted: true,
          available: async () => true,
          run: () => (sent.push(String(ref)), new Promise((done) => (land = () => done({ status: 'applied' })))),
          open: async () => ({ status: 'closed' }),
        }) as never,
    });
    const { result, rerender } = renderHook(({ name }) => useBulkCommand<{ id: number }>(name), {
      wrapper,
      initialProps: { name: 'archive' },
    });
    act(() => void result.current.run([{ id: 1 }, { id: 2 }]));
    rerender({ name: 'delete' });
    await act(async () => land());
    expect(sent).toEqual(['archive', 'archive']);
  });

  test.each(['proceed', 'confirm'])('useBlocker lets the Back it was told to (%s) through, once', async (way) => {
    const popped = () => act(async () => void window.dispatchEvent(new window.PopStateEvent('popstate')));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const onBlocked = vi.fn();
    const confirm = vi.fn(async () => true);
    window.history.replaceState(null, '', '/draft');
    const { result } = renderHook(() => useBlocker(true, way === 'confirm' ? { confirm } : { onBlocked }));
    const asked = way === 'confirm' ? confirm : onBlocked;
    const goBack = async () => {
      window.history.replaceState(null, '', '/list');
      await popped();
    };
    await goBack();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/draft');
    if (way === 'proceed') act(() => result.current.proceed());
    expect(back).toHaveBeenCalledTimes(1);
    // The browser says it went back in a task of its own, after `back()` has returned.
    await act(() => new Promise<void>((done) => setTimeout(done, 5)));
    await goBack();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('unblocked');
    expect(window.location.pathname).toBe('/list');
    // The next one is asked about again.
    window.history.replaceState(null, '', '/elsewhere');
    await popped();
    expect(asked).toHaveBeenCalledTimes(2);
  });

  test('useFormat().dateTime supports seconds?: boolean defaulting to false', () => {
    const { result } = renderHook(() => useFormat(), { wrapper: makeWrapper() });
    const withoutSec = result.current.dateTime('2026-09-04 21:30:45');
    const withSec = result.current.dateTime('2026-09-04 21:30:45', { seconds: true });
    expect(withoutSec).not.toMatch(/45/);
    expect(withSec).toMatch(/45/);
  });

  test('interpolateConfirm supports one-hop {fk.col} and formatted column values', () => {
    const text = interpolateConfirm(
      'Charge {total_cents} to {customer_id.name}?',
      { total_cents: 12500, customer_id: { name: 'Ada Lovelace' } },
      (col, val) => (col === 'total_cents' ? `$${(Number(val) / 100).toFixed(2)}` : undefined),
    );
    expect(text).toBe('Charge $125.00 to Ada Lovelace?');
  });

  test('zero: blank hides zero values on money/number columns and ui.shell.new supports { page }', () => {
    expect(dressFor({ format: 'money', zero: 'blank' }, 0)).toEqual({ kind: 'empty', text: '' });
    expect(dressFor({ format: 'number', zero: 'blank' }, 0)).toEqual({ kind: 'empty', text: '' });

    const views = { intake: { kind: 'page', label: 'New intake' } };
    expect(() => checkShellNew([{ page: 'intake' }], views, 'ui.shell.new')).not.toThrow();
    const served = servedShellNew([{ page: 'intake' }], views);
    expect(served).toEqual([{ view: 'intake', page: 'intake' }]);
    const entries = newMenuEntries(served, views, { canAdd: () => false }, (_v, t) => t);
    expect(entries).toEqual([{ view: 'intake', page: 'intake', label: 'New intake' }]);
  });
});

test('inner shortcut scope consumes Escape first and editable bindings are explicit', () => {
  const page = vi.fn(),
    dialog = vi.fn(),
    menu = vi.fn(),
    palette = vi.fn();
  const outer = { current: document.createElement('div') };
  const inner = { current: document.createElement('div') };
  const input = document.createElement('input');
  document.body.append(outer.current);
  outer.current.append(inner.current);
  inner.current.append(input);
  input.focus();
  const { rerender, unmount } = renderHook(
    (enabled: boolean) => {
      useShortcuts({ Escape: menu }, { scopeRef: inner, allowInEditable: true, enabled });
      useShortcuts({ Escape: dialog }, { scopeRef: outer, allowInEditable: true });
      useShortcuts({ Escape: page, 'mod+k': palette }, { allowInEditable: true });
    },
    { initialProps: true },
  );
  try {
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(menu).toHaveBeenCalledOnce();
    expect(dialog).not.toHaveBeenCalled();
    rerender(false);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(dialog).toHaveBeenCalledOnce();
    expect(page).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true, isComposing: true });
    input.addEventListener('keydown', (e) => e.preventDefault(), { once: true });
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
    expect(palette).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'k', metaKey: true });
    expect(palette).toHaveBeenCalledOnce();
  } finally {
    unmount();
    outer.current.remove();
  }
});
