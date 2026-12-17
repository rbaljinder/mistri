/** Exercise the reviewed action and its inbox rule through the real App. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { provisionSqliteInbox } from '../packages/mistri/src/adapters/inbox/sqliteInbox.js';
import { createTestWorkspace, startTestApp } from '../packages/mistri/src/server/testing.js';
import { previewAdd } from '../packages/mistri/src/server/cli/addPlan.js';
import { applyReviewed } from '../packages/mistri/src/server/cli/addEdits.js';
import { entryFor } from './support/bins.js';
import { scratch } from './support/scratch.js';

const app = {
  name: 'Claims',
  id: 'claims',
  connection: 'claims',
  auth: { providers: ['email'], roles: { admin: { read: true }, manager: { read: true }, reader: { read: true } } },
  resources: { claim: { access: 'write' } },
  views: { claims: { kind: 'list', from: 'claim' } },
  home: 'claims',
  nav: ['claims'],
};
const approval = { feature: 'approvals', resource: 'claim', role: 'manager', to: 'requester' } as const;
const notification = { feature: 'notifications', resource: 'claim', to: 'requester' } as const;

test('notifications and approvals compose, preserve other actions and only grant the requested action', (t) => {
  const { directory } = scratch(t, 'mistri-add-notice-');
  const file = join(directory, 'app.ts');
  writeFileSync(
    file,
    "export default {name:'Claims',auth:{roles:{manager:{read:['claim'],actions:{other:['check']}}}},resources:{claim:{access:'write',actions:{check:{label:'Check'}}}}} as const",
  );
  for (const request of [notification, { ...approval, to: undefined }]) {
    const plan = previewAdd(directory, request);
    assert.equal(plan.status, 'proposed', plan.reason);
    assert.ok(applyReviewed(directory, plan, plan.review));
    const after = previewAdd(directory, request);
    assert.equal(after.status, 'existing');
    assert.deepEqual(after.edits, []);
  }
  const source = readFileSync(file, 'utf8');
  assert.match(source, /other:\['check'\]/);
  assert.match(source, /check:\{label:'Check'/);
  assert.match(source, /"claim":\["approve"\]/);
  assert.equal(source.match(/"notify"/g)?.length, 1);
  assert.doesNotMatch(source, /"write":true/);
});

test('adding a requester to a role-only approval reviews just the condition and preserves local tests', (t) => {
  const { directory } = scratch(t, 'mistri-upgrade-approval-');
  const file = join(directory, 'app.ts');
  writeFileSync(file, 'export default ' + JSON.stringify(app, null, 2) + ' as const');
  const initial = previewAdd(directory, approval);
  assert.equal(initial.status, 'proposed');
  assert.ok(applyReviewed(directory, initial, initial.review));
  const local = join(directory, 'tests/approval.test.ts');
  writeFileSync(local, '// local tests');
  const before = readFileSync(file, 'utf8').replace('"status = pending"', "/* keep */ 'status = pending'");
  writeFileSync(file, before);
  const request = { ...approval, requester: 'owner' };
  assert.equal(previewAdd(directory, { ...request, to: 'someone_else' }).status, 'manual');
  const plan = previewAdd(directory, request);
  assert.equal(plan.status, 'proposed', plan.reason);
  assert.deepEqual(plan.creates, []);
  assert.equal(plan.edits.length, 1);
  const edit = plan.edits[0];
  assert.equal(edit.insert, ' and owner != me');
  assert.equal(before.split('\n')[edit.line - 1][edit.column - 1], "'");
  assert.equal(readFileSync(file, 'utf8'), before);
  writeFileSync(file, before + '\n');
  assert.ok(!applyReviewed(directory, plan, plan.review));
  assert.equal(readFileSync(file, 'utf8'), before + '\n');
  writeFileSync(file, before);
  assert.ok(applyReviewed(directory, plan, plan.review));
  assert.equal(readFileSync(file, 'utf8'), before.replace('status = pending', 'status = pending and owner != me'));
  assert.equal(readFileSync(local, 'utf8'), '// local tests');
  assert.equal(previewAdd(directory, request).status, 'existing');
  assert.equal(previewAdd(directory, approval).status, 'existing');
  assert.equal(previewAdd(directory, { ...request, requester: 'different' }).status, 'manual');
});

