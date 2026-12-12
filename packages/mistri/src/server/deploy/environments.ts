/**
 * Multi-environment deployment configuration overlays (`--env <name>`, e.g. `staging`, `production`).
 *
 * Resolves environment-specific overrides from either an inline `environments: { <env>: { ... } }`
 * block inside `mistri.deploy.json` / `mistri-deploy.json` or a companion `mistri.deploy.<env>.json` /
 * `mistri-deploy.<env>.json` file (or both, with companion overrides layering on top of inline ones).
 *
 * Strictly rejects unknown keys, invalid environment names, and prototype-polluting keys
 * (`__proto__`, `constructor`, `prototype`) at every nesting level, and provides secret-redaction
 * helpers so raw secret values and database credentials never appear in plans, diffs, or doctor output.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeployConfig, DeployTargetName } from './types.js';

function normalizeDeployTarget(value: string | undefined): DeployTargetName | undefined {
  if (value === 'cloud-run') return 'cloudrun';
  if (value === 'kubernetes') return 'k8s';
  if (value === 'cloudflare' || value === 'cloudrun' || value === 'ecs' || value === 'fly' || value === 'k8s') return value;
  return undefined;
}

const DEPLOY_CONFIG_FILES = ['mistri-deploy.json', 'mistri.deploy.json'] as const;

const ENV_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_KEY_RE = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|PRIVATE|DATABASE_URL|^PG/i;

export type DeployHealthProbe =
  | string
  | Readonly<{
      readonly readiness?: string;
      readonly liveness?: string;
    }>;

/** Validated environment-specific overrides layered onto a base deploy configuration. */
export interface DeployEnvironmentOverlay {
  readonly target?: DeployTargetName;
  readonly app?: string;
  readonly appEntry?: string;
  readonly out?: string;
  readonly config?: string;
  readonly commands?: string;
  readonly jobs?: string;
  readonly policy?: string;
  readonly service?: string;
  readonly region?: string;
  readonly domain?: string;
  readonly url?: string;
  readonly instanceSize?: string;
  readonly instanceType?: string;
  readonly cpu?: string;
  readonly memory?: string;
  readonly replicas?: number;
  readonly minInstances?: number;
  readonly maxInstances?: number;
  readonly minScale?: number;
  readonly maxScale?: number;
  readonly desiredCount?: number;
  readonly port?: number;
  readonly healthProbe?: DeployHealthProbe;
  readonly healthPath?: string;
  readonly database?: string;
  readonly databaseRef?: string;
  readonly dbRef?: string;
  readonly migrateUrlEnv?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly vars?: Readonly<Record<string, string>>;
  readonly secrets?: readonly string[];
  readonly optionalSecrets?: readonly string[];
  readonly backupCheck?: string;
  readonly smoke?: string;
  readonly project?: string;
  readonly cluster?: string;
  readonly family?: string;
  readonly subnets?: readonly string[];
  readonly securityGroups?: readonly string[];
  readonly image?: string;
  readonly secretPrefix?: string;
  readonly vmSize?: string;
  readonly autoStopMachines?: boolean | 'off' | 'stop' | 'suspend';
  readonly minMachinesRunning?: number;
  readonly namespace?: string;
  readonly host?: string;
  readonly tlsSecret?: string;
  readonly ingressClass?: string;
  readonly cpuRequest?: string;
  readonly cpuLimit?: string;
  readonly memoryRequest?: string;
  readonly memoryLimit?: string;
  readonly secretName?: string;
}

const ALLOWED_OVERLAY_KEYS = new Set<string>([
  'target',
  'app',
  'appEntry',
  'out',
  'config',
  'commands',
  'jobs',
  'policy',
  'service',
  'region',
  'domain',
  'url',
  'instanceSize',
  'instanceType',
  'cpu',
  'memory',
  'replicas',
  'minInstances',
  'maxInstances',
  'minScale',
  'maxScale',
  'desiredCount',
  'port',
  'healthProbe',
  'healthPath',
  'database',
  'databaseRef',
  'dbRef',
  'migrateUrlEnv',
  'env',
  'vars',
  'secrets',
  'optionalSecrets',
  'backupCheck',
  'smoke',
  'project',
  'cluster',
  'family',
  'subnets',
  'securityGroups',
  'image',
  'secretPrefix',
  'vmSize',
  'autoStopMachines',
  'minMachinesRunning',
  'namespace',
  'host',
  'tlsSecret',
  'ingressClass',
  'cpuRequest',
  'cpuLimit',
  'memoryRequest',
  'memoryLimit',
  'secretName',
]);

const ALLOWED_BASE_KEYS = new Set<string>([...ALLOWED_OVERLAY_KEYS, 'environments']);
const ALLOWED_HEALTH_PROBE_KEYS = new Set<string>(['readiness', 'liveness']);

