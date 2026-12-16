/**
 * The run: build, backup check, migrations, `wrangler deploy`, a wait for the new container, a smoke.
 *
 * Migrations go first because the compatibility lint guarantees an expand-only migration works with the code still
 * running; a contract step is its own later deploy (--allow-contract). Verification is by fingerprint, not liveness:
 * `/readyz` answers `{ deploy, build }`, where `deploy` is the id this run put in the Worker's environment (so the
 * new configuration reached the container) and `build` is the new image's build id. A code update resets the
 * Durable Object but leaves a running container as it is; the container class replaces its own container once it runs
 * the new Worker version, so the roll polls (rollTo) and restarts only as a fallback.
 */
import { rollbackTarget } from './rollbackTarget.js';
import { planLines, type Plan } from './plan.js';
import type { DeployFlags, DeployRow, DeployRunner, HttpAnswer } from './types.js';
export { rollTo } from './probe.js';

const isAnswer = (answer: HttpAnswer | { error: string }): answer is HttpAnswer => 'status' in answer;

const MAX_REDIRECTS = 5;

/**
 * The page at `url/` after the same-origin redirects it answers with (an App at `/{app}` answers `/` with a 303 to it),
 * or the failure: a redirect to another origin, a loop, or more than five hops, each naming the chain it followed.
 */
async function landing(
  runner: DeployRunner,
  url: string,
): Promise<{ page: HttpAnswer; at: string } | { failure: string } | { error: string; at: string }> {
  const origin = new URL(url).origin;
  const chain = [`${url}/`];
  for (;;) {
    const at = chain[chain.length - 1];
    const page = await runner.http(at);
    if (!isAnswer(page)) return { error: page.error, at };
    const location = page.headers.location;
    if (page.status < 300 || page.status > 399 || !location) return { page, at };
    const next = new URL(location, at).href;
    const said = `${chain.join(' -> ')} -> ${next}`;
    if (new URL(next).origin !== origin) return { failure: `${at} redirected to another origin (${said}).` };
    if (chain.includes(next)) return { failure: `${at} redirects in a loop (${said}).` };
    if (chain.length > MAX_REDIRECTS) return { failure: `${url}/ redirected more than ${MAX_REDIRECTS} times (${said}).` };
    chain.push(next);
  }
}

/** The public address answers, serves the script its page names, and shows no process timing to an anonymous caller. */
export async function smoke(runner: DeployRunner, url: string, command: string | undefined): Promise<string[]> {
  const failures: string[] = [];
  const reached = await landing(runner, url);
  if ('failure' in reached) failures.push(reached.failure);
  else if ('error' in reached) failures.push(`${reached.at} answered ${reached.error}`);
  else if (reached.page.status !== 200) failures.push(`${reached.at} answered ${reached.page.status}`);
  else {
    const { page, at } = reached;
    if (/(^|,)\s*proc\b/.test(page.headers['server-timing'] ?? ''))
      failures.push('the Server-Timing header carries a proc entry without the operator token.');
    const script = /<script[^>]*\ssrc="([^"]+)"/.exec(page.body)?.[1];
    if (script) {
      const asset = await runner.http(new URL(script, at).href);
      if (!isAnswer(asset) || asset.status !== 200)
        failures.push(`the page's script ${script} answered ${isAnswer(asset) ? asset.status : asset.error}`);
    }
  }
  if (command) {
    const code = await runner.hook(command, { MISTRI_DEPLOY_URL: url });
    if (code !== 0) failures.push(`--smoke exited ${code}.`);
  }
  return failures;
}

