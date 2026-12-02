import { createReadStream, readFileSync, existsSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';

const [samplesPath, metricsPath] = process.argv.slice(2);
if (!samplesPath) {
  console.error('Usage: node analyze.mjs <samples.json.gz> [proc-metrics.csv]');
  process.exit(1);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * (p / 100);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const windows = new Map(); // bucket -> { ok: 0, fail: 0, checkFail: 0, durations: [] }
let minTimeMs = Infinity;
let maxTimeMs = -Infinity;
let totalDropped = 0;
let totalOk = 0;
let totalFail = 0;
let totalCheckFail = 0;

// Two-pass or store with timestamps? Let's bucket by 10s aligned to first sample timestamp!
let startMs = null;

const stream = samplesPath.endsWith('.gz')
  ? createReadStream(samplesPath).pipe(createGunzip())
  : createReadStream(samplesPath);

const rl = createInterface({ input: stream, crlfDelay: Infinity });

for await (const line of rl) {
  if (!line || line[0] !== '{') continue;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    continue;
  }
  if (row.type !== 'Point') continue;
  const metric = row.metric;
  const data = row.data;
  if (metric === 'dropped_iterations') {
    totalDropped += data.value || 0;
    continue;
  }
  if (data.tags?.phase !== 'load') continue;
  const t = Date.parse(data.time);
  if (!Number.isFinite(t)) continue;
  if (startMs === null) startMs = t;
  if (t < minTimeMs) minTimeMs = t;
  if (t > maxTimeMs) maxTimeMs = t;
  const bucket = Math.floor((t - startMs) / 10000);
  let w = windows.get(bucket);
  if (!w) {
    w = { ok: 0, fail: 0, checkFail: 0, durations: [] };
    windows.set(bucket, w);
  }
  if (metric === 'http_req_failed') {
    if (data.value === 0) {
      w.ok++;
      totalOk++;
    } else {
      w.fail++;
      totalFail++;
    }
  } else if (metric === 'http_req_duration') {
    w.durations.push(data.value);
  } else if (metric === 'checks') {
    if (data.value === 0) {
      w.checkFail++;
      totalCheckFail++;
    }
  }
}

const maxBucket = Math.floor((maxTimeMs - startMs) / 10000);
let bestWindow = null;
let bestBucket = -1;

for (const [bucket, w] of [...windows.entries()].sort((a, b) => a[0] - b[0])) {
  // Full 10s windows only (exclude last partial bucket if < 10s elapsed)
  if (bucket < 0 || bucket === maxBucket) continue;
  if (w.fail === 0 && w.checkFail === 0) {
    if (!bestWindow || w.ok > bestWindow.ok) {
      bestWindow = w;
      bestBucket = bucket;
    }
  }
}

// Fallback if all windows had failures
if (!bestWindow) {
  for (const [bucket, w] of [...windows.entries()].sort((a, b) => a[0] - b[0])) {
    if (bucket < 0 || bucket === maxBucket) continue;
    if (!bestWindow || w.ok > bestWindow.ok) {
      bestWindow = w;
      bestBucket = bucket;
    }
  }
}

const sorted = bestWindow ? [...bestWindow.durations].sort((a, b) => a - b) : [];
const result = {
  bestWindowStartSec: bestBucket * 10,
  bestRps: bestWindow ? +(bestWindow.ok / 10).toFixed(1) : 0,
  bestWindowOk: bestWindow?.ok ?? 0,
  bestWindowFail: bestWindow?.fail ?? 0,
  bestWindowCheckFail: bestWindow?.checkFail ?? 0,
  p50Ms: +percentile(sorted, 50).toFixed(2),
  p95Ms: +percentile(sorted, 95).toFixed(2),
  p99Ms: +percentile(sorted, 99).toFixed(2),
  totalOk,
  totalFail,
  totalCheckFail,
  totalDropped: Math.round(totalDropped),
  durationSec: +((maxTimeMs - minTimeMs) / 1000).toFixed(1),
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
