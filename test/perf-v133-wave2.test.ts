/**
 * Wave 2 performance & multi-tenant structural scale regressions:
 * - PoolAdmission active-connection fairness under noisy-tenant monopoly + 100% single-tenant burst
 * - authStoreReads TTL-pruned tagSeq avoiding cluster-wide bumpGlobal stampedes
 * - tenantWarmup SQL LIMIT pushdown to readActiveTenants
 * - Zero-object array-mode tuple pipeline parity (serializeApiReadResult & materializeApiReadResult)
 * - Cloudflare MistriContainer versionMatched fast path & reset on stop
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { admitAs, admitTenant, PoolAdmission, withAdmission } from '../packages/engine/src/adapters/poolAdmission.js';
import { executeReadStatement, isTrustedSnapshotTuples } from '../packages/engine/src/adapters/postgresReadSnapshot.js';
import { markArrayRowMode } from '../packages/engine/src/adapters/postgresPrepared.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { createApiReadView } from '../packages/mistri/src/server/api/apiReadView.js';
import { materializeApiReadResult, serializeApiReadResult } from '../packages/mistri/src/server/api/apiReadResult.js';
import { createAuthStoreReads } from '../packages/mistri/src/server/auth/authStoreReads.js';
import { startTenantWarmup } from '../packages/mistri/src/server/tenant/tenantWarmup.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const asTenant = <T>(account: string, tenant: string, work: () => T): T =>
  withAdmission('203.0.113.1', () => {
    admitAs(account);
    admitTenant(tenant);
    return work();
  });

test('PoolAdmission prevents noisy-tenant active-slot monopoly while allowing 100% single-tenant burst', async () => {
  const admission = new PoolAdmission('read', 4, 16);
  const releases: Array<() => void> = [];

  // Single tenant can burst to 100% (4/4) across accounts when nobody else is waiting.
  for (let i = 0; i < 4; i++) {
    releases.push(await asTenant(`noisy-acct-${i}`, 'noisy', () => admission.enter(5_000)));
  }
  assert.equal(releases.length, 4);

  // Now queue one more noisy-tenant waiter first, followed by a quiet-tenant waiter.
  const order: string[] = [];
  let releaseQuiet!: () => void;
  const noisyWaiter = asTenant('noisy-acct-5', 'noisy', () =>
    admission.enter(5_000).then((release) => {
      order.push('noisy');
      release();
    }),
  );
  const quietWaiter = asTenant('quiet-acct-1', 'quiet', () =>
    admission.enter(5_000).then((release) => {
      order.push('quiet');
      releaseQuiet = release;
    }),
  );
  await tick();

  // Release 1 active slot from noisy (leaving noisy at 3/4 = 75% active cap).
  // quiet MUST be served before noisy's queued waiter while holding the slot.
  releases.shift()!();
  await quietWaiter;
  assert.deepEqual(order, ['quiet']);

  // Releasing quiet + remaining noisy slots lets noisy's queued waiter complete.
  releaseQuiet();
  for (const r of releases.splice(0)) r();
  await noisyWaiter;
  assert.deepEqual(order, ['quiet', 'noisy']);
});

test('authStoreReads prunes expired tagSeq entries without triggering a cluster-wide global invalidation', async () => {
  let now = 1_000_000;
  const store = `postgres://wave2-tags-${randomUUID()}`;
  const reads = createAuthStoreReads(store, 5_000, () => now);
  const client = {};

  // Populate 40_001 distinct expired user-tag invalidations at t=1_000_000.
  for (let i = 0; i < 40_001; i++) {
    reads.statement(client, 'UPDATE "auth_user" SET "name" = $1 WHERE "id" = $2', ['x', `stale-user-${i}`])();
  }

  // Advance clock past MAX_TTL_S (60s) so all 40_001 stale tags are expired.
  now += 65_000;

  let loads = 0;
  const freshLoad = async () => ({ v: ++loads });
  const activeTags = { sessionId: 'sess-active', userId: 'active-user', token: 'tok-active' };
  assert.deepEqual(await reads.read('fresh-session', freshLoad, { tags: activeTags }), { v: 1 });

  // Invalidating one more unrelated user triggers pruning of expired tags rather than bumpGlobal().
  reads.statement(client, 'UPDATE "auth_user" SET "name" = $1 WHERE "id" = $2', ['y', 'unrelated-user'])();

  // Fresh session remains cached (loads stays 1)!
  assert.deepEqual(await reads.read('fresh-session', freshLoad, { tags: activeTags }), { v: 1 });
  assert.equal(loads, 1);

  // Invalidating active-user itself still invalidates fresh-session immediately.
  reads.statement(client, 'UPDATE "auth_user" SET "name" = $1 WHERE "id" = $2', ['z', 'active-user'])();
  assert.deepEqual(await reads.read('fresh-session', freshLoad, { tags: activeTags }), { v: 2 });
  assert.equal(loads, 2);
});

test('startTenantWarmup pushes maxTenants as SQL LIMIT to readActiveTenants', async () => {
  let seenLimit: number | undefined;
  const warmed: string[] = [];
  const warmup = startTenantWarmup(
    {
      readActiveTenants: async (query) => {
        seenLimit = query?.limit;
        return [{ id: 't1' }, { id: 't2' }];
      },
      readServiceAnchors: async (id) => {
        if (id) warmed.push(id);
      },
    },
    { maxTenants: 7, log: () => {} },
  );
  await warmup.settled;
  assert.equal(seenLimit, 7);
  assert.deepEqual(warmed, ['t1', 't2']);
});

test('zero-object array-mode tuple rows match object-mode rows identically in serializeApiReadResult and materializeApiReadResult', async () => {
  const schema: DatabaseSchema = {
    label: 'Local',
    dialect: 'postgres',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'integer', primaryKey: true, nullable: false },
          { name: 'title', type: 'text', primaryKey: false, nullable: false },
          { name: 'score', type: 'integer', primaryKey: false, nullable: true },
        ],
      },
    ],
  };
  const app = parseAppConfig(
    {
      id: 'items',
      name: 'Items',
      resources: { item: { physical: 'public.item' } },
      views: { item: { from: 'item', kind: 'list', label: 'Items', show: ['id', 'title', 'score'] } },
      auth: {
        store: 'postgres://unused:unused@127.0.0.1:5432/unused',
        providers: ['email'],
        roles: { member: { read: ['item'] } },
      },
      api: {
        version: 1,
        roles: ['member'],
        integers: 'number',
        requestsPerMinute: 1000,
        resources: { item: { fields: ['id', 'title', 'score'], sorts: ['id'], filters: ['id'] } },
      },
    },
    'test',
  );
  const checked = createApiReadView(
    app,
    schema,
    { operationId: 'list:item', query: '' },
    { integers: 'number' },
    new Date('2026-09-13T00:00:00Z'),
  );
  const wrap = (columns: string[], rows: Record<string, unknown>[]) => ({
    columns,
    rows,
    sql: '',
    ms: 0,
    joins: [],
    resolved: [],
  });
  const runTuples = async (fields: string[], rawRows: unknown[][]) => {
    const client = {
      async query(cfg: unknown) {
        assert.equal((cfg as { rowMode?: string }).rowMode, 'array');
        return { fields: fields.map((name) => ({ name })), rows: rawRows };
      },
    };
    markArrayRowMode(client);
    return executeReadStatement(client as never, { text: 'SELECT 1', params: [] }, { tupleRows: true });
  };

  // 1) Aligned field order
  const alignedSealed = await runTuples(
    ['id', 'title', 'score'],
    [
      [1, 'Alpha', 10],
      [2, 'Beta', null],
    ],
  );
  assert.equal(isTrustedSnapshotTuples(alignedSealed.rows, alignedSealed.columns), true);
  const objectResult = wrap(
    ['id', 'title', 'score'],
    [
      { id: 1, title: 'Alpha', score: 10 },
      { id: 2, title: 'Beta', score: null },
    ],
  );
  const alignedResult = wrap(alignedSealed.columns, alignedSealed.rows);
  assert.deepEqual(serializeApiReadResult(checked, alignedResult, undefined), serializeApiReadResult(checked, objectResult, undefined));
  assert.deepEqual(materializeApiReadResult(checked, alignedResult), materializeApiReadResult(checked, objectResult));

  // 2) Mismatched/reordered columns MUST be refused (column-order integrity check)
  const mismatchedSealed = await runTuples(
    ['score', 'id', 'title'],
    [
      [10, 1, 'Alpha'],
      [null, 2, 'Beta'],
    ],
  );
  assert.equal(isTrustedSnapshotTuples(mismatchedSealed.rows, mismatchedSealed.columns), true);
  assert.equal(isTrustedSnapshotTuples(mismatchedSealed.rows, ['id', 'title', 'score']), false);
  const mismatchedResult = wrap(mismatchedSealed.columns, mismatchedSealed.rows);
  assert.throws(() => serializeApiReadResult(checked, mismatchedResult, undefined), /unavailable/i);
  assert.throws(() => materializeApiReadResult(checked, mismatchedResult), /unavailable/i);

  // 3) Sparse fieldsets (responseFields is a subset of fetchFields due to cursor key tiebreaker)
  const subsetChecked = createApiReadView(
    app,
    schema,
    { operationId: 'list:item', query: 'fields=title' },
    { integers: 'number' },
    new Date('2026-09-13T00:00:00Z'),
  );
  const fetchFields = [
    ...(subsetChecked.plan.stage === 'item-read-request-plan' ? subsetChecked.plan.responseFields : subsetChecked.plan.fetchFields),
  ];
  const sampleRowByCol = (row: Record<string, unknown>) => fetchFields.map((col) => row[col]);
  const subsetObjects: Record<string, unknown>[] = [
    { id: 1, title: 'Alpha', score: 10 },
    { id: 2, title: 'Beta', score: null },
  ];
  const subsetSealed = await runTuples(fetchFields, subsetObjects.map(sampleRowByCol));
  assert.equal(isTrustedSnapshotTuples(subsetSealed.rows, fetchFields), true);
  const subsetTupleResult = wrap(subsetSealed.columns, subsetSealed.rows);
  const subsetObjectResult = wrap(
    fetchFields,
    subsetObjects.map((row) => Object.fromEntries(fetchFields.map((col) => [col, row[col]]))),
  );
  assert.deepEqual(
    serializeApiReadResult(subsetChecked, subsetTupleResult, undefined),
    serializeApiReadResult(subsetChecked, subsetObjectResult, undefined),
  );
  assert.deepEqual(materializeApiReadResult(subsetChecked, subsetTupleResult), materializeApiReadResult(subsetChecked, subsetObjectResult));
});

test('Cloudflare MistriContainer caches versionMatched across requests and resets on stop', async () => {
  const stub = pathToFileURL(new URL('./support/containersStub.ts', import.meta.url).pathname).href;
  registerHooks({
    resolve: (specifier, context, next) =>
      specifier === '@cloudflare/containers' ? { url: stub, shortCircuit: true } : next(specifier, context),
  });
  const { MistriContainer } = await import('../packages/cloudflare/src/index.js');

  class EdgeApp extends MistriContainer {
    static override options = { image: 'app', instanceType: 'standard-1' as const };
  }

  let startCalls = 0;
  let running = true;
  const fakeContainer = {
    get running() {
      return running;
    },
    start() {
      startCalls++;
      running = true;
    },
    async destroy() {
      running = false;
    },
    async signal() {},
    getTcpPort() {
      return {
        async fetch() {
          return new Response(JSON.stringify({ deploy: 'dep-v2' }), { status: 200 });
        },
      };
    },
  };

  const instance = new EdgeApp({ container: fakeContainer } as never, { MISTRI_DEPLOY_ID: 'dep-v2' }) as unknown as {
    onStart(): Promise<void>;
    onStop(params: { exitCode: number; reason: string }): void;
    upgrade(): Promise<void>;
    versionMatched: boolean;
  };
  await instance.onStart();
  assert.equal(instance.versionMatched, true);
  const afterStart = startCalls;
  await instance.upgrade();
  await instance.upgrade();
  assert.equal(startCalls, afterStart);

  // Stop resets versionMatched so next upgrade re-checks cleanly.
  instance.onStop({ exitCode: 0, reason: 'test' });
  assert.equal(instance.versionMatched, false);
});
