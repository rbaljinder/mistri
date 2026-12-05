/**
 * AWS ECS Fargate target adapter (`mistri deploy init ecs`).
 *
 * Scaffolds `deploy/ecs/` (`mistri-deploy.json`, `ecs.json`, `task-definition.template.json`) with Mistri's
 * ECS Fargate defaults:
 *   - Graviton `ARM64` (configurable to `X86_64`), `awsvpc` network mode, `FARGATE` compatibility
 *   - `stopTimeout: 30` with `MISTRI_DRAIN_DELAY=0`, `MISTRI_SHUTDOWN_GRACE=20` (`drain + grace < stopTimeout`)
 *   - `MISTRI_TRUST_PROXY` configured for the VPC/ALB CIDR (e.g. `10.0.0.0/16`)
 *   - Optional `taskRoleArn` for S3 bucket access without static IAM keys
 *   - Secrets Manager secrets verified by name via `aws secretsmanager list-secrets` (never read)
 *   - ECR login (when image is on `*.dkr.ecr.*.amazonaws.com`), `docker buildx build --push`,
 *     `aws ecs register-task-definition`, and `aws ecs update-service`
 *   - Rollout polls `aws ecs describe-services` + `/readyz` and fast-fails on `rolloutState: "FAILED"`
 *   - Rollback via `aws ecs update-service --task-definition <previous-arn>`
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { CONFIG_FILE, secureOrLocal } from '../config.js';
import { slugName, targetEnvNeeds } from '../init.js';
import { seen } from '../probe.js';
import type { DeployConfig, DeployRunner } from '../types.js';
import type { DeployTargetAdapter, TargetDescriptor, TargetInitRequest, TargetPlanCheck } from './types.js';

const POLL_MS = 5_000;
const ECS_FILE = 'ecs.json';
const TASKDEF_FILE = 'task-definition.template.json';

/** Valid AWS Fargate CPU -> allowed memory (MiB) ranges. */
const FARGATE_MEMORY: Readonly<Record<number, { min: number; max: number; step: number }>> = {
  256: { min: 512, max: 2048, step: 512 },
  512: { min: 1024, max: 4096, step: 1024 },
  1024: { min: 2048, max: 8192, step: 1024 },
  2048: { min: 4096, max: 16384, step: 1024 },
  4096: { min: 8192, max: 30720, step: 1024 },
};

interface EcsSpec {
  cluster: string;
  service: string;
  family: string;
  region: string;
  /** ECR repository URI without tag, e.g. `123456789012.dkr.ecr.us-east-1.amazonaws.com/app`. */
  image: string;
  /** Public https:// URL behind ALB/CloudFront where `/readyz` is verified. */
  url: string;
  arch: 'ARM64' | 'X86_64';
  cpu: string;
  memory: string;
  desiredCount: number;
  stopTimeout: number;
  containerName: string;
  containerPort: number;
  executionRoleArn: string;
  taskRoleArn?: string;
  /** Prefix prepended to Secrets Manager secret names (e.g. `prod/app/`). */
  secretPrefix?: string;
  logGroup: string;
  vars: Record<string, string>;
}

