/**
 * `mistri policy verify`: the App's own policy, run over a database, and what it gave held to what was reviewed.
 *
 * The checks are policyVerifyRun.ts's and the lock is policyReach.ts's; this file reads the flags, finds the modules
 * beside the App and the database, and says the answer. It exits 1 where the policy is missing, does not load or was
 * never run (no database): a check that could not look is not a check that passed.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isRowPolicyApp, isTenantApp } from '../../shared/appModel.js';
import { appRegistry } from './policyExplainCommand.js';
import { comparePolicyLock, POLICY_LOCK, policyLockText } from './policyReach.js';
import {
  COUNTED,
  restrictsNothing,
  runPolicyChecks,
  type NamedPrincipal,
  type PolicyProbeOutcome,
  type PolicyReach,
  type PolicyRun,
} from './policyVerifyRun.js';

const USAGE = `mistri policy verify [--app <dir|file>] [--db <sqlite-path|url>] [--config <file>]
                     [--policy <file>] [--commands <file>] [--jobs <file>]
                     [--as <role>:<email or id>]... [--write-lock] [--fail-on-warn] [--json]`;

interface PolicyVerificationReport {
  readonly ok: boolean;
  readonly app: string;
  /** The policy module that was run, absent where the App has none. */
  readonly policy?: string;
  readonly totalProbes: number;
  readonly passed: number;
  readonly failed: number;
  readonly warnings: number;
  readonly findings: readonly PolicyProbeOutcome[];
  readonly reach: readonly PolicyReach[];
  readonly notes: readonly string[];
}

const EXTENSIONS = ['ts', 'mts', 'mjs', 'js'];
const beside = (dir: string, names: readonly string[]): string | undefined =>
  names.flatMap((name) => EXTENSIONS.map((ext) => join(dir, `${name}.${ext}`))).find((file) => existsSync(file));

/** Holds what the policy gave to policy.lock, or writes it: the one part of the answer a person has to give. */
function holdToLock(run: PolicyRun, lockPath: string, write: boolean, rowPolicy: boolean): string | undefined {
  if (!run.facts.length) return undefined;
  const add = (status: PolicyProbeOutcome['status'], message: string, category: 'policy_lock' | 'policy_restricts' = 'policy_lock') =>
    run.findings.push({ probe: { id: category, category }, status, message });
  // A policy that did not answer everybody has no whole answer to review.
  if (write && !run.findings.some((finding) => finding.status === 'fail')) {
    writeFileSync(lockPath, policyLockText(run.facts));
    add('pass', `${POLICY_LOCK} holds what the policy gives.`);
    return lockPath;
  }
  const text = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : undefined;
  const open = rowPolicy && restrictsNothing(run.facts);
  if (text === undefined) {
    if (open)
      add(
        'fail',
        'the policy gives every role every row of every table it reads, so it holds nobody to anything. If that is what you mean, accept it with --write-lock.',
        'policy_restricts',
      );
    else add('warn', `there is no ${POLICY_LOCK}: read the rows each role was given below, and accept them with --write-lock.`);
    return undefined;
  }
  const { changed, unnamed } = comparePolicyLock(text, run.facts);
  if (unnamed.length) run.notes.push(`${POLICY_LOCK} also holds ${unnamed.join(', ')}, not run this time: name them with --as.`);
  if (changed.length)
    add(
      'fail',
      [
        `the policy does not give what ${POLICY_LOCK} says. Read the difference, then accept it with --write-lock:`,
        ...changed.flatMap(({ subject, was, now }) => [
          ...(was === undefined ? [] : [`    - ${subject}: ${was}`]),
          ...(now === undefined ? [] : [`    + ${subject}: ${now}`]),
        ]),
      ].join('\n'),
    );
  else add('pass', `the policy gives what ${POLICY_LOCK} says.`);
  return undefined;
}

const counted = (rows: number) => (rows >= COUNTED ? `${COUNTED} or more` : String(rows));

function sayReport(report: PolicyVerificationReport): string[] {
  const lines = [
    `Mistri Policy Verify (${report.app}): ${report.passed}/${report.totalProbes} passed, ${report.failed} failed, ${report.warnings} warnings`,
    ...(report.policy ? [`  policy: ${report.policy}`] : []),
  ];
  for (const { status, probe, message } of report.findings)
    if (status !== 'pass') lines.push(`  [${status.toUpperCase()}] ${probe.category}: ${message}`);
  for (const [index, { principal, resource, reach, rows }] of report.reach.entries()) {
    if (principal !== report.reach[index - 1]?.principal) lines.push(`  ${principal}`);
    lines.push(`    ${resource}: ${reach}${rows ? ` (${counted(rows.read)} of ${counted(rows.of)})` : ''}`);
  }
  for (const note of report.notes) lines.push(`  note: ${note}`);
  return lines;
}

