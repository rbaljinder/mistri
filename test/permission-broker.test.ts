/**
 * Tests for `createPermissionBroker` and mid-turn permission suspension/resume
 * inside `runAgentTurn` (`@mistriwork/mistri/agents`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPermissionBroker,
  defineAgent,
  defineTool,
  isPermissionAllowed,
  runAgentTurn,
  type AgentEvent,
} from '@mistriwork/mistri/agents';

const operator = { accountId: 'u_op', roles: ['operator'] } as const;
const otherUser = { accountId: 'u_other', roles: ['operator'] } as const;

test('createPermissionBroker enforces plan, ask (suspend/resume + allow_always LRU), and auto modes', async () => {
  const modeLog: string[] = [];
  const broker = createPermissionBroker({
    mode: 'plan',
    onModeChange: (m) => modeLog.push(m),
  });

  // Plan mode: reads allowed, writes blocked.
  const readDec = await broker.authorize({ principal: operator, toolName: 'read_file', readOnly: true });
  assert.equal(isPermissionAllowed(readDec), true);
  const planWrite = await broker.authorize({ principal: operator, toolName: 'write_file', kind: 'edit' });
  assert.equal(isPermissionAllowed(planWrite), false);
  assert.match(planWrite.reason ?? '', /plan mode/i);

  // Switch to ask mode: suspends until resolved externally!
  broker.setMode('ask');
  assert.deepEqual(modeLog, ['ask']);

  const pendingPromise = broker.authorize({
    id: 'perm_1',
    principal: operator,
    toolName: 'write_file',
    kind: 'edit',
    input: { path: 'app.ts' },
  });
  assert.equal(broker.listPending().length, 1);
  assert.equal(broker.listPending()[0]?.id, 'perm_1');

  assert.equal(broker.resolve('perm_1', { outcome: 'allow_always', decidedBy: 'u_op' }), true);
  const resolved = await pendingPromise;
  assert.equal(resolved.outcome, 'allow_always');
  assert.equal(broker.listPending().length, 0);

  // Subsequent call for the same principal + scopeKey auto-allows from session LRU.
  const second = await broker.authorize({ principal: operator, toolName: 'write_file', kind: 'edit' });
  assert.equal(second.outcome, 'allow_always');
  assert.equal(second.reason, 'remembered_allow');

  // Different principal does NOT inherit another principal's allow_always!
  const otherPending = broker.authorize({ id: 'perm_2', principal: otherUser, toolName: 'write_file', kind: 'edit' });
  assert.equal(broker.listPending().length, 1);
  broker.cancelPending('perm_2', 'Denied by test');
  const otherDec = await otherPending;
  assert.equal(isPermissionAllowed(otherDec), false);

  // Auto mode allows regular writes, still prompts on destructive: true.
  broker.setMode('auto');
  const autoEdit = await broker.authorize({ principal: otherUser, toolName: 'write_file', kind: 'edit' });
  assert.equal(isPermissionAllowed(autoEdit), true);

  const destructivePending = broker.authorize({
    id: 'perm_3',
    principal: otherUser,
    toolName: 'drop_worktree',
    kind: 'delete',
    destructive: true,
  });
  assert.equal(broker.listPending().length, 1);
  broker.resolve('perm_3', { outcome: 'allow_once' });
  assert.equal((await destructivePending).outcome, 'allow_once');
});

test('runAgentTurn pauses mid-turn for PermissionBroker approval and returns steering feedback on denial', async () => {
  let executed = 0;
  const events: AgentEvent[] = [];

  const editTool = defineTool({
    name: 'apply_patch',
    description: 'Apply a patch to a file.',
    authority: 'proposal',
    input: { file: { type: 'string', required: true } },
    async run(input) {
      executed += 1;
      return { summary: { patched: input.file } };
    },
  });

  const agent = defineAgent({
    id: 'coder',
    instructions: 'Edit files carefully.',
    tools: [editTool],
  });

  const broker = createPermissionBroker({ mode: 'ask' });
  let step = 0;
  const seenToolResults: string[] = [];

  const turnPromise = runAgentTurn(agent, 'Patch app.ts', {
    principal: operator,
    sessionId: 'sess_1',
    permissions: broker,
    emit: (e) => events.push(e),
    model: {
      async stream(req, sink) {
        step += 1;
        if (step === 1) {
          return {
            content: [{ type: 'tool_use', id: 'tc_1', name: 'apply_patch', input: { file: 'app.ts' } }],
            stopReason: 'tool_use',
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        }
        if (step === 2) {
          // Capture the denial feedback sent back to the model, then try again with views.ts.
          const lastMsg = req.messages[req.messages.length - 1];
          seenToolResults.push(JSON.stringify(lastMsg));
          return {
            content: [{ type: 'tool_use', id: 'tc_2', name: 'apply_patch', input: { file: 'views.ts' } }],
            stopReason: 'tool_use',
            usage: { input: 15, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        }
        const reply = 'Patched views.ts after operator feedback.';
        if (typeof sink === 'function') sink(reply);
        else sink.onText?.(reply);
        return {
          content: [{ type: 'text', text: reply }],
          stopReason: 'end_turn',
          usage: { input: 20, output: 12, cacheRead: 0, cacheWrite: 0 },
        };
      },
    },
  });

  // Wait briefly for the first mid-turn permission suspension.
  while (broker.listPending().length === 0) await new Promise((r) => setTimeout(r, 5));
  const firstPending = broker.listPending()[0]!;
  assert.equal(firstPending.toolName, 'apply_patch');
  broker.resolve(firstPending.id, {
    outcome: 'reject_once',
    reason: 'Do not touch app.ts',
    feedback: 'Edit views.ts instead',
  });

  // Wait for the second tool call suspension and approve it.
  while (broker.listPending().length === 0) await new Promise((r) => setTimeout(r, 5));
  const secondPending = broker.listPending()[0]!;
  assert.equal(secondPending.input.file, 'views.ts');
  broker.resolve(secondPending.id, { outcome: 'allow_once', decidedBy: 'u_op' });

  const result = await turnPromise;
  assert.equal(executed, 1);
  assert.equal(result.text, 'Patched views.ts after operator feedback.');
  assert.match(seenToolResults[0] ?? '', /Edit views\.ts instead/);
  assert.ok(events.some((e) => e.event === 'tool_call'));
  assert.ok(events.some((e) => e.event === 'tool_call_update'));
  assert.ok(events.some((e) => e.event === 'permission_request'));
  assert.ok(events.some((e) => e.event === 'permission_resolved'));
});
