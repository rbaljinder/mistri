/**
 * `mistri verify-upgrade`: pre-release / pre-rollout upgrade verification gate.
 *
 * Combines:
 * 1. `mistri upgrade --check` source rename/deprecation scan
 * 2. `authority.lock` parity verification (when present)
 * 3. Built artifact `mistri-build.json` SHA-256 manifest verification (when `--build <dir>` is given)
 * 4. Migration safety lint (`lintMigrationsDirectory`) on `db/migrations` (or `--migrations <dir>`)
 * 5. Breaking-change manifest diff (`diffAppConfigs`) against `--previous <dir>` (when given)
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AUTHORITY_LOCK, checkAuthorityLock } from '../app/authorityLock.js';
import { BUILD_MANIFEST, type BuildManifest } from '../app/appBuild.js';
import { loadApp } from '../app/apps.js';
import { diffAppConfigs } from './diffCommand.js';
import { inferMigrationDialect, lintMigrationsDirectory } from './migrationLint.js';

const USAGE = `mistri verify-upgrade [--app <dir>] [--build <dir>] [--previous <dir>] [--migrations <dir>] [--json]`;

interface VerifyUpgradeCheck {
  readonly id: 'upgrade-scan' | 'authority-lock' | 'build-manifest' | 'migration-lint' | 'app-diff';
  readonly status: 'ok' | 'warn' | 'fail' | 'skipped';
  readonly summary: string;
  readonly details?: readonly string[];
}

interface VerifyUpgradeReport {
  readonly ok: boolean;
  readonly appDir: string;
  readonly checks: readonly VerifyUpgradeCheck[];
}

export async function verifyUpgradeReadiness(options: {
  readonly appDir: string;
  readonly buildDir?: string;
  readonly previousAppDir?: string;
  readonly migrationsDir?: string;
}): Promise<VerifyUpgradeReport> {
  const appDir = resolve(options.appDir);
  const checks: VerifyUpgradeCheck[] = [];

  // 1. Upgrade codemod check
  try {
    const { runUpgrade } = await import('./upgrade.js');
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '));
    console.error = (...a: unknown[]) => logs.push(a.map(String).join(' '));
    let code = 0;
    try {
      code = await runUpgrade(['--app', appDir, '--check']);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    checks.push({
      id: 'upgrade-scan',
      status: code === 0 ? 'ok' : 'fail',
      summary: code === 0 ? 'Source uses current Mistri APIs and token names.' : 'Pending Mistri upgrade rewrites or refusals detected.',
      ...(code !== 0 && logs.length ? { details: logs.slice(0, 20) } : {}),
    });
  } catch (error) {
    checks.push({
      id: 'upgrade-scan',
      status: 'fail',
      summary: `Upgrade check failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  // 2. Load current App + check authority.lock
  let loadedCurrent: Awaited<ReturnType<typeof loadApp>> | undefined;
  try {
    loadedCurrent = await loadApp(appDir, { lock: 'report' });
    const lockPath = join(appDir, AUTHORITY_LOCK);
    if (existsSync(lockPath)) {
      const lockCheck = await checkAuthorityLock(loadedCurrent.authority, false);
      checks.push({
        id: 'authority-lock',
        status: lockCheck.problem ? 'fail' : 'ok',
        summary: lockCheck.problem ? `authority.lock drift: ${lockCheck.problem}` : 'authority.lock matches current App authority.',
      });
    } else {
      checks.push({
        id: 'authority-lock',
        status: 'skipped',
        summary: 'No authority.lock present in App directory.',
      });
    }
  } catch (error) {
    checks.push({
      id: 'authority-lock',
      status: 'warn',
      summary: `Could not load App for authority.lock check: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  // 3. Build manifest SHA-256 verification
  if (options.buildDir) {
    const buildDir = resolve(options.buildDir);
    const manifestPath = join(buildDir, BUILD_MANIFEST);
    if (!existsSync(manifestPath)) {
      checks.push({
        id: 'build-manifest',
        status: 'fail',
        summary: `Build directory "${buildDir}" is missing ${BUILD_MANIFEST}.`,
      });
    } else {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BuildManifest;
        const mismatches: string[] = [];
        for (const [relFile, expectedHash] of Object.entries(manifest.sha256 ?? {})) {
          const full = join(buildDir, relFile);
          if (!existsSync(full)) {
            mismatches.push(`missing file: ${relFile}`);
            continue;
          }
          const actualHash = createHash('sha256').update(readFileSync(full)).digest('hex');
          if (actualHash !== expectedHash) {
            mismatches.push(`sha256 mismatch: ${relFile}`);
          }
        }
        checks.push({
          id: 'build-manifest',
          status: mismatches.length === 0 ? 'ok' : 'fail',
          summary:
            mismatches.length === 0
              ? `Verified ${Object.keys(manifest.sha256 ?? {}).length} build file digest(s) in ${BUILD_MANIFEST}.`
              : `${mismatches.length} build manifest integrity issue(s) found.`,
          ...(mismatches.length ? { details: mismatches } : {}),
        });
      } catch (error) {
        checks.push({
          id: 'build-manifest',
          status: 'fail',
          summary: `Invalid ${BUILD_MANIFEST}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  } else {
    checks.push({
      id: 'build-manifest',
      status: 'skipped',
      summary: 'No --build directory provided.',
    });
  }

  // 4. Migration safety lint
  const migDir = resolve(options.migrationsDir ?? join(appDir, 'db', 'migrations'));
  if (existsSync(migDir)) {
    const dialect = inferMigrationDialect(appDir) ?? 'postgres';
    const report = lintMigrationsDirectory(migDir, { dialect });
    checks.push({
      id: 'migration-lint',
      status: report.errors > 0 ? 'fail' : report.warnings > 0 ? 'warn' : 'ok',
      summary: `Linted ${report.filesChecked} migration(s) (${report.dialect}): ${report.errors} error(s), ${report.warnings} warning(s).`,
      ...(report.findings.length
        ? { details: report.findings.map((f) => `[${f.severity}] ${f.file}:${f.line} ${f.rule}: ${f.message}`) }
        : {}),
    });
  } else {
    checks.push({
      id: 'migration-lint',
      status: 'skipped',
      summary: `No migrations directory at ${migDir}.`,
    });
  }

  // 5. Breaking-change App diff against previous version
  if (options.previousAppDir) {
    if (!loadedCurrent) {
      checks.push({
        id: 'app-diff',
        status: 'fail',
        summary: 'Current App could not be loaded for breaking-change comparison.',
      });
    } else {
      try {
        const previous = await loadApp(resolve(options.previousAppDir));
        const diff = diffAppConfigs(previous.app, loadedCurrent.app);
        checks.push({
          id: 'app-diff',
          status: diff.breakingCount > 0 ? 'fail' : 'ok',
          summary:
            diff.breakingCount > 0
              ? `${diff.breakingCount} breaking change(s) and ${diff.nonBreakingCount} additive change(s) vs previous App.`
              : `No breaking changes detected (${diff.nonBreakingCount} additive change(s)).`,
          ...(diff.breaking.length ? { details: diff.breaking.map((c) => `${c.area}:${c.target} — ${c.detail}`) } : {}),
        });
      } catch (error) {
        checks.push({
          id: 'app-diff',
          status: 'fail',
          summary: `Could not compare against previous App: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  } else {
    checks.push({
      id: 'app-diff',
      status: 'skipped',
      summary: 'No --previous App provided for breaking-change diff.',
    });
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return Object.freeze({ ok, appDir, checks: Object.freeze(checks) });
}

export async function runVerifyUpgradeCommand(
  argv: readonly string[],
  io?: { readonly write?: (s: string) => void; readonly err?: (s: string) => void },
): Promise<number> {
  const write = io?.write ?? ((s: string) => process.stdout.write(s));
  const err = io?.err ?? ((s: string) => process.stderr.write(s));
  if (argv.includes('--help') || argv.includes('-h')) {
    write(`${USAGE}\n`);
    return 0;
  }
  let appDir = process.cwd();
  let buildDir: string | undefined;
  let previousAppDir: string | undefined;
  let migrationsDir: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--app' && argv[i + 1]) appDir = argv[++i]!;
    else if (arg === '--build' && argv[i + 1]) buildDir = argv[++i]!;
    else if (arg === '--previous' && argv[i + 1]) previousAppDir = argv[++i]!;
    else if (arg === '--migrations' && argv[i + 1]) migrationsDir = argv[++i]!;
    else {
      err(`mistri verify-upgrade: unknown or incomplete option "${arg}". Usage: ${USAGE}\n`);
      return 2;
    }
  }
  const report = await verifyUpgradeReadiness({ appDir, buildDir, previousAppDir, migrationsDir });
  if (json) {
    write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const c of report.checks) {
      write(`[${c.status.toUpperCase().padEnd(7)}] ${c.id}: ${c.summary}\n`);
      for (const line of c.details ?? []) write(`          ${line}\n`);
    }
  }
  return report.ok ? 0 : 1;
}
