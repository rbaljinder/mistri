/**
 * The plan: everything `mistri deploy` will do, read before anything changes, and the reasons it would refuse.
 *
 * It reuses what `check --deploy` already judges (stores, secrets, connection math) and the migration-safety lint
 * over the migrations not yet applied. A secret is compared by name through `wrangler secret list`: its value is
 * never read. A contract migration (one marked `-- mistri: contract`) is a forward-only step of its own, so it
 * refuses unless the operator says `--allow-contract`.
 */
import { migrationFindings } from '../build/migrationSafety.js';
import { readConfig } from './config.js';
import { adapterFor } from './targets/index.js';
import type { DeployTargetAdapter, TargetDescriptor } from './targets/types.js';
import type { CheckFinding, DeployConfig, DeployFlags, DeployRunner } from './types.js';

export interface Plan {
  adapter: DeployTargetAdapter;
  descriptor: TargetDescriptor;
  config: DeployConfig;
  environment?: string;
  git: { sha: string | null; dirty: boolean };
  findings: CheckFinding[];
  secrets: { present: string[]; missing: string[]; optionalUnset: string[] };
  /** The connection math `check --deploy` printed, one line a database. */
  connections: string[];
  migrations: { pending: string[]; contract: string[]; breaking: string[] };
  /** Internal platform stores that will be upgraded by `migrate stores up` during this deploy. */
  stores?: { behind: string[] };
  /** Structural schema-parity gate result when configured on the runner. */
  schemaParity?: { ok: boolean; summary: string[] };
  backup: string | undefined;
  refusals: string[];
  warnings: string[];
}

/** The migration-safety lint is judged here over the pending files only, so check's own copy of it is set aside. */
const SAFETY = 'migration-breaks-running-code';

/** How many warnings the plan prints without --verbose. */
const WARNINGS_SHOWN = 3;

export async function makePlan(runner: DeployRunner, flags: DeployFlags, request: Partial<DeployConfig> = {}): Promise<Plan> {
  const stored = readConfig(flags.dir, process.env, flags.env);
  const config: DeployConfig = { ...stored, ...request, ...(flags.backupCheck !== undefined ? { backupCheck: flags.backupCheck } : {}) };
  if (flags.smoke !== undefined) config.smoke = flags.smoke;
  const adapter = adapterFor(flags.dir, config, flags.target);
  const descriptor = adapter.describe(flags.dir);
  const refusals: string[] = [];
  const warnings: string[] = [];

  const git = await runner.git();
  if (git.dirty && !flags.allowDirty)
    refusals.push(
      'the working tree has uncommitted changes, so the deploy would not be the commit it records. Commit them, or pass --allow-dirty.',
    );

  const { problems: all, connections } = await runner.check();
  const findings = all.filter((found) => found.code !== SAFETY);
  for (const found of findings.filter((each) => each.severity === 'error'))
    refusals.push(`check --deploy: ${found.message}${found.fix ? ` Fix: ${found.fix}` : ''}`);
  for (const found of findings.filter((each) => each.severity === 'warning')) warnings.push(`check --deploy: ${found.message}`);

  const migrations: Plan['migrations'] = { pending: [], contract: [], breaking: [] };
  try {
    const { files: pending, problems } = await runner.migrations.pending();
    /* A history that does not match the directory (a recorded file gone from it, a changed checksum) makes "pending" a
       guess: a run would apply nothing and say so. Each problem is a refusal, whatever the rest of the plan says. */
    for (const problem of problems) refusals.push(`migrations: ${problem}`);
    migrations.pending = pending.map((file) => file.script);
    for (const file of pending) {
      const found = migrationFindings(file.script, file.sql);
      if (found.some((each) => each.severity === 'info')) migrations.contract.push(file.script);
      for (const each of found.filter((one) => one.severity !== 'info')) {
        migrations.breaking.push(file.script);
        const text = `${each.message} Fix: ${each.fix}`;
        (each.severity === 'error' ? refusals : warnings).push(`migration: ${text}`);
      }
    }
    if (migrations.contract.length && !flags.allowContract)
      refusals.push(
        `${migrations.contract.join(', ')} is a contract step (marked "-- mistri: contract"): it removes what the code still running uses, and cannot be rolled back past. ` +
          'Deploy the code that stopped using it first, then run this with --allow-contract.',
      );
  } catch (error) {
    refusals.push(
      `the migration history could not be read over ${flags.migrateUrl ? '--migrate-url' : 'the App connection'}: ${(error as Error).message}`,
    );
  }

  let stores: Plan['stores'];
  if (runner.migrations.storesPending) {
    try {
      const storeCheck = await runner.migrations.storesPending();
      stores = { behind: [...storeCheck.behind] };
      for (const problem of storeCheck.problems) refusals.push(`stores: ${problem}`);
    } catch (error) {
      refusals.push(`store migration readiness could not be checked: ${(error as Error).message}`);
    }
  }

  let schemaParity: Plan['schemaParity'];
  if (runner.migrations.schemaParity) {
    try {
      const parity = await runner.migrations.schemaParity();
      schemaParity = { ok: parity.ok, summary: [...parity.summary] };
      if (!parity.ok) {
        if (parity.summary.length) {
          for (const drift of parity.summary) refusals.push(`schema parity: ${drift}`);
        } else {
          refusals.push('schema parity check failed; run `mistri migrate check --against <config>` to inspect drift.');
        }
      }
    } catch (error) {
      refusals.push(`schema parity could not be checked: ${(error as Error).message}`);
    }
  }

  const targetCheck = await adapter.checkPlan(runner, descriptor, config, flags);
  refusals.push(...targetCheck.refusals);
  warnings.push(...targetCheck.warnings);

  if (config.backupCheck === undefined)
    warnings.push(
      'no backup check is configured: pass --backup-check <cmd> (a non-zero exit refuses) so a deploy proves a recent backup first.',
    );

  return {
    adapter,
    descriptor,
    config,
    ...(config.environment ? { environment: config.environment } : {}),
    git,
    findings,
    connections,
    secrets: targetCheck.secrets,
    migrations,
    ...(stores ? { stores } : {}),
    ...(schemaParity ? { schemaParity } : {}),
    backup: config.backupCheck,
    refusals,
    warnings,
  };
}

