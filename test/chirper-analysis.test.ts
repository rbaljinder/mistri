import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

function point(ms: number, metric: string, value: number, operation = 'feed_latest', phase = 'load') {
  return { type: 'Point', metric, data: { time: new Date(ms).toISOString(), value, tags: { phase, operation } } };
}

function request(ms: number, duration: number, operation?: string, failed = false) {
  const timing = point(ms, 'http_req_duration', duration, operation);
  return [
    point(ms, 'http_req_failed', Number(failed), operation),
    { ...timing, data: { ...timing.data, tags: { ...timing.data.tags, status: failed ? '503' : '200' } } },
  ];
}

function analyze(points: unknown[], gzip = false, events?: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'chirper-'));
  try {
    const path = join(dir, gzip ? 'samples.json.gz' : 'samples.json');
    const body = points.map((p) => JSON.stringify(p)).join('\n');
    writeFileSync(path, gzip ? gzipSync(body) : body);
    const env = { ...process.env };
    delete env.CHIRPER_EVENTS;
    if (events) {
      env.CHIRPER_EVENTS = join(dir, 'events.jsonl');
      writeFileSync(env.CHIRPER_EVENTS, events.map((event) => JSON.stringify(event)).join('\n'));
    }
    return JSON.parse(execFileSync(process.execPath, ['benchmarks/chirper/analyze.mjs', path], { encoding: 'utf8', stdio: 'pipe', env }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Chirper separates full-run latency from peak throughput, including the last partial window', () => {
  const result = analyze(
    [
      point(0, 'http_req_duration', 9999, 'setup_feed', 'setup'),
      ...request(21000, 100, 'chirp_detail'),
      ...request(1000, 1),
      ...request(2000, 2),
      ...request(11000, 3),
    ],
    true,
  );
  assert.equal(result.bestWindowStartSec, 0);
  assert.equal(result.bestRps, 0.2);
  assert.equal(result.byWindow[0].p99Ms, 1.99);
  assert.equal(result.byWindow[2].full, false);
  assert.equal(result.samples, 4);
  assert.equal(result.p50Ms, 2.5);
  assert.equal(result.p95Ms, 85.45);
  assert.equal(result.p99Ms, 97.09);
  assert.equal(result.byOperation.chirp_detail.maxMs, 100);
  assert.equal(result.byOperation.feed_latest.samples, 3);
});

test('Chirper reports separate k6 timing distributions without counting setup or summing overlapping phases', () => {
  const result = analyze(
    [
      point(400, 'http_req_waiting', 90),
      point(410, 'iteration_duration', 125),
      point(0, 'iteration_duration', 500, 'setup_feed', 'setup'),
      point(201, 'iteration_duration', 25),
      point(400, 'http_req_receiving', 8),
      point(400, 'http_req_connecting', 12),
      point(400, 'http_req_blocked', 15),
      point(400, 'http_req_sending', 2),
      point(400, 'http_req_tls_handshaking', 1),
      point(0, 'http_req_waiting', 500, 'setup_feed', 'setup'),
      ...request(400, 100),
      ...request(200, 20),
      point(200, 'http_req_waiting', 10),
    ],
    true,
  );
  assert.deepEqual(result.byHttpPhase.waiting, { samples: 2, p50Ms: 50, p95Ms: 86, p99Ms: 89.2, maxMs: 90 });
  assert.equal(result.byHttpPhase.blocked.maxMs, 15);
  assert.equal(result.byHttpPhase.connecting.maxMs, 12);
  assert.equal(result.byHttpPhase.tls_handshaking.maxMs, 1);
  assert.equal(result.byHttpPhase.sending.maxMs, 2);
  assert.equal(result.byHttpPhase.receiving.maxMs, 8);
  assert.equal(result.maxMs, 100);
  assert.equal(result.iteration.samples, 2);
  assert.equal(result.iteration.maxMs, 125);
  assert.equal(result.iteration.p50Ms, 75);
  assert.equal(analyze(request(200, 20)).iteration.p99Ms, null);
  assert.equal(result.samples, 2);
  assert.deepEqual(analyze(request(200, 20)).byHttpPhase, {});
  assert.throws(() => analyze([...request(200, 20), point(200, 'http_req_waiting', -1)]), /Invalid k6 http_req_waiting/);
});

test('Chirper distinguishes bursts of sends from simultaneous completions', () => {
  const together = analyze([...request(600, 100), ...request(600, 200), ...request(600, 300)]);
  assert.equal(together.peakStartsPer100Ms, 1);
  const burst = analyze([
    ...request(900, 751),
    ...request(200, 110),
    ...request(400, 210),
    ...request(300, 201),
    point(130, 'http_req_duration', 10, 'setup', 'setup'),
  ]);
  // Starts at 90, 99, 149 and 190 ms, independent of sample order.
  assert.equal(burst.peakStartsPer100Ms, 3);
});

test('Chirper excludes drops, failed HTTP requests and failed checks from clean peak eligibility', () => {
  const dirty = [
    ...request(0, 4),
    ...request(1000, 5),
    point(5000, 'dropped_iterations', 2, '', ''),
    ...request(10000, 6),
    ...request(11000, 7, 'chirp_detail', true),
    ...request(20000, 8),
    point(21000, 'checks', 0),
    ...request(30000, 9),
  ];
  const result = analyze(dirty);
  assert.equal(result.totalDropped, 2);
  assert.equal(result.totalFail, 1);
  assert.equal(result.totalCheckFail, 1);
  assert.equal(result.bestRps, null);
  assert.equal(result.bestWindowStartSec, null);
  assert.equal(result.samples, 6);
  assert.equal(result.byStatus['503'].samples, 1);
  assert.equal(result.byStatus['503'].p99Ms, 7);
  assert.equal(result.byStatus['200'].samples, 5);
  assert.equal(analyze([...dirty, ...request(40000, 10)]).bestWindowStartSec, 30);
});

test('long API runs rotate the cursor within scheduled iterations and count failed refreshes', () => {
  // Run the real k6 workload in a separate module context with a controllable clock and transport.
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { registerHooks } from 'node:module';
    globalThis.__ENV = { TARGET: 'mistri-api', BASE_URL: 'http://127.0.0.1' };
    const calls = [], failures = [];
    let now = 0, next = 'first';
    Date.now = () => now;
    globalThis.k6 = {
      vu: { idInTest: 5 },
      get(url, {tags}) {
        calls.push([url, tags.phase, tags.operation]);
        const item = {id: 1, text: 'Chirp', 'author_id.username': 'Author'};
        return {status: 200, json: () => ({items: Array(50).fill(item), next})};
      },
      check(value, tests) {
        return Object.entries(tests).every(([k, fn]) => {
          if (fn(value)) return true;
          failures.push(k);
          return false;
        });
      },
    };
    registerHooks({resolve(name, ctx, resolve) {
      if (name === 'k6/metrics') return { shortCircuit: true, url: 'data:text/javascript,export class Trend {}' };
      if (['k6', 'k6/http', 'k6/execution'].includes(name)) {
        const code = 'export default globalThis.k6; export const check = globalThis.k6.check; export function sleep() {}';
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code) };
      }
      return resolve(name, ctx);
    }});
    const bench = await import('./benchmarks/chirper/bench.js');
    const fixture = bench.setup();
    calls.length = 0;
    for (const [time, cursor] of [[604999, 'first'], [605000, null], [606000, 'new+/'], [910000, 'unused'], [1211000, 'third']]) {
      now = time;
      next = cursor;
      bench.older(fixture);
    }
    Object.assign(__ENV, { CHIRPER_START_MS: '1300000', CHIRPER_RAMP_SECONDS: '60', CHIRPER_WEIGHT: '5' });
    k6.scenario = { startTime: 1300000 };
    const mixed = await import('./benchmarks/chirper/mixed-load.js?test');
    const windows = [1309999, 1310000, 1359999, 1360000].map(t => {
      now = t;
      const {window, startup} = mixed.requestTags({phase: 'load'});
      return [window, startup];
    });
    const arrival = mixed.arrival(20, 50, 500, '120s');
    console.log(JSON.stringify({calls, failures, first: fixture.page1, arrival, windows}));
  `,
    ],
    { encoding: 'utf8' },
  );
  const { calls, failures, first, arrival, windows } = JSON.parse(result);
  assert.deepEqual(windows, [
    ['ramp', 'first10s'],
    ['ramp', null],
    ['ramp', null],
    ['steady', null],
  ]);
  assert.deepEqual(arrival, {
    timeUnit: '3000s',
    startRate: 5000,
    stages: [
      { duration: '60s', target: 50000 },
      { duration: '120s', target: 50000 },
    ],
  });
  assert.deepEqual(calls, [
    [first + '&cursor=first', 'load', null],
    [first, 'load', 'cursor_refresh'],
    [first, 'load', 'cursor_refresh'],
    [first + '&cursor=new%2B%2F', 'load', null],
    [first, 'load', 'cursor_refresh'],
  ]);
  assert.deepEqual(failures, ['valid fresh cursor']);
});

test('Chirper rejects files without load-phase HTTP timings', () => {
  assert.throws(() => analyze([point(0, 'http_req_duration', 50, 'setup_feed', 'setup')]), /No load-phase HTTP durations/);
});

test('a short SSR run has latency even without a qualifying peak window', () => {
  const result = analyze([...request(500, 4, 'ssr_feed'), ...request(600, 20, 'ssr_detail')]);
  assert.equal(result.bestRps, null);
  assert.equal(result.p50Ms, 12);
  assert.equal(result.byOperation.ssr_feed.samples, 1);
  assert.equal(result.byOperation.ssr_detail.p99Ms, 20);
});

test('Chirper refuses missing outcomes and invalid durations', () => {
  assert.throws(() => analyze([point(0, 'http_req_duration', 1)]), /Mismatched k6/);
  assert.throws(() => analyze(request(0, -1)), /Invalid k6 http_req_duration/);
});

test('a failed k6 command cannot publish a previous run as a fresh result', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chirper-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'results', 'fixture-steady');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'analysis.json'), '{}');
  writeFileSync(join(out, 'contention.json'), '{}');
  writeFileSync(join(out, 'samples.json.gz'), gzipSync('old'));
  copyFileSync('benchmarks/chirper/run-one.sh', join(dir, 'run-one.sh'));
  writeFileSync(join(dir, 'monitor.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // Exercise the runner even on CI hosts where CPU 1 is unavailable.
  writeFileSync(join(dir, 'taskset'), '#!/bin/sh\nshift 2\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(dir, 'k6'), '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  const result = spawnSync('bash', ['run-one.sh', 'fixture', 'mistri-api', 'http://localhost', '1', 'steady', '50', '50', '45s'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, K6_BIN: join(dir, 'k6') },
  });
  assert.equal(result.status, 17, result.stderr);
  assert.equal(existsSync(join(out, 'analysis.json')), false);
  assert.equal(existsSync(join(out, 'contention.json')), false);
  assert.equal(existsSync(join(out, 'samples.json.gz')), true);
});

test('server timing cohorts report available samples without treating absent pool data as zero', () => {
  const measured = (name: string, value: number, cohort: string) => {
    const p = point(12000, 'chirper_' + name, value);
    return { ...p, data: { ...p.data, tags: { ...p.data.tags, cohort } } };
  };
  const result = analyze([
    ...request(1000, 18),
    ...request(1700, 660),
    measured('total', 15, 'through100'),
    measured('total', 650, 'over500'),
    measured('outside', 83, 'over500'),
    measured('receiving', 14, 'over500'),
    measured('pool_app_read', 275, 'over500'),
    measured('pool_app_read_admission', 100, 'over500'),
    measured('db_app', 320, 'over500'),
  ]);
  assert.equal(result.bestRps, null);
  assert.equal(result.serverTimingByHttpDuration.over500.pool_app_read.p50Ms, 275);
  assert.equal(result.serverTimingByHttpDuration.over500.outside.p50Ms, 83);
  assert.equal(result.serverTimingByHttpDuration.over500.receiving.p50Ms, 14);
  assert.equal(result.serverTimingByHttpDuration.over500.pool_app_read_admission.p50Ms, 100);
  assert.equal(result.serverTimingByHttpDuration.over500.db_app.samples, 1);
  assert.equal(result.serverTimingByHttpDuration.through100.pool_app_read, undefined);
});

test('Chirper tags pool, query and host measurements with the latency of their own HTTP response', () => {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { registerHooks } from 'node:module';
    globalThis.__ENV = {CHIRPER_TIMING:'1'};
    globalThis.samples = [];
    registerHooks({resolve(name, ctx, next) {
      if (!['k6','k6/metrics'].includes(name)) return next(name,ctx);
      const code = 'export class Trend { constructor(name) {this.name=name} add(ms,tags) {samples.push([this.name,ms,tags.cohort])} } export function check(res,tests){samples.push(Object.values(tests)[0]())}';
      return {shortCircuit:true, url:'data:text/javascript,'+encodeURIComponent(code)};
    }});
    const {recordTiming} = await import('./benchmarks/chirper/server-timing.js');
    const res = {status:200,timings:{duration:612,receiving:2}, headers:{'Server-Timing':'total;dur=600, pool-app-read;dur=0;desc="n=1", pool-app-read-admission;dur=0;desc="n=1", db-app;dur=490.5;desc="flights=1", other;dur=12'}};
    recordTiming(res,'setup');
    recordTiming(res);
    recordTiming({...res,headers:{}});
    console.log(JSON.stringify(samples));
  `,
    ],
    { encoding: 'utf8' },
  );
  assert.deepEqual(JSON.parse(output), [
    ['chirper_total', 600, 'over500'],
    ['chirper_outside', 12, 'over500'],
    ['chirper_receiving', 2, 'over500'],
    ['chirper_pool_app_read', 0, 'over500'],
    ['chirper_pool_app_read_admission', 0, 'over500'],
    ['chirper_db_app', 490.5, 'over500'],
    true,
    false,
  ]);
});

