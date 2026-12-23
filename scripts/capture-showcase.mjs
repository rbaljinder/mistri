#!/usr/bin/env node
/**
 * Repeatable Code-to-App showcase capture script for `examples/workstation`.
 *
 * Seeds an ephemeral SQLite database, starts the ~60-line TypeScript Meridian
 * Research Desk app on a free loopback port, verifies zero console/page errors,
 * and captures light + dark screenshots of the 3-pane Workstation and SheetGrid views.
 *
 * Usage:
 *   node scripts/capture-showcase.mjs --out /tmp/mistri-showcase   PNGs, to look at
 *   node scripts/capture-showcase.mjs --site                       the site's own (site/src/assets/guide), as WebP
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { seedWorkstation } from '../examples/workstation/seed.mjs';
import { seedSuite } from '../examples/suite/seed.mjs';

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function freePort() {
  return new Promise((done, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close((err) => (err ? reject(err) : done(typeof addr === 'object' && addr ? addr.port : 0)));
    });
    server.on('error', reject);
  });
}

async function waitForReady(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

/* The Activity tab and the Docs comments each read a table of their own, and a start refuses without it. */
function makeStores(appDir, configPath, xdgDir) {
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      resolve('packages/mistri/src/server/index.ts'),
      'migrate',
      'stores',
      'up',
      '--config',
      configPath,
      '--app',
      resolve(appDir),
    ],
    { env: { ...process.env, DATABASE_URL: '', XDG_CONFIG_HOME: xdgDir }, stdio: 'pipe' },
  );
}

function launchApp(appDir, configPath, port, xdgDir) {
  return spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      resolve('packages/mistri/src/server/index.ts'),
      '--config',
      configPath,
      '--app',
      resolve(appDir),
      '--port',
      String(port),
    ],
    {
      env: { ...process.env, DATABASE_URL: '', XDG_CONFIG_HOME: xdgDir, MISTRI_OPEN: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

/* The site's pictures are these seven, in the format the rest of its pictures are (scripts/docs-shots.mjs). */
const site = process.argv.includes('--site');
const outDir = resolve(argValue('--out', join(tmpdir(), 'mistri-workstation-showcase')));
mkdirSync(outDir, { recursive: true });
const workDir = mkdtempSync(join(tmpdir(), 'mistri-showcase-work-'));
const dbPath = join(workDir, 'meridian.db');
const configPath = join(workDir, 'mistri.json');
seedWorkstation(dbPath);
writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'main', url: dbPath, writable: true }] }, null, 2));

const suiteDbPath = join(workDir, 'suite.db');
const suiteConfigPath = join(workDir, 'suite.json');
seedSuite(suiteDbPath);
writeFileSync(suiteConfigPath, JSON.stringify({ connections: [{ name: 'main', url: suiteDbPath, writable: true }] }, null, 2));

const port = await freePort();
const suitePort = await freePort();
const origin = `http://127.0.0.1:${port}`;
const suiteOrigin = `http://127.0.0.1:${suitePort}`;
makeStores('examples/workstation', configPath, join(workDir, 'xdg-ws'));
makeStores('examples/suite', suiteConfigPath, join(workDir, 'xdg-suite'));
const server = launchApp('examples/workstation', configPath, port, join(workDir, 'xdg-ws'));
const suiteServer = launchApp('examples/suite', suiteConfigPath, suitePort, join(workDir, 'xdg-suite'));

let stderr = '';
server.stderr.on('data', (chunk) => {
  stderr += String(chunk);
});
suiteServer.stderr.on('data', (chunk) => {
  stderr += String(chunk);
});

try {
  await Promise.all([waitForReady(`${origin}/api/app`), waitForReady(`${suiteOrigin}/api/app`)]);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    // 1. Light-first 3-pane Workstation (rail shell, zero duplicate sidebar)
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.ws-watchlist-btn', { timeout: 25_000 });
    const allTab = page.getByRole('tab', { name: 'All' }).or(page.getByRole('button', { name: 'All' }));
    if ((await allTab.count()) > 0) {
      await allTab.first().click();
      await page.waitForTimeout(300);
    }
    await page.locator('.ws-watchlist-btn').first().click();
    await page.waitForSelector('.ws-shell', { timeout: 15_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(outDir, 'workstation-light.png') });

    // 2. Dark mode variant (toggled via data-theme="dark")
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => globalThis.document.documentElement.setAttribute('data-theme', 'dark'));
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(outDir, 'workstation-dark.png') });

    // 3. Light-first Compare Matrix (/peers)
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => globalThis.document.documentElement.removeAttribute('data-theme'));
    await page.goto(`${origin}/peers`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.cmp-table', { timeout: 25_000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(outDir, 'compare-light.png') });

    // 4. Light-first Valuation Sheet (Table | Sheet toggle)
    await page.goto(`${origin}/sheet`, { waitUntil: 'domcontentloaded' });
    const sheetBtn = page.getByRole('button', { name: 'Sheet', exact: true });
    await sheetBtn.waitFor({ timeout: 25_000 });
    await sheetBtn.click();
    await page.waitForSelector('[role="grid"]', { timeout: 15_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(outDir, 'sheet-light.png') });

    // 5. Collaborative Docs workspace (/docs on examples/suite)
    await page.goto(`${suiteOrigin}/docs`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.docs-tree-btn', { timeout: 25_000 });
    await page.locator('.docs-tree-btn').first().click();
    await page.waitForSelector('.docs-shell', { timeout: 15_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(outDir, 'docs-light.png') });

    // 6. Live 16:9 Board Deck (/slides on examples/suite)
    await page.goto(`${suiteOrigin}/slides`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.deck-slide', { timeout: 25_000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(outDir, 'deck-light.png') });

    // 7. Keyboard-first Inbox (/inbox on examples/suite)
    await page.goto(`${suiteOrigin}/inbox`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.inbox-row-btn', { timeout: 25_000 });
    await page.locator('.inbox-row-btn').first().click();
    await page.waitForSelector('.inbox-shell', { timeout: 15_000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(outDir, 'inbox-light.png') });

    if (errors.length) {
      throw new Error(`Showcase capture encountered browser errors:\n${errors.join('\n')}`);
    }
    if (site) {
      const assets = resolve('site/src/assets/guide');
      for (const name of readdirSync(outDir).filter((file) => file.endsWith('.png')))
        await sharp(join(outDir, name))
          .webp({ quality: 80, effort: 4 })
          .toFile(join(assets, name.replace('.png', '.webp')));
      console.log(`Wrote the site's pictures to ${assets}`);
    }
    console.log(`Captured showcase screenshots in ${outDir}`);
  } finally {
    await browser.close();
  }
} catch (error) {
  if (stderr) console.error(stderr);
  throw error;
} finally {
  server.kill('SIGTERM');
  suiteServer.kill('SIGTERM');
  rmSync(workDir, { recursive: true, force: true });
}
