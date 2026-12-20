---
title: Agents, ACP & Agent UI
description: Build authority-aware server agents, orchestrate parallel multi-agent DAGs, host coding-agent sessions over ACP, and stream live runs into React.
keywords: [agents, multi-agent, dag, acp, agent-ui, tools, evals, guardrails, cost guard, sse]
---

Build authority-aware server agents, orchestrate parallel multi-agent DAGs, host coding-agent sessions over ACP, and stream live runs into React.

```ts title="agents/triage.ts"
import { runMultiAgentDag, formatAgentDagSseEvent } from '@mistriwork/mistri/agents';

const result = await runMultiAgentDag({
  runId: 'triage-42',
  maxParallelReadOnly: 4,
  nodes: [
    { id: 'schema', title: 'Inspect schema', mode: 'readonly', run: async () => ({ summary: '6 tables read', tokensIn: 420, tokensOut: 90 }) },
    { id: 'logs', title: 'Scan recent errors', mode: 'readonly', run: async () => ({ summary: '2 spikes found', tokensIn: 380, tokensOut: 110 }) },
    { id: 'patch', title: 'Propose fix', mode: 'writer', dependsOn: ['schema', 'logs'], run: async ({ upstream }) => ({ summary: 'Patch ready', output: upstream, tokensIn: 610, tokensOut: 240 }) },
  ],
  onEvent: (ev) => response.write(formatAgentDagSseEvent(ev)),
});
```

Mistri ships three composable packages for programmatic agent engineering—each working standalone or inside a Mistri App:

| Package / Entry | Purpose |
| --- | --- |
| `@mistriwork/mistri/agents` | Server-only agent harness: `defineAgent`, `defineTool`, `defineSkill`, `defineBlock`, `runAgentTurn`, `createDurableAgentWorkflow`, `runMultiAgentDag`, `validateAndLayerDag`, `createPermissionBroker`, `defineAgentEval`, `runAgentEval`, guardrails, and `createPostgresAgentSessionStore`. |
| `@mistriwork/acp` | ACP v1 client and host runtime (`@mistriwork/acp/client`, coding-agent presets, isolated git worktree sandboxes, and stdio MCP bridges). |
| `@mistriwork/agent-ui` | Standalone React workbench primitives (`<AgentIde>`, `<AgentComposer>`, `<AgentDagView>`, `useAgentDagStream`, `<BudgetMeter>`, `<ToolTimeline>`, and `@mistriwork/agent-ui/pierre` diff/tree viewers) with `@scope`-isolated styles. |

## Programmable server harness

Define typed tools with explicit authority levels, compose reusable skills and blocks, and run turns with durable checkpoints:

```ts title="agents/support.ts"
import { defineAgent, defineTool, runAgentTurn, createPermissionBroker } from '@mistriwork/mistri/agents';

const lookupTicket = defineTool({
  name: 'lookup_ticket',
  description: 'Read a ticket within the caller’s authority.',
  authority: 'read',
  input: { id: { type: 'string', required: true } },
  async run({ input }) {
    return { ok: true, output: { id: input.id, status: 'open' } };
  },
});

export const supportAgent = defineAgent({
  id: 'support-triage',
  instructions: 'Diagnose customer tickets using verified records only.',
  tools: [lookupTicket],
  limits: { maxSteps: 8, maxTokens: 40_000 },
});
```

- **Permission broker & guardrails:** Gate mutating tools through `createPermissionBroker`, verify factual grounding with `verifyFactsSubset` and `verifyVerbatimQuotes`, and keep PII off third-party providers with `createZeroPiiRouter`.
- **Multi-provider routing & usage tracking:** Register or fall back across `anthropicModel`, `openaiModel`, `googleModel`, `geminiModel`, and `openaiCompatibleModel` with `withModelFallback`, and track USD spend via `createAiUsageTracker`.
- **Durable PostgreSQL session store:** Persist checkpoints and resume paused tool approvals across restarts with `createPostgresAgentSessionStore` and `provisionPostgresAgentStore`.
- **Automated evals:** Author regression suites with `defineAgentEval`, execute them with `runAgentEval` (or `mistri test --evals`), and gate prompt changes with `checkPromptDiffGate`.

## Multi-agent DAG orchestration

`validateAndLayerDag` checks for duplicate IDs, unknown dependencies, and cycles, then groups nodes into topological waves. `runMultiAgentDag` executes each wave with deterministic concurrency guarantees:

- **`readonly` nodes** (researchers, analyzers, retrievers) run concurrently up to `maxParallelReadOnly` (1–16).
- **`writer` nodes** serialize strictly one at a time, invoking `onCheckpoint(node, output)` after each completed writer so partial progress is durable.
- **Cost guard attribution:** Pass an `AssistantCostGuard` to roll up every node's token and USD spend and hard-stop the DAG with a `dag.budget_exceeded` event before overspending.
- **Standard SSE framing:** `formatAgentDagSseEvent` formats `dag.node_update`, `dag.checkpoint`, `dag.budget_exceeded`, and `dag.complete` events for `text/event-stream` responses.

## Streaming live DAGs in React

Connect `<AgentDagView>` from `@mistriwork/agent-ui/agent-dag` directly to your server's SSE endpoint with `useAgentDagStream`:

```tsx title="RunPanel.tsx"
import '@mistriwork/agent-ui/style.css';
import { AgentDagView, useAgentDagStream } from '@mistriwork/agent-ui/agent-dag';

export function RunPanel({ runId }: { runId: string }) {
  const { state, connected } = useAgentDagStream({ url: `/api/runs/${runId}/stream` });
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

For full coding-agent workbenches, `@mistriwork/agent-ui` also ships `<AgentIde>`, `<AgentComposer>`, `<FileTree>`, `<ContextPicker>`, `<BudgetMeter>`, and optional `@pierre/diffs` / `@pierre/trees` adapters via `@mistriwork/agent-ui/pierre`.

## ACP host & coding-agent sessions

Use `@mistriwork/acp` (or `mistri acp`) to host Agent Client Protocol v1 sessions with isolated worktree sandboxes, slash commands, and scoped MCP tool bridges (`createMistriAcpAgentSession`).

## Related

- [Add an assistant](/docs/assistant/): drop-in App assistant panel, record helper, and `/assistant` page.
- [Build with an agent](/docs/build-with-an-agent/): teach coding agents your App's schema and checks.
- [Status & roadmap](/docs/status/): every stable entry point across `@mistriwork/mistri/agents`, `@mistriwork/acp`, and `@mistriwork/agent-ui`.