test('requester upgrades leave custom actions, conflicting recipients and broad grants for manual review', (t) => {
  const { directory } = scratch(t, 'mistri-manual-upgrade-');
  const file = join(directory, 'app.mjs');
  const request = { ...approval, requester: 'owner', to: undefined };
  const source = `export default {
    auth: {roles: {manager: {read: true, actions: {claim: ['approve']}}}},
    resources: {claim: {access: 'write', actions: {
      approve: {label: 'Approve', set: {status: 'approved'}, when: 'status = pending'}
    }}}
  }`;
  writeFileSync(file, source);
  assert.equal(previewAdd(directory, request).status, 'proposed');
  assert.equal(previewAdd(directory, { ...request, to: 'owner' }).status, 'manual');
  for (const changed of [
    source.replace('status = pending', 'status = pending and urgent = true'),
    source.replace("'status = pending'", 'condition'),
    source.replace("status: 'approved'", "status: 'approved', paid: true"),
    source.replace('label:', '...custom, label:'),
    source.replace('label:', 'reason: true, label:'),
    source.replace("['approve']", "['approve', 'reject']"),
    source.replace("['approve']", 'permissions'),
    source.replace('read: true', 'read: true, write: true'),
  ]) {
    writeFileSync(file, changed);
    const plan = previewAdd(directory, request);
    assert.equal(plan.status, 'manual');
    assert.deepEqual(plan.edits, []);
    assert.equal(readFileSync(file, 'utf8'), changed);
  }
});

test('approval test creation is reviewed and existing test files survive', (t) => {
  const { directory } = scratch(t, 'mistri-reviewed-approval-');
  const file = join(directory, 'app.json');
  const source = JSON.stringify(app);
  writeFileSync(file, source);
  const change = previewAdd(directory, approval);
  assert.equal(change.status, 'proposed');
  assert.equal(change.creates.length, 1);
  writeFileSync(file, source + ' ');
  assert.ok(!applyReviewed(directory, change, change.review));
  writeFileSync(file, source);
  mkdirSync(join(directory, 'tests'));
  const target = join(directory, change.creates[0].file);
  writeFileSync(target, 'existing');
  assert.equal(previewAdd(directory, approval).status, 'manual');
  assert.ok(!applyReviewed(directory, change, change.review));
  assert.equal(readFileSync(target, 'utf8'), 'existing');
  assert.equal(readFileSync(file, 'utf8'), source);
});

test('no guessed grants for dynamic resources, broad writers, invalid columns or existing rules', (t) => {
  const { directory } = scratch(t, 'mistri-add-manual-');
  const file = join(directory, 'app.json');
  for (const source of [
    { ...app, auth: undefined },
    { ...app, auth: { roles: { manager: { read: true, write: true } } } },
    { ...app, resources: { claim: { access: 'write', notify: [] } } },
    { ...app, resources: { claim: { access: 'write', machine: {} } } },
    { ...app, resources: { claim: {} } },
  ]) {
    writeFileSync(file, JSON.stringify(source));
    const plan = previewAdd(directory, approval);
    assert.equal(plan.status, 'manual');
    assert.deepEqual(plan.edits, []);
  }
  writeFileSync(file, JSON.stringify(app));
  for (const to of ['constructor', 'recipient@example.test', 'a.b', '', "'"])
    assert.equal(previewAdd(directory, { ...notification, to }).status, 'manual');
});

