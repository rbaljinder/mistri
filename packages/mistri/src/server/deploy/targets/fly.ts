/**
 * Fly.io target adapter (`mistri deploy init fly`).
 *
 * Scaffolds `deploy/fly/` (`mistri-deploy.json`, `fly.toml`) with Mistri's Fly.io defaults:
 *   - `[http_service]` internal_port = 3000, force_https = true, auto_stop_machines = "off", min_machines_running = 1
 *   - `[[http_service.checks]]` probing `/readyz`
 *   - `[[vm]]` sizing (`shared-cpu-1x`, `1gb`)
 *   - Non-secret `[env]` variables (`NODE_ENV = "production"`, proxy trust, graceful shutdown timing)
 *   - Secret names documented for `fly secrets set` and compared by name via `flyctl secrets list --json` (never read)
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { CONFIG_FILE, secureOrLocal } from '../config.js';
import { slugName, targetEnvNeeds } from '../init.js';
import { seen } from '../probe.js';
import type { DeployConfig, DeployRunner } from '../types.js';
import type { DeployTargetAdapter, TargetDescriptor, TargetInitRequest, TargetPlanCheck } from './types.js';

const POLL_MS = 5_000;
export const FLY_TOML_FILE = 'fly.toml';

interface FlySpec {
  app: string;
  primaryRegion: string;
  url: string;
  dockerfile: string;
  internalPort: number;
  forceHttps: boolean;
  autoStopMachines: boolean | 'off' | 'stop' | 'suspend';
  autoStartMachines: boolean;
  minMachinesRunning: number;
  checkPath: string;
  vmSize: string;
  memory: string;
  killTimeoutSeconds: number;
  vars: Record<string, string>;
}

export interface ParsedFlyToml {
  app?: string;
  primaryRegion?: string;
  killTimeout?: string;
  dockerfile?: string;
  internalPort?: number;
  forceHttps?: boolean;
  autoStopMachines?: boolean | string;
  autoStartMachines?: boolean;
  minMachinesRunning?: number;
  checkPaths: string[];
  vmSize?: string;
  vmMemory?: string;
  vmCpus?: number;
  vmCpuKind?: string;
  env: Record<string, string>;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function parseTomlValue(raw: string): string | number | boolean | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

/** Strip trailing `#` comments outside quoted strings. */
function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && inDouble) {
      i++;
      continue;
    }
    if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '#' && !inDouble && !inSingle) return line.slice(0, i);
  }
  return line;
}

/** Deterministic, dependency-free parser for the Fly.io `fly.toml` subset Mistri generates and validates. */
export function parseFlyToml(text: string): ParsedFlyToml {
  const result: ParsedFlyToml = {
    checkPaths: [],
    env: {},
  };
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = /^\[\[?([^\]]+)\]?\]$/.exec(line);
    if (header) {
      section = header[1]!.trim();
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const val = parseTomlValue(line.slice(eq + 1));
    if (val === undefined) continue;

    if (!section) {
      if (key === 'app' && typeof val === 'string') result.app = val;
      else if (key === 'primary_region' && typeof val === 'string') result.primaryRegion = val;
      else if (key === 'kill_timeout' && typeof val === 'string') result.killTimeout = val;
      else if (key === 'kill_timeout' && typeof val === 'number') result.killTimeout = `${val}s`;
    } else if (section === 'build') {
      if (key === 'dockerfile' && typeof val === 'string') result.dockerfile = val;
    } else if (section === 'env') {
      result.env[key] = String(val);
    } else if (section === 'http_service') {
      if (key === 'internal_port' && typeof val === 'number') result.internalPort = val;
      else if (key === 'force_https' && typeof val === 'boolean') result.forceHttps = val;
      else if (key === 'auto_stop_machines' && (typeof val === 'boolean' || typeof val === 'string')) {
        result.autoStopMachines = val;
      } else if (key === 'auto_start_machines' && typeof val === 'boolean') result.autoStartMachines = val;
      else if (key === 'min_machines_running' && typeof val === 'number') result.minMachinesRunning = val;
    } else if (section === 'http_service.checks') {
      if (key === 'path' && typeof val === 'string') result.checkPaths.push(val);
    } else if (section === 'vm') {
      if (key === 'size' && typeof val === 'string') result.vmSize = val;
      else if (key === 'memory' && typeof val === 'string') result.vmMemory = val;
      else if (key === 'memory_mb' && typeof val === 'number') result.vmMemory = `${val}mb`;
      else if (key === 'cpus' && typeof val === 'number') result.vmCpus = val;
      else if (key === 'cpu_kind' && typeof val === 'string') result.vmCpuKind = val;
    }
  }
  return result;
}

