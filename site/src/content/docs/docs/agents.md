---
title: Agents, ACP & Agent UI
description: Build authority-aware server agents, orchestrate parallel multi-agent DAGs with cost guards and SSE streaming, host coding-agent sessions over ACP, and embed live agent workbenches in React.
keywords: [agents, multi-agent, dag, acp, agent-ui, tools, evals, guardrails, cost guard, sse, zero-pii, postgres]
---

Mistri ships three composable packages for programmatic agent engineering—each usable standalone in any Node/React service or integrated directly into a Mistri App:

| Package / Entry | Role | Key primitives |
| --- | --- | --- |
| `@mistriwork/mistri/agents` | Server-only agent harness | `defineAgent`, `defineTool`, `defineSkill`, `defineBlock`, `runAgentTurn`, `resumeAgentTurn`, `createDurableAgentWorkflow`, `runMultiAgentDag`, `validateAndLayerDag`, `createPermissionBroker`, `verifyFactsSubset`, `verifyVerbatimQuotes`, `createZeroPiiRouter`, `defineAgentEval`, `runAgentEval`, `createPostgresAgentSessionStore` |
| `@mistriwork/acp` | ACP v1 client & host runtime | `@mistriwork/acp/client`, `createMistriAcpAgentSession`, isolated git worktree sandboxes, slash commands, and stdio MCP tool bridges |
| `@mistriwork/agent-ui` | Standalone React workbench UI | `<AgentIde>`, `<AgentComposer>`, `<AgentDagView>`, `useAgentDagStream`, `<BudgetMeter>`, `<ToolTimeline>`, `<FileTree>`, `<ContextPicker>`, and `@mistriwork/agent-ui/pierre` diff/tree adapters (`@scope`-isolated CSS) |

> `@mistriwork/mistri/agents` is strictly server-only. Never import it into browser bundles or client components.

<figure class="tw-diagram">
  <svg viewBox="0 0 680 110" role="img" aria-label="Composable agent stack from server harness and permission broker through SSE stream to Agent UI workbench">
    <rect x="8" y="20" width="184" height="70" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="100" y="49" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">@mistriwork/mistri/agents</text>
    <text x="100" y="69" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">DAG · Tools · Approvals · Cost Guard</text>
    <line x1="192" y1="55" x2="232" y2="55" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="232" y="20" width="176" height="70" rx="8" fill="none" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <text x="320" y="49" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">@mistriwork/acp + SSE</text>
    <text x="320" y="69" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">Typed Events · Worktrees · MCP</text>
    <line x1="408" y1="55" x2="448" y2="55" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="448" y="20" width="224" height="70" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="560" y="49" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">@mistriwork/agent-ui</text>
    <text x="560" y="69" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="11">Thread · DAG · Diffs · Budget Meter</text>
  </svg>
  <figcaption>Server-only orchestration streams typed events into @mistriwork/agent-ui without exposing secrets or database clients to the browser.</figcaption>
</figure>

## Authority-aware tools, permission broker & guardrails

Every tool declares an explicit `authority` (`'read'`, `'write'`, or `'external'`) and typed input schema. Combine `createPermissionBroker` for human-in-the-loop approvals, `createZeroPiiRouter` to keep sensitive prompts on private endpoints, and `verifyFactsSubset` / `verifyVerbatimQuotes` to verify grounded responses before they leave the server:

```ts title="agents/support.ts"
import {
  anthropicModel,
  createPermissionBroker,
  createZeroPiiRouter,
  defineAgent,
  defineTool,
  openaiModel,
  runAgentTurn,
  verifyFactsSubset,
  withModelFallback,
} from '@mistriwork/mistri/agents';

const lookupTicket = defineTool({
  name: 'lookup_ticket',
  description: 'Read a customer ticket within the caller’s authority.',
  authority: 'read',
  input: { id: { type: 'string', required: true } },
  async run({ input }) {
    return {
      ok: true,
      output: { id: input.id, status: 'open', plan: 'enterprise', renewalDate: '2027-03-01' },
    };
  },
});

const issueCredit = defineTool({
  name: 'issue_credit',
  description: 'Apply a billing credit (requires human approval).',
  authority: 'write',
  input: {
    ticketId: { type: 'string', required: true },
    amountUsd: { type: 'number', required: true },
  },
  async run({ input }) {
    return { ok: true, output: { credited: input.amountUsd, ticketId: input.ticketId } };
  },
});

export const supportAgent = defineAgent({
  id: 'support-triage',
  instructions: 'Diagnose tickets strictly from verified tool output. Never invent dates or dollar figures.',
  tools: [lookupTicket, issueCredit],
  limits: { maxSteps: 8, maxTokens: 40_000 },
});

const broker = createPermissionBroker({
  mode: 'ask',
  allowReadOnly: true,
});

const model = withModelFallback([
  { name: 'primary', model: anthropicModel({ model: 'claude-sonnet-4-6' }) },
  { name: 'backup', model: openaiModel({ model: 'gpt-5' }) },
]);

export const zeroPii = createZeroPiiRouter({
  routes: [
    { name: 'private-vpc', piiAllowed: true, model: openaiModel({ baseUrl: process.env.PRIVATE_LLM_URL }) },
    { name: 'cloud-default', piiAllowed: false, model },
  ],
});

export async function handleSupportPrompt(prompt: string, ticketId: string) {
  const turn = await runAgentTurn({
    agent: supportAgent,
    model: zeroPii.select({ containsPii: /\b\d{3}-\d{2}-\d{4}\b/.test(prompt) }).model,
    prompt,
    permissionBroker: broker,
    principal: { id: 'usr_1', roles: ['support'] },
  });

  // Verify every factual claim is grounded in tool outputs before replying
  const check = verifyFactsSubset({
    claimText: turn.text,
    evidence: { ticketId, plan: 'enterprise', renewalDate: '2027-03-01' },
  });
  return { turn, grounded: check.ok };
}
```

