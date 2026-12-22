#!/usr/bin/env node
/* global document */
/**
 * Record a polished ~58-second 16:9 HD Code-to-App showcase video of Mistri.
 *
 * Launches both live TypeScript showcase apps (`examples/workstation` and `examples/suite`)
 * on ephemeral SQLite databases, records smooth interactive walkthroughs via Playwright
 * at 1600x900, frames them with crisp vector opening (TypeScript DSL) and closing cards,
 * and encodes a web-ready H.264 MP4 (`-movflags +faststart`) using ffmpeg.
 *
 * Usage:
 *   node scripts/record-showcase-video.mjs --out /path/to/mistri-showcase.mp4
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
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
      /* booting */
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

const INTRO_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1600px; height: 900px; overflow: hidden;
    background: #F7F7F5; color: #111827;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    display: grid; grid-template-columns: 500px 1fr; padding: 52px 64px; gap: 48px;
    align-items: center;
  }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 8px;
    font-size: 13px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase;
    color: #3B4CCA; background: #EEF0FD; border: 1px solid #C7CEF7;
    padding: 6px 12px; border-radius: 999px; margin-bottom: 22px;
  }
  h1 {
    font-size: 50px; line-height: 1.06; letter-spacing: -0.03em; font-weight: 800;
    color: #111827; margin-bottom: 18px;
  }
  h1 span { color: #3B4CCA; }
  p.lead {
    font-size: 19px; line-height: 1.5; color: #4B5563; margin-bottom: 28px;
  }
  .pills { display: flex; flex-wrap: wrap; gap: 10px; }
  .pill {
    font-size: 14px; font-weight: 600; color: #1F2937; background: #FFFFFF;
    border: 1px solid #E5E7EB; padding: 8px 14px; border-radius: 8px;
    box-shadow: 0 1px 2px rgba(0,0,0,0.03);
  }
  .code-card {
    background: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 14px;
    box-shadow: 0 20px 50px rgba(17, 24, 39, 0.08); overflow: hidden;
  }
  .code-bar {
    display: flex; align-items: center; justify-content: space-between;
    padding: 13px 20px; background: #F9FAFB; border-bottom: 1px solid #E5E7EB;
    font-size: 13px; font-weight: 600; color: #4B5563;
  }
  .dots { display: flex; gap: 7px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #D1D5DB; }
  .code-body {
    padding: 18px 20px; font-family: "JetBrains Mono", "SFMono-Regular", ui-monospace, monospace;
    font-size: 13.5px; line-height: 1.55; color: #111827; white-space: pre;
  }
  .line { display: block; padding: 1.5px 10px; border-radius: 5px; transition: background 0.3s ease; }
  .line.hl { background: #EEF0FD; box-shadow: inset 3px 0 0 #3B4CCA; }
  .kw { color: #3B4CCA; font-weight: 600; }
  .fn { color: #0F766E; font-weight: 600; }
  .str { color: #15803D; }
  .cm { color: #6B7280; }
</style>
</head>
<body>
  <div>
    <div class="eyebrow">Mistri · Code to Live Workspace</div>
    <h1>One TypeScript file.<br/><span>Every workspace surface.</span></h1>
    <p class="lead">Declare your theme, shell, views, permissions, and assistant once. Mistri compiles the database queries, live UI, and MCP tools automatically.</p>
    <div class="pills">
      <div class="pill">3-Pane Workstation</div>
      <div class="pill">Compare Matrix</div>
      <div class="pill">Virtualized SheetGrid</div>
      <div class="pill">Collaborative Docs</div>
      <div class="pill">Live 16:9 Deck</div>
      <div class="pill">Keyboard-First Inbox</div>
    </div>
  </div>
  <div class="code-card">
    <div class="code-bar">
      <div class="dots"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
      <span>app.ts · 70 lines of TypeScript</span>
      <span>11 built-in looks · 0 KB bloat</span>
    </div>
    <div class="code-body" id="code"><span class="line" data-g="0"><span class="kw">export default</span> <span class="fn">defineApp</span>({</span><span class="line" data-g="1">  ui: { theme: { preset: <span class="str">'porcelain'</span> }, shell: { layout: <span class="str">'rail'</span> } },</span><span class="line" data-g="0">  views: {</span><span class="line" data-g="2">    coverage: <span class="fn">listView</span>(<span class="str">'Coverage'</span>, <span class="str">'company'</span>, {</span><span class="line" data-g="2">      density: <span class="str">'workstation'</span>,</span><span class="line" data-g="2">      workstation: { metric: <span class="str">'price'</span>, delta: <span class="str">'change_pct'</span>,</span><span class="line" data-g="2">        sparkline: <span class="str">'price_trend'</span>, aiFields: [<span class="str">'ai_thesis'</span>] },</span><span class="line" data-g="2">    }),</span><span class="line" data-g="3">    peers: <span class="fn">listView</span>(<span class="str">'Compare Peers'</span>, <span class="str">'company'</span>, {</span><span class="line" data-g="3">      presentation: <span class="fn">compare</span>([{ label: <span class="str">'Valuation'</span>,</span><span class="line" data-g="3">        fields: [{ field: <span class="str">'price'</span>, best: <span class="str">'min'</span> }, <span class="str">'market_cap'</span>] }]),</span><span class="line" data-g="3">    }),</span><span class="line" data-g="4">    docs: <span class="fn">listView</span>(<span class="str">'Docs'</span>, <span class="str">'doc'</span>, {</span><span class="line" data-g="4">      docs: { parent: <span class="str">'parent_id'</span>, body: <span class="str">'body'</span>,</span><span class="line" data-g="4">        drawer: [<span class="str">'outline'</span>, <span class="str">'comments'</span>, <span class="str">'assistant'</span>] },</span><span class="line" data-g="4">    }),</span><span class="line" data-g="5">    slides: <span class="fn">listView</span>(<span class="str">'Board Deck'</span>, <span class="str">'slide'</span>, {</span><span class="line" data-g="5">      presentation: <span class="fn">deck</span>(<span class="str">'heading'</span>, {</span><span class="line" data-g="5">        metrics: [<span class="str">'arr'</span>, <span class="str">'nrr'</span>, <span class="str">'gross_margin'</span>], notes: <span class="str">'notes'</span> }),</span><span class="line" data-g="5">    }),</span><span class="line" data-g="6">    inbox: <span class="fn">listView</span>(<span class="str">'Inbox'</span>, <span class="str">'thread'</span>, {</span><span class="line" data-g="6">      inbox: { sender: <span class="str">'sender'</span>, preview: <span class="str">'preview'</span>,</span><span class="line" data-g="6">        unread: <span class="str">'unread'</span>, sla: <span class="str">'sla'</span>, priority: <span class="str">'priority'</span> },</span><span class="line" data-g="6">    }),</span><span class="line" data-g="0">  },</span><span class="line" data-g="0">});</span></div>
  </div>
</body>
</html>`;

const OUTRO_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1600px; height: 900px; overflow: hidden;
    background: #F7F7F5; color: #111827;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    text-align: center; padding: 64px;
  }
  .badge {
    font-size: 14px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase;
    color: #3B4CCA; background: #EEF0FD; border: 1px solid #C7CEF7;
    padding: 8px 16px; border-radius: 999px; margin-bottom: 28px;
  }
  h1 {
    font-size: 62px; line-height: 1.06; letter-spacing: -0.03em; font-weight: 800;
    color: #111827; max-width: 1020px; margin-bottom: 22px;
  }
  h1 span { color: #3B4CCA; }
  p {
    font-size: 23px; line-height: 1.5; color: #4B5563; max-width: 820px; margin-bottom: 40px;
  }
  .cmd {
    font-family: "JetBrains Mono", "SFMono-Regular", ui-monospace, monospace;
    font-size: 24px; font-weight: 600; color: #111827;
    background: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 12px;
    padding: 18px 34px; box-shadow: 0 10px 30px rgba(17, 24, 39, 0.07);
    margin-bottom: 28px;
  }
  .cmd span { color: #3B4CCA; }
  .meta {
    display: flex; gap: 28px; font-size: 16px; font-weight: 600; color: #4B5563;
  }
</style>
</head>
<body>
  <div class="badge">Mistri · Open Source</div>
  <h1>Apps &amp; workspaces <span>AI agents can safely operate.</span></h1>
  <p>System/light-first UI, 11 built-in looks, transactional commands, row-level RBAC, live sync, and native MCP — generated from one TypeScript file.</p>
  <div class="cmd"><span>$</span> npm create mistri &nbsp;&nbsp;·&nbsp;&nbsp; mistriwork.dev</div>
  <div class="meta">
    <span>PostgreSQL · SQLite · MySQL · DuckDB · ClickHouse</span>
    <span>·</span>
    <span>0 KB First-Paint Bloat</span>
    <span>·</span>
    <span>Jepsen Verified</span>
  </div>
</body>
</html>`;

async function setChapterBadge(page, index, title, subtitle) {
  await page.evaluate(
    ({ index, title, subtitle }) => {
      const doc = globalThis.document;
      let el = doc.getElementById('mistri-video-chapter');
      if (!el) {
        el = doc.createElement('div');
        el.id = 'mistri-video-chapter';
        Object.assign(el.style, {
          position: 'fixed',
          left: '74px',
          bottom: '22px',
          zIndex: '2147483647',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          padding: '10px 16px',
          borderRadius: '10px',
          background: 'rgba(24, 24, 27, 0.90)',
          color: '#FAFAF9',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Inter", sans-serif',
          boxShadow: '0 10px 30px rgba(0,0,0,0.22)',
          border: '1px solid rgba(255,255,255,0.12)',
          backdropFilter: 'blur(8px)',
          pointerEvents: 'none',
        });
        doc.body.appendChild(el);
      }
      el.innerHTML = `<span style="font-family:ui-monospace,monospace;font-size:12px;font-weight:700;color:#FB923C;background:rgba(251,146,60,0.16);padding:3px 8px;border-radius:6px">${index}</span><span style="display:flex;flex-direction:column;gap:1px"><strong style="font-size:14px;font-weight:700;letter-spacing:-0.01em">${title}</strong><span style="font-size:12px;color:#D6D3D1">${subtitle}</span></span>`;
    },
    { index, title, subtitle },
  );
}

const outMp4 = resolve(argValue('--out', join(tmpdir(), 'mistri-code-to-app-60s.mp4')));
mkdirSync(dirname(outMp4), { recursive: true });
const workDir = mkdtempSync(join(tmpdir(), 'mistri-video-work-'));
const videoDir = join(workDir, 'raw');
mkdirSync(videoDir, { recursive: true });

const wsDb = join(workDir, 'meridian.db');
const wsCfg = join(workDir, 'ws.json');
seedWorkstation(wsDb);
writeFileSync(wsCfg, JSON.stringify({ connections: [{ name: 'main', url: wsDb, writable: true }] }, null, 2));

const suiteDb = join(workDir, 'suite.db');
const suiteCfg = join(workDir, 'suite.json');
seedSuite(suiteDb);
writeFileSync(suiteCfg, JSON.stringify({ connections: [{ name: 'main', url: suiteDb, writable: true }] }, null, 2));

const wsPort = await freePort();
const suitePort = await freePort();
const wsOrigin = `http://127.0.0.1:${wsPort}`;
const suiteOrigin = `http://127.0.0.1:${suitePort}`;
makeStores('examples/workstation', wsCfg, join(workDir, 'xdg-ws'));
makeStores('examples/suite', suiteCfg, join(workDir, 'xdg-suite'));
const wsServer = launchApp('examples/workstation', wsCfg, wsPort, join(workDir, 'xdg-ws'));
const suiteServer = launchApp('examples/suite', suiteCfg, suitePort, join(workDir, 'xdg-suite'));

let stderr = '';
wsServer.stderr.on('data', (c) => {
  stderr += String(c);
});
suiteServer.stderr.on('data', (c) => {
  stderr += String(c);
});

try {
  await Promise.all([waitForReady(`${wsOrigin}/api/app`), waitForReady(`${suiteOrigin}/api/app`)]);
  const browser = await chromium.launch();
  /** @type {Array<{ path: string; trimStart: number }>} */
  const clips = [];

  async function recordScene(prepare, perform) {
    const context = await browser.newContext({
      viewport: { width: 1600, height: 900 },
      recordVideo: { dir: videoDir, size: { width: 1600, height: 900 } },
    });
    const t0 = Date.now();
    const page = await context.newPage();
    await prepare(page);
    // A first frame can be taken before the window has its size, and a still page sends no other: the closing card was
    // once recorded a quarter of its size on grey. So each scene is painted again before its clip begins.
    await page.evaluate(async () => {
      const { documentElement: root } = globalThis.document;
      for (const opacity of ['0.99', '']) {
        root.style.opacity = opacity;
        await new Promise((done) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(done)));
      }
    });
    await page.waitForTimeout(250);
    const trimStart = Math.max(0, (Date.now() - t0) / 1000);
    await perform(page);
    const video = page.video();
    await page.close();
    const videoPath = (await video?.path()) ?? '';
    await context.close();
    if (!videoPath || !existsSync(videoPath)) {
      throw new Error('Playwright did not produce a clip video file.');
    }
    clips.push({ path: videoPath, trimStart });
  }

  try {
    // Warm both app servers once (unrecorded) so route bundles & SQLite queries are cached.
    const warmCtx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
    const warmPage = await warmCtx.newPage();
    await warmPage.goto(wsOrigin, { waitUntil: 'domcontentloaded' });
    await warmPage.waitForSelector('.ws-watchlist-btn', { timeout: 25_000 });
    await warmPage.goto(`${suiteOrigin}/docs`, { waitUntil: 'domcontentloaded' });
    await warmPage.waitForSelector('.docs-tree-btn', { timeout: 25_000 });
    await warmCtx.close();

    // Clip 1: Code-to-App TypeScript DSL Reveal (~8.5s)
    await recordScene(
      async (page) => {
        await page.setContent(INTRO_HTML, { waitUntil: 'load' });
      },
      async (page) => {
        await page.waitForTimeout(1100);
        for (const group of ['1', '2', '3', '4', '5', '6']) {
          await page.evaluate((g) => {
            for (const el of globalThis.document.querySelectorAll('.line')) {
              el.classList.toggle('hl', el.getAttribute('data-g') === g);
            }
          }, group);
          await page.waitForTimeout(1150);
        }
        await page.waitForTimeout(450);
      },
    );

    // Clip 2: Meridian Research Desk — 3-Pane Workstation Light & Dark (~11s)
    await recordScene(
      async (page) => {
        await page.goto(wsOrigin, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.ws-watchlist-btn', { timeout: 25_000 });
        const allTab = page.getByRole('tab', { name: 'All' }).or(page.getByRole('button', { name: 'All' }));
        if ((await allTab.count()) > 0) {
          await allTab.first().click();
          await page.waitForTimeout(200);
        }
        await page.getByText('Meridian Silicon').first().click();
        await page.waitForSelector('.ws-hero', { timeout: 15_000 });
        await page.waitForTimeout(300);
        await setChapterBadge(
          page,
          '01 / 06',
          '3-Pane Workstation · ui.shell.layout: "workstation"',
          'Smooth spline chart · 4-up KPIs · [AI] synthesis · tabbed drawer',
        );
      },
      async (page) => {
        await page.waitForTimeout(1900);
        const pill3m = page.getByRole('button', { name: '3M', exact: true });
        if ((await pill3m.count()) > 0) {
          await pill3m.first().click();
          await page.waitForTimeout(950);
          await page.getByRole('button', { name: '1Y', exact: true }).first().click();
          await page.waitForTimeout(850);
        }
        const aurora = page.getByText('Aurora Grid Systems').first();
        if ((await aurora.count()) > 0) {
          await aurora.click();
          await page.waitForTimeout(1500);
        }
        await page.getByText('Meridian Silicon').first().click();
        await page.waitForTimeout(900);
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.evaluate(() => globalThis.document.documentElement.setAttribute('data-theme', 'dark'));
        await setChapterBadge(
          page,
          '01 / 06',
          'System / Light-First · Semantic Dark Mode',
          'Same 1px hairlines & stepped surfaces automatically',
        );
        await page.waitForTimeout(2800);
        await page.emulateMedia({ colorScheme: 'light' });
        await page.evaluate(() => globalThis.document.documentElement.removeAttribute('data-theme'));
        await page.waitForTimeout(900);
      },
    );

    // Clip 3: Compare Matrix (~6.5s)
    await recordScene(
      async (page) => {
        await page.goto(`${wsOrigin}/peers`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.cmp-table', { timeout: 25_000 });
        await setChapterBadge(
          page,
          '02 / 06',
          'Side-by-Side Compare Matrix · compare()',
          'Sticky pinned columns · best-in-row badges · CSV export',
        );
      },
      async (page) => {
        await page.waitForTimeout(2800);
        const diffBtn = page.getByRole('button', { name: 'Highlight differences' });
        if ((await diffBtn.count()) > 0) {
          await diffBtn.click();
          await page.waitForTimeout(1600);
          await diffBtn.click();
          await page.waitForTimeout(1600);
        }
      },
    );

    // Clip 4: Virtualized SheetGrid (~6.5s)
    await recordScene(
      async (page) => {
        await page.goto(`${wsOrigin}/sheet`, { waitUntil: 'domcontentloaded' });
        const sheetBtn = page.getByRole('button', { name: 'Sheet', exact: true });
        await sheetBtn.waitFor({ timeout: 25_000 });
        await sheetBtn.click();
        await page.waitForSelector('[role="grid"]', { timeout: 15_000 });
        await setChapterBadge(
          page,
          '03 / 06',
          'Virtualized SheetGrid · Table | Sheet',
          'Rectangular selection · live totals · TSV paste · drag-fill',
        );
      },
      async (page) => {
        await page.waitForTimeout(2200);
        const cells = page.locator('[role="gridcell"]');
        if ((await cells.count()) >= 8) {
          await cells.nth(5).click();
          await page.waitForTimeout(1300);
          await cells.nth(6).click();
          await page.waitForTimeout(2200);
        }
      },
    );

    // Clip 5: Collaborative Docs (~7.5s)
    await recordScene(
      async (page) => {
        await page.goto(`${suiteOrigin}/docs`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.docs-tree-btn', { timeout: 25_000 });
        await page.locator('.docs-tree-btn').first().click();
        await page.waitForSelector('.docs-shell', { timeout: 15_000 });
        await setChapterBadge(
          page,
          '04 / 06',
          'Collaborative Docs · docs: { parent, body, drawer }',
          'Nested page tree · rich-text canvas · live Outline drawer',
        );
      },
      async (page) => {
        await page.waitForTimeout(2500);
        const treeBtns = page.locator('.docs-tree-btn');
        if ((await treeBtns.count()) >= 3) {
          await treeBtns.nth(1).click();
          await page.waitForTimeout(2400);
          await treeBtns.nth(2).click();
          await page.waitForTimeout(2200);
        }
      },
    );

    // Clip 6: Live 16:9 Board Deck + Present Mode (~8s)
    await recordScene(
      async (page) => {
        await page.goto(`${suiteOrigin}/slides`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.deck-slide', { timeout: 25_000 });
        await setChapterBadge(
          page,
          '05 / 06',
          'Live 16:9 Slide Deck · deck()',
          'Filmstrip · live DB KPI cards · keyboard stepping · Present mode',
        );
      },
      async (page) => {
        await page.waitForTimeout(2200);
        await page.keyboard.press('ArrowRight');
        await page.waitForTimeout(1900);
        const presentBtn = page.getByRole('button', { name: 'Present', exact: true });
        if ((await presentBtn.count()) > 0) {
          await presentBtn.click();
          await page.waitForTimeout(2000);
          await page.keyboard.press('ArrowRight');
          await page.waitForTimeout(1800);
          await page.keyboard.press('Escape');
          await page.waitForTimeout(500);
        }
      },
    );

    // Clip 7: Keyboard-First Inbox (~6s)
    await recordScene(
      async (page) => {
        await page.goto(`${suiteOrigin}/inbox`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.inbox-row-btn', { timeout: 25_000 });
        await page.locator('.inbox-row-btn').first().click();
        await page.waitForSelector('.inbox-shell', { timeout: 15_000 });
        await setChapterBadge(
          page,
          '06 / 06',
          'Keyboard-First Inbox · inbox: { unread, sla, priority }',
          'Unread dots · SLA chips · properties rail · Ask AI',
        );
      },
      async (page) => {
        await page.waitForTimeout(2200);
        const inboxRows = page.locator('.inbox-row-btn');
        if ((await inboxRows.count()) >= 3) {
          await inboxRows.nth(1).click();
          await page.waitForTimeout(1800);
          await inboxRows.nth(2).click();
          await page.waitForTimeout(1800);
        }
      },
    );

    // Clip 8: Closing Card (~4s)
    await recordScene(
      async (page) => {
        await page.setContent(OUTRO_HTML, { waitUntil: 'load' });
      },
      async (page) => {
        await page.waitForTimeout(4000);
      },
    );
  } finally {
    await browser.close();
  }

  // Trim loading frames from each clip and concatenate into one crisp 30fps H.264 MP4 (~58s).
  const ffArgs = ['-y'];
  const filterParts = [];
  clips.forEach((clip, idx) => {
    ffArgs.push('-ss', clip.trimStart.toFixed(2), '-i', clip.path);
    filterParts.push(`[${idx}:v]fps=30,format=yuv420p,setpts=PTS-STARTPTS[v${idx}]`);
  });
  const concatInputs = clips.map((_, idx) => `[v${idx}]`).join('');
  filterParts.push(`${concatInputs}concat=n=${clips.length}:v=1:a=0[vout]`);
  ffArgs.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[vout]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    '22',
    '-preset',
    'medium',
    '-movflags',
    '+faststart',
    '-an',
    outMp4,
  );
  execFileSync('ffmpeg', ffArgs, { stdio: 'inherit' });

  const probe = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration,size', '-of', 'default=noprint_wrappers=1', outMp4],
    { encoding: 'utf8' },
  );
  console.log(`Recorded Mistri showcase video -> ${outMp4}\n${probe.trim()}`);
} catch (error) {
  if (stderr) console.error(stderr);
  throw error;
} finally {
  wsServer.kill('SIGTERM');
  suiteServer.kill('SIGTERM');
  rmSync(workDir, { recursive: true, force: true });
}
