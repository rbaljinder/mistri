import { arrival, mixedOptions, requestTags, synchronized } from './mixed-load.js';
import { allocation } from './arrival-rate.js';
import { recordTiming } from './server-timing.js';
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';

// Head-to-head Chirper benchmark adapted directly from
// laravel/laravel-framework-benchmarking-2026/k6/benchmark.js
//
// Traffic mix: 50% feed_latest, 20% feed_next, 10% feed_previous, 20% chirp_detail.
// Profiles:
//   steady: 50 RPS for 60s (configurable via DURATION)
//   ramp:   linear ramp from START_RPS to END_RPS over DURATION (default 50 -> 3000 over 120s)

const base = __ENV.BASE_URL;
const target = __ENV.TARGET; // 'laravel-rust' | 'mistri-api' | 'mistri-run'
const token = __ENV.TOKEN || '';
const profile = __ENV.PROFILE || 'steady';
const encoding = __ENV.ENCODING || 'identity'; // 'identity' or 'gzip'

if (!base) throw new Error('Set BASE_URL');
if (!['laravel-rust', 'mistri-api', 'mistri-run'].includes(target)) {
  throw new Error('Set TARGET to laravel-rust, mistri-api, or mistri-run');
}

const startRps = Number(__ENV.START_RPS || (profile === 'steady' ? 50 : 50));
const endRps = Number(__ENV.END_RPS || (profile === 'steady' ? 50 : 3000));
const duration = __ENV.DURATION || (profile === 'steady' ? '60s' : '120s');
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
    feed_latest: scenario('feed_latest', 50, 'latest'),
    feed_next: scenario('feed_next', 20, 'older'),
    feed_previous: scenario('feed_previous', 10, 'previous'),
    chirp_detail: scenario('chirp_detail', 20, 'detail'),
  },
  maxRedirects: 0,
  setupTimeout: '30s',
  ...mixedOptions,
};

function headers(extra = {}) {
  const h = { Accept: 'application/json', ...extra };
  if (encoding === 'gzip') h['Accept-Encoding'] = 'gzip';
  else h['Accept-Encoding'] = 'identity';
  if (token) h['Authorization'] = `Bearer ${token}`;
  return h;
}

function getReq(url, name, phase = 'load', operation = phase === 'setup' ? name : undefined) {
  const response = http.get(url, {
    headers: headers(),
    timeout,
    redirects: 0,
    tags: requestTags(operation ? { name, phase, operation } : { name, phase }),
  });
  return recordTiming(response, phase);
}

function postView(view, limit, offset, name, phase = 'load') {
  const response = http.post(`${base}/api/view/run`, JSON.stringify({ app: 'chirper', view, limit, offset }), {
    headers: headers({ 'Content-Type': 'application/json', Origin: base }),
    timeout,
    redirects: 0,
    tags: requestTags(phase === 'setup' ? { name, phase, operation: name } : { name, phase }),
  });
  return recordTiming(response, phase);
}

function parsed(res) {
  if (res.status !== 200) return null;
  try {
    return res.json();
  } catch (_) {
    return null;
  }
}

function validRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (target === 'laravel-rust') {
    return Number.isSafeInteger(row.id) && row.id > 0 && typeof row.text === 'string' && row.author && Number.isSafeInteger(row.author.id);
  }
  if (target === 'mistri-api') {
    const id = Number(row.id);
    return Number.isSafeInteger(id) && id > 0 && typeof row.text === 'string' && typeof row['author_id.username'] === 'string';
  }
  // mistri-run (/api/view/run with author_id.username join)
  const id = Number(row.id);
  return Number.isSafeInteger(id) && id > 0 && typeof row.text === 'string' && typeof row['author_id.username'] === 'string';
}

function extractRows(body) {
  if (!body) return null;
  if (target === 'laravel-rust' && Array.isArray(body.data)) return body.data;
  if (target === 'mistri-api' && Array.isArray(body.items)) return body.items;
  if (target === 'mistri-run' && Array.isArray(body.rows)) return body.rows;
  return null;
}

const VIEW_COLS = ['id', 'text', 'author_id', 'author_id.username', 'created_at', 'updated_at'];
const FEED_VIEW = { base: 'chirps', columns: VIEW_COLS, orderBy: [{ path: 'id', direction: 'desc' }] };

export function setup() {
  return synchronized(prepare());
}