/** CLI entry point for `mistri policy verify`. */
export async function runPolicyVerifyCommand(
  argv: readonly string[],
  io?: {
    readonly write?: (line: string) => void;
    readonly err?: (line: string) => void;
    readonly cwd?: string;
  },
): Promise<number> {
  const write = io?.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io?.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const cwd = io?.cwd ?? process.cwd();
  const usage = (why: string) => {
    err(`mistri policy verify: ${why}\n${USAGE}`);
    return 2;
  };

  if (argv.includes('--help') || argv.includes('-h')) {
    write(USAGE);
    return 0;
  }

  const values: Record<string, string> = {};
  const set = new Set<string>();
  const as: NamedPrincipal[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (['--fail-on-warn', '--json', '--write-lock'].includes(arg)) {
      set.add(arg);
      continue;
    }
    const at = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = at < 0 ? arg : arg.slice(0, at);
    if (!['--app', '--db', '--config', '--policy', '--commands', '--jobs', '--as'].includes(name)) return usage(`unknown option "${arg}".`);
    const value = at < 0 ? argv[++i] : arg.slice(at + 1);
    if (!value || (at < 0 && value.startsWith('-'))) return usage(`${name} requires a value.`);
    if (name !== '--as') {
      values[name] = value;
      continue;
    }
    const colon = value.indexOf(':');
    if (colon < 1 || colon === value.length - 1) return usage(`--as takes a role and an account, as in --as customer:ada@example.com.`);
    as.push({ role: value.slice(0, colon), who: value.slice(colon + 1) });
  }

  const target = resolve(cwd, values['--app'] ?? '.');
  const appDir = existsSync(target) && statSync(target).isDirectory() ? target : dirname(target);
  const fileOf = (flag: string, names: readonly string[]) => (values[flag] ? resolve(cwd, values[flag]) : beside(appDir, names));
  // The database is opened the way a start opens it; its narration is not this command's to print.
  const log = console.log;
  console.log = () => {};
  let opened: Awaited<ReturnType<typeof appRegistry>>;
  try {
    const [{ loadApp }, { TENANT_POLICY_NAMES }] = await Promise.all([import('../app/apps.js'), import('./testInitTenant.js')]);
    const commandsFile = values['--commands'] ? resolve(cwd, values['--commands']) : undefined;
    const loaded = await loadApp(target, commandsFile ? { commands: commandsFile } : {});
    const app = loaded.app;
    const policed = isRowPolicyApp(app) || isTenantApp(app);
    opened = await appRegistry(loaded, appDir, {
      ...(values['--config'] ? { configPath: resolve(cwd, values['--config']) } : {}),
      ...(values['--db'] ? { dbUrl: values['--db'] } : {}),
      cwd,
      // The policy is loaded with the App's commands, as a start loads it. None is run, and no reader made here writes.
      writable: true,
      asOwner: true,
    });
    if (!opened)
      throw new Error(
        `no database holds ${app.id}'s rows, so nothing was tested: name one with --db <sqlite-path|url> or --config <file>. A seeded copy will do.`,
      );
    let commands = loaded.commands?.registry;
    if (!commands && commandsFile) {
      const [{ loadBusinessCommands }, { withCommandVersions }, { lockedVersion }] = await Promise.all([
        import('../commands/businessCommandLoader.js'),
        import('../commands/businessCommands.js'),
        import('../commands/commandContracts.js'),
      ]);
      commands = withCommandVersions(await loadBusinessCommands(commandsFile), lockedVersion(loaded.authority?.lock));
    }
    const policyFile = policed ? fileOf('--policy', isTenantApp(app) ? TENANT_POLICY_NAMES : ['policy']) : undefined;
    const jobsFile = fileOf('--jobs', ['jobs']);
    const run = await runPolicyChecks({
      loaded,
      registry: opened.registry,
      entry: opened.entry,
      as,
      ...(policyFile ? { policyFile } : {}),
      ...(jobsFile ? { jobsFile } : {}),
      ...(commands ? { commands } : {}),
    });
    const wrote = holdToLock(run, join(appDir, POLICY_LOCK), set.has('--write-lock'), isRowPolicyApp(app));
    const count = (status: PolicyProbeOutcome['status']) => run.findings.filter((finding) => finding.status === status).length;
    const [passed, failed, warnings] = [count('pass'), count('fail'), count('warn')];
    const report: PolicyVerificationReport = {
      ok: failed === 0,
      app: app.id,
      ...(policyFile ? { policy: relative(cwd, policyFile) } : {}),
      totalProbes: run.findings.length,
      passed,
      failed,
      warnings,
      findings: run.findings,
      reach: run.reach,
      notes: run.notes,
    };
    if (set.has('--json')) write(JSON.stringify(report, null, 2));
    else {
      for (const line of sayReport(report)) write(line);
      if (wrote) write(`  wrote ${relative(cwd, wrote)}`);
    }
    return !report.ok || (set.has('--fail-on-warn') && warnings > 0) ? 1 : 0;
  } catch (error) {
    err(`mistri policy verify: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    console.log = log;
    await opened?.registry.closeAll().catch(() => {});
  }
}