### Provider routing, durable sessions & cost tracking

- **Built-in provider adapters:** `anthropicModel`, `openaiModel`, `googleModel`, `geminiModel`, `openaiCompatibleModel`, `registerAssistantProvider`, and `scriptedModel` (for deterministic offline unit tests).
- **Durable PostgreSQL checkpoints:** Provision session tables once with `provisionPostgresAgentStore(db)`, then pass `createPostgresAgentSessionStore(db)` so long-running turns and paused approval prompts survive server restarts and resume cleanly with `resumeAgentTurn`.
- **USD spend & token accounting:** Wrap model calls with `createAiUsageTracker` / `withAiUsageTracking` to record per-model input, output, and cached token spend in real time.

## Multi-agent DAG orchestration

`validateAndLayerDag` statically verifies your graph (catching duplicate IDs, unknown dependencies, and cycles) and computes topological execution waves. `runMultiAgentDag` executes each wave with deterministic concurrency guarantees:

- **`readonly` nodes** (researchers, schema inspectors, log scanners, retrievers) run in parallel up to `maxParallelReadOnly` (`1`–`16`).
- **`writer` nodes** (patchers, command runners, publishers) execute strictly one at a time, invoking `onCheckpoint(node, output)` after each writer completes so partial progress is durable.
- **Budget hard-stops:** Attach an `AssistantCostGuard` (or token/USD ceiling) to roll up every node's spend and abort cleanly with a `dag.budget_exceeded` event before overspending.

```ts title="agents/incident-dag.ts"
import {
  formatAgentDagSseEvent,
  runMultiAgentDag,
  validateAndLayerDag,
  type MultiAgentDagNodeDefinition,
} from '@mistriwork/mistri/agents';

const nodes: MultiAgentDagNodeDefinition[] = [
  {
    id: 'schema',
    title: 'Inspect live schema',
    mode: 'readonly',
    run: async () => ({ summary: '14 tables verified', output: { tables: 14 }, tokensIn: 420, tokensOut: 90 }),
  },
  {
    id: 'logs',
    title: 'Scan recent error spikes',
    mode: 'readonly',
    run: async () => ({ summary: '2 timeout spikes on /api/invoices', output: { spikes: 2 }, tokensIn: 380, tokensOut: 110 }),
  },
  {
    id: 'patch',
    title: 'Draft index migration & fix',
    mode: 'writer',
    dependsOn: ['schema', 'logs'],
    run: async ({ upstream }) => ({
      summary: 'Proposed composite index on invoice(tenant_id, due_on)',
      output: { upstream, migration: 'V12__invoice_due_idx.sql' },
      tokensIn: 610,
      tokensOut: 240,
    }),
  },
];

// Validate topology at startup or before opening the SSE stream
export const waves = validateAndLayerDag(nodes);

export async function streamIncidentDag(runId: string, writeChunk: (sse: string) => void) {
  return runMultiAgentDag({
    runId,
    maxParallelReadOnly: 4,
    nodes,
    onCheckpoint: async (node, result) => {
      await saveCheckpoint(runId, node.id, result.output);
    },
    onEvent: (ev) => {
      writeChunk(formatAgentDagSseEvent(ev));
    },
  });
}
```

### Standard DAG SSE events

