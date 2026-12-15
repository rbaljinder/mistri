import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

test('productivity trials keep failures in the cost and distinguish unrun attempts from timeouts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-study-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, ['benchmarks/productivity/study.mjs', ...args], { encoding: 'utf8', stdio: 'pipe' }));
  const rows = run();
  assert.equal(rows.length, 42);
  const file = join(dir, 'results.json');
  const summary = () => {
    writeFileSync(file, JSON.stringify(rows));
    return run(file);
  };
  assert.equal(summary().skill.scheduled, 15);
  assert.equal(summary().familiar.scheduled, 6);
  assert.equal(summary().mistri.medianAcceptedMinutes, null);
  for (const [index, outcome] of ['pass', 'timeout', 'access-failure'].entries()) {
    Object.assign(rows[index * 2], { outcome, minutes: 10 + index, reviewMinutes: 2, interventions: 0, repairs: 0, costUSD: 1 });
  }
  assert.deepEqual(summary().docs, {
    scheduled: 15,
    completed: 3,
    accepted: 1,
    firstPass: 1,
    unsafe: 1,
    reviewMinutes: 6,
    medianAcceptedMinutes: 10,
    costPerAcceptedUSD: 3,
  });
  rows.pop();
  assert.throws(summary, /every scheduled attempt/);
});
