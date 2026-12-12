/**
 * Deterministic offline deployment diff engine for `mistri deploy plan`.
 *
 * Compares desired target configuration (Cloudflare Containers, Google Cloud Run,
 * or AWS ECS Fargate) against an optional `--current <json>` snapshot without
 * requiring live cloud credentials or making network calls:
 *   - Artifact image & deterministic digest
 *   - Compute sizing (region, cpu, memory, minScale, maxScale)
 *   - Environment variable keys added / removed / changed (secret values NEVER printed)
 *   - Secret key bindings added / removed (by name only)
 *   - Traffic routing split changes
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseJsonc } from './config.js';
import {
  findBaseDeployConfigFile,
  findCompanionOverlayFile,
  parseSafeJsonObject,
  redactDatabaseUrl,
  resolveEnvironmentOverlay,
  validateEnvironmentOverlay,
} from './environments.js';
import { readConfigText, slugName, targetEnvNeeds } from './init.js';
import { FLY_TOML_FILE, parseFlyToml } from './targets/fly.js';
import { K8S_SPEC_FILE } from './targets/k8s.js';
import type { DeployConfig, DeployTargetName } from './types.js';
import { displayTargetName } from './workflow.js';

const SECRET_KEY_RE = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|PRIVATE|DATABASE_URL|^PG/i;

export interface TrafficSplit {
  readonly revision: string;
  readonly percent: number;
}

export interface DeployPlanSnapshot {
  readonly target: DeployTargetName;
  readonly environment?: string;
  readonly service: string;
  readonly image: string;
  readonly digest: string;
  readonly region: string;
  readonly cpu: string;
  readonly memory: string;
  readonly minScale: number;
  readonly maxScale: number;
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  readonly traffic: readonly TrafficSplit[];
}

export interface DeployPlanChange<T = unknown> {
  readonly field: string;
  readonly action: 'add' | 'remove' | 'change' | 'unchanged';
  readonly before: T | null;
  readonly after: T | null;
}

export interface DeployPlanDiff {
  readonly command: 'deploy-plan';
  readonly dryRun: true;
  readonly target: DeployTargetName;
  readonly targetAlias: 'cloudflare' | 'cloud-run' | 'ecs' | 'fly' | 'k8s';
  readonly environment?: string;
  readonly service: string;
  readonly hasChanges: boolean;
  readonly artifact: {
    readonly image: DeployPlanChange<string>;
    readonly digest: DeployPlanChange<string>;
  };
  readonly compute: {
    readonly region: DeployPlanChange<string>;
    readonly cpu: DeployPlanChange<string>;
    readonly memory: DeployPlanChange<string>;
    readonly minScale: DeployPlanChange<number>;
    readonly maxScale: DeployPlanChange<number>;
  };
  readonly env: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly changed: readonly string[];
    readonly unchanged: readonly string[];
  };
  readonly secrets: {
    readonly added: readonly string[];
    readonly removed: readonly string[];
    readonly unchanged: readonly string[];
  };
  readonly traffic: {
    readonly action: 'add' | 'remove' | 'change' | 'unchanged';
    readonly before: readonly TrafficSplit[];
    readonly after: readonly TrafficSplit[];
  };
  readonly changes: readonly DeployPlanChange[];
}

/** Whether an env var key should be treated as a secret and never emitted by value. */
export function isSecretEnvKey(name: string, declaredSecrets?: ReadonlySet<string>): boolean {
  return Boolean(declaredSecrets?.has(name)) || SECRET_KEY_RE.test(name);
}

function sortedRecord(input: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(input ?? {}).sort()) {
    out[key] = String(input![key]);
  }
  return out;
}

function normalizeTraffic(splits: readonly TrafficSplit[] | undefined): TrafficSplit[] {
  return [...(splits ?? [])]
    .filter((s) => typeof s.revision === 'string' && typeof s.percent === 'number' && Number.isFinite(s.percent))
    .map((s) => ({ revision: s.revision, percent: s.percent }))
    .sort((a, b) => a.revision.localeCompare(b.revision) || b.percent - a.percent);
}

