/** A brief's handover. Only regular files under the project are read. An execution host's
 * permission and an operator's record of a successful command are independent. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runtimeVersion } from '@mistriwork/engine/server/packageVersion.js';

const manifest = 'mistri.setup.json';
const runtime = '@mistriwork/mistri';
const installedPath = 'node_modules/' + runtime;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const usage = 'mistri agent setup [--dir <project>] [--json] [--record migrate|seed|check] [--upgrade]';

interface Receipt {
  format: 1;
  version: string;
  database: string;
  files: Record<string, string>;
  migrate: boolean;
  recorded: string[];
  lockSha256?: string;
}

function regular(dir: string, path: string) {
  let at = dir;
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || /[\\:\0]/.test(part)) throw new Error('Invalid setup path');
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink()) throw new Error('Setup does not follow symbolic links');
    if (!stat.isDirectory() && !stat.isFile()) throw new Error('Expected regular setup files');
  }
  return lstatSync(at).isFile();
}

function read(dir: string, file: string) {
  return regular(dir, file) ? readFileSync(join(dir, file)) : undefined;
}

function writeAtomic(dir: string, file: string, content: string) {
  const temp = join(dir, file + '.' + randomUUID());
  writeFileSync(temp, content, { flag: 'wx' });
  renameSync(temp, join(dir, file));
}

export function writeSetup(dir: string, database: string, paths: string[], migrate: boolean) {
  const version = runtimeVersion();
  const file = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.dependencies[runtime] = version;
  writeFileSync(file, serialize(pkg));
  // check regenerates the declaration. The database and declarations are mutable outputs.
  const files: Record<string, string> = {};
  for (const path of paths.sort()) {
    if (path !== 'mistri-schema.d.ts') files[path] = hash(readFileSync(join(dir, path)));
  }
  const receipt: Receipt = { format: 1, version, database, files, migrate, recorded: [] };
  writeFileSync(join(dir, manifest), serialize(receipt), { flag: 'wx' });
}

function validateReceipt(receipt: Receipt) {
  const { files, database, recorded, migrate, version: expected } = receipt;
  const stages = migrate ? ['migrate', 'seed', 'check'] : ['seed', 'check'];
  if (
    receipt.format !== 1 ||
    typeof expected !== 'string' ||
    typeof migrate !== 'boolean' ||
    typeof database !== 'string' ||
    !database.endsWith('.db') ||
    !files?.['app.ts'] ||
    !files['package.json'] ||
    !files['mistri.json'] ||
    !files['BRIEF.md'] ||
    !Array.isArray(recorded) ||
    recorded.some((s, i) => s !== stages[i]) ||
    (recorded.length && !receipt.lockSha256)
  )
    throw new Error('Invalid setup manifest');
  return stages;
}

function upgradeSetup(dir: string) {
  const raw = read(dir, manifest);
  if (!raw) throw new Error('No setup manifest. Cannot upgrade an untracked project.');
  const receipt: Receipt = JSON.parse(raw.toString());
  validateReceipt(receipt);
  const { files, database, version: previous } = receipt;
  for (const [path, digest] of Object.entries(files)) {
    const content = read(dir, path);
    if (!content || hash(content) !== digest) {
      throw new Error(`Cannot upgrade: ${path} was modified or is missing. Inspect changes first.`);
    }
  }
  if (!regular(dir, database)) throw new Error('Cannot upgrade: missing database.');
  const pkgBytes = read(dir, 'package.json');
  if (!pkgBytes) throw new Error('Cannot upgrade: missing package.json.');
  const pkg = JSON.parse(pkgBytes.toString()) as { dependencies?: Record<string, string> };
  if (!pkg.dependencies || typeof pkg.dependencies !== 'object') {
    throw new Error('Cannot upgrade: package.json is missing dependencies.');
  }
  const targetVersion = runtimeVersion();
  pkg.dependencies[runtime] = targetVersion;
  const updatedPkg = serialize(pkg);
  writeAtomic(dir, 'package.json', updatedPkg);
  const nextReceipt: Receipt = {
    format: 1,
    version: targetVersion,
    database: receipt.database,
    files: { ...files, 'package.json': hash(Buffer.from(updatedPkg, 'utf8')) },
    migrate: receipt.migrate,
    recorded: [],
  };
  writeAtomic(dir, manifest, serialize(nextReceipt));
  return { ...inspect(dir), upgradedFrom: previous };
}

function inspect(dir: string, record?: string) {
  const version = (file: string) => {
    const data = read(dir, file);
    if (!data) return undefined;
    const value: unknown = JSON.parse(data.toString()).version;
    if (typeof value !== 'string') throw new Error('Invalid installed package version');
    return value;
  };
  const installed: unknown = version(installedPath + '/package.json');
  const lock = read(dir, 'package-lock.json');
  const locked: unknown = lock && JSON.parse(lock.toString()).packages?.[installedPath]?.version;
  const local = { installed: installed ?? null, locked: locked ?? null };
  const raw = read(dir, manifest);
  if (!raw) {
    if (record) throw new Error('No setup manifest. Cannot record a stage.');
    return { ...local, state: 'untracked', next: null, issues: ['No mistri.setup.json. Inspect the existing project before continuing.'] };
  }
  const receipt: Receipt = JSON.parse(raw.toString());
  const { files, database, recorded, version: expected } = receipt;
  const stages = validateReceipt(receipt);
  const issues: string[] = [];
  for (const [path, digest] of Object.entries(files)) {
    const content = read(dir, path);
    if (!content || hash(content) !== digest) issues.push(`Missing or changed: ${path}`);
  }
  if (regular(dir, 'package.json') && JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies?.[runtime] !== expected)
    issues.push('Project dependency no longer matches the runtime pin');
  if (!regular(dir, database)) issues.push('Missing database');
  const lockSha256 = lock && hash(lock);
  if (receipt.lockSha256 && receipt.lockSha256 !== lockSha256) issues.push('Lockfile changed after a recorded step');
  if ((installed !== undefined && installed !== expected) || (lock && locked !== expected))
    issues.push('Runtime version does not match the manifest');
  if (!lock && installed !== undefined) issues.push('Missing npm lockfile for the installed runtime');
  const ready = locked === expected && installed === expected;
  if (record !== undefined) {
    if (issues.length || !ready || record !== stages[recorded.length])
      throw new Error('Cannot record this step. Inspect mistri agent setup for the next stage.');
    recorded.push(record);
    receipt.lockSha256 = lockSha256;
    writeAtomic(dir, manifest, serialize(receipt));
  }
  const next = issues.length ? null : !ready ? (lock ? 'npm ci' : 'npm install') : (stages[recorded.length] ?? null);
  return { ...local, expected, lockSha256, recorded, issues, next, state: issues.length ? 'review' : next ? 'pending' : 'complete' };
}

export function runSetup(argv: string[]) {
  let json = argv.includes('--json');
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        dir: { type: 'string' },
        record: { type: 'string' },
        upgrade: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      console.log(usage);
      return 0;
    }
    if (values.upgrade && values.record !== undefined) {
      throw new Error('Cannot combine --upgrade and --record in one step');
    }
    json = !!values.json;
    const dir = resolve(values.dir ?? '.');
    if (!existsSync(dir)) throw new Error('Project directory does not exist');
    const result = values.upgrade ? upgradeSetup(dir) : inspect(dir, values.record);
    if (json) console.log(JSON.stringify(result));
    else {
      console.log(`Setup: ${result.state}. Installed: ${result.installed ?? 'none'}. Locked: ${result.locked ?? 'none'}.`);
      for (const issue of result.issues) console.log(issue);
      if (result.next) {
        const stage = result.next;
        console.log(
          stage.startsWith('npm ')
            ? `Next: ${stage}`
            : `Next: mistri ${stage === 'migrate' ? 'migrate up' : stage}. After success: mistri agent setup --record ${stage}`,
        );
      }
    }
    return result.issues.length ? 1 : 0;
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Invalid JSON in setup metadata' : (error as Error).message;
    if (json) console.log(JSON.stringify({ state: 'review', next: null, issues: [message] }));
    else console.error(`mistri: ${message}\n${usage}`);
    return 1;
  }
}
