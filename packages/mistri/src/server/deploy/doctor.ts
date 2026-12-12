/**
 * `mistri deploy doctor`: structured, non-destructive preflight verification across
 * Cloudflare Containers, Google Cloud Run, AWS ECS Fargate, Fly.io, and Kubernetes.
 *
 * Audits deploy config & multi-environment overlay validity, Dockerfile presence and
 * container hardening hints (non-root USER, HEALTHCHECK), required secret & environment
 * variable presence (strictly redacting all secret values), database URL / dialect validity
 * with an optional offline-safe reachability seam, target-specific contracts, and
 * `/readyz` + `/healthz` health probe contracts.
 *
 * Exit codes: 0 when all checks pass or warn only, 1 when any check fails, 2 on invalid args.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseJsonc, secureOrLocal } from './config.js';
import {
  databaseRefOf,
  findBaseDeployConfigFile,
  findPlaintextSecretEnvKeys,
  healthProbeOf,
  parseSafeJsonObject,
  redactDatabaseUrl,
  resolveEnvironmentOverlay,
} from './environments.js';
import { readConfigText, targetEnvNeeds } from './init.js';
import { FLY_TOML_FILE, parseFlyToml, type ParsedFlyToml } from './targets/fly.js';
import { detectTargetInDir, resolveDeployDir } from './targets/index.js';
import { inspectK8sYaml, K8S_MANIFESTS_FILE, K8S_SECRET_TEMPLATE_FILE, K8S_SPEC_FILE, type InspectedK8sManifests } from './targets/k8s.js';
import type { DeployConfig, DeployTargetName, Exec } from './types.js';
import { displayTargetName } from './workflow.js';

type DeployDoctorStatus = 'pass' | 'warn' | 'fail';

interface DeployDoctorCheck {
  readonly id: string;
  readonly status: DeployDoctorStatus;
  readonly message: string;
  readonly hint?: string;
}

interface DeployDoctorSummary {
  readonly total: number;
  readonly pass: number;
  readonly warn: number;
  readonly fail: number;
}

interface DeployDoctorReport {
  readonly ok: boolean;
  readonly target: 'cloudflare' | 'cloud-run' | 'ecs' | 'fly' | 'k8s';
  readonly environment: string | null;
  readonly checks: readonly DeployDoctorCheck[];
  readonly summary: DeployDoctorSummary;
}

export interface DeployDoctorOptions {
  readonly dir?: string;
  readonly dirExplicit?: boolean;
  readonly cwd?: string;
  readonly target?: DeployTargetName;
  readonly env?: string;
  readonly configPath?: string;
  readonly processEnv?: NodeJS.ProcessEnv;
  /** Optional injectable runner for CLI availability checks (`flyctl`, `kubectl`). */
  readonly exec?: (command: string, args: string[], options: { readonly cwd: string }) => Promise<Exec>;
  /** Optional seam for database reachability verification (offline/skipped by default when omitted). */
  readonly checkDatabaseReachable?: (target: {
    readonly dialect: 'postgres' | 'sqlite' | 'mysql' | 'mssql' | 'clickhouse' | 'duckdb';
    readonly redactedUrl: string;
  }) => Promise<{ readonly reachable: boolean; readonly detail?: string }>;
  /** Optional seam for live health endpoint check (offline contract check when omitted). */
  readonly checkHealthEndpoint?: (url: string) => Promise<{ readonly status: number; readonly body?: string } | { readonly error: string }>;
}

function defaultDoctorExec(command: string, args: string[], options: { readonly cwd: string }): Promise<Exec> {
  return new Promise((done) => {
    execFile(command, args, { cwd: options.cwd, timeout: 5_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      done({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: stdout ?? '',
        stderr: stderr || (error ? error.message : ''),
      });
    });
  });
}

const FARGATE_MEMORY: Readonly<Record<number, { min: number; max: number; step: number }>> = {
  256: { min: 512, max: 2048, step: 512 },
  512: { min: 1024, max: 4096, step: 1024 },
  1024: { min: 2048, max: 8192, step: 1024 },
  2048: { min: 4096, max: 16384, step: 1024 },
  4096: { min: 8192, max: 30720, step: 1024 },
};

const VALID_HEALTH_SUFFIX_RE = /^\/(?:[A-Za-z0-9._~/-]*\/)?(?:readyz|healthz)$/;
const K8S_MEMORY_RE = /^\d+(?:Mi|Gi|M|G)$/;
const ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validFargateSizing(cpu: number, memory: number): boolean {
  const range = FARGATE_MEMORY[cpu];
  if (!range) return false;
  if (cpu === 256) return [512, 1024, 2048].includes(memory);
  return memory >= range.min && memory <= range.max && (memory - range.min) % range.step === 0;
}

function isDeployConfigFilePath(filePath: string): boolean {
  const base = basename(filePath);
  if (base === 'mistri-deploy.json' || base === 'mistri.deploy.json' || /^mistri[.-]deploy\.[^/]+\.json$/.test(base)) {
    return true;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    return (
      !Object.hasOwn(parsed, 'connections') &&
      (Object.hasOwn(parsed, 'secrets') || Object.hasOwn(parsed, 'environments') || Object.hasOwn(parsed, 'target'))
    );
  } catch {
    return false;
  }
}

interface ParsedWrangler {
  readonly file: string;
  readonly name?: string;
  readonly main?: string;
  readonly containerImage?: string;
  readonly containerContext?: string;
  readonly containerClass?: string;
  readonly hasDurableObjectBinding: boolean;
  readonly vars: Record<string, string>;
}

