/** Offline planning and explicit inspection of trusted Apps. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planCapabilities, renderPlan } from '../packages/mistri/src/server/capabilities.js';
import { runAcpCommand } from '../packages/mistri/src/server/cli/acpCommand.js';
import { docPage } from '../packages/mistri/src/server/docs.js';
import { entryFor } from './support/bins.js';

const root = fileURLToPath(new URL('..', import.meta.url));
function cli(args: string[], cwd = root) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), entryFor([]), 'plan', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
  });
}

const ids = (request: string) => planCapabilities(request).matches.map((m) => m.id);

test('the versioned catalog has unique ids, reachable guides and discoverable terms', () => {
  const catalog = planCapabilities();
  assert.equal(catalog.schemaVersion, 1);
  assert.equal(catalog.mistriVersion, JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version);
  assert.equal(catalog.mode, 'catalog');
  assert.equal(catalog.matches.length, new Set(catalog.matches.map((m) => m.id)).size);
  for (const item of catalog.matches) {
    assert.ok(docPage(item.topic), item.topic);
    assert.ok(item.reuse && item.decide);
    assert.ok('terms' in item && item.terms.includes(item.id));
    for (const term of item.terms) assert.ok(ids(term).includes(item.id), term);
  }
});

test('inbox intent stays separate from email and points to the reviewed generator', () => {
  assert.deepEqual(ids('inbox notifications'), ['inbox']);
  assert.deepEqual(ids('customer email'), ['email']);
  assert.deepEqual(ids('inbox notifications and customer email'), ['inbox', 'email']);
  const plan = planCapabilities('approval and inbox notifications');
  assert.ok(plan.nextSteps?.some((step) => step.argv.join(' ') === 'mistri add --help'));
  assert.match(renderPlan(plan), /pending-to-approved/);
  assert.doesNotMatch(renderPlan(plan), /mail preview/);
});
test('the planner identifies an existing inbox rule without assuming email delivery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-inbox-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'app.json'),
    JSON.stringify({
      name: 'Claims',
      resources: { claim: { access: 'write', notify: [{ on: 'insert', to: 'requester', title: 'Request' }] } },
      auth: { providers: ['email'], roles: { reader: { read: true } } },
      views: { claims: { kind: 'list', from: 'claim' } },
      home: 'claims',
    }),
  );
  const { loadApp } = await import('../packages/mistri/src/server/app/apps.js');
  const result = planCapabilities('inbox notifications', await loadApp(dir));
  assert.equal(result.matches[0]?.declared, 'resource inbox notification');
});
test('an agent finds the existing batch eligibility check', () => {
  assert.match(renderPlan(planCapabilities('Preview customer notices and opt-outs')), /mistri mail preview/);
});

test('auth discovery matches phrases and avoids accidental substring hits', () => {
  assert.deepEqual(ids('staff log-in and forgot my password'), ['auth', 'email']);
  assert.deepEqual(ids('LOGIN, login, sign in and Authentication'), ['auth']);
  assert.deepEqual(ids('authority lock and capital gains'), []);
  assert.ok(ids('Multi-factor authentication').includes('mfa'));
  assert.ok(ids('Use an existing SAML provider').includes('sso'));
  assert.ok(ids('WebAuthn').includes('passkeys'));
  assert.ok(ids('magic links').includes('passwordless'));
  assert.deepEqual(ids('RBAC and only my tickets'), ['roles', 'row-access', 'views']);
  const plan = planCapabilities('login, calculate regional tariffs and nightly jobs');
  assert.deepEqual(plan.unmatched, ['calculate regional tariffs']);
  assert.match(renderPlan(plan), /docs --search/);
  assert.match(renderPlan(planCapabilities('cadastral surveys')), /No matching built-ins/);
});

test('an agent can plan a multi-tenant portal without claiming it is already implemented', () => {
  const plan = planCapabilities('Build a multi-tenant customer support portal');
  for (const id of ['auth', 'tenancy', 'roles', 'commands', 'workflows', 'email', 'views', 'command-forms']) {
    const match = plan.matches.find((m) => m.id === id);
    assert.ok(match, id);
    assert.equal('declared' in match, false);
    assert.ok('matched' in match && match.matched.length);
  }
  assert.equal(plan.inspected, false);
  assert.deepEqual(plan.unmatched, []);
});

test('plan --json needs no config, does not execute local App code and matches the catalog', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'mistri-plan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'app.mjs'), "throw Error('must not execute');");
  writeFileSync(join(cwd, 'mistri.json'), 'invalid');
  const before = readdirSync(cwd);
  for (const request of ['', 'login and password resets']) {
    const result = cli(['--json', ...request.split(' ').filter(Boolean)], cwd);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), planCapabilities(request));
  }
  assert.deepEqual(readdirSync(cwd), before);
  for (const args of [['--oops'], ['--app'], ['--app', ''], [' ']]) assert.equal(cli(args, cwd).status, 2, args.join(' '));
  const missing = cli(['auth', '--app', 'missing', '--json'], cwd);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).error.code, 'app-path-missing');
  const broken = cli(['auth', '--app', '.', '--json'], cwd);
  assert.equal(broken.status, 1);
  assert.equal(JSON.parse(broken.stdout).error.code, 'app-load-failed');
  assert.doesNotMatch(broken.stdout + broken.stderr, /must not execute/);
});

test('only an explicit --app reports existing declarations and never dumps configuration', () => {
  const result = cli(['login, roles, own records, tenant and commands', '--app', 'examples/apps/lintel', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout) as ReturnType<typeof planCapabilities>;
  assert.equal(plan.inspected, true);
  assert.ok(plan.nextSteps?.length);
  assert.ok(!plan.nextSteps.some((step) => step.argv.includes('add')));
  assert.deepEqual(
    plan.matches.map((m) => [m.id, m.declared]),
    [
      ['auth', 'auth'],
      ['roles', 'auth.roles'],
      ['row-access', 'auth.rows = policy'],
      ['tenancy', null],
      ['commands', 'commands registry'],
    ],
  );
  assert.doesNotMatch(result.stdout, /technician|manager|resident|MISTRI_AUTH_ADMIN_EMAIL/);
  assert.match(renderPlan(plan), /Found in App: auth.roles/);
});

test('sample requests point to existing primitives before adding libraries, tables or routes', () => {
  const requests = [
    ['Book the last slot', ['commands', 'command-forms', 'views']],
    ['Paid bookings and refunds', ['commands', 'integrations']],
    ['Support portal', ['row-access', 'roles', 'auth']],
    ['Collaborative publishing workspace', ['collaboration', 'commands']],
  ] as const;
  for (const [request, expected] of requests) for (const id of expected) assert.ok(ids(request).includes(id), request + ' needs ' + id);
  assert.match(renderPlan(planCapabilities('last slot')), /claim\(\)/);
});

test('the ACP slash command renders the same plan as the CLI', async () => {
  let checked = 0;
  await runAcpCommand([], {
    env: {},
    createSession({ commands }) {
      const plan = commands?.find((command) => command.name === 'plan');
      assert.ok(plan);
      return {
        close() {},
        closed: (async () => {
          for (const request of ['staff login and password resets', 'support portal', 'cadastral surveys']) {
            const result = cli([request, '--json']);
            assert.equal(result.status, 0, result.stderr);
            const acp = await plan.run(request, { cwd: root, sessionId: 'test', signal: new AbortController().signal });
            assert.equal(acp.text, renderPlan(JSON.parse(result.stdout)));
            checked++;
          }
        })(),
      };
    },
  });
  assert.equal(checked, 3);
});

test('next steps preview changes and use fixed arguments even for untrusted requests', () => {
  const plan = planCapabilities('login and approval and login $(unsafe)');
  assert.deepEqual(
    plan.nextSteps?.map((step) => step.argv),
    [
      ['mistri', 'add', 'auth', '--dry-run', '--app', '.'],
      ['mistri', 'simulate', '--help'],
      ['mistri', 'check', '--app', '.', '--brief'],
    ],
  );
  assert.match(renderPlan(plan), /mistri add auth --dry-run/);
  assert.equal(planCapabilities('unmapped task').nextSteps, undefined);
  assert.equal(planCapabilities().nextSteps, undefined);
});