function deterministicDigest(
  target: DeployTargetName,
  service: string,
  image: string,
  compute: { region: string; cpu: string; memory: string; minScale: number; maxScale: number },
  envKeys: readonly string[],
  secrets: readonly string[],
  cwd: string,
  environment?: string,
): string {
  // Prefer build manifest buildId when an explicit build output exists in cwd.
  for (const candidate of [join(cwd, 'build', 'mistri-build.json'), join(cwd, 'mistri-build.json')]) {
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { buildId?: string };
        if (typeof parsed.buildId === 'string' && parsed.buildId.trim()) {
          const scope = environment ? `${image}@${parsed.buildId.trim()}#${environment}` : `${image}@${parsed.buildId.trim()}`;
          return `sha256:${createHash('sha256').update(scope).digest('hex').slice(0, 16)}`;
        }
      } catch {
        /* Fall back to canonical config hash. */
      }
    }
  }
  const canonical = JSON.stringify({
    target,
    ...(environment ? { environment } : {}),
    service,
    image,
    ...compute,
    envKeys: [...envKeys].sort(),
    secrets: [...secrets].sort(),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
}

function readOptionalDeployConfig(dir: string, envName?: string): Partial<DeployConfig> | undefined {
  const file = findBaseDeployConfigFile(dir);
  if (file) {
    const raw = parseSafeJsonObject(readFileSync(file, 'utf8'), file);
    return resolveEnvironmentOverlay(raw, dir, envName, file).config;
  }
  if (envName !== undefined) {
    const companion = findCompanionOverlayFile(dir, envName);
    if (!companion) {
      throw new Error(`deploy environment "${envName}" is not defined in ${dir}.`);
    }
    const overlay = validateEnvironmentOverlay(parseSafeJsonObject(readFileSync(companion, 'utf8'), companion), companion);
    return { ...(overlay as Partial<DeployConfig>), environment: envName };
  }
  return undefined;
}

function applyOverlayToSnapshot(
  target: DeployTargetName,
  base: {
    service: string;
    image: string;
    region: string;
    cpu: string;
    memory: string;
    minScale: number;
    maxScale: number;
    env: Record<string, string>;
  },
  overlay: Partial<DeployConfig> | undefined,
): typeof base {
  if (!overlay) return base;
  const next = { ...base, env: { ...base.env } };
  if (overlay.service) {
    if (target === 'ecs' && overlay.cluster) next.service = `${overlay.cluster}/${overlay.service}`;
    else if (target === 'k8s' && overlay.namespace) next.service = `${overlay.namespace}/${overlay.service}`;
    else next.service = overlay.service;
  } else if (target === 'ecs' && overlay.cluster) {
    const svcPart = next.service.includes('/') ? next.service.split('/').slice(1).join('/') : next.service;
    next.service = `${overlay.cluster}/${svcPart}`;
  } else if (target === 'k8s' && overlay.namespace) {
    const svcPart = next.service.includes('/') ? next.service.split('/').slice(1).join('/') : next.service;
    next.service = `${overlay.namespace}/${svcPart}`;
  }
  if (target === 'k8s' && overlay.namespace) next.region = overlay.namespace;
  if (overlay.region) next.region = overlay.region;
  if (overlay.image) next.image = overlay.image;
  const instanceSize = overlay.instanceSize ?? overlay.instanceType;
  if (target === 'cloudflare' && instanceSize) {
    next.cpu = instanceSize;
    next.memory = instanceSize === 'standard-1' ? '4GiB' : instanceSize === 'lite' ? '256MiB' : '1GiB';
  }
  if (target === 'fly' && (overlay.vmSize ?? instanceSize)) {
    next.cpu = (overlay.vmSize ?? instanceSize)!;
  }
  if (overlay.cpu) next.cpu = String(overlay.cpu);
  if (overlay.cpuLimit) next.cpu = String(overlay.cpuLimit);
  if (overlay.memory) next.memory = String(overlay.memory);
  if (overlay.memoryLimit) next.memory = String(overlay.memoryLimit);
  if (overlay.replicas !== undefined) {
    next.minScale = overlay.replicas;
    next.maxScale = target === 'cloudrun' ? Math.max(overlay.replicas, next.maxScale) : overlay.replicas;
  }
  if (overlay.desiredCount !== undefined) {
    next.minScale = overlay.desiredCount;
    next.maxScale = overlay.desiredCount;
  }
  if (overlay.minMachinesRunning !== undefined) {
    next.minScale = overlay.minMachinesRunning;
    next.maxScale = Math.max(next.maxScale, overlay.minMachinesRunning);
  }
  if (overlay.minInstances !== undefined) next.minScale = overlay.minInstances;
  if (overlay.minScale !== undefined) next.minScale = overlay.minScale;
  if (overlay.maxInstances !== undefined) next.maxScale = overlay.maxInstances;
  if (overlay.maxScale !== undefined) next.maxScale = overlay.maxScale;
  const hostOrDomain = overlay.domain ?? overlay.host;
  if (hostOrDomain) {
    const hasScheme = /^https?:\/\//i.test(hostOrDomain);
    const url = (hasScheme ? hostOrDomain : `https://${hostOrDomain}`).replace(/\/+$/, '');
    const host = new URL(url).host;
    next.env.MISTRI_PUBLIC_URL = url;
    next.env.MISTRI_ALLOWED_HOSTS = host;
  }
  if (overlay.url) {
    next.env.MISTRI_PUBLIC_URL = overlay.url.replace(/\/+$/, '');
  }
  const extraEnv = overlay.env ?? overlay.vars;
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      next.env[k] = v;
    }
  }
  return next;
}