export async function deploy(runner: DeployRunner, plan: Plan, flags: DeployFlags): Promise<number> {
  for (const line of planLines(plan, flags)) runner.say(line);
  if (plan.refusals.length) return 7;
  if (flags.dryRun) {
    runner.say('Dry run: nothing was changed.');
    return 0;
  }
  if (!flags.yes && !(await runner.confirm('Run this deploy?'))) {
    runner.say('Not deployed.');
    return 1;
  }

  const ledger = await runner.ledger();
  const id = runner.newId();
  const row: DeployRow = {
    id,
    startedAt: new Date(runner.now()).toISOString(),
    finishedAt: null,
    operator: runner.operator(),
    gitSha: plan.git.sha,
    buildId: '',
    workerVersion: null,
    migrations: [],
    contract: false,
    result: 'running',
    rollbackOf: null,
    note: null,
  };
  const fail = async (note: string): Promise<number> => {
    runner.say(`Deploy ${id} failed: ${note}`);
    await ledger.finish(id, { finishedAt: new Date(runner.now()).toISOString(), result: 'failed', note });
    await ledger.close();
    return 1;
  };
  try {
    await ledger.ensure();
    const history = await ledger.recent(49);
    await ledger.start(row);

    runner.say('Building...');
    const built = await runner.build();
    row.buildId = built.buildId;
    await ledger.finish(id, { buildId: built.buildId });

    if (plan.backup) {
      runner.say(`Backup check: ${plan.backup}`);
      const code = await runner.hook(plan.backup, {});
      if (code !== 0) return await fail(`the backup check exited ${code}; nothing was changed.`);
    }

    runner.say(`Migrating (${plan.migrations.pending.length} pending)...`);
    // A versioned file can commit before a later file or store upgrade fails. Persist the
    // barrier before starting so even an interrupted runner cannot lose it.
    if (plan.migrations.contract.length) await ledger.finish(id, { contract: true });
    let applied: string[];
    try {
      applied = await runner.migrations.up();
    } catch (error) {
      return await fail(
        `a migration failed (${(error as Error).message}); the code is unchanged. Check migration history before retrying because earlier steps may have committed.`,
      );
    }
    const contract = plan.migrations.contract.length > 0;
    await ledger.finish(id, { migrations: applied });

    const pushed = await plan.adapter.push(runner, plan.descriptor, plan.config, flags, {
      deployId: id,
      buildId: built.buildId,
      gitSha: plan.git.sha,
    });
    if (!pushed.ok)
      return await fail(
        `${pushed.error}. Migrations applied: ${applied.join(', ') || 'none'} (expand-only ones work with the code still running).`,
      );
    await ledger.finish(id, { workerVersion: pushed.version });
    /* From here the new deployment is serving, whatever the roll or the smoke say: a failure must not read as "nothing changed". */
    const recovery = rollbackTarget(
      [{ ...row, workerVersion: pushed.version, migrations: applied, contract, result: 'failed' }, ...history],
      undefined,
      plan.adapter.versionLabel,
    );
    const serving = (note: string): Promise<number> =>
      fail(
        `${note} ${pushed.servingPhrase} Once that is fixed, run: mistri deploy verify` +
          `${'target' in recovery ? `. To go back instead: mistri deploy rollback ${recovery.target.id}` : ''}.`,
      );

    runner.say(
      `Rolling the container until /readyz reports deploy ${id.slice(0, 8)} and build ${built.buildId} (up to ${Math.round(flags.rollTimeoutMs / 60_000)} min)...`,
    );
    const rolled = await plan.adapter.roll(runner, plan.descriptor, { deployId: id, buildId: built.buildId }, flags, {
      restart: true,
      timeoutMs: flags.rollTimeoutMs,
    });
    if (!rolled.ok) return await serving(`the container never reported the new fingerprint: last saw ${rolled.saw}.`);

    const problems = await smoke(runner, plan.descriptor.url, plan.config.smoke);
    if (problems.length) return await serving(`smoke failed: ${problems.join(' ')}`);

    await ledger.finish(id, { finishedAt: new Date(runner.now()).toISOString(), result: 'ok', note: null });
    runner.say(`Deployed ${id} (${plan.descriptor.url}).`);
    await ledger.close();
    return 0;
  } catch (error) {
    return await fail((error as Error).message);
  }
}
