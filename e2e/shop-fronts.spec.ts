import { execFileSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './support/fixture';
import { TMP } from './support/fixtures';
import { withFreePort } from './support/freePort';
import { expect, test as base, type Page } from './support/harness';
import { spawn } from './support/spawned';

/**
 * The two public samples that are led by their photographs, each over a fresh copy of its own data: Atelier Store in the
 * storefront shell, Foundry Market in the Gallery look. What is held is where things stand, which no component test sees:
 * every look's sheet writes a gutter, a card and a pill over the shell's, and each of these was drawn wrongly by one.
 */
const NODE = ['--import', 'tsx', 'packages/mistri/src/server/index.ts'];
const ENV = {
  ...process.env,
  BETTER_AUTH_SECRET: 'disposable-shop-secret-at-least-32-characters',
  MISTRI_FORM_KEY: 'disposable-shop-form-key',
  MISTRI_AUTH_ADMIN_EMAIL: 'admin@shop.example.test',
  MISTRI_AUTH_ADMIN_PASSWORD: 'disposable-shop-admin-password',
};

interface Shop {
  origin: string;
  directory: string;
  child: ChildProcess;
}

async function open(directory: string, args: string[]): Promise<Shop> {
  return withFreePort(async (port) => {
    const child = spawn(process.execPath, [...NODE, ...args, '--port', String(port)], {
      // The accounts it makes are kept with its data, not in this machine's own configuration.
      env: { ...ENV, XDG_CONFIG_HOME: directory },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => (log += chunk));
    const origin = `http://127.0.0.1:${port}`;
    for (let tries = 0; tries < 300; tries++) {
      if (child.exitCode !== null) throw new Error(`the shop did not start: ${log}`);
      if (
        await fetch(origin)
          .then((answer) => answer.ok)
          .catch(() => false)
      )
        return { origin, directory, child };
      await new Promise((done) => setTimeout(done, 100));
    }
    child.kill('SIGKILL');
    throw new Error(`the shop did not answer: ${log}`);
  });
}

async function close(shop: Shop | undefined): Promise<void> {
  if (!shop) return;
  if (shop.child.exitCode === null) {
    shop.child.kill('SIGTERM');
    await once(shop.child, 'exit');
  }
  rmSync(shop.directory, { recursive: true, force: true });
}

const box = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const { left, right, width, height } = element.getBoundingClientRect();
      return { left: Math.round(left), right: Math.round(right), width: Math.round(width), height: Math.round(height) };
    });

let store: Shop | undefined;
let foundry: Shop | undefined;

async function openStore(): Promise<Shop> {
  const directory = mkdtempSync(join(TMP, 'atelier-store-'));
  // The seed writes beside itself, so it runs from a copy.
  cpSync('examples/storefront/seed.mjs', join(directory, 'seed.mjs'));
  cpSync('examples/storefront/photos', join(directory, 'photos'), { recursive: true });
  execFileSync(process.execPath, [join(directory, 'seed.mjs')]);
  const config = join(directory, 'mistri.json');
  writeFileSync(config, JSON.stringify({ connections: [{ name: 'main', url: join(directory, 'atelier.db'), writable: true }] }));
  execFileSync(process.execPath, [...NODE, 'migrate', 'stores', 'up', '--app', 'examples/storefront', '--config', config], {
    env: { ...ENV, XDG_CONFIG_HOME: directory },
  });
  return open(directory, ['--app', 'examples/storefront', '--config', config, '--policy', resolve('examples/storefront/policy.ts')]);
}

async function openFoundry(): Promise<Shop> {
  const directory = mkdtempSync(join(TMP, 'foundry-'));
  const db = join(directory, 'foundry.db');
  execFileSync(process.execPath, ['examples/databases/foundry/seed.mjs', db], { env: ENV });
  return open(directory, ['--app', 'examples/apps/foundry', '--config', `${db}.json`]);
}

const test = base.extend<object, { shops: void }>({
  shops: fixture(
    async () => {
      [store, foundry] = await Promise.all([openStore(), openFoundry()]);
    },
    async () => {
      await close(store);
      await close(foundry);
    },
  ),
});

test.describe('Atelier Store, in the storefront shell', () => {
  for (const [device, width, edge] of [
    ['a desk', 1440, 60],
    ['a phone', 390, 20],
  ] as const) {
    test(`on ${device} the title, the content and the footer share one edge`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      for (const [path, parts] of [
        ['/', ['.front h1', '.front .cards-grid', '.app-footer-text']],
        ['/products', ['.applist-title', '.app-footer-text', ...(width > 600 ? ['.filter-rail-title'] : ['.cards-grid', '.applist-sort'])]],
        ['/products/1', ['.page-head :is(h1, h2)', '.gallery', '.page-section .cards-grid', '.app-footer-text']],
      ] as const) {
        await page.goto(`${store!.origin}${path}`);
        await expect(page.locator(parts[0]).first()).toBeVisible();
        for (const part of parts) expect((await box(page, part)).left, `${path} ${part}`).toBe(edge);
        if (width > 600) expect((await box(page, '.topbar .brand-mark')).left, `${path} the bar`).toBe(edge);
        expect((await box(page, '.cards-grid')).right, `${path} the right edge`).toBe(width - edge);
      }
    });
  }

  test('a product stands beside its price with no empty column between', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${store!.origin}/products/1`);
    await expect(page.locator('.gallery-lead')).toBeVisible();
    const [lead, price] = [await box(page, '.gallery-lead'), await box(page, '.page-headline')];
    expect(price.left - lead.right).toBeLessThan(80);
    expect(lead.width).toBeGreaterThan(560);
  });

  test("a status on a picture is one badge, in the badge's own ink", async ({ page }) => {
    await page.goto(`${store!.origin}/products`);
    const tone = page.locator('.cards-badge .tone').first();
    await expect(tone).toBeVisible();
    await expect(tone).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(tone).toHaveCSS('padding-left', '0px');
  });
});

test.describe('Foundry Market, in Gallery', () => {
  test('a picture hangs on the page with no box, its words under its own edge', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${foundry!.origin}/catalog`);
    const card = page.locator('.cards-card.has-media').first();
    await expect(card).toBeVisible();
    await expect(card).toHaveCSS('border-top-width', '0px');
    await expect(card).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const [media, title, brand, footer] = [
      await box(page, '.cards-card .cards-media'),
      await box(page, '.cards-card .cards-title'),
      await box(page, '.topbar .brand-mark'),
      await box(page, '.app-footer-text'),
    ];
    expect(title.left).toBe(media.left);
    expect([brand.left, footer.left]).toEqual([media.left, media.left]);
  });

  test("a gallery's thumbnail keeps a picture's corner under round controls", async ({ page }) => {
    await page.goto(`${foundry!.origin}/item/1-leica-m3-double-stroke`);
    const thumb = page.locator('.gallery-thumb').first();
    await expect(thumb).toBeVisible();
    expect(await thumb.evaluate((element) => parseFloat(getComputedStyle(element).borderTopLeftRadius))).toBeLessThanOrEqual(8);
  });
});
