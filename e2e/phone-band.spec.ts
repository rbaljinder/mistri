import { COMPASS, expect, type Page, test } from './support/ownServers';

// This worker's own Compass (support/ownServers.ts), the App at the root.
test.use({ servers: ['crm'] });

/**
 * A phone is 760px and under (docs/design.md, Three bands): the drawer, the one-row bar and a record's bottom bar all
 * begin there. The gutter, the bar's marks and a dashboard's figures began at 700px, so a small tablet held upright
 * (744px) was half of each. What a phone's page is dressed in is read at 390px and is the same at the band's edge.
 */
async function dress(page: Page, width: number) {
  await page.setViewportSize({ width, height: 1000 });
  await page.goto(`${COMPASS}/sales-dashboard`);
  await expect(page.locator('.home-card-value').first()).toBeVisible();
  return page.evaluate(() => {
    const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
    return {
      gutter: style('.content').paddingInlineStart,
      figure: style('.home-card-value').fontSize,
      sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

for (const width of [744, 760])
  test(`at ${width}px a page wears the whole of a phone's dress`, async ({ page }) => {
    const phone = await dress(page, 390);
    expect(phone.sideways).toBe(0);
    expect(await dress(page, width)).toEqual(phone);
  });

test('past the band a page wears a desk’s gutter', async ({ page }) => {
  const phone = await dress(page, 390);
  expect((await dress(page, 761)).gutter).not.toBe(phone.gutter);
});