/**
 * Load the desired deployment snapshot for `target` from `deploy/<target>/`
 * (or deterministic defaults when not yet initialized), applying any `--env`
 * overlay without touching any live cloud API.
 */
export function readDesiredPlanSnapshot(
  target: DeployTargetName,
  options: { readonly dir?: string; readonly dirExplicit?: boolean; readonly cwd?: string; readonly env?: string } = {},
): DeployPlanSnapshot {
  const cwd = options.cwd ?? process.cwd();
  const defaultDir = join(cwd, 'deploy', target);
  const dir = options.dir ? resolve(cwd, options.dir) : defaultDir;
  if (options.dirExplicit && !existsSync(dir)) {
    throw new Error(`deploy directory "${dir}" does not exist.`);
  }

  const deployCfg = readOptionalDeployConfig(dir, options.env);
  const environment = deployCfg?.environment ?? options.env;
  const fallbackConfigText = readConfigText(join(cwd, 'mistri.json'));
  const defaultSecrets = targetEnvNeeds(fallbackConfigText).secrets;
  const secrets = [...new Set(deployCfg?.secrets ?? defaultSecrets)].sort();
  const fallbackService = slugName(basename(cwd));

  if (target === 'cloudflare') {
    const wranglerPath = join(dir, 'wrangler.jsonc');
    let service = fallbackService;
    let image = './Dockerfile';
    let region = 'ENAM';
    let cpu = 'basic';
    let memory = '1GiB';
    let maxScale = 1;
    let env: Record<string, string> = {
      MISTRI_PUBLIC_URL: 'https://app.example.com',
      MISTRI_ALLOWED_HOSTS: 'app.example.com',
    };
    if (existsSync(wranglerPath)) {
      const wrangler = parseJsonc(readFileSync(wranglerPath, 'utf8')) as {
        name?: string;
        vars?: Record<string, string>;
        containers?: Array<{
          image?: string;
          instance_type?: string;
          max_instances?: number;
          constraints?: { regions?: string[] };
        }>;
      };
      if (wrangler.name) service = wrangler.name;
      const container = wrangler.containers?.[0];
      if (container?.image) image = container.image;
      if (container?.instance_type) {
        cpu = container.instance_type;
        memory = container.instance_type === 'standard-1' ? '4GiB' : container.instance_type === 'lite' ? '256MiB' : '1GiB';
      }
      if (typeof container?.max_instances === 'number') maxScale = container.max_instances;
      if (container?.constraints?.regions?.[0]) region = container.constraints.regions[0];
      if (wrangler.vars) env = sortedRecord(wrangler.vars);
    }
    const minScale = Math.min(1, maxScale);
    const merged = applyOverlayToSnapshot(target, { service, image, region, cpu, memory, minScale, maxScale, env }, deployCfg);
    const compute = {
      region: merged.region,
      cpu: merged.cpu,
      memory: merged.memory,
      minScale: merged.minScale,
      maxScale: merged.maxScale,
    };
    return Object.freeze({
      target,
      ...(environment ? { environment } : {}),
      service: merged.service,
      image: merged.image,
      digest: deterministicDigest(target, merged.service, merged.image, compute, Object.keys(merged.env), secrets, cwd, environment),
      ...compute,
      env: Object.freeze(sortedRecord(merged.env)),
      secrets: Object.freeze(secrets),
      traffic: Object.freeze([{ revision: 'latest', percent: 100 }]),
    });
  }

  if (target === 'cloudrun') {
    const specPath = join(dir, 'cloudrun.json');
    let service = fallbackService;
    let region = 'us-central1';
    let image = `us-central1-docker.pkg.dev/YOUR_GCP_PROJECT_ID/mistri/${service}`;
    let cpu = '1';
    let memory = '1Gi';
    let minScale = 1;
    let maxScale = 3;
    let env: Record<string, string> = {
      MISTRI_PUBLIC_URL: 'https://app.example.com',
      MISTRI_ALLOWED_HOSTS: 'app.example.com',
      MISTRI_TRUST_PROXY_HOPS: '1',
      MISTRI_DRAIN_DELAY: '0',
      MISTRI_SHUTDOWN_GRACE: '8',
    };
    if (existsSync(specPath)) {
      const spec = JSON.parse(readFileSync(specPath, 'utf8')) as {
        service?: string;
        region?: string;
        image?: string;
        cpu?: string;
        memory?: string;
        minInstances?: number;
        maxInstances?: number;
        vars?: Record<string, string>;
      };
      if (spec.service) service = spec.service;
      if (spec.region) region = spec.region;
      if (spec.image) image = spec.image;
      if (spec.cpu) cpu = String(spec.cpu);
      if (spec.memory) memory = String(spec.memory);
      if (typeof spec.minInstances === 'number') minScale = spec.minInstances;
      if (typeof spec.maxInstances === 'number') maxScale = spec.maxInstances;
      if (spec.vars) env = sortedRecord(spec.vars);
    }
    const merged = applyOverlayToSnapshot(target, { service, image, region, cpu, memory, minScale, maxScale, env }, deployCfg);
    const compute = {
      region: merged.region,
      cpu: merged.cpu,
      memory: merged.memory,
      minScale: merged.minScale,
      maxScale: merged.maxScale,
    };
    return Object.freeze({
      target,
      ...(environment ? { environment } : {}),
      service: merged.service,
      image: merged.image,
      digest: deterministicDigest(target, merged.service, merged.image, compute, Object.keys(merged.env), secrets, cwd, environment),
      ...compute,
      env: Object.freeze(sortedRecord(merged.env)),
      secrets: Object.freeze(secrets),
      traffic: Object.freeze([{ revision: 'latest', percent: 100 }]),
    });
  }

  if (target === 'fly') {
    const tomlPath = join(dir, FLY_TOML_FILE);
    let service = fallbackService;
    let region = 'iad';
    let image = '../../Dockerfile';
    let cpu = 'shared-cpu-1x';
    let memory = '1gb';
    let minScale = 1;
    let maxScale = 1;
    let env: Record<string, string> = {
      NODE_ENV: 'production',
      PORT: '3000',
      MISTRI_PUBLIC_URL: `https://${service}.fly.dev`,
      MISTRI_ALLOWED_HOSTS: `${service}.fly.dev`,
      MISTRI_TRUST_PROXY_HOPS: '1',
      MISTRI_DRAIN_DELAY: '2',
      MISTRI_SHUTDOWN_GRACE: '10',
    };
    if (existsSync(tomlPath)) {
      const parsed = parseFlyToml(readFileSync(tomlPath, 'utf8'));
      if (parsed.app) service = parsed.app;
      if (parsed.primaryRegion) region = parsed.primaryRegion;
      if (parsed.dockerfile) image = parsed.dockerfile;
      if (parsed.vmSize) cpu = parsed.vmSize;
      else if (parsed.vmCpuKind && parsed.vmCpus) cpu = `${parsed.vmCpuKind}-${parsed.vmCpus}x`;
      if (parsed.vmMemory) memory = parsed.vmMemory;
      if (typeof parsed.minMachinesRunning === 'number') {
        minScale = parsed.minMachinesRunning;
        maxScale = Math.max(maxScale, parsed.minMachinesRunning);
      }
      if (Object.keys(parsed.env).length > 0) env = sortedRecord(parsed.env);
    }
    const merged = applyOverlayToSnapshot(target, { service, image, region, cpu, memory, minScale, maxScale, env }, deployCfg);
    const compute = {
      region: merged.region,
      cpu: merged.cpu,
      memory: merged.memory,
      minScale: merged.minScale,
      maxScale: merged.maxScale,
    };
    return Object.freeze({
      target,
      ...(environment ? { environment } : {}),
      service: merged.service,
      image: merged.image,
      digest: deterministicDigest(target, merged.service, merged.image, compute, Object.keys(merged.env), secrets, cwd, environment),
      ...compute,
      env: Object.freeze(sortedRecord(merged.env)),
      secrets: Object.freeze(secrets),
      traffic: Object.freeze([{ revision: 'latest', percent: 100 }]),
    });
  }

  if (target === 'k8s') {
    const specPath = join(dir, K8S_SPEC_FILE);
    let namespace = 'default';
    let svcName = fallbackService;
    let service = `${namespace}/${svcName}`;
    let region = namespace;
    let image = `ghcr.io/YOUR_ORG/${svcName}`;
    let cpu = '1000m';
    let memory = '1Gi';
    let minScale = 2;
    let maxScale = 2;
    let env: Record<string, string> = {
      NODE_ENV: 'production',
      PORT: '3000',
      MISTRI_PUBLIC_URL: 'https://app.example.com',
      MISTRI_ALLOWED_HOSTS: 'app.example.com',
      MISTRI_TRUST_PROXY_HOPS: '1',
      MISTRI_DRAIN_DELAY: '5',
      MISTRI_SHUTDOWN_GRACE: '15',
    };
    if (existsSync(specPath)) {
      const spec = JSON.parse(readFileSync(specPath, 'utf8')) as {
        service?: string;
        namespace?: string;
        image?: string;
        cpuLimit?: string;
        cpu?: string;
        memoryLimit?: string;
        memory?: string;
        replicas?: number;
        vars?: Record<string, string>;
      };
      if (spec.namespace) namespace = spec.namespace;
      if (spec.service) svcName = spec.service;
      service = `${namespace}/${svcName}`;
      region = namespace;
      if (spec.image) image = spec.image;
      if (spec.cpuLimit ?? spec.cpu) cpu = String(spec.cpuLimit ?? spec.cpu);
      if (spec.memoryLimit ?? spec.memory) memory = String(spec.memoryLimit ?? spec.memory);
      if (typeof spec.replicas === 'number') {
        minScale = spec.replicas;
        maxScale = spec.replicas;
      }
      if (spec.vars) env = sortedRecord(spec.vars);
    }
    const merged = applyOverlayToSnapshot(target, { service, image, region, cpu, memory, minScale, maxScale, env }, deployCfg);
    const compute = {
      region: merged.region,
      cpu: merged.cpu,
      memory: merged.memory,
      minScale: merged.minScale,
      maxScale: merged.maxScale,
    };
    return Object.freeze({
      target,
      ...(environment ? { environment } : {}),
      service: merged.service,
      image: merged.image,
      digest: deterministicDigest(target, merged.service, merged.image, compute, Object.keys(merged.env), secrets, cwd, environment),
      ...compute,
      env: Object.freeze(sortedRecord(merged.env)),
      secrets: Object.freeze(secrets),
      traffic: Object.freeze([{ revision: 'latest', percent: 100 }]),
    });
  }

  // ECS Fargate
  const specPath = join(dir, 'ecs.json');
  let service = fallbackService;
  let region = 'us-east-1';
  let image = `YOUR_AWS_ACCOUNT_ID.dkr.ecr.us-east-1.amazonaws.com/${service}`;
  let cpu = '512';
  let memory = '1024';
  let minScale = 1;
  let maxScale = 1;
  let env: Record<string, string> = {
    MISTRI_PUBLIC_URL: 'https://app.example.com',
    MISTRI_ALLOWED_HOSTS: 'app.example.com',
    MISTRI_TRUST_PROXY: '10.0.0.0/16',
    MISTRI_DRAIN_DELAY: '0',
    MISTRI_SHUTDOWN_GRACE: '20',
  };
  if (existsSync(specPath)) {
    const spec = JSON.parse(readFileSync(specPath, 'utf8')) as {
      cluster?: string;
      service?: string;
      region?: string;
      image?: string;
      cpu?: string;
      memory?: string;
      desiredCount?: number;
      minScale?: number;
      maxScale?: number;
      vars?: Record<string, string>;
    };
    if (spec.service) service = spec.cluster ? `${spec.cluster}/${spec.service}` : spec.service;
    if (spec.region) region = spec.region;
    if (spec.image) image = spec.image;
    if (spec.cpu) cpu = String(spec.cpu);
    if (spec.memory) memory = String(spec.memory);
    if (typeof spec.desiredCount === 'number') {
      minScale = spec.desiredCount;
      maxScale = spec.desiredCount;
    }
    if (typeof spec.minScale === 'number') minScale = spec.minScale;
    if (typeof spec.maxScale === 'number') maxScale = spec.maxScale;
    if (spec.vars) env = sortedRecord(spec.vars);
  }
  const merged = applyOverlayToSnapshot(target, { service, image, region, cpu, memory, minScale, maxScale, env }, deployCfg);
  const compute = {
    region: merged.region,
    cpu: merged.cpu,
    memory: merged.memory,
    minScale: merged.minScale,
    maxScale: merged.maxScale,
  };
  return Object.freeze({
    target,
    ...(environment ? { environment } : {}),
    service: merged.service,
    image: merged.image,
    digest: deterministicDigest(target, merged.service, merged.image, compute, Object.keys(merged.env), secrets, cwd, environment),
    ...compute,
    env: Object.freeze(sortedRecord(merged.env)),
    secrets: Object.freeze(secrets),
    traffic: Object.freeze([{ revision: 'latest', percent: 100 }]),
  });
}

