import { arrival, mixedOptions, requestTags, synchronized } from './mixed-load.js';
import { allocation } from './arrival-rate.js';
import { recordTiming } from './server-timing.js';
import http from 'k6/http';
import { check } from 'k6';

// Head-to-head Chirper SSR / ISR HTML benchmark comparing:
//   - mistri-ssr   (Mistri public definePage SSR + built-in ISR cache + lean site bundle)
//   - nextjs-ssr   (Next.js 16 App Router SSR + revalidate=30 ISR)
//   - tanstack-ssr (TanStack Start + Nitro SSR)
//
// Traffic mix: 70% feed HTML (latest 50 chirps + authors), 30% chirp detail HTML (single chirp + author).

const base = __ENV.BASE_URL;
const target = __ENV.TARGET; // 'mistri-ssr' | 'nextjs-ssr' | 'tanstack-ssr'
const profile = __ENV.PROFILE || 'steady';
const encoding = __ENV.ENCODING || 'identity';

if (!base) throw new Error('Set BASE_URL');
if (!['mistri-ssr', 'nextjs-ssr', 'nextjs-ssr-dynamic', 'tanstack-ssr'].includes(target)) {
  throw new Error('Set TARGET to mistri-ssr, nextjs-ssr, nextjs-ssr-dynamic, or tanstack-ssr');
}

const startRps = Number(__ENV.START_RPS || 50);
const endRps = Number(__ENV.END_RPS || (profile === 'steady' ? 50 : 2500));
const duration = __ENV.DURATION || (profile === 'steady' ? '45s' : '120s');
const timeout = '5s';

function scenario(operation, share, fn) {
  return {
    executor: 'ramping-arrival-rate',
    exec: fn,
    ...arrival(share, startRps, endRps, duration),
    ...allocation(share),
    gracefulStop: timeout,
    tags: { phase: 'load', operation },
  };
}

export const options = {
  scenarios: {
    ssr_feed: scenario('ssr_feed', 70, 'feed'),
    ssr_detail: scenario('ssr_detail', 30, 'detail'),
  },
  maxRedirects: 0,
  setupTimeout: '30s',
  ...mixedOptions,
};

function headers() {
  return {
    Accept: 'text/html,application/xhtml+xml',
    'Accept-Encoding': encoding === 'gzip' ? 'gzip' : 'identity',
  };
}

function feedUrl() {
  if (target === 'mistri-ssr') return `${base}/`;
  if (target === 'nextjs-ssr-dynamic') return `${base}/dynamic/feed`;
  return `${base}/feed`;
}

function detailUrl(id) {
  if (target === 'mistri-ssr') return `${base}/chirp?id=${id}`;
  if (target === 'nextjs-ssr-dynamic') return `${base}/dynamic/chirps/${id}`;
  return `${base}/chirps/${id}`;
}

export function setup() {
  // Warm up ISR/SSR routes once before measurement begins.
  const warmFeed = http.get(feedUrl(), { headers: headers(), timeout, tags: { phase: 'setup', operation: 'ssr_feed' } });
  const warmDetail = http.get(detailUrl(1), { headers: headers(), timeout, tags: { phase: 'setup', operation: 'ssr_detail' } });
  if (warmFeed.status !== 200) throw new Error(`Warm feed failed: HTTP ${warmFeed.status}`);
  if (warmDetail.status !== 200) throw new Error(`Warm detail failed: HTTP ${warmDetail.status}`);
  return synchronized({ ids: Array.from({ length: 200 }, (_, i) => i + 1) });
}

export function feed() {
  const res = http.get(feedUrl(), { headers: headers(), timeout, redirects: 0, tags: requestTags({ name: 'ssr_feed', phase: 'load' }) });
  recordTiming(res);
  check(res, {
    'feed status 200': (r) => r.status === 200,
    'feed html content-type': (r) => (r.headers['Content-Type'] || '').includes('text/html'),
    'feed rendered chirps': (r) => typeof r.body === 'string' && r.body.includes('Chirp 200'),
  });
}

export function detail(data) {
  const id = data.ids[Math.floor(Math.random() * data.ids.length)];
  const res = http.get(detailUrl(id), { headers: headers(), timeout, redirects: 0, tags: requestTags({ name: 'ssr_detail', phase: 'load' }) });
  recordTiming(res);
  check(res, {
    'detail status 200': (r) => r.status === 200,
    'detail html content-type': (r) => (r.headers['Content-Type'] || '').includes('text/html'),
    'detail rendered chirp': (r) => typeof r.body === 'string' && r.body.includes(`Chirp ${id}`),
  });
}