/** Validate an `--env <name>` value, rejecting path separators, empty strings, and prototype keys. */
export function assertValidEnvironmentName(name: string): string {
  const trimmed = name.trim();
  if (!ENV_NAME_RE.test(trimmed) || UNSAFE_KEYS.has(trimmed)) {
    throw new Error(
      `invalid environment name "${name}": use letters, digits, hyphens, or underscores starting with a letter (e.g. staging, production).`,
    );
  }
  return trimmed;
}

/** Parse a JSON object while strictly rejecting prototype-polluting keys at every depth. */
export function parseSafeJsonObject(text: string, where: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (key, value: unknown) => {
      if (UNSAFE_KEYS.has(key)) {
        throw new Error(`${where} contains forbidden property "${key}".`);
      }
      return value;
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes('forbidden property')) throw error;
    throw new Error(`${where} is not valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${where} must be a JSON object.`);
  }
  return copyPlainObject(parsed as Record<string, unknown>, where);
}

function copyPlainObject(input: Record<string, unknown>, where: string): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(input)) {
    if (UNSAFE_KEYS.has(key)) {
      throw new Error(`${where} contains forbidden property "${key}".`);
    }
    const value = input[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = copyPlainObject(value as Record<string, unknown>, `${where}.${key}`);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function assertNonEmptyString(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${where} must be a non-empty string.`);
  }
  return value;
}

function assertPositiveInt(value: unknown, where: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`${where} must be an integer >= ${min}.`);
  }
  return value;
}

function assertStringList(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${where} must be an array of non-empty strings.`);
  }
  return Object.freeze([...value]);
}

function assertStringMap(value: unknown, where: string): Readonly<Record<string, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where} must be an object mapping variable names to string values.`);
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) {
    if (UNSAFE_KEYS.has(key)) throw new Error(`${where} contains forbidden property "${key}".`);
    const entry = record[key];
    if (typeof entry !== 'string') {
      throw new Error(`${where}.${key} must be a string.`);
    }
    out[key] = entry;
  }
  return Object.freeze(out);
}

function validateHealthProbe(value: unknown, where: string): DeployHealthProbe {
  if (typeof value === 'string') {
    if (!value.trim()) throw new Error(`${where} must be a non-empty path string.`);
    return value;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where} must be a path string or an object with { readiness?, liveness? }.`);
  }
  const obj = value as Record<string, unknown>;
  const out: { readiness?: string; liveness?: string } = {};
  for (const key of Object.keys(obj)) {
    if (UNSAFE_KEYS.has(key) || !ALLOWED_HEALTH_PROBE_KEYS.has(key)) {
      throw new Error(`${where} has unknown key "${key}". Allowed keys: readiness, liveness.`);
    }
    const v = obj[key];
    if (v !== undefined) {
      out[key as 'readiness' | 'liveness'] = assertNonEmptyString(v, `${where}.${key}`);
    }
  }
  return Object.freeze(out);
}

