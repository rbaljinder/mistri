import { createReadStream, readFileSync, existsSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';

import { processOverlap } from './process-overlap.mjs';

const [samplesPath, metricsPath] = process.argv.slice(2);
if (!samplesPath) {
  console.error('Usage: node analyze.mjs <samples.json.gz> [proc-metrics.csv]');
  process.exit(1);
}

function percentile(sorted, p) {
  const pos = (sorted.length - 1) * (p / 100);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function latency(durations) {
  durations.sort((a, b) => a - b);
  const ms = (p) => (durations.length ? +percentile(durations, p).toFixed(2) : null);
  return { samples: durations.length, p50Ms: ms(50), p95Ms: ms(95), p99Ms: ms(99), maxMs: ms(100) };
}

function groupLatency(groups) {
  return Object.fromEntries([...groups].map(([key, samples]) => [key, latency(samples)]));
}

function addDuration(groups, key, ms) {
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(ms);
}

// k6 can flush samples out of order. Keep only the fields we need and
// anchor the windows to the earliest load point, excluding setup requests.
const points = [];
const metrics = new Set(['http_req_duration', 'http_req_failed', 'checks', 'dropped_iterations']);
const httpPhases = new Map(
  ['blocked', 'connecting', 'tls_handshaking', 'sending', 'waiting', 'receiving'].map((phase) => [`http_req_${phase}`, phase]),
);
const phases = new Map();
const timings = new Map();
const iterations = [];
let startMs = Infinity;
let endMs = -Infinity;
const input = createReadStream(samplesPath);
const stream = samplesPath.endsWith('.gz') ? input.pipe(createGunzip()) : input;
const rl = createInterface({ input: stream, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const { type, metric, data } = JSON.parse(line);
  if (type !== 'Point') continue;
  // Dropped iterations may lack the scenario's request tags.
  if (data.tags?.phase !== 'load' && !(metric === 'dropped_iterations' && !data.tags?.phase)) continue;
  if (/^chirper_(total|outside|receiving|pool_app_read(?:_admission)?|pool_app_write|db_app|pool_auth|db_auth|auth)$/.test(metric)) {
    if (!Number.isFinite(data.value) || data.value < 0) throw new Error('Invalid server timing');
    const cohort = data.tags.cohort;
    if (!['through100', 'over100to500', 'over500'].includes(cohort)) throw new Error('Unknown server timing cohort');
    if (!timings.has(cohort)) timings.set(cohort, new Map());
    addDuration(timings.get(cohort), metric.slice(8), data.value);
    continue;
  }
  const time = Date.parse(data.time);
  if (!Number.isFinite(time)) throw new Error('Invalid k6 timestamp');
  startMs = Math.min(startMs, time);
  endMs = Math.max(endMs, time);
  const phase = httpPhases.get(metric);
  if (!metrics.has(metric) && !phase && metric !== 'iteration_duration') continue;
  const { value, tags } = data;
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid k6 ${metric} value`);
  // Keep the numeric samples only. These distributions overlap and k6
  // doesn't supply a unique request ID to join them across metrics.
  if (phase) {
    addDuration(phases, phase, value);
    continue;
  }
  if (metric === 'iteration_duration') {
    iterations.push(value);
    continue;
  }
  if (metric === 'checks' && value !== 0) continue;
  points.push({ time, metric, value, operation: tags?.operation, status: tags?.status });
}

const windows = new Map();
const operations = new Map();
const statuses = new Map();
const durations = [];
const starts = [];
let totalOk = 0;
let totalFail = 0;
let totalCheckFail = 0;
let totalDropped = 0;
for (const { time, metric, value, operation, status } of points) {
  const bucket = Math.floor((time - startMs) / 10000);
  let w = windows.get(bucket);
  if (!w) {
    w = { ok: 0, fail: 0, checkFail: 0, dropped: 0, durations: [] };
    windows.set(bucket, w);
  }
  if (metric === 'http_req_failed') {
    if (value === 0) {
      w.ok++;
      totalOk++;
    } else {
      w.fail++;
      totalFail++;
    }
  } else if (metric === 'http_req_duration') {
    starts.push(time - value);
    durations.push(value);
    w.durations.push(value);
    addDuration(operations, operation ?? 'unknown', value);
    addDuration(statuses, status ?? 'unknown', value);
  } else if (metric === 'checks') {
    w.checkFail++;
    totalCheckFail++;
  } else {
    w.dropped += value;
    totalDropped += value;
  }
}
if (!durations.length) throw new Error('No load-phase HTTP durations in k6 output');

if (totalOk + totalFail !== durations.length) throw new Error('Mismatched k6 HTTP duration and outcome counts');

const byWindow = [...windows]
  .sort(([a], [b]) => a - b)
  .map(([bucket, w]) => ({
    startSec: bucket * 10,
    full: (bucket + 1) * 10000 <= endMs - startMs,
    ok: w.ok,
    fail: w.fail,
    checkFail: w.checkFail,
    dropped: w.dropped,
    ...latency(w.durations),
  }));
let best = null;
for (const w of byWindow) {
  if (w.full && w.ok > 0 && !w.fail && !w.checkFail && !w.dropped && (!best || w.ok > best.ok)) best = w;
}
// k6 timestamps HTTP durations at completion. Estimate send times before
// looking for arrival bursts, so responses released together after a stall
// do not look like a burst of new requests. The interval is half-open.
starts.sort((a, b) => a - b);
let peakStartsPer100Ms = 0;
for (let left = 0, right = 0; right < starts.length; right++) {
  while (starts[right] - starts[left] >= 100) left++;
  peakStartsPer100Ms = Math.max(peakStartsPer100Ms, right - left + 1);
}
const result = {
  bestWindowStartSec: best?.startSec ?? null,
  bestRps: best ? best.ok / 10 : null,
  bestWindowOk: best?.ok ?? 0,
  bestWindowFail: best?.fail ?? 0,
  bestWindowCheckFail: best?.checkFail ?? 0,
  ...latency(durations),
  peakStartsPer100Ms,
  totalOk,
  totalFail,
  totalCheckFail,
  totalDropped,
  durationSec: +((endMs - startMs) / 1000).toFixed(1),
  byOperation: groupLatency(operations),
  byStatus: groupLatency(statuses),
  byHttpPhase: groupLatency(phases),
  ...(timings.size
    ? { serverTimingByHttpDuration: Object.fromEntries([...timings].map(([key, values]) => [key, groupLatency(values)])) }
    : {}),
  ...(process.env.CHIRPER_EVENTS ? { processOverlapByHttpDuration: processOverlap(process.env.CHIRPER_EVENTS, points) } : {}),
  iteration: latency(iterations),
  byWindow,
};

if (metricsPath && existsSync(metricsPath)) {
  const lines = readFileSync(metricsPath, 'utf8').trim().split('\n').slice(1);
  let maxCpu = 0;
  let sumCpu = 0;
  let maxRssMb = 0;
  let count = 0;
  for (const l of lines) {
    const [, cpuStr, rssStr] = l.split(',');
    const cpu = Number(cpuStr);
    const rss = Number(rssStr);
    if (Number.isFinite(cpu) && Number.isFinite(rss)) {
      if (cpu > maxCpu) maxCpu = cpu;
      sumCpu += cpu;
      if (rss > maxRssMb) maxRssMb = rss;
      count++;
    }
  }
  result.avgCpuPct = count ? +(sumCpu / count).toFixed(1) : 0;
  result.peakCpuPct = +maxCpu.toFixed(1);
  result.peakRssMb = +maxRssMb.toFixed(1);
}

console.log(JSON.stringify(result, null, 2));