function prepare() {
  if (target === 'laravel-rust') {
    const first = parsed(getReq(`${base}/api/v1/chirps`, 'setup_feed', 'setup'));
    if (!first || !Array.isArray(first.data) || first.data.length !== 50) throw new Error('Invalid laravel-rust page 1');
    const nextUrl = first.next_page_url.startsWith('http') ? first.next_page_url : `${base}${first.next_page_url}`;
    const second = parsed(getReq(nextUrl, 'setup_feed_next', 'setup'));
    if (!second || !Array.isArray(second.data) || second.data.length !== 50) throw new Error('Invalid laravel-rust page 2');
    const prevUrl = second.prev_page_url.startsWith('http') ? second.prev_page_url : `${base}${second.prev_page_url}`;
    return {
      page1: `${base}/api/v1/chirps`,
      page2: nextUrl,
      prev: prevUrl,
      ids: first.data.concat(second.data).map((c) => c.id),
    };
  }
  if (target === 'mistri-api') {
    const page1 = `${base}/api/apps/chirper/v1/chirps?sort=-id&limit=50`;
    const cursorAt = Date.now();
    const first = parsed(getReq(page1, 'setup_feed', 'setup'));
    if (!first || !Array.isArray(first.items) || first.items.length !== 50 || !first.next) {
      throw new Error(`Invalid mistri-api page 1: ${JSON.stringify(first)?.slice(0, 300)}`);
    }
    const page2 = `${page1}&cursor=${encodeURIComponent(first.next)}`;
    const second = parsed(getReq(page2, 'setup_feed_next', 'setup'));
    if (!second || !Array.isArray(second.items) || second.items.length !== 50) {
      throw new Error(`Invalid mistri-api page 2: ${JSON.stringify(second)?.slice(0, 300)}`);
    }
    return {
      page1,
      page2,
      cursorAt,
      prev: page1,
      ids: first.items.concat(second.items).map((c) => Number(c.id)),
    };
  }
  // mistri-run (/api/view/run)
  const first = parsed(postView(FEED_VIEW, 50, 0, 'setup_feed', 'setup'));
  if (!first || !Array.isArray(first.rows) || first.rows.length !== 50) {
    throw new Error(`Invalid mistri-run page 1: ${JSON.stringify(first)?.slice(0, 300)}`);
  }
  const second = parsed(postView(FEED_VIEW, 50, 50, 'setup_feed_next', 'setup'));
  if (!second || !Array.isArray(second.rows) || second.rows.length !== 50) {
    throw new Error(`Invalid mistri-run page 2: ${JSON.stringify(second)?.slice(0, 300)}`);
  }
  return {
    ids: first.rows.concat(second.rows).map((c) => Number(c.id)),
  };
}

function checkFeed(res) {
  const body = parsed(res);
  const rows = extractRows(body);
  check(res, {
    'valid full feed page': () => !!(rows && rows.length === 50 && rows.every(validRow)),
  }, { phase: 'load' });
  return body;
}

export function latest(fixture) {
  if (target === 'mistri-run') {
    checkFeed(postView(FEED_VIEW, 50, 0, 'POST /api/view/run (latest)'));
  } else {
    checkFeed(getReq(fixture.page1, 'GET feed latest'));
  }
}

// k6 isolates module state per virtual user. Mistri API cursors expire
// after 15 minutes. Spend one scheduled iteration getting a fresh first
// page, staggered across VUs, then resume paging with the new cursor.
let renewed;
export function older(fixture) {
  if (target === 'mistri-run') {
    checkFeed(postView(FEED_VIEW, 50, 50, 'POST /api/view/run (next)'));
  } else if (target === 'mistri-api') {
    const page = renewed || fixture;
    const now = Date.now();
    const refreshMs = (600 + (exec.vu.idInTest % 60)) * 1000;
    if (now - page.cursorAt >= refreshMs) {
      const body = checkFeed(getReq(fixture.page1, 'GET feed latest (cursor refresh)', 'load', 'cursor_refresh'));
      const next = body && body.next;
      const valid = check(next, {
        'valid fresh cursor': (value) => typeof value === 'string' && value.length > 0,
      }, { phase: 'load', operation: 'cursor_refresh' });
      if (valid) {
        renewed = { cursorAt: now, page2: `${fixture.page1}&cursor=${encodeURIComponent(next)}` };
      }
      return;
    }
    checkFeed(getReq(page.page2, 'GET feed next'));
  } else {
    checkFeed(getReq(fixture.page2, 'GET feed next'));
  }
}

export function previous(fixture) {
  if (target === 'mistri-run') {
    checkFeed(postView(FEED_VIEW, 50, 0, 'POST /api/view/run (prev)'));
  } else {
    checkFeed(getReq(fixture.prev, 'GET feed prev'));
  }
}

export function detail(fixture) {
  const iteration = exec.scenario.iterationInTest;
  const group = Math.floor(iteration / 5);
  const poolSize = iteration % 5 < 4 ? 20 : fixture.ids.length;
  const id = fixture.ids[group % poolSize];
  if (target === 'mistri-run') {
    const view = { base: 'chirps', columns: VIEW_COLS, filter: { groups: [[{ path: 'id', op: '=', value: id }]] } };
    const res = postView(view, 1, 0, 'POST /api/view/run (detail)');
    const body = parsed(res);
    const row = body && Array.isArray(body.rows) ? body.rows[0] : null;
    check(res, { 'correct chirp detail': () => !!(validRow(row) && Number(row.id) === id) }, { phase: 'load' });
  } else if (target === 'mistri-api') {
    const res = getReq(`${base}/api/apps/chirper/v1/chirps/${id}`, 'GET chirp detail');
    const body = parsed(res);
    const row = body && body.item ? body.item : body;
    check(res, { 'correct chirp detail': () => !!(validRow(row) && Number(row.id) === id) }, { phase: 'load' });
  } else {
    const res = getReq(`${base}/api/v1/chirps/${id}`, 'GET chirp detail');
    const body = parsed(res);
    check(res, { 'correct chirp detail': () => !!(validRow(body) && body.id === id) }, { phase: 'load' });
  }
}