/** Strictly validate an overlay object, refusing unknown keys, prototype pollution, and invalid field types. */
export function validateEnvironmentOverlay(raw: unknown, where: string): DeployEnvironmentOverlay {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${where} must be a JSON object.`);
  }
  const record = copyPlainObject(raw as Record<string, unknown>, where);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (!ALLOWED_OVERLAY_KEYS.has(key)) {
      throw new Error(`${where} has unknown key "${key}".`);
    }
    const value = record[key];
    if (value === undefined) continue;
    switch (key) {
      case 'target': {
        const normalized = typeof value === 'string' ? normalizeDeployTarget(value) : undefined;
        if (!normalized)
          throw new Error(`${where}.target must be "cloudflare", "cloudrun" ("cloud-run"), "ecs", "fly", or "k8s" ("kubernetes").`);
        out.target = normalized;
        break;
      }
      case 'cpu':
      case 'memory':
      case 'cpuRequest':
      case 'cpuLimit':
      case 'memoryRequest':
      case 'memoryLimit': {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
          out[key] = String(value);
        } else {
          out[key] = assertNonEmptyString(value, `${where}.${key}`);
        }
        break;
      }
      case 'replicas':
      case 'desiredCount':
        out[key] = assertPositiveInt(value, `${where}.${key}`, 1);
        break;
      case 'minInstances':
      case 'maxInstances':
      case 'minScale':
      case 'maxScale':
      case 'minMachinesRunning':
        out[key] = assertPositiveInt(value, `${where}.${key}`, 0);
        break;
      case 'autoStopMachines': {
        if (typeof value === 'boolean' || value === 'off' || value === 'stop' || value === 'suspend') {
          out.autoStopMachines = value;
        } else {
          throw new Error(`${where}.autoStopMachines must be a boolean or one of "off", "stop", "suspend".`);
        }
        break;
      }
      case 'port': {
        const port = assertPositiveInt(value, `${where}.port`, 1);
        if (port > 65535) throw new Error(`${where}.port must be between 1 and 65535.`);
        out.port = port;
        break;
      }
      case 'healthProbe':
        out.healthProbe = validateHealthProbe(value, `${where}.healthProbe`);
        break;
      case 'env':
      case 'vars':
        out[key] = assertStringMap(value, `${where}.${key}`);
        break;
      case 'secrets':
      case 'optionalSecrets':
      case 'subnets':
      case 'securityGroups':
        out[key] = assertStringList(value, `${where}.${key}`);
        break;
      case 'secretPrefix':
        if (typeof value !== 'string') throw new Error(`${where}.secretPrefix must be a string.`);
        out.secretPrefix = value;
        break;
      default:
        out[key] = assertNonEmptyString(value, `${where}.${key}`);
        break;
    }
  }
  return Object.freeze(out as DeployEnvironmentOverlay);
}

/** Find the base deploy config file in `dir`, supporting both `mistri-deploy.json` and `mistri.deploy.json`. */
export function findBaseDeployConfigFile(dir: string): string | undefined {
  for (const name of DEPLOY_CONFIG_FILES) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Find a companion overlay file (`mistri.deploy.<env>.json` or `mistri-deploy.<env>.json`) in `dir`. */
export function findCompanionOverlayFile(dir: string, envName: string): string | undefined {
  const safeEnv = assertValidEnvironmentName(envName);
  const candidates = [join(dir, `mistri.deploy.${safeEnv}.json`), join(dir, `mistri-deploy.${safeEnv}.json`)];
  const found = candidates.filter((file) => existsSync(file));
  if (found.length > 1) {
    throw new Error(`ambiguous environment overlay files for "${safeEnv}": found both ${found.join(' and ')}. Keep only one.`);
  }
  return found[0];
}

function mergeRecords(
  base: Readonly<Record<string, string>> | undefined,
  over: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!base && !over) return undefined;
  const merged: Record<string, string> = {};
  const keys = [...new Set([...Object.keys(base ?? {}), ...Object.keys(over ?? {})])].sort();
  for (const key of keys) {
    if (UNSAFE_KEYS.has(key)) continue;
    merged[key] = over && Object.hasOwn(over, key) ? over[key]! : base![key]!;
  }
  return merged;
}

function mergeHealthProbes(base: DeployHealthProbe | undefined, over: DeployHealthProbe | undefined): DeployHealthProbe | undefined {
  if (over === undefined) return base;
  if (typeof over === 'string' || base === undefined || typeof base === 'string') return over;
  return Object.freeze({ ...base, ...over });
}

function mergeOverlays(base: DeployEnvironmentOverlay, over: DeployEnvironmentOverlay): DeployEnvironmentOverlay {
  const mergedEnv = mergeRecords(base.env ?? base.vars, over.env ?? over.vars);
  const mergedHealthProbe = mergeHealthProbes(base.healthProbe, over.healthProbe);
  const combined: Record<string, unknown> = { ...base, ...over };
  if (mergedEnv !== undefined) {
    combined.env = Object.freeze(mergedEnv);
    delete combined.vars;
  }
  if (mergedHealthProbe !== undefined) {
    combined.healthProbe = mergedHealthProbe;
  }
  return Object.freeze(combined as DeployEnvironmentOverlay);
}

/** Validate the base deploy config object and its optional inline `environments` block. */
function validateBaseDeployObject(
  raw: Record<string, unknown>,
  where: string,
): { base: DeployEnvironmentOverlay; inlineEnvs: Readonly<Record<string, DeployEnvironmentOverlay>> } {
  const copy = copyPlainObject(raw, where);
  const baseOnly: Record<string, unknown> = {};
  const inlineEnvs: Record<string, DeployEnvironmentOverlay> = Object.create(null);

  for (const key of Object.keys(copy)) {
    if (!ALLOWED_BASE_KEYS.has(key)) {
      throw new Error(`${where} has unknown key "${key}".`);
    }
    if (key === 'environments') {
      const envsVal = copy.environments;
      if (envsVal === undefined) continue;
      if (!envsVal || typeof envsVal !== 'object' || Array.isArray(envsVal)) {
        throw new Error(`${where}.environments must be an object keyed by environment name.`);
      }
      const envsRec = envsVal as Record<string, unknown>;
      for (const envKey of Object.keys(envsRec)) {
        const safeName = assertValidEnvironmentName(envKey);
        inlineEnvs[safeName] = validateEnvironmentOverlay(envsRec[envKey], `${where}.environments.${safeName}`);
      }
    } else {
      baseOnly[key] = copy[key];
    }
  }
  return { base: validateEnvironmentOverlay(baseOnly, where), inlineEnvs };
}

interface ResolvedDeployOverlay {
  readonly config: Partial<DeployConfig>;
  readonly overlay?: DeployEnvironmentOverlay;
  readonly environment?: string;
  readonly sources: readonly string[];
}

/**
 * Resolve a base deploy config object and optional `--env <name>` overlay
 * (combining inline `environments[env]` and companion `mistri.deploy.<env>.json`
 * or `mistri-deploy.<env>.json`) deterministically without mutating inputs.
 */
export function resolveEnvironmentOverlay(
  baseRaw: Record<string, unknown>,
  dir: string,
  envName?: string,
  baseWhere = 'deploy config',
): ResolvedDeployOverlay {
  const { base, inlineEnvs } = validateBaseDeployObject(baseRaw, baseWhere);
  const sources: string[] = [baseWhere];

  if (envName === undefined) {
    const config: Partial<DeployConfig> = { ...(base as Partial<DeployConfig>) };
    return Object.freeze({ config, sources: Object.freeze(sources) });
  }

  const safeEnv = assertValidEnvironmentName(envName);
  const inline = Object.hasOwn(inlineEnvs, safeEnv) ? inlineEnvs[safeEnv] : undefined;
  const companionPath = findCompanionOverlayFile(dir, safeEnv);
  const companion = companionPath
    ? validateEnvironmentOverlay(parseSafeJsonObject(readFileSync(companionPath, 'utf8'), companionPath), companionPath)
    : undefined;

  if (!inline && !companion) {
    const available = Object.keys(inlineEnvs).sort();
    const hint = available.length
      ? ` Available inline environments: ${available.join(', ')}.`
      : ` Add an "environments.${safeEnv}" block or create mistri.deploy.${safeEnv}.json.`;
    throw new Error(`deploy environment "${safeEnv}" is not defined in ${dir}.${hint}`);
  }

  let effectiveOverlay: DeployEnvironmentOverlay = {};
  if (inline) {
    effectiveOverlay = mergeOverlays(effectiveOverlay, inline);
    sources.push(`${baseWhere}#environments.${safeEnv}`);
  }
  if (companion && companionPath) {
    effectiveOverlay = mergeOverlays(effectiveOverlay, companion);
    sources.push(companionPath);
  }

  const merged = mergeOverlays(base, effectiveOverlay);
  const config: Partial<DeployConfig> = {
    ...(merged as Partial<DeployConfig>),
    environment: safeEnv,
  };
  return Object.freeze({
    config,
    overlay: effectiveOverlay,
    environment: safeEnv,
    sources: Object.freeze(sources),
  });
}

