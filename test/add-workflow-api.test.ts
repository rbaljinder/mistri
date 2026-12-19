/** Reviewed static generators for `mistri add workflow` and `mistri add api`. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runAddCommand } from '../packages/mistri/src/server/cli/addCommand.js';

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-add-wf-api-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runAdd(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  try {
    console.log = (line: string) => out.push(String(line));
    console.error = (line: string) => err.push(String(line));
    const code = await runAddCommand(argv);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test('mistri add workflow previews and applies a reviewed starter workflow + scenario and refuses stale digests', async (t) => {
  const dir = scratch(t);
  writeFileSync(
    join(dir, 'app.ts'),
    `export default {
  id: 'desk',
  name: 'Desk',
  auth: { providers: ['email'], roles: { staff: { read: true, write: true } } },
  resources: { order: { access: 'write' } },
  views: { orders: { kind: 'list', from: 'order' } },
  home: 'orders',
};\n`,
  );

  const dry = await runAdd(['workflow', '--name', 'fulfill_order', '--resource', 'order', '--dry-run', '--app', dir, '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.status, 'proposed');
  assert.equal(plan.feature, 'workflow');
  assert.equal(plan.dryRun, true);
  assert.match(plan.review, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    plan.creates.map((c: { file: string }) => c.file),
    ['workflows/fulfill_order.workflow.ts', 'workflows/fulfill_order.scenario.json'],
  );
  assert.equal(existsSync(join(dir, 'workflows/fulfill_order.workflow.ts')), false, 'dry-run writes nothing');

  // Wrong digest refuses without writing.
  const stale = await runAdd([
    'workflow',
    '--name',
    'fulfill_order',
    '--resource',
    'order',
    '--apply',
    '0'.repeat(64),
    '--app',
    dir,
    '--json',
  ]);
  assert.equal(stale.code, 1);
  assert.equal(JSON.parse(stale.stdout).status, 'manual');
  assert.equal(existsSync(join(dir, 'workflows/fulfill_order.workflow.ts')), false);

  // Exact review digest applies cleanly.
  const applied = await runAdd([
    'workflow',
    '--name',
    'fulfill_order',
    '--resource',
    'order',
    '--apply',
    plan.review,
    '--app',
    dir,
    '--json',
  ]);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).status, 'applied');
  assert.match(readFileSync(join(dir, 'workflows/fulfill_order.workflow.ts'), 'utf8'), /defineWorkflow/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'workflows/fulfill_order.scenario.json'), 'utf8')).event.name, 'order.created');

  // Re-running reports existing instead of overwriting.
  const again = await runAdd(['workflow', '--name', 'fulfill_order', '--resource', 'order', '--dry-run', '--app', dir, '--json']);
  assert.equal(again.code, 0);
  assert.equal(JSON.parse(again.stdout).status, 'existing');
});

test('mistri add api requires signed-in roles, previews minimal v1 exposure, and applies with exact review digest', async (t) => {
  const dir = scratch(t);
  writeFileSync(
    join(dir, 'app.ts'),
    `export default {
  id: 'desk',
  name: 'Desk',
  resources: { order: { access: 'write' } },
  views: { orders: { kind: 'list', from: 'order' } },
  home: 'orders',
};\n`,
  );

  // Without auth roles, refuses safely with manual status.
  const noAuth = await runAdd(['api', '--resource', 'order', '--dry-run', '--app', dir, '--json']);
  assert.equal(noAuth.code, 1);
  assert.equal(JSON.parse(noAuth.stdout).status, 'manual');

  // Add signed-in auth with a role, then preview & apply api exposure.
  writeFileSync(
    join(dir, 'app.ts'),
    `export default {
  id: 'desk',
  name: 'Desk',
  auth: { providers: ['email'], roles: { reader: { read: true } } },
  resources: { order: { access: 'write' } },
  views: { orders: { kind: 'list', from: 'order' } },
  home: 'orders',
};\n`,
  );
  const dry = await runAdd(['api', '--resource', 'order', '--role', 'reader', '--dry-run', '--app', dir, '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.status, 'proposed');
  assert.equal(plan.edits.length, 1);
  assert.equal(plan.creates[0]?.file, 'tests/api.test.ts');

  const applied = await runAdd(['api', '--resource', 'order', '--role', 'reader', '--apply', plan.review, '--app', dir, '--json']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).status, 'applied');
  assert.match(readFileSync(join(dir, 'app.ts'), 'utf8'), /api:\s*\{\s*version:\s*1,\s*roles:\s*\['reader'\]/);
  assert.ok(existsSync(join(dir, 'tests/api.test.ts')));

  // Re-running reports existing api declaration.
  const existing = await runAdd(['api', '--resource', 'order', '--dry-run', '--app', dir, '--json']);
  assert.equal(existing.code, 0);
  assert.equal(JSON.parse(existing.stdout).status, 'existing');
});
