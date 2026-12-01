/**
 * `mistri diff` — compare two App manifests/configs and classify breaking vs
 * non-breaking changes across resources, fields, views, commands, and auth policies.
 *
 * Loaded lazily by `mistriCommands.ts` so `mistri --help` pays zero startup cost.
 */
import { resolve } from 'node:path';
import type { WriteStream } from 'node:tty';
import type { AppDef } from '../../shared/app.js';
import { loadApp } from '../app/apps.js';

interface ManifestChange {
  readonly severity: 'breaking' | 'non-breaking';
  readonly area: 'resource' | 'field' | 'view' | 'flag' | 'auth';
  readonly target: string;
  readonly detail: string;
}

interface ManifestDiffReport {
  readonly previousApp: string;
  readonly currentApp: string;
  readonly breakingCount: number;
  readonly nonBreakingCount: number;
  readonly breaking: readonly ManifestChange[];
  readonly nonBreaking: readonly ManifestChange[];
}

const USAGE = `mistri diff <previous-app> <current-app> [--fail-on-breaking] [--json]

Compare two Mistri App manifests or directories and report breaking vs additive changes.
Exit codes: 0 ok (or breaking changes without --fail-on-breaking), 1 breaking changes with --fail-on-breaking, 2 invalid input.`;

function asSet(values: readonly string[] | undefined): Set<string> {
  return new Set(values ?? []);
}

function roleTableSet(grant: boolean | readonly string[] | undefined, resourceNames: readonly string[]): Set<string> {
  if (grant === true) return new Set(resourceNames);
  return new Set(Array.isArray(grant) ? grant : []);
}

const ACCESS_RANK: Readonly<Record<string, number>> = { read: 0, create: 1, write: 2 };

function viewKindOf(view: NonNullable<AppDef['views']>[string]): string {
  if ('sections' in view) return 'page' in view && view.page ? 'page' : 'dashboard';
  if ('command' in view) return 'form';
  return 'list';
}

