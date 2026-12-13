/**
 * Wave 5 (v1.15.0) — Autonomous AI Ops v2 & Observe Depth:
 * 1. Durable human-in-the-loop `w.waitForApproval(name, options)` checkpoints:
 *    - suspends cleanly with `onApprovalRequested` fired once,
 *    - wakes and returns `ApprovalDecision` on `resolveWorkflowApproval(...)`,
 *    - replays deterministically without re-executing prior steps,
 *    - supports rejection (`approved: false`) and timeout (`null`),
 *    - static `probeWorkflow` accepts valid calls and flags empty titles / bad timeouts.
 * 2. Correlated `gen_ai.chat` + `gen_ai.tool` OpenTelemetry spans in `continueTurn`:
 *    - records OTel `gen_ai.usage.*`, `gen_ai.usage.cost_usd`, and `gen_ai.response.finish_reason`,
 *    - nests child `gen_ai.tool <name>` and inner DB/tool spans under one shared `traceId`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { addSink, inSpan, type SpanRecord } from '../packages/engine/src/adapters/telemetry/trace.js';
import { openSqliteAssistant, provisionSqliteAssistant } from '../packages/mistri/src/adapters/assistant/sqliteAssistant.js';
import { continueTurn } from '../packages/mistri/src/server/assistant/assistantTurn.js';
import type { AssistantModel } from '../packages/mistri/src/server/assistant/assistantModel.js';
import type { ToolSession } from '../packages/mistri/src/server/assistant/assistantTools.js';
import { defineEvent } from '../packages/mistri/src/server/commands/businessEvents.js';
import { number, shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { createWorkflowDriver } from '../packages/mistri/src/server/testing/workflows.js';
import { defineWorkflow, type ApprovalDecision, type WorkflowApi } from '../packages/mistri/src/server/workflows.js';
import type { ApprovalRequest } from '../packages/mistri/src/server/workflows/workflowEngine.js';
import { capturedWorkflows, defineWorkflows } from '../packages/mistri/src/server/workflows/workflowModule.js';
import { probeWorkflow } from '../packages/mistri/src/server/workflows/workflowProbe.js';

const ExpenseRequested = defineEvent('expense.requested', shape({ id: text(), amount: number() }));

describe('Wave 5 — durable w.waitForApproval checkpoints', () => {
  const drivers: Awaited<ReturnType<typeof createWorkflowDriver>>[] = [];
  after(async () => {
    for (const driver of drivers) await driver.close();
  });

  const expenseWorkflow = defineWorkflow({
    runAs: 'finance-bot',
    start: { event: ExpenseRequested, key: (e) => e.id },
    async run(w: WorkflowApi, start) {
      await w.run('prepare', 'prepareExpense', { target: start.id });
      const decision: ApprovalDecision | null = await w.waitForApproval('manager-approval', {
        title: `Approve expense ${start.id}`,
        summary: `Amount: $${start.amount}`,
        reviewers: ['finance-manager'],
        payload: { id: start.id, amount: start.amount },
        timeout: '2 days',
      });
      if (decision === null) return w.run('expire', 'expireExpense', { target: start.id });
      if (decision.approved) {
        return w.run('disburse', 'disburseExpense', { target: start.id, input: { by: decision.actor, note: decision.note } });
      }
      return w.run('reject', 'rejectExpense', { target: start.id, input: { by: decision.actor, note: decision.note } });
    },
  });

  test('suspends on waitForApproval, fires onApprovalRequested once, and resumes cleanly on approval', async () => {
    const requests: ApprovalRequest[] = [];
    const disbursed: unknown[] = [];
    const driver = await createWorkflowDriver({
      workflow: { expense: expenseWorkflow },
      commands: {
        prepareExpense: () => ({ prepared: true }),
        disburseExpense: ({ input }) => {
          disbursed.push(input);
          return { disbursed: true };
        },
        rejectExpense: () => ({ rejected: true }),
        expireExpense: () => ({ expired: true }),
      },
      onApprovalRequested: (req) => {
        requests.push(req);
      },
    });
    drivers.push(driver);

    await driver.emit(ExpenseRequested, { id: 'EXP-1', amount: 4200 });
    const [waiting] = await driver.instances();
    assert.ok(waiting);
    assert.equal(waiting.state, 'waiting');
    assert.equal(waiting.currentStep, 'manager-approval');
    assert.equal(driver.executed('prepareExpense'), 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.title, 'Approve expense EXP-1');
    assert.deepEqual(requests[0]!.reviewers, ['finance-manager']);

    // An approval for a different instance does not wake EXP-1 or re-fire onApprovalRequested.
    await driver.approve('other-instance', 'manager-approval', { approved: true, actor: 'alice@example.test' });
    assert.equal((await driver.instances())[0]!.state, 'waiting');
    assert.equal(requests.length, 1);

    // Approving EXP-1 wakes it, runs disburseExpense once, and does not re-run prepareExpense.
    await driver.approve(waiting.id, 'manager-approval', {
      approved: true,
      actor: 'cfo@example.test',
      note: 'Looks good',
    });
    const [done] = await driver.instances();
    assert.equal(done!.state, 'completed');
    assert.equal(driver.executed('prepareExpense'), 1);
    assert.equal(driver.executed('disburseExpense'), 1);
    assert.equal(driver.executed('rejectExpense'), 0);
    assert.deepEqual(disbursed, [{ by: 'cfo@example.test', note: 'Looks good' }]);
  });

  test('routes to rejection branch when decision.approved is false', async () => {
    const driver = await createWorkflowDriver({
      workflow: { expense: expenseWorkflow },
      commands: {
        prepareExpense: () => ({ prepared: true }),
        disburseExpense: () => ({ disbursed: true }),
        rejectExpense: () => ({ rejected: true }),
        expireExpense: () => ({ expired: true }),
      },
    });
    drivers.push(driver);

    await driver.emit(ExpenseRequested, { id: 'EXP-2', amount: 9900 });
    const [waiting] = await driver.instances();
    assert.equal(waiting!.state, 'waiting');

    await driver.approve(waiting!.id, 'manager-approval', {
      approved: false,
      actor: 'cfo@example.test',
      note: 'Over quarterly budget',
    });
    const [done] = await driver.instances();
    assert.equal(done!.state, 'completed');
    assert.equal(driver.executed('rejectExpense'), 1);
    assert.equal(driver.executed('disburseExpense'), 0);
  });

  test('resolves to null when approval timeout expires without a decision', async () => {
    const driver = await createWorkflowDriver({
      workflow: { expense: expenseWorkflow },
      commands: {
        prepareExpense: () => ({ prepared: true }),
        disburseExpense: () => ({ disbursed: true }),
        rejectExpense: () => ({ rejected: true }),
        expireExpense: () => ({ expired: true }),
      },
    });
    drivers.push(driver);

    await driver.emit(ExpenseRequested, { id: 'EXP-3', amount: 1500 });
    assert.equal((await driver.instances())[0]!.state, 'waiting');

    await driver.advance(24 * 3_600_000);
    assert.equal((await driver.instances())[0]!.state, 'waiting', 'does not expire before timeout');

    await driver.advance(24 * 3_600_000);
    assert.equal((await driver.instances())[0]!.state, 'completed');
    assert.equal(driver.executed('expireExpense'), 1);
    assert.equal(driver.executed('disburseExpense'), 0);
  });

  test('probeWorkflow validates waitForApproval title and timeout statically', async () => {
    const [valid] = capturedWorkflows(defineWorkflows({ expense: expenseWorkflow }));
    const goodProbe = await probeWorkflow(valid!);
    assert.equal(goodProbe.problems.length, 0);
    assert.ok(goodProbe.steps.some((step) => step.name === 'manager-approval' && step.kind === 'waitFor'));

    const broken = defineWorkflow({
      runAs: 'finance-bot',
      start: { event: ExpenseRequested, key: (e) => e.id },
      async run(w: WorkflowApi) {
        await w.waitForApproval('bad-approval', { title: '   ', timeout: 'not a duration' as never });
      },
    });
    const [badCaptured] = capturedWorkflows(defineWorkflows({ broken }));
    const badProbe = await probeWorkflow(badCaptured!);
    assert.ok(badProbe.problems.some((p) => p.includes('non-empty title')));
    assert.ok(badProbe.problems.some((p) => p.includes('bad-approval')));
  });
});

describe('Wave 5 — correlated gen_ai.chat and gen_ai.tool telemetry spans', () => {
  test('continueTurn emits gen_ai.chat with token/cost attributes and child gen_ai.tool under one traceId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5-ai-trace-'));
    const dbPath = join(dir, 'assistant.db');
    const db = new DatabaseSync(dbPath);
    db.close();
    provisionSqliteAssistant(dbPath);
    const store = openSqliteAssistant(dbPath);
    const spans: SpanRecord[] = [];
    const removeSink = addSink({
      onEnd(span) {
        spans.push(span);
      },
    });

    try {
      const owner = { app: 'clinic', tenant: '', account: 'user-1' };
      const nowIso = new Date().toISOString();
      const convo = await store.create(owner, 'Revenue check', nowIso);
      await store.append(owner, convo.id, [{ kind: 'person', body: { text: 'How many visits today?' } }], 'idle', nowIso);

      let callIndex = 0;
      const model: AssistantModel = {
        async stream(_req, on) {
          callIndex++;
          if (callIndex === 1) {
            return {
              content: [{ type: 'tool_use', id: 'tu-1', name: 'show', input: { kind: 'figure', label: 'Visits', value: 12 } }],
              stopReason: 'tool_use',
              usage: { input: 1000, output: 120, cacheRead: 250, cacheWrite: 50 },
            };
          }
          if (typeof on === 'function') on('There are 12 visits today.');
          else on.onText('There are 12 visits today.');
          return {
            content: [{ type: 'text', text: 'There are 12 visits today.' }],
            stopReason: 'end_turn',
            usage: { input: 1200, output: 80, cacheRead: 300, cacheWrite: 0 },
          };
        },
      };

      const assistant = {
        model: 'claude-sonnet-4-5',
        limits: { steps: 4, tokensPerTurn: 100_000, tokensPerPersonPerDay: 500_000 },
        write: 'propose',
      } as const;

      const session: ToolSession = {
        assistant,
        catalog: { resources: [], actions: [], views: [], routes: [], prompts: [] },
        loopback: async () => ({ status: 200, body: {} }),
        signal: new AbortController().signal,
      } as unknown as ToolSession;

      const rootTraceId = await inSpan('POST /api/assistant', { kind: 'server' }, async (rootSpan) => {
        const state = await continueTurn({
          store,
          owner,
          conversation: convo.id,
          model,
          assistant: assistant as never,
          system: 'You are helpful.',
          tools: [],
          session,
          emit: () => {},
        });
        assert.equal(state, 'idle');
        return rootSpan.traceId;
      });

      const chatSpans = spans.filter((s) => s.name === 'gen_ai.chat claude-sonnet-4-5');
      const toolSpans = spans.filter((s) => s.name === 'gen_ai.tool show');
      assert.equal(chatSpans.length, 2);
      assert.equal(toolSpans.length, 1);

      for (const s of [...chatSpans, ...toolSpans]) {
        assert.equal(s.traceId, rootTraceId, `span ${s.name} must share the request traceId`);
      }

      const firstChat = chatSpans[0]!;
      assert.equal(firstChat.attributes['gen_ai.operation.name'], 'chat');
      assert.equal(firstChat.attributes['gen_ai.request.model'], 'claude-sonnet-4-5');
      assert.equal(firstChat.attributes['gen_ai.usage.input_tokens'], 1000);
      assert.equal(firstChat.attributes['gen_ai.usage.output_tokens'], 120);
      assert.equal(firstChat.attributes['gen_ai.usage.cache_read_input_tokens'], 250);
      assert.equal(firstChat.attributes['gen_ai.usage.cache_creation_input_tokens'], 50);
      assert.equal(firstChat.attributes['gen_ai.response.finish_reason'], 'tool_use');
      assert.ok(typeof firstChat.attributes['gen_ai.usage.cost_usd'] === 'number' && firstChat.attributes['gen_ai.usage.cost_usd'] > 0);

      assert.equal(toolSpans[0]!.attributes['gen_ai.operation.name'], 'execute_tool');
      assert.equal(toolSpans[0]!.attributes['gen_ai.tool.name'], 'show');
    } finally {
      removeSink();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
