/**
 * Wave 5 (v1.10.0) acceptance tests:
 *  - Suite Console Operations: Schedules tab API (`GET /api/console/operations/apps/:appId/schedules`
 *    and `POST /api/console/operations/apps/:appId/schedules/:name/run`)
 *  - `mistri deploy doctor` preflight diagnostics across Cloudflare, Cloud Run, and ECS
 *  - Multi-environment deployment config overlays (`--env staging` / `--env production`)
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { openSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStore.js';
import { provisionSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStoreSchema.js';
import type { JobStore } from '../packages/mistri/src/adapters/jobs/jobStoreContract.js';
import { defineJob, defineJobs, capturedJobModule } from '../packages/mistri/src/server/jobs/jobModule.js';
import { defineScheduledReport } from '../packages/mistri/src/server/jobs/reportExport.js';
import { nextSlot, parseEvery } from '../packages/mistri/src/server/jobs/jobSchedule.js';
import { computeScheduleNextRun, jobQueueOperator, jobScheduleOperator } from '../packages/mistri/src/server/operations/queueOperator.js';
import type { ConsoleOperationsOwner } from '../packages/mistri/src/server/console/operations.js';
import { consoleHostFixture } from './fixtures/consoleHost.js';
import {
  assertValidEnvironmentName,
  parseSafeJsonObject,
  redactDatabaseUrl,
  resolveEnvironmentOverlay,
} from '../packages/mistri/src/server/deploy/environments.js';
import { formatDeployDoctorReport, runDeployDoctor } from '../packages/mistri/src/server/deploy/doctor.js';
import { computeDeployPlanDiff, formatDeployPlanDiff, readDesiredPlanSnapshot } from '../packages/mistri/src/server/deploy/planDiff.js';
import { runDeployCommand } from '../packages/mistri/src/server/deploy/command.js';

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function captureConsole<T>(work: () => Promise<T>): Promise<{ value: T; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
  try {
    const value = await work();
    return { value, out, err };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe('Part A — Suite Console Operations Schedules API', () => {
  const FIXED_NOW = Date.parse('2026-07-15T12:00:00.000Z');

  async function setupSchedulesConsole(t: TestContext) {
    const opened: Array<{ close(): Promise<void> }> = [];
    const stores: Record<'depot' | 'ledger', JobStore> = {} as Record<'depot' | 'ledger', JobStore>;
    let clock = FIXED_NOW;

    const depotJobs = capturedJobModule(
      defineJobs(
        {
          nightlySweep: defineJob({
            every: '30 6 * * 1-5',
            timezone: 'America/New_York',
            runAs: 'scheduler',
            command: 'sweepExpired',
          }),
          weeklySalesReport: defineScheduledReport({
            every: '0 8 * * 1',
            timezone: 'UTC',
            runAs: 'scheduler',
            command: 'exportWeeklySales',
            format: 'xlsx',
            filename: 'weekly-sales.xlsx',
          }),
        },
        { principals: { scheduler: { roles: ['service'] } } },
      ),
    );
    const ledgerJobs = capturedJobModule(
      defineJobs(
        {
          dailyReconcile: defineJob({
            every: '@daily',
            timezone: 'Asia/Tokyo',
            runAs: 'scheduler',
            command: 'reconcileLedger',
          }),
        },
        { principals: { scheduler: { roles: ['service'] } } },
      ),
    );

    const makeApp = (id: string, name: string) =>
      parseAppConfig(
        {
          id,
          name,
          auth: {
            signUp: 'invite',
            defaultRole: 'clerk',
            roles: {
              clerk: { read: true },
              operator: { read: true, operations: ['jobs'] },
            },
          },
          resources: { items: {} },
          views: { items: { kind: 'list', from: 'items' } },
          home: 'items',
        },
        `${id} App`,
      );

    t.after(async () => {
      for (const store of opened.splice(0)) await store.close().catch(() => {});
    });

    const fixture = await consoleHostFixture(t, false, 0, async ({ auth, dir }) => {
      const owners: ConsoleOperationsOwner[] = [];
      for (const [id, name, mod] of [
        ['depot', 'Depot', depotJobs],
        ['ledger', 'Ledger', ledgerJobs],
      ] as const) {
        const dbPath = join(dir, `${id}-schedules.db`);
        new DatabaseSync(dbPath).close();
        const policy = { namespace: id };
        provisionSqliteJobStore(dbPath, policy);
        const store = openSqliteJobStore(dbPath, policy);
        opened.push(store);
        stores[id] = store;

        // Seed one succeeded run on depot's nightlySweep so lastRunAt / lastState are populated.
        if (id === 'depot') {
          await store.enqueue(
            {
              job: 'nightlySweep',
              version: 1,
              idempotencyKey: 'slot-2026-07-15-103000Z',
              input: { key: {}, input: {} },
              provenance: { appId: 'depot', actorId: 'service:scheduler' },
            },
            FIXED_NOW - 3_600_000,
          );
          const [claim] = await store.claim(FIXED_NOW - 3_599_000);
          await store.succeed(claim.id, claim.fence, FIXED_NOW - 3_590_000, {});
        }

        const app = makeApp(id, name);
        owners.push({
          appId: id,
          name,
          app: () => app,
          auth: auth(id, ['clerk', 'operator']),
          jobs: jobQueueOperator(store, () => clock),
          schedules: jobScheduleOperator({
            appId: id,
            module: mod,
            store,
            now: () => clock,
          }),
        });
      }
      return owners;
    });

    fixture.consoleHost.start();
    fixture.grant('mistri-console', ['admitted']);
    return {
      fixture,
      stores,
      advanceClock(ms: number) {
        clock += ms;
      },
    };
  }

  test('lists schedules with timezone-aware nextRunAt and scheduled report metadata, gated strictly by per-App jobs grant', async (t) => {
    const { fixture } = await setupSchedulesConsole(t);

    // Console admitted alone grants nothing.
    const ungranted = await fixture.call('/api/console/operations/apps/depot/schedules');
    assert.equal(ungranted.response.status, 403);
    assert.equal(ungranted.json().code, 'not_granted');

    // Grant clerk (no operations) on depot -> still 403.
    fixture.grant('depot', ['clerk']);
    const clerkRes = await fixture.call('/api/console/operations/apps/depot/schedules');
    assert.equal(clerkRes.response.status, 403);
    assert.equal(clerkRes.json().code, 'not_granted');

    // Grant operator (operations: ['jobs']) on depot ONLY.
    fixture.grant('depot', ['operator']);
    fixture.grant('ledger', ['clerk']);

    // Operations catalog announces schedules: true only for depot.
    const catalog = await fixture.call('/api/console/operations');
    assert.equal(catalog.response.status, 200);
    assert.deepEqual(
      catalog.json().apps.map((a: { id: string; schedules?: boolean }) => ({ id: a.id, schedules: a.schedules })),
      [{ id: 'depot', schedules: true }],
    );

    // Depot schedules returned with timezone-aware nextRunAt and scheduled report details.
    const res = await fixture.call('/api/console/operations/apps/depot/schedules');
    assert.equal(res.response.status, 200, res.text);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.schedules.length, 2);

    const sweep = body.schedules.find((s: { name: string }) => s.name === 'nightlySweep');
    const report = body.schedules.find((s: { name: string }) => s.name === 'weeklySalesReport');
    assert.ok(sweep, 'nightlySweep should be listed');
    assert.ok(report, 'weeklySalesReport should be listed');

    const expectedSweepNext = new Date(nextSlot(parseEvery('30 6 * * 1-5', 'America/New_York'), FIXED_NOW)!).toISOString();
    assert.equal(sweep.every, '30 6 * * 1-5');
    assert.equal(sweep.timezone, 'America/New_York');
    assert.equal(sweep.command, 'sweepExpired');
    assert.equal(sweep.nextRunAt, expectedSweepNext);
    assert.equal(sweep.lastState, 'succeeded');
    assert.equal(sweep.lastRunAt, new Date(FIXED_NOW - 3_590_000).toISOString());

    const expectedReportNext = computeScheduleNextRun('0 8 * * 1', 'UTC', FIXED_NOW);
    assert.equal(report.every, '0 8 * * 1');
    assert.equal(report.timezone, 'UTC');
    assert.equal(report.command, 'exportWeeklySales');
    assert.equal(report.reportFormat, 'xlsx');
    assert.equal(report.reportTarget, 'weekly-sales.xlsx');
    assert.equal(report.nextRunAt, expectedReportNext);
    assert.equal(report.lastRunAt, null);
    assert.equal(report.lastState, null);

    // Cross-app isolation: depot grant cannot read ledger or unknown app.
    const crossApp = await fixture.call('/api/console/operations/apps/ledger/schedules');
    assert.equal(crossApp.response.status, 403);
    assert.equal(crossApp.json().code, 'not_granted');
    assert.doesNotMatch(crossApp.text, /dailyReconcile/);

    const unknownApp = await fixture.call('/api/console/operations/apps/does-not-exist/schedules');
    assert.equal(unknownApp.response.status, 403);
    assert.equal(unknownApp.json().code, 'not_granted');
  });

  test('triggers manual schedule run with CSRF/origin, x-mistri-account, and double-authz fences', async (t) => {
    const { fixture, stores, advanceClock } = await setupSchedulesConsole(t);
    fixture.grant('depot', ['operator']);
    fixture.grant('ledger', ['clerk']);

    // 1. CSRF / cross-origin refusal via Console doorRefusal.
    const csrfRes = await fetch(`${fixture.base}/api/console/operations/apps/depot/schedules/weeklySalesReport/run`, {
      method: 'POST',
      headers: {
        cookie: fixture.cookie('alice'),
        origin: 'https://evil.example',
        'content-type': 'application/json',
        'x-mistri-account': 'alice',
      },
      body: JSON.stringify({}),
    });
    assert.equal(csrfRes.status, 403, 'cross-origin POST must be refused by doorRefusal');

    // 2. Missing x-mistri-account header returns 409 account_changed.
    const noAccount = await fixture.call('/api/console/operations/apps/depot/schedules/weeklySalesReport/run', {});
    assert.equal(noAccount.response.status, 409);
    assert.equal(noAccount.json().code, 'account_changed');

    // 3. Wrong x-mistri-account header returns 409.
    const wrongAccount = await fixture.call('/api/console/operations/apps/depot/schedules/weeklySalesReport/run', {}, 'alice', {
      'x-mistri-account': 'bob',
    });
    assert.equal(wrongAccount.response.status, 409);

    // 4. Unknown body keys rejected with 400.
    const badBody = await fixture.call(
      '/api/console/operations/apps/depot/schedules/weeklySalesReport/run',
      { unexpected: true },
      'alice',
      { 'x-mistri-account': 'alice' },
    );
    assert.equal(badBody.response.status, 400);

    // 5. Unknown schedule name returns 404.
    const missing = await fixture.call('/api/console/operations/apps/depot/schedules/nonexistent/run', {}, 'alice', {
      'x-mistri-account': 'alice',
    });
    assert.equal(missing.response.status, 404);
    assert.equal(missing.json().code, 'not_found');

    // 6. Cross-app trigger refused with 403 and does not enqueue on ledger.
    const crossRun = await fixture.call('/api/console/operations/apps/ledger/schedules/dailyReconcile/run', {}, 'alice', {
      'x-mistri-account': 'alice',
    });
    assert.equal(crossRun.response.status, 403);
    assert.equal((await stores.ledger.inspect({}, 10)).length, 0);

    // 7. Valid manual trigger enqueues into depot's durable job store.
    advanceClock(10_000);
    const triggered = await fixture.call('/api/console/operations/apps/depot/schedules/weeklySalesReport/run', {}, 'alice', {
      'x-mistri-account': 'alice',
    });
    assert.equal(triggered.response.status, 200, triggered.text);
    const body = triggered.json();
    assert.equal(body.ok, true);
    assert.equal(body.schedule, 'weeklySalesReport');
    assert.equal(typeof body.jobId, 'string');
    assert.match(body.idempotencyKey, /^manual-/);
    assert.equal(body.enqueuedAt, new Date(FIXED_NOW + 10_000).toISOString());

    const rows = await stores.depot.inspect({ job: 'weeklySalesReport' }, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, body.jobId);
    assert.equal(rows[0].state, 'scheduled');

    // 8. Revoking operator grant immediately refuses subsequent trigger.
    fixture.grant('depot', ['clerk']);
    const afterRevoke = await fixture.call('/api/console/operations/apps/depot/schedules/nightlySweep/run', {}, 'alice', {
      'x-mistri-account': 'alice',
    });
    assert.equal(afterRevoke.response.status, 403);
    assert.equal(afterRevoke.json().code, 'not_granted');
  });
});

describe('Part B.1 — Multi-Environment Config Overlays', () => {
  test('resolves inline environments and companion mistri.deploy.<env>.json overlays with strict key validation and prototype-pollution refusal', (t) => {
    const root = makeTempDir(t, 'mistri-deploy-env-');
    const dir = join(root, 'deploy', 'cloudrun');
    mkdirSync(dir, { recursive: true });

    const baseDeploy = {
      target: 'cloudrun',
      app: '.',
      service: 'acme-base',
      region: 'us-central1',
      cpu: '1',
      memory: '1Gi',
      replicas: 1,
      secrets: ['BETTER_AUTH_SECRET', 'DATABASE_URL'],
      env: {
        LOG_LEVEL: 'info',
        MISTRI_TRUST_PROXY_HOPS: '1',
      },
      environments: {
        staging: {
          service: 'acme-staging',
          region: 'us-west1',
          replicas: 1,
          domain: 'staging.acme.example',
          databaseRef: 'STAGING_DATABASE_URL',
          healthProbe: { readiness: '/readyz', liveness: '/healthz' },
          env: { LOG_LEVEL: 'debug', FEATURE_PREVIEW: '1' },
        },
        production: {
          service: 'acme-prod',
          region: 'us-east1',
          cpu: '2',
          memory: '2Gi',
          replicas: 3,
          domain: 'app.acme.example',
          databaseRef: 'PROD_DATABASE_URL',
          healthProbe: { readiness: '/readyz', liveness: '/healthz' },
          env: { LOG_LEVEL: 'warn' },
        },
      },
    };
    writeFileSync(join(dir, 'mistri.deploy.json'), JSON.stringify(baseDeploy, null, 2));

    // Companion overlay layers cleanly on top of inline staging overlay.
    writeFileSync(
      join(dir, 'mistri.deploy.staging.json'),
      JSON.stringify({
        memory: '512Mi',
        env: { STAGING_BANNER: 'true' },
      }),
    );

    const raw = parseSafeJsonObject(JSON.stringify(baseDeploy), 'mistri.deploy.json');
    const staging = resolveEnvironmentOverlay(raw, dir, 'staging', join(dir, 'mistri.deploy.json'));
    const prod = resolveEnvironmentOverlay(raw, dir, 'production', join(dir, 'mistri.deploy.json'));

    assert.equal(staging.environment, 'staging');
    assert.equal(staging.config.service, 'acme-staging');
    assert.equal(staging.config.region, 'us-west1');
    assert.equal(staging.config.memory, '512Mi');
    assert.equal(staging.config.replicas, 1);
    assert.equal(staging.config.domain, 'staging.acme.example');
    assert.equal(staging.config.databaseRef, 'STAGING_DATABASE_URL');
    assert.deepEqual(staging.config.env, {
      FEATURE_PREVIEW: '1',
      LOG_LEVEL: 'debug',
      MISTRI_TRUST_PROXY_HOPS: '1',
      STAGING_BANNER: 'true',
    });

    assert.equal(prod.environment, 'production');
    assert.equal(prod.config.service, 'acme-prod');
    assert.equal(prod.config.region, 'us-east1');
    assert.equal(prod.config.cpu, '2');
    assert.equal(prod.config.memory, '2Gi');
    assert.equal(prod.config.replicas, 3);
    assert.equal(prod.config.env?.STAGING_BANNER, undefined);
    assert.equal(prod.config.env?.LOG_LEVEL, 'warn');

    // Unknown keys strictly rejected.
    assert.throws(
      () => resolveEnvironmentOverlay({ ...baseDeploy, environments: { staging: { unknownOption: 'nope' } } }, dir, 'staging'),
      /unknown key "unknownOption"/,
    );

    // Prototype pollution strictly rejected at JSON parse and env name check.
    assert.throws(() => parseSafeJsonObject('{"__proto__":{"polluted":true}}', 'overlay.json'), /forbidden property "__proto__"/);
    assert.throws(
      () => parseSafeJsonObject('{"environments":{"staging":{"constructor":{"x":1}}}}', 'overlay.json'),
      /forbidden property "constructor"/,
    );
    assert.throws(() => assertValidEnvironmentName('__proto__'), /invalid environment name/);
    assert.throws(() => assertValidEnvironmentName('../etc/passwd'), /invalid environment name/);

    // Plan diff separation per environment + zero secret leaks.
    const stagingSnap = readDesiredPlanSnapshot('cloudrun', { dir, dirExplicit: true, cwd: root, env: 'staging' });
    const prodSnap = readDesiredPlanSnapshot('cloudrun', { dir, dirExplicit: true, cwd: root, env: 'production' });
    assert.equal(stagingSnap.environment, 'staging');
    assert.equal(prodSnap.environment, 'production');
    assert.equal(stagingSnap.service, 'acme-staging');
    assert.equal(prodSnap.service, 'acme-prod');
    assert.equal(stagingSnap.region, 'us-west1');
    assert.equal(prodSnap.region, 'us-east1');
    assert.equal(stagingSnap.minScale, 1);
    assert.equal(prodSnap.minScale, 3);
    assert.equal(stagingSnap.env.MISTRI_PUBLIC_URL, 'https://staging.acme.example');
    assert.equal(prodSnap.env.MISTRI_PUBLIC_URL, 'https://app.acme.example');
    assert.notEqual(stagingSnap.digest, prodSnap.digest);

    const diff = computeDeployPlanDiff(prodSnap, stagingSnap);
    assert.equal(diff.environment, 'production');
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.compute.region.before, 'us-west1');
    assert.equal(diff.compute.region.after, 'us-east1');
    assert.equal(diff.compute.minScale.before, 1);
    assert.equal(diff.compute.minScale.after, 3);
    const formatted = formatDeployPlanDiff(diff);
    assert.match(formatted, /env=production/);
    assert.match(formatted, /us-west1 -> us-east1/);

    // Credentialed DB URL redaction helper check.
    assert.equal(
      redactDatabaseUrl('postgres://admin:super-secret-pw-999@db.prod.internal:5432/app'),
      'postgres://[REDACTED]@db.prod.internal:5432/app',
    );
  });
});

describe('Part B.2 — mistri deploy doctor across Cloudflare, Cloud Run, and ECS', () => {
  const HARDENED_DOCKERFILE = [
    'FROM node:22-alpine',
    'WORKDIR /app',
    'USER 1000',
    'HEALTHCHECK --interval=15s --timeout=5s CMD node -e "fetch(\'http://127.0.0.1:4111/healthz\').then(r=>process.exit(r.ok?0:1))"',
    'CMD ["node", "server.mjs"]',
  ].join('\n');

  const VALID_SECRET = 'secret-value-never-print-this-raw-token-abcdef1234567890';
  const VALID_RESTART = 'restart-token-never-print-this-raw-value-xyz9876543210';
  const VALID_DB_PW = 'ultra-secret-db-password-never-leak-777';
  const VALID_DB_URL = `postgres://appuser:${VALID_DB_PW}@db.internal:5432/mistri_prod`;

  test('Cloudflare target: passes with wrangler.toml + hardened Dockerfile, redacts all secrets', async (t) => {
    const root = makeTempDir(t, 'mistri-doctor-cf-');
    const dir = join(root, 'deploy', 'cloudflare');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'Dockerfile'), HARDENED_DOCKERFILE);
    writeFileSync(
      join(dir, 'mistri.deploy.json'),
      JSON.stringify({
        target: 'cloudflare',
        app: '.',
        secrets: ['BETTER_AUTH_SECRET', 'DATABASE_URL'],
      }),
    );
    writeFileSync(
      join(dir, 'wrangler.toml'),
      [
        'name = "acme-worker"',
        'main = "src/index.ts"',
        '',
        '[[containers]]',
        'class_name = "App"',
        'image = "../../Dockerfile"',
        '',
        '[[durable_objects.bindings]]',
        'name = "APP"',
        'class_name = "App"',
        '',
        '[vars]',
        'MISTRI_PUBLIC_URL = "https://acme.example.com"',
      ].join('\n'),
    );

    const report = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'cloudflare',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
        MISTRI_RESTART_TOKEN: VALID_RESTART,
      },
      checkDatabaseReachable: async ({ dialect, redactedUrl }) => {
        assert.equal(dialect, 'postgres');
        assert.ok(!redactedUrl.includes(VALID_DB_PW));
        return { reachable: true };
      },
    });

    assert.equal(report.ok, true, formatDeployDoctorReport(report));
    assert.equal(report.target, 'cloudflare');
    assert.equal(report.summary.fail, 0);
    assert.ok(report.checks.some((c) => c.id === 'target.cloudflare.contract' && c.status === 'pass'));
    assert.ok(report.checks.some((c) => c.id === 'database.reachability' && c.status === 'pass'));
    assert.ok(report.checks.some((c) => c.id === 'dockerfile.hardening' && c.status === 'pass'));

    const serialized = `${JSON.stringify(report)}\n${formatDeployDoctorReport(report)}`;
    assert.ok(!serialized.includes(VALID_SECRET), 'must never leak BETTER_AUTH_SECRET');
    assert.ok(!serialized.includes(VALID_RESTART), 'must never leak MISTRI_RESTART_TOKEN');
    assert.ok(!serialized.includes(VALID_DB_PW), 'must never leak database password');
  });

  test('Cloud Run target: passes valid overlay, fails on missing Dockerfile, missing secrets, and invalid health probe (with --json CLI)', async (t) => {
    const root = makeTempDir(t, 'mistri-doctor-cr-');
    const dir = join(root, 'deploy', 'cloudrun');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'Dockerfile'), HARDENED_DOCKERFILE);
    writeFileSync(
      join(dir, 'cloudrun.json'),
      JSON.stringify({
        service: 'acme-api',
        project: 'acme-gcp-123',
        region: 'us-central1',
        image: 'us-central1-docker.pkg.dev/acme-gcp-123/mistri/acme-api',
        url: 'https://api.acme.example.com',
        minInstances: 1,
        maxInstances: 4,
        cpu: '1',
        memory: '1Gi',
        port: 4111,
        vars: {
          MISTRI_PUBLIC_URL: 'https://api.acme.example.com',
          MISTRI_DRAIN_DELAY: '0',
          MISTRI_SHUTDOWN_GRACE: '8',
        },
      }),
    );
    writeFileSync(
      join(dir, 'mistri.deploy.json'),
      JSON.stringify({
        target: 'cloudrun',
        app: '.',
        secrets: ['BETTER_AUTH_SECRET', 'PROD_DB_URL'],
        environments: {
          production: {
            service: 'acme-api-prod',
            region: 'us-east1',
            cpu: '2',
            memory: '2Gi',
            replicas: 2,
            databaseRef: 'PROD_DB_URL',
            healthProbe: { readiness: '/readyz', liveness: '/healthz' },
          },
          broken: {
            healthProbe: '/not-a-valid-health-route',
          },
        },
      }),
    );

    // Passing CLI invocation with --json
    const okRun = await captureConsole(() =>
      runDeployCommand(['doctor', '--target', 'cloud-run', '--env', 'production', '--dir', dir, '--json'], {
        doctor: {
          cwd: root,
          processEnv: {
            BETTER_AUTH_SECRET: VALID_SECRET,
            PROD_DB_URL: VALID_DB_URL,
          },
        },
      }),
    );
    assert.equal(okRun.value, 0, okRun.out.join('\n'));
    const okJson = JSON.parse(okRun.out.join('\n'));
    assert.equal(okJson.ok, true);
    assert.equal(okJson.target, 'cloud-run');
    assert.equal(okJson.environment, 'production');
    assert.equal(okJson.summary.fail, 0);
    assert.ok(!okRun.out.join('\n').includes(VALID_SECRET));
    assert.ok(!okRun.out.join('\n').includes(VALID_DB_PW));

    // Failing invocation: missing secrets + invalid health probe + missing Dockerfile.
    rmSync(join(root, 'Dockerfile'));
    const failRun = await captureConsole(() =>
      runDeployCommand(['doctor', '--target', 'cloud-run', '--env', 'broken', '--dir', dir, '--json'], {
        doctor: {
          cwd: root,
          processEnv: {
            BETTER_AUTH_SECRET: VALID_SECRET,
            // PROD_DB_URL intentionally omitted
          },
        },
      }),
    );
    assert.equal(failRun.value, 1);
    const failJson = JSON.parse(failRun.out.join('\n'));
    assert.equal(failJson.ok, false);
    assert.ok(failJson.checks.some((c: { id: string; status: string }) => c.id === 'dockerfile.present' && c.status === 'fail'));
    assert.ok(failJson.checks.some((c: { id: string; status: string }) => c.id === 'secrets.required' && c.status === 'fail'));
    assert.ok(failJson.checks.some((c: { id: string; status: string }) => c.id === 'health.contract' && c.status === 'fail'));
    assert.ok(!failRun.out.join('\n').includes(VALID_SECRET), 'failing JSON must still never leak secret values');
  });

  test('AWS ECS target: validates cluster, task-def, subnets, Fargate sizing, and non-root/healthcheck hints', async (t) => {
    const root = makeTempDir(t, 'mistri-doctor-ecs-');
    const dir = join(root, 'deploy', 'ecs');
    mkdirSync(dir, { recursive: true });
    // Minimal Dockerfile missing USER and HEALTHCHECK -> should emit warnings, not failures.
    writeFileSync(join(root, 'Dockerfile'), 'FROM node:22-alpine\nCMD ["node", "server.mjs"]\n');
    writeFileSync(
      join(dir, 'mistri.deploy.json'),
      JSON.stringify({
        target: 'ecs',
        app: '.',
        secrets: ['BETTER_AUTH_SECRET', 'DATABASE_URL'],
        subnets: ['subnet-1111aaaa', 'subnet-2222bbbb'],
      }),
    );
    writeFileSync(
      join(dir, 'ecs.json'),
      JSON.stringify({
        cluster: 'acme-cluster',
        service: 'acme-web',
        family: 'acme-web-task',
        region: 'us-east-1',
        image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/acme-web',
        url: 'https://web.acme.example.com',
        cpu: '512',
        memory: '1024',
        desiredCount: 2,
        stopTimeout: 30,
        executionRoleArn: 'arn:aws:iam::123456789012:role/ecsTaskExecutionRole',
        vars: {
          MISTRI_PUBLIC_URL: 'https://web.acme.example.com',
          MISTRI_DRAIN_DELAY: '0',
          MISTRI_SHUTDOWN_GRACE: '20',
        },
      }),
    );
    writeFileSync(
      join(dir, 'task-definition.template.json'),
      JSON.stringify({
        family: 'acme-web-task',
        containerDefinitions: [
          {
            name: 'app',
            healthCheck: {
              command: ['CMD-SHELL', 'node -e "fetch(\'http://127.0.0.1:4111/healthz\')"'],
            },
          },
        ],
      }),
    );

    const report = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'ecs',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
      },
    });

    assert.equal(report.ok, true, formatDeployDoctorReport(report));
    assert.equal(report.target, 'ecs');
    assert.ok(report.checks.some((c) => c.id === 'target.ecs.contract' && c.status === 'pass'));
    assert.ok(report.checks.some((c) => c.id === 'target.ecs.subnets' && c.status === 'pass'));
    assert.ok(report.checks.some((c) => c.id === 'dockerfile.non-root' && c.status === 'warn'));
    assert.ok(report.checks.some((c) => c.id === 'dockerfile.healthcheck' && c.status === 'warn'));
    assert.ok(report.checks.some((c) => c.id === 'health.contract' && c.status === 'pass'));
    assert.ok(report.summary.warn >= 2);
    assert.equal(report.summary.fail, 0);

    // Unreachable DB via offline seam causes exit 1 without leaking password.
    const unreachable = await runDeployDoctor({
      cwd: root,
      dir,
      dirExplicit: true,
      target: 'ecs',
      processEnv: {
        BETTER_AUTH_SECRET: VALID_SECRET,
        DATABASE_URL: VALID_DB_URL,
      },
      checkDatabaseReachable: async () => ({ reachable: false, detail: 'ECONNREFUSED' }),
    });
    assert.equal(unreachable.ok, false);
    assert.ok(unreachable.checks.some((c) => c.id === 'database.reachability' && c.status === 'fail'));
    assert.ok(!JSON.stringify(unreachable).includes(VALID_DB_PW));
  });
});
