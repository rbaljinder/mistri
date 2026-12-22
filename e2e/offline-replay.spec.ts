import { DatabaseSync } from 'node:sqlite';
import { test, expect, type Page } from './support/harness.js';
import { scalar } from './support/db.js';
import { startSessionApp } from './support/sessionServer.js';

test.slow();
let app: Awaited<ReturnType<typeof startSessionApp>>;
test.afterEach(async ({ page }) => {
  try {
    await page.unrouteAll({ behavior: 'wait' });
  } finally {
    await app?.stop();
  }
});

async function enter(page: Page, notes = false) {
  app = await startSessionApp({ pwa: { offline: { queue: true } }, notes, viewRoles: !notes });
  const { email, password, id } = app.accounts[0];
  const auth = await page.request.post(app.origin + '/api/auth/sign-in/email', {
    headers: { origin: app.origin },
    data: { email, password },
  });
  expect(auth.status()).toBe(200);
  await page.goto(app.origin + '/tickets/1');
  await expect(page.getByText('Session-owned ticket').first()).toBeVisible();
  await expect.poll(async () => (await queueState(page))?.scope).toBe('account:' + id);
}

function queueState(page: Page) {
  return page.evaluate(async () => {
    const q = (
      window as unknown as {
        __mistriOfflineQueue?: {
          getScope(): string | null;
          list(): Promise<{ requestKey: string }[]>;
          conflicts(): Promise<{ status: number }[]>;
        };
      }
    ).__mistriOfflineQueue;
    if (!q) return null;
    return {
      scope: q.getScope(),
      keys: (await q.list()).map((item) => item.requestKey),
      conflicts: (await q.conflicts()).map((c) => c.status),
    };
  });
}

async function queueEdit(page: Page) {
  await page.context().setOffline(true);
  await page.getByRole('button', { name: /^Edit Name(?: |$)/ }).click();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Pending private edit');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect.poll(async () => (await queueState(page))?.keys.length).toBe(1);
}

test('a transient error pauses sync until the next reconnect', async ({ page, context }) => {
  await enter(page);
  await queueEdit(page);
  const key = (await queueState(page))!.keys[0];
  const attempts: string[] = [];
  let available = false;
  await page.route('**/api/update*', async (route) => {
    attempts.push(route.request().headers()['idempotency-key']!);
    if (available) await route.continue();
    else await route.fulfill({ status: 503, json: { error: 'Unavailable' } });
  });
  await context.setOffline(false);
  await expect.poll(() => attempts.length).toBeGreaterThan(0);
  expect(await queueState(page)).toMatchObject({ keys: [key], conflicts: [] });
  expect(attempts).toEqual([key]);
  expect(scalar(app.database, 'SELECT name FROM ticket WHERE id=1')).toBe('Session-owned ticket');

  available = true;
  await context.setOffline(true);
  await context.setOffline(false);
  await expect.poll(() => queueState(page)).toMatchObject({ keys: [], conflicts: [] });
  expect(attempts).toEqual([key, key]);
  expect(scalar(app.database, 'SELECT name FROM ticket WHERE id=1')).toBe('Pending private edit');
});

test('an offline edit is refused when the account loses write permission before reconnect', async ({ page, context }) => {
  await enter(page);
  await queueEdit(page);
  const db = new DatabaseSync(app.store);
  try {
    expect(db.prepare('UPDATE user SET role = ? WHERE id = ?').run('requester', app.accounts[0].id).changes).toBe(1);
  } finally {
    db.close();
  }
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/update');
  await context.setOffline(false);
  expect((await response).status()).toBe(403);
  await expect.poll(() => queueState(page)).toMatchObject({ keys: [], conflicts: [403] });
  expect(scalar(app.database, 'SELECT name FROM ticket WHERE id=1')).toBe('Session-owned ticket');
});

test('an interrupted command sync keeps its key and retries the same receipt only once', async ({ page, context }) => {
  await enter(page, true);
  const keys: string[] = [];
  const receipts: string[] = [];
  await page.route('**/api/commands/execute*', async (route) => {
    keys.push(route.request().postDataJSON().idempotencyKey);
    expect(route.request().headers()['idempotency-key']).toBe(keys.at(-1));
    const response = await route.fetch({ maxRetries: 0 });
    const body = await response.json();
    expect(response.status()).toBe(200);
    expect(body.replayed).toBe(keys.length > 1);
    receipts.push(body.receiptId);
    if (keys.length === 1) await route.abort('failed');
    else await route.fulfill({ response });
  });
  const composer = page.getByRole('form', { name: 'Conversation' });
  await composer.getByRole('textbox').fill('One offline note');
  await composer.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect.poll(async () => (await queueState(page))?.keys.length).toBe(1);
  expect((await queueState(page))?.keys).toEqual(keys);
  await context.setOffline(true);
  await context.setOffline(false);
  await expect.poll(() => queueState(page)).toMatchObject({ keys: [], conflicts: [] });
  expect(keys[0]).toBeTruthy();
  expect(receipts[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(receipts).toEqual([receipts[0], receipts[0]]);
  expect(scalar(app.database, "SELECT count(*) FROM ticket_note WHERE body='One offline note'")).toBe(1);
});

test('a new record whose answer was lost is sent again and saved once', async ({ page, context }) => {
  await enter(page);
  const keys: string[] = [];
  await page.route('**/api/insert*', async (route) => {
    keys.push(route.request().headers()['idempotency-key']!);
    const response = await route.fetch({ maxRetries: 0 });
    expect(response.status()).toBe(200);
    if (keys.length === 1) await route.abort('failed');
    else await route.fulfill({ response });
  });
  await page.goto(app.origin + '/tickets/new');
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Saved but not answered');
  await page.getByRole('textbox', { name: 'Status', exact: true }).fill('open');
  await page
    .getByRole('button', { name: /^(Create|Save|Add)/ })
    .last()
    .click();
  await expect.poll(async () => (await queueState(page))?.keys.length).toBe(1);
  expect((await queueState(page))?.keys).toEqual(keys);
  await context.setOffline(true);
  await context.setOffline(false);
  await expect.poll(() => queueState(page)).toMatchObject({ keys: [], conflicts: [] });
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(scalar(app.database, "SELECT count(*) FROM ticket WHERE name='Saved but not answered'")).toBe(1);
});
