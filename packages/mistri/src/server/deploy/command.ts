/**
 * `mistri deploy`: the word dispatch. The real runner is built only for a word that needs it (effects.ts), so
 * `init` and the usage never load wrangler, the database or the build.
 */
import { resolve } from 'node:path';
import { DEPLOY_USAGE, parseDeployArgs } from './args.js';
import { readConfig, withProfile } from './config.js';
import { formatDeployDoctorReport, runDeployDoctor, type DeployDoctorOptions } from './doctor.js';
import { appNameOf, readConfigText, targetEnvNeeds, writeTargetFiles } from './init.js';
import { logs, rollback, status, verify } from './manage.js';
import { makePlan } from './plan.js';
import { computeDeployPlanDiff, formatDeployPlanDiff, parseCurrentPlanSnapshot, readDesiredPlanSnapshot } from './planDiff.js';
import { deploy } from './run.js';
import { DEPLOY_TARGETS, detectTargetInDir, getAdapter, resolveDeployDir } from './targets/index.js';
import type { DeployConfig, DeployFlags, DeployRunner } from './types.js';
import { formatDeployVerifyReport, runDeployVerify, type DeployVerifyOptions } from './verify.js';
import { normalizeDeployTarget, renderDeployWorkflow, workflowFilePath, workflowNextSteps } from './workflow.js';

