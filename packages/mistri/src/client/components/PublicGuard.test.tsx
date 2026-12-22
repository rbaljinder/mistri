/** A public form's guard: the widget's token goes with the widget, so a page shown again sends the fresh one. */
import { Activity } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { PublicGuard, type GuardHandle } from './PublicGuard.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a page hidden and shown again does not send the token of the widget it took away', async () => {
  const solved: Array<(token: string) => void> = [];
  const removed: unknown[] = [];
  vi.stubGlobal('fakeCheck', {
    render: (_element: HTMLElement, options: { callback: (token: string) => void }) => solved.push(options.callback),
    remove: (id: unknown) => removed.push(id),
  });
  // The provider's script, arrived.
  vi.spyOn(document.head, 'append').mockImplementation((script) => void (script as HTMLScriptElement).onload!(new Event('load')));
  const handle: { current: GuardHandle | undefined } = { current: undefined };
  const widget = { script: 'https://check.example/api.js', api: 'fakeCheck', siteKey: 'site' };
  const page = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <PublicGuard widget={widget} handle={handle} />
    </Activity>
  );
  const { rerender } = render(page('visible'));
  await vi.waitFor(() => expect(solved).toHaveLength(1));
  solved[0]!('first');
  rerender(page('hidden'));
  expect(removed).toHaveLength(1);
  rerender(page('visible'));
  await act(async () => {});
  // Nothing says when the first expires now, so the send waits for the one the new widget brings.
  const sent = handle.current!.take();
  expect(solved).toHaveLength(2);
  solved[1]!('second');
  expect(await sent).toEqual({ challenge: 'second' });
});
