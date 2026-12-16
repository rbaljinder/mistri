// The five processes have different setup work (including a real signup).
// Release them together only after their own fixture checks have succeeded.
import { sleep } from 'k6';
import exec from 'k6/execution';

const start = Number(__ENV.CHIRPER_START_MS);
const ramp = Number(__ENV.CHIRPER_RAMP_SECONDS || 0);
const weight = Number(__ENV.CHIRPER_WEIGHT);

export function synchronized(data) {
  if (start) {
    const remaining = start - Date.now();
    if (remaining < 0) throw new Error('Missed synchronized Chirper start');
    sleep(remaining / 1000);
  }
  return data;
}

export function arrival(share, startRps, endRps, duration) {
  if (!start) {
    return { timeUnit: '100s', startRate: startRps * share, stages: [{ duration, target: endRps * share }] };
  }
  // A weight is in thirtieths, the operation share in hundredths. Keep
  // fractional rates exact even at 500 RPS. All scenarios stay open-loop.
  const target = endRps * weight * share;
  const stages = [{ duration, target }];
  if (ramp) stages.unshift({ duration: ramp + 's', target });
  return { timeUnit: '3000s', startRate: ramp ? startRps * weight * share : target, stages };
}

// Classify on issue, so a slow request crossing the boundary stays in its
// original window. Keep the load phase for checks across the whole run.
export function requestTags(tags) {
  if (start && tags.phase === 'load') {
    const elapsed = Date.now() - exec.scenario.startTime;
    tags.window = elapsed < ramp * 1000 ? 'ramp' : 'steady';
    if (elapsed < 10000) tags.startup = 'first10s';
  }
  return tags;
}

export const mixedOptions = start
  ? {
      setupTimeout: '105s',
      thresholds: {
        'http_req_duration{startup:first10s}': ['p(99)>=0'],
        'http_reqs{startup:first10s}': ['count>0'],
        'http_req_duration{window:steady}': ['p(99)<100'],
        'http_reqs{window:steady,status:200}': ['count>0'],
        'http_req_duration{phase:load}': ['p(99)<100'],
        'http_reqs{phase:load}': ['count>0'],
        'http_reqs{phase:load,status:200}': ['count>0'],
        checks: ['rate==1'],
        dropped_iterations: ['count==0'],
      },
    }
  : {};