function readEcsSpec(dir: string): EcsSpec {
  const file = join(dir, ECS_FILE);
  if (!existsSync(file)) throw new Error(`${file} does not exist. Write it with: mistri deploy init ecs`);
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<EcsSpec>;
  if (!raw.cluster || !raw.service || !raw.family || !raw.region || !raw.image) {
    throw new Error(`${file} needs "cluster", "service", "family", "region", and "image".`);
  }
  const url = raw.url ?? raw.vars?.MISTRI_PUBLIC_URL;
  if (!url) throw new Error(`${file} has no "url" or vars.MISTRI_PUBLIC_URL to verify the deploy at.`);
  if (!secureOrLocal(url)) {
    throw new Error(`${file} has url ${JSON.stringify(url)}; ECS verification requires https:// (http:// only for localhost).`);
  }
  return {
    cluster: raw.cluster,
    service: raw.service,
    family: raw.family,
    region: raw.region,
    image: raw.image.replace(/:[^/]+$/, ''),
    url: url.replace(/\/+$/, ''),
    arch: raw.arch === 'X86_64' ? 'X86_64' : 'ARM64',
    cpu: String(raw.cpu ?? '512'),
    memory: String(raw.memory ?? '1024'),
    desiredCount: typeof raw.desiredCount === 'number' ? raw.desiredCount : 1,
    stopTimeout: typeof raw.stopTimeout === 'number' ? raw.stopTimeout : 30,
    containerName: raw.containerName ?? 'app',
    containerPort: typeof raw.containerPort === 'number' ? raw.containerPort : 4111,
    executionRoleArn: raw.executionRoleArn ?? 'arn:aws:iam::YOUR_AWS_ACCOUNT_ID:role/ecsTaskExecutionRole',
    ...(raw.taskRoleArn ? { taskRoleArn: raw.taskRoleArn } : {}),
    secretPrefix: raw.secretPrefix ?? '',
    logGroup: raw.logGroup ?? `/ecs/${raw.service}`,
    vars: raw.vars ?? {},
  };
}

function validFargateSizing(cpu: number, memory: number): boolean {
  const range = FARGATE_MEMORY[cpu];
  if (!range) return false;
  if (cpu === 256) return [512, 1024, 2048].includes(memory);
  return memory >= range.min && memory <= range.max && (memory - range.min) % range.step === 0;
}

function execOrFail(runner: DeployRunner) {
  if (!runner.exec) throw new Error('This runner does not support external commands (docker/aws).');
  return runner.exec.bind(runner);
}

function buildTaskDefinitionTemplate(spec: EcsSpec, secrets: readonly string[]): Record<string, unknown> {
  const prefix = spec.secretPrefix ?? '';
  return {
    family: spec.family,
    networkMode: 'awsvpc',
    requiresCompatibilities: ['FARGATE'],
    cpu: spec.cpu,
    memory: spec.memory,
    executionRoleArn: spec.executionRoleArn,
    ...(spec.taskRoleArn ? { taskRoleArn: spec.taskRoleArn } : {}),
    runtimePlatform: {
      cpuArchitecture: spec.arch,
      operatingSystemFamily: 'LINUX',
    },
    containerDefinitions: [
      {
        name: spec.containerName,
        image: `${spec.image}:latest`,
        essential: true,
        stopTimeout: spec.stopTimeout,
        portMappings: [{ containerPort: spec.containerPort, protocol: 'tcp' }],
        environment: Object.entries(spec.vars).map(([name, value]) => ({ name, value })),
        secrets: secrets.map((name) => ({
          name,
          valueFrom: `arn:aws:secretsmanager:${spec.region}:YOUR_AWS_ACCOUNT_ID:secret:${prefix}${name}`,
        })),
        healthCheck: {
          command: [
            'CMD-SHELL',
            `node -e "fetch('http://127.0.0.1:${spec.containerPort}'+(process.env.MISTRI_BASE_PATH||'')+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`,
          ],
          interval: 15,
          timeout: 5,
          retries: 3,
          startPeriod: 30,
        },
        logConfiguration: {
          logDriver: 'awslogs',
          options: {
            'awslogs-group': spec.logGroup,
            'awslogs-region': spec.region,
            'awslogs-stream-prefix': 'ecs',
          },
        },
      },
    ],
  };
}

