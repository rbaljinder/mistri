/** A simulation uses the public workflow declaration, a fresh worker on restart
 * and no configured services. The timeline carries no business payloads. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { entryFor } from './support/bins.js';
import type { Frame } from '../packages/mistri/src/server/cli/simulateCommand.js';

const sample = `
import { defineEvent, shape, text } from '@mistriwork/mistri/commands';
import { defineWorkflow } from '@mistriwork/mistri/workflows';
const requested = defineEvent('expense.requested', shape({id:text()}));
export const review = defineWorkflow({
  runAs: 'manager',
  start: {event:requested, key:e=>e.id},
  async run(w, event) {
    await w.run('prepare','prepareExpense',{target:event.id});
    const decision=await w.waitForApproval('check',{title:'Check expense',timeout:'2 days'});
    const choice=decision===null?'expired':decision.approved?'accept':'reject';
    await w.run('finish',choice,{target:event.id});
  }
});
`;
const scenario = {
  start: '2026-02-01T00:00:00Z',
  event: { id: 'hidden-payload' },
  commands: { prepareExpense: {}, accept: {}, reject: {}, expired: {} },
  steps: [] as unknown[],
};
function fixture(t: TestContext, code = sample) {
  const dir = mkdtempSync(resolve('test', '.simulate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'flow.ts'),
    input = join(dir, 'input.json');
  writeFileSync(file, code);
  return (data: unknown, mod = file, name = 'review') => {
    writeFileSync(input, JSON.stringify(data));
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', entryFor([]), 'simulate', mod, '--workflow', name, '--scenario', input, '--json'],
      { encoding: 'utf8', timeout: 60000 },
    );
  };
}

test('approve or deny after a fresh worker reopens the checkpoint without repeating completed commands', (t) => {
  const simulate = fixture(t);
  for (const action of ['approve', 'deny', 'timeout']) {
    const decision = action === 'timeout' ? { advance: 2 * 86400000 } : { [action]: 'check' };
    const result = simulate({ ...scenario, steps: [{ restart: true }, decision, { restart: true }] });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout, /hidden-payload/);
    const frames: Frame[] = JSON.parse(result.stdout).frames;
    assert.deepEqual(
      frames.map((f) => f.state),
      ['waiting', 'waiting', 'completed', 'completed'],
    );
    assert.deepEqual(
      frames.flatMap((f) => f.executed),
      ['prepareExpense', action === 'approve' ? 'accept' : action === 'deny' ? 'reject' : 'expired'],
    );
    assert.equal(frames[1].steps[0].status, 'completed');
    assert.equal(frames[1].wakeAt, frames[0].wakeAt);
  }
});

test('Lintel waits for its deadline and calls only the fixture at the deadline', (t) => {
  const result = fixture(t)(
    {
      start: '2026-06-01T13:00:00Z',
      event: { period: '2026-06', dueOn: '2026-06-01', posted: 1 },
      commands: { assessLateFees: {} },
      steps: [{ advance: 518399999 }, { restart: true }, { advance: 1 }],
    },
    'examples/apps/lintel/late-fees.ts',
    'lateFees',
  );
  assert.equal(result.status, 0, result.stderr);
  const frames: Frame[] = JSON.parse(result.stdout).frames;
  assert.deepEqual(
    frames.map((f) => f.executed),
    [[], [], [], ['assessLateFees']],
  );
  assert.equal(frames[3].time, frames[0].wakeAt);
});

test('reject bad scenarios, unbound commands, unmatched approval steps and direct delivery', (t) => {
  const simulate = fixture(t);
  for (const data of [
    { ...scenario, steps: [{ deny: 'missing' }] },
    { ...scenario, steps: [{ advance: -1 }] },
    { ...scenario, steps: [{ retry: {} }] },
    { ...scenario, steps: [{ retry: { commands: [] } }] },
    { ...scenario, steps: [{ approve: 'check' }, { cancel: true }] },
    { ...scenario, commands: {} },
    { ...scenario, steps: [{ approve: 'check', restart: true }] },
  ]) {
    const result = simulate(data);
    assert.equal(result.status, 1, result.stderr + result.stdout);
  }
  const blocked = fixture(t, "try {await fetch('http://127.0.0.1:1/');} catch {}\n" + sample)(scenario);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Network delivery is disabled/);
});

test('retry repairs a missing fixture after approval without repeating a completed command or asking for a second decision', (t) => {
  const result = fixture(t)({
    ...scenario,
    commands: { prepareExpense: {} },
    steps: [{ approve: 'check' }, { restart: true }, { retry: { commands: { accept: { result: 'private-value' } } } }, { restart: true }],
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const frames: Frame[] = JSON.parse(result.stdout).frames;
  assert.deepEqual(
    frames.map((f) => f.state),
    ['waiting', 'failed', 'failed', 'completed', 'completed'],
  );
  assert.deepEqual(
    frames.map((f) => f.executed),
    [['prepareExpense'], [], [], ['accept'], []],
  );
  assert.doesNotMatch(result.stdout, /private-value|hidden-payload/);
});

test('fixture updates survive a later restart during a wait and cancellation prevents the timeout action', (t) => {
  const run = fixture(t);
  const resumed = run({
    ...scenario,
    commands: {},
    steps: [{ retry: { commands: { prepareExpense: {}, accept: {} } } }, { restart: true }, { approve: 'check' }],
  });
  assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
  const frames: Frame[] = JSON.parse(resumed.stdout).frames;
  assert.deepEqual(
    frames.map((f) => f.state),
    ['failed', 'waiting', 'waiting', 'completed'],
  );
  assert.deepEqual(
    frames.flatMap((f) => f.executed),
    ['prepareExpense', 'accept'],
  );
  const cancelled = run({ ...scenario, steps: [{ cancel: true }, { restart: true }, { advance: 3 * 86400000 }] });
  assert.equal(cancelled.status, 1, cancelled.stdout);
  const stopped: Frame[] = JSON.parse(cancelled.stdout).frames;
  assert.deepEqual(
    stopped.map((f) => f.state),
    ['waiting', 'cancelled', 'cancelled', 'cancelled'],
  );
  assert.deepEqual(
    stopped.flatMap((f) => f.executed),
    ['prepareExpense'],
  );
});
