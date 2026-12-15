/**
 * Automated Web Platform benchmark harness (docs/web-platform.md, Phase 5).
 *
 * Seeds and boots a public mistri App (default: `examples/apps/foundry`) with
 * `MISTRI_SERVER_TIMING=1` and measures:
 *   - First body byte and body completion on cold SSR and warm ISR (p50 / p95 ms)
 *   - `Server-Timing` database round trips (proving 0 DB flights on ISR HIT)
 *   - Brotli transfer size for HTML, linked CSS, and linked JS assets
 *   - Optional Chromium Web Vitals (LCP & CLS) via `--browser`
 *   - Optional side-by-side comparison against any external target via `--compare <url>`
 *
 * Usage:
 *   node scripts/bench-web-platform.mjs
 *   node scripts/bench-web-platform.mjs --production --runs 10 --check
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
  if (typeof header !== 'string') return { totalMs: null, dbFlights: null, dbMs: null };
  let totalMs = null;
  let dbFlights = 0;
  let dbMs = 0;
  let validDb = true;
  for (const entry of header.split(/,(?=\s*[a-z])/i)) {
    const metric = entry.trim();
    const duration = /;\s*dur=(\d+(?:\.\d+)?)\s*(?:;|$)/i.exec(metric);
    const ms = duration ? Number(duration[1]) : NaN;
    if (/^total\s*;/i.test(metric) && Number.isFinite(ms)) totalMs = ms;
    if (!/^db-/i.test(metric)) continue;
    const flights = /(?:^|["\s])flights=(\d+)(?=["\s;]|$)/i.exec(metric);
    const count = flights ? Number(flights[1]) : NaN;
    if (!Number.isSafeInteger(count) || !Number.isFinite(ms)) validDb = false;
    else {
      dbFlights += count;
      dbMs += ms;
    }
  }
  // Mistri emits total on every instrumented response and omits db-* when there was no database work.
  const known = totalMs !== null && validDb;
  return { totalMs, dbFlights: known ? dbFlights : null, dbMs: known ? round1(dbMs) : null };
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
  const warmCompletions = warmRuns.map((r) => r.completeMs);
  const warmTotals = warmRuns.map((r) => r.serverTotalMs);
  const warmHits = warmRuns.filter((r) => r.cacheStatus === 'HIT').length;
  const statuses = {};
  for (const { status } of warmRuns) statuses[status] = (statuses[status] ?? 0) + 1;
  const dbFlights = warmRuns.map((r) => r.dbFlights);
  const completeMetric = (values, p) => (values.length && values.every(Number.isFinite) ? percentile(values, p) : null);
  return {
    route,
    cold: {
      status: cold.status,
      cacheStatus: cold.cacheStatus,
      ttfbMs: cold.ttfbMs == null ? null : round1(cold.ttfbMs),
      completeMs: round1(cold.completeMs),
      serverTotalMs: cold.serverTotalMs,
      dbFlights: cold.dbFlights,
      htmlRawKb: round1(cold.htmlRawBytes / 1024),
      htmlBrotliKb: round1(cold.htmlBrotliBytes / 1024),
    },
    warm: {
      runs: warmRuns.length,
      hits: warmHits,
      statuses,
      ttfbP50Ms: completeMetric(warmTtfbs, 50),
      ttfbP95Ms: completeMetric(warmTtfbs, 95),
      completeP50Ms: completeMetric(warmCompletions, 50),
      completeP95Ms: completeMetric(warmCompletions, 95),
      serverTotalP50Ms: completeMetric(warmTotals, 50),
      maxDbFlights: dbFlights.length && dbFlights.every(Number.isFinite) ? Math.max(...dbFlights) : null,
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
    if (r.cold.dbFlights == null) violations.push(`${r.route}: missing or invalid cold Server-Timing`);
    if (r.cold.ttfbMs == null) violations.push(`${r.route}: empty cold response body`);
    if (!r.warm.runs) violations.push(`${r.route}: no warm samples`);
    for (const [status, count] of Object.entries(r.warm.statuses)) {
      if (status !== '200') violations.push(`${r.route}: warm status ${status} on ${count} request(s) (expected 200)`);
    }
    if (r.warm.hits !== r.warm.runs) {
      violations.push(`${r.route}: warm ISR hits ${r.warm.hits}/${r.warm.runs} (expected X-Mistri-Cache: HIT on every warm request)`);
    }
    if (r.warm.maxDbFlights == null) {
      violations.push(`${r.route}: missing or invalid warm Server-Timing`);
    } else if (r.warm.maxDbFlights > budgets.warmDbFlights) {
      violations.push(`${r.route}: warm DB round trips ${r.warm.maxDbFlights} > budget ${budgets.warmDbFlights}`);
    }
    if (r.warm.ttfbP95Ms == null) {
      violations.push(`${r.route}: missing warm response body`);
    } else if (r.warm.ttfbP95Ms > budgets.warmTtfbP95Ms) {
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
  const lines = [
    `# Mistri Web Platform Benchmark (${report.app})`,
    '',
    `Measured ${report.measuredAt} with Node ${report.nodeVersion} and ${report.runs} warm runs per route (${report.mode ?? 'source'}).`,
    '',
    'TTFB measures the first nonempty body chunk. Completion includes the entire body. Warm times show p50 / p95 in ms. A dash means unavailable.',
  ];
  const pair = (a, b) => (a == null || b == null ? '—' : `${a} / ${b}`);
  const table = (routes) => {
    const vitals = routes.some((r) => r.vitals);
    const headers = [
      'Route',
      'Cold HTTP',
      'Cold TTFB',
      'Cold complete',
      'Cold DB',
      'Warm HTTP 200',
      'Warm TTFB',
      'Warm complete',
      'Warm DB',
      'Cache',
      'HTML br',
      'CSS br',
      'JS br',
    ];
    if (vitals) headers.push('LCP (ms)', 'CLS');
    lines.push('', `| ${headers.join(' | ')} |`, `| --- |${' ---: |'.repeat(headers.length - 1)}`);
    for (const { route, cold, warm, assets, vitals: values } of routes) {
      const cells = [
        `\`${route}\``,
        cold.status,
        cold.ttfbMs ?? '—',
        cold.completeMs,
        cold.dbFlights ?? '—',
        `${warm.statuses[200] ?? 0}/${warm.runs}`,
        pair(warm.ttfbP50Ms, warm.ttfbP95Ms),
        pair(warm.completeP50Ms, warm.completeP95Ms),
        warm.maxDbFlights ?? '—',
        `${warm.hits}/${warm.runs} HIT`,
        `${cold.htmlBrotliKb} KB`,
        `${assets.cssBrotliKb} KB`,
        `${assets.jsBrotliKb} KB`,
      ];
      if (vitals) cells.push(values?.lcpMs ?? '—', values?.cls ?? '—');
      lines.push(`| ${cells.join(' | ')} |`);
    }
  };
  table(report.routes);
  const skipped = report.routes.filter((r) => !r.assets.built);
  if (skipped.length)
    lines.push('', `CSS and JS budgets skipped for routes without built assets (${skipped.map((r) => r.route).join(', ')}).`);
  if (report.compare) {
    lines.push('', `## Comparison Target (${report.compare.origin})`);
    table(report.compare.routes);
  }
  if (report.violations.length) {
    lines.push('', '## Budget Violations', '');
    for (const v of report.violations) lines.push(`- ${v}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function fetchTimed(origin, route, timingToken, captureHtml = true) {
  const start = performance.now();
  const res = await fetch(`${origin}${route}`, {
    headers: {
      'accept-encoding': 'identity',
      accept: 'text/html,*/*',
      ...(timingToken ? { 'x-mistri-timing': timingToken } : {}),
    },
    redirect: 'manual',
  });
  let ttfbMs = null;
  const chunks = captureHtml ? [] : null;
  if (res.body) {
    for await (const chunk of res.body) {
      if (!chunk.byteLength) continue;
      ttfbMs ??= performance.now() - start;
      chunks?.push(chunk);
    }
  }
  const completeMs = performance.now() - start;
  const timing = parseServerTiming(res.headers.get('server-timing'));
  const sample = {
    status: res.status,
    cacheStatus: res.headers.get('x-mistri-cache'),
    ttfbMs,
    completeMs,
    serverTotalMs: timing.totalMs,
    dbFlights: timing.dbFlights,
  };
  if (!chunks) return sample;
  const buf = Buffer.concat(chunks);
  const brotli = brotliCompressSync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
  return {
    ...sample,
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
        throw new Error(`Asset ${path} returned HTTP ${res.status}`);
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
      warmRuns.push(await fetchTimed(origin, route, timingToken, false));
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
    production: false,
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
    else if (arg === '--runs') opts.runs = Number(argv[++i]);
    else if (arg === '--production') opts.production = true;
    else if (arg === '--browser') opts.browser = true;
    else if (arg === '--compare') opts.compare = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--report') opts.report = argv[++i];
    else if (arg === '--check') opts.check = true;
  }
  if (!Number.isSafeInteger(opts.runs) || opts.runs < 1) throw new Error('--runs requires a positive integer');
  if (!opts.routes.length) throw new Error('--routes requires at least one route');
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
        ...(opts.production
          ? ['--conditions=mistri-built', join(root, 'packages/mistri/dist/server/index.js')]
          : ['--import', 'tsx', join(root, 'packages/mistri/src/server/index.ts')]),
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
    if (opts.production) {
      for (const r of routes) if (!r.assets.built) violations.push(`${r.route}: expected built assets in production mode`);
    }
    const report = {
      app: opts.app,
      mode: opts.production ? 'production' : 'source',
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
