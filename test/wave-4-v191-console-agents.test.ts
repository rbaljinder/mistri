/**
 * Wave 4 (v1.9.1) — Suite Console AI & Agents Room tests:
 * - Authorization gate: `operations: ['agents']` grant OR App `admin` role, strictly
 *   scoped per App via that App's own session projection (never Console `admitted` alone),
 *   with cross-App isolation and revocation checks.
 * - Token & USD spend aggregation by App, tenant, and model via `AiUsageTracker`.
 * - Active & recent background runs monitor with `POST .../cancel` and `POST .../retry`
 *   mutations guarded by CSRF/Origin fence, `x-mistri-account`, and double authz check.
 * - Configured MCP servers & skills inventory (verifying secrets/URLs/instructions never leak).
 * - Historical eval scorecards read from `.mistri/evals/*.json` and provider hooks.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { createAiUsageTracker } from '../packages/mistri/src/server/agents/aiUsage.js';
import {
  aggregateAiUsageRecords,
  ConsoleAgentRunRefusal,
  createConsoleAgentsProvider,
  type ConsoleAgentRun,
  type ConsoleEvalScorecard,
} from '../packages/mistri/src/server/console/agents.js';
import { consoleHostFixture } from './fixtures/consoleHost.js';

function makeApps() {
  const depot = parseAppConfig(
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
        instructions: 'Help operate Depot.',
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

  const ledger = parseAppConfig(
    {
      id: 'ledger',
      name: 'Ledger',
      auth: {
        signUp: 'invite',
        defaultRole: 'clerk',
        roles: {
          clerk: { read: true },
          ai_ops: { read: true, operations: ['agents'] },
          admin: { read: true },
        },
      },
      resources: { entries: {} },
      views: { entries: { kind: 'list', from: 'entries' } },
      home: 'entries',
    },
    'Ledger App',
  );

  return { depot, ledger };
}

async function setup(t: Parameters<typeof consoleHostFixture>[0]) {
  const { depot, ledger } = makeApps();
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

  const depotRuns: ConsoleAgentRun[] = [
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
    {
      id: 'run-done-3',
      agent: 'dispatcher',
      title: 'Daily inventory digest',
      status: 'completed',
      model: 'claude-sonnet-4-6',
      tenant: 'acme',
      startedAt: '2026-12-10T08:00:00.000Z',
      finishedAt: '2026-12-10T08:01:30.000Z',
      tokens: 9_800,
      steps: 3,
      error: null,
    },
  ];

  const auditActions: Array<{ action: 'cancel' | 'retry'; runId: string; operatorId: string }> = [];

  const f = await consoleHostFixture(t, false, 0, async ({ auth, dir }) => {
    const depotDir = join(dir, 'depot-app');
    const evalsDir = join(depotDir, '.mistri', 'evals');
    mkdirSync(evalsDir, { recursive: true });
    writeFileSync(
      join(evalsDir, '2026-12-10-eval-run.json'),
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
            totalCostUsd: 0.042,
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
            totalCostUsd: 0.031,
            regressions: ['passRate dropped below 0.9'],
          },
        ],
      }),
    );

    const ledgerEvals: ConsoleEvalScorecard[] = [
      {
        runId: 'ledger-eval-1',
        timestamp: '2026-12-10T11:00:00.000Z',
        suite: 'ledger-reconcile',
        passRate: 1,
        passed: 5,
        total: 5,
        avgScore: 1,
        regression: false,
      },
    ];

    return [
      {
        appId: 'depot',
        name: 'Depot',
        app: () => depot,
        auth: auth('depot', ['clerk', 'ai_ops', 'admin']),
        agents: createConsoleAgentsProvider({
          app: () => depot,
          appDir: depotDir,
          usage: () => usageTracker.records(),
          runs: () => depotRuns.map((r) => ({ ...r })),
          cancelRun: (runId, operatorId) => {
            const idx = depotRuns.findIndex((r) => r.id === runId);
            if (idx < 0) return null;
            const current = depotRuns[idx]!;
            if (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled') {
              throw new ConsoleAgentRunRefusal('not_cancellable');
            }
            auditActions.push({ action: 'cancel', runId, operatorId });
            const next: ConsoleAgentRun = {
              ...current,
              status: 'cancelled',
              finishedAt: '2026-12-10T10:05:00.000Z',
            };
            depotRuns[idx] = next;
            return next;
          },
          retryRun: (runId, operatorId) => {
            const idx = depotRuns.findIndex((r) => r.id === runId);
            if (idx < 0) return null;
            const current = depotRuns[idx]!;
            if (current.status === 'running' || current.status === 'queued') {
              throw new ConsoleAgentRunRefusal('not_retryable');
            }
            auditActions.push({ action: 'retry', runId, operatorId });
            const next: ConsoleAgentRun = {
              ...current,
              status: 'queued',
              finishedAt: null,
              error: null,
            };
            depotRuns[idx] = next;
            return next;
          },
        }),
      },
      {
        appId: 'ledger',
        name: 'Ledger',
        app: () => ledger,
        auth: auth('ledger', ['clerk', 'ai_ops', 'admin']),
        agents: {
          spend: () => aggregateAiUsageRecords([]),
          runs: () => [],
          inventory: () => ({ mcpServers: [], skills: [] }),
          evals: () => ledgerEvals,
        },
      },
    ];
  });

  f.consoleHost.start();
  f.grant('mistri-console', ['admitted']);
  return { f, depotRuns, auditActions, usageTracker };
}

const post = (
  f: Awaited<ReturnType<typeof setup>>['f'],
  path: string,
  body: unknown,
  account = 'alice',
  extraHeaders: Record<string, string> = {},
) => f.call(path, body, account, { 'x-mistri-account': account, ...extraHeaders });

test('Agents room authz: ungranted user is refused, operations:["agents"] and admin succeed, cross-app isolation holds', async (t) => {
  const { f } = await setup(t);

  // Console admitted alone grants access to NO App.
  const emptyList = await f.call('/api/console/agents/apps');
  assert.equal(emptyList.response.status, 200);
  assert.deepEqual(emptyList.json().apps, []);
  for (const path of [
    '/api/console/agents/apps/depot/overview',
    '/api/console/agents/apps/depot/spend',
    '/api/console/agents/apps/depot/runs',
    '/api/console/agents/apps/depot/inventory',
    '/api/console/agents/apps/depot/evals',
  ]) {
    const res = await f.call(path);
    assert.equal(res.response.status, 403, path);
    assert.equal(res.json().code, 'not_granted');
  }

  // Non-agents App role (clerk) still gets nothing.
  f.grant('depot', ['clerk']);
  assert.deepEqual((await f.call('/api/console/agents/apps')).json().apps, []);
  assert.equal((await f.call('/api/console/agents/apps/depot/overview')).response.status, 403);

  // App role with `operations: ['agents']` succeeds on depot, never on ledger.
  f.grant('depot', ['ai_ops']);
  const aiOpsApps = (await f.call('/api/console/agents/apps')).json().apps;
  assert.deepEqual(
    aiOpsApps.map((a: { id: string }) => a.id),
    ['depot'],
  );
  assert.equal((await f.call('/api/console/agents/apps/depot/overview')).response.status, 200);
  assert.equal((await f.call('/api/console/agents/apps/ledger/overview')).response.status, 403);
  assert.equal((await f.call('/api/console/agents/apps/ledger/overview')).json().code, 'not_granted');
  assert.equal((await f.call('/api/console/agents/apps/unknown/overview')).response.status, 403);
  assert.equal((await f.call('/api/console/agents/apps/unknown/overview')).json().code, 'not_granted');

  // App `admin` role succeeds on ledger without needing explicit `operations: ['agents']`.
  f.grant('ledger', ['admin']);
  const bothApps = (await f.call('/api/console/agents/apps')).json().apps;
  assert.deepEqual(
    bothApps.map((a: { id: string }) => a.id),
    ['depot', 'ledger'],
  );
  const ledgerEvals = await f.call('/api/console/agents/apps/ledger/evals');
  assert.equal(ledgerEvals.response.status, 200);
  assert.equal(ledgerEvals.json().evals[0].suite, 'ledger-reconcile');

  // Bob holds no grants and is refused.
  assert.equal((await f.call('/api/console/agents/apps/depot/overview', undefined, 'bob')).response.status, 403);

  // Revoking Console admission gates the whole room.
  f.grant('mistri-console', []);
  assert.equal((await f.call('/api/console/agents/apps')).response.status, 403);
});

test('Agents room spend aggregation, MCP/skills zero-secret inventory, and eval scorecards', async (t) => {
  const { f } = await setup(t);
  f.grant('depot', ['ai_ops']);

  const res = await f.call('/api/console/agents/apps/depot/overview');
  assert.equal(res.response.status, 200, res.text);
  const body = res.json();

  // Spend aggregation by App, tenant, and model
  assert.equal(body.spend.totalRequests, 3);
  assert.equal(body.spend.totalInputTokens, 350_000);
  assert.equal(body.spend.totalOutputTokens, 70_000);
  assert.equal(body.spend.totalTokens, 420_000);
  assert.ok(body.spend.totalCostUsd > 0.9 && body.spend.totalCostUsd < 1.0, `unexpected totalCostUsd=${body.spend.totalCostUsd}`);
  assert.equal(body.spend.byTenant.length, 2);
  assert.equal(body.spend.byModel.length, 2);
  assert.equal(body.spend.breakdown.length, 2);
  const acmeRow = body.spend.breakdown.find((r: { tenant: string }) => r.tenant === 'acme');
  assert.equal(acmeRow.model, 'claude-sonnet-4-6');
  assert.equal(acmeRow.requests, 2);
  assert.equal(acmeRow.totalTokens, 180_000);
  const betaRow = body.spend.breakdown.find((r: { tenant: string }) => r.tenant === 'beta');
  assert.equal(betaRow.model, 'gpt-4o-mini');
  assert.equal(betaRow.requests, 1);
  assert.equal(betaRow.totalTokens, 240_000);

  // MCP servers & skills inventory (never leaks URLs, auth headers/tokens, or skill instructions)
  assert.equal(body.inventory.mcpServers.length, 1);
  assert.deepEqual(body.inventory.mcpServers[0], {
    id: 'warehouse_mcp',
    name: 'Warehouse MCP',
    transport: 'streamable-http',
    status: 'configured',
    toolCount: 2,
    defaultAccess: 'read',
    description: 'Live inventory lookup',
  });
  assert.equal(body.inventory.skills.length, 3);
  assert.ok(body.inventory.skills.some((s: { id: string; kind: string }) => s.id === 'triage_orders' && s.kind === 'skill'));
  assert.ok(body.inventory.skills.some((s: { id: string; kind: string }) => s.id === 'ping_carrier' && s.kind === 'tool'));
  assert.ok(body.inventory.skills.some((s: { id: string; kind: string }) => s.id === 'dispatcher' && s.kind === 'agent'));
  assert.doesNotMatch(res.text, /super-secret-mcp-token|internal\.secret\.invalid|SECRET INTERNAL SKILL PROMPT|carrier\.internal\.invalid/);

  // Eval scorecards read from `.mistri/evals/*.json`
  assert.equal(body.evals.length, 2);
  const safety = body.evals.find((e: { suite: string }) => e.suite === 'dispatch-safety');
  assert.equal(safety.passRate, 1);
  assert.equal(safety.passed, 10);
  assert.equal(safety.total, 10);
  assert.equal(safety.avgScore, 0.98);
  assert.equal(safety.regression, false);
  const carrier = body.evals.find((e: { suite: string }) => e.suite === 'carrier-tools');
  assert.equal(carrier.passRate, 0.7);
  assert.equal(carrier.regression, true);
});

test('Agents room background runs cancel and retry enforce CSRF/account fence, authz, and state transitions', async (t) => {
  const { f, auditActions } = await setup(t);
  f.grant('depot', ['ai_ops']);

  // Listing runs succeeds
  const listed = await f.call('/api/console/agents/apps/depot/runs');
  assert.equal(listed.response.status, 200);
  assert.equal(listed.json().runs.length, 3);

  // Missing x-mistri-account header is refused (409)
  const noHeader = await f.call('/api/console/agents/apps/depot/runs/run-active-1/cancel', {});
  assert.equal(noHeader.response.status, 409);
  assert.equal(noHeader.json().code, 'account_changed');

  // Cross-origin CSRF attempt is blocked (403)
  const crossOrigin = await post(f, '/api/console/agents/apps/depot/runs/run-active-1/cancel', {}, 'alice', {
    origin: 'https://evil.example',
  });
  assert.equal(crossOrigin.response.status, 403);

  // GET on mutation route is refused (405)
  assert.equal((await f.call('/api/console/agents/apps/depot/runs/run-active-1/cancel')).response.status, 405);

  // Invalid body or runId is refused (400)
  assert.equal((await post(f, '/api/console/agents/apps/depot/runs/run-active-1/cancel', [])).response.status, 400);
  assert.equal((await post(f, '/api/console/agents/apps/depot/runs/bad%20id/cancel', {})).response.status, 400);

  // Cancel active run succeeds and records operator
  const cancelled = await post(f, '/api/console/agents/apps/depot/runs/run-active-1/cancel', {});
  assert.equal(cancelled.response.status, 200, cancelled.text);
  assert.equal(cancelled.json().run.status, 'cancelled');
  assert.deepEqual(auditActions.at(-1), { action: 'cancel', runId: 'run-active-1', operatorId: 'alice' });

  // Cancelling again returns 409 not_cancellable
  const cancelAgain = await post(f, '/api/console/agents/apps/depot/runs/run-active-1/cancel', {});
  assert.equal(cancelAgain.response.status, 409);
  assert.equal(cancelAgain.json().code, 'not_cancellable');

  // Retry failed run succeeds and clears error
  const retried = await post(f, '/api/console/agents/apps/depot/runs/run-failed-2/retry', {});
  assert.equal(retried.response.status, 200, retried.text);
  assert.equal(retried.json().run.status, 'queued');
  assert.equal(retried.json().run.error, null);
  assert.deepEqual(auditActions.at(-1), { action: 'retry', runId: 'run-failed-2', operatorId: 'alice' });

  // Retrying an already queued run returns 409 not_retryable
  const retryAgain = await post(f, '/api/console/agents/apps/depot/runs/run-failed-2/retry', {});
  assert.equal(retryAgain.response.status, 409);
  assert.equal(retryAgain.json().code, 'not_retryable');

  // Unknown run returns 404 not_found
  const missing = await post(f, '/api/console/agents/apps/depot/runs/does-not-exist/cancel', {});
  assert.equal(missing.response.status, 404);
  assert.equal(missing.json().code, 'not_found');

  // Revoked grant blocks subsequent mutations
  f.grant('depot', ['clerk']);
  const revoked = await post(f, '/api/console/agents/apps/depot/runs/run-done-3/retry', {});
  assert.equal(revoked.response.status, 403);
  assert.equal(revoked.json().code, 'not_granted');
});
