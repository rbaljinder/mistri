/**
 * Automated Web Platform benchmark harness tests (scripts/bench-web-platform.mjs).
 * Verifies Server-Timing parsing, percentile math, budget enforcement, Markdown
 * reporting, and live Foundry Market cold-MISS vs. warm-ISR-HIT execution.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  checkBudgets,
  extractAssetPaths,
  formatMarkdownTable,
  parseServerTiming,
  percentile,
  summarizeRouteRuns,
} from '../scripts/bench-web-platform.mjs';

describe('bench-web-platform helpers', () => {
  test('parseServerTiming sums db-* flights and reads total duration', () => {
    const parsed = parseServerTiming(
      'total;dur=14.2, cpu;dur=6.1, db-app;dur=3.4;desc="flights=2 max=1 queries=2 pipelined=0", db-auth;dur=1.1;desc="flights=1 max=1 queries=1 pipelined=0"',
    );
    assert.equal(parsed.totalMs, 14.2);
    assert.equal(parsed.dbFlights, 3);
    assert.equal(parsed.dbMs, 4.5);

    const hit = parseServerTiming('total;dur=0.8, cpu;dur=0.4');
    assert.equal(hit.totalMs, 0.8);
    assert.equal(hit.dbFlights, 0);
    assert.equal(hit.dbMs, 0);
  });

  test('percentile and extractAssetPaths handle edge cases cleanly', () => {
    assert.equal(percentile([10, 2, 8, 4, 6], 50), 6);
    assert.equal(percentile([10, 2, 8, 4, 6], 95), 10);
    assert.equal(percentile([], 50), 0);

    const assets = extractAssetPaths(
      '<link rel="stylesheet" href="/assets/site.css"><link rel="preload" href="/assets/font.woff2"><script type="module" src="/assets/app.js"></script><script src="https://cdn.example/x.js"></script>',
    );
    assert.deepEqual(assets.styles, ['/assets/site.css']);
    assert.deepEqual(assets.scripts, ['/assets/app.js']);
  });

  test('summarizeRouteRuns, checkBudgets, and formatMarkdownTable report passing and violating runs', () => {
    const good = summarizeRouteRuns({
      route: '/',
      cold: {
        status: 200,
        cacheStatus: 'MISS',
        ttfbMs: 18.4,
        serverTotalMs: 12.1,
        dbFlights: 3,
        htmlRawBytes: 12_288,
        htmlBrotliBytes: 4_096,
      },
      warmRuns: [
        { cacheStatus: 'HIT', ttfbMs: 1.2, serverTotalMs: 0.5, dbFlights: 0 },
        { cacheStatus: 'HIT', ttfbMs: 1.8, serverTotalMs: 0.7, dbFlights: 0 },
      ],
      cssBrotliKb: 42.5,
      jsBrotliKb: 180.2,
    });
    assert.deepEqual(checkBudgets([good]), []);

    const md = formatMarkdownTable({
      app: 'examples/apps/foundry',
      measuredAt: '2026-12-04T00:00:00.000Z',
      nodeVersion: 'v24.0.0',
      runs: 2,
      routes: [good],
      violations: [],
    });
    assert.match(md, /\| `\/` \| 18\.4 ms \| 3 \| 1\.2 \/ 1\.8 ms \| 0 \| 2\/2 HIT \|/);

    const bad = {
      ...good,
      warm: { ...good.warm, maxDbFlights: 2, ttfbP95Ms: 85, hits: 1 },
    };
    const violations = checkBudgets([bad]);
    assert.equal(violations.length, 3);
    assert.ok(violations.some((v) => /warm ISR hits/.test(v)));
    assert.ok(violations.some((v) => /warm DB round trips/.test(v)));
    assert.ok(violations.some((v) => /warm TTFB p95/.test(v)));
  });

  test('live smoke run measures Foundry Market cold MISS vs. warm ISR HIT with 0 warm DB flights', async () => {
    const ran = await new Promise<{ code: number; out: string; err: string }>((done) => {
      execFile(
        process.execPath,
        [resolve('scripts/bench-web-platform.mjs'), '--routes', '/,/browse', '--runs', '3', '--json', '--check'],
        { cwd: resolve('.'), timeout: 60_000 },
        (error, out, err) => done({ code: typeof error?.code === 'number' ? error.code : 0, out, err }),
      );
    });
    assert.equal(ran.code, 0, ran.out + ran.err);
    const report = JSON.parse(ran.out) as {
      routes: Array<{
        route: string;
        cold: { status: number; dbFlights: number };
        warm: { hits: number; runs: number; maxDbFlights: number };
      }>;
      violations: string[];
    };
    assert.deepEqual(report.violations, []);
    assert.equal(report.routes.length, 2);
    assert.ok(
      report.routes.some((r) => r.cold.dbFlights >= 1),
      `expected cold MISS routes to record SQLite DB flights: ${JSON.stringify(report.routes)}`,
    );
    for (const r of report.routes) {
      assert.equal(r.cold.status, 200);
      assert.equal(r.warm.hits, 3, `${r.route} should return X-Mistri-Cache: HIT on warm requests`);
      assert.equal(r.warm.maxDbFlights, 0, `${r.route} warm ISR HIT must make 0 DB round trips`);
    }
  });
});
