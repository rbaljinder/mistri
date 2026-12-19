/**
 * Every room, read by axe: the smoke rooms of an App and Compass, in several
 * looks, light and dark. Sample Apps are split across
 * `accessibility-samples-a.spec.ts` and `accessibility-samples-b.spec.ts` so
 * Playwright shards can run the axe audits in parallel.
 */
import { BUILD_MS } from './support/budgets';
import { audit, dress, type Finding, LOOKS, painted, reads, report } from './support/accessibility';
import { CRM, expect, FIELDOPS, test } from './support/ownServers';
import { checkPatterns } from '../packages/ui/src/conformancePatterns';

// This worker's own servers (support/ownServers.ts), so the spec runs in the parallel lane.
test.use({ servers: ['crm', 'fieldops'] });

const APP = FIELDOPS;

test.describe.configure({ timeout: BUILD_MS });

test('an App’s smoke rooms, in every look', async ({ page }) => {
  const findings: Finding[] = [];
  for (const [index, { look, mode }] of LOOKS.entries()) {
    const as = `app ${look ?? 'default'} ${mode}`;
    await dress(page, APP, look, mode);
    await page.goto(APP);
    await painted(page);
    if (reads(0, index)) await audit(page, `${as} home`, findings);
    const home = page.url();
    await page.locator('#table-list button[data-table]').first().click();
    /* The home's rows stand as a held picture (navigationHold.ts) until the list is drawn, and can satisfy a wait
       for the list's: wait for the list itself, or axe audits a pane with nothing shown in it. */
    await expect(page).not.toHaveURL(home);
    await expect(page.locator('#content.nav-holding')).toHaveCount(0);
    await expect(page.locator('tbody tr').first()).toBeVisible();
    if (reads(1, index)) await audit(page, `${as} list`, findings);
    await page.locator('tbody tr').first().click();
    await expect(page.locator('.page-body .page-section').first()).toBeVisible();
    if (reads(2, index)) await audit(page, `${as} record`, findings);
  }
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Preferences/ }).click();
  await expect(page.getByRole('region', { name: 'Preferences' })).toBeVisible();
  await audit(page, 'app preferences', findings);
  expect(findings, report(findings)).toEqual([]);
});

test('Compass, writable: dashboard, list, a working lead, calendar and the New form', async ({ page }) => {
  const findings: Finding[] = [];
  for (const [index, { look, mode }] of LOOKS.entries()) {
    const as = `compass ${look ?? 'default'} ${mode}`;
    await dress(page, CRM, look, mode);
    for (const [at, [name, path]] of (
      [
        ['dashboard', '/'],
        ['list', '/leads'],
        ['working lead', '/leads/~11'],
        ['calendar', '/task-calendar'],
      ] as const
    ).entries()) {
      if (!reads(at, index)) continue;
      await page.goto(`${CRM}${path}`);
      await painted(page);
      await audit(page, `${as} ${name}`, findings);
    }
    if (reads(4, index)) {
      await page.goto(`${CRM}/leads`);
      await painted(page);
      await page.getByRole('button', { name: '+ New lead', exact: true }).click();
      await expect(page.locator('.newpanel')).toBeVisible();
      await audit(page, `${as} new lead`, findings);
    }
  }
  // axe reads the roles; the keys are not its to press. Once, in the default look: the pattern is not dressed.
  await dress(page, CRM, undefined, 'light');
  await page.goto(`${CRM}/leads/~11`);
  await painted(page);
  expect(await page.evaluate(checkPatterns)).toEqual([]);
  expect(findings, report(findings)).toEqual([]);
});
