import { test, expect } from './support/harness.js';
import { startTenantApp, type TenantAppFixture } from './support/tenantServer.js';
import { expectEntered, isSelection } from './support/tenantSelection.js';

// A tenant's branding, saved from the page its people have: through the client's tenant requests, which the form's own
// tests stand in for, and the server's, which are asked without a browser.
test.describe("a tenant's branding form", () => {
  test.setTimeout(60000);
  let app: TenantAppFixture;
  test.afterEach(async () => {
    await app?.stop();
  });

  test('saves a name twice over, and it is there when the page is opened again', async ({ page }) => {
    app = await startTenantApp({ branding: true });
    await page.addInitScript(() => localStorage.setItem('mistri.tour', 'done'));
    const { email, password } = app.accounts.bob;
    const signedIn = await page.request.post(`${app.origin}/api/auth/sign-in/email`, {
      headers: { origin: app.origin },
      data: { email, password },
    });
    expect(signedIn.status()).toBe(200);
    const opened = page.waitForResponse(isSelection);
    await page.goto(`${app.origin}/${app.appId}/settings`);
    expect((await opened).status()).toBe(200);
    await expectEntered(page, 'north');

    const name = page.getByRole('textbox', { name: /^Name/ });
    // The second save is made from the revision the first one was answered with.
    for (const value of ['North Co', 'North & Sons']) {
      await name.fill(value);
      const saved = page.waitForResponse((reply) => new URL(reply.url()).pathname === '/api/branding/save');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      const reply = await saved;
      expect(reply.status()).toBe(200);
      expect(((await reply.json()) as { branding: { name?: string } }).branding.name).toBe(value);
    }
    await page.reload();
    await expect(name).toHaveValue('North & Sons');
  });
});
