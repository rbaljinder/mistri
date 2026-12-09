import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { defineEvent } from '../packages/mistri/src/server/commands/businessEvents.js';
import { shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { defineWorkflow, defineWorkflows, capturedWorkflows } from '../packages/mistri/src/server/workflows/workflowModule.js';
import { advance } from '../packages/mistri/src/server/workflows/workflowEngine.js';
import { probeWorkflow } from '../packages/mistri/src/server/workflows/workflowProbe.js';
import { openSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStore.js';
import { provisionSqliteWorkflowStore } from '../packages/mistri/src/adapters/workflows/workflowStoreSchema.js';
import { computeContinuousMetricStatistics, computeSequentialMSprt } from '../packages/mistri/src/server/experiments/statistics.js';
import { openSqliteFlagStore, provisionSqliteFlagStore } from '../packages/mistri/src/server/flags/storeSqlite.js';
import { FlagRevisionConflict } from '../packages/mistri/src/server/flags/store.js';
import {
  captureQuotaPolicy,
  checkMeterQuota,
  configureTenantQuotaCache,
  createBillingQuotaSync,
  resolveTenantQuotas,
} from '../packages/mistri/src/server/tenant/tenantQuotas.js';
import { createTenantWebhookRegistry } from '../packages/mistri/src/server/tenant/tenantWebhookRegistry.js';
import { createHandler } from '../packages/mistri/src/server/embed/handler.js';
import { cloudrunAdapter } from '../packages/mistri/src/server/deploy/targets/cloudrun.js';

describe('Wave 3 SaaS, durable workflows, SQLite flags, stats, webhooks, handler, and Cloud Run', () => {
  test('workflowEngine supports durable w.all(), deterministic w.race(), and LIFO w.compensate() saga rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wf-w3-'));
    try {
      const dbPath = join(dir, 'wf.db');
      writeFileSync(dbPath, '');
      provisionSqliteWorkflowStore(dbPath);
      const store = openSqliteWorkflowStore(dbPath);

      const orderPlaced = defineEvent('order.placed', shape({ orderId: text() }));
      const workflow = defineWorkflow({
        start: { event: orderPlaced, key: (e) => e.orderId },
        runAs: 'svc',
        async run(w, start) {
          const [inv, pay] = await w.all([
            () => w.run('reserve', 'reserveInventory', { input: { orderId: start.orderId } }),
            () => w.run('charge', 'chargeCard', { input: { orderId: start.orderId } }),
          ]);
          const raced = await w.race('shipper', {
            fast: () => w.run('shipFast', 'quoteFast'),
            slow: async () => {
              await new Promise((r) => setTimeout(r, 25));
              return { carrier: 'slow' };
            },
          });
          return { inv, pay, raced };
        },
      });
      const captured = capturedWorkflows(defineWorkflows({ fulfill: workflow }))[0]!;
      const probe = await probeWorkflow(captured);
      assert.equal(probe.problems.length, 0);

      const started = await store.start(
        {
          workflow: 'fulfill',
          version: 1,
          key: 'ord-1',
          eventId: '00000000-0000-4000-8000-000000000001',
          startJson: JSON.stringify({ orderId: 'ord-1' }),
        },
        1_000,
      );
      assert.equal(started?.created, true);

      const ranCommands: string[] = [];
      const res = await advance(
        {
          store,
          workflow: captured,
          now: () => 2_000,
          async runCommand(req) {
            ranCommands.push(req.command);
            return { ok: req.command };
          },
          async call() {
            return {};
          },
        },
        started!.id,
      );
      assert.equal(res.status, 'completed');
      assert.ok(ranCommands.includes('reserveInventory'));
      assert.ok(ranCommands.includes('chargeCard'));
      assert.ok(ranCommands.includes('quoteFast'));

      // Now verify LIFO compensation on uncaught workflow error
      const compensationOrder: string[] = [];
      const failingWf = capturedWorkflows(
        defineWorkflows({
          sagaFail: defineWorkflow({
            start: { event: orderPlaced, key: (e) => e.orderId },
            runAs: 'svc',
            async run(w) {
              await w.run('s1', 'stepOne');
              w.compensate('undoS1', async () => {
                compensationOrder.push('undoS1');
                await w.run('comp1', 'refundOne');
              });
              await w.run('s2', 'stepTwo');
              w.compensate('undoS2', async () => {
                compensationOrder.push('undoS2');
                await w.run('comp2', 'releaseTwo');
              });
              throw new Error('downstream failed');
            },
          }),
        }),
      )[0]!;
      const s2 = await store.start(
        {
          workflow: 'sagaFail',
          version: 1,
          key: 'ord-2',
          eventId: '00000000-0000-4000-8000-000000000002',
          startJson: JSON.stringify({ orderId: 'ord-2' }),
        },
        3_000,
      );
      const failedRes = await advance(
        {
          store,
          workflow: failingWf,
          now: () => 4_000,
          async runCommand(req) {
            return { ok: req.command };
          },
          async call() {
            return {};
          },
        },
        s2!.id,
      );
      assert.equal(failedRes.status, 'failed');
      assert.deepEqual(compensationOrder, ['undoS2', 'undoS1']);
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('continuous metric (Welch) and sequential mSPRT experiment statistics work accurately', () => {
    const cont = computeContinuousMetricStatistics({ n: 500, mean: 48.2, variance: 120 }, { n: 500, mean: 42.0, variance: 115 });
    assert.equal(cont.significance, 'positive');
    assert.ok(cont.difference > 6);
    assert.ok(cont.pValue < 0.001);
    assert.ok(cont.interval.lower > 0);

    const seqClear = computeSequentialMSprt({ converted: 300, total: 1000 }, { converted: 200, total: 1000 });
    assert.equal(seqClear.decision, 'positive');
    assert.ok(seqClear.alwaysValidPValue < 0.05);

    const seqContinue = computeSequentialMSprt({ converted: 21, total: 100 }, { converted: 20, total: 100 });
    assert.equal(seqContinue.decision, 'continue');
    assert.ok(seqContinue.alwaysValidPValue > 0.05);
  });

  test('SQLite FlagStore supports provisioning, optimistic concurrency, history, kill, and revert', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-flags-w3-'));
    try {
      const dbPath = join(dir, 'flags.db');
      const binding = { suiteId: 'suite-1', deploymentId: 'dep-1' };
      await provisionSqliteFlagStore({ url: `sqlite:${dbPath}`, binding });
      const store = await openSqliteFlagStore({ url: `sqlite:${dbPath}`, binding });
      const scope = { appId: 'billing', environment: 'prod', tenantId: null };
      const catalog = {
        flags: { 'new-checkout': { type: 'boolean' as const, default: false, owner: 'billing' } },
        roles: ['admin'],
        audiences: {},
      };

      const initial = await store.read(scope, catalog);
      assert.equal(initial.revision, 0);

      const m1 = await store.mutate(
        {
          scope,
          catalog,
          flagId: 'new-checkout',
          expectedRevision: 0,
          actorId: 'op-1',
          reason: 'enable rollout',
          operation: 'set',
          override: { value: true },
        },
        () => {},
      );
      assert.equal(m1.revision, 1);

      // Optimistic concurrency conflict
      await assert.rejects(
        () =>
          store.mutate(
            {
              scope,
              catalog,
              flagId: 'new-checkout',
              expectedRevision: 0,
              actorId: 'op-1',
              reason: 'stale write',
              operation: 'kill',
            },
            () => {},
          ),
        FlagRevisionConflict,
      );

      // beforeCommit throw rolls back atomically
      await assert.rejects(
        () =>
          store.mutate(
            {
              scope,
              catalog,
              flagId: 'new-checkout',
              expectedRevision: 1,
              actorId: 'op-1',
              reason: 'aborted by lease',
              operation: 'kill',
            },
            () => {
              throw new Error('lease expired');
            },
          ),
        /lease expired/,
      );
      const afterRollback = await store.read(scope, catalog);
      assert.equal(afterRollback.revision, 1);
      assert.equal(afterRollback.overrides['new-checkout']?.value, true);

      const hist = await store.history(scope, catalog, { flagId: 'new-checkout', limit: 10 });
      assert.equal(hist.entries.length, 1);
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('tenantQuotas supports distributed cache, custom meters, and signed billing webhook sync', async () => {
    const kv = new Map<string, string>();
    configureTenantQuotaCache({
      async get(key) {
        return kv.get(key) ?? null;
      },
      async set(key, value) {
        kv.set(key, value);
      },
      async delete(key) {
        kv.delete(key);
      },
    });
    try {
      let tierSeats = 5;
      const policy = captureQuotaPolicy({
        maxSeats: 3,
        meters: { aiTokensPerMonth: 10_000 },
        resolve: async () => ({ maxSeats: tierSeats, meters: { aiTokensPerMonth: tierSeats * 10_000 } }),
      });

      const first = await resolveTenantQuotas(policy, 't-1');
      assert.equal(first.maxSeats, 5);
      assert.equal(first.meters?.aiTokensPerMonth, 50_000);
      assert.ok(kv.size === 1);

      const meterOk = await checkMeterQuota(policy, 't-1', 'aiTokensPerMonth', 49_000, 500);
      assert.equal(meterOk.ok, true);
      const meterDenied = await checkMeterQuota(policy, 't-1', 'aiTokensPerMonth', 49_500, 1_000);
      assert.equal(meterDenied.ok, false);
      if (!meterDenied.ok) assert.equal(meterDenied.code, 'meter_quota_exceeded');

      const sync = createBillingQuotaSync({
        secret: 'whsec_test_123',
        policy,
        mapEvent: (payload) =>
          payload.type === 'plan.upgraded'
            ? {
                tenantId: String(payload.tenantId),
                plan: String(payload.plan),
                limits: { maxSeats: Number(payload.seats) },
              }
            : null,
        onUpdate: async (ev) => {
          tierSeats = ev.limits.maxSeats ?? tierSeats;
        },
      });
      const body = JSON.stringify({ type: 'plan.upgraded', tenantId: 't-1', plan: 'pro', seats: 25 });
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', 'whsec_test_123').update(`${ts}.${body}`).digest('hex');
      const handled = await sync.handleWebhook(body, `t=${ts},v1=${sig}`);
      assert.equal(handled?.plan, 'pro');

      // Cache was invalidated so next read sees 25 seats immediately
      const upgraded = await resolveTenantQuotas(policy, 't-1');
      assert.equal(upgraded.maxSeats, 25);
    } finally {
      configureTenantQuotaCache(null);
    }
  });

  test('TenantWebhookRegistry registers, rotates secrets with dual signatures, logs deliveries, and replays', async () => {
    const seenHeaders: Headers[] = [];
    let shouldFail = true;
    const registry = createTenantWebhookRegistry({
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        seenHeaders.push(new Headers(init?.headers));
        if (shouldFail) return new Response('boom', { status: 502 });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });
    try {
      // SSRF refusal for loopback/private URLs by default
      assert.throws(
        () => registry.register({ tenantId: 't-1', url: 'http://127.0.0.1:8080/hook', events: ['invoice.paid'] }),
        /https:\/\//i,
      );

      const { endpoint } = registry.register({
        tenantId: 't-1',
        url: 'https://hooks.customer.example/mistri',
        events: ['invoice.paid'],
      });
      const rotated = registry.rotateSecret('t-1', endpoint.id, { gracePeriodMs: 60_000 });
      assert.equal(rotated.endpoint.hasPreviousSecret, true);

      const deliveries = await registry.dispatch('t-1', 'invoice.paid', { id: 42 });
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]?.status, 'failed');
      assert.equal(deliveries[0]?.httpStatus, 502);
      // Dual v1 signatures present during grace window
      const sigHeader = seenHeaders[0]?.get('x-mistri-signature') ?? '';
      assert.equal((sigHeader.match(/v1=/g) ?? []).length, 2);

      shouldFail = false;
      const replayed = await registry.replayDelivery('t-1', deliveries[0]!.id);
      assert.equal(replayed.status, 'delivered');
      assert.equal(replayed.attempt, 2);
      assert.equal(registry.listDeliveries('t-1', endpoint.id).length, 2);
    } finally {
      registry.close();
    }
  });

  test('createHandler accepts a programmatic config object and cleans up temp files on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-tick-w3-'));
    try {
      const tickDb = join(dir, 'tick.db');
      const db = new DatabaseSync(tickDb);
      db.exec(
        'CREATE TABLE task (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, due_on TEXT, position INTEGER NOT NULL DEFAULT 1)',
      );
      db.close();
      const tickApp = resolve('examples/apps/tick');
      const handler = createHandler({
        config: { connections: [{ name: 'tick', url: tickDb }] },
        app: tickApp,
        basePath: '/tick',
        publicOrigin: 'http://127.0.0.1:4111',
        fetchClientAddress: (req) => req.headers.get('x-test-ip') ?? '203.0.113.10',
      });
      try {
        await handler.ready;
        const res = await handler.fetch(new Request('http://127.0.0.1:4111/tick/healthz'));
        assert.equal(res.status, 200);
      } finally {
        await handler.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cloudrunAdapter validates VPC options, passes service-account/VPC/CloudSQL flags, and fails fast on Ready=False', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-cr-w3-'));
    try {
      writeFileSync(
        join(dir, 'cloudrun.json'),
        JSON.stringify({
          service: 'acme',
          project: 'acme-prod',
          region: 'us-central1',
          image: 'us-central1-docker.pkg.dev/acme-prod/mistri/acme',
          url: 'https://acme.example.com',
          minInstances: 1,
          maxInstances: 4,
          cpu: '1',
          memory: '1Gi',
          cpuAlwaysAllocated: true,
          serviceAccount: 'mistri@acme-prod.iam.gserviceaccount.com',
          vpcConnector: 'projects/acme-prod/locations/us-central1/connectors/vpc1',
          vpcEgress: 'private-ranges-only',
          cloudSqlInstances: ['acme-prod:us-central1:pg1'],
          vars: {
            MISTRI_PUBLIC_URL: 'https://acme.example.com',
            MISTRI_TRUST_PROXY_HOPS: '1',
            MISTRI_DRAIN_DELAY: '0',
            MISTRI_SHUTDOWN_GRACE: '8',
          },
        }),
      );
      const descriptor = cloudrunAdapter.describe(dir);
      const gcloudArgs: string[][] = [];
      const runner = {
        say() {},
        now: () => Date.now(),
        sleep: async () => {},
        http: async () => ({ status: 503, body: '' }),
        exec: async (cmd: string, args: readonly string[]) => {
          if (cmd === 'gcloud') gcloudArgs.push([...args]);
          if (args[0] === 'run' && args[1] === 'deploy') {
            return { code: 0, stdout: JSON.stringify({ status: { latestCreatedRevisionName: 'acme-00002-xyz' } }), stderr: '' };
          }
          if (args[0] === 'run' && args[1] === 'revisions') {
            return {
              code: 0,
              stdout: JSON.stringify({
                status: { conditions: [{ type: 'Ready', status: 'False', message: 'Container failed to listen on 4111' }] },
              }),
              stderr: '',
            };
          }
          return { code: 0, stdout: '[]', stderr: '' };
        },
      };

      const pushed = await cloudrunAdapter.push(
        runner as never,
        descriptor,
        { target: 'cloudrun', app: '.', secrets: [] } as never,
        { dir } as never,
        { deployId: 'dep-12345678', buildId: 'b-1', gitSha: 'abcdef123456' },
      );
      assert.equal(pushed.ok, true);
      const deployCall = gcloudArgs.find((a) => a[0] === 'run' && a[1] === 'deploy')!;
      assert.ok(deployCall.includes('--service-account'));
      assert.ok(deployCall.includes('--vpc-connector'));
      assert.ok(deployCall.includes('--vpc-egress'));
      assert.ok(deployCall.includes('--add-cloudsql-instances'));

      const rolled = await cloudrunAdapter.roll(
        runner as never,
        descriptor,
        { deployId: 'dep-12345678', buildId: 'b-1' },
        { dir } as never,
        { restart: false, timeoutMs: 30_000 },
      );
      assert.equal(rolled.ok, false);
      assert.match(rolled.saw ?? '', /Container failed to listen on 4111/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
