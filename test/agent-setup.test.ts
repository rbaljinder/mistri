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
