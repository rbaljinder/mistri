import { COMPASS, expect, type Page, test } from './support/ownServers';

// This worker's own Compass (support/ownServers.ts), the App at the root.
test.use({ servers: ['crm'], viewport: { width: 1440, height: 900 } });

/**
 * A list reads down its columns and across its rows (docs/design.md), in every look. Five looks drew every head but the
 * first 10px in from the values under it (the cell and the sort button each kept an inset), and every look with a dot
 * set a status a pixel under the rest of its row. Neither is a thing a component test can see, so both are measured:
 * where the words are drawn, not where their boxes are.
 */
const LOOKS = ['workshop', 'lumen', 'mono', 'ledger', 'atelier', 'graphite', 'gallery', 'signal', 'porcelain', 'storefront'];

async function wearing(page: Page, look: string, path: string): Promise<void> {
  await page.addInitScript((worn) => localStorage.setItem('mistri.visual-theme', worn), look);
  await page.goto(`${COMPASS}${path}`);
  await expect(page.locator('html')).toHaveAttribute('data-visual-theme', look);
  await expect(page.locator('.table-wrap tbody tr').first()).toBeVisible();
}

for (const look of LOOKS)
  test(`${look}: a head stands on its values' edge, and a row's words on one line`, async ({ page }) => {
    await wearing(page, look, '/leads');
    const read = () =>
      page.evaluate(() => {
        const words = (el: Element) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const range = document.createRange();
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            range.selectNodeContents(node);
            const box = range.getBoundingClientRect();
            if (node.nodeValue?.trim() && box.width)
              return {
                left: box.left,
                right: box.right,
                middle: (box.top + box.bottom) / 2,
                size: getComputedStyle(node.parentElement!).fontSize,
              };
          }
          return undefined;
        };
        const table = document.querySelector('.table-wrap table')!;
        const row = table.querySelector<HTMLTableRowElement>('tbody tr[data-row]')!;
        const heads = [...table.querySelectorAll<HTMLElement>('thead tr:last-child th')];
        const offs: { column: string; off: number }[] = [];
        for (const [i, head] of heads.entries()) {
          const cell = row.cells[i];
          const label = head.querySelector('.th-label');
          const said = label && words(label);
          const value = cell && words(cell);
          // A mark before the word (a dot, an avatar, a pill's edge) stands on the edge, not the word: those are read by eye.
          if (!said || !value || head.classList.contains('align-right') || cell.querySelector('.tone, img, svg, .avatar')) continue;
          offs.push({ column: head.dataset.col ?? String(i), off: Math.round((said.left - value.left) * 10) / 10 });
        }
        /* The cells set in the row's own size and face, a pill's words aside: a pill is centred. */
        const plain = [...row.cells].filter((cell) => {
          const tone = cell.querySelector('.tone');
          return !tone || getComputedStyle(tone).verticalAlign === 'baseline';
        });
        const lines = plain
          .map((cell) => ({ tone: Boolean(cell.querySelector('.tone')), ...words(cell) }))
          .filter((line) => line.middle !== undefined);
        const base = lines.find((line) => !line.tone);
        return {
          offs,
          tones: lines.filter((line) => line.tone && line.size === base?.size).map((line) => Math.abs(line.middle! - base!.middle!)),
        };
      });
    await expect.poll(async () => (await read()).offs.length).toBeGreaterThan(1);
    const { offs, tones } = await read();
    expect(
      offs.filter(({ off }) => Math.abs(off) > 1),
      'heads that stand off their values',
    ).toEqual([]);
    for (const off of tones) expect(off, "a status off its row's line").toBeLessThanOrEqual(0.8);
  });