function renderTaskDefinition(
  dir: string,
  spec: EcsSpec,
  imageRef: string,
  deployId: string,
  secrets: readonly string[],
  resolvedSecretArns?: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const templatePath = join(dir, TASKDEF_FILE);
  const base = existsSync(templatePath)
    ? (JSON.parse(readFileSync(templatePath, 'utf8')) as Record<string, unknown>)
    : buildTaskDefinitionTemplate(spec, secrets);
  base.family = spec.family;
  base.cpu = spec.cpu;
  base.memory = spec.memory;
  base.executionRoleArn = spec.executionRoleArn;
  if (spec.taskRoleArn) base.taskRoleArn = spec.taskRoleArn;
  base.runtimePlatform = {
    ...(typeof base.runtimePlatform === 'object' && base.runtimePlatform !== null ? (base.runtimePlatform as Record<string, unknown>) : {}),
    cpuArchitecture: spec.arch,
    operatingSystemFamily: 'LINUX',
  };
  const containers = Array.isArray(base.containerDefinitions) ? (base.containerDefinitions as Array<Record<string, unknown>>) : [];
  const primary = containers.find((c) => c.name === spec.containerName) ?? containers[0];
  if (primary) {
    primary.image = imageRef;
    primary.stopTimeout = spec.stopTimeout;
    const envMap = new Map<string, string>();
    if (Array.isArray(primary.environment)) {
      for (const entry of primary.environment as Array<{ name: string; value: string }>) {
        if (entry?.name) envMap.set(entry.name, entry.value);
      }
    }
    for (const [name, value] of Object.entries(spec.vars)) envMap.set(name, value);
    envMap.set('MISTRI_DEPLOY_ID', deployId);
    primary.environment = [...envMap.entries()].map(([name, value]) => ({ name, value }));

    const secretMap = new Map<string, string>();
    if (Array.isArray(primary.secrets)) {
      for (const entry of primary.secrets as Array<{ name: string; valueFrom: string }>) {
        if (entry?.name && entry.valueFrom && !entry.valueFrom.includes('YOUR_AWS_ACCOUNT_ID')) {
          secretMap.set(entry.name, entry.valueFrom);
        }
      }
    }
    const prefix = spec.secretPrefix ?? '';
    for (const name of secrets) {
      const resolvedArn = resolvedSecretArns?.[name];
      if (resolvedArn) {
        secretMap.set(name, resolvedArn);
      } else if (!secretMap.has(name)) {
        secretMap.set(name, `arn:aws:secretsmanager:${spec.region}:YOUR_AWS_ACCOUNT_ID:secret:${prefix}${name}`);
      }
    }
    primary.secrets = [...secretMap.entries()].map(([name, valueFrom]) => ({ name, valueFrom }));
  }
  return base;
}