/** Parse either `wrangler.jsonc` or `wrangler.toml` for Cloudflare contract verification. */
function readWranglerConfig(dir: string): { parsed?: ParsedWrangler; error?: string } {
  const jsoncPath = join(dir, 'wrangler.jsonc');
  const tomlPath = join(dir, 'wrangler.toml');
  if (existsSync(jsoncPath)) {
    try {
      const raw = parseJsonc(readFileSync(jsoncPath, 'utf8')) as {
        name?: string;
        main?: string;
        vars?: Record<string, string>;
        containers?: Array<{ image?: string; image_build_context?: string; class_name?: string }>;
        durable_objects?: { bindings?: Array<{ name?: string; class_name?: string }> };
      };
      const container = raw.containers?.[0];
      const bindings = raw.durable_objects?.bindings ?? [];
      return {
        parsed: {
          file: jsoncPath,
          name: typeof raw.name === 'string' ? raw.name : undefined,
          main: typeof raw.main === 'string' ? raw.main : undefined,
          containerImage: typeof container?.image === 'string' ? container.image : undefined,
          containerContext: typeof container?.image_build_context === 'string' ? container.image_build_context : undefined,
          containerClass: typeof container?.class_name === 'string' ? container.class_name : undefined,
          hasDurableObjectBinding: bindings.some((b) => typeof b?.name === 'string' && typeof b?.class_name === 'string'),
          vars: raw.vars && typeof raw.vars === 'object' ? { ...raw.vars } : {},
        },
      };
    } catch (error) {
      return { error: `failed to parse ${jsoncPath}: ${(error as Error).message}` };
    }
  }
  if (existsSync(tomlPath)) {
    try {
      const text = readFileSync(tomlPath, 'utf8');
      let section = '';
      let name: string | undefined;
      let main: string | undefined;
      let containerImage: string | undefined;
      let containerContext: string | undefined;
      let containerClass: string | undefined;
      let hasDurableObjectBinding = false;
      const vars: Record<string, string> = {};
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const header = /^\[\[?([^\]]+)\]?\]$/.exec(line);
        if (header) {
          section = header[1]!.trim();
          continue;
        }
        const kv = /^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"$/.exec(line) ?? /^([A-Za-z0-9_.-]+)\s*=\s*'([^']*)'$/.exec(line);
        if (!kv) continue;
        const [, key, val] = kv;
        if (!section) {
          if (key === 'name') name = val;
          else if (key === 'main') main = val;
        } else if (section === 'vars') {
          vars[key!] = val!;
        } else if (section === 'containers') {
          if (key === 'image') containerImage = val;
          else if (key === 'image_build_context') containerContext = val;
          else if (key === 'class_name') containerClass = val;
        } else if (section === 'durable_objects.bindings') {
          if (key === 'name' || key === 'class_name') hasDurableObjectBinding = true;
        }
      }
      return {
        parsed: {
          file: tomlPath,
          name,
          main,
          containerImage,
          containerContext,
          containerClass,
          hasDurableObjectBinding,
          vars,
        },
      };
    } catch (error) {
      return { error: `failed to parse ${tomlPath}: ${(error as Error).message}` };
    }
  }
  return {};
}

function expandEnvRefs(text: string, env: NodeJS.ProcessEnv): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, key: string) => {
    const val = env[key];
    return typeof val === 'string' && val.length > 0 ? val : match;
  });
}

