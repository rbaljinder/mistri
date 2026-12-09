/**
 * Automated Web Platform benchmark harness (docs/web-platform.md, Phase 5).
 *
 * Seeds and boots a public mistri App (default: `examples/apps/foundry`) with
 * `MISTRI_SERVER_TIMING=1` and measures:
 *   - Cold SSR MISS vs. Warm ISR HIT TTFB (p50 / p95 ms)
 *   - `Server-Timing` database round trips (proving 0 DB flights on ISR HIT)
 *   - Brotli transfer size for HTML, linked CSS, and linked JS assets
 *   - Optional Chromium Web Vitals (LCP & CLS) via `--browser`
 *   - Optional side-by-side comparison against any external target via `--compare <url>`
 *
 * Usage:
 *   node scripts/bench-web-platform.mjs
 *   node scripts/bench-web-platform.mjs --runs 10 --check
 *   node scripts/bench-web-platform.mjs --browser --report /tmp/bench.md
 *   node scripts/bench-web-platform.mjs --compare http://127.0.0.1:3000
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';

export const DEFAULT_WEB_PLATFORM_BUDGETS = Object.freeze({
  warmTtfbP95Ms: 50,
  warmDbFlights: 0,
  coldHtmlBrotliKb: 64,
  cssBrotliKb: 90,
  jsBrotliKb: 300,
  lcpMs: 2500,
  cls: 0.1,
});

/** Parse a `Server-Timing` header into total ms and summed `db-*` flight counts. */
export function parseServerTiming(header) {
  if (!header || typeof header !== 'string') return { totalMs: null, dbFlights: null, dbMs: null };
  let totalMs = null;
  let dbFlights = 0;
  let dbMs = 0;
  let sawDb = false;
  for (const entry of header.split(/,(?=\s*[a-z])/i)) {
    const trimmed = entry.trim();
    const totalMatch = /^total\b[^,]*;\s*dur=([\d.]+)/i.exec(trimmed);
    if (totalMatch) totalMs = Number(totalMatch[1]);
    if (/^db-[\w-]+\b/i.test(trimmed)) {
      sawDb = true;
      const dur = /;\s*dur=([\d.]+)/i.exec(trimmed);
      if (dur) dbMs += Number(dur[1]);
      const flights = /flights=(\d+)/i.exec(trimmed);
      if (flights) dbFlights += Number(flights[1]);
    }
  }
  return {
    totalMs,
    dbFlights: sawDb ? dbFlights : 0,
    dbMs: sawDb ? round1(dbMs) : 0,
  };
}

/** Nearest-rank percentile over a non-empty list of numbers. */
export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round1(sorted[idx]);
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

/** Extract same-origin `<script src>` and `<link rel="stylesheet" href>` asset paths from HTML. */
export function extractAssetPaths(html) {
  const scripts = new Set();
  const styles = new Set();
  for (const match of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    if (match[1].startsWith('/')) scripts.add(match[1]);
  }
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\brel=["'][^"']*stylesheet[^"']*["']/i.test(tag)) continue;
    const href = /\bhref=["']([^"']+)["']/i.exec(tag)?.[1];
    if (href?.startsWith('/')) styles.add(href);
  }
  return { scripts: [...scripts], styles: [...styles] };
}

