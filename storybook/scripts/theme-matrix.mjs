/** Run with node --import tsx so this uses Mistri's preset registry and the same contrast probe as grade. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { THEME_PRESETS } from '../../packages/engine/src/shared/themePresets.ts';
import { contrastReadings, inPage } from '../../packages/mistri/src/server/build/gradeProbe.ts';

const origin = process.env.STORYBOOK_URL || 'http://localhost:6006';
const browser = await chromium.launch();
const failures = [];
const presets = THEME_PRESETS.map(({ id }) => id);
const stories = [
  'applications--crm',
  'applications--inventory',
  'applications--operations',
  'receivables--workspace',
  'playground--example',
];
const widths = [1366, 960, 390, 320];
let checks = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 860 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => failures.push([page.url(), error.message]));
  for (const look of presets)
    for (const mode of ['light', 'dark']) {
      for (const id of stories) {
        await page.setViewportSize({ width: widths[0], height: 860 });
        await page.goto(`${origin}/iframe.html?id=${id}&viewMode=story&globals=look:${look};mode:${mode}`);
        const chart = page.locator('.nx-chart-svg').first();
        await chart.waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.themeStyle, document.documentElement.dataset.theme]), [
          look,
          mode,
        ]);
        for (const width of widths) {
          await page.setViewportSize({ width, height: 860 });
          // Allow the shell's ResizeObserver, the chart measurement and the resulting React render to settle.
          if (id !== 'playground--example')
            await page.locator(width < 768 ? '.nx-app-shell[data-mobile]' : '.nx-app-shell:not([data-mobile])').waitFor();
          await page.evaluate(
            () =>
              new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
              ),
          );
          const clipped = await page.evaluate(() => {
            const selectors =
              '.nx-app-shell-main,.nx-page-head,.nx-stat-card,.nx-stat-value,.nx-card,.nx-card-header,.nx-card-body,.nx-item-row,.nx-chart-legend,.nx-chart-stage';
            return [document.documentElement, ...document.querySelectorAll(selectors)]
              .filter((el) => el.scrollWidth > el.clientWidth + 1)
              .map((el) => [el.className || el.tagName, el.scrollWidth - el.clientWidth]);
          });
          if (clipped.length) failures.push([look, mode, id, width, clipped]);
          if (width === widths[0] && id !== 'playground--example') {
            const states = ['.nx-sidebar-item-label', '.nx-workspace-name', '.nx-sidebar-user-name', '.nx-sidebar-user-sub'].map(
              (selector) => [selector, 4.5],
            );
            const readings = await page.evaluate(inPage(contrastReadings, { states, text: false }));
            for (const r of readings)
              if (
                r.ratio < r.need &&
                (r.what.startsWith('.nx-sidebar') || r.what.startsWith('.nx-workspace') || r.what.startsWith('nothing drawn'))
              )
                failures.push([look, mode, id, width, r]);
          }
          if (width === 320) {
            await chart.focus();
            for (const key of ['Home', 'End']) {
              await chart.press(key);
              const tip = page.locator('.nx-chart-tooltip');
              await tip.waitFor();
              const fits = await tip.evaluate((el) => {
                const stage = el.parentElement.getBoundingClientRect(),
                  box = el.getBoundingClientRect();
                return (
                  box.left >= stage.left - 1 &&
                  box.right <= stage.right + 1 &&
                  el.scrollWidth <= el.clientWidth + 1 &&
                  getComputedStyle(el).transitionDuration === '0s'
                );
              });
              if (!fits) failures.push([look, mode, id, width, key, 'tooltip']);
            }
            await chart.press('Escape');
            await page.locator('.nx-chart-tooltip').waitFor({ state: 'hidden' });
          }
          checks++;
        }
      }
      console.log('Checked', look, mode, checks, 'cases,', failures.length, 'failures');
    }
  assert.equal(checks, presets.length * 2 * stories.length * widths.length);
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