/** Pure structural diff between two normalized App definitions. */
export function diffAppConfigs(previous: AppDef, current: AppDef): ManifestDiffReport {
  const breaking: ManifestChange[] = [];
  const nonBreaking: ManifestChange[] = [];

  const prevResources = previous.resources ?? {};
  const currResources = current.resources ?? {};
  const prevResNames = Object.keys(prevResources).sort();
  const currResNames = Object.keys(currResources).sort();

  // 1. Resources & field contracts
  for (const name of prevResNames) {
    const before = prevResources[name]!;
    const after = currResources[name];
    if (!after) {
      breaking.push({ severity: 'breaking', area: 'resource', target: name, detail: `Resource "${name}" was removed.` });
      continue;
    }
    const beforeAccess = before.access ?? 'read';
    const afterAccess = after.access ?? 'read';
    if (beforeAccess !== afterAccess) {
      const beforeRank = ACCESS_RANK[beforeAccess] ?? 0;
      const afterRank = ACCESS_RANK[afterAccess] ?? 0;
      if (afterRank < beforeRank) {
        breaking.push({
          severity: 'breaking',
          area: 'resource',
          target: name,
          detail: `Resource "${name}" access narrowed from "${beforeAccess}" to "${afterAccess}".`,
        });
      } else {
        nonBreaking.push({
          severity: 'non-breaking',
          area: 'resource',
          target: name,
          detail: `Resource "${name}" access widened from "${beforeAccess}" to "${afterAccess}".`,
        });
      }
    }
    if ((before.owner ?? 'tenant') !== (after.owner ?? 'tenant')) {
      breaking.push({
        severity: 'breaking',
        area: 'resource',
        target: name,
        detail: `Resource "${name}" ownership changed from "${before.owner ?? 'default'}" to "${after.owner ?? 'default'}".`,
      });
    }

    const beforeRead = asSet(before.fields?.read);
    const afterRead = asSet(after.fields?.read);
    if (beforeRead.size > 0 && afterRead.size > 0) {
      for (const col of beforeRead) {
        if (!afterRead.has(col)) {
          breaking.push({ severity: 'breaking', area: 'field', target: `${name}.${col}`, detail: `Readable field "${col}" removed.` });
        }
      }
      for (const col of afterRead) {
        if (!beforeRead.has(col)) {
          nonBreaking.push({ severity: 'non-breaking', area: 'field', target: `${name}.${col}`, detail: `Readable field "${col}" added.` });
        }
      }
    } else if (beforeRead.size === 0 && afterRead.size > 0) {
      breaking.push({
        severity: 'breaking',
        area: 'field',
        target: name,
        detail: `Resource "${name}" introduced a fields.read allowlist (${afterRead.size} field(s)).`,
      });
    }

    const beforeWrite = asSet(before.fields?.write);
    const afterWrite = asSet(after.fields?.write);
    if (beforeWrite.size > 0 && afterWrite.size > 0) {
      for (const col of beforeWrite) {
        if (!afterWrite.has(col)) {
          breaking.push({ severity: 'breaking', area: 'field', target: `${name}.${col}`, detail: `Writable field "${col}" removed.` });
        }
      }
      for (const col of afterWrite) {
        if (!beforeWrite.has(col)) {
          nonBreaking.push({
            severity: 'non-breaking',
            area: 'field',
            target: `${name}.${col}`,
            detail: `Writable field "${col}" added.`,
          });
        }
      }
    } else if (beforeWrite.size === 0 && afterWrite.size > 0) {
      breaking.push({
        severity: 'breaking',
        area: 'field',
        target: name,
        detail: `Resource "${name}" introduced a fields.write allowlist (${afterWrite.size} field(s)).`,
      });
    }

    const beforeHidden = asSet(before.hidden);
    const afterHidden = asSet(after.hidden);
    for (const col of afterHidden) {
      if (!beforeHidden.has(col)) {
        breaking.push({ severity: 'breaking', area: 'field', target: `${name}.${col}`, detail: `Field "${col}" is now hidden.` });
      }
    }
    for (const col of beforeHidden) {
      if (!afterHidden.has(col)) {
        nonBreaking.push({
          severity: 'non-breaking',
          area: 'field',
          target: `${name}.${col}`,
          detail: `Field "${col}" is no longer hidden.`,
        });
      }
    }
  }
  for (const name of currResNames) {
    if (!prevResources[name]) {
      nonBreaking.push({ severity: 'non-breaking', area: 'resource', target: name, detail: `Resource "${name}" added.` });
    }
  }

  // 2. Views
  const prevViews = previous.views ?? {};
  const currViews = current.views ?? {};
  for (const id of Object.keys(prevViews).sort()) {
    const before = prevViews[id]!;
    const after = currViews[id];
    if (!after) {
      breaking.push({ severity: 'breaking', area: 'view', target: id, detail: `View "${id}" was removed.` });
      continue;
    }
    const beforeKind = viewKindOf(before);
    const afterKind = viewKindOf(after);
    if (beforeKind !== afterKind) {
      breaking.push({
        severity: 'breaking',
        area: 'view',
        target: id,
        detail: `View "${id}" kind changed from "${beforeKind}" to "${afterKind}".`,
      });
    }
  }
  for (const id of Object.keys(currViews).sort()) {
    if (!prevViews[id]) {
      nonBreaking.push({ severity: 'non-breaking', area: 'view', target: id, detail: `View "${id}" added.` });
    }
  }

  // 3. Flags
  const prevFlags = previous.flags ?? {};
  const currFlags = current.flags ?? {};
  for (const id of Object.keys(prevFlags).sort()) {
    if (!currFlags[id]) {
      breaking.push({ severity: 'breaking', area: 'flag', target: id, detail: `Flag "${id}" was removed.` });
    }
  }
  for (const id of Object.keys(currFlags).sort()) {
    if (!prevFlags[id]) {
      nonBreaking.push({ severity: 'non-breaking', area: 'flag', target: id, detail: `Flag "${id}" added.` });
    }
  }

  // 4. Auth roles, public grants & row-scope mode
  const prevRowsMode = typeof previous.auth?.rows === 'string' ? previous.auth.rows : previous.auth?.rows ? 'custom' : 'none';
  const currRowsMode = typeof current.auth?.rows === 'string' ? current.auth.rows : current.auth?.rows ? 'custom' : 'none';
  if (prevRowsMode !== currRowsMode) {
    breaking.push({
      severity: 'breaking',
      area: 'auth',
      target: 'auth.rows',
      detail: `Row-scope mode changed from "${prevRowsMode}" to "${currRowsMode}".`,
    });
  }

  const prevPubRead = roleTableSet(previous.auth?.public?.read, prevResNames);
  const currPubRead = roleTableSet(current.auth?.public?.read, currResNames);
  for (const table of prevPubRead) {
    if (currResources[table] && !currPubRead.has(table)) {
      breaking.push({
        severity: 'breaking',
        area: 'auth',
        target: 'auth.public',
        detail: `Public visitors lost read access to "${table}".`,
      });
    }
  }
  for (const table of currPubRead) {
    if (!prevPubRead.has(table)) {
      nonBreaking.push({
        severity: 'non-breaking',
        area: 'auth',
        target: 'auth.public',
        detail: `Public visitors gained read access to "${table}".`,
      });
    }
  }

  const diffRoleTableGrant = (
    role: string,
    kind: 'read' | 'write' | 'create',
    prevGrant: boolean | readonly string[] | undefined,
    currGrant: boolean | readonly string[] | undefined,
  ) => {
    const prevSet = roleTableSet(prevGrant, prevResNames);
    const currSet = roleTableSet(currGrant, currResNames);
    for (const table of prevSet) {
      if (currResources[table] && !currSet.has(table)) {
        breaking.push({
          severity: 'breaking',
          area: 'auth',
          target: `role:${role}`,
          detail: `Role "${role}" lost ${kind} access to "${table}".`,
        });
      }
    }
    for (const table of currSet) {
      if (!prevSet.has(table)) {
        nonBreaking.push({
          severity: 'non-breaking',
          area: 'auth',
          target: `role:${role}`,
          detail: `Role "${role}" gained ${kind} access to "${table}".`,
        });
      }
    }
  };

  const prevRoles = previous.auth?.roles ?? {};
  const currRoles = current.auth?.roles ?? {};
  for (const role of Object.keys(prevRoles).sort()) {
    const before = prevRoles[role]!;
    const after = currRoles[role];
    if (!after) {
      breaking.push({ severity: 'breaking', area: 'auth', target: `role:${role}`, detail: `Role "${role}" was removed.` });
      continue;
    }
    diffRoleTableGrant(role, 'read', before.read, after.read);
    diffRoleTableGrant(role, 'write', before.write, after.write);
    diffRoleTableGrant(role, 'create', before.create, after.create);

    const prevRoleFields = before.fields ?? {};
    const currRoleFields = after.fields ?? {};
    for (const table of new Set([...Object.keys(prevRoleFields), ...Object.keys(currRoleFields)])) {
      if (!currResources[table]) continue;
      for (const mode of ['read', 'write'] as const) {
        const prevF = asSet(prevRoleFields[table]?.[mode]);
        const currF = asSet(currRoleFields[table]?.[mode]);
        if (prevF.size === 0 && currF.size > 0) {
          breaking.push({
            severity: 'breaking',
            area: 'auth',
            target: `role:${role}.${table}`,
            detail: `Role "${role}" introduced a fields.${mode} allowlist on "${table}" (${currF.size} field(s)).`,
          });
        } else if (prevF.size > 0 && currF.size > 0) {
          for (const col of prevF) {
            if (!currF.has(col)) {
              breaking.push({
                severity: 'breaking',
                area: 'auth',
                target: `role:${role}.${table}.${col}`,
                detail: `Role "${role}" lost ${mode} access to "${table}.${col}".`,
              });
            }
          }
          for (const col of currF) {
            if (!prevF.has(col)) {
              nonBreaking.push({
                severity: 'non-breaking',
                area: 'auth',
                target: `role:${role}.${table}.${col}`,
                detail: `Role "${role}" gained ${mode} access to "${table}.${col}".`,
              });
            }
          }
        }
      }
    }

    const prevCmds = asSet(before.commands);
    const currCmds = asSet(after.commands);
    for (const cmd of prevCmds) {
      if (!currCmds.has(cmd)) {
        breaking.push({
          severity: 'breaking',
          area: 'auth',
          target: `role:${role}`,
          detail: `Role "${role}" lost permission for command "${cmd}".`,
        });
      }
    }
    for (const cmd of currCmds) {
      if (!prevCmds.has(cmd)) {
        nonBreaking.push({
          severity: 'non-breaking',
          area: 'auth',
          target: `role:${role}`,
          detail: `Role "${role}" gained permission for command "${cmd}".`,
        });
      }
    }
  }
  for (const role of Object.keys(currRoles).sort()) {
    if (!prevRoles[role]) {
      nonBreaking.push({ severity: 'non-breaking', area: 'auth', target: `role:${role}`, detail: `Role "${role}" added.` });
    }
  }

  return {
    previousApp: previous.id,
    currentApp: current.id,
    breakingCount: breaking.length,
    nonBreakingCount: nonBreaking.length,
    breaking,
    nonBreaking,
  };
}