| Event | When emitted | Payload highlights |
| --- | --- | --- |
| `dag.node_update` | Node transitions `pending → running → completed / failed` | `nodeId`, `status`, `mode`, `summary`, `tokensIn`, `tokensOut`, `costUsd` |
| `dag.checkpoint` | After each `writer` node finishes | `nodeId`, durable checkpoint confirmation |
| `dag.budget_exceeded` | Before launching a node that would exceed budget | Cumulative tokens, USD spend, budget limit |
| `dag.complete` | All waves finished or halted | Final node snapshots, total tokens, total USD cost |

## Live React DAG & Agent IDE workbench (`@mistriwork/agent-ui`)

Stream any server DAG endpoint directly into `<AgentDagView>` with `useAgentDagStream`, or assemble a full coding-agent workbench with `<AgentIde>`, `<AgentComposer>`, `<BudgetMeter>`, and `@pierre/diffs`:

```tsx title="RunPanel.tsx"
import '@mistriwork/agent-ui/style.css';
import { AgentDagView, useAgentDagStream } from '@mistriwork/agent-ui/agent-dag';

export function RunPanel({ runId }: { runId: string }) {
  const { state, connected, error } = useAgentDagStream({
    url: `/api/runs/${runId}/stream`,
  });

  if (error) return <p role="alert">Stream disconnected: {error}</p>;

  return (
    <AgentDagView
      nodes={state.nodes}
      totalTokens={state.totalTokens}
      totalCostUsd={state.totalCostUsd}
      statusLabel={connected ? 'Streaming live' : 'Complete'}
    />
  );
}
```

Every component in `@mistriwork/agent-ui` wraps its stylesheet in CSS `@scope`, so dropping `<AgentDagView>` or `<AgentIde>` into an existing Tailwind, CSS Modules, or Mistri App never leaks global styles. Optional `@pierre/diffs` and `@pierre/trees` integrations live under `@mistriwork/agent-ui/pierre`.

## ACP host & isolated coding-agent sessions

Run Mistri as an **Agent Client Protocol (ACP v1)** host over stdio or embed `createMistriAcpAgentSession` inside your own server. Sessions run inside isolated git worktrees with optional PostgreSQL persistence and scoped MCP tool bridges:

```sh title="Terminal"
# Run Mistri as an ACP v1 stdio agent backed by a durable PostgreSQL session store
npx @mistriwork/mistri acp \
  --app . \
  --config mistri.json \
  --session-store-url "$DATABASE_URL"
```

## Automated agent evals & CI regression gates

Treat prompt and tool changes like code: author deterministic eval suites with `defineAgentEval`, run them against `scriptedModel` or live models in CI (`mistri test --evals`), and block regressions automatically with `compareEvalSummaries` and `checkPromptDiffGate`:

```ts title="agents/support.eval.ts"
import { defineAgentEval, runAgentEval, scriptedModel } from '@mistriwork/mistri/agents';
import { supportAgent } from './support.js';

export const supportSuite = defineAgentEval({
  name: 'support-triage-core',
  agent: supportAgent,
  cases: [
    {
      id: 'reads-before-credit',
      prompt: 'Check ticket t-404 and summarize its renewal date.',
      expect: {
        mustCallTools: ['lookup_ticket'],
        forbidTools: ['issue_credit'],
        includes: ['2027-03-01'],
      },
    },
  ],
});

// Run programmatically or via `npx @mistriwork/mistri test --evals`
export const report = await runAgentEval(supportSuite, {
  model: scriptedModel([
    { toolCalls: [{ name: 'lookup_ticket', input: { id: 't-404' } }] },
    { text: 'Ticket t-404 is on the enterprise plan and renews on 2027-03-01.' },
  ]),
});
```

## Common mistakes

- **Importing `@mistriwork/mistri/agents` in client code:** Keep agent definitions, provider keys, and DAG runners in server modules; send only SSE events (`formatAgentDagSseEvent`) to `@mistriwork/agent-ui`.
- **Marking mutating DAG nodes as `readonly`:** `readonly` nodes run concurrently; any node that writes to PostgreSQL, git, or an external API must set `mode: 'writer'` so Mistri serializes writes and triggers `onCheckpoint`.
- **Skipping `validateAndLayerDag` before streaming:** Always validate node topology up front so invalid dependency graphs return HTTP `400` immediately rather than failing mid-stream.

## Related

- [Add an assistant](/docs/assistant/): drop-in App assistant panel, record helper, and `/assistant` page.
- [Build with an agent](/docs/build-with-an-agent/): teach coding agents your App's schema, check codes, and MCP observer tools.
- [Status & roadmap](/docs/status/): every stable entry point across `@mistriwork/mistri/agents`, `@mistriwork/acp`, and `@mistriwork/agent-ui`.
