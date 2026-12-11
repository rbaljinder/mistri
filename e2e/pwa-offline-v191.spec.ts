/**
 * Wave 3 (v1.9.1) Chromium E2E proof for zero-glue `ui.pwa.offline` client wiring:
 * - Automatically scopes `__mistriPwaSetScope` / `__mistriOfflineQueue` after sign-in.
 * - Captures edits made while offline (`context.setOffline(true)`), shows the compact
 *   offline/pending indicator, and flushes cleanly on reconnect (`context.setOffline(false)`).
 * - Displays and resolves simulated HTTP 409 sync conflicts via the UI sheet (Retry & Discard).
 * - Purges offline caches and queued mutations on sign-out.
 */
import { expect, test } from './support/ownServers';
import { startSessionApp } from './support/sessionServer';
import { scalar } from './support/db';

// This worker's own servers (support/ownServers.ts), so the spec runs in the parallel lane.
test.use({ servers: ['crm'] });

test('PWA offline zero-glue wiring: scope on sign-in, offline edit queue, auto-flush, 409 Retry/Discard sheet, and sign-out purge', async ({
  context,
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const app = await startSessionApp({ pwa: { offline: { reads: true, queue: true } } });

  try {
    await page.addInitScript(() => {
      localStorage.setItem('mistri.tour.v1', 'done');
      localStorage.setItem('mistri.sidebar-hidden', '1');
    });

    // 1. Navigate to ticket 1 and sign in through the real Better Auth screen.
    await page.goto(`${app.origin}/@ticket~1`);
    await page.getByLabel('Email', { exact: true }).fill(app.accounts[0].email);
    await page.getByLabel('Password', { exact: true }).fill(app.accounts[0].password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Session-owned ticket', exact: true })).toBeVisible();

    // 2. Verify zero-glue scope wiring on sign-in.
    const expectedScope = `account:${app.accounts[0].id}`;
    await expect
      .poll(() =>
        page.evaluate(() => ({
          queueScope: (
            window as unknown as { __mistriOfflineQueue?: { getScope?: () => string | null } }
          ).__mistriOfflineQueue?.getScope?.(),
          pwaScope: (window as unknown as { __mistriPwaScope?: string | null }).__mistriPwaScope ?? null,
        })),
      )
      .toEqual({ queueScope: expectedScope, pwaScope: expectedScope });

    // Online with an empty queue: the compact sync trigger stays out of the way.
    const syncTrigger = page.locator('.offline-sync-trigger');
    await expect(syncTrigger).toBeHidden();

    // 3. Go offline and edit ticket 1 -> queued locally, indicator updates to "Offline · 1 pending".
    await context.setOffline(true);
    await expect(syncTrigger).toBeVisible();
    await expect(syncTrigger).toContainText('Offline');

    await page.getByRole('button', { name: /^Edit Name(?: |$)/ }).click();
    const input = page.getByRole('textbox', { name: 'Name', exact: true });
    await input.fill('Offline queued ticket');
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();

    await expect(page.getByRole('region', { name: 'Saved changes', exact: true })).toContainText('Saved offline — queued to sync');
    await expect(syncTrigger).toContainText('Offline · 1 pending');
    expect(scalar(app.database, 'SELECT name FROM ticket WHERE id = 1')).toBe('Session-owned ticket');

    // 4. Reconnect -> auto-flush persists the queued edit to SQLite and hides the indicator.
    await context.setOffline(false);
    await expect.poll(() => scalar(app.database, 'SELECT name FROM ticket WHERE id = 1')).toBe('Offline queued ticket');
    await expect(syncTrigger).toBeHidden();

    // 5. Simulate a 409 conflict on replay, then resolve it with Retry via the UI sheet.
    let rejectNextUpdate = false;
    await page.route('**/api/update*', async (route) => {
      if (rejectNextUpdate) {
        rejectNextUpdate = false;
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Version conflict on ticket' }),
        });
        return;
      }
      await route.continue();
    });

    await context.setOffline(true);
    await expect(syncTrigger).toBeVisible();
    await input.fill('Retried conflict edit');
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(syncTrigger).toContainText('Offline · 1 pending');

    rejectNextUpdate = true;
    await context.setOffline(false);
    await expect(syncTrigger).toContainText('1 sync conflict');

    await syncTrigger.click();
    const sheet = page.locator('.offline-sync-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText('Sync conflicts');
    await expect(sheet).toContainText('HTTP 409');
    await expect(sheet).toContainText('Version conflict on ticket');

    await sheet.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(() => scalar(app.database, 'SELECT name FROM ticket WHERE id = 1')).toBe('Retried conflict edit');
    await expect(sheet).toContainText('All changes are synced.');
    await sheet.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(syncTrigger).toBeHidden();

    // 6. Simulate a second 409 conflict and resolve it with Discard.
    await context.setOffline(true);
    await input.fill('Discarded conflict edit');
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(syncTrigger).toContainText('Offline · 1 pending');

    rejectNextUpdate = true;
    await context.setOffline(false);
    await expect(syncTrigger).toContainText('1 sync conflict');

    await syncTrigger.click();
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(sheet).toContainText('All changes are synced.');
    await sheet.getByRole('button', { name: 'Close', exact: true }).click();
    expect(scalar(app.database, 'SELECT name FROM ticket WHERE id = 1')).toBe('Retried conflict edit');

    await page.unroute('**/api/update*');

    // 7. Queue one pending write before sign-out, then sign out -> purges queue & caches cleanly.
    await page.evaluate(async () => {
      const q = (window as unknown as { __mistriOfflineQueue?: { enqueue: (i: unknown) => Promise<unknown> } }).__mistriOfflineQueue;
      await q?.enqueue({ url: '/api/update', method: 'POST', body: { table: 'ticket', key: { id: 1 }, values: { name: 'Leaked' } } });
    });
    await expect(syncTrigger).toContainText('1 pending');

    await page.getByRole('button', { name: /^Account:/ }).click();
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();

    const afterSignOut = await page.evaluate(async () => {
      const q = (
        window as unknown as {
          __mistriOfflineQueue?: {
            getScope?: () => string | null;
            list: () => Promise<unknown[]>;
            conflicts: () => Promise<unknown[]>;
          };
        }
      ).__mistriOfflineQueue;
      const cacheKeys = typeof caches !== 'undefined' ? await caches.keys() : [];
      return {
        scope: q?.getScope?.() ?? null,
        pending: q ? (await q.list()).length : 0,
        conflicts: q ? (await q.conflicts()).length : 0,
        dataCaches: cacheKeys.filter((key) => key.startsWith('mistri-pwa-data-')),
      };
    });
    expect(afterSignOut).toEqual({
      scope: null,
      pending: 0,
      conflicts: 0,
      dataCaches: [],
    });
  } finally {
    await context.setOffline(false).catch(() => {});
    await app.stop();
  }
});