/** Summarize cold MISS and warm HIT samples for a single route. */
export function summarizeRouteRuns({ route, cold, warmRuns, cssBrotliKb, jsBrotliKb, builtAssets = true, vitals = undefined }) {
  const warmTtfbs = warmRuns.map((r) => r.ttfbMs);
  const warmTotals = warmRuns.map((r) => r.serverTotalMs).filter((v) => typeof v === 'number');
  const warmDbFlights = warmRuns.reduce((max, r) => Math.max(max, r.dbFlights ?? 0), 0);
  const warmHits = warmRuns.filter((r) => r.cacheStatus === 'HIT').length;
  return {
    route,
    cold: {
      status: cold.status,
      cacheStatus: cold.cacheStatus,
      ttfbMs: round1(cold.ttfbMs),
      serverTotalMs: cold.serverTotalMs,
      dbFlights: cold.dbFlights,
      htmlRawKb: round1(cold.htmlRawBytes / 1024),
      htmlBrotliKb: round1(cold.htmlBrotliBytes / 1024),
    },
    warm: {
      runs: warmRuns.length,
      hits: warmHits,
      ttfbP50Ms: percentile(warmTtfbs, 50),
      ttfbP95Ms: percentile(warmTtfbs, 95),
      serverTotalP50Ms: warmTotals.length ? percentile(warmTotals, 50) : null,
      maxDbFlights: warmDbFlights,
    },
    assets: {
      built: builtAssets,
      cssBrotliKb: round1(cssBrotliKb),
      jsBrotliKb: round1(jsBrotliKb),
    },
    ...(vitals ? { vitals } : {}),
  };
}

/** Check summarized route metrics against budgets; returns an array of violation strings. */
export function checkBudgets(routes, budgets = DEFAULT_WEB_PLATFORM_BUDGETS) {
  const violations = [];
  for (const r of routes) {
    if (r.cold.status !== 200) violations.push(`${r.route}: cold status ${r.cold.status} (expected 200)`);
    if (r.warm.runs > 0 && r.warm.hits !== r.warm.runs) {
      violations.push(`${r.route}: warm ISR hits ${r.warm.hits}/${r.warm.runs} (expected X-Mistri-Cache: HIT on every warm request)`);
    }
    if (r.warm.maxDbFlights > budgets.warmDbFlights) {
      violations.push(`${r.route}: warm DB round trips ${r.warm.maxDbFlights} > budget ${budgets.warmDbFlights}`);
    }
    if (r.warm.ttfbP95Ms > budgets.warmTtfbP95Ms) {
      violations.push(`${r.route}: warm TTFB p95 ${r.warm.ttfbP95Ms} ms > budget ${budgets.warmTtfbP95Ms} ms`);
    }
    if (r.cold.htmlBrotliKb > budgets.coldHtmlBrotliKb) {
      violations.push(`${r.route}: cold HTML brotli ${r.cold.htmlBrotliKb} KB > budget ${budgets.coldHtmlBrotliKb} KB`);
    }
    if (r.assets.built !== false) {
      if (r.assets.cssBrotliKb > budgets.cssBrotliKb) {
        violations.push(`${r.route}: CSS brotli ${r.assets.cssBrotliKb} KB > budget ${budgets.cssBrotliKb} KB`);
      }
      if (r.assets.jsBrotliKb > budgets.jsBrotliKb) {
        violations.push(`${r.route}: JS brotli ${r.assets.jsBrotliKb} KB > budget ${budgets.jsBrotliKb} KB`);
      }
    }
    if (r.vitals?.lcpMs != null && r.vitals.lcpMs > budgets.lcpMs) {
      violations.push(`${r.route}: LCP ${r.vitals.lcpMs} ms > budget ${budgets.lcpMs} ms`);
    }
    if (r.vitals?.cls != null && r.vitals.cls > budgets.cls) {
      violations.push(`${r.route}: CLS ${r.vitals.cls} > budget ${budgets.cls}`);
    }
  }
  return violations;
}

