// Opt in on a dedicated measurement run. Do not send credentials or raw headers to k6 output.
import { Trend } from 'k6/metrics';
import { check } from 'k6';

const enabled = __ENV.CHIRPER_TIMING === '1';
const timing = {};
if (enabled) {
  for (const key of [
    'total',
    'outside',
    'receiving',
    'pool-app-read',
    'pool-app-read-admission',
    'pool-app-write',
    'db-app',
    'pool-auth',
    'db-auth',
    'auth',
  ]) {
    timing[key] = new Trend('chirper_' + key.replace(/-/g, '_'), true);
  }
}

export function recordTiming(res, phase = 'load') {
  if (!enabled || phase !== 'load' || res.status !== 200) return res;
  const header = res.headers['Server-Timing'] || '';
  const cohort = res.timings.duration > 500 ? 'over500' : res.timings.duration > 100 ? 'over100to500' : 'through100';
  let total = false;
  for (const entry of header.split(',')) {
    const match =
      /^\s*(total|pool-app-read(?:-admission)?|pool-app-write|db-app|pool-auth|db-auth|auth);dur=(\d+(?:\.\d+)?)(?:;|\s*$)/.exec(entry);
    if (!match) continue;
    timing[match[1]].add(Number(match[2]), { phase, cohort });
    if (match[1] === 'total') {
      total = true;
      // Subtract matched measurements before aggregation. Server totals
      // are rounded to 0.1 ms, and the two clocks can disagree.
      const outside = res.timings.duration - Number(match[2]);
      if (outside >= -0.05) timing.outside.add(Math.max(0, outside), { phase, cohort });
      timing.receiving.add(res.timings.receiving, { phase, cohort });
    }
  }
  check(res, { 'server timing present': () => total }, { phase });
  return res;
}
