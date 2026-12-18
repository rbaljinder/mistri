/**
 * Wave 2 (v1.9.0) Playwright browser E2E proof for the Suite Console:
 * - Flags room: row switch CAS revision conflict check (concurrent edit refusal),
 *   Ctrl/Cmd+K jump palette, staged rollout override with review & reason,
 *   Serving sentence update, and History timeline.
 * - Experiments results: Welch continuous metric table and mSPRT sequential
 *   monitoring table rendered inside the Flag sheet Results tab.
 * - Operations room: Health strip, dead job redrive with operator attribution,
 *   and Stores layout status.
 * - Analytics room: Overview KPI figures, privacy boundary (no unit IDs or raw
 *   field values), keyboard tablist navigation (ArrowRight/Home/End), and
 *   multi-step Funnels display.
 * - Governance room: Audit log (commands + role changes) with search filter,
 *   keyboard tablist navigation (ArrowRight/Home/End), Authority lock sentences
 *   and diff, and Accounts holders/changes.
 * - Zero browser console errors, zero uncaught page errors, and zero horizontal
 *   overflow across all rooms.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LONG_MS } from './support/budgets';
import { test, expect } from './support/harness';
import { attachDevClient } from '../packages/engine/src/server/devclient';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal';
import { COMMAND_JOURNAL_TABLES } from '../packages/mistri/src/adapters/commands/commandJournalSchema';
import { openSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStore';
import { provisionSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStoreSchema';
import { EventDeliveryRefusal, type EventDeliveryInspection } from '../packages/mistri/src/adapters/events/eventDeliveryTypes';
import { WorkflowRefusal, type WorkflowInspection } from '../packages/mistri/src/adapters/workflows/workflowStoreTypes';
import { openAnalyticsStore, provisionAnalyticsStore } from '../packages/mistri/src/server/analytics/store';
import { createAppAuth, createSuiteAppAuth } from '../packages/mistri/src/server/auth/auth';
import { openSuiteGrantStore, provisionSuiteGrantStore } from '../packages/mistri/src/server/auth/suiteGrantStore';
import { consoleCommandAudit } from '../packages/mistri/src/server/console/governance';
import { consoleIdentityRegistration, openSuiteConsole } from '../packages/mistri/src/server/console/host';
import { consoleStoreStatuses, type ConsoleOperationsOwner } from '../packages/mistri/src/server/console/operations';
import type { ExperimentResult } from '../packages/mistri/src/server/experiments/contracts';
import { computeExperimentStatistics } from '../packages/mistri/src/server/experiments/statistics';
import { createFlagDeployment } from '../packages/mistri/src/server/flags/deployment';
import { FlagRevisionConflict, type FlagHistoryEntry, type FlagStore } from '../packages/mistri/src/server/flags/store';
import { jobQueueOperator, type DeliveryQueueOperator } from '../packages/mistri/src/server/operations/queueOperator';
import type { WorkflowOperator } from '../packages/mistri/src/server/workflows/workflowOperator';
import { parseAppConfig, signInOf } from '../packages/mistri/src/shared/app';
import { authorityReport } from '../packages/mistri/src/shared/appAuthority';
import { normalizeFlagSnapshot, type FlagOverride } from '../packages/mistri/src/shared/appFlags';

function seedCommandJournal(path: string) {
  new DatabaseSync(path).close();
  migrateSqliteCommandJournal(path);
  const db = new DatabaseSync(path);
  const stmt = db.prepare(`INSERT INTO "${COMMAND_JOURNAL_TABLES.receipt}" (id, app_id, store_id, source_id, realm, tenant_id, actor_id,
    command_id, command_version, idempotency_key, fingerprint, result_json, request_id, completed_at, membership_id, membership_version,
    realm_version, roles_json, deployment, target, owners_json, keys_json, changes_json, actor_kind)
    VALUES (?, 'depot', 'store', 'source', 'tenant', '', ?, ?, 1, ?, 'fp', '{}', 'req', ?, '', '', '', '[]', 'production', 'items',
    ?, ?, ?, 'person')`);
  stmt.run(
    'rcpt-alice-1',
    'alice',
    'approve_order',
    'idem-alice-1',
    new Date(Date.UTC(2026, 9, 1, 10, 0)).toISOString(),
    JSON.stringify(['']),
    JSON.stringify([JSON.stringify({ id: 42 })]),
    JSON.stringify([JSON.stringify({ status: 'approved', note: 'secret-note-value' })]),
  );
  stmt.run(
    'rcpt-bob-1',
    'bob',
    'reopen_item',
    'idem-bob-1',
    new Date(Date.UTC(2026, 9, 2, 11, 0)).toISOString(),
    JSON.stringify(['']),
    JSON.stringify([JSON.stringify({ id: 7 })]),
    JSON.stringify([JSON.stringify({ state: 'open' })]),
  );
  db.close();
}

async function createFullConsoleFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tw-console-v190-'));
  const cleanups: (() => Promise<void>)[] = [];
  const secret = 'wave2-e2e-console-secret-must-be-at-least-32-chars-long';

  const native = await createAppAuth(
    {
      path: join(dir, 'identity.ts'),
      dir,
      pages: [],
      sources: {},
      app: parseAppConfig(
        {
          id: 'suite',
          name: 'Suite',
          auth: { store: join(dir, 'identity.db'), signUp: 'open', roles: { user: { read: true } } },
          resources: { unused: {} },
          views: { home: { kind: 'list', from: 'unused' } },
          home: 'home',
        },
        'identity',
      ),
    },
    { baseURL: 'http://localhost:4111/tools', trustedOrigins: ['http://localhost:4111'], environment: { BETTER_AUTH_SECRET: secret } },
  );
  cleanups.push(() => native.close());

  const idDb = new DatabaseSync(native.store);
  cleanups.push(async () => idDb.close());
  const grantDb = new DatabaseSync(join(dir, 'grants.db'));
  cleanups.push(async () => grantDb.close());
  provisionSuiteGrantStore(grantDb, 'suite');
  const grants = openSuiteGrantStore(grantDb, 'suite');

  const nowIso = new Date().toISOString();
  for (const account of ['alice', 'bob']) {
    idDb
      .prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES(?,?,?,?,?,?,?,?)')
      .run(account, account, `${account}@example.test`, 1, nowIso, nowIso, 'admin', 0);
    idDb
      .prepare('INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
      .run(account, account, account, new Date(Date.now() + 300_000).toISOString(), nowIso, nowIso);
  }
  const cookie = `mistri-suite.session_token=${encodeURIComponent(`alice.${createHmac('sha256', secret).update('alice').digest('base64')}`)}`;

  const registration = consoleIdentityRegistration('/tools');
  const suiteAuth = createSuiteAppAuth(native, {
    appId: registration.app.app.id,
    spec: signInOf(registration.app.app.auth)!,
    roles: ['admitted'],
    basePath: registration.basePath,
    suiteBase: '/tools',
    grant: grants.read,
  });
  cleanups.push(() => suiteAuth.close());

  const shopAuth = createSuiteAppAuth(native, {
    appId: 'shop',
    spec: signInOf(registration.app.app.auth)!,
    roles: ['reader', 'killer', 'manager'],
    basePath: '/tools/shop',
    suiteBase: '/tools',
    grant: grants.read,
  });
  cleanups.push(() => shopAuth.close());

  const depotRoles = ['clerk', 'operator', 'admin'] as const;
  const depotAuth = createSuiteAppAuth(native, {
    appId: 'depot',
    spec: signInOf(registration.app.app.auth)!,
    roles: [...depotRoles],
    basePath: '/tools/depot',
    suiteBase: '/tools',
    grant: grants.read,
  });
  cleanups.push(() => depotAuth.close());

  // Grant Alice full console + shop + depot permissions, and Bob clerk on depot.
  const grantRole = (appId: string, subjectId: string, roles: string[], declaredRoles: readonly string[]) => {
    const current = grants.read(subjectId, appId);
    grants.change({
      appId,
      subjectId,
      actorId: 'operator',
      roles,
      declaredRoles: [...declaredRoles],
      expectedRevision: current.revision,
    });
  };
  grantRole('mistri-console', 'alice', ['admitted'], ['admitted']);
  grantRole('shop', 'alice', ['reader', 'killer', 'manager'], ['reader', 'killer', 'manager']);
  grantRole('depot', 'alice', ['operator', 'admin'], depotRoles);
  grantRole('depot', 'bob', ['clerk'], depotRoles);

  // Flags + Experiment store
  const flagCatalog = {
    flags: {
      feature: { type: 'boolean' as const, default: false, safeValue: false, owner: 'release' },
      legacy_toggle: { type: 'boolean' as const, default: false, safeValue: false, owner: 'release' },
      checkout_experiment: {
        type: 'string' as const,
        default: 'control',
        variants: ['control', 'variant'],
        owner: 'growth',
      },
    },
    roles: ['reader', 'killer', 'manager'],
    audiences: {
      readers: { roles: ['reader'] },
      managers: { roles: ['manager'] },
    },
  };
  const flagState = {
    revision: 1,
    entries: [] as FlagHistoryEntry[],
    overrides: {
      feature: { value: true, rollout: 25, rules: [{ audiences: ['readers'], value: false }] },
      legacy_toggle: { disabled: true, value: true },
    } as Record<string, FlagOverride>,
  };
  const flagStore: FlagStore = {
    binding: { suiteId: 'suite', deploymentId: 'production' },
    read: async (scope) => normalizeFlagSnapshot({ ...scope, revision: flagState.revision, overrides: flagState.overrides }, flagCatalog),
    history: async (_scope, _cat, query) => ({
      entries: flagState.entries.filter((row) => row.flagId === query.flagId).toReversed(),
      nextBeforeRevision: null,
    }),
    mutate: async (change, beforeCommit) => {
      if (change.expectedRevision !== flagState.revision) throw new FlagRevisionConflict();
      const before = normalizeFlagSnapshot({ ...change.scope, revision: flagState.revision, overrides: flagState.overrides }, flagCatalog);
      const next = { ...flagState.overrides };
      if (change.operation === 'kill') next[change.flagId] = { ...next[change.flagId], disabled: true };
      else if (change.operation === 'set') next[change.flagId] = change.override;
      else delete next[change.flagId];
      const after = normalizeFlagSnapshot({ ...change.scope, revision: flagState.revision + 1, overrides: next }, flagCatalog);
      await beforeCommit();
      const entry: FlagHistoryEntry = {
        scope: change.scope,
        flagId: change.flagId,
        actorId: change.actorId,
        operation: change.operation,
        reason: change.reason,
        revision: after.revision,
        before,
        after,
        at: new Date().toISOString(),
        revertRevision: change.operation === 'revert' ? change.revertRevision : null,
      };
      flagState.overrides = next;
      flagState.revision++;
      flagState.entries.push(entry);
      return entry;
    },
    close: async () => {},
  };
  const deployment = await createFlagDeployment(
    {
      suiteId: 'suite',
      deploymentId: 'production',
      environment: 'production',
      storeUrl: 'postgresql://operator@private.invalid/flags',
      targets: [
        {
          appId: 'shop',
          catalog: flagCatalog,
          tenantApp: false,
          roles: {
            reader: { flags: [{ actions: ['view'], environments: ['production'], owners: ['release', 'growth'] }] },
            killer: { flags: [{ actions: ['killswitch'], environments: ['production'], owners: ['release', 'growth'] }] },
            manager: { flags: [{ actions: ['manage'], environments: ['production'], owners: ['release', 'growth'] }] },
          },
          auth: shopAuth,
          assertCurrent() {},
        },
      ],
    },
    flagStore,
  );
  cleanups.push(() => deployment.close());

  // Experiment result with both mSPRT sequential and Welch continuous metrics
  const expStats = computeExperimentStatistics({
    epochId: 'epoch-checkout',
    evidenceRevision: 7,
    control: 'a',
    startsAtMs: 0,
    endsAtMs: 100,
    conversionWindowMs: 100,
    deliveryGraceMs: 100,
    nowMs: 400,
    completeness: { pending: 0, failed: 0, incomplete: 0 },
    guardrails: [],
    arms: [
      { id: 'a', weight: 50, exposed: 100, mature: 100, immature: 0, primary: 10, guardrails: [] },
      { id: 'b', weight: 50, exposed: 100, mature: 100, immature: 0, primary: 30, guardrails: [] },
    ],
  });
  const expResult = {
    epoch: { key: 'epoch-checkout', fingerprint: 'fp-checkout' },
    evidenceRevision: 7,
    statistics: expStats,
    declaration: {
      flagId: 'checkout_experiment',
      scope: { appId: 'shop', environment: 'production', controlTenantId: null },
      version: 'checkout-v1',
      arms: [
        { id: 'a', value: 'control', weight: 50 },
        { id: 'b', value: 'variant', weight: 50 },
      ],
    },
  } as unknown as ExperimentResult;

  // Operations + Analytics + Governance owner for Depot
  const depotApp = parseAppConfig(
    {
      id: 'depot',
      name: 'Depot',
      auth: {
        signUp: 'invite',
        defaultRole: 'clerk',
        roles: {
          clerk: { read: true, write: ['items'] },
          operator: { read: true, operations: ['jobs', 'deliveries', 'workflows', 'stores', 'analytics'] },
          admin: { read: true },
        },
      },
      resources: { items: { access: 'write' } },
      views: { items: { kind: 'list', from: 'items' } },
      home: 'items',
      analytics: {
        collect: ['views'],
        events: { ordered: { fields: ['sku'] } },
        funnels: {
          checkout: { unit: 'subject', conversionWindow: '24 hours', steps: [{ view: 'items' }, { event: 'ordered' }] },
        },
      },
    },
    'Depot App',
  );

  // Jobs store with a dead job
  const jobsPath = join(dir, 'depot-jobs.db');
  new DatabaseSync(jobsPath).close();
  provisionSqliteJobStore(jobsPath, { namespace: 'depot' });
  const jobStore = openSqliteJobStore(jobsPath, { namespace: 'depot' });
  cleanups.push(() => jobStore.close());
  const jobNow = Date.now() - 60_000;
  await jobStore.enqueue(
    {
      job: 'restock',
      version: 1,
      idempotencyKey: 'restock-first-key',
      input: {},
      maxAttempts: 1,
      provenance: { appId: 'depot', actorId: 'service:depot' },
    },
    jobNow,
  );
  const [claimed] = await jobStore.claim(jobNow + 1);
  await jobStore.fail(claimed!.id, claimed!.fence, jobNow + 2, 'handler_error');

  // Deliveries & Workflows
  const deliveriesState: EventDeliveryInspection[] = [
    {
      eventId: 'evt-dead-1',
      receiptId: 'r-1',
      ordinal: 1,
      state: 'failed',
      attempts: 3,
      maxAttempts: 3,
      redrives: 0,
      nextAt: 0,
      leaseUntil: null,
      lastCode: 'rejected',
    },
  ];
  const deliveryOp: DeliveryQueueOperator = Object.freeze({
    id: 'webhook:warehouse',
    kind: 'webhook' as const,
    name: 'warehouse',
    list: async (filter) => deliveriesState.filter((row) => !filter.state || row.state === filter.state),
    attempts: async () => [],
    async redrive(eventId) {
      const idx = deliveriesState.findIndex((r) => r.eventId === eventId);
      if (idx < 0) throw new EventDeliveryRefusal('not_found');
      deliveriesState[idx] = { ...deliveriesState[idx]!, state: 'retry', redrives: deliveriesState[idx]!.redrives + 1 };
      return deliveriesState[idx]!;
    },
  });
  const wfInstance: WorkflowInspection = {
    id: '00000000-0000-4000-8000-000000000011',
    workflow: 'fulfill',
    version: 1,
    key: 'order-11',
    state: 'failed',
    currentStep: 'charge',
    waitEvent: null,
    wakeAt: null,
    problem: 'handler_error',
    problemStep: 'charge',
    createdAt: 0,
    updatedAt: 0,
  };
  const workflowOp: WorkflowOperator = {
    list: async () => [wfInstance],
    steps: async () => [],
    actions: async () => [],
    cancel: async () => ({ outcome: 'unchanged', state: 'failed' }),
    retry: async (id) => {
      if (id !== wfInstance.id) throw new WorkflowRefusal('not_found');
      return wfInstance;
    },
  };

  // Analytics store with real events
  const analyticsPath = join(dir, 'depot-analytics.db');
  await provisionAnalyticsStore({ url: analyticsPath, binding: { appId: 'depot', deploymentId: 'production' } });
  const analyticsStore = await openAnalyticsStore({ url: analyticsPath, binding: { appId: 'depot', deploymentId: 'production' } });
  cleanups.push(() => analyticsStore.close());
  const evAt = Date.now() - 3_600_000;
  await analyticsStore.append([
    { occurredAt: evAt, environment: 'production', kind: 'view', name: 'items', unitKind: 'subject', unitId: 'subject-a' },
    { occurredAt: evAt + 1, environment: 'production', kind: 'view', name: 'items', unitKind: 'subject', unitId: 'subject-b' },
    {
      occurredAt: evAt + 2,
      environment: 'production',
      kind: 'event',
      name: 'ordered',
      unitKind: 'subject',
      unitId: 'subject-a',
      fields: { sku: 'secret-sku' },
    },
    { occurredAt: evAt + 3, environment: 'production', kind: 'view', name: 'items', unitKind: 'visitor', unitId: 'visitor-z' },
    { occurredAt: evAt + 4, environment: 'production', kind: 'view', name: 'items' },
    {
      occurredAt: evAt + 5,
      environment: 'production',
      kind: 'business',
      name: 'order.placed',
      unitKind: 'subject',
      unitId: 'subject-a',
      sourceEventId: 'src-v190-1',
    },
  ]);

  // Governance command journal + authority report
  const journalPath = join(dir, 'depot-journal.db');
  seedCommandJournal(journalPath);
  const report = authorityReport(depotApp);

  const depotOwner: ConsoleOperationsOwner = {
    appId: 'depot',
    name: 'Depot',
    app: () => depotApp,
    auth: depotAuth,
    jobs: jobQueueOperator(jobStore, Date.now),
    deliveries: [deliveryOp],
    workflows: workflowOp,
    analytics: () => analyticsStore,
    stores: consoleStoreStatuses(() => [
      { name: 'jobs', url: jobsPath },
      { name: 'analytics', url: analyticsPath },
    ]),
    governance: {
      audit: consoleCommandAudit('depot', () => [{ name: 'main', url: journalPath }]),
      authority: () => ({ report, locked: true, startedAt: Date.UTC(2026, 9, 9) }),
      previousAuthority: async () => ({
        report: report.replace(/^role clerk write items.*\n/m, ''),
        at: Date.UTC(2026, 9, 1),
      }),
      access: (accountId) =>
        grants.listAccess(
          { appId: 'depot', actorId: accountId, declaredRoles: [...depotRoles] },
          { administratorRevision: grants.read(accountId, 'depot').revision },
        ),
      accessAudit: (accountId, query) =>
        grants.listAccessChanges(
          { appId: 'depot', actorId: accountId, declaredRoles: [...depotRoles] },
          { administratorRevision: grants.read(accountId, 'depot').revision },
          query,
        ),
      email: async (account) => (['alice', 'bob'].includes(account) ? `${account}@example.test` : null),
      accountOf: async (email) => (email === 'bob@example.test' ? 'bob' : email === 'alice@example.test' ? 'alice' : null),
      manageHref: '/tools/_mistri/apps#manage=depot',
    },
  };

  const bound = { host: '127.0.0.1', port: 0 };
  const consoleHost = await openSuiteConsole({
    registration,
    suiteBase: '/tools',
    suiteAuth,
    bound,
    operations: [depotOwner],
    targets: [
      {
        target: deployment.target('shop'),
        auth: shopAuth,
        name: 'Shop',
        tenantApp: false,
        flags: flagCatalog.flags,
        experimentFlags: ['checkout_experiment'],
        experiment: async () => ({
          proof: { assertCurrent() {}, async reobserve() {} },
          result: expResult,
          canDecide: true,
          continuousMetrics: [
            {
              id: 'revenue_per_user',
              label: 'Revenue per user',
              unit: 'USD',
              control: { n: 500, mean: 42.0, variance: 115 },
              arms: [{ arm: 'b', summary: { n: 500, mean: 48.2, variance: 120 } }],
            },
          ],
        }),
      },
    ],
  });
  attachDevClient(consoleHost.server);
  await new Promise<void>((done) => consoleHost.server.listen(0, '127.0.0.1', done));
  bound.port = (consoleHost.server.address() as { port: number }).port;
  consoleHost.start();
  cleanups.push(async () => {
    await consoleHost.stop();
    await new Promise<void>((done) => consoleHost.server.close(() => done()));
    await consoleHost.close();
  });

  return {
    origin: `http://127.0.0.1:${bound.port}`,
    base: `http://127.0.0.1:${bound.port}${registration.basePath}`,
    cookie,
    flagState,
    jobStore,
    close: async () => {
      for (const cleanup of cleanups.reverse()) await Promise.resolve(cleanup()).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Suite Console multi-room E2E: Flags + CAS, Welch/mSPRT experiments, Operations, Analytics & Governance', async ({
  page,
  context,
}) => {
  test.setTimeout(LONG_MS);
  const fixture = await createFullConsoleFixture();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    const eqIdx = fixture.cookie.indexOf('=');
    await context.addCookies([
      {
        name: fixture.cookie.slice(0, eqIdx),
        value: fixture.cookie.slice(eqIdx + 1),
        url: fixture.origin,
      },
    ]);
    await page.setViewportSize({ width: 1280, height: 900 });

    const assertNoOverflow = async (room: string) => {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflow, `horizontal overflow in ${room}`).toBe(false);
    };

    /* ---- 1. Flags Room: CAS revision check on row toggle + staged override ---- */
    await page.goto(`${fixture.base}/`);
    await expect(page.getByRole('button', { name: 'feature', exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole('button', { name: 'legacy_toggle', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'checkout_experiment', exact: true })).toBeVisible();

    // Simulate a concurrent background revision change before clicking "Turn legacy_toggle on".
    // FlagTable must send row.revision (1), NOT freshly-read detail.revision (2), triggering a conflict!
    fixture.flagState.revision = 2;
    await page.getByRole('switch', { name: 'Turn legacy_toggle on' }).click();
    await page.getByRole('textbox', { name: 'Reason' }).fill('Re-enable after incident');
    await page.getByRole('button', { name: 'Turn on', exact: true }).click();
    // The shell also owns an always-mounted live region for toast alerts.
    await expect(page.getByRole('alert').filter({ hasText: 'The revision changed' })).toBeVisible();
    // Ensure the concurrent edit was NOT silently overwritten.
    expect(fixture.flagState.overrides.legacy_toggle?.disabled).toBe(true);
    expect(fixture.flagState.revision).toBe(2);
    await page.getByRole('button', { name: 'Keep it', exact: true }).click();

    // Reload to sync with revision 2, then open `feature` via Ctrl/Cmd+K jump box and apply a rollout override.
    await page.reload();
    await expect(page.getByRole('button', { name: 'feature', exact: true })).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByRole('combobox', { name: 'Jump to anything in the Console' }).fill('feat');
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('complementary', { name: 'Flag details' });
    await expect(sheet.getByText(/to 25% of everyone else/)).toBeVisible();
    await sheet.getByLabel('Rollout percentage').fill('60');
    await expect(sheet.getByRole('region', { name: 'Staged changes' })).toContainText('1 change staged');
    await sheet.getByRole('button', { name: 'Review changes' }).click();
    await sheet.getByLabel('Reason', { exact: true }).fill('Expand v1.9.0 rollout cohort');
    await sheet.getByRole('button', { name: 'Apply change', exact: true }).click();
    await expect(sheet.getByText(/Change applied at revision 3/)).toBeVisible();
    await expect(sheet.getByText(/to 60% of everyone else/)).toBeVisible();
    await sheet.getByRole('tab', { name: 'History', exact: true }).click();
    await expect(sheet.getByText('Expand v1.9.0 rollout cohort')).toBeVisible();

    /* ---- 2. Experiments: Welch continuous metrics & mSPRT sequential monitoring cards ---- */
    await page.getByRole('button', { name: 'checkout_experiment', exact: true }).click();
    const expSheet = page.getByRole('complementary', { name: 'Flag details' });
    await expect(expSheet.getByRole('tab', { name: 'Results', exact: true })).toBeVisible();
    // Keyboard tablist navigation to Results tab via End key
    await expSheet.getByRole('tab', { name: 'Targeting', exact: true }).focus();
    await page.keyboard.press('End');
    await expect(expSheet.getByRole('tab', { name: 'Results', exact: true })).toHaveAttribute('aria-selected', 'true');

    const seqRegion = expSheet.getByRole('region', { name: 'Sequential monitoring (mSPRT)' });
    await expect(seqRegion).toBeVisible();
    await expect(seqRegion.getByText('e-value (λ)')).toBeVisible();
    await expect(seqRegion.getByText('Always-valid p')).toBeVisible();
    await expect(seqRegion.getByText('Stopping boundary')).toBeVisible();
    await expect(seqRegion.getByText('Crossed · favors variant')).toBeVisible();

    const contRegion = expSheet.getByRole('region', { name: 'Continuous metrics (Welch)' });
    await expect(contRegion).toBeVisible();
    await expect(contRegion.getByText('Revenue per user')).toBeVisible();
    await expect(contRegion.getByText('48.20 USD')).toBeVisible();
    await expect(contRegion.getByText('+6.20 USD')).toBeVisible();
    await expect(contRegion.getByText('Significant lift')).toBeVisible();
    await assertNoOverflow('Flags & Experiments');

    /* ---- 3. Operations Room: Health strip, dead job redrive, Stores ---- */
    await page.goto(`${fixture.base}/operations`);
    const workTab = page.getByRole('tab', { name: /^Work(?!flows)/ });
    await expect(workTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('region', { name: 'Health' }).getByText('Needs attention')).toBeVisible();
    await expect(page.getByRole('button', { name: 'restock', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Redrive restock' }).click();
    await expect(page.getByText('Redriven. It runs again with a fresh budget.')).toBeVisible();
    expect((await fixture.jobStore.inspect({}, 10))[0]).toMatchObject({ state: 'retry', redrives: 1 });
    // Keyboard End key jumps to Stores tab
    await workTab.focus();
    await page.keyboard.press('End');
    await expect(page.getByRole('tab', { name: /^Stores/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Up to date').first()).toBeVisible();
    await assertNoOverflow('Operations');

    /* ---- 4. Analytics Room: Overview, privacy boundary, keyboard tabs, Funnels ---- */
    await page.goto(`${fixture.base}/analytics`);
    const overviewTab = page.getByRole('tab', { name: 'Overview', exact: true });
    await expect(overviewTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Not attributed', { exact: true })).toBeVisible();
    // Privacy guarantee: no unit IDs or field values ever render in DOM
    await expect(page.getByText(/subject-a|subject-b|visitor-z|secret-sku/)).toHaveCount(0);
    // Keyboard accessibility: ArrowRight -> Events, End -> Funnels, Home -> Overview
    await overviewTab.focus();
    await page.keyboard.press('ArrowRight');
    const eventsTab = page.getByRole('tab', { name: 'Events', exact: true });
    await expect(eventsTab).toHaveAttribute('aria-selected', 'true');
    await eventsTab.focus();
    await page.keyboard.press('End');
    const funnelsTab = page.getByRole('tab', { name: 'Funnels', exact: true });
    await expect(funnelsTab).toHaveAttribute('aria-selected', 'true');
    const checkoutFunnel = page.getByRole('region', { name: 'checkout' });
    await expect(checkoutFunnel).toBeVisible();
    await expect(checkoutFunnel.getByText('view items')).toBeVisible();
    await expect(checkoutFunnel.getByText('event ordered')).toBeVisible();
    await funnelsTab.focus();
    await page.keyboard.press('Home');
    await expect(overviewTab).toHaveAttribute('aria-selected', 'true');
    await assertNoOverflow('Analytics');

    /* ---- 5. Governance Room: Audit + search, keyboard tabs, Authority & Accounts ---- */
    await page.goto(`${fixture.base}/governance`);
    const auditTab = page.getByRole('tab', { name: 'Audit log', exact: true });
    await expect(auditTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('approve_order')).toBeVisible();
    await expect(page.getByText('reopen_item')).toBeVisible();
    // Audit never leaks changed field values, only field names
    await expect(page.getByText('secret-note-value')).toHaveCount(0);

    // Filter Audit log by Who
    await page.getByLabel('Who').fill('bob@example.test');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(page.getByText('reopen_item')).toBeVisible();
    await expect(page.getByText('approve_order')).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByText('approve_order')).toBeVisible();

    // Keyboard tablist navigation: ArrowRight -> Authority, End -> Accounts, Home -> Audit log
    await auditTab.focus();
    await page.keyboard.press('ArrowRight');
    const authorityTab = page.getByRole('tab', { name: 'Authority', exact: true });
    await expect(authorityTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText(/checked against authority\.lock/i)).toBeVisible();
    await expect(page.getByText('Role clerk').first()).toBeVisible();

    await authorityTab.focus();
    await page.keyboard.press('End');
    const accountsTab = page.getByRole('tab', { name: 'Accounts', exact: true });
    await expect(accountsTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('alice@example.test').first()).toBeVisible();
    await expect(page.getByText('bob@example.test').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Change roles' })).toHaveAttribute('href', '/tools/_mistri/apps#manage=depot');

    await accountsTab.focus();
    await page.keyboard.press('Home');
    await expect(auditTab).toHaveAttribute('aria-selected', 'true');
    await assertNoOverflow('Governance');

    /* ---- 6. Zero browser console errors & zero uncaught page errors ---- */
    // Note: the intentional 409 revision_conflict test above may log a network 409 in Chromium console;
    // filter only non-409 console errors and assert zero uncaught page errors.
    const unexpectedConsoleErrors = consoleErrors.filter((msg) => !/409\s*\(Conflict\)|status of 409/i.test(msg));
    expect(unexpectedConsoleErrors, `unexpected console errors: ${unexpectedConsoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
  } finally {
    await fixture.close();
  }
});
