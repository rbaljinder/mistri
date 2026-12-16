import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [directory, rate, seconds, rampSeconds, ...weights] = process.argv.slice(2);
const workloads = ['API', 'Public dynamic', 'Signed-in dynamic', 'Cached SSR', 'Uncached SSR'];

function successful(metrics, tag) {
  return (metrics[`http_reqs{${tag},status:200}`] ?? metrics[`http_reqs{status:200,${tag}}`])?.count ?? 0;
}

const rows = workloads.map((workload, i) => {
  const { metrics } = JSON.parse(readFileSync(join(directory, `result-${i}.json`), 'utf8'));
  const load = metrics['http_req_duration{phase:load}'];
  const first = metrics['http_req_duration{startup:first10s}'];
  const firstCount = metrics['http_reqs{startup:first10s}'].count;
  const steady = metrics['http_req_duration{window:steady}'];
  const responses = metrics['http_reqs{phase:load}'].count;
  const other = responses - successful(metrics, 'phase:load');
  const ok = successful(metrics, 'window:steady');
  const target = (Number(rate) * Number(weights[i])) / 30;
  const drops = metrics.dropped_iterations?.count ?? 0;
  const { passes, fails } = metrics.checks;
  const passed =
    ok / seconds >= target * 0.99 &&
    firstCount > 0 &&
    firstCount <= responses &&
    ok <= responses &&
    other === 0 &&
    drops === 0 &&
    passes >= responses &&
    fails === 0 &&
    steady['p(99)'] < 100 &&
    load['p(99)'] < 100;
  return {
    workload,
    target,
    steadyRps: ok / seconds,
    steadySuccesses: ok,
    first10sRequests: firstCount,
    first10sP99: first['p(99)'],
    steadyP99: steady['p(99)'],
    loadP99: load['p(99)'],
    maxMs: load.max,
    responses,
    other,
    drops,
    failedChecks: fails,
    passed,
  };
});
const result = {
  targetRps: Number(rate),
  rampSeconds: Number(rampSeconds),
  steadySeconds: Number(seconds),
  steadyRps: rows.reduce((sum, row) => sum + row.steadySuccesses, 0) / seconds,
  passed: rows.every((row) => row.passed),
  rows,
};
console.log(JSON.stringify(result, null, 2));
if (!result.passed) process.exitCode = 1;