/** Redact credentials from a database URL (e.g. `postgres://user:pass@host/db` -> `postgres://[REDACTED]@host/db`). */
export function redactDatabaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^postgres(ql)?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) {
        const auth = '[REDACTED]@';
        const host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
        return `${parsed.protocol}//${auth}${host}${parsed.pathname}${parsed.search}`;
      }
      return trimmed;
    } catch {
      return trimmed.replace(/\/\/[^/@\s]+@/, '//[REDACTED]@');
    }
  }
  return trimmed;
}

/** Return the list of keys in a non-secret `env`/`vars` map that look like hardcoded secrets. */
export function findPlaintextSecretEnvKeys(
  env: Readonly<Record<string, string>> | undefined,
  declaredSecrets?: ReadonlySet<string>,
): readonly string[] {
  if (!env) return [];
  const bad: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    const looksSecret = Boolean(declaredSecrets?.has(key)) || SECRET_KEY_RE.test(key);
    if (!looksSecret) continue;
    // Allow `${ENV_REF}` placeholders; reject literal credential values.
    if (!/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value.trim())) {
      bad.push(key);
    }
  }
  return Object.freeze(bad.sort());
}

/** Resolve the effective database connection reference from an overlay or base config. */
export function databaseRefOf(config: Partial<DeployConfig> | DeployEnvironmentOverlay | undefined): string | undefined {
  if (!config) return undefined;
  return config.databaseRef ?? config.dbRef ?? config.database ?? config.migrateUrlEnv;
}

/** Resolve the effective health probe paths (`readiness`, `liveness`) from an overlay or base config. */
export function healthProbeOf(config: Partial<DeployConfig> | DeployEnvironmentOverlay | undefined): {
  readonly readiness?: string;
  readonly liveness?: string;
} {
  if (!config) return {};
  const probe = config.healthProbe ?? config.healthPath;
  if (!probe) return {};
  if (typeof probe === 'string') return { readiness: probe };
  return {
    ...(probe.readiness !== undefined ? { readiness: probe.readiness } : {}),
    ...(probe.liveness !== undefined ? { liveness: probe.liveness } : {}),
  };
}
