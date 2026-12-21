---
title: Add an assistant
description: Let people ask the App about their records, see answers as the App's own tables and charts, and confirm the changes it proposes.
---

Let people ask the App about their records, see answers as the App's own tables and charts, and confirm the changes it proposes.

```ts
assistant: assistant({
  instructions:
    'A property operations App. Staff ask about their leases, charges and repairs: find leases ending soon, ' +
    'sum up a resident before a call, and log what was done on a repair.',
  // Questions an empty conversation offers, one press each.
  starters: ['Which leases end soon?', 'Repairs by status', 'Which rent is overdue?'],
  // Beside every room, about the open record, and a room of its own at /assistant.
  placement: ['panel', 'record', 'page'],
  // Ending a lease is the desk's call, made on the lease itself.
  exclude: ['lease.endLease'],
  limits: { tokensPerTurn: 80_000, tokensPerPersonPerDay: 1_000_000 },
}),
```

Set a provider key in the server environment (Anthropic, OpenAI, Gemini, or any OpenAI-compatible endpoint):

```sh
export ANTHROPIC_API_KEY=sk-ant-…
```

![The assistant in the CRM test App, beside a lead: a table of stale deals, a folded step and a proposed change.](../../../assets/guide/assistant.webp)

## What you'll see

- A button in the App bar opens a panel beside the page; its corner button makes it full screen, and Escape puts it back. With `'page'` placed, it is also a page of its own (`/assistant`). Your conversations are listed beside it, the ones waiting for you first, and you can search them by what was said.
- Answers stream in as text, with tables, figures, charts and records drawn by the App's own components. A change is a card: Confirm runs it through the record's own button or form; nothing is written before. A command's change is kept for review instead and the turn goes on: the card's Review and confirm approves it and Decline dismisses it, or the person decides it later at [For review](/docs/commands/#when-an-ai-calls-it). A reloaded conversation says what became of it (the command's verb in the past tense, such as Sent for Send appeal, or Dismissed) with no buttons.
- A record card carries the record's own buttons and Edit, and a table's rows their ⋯ menu where a list of that table has `rowActions`: shown only to people who may press them, and what they did is noted in the conversation.

## Ask

Ask answers a question from the records and shows how: the query it ran and the rows it read. Open it from a list's
**Ask** button or **Ask** in the command palette (⌘K); it is there whenever the assistant is.

```txt
Which claims are open?
  Ran  claim show id, name, status sort id   2 rows
  Records read: Corner dental, crown · Hart family, cleaning
```

The query is in the App's query language, run as the person asking, so it reads only their rows and fields (in a
tenant App, their customer's). Each row read opens as its record. Ask only reads: a change it is asked for is not
made, and the person asks the assistant for it instead, where it becomes a proposal.

## When to use it, and when not

- Use it when people ask questions the menus answer in several steps: "which deals are stale", "sum up this lead".
- Use a [dashboard](/docs/dashboards/) instead when the same question is asked every day.

## Options

| Key | Does | Default | Status |
| --- | --- | --- | --- |
| `instructions` | What the App is and what people ask it | none | Stable |
| `roleInstructions` | Per-role prompt guidance (`{ [role]: string }`) merged only for people holding that role; never sent to the browser | none | Stable |
| `roles` | Who is offered it (needs `auth`) | everyone signed in | Stable |
| `exclude` | Verbs it never proposes: `'resource.action'`, `'resource.new'` | none | Stable |
| `autoApproveCommands` | Low-risk business commands (`'command'` or `'resource.action'`) the assistant may run directly under the signed-in person's own grants and row policy instead of pausing for confirmation | none | Stable |
| `tools`, `blocks` | Narrow its tools (`find`, `describe`, `query`, `show`, `run`) and blocks (`table`, `metric`, `metrics`, `chart`, `breakdown`, `funnel`, `board`, `timeline`, `gallery`, `calendar`, `record`, `callout`, `tabs`) | all | Stable |
| `customBlocks` | Author-defined read-only generative UI blocks rendered by registered client components | none | Stable |
| `placement` | `'panel'`; `'record'` to read the open record as context; `'page'` for a page of its own | `'panel'`, `'record'` | Stable |
| `presentations`, `defaultPresentation` | Panel layout modes offered in the mode switcher (`'sidebar'`, `'floating'`, `'fullscreen'`) and the initial mode | all three; `'sidebar'` | Stable |
| `starters` | One-line questions offered on an empty conversation; `{ text, views, records, roles }` offers one only in those views, on a record of those tables, or to people holding one of those roles; at most six in one place for one person | none | Stable |
| `limits`, `budgets` | Per-turn/daily token caps and tool-step limits (`1`–`32`), plus durable SQLite/PostgreSQL USD & token cost ledgers (`assistant.budgets`) enforced across workers | 200,000 per person per day; 8 steps | Stable |
| `provider`, `model`, `fallbackModels` | Model provider (`'anthropic'`, `'openai'`, `'gemini'`, `'openai-compatible'`), model id, and ordered fallback chain (bare model names or `'provider:model'`) | `claude-sonnet-5-5` | Stable |
| `effort`, `effortPicker` | Default reasoning effort (`'low'`, `'medium'`, `'high'`) and optional per-turn effort selector in the composer | provider default | Stable |
| `reasoning` | How model thinking traces surface in the conversation: `'collapsed'`, `'expanded'`, or `'hidden'` | `'collapsed'` | Stable |
| `agents` | Named specialist subagents (with per-agent `instructions`, `tools`, `blocks`, `provider`, `model`, `fallbackModels`, `skills`, `roles`, and `subagents`) | none | Stable |
| `memory` | Persistent scoped notes (`scopes: ['person', 'app']`, `sharedRoles`, `maxItems`) managed via `remember` / `forget` and the Memory drawer | off | Stable |
| `knowledge` | Authority-scoped resource search sources (`resource`, `fields`, `where`, `roles`) with optional hybrid lexical + vector RAG (`createHybridKnowledgeStore` via `pgvector` HNSW / SQLite cosine + RRF) returning inline numbered `[1]` citations | none | Stable |
| `backgroundRuns` | Durable async runs (`maxConcurrent`, `maxSteps`, `presets`, cron `schedules`, record-change `triggers`) monitored in the Run Monitor with resumable SSE | off | Stable |
| `evals` | Declarative eval cases graded live under the viewer's authority in the Run Monitor's Evals tab or CI via `mistri eval run --baseline --fail-on-regression` | none | Stable |
| `externalTools`, `mcpServers`, `webhooks` | SSRF-protected outbound HTTP/MCP tools, live JSON-RPC 2.0 MCP `tools/list` discovery, and HMAC-SHA256 signed inbound webhooks | none | Stable |
| `skills` | Progressive-disclosure instruction modules loaded on demand through `load_skill` | none | Stable |

A starter about the open record belongs on that record only:

```ts
starters: ['Which tickets are mine?', { text: 'Summarize this ticket', records: ['incident'] }, { text: 'Find stale deals', views: ['pipeline'] }],
```

And one for a manager is offered to managers only, wherever it is placed: `{ text: 'Who is behind this week?', roles: ['manager'] }`. `mistri check` refuses a role the App does not declare.

## From a page

A page or a custom section hands the assistant what the person is on with `useAssistant()` from
`@mistriwork/mistri/ui` (or `/page`):

```tsx
const assistant = useAssistant();
{assistant.offered && (
  <Button onClick={() => assistant.open({ about: { table: 'visit', id: visit.id }, text: 'Check out this visit' })}>Ask</Button>
)}
```

The panel opens about that record, named by the resource's `recordLabel`, with `text` in the box for the person to edit
and send; nothing is sent. The record is read as the person, so a page cannot point the assistant at a record they could
not open: the panel says it was refused and is about nothing. `offered` is false, and `open` does nothing, where the
person is not offered the assistant. `about` needs `'record'` in `placement`; `mistri check` warns
(`component-assistant`) where it is missing, or where the App has no assistant.

To attach lightweight, read-only page state (such as active filters or a selected cohort) as a dismissible chip above the composer, call `useAssistantContext` from `@mistriwork/mistri/ui`:

```tsx
useAssistantContext({
  label: 'Q3 Enterprise · 4 deals',
  summary: 'Filtered to stage=proposal, segment=enterprise',
});
```

## Policy, routing, and automation

- **Per-role instructions (`roleInstructions`):** Tailor tone and focus by role (`{ rep: 'Prioritize next customer outreach.', manager: 'Highlight forecast risk and coaching opportunities.' }`). Only guidance matching the signed-in person's roles is merged into the prompt, and the map is never sent to the client.
- **Opt-in low-risk command auto-execution (`autoApproveCommands`):** By default every write pauses for the person's confirmation. Listing specific low-risk business commands in `autoApproveCommands` (for example, `['deal.logCall']`) lets `run` execute them directly through the person's own `/api/commands/execute` path—still enforcing role grants, row policies, tenant leases, input validation, and the command journal audit trail—while all other writes remain proposals.
- **Multi-provider routing & usage rollups:** Set `provider` (`'anthropic'`, `'openai'`, `'gemini'`, or `'openai-compatible'`), `model`, and an ordered `fallbackModels` list at the assistant or specialist-agent level. The Run Monitor summarizes token usage, prompt-cache hit rate, and estimated USD cost per provider and model via `GET /api/assistant/usage`.
- **Memory, grounded citations, skills, MCP, and durable runs:** Enable `memory` for scoped notes, `knowledge` for verifiable `[1]` record citations, `skills` for progressive `load_skill` instructions, `mcpServers` / `externalTools` / `webhooks` for external bridges, `backgroundRuns` for durable async workflows with cron schedules and record triggers, and `evals` for in-App quality scorecards.

- **Multi-agent DAG orchestration & live streaming:** For programmatic multi-agent workflows, `@mistriwork/mistri/agents` exports `validateAndLayerDag`, `runMultiAgentDag`, and `formatAgentDagSseEvent`: acyclic DAG waves run `readonly` researcher subagents concurrently up to `maxParallelReadOnly`, strictly serialize `writer` subagents one at a time with checkpoint hooks, roll up per-node token and USD cost into `AssistantCostGuard`, and emit standard SSE frames (`dag.node_update`, `dag.checkpoint`, `dag.budget_exceeded`, `dag.complete`). On the client, `@mistriwork/agent-ui/agent-dag` pairs `<AgentDagView>` with `useAgentDagStream` / `parseAgentDagSseFrames` / `reduceAgentDagStreamState` to render live execution topology, checkpoints, and cost meters.

## What it knows of a record

A resource's rollups and computed columns are columns to the assistant: it lists them, reads them with the record's own
columns, compares them in a condition (`owed > 0`) and shows them on a record. Each figure it reads comes with what it is
in, from the column's display rule (money and its currency, kept in cents or not, a percent, a unit), and so does a
breakdown's measure, so a sum of dollars is not called cents. One a role's field grant hides is hidden from the
assistant too.

The model's words may hold a table; the panel draws it as a table. Built-in `show` blocks also include `gallery` (visual cards with safe-URL image filtering) and `calendar` (day-grouped chronological agendas), alongside tables, charts, funnels, boards, timelines, callouts, and tabs.

The assistant is told the day, the time and the zone with each question (the App's `ui.timezone`, or the zone the person's tenant names), names records by the resource's `recordLabel`, and draws no block for a read that came back empty.
When the model provider refuses a call, the person reads a plain sentence and the server's log names the status and the provider's error type; a spent credit balance is said there as such.

It reads and proposes only what the signed-in person may: their roles, fields and verbs. A proposed new record fills only the fields its New form shows. The server needs
a model provider credential in its environment, never in the App — `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), or an OpenAI-compatible endpoint via `MISTRI_ASSISTANT_BASE_URL` / `OPENAI_BASE_URL` with `MISTRI_ASSISTANT_API_KEY` (or `OPENAI_API_KEY`), plus `MISTRI_ASSISTANT_PROVIDER` to pick a default provider when more than one key is set — and the database needs its store
(its conversations, turns and token counts, in the database beside the App's records; a tenant App's, beside its tenant source). Serving never creates or alters it. `mistri migrate stores up --app <dir>` makes it, `mistri migrate stores status` lists it, and a script can call `provisionStores(<the database>, { app: { definition } })` from `@mistriwork/mistri/maintenance` instead (`only: ['assistant']` names it alone and is refused for an App with no `assistant`).
What it reads to answer (rows, fields, the open record) is sent to the configured model provider with each turn;
offer it (`roles`) only to people whose reads may leave your server. A conversation answers one question at a time,
and a person has at most two answers under way at once.

In a tenant App it answers inside the current customer only, and only where the platform owner has turned it on
for that customer in **Account → Manage tenants**. Under a row policy it reads as the person, through the policy
([what each kind of App can do](/docs/row-access/#what-each-kind-of-app-can-do)).

## Common mistakes

- No button in the bar → set a model provider credential for the server (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, or `MISTRI_ASSISTANT_BASE_URL` / `OPENAI_BASE_URL` + `MISTRI_ASSISTANT_API_KEY`, with `MISTRI_ASSISTANT_PROVIDER` if needed). In a tenant App, the platform owner also turns it
  on for that customer in Manage tenants.
- The server refuses to start, naming the assistant store → run `mistri migrate stores up --app <dir>` once, then start again.
- A verb it should never propose → name it in `exclude`; a role that may not run it is never offered it anyway.
- `nav: ['assistant']` refused → add `'page'` to `placement`; the menu names the page only when there is one.

## Related

- [Actions](/docs/actions/): the verbs it proposes.
- [Roles and field access](/docs/roles/): what it may read and propose for each person.
- [Dashboards](/docs/dashboards/): the sections its tables and charts are drawn with.
