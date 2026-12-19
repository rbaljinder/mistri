/**
 * Axe-core accessibility audits for sample Apps (shard A: thread, tick,
 * forecourt, payday), split from `e2e/accessibility.spec.ts` so CI shards
 * finish in parallel.
 */
import { BUILD_MS } from './support/budgets';
import { registerSampleAccessibilityTests } from './support/accessibility';
import { test } from './support/ownServers';
import { FORECOURT_STAFF, PAYDAY_ADMIN } from './support/sampleServer';

test.describe.configure({ timeout: BUILD_MS });

registerSampleAccessibilityTests([
  { name: 'thread', pages: ['/', '/issues', '/board'], queues: ['/triage'] },
  { name: 'tick', pages: ['/'] },
  { name: 'forecourt', account: FORECOURT_STAFF, public: ['/'], pages: ['/vehicles', '/vehicles/~1'] },
  { name: 'payday', account: PAYDAY_ADMIN, pages: ['/', '/people', '/people/~1'], queues: ['/timesheet-tasks'] },
]);
