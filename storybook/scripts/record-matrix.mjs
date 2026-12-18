/** Run against the built Storybook so every preset exercises the app's real CSS cascade. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { THEME_PRESETS } from '../../packages/engine/src/shared/themePresets.ts';

const origin = process.env.STORYBOOK_URL || 'http://localhost:6006';
const widths = [1366, 960, 390, 320];
const pages = [
  ['rooms-list--room', '.grid-fit', '.record-summary-title'],
  ['standalone-views-extended-views--data-table-density-pinned-expand', '.nx-table-sort-btn', '.nx-table-sort'],
  ['records-complete-page--main-and-context', '.page-fold-head'],
  ['records-complete-page--long-values', 'h1.root-current > span[title]'],
  ['forms-complete-form--request', '.command-choice'],
  ['forms-complete-form--long-copy', '.command-choice'],
  ['lists-calendar--month', '.calendar-grid', '.calendar-agenda'],
  ['lists-calendar--week', '.calendar-time-card', '.calendar-agenda'],
];
const browser = await chromium.launch();
const errors = [];
let checks = 0;

async function interact(page, id, width) {
  const first = (selector) => page.locator(selector).first();
  if (id === 'rooms-list--room' && width === 1366) {
    const dock = first('.grid-select-float');
    await dock.waitFor({ state: 'hidden' });
    const row = first('.grid-fit tbody .row-select');
    await row.check();
    await dock.waitFor();
    await row.uncheck();
    await dock.waitFor({ state: 'hidden' });
  }
  if (id === 'lists-calendar--week' && width >= 960) {
    const clipped = await page.locator('.calendar-time-card').evaluateAll((cards) =>
      cards
        .filter((card) => {
          const title = card.querySelector('.calendar-card-title');
          return title.clientHeight + 1 < parseFloat(getComputedStyle(title).lineHeight);
        })
        .map((card) => card.title),
    );
    assert.deepEqual(clipped, [], 'Each appointment has a complete title line');
  }
  if (id === 'records-complete-page--long-values') {
    if (width <= 390) {
      assert(
        await first('h1.root-current > span[title]').evaluate(
          (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
        ),
        'Mobile record name is readable',
      );
    }
    return;
  }
  if (width !== 320) return;
  if (id.startsWith('standalone-')) {
    const sort = first('.nx-table-sort button');
    await sort.click();
    await page.getByRole('option', { name: /Code.*Sort descending/ }).click();
    assert.equal(await first('.nx-table-cell[data-primary]').innerText(), 'WO-103');
    const detail = first('.nx-table-expanded-cell');
    assert(
      await detail.evaluate((el) => Math.abs(el.getBoundingClientRect().width - el.closest('table').getBoundingClientRect().width) < 2),
    );
    await page.getByRole('checkbox', { name: 'Select all visible rows' }).click();
    await page.setViewportSize({ width: 1366, height: 860 });
    await first('.nx-table-th[aria-sort="descending"]').waitFor();
    assert(await page.getByRole('checkbox', { name: 'Select all visible rows' }).isChecked());
    await page.setViewportSize({ width, height: 860 });
    await sort.click();
    await page.getByRole('option', { name: 'Clear sort' }).click();
    assert.equal(await first('.nx-table-cell[data-primary]').innerText(), 'WO-101');
  } else if (id.startsWith('records-')) {
    const fold = first('.page-fold-head');
    assert(await fold.evaluate((el) => el.querySelector('span').getBoundingClientRect().left - el.getBoundingClientRect().left < 3));
    await fold.press('Enter');
    await first('.page-fold:not([open])').waitFor();
    await fold.press('Space');
    await first('.page-fold[open]').waitFor();
  } else if (id.startsWith('forms-')) {
    await page.getByRole('button', { name: 'Send request' }).click();
    await first('[aria-invalid="true"]').waitFor();
    await page.getByLabel('Your name (required)').fill('Maya Chen');
    const choice = page.locator('.command-choice').filter({ hasText: 'Monitor' });
    assert(await choice.evaluate((el) => el.getBoundingClientRect().height >= 43.9));
    await choice.click();
    assert(await page.getByRole('radio', { name: 'Monitor' }).isChecked());
  } else if (id.startsWith('lists-calendar')) {
    const title = first('.calendar-title');
    const initial = await title.innerText();
    await page.locator('.calendar-nav button').last().click();
    assert.notEqual(await title.innerText(), initial);
    await first('.calendar-nav button').click();
    await first('.calendar-agenda-day time[datetime]').waitFor();
    assert.equal(await title.innerText(), initial);
  }
}
try {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => errors.push([page.url(), e.message]));
  for (const { id: look } of THEME_PRESETS)
    for (const mode of ['light', 'dark']) {
      for (const [id, desktop, phone = desktop] of pages) {
        await page.setViewportSize({ width: widths[0], height: 860 });
        await page.goto(`${origin}/iframe.html?id=${id}&viewMode=story&globals=look:${look};mode:${mode}`);
        await page.locator(`html[data-theme-style="${look}"][data-theme="${mode}"] ${desktop}`).first().waitFor();
        await page.evaluate(() => document.fonts.ready);
        for (const width of widths) {
          await page.setViewportSize({ width, height: 860 });
          await page
            .locator(width < 640 ? phone : desktop)
            .first()
            .waitFor();
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
          const overflow = await page.evaluate(() =>
            [
              document.documentElement,
              ...document.querySelectorAll(
                '.record-summary,.nx-table-toolbar,.nx-table-expanded-cell,.page-fold-head,.form-page,.command-choices,.calendar-head,.calendar-agenda',
              ),
            ]
              .filter((el) => el.scrollWidth > el.clientWidth + 1)
              .map((el) => [el.className || el.tagName, el.scrollWidth - el.clientWidth]),
          );
          if (overflow.length) errors.push([look, mode, id, width, overflow]);
          try {
            await interact(page, id, width);
          } catch (error) {
            throw new Error([look, mode, id, width].join(' '), { cause: error });
          }
          checks++;
        }
      }
      console.log(look, mode, checks, 'cases', errors.length, 'failures');
    }
  assert.equal(checks, THEME_PRESETS.length * 2 * pages.length * widths.length);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