/** Format a human-readable Markdown benchmark summary table. */
export function formatMarkdownTable(report) {
  const hasVitals = report.routes.some((r) => r.vitals);
  const lines = [
    `# Mistri Web Platform Benchmark (${report.app})`,
    '',
    `- **Measured:** ${report.measuredAt}`,
    `- **Node:** ${report.nodeVersion} · **Warm runs/route:** ${report.runs}`,
    '',
    hasVitals
      ? '| Route | Cold TTFB | Cold DB | Warm TTFB p50 / p95 | Warm DB | Cache | HTML br | CSS br | JS br | LCP | CLS |'
      : '| Route | Cold TTFB | Cold DB | Warm TTFB p50 / p95 | Warm DB | Cache | HTML br | CSS br | JS br |',
    hasVitals
      ? '| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |'
      : '| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |',
  ];
  for (const r of report.routes) {
    const base = `| \`${r.route}\` | ${r.cold.ttfbMs} ms | ${r.cold.dbFlights ?? '—'} | ${r.warm.ttfbP50Ms} / ${r.warm.ttfbP95Ms} ms | ${r.warm.maxDbFlights} | ${r.warm.hits}/${r.warm.runs} HIT | ${r.cold.htmlBrotliKb} KB | ${r.assets.cssBrotliKb} KB | ${r.assets.jsBrotliKb} KB |`;
    lines.push(hasVitals ? `${base} ${r.vitals?.lcpMs ?? '—'} ms | ${r.vitals?.cls ?? '—'} |` : base);
  }
  if (report.compare) {
    lines.push('', `## Comparison Target (${report.compare.origin})`, '');
    lines.push('| Route | Cold TTFB | Warm TTFB p50 / p95 | HTML br | CSS br | JS br |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const r of report.compare.routes) {
      lines.push(
        `| \`${r.route}\` | ${r.cold.ttfbMs} ms | ${r.warm.ttfbP50Ms} / ${r.warm.ttfbP95Ms} ms | ${r.cold.htmlBrotliKb} KB | ${r.assets.cssBrotliKb} KB | ${r.assets.jsBrotliKb} KB |`,
      );
    }
  }
  if (report.violations.length) {
    lines.push('', '## Budget Violations', '');
    for (const v of report.violations) lines.push(`- ${v}`);
  }
  return `${lines.join('\n')}\n`;
}

async function fetchTimed(origin, route, timingToken) {
  const start = performance.now();
  const res = await fetch(`${origin}${route}`, {
    headers: {
      'accept-encoding': 'identity',
      accept: 'text/html,*/*',
      ...(timingToken ? { 'x-mistri-timing': timingToken } : {}),
    },
    redirect: 'manual',
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const ttfbMs = performance.now() - start;
  const brotli = brotliCompressSync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
  const timing = parseServerTiming(res.headers.get('server-timing'));
  return {
    status: res.status,
    cacheStatus: res.headers.get('x-mistri-cache'),
    ttfbMs,
    serverTotalMs: timing.totalMs,
    dbFlights: timing.dbFlights,
    htmlRawBytes: buf.byteLength,
    htmlBrotliBytes: brotli.byteLength,
    html: buf.toString('utf8'),
  };
}

async function measureAssetsBrotliKb(origin, paths, memo) {
  let totalBytes = 0;
  for (const path of paths) {
    if (!memo.has(path)) {
      const res = await fetch(`${origin}${path}`, { headers: { 'accept-encoding': 'identity' } });
      if (res.ok) {
        const raw = Buffer.from(await res.arrayBuffer());
        const compressed = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
        memo.set(path, compressed.byteLength);
      } else {
        memo.set(path, 0);
      }
    }
    totalBytes += memo.get(path);
  }
  return totalBytes / 1024;
}

async function measureBrowserVitals(origin, route) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.addInitScript(() => {
      globalThis.__mistriVitals = { lcp: 0, cls: 0 };
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) globalThis.__mistriVitals.lcp = entry.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) globalThis.__mistriVitals.cls += entry.value;
        }
      }).observe({ type: 'layout-shift', buffered: true });
    });
    await page.goto(`${origin}${route}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(150);
    const vitals = await page.evaluate(() => globalThis.__mistriVitals);
    return { lcpMs: round1(vitals.lcp), cls: Math.round(vitals.cls * 1000) / 1000 };
  } finally {
    await browser.close();
  }
}

async function waitForServerOrigin(child, port, timeoutMs = 45_000) {
  return new Promise((resolveOrigin, reject) => {
    let stderr = '';
    const origin = `http://127.0.0.1:${port}`;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`Timed out waiting for mistri benchmark server to start.\n${stderr}`));
    }, timeoutMs);
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      const match = /http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(text);
      if (match) finish(resolveOrigin, `http://127.0.0.1:${match[1]}`);
    };
    const poller = setInterval(async () => {
      try {
        const res = await fetch(`${origin}/readyz`);
        if (res.ok) finish(resolveOrigin, origin);
      } catch {
        /* still starting */
      }
    }, 250);
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      finish(reject, new Error(`Benchmark server exited early with code ${code}.\n${stderr}`));
    });
  });
}

