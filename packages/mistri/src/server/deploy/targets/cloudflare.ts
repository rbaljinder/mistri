/**
 * Cloudflare Containers target adapter (`mistri deploy init cloudflare`).
 *
 * Wraps the existing Worker + Durable Object container flow: `wrangler.jsonc`, `src/index.ts`,
 * `wrangler secret list`, `wrangler deploy --var MISTRI_DEPLOY_ID:<id>`, `/__mistri/status` probe +
 * fallback restart loop (`rollTo`), `wrangler rollback`, `wrangler deployments list`, and `wrangler tail`.
 */
import { readWorker } from '../config.js';
import { initFiles } from '../init.js';
import { rollTo } from '../probe.js';
import type { DeployConfig, DeployFlags, DeployRunner } from '../types.js';
import type { DeployTargetAdapter, TargetDescriptor, TargetInitRequest, TargetPlanCheck } from './types.js';

/** A deployment as `wrangler deployments list` reports it. */
interface Deployment {
  created: string;
  source: string;
  versions: string[];
}

const SHOWN_DEPLOYMENTS = 5;

/** Newest first. `--json` is read when wrangler has it; its text (Created / Source / Version(s) blocks) otherwise. */
function deploymentsOf(out: string): Deployment[] {
  let found: Deployment[];
  try {
    const parsed = JSON.parse(out) as Array<{
      created_on?: string;
      source?: string;
      versions?: Array<{ version_id?: string; percentage?: number }>;
    }>;
    found = parsed.map((each) => ({
      created: each.created_on ?? '',
      source: each.source ?? '',
      versions: (each.versions ?? []).map((version) => version.version_id ?? '').filter(Boolean),
    }));
  } catch {
    found = out
      .split(/^(?=Created:)/m)
      .filter((block) => block.startsWith('Created:'))
      .map((block) => ({
        created: /^Created:\s*(.+)$/m.exec(block)?.[1].trim() ?? '',
        source: /^Source:\s*(.+)$/m.exec(block)?.[1].trim() ?? '',
        versions: [...block.matchAll(/\(\d+%\)\s*([0-9a-f-]{8,})/gi)].map((match) => match[1]),
      }));
  }
  return found.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0));
}