test(
  'only an approver can commit a decision, a retry tells nobody twice and a failed commit rolls back the notice',
  { timeout: 90000 },
  async (t) => {
    const workspace = await createTestWorkspace();
    t.after(() => workspace.close());
    const file = await workspace.write('app/app.json', app);
    const directory = workspace.path('app');
    const run = (args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          entryFor([]),
          'add',
          'approvals',
          '--app',
          directory,
          '--resource',
          'claim',
          '--role',
          'manager',
          '--to',
          'requester',
          '--json',
          ...args,
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return JSON.parse(result.stdout);
    };
    const plan = run(['--dry-run']);
    assert.equal(plan.status, 'proposed');
    assert.equal(plan.creates[0].file, 'tests/approval.test.ts');
    assert.match(plan.creates[0].content, /notices\(reviewer\)/);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), app);
    assert.equal(run(['--apply', plan.review]).status, 'applied');
    const protect = ['--requester', 'requester'];
    const upgrade = run([...protect, '--dry-run']);
    assert.equal(upgrade.status, 'proposed');
    assert.deepEqual(upgrade.creates, []);
    assert.equal(run([...protect, '--apply', upgrade.review]).status, 'applied');
    assert.equal(run([...protect, '--apply', upgrade.review]).status, 'existing');
    const database = await workspace.database('claims.db', (db) => {
      // The second claim lacks its sign-off. The deferred constraint fails at
      // commit, after the write and notice have both been staged.
      db.exec(
        "CREATE TABLE claim (id INTEGER PRIMARY KEY, status TEXT NOT NULL, requester TEXT NOT NULL); INSERT INTO claim VALUES (1,'pending','reader@example.test'),(2,'pending','reader@example.test')",
      );
      db.exec(`CREATE TABLE signoff (id INTEGER PRIMARY KEY);
      INSERT INTO signoff VALUES (1);
      CREATE TABLE reviewed (id INTEGER REFERENCES signoff(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER check_signoff AFTER UPDATE ON claim BEGIN INSERT INTO reviewed VALUES(NEW.id); END;`);
    });
    provisionSqliteInbox(database);
    const config = await workspace.write('mistri.json', { connections: [{ name: 'claims', url: database, writable: true }] });
    const host = await startTestApp({ directory, workspace, config });
    const manager = await host.as('manager'),
      reader = await host.as('reader');
    const list = async () => {
      const response = await reader.request('/api/inbox', { method: 'POST', json: { app: 'claims' } });
      assert.equal(response.status, 200);
      return (await response.json()).notices;
    };
    const change = (id: number) => manager.update('claim', { id }, { status: 'approved' }, { status: 'pending' });
    const denied = await reader.update('claim', { id: 1 }, { status: 'approved' }, { status: 'pending' });
    assert.equal(denied.status, 403);
    assert.equal((await list()).length, 0);
    const admin = await host.as('admin');
    const path = '/api/accounts?app=claims';
    const { accounts } = await (await admin.request(path)).json();
    const accountId = accounts.find((a: { roles: string[] }) => a.roles.includes('reader')).id;
    const assigned = await admin.request(path, {
      method: 'POST',
      json: { app: 'claims', operation: 'setRoles', accountId, roles: ['reader', 'manager'] },
    });
    assert.equal(assigned.status, 200);
    const attempts: Record<string, string>[] = [{ status: 'approved' }, { status: 'approved', requester: 'manager@example.test' }];
    for (const values of attempts) {
      const self = await reader.update('claim', { id: 1 }, values, { status: 'pending' });
      assert.equal(self.ok, false);
    }
    assert.equal((await list()).length, 0);
    const first = await change(1);
    assert.ok(first.ok, JSON.stringify(first));
    const notices = await list();
    assert.equal(notices.length, 1);
    assert.equal(notices[0].title, 'Request approved');
    assert.equal((await change(1)).ok, false);
    assert.equal((await list()).length, 1);
    const db = new DatabaseSync(database);
    try {
      const refused = await change(2);
      assert.equal(refused.ok, false);
      assert.equal(db.prepare('SELECT status FROM claim WHERE id=2').get()?.status, 'pending');
      assert.equal((await list()).length, 1);
      db.exec('INSERT INTO signoff VALUES (2)');
      assert.ok((await change(2)).ok);
      assert.equal((await list()).length, 2);
    } finally {
      db.close();
    }
  },
);

