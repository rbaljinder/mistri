import { COMPASS, expect, type Page, test } from './support/ownServers';

// This worker's own Compass (support/ownServers.ts), the App at the root.
test.use({ servers: ['crm'], viewport: { width: 1440, height: 900 } });

/**
 * What a look may not get wrong, whichever is worn: the parts every look shares (docs/design.md). Each of these was drawn
 * wrongly in some of the eleven and right in the rest, which no component test can see.
 */
const LOOKS = ['lumen', 'mono', 'ledger', 'atelier', 'graphite', 'workshop', 'gallery', 'parlor', 'signal', 'porcelain', 'storefront'];

async function wearing(page: Page, look: string, path: string): Promise<void> {
  await page.addInitScript((worn) => localStorage.setItem('mistri.visual-theme', worn), look);
  await page.goto(`${COMPASS}${path}`);
  await expect(page.locator('html')).toHaveAttribute('data-visual-theme', look);
}

test("a board's lanes are named in one weight, and a neutral lane's mark is seen", async ({ page }) => {
  await page.goto(COMPASS);
  await expect(page.locator('.dash-strip .home-card').first()).toBeVisible();
  for (const look of LOOKS) {
    await wearing(page, look, '/');
    await expect(page.locator('.dash-strip .home-card').first()).toBeVisible();
    const lanes = await page.evaluate(() => {
      /* The four tones a lane's value may wear, each with its mark: a fixture's board has not all of them at once. */
      const host = document.createElement('div');
      host.innerHTML = ['neutral', 'good', 'info', 'warn']
        .map(
          (tone) =>
            `<div class="triage-lane-head"><h2 class="triage-lane-label"><span class="tone tone-${tone} tone-marked"><svg viewBox="0 0 1 1" width="16" height="16"></svg>Lane</span></h2></div>`,
        )
        .join('');
      document.querySelector('.content')!.append(host);
      const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      const drawn = [...host.querySelectorAll<HTMLElement>('.tone')].map((tone) => {
        const paint = (color: string) => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data];
        };
        const mark = paint(getComputedStyle(tone.querySelector('svg')!).color);
        const ground = paint(getComputedStyle(tone).backgroundColor);
        const apart = Math.max(...[0, 1, 2].map((i) => Math.abs(mark[i]! - ground[i]!)));
        return { weight: getComputedStyle(tone).fontWeight, seen: ground[3]! < 255 || apart > 60 };
      });
      host.remove();
      return drawn;
    });
    expect(new Set(lanes.map((lane) => lane.weight)).size, `${look}: ${lanes.map((lane) => lane.weight).join(', ')}`).toBe(1);
    expect(
      lanes.every((lane) => lane.seen),
      `${look}: a mark is the colour of its tag`,
    ).toBe(true);
  }
});

for (const look of ['workshop', 'parlor'])
  test(`${look}: the band behind a page's head keeps room under its last line`, async ({ page }) => {
    await wearing(page, look, '/leads');
    const head = page.locator('.applist-head');
    await expect(head.locator('.applist-title')).toBeVisible();
    const room = await head.evaluate((box) => {
      const last = Math.max(...[...box.children].map((child) => child.getBoundingClientRect().bottom));
      return box.getBoundingClientRect().bottom - last;
    });
    expect(room).toBeGreaterThanOrEqual(10);
  });

test("a dashboard's head is drawn one way, as the home and at its own address", async ({ page }) => {
  await page.goto(COMPASS);
  for (const look of ['lumen', 'mono', 'workshop']) {
    const drawn: Record<string, unknown>[] = [];
    for (const path of ['/', '/sales-dashboard']) {
      await wearing(page, look, path);
      await expect(page.locator('.dash-strip .home-card').first()).toBeVisible();
      drawn.push(
        await page.evaluate(() => {
          const head = document.querySelector('.dash-head')!;
          const style = getComputedStyle(head);
          const top = (selector: string) => Math.round(document.querySelector(selector)!.getBoundingClientRect().top);
          return {
            rule: style.borderBottomWidth,
            band: style.borderImageSource,
            title: top('.applist-title'),
            figures: top('.dash-strip'),
          };
        }),
      );
    }
    expect(drawn[1], look).toEqual(drawn[0]);
  }
});

test("a queue's status stands on its name's line", async ({ page }) => {
  await page.goto(COMPASS);
  for (const look of LOOKS) {
    await wearing(page, look, '/');
    await expect(page.locator('.dash-strip .home-card').first()).toBeVisible();
    const off = await page.evaluate(() => {
      const host = document.createElement('div');
      host.innerHTML =
        '<div class="queue-content"><div class="queue-head"><span class="queue-title">Leak under the sink</span><span class="queue-badge"><span class="tone tone-info tone-marked"><svg viewBox="0 0 1 1" width="14" height="14"></svg>New</span></span></div></div>';
      document.querySelector('.content')!.append(host);
      const middle = (node: Node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        return (box.top + box.bottom) / 2;
      };
      const apart = middle(host.querySelector('.tone')!.lastChild!) - middle(host.querySelector('.queue-title')!);
      host.remove();
      return apart;
    });
    expect(Math.abs(off), look).toBeLessThanOrEqual(0.75);
  }
});

test('a link in a record is a target a pointer can hit', async ({ page }) => {
  await page.goto(COMPASS);
  for (const look of LOOKS) {
    await wearing(page, look, '/leads/127');
    const links = page.locator('.content :is(.page-field, .page-card, .page-properties) :is(a.value-link, button.ref-jump)');
    await expect(links.first()).toBeVisible();
    const small = await links.evaluateAll((all) =>
      all
        .map((link) => [link.textContent!.trim(), link.getBoundingClientRect().height] as const)
        .filter(([, height]) => height > 0 && height < 23.9)
        .map(([name, height]) => `${name} ${height}`),
    );
    expect(small, look).toEqual([]);
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const look of LOOKS)
    test(`${look}: the search leads a list's bar, and its records stand on the page's edge`, async ({ page }) => {
      await wearing(page, look, '/leads');
      await expect(page.locator('.record-summary.is-navigable').first()).toBeVisible();
      const drawn = await page.evaluate(() => {
        const left = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().left;
        const card = document.documentElement.dataset.lookTable === 'card';
        return {
          title: left('.applist-title'),
          search: left('.applist-search'),
          actions: left('.applist-actions button'),
          records: left(card ? '.record-summaries' : '.record-summary.is-navigable'),
        };
      });
      expect(drawn.search).toBeLessThan(drawn.actions);
      expect(Math.abs(drawn.search - drawn.title)).toBeLessThanOrEqual(1);
      expect(Math.abs(drawn.records - drawn.title)).toBeLessThanOrEqual(1);
    });
});
