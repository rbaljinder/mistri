/** Exercise each connected view at every preset, color mode and target width in the built Storybook. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { THEME_PRESETS } from '../../packages/engine/src/shared/themePresets.ts';
const origin = process.env.STORYBOOK_URL || 'http://localhost:6006';
const views = [
  ['Records', '.nx-item-row'],
  ['Table', '.nx-table-group-btn'],
  ['Board', '.nx-kanban-card'],
  ['Timeline', '.nx-gantt'],
  ['Gallery', '.ws-cover'],
  ['Calendar', '.nx-calendar-month'],
  ['Availability', '.nx-schedule-grid'],
  ['Hierarchy', '.nx-tree-view'],
  ['Map', '.ws-map'],
  ['Insights', '.ws-legend'],
];
const widths = [1366, 960, 390, 320];
const browser = await chromium.launch();
const issues = [];
let cases = 0;
try {
  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => issues.push([page.url(), error.message]));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const resize = async (width) => {
    await page.setViewportSize({ width, height: 900 });
    await page.locator(width < 768 ? '.nx-app-shell[data-mobile]' : '.nx-app-shell:not([data-mobile])').waitFor();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))),
    );
  };
  for (const { id } of THEME_PRESETS)
    for (const mode of ['light', 'dark']) {
      await page.goto(origin + '/iframe.html?id=applications--projects&viewMode=story&globals=look:' + id + ';mode:' + mode);
      await page.locator('html[data-theme-style="' + id + '"][data-theme="' + mode + '"] .ws-shell').waitFor();
      await page.evaluate(() => document.fonts.ready);
      for (const [name, selector] of views) {
        await resize(widths[0]);
        await page.locator('nav.nx-sidebar-nav').getByRole('button', { name, exact: true }).click();
        await page
          .locator('main ' + selector)
          .first()
          .waitFor();
        for (const width of widths) {
          await resize(width);
          if (name === 'Calendar' && width === 320) await page.locator('.nx-calendar-agenda').waitFor();
          const clipped = await page.evaluate(() =>
            [
              ...document.querySelectorAll(
                'html,.nx-app-shell-main,.nx-page-head,.nx-card,.nx-card-body,.nx-item-row,.ws-tools,.ws-map,.nx-kanban-lane,.nx-card-grid-card,.nx-stat-card,.nx-stat-value,.ws-fields,.nx-table-cell-inner,.nx-app-shell-stage,.ws-identity,.ws-legend',
              ),
            ]
              .filter((el) => el.scrollWidth > el.clientWidth + 1)
              .map((el) => [el.className || el.tagName, el.scrollWidth - el.clientWidth])
              .slice(0, 4),
          );
          if (clipped.length) issues.push([id, mode, name, width, clipped]);
          cases++;
        }
      }
      await button('Open navigation menu').click();
      await button('Quick find').click();
      await page.getByRole('dialog', { name: 'Command palette' }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await resize(widths[0]);
      console.log(id, mode, cases, 'cases', issues.length, 'failures', JSON.stringify(issues.at(-1) ?? []).slice(0, 150));
    }
  assert.equal(cases, THEME_PRESETS.length * 2 * views.length * widths.length);
  assert.deepEqual(issues, []);
} finally {
  await browser.close();
}