/** Every warning with --verbose; else a count and the first few, since a real App's check names dozens of the same kind. */
function shownWarnings(warnings: readonly string[], verbose: boolean): string[] {
  if (verbose || warnings.length <= WARNINGS_SHOWN) return warnings.map((line) => `  warning: ${line}`);
  return [
    `  warnings      ${warnings.length} (the first ${WARNINGS_SHOWN} below; --verbose for all)`,
    ...warnings.slice(0, WARNINGS_SHOWN).map((line) => `  warning: ${line}`),
  ];
}

export function planLines(plan: Plan, flags: DeployFlags): string[] {
  const { descriptor } = plan;
  return [
    `Deploy ${descriptor.name} to ${descriptor.url}`,
    ...(plan.environment ? [`  environment   ${plan.environment}`] : []),
    `  instance      ${descriptor.capacity}`,
    `  commit        ${plan.git.sha?.slice(0, 9) ?? 'none'}${plan.git.dirty ? ' (uncommitted changes)' : ''}`,
    `  check         ${plan.findings.filter((found) => found.severity === 'error').length} errors, ${plan.findings.filter((found) => found.severity === 'warning').length} warnings`,
    ...plan.connections.map((each) => `  connections   ${each}`),
    `  secrets       ${plan.secrets.present.length} set${plan.secrets.missing.length ? `, MISSING ${plan.secrets.missing.join(', ')}` : ''}${plan.secrets.optionalUnset.length ? ` (optional, not set: ${plan.secrets.optionalUnset.join(', ')})` : ''}`,
    `  migrations    ${plan.migrations.pending.length ? plan.migrations.pending.join(', ') : 'none pending'}${plan.migrations.contract.length ? ` (contract: ${plan.migrations.contract.join(', ')})` : ''}`,
    ...(plan.stores
      ? [`  stores        ${plan.stores.behind.length ? `upgrade pending: ${plan.stores.behind.join(', ')}` : 'up to date'}`]
      : []),
    ...(plan.schemaParity
      ? [`  schema parity ${plan.schemaParity.ok ? 'ok' : `drift (${plan.schemaParity.summary.length || 1} issue(s))`}`]
      : []),
    `  migrate over  ${flags.migrateUrl ? 'the --migrate-url database' : 'the App connection'}`,
    `  backup check  ${plan.backup ?? 'not configured'}`,
    `  server timing ${descriptor.serverTiming ? 'on' : 'off'}`,
    ...shownWarnings(plan.warnings, flags.verbose),
    ...plan.refusals.map((line) => `  REFUSED: ${line}`),
  ];
}
