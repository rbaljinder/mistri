import { readFileSync } from 'node:fs';

// Match by wall clock on one host. A late timer may be a symptom of CPU
// contention. An overlapping GC can belong to an unrelated request.
export function processOverlap(path, points) {
  const events = { gc: [], lateTimer: [] };
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    const event = JSON.parse(line);
    if (!Array.isArray(event) || event.length !== 3) throw new Error('Invalid Chirper process event');
    const [kind, start, end] = event;
    if (!Object.hasOwn(events, kind) || !Number.isFinite(start) || !Number.isFinite(end) || start >= end)
      throw new Error('Invalid Chirper process event');
    events[kind].push({ start, end });
  }
  // Sort once and sweep by completion. The latest end seen suffices even for
  // nested events, out-of-order flushes and requests of different durations.
  const requests = points.filter((p) => p.metric === 'http_req_duration').sort((a, b) => a.time - b.time);
  const cohorts = {};
  const cohort = (duration) => (duration > 500 ? 'over500' : duration > 100 ? 'over100to500' : 'through100');
  for (const request of requests) {
    const key = cohort(request.value);
    (cohorts[key] ??= { requests: 0, lateTimer: 0, gc: 0 }).requests++;
  }
  for (const [kind, spans] of Object.entries(events)) {
    spans.sort((a, b) => a.start - b.start);
    let index = 0;
    let latestEnd = -Infinity;
    for (const { time, value } of requests) {
      while (index < spans.length && spans[index].start < time) latestEnd = Math.max(latestEnd, spans[index++].end);
      const key = cohort(value);
      if (value > 0 && latestEnd > time - value) cohorts[key][kind]++;
    }
  }
  return cohorts;
}