async function measureOrigin(origin, routes, runs, browser, timingToken) {
  const assetMemo = new Map();
  const summaries = [];
  for (const route of routes) {
    const cold = await fetchTimed(origin, route, timingToken);
    const { scripts, styles } = extractAssetPaths(cold.html);
    const builtAssets = [...scripts, ...styles].length > 0 && [...scripts, ...styles].every((p) => p.startsWith('/assets/'));
    const [cssBrotliKb, jsBrotliKb] = await Promise.all([
      measureAssetsBrotliKb(origin, styles, assetMemo),
      measureAssetsBrotliKb(origin, scripts, assetMemo),
    ]);
    const warmRuns = [];
    for (let i = 0; i < runs; i++) {
      warmRuns.push(await fetchTimed(origin, route, timingToken));
    }
    const vitals = browser ? await measureBrowserVitals(origin, route) : undefined;
    summaries.push(summarizeRouteRuns({ route, cold, warmRuns, cssBrotliKb, jsBrotliKb, builtAssets, vitals }));
  }
  return summaries;
}

function parseCliArgs(argv) {
  const opts = {
    app: 'examples/apps/foundry',
    seed: 'examples/databases/foundry/seed.mjs',
    routes: ['/', '/browse', '/category/lighting'],
    runs: 5,
    browser: false,
    compare: undefined,
    json: false,
    report: undefined,
    check: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--app') opts.app = argv[++i];
    else if (arg === '--seed') opts.seed = argv[++i];
    else if (arg === '--routes')
      opts.routes = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    else if (arg === '--runs') opts.runs = Math.max(1, Number(argv[++i] ?? 5));
    else if (arg === '--browser') opts.browser = true;
    else if (arg === '--compare') opts.compare = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--report') opts.report = argv[++i];
    else if (arg === '--check') opts.check = true;
  }
  return opts;
}

async function pickFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const root = resolve('.');
  const work = mkdtempSync(join(tmpdir(), 'mistri-web-bench-'));
  const dbPath = join(work, 'bench.db');
  let child;
  try {
    const seed = spawnSync(process.execPath, [join(root, opts.seed), dbPath], { encoding: 'utf8' });
    if (seed.status !== 0) {
      throw new Error(`Seed script failed (${seed.status}):\n${seed.stdout}\n${seed.stderr}`);
    }
    const configPath = `${dbPath}.json`;
    const port = await pickFreePort();
    child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        join(root, 'packages/mistri/src/server/index.ts'),
        '--app',
        join(root, opts.app),
        '--config',
        configPath,
        '--port',
        String(port),
        '--workers',
        '1',
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          XDG_CONFIG_HOME: join(work, 'xdg'),
          BETTER_AUTH_SECRET: 'b'.repeat(40),
          MISTRI_SERVER_TIMING: '1',
          MISTRI_SERVER_TIMING_TOKEN: 'bench-timing-token',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const origin = await waitForServerOrigin(child, port);
    const routes = await measureOrigin(origin, opts.routes, opts.runs, opts.browser, 'bench-timing-token');
    const compare = opts.compare
      ? {
          origin: opts.compare.replace(/\/+$/, ''),
          routes: await measureOrigin(opts.compare.replace(/\/+$/, ''), opts.routes, opts.runs, opts.browser),
        }
      : undefined;
    const violations = checkBudgets(routes);
    const report = {
      app: opts.app,
      measuredAt: new Date().toISOString(),
      nodeVersion: process.version,
      runs: opts.runs,
      routes,
      ...(compare ? { compare } : {}),
      violations,
    };
    const markdown = formatMarkdownTable(report);
    if (opts.report) writeFileSync(resolve(opts.report), markdown);
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : markdown);
    if (opts.check && violations.length) {
      process.exitCode = 1;
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 250));
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  });
}
