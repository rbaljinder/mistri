/**
 * `mistri deploy status | verify | rollback | logs`.
 *
 * Rollback is `wrangler rollback` to the Worker version a recorded deploy ran, then the same restart-and-verify as
 * a deploy, expecting that deploy's own fingerprint (its MISTRI_DEPLOY_ID is a var of the version rolled back to).
 * Migrations only go forward, so it refuses when a contract migration was applied after the target: the older code
 * would run on a schema that no longer has what it reads.
 */
import { seen } from './probe.js';
import { smoke } from './run.js';
import { readConfig } from './config.js';
import { adapterFor } from './targets/index.js';
import type { DeployFlags, DeployRow, DeployRunner } from './types.js';

const line = (row: DeployRow) =>
  `${row.startedAt.slice(0, 19)}Z  ${row.id.slice(0, 8)}  ${row.result.padEnd(7)}  build ${row.buildId || '-'}  ${row.gitSha?.slice(0, 9) ?? 'no git'}  ${row.operator}` +
  `  version ${row.workerVersion ?? '-'}` +
  `${row.migrations.length ? `  migrations ${row.migrations.join(',')}` : ''}${row.contract ? '  CONTRACT' : ''}${row.rollbackOf ? `  rollback of ${row.rollbackOf.slice(0, 8)}` : ''}${row.note ? `  (${row.note})` : ''}`;

export async function status(runner: DeployRunner, flags: DeployFlags): Promise<number> {
  const config = readConfig(flags.dir);
  const adapter = adapterFor(flags.dir, config, flags.target);
  const descriptor = adapter.describe(flags.dir);
  /* Read only: no table is created, and a missing one reads as no deploys recorded. */
  const ledger = await runner.ledger();
  let rows: DeployRow[];
  try {
    rows = await ledger.recent(10);
  } finally {
    await ledger.close();
  }
  const live = seen(await runner.http(`${descriptor.url}/readyz`));
  runner.say(`Live (${descriptor.url}/readyz): ${live.saw}`);
  if (live.match) {
    const matched = rows.find((row) => (row.rollbackOf ?? row.id) === live.match!.deploy && row.buildId === live.match!.build);
    runner.say(
      matched
        ? `  matches ${matched.rollbackOf ? 'rollback' : 'deploy'} ${matched.id.slice(0, 8)} (${matched.result})`
        : '  matches no recorded deploy (one older than the newest ten, or made without a record)',
    );
  }
  runner.say('');
  runner.say('Recorded deploys (newest first):');
  for (const row of rows) runner.say(`  ${line(row)}`);
  if (!rows.length) runner.say('  none yet');
  runner.say('');
  for (const each of await adapter.listDeployments(runner, descriptor, flags)) runner.say(each);
  return 0;
}

/**
 * Verify the newest recorded deploy against what is live, and correct its record: a deploy whose roll or smoke failed
 * after its new version was already serving is `failed` in the record while the site is up. Without --roll it only reads
 * `/readyz`; with it, the target rolls/restarts until it reports the fingerprint, as the deploy did.
 */
export async function verify(runner: DeployRunner, flags: DeployFlags): Promise<number> {
  const config = readConfig(flags.dir);
  const adapter = adapterFor(flags.dir, config, flags.target);
  const descriptor = adapter.describe(flags.dir);
  if (flags.roll) {
    const missing = adapter.validateRollPrereqs?.(runner, flags, 'verify');
    if (missing) {
      runner.say(missing);
      return 7;
    }
  }
  const ledger = await runner.ledger();
  try {
    const [row] = await ledger.recent(1);
    if (!row) {
      runner.say('No deploy is recorded, so there is nothing to verify.');
      return 1;
    }
    /* A rollback's own row carries its target's fingerprint, as it does when it is rolled to. */
    const expected = { deployId: row.rollbackOf ?? row.id, buildId: row.buildId };
    runner.say(
      `Verify ${row.rollbackOf ? 'rollback' : 'deploy'} ${row.id.slice(0, 8)} (build ${row.buildId}, recorded ${row.result}) at ${descriptor.url}`,
    );
    const rolled = await adapter.roll(runner, descriptor, expected, flags, {
      restart: flags.roll,
      timeoutMs: flags.roll ? flags.rollTimeoutMs : Math.min(flags.rollTimeoutMs, VERIFY_WAIT_MS),
    });
    const problems = rolled.ok
      ? await smoke(runner, descriptor.url, flags.smoke)
      : [
          `the container never reported the fingerprint: last saw ${rolled.saw}.${flags.roll ? '' : ' Pass --roll to restart it until it does.'}`,
        ];
    const finishedAt = row.finishedAt ?? new Date(runner.now()).toISOString();
    if (problems.length) {
      const note = `verify failed: ${problems.join(' ')}`;
      await ledger.finish(row.id, { finishedAt, result: 'failed', note });
      runner.say(`Not verified: ${note}`);
      return 1;
    }
    await ledger.finish(row.id, { finishedAt, result: 'ok', note: null });
    runner.say(`Verified: ${row.id.slice(0, 8)} is recorded ok.`);
    return 0;
  } finally {
    await ledger.close();
  }
}

