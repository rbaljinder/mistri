/**
 * Leaf polling helpers for `/readyz` fingerprint verification and Cloudflare's `/__mistri/status` probe + restart loop.
 * Kept in a leaf module (depending only on `./types.js`) so target adapters and `run.ts`/`manage.ts` never form a cycle.
 */
import { PROBE_PATH, RESTART_HEADER, type DeployRunner, type HttpAnswer } from './types.js';

const POLL_MS = 5_000;
/** The least between two restarts, and how long the container may lag its Durable Object before one: a container still starting must not be restarted under itself. */
const RESTART_GAP_MS = 60_000;

interface Fingerprint {
  deployId: string;
  buildId: string;
}

const isAnswer = (answer: HttpAnswer | { error: string }): answer is HttpAnswer => 'status' in answer;

export function seen(answer: HttpAnswer | { error: string }): { saw: string; match?: { deploy: unknown; build: unknown } } {
  if (!isAnswer(answer)) return { saw: `no answer (${answer.error})` };
  if (answer.status !== 200) return { saw: `/readyz ${answer.status}` };
  try {
    const body = JSON.parse(answer.body) as { deploy?: unknown; build?: unknown };
    return {
      saw: `deploy ${String(body.deploy ?? 'null')}, build ${String(body.build ?? 'null')}`,
      match: { deploy: body.deploy, build: body.build },
    };
  } catch {
    return { saw: '/readyz 200 with a body that is not JSON' };
  }
}

/** What the Worker's restart answer means when it is not a 200, for the person reading the roll. */
function restartAnswer(answer: HttpAnswer | { error: string }): string {
  if (!isAnswer(answer)) return `failed (${answer.error})`;
  if (answer.status === 200) return 'sent';
  if (answer.status === 404 || answer.status === 405)
    return `the Worker answered ${answer.status} (the serving Worker does not take the ${RESTART_HEADER} header yet: an older Worker version still rolling out, or a Worker not on @mistriwork/cloudflare)`;
  return `the Worker answered ${answer.status}`;
}

const minutes = (ms: number) => `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`;

/** What the Durable Object's status probe answers (@mistriwork/cloudflare, `GET /__mistri/status`). */
interface Probe {
  workerVersion: string | null;
  desired: { image: string | null; deployId: string | null };
  startedWith: { image: string | null; deployId: string | null; at: string } | null;
  container: { running: boolean; image: string | null };
}

/** A probe answer, or null for anything else: an older Worker proxies the path to the App, which does not answer this. */
function probeOf(answer: HttpAnswer | { error: string }): Probe | null {
  if (!isAnswer(answer) || answer.status !== 200) return null;
  try {
    const body = JSON.parse(answer.body) as Partial<Probe> | null;
    if (!body || typeof body !== 'object' || typeof body.desired !== 'object' || body.desired === null) return null;
    return {
      ...body,
      desired: body.desired,
      startedWith: body.startedWith ?? null,
      container: body.container ?? { running: false, image: null },
    } as Probe;
  } catch {
    return null;
  }
}

/**
 * Wait for `/readyz` to report the expected fingerprint, or `timeoutMs` to pass. Under Cloudflare's `durable_object`
 * policy the container replaces itself once its Durable Object runs the new Worker version, so this polls: `/readyz`
 * and, when there is a token, the Durable Object's status probe, printing a timeline line whenever the probe changes
 * and at each milestone (the Durable Object wants the new deploy, the container started on it, `/readyz` matched), so
 * a slow roll shows where its time went. A restart goes in only as a fallback: when the probe shows the Durable
 * Object already wants the new deploy and the container has been on the old one for more than a minute, at most once
 * a minute. With no probe answer (an older Worker) it restarts as before, at most once a minute.
 * `restart: false` only waits (`deploy verify` without --roll).
 */
export async function rollTo(
  runner: DeployRunner,
  url: string,
  expected: Fingerprint,
  token: string,
  timeoutMs: number,
  restart = true,
): Promise<{ ok: true } | { ok: false; saw: string }> {
  const started = runner.now();
  const at = () => `+${Math.round((runner.now() - started) / 1000)}s`;
  const short = (id: string | null | undefined) => (id ? id.slice(0, 8) : 'none');
  let lastRestart = Number.NEGATIVE_INFINITY;
  let wantedSince: number | undefined;
  let saw = 'nothing yet';
  let restarts = 0;
  let last = '';
  const told = new Set<string>();
  const milestone = (key: string, line: string) => {
    if (told.has(key)) return;
    told.add(key);
    runner.say(`  ${at()} ${line}`);
  };
  for (;;) {
    const elapsed = runner.now() - started;
    if (elapsed >= timeoutMs) return { ok: false, saw: `${saw} after ${restarts} restart${restarts === 1 ? '' : 's'}` };
    const reading = seen(await runner.http(`${url}/readyz`));
    saw = reading.saw;
    const probed = token ? await runner.http(`${url}${PROBE_PATH}`, { headers: { [RESTART_HEADER]: token } }) : undefined;
    const probe = probed ? probeOf(probed) : null;
    /* A probe that fails (a 5xx, no answer) is a Durable Object resetting itself behind the new Worker, not an older
       Worker: that one proxies the path to the App, which answers. */
    const resetting = probed !== undefined && ('error' in probed || probed.status >= 500);
    if (probe) {
      const line = `probe: worker version ${short(probe.workerVersion)}, Durable Object wants deploy ${short(probe.desired.deployId)}, container started with deploy ${short(probe.startedWith?.deployId)} (${probe.container.running ? 'running' : 'not running'})`;
      if (line !== last) runner.say(`  ${at()} ${line}`);
      last = line;
      const wants = probe.desired.deployId === expected.deployId;
      if (wants) milestone('wants', `Durable Object wants the new deploy ${short(expected.deployId)}`);
      const there = probe.startedWith?.deployId === expected.deployId;
      if (there) milestone('started', `container started on the new deploy (${probe.startedWith?.at})`);
      wantedSince = wants && !there ? (wantedSince ?? runner.now()) : undefined;
    }
    if (reading.match?.deploy === expected.deployId && reading.match.build === expected.buildId) {
      milestone('ready', '/readyz matched');
      runner.say(
        `  verified: deploy ${expected.deployId.slice(0, 8)} build ${expected.buildId} after ${restarts} restart${restarts === 1 ? '' : 's'}, ${minutes(runner.now() - started)}`,
      );
      return { ok: true };
    }
    /* With a probe, the container replaces itself and a restart is the fallback for one that does not. Without, only a
       container that answers with another fingerprint is the old one; a silent one is starting. */
    const fallback = probe
      ? wantedSince !== undefined && runner.now() - wantedSince > RESTART_GAP_MS
      : !resetting && (reading.match !== undefined || restarts === 0);
    if (restart && fallback && runner.now() - lastRestart >= RESTART_GAP_MS) {
      const answer = await runner.http(`${url}/`, { method: 'POST', headers: { [RESTART_HEADER]: token } });
      restarts++;
      lastRestart = runner.now();
      runner.say(`  ${at()} restart ${restarts}: ${restartAnswer(answer)}; saw ${saw}`);
    }
    await runner.sleep(POLL_MS);
  }
}