function extractMistriJsonDbUrl(configText: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (!configText) return undefined;
  try {
    const parsed = JSON.parse(configText) as { connections?: unknown };
    if (Array.isArray(parsed.connections)) {
      for (const item of parsed.connections) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        if (typeof obj.kind === 'string' && obj.kind !== 'database') continue;
        if (typeof obj.url === 'string' && obj.url.trim()) return expandEnvRefs(obj.url.trim(), env);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isValidHealthProbePath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed.startsWith('/')) return false;
  if (/\s|\?|#/.test(trimmed)) return false;
  return VALID_HEALTH_SUFFIX_RE.test(trimmed);
}

/**
 * Execute non-destructive deployment preflight checks for Cloudflare, Cloud Run, or ECS,
 * returning a structured JSON-serializable report with zero leaked secret values.
 */
export async function runDeployDoctor(options: DeployDoctorOptions = {}): Promise<DeployDoctorReport> {
  const cwd = options.cwd ?? process.cwd();
  const processEnv = options.processEnv ?? process.env;
  const checks: DeployDoctorCheck[] = [];
  const add = (id: string, status: DeployDoctorStatus, message: string, hint?: string) => {
    checks.push(Object.freeze({ id, status, message, ...(hint ? { hint } : {}) }));
  };

  let explicitDeployFile: string | undefined;
  let appConfigFile: string | undefined;
  if (options.configPath) {
    const resolvedCfg = resolve(cwd, options.configPath);
    if (isDeployConfigFilePath(resolvedCfg)) {
      explicitDeployFile = resolvedCfg;
    } else {
      appConfigFile = resolvedCfg;
    }
  }

  let deployDir: string;
  if (options.dirExplicit && options.dir) {
    deployDir = resolve(cwd, options.dir);
  } else if (explicitDeployFile) {
    deployDir = dirname(explicitDeployFile);
  } else if (options.target) {
    const targetDir = join(cwd, 'deploy', options.target);
    deployDir = existsSync(targetDir) ? targetDir : resolveDeployDir({ dir: join(cwd, 'deploy', options.target), target: options.target });
  } else if (findBaseDeployConfigFile(cwd)) {
    deployDir = cwd;
  } else {
    try {
      deployDir = resolveDeployDir({ dir: join(cwd, 'deploy', 'cloudflare'), dirExplicit: false });
    } catch {
      deployDir = join(cwd, 'deploy', 'cloudflare');
    }
  }

  let resolvedConfig: Partial<DeployConfig> | undefined;
  let resolvedTarget: DeployTargetName = options.target ?? detectTargetInDir(deployDir);
  let resolvedEnv: string | null = options.env ?? null;

  // 1. Config & environment overlay validity
  const baseDeployFile = explicitDeployFile ?? findBaseDeployConfigFile(deployDir);
  if (!baseDeployFile || !existsSync(baseDeployFile)) {
    add(
      'config.valid',
      'fail',
      `Deploy config file not found in ${deployDir}.`,
      `Run \`mistri deploy init ${displayTargetName(resolvedTarget)}\` or pass --config <path>.`,
    );
  } else {
    try {
      const raw = parseSafeJsonObject(readFileSync(baseDeployFile, 'utf8'), baseDeployFile);
      const overlay = resolveEnvironmentOverlay(raw, dirname(baseDeployFile), options.env, baseDeployFile);
      resolvedConfig = overlay.config;
      resolvedEnv = overlay.environment ?? null;
      if (!options.target && resolvedConfig.target) {
        resolvedTarget = resolvedConfig.target;
      }
      add(
        'config.valid',
        'pass',
        `Deploy config loaded (${basename(baseDeployFile)})${resolvedEnv ? ` with "${resolvedEnv}" overlay` : ''}.`,
      );
    } catch (error) {
      add(
        'config.valid',
        'fail',
        `Invalid deploy configuration: ${(error as Error).message}`,
        'Fix the deploy config JSON or environment overlay keys and retry.',
      );
    }
  }

  // Read target-specific files early so Dockerfile/health/secrets checks can inspect them too.
  const doctorExec = options.exec ?? defaultDoctorExec;
  let wranglerInfo: ParsedWrangler | undefined;
  let cloudrunSpec: Record<string, unknown> | undefined;
  let ecsSpec: Record<string, unknown> | undefined;
  let ecsTaskDef: Record<string, unknown> | undefined;
  let flyInfo: ParsedFlyToml | undefined;
  let k8sSpec: Record<string, unknown> | undefined;
  let k8sInspected: InspectedK8sManifests | undefined;
  let publicUrl: string | undefined =
    resolvedConfig?.url ??
    (resolvedConfig?.domain ? `https://${resolvedConfig.domain.replace(/^https?:\/\//i, '')}` : undefined) ??
    (resolvedConfig?.host ? `https://${resolvedConfig.host.replace(/^https?:\/\//i, '')}` : undefined);

  if (resolvedTarget === 'cloudflare') {
    const read = readWranglerConfig(deployDir);
    if (read.error) {
      add('target.cloudflare.wrangler', 'fail', read.error, 'Fix syntax errors in wrangler.jsonc or wrangler.toml.');
    } else if (!read.parsed) {
      add(
        'target.cloudflare.wrangler',
        'fail',
        `Neither wrangler.jsonc nor wrangler.toml found in ${deployDir}.`,
        'Run `mistri deploy init cloudflare` to generate Cloudflare Worker & container bindings.',
      );
    } else {
      wranglerInfo = read.parsed;
      add('target.cloudflare.wrangler', 'pass', `Found ${basename(wranglerInfo.file)}.`);
      const problems: string[] = [];
      const workerName = resolvedConfig?.service ?? wranglerInfo.name;
      if (!workerName) problems.push('missing Worker "name"');
      if (!wranglerInfo.hasDurableObjectBinding) problems.push('missing Durable Object binding (durable_objects.bindings)');
      if (!wranglerInfo.containerImage && !resolvedConfig?.image) problems.push('missing container image declaration');
      const cfUrl = publicUrl ?? wranglerInfo.vars.MISTRI_PUBLIC_URL;
      publicUrl = cfUrl;
      if (!cfUrl) problems.push('missing MISTRI_PUBLIC_URL');
      else if (!secureOrLocal(cfUrl)) problems.push('MISTRI_PUBLIC_URL must use https:// (or localhost http://)');
      if (problems.length) {
        add(
          'target.cloudflare.contract',
          'fail',
          `Cloudflare contract invalid: ${problems.join('; ')}.`,
          'Ensure wrangler config declares name, containers[].image, durable_objects.bindings, and https:// MISTRI_PUBLIC_URL.',
        );
      } else {
        add('target.cloudflare.contract', 'pass', `Cloudflare Worker "${workerName}" bindings and container contract valid.`);
      }
    }
  } else if (resolvedTarget === 'cloudrun') {
    const specFile = join(deployDir, 'cloudrun.json');
    if (existsSync(specFile)) {
      try {
        cloudrunSpec = parseSafeJsonObject(readFileSync(specFile, 'utf8'), specFile);
      } catch (error) {
        add('target.cloudrun.spec', 'fail', `Invalid cloudrun.json: ${(error as Error).message}`);
      }
    } else if (!resolvedConfig?.service && !resolvedConfig?.region) {
      add(
        'target.cloudrun.spec',
        'fail',
        `cloudrun.json not found in ${deployDir}.`,
        'Run `mistri deploy init cloudrun` to scaffold Google Cloud Run deployment configuration.',
      );
    }

    if (cloudrunSpec || resolvedConfig) {
      const mergedVars = {
        ...((cloudrunSpec?.vars as Record<string, string> | undefined) ?? {}),
        ...(resolvedConfig?.env ?? resolvedConfig?.vars ?? {}),
      };
      const service = resolvedConfig?.service ?? (cloudrunSpec?.service as string | undefined);
      const project = resolvedConfig?.project ?? (cloudrunSpec?.project as string | undefined);
      const region = resolvedConfig?.region ?? (cloudrunSpec?.region as string | undefined);
      const image = resolvedConfig?.image ?? (cloudrunSpec?.image as string | undefined);
      const port = resolvedConfig?.port ?? (typeof cloudrunSpec?.port === 'number' ? cloudrunSpec.port : 4111);
      const cpu = resolvedConfig?.cpu ?? (cloudrunSpec?.cpu !== undefined ? String(cloudrunSpec.cpu) : '1');
      const memory = resolvedConfig?.memory ?? (cloudrunSpec?.memory !== undefined ? String(cloudrunSpec.memory) : '1Gi');
      const minInstances =
        resolvedConfig?.minInstances ??
        resolvedConfig?.minScale ??
        resolvedConfig?.replicas ??
        (typeof cloudrunSpec?.minInstances === 'number' ? cloudrunSpec.minInstances : 1);
      const maxInstances =
        resolvedConfig?.maxInstances ??
        resolvedConfig?.maxScale ??
        (typeof cloudrunSpec?.maxInstances === 'number' ? cloudrunSpec.maxInstances : Math.max(minInstances, 3));
      const crUrl = publicUrl ?? (cloudrunSpec?.url as string | undefined) ?? mergedVars.MISTRI_PUBLIC_URL;
      publicUrl = crUrl;

      const problems: string[] = [];
      if (!service) problems.push('missing service name');
      if (!region) problems.push('missing region');
      if (project === 'YOUR_GCP_PROJECT_ID' || image?.includes('YOUR_GCP_PROJECT_ID')) {
        problems.push('placeholder YOUR_GCP_PROJECT_ID must be replaced');
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`invalid port (${String(port)})`);
      if (!(Number(cpu) > 0)) problems.push(`invalid cpu (${cpu})`);
      if (!K8S_MEMORY_RE.test(memory)) problems.push(`invalid memory (${memory})`);
      if (minInstances < 1) problems.push(`minInstances (${minInstances}) must be >= 1`);
      if (maxInstances < minInstances) problems.push(`maxInstances (${maxInstances}) < minInstances (${minInstances})`);
      const drain = Number(mergedVars.MISTRI_DRAIN_DELAY ?? 0);
      const grace = Number(mergedVars.MISTRI_SHUTDOWN_GRACE ?? 8);
      if (!Number.isFinite(drain) || !Number.isFinite(grace) || drain + grace >= 10) {
        problems.push(`MISTRI_DRAIN_DELAY (${drain}s) + MISTRI_SHUTDOWN_GRACE (${grace}s) must be < 10s`);
      }
      if (crUrl && !secureOrLocal(crUrl)) problems.push('public url must use https:// (or localhost http://)');

      if (problems.length) {
        add(
          'target.cloudrun.contract',
          'fail',
          `Cloud Run contract invalid: ${problems.join('; ')}.`,
          'Verify service, project, region, port, cpu/memory, minInstances >= 1, and drain+grace < 10s.',
        );
      } else {
        add(
          'target.cloudrun.contract',
          'pass',
          `Cloud Run service "${service}" (${region}, ${cpu} vCPU / ${memory}, port ${port}, scale ${minInstances}-${maxInstances}) valid.`,
        );
      }
    }
  } else if (resolvedTarget === 'ecs') {
    // AWS ECS Fargate
    const specFile = join(deployDir, 'ecs.json');
    const taskDefFile = join(deployDir, 'task-definition.template.json');
    if (existsSync(specFile)) {
      try {
        ecsSpec = parseSafeJsonObject(readFileSync(specFile, 'utf8'), specFile);
      } catch (error) {
        add('target.ecs.spec', 'fail', `Invalid ecs.json: ${(error as Error).message}`);
      }
    } else if (!resolvedConfig?.cluster && !resolvedConfig?.service) {
      add(
        'target.ecs.spec',
        'fail',
        `ecs.json not found in ${deployDir}.`,
        'Run `mistri deploy init ecs` to scaffold AWS ECS Fargate deployment configuration.',
      );
    }

    if (existsSync(taskDefFile)) {
      try {
        ecsTaskDef = parseSafeJsonObject(readFileSync(taskDefFile, 'utf8'), taskDefFile);
      } catch (error) {
        add('target.ecs.taskdef', 'fail', `Invalid task-definition.template.json: ${(error as Error).message}`);
      }
    } else {
      add(
        'target.ecs.taskdef',
        'warn',
        `task-definition.template.json not found in ${deployDir}; deploy will synthesize a default Fargate task definition.`,
        'Run `mistri deploy init ecs` to inspect and version-control the ECS task definition template.',
      );
    }

    if (ecsSpec || resolvedConfig) {
      const mergedVars = {
        ...((ecsSpec?.vars as Record<string, string> | undefined) ?? {}),
        ...(resolvedConfig?.env ?? resolvedConfig?.vars ?? {}),
      };
      const cluster = resolvedConfig?.cluster ?? (ecsSpec?.cluster as string | undefined);
      const service = resolvedConfig?.service ?? (ecsSpec?.service as string | undefined);
      const family = resolvedConfig?.family ?? (ecsSpec?.family as string | undefined) ?? service;
      const region = resolvedConfig?.region ?? (ecsSpec?.region as string | undefined);
      const image = resolvedConfig?.image ?? (ecsSpec?.image as string | undefined);
      const executionRoleArn = ecsSpec?.executionRoleArn as string | undefined;
      const cpu = Number(resolvedConfig?.cpu ?? ecsSpec?.cpu ?? 512);
      const memory = Number(resolvedConfig?.memory ?? ecsSpec?.memory ?? 1024);
      const desiredCount =
        resolvedConfig?.desiredCount ?? resolvedConfig?.replicas ?? (typeof ecsSpec?.desiredCount === 'number' ? ecsSpec.desiredCount : 1);
      const stopTimeout = typeof ecsSpec?.stopTimeout === 'number' ? ecsSpec.stopTimeout : 30;
      const subnets = resolvedConfig?.subnets ?? (Array.isArray(ecsSpec?.subnets) ? (ecsSpec.subnets as string[]) : undefined);
      const ecsUrl = publicUrl ?? (ecsSpec?.url as string | undefined) ?? mergedVars.MISTRI_PUBLIC_URL;
      publicUrl = ecsUrl;

      const problems: string[] = [];
      if (!cluster) problems.push('missing ECS cluster');
      if (!service) problems.push('missing ECS service');
      if (!family) problems.push('missing ECS task family');
      if (!region) problems.push('missing AWS region');
      if (image?.includes('YOUR_AWS_ACCOUNT_ID') || executionRoleArn?.includes('YOUR_AWS_ACCOUNT_ID')) {
        problems.push('placeholder YOUR_AWS_ACCOUNT_ID must be replaced');
      }
      if (!validFargateSizing(cpu, memory)) problems.push(`invalid Fargate cpu=${cpu}/memory=${memory} MiB combination`);
      if (desiredCount < 1) problems.push(`desiredCount (${desiredCount}) must be >= 1`);
      if (!Number.isInteger(stopTimeout) || stopTimeout < 2 || stopTimeout > 120) {
        problems.push(`stopTimeout (${stopTimeout}s) must be between 2 and 120`);
      }
      const drain = Number(mergedVars.MISTRI_DRAIN_DELAY ?? 0);
      const grace = Number(mergedVars.MISTRI_SHUTDOWN_GRACE ?? 20);
      if (!Number.isFinite(drain) || !Number.isFinite(grace) || drain + grace >= stopTimeout) {
        problems.push(`MISTRI_DRAIN_DELAY (${drain}s) + MISTRI_SHUTDOWN_GRACE (${grace}s) must be < stopTimeout (${stopTimeout}s)`);
      }
      if (subnets !== undefined && subnets.length === 0) {
        problems.push('subnets array is empty');
      }
      if (ecsUrl && !secureOrLocal(ecsUrl)) problems.push('public url must use https:// (or localhost http://)');

      if (problems.length) {
        add(
          'target.ecs.contract',
          'fail',
          `AWS ECS contract invalid: ${problems.join('; ')}.`,
          'Verify cluster, service, task family, valid Fargate CPU/memory, subnets, and shutdown timing.',
        );
      } else {
        add(
          'target.ecs.contract',
          'pass',
          `AWS ECS service "${cluster}/${service}" (${region}, ${cpu} CPU / ${memory} MiB, desired ${desiredCount}) valid.`,
        );
      }
      if (subnets === undefined) {
        add(
          'target.ecs.subnets',
          'warn',
          'No VPC subnets specified in ecs.json or environment overlay.',
          'Configure private subnets (e.g. "subnets": ["subnet-..."]) for awsvpc Fargate task placement.',
        );
      } else if (subnets.length > 0) {
        add('target.ecs.subnets', 'pass', `ECS awsvpc subnets configured (${subnets.length} subnet${subnets.length === 1 ? '' : 's'}).`);
      }
    }
  } else if (resolvedTarget === 'fly') {
    // Fly.io
    const tomlPath = join(deployDir, FLY_TOML_FILE);
    if (!existsSync(tomlPath)) {
      add(
        'target.fly.config',
        'fail',
        `${FLY_TOML_FILE} not found in ${deployDir}.`,
        'Run `mistri deploy init fly` to generate fly.toml and mistri-deploy.json.',
      );
    } else {
      try {
        flyInfo = parseFlyToml(readFileSync(tomlPath, 'utf8'));
        add('target.fly.config', 'pass', `Found ${FLY_TOML_FILE}.`);
      } catch (error) {
        add('target.fly.config', 'fail', `Invalid ${FLY_TOML_FILE}: ${(error as Error).message}`);
      }
    }

    if (flyInfo || resolvedConfig) {
      const appName = resolvedConfig?.service ?? flyInfo?.app;
      const primaryRegion = resolvedConfig?.region ?? flyInfo?.primaryRegion;
      const internalPort = resolvedConfig?.port ?? flyInfo?.internalPort ?? 3000;
      const forceHttps = flyInfo?.forceHttps ?? true;
      const minMachines =
        resolvedConfig?.minMachinesRunning ?? resolvedConfig?.minInstances ?? resolvedConfig?.replicas ?? flyInfo?.minMachinesRunning ?? 1;
      const flyUrl = publicUrl ?? flyInfo?.env.MISTRI_PUBLIC_URL ?? (appName ? `https://${appName}.fly.dev` : undefined);
      publicUrl = flyUrl;

      const problems: string[] = [];
      if (!appName) problems.push('missing app name');
      if (!primaryRegion) problems.push('missing primary_region');
      if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) {
        problems.push(`invalid internal_port (${String(internalPort)})`);
      }
      if (!forceHttps) problems.push('http_service.force_https must be true');
      if (flyUrl && !secureOrLocal(flyUrl)) problems.push('public url must use https:// (or localhost http://)');

      if (problems.length) {
        add(
          'target.fly.contract',
          'fail',
          `Fly.io contract invalid: ${problems.join('; ')}.`,
          'Set app, primary_region, [http_service] internal_port = 3000, force_https = true, and https:// MISTRI_PUBLIC_URL in fly.toml.',
        );
      } else {
        add(
          'target.fly.contract',
          'pass',
          `Fly.io app "${appName}" (${primaryRegion}, port ${internalPort}, min_machines_running=${minMachines}) valid.`,
        );
      }
      if (minMachines < 1) {
        add(
          'target.fly.scaling',
          'warn',
          'Fly.io min_machines_running is 0; background jobs and SSE streams may pause when idle.',
          'Set min_machines_running = 1 and auto_stop_machines = "off" in [http_service].',
        );
      }
    }

    const flyCheck = await doctorExec('flyctl', ['version'], { cwd: deployDir });
    if (flyCheck.code === 0) {
      const ver = flyCheck.stdout.trim().split('\n')[0] || 'available';
      add('target.fly.cli', 'pass', `flyctl CLI available (${ver}).`);
    } else {
      add(
        'target.fly.cli',
        'warn',
        'flyctl CLI not found or unavailable in PATH.',
        'Install flyctl (https://fly.io/docs/flyctl/install/) to deploy and manage secrets on Fly.io.',
      );
    }
  } else if (resolvedTarget === 'k8s') {
    // Kubernetes
    const specFile = join(deployDir, K8S_SPEC_FILE);
    const manifestsFile = join(deployDir, K8S_MANIFESTS_FILE);
    const secretTemplateFile = join(deployDir, K8S_SECRET_TEMPLATE_FILE);

    if (existsSync(specFile)) {
      try {
        k8sSpec = parseSafeJsonObject(readFileSync(specFile, 'utf8'), specFile);
        add('target.k8s.config', 'pass', `Found ${K8S_SPEC_FILE}.`);
      } catch (error) {
        add('target.k8s.config', 'fail', `Invalid ${K8S_SPEC_FILE}: ${(error as Error).message}`);
      }
    } else if (existsSync(manifestsFile)) {
      add('target.k8s.config', 'pass', `Found ${K8S_MANIFESTS_FILE}.`);
    } else {
      add(
        'target.k8s.config',
        'fail',
        `Neither ${K8S_SPEC_FILE} nor ${K8S_MANIFESTS_FILE} found in ${deployDir}.`,
        'Run `mistri deploy init k8s` to scaffold Kubernetes deployment manifests.',
      );
    }

    const yamlParts: string[] = [];
    if (existsSync(manifestsFile)) yamlParts.push(readFileSync(manifestsFile, 'utf8'));
    if (existsSync(secretTemplateFile)) yamlParts.push(readFileSync(secretTemplateFile, 'utf8'));
    if (yamlParts.length > 0) {
      k8sInspected = inspectK8sYaml(yamlParts.join('\n---\n'));
    }

    if (k8sSpec || resolvedConfig) {
      const mergedVars = {
        ...((k8sSpec?.vars as Record<string, string> | undefined) ?? {}),
        ...(resolvedConfig?.env ?? resolvedConfig?.vars ?? {}),
      };
      const service = resolvedConfig?.service ?? (k8sSpec?.service as string | undefined);
      const namespace = resolvedConfig?.namespace ?? (k8sSpec?.namespace as string | undefined) ?? 'default';
      const image = resolvedConfig?.image ?? (k8sSpec?.image as string | undefined);
      const port = resolvedConfig?.port ?? (typeof k8sSpec?.port === 'number' ? k8sSpec.port : 3000);
      const replicas = resolvedConfig?.replicas ?? (typeof k8sSpec?.replicas === 'number' ? k8sSpec.replicas : 2);
      const k8sUrl =
        publicUrl ??
        (k8sSpec?.url as string | undefined) ??
        mergedVars.MISTRI_PUBLIC_URL ??
        (typeof k8sSpec?.host === 'string' ? `https://${k8sSpec.host}` : undefined);
      publicUrl = k8sUrl;

      const problems: string[] = [];
      if (!service) problems.push('missing service name');
      if (!namespace) problems.push('missing namespace');
      if (image?.includes('YOUR_ORG')) problems.push('placeholder YOUR_ORG in image must be replaced');
      if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`invalid port (${String(port)})`);
      if (replicas < 1) problems.push(`replicas (${replicas}) must be >= 1`);
      if (k8sUrl && !secureOrLocal(k8sUrl)) problems.push('public url must use https:// (or localhost http://)');

      if (problems.length) {
        add(
          'target.k8s.contract',
          'fail',
          `Kubernetes contract invalid: ${problems.join('; ')}.`,
          'Set service, namespace, container image (without YOUR_ORG), valid port, replicas >= 1, and https:// url.',
        );
      } else {
        add('target.k8s.contract', 'pass', `Kubernetes Deployment "${namespace}/${service}" (port ${port}, replicas ${replicas}) valid.`);
      }
    }

    if (k8sInspected) {
      if (!k8sInspected.hasDeployment) {
        add(
          'target.k8s.security-context',
          'fail',
          'No Deployment manifest found to verify non-root securityContext.',
          'Generate manifests with `mistri deploy init k8s`.',
        );
      } else if (k8sInspected.runAsNonRoot !== true || k8sInspected.runAsUser === 0) {
        add(
          'target.k8s.security-context',
          'fail',
          'Kubernetes Deployment securityContext must enforce runAsNonRoot: true with a non-zero runAsUser.',
          'Set securityContext.runAsNonRoot: true and runAsUser: 1000 on both pod and container specs.',
        );
      } else {
        add(
          'target.k8s.security-context',
          'pass',
          `Kubernetes Deployment enforces non-root securityContext (runAsNonRoot=true${k8sInspected.runAsUser ? `, runAsUser=${k8sInspected.runAsUser}` : ''}).`,
        );
      }

      const missingProbes: string[] = [];
      if (!k8sInspected.readinessPath) missingProbes.push('readinessProbe');
      if (!k8sInspected.livenessPath) missingProbes.push('livenessProbe');
      const invalidProbes: string[] = [];
      if (k8sInspected.readinessPath && !isValidHealthProbePath(k8sInspected.readinessPath)) {
        invalidProbes.push(`readinessProbe=${k8sInspected.readinessPath}`);
      }
      if (k8sInspected.livenessPath && !isValidHealthProbePath(k8sInspected.livenessPath)) {
        invalidProbes.push(`livenessProbe=${k8sInspected.livenessPath}`);
      }
      if (missingProbes.length || invalidProbes.length) {
        add(
          'target.k8s.probes',
          'fail',
          `Kubernetes health probes invalid: ${[...missingProbes.map((p) => `missing ${p}`), ...invalidProbes].join('; ')}.`,
          'Configure readinessProbe and livenessProbe httpGet paths targeting /readyz (or /healthz).',
        );
      } else {
        add(
          'target.k8s.probes',
          'pass',
          `Kubernetes Deployment probes valid (readiness=${k8sInspected.readinessPath}, liveness=${k8sInspected.livenessPath}).`,
        );
      }

      if (k8sInspected.nonPlaceholderSecretKeys.length > 0) {
        add(
          'target.k8s.secrets-placeholder',
          'fail',
          `Kubernetes Secret manifest contains non-placeholder value(s) for key(s): ${k8sInspected.nonPlaceholderSecretKeys.join(', ')} (values redacted).`,
          'Keep only placeholder values (e.g. REPLACE_WITH_<KEY>) in secret.template.yaml; never bake real secrets into YAML.',
        );
      } else if (k8sInspected.secretKeys.length > 0) {
        add(
          'target.k8s.secrets-placeholder',
          'pass',
          `Kubernetes Secret template contains placeholder values only (${k8sInspected.secretKeys.length} key${k8sInspected.secretKeys.length === 1 ? '' : 's'}).`,
        );
      } else {
        add(
          'target.k8s.secrets-placeholder',
          'warn',
          `No ${K8S_SECRET_TEMPLATE_FILE} found in ${deployDir}.`,
          'Keep a placeholder-only secret.template.yaml listing required secret keys without real values.',
        );
      }
    }

    const kubectlCheck = await doctorExec('kubectl', ['version', '--client'], { cwd: deployDir });
    if (kubectlCheck.code === 0) {
      const ver = kubectlCheck.stdout.trim().split('\n')[0] || 'available';
      add('target.k8s.cli', 'pass', `kubectl CLI available (${ver}).`);
    } else {
      add(
        'target.k8s.cli',
        'warn',
        'kubectl CLI not found or unavailable in PATH.',
        'Install kubectl (https://kubernetes.io/docs/tasks/tools/) to apply manifests and verify cluster secrets.',
      );
    }
  }

  // 2. Dockerfile & container build context presence + non-root & healthcheck hints
  const dockerfileCandidates = [
    ...(wranglerInfo?.containerImage && !wranglerInfo.containerImage.includes(':')
      ? [resolve(deployDir, wranglerInfo.containerImage)]
      : []),
    ...(flyInfo?.dockerfile ? [resolve(deployDir, flyInfo.dockerfile)] : []),
    join(cwd, 'Dockerfile'),
    join(deployDir, 'Dockerfile'),
  ];
  const dockerfilePath = dockerfileCandidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (!dockerfilePath) {
    add(
      'dockerfile.present',
      'fail',
      `Dockerfile not found (checked ${join(cwd, 'Dockerfile')}).`,
      'Generate a hardened Dockerfile with `mistri build --dockerfile Dockerfile`.',
    );
  } else {
    add('dockerfile.present', 'pass', `Dockerfile found (${basename(dockerfilePath)}).`);
    const dockerText = readFileSync(dockerfilePath, 'utf8');
    const userMatches = [...dockerText.matchAll(/^\s*USER\s+([^\s#]+)/gim)].map((m) => m[1]!.toLowerCase());
    const finalUser = userMatches.at(-1);
    const hasNonRoot = Boolean(finalUser && finalUser !== 'root' && finalUser !== '0' && !finalUser.startsWith('0:'));
    const hasHealthcheck = /^\s*HEALTHCHECK\b/im.test(dockerText) && !/^\s*HEALTHCHECK\s+NONE\b/im.test(dockerText);

    if (!hasNonRoot) {
      add(
        'dockerfile.non-root',
        'warn',
        'Dockerfile does not switch to a non-root USER.',
        'Add `USER 1000` (or a non-root user) before CMD/ENTRYPOINT to reduce container privilege surface.',
      );
    }
    if (!hasHealthcheck) {
      add(
        'dockerfile.healthcheck',
        'warn',
        'Dockerfile has no HEALTHCHECK instruction.',
        'Add a HEALTHCHECK probing `/healthz` or `/readyz` so orchestrators detect unhealthy containers.',
      );
    }
    if (hasNonRoot && hasHealthcheck) {
      add('dockerfile.hardening', 'pass', 'Dockerfile runs as a non-root USER and declares a HEALTHCHECK.');
    }
  }

  // 3. Required secrets & environment variable presence (strictly redacted!)
  const mistriConfigPath = appConfigFile ?? (resolvedConfig?.config ? resolve(cwd, resolvedConfig.config) : join(cwd, 'mistri.json'));
  const mistriConfigText = readConfigText(mistriConfigPath);
  const inferredNeeds = targetEnvNeeds(mistriConfigText);
  const declaredSecrets = new Set<string>([
    ...(resolvedConfig?.secrets ?? inferredNeeds.secrets),
    ...(resolvedTarget === 'cloudflare' ? ['MISTRI_RESTART_TOKEN'] : []),
  ]);
  const allEnvVars: Record<string, string> = {
    ...(wranglerInfo?.vars ?? {}),
    ...((cloudrunSpec?.vars as Record<string, string> | undefined) ?? {}),
    ...((ecsSpec?.vars as Record<string, string> | undefined) ?? {}),
    ...(flyInfo?.env ?? {}),
    ...((k8sSpec?.vars as Record<string, string> | undefined) ?? {}),
    ...(resolvedConfig?.env ?? resolvedConfig?.vars ?? {}),
  };

  const plaintextSecrets = findPlaintextSecretEnvKeys(allEnvVars, declaredSecrets);
  if (plaintextSecrets.length) {
    add(
      'secrets.plaintext',
      'fail',
      `Plaintext secret value detected in non-secret env/vars for key(s): ${plaintextSecrets.join(', ')} (values redacted).`,
      'Move sensitive credentials into secret bindings and reference them by name only.',
    );
  }

  const missingSecrets = [...declaredSecrets].sort().filter((name) => {
    const val = processEnv[name];
    return typeof val !== 'string' || val.trim().length === 0;
  });
  if (missingSecrets.length) {
    add(
      'secrets.required',
      'fail',
      `Missing required secret environment variable(s): ${missingSecrets.join(', ')}.`,
      'Export the missing secrets in your deployment environment or secret store (values are never printed).',
    );
  } else {
    const betterAuth = processEnv.BETTER_AUTH_SECRET;
    if (declaredSecrets.has('BETTER_AUTH_SECRET') && typeof betterAuth === 'string' && betterAuth.length < 32) {
      add(
        'secrets.required',
        'warn',
        'BETTER_AUTH_SECRET is set but shorter than 32 characters (value redacted).',
        'Generate a 32+ character random secret for BETTER_AUTH_SECRET.',
      );
    } else {
      add(
        'secrets.required',
        'pass',
        `All ${declaredSecrets.size} required secret variable(s) are set (${[...declaredSecrets].sort().join(', ')}; values redacted).`,
      );
    }
  }

  // 4. Database URL / dialect validity & optional reachability check
  const dbRef = databaseRefOf(resolvedConfig);
  let rawDbUrl: string | undefined;
  let dbSourceLabel = 'environment';
  if (dbRef) {
    dbSourceLabel = 'deploy config databaseRef';
    const refMatch = ENV_REF_RE.exec(dbRef.trim());
    if (refMatch) {
      rawDbUrl = processEnv[refMatch[1]!];
      dbSourceLabel = `env ${refMatch[1]!}`;
    } else if (ENV_NAME_RE.test(dbRef.trim())) {
      rawDbUrl = processEnv[dbRef.trim()];
      dbSourceLabel = `env ${dbRef.trim()}`;
    } else {
      rawDbUrl = expandEnvRefs(dbRef.trim(), processEnv);
    }
  } else if (processEnv.MISTRI_MIGRATE_URL) {
    rawDbUrl = processEnv.MISTRI_MIGRATE_URL;
    dbSourceLabel = 'MISTRI_MIGRATE_URL';
  } else if (processEnv.DATABASE_URL) {
    rawDbUrl = processEnv.DATABASE_URL;
    dbSourceLabel = 'DATABASE_URL';
  } else {
    rawDbUrl = extractMistriJsonDbUrl(mistriConfigText, processEnv);
    dbSourceLabel = 'mistri.json';
  }

  let validatedDb:
    | { readonly dialect: 'postgres' | 'sqlite' | 'mysql' | 'mssql' | 'clickhouse' | 'duckdb'; readonly redactedUrl: string }
    | undefined;
  if (!rawDbUrl) {
    if (dbRef) {
      add(
        'database.config',
        'fail',
        `Configured database reference (${dbSourceLabel}) is not set in the environment.`,
        'Set the referenced database URL environment variable before deploying.',
      );
    } else {
      add(
        'database.config',
        'warn',
        'No database URL found in deploy config, MISTRI_MIGRATE_URL, DATABASE_URL, or mistri.json.',
        'Set MISTRI_MIGRATE_URL or DATABASE_URL (or configure databaseRef in the environment overlay).',
      );
    }
  } else if (/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(rawDbUrl)) {
    const unexpanded = [...rawDbUrl.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!);
    add(
      'database.config',
      'fail',
      `Database URL from ${dbSourceLabel} has unexpanded variable(s): ${unexpanded.join(', ')}.`,
      'Export the missing database URL environment variable.',
    );
  } else if (/^postgres(ql)?:\/\//i.test(rawDbUrl)) {
    const redacted = redactDatabaseUrl(rawDbUrl);
    try {
      const parsed = new URL(rawDbUrl);
      if (!parsed.hostname) throw new Error('missing hostname');
      validatedDb = { dialect: 'postgres', redactedUrl: redacted };
      add('database.config', 'pass', `PostgreSQL connection URL valid (${redacted}).`);
    } catch {
      add(
        'database.config',
        'fail',
        `Invalid PostgreSQL database URL from ${dbSourceLabel} (${redacted}).`,
        'Use a valid postgres:// or postgresql:// connection URL.',
      );
    }
  } else if (/^(?:mysql|mariadb):\/\//i.test(rawDbUrl)) {
    const redacted = redactDatabaseUrl(rawDbUrl);
    try {
      const parsed = new URL(rawDbUrl);
      if (!parsed.hostname) throw new Error('missing hostname');
      validatedDb = { dialect: 'mysql', redactedUrl: redacted };
      add('database.config', 'pass', `MySQL/MariaDB connection URL valid (${redacted}).`);
    } catch {
      add(
        'database.config',
        'fail',
        `Invalid MySQL/MariaDB database URL from ${dbSourceLabel} (${redacted}).`,
        'Use a valid mysql:// or mariadb:// connection URL.',
      );
    }
  } else if (/^(?:mssql|sqlserver):\/\//i.test(rawDbUrl)) {
    const redacted = redactDatabaseUrl(rawDbUrl);
    try {
      const parsed = new URL(rawDbUrl);
      if (!parsed.hostname) throw new Error('missing hostname');
      validatedDb = { dialect: 'mssql', redactedUrl: redacted };
      add('database.config', 'pass', `SQL Server connection URL valid (${redacted}).`);
    } catch {
      add(
        'database.config',
        'fail',
        `Invalid SQL Server database URL from ${dbSourceLabel} (${redacted}).`,
        'Use a valid mssql:// or sqlserver:// connection URL.',
      );
    }
  } else if (/^clickhouses?:\/\//i.test(rawDbUrl)) {
    const redacted = redactDatabaseUrl(rawDbUrl);
    try {
      const parsed = new URL(rawDbUrl);
      if (!parsed.hostname) throw new Error('missing hostname');
      validatedDb = { dialect: 'clickhouse', redactedUrl: redacted };
      add('database.config', 'pass', `ClickHouse connection URL valid (${redacted}).`);
    } catch {
      add(
        'database.config',
        'fail',
        `Invalid ClickHouse URL from ${dbSourceLabel} (${redacted}).`,
        'Use a valid clickhouse:// or clickhouses:// connection URL.',
      );
    }
  } else if (/^duckdb:/i.test(rawDbUrl) || /\.(?:duckdb|parquet|csv|tsv|jsonl|ndjson)$/i.test(rawDbUrl)) {
    const redacted = redactDatabaseUrl(rawDbUrl);
    validatedDb = { dialect: 'duckdb', redactedUrl: redacted };
    add(
      'database.config',
      'warn',
      `DuckDB/lakehouse source configured (${redacted}); mount persistent storage or remote object URLs for container deployments.`,
      'Use a managed database or remote object-storage URL (s3:// or https://) for stateless containers.',
    );
  } else if (/^sqlite:/i.test(rawDbUrl) || /\.(?:db|sqlite|sqlite3)$/i.test(rawDbUrl)) {
    const redacted = redactDatabaseUrl(rawDbUrl);
    validatedDb = { dialect: 'sqlite', redactedUrl: redacted };
    add(
      'database.config',
      'warn',
      `SQLite database configured (${redacted}); PostgreSQL is recommended for container deployments.`,
      'Use a managed PostgreSQL database so state survives container restarts and scaling.',
    );
  } else {
    add(
      'database.config',
      'fail',
      `Unsupported database dialect/URL from ${dbSourceLabel}.`,
      'Configure a postgres://, mysql://, mssql://, clickhouse://, duckdb://, or SQLite database URL.',
    );
  }

  if (validatedDb && options.checkDatabaseReachable) {
    try {
      const probe = await options.checkDatabaseReachable(validatedDb);
      if (probe.reachable) {
        add('database.reachability', 'pass', `Database reachable (${validatedDb.dialect}, ${validatedDb.redactedUrl}).`);
      } else {
        add(
          'database.reachability',
          'fail',
          `Database unreachable (${validatedDb.redactedUrl})${probe.detail ? `: ${probe.detail}` : ''}.`,
          'Check network/VPC routing, firewall rules, and database credentials.',
        );
      }
    } catch (error) {
      add('database.reachability', 'fail', `Database reachability check failed (${validatedDb.redactedUrl}): ${(error as Error).message}`);
    }
  }

  // 5. Health endpoint (/readyz / /healthz) contract verification
  const probeCfg = healthProbeOf(resolvedConfig);
  const probePaths: Array<{ label: string; path: string }> = [];
  if (probeCfg.readiness !== undefined) probePaths.push({ label: 'readiness', path: probeCfg.readiness });
  if (probeCfg.liveness !== undefined) probePaths.push({ label: 'liveness', path: probeCfg.liveness });

  if (!probePaths.length && resolvedTarget === 'cloudrun') {
    const serviceYamlPath = join(deployDir, 'service.yaml');
    if (existsSync(serviceYamlPath)) {
      const yaml = readFileSync(serviceYamlPath, 'utf8');
      for (const match of yaml.matchAll(/^\s*path:\s*([^\s#]+)/gm)) {
        probePaths.push({ label: 'service.yaml', path: match[1]!.replace(/^['"]|['"]$/g, '') });
      }
    }
  }
  if (!probePaths.length && resolvedTarget === 'ecs' && ecsTaskDef) {
    const containers = Array.isArray(ecsTaskDef.containerDefinitions)
      ? (ecsTaskDef.containerDefinitions as Array<Record<string, unknown>>)
      : [];
    const hc = containers[0]?.healthCheck as { command?: unknown } | undefined;
    if (hc && Array.isArray(hc.command)) {
      const cmdText = hc.command.map(String).join(' ');
      const found = /['"](\/[A-Za-z0-9._~/-]*(?:readyz|healthz))['"]/.exec(cmdText) ?? /http:\/\/[^/'"]+(\/[^\s'"]+)/.exec(cmdText);
      if (found?.[1]) probePaths.push({ label: 'ecs healthCheck', path: found[1] });
    }
  }
  if (!probePaths.length && resolvedTarget === 'fly' && flyInfo) {
    for (const path of flyInfo.checkPaths) {
      probePaths.push({ label: 'fly.toml', path });
    }
  }
  if (!probePaths.length && resolvedTarget === 'k8s' && k8sInspected) {
    if (k8sInspected.readinessPath) probePaths.push({ label: 'k8s readinessProbe', path: k8sInspected.readinessPath });
    if (k8sInspected.livenessPath) probePaths.push({ label: 'k8s livenessProbe', path: k8sInspected.livenessPath });
  }

  let effectiveProbePath = '/readyz';
  if (!probePaths.length) {
    add('health.contract', 'pass', 'Health endpoint contract defaults to Mistri /readyz (readiness) and /healthz (liveness).');
  } else {
    const invalid = probePaths.filter((entry) => !isValidHealthProbePath(entry.path));
    if (invalid.length) {
      add(
        'health.contract',
        'fail',
        `Invalid health probe path(s): ${invalid.map((e) => `${e.label}=${JSON.stringify(e.path)}`).join(', ')}.`,
        'Use Mistri health endpoints "/readyz" (readiness) and "/healthz" (liveness), optionally prefixed with basePath.',
      );
    } else {
      effectiveProbePath = probePaths.find((e) => e.path.endsWith('/readyz'))?.path ?? probePaths[0]!.path;
      add('health.contract', 'pass', `Health endpoint contract valid (${probePaths.map((e) => e.path).join(', ')}).`);
    }
  }

  if (options.checkHealthEndpoint && publicUrl && secureOrLocal(publicUrl)) {
    const endpointUrl = `${publicUrl.replace(/\/+$/, '')}${effectiveProbePath}`;
    const reply = await options.checkHealthEndpoint(endpointUrl);
    if ('error' in reply) {
      add('health.reachability', 'fail', `Health probe ${endpointUrl} failed: ${reply.error}`);
    } else if (reply.status >= 200 && reply.status < 300) {
      add('health.reachability', 'pass', `Health probe ${endpointUrl} answered HTTP ${reply.status}.`);
    } else {
      add('health.reachability', 'fail', `Health probe ${endpointUrl} answered HTTP ${reply.status}.`);
    }
  }

  const summary: DeployDoctorSummary = Object.freeze({
    total: checks.length,
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  });

  return Object.freeze({
    ok: summary.fail === 0,
    target: displayTargetName(resolvedTarget),
    environment: resolvedEnv,
    checks: Object.freeze(checks),
    summary,
  });
}

/** Format a `DeployDoctorReport` as deterministic human-readable text (zero raw secrets). */
export function formatDeployDoctorReport(report: DeployDoctorReport): string {
  const envPart = report.environment ? ` (${report.environment})` : '';
  const header = `mistri deploy doctor — ${report.target}${envPart}: ${report.ok ? 'OK' : 'FAILED'} (${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail)`;
  const lines = [header];
  for (const check of report.checks) {
    const badge = check.status === 'pass' ? '[PASS]' : check.status === 'warn' ? '[WARN]' : '[FAIL]';
    lines.push(`  ${badge} ${check.id}: ${check.message}`);
    if (check.hint) lines.push(`         hint: ${check.hint}`);
  }
  return lines.join('\n');
}