/** Parse `--current <json-file-or-inline-json>` into a partial deployment snapshot. */
export function parseCurrentPlanSnapshot(raw: string, cwd = process.cwd()): Partial<DeployPlanSnapshot> {
  const trimmed = raw.trim();
  let text: string;
  if (trimmed.startsWith('{')) {
    text = trimmed;
  } else {
    const file = resolve(cwd, trimmed);
    if (!existsSync(file)) {
      throw new Error(`--current file "${trimmed}" does not exist.`);
    }
    text = readFileSync(file, 'utf8');
  }
  const parsed = JSON.parse(text) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--current must be a JSON object describing the current deployment state.');
  }
  const envObj =
    parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)
      ? (parsed.env as Record<string, unknown>)
      : parsed.vars && typeof parsed.vars === 'object' && !Array.isArray(parsed.vars)
        ? (parsed.vars as Record<string, unknown>)
        : undefined;
  const env: Record<string, string> | undefined = envObj
    ? Object.fromEntries(Object.entries(envObj).map(([k, v]) => [k, String(v)]))
    : undefined;
  const minScale =
    typeof parsed.minScale === 'number'
      ? parsed.minScale
      : typeof parsed.minInstances === 'number'
        ? parsed.minInstances
        : typeof parsed.desiredCount === 'number'
          ? parsed.desiredCount
          : undefined;
  const maxScale =
    typeof parsed.maxScale === 'number'
      ? parsed.maxScale
      : typeof parsed.maxInstances === 'number'
        ? parsed.maxInstances
        : typeof parsed.desiredCount === 'number'
          ? parsed.desiredCount
          : undefined;
  const secrets = Array.isArray(parsed.secrets) ? parsed.secrets.filter((s): s is string => typeof s === 'string') : undefined;
  const traffic = Array.isArray(parsed.traffic) ? normalizeTraffic(parsed.traffic as TrafficSplit[]) : undefined;

  return {
    ...(typeof parsed.service === 'string' ? { service: parsed.service } : {}),
    ...(typeof parsed.image === 'string' ? { image: parsed.image } : {}),
    ...(typeof parsed.digest === 'string' ? { digest: parsed.digest } : {}),
    ...(typeof parsed.region === 'string' ? { region: parsed.region } : {}),
    ...(parsed.cpu !== undefined ? { cpu: String(parsed.cpu) } : {}),
    ...(parsed.memory !== undefined ? { memory: String(parsed.memory) } : {}),
    ...(minScale !== undefined ? { minScale } : {}),
    ...(maxScale !== undefined ? { maxScale } : {}),
    ...(env ? { env } : {}),
    ...(secrets ? { secrets } : {}),
    ...(traffic ? { traffic } : {}),
  };
}

