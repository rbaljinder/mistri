/**
 * Real-time record presence & soft-lock indicators in two independent Chromium
 * browser contexts:
 *   - Alice and Bob open the same record (`/tickets/1`) and each sees the
 *     other's presence pill ("viewing");
 *   - Bob begins editing a field -> Alice's pill promotes in real time to
 *     "editing" with soft-lock emphasis;
 *   - Bob closes his tab/context -> Alice's presence pill clears cleanly.
 */
import type { BrowserContext } from '@playwright/test';
import { expect, test } from './support/harness';
import { startSessionApp } from './support/sessionServer';

test.describe('live record presence (v1.10.0)', () => {
  test.setTimeout(60_000);
  let app: Awaited<ReturnType<typeof startSessionApp>>;

  test.beforeEach(async () => {
    app = await startSessionApp({ live: true, history: true });
  });

  test.afterEach(async () => {
    await app?.stop();
  });

  async function signedInPage(browser: import('@playwright/test').Browser, who: 0 | 1, path: string) {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const account = app.accounts[who];
    const signed = await context.request.post(`${app.origin}/api/auth/sign-in/email`, {
      headers: { origin: app.origin },
      data: { email: account.email, password: account.password },
    });
    expect(signed.ok()).toBe(true);
    const page = await context.newPage();
    await page.goto(`${app.origin}${path}`);
    return { context, page };
  }

  test('two signed-in contexts see viewing -> editing soft-lock and clear on close', async ({ browser }) => {
    const alice = await signedInPage(browser, 0, '/tickets/1');
    await expect(alice.page.getByText('Session-owned ticket').locator('visible=true').first()).toBeVisible();
    // Alone on the record: no presence pill rendered.
    await expect(alice.page.locator('.record-presence')).toHaveCount(0);

    const bob = await signedInPage(browser, 1, '/tickets/1');
    await expect(bob.page.getByText('Session-owned ticket').locator('visible=true').first()).toBeVisible();

    // Both Alice and Bob see each other's presence pill ("viewing").
    const alicePill = alice.page.locator('.record-presence');
    const bobPill = bob.page.locator('.record-presence');
    await expect(alicePill).toBeVisible({ timeout: 10_000 });
    await expect(alicePill).toContainText('Bob is viewing');
    await expect(alicePill).toHaveAttribute('data-presence-mode', 'viewing');
    await expect(bobPill).toBeVisible({ timeout: 10_000 });
    await expect(bobPill).toContainText('Alice is viewing');
    await expect(bobPill).toHaveAttribute('data-presence-mode', 'viewing');

    // Bob starts editing the Name field -> Alice's pill promotes to soft-lock "editing".
    await bob.page.getByRole('button', { name: /^Edit Name(?: |$)/ }).click();
    const nameInput = bob.page.getByRole('textbox', { name: 'Name', exact: true });
    await nameInput.fill('Bob editing title');
    await expect(alicePill).toContainText('Bob is editing', { timeout: 10_000 });
    await expect(alicePill).toHaveAttribute('data-presence-mode', 'editing');

    // Bob closes his context -> Alice's presence pill clears cleanly.
    await bob.context.close();
    await expect(alicePill).toHaveCount(0, { timeout: 10_000 });

    await alice.context.close();
  });
});