export const cloudflareAdapter: DeployTargetAdapter = {
  name: 'cloudflare',
  label: 'Cloudflare',
  defaultDir: 'deploy/cloudflare',
  versionLabel: 'Worker version',

  initFiles(request: TargetInitRequest) {
    return initFiles(request);
  },

  initNextSteps(dir: string) {
    return `\nNext: set the Worker's secrets (npx wrangler secret put <NAME>, in ${dir}), then mistri deploy --dry-run.\nNothing was created on Cloudflare.`;
  },

  describe(dir: string): TargetDescriptor {
    const worker = readWorker(dir);
    return {
      target: 'cloudflare',
      label: 'Cloudflare',
      name: worker.name,
      url: worker.url,
      capacity: `${worker.instanceType ?? 'unpinned'} x ${worker.maxInstances ?? 1}`,
      serverTiming: worker.vars.MISTRI_SERVER_TIMING === '1',
      meta: { worker },
    };
  },

  async checkPlan(runner: DeployRunner, descriptor: TargetDescriptor, config: DeployConfig, flags: DeployFlags): Promise<TargetPlanCheck> {
    const refusals: string[] = [];
    const warnings: string[] = [];
    const required = [...new Set([...config.secrets, flags.restartTokenEnv])];
    const secrets: TargetPlanCheck['secrets'] = { present: [], missing: [], optionalUnset: [] };
    const listed = await runner.wrangler(['secret', 'list', '--format', 'json'], { cwd: flags.dir });
    if (listed.code !== 0) {
      refusals.push(
        `wrangler secret list failed, so the secrets cannot be compared: ${listed.stderr.trim().split('\n')[0] || `exit ${listed.code}`}`,
      );
    } else {
      let held: Set<string>;
      try {
        held = new Set((JSON.parse(listed.stdout) as Array<{ name: string }>).map((secret) => secret.name));
      } catch {
        held = new Set();
        refusals.push('wrangler secret list did not answer JSON, so the secrets cannot be compared.');
      }
      for (const name of required) (held.has(name) ? secrets.present : secrets.missing).push(name);
      for (const name of config.optionalSecrets ?? []) if (!held.has(name) && !required.includes(name)) secrets.optionalUnset.push(name);
      for (const name of secrets.missing)
        refusals.push(`the secret ${name} is not set on the Worker: npx wrangler secret put ${name} (in ${flags.dir}).`);
      if (descriptor.serverTiming && !held.has('MISTRI_SERVER_TIMING_TOKEN'))
        warnings.push('Server-Timing is on with no MISTRI_SERVER_TIMING_TOKEN secret, so its process entry is public.');
    }

    const token = runner.env(flags.restartTokenEnv);
    if (!token || token.length < 32) {
      refusals.push(
        `${flags.restartTokenEnv} must be set here to the Worker's restart token (32 characters or more): the roll restarts the container with it.`,
      );
    }
    return { secrets, refusals, warnings };
  },

  async push(runner, _descriptor, _config, flags, context) {
    runner.say('wrangler deploy...');
    const pushed = await runner.wrangler(['deploy', '--var', `MISTRI_DEPLOY_ID:${context.deployId}`], {
      cwd: flags.dir,
      stream: true,
    });
    if (pushed.code !== 0) {
      return {
        ok: false,
        error: `wrangler deploy exited ${pushed.code}: ${pushed.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    const version = /Current Version ID:\s*([0-9a-f-]{8,})/i.exec(pushed.stdout)?.[1] ?? null;
    return {
      ok: true,
      version,
      servingPhrase: `The new Worker version ${version ?? '(id not read from wrangler)'} is serving.`,
    };
  },

  async roll(runner, descriptor, expected, flags, options) {
    const token = runner.env(flags.restartTokenEnv) ?? '';
    return rollTo(runner, descriptor.url, expected, token, options.timeoutMs, options.restart);
  },

  validateRollPrereqs(runner, flags, mode) {
    const token = runner.env(flags.restartTokenEnv);
    if (!token || token.length < 32) {
      return mode === 'verify'
        ? `${flags.restartTokenEnv} must be set here to the Worker's restart token to use --roll.`
        : `${flags.restartTokenEnv} must be set here to the Worker's restart token.`;
    }
    return undefined;
  },

  async rollback(runner, _descriptor, targetRow, flags) {
    const pushed = await runner.wrangler(
      ['rollback', targetRow.workerVersion!, '--message', `mistri deploy rollback to ${targetRow.id}`, '--yes'],
      { cwd: flags.dir },
    );
    if (pushed.code !== 0) {
      return {
        ok: false,
        error: `wrangler rollback exited ${pushed.code}: ${pushed.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    return { ok: true };
  },

  async listDeployments(runner, _descriptor, flags) {
    const lines = [`Cloudflare (newest ${SHOWN_DEPLOYMENTS} deployments):`];
    let listed = await runner.wrangler(['deployments', 'list', '--json'], { cwd: flags.dir });
    if (listed.code !== 0) listed = await runner.wrangler(['deployments', 'list'], { cwd: flags.dir });
    if (listed.code !== 0) {
      lines.push(`  could not list: ${listed.stderr.trim().split('\n')[0] || `exit ${listed.code}`}`);
      return lines;
    }
    const deployments = deploymentsOf(listed.stdout);
    if (!deployments.length) lines.push('  none');
    deployments.slice(0, SHOWN_DEPLOYMENTS).forEach((each, index) => {
      lines.push(`  ${each.created}  ${each.source.padEnd(10)}  ${each.versions.join(', ') || '-'}${index === 0 ? '  (active)' : ''}`);
    });
    return lines;
  },

  async logs(runner, _descriptor, flags) {
    return (await runner.wrangler(['tail'], { cwd: flags.dir, inherit: true })).code;
  },
};
