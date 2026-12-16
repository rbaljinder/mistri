// Optional Node preload for a single local benchmark server. Keep process
// telemetry off the network and outside the HTTP request handler.
import { createWriteStream } from 'node:fs';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { isMainThread } from 'node:worker_threads';

if (isMainThread) {
  const path = process.env.CHIRPER_EVENTS;
  if (!path) throw new Error('Set CHIRPER_EVENTS to a new events file for this server');
  const events = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  function emit(kind, start, end) {
    events.write(JSON.stringify([kind, performance.timeOrigin + start, performance.timeOrigin + end]) + '\n');
  }
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      if (entry.duration >= 1) emit('gc', entry.startTime, entry.startTime + entry.duration);
    }
  }).observe({ entryTypes: ['gc'] });

  const interval = 20;
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    const due = last + interval;
    if (now - due >= 10) emit('lateTimer', due, now);
    last = now;
  }, interval).unref();
}