function diffScalar<T>(field: string, before: T | undefined, after: T): DeployPlanChange<T> {
  if (before === undefined) return { field, action: 'add', before: null, after };
  if (before === after) return { field, action: 'unchanged', before, after };
  return { field, action: 'change', before, after };
}

/**
 * Compute a deterministic, secret-safe diff between `current` and `desired`
 * deployment snapshots. Secret values are compared internally to detect changes
 * and are NEVER included in the returned diff or rendered output.
 */
export function computeDeployPlanDiff(desired: DeployPlanSnapshot, current?: Partial<DeployPlanSnapshot> | null): DeployPlanDiff {
  const cur = current ?? undefined;
  const image = diffScalar('artifact.image', cur?.image, desired.image);
  const digest = diffScalar('artifact.digest', cur?.digest, desired.digest);
  const region = diffScalar('compute.region', cur?.region, desired.region);
  const cpu = diffScalar('compute.cpu', cur?.cpu, desired.cpu);
  const memory = diffScalar('compute.memory', cur?.memory, desired.memory);
  const minScale = diffScalar('compute.minScale', cur?.minScale, desired.minScale);
  const maxScale = diffScalar('compute.maxScale', cur?.maxScale, desired.maxScale);

  const curEnv = cur?.env ?? {};
  const desEnv = desired.env ?? {};
  const allEnvKeys = [...new Set([...Object.keys(curEnv), ...Object.keys(desEnv)])].sort();
  const envAdded: string[] = [];
  const envRemoved: string[] = [];
  const envChanged: string[] = [];
  const envUnchanged: string[] = [];

  for (const key of allEnvKeys) {
    const inCur = Object.hasOwn(curEnv, key);
    const inDes = Object.hasOwn(desEnv, key);
    if (!inCur && inDes) envAdded.push(key);
    else if (inCur && !inDes) envRemoved.push(key);
    else if (curEnv[key] !== desEnv[key]) envChanged.push(key);
    else envUnchanged.push(key);
  }

  const curSecrets = new Set(cur?.secrets ?? []);
  const desSecrets = new Set(desired.secrets ?? []);
  const allSecretKeys = [...new Set([...curSecrets, ...desSecrets])].sort();
  const secretsAdded = allSecretKeys.filter((k) => !curSecrets.has(k) && desSecrets.has(k));
  const secretsRemoved = allSecretKeys.filter((k) => curSecrets.has(k) && !desSecrets.has(k));
  const secretsUnchanged = allSecretKeys.filter((k) => curSecrets.has(k) && desSecrets.has(k));

  const beforeTraffic = normalizeTraffic(cur?.traffic);
  const afterTraffic = normalizeTraffic(desired.traffic);
  const trafficAction: DeployPlanDiff['traffic']['action'] =
    cur?.traffic === undefined ? 'add' : JSON.stringify(beforeTraffic) === JSON.stringify(afterTraffic) ? 'unchanged' : 'change';

  const changes: DeployPlanChange[] = [];
  for (const item of [image, digest, region, cpu, memory, minScale, maxScale]) {
    if (item.action !== 'unchanged') changes.push(item);
  }
  const declaredSecretSet = new Set(allSecretKeys);
  const safeVal = (key: string, val: string) => (isSecretEnvKey(key, declaredSecretSet) ? '[REDACTED]' : redactDatabaseUrl(val));
  for (const key of envAdded) {
    changes.push({ field: `env.${key}`, action: 'add', before: null, after: safeVal(key, desEnv[key]!) });
  }
  for (const key of envRemoved) {
    changes.push({ field: `env.${key}`, action: 'remove', before: safeVal(key, curEnv[key]!), after: null });
  }
  for (const key of envChanged) {
    changes.push({
      field: `env.${key}`,
      action: 'change',
      before: safeVal(key, curEnv[key]!),
      after: safeVal(key, desEnv[key]!),
    });
  }
  for (const key of secretsAdded) {
    changes.push({ field: `secrets.${key}`, action: 'add', before: null, after: '[REDACTED]' });
  }
  for (const key of secretsRemoved) {
    changes.push({ field: `secrets.${key}`, action: 'remove', before: '[REDACTED]', after: null });
  }
  if (trafficAction !== 'unchanged') {
    changes.push({ field: 'traffic', action: trafficAction, before: beforeTraffic, after: afterTraffic });
  }

  return Object.freeze({
    command: 'deploy-plan',
    dryRun: true,
    target: desired.target,
    targetAlias: displayTargetName(desired.target),
    ...(desired.environment ? { environment: desired.environment } : {}),
    service: desired.service,
    hasChanges: changes.length > 0,
    artifact: { image, digest },
    compute: { region, cpu, memory, minScale, maxScale },
    env: {
      added: Object.freeze(envAdded),
      removed: Object.freeze(envRemoved),
      changed: Object.freeze(envChanged),
      unchanged: Object.freeze(envUnchanged),
    },
    secrets: {
      added: Object.freeze(secretsAdded),
      removed: Object.freeze(secretsRemoved),
      unchanged: Object.freeze(secretsUnchanged),
    },
    traffic: {
      action: trafficAction,
      before: Object.freeze(beforeTraffic),
      after: Object.freeze(afterTraffic),
    },
    changes: Object.freeze(changes),
  });
}