test('Chirper counts requests overlapping delayed timers and GC once per kind, including failed requests', () => {
  const points = [...request(900, 600, 'slow', true), ...request(500, 100), ...request(1050, 500), ...request(400, 0)];
  const events = [
    ['gc', 500, 550],
    ['lateTimer', 350, 460],
    ['lateTimer', 360, 370],
    ['gc', 340, 350],
  ];
  const result = analyze(points, true, events);
  assert.deepEqual(result.processOverlapByHttpDuration, {
    through100: { requests: 2, lateTimer: 1, gc: 0 },
    over100to500: { requests: 1, lateTimer: 0, gc: 0 },
    over500: { requests: 1, lateTimer: 1, gc: 1 },
  });
  assert.throws(() => analyze(points, false, [['gc', 700, 650]]), /Invalid Chirper process event/);
});

test('low-rate Chirper trials can limit preallocation without capping arrival rates', async () => {
  const path = '../benchmarks/chirper/arrival-rate.js';
  const { allocation } = await import(path);
  assert.deepEqual(allocation(70, '200'), { preAllocatedVUs: 140, maxVUs: 700 });
  assert.deepEqual(allocation(10, '20'), { preAllocatedVUs: 4, maxVUs: 100 });
  for (const invalid of ['0', '-1', '12.5', '1001', 'many']) assert.throws(() => allocation(50, invalid), /PREALLOCATED/);
});

