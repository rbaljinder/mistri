/** Run with node --import tsx so this uses Mistri's preset registry and the same contrast probe as grade. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { THEME_PRESETS } from '../../packages/engine/src/shared/themePresets.ts';
import { contrastReadings, inPage } from '../../packages/mistri/src/server/build/gradeProbe.ts';

const origin = process.env.STORYBOOK_URL || 'http://localhost:6006';
const browser = await chromium.launch();
const failures = [];
const actions = [
  ['applications--service-desk', 'Unlock billing access', 'Resolve ticket'],
  ['applications--crm', 'Northline Studio', 'Mark as won'],
  ['applications--inventory', 'Linen notebooks', 'Receive shipment'],
  ['applications--finance', 'Northline Studio', 'Record payment'],
  ['applications--projects', 'Confirm rollout dates', 'Complete task'],
  ['applications--employees', 'Maya Chen', 'Finish onboarding'],
  ['applications--operations', 'Loading bay sensor', 'Resolve order'],
];
const stories = [...actions.map(([id]) => id), 'applications--analytics', 'receivables--workspace', 'playground--example'];
const widths = [1366, 960, 390, 320];

// A tap during the drawer's opening fade must reach its button. Waiting for the
// animation before pressing it would hide a jump between touchstart and click.
async function touchJourneys(phone, look, label, mode) {
  const open = (id) => phone.goto(`${origin}/iframe.html?id=${id}&viewMode=story&globals=look:${look};mode:${mode}`);
  const tap = (name) => phone.getByRole('button', { name, exact: typeof name === 'string' }).tap();
  const drawer = phone.getByRole('dialog');
  for (const [id, record, action] of actions) {
    await open(id);
    await phone.getByRole('textbox', { name: 'Search records' }).fill(record);
    const totals = phone.getByRole('group', { name: 'Workspace totals' });
    const before = await totals.innerText();
    await phone.getByRole('list', { name: 'Records' }).getByRole('button', { name: record }).tap();
    await tap(action);
    await drawer.getByRole('button', { name: 'Reopen' }).waitFor();
    await tap('Done');
    await drawer.waitFor({ state: 'hidden' });
    assert.notEqual(await totals.innerText(), before, id);
    await tap('Undo');
    assert.equal(await totals.innerText(), before, id);
  }

  await open('receivables--workspace');
  await tap('Open navigation menu');
  await tap(/^Invoices/);
  await phone.getByText('Overdue', { exact: true }).tap();
  await tap('Clear filters');
  await tap('Atlas Print');
  await drawer.getByText('$1,200', { exact: true }).waitFor();
  await tap('Close');
  await drawer.waitFor({ state: 'hidden' });

  await open('playground--compare');
  const first = phone.frameLocator('iframe[title="First preview"]');
  const second = phone.frameLocator('iframe[title="Second preview"]');
  await tap('First theme Workshop');
  await phone.getByRole('option', { name: label, exact: true }).tap();
  await phone
    .getByRole('radiogroup', { name: 'First mode' })
    .getByRole('radio', { name: mode === 'dark' ? 'Dark' : 'Light' })
    .tap();
  await first.locator(`html[data-theme-style="${look}"][data-theme="${mode}"] .nx-chart-svg`).waitFor();
  await second.locator('html[data-theme-style="lumen"][data-theme="light"] .nx-chart-svg').waitFor();
  await tap('State Ready');
  await phone.getByRole('option', { name: 'Empty' }).tap();
  for (const pane of [first, second]) await pane.getByRole('heading', { name: 'No orders' }).waitFor();
  await tap('Reset');
  await first.locator('html[data-theme-style="workshop"] .nx-chart-svg').waitFor();
  assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Playground fits on a phone');
}

let checks = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 860 }, reducedMotion: 'reduce' });
  const phone = await browser.newPage({ viewport: { width: 320, height: 780 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
  phone.setDefaultTimeout(15000);
  phone.on('pageerror', (error) => failures.push([phone.url(), error.message]));
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => failures.push([page.url(), error.message]));
  for (const { id: look, label } of THEME_PRESETS)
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
      await touchJourneys(phone, look, label, mode);
      console.log('Checked', look, mode, 'including touch,', checks, 'layout cases,', failures.length, 'failures');
    }
  assert.equal(checks, THEME_PRESETS.length * 2 * stories.length * widths.length);
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
