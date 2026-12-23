/**
 * `mistri policy verify` runs the App's own policy (packages/mistri/src/server/cli/policyVerifyRun.ts). It once built
 * tables of its own and tested a query it wrote itself, so it passed an App whose policy let everybody read everything,
 * and one whose policy had been deleted. Every case here is a policy, and whether the answer changes with it.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/server/maintenance.ts';
import { comparePolicyLock, givesRow, policyLockText, sayReach } from '../packages/mistri/src/server/cli/policyReach.ts';
import { runPolicyVerifyCommand } from '../packages/mistri/src/server/cli/policyVerifyCommand.ts';
import { seed as seedSupport } from '../examples/databases/support/seed.mjs';
import { seedSqlite as seedClinic } from './fixtures/databases/clinic/seed.mjs';

interface Report {
  ok: boolean;
  totalProbes: number;
  failed: number;
  warnings: number;
  notes: string[];
  findings: Array<{ probe: { category: string; role?: string; resource?: string; field?: string }; status: string; message: string }>;
  reach: Array<{ principal: string; resource: string; reach: string; rows?: { read: number; of: number } }>;
}

/** A folder outside the checkout whose modules find the framework, as an App's own do. */
function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-policy-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'node_modules/@mistriwork'), { recursive: true });
  symlinkSync(resolve('packages/mistri'), join(dir, 'node_modules/@mistriwork/mistri'), 'dir');
  return dir;
}