export const ecsAdapter: DeployTargetAdapter = {
  name: 'ecs',
  label: 'AWS ECS Fargate',
  defaultDir: 'deploy/ecs',
  versionLabel: 'ECS task definition',

  initFiles(request: TargetInitRequest) {
    const { dir } = request;
    const name = slugName(request.appName ?? basename(resolve(request.app)));
    const { secrets, optionalSecrets } = targetEnvNeeds(request.configText, request.sourceTexts);
    const { dir: _dir, configText: _text, sourceTexts: _sources, appName: _name, force: _force, profiled = [], ...build } = request;
    const deployConfig: Partial<DeployConfig> = { target: 'ecs', ...build, secrets, optionalSecrets };
    for (const key of profiled) delete deployConfig[key];
    const spec: EcsSpec = {
      cluster: `${name}-cluster`,
      service: name,
      family: name,
      region: 'us-east-1',
      image: `YOUR_AWS_ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com/${name}`,
      url: 'https://app.example.com',
      arch: 'ARM64',
      cpu: '512',
      memory: '1024',
      desiredCount: 1,
      stopTimeout: 30,
      containerName: 'app',
      containerPort: 4111,
      executionRoleArn: 'arn:aws:iam::YOUR_AWS_ACCOUNT_ID:role/ecsTaskExecutionRole',
      taskRoleArn: `arn:aws:iam::YOUR_AWS_ACCOUNT_ID:role/${name}-task-role`,
      secretPrefix: `${name}/`,
      logGroup: `/ecs/${name}`,
      vars: {
        MISTRI_PUBLIC_URL: 'https://app.example.com',
        MISTRI_ALLOWED_HOSTS: 'app.example.com',
        MISTRI_TRUST_PROXY: '10.0.0.0/16',
        MISTRI_DRAIN_DELAY: '0',
        MISTRI_SHUTDOWN_GRACE: '20',
      },
    };
    return [
      { path: join(dir, CONFIG_FILE), content: `${JSON.stringify(deployConfig, null, 2)}\n` },
      { path: join(dir, ECS_FILE), content: `${JSON.stringify(spec, null, 2)}\n` },
      { path: join(dir, TASKDEF_FILE), content: `${JSON.stringify(buildTaskDefinitionTemplate(spec, secrets), null, 2)}\n` },
    ];
  },

  initNextSteps(dir: string, secrets: readonly string[]) {
    return (
      `\nNext: fill in your AWS account id, ECR image, roles, and ALB url in ${join(dir, ECS_FILE)} and ${join(dir, TASKDEF_FILE)},` +
      ` create Secrets Manager entries (${secrets.join(', ')}), then run \`mistri deploy --target ecs --dry-run\`.` +
      `\nNothing was created on AWS.`
    );
  },

  describe(dir: string): TargetDescriptor {
    const spec = readEcsSpec(dir);
    return {
      target: 'ecs',
      label: 'AWS ECS Fargate',
      name: `${spec.cluster}/${spec.service}`,
      url: spec.url,
      capacity: `${spec.cpu} CPU / ${spec.memory} MiB ${spec.arch}, desired ${spec.desiredCount} (${spec.region})`,
      serverTiming: spec.vars.MISTRI_SERVER_TIMING === '1',
      meta: { spec },
    };
  },

  async checkPlan(runner, descriptor, config, flags): Promise<TargetPlanCheck> {
    const spec = descriptor.meta.spec as EcsSpec;
    const exec = execOrFail(runner);
    const refusals: string[] = [];
    const warnings: string[] = [];
    const secrets: TargetPlanCheck['secrets'] = { present: [], missing: [], optionalUnset: [] };

    if (
      spec.image.includes('YOUR_AWS_ACCOUNT_ID') ||
      spec.executionRoleArn.includes('YOUR_AWS_ACCOUNT_ID') ||
      Boolean(spec.taskRoleArn?.includes('YOUR_AWS_ACCOUNT_ID'))
    ) {
      refusals.push(`${join(flags.dir, ECS_FILE)} still contains the placeholder YOUR_AWS_ACCOUNT_ID.`);
    }
    const cpuNum = Number(spec.cpu);
    const memNum = Number(spec.memory);
    if (!validFargateSizing(cpuNum, memNum)) {
      refusals.push(`ECS Fargate cpu=${spec.cpu} / memory=${spec.memory} MiB is not a valid Fargate size combination.`);
    }
    if (spec.desiredCount < 1) {
      refusals.push(`ECS desiredCount is ${spec.desiredCount}: set desiredCount >= 1.`);
    }
    if (!Number.isInteger(spec.stopTimeout) || spec.stopTimeout < 2 || spec.stopTimeout > 120) {
      refusals.push(`ECS Fargate stopTimeout (${spec.stopTimeout}s) must be an integer between 2 and 120 seconds.`);
    }
    if (!spec.vars.MISTRI_TRUST_PROXY && !spec.vars.MISTRI_TRUST_PROXY_HOPS && spec.vars.MISTRI_TRUST_PROXY_CLOUDFLARE !== '1') {
      warnings.push(
        'ECS vars do not set MISTRI_TRUST_PROXY (VPC/ALB CIDR); rate limits and audit IPs will see the ALB instead of visitors.',
      );
    }
    const drain = Number(spec.vars.MISTRI_DRAIN_DELAY ?? 0);
    const grace = Number(spec.vars.MISTRI_SHUTDOWN_GRACE ?? 10);
    if (!Number.isFinite(drain) || !Number.isFinite(grace) || drain + grace >= spec.stopTimeout) {
      refusals.push(
        `ECS container stopTimeout is ${spec.stopTimeout}s, but MISTRI_DRAIN_DELAY (${drain}s) + MISTRI_SHUTDOWN_GRACE (${grace}s) >= stopTimeout. Raise stopTimeout or lower drain/grace.`,
      );
    }

    const listed = await exec('aws', ['secretsmanager', 'list-secrets', '--region', spec.region, '--output', 'json'], { cwd: flags.dir });
    if (listed.code !== 0) {
      refusals.push(
        `aws secretsmanager list-secrets failed, so Secrets Manager entries cannot be compared: ${listed.stderr.trim().split('\n')[0] || `exit ${listed.code}`}`,
      );
    } else {
      const heldArns = new Map<string, string>();
      try {
        const body = JSON.parse(listed.stdout) as { SecretList?: Array<{ Name?: string; ARN?: string }> };
        for (const item of body.SecretList ?? []) {
          if (item.Name) heldArns.set(item.Name, item.ARN ?? '');
        }
      } catch {
        refusals.push('aws secretsmanager list-secrets did not answer JSON, so Secrets Manager entries cannot be compared.');
      }
      const prefix = spec.secretPrefix ?? '';
      const secretArns: Record<string, string> = {};
      const presentOptionalSecrets: string[] = [];
      for (const name of config.secrets) {
        const fullName = `${prefix}${name}`;
        if (heldArns.has(fullName)) {
          secrets.present.push(name);
          const arn = heldArns.get(fullName);
          if (arn) secretArns[name] = arn;
        } else {
          secrets.missing.push(name);
        }
      }
      for (const name of config.optionalSecrets ?? []) {
        if (config.secrets.includes(name)) continue;
        const fullName = `${prefix}${name}`;
        if (heldArns.has(fullName)) {
          presentOptionalSecrets.push(name);
          const arn = heldArns.get(fullName);
          if (arn) secretArns[name] = arn;
        } else {
          secrets.optionalUnset.push(name);
        }
      }
      descriptor.meta.secretArns = secretArns;
      descriptor.meta.presentOptionalSecrets = presentOptionalSecrets;
      for (const name of secrets.missing) {
        refusals.push(
          `the secret ${prefix}${name} is not in AWS Secrets Manager (${spec.region}): aws secretsmanager create-secret --name ${prefix}${name} --region ${spec.region} --secret-string ...`,
        );
      }
      if (descriptor.serverTiming && !heldArns.has(`${prefix}MISTRI_SERVER_TIMING_TOKEN`)) {
        warnings.push('Server-Timing is on with no MISTRI_SERVER_TIMING_TOKEN secret, so its process entry is public.');
      }
    }
    return { secrets, refusals, warnings };
  },

  async push(runner, descriptor, config, flags, context) {
    const spec = descriptor.meta.spec as EcsSpec;
    const exec = execOrFail(runner);
    const tag = context.gitSha?.slice(0, 12) ?? context.deployId.slice(0, 12);
    const imageRef = `${spec.image}:${tag}`;
    const platform = spec.arch === 'ARM64' ? 'linux/arm64' : 'linux/amd64';

    /* Log into ECR when pushing to an Amazon ECR repository. */
    const ecrRegistry = spec.image.split('/')[0];
    if (/\.dkr\.ecr\.[^.]+\.amazonaws\.com$/i.test(ecrRegistry)) {
      const pw = await exec('aws', ['ecr', 'get-login-password', '--region', spec.region], { cwd: flags.dir });
      if (pw.code !== 0) {
        return {
          ok: false,
          error: `aws ecr get-login-password exited ${pw.code}: ${pw.stderr.trim().split('\n').pop() ?? ''}`,
        };
      }
      const login = await exec('docker', ['login', '--username', 'AWS', '--password-stdin', ecrRegistry], {
        cwd: flags.dir,
        stdin: pw.stdout.trim(),
      });
      if (login.code !== 0) {
        return {
          ok: false,
          error: `docker login to ${ecrRegistry} exited ${login.code}: ${login.stderr.trim().split('\n').pop() ?? ''}`,
        };
      }
    }

    runner.say(`Building and pushing ${imageRef} (${platform})...`);
    const built = await exec('docker', ['buildx', 'build', '--platform', platform, '-t', imageRef, '--push', '.'], {
      cwd: process.cwd(),
      stream: true,
    });
    if (built.code !== 0) {
      return {
        ok: false,
        error: `docker buildx build exited ${built.code}: ${built.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }

    const optionalPresent = Array.isArray(descriptor.meta.presentOptionalSecrets)
      ? (descriptor.meta.presentOptionalSecrets as string[])
      : [];
    const boundSecrets = [...new Set([...config.secrets, ...optionalPresent])];
    const resolvedSecretArns =
      typeof descriptor.meta.secretArns === 'object' && descriptor.meta.secretArns !== null
        ? (descriptor.meta.secretArns as Record<string, string>)
        : undefined;
    const taskDef = renderTaskDefinition(flags.dir, spec, imageRef, context.deployId, boundSecrets, resolvedSecretArns);
    runner.say(`Registering ECS task definition (${spec.family})...`);
    const registered = await exec(
      'aws',
      ['ecs', 'register-task-definition', '--region', spec.region, '--cli-input-json', JSON.stringify(taskDef), '--output', 'json'],
      { cwd: flags.dir },
    );
    if (registered.code !== 0) {
      return {
        ok: false,
        error: `aws ecs register-task-definition exited ${registered.code}: ${registered.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    let taskDefArn: string | null = null;
    try {
      const body = JSON.parse(registered.stdout) as { taskDefinition?: { taskDefinitionArn?: string } };
      taskDefArn = body.taskDefinition?.taskDefinitionArn ?? null;
    } catch {
      taskDefArn = null;
    }
    if (!taskDefArn) {
      return { ok: false, error: 'aws ecs register-task-definition returned no taskDefinitionArn.' };
    }

    runner.say(`Updating ECS service ${spec.cluster}/${spec.service}...`);
    const updated = await exec(
      'aws',
      [
        'ecs',
        'update-service',
        '--cluster',
        spec.cluster,
        '--service',
        spec.service,
        '--task-definition',
        taskDefArn,
        '--region',
        spec.region,
        '--output',
        'json',
      ],
      { cwd: flags.dir },
    );
    if (updated.code !== 0) {
      return {
        ok: false,
        error: `aws ecs update-service exited ${updated.code}: ${updated.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    return {
      ok: true,
      version: taskDefArn,
      servingPhrase: `ECS service ${spec.service} is rolling to ${taskDefArn}.`,
    };
  },

  async roll(runner, descriptor, expected, flags, options) {
    const spec = descriptor.meta.spec as EcsSpec;
    const exec = execOrFail(runner);
    const started = runner.now();
    let saw = 'nothing yet';
    for (;;) {
      const elapsed = runner.now() - started;
      if (elapsed >= options.timeoutMs) return { ok: false, saw };

      /* Check ECS deployment circuit breaker state and multi-task completion so rollouts neither hang nor finish early. */
      let rolloutStillInProgress = false;
      const described = await exec(
        'aws',
        ['ecs', 'describe-services', '--cluster', spec.cluster, '--services', spec.service, '--region', spec.region, '--output', 'json'],
        { cwd: flags.dir },
      );
      if (described.code === 0) {
        try {
          const parsed = JSON.parse(described.stdout) as {
            services?: Array<{
              deployments?: Array<{
                status?: string;
                rolloutState?: string;
                rolloutStateReason?: string;
                runningCount?: number;
                desiredCount?: number;
              }>;
            }>;
          };
          const deployments = parsed.services?.[0]?.deployments ?? [];
          const primary = deployments.find((d) => d.status === 'PRIMARY');
          if (primary?.rolloutState === 'FAILED') {
            return {
              ok: false,
              saw: `ECS deployment rollout FAILED (${primary.rolloutStateReason ?? 'circuit breaker triggered'})`,
            };
          }
          const hasOldDeployment = deployments.some((d) => d.status === 'ACTIVE');
          if (
            primary &&
            primary.rolloutState === 'IN_PROGRESS' &&
            (spec.desiredCount > 1 || hasOldDeployment || (primary.runningCount ?? 0) < (primary.desiredCount ?? spec.desiredCount))
          ) {
            rolloutStillInProgress = true;
          }
        } catch {
          // Ignore transient parse issues; continue polling /readyz.
        }
      }

      const reading = seen(await runner.http(`${descriptor.url}/readyz`));
      saw = rolloutStillInProgress ? `${reading.saw} (ECS rollout IN_PROGRESS)` : reading.saw;
      if (!rolloutStillInProgress && reading.match?.deploy === expected.deployId && reading.match.build === expected.buildId) {
        const secs = Math.round((runner.now() - started) / 1000);
        runner.say(`  verified: deploy ${expected.deployId.slice(0, 8)} build ${expected.buildId} (${secs}s)`);
        return { ok: true };
      }
      await runner.sleep(POLL_MS);
    }
  },

  async rollback(runner, descriptor, targetRow, flags) {
    const spec = descriptor.meta.spec as EcsSpec;
    const exec = execOrFail(runner);
    const updated = await exec(
      'aws',
      [
        'ecs',
        'update-service',
        '--cluster',
        spec.cluster,
        '--service',
        spec.service,
        '--task-definition',
        targetRow.workerVersion!,
        '--region',
        spec.region,
        '--output',
        'json',
      ],
      { cwd: flags.dir },
    );
    if (updated.code !== 0) {
      return {
        ok: false,
        error: `aws ecs update-service exited ${updated.code}: ${updated.stderr.trim().split('\n').pop() ?? ''}`,
      };
    }
    return { ok: true };
  },

  async listDeployments(runner, descriptor, flags) {
    const spec = descriptor.meta.spec as EcsSpec;
    const exec = execOrFail(runner);
    const lines = [`AWS ECS Fargate (${spec.cluster}/${spec.service}):`];
    const described = await exec(
      'aws',
      ['ecs', 'describe-services', '--cluster', spec.cluster, '--services', spec.service, '--region', spec.region, '--output', 'json'],
      { cwd: flags.dir },
    );
    if (described.code !== 0) {
      lines.push(`  could not list: ${described.stderr.trim().split('\n')[0] || `exit ${described.code}`}`);
      return lines;
    }
    try {
      const parsed = JSON.parse(described.stdout) as {
        services?: Array<{
          deployments?: Array<{
            status?: string;
            taskDefinition?: string;
            runningCount?: number;
            desiredCount?: number;
            rolloutState?: string;
            updatedAt?: string;
          }>;
        }>;
      };
      const deployments = parsed.services?.[0]?.deployments ?? [];
      if (!deployments.length) lines.push('  none');
      for (const each of deployments) {
        const rev = (each.taskDefinition ?? '-').split('/').pop() ?? '-';
        lines.push(
          `  ${each.updatedAt ?? ''}  ${(each.status ?? '-').padEnd(8)}  ${rev}  ${each.runningCount ?? 0}/${each.desiredCount ?? 0}  ${each.rolloutState ?? ''}`.trimEnd(),
        );
      }
    } catch {
      lines.push('  could not parse aws ecs describe-services output');
    }
    return lines;
  },

  async logs(runner, descriptor, flags) {
    const spec = descriptor.meta.spec as EcsSpec;
    const exec = execOrFail(runner);
    return (
      await exec('aws', ['logs', 'tail', spec.logGroup, '--follow', '--region', spec.region], {
        cwd: flags.dir,
        inherit: true,
      })
    ).code;
  },
};
