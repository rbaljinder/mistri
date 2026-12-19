import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runNewApp } from '../packages/mistri/src/server/cli/newApp.js';
import { runSetup } from '../packages/mistri/src/server/cli/agentSetup.js';
import { runtimeVersion } from '../packages/engine/src/server/packageVersion.js';

const dir = mkdtempSync(join(tmpdir(), 'setup-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const path = (file: string) => join(dir, file);
const read = (file: string) => readFileSync(path(file), 'utf8');
function inspect(code: number, ...args: string[]) {
  const log = console.log;
  let output = '';
  try {
    console.log = (line: string) => {
      output += line;
    };
    assert.equal(runSetup(['--dir', dir, '--json', ...args]), code, output);
    return JSON.parse(output);
  } finally {
    console.log = log;
  }
}

test('a fresh brief can be handed off, inspected without importing it, and resumed one confirmed step at a time', async () => {
  const version = runtimeVersion();
  assert.equal(inspect(1).state, 'untracked');
  assert.equal(await runNewApp(['--brief', resolve('test/fixtures/briefs/shop.md'), dir, '--exact']), 0);
  const initial = read('mistri.setup.json');
  assert.equal(JSON.parse(read('package.json')).dependencies['@mistriwork/mistri'], version);
  assert(!initial.includes(dir));
  assert.equal(inspect(0).next, 'npm install');
  assert.equal(inspect(1, '--record', 'seed').state, 'review');
  const module = 'node_modules/@mistriwork/mistri';
  const lock = JSON.stringify({ packages: { [module]: { version } } });
  writeFileSync(path('package-lock.json'), lock);
  assert.equal(inspect(0).next, 'npm ci');
  mkdirSync(path(module), { recursive: true });
  writeFileSync(path(module + '/package.json'), '{"version":"0.0.1"}');
  assert.equal(inspect(1).state, 'review');
  writeFileSync(path(module + '/package.json'), JSON.stringify({ version }));
  assert.equal(inspect(0).next, 'migrate');
  assert.equal(inspect(1, '--record', 'check').next, null);
  assert.equal(read('mistri.setup.json'), initial);
  assert.equal(inspect(0, '--record', 'migrate').next, 'seed');
  assert.equal(inspect(0, '--record', 'seed').next, 'check');
  assert.equal(inspect(1, '--record', 'seed').state, 'review');
  assert.equal(inspect(0, '--record', 'check').state, 'complete');
  const saved = read('mistri.setup.json');
  writeFileSync(path('package-lock.json'), lock + '\n');
  assert.equal(inspect(1).next, null);
  writeFileSync(path('package-lock.json'), lock);
  writeFileSync(path('app.ts'), 'throw new Error("never import this file")');
  assert.deepEqual(inspect(1).issues, ['Missing or changed: app.ts']);
  assert.equal(read('mistri.setup.json'), saved);
  const invalid = JSON.parse(saved);
  invalid.files['../outside'] = '';
  writeFileSync(path('mistri.setup.json'), JSON.stringify(invalid));
  assert.equal(inspect(1).state, 'review');
  writeFileSync(path('mistri.setup.json'), saved);
  rmSync(path('app.ts'));
  symlinkSync(path('BRIEF.md'), path('app.ts'));
  assert.match(inspect(1).issues[0], /symbolic links/);
  writeFileSync(path('mistri.setup.json'), '{');
  assert.equal(inspect(1).next, null);
});

test('mistri agent setup --upgrade bumps pinned runtime version and refreshes digests atomically while refusing dirty files', async (t) => {
  const upgradeDir = mkdtempSync(join(tmpdir(), 'setup-upgrade-test-'));
  t.after(() => rmSync(upgradeDir, { recursive: true, force: true }));
  const at = (file: string) => join(upgradeDir, file);
  const run = (code: number, ...args: string[]) => {
    const log = console.log;
    let output = '';
    try {
      console.log = (line: string) => {
        output += line;
      };
      assert.equal(runSetup(['--dir', upgradeDir, '--json', ...args]), code, output);
      return JSON.parse(output);
    } finally {
      console.log = log;
    }
  };

  // Untracked directory refuses --upgrade.
  assert.equal(run(1, '--upgrade').state, 'review');

  // Scaffold a tracked project, simulate an older pinned version, and complete setup on the old pin.
  assert.equal(await runNewApp(['--brief', resolve('test/fixtures/briefs/shop.md'), upgradeDir, '--exact']), 0);
  const pkg = JSON.parse(readFileSync(at('package.json'), 'utf8'));
  pkg.dependencies['@mistriwork/mistri'] = '1.0.0';
  const oldPkgText = JSON.stringify(pkg, null, 2) + '\n';
  writeFileSync(at('package.json'), oldPkgText);
  const { createHash } = await import('node:crypto');
  const receipt = JSON.parse(readFileSync(at('mistri.setup.json'), 'utf8'));
  receipt.version = '1.0.0';
  receipt.files['package.json'] = createHash('sha256').update(Buffer.from(oldPkgText, 'utf8')).digest('hex');
  writeFileSync(at('mistri.setup.json'), JSON.stringify(receipt, null, 2) + '\n');

  // Cannot combine --upgrade with --record.
  assert.equal(run(1, '--upgrade', '--record', 'migrate').state, 'review');

  // Dirty tracked file blocks --upgrade without touching package.json.
  const originalApp = readFileSync(at('app.ts'), 'utf8');
  writeFileSync(at('app.ts'), originalApp + '\n// dirty edit\n');
  assert.equal(run(1, '--upgrade').state, 'review');
  assert.equal(JSON.parse(readFileSync(at('package.json'), 'utf8')).dependencies['@mistriwork/mistri'], '1.0.0');
  writeFileSync(at('app.ts'), originalApp);

  // Clean project upgrades atomically to the current runtime version and resets recorded stages.
  const upgraded = run(0, '--upgrade');
  const current = runtimeVersion();
  assert.equal(upgraded.upgradedFrom, '1.0.0');
  assert.equal(upgraded.expected, current);
  assert.equal(upgraded.state, 'pending');
  assert.equal(upgraded.next, 'npm install');
  assert.deepEqual(upgraded.recorded, []);
  assert.equal(JSON.parse(readFileSync(at('package.json'), 'utf8')).dependencies['@mistriwork/mistri'], current);
});
