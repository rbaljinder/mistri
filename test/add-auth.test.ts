import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewAuth } from '../packages/mistri/src/server/cli/addPlan.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { entryFor } from './support/bins.js';

function project(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-add-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function cli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), entryFor([]), 'add', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
  });
}

const typed = `import {defineApp as app} from '@mistriwork/mistri/app';
import {writeFileSync} from 'node:fs';
writeFileSync('ran', 'never run me');
export default app({
  // auth: disabled in this example
  name: 'Example', connection: 'private-source',
  views: {},
} satisfies App);`;

test('dry run reads the declaration without executing the App, commands or config', (t) => {
  const dir = project(t);
  const file = join(dir, 'app.ts');
  writeFileSync(file, typed);
  writeFileSync(join(dir, 'commands.ts'), 'throw Error("private-source");');
  writeFileSync(join(dir, 'mistri.json'), 'invalid');
  const before = readdirSync(dir);
  const result = cli(dir, ['auth', '--dry-run', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-source|never run me/);
  const preview = previewAuth(dir);
  assert.deepEqual(JSON.parse(result.stdout), preview);
  assert.equal(preview.status, 'proposed');
  assert.equal(preview.dryRun, true);
  assert.equal(preview.edits.length, 1);
  assert.match(preview.review, /^[a-f0-9]{64}$/);
  const edit = preview.edits[0];
  assert.equal(edit.file, 'app.ts');
  assert.equal(edit.insert, "\n  auth: { providers: ['email'] },");
  assert.deepEqual(readdirSync(dir), before);
  assert.equal(readFileSync(file, 'utf8'), typed);
  writeFileSync(file, typed.slice(0, edit.offset) + edit.insert + typed.slice(edit.offset));
  assert.equal(previewAuth(dir).status, 'existing');
});

test('an existing provider, role and row policy survive without revealing their values', (t) => {
  const dir = project(t);
  const source = `export default { name: 'private-source', auth: {
    providers: ['oidc:private-source', saml('private-source')], roles: privateRoles, rows: 'policy',
  } };`;
  writeFileSync(join(dir, 'app.mjs'), source);
  const result = cli(tmpdir(), ['auth', '--app', dir, '--dry-run', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-source|privateRoles/);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.status, 'existing');
  assert.deepEqual(plan.edits, []);
  assert.deepEqual(plan.found, ['auth', 'auth.providers', 'auth.roles', 'auth.rows', 'OIDC', 'SAML']);
  assert.equal(readFileSync(join(dir, 'app.mjs'), 'utf8'), source);
  const lintel = fileURLToPath(new URL('../examples/apps/lintel', import.meta.url));
  assert.equal(previewAuth(lintel).status, 'existing');
});

test('a JSON edit is an exact insertion and can be previewed again', (t) => {
  const dir = project(t);
  const source = '{\r\n  "name": "Site"\r\n}';
  const file = join(dir, 'app.json');
  writeFileSync(file, source);
  const edit = previewAuth(dir).edits[0];
  assert.equal(edit.insert, '\r\n  "auth": { "providers": ["email"] },');
  const changed = source.slice(0, edit.offset) + edit.insert + source.slice(edit.offset);
  assert.deepEqual(JSON.parse(changed), { name: 'Site', auth: { providers: ['email'] } });
  writeFileSync(file, changed);
  assert.deepEqual(previewAuth(dir).edits, []);
});

test('a writable App gets explicit admin grants within its ceilings', (t) => {
  const dir = project(t);
  const app = {
    name: 'Tasks',
    connection: 'tasks',
    resources: { task: { access: 'write' } },
    views: { tasks: { kind: 'list', from: 'task' } },
    home: 'tasks',
    nav: ['tasks'],
  };
  const source = JSON.stringify(app);
  writeFileSync(join(dir, 'app.json'), source);
  const plan = previewAuth(dir);
  assert.equal(plan.status, 'proposed');
  const edit = plan.edits[0];
  const changed = JSON.parse(source.slice(0, edit.offset) + edit.insert + source.slice(edit.offset));
  assert.deepEqual(changed.auth.roles, { admin: { read: true, write: true } });
  assert.deepEqual(changed.resources, app.resources);
  assert.ok(parseAppConfig(changed, 'tasks').auth?.roles?.admin);
  const tick = fileURLToPath(new URL('../examples/apps/tick', import.meta.url));
  assert.match(previewAuth(tick).edits[0].insert, /roles: .*admin:/);
});

test('uncertain inputs give no edits and parser diagnostics never echo source', (t) => {
  const dir = project(t);
  for (const expr of [
    '{...app}',
    '{name, [field]: value}',
    '{name, auth, auth}',
    '{name, features}',
    'createApp({name})',
    'app',
    '{private-source',
  ]) {
    writeFileSync(join(dir, 'app.ts'), 'export default ' + expr);
    const result = previewAuth(dir);
    assert.equal(result.status, 'manual');
    assert.deepEqual(result.edits, []);
    assert.doesNotMatch(JSON.stringify(result), /private-source/);
  }
  const manual = cli(dir, ['auth', '--dry-run', '--json']);
  assert.equal(manual.status, 1);
  assert.equal(JSON.parse(manual.stdout).status, 'manual');
  assert.doesNotMatch(manual.stdout + manual.stderr, /private-source/);
  writeFileSync(join(dir, 'app.json'), '{"name":"site"}');
  assert.equal(previewAuth(dir).status, 'manual');
  const link = project(t);
  symlinkSync(join(dir, 'app.json'), join(link, 'app.json'));
  assert.equal(previewAuth(link).status, 'manual');
});

test('add auth requires an explicit dry run or a reviewed change', (t) => {
  const dir = project(t);
  for (const args of [
    ['auth'],
    ['other', '--dry-run'],
    ['auth', '--apply'],
    ['auth', '--apply', 'yes'],
    ['auth', '--dry-run', '--apply', 'a'.repeat(64)],
    ['auth', '--dry-run', '--app', ''],
  ]) {
    assert.equal(cli(dir, args).status, 2);
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('review protects edits, keeps existing test files and never follows a tests link', (t) => {
  const dir = project(t);
  const file = join(dir, 'app.ts');
  writeFileSync(file, typed);
  const plan = previewAuth(dir);
  assert.equal(plan.status, 'proposed');
  const apply = () => cli(dir, ['auth', '--apply', plan.review, '--json']);
  writeFileSync(file, typed + '\n');
  assert.equal(apply().status, 1);
  assert.equal(readFileSync(file, 'utf8'), typed + '\n');
  assert.deepEqual(readdirSync(dir), ['app.ts']);
  writeFileSync(file, typed);
  const other = project(t);
  symlinkSync(other, join(dir, 'tests'), 'dir');
  assert.equal(apply().status, 1);
  assert.deepEqual(readdirSync(other), []);
  assert.equal(readFileSync(file, 'utf8'), typed);
  const existing = project(t);
  writeFileSync(join(existing, 'app.ts'), typed);
  mkdirSync(join(existing, 'tests'));
  writeFileSync(join(existing, 'tests', 'auth.test.ts'), 'original');
  assert.equal(cli(existing, ['auth', '--apply', plan.review]).status, 1);
  assert.equal(readFileSync(join(existing, 'tests', 'auth.test.ts'), 'utf8'), 'original');
  assert.equal(readFileSync(join(existing, 'app.ts'), 'utf8'), typed);
});

test('applying after SSO was added keeps the provider and grants intact', (t) => {
  const dir = project(t);
  const file = join(dir, 'app.json');
  writeFileSync(file, '{"name":"Site"}');
  const plan = previewAuth(dir);
  assert.equal(plan.status, 'proposed');
  const updated = '{"name":"Site","auth":{"providers":["oidc:staff"],"roles":{"staff":{"read":true}}}}';
  writeFileSync(file, updated);
  const result = cli(dir, ['auth', '--apply', plan.review, '--json']);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).status, 'existing');
  assert.equal(readFileSync(file, 'utf8'), updated);
  assert.deepEqual(readdirSync(dir), ['app.json']);
});

test('the reviewed changes apply once and the generated account matrix passes against Tick', { timeout: 120000 }, async (t) => {
  // Under the checkout so the generated test resolves the same public testing kit as an installed App.
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = mkdtempSync(join(root, 'test', '.add-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'app.ts');
  copyFileSync(join(root, 'examples/apps/tick/app.ts'), file);
  const original = readFileSync(file, 'utf8');
  const result = cli(dir, ['auth', '--dry-run', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const {
    review,
    edits: [edit],
    creates: [generated],
  } = JSON.parse(result.stdout);
  assert.equal(generated.file, 'tests/auth.test.ts');
  assert.match(generated.content, /await checkAccess\(user, true\)/);
  assert.match(generated.content, /ordinary account cannot promote itself/);
  assert.match(generated.content, /existing session loses privileged writes/);
  for (const status of ['applied', 'existing']) {
    const applied = cli(dir, ['auth', '--apply', review, '--json']);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).status, status);
    assert.equal(readFileSync(file, 'utf8'), original.slice(0, edit.offset) + edit.insert + original.slice(edit.offset));
    assert.equal(readFileSync(join(dir, generated.file), 'utf8'), generated.content);
    assert.deepEqual(readdirSync(dir).sort(), ['app.ts', 'tests']);
  }
  const { seed } = await import(join(root, 'examples/databases/tick/seed.mjs'));
  await seed(join(dir, 'tick.db'));
  copyFileSync(join(dir, 'tick.db.json'), join(dir, 'mistri.json'));
  const before = readFileSync(join(dir, 'tick.db'));
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--test', generated.file], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 90000,
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'),
      MISTRI_TEST_CONFIG: join(dir, 'mistri.json'),
    },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /only administrators can list accounts/);
  assert.deepEqual(readFileSync(join(dir, 'tick.db')), before);
});
