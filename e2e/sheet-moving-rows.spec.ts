import { CRM, CRM_DB, expect, test } from './support/ownServers';
import { scalar } from './support/db';

// This worker's own servers (support/ownServers.ts), so the spec runs in the parallel lane.
test.use({ servers: ['crm'] });

/* An unsaved cell belongs to its record, not to the row it stood in: with the page turned before Save, the change was
   drawn on, and saved to, the record that had come to stand there. */
test('a change made in the sheet is saved to its own record after the page is turned', async ({ page }) => {
  const DUE = 3;
  const moved = '2001-01-02';
  await page.goto(`${CRM}/task`);
  await page.getByRole('button', { name: 'Sheet', exact: true }).click();
  const cells = page.locator('.sheet-grid-row').first().locator('[role=gridcell]');
  const mine = await cells.allInnerTexts();
  await cells.nth(DUE).dblclick();
  await cells.nth(DUE).locator('input').fill(moved);
  await cells.nth(DUE).locator('input').press('Enter');
  await expect(cells.nth(DUE)).toHaveText(moved);

  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(cells.nth(DUE)).not.toHaveText(mine[DUE]);
  await expect(cells.nth(DUE)).not.toHaveText(moved);

  await page.getByRole('button', { name: 'Save 1 row' }).click();
  await expect.poll(() => scalar(CRM_DB, 'SELECT count(*) FROM task WHERE due_on = ?', moved)).toBe(1);
  expect(scalar(CRM_DB, 'SELECT subject FROM task WHERE due_on = ?', moved)).toBe(mine[0]);
  await expect(page.getByRole('button', { name: /^Save \d/ })).toHaveCount(0);

  // The sheet is still there, and the record where its new date puts it: before every other.
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(cells.nth(DUE)).toHaveText(moved);
  await expect(cells.nth(0)).toHaveText(mine[0]);
});
