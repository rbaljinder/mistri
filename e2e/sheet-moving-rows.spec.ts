import { CRM, CRM_DB, expect, test } from './support/ownServers';
import { scalar } from './support/db';

// This worker's own servers (support/ownServers.ts), so the spec runs in the parallel lane.
test.use({ servers: ['crm'] });

/* An unsaved cell belongs to its record, not to the row it stood in: with the page turned before Save, the change was
   drawn on, and saved to, the record that had come to stand there. */
test('a change made in the sheet is saved to its own record after the page is turned', async ({ page }) => {
  const DUE = 3;
  const moved = '2001-01-02';
  // Typed as it is kept; read as every list says the column.
  const said = 'Jan 2, 2001';
  await page.goto(`${CRM}/task`);
  await page.getByRole('button', { name: 'Sheet', exact: true }).click();
  const cells = page.locator('.sheet-grid-row').first().locator('[role=gridcell]');
  const mine = await cells.allInnerTexts();
  await cells.nth(DUE).dblclick();
  await cells.nth(DUE).locator('input').fill(moved);
  await cells.nth(DUE).locator('input').press('Enter');
  await expect(cells.nth(DUE)).toHaveText(said);

  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(cells.nth(DUE)).not.toHaveText(mine[DUE]);
  await expect(cells.nth(DUE)).not.toHaveText(said);

  await page.getByRole('button', { name: 'Save 1 row' }).click();
  await expect.poll(() => scalar(CRM_DB, 'SELECT count(*) FROM task WHERE due_on = ?', moved)).toBe(1);
  expect(scalar(CRM_DB, 'SELECT subject FROM task WHERE due_on = ?', moved)).toBe(mine[0]);
  await expect(page.getByRole('button', { name: /^Save \d/ })).toHaveCount(0);

  // The sheet is still there, and the record where its new date puts it: before every other.
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(cells.nth(DUE)).toHaveText(said);
  await expect(cells.nth(0)).toHaveText(mine[0]);
});

/* A cut whose text the clipboard was refused cleared the cell all the same, and the value was nowhere. */
test('a cut clears nothing until the clipboard has it', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${CRM}/task`);
  await page.getByRole('button', { name: 'Sheet', exact: true }).click();
  // A task's due date, which may not be empty: that the cut went on to clear it shows as the refusal on the cell.
  const cells = page.locator('.sheet-grid-row').first().locator('[role=gridcell]');
  const cell = cells.nth(3);
  const said = await cell.innerText();
  // Read as the lists say it, copied as it is kept: a date in words would not go back into a sheet.
  await cell.dblclick();
  const kept = await cell.locator('input').inputValue();
  expect(kept).toMatch(/^\d{4}-\d{2}-\d{2}/);
  await cell.locator('input').press('Escape');
  await expect(cell).toHaveText(said);
  await page.evaluate(() => {
    const { clipboard } = navigator;
    const write = clipboard.writeText.bind(clipboard);
    let refused = false;
    clipboard.writeText = (text) => (refused ? write(text) : ((refused = true), Promise.reject(new DOMException('no', 'NotAllowedError'))));
  });
  await cell.click();
  await page.keyboard.press('ControlOrMeta+x');
  await expect(page.locator('.toast, [data-slot="toast"]').first()).toBeVisible();
  await expect(cell).toHaveText(said);
  await expect(cell).not.toHaveAttribute('aria-invalid', 'true');

  await page.keyboard.press('ControlOrMeta+x');
  await expect(cell).toHaveAttribute('aria-invalid', 'true');
  expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe(kept);
});