function parseDurationSeconds(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const match = /^(\d+)(s|m)?$/i.exec(value.trim());
  if (!match) return fallback;
  const n = Number(match[1]);
  return match[2]?.toLowerCase() === 'm' ? n * 60 : n;
}

/** Render a deterministic, production-ready `fly.toml` (never containing raw secret values). */
export function renderFlyToml(spec: FlySpec, secrets: readonly string[]): string {
  const sortedSecrets = [...new Set(secrets)].sort();
  const secretHint = sortedSecrets.length ? sortedSecrets.map((name) => `${name}=<value>`).join(' ') : 'BETTER_AUTH_SECRET=<value>';
  const sortedEnv = Object.entries(spec.vars).sort(([a], [b]) => a.localeCompare(b));
  const envLines = sortedEnv.map(([key, value]) => `  ${key} = ${tomlString(value)}`).join('\n');
  const autoStopLiteral = typeof spec.autoStopMachines === 'boolean' ? String(spec.autoStopMachines) : tomlString(spec.autoStopMachines);

  return `# Fly.io configuration generated by \`mistri deploy init fly\`.
# Required secrets (set by name only — never commit secret values into fly.toml):
#   fly secrets set ${secretHint} --app ${spec.app}
#
app = ${tomlString(spec.app)}
primary_region = ${tomlString(spec.primaryRegion)}
kill_signal = "SIGTERM"
kill_timeout = "${spec.killTimeoutSeconds}s"

[build]
  dockerfile = ${tomlString(spec.dockerfile)}

[env]
${envLines}

[http_service]
  internal_port = ${spec.internalPort}
  force_https = ${spec.forceHttps}
  auto_stop_machines = ${autoStopLiteral}
  auto_start_machines = ${spec.autoStartMachines}
  min_machines_running = ${spec.minMachinesRunning}
  processes = ["app"]

  [[http_service.checks]]
    grace_period = "10s"
    interval = "15s"
    method = "GET"
    timeout = "5s"
    path = ${tomlString(spec.checkPath)}

[[vm]]
  size = ${tomlString(spec.vmSize)}
  memory = ${tomlString(spec.memory)}
`;
}

function readFlySpec(dir: string): FlySpec {
  const file = join(dir, FLY_TOML_FILE);
  if (!existsSync(file)) throw new Error(`${file} does not exist. Write it with: mistri deploy init fly`);
  const parsed = parseFlyToml(readFileSync(file, 'utf8'));
  if (!parsed.app) throw new Error(`${file} has no "app" name.`);
  if (!parsed.primaryRegion) throw new Error(`${file} has no "primary_region".`);
  const url = parsed.env.MISTRI_PUBLIC_URL ?? `https://${parsed.app}.fly.dev`;
  if (!secureOrLocal(url)) {
    throw new Error(
      `${file} has MISTRI_PUBLIC_URL ${JSON.stringify(url)}; Fly.io verification requires https:// (http:// only for localhost).`,
    );
  }
  return {
    app: parsed.app,
    primaryRegion: parsed.primaryRegion,
    url: url.replace(/\/+$/, ''),
    dockerfile: parsed.dockerfile ?? '../../Dockerfile',
    internalPort: parsed.internalPort ?? 3000,
    forceHttps: parsed.forceHttps ?? true,
    autoStopMachines: (parsed.autoStopMachines as FlySpec['autoStopMachines']) ?? 'off',
    autoStartMachines: parsed.autoStartMachines ?? true,
    minMachinesRunning: parsed.minMachinesRunning ?? 1,
    checkPath: parsed.checkPaths[0] ?? '/readyz',
    vmSize: parsed.vmSize ?? 'shared-cpu-1x',
    memory: parsed.vmMemory ?? '1gb',
    killTimeoutSeconds: parseDurationSeconds(parsed.killTimeout, 15),
    vars: parsed.env,
  };
}

function execOrFail(runner: DeployRunner) {
  if (!runner.exec) throw new Error('This runner does not support external commands (flyctl).');
  return runner.exec.bind(runner);
}

