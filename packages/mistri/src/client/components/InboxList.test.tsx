/**
 * Notification inbox popover craft: unread terracotta indicator dot on the bell,
 * Today/Earlier grouping inside the menu, Mark all read action, and keyboard access.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';

const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
let notices: Array<Record<string, unknown>> = [];
const toasts: unknown[][] = [];
/** The email choice as the server holds it, where the App emails notices; `answers` holds the room's reads back. */
let email: boolean | undefined;
let refuse: string | undefined;
let held: Promise<void> | undefined;

vi.mock('../../../../kit/src/client/core.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../kit/src/client/core.js')>()),
  go: vi.fn(),
  toast: (...said: unknown[]) => void toasts.push(said),
  api: async (path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    if (path === '/api/inbox') {
      await held;
      return {
        ...(email === undefined ? {} : { email }),
        notices: notices.slice(0, Number(body.limit)),
        unread: notices.filter((notice) => !notice.read).length,
      };
    }
    if (refuse) throw new Error(refuse);
    if (path === '/api/inbox/email') return void (email = body.email as boolean);
    if (path === '/api/inbox/read') {
      for (const notice of notices) if (body.all || (body.ids as number[]).includes(notice.id as number)) notice.read = true;
      return { unread: notices.filter((notice) => !notice.read).length };
    }
    throw new Error(`unexpected ${path}`);
  },
}));

const { InboxBell } = await import('./InboxBell.js');
const { InboxRoom } = await import('./InboxList.js');

const draw = (element: ReactElement) =>
  render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, element));

beforeEach(() => {
  calls.length = 0;
  toasts.length = 0;
  email = refuse = held = undefined;
  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  notices = [
    {
      id: 10,
      at: now.toISOString(),
      title: 'New vendor intake submitted',
      resource: 'vendor_intake',
      key: { id: 10 },
      by: 'Security Review',
      read: false,
    },
    {
      id: 9,
      at: yesterday.toISOString(),
      title: 'GDPR export verified',
      resource: 'export',
      key: { id: 9 },
      by: 'Compliance',
      read: true,
    },
  ];
});
afterEach(() => cleanup());

test('renders unread indicator dot, groups Today and Earlier notices, and marks all read', async () => {
  draw(createElement(InboxBell));
  const trigger = await screen.findByRole('button', { name: 'Notifications, 1 unread' });
  expect(trigger.querySelector('.inbox-indicator')).not.toBeNull();

  await userEvent.click(trigger);
  expect(await screen.findByText('Today')).toBeInTheDocument();
  expect(screen.getByText('Earlier')).toBeInTheDocument();

  const unreadItem = screen.getByRole('menuitem', { name: /New vendor intake submitted/ });
  expect(unreadItem).toHaveClass('unread');
  expect(unreadItem.querySelector('.inbox-dot')).not.toBeNull();
  expect(unreadItem.textContent).toContain('Security Review');

  const markAll = screen.getByRole('menuitem', { name: 'Mark all read' });
  await userEvent.click(markAll);
  await waitFor(() => expect(calls.some((call) => call.path === '/api/inbox/read' && call.body.all === true)).toBe(true));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications' }).querySelector('.inbox-indicator')).toBeNull());
});

test('a mark the server refuses is said, from one notice and from all of them', async () => {
  refuse = 'The server is busy.';
  draw(createElement(InboxRoom));
  await userEvent.click(await screen.findByRole('button', { name: /^Mark read/ }));
  await waitFor(() => expect(toasts).toEqual([['The server is busy.', 'error']]));
  await userEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
  await waitFor(() => expect(toasts).toHaveLength(2));
  expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled();
});

test('the email choice is given back once the new one is read, not still saying the old', async () => {
  email = true;
  draw(createElement(InboxRoom));
  const box = await screen.findByRole('checkbox');
  let release: () => void = () => {};
  held = new Promise((resolve) => (release = resolve));
  await userEvent.click(box);
  await waitFor(() => expect(calls.filter(({ path }) => path === '/api/inbox').length).toBe(2));
  // The write is done and the read is out: the old choice is still drawn, so the box is not the person's yet.
  expect(box).toBeDisabled();
  release();
  await waitFor(() => expect(box).toBeEnabled());
  expect(box).not.toBeChecked();
});
