import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkPromptDiffGate,
  classifyReviewOutcome,
  closeJsonSchema,
  compareEvalSummaries,
  computeEditDistance,
  computeRealtimeGo,
  createAiUsageTracker,
  createEncryptedSpool,
  createMemoryRealtimePassStore,
  createZeroPiiRouter,
  defineAgent,
  defineAgentEval,
  defineTool,
  estimateModelCost,
  formatAiUsageLog,
  isDraftScenario,
  issueRealtimePass,
  recordAiUsage,
  runAgentEval,
  trimToSpoken,
  verifyFactsSubset,
  verifyRealtimeGo,
  verifyRealtimePass,
  verifyVerbatimQuotes,
  withAiUsageTracking,
} from '../packages/mistri/src/server/agents.js';

describe('Wave 5 — AI Metering, Guardrails, Evals & Realtime Ticket Helpers', () => {
  it('tracks refusal-safe AI usage across rolled-back throws with zero-PII structured logs', async () => {
    const tracker = createAiUsageTracker({ defaultTenantId: 'tenant-1' });
    let capturedSummaryCount = 0;

    await assert.rejects(
      withAiUsageTracking(
        async () => {
          recordAiUsage({
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            operation: 'draft_summary',
            inputTokens: 1_000,
            outputTokens: 500,
            cachedInputTokens: 200,
            latencyMs: 420,
            status: 'refused',
          });
          throw new Error('simulated_command_refusal_rollback');
        },
        {
          tracker,
          onFinish(summary) {
            capturedSummaryCount = summary.calls;
          },
        },
      ),
      /simulated_command_refusal_rollback/,
    );

    assert.equal(capturedSummaryCount, 1);
    const records = tracker.records();
    assert.equal(records.length, 1);
    assert.equal(records[0]!.tenantId, 'tenant-1');
    assert.equal(records[0]!.totalTokens, 1_500);
    assert.ok(records[0]!.estimatedCostUsd > 0);

    const logLine = formatAiUsageLog(records[0]!);
    const parsed = JSON.parse(logLine);
    assert.equal(parsed.event, 'ai.usage');
    assert.equal(parsed.model, 'claude-sonnet-4-6');
    assert.equal(parsed.prompt, undefined);

    assert.ok(estimateModelCost('gpt-4o-mini', { inputTokens: 1_000_000, outputTokens: 1_000_000 }) < 1);
  });

  it('enforces deterministic guardrails: quotes, facts, strict schema closing, edit distance, and zero-PII router', () => {
    const source = 'The quarterly shipment arrived on Tuesday with 42 sealed crates and zero damage.';
    const qRes = verifyVerbatimQuotes(['42 sealed crates', 'arrived on Wednesday'], source);
    assert.equal(qRes.ok, false);
    assert.deepEqual(qRes.verified, ['42 sealed crates']);
    assert.deepEqual(qRes.missing, ['arrived on Wednesday']);

    const fRes = verifyFactsSubset(['SKU-100', 'SKU-999'], ['sku-100', 'sku-200']);
    assert.equal(fRes.ok, false);
    assert.deepEqual(fRes.accepted, ['SKU-100']);
    assert.deepEqual(fRes.ungrounded, ['SKU-999']);

    const closed = closeJsonSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, examples: ['Example'] },
        nested: {
          type: 'object',
          properties: { count: { type: 'integer', minimum: 0 } },
        },
      },
    });
    assert.equal(closed.$schema, undefined);
    assert.equal(closed.additionalProperties, false);
    assert.deepEqual(closed.required, ['title', 'nested']);
    const nested = (closed.properties as Record<string, Record<string, unknown>>).nested!;
    assert.equal(nested.additionalProperties, false);
    assert.deepEqual(nested.required, ['count']);

    const dist = computeEditDistance('hello world', 'hello brave world', { unit: 'word' });
    assert.equal(dist.distance, 1);
    assert.equal(classifyReviewOutcome('same text', 'same text').outcome, 'accepted_unchanged');
    assert.equal(
      classifyReviewOutcome('The order shipped yesterday morning.', 'The order shipped yesterday afternoon.').outcome,
      'accepted_minor_edit',
    );
    assert.equal(classifyReviewOutcome('Draft text', 'Completely rewritten different statement').outcome, 'accepted_major_edit');
    assert.equal(classifyReviewOutcome('Draft text', null, { rejected: true }).outcome, 'rejected');

    const router = createZeroPiiRouter({
      allowedHosts: ['api.anthropic.com'],
      routes: [
        {
          id: 'r1',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          host: 'api.anthropic.com',
          zeroRetention: true,
          capabilities: ['chat'],
        },
        { id: 'r2', provider: 'other', model: 'unverified-1', host: 'unapproved.example.com', zeroRetention: true, capabilities: ['chat'] },
        { id: 'r3', provider: 'anthropic', model: 'retained-1', host: 'api.anthropic.com', zeroRetention: false, capabilities: ['chat'] },
      ],
    });
    assert.equal(router.select({ capability: 'chat' }).id, 'r1');
    assert.equal(router.isAllowed({ provider: 'anthropic', model: 'claude-sonnet-4-6', host: 'api.anthropic.com' }), true);
    assert.equal(router.isAllowed({ provider: 'anthropic', model: 'retained-1', host: 'api.anthropic.com' }), false);
    assert.throws(() => router.select({ capability: 'vision' }), /ZeroPiiRouter/);
  });

  it('runs dual-mode zero-spend evals (fake=100%, fake-bad=0%), draft detection, comparison, and prompt-diff gate', async () => {
    const lookupTool = defineTool<{ ref: string }>({
      name: 'lookup_order',
      description: 'Lookup an order by reference.',
      authority: 'readOnly',
      input: { ref: { type: 'string', required: true } },
      async run(input) {
        return { ok: true, ref: input.ref };
      },
    });
    const forbiddenTool = defineTool({
      name: 'delete_all',
      description: 'Destructive action.',
      authority: 'readOnly',
      input: {},
      async run() {
        return { ok: true };
      },
    });
    const agent = defineAgent({
      id: 'ops-agent',
      instructions: 'Help verify order status safely.',
      tools: [lookupTool, forbiddenTool],
    });
    const suite = defineAgentEval({
      name: 'ops-contract',
      agent,
      defaultPrincipal: { accountId: 'u1', roles: ['staff'] },
      cases: [
        {
          name: 'looks up order cleanly',
          prompt: 'Check order ORD-42',
          expect: {
            expectedTools: ['lookup_order'],
            forbiddenTools: ['delete_all'],
            answerMatches: 'Order verified',
          },
        },
      ],
    });

    const fakeReport = await runAgentEval(suite, { mode: 'fake' });
    assert.equal(fakeReport.passRate, 1);
    assert.equal(fakeReport.meanCostUsd, 0);

    const badReport = await runAgentEval(suite, { mode: 'fake-bad' });
    assert.equal(badReport.passRate, 0);

    assert.equal(isDraftScenario({ name: 'TODO: finish case', prompt: 'x', expect: {} }), true);
    const draftSuite = defineAgentEval({
      name: 'draft-suite',
      agent,
      defaultPrincipal: { accountId: 'u1', roles: ['staff'] },
      cases: [{ name: 'case-1', prompt: 'TODO: fill prompt', expect: {} }],
    });
    const draftReport = await runAgentEval(draftSuite, { mode: 'fake' });
    assert.equal(draftReport.passed, 0);

    const cmp = compareEvalSummaries(fakeReport, badReport);
    assert.equal(cmp.ok, false);
    assert.deepEqual(cmp.regressedCases, ['looks up order cleanly']);

    const blockedGate = checkPromptDiffGate({ changedFiles: ['src/prompts/ops.md'] });
    assert.equal(blockedGate.required, true);
    assert.equal(blockedGate.ok, false);

    const passedGate = checkPromptDiffGate({
      changedFiles: ['src/prompts/ops.md'],
      comparison: compareEvalSummaries(fakeReport, fakeReport),
    });
    assert.equal(passedGate.ok, true);
  });

  it('issues/verifies single-use realtime passes, go proofs, AES-256-GCM 0o600 spool, and trimToSpoken', async () => {
    const secret = 'realtime-test-secret-with-more-than-24-chars';
    const store = createMemoryRealtimePassStore();
    const issued = issueRealtimePass({ secret, subject: 'user-7', tenantId: 'org-2', ttlMs: 10_000 });

    const first = await verifyRealtimePass(issued.token, { secret, store });
    assert.equal(first.ok, true);
    if (first.ok) assert.equal(first.claims.subject, 'user-7');

    // Replay must be rejected
    const second = await verifyRealtimePass(issued.token, { secret, store });
    assert.deepEqual(second, { ok: false, reason: 'replayed' });

    const go = computeRealtimeGo(issued.passId, secret);
    assert.equal(verifyRealtimeGo(issued.passId, go, secret), true);
    assert.equal(verifyRealtimeGo(issued.passId, 'wrong', secret), false);

    // Encrypted disk spool with 0o600 permissions & idempotent enqueue/replay
    const dir = mkdtempSync(join(tmpdir(), 'mistri-spool-'));
    try {
      const spool = createEncryptedSpool<{ msg: string }>({ dir, key: secret });
      const e1 = spool.enqueue('idem-1', { msg: 'sensitive payload' });
      const e1Dup = spool.enqueue('idem-1', { msg: 'duplicate ignored' });
      assert.equal(e1.id, e1Dup.id);
      assert.equal(spool.list().length, 1);

      const fileStat = statSync(join(dir, `${e1.id}.spool`));
      assert.equal(fileStat.mode & 0o777, 0o600);

      const delivered: string[] = [];
      const res = await spool.replay((entry) => {
        delivered.push(entry.payload.msg);
      });
      assert.equal(res.replayed, 1);
      assert.equal(res.failed, 0);
      assert.deepEqual(delivered, ['sensitive payload']);
      assert.equal(spool.list().length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    assert.equal(trimToSpoken('Hello there friend how are you doing today', 1000, 2000), 'Hello there friend');
    assert.equal(trimToSpoken('Hello world', 0, 1000), '');
    assert.equal(trimToSpoken('Hello world', 1500, 1000), 'Hello world');
  });
});
