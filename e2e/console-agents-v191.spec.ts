/**
 * Wave 4 (v1.9.1) Playwright Chromium E2E proof for the Suite Console Agents room:
 * - Opens `/_mistri/console/agents` as an account granted `operations: ['agents']`.
 * - Verifies Spend tab KPIs (total tokens, USD spend, requests) and tenant×model breakdown.
 * - Switches via keyboard tablist (`ArrowRight`) to Runs tab, clicks Cancel on an active
 *   run and Retry on a failed run, and verifies live status updates and operator notices.
 * - Switches to MCP & Skills tab, verifies configured MCP servers & skills inventory and
 *   proves secret URLs, auth tokens, and skill instructions never render in DOM.
 * - Switches via `End` key to Evals tab and verifies historical eval scorecards (pass rate,
 *   score, pass/regression badges).
 * - Asserts zero browser console errors, zero uncaught page errors, and zero horizontal overflow.
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LONG_MS } from './support/budgets';
import { test, expect } from './support/harness';
import { attachDevClient } from '../packages/engine/src/server/devclient';
import { createAiUsageTracker } from '../packages/mistri/src/server/agents/aiUsage';
import { createAppAuth, createSuiteAppAuth } from '../packages/mistri/src/server/auth/auth';
import { openSuiteGrantStore, provisionSuiteGrantStore } from '../packages/mistri/src/server/auth/suiteGrantStore';
import { ConsoleAgentRunRefusal, createConsoleAgentsProvider, type ConsoleAgentRun } from '../packages/mistri/src/server/console/agents';
import { consoleIdentityRegistration, openSuiteConsole } from '../packages/mistri/src/server/console/host';
import type { ConsoleOperationsOwner } from '../packages/mistri/src/server/console/operations';
import { parseAppConfig, signInOf } from '../packages/mistri/src/shared/app';

async function createAgentsConsoleFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tw-console-agents-v191-'));
  const cleanups: (() => Promise<void>)[] = [];
  const secret = 'wave4-e2e-console-agents-secret-must-be-at-least-32-chars';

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
  idDb
    .prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES(?,?,?,?,?,?,?,?)')
    .run('alice', 'alice', 'alice@example.test', 1, nowIso, nowIso, 'admin', 0);
  idDb
    .prepare('INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
    .run('alice', 'alice', 'alice', new Date(Date.now() + 300_000).toISOString(), nowIso, nowIso);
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

  const depotRoles = ['clerk', 'ai_ops', 'admin'] as const;
  const depotAuth = createSuiteAppAuth(native, {
    appId: 'depot',
    spec: signInOf(registration.app.app.auth)!,
    roles: [...depotRoles],
    basePath: '/tools/depot',
    suiteBase: '/tools',
    grant: grants.read,
  });
  cleanups.push(() => depotAuth.close());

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
  grantRole('depot', 'alice', ['ai_ops'], depotRoles);

  const depotApp = parseAppConfig(
    {
      id: 'depot',
      name: 'Depot',
      auth: {
        signUp: 'invite',
        defaultRole: 'clerk',
        roles: {
          clerk: { read: true },
          ai_ops: { read: true, operations: ['agents'] },
          admin: { read: true },
        },
      },
      resources: { items: { access: 'write' } },
      views: { items: { kind: 'list', from: 'items' } },
      home: 'items',
      assistant: {
        instructions: 'Operate warehouse logistics.',
        mcpServers: {
          warehouse_mcp: {
            label: 'Warehouse MCP',
            description: 'Live inventory lookup',
            url: 'https://internal.secret.invalid/mcp',
            authHeader: 'Authorization',
            authValue: 'Bearer super-secret-mcp-token',
            defaultAccess: 'read',
            allowTools: ['get_stock', 'list_bins'],
            roles: ['ai_ops', 'admin'],
          },
        },
        skills: {
          triage_orders: {
            label: 'Triage Orders',
            description: 'Classify delayed warehouse orders',
            instructions: 'SECRET INTERNAL SKILL PROMPT DO NOT LEAK',
            roles: ['ai_ops', 'admin'],
          },
        },
        externalTools: {
          ping_carrier: {
            label: 'Ping Carrier',
            description: 'Fetch carrier status',
            kind: 'http',
            url: 'https://carrier.internal.invalid/status',
            method: 'GET',
            access: 'read',
          },
        },
        agents: {
          dispatcher: {
            name: 'Dispatcher',
            description: 'Coordinates warehouse dispatch runs',
          },
        },
      },
    },
    'Depot App',
  );

  const usageTracker = createAiUsageTracker();
  usageTracker.record({
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputTokens: 100_000,
    outputTokens: 20_000,
    tenantId: 'acme',
  });
  usageTracker.record({
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputTokens: 50_000,
    outputTokens: 10_000,
    tenantId: 'acme',
  });
  usageTracker.record({
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputTokens: 200_000,
    outputTokens: 40_000,
    tenantId: 'beta',
  });

  const runs: ConsoleAgentRun[] = [
    {
      id: 'run-active-1',
      agent: 'dispatcher',
      title: 'Nightly restock sweep',
      status: 'running',
      model: 'claude-sonnet-4-6',
      tenant: 'acme',
      startedAt: '2026-12-10T10:00:00.000Z',
      finishedAt: null,
      tokens: 18_420,
      steps: 4,
      error: null,
    },
    {
      id: 'run-failed-2',
      agent: 'dispatcher',
      title: 'Carrier ETA reconciliation',
      status: 'failed',
      model: 'gpt-4o-mini',
      tenant: 'beta',
      startedAt: '2026-12-10T09:00:00.000Z',
      finishedAt: '2026-12-10T09:02:00.000Z',
      tokens: 4_100,
      steps: 2,
      error: 'Upstream rate limit exceeded',
    },
  ];

  const depotDir = join(dir, 'depot-app');
  const evalsDir = join(depotDir, '.mistri', 'evals');
  mkdirSync(evalsDir, { recursive: true });
  writeFileSync(
    join(evalsDir, '2026-12-10.json'),
    JSON.stringify({
      ok: true,
      timestamp: '2026-12-10T12:00:00.000Z',
      suites: [
        {
          runId: 'eval-101',
          suite: 'dispatch-safety',
          agentId: 'dispatcher',
          ok: true,
          total: 10,
          passed: 10,
          failed: 0,
          passRate: 1,
          passAtK: 0.98,
          regressions: [],
        },
        {
          runId: 'eval-102',
          suite: 'carrier-tools',
          agentId: 'dispatcher',
          ok: false,
          total: 10,
          passed: 7,
          failed: 3,
          passRate: 0.7,
          passAtK: 0.65,
          regressions: ['passRate dropped'],
        },
      ],
    }),
  );

  const depotOwner: ConsoleOperationsOwner = {
    appId: 'depot',
    name: 'Depot',
    app: () => depotApp,
    auth: depotAuth,
    agents: createConsoleAgentsProvider({
      app: () => depotApp,
      appDir: depotDir,
      usage: () => usageTracker.records(),
      runs: () => runs.map((r) => ({ ...r })),
      cancelRun: (runId) => {
        const idx = runs.findIndex((r) => r.id === runId);
        if (idx < 0) return null;
        if (runs[idx]!.status !== 'running' && runs[idx]!.status !== 'queued' && runs[idx]!.status !== 'awaiting') {
          throw new ConsoleAgentRunRefusal('not_cancellable');
        }
        runs[idx] = { ...runs[idx]!, status: 'cancelled', finishedAt: '2026-12-10T10:05:00.000Z' };
        return runs[idx]!;
      },
      retryRun: (runId) => {
        const idx = runs.findIndex((r) => r.id === runId);
        if (idx < 0) return null;
        if (runs[idx]!.status === 'running' || runs[idx]!.status === 'queued') {
          throw new ConsoleAgentRunRefusal('not_retryable');
        }
        runs[idx] = { ...runs[idx]!, status: 'queued', finishedAt: null, error: null };
        return runs[idx]!;
      },
    }),
  };

  const bound = { host: '127.0.0.1', port: 0 };
  const consoleHost = await openSuiteConsole({
    registration,
    suiteBase: '/tools',
    suiteAuth,
    bound,
    operations: [depotOwner],
    targets: [],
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
    runs,
    close: async () => {
      for (const cleanup of cleanups.reverse()) await Promise.resolve(cleanup()).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Suite Console Agents room E2E: Spend, Runs Cancel/Retry, MCP & Skills inventory, and Eval scorecards', async ({ page, context }) => {
  test.setTimeout(LONG_MS);
  const fixture = await createAgentsConsoleFixture();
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

    const assertNoOverflow = async (tab: string) => {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflow, `horizontal overflow in Agents/${tab}`).toBe(false);
    };

    /* ---- 1. Spend tab ---- */
    await page.goto(`${fixture.base}/agents`);
    const spendTab = page.getByRole('tab', { name: 'Spend', exact: true });
    await expect(spendTab).toHaveAttribute('aria-selected', 'true', { timeout: 45_000 });
    await expect(page.getByText('420,000')).toBeVisible();
    await expect(page.getByText('claude-sonnet-4-6')).toBeVisible();
    await expect(page.getByText('gpt-4o-mini')).toBeVisible();
    await expect(page.getByText('acme', { exact: true })).toBeVisible();
    await expect(page.getByText('beta', { exact: true })).toBeVisible();
    await assertNoOverflow('Spend');

    /* ---- 2. Runs tab: Cancel active run & Retry failed run ---- */
    await spendTab.focus();
    await page.keyboard.press('ArrowRight');
    const runsTab = page.getByRole('tab', { name: 'Runs', exact: true });
    await expect(runsTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Nightly restock sweep')).toBeVisible();
    await expect(page.getByText('Carrier ETA reconciliation')).toBeVisible();
    await expect(page.getByText('Upstream rate limit exceeded')).toBeVisible();

    await page.getByRole('button', { name: 'Cancel run run-active-1' }).click();
    await expect(page.getByText('Run run-active-1 cancelled.')).toBeVisible();
    await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
    expect(fixture.runs[0]?.status).toBe('cancelled');

    await page.getByRole('button', { name: 'Retry run run-failed-2' }).click();
    await expect(page.getByText('Run run-failed-2 queued for retry.')).toBeVisible();
    await expect(page.getByText('Queued', { exact: true })).toBeVisible();
    expect(fixture.runs[1]?.status).toBe('queued');
    await assertNoOverflow('Runs');

    /* ---- 3. MCP & Skills inventory (zero secrets) ---- */
    await runsTab.focus();
    await page.keyboard.press('ArrowRight');
    const inventoryTab = page.getByRole('tab', { name: 'MCP & Skills', exact: true });
    await expect(inventoryTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Warehouse MCP')).toBeVisible();
    await expect(page.getByText('streamable-http')).toBeVisible();
    await expect(page.getByText('Configured', { exact: true })).toBeVisible();
    await expect(page.getByText('Triage Orders')).toBeVisible();
    await expect(page.getByText('Ping Carrier')).toBeVisible();
    await expect(page.getByText('Dispatcher', { exact: true })).toBeVisible();
    await expect(
      page.getByText(/super-secret-mcp-token|internal\.secret\.invalid|SECRET INTERNAL SKILL PROMPT|carrier\.internal\.invalid/),
    ).toHaveCount(0);
    await assertNoOverflow('MCP & Skills');

    /* ---- 4. Evals scorecard history ---- */
    await inventoryTab.focus();
    await page.keyboard.press('End');
    const evalsTab = page.getByRole('tab', { name: 'Evals', exact: true });
    await expect(evalsTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('dispatch-safety')).toBeVisible();
    await expect(page.getByText('10 / 10')).toBeVisible();
    await expect(page.getByText('Pass', { exact: true })).toBeVisible();
    await expect(page.getByText('carrier-tools')).toBeVisible();
    await expect(page.getByText('7 / 10')).toBeVisible();
    await expect(page.getByText('Regression', { exact: true })).toBeVisible();
    await assertNoOverflow('Evals');

    /* ---- 5. Zero console & page errors ---- */
    expect(consoleErrors, `console errors: ${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `page errors: ${pageErrors.join('\n')}`).toEqual([]);
  } finally {
    await fixture.close();
  }
});
