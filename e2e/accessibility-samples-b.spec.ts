/**
 * Axe-core accessibility audits for sample Apps (shard B: depot, commons),
 * split from `e2e/accessibility.spec.ts` so CI shards finish in parallel.
 */
import { BUILD_MS } from './support/budgets';
import { registerSampleAccessibilityTests } from './support/accessibility';
import { test } from './support/ownServers';
import { COMMONS_ADMIN, DEPOT_ADMIN } from './support/sampleServer';

test.describe.configure({ timeout: BUILD_MS });

registerSampleAccessibilityTests([
  { name: 'depot', account: DEPOT_ADMIN, pages: ['/', '/products', '/products/~42'], queues: ['/pick-lists'] },
  // Thread 42 is "Weather station, version three": the seed numbers threads oldest first.
  { name: 'commons', account: COMMONS_ADMIN, public: ['/', '/latest', '/latest/~42'], pages: ['/', '/members/~5'], queues: ['/queue'] },
]);
