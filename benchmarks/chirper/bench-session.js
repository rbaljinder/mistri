// Reuse the public view workload with one real signed-in reader per trial.
// Only the disposable session fixture should accept open registration.
import http from 'k6/http';
import crypto from 'k6/crypto';
import * as views from './bench.js';

export const options = views.options;
const base = __ENV.BASE_URL;
if (__ENV.TARGET !== 'mistri-run' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || __ENV.TOKEN) {
  throw new Error('Use the loopback mistri-session fixture with TARGET=mistri-run and no API token');
}

function install(session) {
  http.cookieJar().set(base, session.name, session.value, { path: '/' });
}

export function setup() {
  const params = { tags: { phase: 'setup' }, redirects: 0, headers: { Origin: base, 'Content-Type': 'application/json' } };
  const refused = http.post(
    `${base}/api/view/run`,
    JSON.stringify({ app: 'chirper', view: { base: 'chirps', columns: ['id'] }, limit: 1 }),
    { ...params, responseCallback: http.expectedStatuses(401, 403) },
  );
  if (![401, 403].includes(refused.status)) throw new Error(`Expected an anonymous refusal, got HTTP ${refused.status}`);
  const id = crypto.sha256(crypto.randomBytes(32), 'hex');
  const email = `reader-${id.slice(0, 16)}@example.test`;
  const response = http.post(`${base}/api/auth/sign-up/email`, JSON.stringify({ name: 'Bench Reader', email, password: id }), params);
  const name = Object.keys(response.cookies).find((key) => key.endsWith('.session_token'));
  if (response.status !== 200 || !name) throw new Error(`Session creation failed (HTTP ${response.status})`);
  const session = { name, value: response.cookies[name][0].value };
  install(session);
  const me = http.get(`${base}/api/whoami`, params);
  if (me.status !== 200 || me.json('who') !== email) throw new Error('Unexpected reader identity');
  return { ...views.setup(), session };
}

// k6 resets the per-VU cookie jar after every iteration.
export function latest(data) {
  install(data.session);
  views.latest(data);
}
export function older(data) {
  install(data.session);
  views.older(data);
}
export function previous(data) {
  install(data.session);
  views.previous(data);
}
export function detail(data) {
  install(data.session);
  views.detail(data);
}