function fmtChange<T>(label: string, change: DeployPlanChange<T>): string {
  const sym = change.action === 'add' ? '+' : change.action === 'remove' ? '-' : change.action === 'change' ? '~' : ' ';
  if (change.action === 'add') return `  ${sym} ${label.padEnd(12)} ${String(change.after)}`;
  if (change.action === 'change') return `  ${sym} ${label.padEnd(12)} ${String(change.before)} -> ${String(change.after)}`;
  return `  ${sym} ${label.padEnd(12)} ${String(change.after)} (unchanged)`;
}

function fmtTraffic(splits: readonly TrafficSplit[]): string {
  return splits.length ? splits.map((s) => `${s.revision}=${s.percent}%`).join(', ') : '(none)';
}

/** Format a `DeployPlanDiff` as deterministic human-readable text (never prints secret values). */
export function formatDeployPlanDiff(diff: DeployPlanDiff): string {
  const envLabel = diff.environment ? `, env=${diff.environment}` : '';
  const lines = [
    `Deploy plan (dry-run, ${diff.targetAlias}${envLabel}): ${diff.service} — ${diff.hasChanges ? `${diff.changes.length} change${diff.changes.length === 1 ? '' : 's'}` : 'no changes'}`,
    fmtChange('image', diff.artifact.image),
    fmtChange('digest', diff.artifact.digest),
    fmtChange('region', diff.compute.region),
    fmtChange('cpu', diff.compute.cpu),
    fmtChange('memory', diff.compute.memory),
    fmtChange('min-scale', diff.compute.minScale),
    fmtChange('max-scale', diff.compute.maxScale),
  ];

  const envParts: string[] = [];
  for (const k of diff.env.added) envParts.push(`+${k}`);
  for (const k of diff.env.removed) envParts.push(`-${k}`);
  for (const k of diff.env.changed) envParts.push(`~${k}`);
  lines.push(
    `  ${envParts.length ? '~' : ' '} ${'env'.padEnd(12)} ${envParts.length ? envParts.join(', ') : `unchanged (${diff.env.unchanged.length} keys)`}`,
  );

  const secretParts: string[] = [];
  for (const k of diff.secrets.added) secretParts.push(`+${k}`);
  for (const k of diff.secrets.removed) secretParts.push(`-${k}`);
  lines.push(
    `  ${secretParts.length ? '~' : ' '} ${'secrets'.padEnd(12)} ${secretParts.length ? secretParts.join(', ') : `unchanged (${diff.secrets.unchanged.length} keys)`}`,
  );

  const tSym = diff.traffic.action === 'add' ? '+' : diff.traffic.action === 'change' ? '~' : ' ';
  const tText =
    diff.traffic.action === 'change'
      ? `${fmtTraffic(diff.traffic.before)} -> ${fmtTraffic(diff.traffic.after)}`
      : `${fmtTraffic(diff.traffic.after)}${diff.traffic.action === 'unchanged' ? ' (unchanged)' : ''}`;
  lines.push(`  ${tSym} ${'traffic'.padEnd(12)} ${tText}`);

  return lines.join('\n');
}