export const flyAdapter: DeployTargetAdapter = {
  name: 'fly',
  label: 'Fly.io',
  defaultDir: 'deploy/fly',
  versionLabel: 'Fly release',

  initFiles(request: TargetInitRequest) {
    const { dir } = request;
    const name = slugName(request.service ?? request.appName ?? basename(resolve(request.app)));
    const { secrets, optionalSecrets } = targetEnvNeeds(request.configText, request.sourceTexts);
    const { dir: _dir, configText: _text, sourceTexts: _sources, appName: _name, force: _force, profiled = [], ...build } = request;
    const deployConfig: Partial<DeployConfig> = { target: 'fly', ...build, secrets, optionalSecrets };
    for (const key of profiled) delete deployConfig[key];

    const root = relative(dir, process.cwd()) || '.';
    const domain = request.domain?.replace(/^https?:\/\//i, '').replace(/\/+$/, '') ?? `${name}.fly.dev`;
    const publicUrl = request.url?.replace(/\/+$/, '') ?? `https://${domain}`;
    const port = request.port ?? 3000;
    const spec: FlySpec = {
      app: name,
      primaryRegion: request.region ?? 'iad',
      url: publicUrl,
      dockerfile: join(root, 'Dockerfile'),
      internalPort: port,
      forceHttps: true,
      autoStopMachines: request.autoStopMachines ?? 'off',
      autoStartMachines: true,
      minMachinesRunning: request.minMachinesRunning ?? request.minInstances ?? request.replicas ?? 1,
      checkPath: '/readyz',
      vmSize: request.vmSize ?? request.instanceSize ?? 'shared-cpu-1x',
      memory: request.memory ?? '1gb',
      killTimeoutSeconds: 15,
      vars: {
        NODE_ENV: 'production',
        PORT: String(port),
        MISTRI_PUBLIC_URL: publicUrl,
        MISTRI_ALLOWED_HOSTS: domain,
        MISTRI_TRUST_PROXY_HOPS: '1',
        MISTRI_DRAIN_DELAY: '2',
        MISTRI_SHUTDOWN_GRACE: '10',
        ...(request.env ?? request.vars ?? {}),
      },
    };
    return [
      { path: join(dir, CONFIG_FILE), content: `${JSON.stringify(deployConfig, null, 2)}\n` },
      { path: join(dir, FLY_TOML_FILE), content: renderFlyToml(spec, secrets) },
    ];
  },

  initNextSteps(dir: string, secrets: readonly string[]) {
    return (
      `\nNext: review app name and primary_region in ${join(dir, FLY_TOML_FILE)}, set secrets (${secrets.join(', ')})` +
      ` with \`fly secrets set <NAME>=<value>\`, then run \`mistri deploy --target fly --dry-run\`.` +
      `\nNothing was created on Fly.io.`
    );
  },

  describe(dir: string): TargetDescriptor {
    const spec = readFlySpec(dir);
    return {
      target: 'fly',
      label: 'Fly.io',
      name: spec.app,
      url: spec.url,
      capacity: `${spec.vmSize} / ${spec.memory}, min ${spec.minMachinesRunning} (${spec.primaryRegion})`,
      serverTiming: spec.vars.MISTRI_SERVER_TIMING === '1',
      meta: { spec },
    };
  },

  async checkPlan(runner, descriptor, config, flags): Promise<TargetPlanCheck> {
    const spec = descriptor.meta.spec as FlySpec;
    const exec = execOrFail(runner);
    const refusals: string[] = [];
    const warnings: string[] = [];
    const secrets: TargetPlanCheck['secrets'] = { present: [], missing: [], optionalUnset: [] };

    if (!spec.forceHttps) {
      warnings.push('Fly.io http_service.force_https is false: enable force_https = true for production TLS enforcement.');
    }
    if (spec.minMachinesRunning < 1) {
      warnings.push(
        `Fly.io min_machines_running is ${spec.minMachinesRunning}: set min_machines_running >= 1 so scheduled jobs and SSE streams stay warm.`,
      );
    }
    const drain = Number(spec.vars.MISTRI_DRAIN_DELAY ?? 0);
    const grace = Number(spec.vars.MISTRI_SHUTDOWN_GRACE ?? 10);
    if (!Number.isFinite(drain) || !Number.isFinite(grace) || drain + grace >= spec.killTimeoutSeconds) {
      refusals.push(
        `Fly.io kill_timeout is ${spec.killTimeoutSeconds}s, but MISTRI_DRAIN_DELAY (${drain}s) + MISTRI_SHUTDOWN_GRACE (${grace}s) >= kill_timeout.`,
      );
    }

    const listed = await exec('flyctl', ['secrets', 'list', '--app', spec.app, '--json'], { cwd: flags.dir });
    if (listed.code !== 0) {
      refusals.push(
        `flyctl secrets list failed, so Fly.io secrets cannot be compared: ${listed.stderr.trim().split('\n')[0] || `exit ${listed.code}`}`,
      );
    } else {
      let held: Set<string>;
      try {
        const items = JSON.parse(listed.stdout) as Array<{ Name?: string; name?: string }>;
        held = new Set(items.map((item) => item.Name ?? item.name ?? '').filter(Boolean));
      } catch {
        held = new Set();
        refusals.push('flyctl secrets list did not answer JSON, so Fly.io secrets cannot be compared.');
      }
      for (const name of config.secrets) (held.has(name) ? secrets.present : secrets.missing).push(name);
      for (const name of config.optionalSecrets ?? []) {
        if (config.secrets.includes(name)) continue;
        if (!held.has(name)) secrets.optionalUnset.push(name);
      }
      for (const name of secrets.missing) {
        refusals.push(`the secret ${name} is not set on Fly.io app ${spec.app}: fly secrets set ${name}=... --app ${spec.app}`);
      }
      if (descriptor.serverTiming && !held.has('MISTRI_SERVER_TIMING_TOKEN')) {
        warnings.push('Server-Timing is on with no MISTRI_SERVER_TIMING_TOKEN secret, so its process entry is public.');
      }
    }
    return { secrets, refusals, warnings };
  },

  async push(runner, descriptor, _config, flags, context) {
    const spec = descriptor.meta.spec as FlySpec;
    const exec = execOrFail(runner);
    runner.say(`flyctl deploy (${spec.app})...`);
    const deployed = await exec(
      'flyctl',
      ['deploy', '--config', join(flags.dir, FLY_TOML_FILE), '--app', spec.app, '--env', `MISTRI_DEPLOY_ID=${context.deployId}`, '--yes'],
      { cwd: flags.dir, stream: true },
    );
    if (deployed.code !== 0) {
      return {
        ok: false,
        error: `flyctl deploy exited ${deployed.code}: ${deployed.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    const version = /\b(?:release|version)\s+v?(\d+)\b/i.exec(deployed.stdout)?.[1] ?? null;
    return {
      ok: true,
      version: version ? `v${version}` : null,
      servingPhrase: `Fly.io app ${spec.app} release ${version ? `v${version}` : '(version not read)'} is serving.`,
    };
  },

  async roll(runner, descriptor, expected, _flags, options) {
    const started = runner.now();
    let saw = 'nothing yet';
    for (;;) {
      const elapsed = runner.now() - started;
      if (elapsed >= options.timeoutMs) return { ok: false, saw };
      const reading = seen(await runner.http(`${descriptor.url}/readyz`));
      saw = reading.saw;
      if (reading.match?.deploy === expected.deployId && reading.match.build === expected.buildId) {
        const secs = Math.round((runner.now() - started) / 1000);
        runner.say(`  verified: deploy ${expected.deployId.slice(0, 8)} build ${expected.buildId} (${secs}s)`);
        return { ok: true };
      }
      await runner.sleep(POLL_MS);
    }
  },

  async rollback(runner, descriptor, targetRow, flags) {
    const spec = descriptor.meta.spec as FlySpec;
    const exec = execOrFail(runner);
    const rolled = await exec('flyctl', ['releases', 'rollback', targetRow.workerVersion!, '--app', spec.app, '--yes'], {
      cwd: flags.dir,
    });
    if (rolled.code !== 0) {
      return {
        ok: false,
        error: `flyctl releases rollback exited ${rolled.code}: ${rolled.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    return { ok: true };
  },

  async listDeployments(runner, descriptor, flags) {
    const spec = descriptor.meta.spec as FlySpec;
    const exec = execOrFail(runner);
    const lines = [`Fly.io (${spec.app}, newest 5 releases):`];
    const listed = await exec('flyctl', ['releases', 'list', '--app', spec.app, '--json'], { cwd: flags.dir });
    if (listed.code !== 0) {
      lines.push(`  could not list: ${listed.stderr.trim().split('\n')[0] || `exit ${listed.code}`}`);
      return lines;
    }
    try {
      const releases = JSON.parse(listed.stdout) as Array<{
        Version?: number;
        Status?: string;
        CreatedAt?: string;
        Description?: string;
      }>;
      if (!releases.length) lines.push('  none');
      releases.slice(0, 5).forEach((rel, index) => {
        lines.push(
          `  ${rel.CreatedAt ?? ''}  v${rel.Version ?? '-'}  ${rel.Status ?? ''}  ${rel.Description ?? ''}${index === 0 ? '  (latest)' : ''}`.trimEnd(),
        );
      });
    } catch {
      lines.push('  could not parse flyctl releases output');
    }
    return lines;
  },

  async logs(runner, descriptor, flags) {
    const spec = descriptor.meta.spec as FlySpec;
    const exec = execOrFail(runner);
    return (await exec('flyctl', ['logs', '--app', spec.app], { cwd: flags.dir, inherit: true })).code;
  },
};
