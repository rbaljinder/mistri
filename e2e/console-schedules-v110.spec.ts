/**
 * Wave 5 (v1.10.0) Playwright Chromium E2E test for Suite Console Operations → Schedules tab.
 *
 * Verifies that declared `every` cron jobs and `defineScheduledReport` schedules render with
 * cron expression, timezone, next run time, and last status, and that clicking "Run now"
 * triggers a bounded immediate run and displays live confirmation feedback with zero
 * console or page errors.
 */
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SLOW_MS } from './support/budgets';
import { test, expect } from './support/harness';
import { parseAppConfig } from '../packages/mistri/src/shared/app';
import { openSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStore';
import { provisionSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStoreSchema';
import type { JobStore } from '../packages/mistri/src/adapters/jobs/jobStoreContract';
import { defineJob, defineJobs, capturedJobModule } from '../packages/mistri/src/server/jobs/jobModule';
import { defineScheduledReport } from '../packages/mistri/src/server/jobs/reportExport';
import { jobQueueOperator, jobScheduleOperator } from '../packages/mistri/src/server/operations/queueOperator';
import { consoleHostFixture } from '../test/fixtures/consoleHost';

test.use({ deviceScaleFactor: 2 });

test('Console Operations Schedules tab lists cron & scheduled report jobs and triggers Run now', async ({ page, context }) => {
  test.setTimeout(SLOW_MS);
  const cleanups: Array<() => Promise<void>> = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  const jobModule = capturedJobModule(
    defineJobs(
      {
        nightlyCleanup: defineJob({
          every: '15 2 * * *',
          timezone: 'America/New_York',
          runAs: 'scheduler',
          command: 'cleanupExpired',
        }),
        weeklyFinanceExport: defineScheduledReport({
          every: '0 7 * * 1',
          timezone: 'UTC',
          runAs: 'scheduler',
          command: 'exportFinanceSummary',
          format: 'csv',
          filename: 'weekly-finance.csv',
        }),
      },
      { principals: { scheduler: { roles: ['service'] } } },
    ),
  );

  let store!: JobStore;
  const app = parseAppConfig(
    {
      id: 'depot',
      name: 'Depot',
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
    'Depot App',
  );

  const fixture = await consoleHostFixture(
    {
      after: (cleanup) => {
        cleanups.push(cleanup);
      },
    },
    false,
    0,
    async ({ auth, dir }) => {
      const dbPath = join(dir, 'depot-schedules-e2e.db');
      new DatabaseSync(dbPath).close();
      const policy = { namespace: 'depot' };
      provisionSqliteJobStore(dbPath, policy);
      store = openSqliteJobStore(dbPath, policy);
      cleanups.push(() => store.close());

      const now = Date.now();
      await store.enqueue(
        {
          job: 'nightlyCleanup',
          version: 1,
          idempotencyKey: 'slot-initial-run',
          input: { key: {}, input: {} },
          provenance: { appId: 'depot', actorId: 'service:scheduler' },
        },
        now - 120_000,
      );
      const [claim] = await store.claim(now - 110_000);
      await store.succeed(claim.id, claim.fence, now - 100_000, {});

      return [
        {
          appId: 'depot',
          name: app.name,
          app: () => app,
          auth: auth('depot', ['clerk', 'operator']),
          jobs: jobQueueOperator(store, Date.now),
          schedules: jobScheduleOperator({
            appId: 'depot',
            module: jobModule,
            store,
            now: Date.now,
          }),
        },
      ];
    },
  );

  try {
    fixture.consoleHost.start();
    fixture.grant('mistri-console', ['admitted']);
    fixture.grant('depot', ['operator']);

    const cookie = fixture.cookie('alice');
    const at = cookie.indexOf('=');
    await context.addCookies([{ name: cookie.slice(0, at), value: cookie.slice(at + 1), url: fixture.origin }]);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.goto(`${fixture.base}/operations`);
    const schedulesTab = page.getByRole('tab', { name: 'Schedules' });
    await expect(schedulesTab).toBeVisible({ timeout: 45_000 });
    await schedulesTab.click();
    await expect(schedulesTab).toHaveAttribute('aria-selected', 'true');

    // Verify declared cron & scheduled report jobs render with cron expression, timezone, next run time, and status.
    await expect(page.getByText('nightlyCleanup', { exact: true })).toBeVisible();
    await expect(page.getByText('15 2 * * *', { exact: true })).toBeVisible();
    await expect(page.getByText('America/New_York', { exact: true })).toBeVisible();
    await expect(page.getByText('Succeeded', { exact: true })).toBeVisible();

    await expect(page.getByText('weeklyFinanceExport', { exact: true })).toBeVisible();
    await expect(page.getByText('0 7 * * 1', { exact: true })).toBeVisible();
    await expect(page.getByText('UTC', { exact: true })).toBeVisible();
    await expect(page.getByText(/CSV report/)).toBeVisible();
    await expect(page.getByText(/weekly-finance\.csv/)).toBeVisible();

    // Next run column should render concrete <time> elements for both schedules.
    const timeNodes = page.locator('table.console-work tbody time');
    await expect(timeNodes.first()).toBeVisible();
    expect(await timeNodes.count()).toBeGreaterThanOrEqual(2);

    // Click Run now on weeklyFinanceExport and verify confirmation feedback + durable job enqueue.
    await page.getByRole('button', { name: 'Run weeklyFinanceExport now' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Triggered weeklyFinanceExport. It is queued to run now.' })).toBeVisible();

    const enqueued = await store.inspect({ job: 'weeklyFinanceExport' }, 10);
    expect(enqueued.length).toBe(1);
    expect(enqueued[0].state).toBe('scheduled');

    // No horizontal overflow and zero console/page errors.
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
});