async function verify(...argv: string[]): Promise<{ code: number; report: Report; err: string }> {
  const out: string[] = [],
    err: string[] = [];
  const code = await runPolicyVerifyCommand([...argv, '--json'], { write: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, report: (out.length ? JSON.parse(out.join('\n')) : undefined) as Report, err: err.join('\n') };
}

const failures = (report: Report) => report.findings.filter((each) => each.status === 'fail').map((each) => each.probe.category);
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The support sample over six tickets of three customers, its policy as `edit` leaves it. */
function support(t: TestContext, edit?: (policy: string) => string) {
  const dir = workspace(t);
  const app = join(dir, 'app'),
    db = join(dir, 'support.db');
  cpSync(resolve('examples/apps/support'), app, { recursive: true });
  const policy = join(app, 'policy.ts');
  if (edit) {
    const before = readFileSync(policy, 'utf8'),
      after = edit(before);
    assert.notEqual(after, before, 'the sample policy is not written the way this test edits it');
    writeFileSync(policy, after);
  }
  seedSupport(db);
  const rows = new DatabaseSync(db);
  for (const account of ['ada', 'ada', 'bo', 'bo', 'cy', 'cy'])
    rows.prepare("INSERT INTO ticket (account_id, question, status) VALUES (?, 'Where?', 'open')").run(account);
  rows.close();
  migrateSqliteCommandJournal(db);
  return { app, db, policy };
}
const toEverybody = (policy: string) => policy.replace(/ticket: staff \? true : .*$/m, 'ticket: true,');

test("verify reads as each role under the App's own policy, and writes nothing", async (t) => {
  const { app, db } = support(t);
  const before = digest(db);
  const { code, report } = await verify('--app', app, '--db', db);
  assert.equal(code, 0, JSON.stringify(report.findings.filter((each) => each.status !== 'pass')));
  const tickets = Object.fromEntries(report.reach.map((each) => [each.principal, [each.reach, each.rows?.read, each.rows?.of]]));
  assert.deepEqual(tickets, {
    'a new customer': ['rows where account_id = <account id>', 0, 6],
    // Accounts the tickets themselves name: what the policy gives somebody who owns rows.
    'customer ada': ['rows where account_id = <account id>', 2, 6],
    'customer bo': ['rows where account_id = <account id>', 2, 6],
    'a new editor': ['every row', 6, 6],
    'a new admin': ['every row', 6, 6],
  });
  assert.equal(digest(db), before, 'the database is as it was');
  // Nobody has said that is what it means yet, and a build that asks for no warnings stops there.
  assert.deepEqual(
    report.findings.filter((each) => each.status === 'warn').map((each) => each.probe.category),
    ['policy_lock'],
  );
  assert.equal((await verify('--app', app, '--db', db, '--fail-on-warn')).code, 1);
});

test('verify fails a policy that gives everybody everything', async (t) => {
  const { app, db } = support(t, toEverybody);
  const { code, report } = await verify('--app', app, '--db', db);
  assert.equal(code, 1);
  assert.deepEqual(failures(report), ['policy_restricts']);
});

test('verify holds the policy to policy.lock, which only --write-lock writes', async (t) => {
  const { app, db } = support(t);
  const lock = join(app, 'policy.lock');
  await verify('--app', app, '--db', db);
  assert.equal(existsSync(lock), false);
  assert.equal((await verify('--app', app, '--db', db, '--write-lock', '--fail-on-warn')).code, 0);
  const text = readFileSync(lock, 'utf8');
  assert.deepEqual(
    text.split('\n').filter((line) => line && !line.startsWith('#')),
    [
      'role admin reads ticket: every row',
      'role customer reads ticket: rows where account_id = <account id>',
      'role editor reads ticket: every row',
    ],
  );
  assert.equal((await verify('--app', app, '--db', db, '--fail-on-warn')).code, 0, 'a second run, with other accounts, agrees');

  // The same App with the policy widened in another file: a module is loaded once to a process.
  const wide = join(app, 'wide.ts');
  writeFileSync(wide, toEverybody(readFileSync(join(app, 'policy.ts'), 'utf8')));
  const { code, report } = await verify('--app', app, '--db', db, '--policy', wide);
  assert.equal(code, 1);
  assert.deepEqual(failures(report), ['policy_lock']);
  const { message } = report.findings.find((each) => each.probe.category === 'policy_lock')!;
  assert.match(message, /- role customer reads ticket: rows where account_id = <account id>\n\s+\+ role customer reads ticket: every row/);
  assert.equal(readFileSync(lock, 'utf8'), text);
});

test('verify fails an App whose policy is missing, throws, or is another App’s', async (t) => {
  const gone = support(t);
  rmSync(gone.policy);
  const missing = await verify('--app', gone.app, '--db', gone.db);
  assert.equal(missing.code, 1);
  assert.deepEqual(failures(missing.report), ['policy_present']);

  const broken = support(t, (policy) =>
    policy.replace(/const staff = .*$/m, "const staff = true; if (staff) throw new Error('no such table');"),
  );
  const threw = await verify('--app', broken.app, '--db', broken.db, '--write-lock');
  assert.equal(threw.code, 1);
  assert.deepEqual(failures(threw.report), ['policy_answers', 'policy_answers', 'policy_answers']);
  assert.match(threw.report.findings.find((each) => each.status === 'fail')!.message, /no such table/, 'the policy says why');
  assert.equal(existsSync(join(broken.app, 'policy.lock')), false, 'a policy that did not answer is not one to accept');

  const other = support(t, (policy) => policy.replace("appId: 'support'", "appId: 'storefront'"));
  const wrong = await verify('--app', other.app, '--db', other.db);
  assert.equal(wrong.code, 1);
  assert.deepEqual(failures(wrong.report), ['policy_present']);
});

test('verify fails where there is no database to run the policy over', async (t) => {
  const { app } = support(t);
  const { code, err } = await verify('--app', app);
  assert.equal(code, 1);
  assert.match(err, /nothing was tested/);
});

/** An App of two tables, one with a column nobody is shown, whose policy finds its reader in the data. */
function household(t: TestContext) {
  const dir = workspace(t);
  const db = join(dir, 'homes.db');
  const rows = new DatabaseSync(db);
  rows.exec(`
    CREATE TABLE resident (id INTEGER PRIMARY KEY, email TEXT NOT NULL, notes TEXT);
    CREATE TABLE lease (id INTEGER PRIMARY KEY, resident_id INTEGER NOT NULL REFERENCES resident (id), rent INTEGER NOT NULL);
    CREATE TABLE audit (id INTEGER PRIMARY KEY, what TEXT);
    INSERT INTO resident VALUES (1, 'ada@example.com', 'private'), (2, 'bo@example.com', 'private');
    INSERT INTO lease VALUES (10, 1, 900), (11, 2, 800), (12, 2, 700);`);
  rows.close();
  writeFileSync(
    join(dir, 'app.json'),
    JSON.stringify({
      id: 'homes',
      name: 'Homes',
      connection: 'homes',
      resources: { resident: { hidden: ['notes'] }, lease: {}, audit: {} },
      auth: {
        providers: ['email'],
        rows: 'policy',
        roles: { resident: { read: ['resident', 'lease'] }, office: { read: true } },
      },
      views: { leases: { kind: 'list', from: 'lease', label: 'Leases' } },
      home: 'leases',
    }),
  );
  writeFileSync(
    join(dir, 'policy.ts'),
    `import { defineAppRowPolicy } from '@mistriwork/mistri/policy';
export default defineAppRowPolicy({
  appId: 'homes',
  async resolveRows(principal, { db }) {
    if (principal.roles.includes('office')) return { resident: true, lease: true, audit: true };
    const [found] = await (db as any).resident.where({ email: principal.email ?? '' }).limit(1);
    const mine = (column: string) => (found ? { groups: [[{ column, op: '=' as const, value: found.id }]] } : false);
    return { resident: mine('id'), lease: mine('resident_id'), audit: false };
  },
});
`,
  );
  return { dir, db };
}

test('verify runs a reader --as names, and says when it needed one', async (t) => {
  const { dir, db } = household(t);
  const alone = await verify('--app', dir, '--db', db);
  assert.match(alone.report.notes.join('\n'), /--as resident:/);
  const { report, code } = await verify('--app', dir, '--db', db, '--as', 'resident:bo@example.com', '--write-lock');
  assert.equal(code, 0, JSON.stringify(report.findings.filter((each) => each.status === 'fail')));
  assert.deepEqual(
    report.reach.filter((each) => each.principal === 'resident bo@example.com').map((each) => [each.resource, each.reach, each.rows?.read]),
    [
      ['lease', 'rows where resident_id = 2', 2],
      ['resident', 'rows where id = 2', 1],
    ],
  );
  assert.match(
    readFileSync(join(dir, 'policy.lock'), 'utf8'),
    /^role resident as bo@example\.com reads lease: rows where resident_id = 2$/m,
  );
  // Not naming them again is said, and is not a change of the policy.
  const without = await verify('--app', dir, '--db', db);
  assert.equal(without.code, 0);
  assert.match(without.report.notes.join('\n'), /also holds bo@example\.com/);
});

test('verify asks for what each role is not granted, and for what the App hides', async (t) => {
  const { dir, db } = household(t);
  const { report } = await verify('--app', dir, '--db', db);
  const asked = (category: string, role: string) =>
    report.findings
      .filter((each) => each.probe.category === category && each.probe.role === role)
      .map((each) => [each.probe.resource, each.probe.field, each.status]);
  assert.deepEqual(asked('ungranted_table', 'resident'), [['audit', undefined, 'pass']]);
  assert.deepEqual(asked('ungranted_table', 'office'), []);
  for (const category of ['hidden_field_projection', 'hidden_field_filter', 'hidden_field_sort'])
    for (const role of ['resident', 'office']) assert.deepEqual(asked(category, role), [['resident', 'notes', 'pass']]);
});

test('verify composes a tenant policy as the runtime does, for members of two tenants and of none', async (t) => {
  const dir = workspace(t);
  const app = join(dir, 'app'),
    db = join(dir, 'clinic.db');
  cpSync(resolve('test/fixtures/apps/clinic'), app, { recursive: true });
  seedClinic(db);
  const before = digest(db);
  const { code, report } = await verify('--app', app, '--db', db);
  assert.equal(code, 0, JSON.stringify(report.findings.filter((each) => each.status === 'fail')));
  assert.equal(digest(db), before);
  const patients = Object.fromEntries(
    report.reach.filter((each) => each.resource === 'patient').map((each) => [each.principal, [each.reach, each.rows?.read]]),
  );
  const theirs = 'rows where clinic_id = <their tenant>';
  assert.deepEqual(patients['a new owner of north'], [theirs, 2]);
  assert.deepEqual(patients['a new owner of south'], [theirs, 1]);
  assert.deepEqual(patients['a new owner of a new tenant'], [theirs, 0]);
  assert.deepEqual(patients['a new operator'], ['every row', 3]);
  assert.ok(report.findings.some((each) => each.probe.category === 'cross_tenant_read' && each.probe.resource === 'patient'));
  assert.deepEqual(
    report.reach.filter((each) => each.principal === 'a visitor to north').map((each) => [each.resource, each.rows?.read]),
    [['service', 1]],
  );

  assert.equal((await verify('--app', app, '--db', db, '--write-lock')).code, 0);
  assert.match(readFileSync(join(app, 'policy.lock'), 'utf8'), /^table patient belongs: to the tenant its clinic_id names$/m);

  // A visitor shown what a clinic has not published.
  const wide = join(app, 'server/wide.ts');
  writeFileSync(
    wide,
    readFileSync(join(app, 'server/tenant-policy.ts'), 'utf8').replace(
      /resolvePublicRows: .*$/m,
      'resolvePublicRows: () => ({ service: true }),',
    ),
  );
  const widened = await verify('--app', app, '--db', db, '--policy', wide);
  assert.equal(widened.code, 1);
  assert.match(
    widened.report.findings.find((each) => each.status === 'fail')!.message,
    /- visitor anyone reads service: rows where published = 1 and clinic_id = <their tenant>\n\s+\+ visitor anyone reads service: rows where clinic_id = <their tenant>/,
  );

  const one = new DatabaseSync(db);
  one.exec('PRAGMA foreign_keys = OFF');
  for (const table of ['appointment', 'payment', 'room_booking', 'service', 'visit_request', 'notice', 'patient'])
    one.exec(`DELETE FROM ${table} WHERE clinic_id != 'north'`);
  one.close();
  const lone = await verify('--app', app, '--db', db);
  assert.match(lone.report.findings.find((each) => each.status === 'warn')!.message, /one tenant/);
});

test('--as and its flags are refused where they say nothing', async () => {
  const errs: string[] = [];
  const run = (...argv: string[]) => runPolicyVerifyCommand(argv, { write: () => {}, err: (line) => errs.push(line) });
  assert.equal(await run('--as', 'customer'), 2);
  assert.equal(await run('--policy'), 2);
  assert.equal(await run('--polcy', 'x'), 2);
  assert.match(errs.join('\n'), /takes a role and an account[\s\S]*--policy requires a value[\s\S]*unknown option "--polcy"/);
});

test('a reach is said the same for every account, and on every day', () => {
  const own = (id: string) => [[id, '<account id>']] as const;
  const mine = (id: string) =>
    ({
      groups: [[{ column: 'owner', op: '=', value: id }], [{ column: 'key', op: '=', value: `user:${id}` }]],
    }) as never;
  assert.equal(sayReach(mine('verify-a1'), own('verify-a1')), sayReach(mine('verify-b2'), own('verify-b2')));
  const since = (value: string | number) => sayReach({ groups: [[{ column: 'at', op: '>=', value }]] }, []);
  assert.equal(since('2026-01-02'), since('2027-03-04T05:06:07.000Z'));
  assert.equal(since(Date.now()), since(Date.now() - 86_400_000));
  assert.equal(sayReach({ groups: [] }, []), 'no row');
  assert.equal(sayReach(undefined, []), 'no row');
});

test('a row is judged apart from the SQL, and left alone where only the database can say', () => {
  const rule = (...group: object[]) => ({ groups: [group] }) as never;
  const row = { owner: 'ada', n: 10, open: 1, note: null };
  assert.equal(givesRow(rule({ column: 'owner', op: '=', value: 'ada' }), row), true);
  assert.equal(givesRow(rule({ column: 'owner', op: '=', value: 'bo' }), row), false);
  assert.equal(givesRow(rule({ column: 'owner', op: 'in', value: ['bo', 'cy'] }), row), false);
  assert.equal(givesRow(rule({ column: 'note', op: '!=', value: 'x' }), row), false, 'null is not unequal in SQL');
  assert.equal(givesRow(rule({ column: 'open', op: '=', value: true }), row), true);
  // A collation may hold these the same; a pattern is the database's.
  assert.equal(givesRow(rule({ column: 'owner', op: '=', value: 'ADA' }), row), undefined);
  assert.equal(givesRow(rule({ column: 'owner', op: 'contains', value: 'd' }), row), undefined);
  assert.equal(givesRow(rule({ column: 'owner', op: 'contains', value: 'd' }, { column: 'n', op: '=', value: 3 }), row), false);
  assert.equal(givesRow(false, row), false);
});

test('the lock says what widened, what went, and who was not named', () => {
  const lock = policyLockText([
    { subject: 'role customer reads ticket', reach: 'no row' },
    { subject: 'role customer reads note', reach: 'no row' },
    { subject: 'role customer as ada reads ticket', reach: 'every row', named: true },
  ]);
  const same = comparePolicyLock(lock, [
    { subject: 'role customer reads ticket', reach: 'no row' },
    { subject: 'role customer reads note', reach: 'no row' },
    { subject: 'role customer as bo reads ticket', reach: 'no row', named: true },
  ]);
  assert.deepEqual(same, { changed: [], unnamed: ['ada'] });
  assert.deepEqual(comparePolicyLock(lock, [{ subject: 'role customer reads ticket', reach: 'every row' }]).changed, [
    { subject: 'role customer reads ticket', was: 'no row', now: 'every row' },
    { subject: 'role customer reads note', was: 'no row' },
  ]);
});