function formatDiffReport(report: ManifestDiffReport): string {
  const lines = [`mistri diff: ${report.previousApp} -> ${report.currentApp}`];
  if (report.breaking.length === 0 && report.nonBreaking.length === 0) {
    lines.push('  No manifest contract changes detected.');
  } else {
    if (report.breaking.length > 0) {
      lines.push(`\nBreaking (${report.breaking.length}):`);
      for (const item of report.breaking) lines.push(`  [FAIL] (${item.area}) ${item.target}: ${item.detail}`);
    }
    if (report.nonBreaking.length > 0) {
      lines.push(`\nNon-breaking (${report.nonBreaking.length}):`);
      for (const item of report.nonBreaking) lines.push(`  [ADD]  (${item.area}) ${item.target}: ${item.detail}`);
    }
  }
  lines.push(`\nSummary: ${report.breakingCount} breaking, ${report.nonBreakingCount} non-breaking.`);
  return `${lines.join('\n')}\n`;
}

/** CLI entry point for `mistri diff <previous> <current>`. */
export async function runDiffCommand(
  argv: readonly string[],
  io: {
    readonly stdout?: Pick<WriteStream, 'write'>;
    readonly stderr?: Pick<WriteStream, 'write'>;
    readonly cwd?: string;
  } = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  if (argv.includes('--help') || argv.includes('-h')) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  const positional: string[] = [];
  let json = false;
  let failOnBreaking = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--fail-on-breaking') failOnBreaking = true;
    else if (arg.startsWith('-')) {
      stderr.write(`mistri diff: unknown argument "${arg}". Run "mistri diff --help" for usage.\n`);
      return 2;
    } else positional.push(arg);
  }
  if (positional.length !== 2) {
    stderr.write(`mistri diff: expected <previous-app> <current-app>. Run "mistri diff --help" for usage.\n`);
    return 2;
  }

  try {
    const cwd = io.cwd ?? process.cwd();
    const [before, after] = await Promise.all([loadApp(resolve(cwd, positional[0]!)), loadApp(resolve(cwd, positional[1]!))]);
    const report = diffAppConfigs(before.app, after.app);
    if (json) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else stdout.write(formatDiffReport(report));
    return failOnBreaking && report.breakingCount > 0 ? 1 : 0;
  } catch (error) {
    stderr.write(`mistri diff: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