/** Without --roll nothing restarts the container, so this only waits out one that is still starting. */
const VERIFY_WAIT_MS = 120_000;

export async function logs(runner: DeployRunner, flags: DeployFlags): Promise<number> {
  const config = readConfig(flags.dir);
  const adapter = adapterFor(flags.dir, config, flags.target);
  const descriptor = adapter.describe(flags.dir);
  return adapter.logs(runner, descriptor, flags);
}

/** The recorded deploy to return to, or why none can be. */
export function rollbackTarget(
  rows: readonly DeployRow[],
  wanted: string | undefined,
  versionLabel = 'Worker version',
): { target: DeployRow } | { refusal: string } {
  /* A rollback's own row carries no fingerprint of its own: its target's is the one the deployment reports. */
  const deploys = rows.filter((row) => !row.rollbackOf);
  const ok = deploys.filter((row) => row.result === 'ok');
  const target = wanted
    ? deploys.find((row) => row.id === wanted || row.id.startsWith(wanted))
    : /* The current one is the newest success; the one before it is where a rollback goes. */ ok[1];
  if (!target)
    return { refusal: wanted ? `no recorded deploy "${wanted}".` : 'there is no earlier successful deploy recorded to roll back to.' };
  if (target.result !== 'ok')
    return { refusal: `deploy ${target.id.slice(0, 8)} did not succeed (${target.result}), so it is not a version to return to.` };
  if (!target.workerVersion)
    return { refusal: `deploy ${target.id.slice(0, 8)} recorded no ${versionLabel}, so rollback cannot return to it.` };
  const later = rows.filter((row) => row.startedAt > target.startedAt && row.contract && row.migrations.length);
  if (later.length)
    return {
      refusal:
        `deploy ${later[0].id.slice(0, 8)} applied a contract migration (${later[0].migrations.join(', ')}) after ${target.id.slice(0, 8)}. ` +
        'Migrations only go forward and the older code reads what that one removed, so rolling back would break it. Roll forward with a fix instead.',
    };
  return { target };
}

export async function rollback(runner: DeployRunner, flags: DeployFlags, wanted: string | undefined): Promise<number> {
  const config = readConfig(flags.dir);
  const adapter = adapterFor(flags.dir, config, flags.target);
  const descriptor = adapter.describe(flags.dir);
  const missing = adapter.validateRollPrereqs?.(runner, flags, 'rollback');
  if (missing) {
    runner.say(missing);
    return 7;
  }
  const ledger = await runner.ledger();
  try {
    const chosen = rollbackTarget(await ledger.recent(50), wanted, adapter.versionLabel);
    if ('refusal' in chosen) {
      runner.say(`Refused: ${chosen.refusal}`);
      return 7;
    }
    const { target } = chosen;
    runner.say(
      `Roll back ${descriptor.name} to deploy ${target.id.slice(0, 8)} (build ${target.buildId}, ${adapter.versionLabel} ${target.workerVersion}).`,
    );
    if (flags.dryRun) {
      runner.say('Dry run: nothing was changed.');
      return 0;
    }
    if (!flags.yes && !(await runner.confirm('Roll back?'))) return 1;
    /* Only now, when something will be written: a dry run reads the record and creates nothing. */
    await ledger.ensure();
    const id = runner.newId();
    await ledger.start({
      id,
      startedAt: new Date(runner.now()).toISOString(),
      finishedAt: null,
      operator: runner.operator(),
      gitSha: target.gitSha,
      buildId: target.buildId,
      workerVersion: target.workerVersion,
      migrations: [],
      contract: false,
      result: 'running',
      rollbackOf: target.id,
      note: null,
    });
    const done = async (result: 'ok' | 'failed', note: string | null): Promise<number> => {
      await ledger.finish(id, { finishedAt: new Date(runner.now()).toISOString(), result, note });
      runner.say(result === 'ok' ? `Rolled back (${id.slice(0, 8)}).` : `Rollback failed: ${note}`);
      return result === 'ok' ? 0 : 1;
    };
    const pushed = await adapter.rollback(runner, descriptor, target, flags);
    if (!pushed.ok) return await done('failed', pushed.error);
    const rolled = await adapter.roll(runner, descriptor, { deployId: target.id, buildId: target.buildId }, flags, {
      restart: true,
      timeoutMs: flags.rollTimeoutMs,
    });
    if (!rolled.ok) return await done('failed', `the container never reported the old fingerprint: last saw ${rolled.saw}.`);
    const problems = await smoke(runner, descriptor.url, flags.smoke);
    return problems.length ? await done('failed', `smoke failed: ${problems.join(' ')}`) : await done('ok', null);
  } finally {
    await ledger.close();
  }
}
