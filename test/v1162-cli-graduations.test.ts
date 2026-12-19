/**
 * v1.16.2 graduations & entry-point parity contract tests:
 * - Confirms non-cloud CLI surfaces (`plan`, `add`, `simulate`, `mail`) graduated out of PREVIEW_CLI
 *   while `command deploy` remains the sole Preview CLI entry pending live cloud credentials.
 * - Pins the stable JSON shapes of `mistri plan` and `mistri add` and verifies `@mistriwork/ui/workspace.js`
 *   exports + `status.md` entry-point coverage.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PREVIEW_CLI } from '../packages/mistri/src/shared/preview.js';
import { planCapabilities } from '../packages/mistri/src/server/capabilities.js';
import { previewAdd } from '../packages/mistri/src/server/cli/addPlan.js';

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-v1162-grad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('PREVIEW_CLI retains only command deploy and public-surface marks graduated CLI items public', () => {
  assert.deepEqual([...PREVIEW_CLI], ['command deploy']);
  const surface = JSON.parse(readFileSync('test/fixtures/public-surface.json', 'utf8')) as {
    sections: { cli: { public: string[]; preview?: string[] } };
  };
  for (const graduated of [
    'command plan',
    'command add',
    'flag --apply',
    'command simulate',
    'flag --workflow',
    'flag --scenario',
    'command mail',
  ]) {
    assert.ok(surface.sections.cli.public.includes(graduated), `expected ${graduated} in cli.public`);
    assert.ok(!(surface.sections.cli.preview ?? []).includes(graduated), `expected ${graduated} out of cli.preview`);
  }
  assert.ok((surface.sections.cli.preview ?? []).includes('command deploy'));
});

test('mistri plan and mistri add keep their stable JSON contract fields', (t) => {
  const plan = planCapabilities('staff login and password resets');
  assert.equal(plan.schemaVersion, 1);
  assert.equal(typeof plan.mistriVersion, 'string');
  assert.ok(Array.isArray(plan.matches) && plan.matches.length > 0);
  assert.equal(typeof plan.matches[0]?.topic, 'string');
  assert.ok(Array.isArray(plan.unmatched));

  const dir = scratch(t);
  writeFileSync(
    join(dir, 'app.ts'),
    `export default { id: 'desk', name: 'Desk', resources: { ticket: { access: 'write' } }, views: { tickets: { kind: 'list', from: 'ticket' } }, home: 'tickets' };\n`,
  );
  const add = previewAdd(dir, { feature: 'auth' });
  assert.equal(add.schemaVersion, 2);
  assert.equal(add.feature, 'auth');
  assert.equal(add.dryRun, true);
  assert.equal(add.status, 'proposed');
  assert.ok('review' in add && /^[a-f0-9]{64}$/.test(add.review));
  assert.ok(Array.isArray(add.edits) && add.edits.length > 0);
  assert.ok(Array.isArray(add.creates) && add.creates.length > 0);
});

test('status.md documents v1.16.x entry points and @mistriwork/ui/workspace.js exports the collaborative workspace surface', async () => {
  const status = readFileSync('site/src/content/docs/docs/status.md', 'utf8');
  for (const entry of [
    '@mistriwork/acp/client',
    '@mistriwork/agent-ui/style.css',
    '@mistriwork/ui/workspace.js',
    '@mistriwork/ui/workspace.css',
  ]) {
    assert.ok(status.includes(entry), `status.md should document ${entry}`);
  }
  const workspace = await import('@mistriwork/ui/workspace.js');
  for (const name of [
    'RangeGrid',
    'useDataViews',
    'ViewSwitcher',
    'usePresence',
    'activePeers',
    'Presence',
    'Discussion',
    'DraftWizard',
    'PlanReview',
    'WorkspaceSplit',
    'useWorkspacePreferences',
  ]) {
    assert.ok(name in workspace, `@mistriwork/ui/workspace.js should export ${name}`);
  }
});