// Exercise the guide's literal files and commands, with the checkout providing the CLI and public testing kit.
test('the expense walkthrough applies once and its generated test passes twice on copies', { timeout: 180000 }, (t) => {
  const dir = mkdtempSync(join(process.cwd(), 'test', '.approval-walk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const guide = readFileSync('site/src/content/docs/docs/actions.md', 'utf8')
    .split('### Try an expense approval locally')[1]!
    .split('\n### ')[0]!;
  const blocks = [...guide.matchAll(/```(?:json|js|sh)\n([\s\S]*?)\n```/g)].map((match) => match[1]!);
  assert.equal(blocks.length, 5);
  for (const [i, name] of ['app.json', 'mistri.json', 'seed.mjs'].entries()) writeFileSync(join(dir, name), blocks[i]!);
  const run = (command: string) => {
    assert.ok(guide.includes('\n' + command + '\n'));
    const [bin, ...args] = command.match(/"[^"]+"|\S+/g)!.map((arg) => arg.replaceAll('"', ''));
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        ...(bin === 'mistri' ? [entryFor([])] : []),
        ...args.map((arg) => (arg === 'REVIEW' ? review : arg)),
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60000,
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          TSX_TSCONFIG_PATH: join(process.cwd(), 'tsconfig.json'),
          MISTRI_TEST_CONFIG: join(dir, 'mistri.json'),
        },
      },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  let review = '';
  run('node seed.mjs');
  const plan = run('mistri plan "approval and inbox notifications" --app . --json');
  assert.match(plan, /inbox/);
  const add = 'mistri add approvals --app . --resource claim --role manager --requester requester --to requester';
  const preview = JSON.parse(run(add + ' --dry-run --json'));
  assert.equal(preview.status, 'proposed');
  review = preview.review;
  for (const expected of ['applied', 'existing']) {
    assert.equal(JSON.parse(run(add + ' --apply REVIEW --json')).status, expected);
    run('mistri migrate stores up --app . --config mistri.json');
    const file = join(dir, 'claims.db');
    const before = readFileSync(file);
    assert.match(run('node --test tests/approval.test.ts'), /only the reviewer can approve/);
    assert.deepEqual(readFileSync(file), before);
  }
});

test('new approvals creates a working expense queue, runs twice on copies and refuses overwrites', { timeout: 150000 }, (t) => {
  const dir = mkdtempSync(join(process.cwd(), 'test', '.new-expense-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const args = ['--import', import.meta.resolve('tsx'), entryFor([]), 'new', '--template', 'approvals', 'Travel', dir];
  const made = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30000 });
  assert.equal(made.status, 0, made.stderr);
  const appFile = join(dir, 'app.json');
  const manifest = readFileSync(appFile, 'utf8');
  assert.equal(JSON.parse(manifest).resources.claim.actions.approve.when, 'status = pending and requester != me');
  const before = readFileSync(join(dir, 'travel.db'));
  for (let round = 0; round < 2; round++) {
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--test', 'tests/approval.test.ts'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 55000,
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: undefined,
        MISTRI_TEST_CONFIG: undefined,
        TSX_TSCONFIG_PATH: join(process.cwd(), 'tsconfig.json'),
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /only the reviewer can approve/);
    assert.deepEqual(readFileSync(join(dir, 'travel.db')), before);
  }
  const repeated = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30000 });
  assert.equal(repeated.status, 1);
  assert.match(repeated.stderr, /is not empty/);
  assert.equal(readFileSync(appFile, 'utf8'), manifest);
});
