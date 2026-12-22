/** `mistri new [<name>] [<dir>]`: the starter it writes is a task list with its own database, rows in it, and a
 * config `mistri dev` reads, and it passes `mistri check` as written. Run through the real CLI in a temporary
 * directory outside the checkout, with the packages linked in as a project would install them. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { runCli } from './appApiCli.js';
import { installMistri } from './support/installedMistri.js';

test('new writes a starter App that has rows, checks, and names its database for dev', { timeout: 300000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'tw-new-app-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dir = join(directory, 'chores');
  const made = await runCli(['new', 'House Chores', dir]);
  assert.equal(made.code, 0, made.err);
  assert.match(made.out, /Next: cd .* && npm install && npm run dev/);
  for (const file of [
    'app.ts',
    'README.md',
    'package.json',
    'tsconfig.json',
    'mistri.json',
    'house-chores.db',
    'db/migrations/V1__task.sql',
  ])
    assert.ok(existsSync(join(dir, file)), file);
  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  for (const command of ['agent init', 'plan', 'docs builtins', 'docs sign-in'])
    assert.ok(readme.includes(`npx @mistriwork/mistri ${command}`));
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.dev, 'mistri dev');
  /* The App is named once, in mistri.json's app block, so the scripts repeat no flag (docs/bootstrap-plan.md B1). */
  assert.deepEqual([pkg.scripts.check, pkg.scripts.migrate], ['mistri check', 'mistri migrate up']);
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@mistriwork/mistri']);
  /* A path in a file is from that file's folder: the project moves as one. */
  const config = JSON.parse(readFileSync(join(dir, 'mistri.json'), 'utf8'));
  assert.equal(config.connections[0].url, 'house-chores.db');
  assert.deepEqual(config.app, { dir: '.' });
  const db = new DatabaseSync(join(dir, 'house-chores.db'), { readOnly: true });
  try {
    assert.equal((db.prepare('SELECT count(*) AS n FROM task').get() as { n: number }).n, 5);
    /* AUTOINCREMENT: a deleted row's id is never handed to a new one, which broke a link made to the old record. */
    assert.match(
      (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'task'").get() as { sql: string }).sql,
      /PRIMARY KEY AUTOINCREMENT/,
    );
  } finally {
    db.close();
  }

  installMistri(join(dir, 'node_modules'));
  const { app } = await loadApp(dir);
  const tasks = app.views.tasks;
  assert.ok('tabCounts' in tasks);
  assert.equal(tasks.tabCounts, true);
  assert.equal(tasks.quickAdd, true);
  assert.equal(tasks.open, 'modal');
  assert.equal(tasks.tabs?.length, 5);
  assert.ok(tasks.tabs?.every((tab) => tab.empty?.title));
  assert.deepEqual(app.resources?.task?.form?.show, ['name', 'due_on']);
  assert.deepEqual(app.resources?.task?.form?.defaults, { completed: false });
  /* From another folder, --app alone finds the App's own mistri.json: the rule dev reads it by. */
  const checked = await runCli(['check', '--app', dir, '--json']);
  assert.equal(JSON.parse(checked.out).ok, true, checked.out);
  assert.equal(JSON.parse(checked.out).context.config.from, 'app');

  const again = await runCli(['new', 'House Chores', dir]);
  assert.equal(again.code, 1);
  assert.match(again.err, /is not empty — new refuses to write over anything/);
});

test('new with a flag it does not take says the forms it has', async () => {
  const refused = await runCli(['new', '--nope']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Usage: mistri new \[<name>\] \[<dir>\]\. An App that is only an API is mistri new --api <name>/);
});

test(
  'new --template intake writes a public multi-step intake from the stock blocks, and it checks as written',
  { timeout: 300000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'tw-new-intake-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const dir = join(directory, 'help');
    const made = await runCli(['new', '--template', 'intake', 'Help Desk', dir]);
    assert.equal(made.code, 0, made.err);
    assert.match(made.out, /Next: cd .* && npm install && npm run dev, then open \/form\/apply/);
    for (const file of [
      'app.ts',
      'commands.ts',
      'README.md',
      'package.json',
      'tsconfig.json',
      'mistri.json',
      'help-desk.db',
      'db/migrations/V1__inquiry.sql',
    ])
      assert.ok(existsSync(join(dir, file)), file);
    /* The stock block only: no page, no component, no stylesheet of its own. */
    assert.deepEqual(
      readdirSync(dir).filter((entry) => /\.(css|tsx)$/.test(entry) || entry === 'pages' || entry === 'components'),
      [],
    );
    const app = readFileSync(join(dir, 'app.ts'), 'utf8');
    assert.match(app, /style: 'intake'/);
    assert.match(app, /public: true/);
    const db = new DatabaseSync(join(dir, 'help-desk.db'), { readOnly: true });
    try {
      assert.equal((db.prepare('SELECT count(*) AS n FROM inquiry').get() as { n: number }).n, 1);
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'inquiry'").get());
    } finally {
      db.close();
    }

    installMistri(join(dir, 'node_modules'));
    const checked = await runCli(['check', '--app', dir, '--config', join(dir, 'mistri.json'), '--json']);
    assert.equal(JSON.parse(checked.out).ok, true, checked.out);
    // Clean as written: a scaffold that warns teaches its reader to ignore the warnings.
    const warned = (JSON.parse(checked.out).problems as { severity: string; code: string }[]).filter((p) => p.severity === 'warning');
    assert.deepEqual(
      warned.map((p) => p.code),
      [],
      checked.out,
    );

    const again = await runCli(['new', '--template', 'intake', 'Help Desk', dir]);
    assert.equal(again.code, 1);
    assert.match(again.err, /is not empty — new refuses to write over anything/);
  },
);

test('new --template names its supported choices', async () => {
  const refused = await runCli(['new', '--template', 'dashboard']);
  assert.equal(refused.code, 1);
  assert.match(
    refused.err,
    /Usage: mistri new --template <intake\|approvals\|suite\|storefront\|workstation\|agent\|embed> \[<name>\] \[<dir>\]/,
  );
});
