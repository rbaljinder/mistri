import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reuseReport } from '../scripts/reuse-report.mjs';

test('a reviewed run counts once even when it repeats several built-ins', () => {
  const run = { app: 'support', id: 'a', duplicates: ['route', 'route', 'table'] };
  assert.deepEqual(reuseReport([run, { ...run, id: 'b', duplicates: [] }]), [
    { app: 'support', runs: 2, affected: 1, library: 0, table: 1, route: 1, rate: 0.5 },
  ]);
  assert.throws(() => reuseReport([run, run]), /unique/);
  assert.throws(() => reuseReport([{ ...run, duplicates: ['unknown'] }]), /categories/);
});
