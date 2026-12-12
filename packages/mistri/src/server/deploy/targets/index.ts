/**
 * Deploy target registry and directory auto-detection across Cloudflare Containers, Google Cloud Run,
 * AWS ECS Fargate, Fly.io, and Kubernetes.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findBaseDeployConfigFile } from '../environments.js';
import type { DeployConfig, DeployFlags, DeployTargetName } from '../types.js';
import { cloudflareAdapter } from './cloudflare.js';
import { cloudrunAdapter } from './cloudrun.js';
import { ecsAdapter } from './ecs.js';
import { flyAdapter } from './fly.js';
import { k8sAdapter } from './k8s.js';
import type { DeployTargetAdapter } from './types.js';

export const DEPLOY_TARGETS: readonly DeployTargetName[] = ['cloudflare', 'cloudrun', 'ecs', 'fly', 'k8s'];

const ADAPTERS: Readonly<Record<DeployTargetName, DeployTargetAdapter>> = {
  cloudflare: cloudflareAdapter,
  cloudrun: cloudrunAdapter,
  ecs: ecsAdapter,
  fly: flyAdapter,
  k8s: k8sAdapter,
};

export function isDeployTarget(value: string | undefined): value is DeployTargetName {
  return value === 'cloudflare' || value === 'cloudrun' || value === 'ecs' || value === 'fly' || value === 'k8s';
}

export function getAdapter(target: DeployTargetName): DeployTargetAdapter {
  return ADAPTERS[target];
}

/** Infer target from marker files in `dir` when `mistri-deploy.json` omits `target` (pre-1.2 projects). */
export function detectTargetInDir(dir: string): DeployTargetName {
  if (existsSync(join(dir, 'cloudrun.json'))) return 'cloudrun';
  if (existsSync(join(dir, 'ecs.json'))) return 'ecs';
  if (existsSync(join(dir, 'fly.toml'))) return 'fly';
  if (existsSync(join(dir, 'k8s.json')) || existsSync(join(dir, 'manifests.yaml'))) return 'k8s';
  return 'cloudflare';
}

/**
 * Resolve the deploy directory for non-init commands:
 * - Explicit `--dir <dir>` always wins.
 * - Explicit `--target <name>` selects `deploy/<name>`.
 * - Otherwise auto-detect among `deploy/{cloudflare,cloudrun,ecs,fly,k8s}` when exactly one exists; if multiple exist,
 *   refuse and ask for `--target` or `--dir`; if none exist, fall back to `deploy/cloudflare` so the missing-config
 *   message matches existing behavior.
 */
export function resolveDeployDir(flags: Pick<DeployFlags, 'dir' | 'dirExplicit' | 'target'>): string {
  if (flags.dirExplicit) return flags.dir;
  if (flags.target) return resolve(ADAPTERS[flags.target].defaultDir);
  const found = DEPLOY_TARGETS.map((name) => ({ name, dir: resolve(ADAPTERS[name].defaultDir) })).filter(({ dir }) =>
    Boolean(findBaseDeployConfigFile(dir)),
  );
  if (found.length === 1) return found[0].dir;
  if (found.length > 1) {
    throw new Error(
      `multiple deploy targets are initialized (${found.map((f) => f.name).join(', ')}). Pass --target <${found.map((f) => f.name).join('|')}> or --dir <dir>.`,
    );
  }
  return flags.dir;
}

/** Resolve the adapter for an initialized deploy directory + config. */
export function adapterFor(dir: string, config?: Partial<DeployConfig>, explicit?: DeployTargetName): DeployTargetAdapter {
  const target = explicit ?? config?.target ?? detectTargetInDir(dir);
  return ADAPTERS[target];
}