/** The exit codes: 0 done, 1 could not (or declined, or failed on the way), 2 invalid arguments, 7 refused by the plan. */
export async function runDeployCommand(
  argv: string[],
  seams: {
    runner?: (flags: DeployFlags, config: DeployConfig) => Promise<DeployRunner>;
    env?: (name: string) => string | undefined;
    /** The App's name, for the target service's name; absent, the App is loaded (init.ts appNameOf). */
    appName?: (request: { app: string; appEntry?: string }) => Promise<string | undefined>;
    /** Optional test/caller overrides for `mistri deploy doctor` (processEnv, cwd, exec, reachability seams). */
    doctor?: Partial<DeployDoctorOptions>;
    /** Optional test/caller overrides for `mistri deploy verify --local` (fetch, bootLocal, cwd). */
    verify?: Partial<DeployVerifyOptions>;
  } = {},
): Promise<number> {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log(
      `mistri deploy: check, migrate, deploy and verify an App on Cloudflare Containers, Google Cloud Run, AWS ECS Fargate, Fly.io, or Kubernetes.\n  ${DEPLOY_USAGE}\n\n  --migrate-url (or MISTRI_MIGRATE_URL) is the database the versioned migrations run over. The App's own stores\n  (migrate stores up) use the store URLs its config names, read from this machine's environment, not --migrate-url.\n  wrangler reads its login from $XDG_CONFIG_HOME/.wrangler when that is set: a shell whose XDG_CONFIG_HOME differs from the one used at \`wrangler login\` reports "not logged in".`,
    );
    return 0;
  }
  let parsed;
  try {
    parsed = parseDeployArgs(argv, seams.env ?? ((name) => process.env[name]));
  } catch (error) {
    console.error(`mistri deploy: ${(error as Error).message}`);
    return 2;
  }
  const { words, flags, request, force } = parsed;
  const [word, targetWord] = words;
  try {
    if (word === 'init') {
      const positionalTarget = targetWord !== undefined ? normalizeDeployTarget(targetWord) : undefined;
      if (targetWord !== undefined && !positionalTarget) {
        console.error(`mistri deploy: init takes the target: ${DEPLOY_TARGETS.join(', ')} (or cloud-run, kubernetes). ${DEPLOY_USAGE}`);
        return 2;
      }
      if (words.length > 2) {
        console.error(`mistri deploy: init takes one target: ${DEPLOY_TARGETS.join(', ')}. ${DEPLOY_USAGE}`);
        return 2;
      }
      if (positionalTarget && flags.target && positionalTarget !== flags.target) {
        console.error(`mistri deploy: conflicting targets "${targetWord}" and "--target ${flags.target}".`);
        return 2;
      }
      const target = positionalTarget ?? flags.target;
      if (!target) {
        console.error(`mistri deploy: init takes the target: ${DEPLOY_TARGETS.join(', ')} (or --target <target>). ${DEPLOY_USAGE}`);
        return 2;
      }

      // `mistri deploy init --target <cloudflare|cloud-run|ecs|fly|k8s> [--out <dir>]`: GitHub Actions workflow scaffold.
      if (!positionalTarget && flags.target && request.app === undefined) {
        const workflowRoot = request.out ? resolve(request.out) : flags.dirExplicit ? flags.dir : process.cwd();
        const wfPath = workflowFilePath(workflowRoot);
        const written = writeTargetFiles([{ path: wfPath, content: renderDeployWorkflow(target) }], force);
        for (const file of written) console.log(`wrote ${file}`);
        console.log(workflowNextSteps(target, written[0] ?? wfPath));
        return 0;
      }

      const adapter = getAdapter(target);
      const outDir = flags.dirExplicit ? flags.dir : resolve(adapter.defaultDir);
      /* What the project profile names is read from it at each deploy, not copied (D11): the file says the rest. */
      const { config: full, from } = withProfile(request);
      if (!full.app) {
        console.error(
          "mistri deploy: init needs --app <dir>, the App to deploy (or run it in the App's directory), or an app block in mistri.json that names it.",
        );
        return 2;
      }
      const profiled = from.filter((key) => (request as Record<string, unknown>)[key] === undefined);
      const configText = readConfigText(full.config ?? 'mistri.json');
      const sourceTexts = [full.appEntry, full.policy].map(readConfigText).filter((text): text is string => text !== undefined);
      const files = adapter.initFiles({
        ...full,
        app: full.app,
        profiled: profiled as Array<keyof DeployConfig>,
        dir: outDir,
        configText,
        sourceTexts,
        appName: await (seams.appName ?? appNameOf)({ app: full.app, ...(full.appEntry !== undefined ? { appEntry: full.appEntry } : {}) }),
        force,
      });
      if (flags.target) {
        const workflowRoot = request.out ? resolve(request.out) : process.cwd();
        files.push({ path: workflowFilePath(workflowRoot), content: renderDeployWorkflow(target, { app: full.app }) });
      }
      const written = writeTargetFiles(files, force);
      for (const file of written) console.log(`wrote ${file}`);
      if (profiled.length) console.log(`${profiled.join(', ')}: read from mistri.json's app block at each deploy, so not written here.`);
      const { secrets } = targetEnvNeeds(configText, sourceTexts);
      console.log(adapter.initNextSteps(flags.dirExplicit ? outDir : adapter.defaultDir, secrets));
      return 0;
    }

    if (word === 'doctor') {
      if (words.length > 2) {
        console.error(`mistri deploy: doctor takes at most one target argument. ${DEPLOY_USAGE}`);
        return 2;
      }
      const positionalTarget = targetWord !== undefined ? normalizeDeployTarget(targetWord) : undefined;
      if (targetWord !== undefined && !positionalTarget) {
        console.error(`mistri deploy: doctor takes target ${DEPLOY_TARGETS.join(', ')} (or cloud-run, kubernetes). ${DEPLOY_USAGE}`);
        return 2;
      }
      if (positionalTarget && flags.target && positionalTarget !== flags.target) {
        console.error(`mistri deploy: conflicting targets "${targetWord}" and "--target ${flags.target}".`);
        return 2;
      }
      const report = await runDeployDoctor({
        ...(flags.dirExplicit ? { dir: flags.dir, dirExplicit: true } : {}),
        ...((positionalTarget ?? flags.target) ? { target: positionalTarget ?? flags.target } : {}),
        ...(flags.env ? { env: flags.env } : {}),
        ...(request.config ? { configPath: request.config } : {}),
        ...seams.doctor,
      });
      console.log(flags.json ? JSON.stringify(report, null, 2) : formatDeployDoctorReport(report));
      return report.ok ? 0 : 1;
    }

    if (word === 'plan') {
      if (words.length > 2) {
        console.error(`mistri deploy: plan takes at most one target argument. ${DEPLOY_USAGE}`);
        return 2;
      }
      const positionalTarget = targetWord !== undefined ? normalizeDeployTarget(targetWord) : undefined;
      if (targetWord !== undefined && !positionalTarget) {
        console.error(`mistri deploy: plan takes target ${DEPLOY_TARGETS.join(', ')} (or cloud-run, kubernetes). ${DEPLOY_USAGE}`);
        return 2;
      }
      if (positionalTarget && flags.target && positionalTarget !== flags.target) {
        console.error(`mistri deploy: conflicting targets "${targetWord}" and "--target ${flags.target}".`);
        return 2;
      }
      const resolvedTarget =
        positionalTarget ?? flags.target ?? detectTargetInDir(resolveDeployDir({ dir: flags.dir, dirExplicit: flags.dirExplicit }));
      const desired = readDesiredPlanSnapshot(resolvedTarget, {
        ...(flags.dirExplicit ? { dir: flags.dir, dirExplicit: true } : {}),
        ...(flags.env ? { env: flags.env } : {}),
      });
      const current = flags.current !== undefined ? parseCurrentPlanSnapshot(flags.current) : undefined;
      const diff = computeDeployPlanDiff(desired, current);
      console.log(flags.json ? JSON.stringify(diff, null, 2) : formatDeployPlanDiff(diff));
      return 0;
    }

    if (word === 'verify' && (flags.local || flags.url !== undefined)) {
      if (words.length > 1) {
        console.error(`mistri deploy: verify takes no positional argument. ${DEPLOY_USAGE}`);
        return 2;
      }
      const report = await runDeployVerify({
        ...(flags.url ? { url: flags.url } : {}),
        ...(flags.local ? { local: true } : {}),
        ...(flags.env ? { env: flags.env } : {}),
        ...(flags.dirExplicit ? { dir: flags.dir, dirExplicit: true } : {}),
        ...(flags.target ? { target: flags.target } : {}),
        ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
        ...seams.verify,
      });
      console.log(flags.json ? JSON.stringify(report, null, 2) : formatDeployVerifyReport(report));
      return report.ok ? 0 : 1;
    }

    if (word !== undefined && !['status', 'verify', 'rollback', 'logs'].includes(word)) {
      console.error(`mistri deploy: "${word}" is not a deploy command. ${DEPLOY_USAGE}`);
      return 2;
    }
    if (word !== 'rollback' && words.length > 1) {
      console.error(`mistri deploy: ${word ?? 'deploy'} takes no argument. ${DEPLOY_USAGE}`);
      return 2;
    }
    const resolvedFlags: DeployFlags = { ...flags, dir: resolveDeployDir(flags) };
    const config: DeployConfig = { ...readConfig(resolvedFlags.dir, process.env, resolvedFlags.env), ...request };
    const makeRunner = seams.runner ?? (async (f, c) => (await import('./effects.js')).realRunner(f, c));
    const runner = await makeRunner(resolvedFlags, config);
    if (word === 'status') return await status(runner, resolvedFlags);
    if (word === 'logs') return await logs(runner, resolvedFlags);
    if (word === 'verify') return await verify(runner, resolvedFlags);
    if (word === 'rollback') return await rollback(runner, resolvedFlags, targetWord);
    return await deploy(runner, await makePlan(runner, resolvedFlags, request), resolvedFlags);
  } catch (error) {
    console.error(`mistri deploy: ${(error as Error).message}`);
    return 1;
  }
}
