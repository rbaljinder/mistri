import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [directory, rate, seconds, ...weights] = process.argv.slice(2);
const workloads = ['API', 'Public dynamic', 'Signed-in dynamic', 'Cached SSR', 'Uncached SSR'];

function successful(metrics, tag) {
  return (metrics[`http_reqs{${tag},status:200}`] ?? metrics[`http_reqs{status:200,${tag}}`])?.count ?? 0;
}

const rows = workloads.map((workload, i) => {
  const { metrics } = JSON.parse(readFileSync(join(directory, `result-${i}.json`), 'utf8'));
  const load = metrics['http_req_duration{phase:load}'];
  const steady = metrics['http_req_duration{window:steady}'];
  const responses = metrics['http_reqs{phase:load}'].count;
  const other = responses - successful(metrics, 'phase:load');
  const ok = successful(metrics, 'window:steady');
  const target = (Number(rate) * Number(weights[i])) / 30;
  const drops = metrics.dropped_iterations?.count ?? 0;
  const { passes, fails } = metrics.checks;
  const passed =
    ok / seconds >= target * 0.99 &&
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
console.log(JSON.stringify({ steadyRps: rows.reduce((sum, row) => sum + row.steadyRps, 0), rows }, null, 2));
if (!rows.every((row) => row.passed)) process.exitCode = 1;
