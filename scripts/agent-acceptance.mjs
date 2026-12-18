/** Opt-in fresh setup benchmark. Run in a disposable environment with npm registry access.
 * With no arguments test checkout setup against the matching published runtime.
 * Pass an exact version to use a published CLI supporting --exact throughout.
 * Each probe starts a new CLI process. This measures the product workflow, not host approval policy. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const pkg = '@mistriwork/mistri';
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const published = process.argv[2];
const version = published ?? read('packages/mistri/package.json').version;
assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
const brief = resolve('test/fixtures/briefs/shop.md');
const root = mkdtempSync(join(tmpdir(), 'mistri-acceptance-'));
const app = join(root, 'app');
const events = [];
const run = (step, cwd, bin, args) => {
  const start = performance.now();
  const result = execFileSync(bin, args, {
    cwd,
    encoding: 'utf8',
    timeout: 180000,
    env: { ...process.env, XDG_CONFIG_HOME: join(root, 'config') },
  });
  events.push({ step, ms: Math.round(performance.now() - start) });
  return result;
};
const install = (cwd, args) => {
  run('install', cwd, 'npm', ['install', '--no-audit', '--no-fund', ...args]);
  const lock = read(join(cwd, 'package-lock.json')).packages;
  assert.equal(lock['node_modules/' + pkg].version, version);
  assert.equal(read(join(cwd, 'node_modules', pkg, 'package.json')).version, version);
  return { packages: Object.keys(lock).length - 1, installScripts: Object.keys(lock).filter((k) => lock[k].hasInstallScript) };
};
try {
  writeFileSync(join(root, 'package.json'), '{"private":true}');
  const bootstrap = install(root, ['--save-exact', pkg + '@' + version]);
  const cli = published
    ? [join(root, 'node_modules/.bin/mistri')]
    : ['--import', import.meta.resolve('tsx'), resolve('packages/mistri/src/server/index.ts')];
  const inspect = (...args) =>
    JSON.parse(run(['setup', ...args].join(' '), app, process.execPath, [...cli, 'agent', 'setup', '--json', ...args]));
  run('scaffold', root, process.execPath, [...cli, 'new', '--brief', brief, app, '--exact']);
  assert.equal(inspect().next, 'npm install');
  const project = install(app, []);
  for (const [stage, ...args] of [['migrate', 'up'], ['seed'], ['check', '--brief']]) {
    assert.equal(inspect().next, stage);
    run(stage, app, process.execPath, [join(app, 'node_modules/.bin/mistri'), stage, ...args]);
    inspect('--record', stage);
  }
  assert.equal(inspect().state, 'complete');
  const lockSha256 = createHash('sha256')
    .update(readFileSync(join(app, 'package-lock.json')))
    .digest('hex');
  console.log(JSON.stringify({ version, cli: published ? 'published' : 'checkout', bootstrap, project, lockSha256, events }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