test('mixed Chirper checks every steady share and counts failures during the ramp without exporting session data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chirper-mixed-'));
  try {
    const weights = [10, 5, 5, 8, 2];
    const run = () =>
      spawnSync(process.execPath, ['benchmarks/chirper/mixed-report.mjs', dir, '750', '60', '10', ...weights.map(String)], {
        encoding: 'utf8',
      });
    function write(i: number, overrides = {}) {
      const count = 1500 * weights[i]!;
      const metrics = {
        'http_req_duration{phase:load}': { 'p(99)': 81, max: 110 },
        'http_req_duration{startup:first10s}': { 'p(99)': 105 },
        'http_reqs{startup:first10s}': { count: 100 },
        'http_req_duration{window:steady}': { 'p(99)': 55 },
        'http_reqs{phase:load}': { count: count + 100 },
        'http_reqs{status:200,phase:load}': { count: count + 100 },
        'http_reqs{window:steady,status:200}': { count },
        checks: { passes: count + 100, fails: 0 },
        ...overrides,
      };
      writeFileSync(join(dir, `result-${i}.json`), JSON.stringify({ metrics, setup_data: { session: 'private-value' } }));
    }
    for (let i = 0; i < weights.length; ++i) write(i);
    const clean = run();
    assert.equal(clean.status, 0, clean.stderr);
    const summary = JSON.parse(clean.stdout);
    assert.equal(summary.steadyRps, 750);
    assert.equal(summary.rampSeconds, 10);
    assert.equal(summary.rows[0].first10sP99, 105);
    assert.ok(!clean.stdout.includes('private-value'));
    for (const bad of [
      { dropped_iterations: { count: 1 } },
      { 'http_reqs{window:steady,status:200}': { count: 2969 } },
      { 'http_reqs{status:200,phase:load}': { count: 3099 } },
      { 'http_req_duration{window:steady}': { 'p(99)': 100 } },
      { 'http_req_duration{phase:load}': { 'p(99)': 100 } },
      { checks: { passes: 6000, fails: 1 } },
    ]) {
      write(4, bad);
      const report = run();
      assert.equal(report.status, 1, report.stderr);
      assert.equal(JSON.parse(report.stdout).rows[4].passed, false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
