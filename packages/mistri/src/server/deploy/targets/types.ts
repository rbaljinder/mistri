/**
 * Target adapter contract for `mistri deploy`: Cloudflare Containers, Google Cloud Run, and AWS ECS Fargate.
 *
 * Every target shares the same safety rails (dirty-tree refusal, `mistri check --deploy --target <t>`,
 * expand/contract migration lint, `--backup-check`, forward-only migrations + stores, `__mistri_deploys` ledger,
 * `/readyz` fingerprint verification, landing + asset smoke, and contract-safe rollback). Each adapter owns only
 * the platform-specific scaffolding, secret comparison, push, roll, rollback, status listing, and log tailing.
 */
import type { DeployConfig, DeployFlags, DeployRow, DeployRunner, DeployTargetName } from '../types.js';

export interface TargetInitRequest extends Omit<DeployConfig, 'secrets' | 'optionalSecrets'> {
  dir: string;
  configText?: string;
  sourceTexts?: string[];
  appName?: string;
  profiled?: ReadonlyArray<keyof DeployConfig>;
  force: boolean;
}

export interface TargetDescriptor {
  target: DeployTargetName;
  /** Human label for status/plan headers (e.g. "Cloudflare", "Google Cloud Run", "AWS ECS Fargate"). */
  label: string;
  /** Worker, Cloud Run service, or ECS service name. */
  name: string;
  /** Public https:// URL where `/readyz` and landing smoke are verified (no trailing slash). */
  url: string;
  /** Capacity summary printed in the deploy plan (`instance` line). */
  capacity: string;
  /** Whether MISTRI_SERVER_TIMING=1 is set on the target. */
  serverTiming: boolean;
  /** Target-specific parsed metadata forwarded to adapter hooks. */
  meta: Record<string, unknown>;
}

export interface TargetPlanCheck {
  secrets: { present: string[]; missing: string[]; optionalUnset: string[] };
  refusals: string[];
  warnings: string[];
}

export interface DeployTargetAdapter {
  readonly name: DeployTargetName;
  readonly label: string;
  readonly defaultDir: string;
  /** Human label for a deployed version (e.g. "Worker version", "Cloud Run revision", "ECS task definition"). */
  readonly versionLabel: string;
  /** Generate scaffold files for `mistri deploy init <target>`. */
  initFiles(request: TargetInitRequest): Array<{ path: string; content: string }>;
  /** Post-init guidance printed after writing scaffold files. */
  initNextSteps(dir: string, secrets: readonly string[]): string;
  /** Read and validate target configuration files from `dir`. */
  describe(dir: string): TargetDescriptor;
  /** Target-specific plan checks: secret name comparison, capacity/timeout invariants, host credentials. */
  checkPlan(runner: DeployRunner, descriptor: TargetDescriptor, config: DeployConfig, flags: DeployFlags): Promise<TargetPlanCheck>;
  /** Build/push image or worker bundle and deploy with `MISTRI_DEPLOY_ID=<deployId>`. */
  push(
    runner: DeployRunner,
    descriptor: TargetDescriptor,
    config: DeployConfig,
    flags: DeployFlags,
    context: { deployId: string; buildId: string; gitSha: string | null },
  ): Promise<{ ok: true; version: string | null; servingPhrase: string } | { ok: false; error: string }>;
  /** Wait (and optionally trigger rollout fallback) until `/readyz` matches `{ deployId, buildId }`. */
  roll(
    runner: DeployRunner,
    descriptor: TargetDescriptor,
    expected: { deployId: string; buildId: string },
    flags: DeployFlags,
    options: { restart: boolean; timeoutMs: number },
  ): Promise<{ ok: true } | { ok: false; saw: string }>;
  /** Validate prerequisites before running `verify --roll` or `rollback`. Return an error message to refuse (exit 7). */
  validateRollPrereqs?(runner: DeployRunner, flags: DeployFlags, mode: 'verify' | 'rollback'): string | undefined;
  /** Roll back to a previously recorded target version. */
  rollback(
    runner: DeployRunner,
    descriptor: TargetDescriptor,
    targetRow: DeployRow,
    flags: DeployFlags,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Recent platform deployments formatted as display lines for `mistri deploy status`. */
  listDeployments(runner: DeployRunner, descriptor: TargetDescriptor, flags: DeployFlags): Promise<string[]>;
  /** Tail platform logs for `mistri deploy logs`. */
  logs(runner: DeployRunner, descriptor: TargetDescriptor, flags: DeployFlags): Promise<number>;
}
