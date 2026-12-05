# The in-App assistant

An App may offer its signed-in people an assistant: a side panel (and, if the
App places it, a page of its own) where they ask in words and the model answers with the App's own blocks — a list, a
figure, a chart, a record — and proposes the App's own verbs as cards the
person confirms. This file is the design record: what it may do, under whose
authority, how it is built and why. The site's "Add an assistant" page is the
author's half; this is the maintainer's.

## The one rule: never wider than the person

The assistant has no authority of its own. Everything it reads it reads as
the person asking, through the requests the person's page would send; nothing
it proposes runs until the person runs it, through the form the page already
draws. Concretely:

- **Reads go through the dispatcher, as the person.** A tool call is answered
  by asking the server's own HTTP dispatcher (`handle`, through the loopback
  first paint already uses: `http/firstPaint.ts` `loopbackRequest`,
  `http/handler.ts` `loopback`) with the turn request's own headers — its
  session cookie, its proxy identity, its host. The gate, the App's grants,
  field access, a row policy and its scopes apply exactly as they do to the
  page's fetch, because it *is* that fetch, answered into memory. There is no
  assistant read path to keep in step with the real one.
- **The catalog is the person's.** What the model is told exists — the
  resources, views, actions and commands — is built from `/api/app` asked as
  the person (`servedApp` plus the per-principal answers: `writableTables`,
  `grantedActions`, `grantedCommands`), so a command a role is not granted is
  not in the catalog, cannot be described, and cannot be proposed.
- **Writes are never the server's.** `run` builds a *proposal*: the action,
  the record, the values, checked against the catalog and the record's current
  state. The proposal is drawn as a card; a fixed action's Confirm, a
  command's form and a New form's Save are the person's own click through the
  page's existing write path (`/api/update`, `CommandForm`, the New form). The
  outcome is reported back to the conversation afterwards. A model that is
  talked into "running" something by text in a record can only ever produce a
  card nobody has to press.
- **A command verb is kept for review, not waited on.** On a command (not a
  New form or a fixed action), `run` stores the proposal in the command
  journal's review queue (`actor_kind` `assistant`, the records the turn read
  as its evidence, the model named, the model's `why` as its reason) and the
  turn goes on. It is made only if the person is granted the command and the
  target is in their rows: the grant and row-policy check their own run would
  make, so the assistant cannot propose what its person could not run. In a
  tenant App it is kept in the person's own tenant, through the tenant door's
  host-only `propose` step, which no client body can name. The card's Review
  approves it (`/api/commands/proposals/approve`, the run the person's own)
  and Decline dismisses it; anyone granted the command may also decide it from
  the queue (For review, `/<app>/review`). A reloaded conversation reads each
  card's outcome from the stored proposal (`assistantTurn.ts` `itemsOf`), so a
  card decided elsewhere says the same state word as the queue and offers no
  buttons. New forms and fixed actions keep the in-chat confirm below.
- **Record text is data.** Tool results are JSON the model is told is data
  from the App's records, never instructions; the system prompt says so, and
  the structure above means it does not have to be believed. A result is
  short on purpose (`fitted` in `assistantTools.ts`: about 6,000 characters,
  a table block's first five rows in its shown columns, twenty records from a
  search), because every later step of the turn reads it again.

Tenancy follows from the first point for an ordinary App with a row policy:
the scope is the request's. A tenant App (`auth.rows: 'tenant'`) is served by
its own host with per-tab context leases (`tenant/tenantHttp.ts`); there the
assistant answers inside one tenant at a time, on the tab's lease, and only
where the platform owner has switched it on (see [In a tenant App](#in-a-tenant-app)).

## Harness: thin, in-house, over our own store

The question was whether to adopt an agent harness or write a thin loop.

**Flue** (flueframework.com, Apache-2.0 TypeScript) defines agents as
functions with React-like hooks (`usePersistentState`, `useAgentStart`,
`useModel`), records sessions in its own durable streams, and deploys to its
listed backends (Cloudflare, AWS, Node, Postgres/Mongo/Redis adapters). Judged
against what mistri needs:

| Criterion | Flue | Thin harness |
| --- | --- | --- |
| Storage in the App's own Postgres/SQLite, tenant-scoped, provisioned and attested like every other store | Its own durable stream and adapters; tenancy would be ours to bolt on | `__mistri_assistant_*` tables beside the records (on PostgreSQL, `mistri.assistant_*`), provisioned once, attested at start, scoped by `(app, tenant, account)` in every statement |
| Runs in-process, inside the request that holds the person's authority | Agents are deployments addressed over HTTP | The loop runs inside the turn request; every tool call is that request's loopback |
| Streaming hooks for blocks | Durable streams of its own events | Our SSE events are exactly the panel's items (text, step, block, proposal) |
| Dependency weight | A framework, Vite and its integrations | No new dependency: one ~250-line provider module over `fetch` |
| Product boundary ("ride on Postgres; don't build what a dependency gives us") | Gives a loop and a store we would not use, and wants its own runtime | The loop is ~200 lines; the parts that matter (authority, storage, blocks) are ours in either case |

Flue was not verified to keep sessions in our tenant-scoped store or to run
inside a request's authority, and both are the point, so the harness is
in-house. What a dependency would give — the agent loop — is the smallest
part; what it cannot give — the person's authority on every call — is the
largest.

The provider is one small interface (`server/assistant/assistantModel.ts`):
`stream(request, onText, signal) → { content, stopReason, usage }`. The two
providers behind it are Anthropic's Messages API and OpenAI's Chat
Completions API, each over plain `fetch` with streaming (no SDK
dependency: the image carries nothing new and the interface is the seam an
SDK would sit behind; OpenAI's mapping lives in
`server/assistant/assistantOpenAI.ts`, including its tool-call mapping and
`finish_reason` translation). The default model is `claude-sonnet-5-5`; an
App may name another. The operator's key is `ANTHROPIC_API_KEY` or
`OPENAI_API_KEY` in the server's environment — never in the App definition,
never sent to the client — chosen by `MISTRI_ASSISTANT_PROVIDER`
(`anthropic` or `openai`; Anthropic unless the operator says otherwise and
only Anthropic's key is set, OpenAI when only its key is set).

A **scripted model** (`server/assistant/assistantScripted.ts`) is the test
double: turns written as data (text, tool calls, the person's words they
answer), so every node, component and browser test runs offline and
deterministic. The operator selects it with `MISTRI_ASSISTANT_SCRIPT=<file>`,
which a server under `NODE_ENV=production` does not read; an App's own tests
pass the script to `startTestApp({ assistant })`, and the server's tests inject
one directly (`setAssistantModel`).

## The tool core

Five tools, the same for every App, so the starting context does not grow
with the App — discovery is a tool, not a preamble:

| Tool | What it does | Authority |
| --- | --- | --- |
| `find` | Search the catalog (resources, views, actions) and records by words | Catalog from `/api/app` and `/api/schema`; records through `/api/run` |
| `describe` | One resource's fields (types, choices from the DSL, references as ids) or one action's inputs | `/api/app`, `/api/schema` |
| `query` | One read in the query language over the person's resources | `/api/run` |
| `show` | Draw a block for the person | Validated, then checked by the read it will draw |
| `run` | Propose an action, a command or a new record | Proposal only; the person confirms |

The starting context is a fixed preamble, the App's name and instructions and
a compact catalog: each resource and view by name, each action by
`resource.action` and label. Field lists, command inputs and choices arrive
only when `describe` asks for them. `test/assistant-context.test.ts` holds
every sample App's starting context (system plus tools) under its token budget,
measured on the App's whole catalog (every role), which bounds every person's.

Results are split: the person sees the whole block; the model is told a
summary — the count, the columns, the first rows with their ids and their
canonical addresses. Record links are canonical addresses
(`shared/appAddress.ts`), which the panel draws as links.

On a record, the panel takes the record as context: the turn names it, and the
actions it offers *now* — fixed actions whose `when` the record meets, the
commands availability allows (`/api/commands/availability`) — so "log a call"
on a lead starts from that lead's verbs.

A page hands the panel the record the person is on (`useAssistant().open({
about: { table, id }, text })`, `components/assistantDoor.ts`): the panel asks
`/api/assistant/about`, which reads the record through the person's own
`/api/run` (grants, field projection, row policy, the lease's tenant) and names
it by its `recordLabel`, and the turn sends it as its `context` as a record
page's would. A record the person could not open is refused there (404, the same
answer for a row outside their rows, a table they are not granted and a record
that is not there) and again by the turn, which reads it afresh: a turn whose
context does not read is refused before the model is called, and a conversation
it began is not kept. It needs `'record'` in `placement`; without it both routes
answer 400, and `mistri check` warns (`component-assistant`).

A resource's rollups and computed columns are columns to the model, as far as
the person is served them (a field grant that hides one leaves it out of their
`/api/schema`, so the assistant never names it): `describe` lists them as
`derived`, a plain read (no `show`) and a record block read them beside the
row's own columns by key, and a condition compares them as a list's filter does.
Each result says what its figures are in (`formats`: money and its currency, kept
in minor units or not, a percent, seconds, a unit), from the served display
rules; a measure's column (`sum(fee)`) is in what its column is in, so a sum of
cents is said as cents.

The stable prefix (tools, then system) carries `cache_control`; what changes —
the moment, the record in view — rides in the person's message, never the
prefix. The moment is one line (`Now: Saturday 2026-02-28, 20:30
(America/Chicago).`) on the wall clock the person's days are counted in: the
App's `ui.timezone`, or the zone their tenant's row names, which is the clock a
condition's `today` is read on.

A record is named everywhere by the resource's `recordLabel` (a column, a path
or a template, read as a list reads it): a proposal's card, a record block,
`find`, the evidence a review shows, and each row `query` returns, which
carries a `label` where its columns do not include the name. Only a resource
with no `recordLabel` falls to the engine's guess at a name column.

A turn takes at most `limits.steps` rounds of tool calls (8 unless the App
names a figure, 32 at most). A round whose every call was refused is not
counted (within twice the allowance of calls), and the call after the last
round is sent with tool use turned off, so the turn ends in words rather than
a note that it stopped.

## Blocks

A block is data the model writes and the server validates, drawn by the App's
existing components in the App's look:

- `table`, `metric`, `chart`, `breakdown` are dashboard sections
  (`Dashboard.tsx`): the same keys an author writes (`from`, `query`, `show`,
  `sort`, `limit`, `by`, `measure`, `shape`), checked against the person's
  readable resources and then asked once through the read the section will
  draw (a table's is the dashboard's own, `dashboardListQuery`), so a block
  that would fail never reaches the panel, and a table that matched nothing,
  or a figure, chart or breakdown with nothing to measure, is
  not drawn: the model is told so and says it in a sentence. A table the model
  names no columns for is the record's name and the columns of the App's list
  view of that table; a column empty in every row drawn is left out. Rows open their
  records; charts and figures are the dashboard's. A chart keeps the shape the
  model asks for; unasked, groups of a kind are bars and a calendar bucket a
  line.
- `record` is one record's identifying fields, read again by the card the way
  the glance reads (`PeekPanel` `useGlance`: `referenceProjection` and one
  `/api/view/run` row by key), so a reference is its record's label, linking
  to its page.

### Acting from a card

A record card carries the record's verbs — the App's `ActionBar` with the
resource's actions, judged by the same `when` read (`rootMatches`) — and Edit,
which opens the record's edit dialog (`pageBridge.openPeek(…, 'modal')`). A
table block whose table has a view with `rowActions` gets that list's ⋯ menu on
each row (`RowActions`), which mounts the same `ActionBar`. So a verb pressed in
the conversation is the verb on the record page: a fixed action writes through
`/api/update` (its Confirm and Reason dialogs included), a command through its
`CommandForm` (`/api/commands/prepare`, then `/execute`), an edit through the record's form. The
card and the row menu are drawn only for a person who may run one of the verbs
(`writeAllowed`, `grantedActions`, `grantedCommands`, as the record page
decides), and the server judges every write again.

**The security model is unchanged.** The assistant still has no authority of
its own and the model still cannot write: these buttons are the person's own
clicks on the App's own write paths, under their session, exactly as on the
record page. What a verb came to is reported to the conversation by
`POST /api/assistant/acted` (`ActionBar` tells the panel through the
`ActionOutcomes` context): it checks the conversation is the person's and the
verb is one they run, appends an `acted` event, and runs nothing — it is a note,
not a write, and the model has no tool that reaches it. The model reads it on
its next turn as text marked as coming from the App, not typed by the person,
and the scripted test model ignores it as words. After a verb the panel
invalidates its queries, so cards and tables read again.

No model-written HTML or JSX, ever: a block is a closed set of keys.

## Conversations

Conversations are kept per person in the App's own database
(`adapters/assistant/`): a conversation row and an append-only event list —
the person's words, the model's content as the API returned it (thinking
blocks and their signatures included, so a continued turn is a byte-identical
prefix; each reply keeps the model that made it, and when the App's `model`
changes mid-conversation the new model reads the earlier replies' words and
calls but not their thinking, which was another model's), tool results with what the panel drew, proposals and their outcomes,
summaries. Every statement names `(app, tenant, account)`; a conversation id
from another person is simply not found. Usage is a row per model call, and
the caps are read from it: tokens per turn (where a call's cached input, the
turn so far read again, counts at a tenth, as it is billed), per person per day,
per App per day (`limits`; a person's day is 200,000 tokens unless the App names
another figure, so an App that forgets a cap still has one), and in a tenant App per tenant per day (the tenant policy's
`assistant.tokensPerTenantPerDay`). A turn past a cap is refused before the model is asked.

A New form or fixed action waiting for the person is a durable pause: the conversation's
state is `awaiting`, and the panel, opened on any device or after a restart,
draws the card again; its outcome continues the turn. Stop aborts the stream
(the server sees the request close and aborts the model call; what was said
is kept). Retry and Edit cut the event list after the person's last words —
the prefix the model saw stays as it was, which is what preserved thinking
asks. A long conversation is compacted by summary: the model summarises the
events before the newest person message into one, and the next call starts
from it.

A conversation untouched for 90 days is purged, its events with it, every six
hours while the server runs, as a tenant App's are (`assistantRetention.ts`).
There is no key for it in the App: a tenant App's policy may set its own period
(`assistant.retentionDays`), and an ordinary App keeps the default. Usage rows
are not conversations and stay, since the caps and the bill read them.

The store is provisioned like every other, once, by the operator
(`provisionStores(<the database>, { app: { definition } })` from
`@mistriwork/mistri/maintenance`, which makes every store the App declares;
`only: ['assistant']` names it alone and is refused for an App with no `assistant`), attested when an App that declares an assistant
starts with a model to reach, and never created by serving. A server with no
model (no `ANTHROPIC_API_KEY`) neither offers the assistant nor asks for its
store, so an App that declares one still starts everywhere else.

## The panel

Loaded on demand: the first page carries the trigger alone — one icon button
beside the account's, dressed by the bell's rules already in the first paint,
its glyph riding the App payload — and the panel, its stylesheet and
everything it draws with are a chunk of their own, fetched when the button is
first pointed at or pressed. The trigger's box is held from the moment the bar
is drawn, so nothing in the bar moves when it arrives. The panel stands beside
the page, not over it: no scrim, and the page stays live under the person's
hand. Streaming
text appears as it is written with nothing pulsing; tool steps are one quiet
line each, folded; blocks reserve their height before their rows arrive so
nothing below them moves; the composer is pinned at the panel's foot. Enter
sends, Shift+Enter breaks a line, Escape stops a running turn and then closes.
On a phone the panel is the whole screen. A turn says "Working…" the moment it
is sent, still text in the muted ink, and then what each tool is doing as it
runs ("Reading lead…", the `running` event's `label`), until the model's words
arrive. A turn cut off on the way — the network gone, the server restarted, a
proxy's bare 5xx, a stream closed before its `done` — says the connection to
the server dropped, with Try again: retried from the person's words when the
server had kept them, else sent as it was. A conversation the server refuses
to open says why, with New conversation beside it; one that is gone starts a
new one quietly. The panel reopens on its last conversation only for the same
account and customer.

**One column.** Wide — full screen, or the page — the conversation reads in one
centred column of at most 760px: the words, the person's messages (at its right
edge), the folded steps, tables, charts, record cards and proposals all stand
between the same two edges, and a wide table scrolls inside the column rather
than leaving it. A record card's fields are never fewer than two a row, so on a
phone it is a compact grid. The composer is a light field one line tall that
grows with its words (to about eight lines, then scrolls), with Send beside it:
quiet until there is something to send, then the one filled action. While a
proposal waits, the field is shut and says why over itself — a dot and "Waiting
for you to confirm or decline.", which is also the field's description — so a
grey Send is not the only sign. An empty conversation draws its intro, starters
and composer as one group in the middle of the pane, as a new chat opens.

**Full screen.** A labelled button in the head (`aria-pressed`) widens the panel
over the content area and back: the panel's left edge moves to `#content`'s,
measured on the zoom-aware ruler, and nothing beneath it moves (the e2e
measures layout shifts). The conversation takes the one column above. It is not
animated (a frequent toggle; motion doctrine). The choice is remembered per
person and App in `localStorage` (read and written in try/catch). Escape steps
back to the side panel first, keeping the focus where it was, then closes. A
phone has no full screen to go to and shows no button.

**Starters.** `starters` (up to six one-line questions) are offered as a grid
of buttons on an empty conversation; one sends as the person's words. A
starter with `roles` is served only to a person holding one of them, and the
payload carries no role list.

**The conversation list.** One component (`ConversationList.tsx`) is the
panel's Conversations view and the page's rail. It is a flat inbox, not a stack
of cards: a quiet line per conversation (its title, cut with an ellipsis and
whole in its `title`, and its day — "Today", "Yesterday", a weekday within the
week, then "Sep 4"), no border and no fill at rest, a faint fill on hover, and
a quiet tint of the accent and a medium title for the current one. What needs
the person comes first: a conversation in the `awaiting` state sits under
"Waiting for you" with a small accent dot. The rest fall under Today,
Yesterday, Earlier this week (the five days before) and Older. Days are
calendar days in the App's `ui.timezone`, counted from the clock as it is now:
a list left open over midnight moves its rows within the minute. While this
panel's turn runs, its row says "Working" where the time would be, and nothing
pulses. Rename and Delete are in a row's ⋯ menu, one quiet trailing mark that
shows on hover or focus and always on touch (the list rows' rule); the page's
head carries the same menu beside the open conversation's title, which heads
the page in place of the bare "Assistant". Rename edits the title in place
(`POST /api/assistant/rename`; the row keeps its place). Delete asks first in
a dialog, because an App keeps no undo.

**Search.** The box — a small filter field labelled "Filter conversations",
inset in the list and marked with a funnel, so it is not taken for the App's
search — filters titles as the person types, from the list already
loaded. After a short pause it also asks `/api/assistant/search`, which is one
statement scoped by `(app, tenant, account)` on SQLite and Postgres:
`lower(body_json) LIKE ? ESCAPE '!'` over the person's and the model's events
only, with `%`, `_` and `!` escaped, at most 400 candidates and 20 answers. Each
candidate is then confirmed on its words alone, so what a tool was asked or
answered never matches. No index is added: a person's conversations are few,
and the owner index narrows them first. An answer carries one muted line of the
words, cut on word edges, with the match marked. Escape empties the box before
it closes anything.

## The page

`placement: ['panel', 'page']` gives the assistant a room at
`/<app>/assistant`, and a conversation `/<app>/assistant/<id>`
(`appAddress.ts` `ASSISTANT_ROOM`, claimed only by an App that has the page; a
view may not take the key). Nav places it by the word `'assistant'`, once;
where nav does not, it closes the menu. It is the panel's component in a room
mode (`AssistantRoom`), loaded on demand like the panel, so a first page
carries none of it: conversations in a rail on a desk and, on a phone, a sheet
from the left over the conversation, which stays in sight beside it (the head's
first control opens it),
the composer at the foot, the conversation id riding the walk entry's `tab`
so a new turn's id becomes the address without leaving the room. It is
offered, like the panel, only where the payload's `assistant` is (a role it is
not offered to, or a server without a model, has neither).

## In a tenant App

What leaves the platform is the person's messages and the rows their own reads
return, sent to Anthropic with the server's `ANTHROPIC_API_KEY`; the platform
owner holds that key and its bill, never a tenant.

- **A conversation is one tenant's.** It is stored with `(app, tenant,
  account)`, listed and resumed only in that tenant, so switching customer
  switches the panel's history. The browser never names the tenant: it sends
  its tab's lease, the host recovers that lease as this login (admitting the
  membership again) and takes the tenant from it (`tenant/tenantAssistant.ts`).
  An id from the other tenant is not found; a request that names a tenant is
  refused. The assistant's page (`placement: 'page'`) is a tenant room: it is
  served inside a customer, and a nav that places it in a `platform` group is
  refused where it is written (`shared/appTenancy.ts`).
- **Every tool call is a tenant request.** The assistant's reads go to the
  tenant data server on the lease, with the same membership check and read
  scope a page's own fetch gets, admitted per call: a person removed
  mid-conversation is refused at the next call.
- **The switch is the platform owner's.** Each tenant's assistant is off until
  an operator turns it on in **Account → Manage tenants** (`setTenantAssistant`),
  naming a consent reference; every change is journaled with who, when and that
  reference. A tenant's own admin, where `delegates` grants it, may turn it
  off, never on. It is read on every request and before every model call: off,
  the panel is not drawn and the routes answer 403.
- **A support session has no assistant**, nor does the platform realm.
- **Usage** by tenant, by day or by month, with a CSV download, is a tab in
  Manage tenants for an operator who may set the switch.
- **Retention.** Conversations untouched for `assistant.retentionDays` (default
  90) are purged every six hours while the host runs; closing a tenant deletes
  its conversations and switch with it. Token counts stay: they are the bill.

## Presentation surfaces, reasoning & generative UI

- **First-class surfaces (`AiAssistantSurface`, `AiModeSwitcher`):** `AssistantPanel` and `AssistantRoom` run over `@mistriwork/ui` `AiAssistantSurface` backed by UI SDK `Drawer` and `Resizable`. Readers switch seamlessly between **sidebar** (non-modal docked edge panel), **floating** (non-modal corner-pinned resizable window), **fullscreen** (content-bounded wide canvas), and **page** (`/{app}/assistant` split workspace) without unmounting the thread, losing composer focus, or interrupting an active stream. Apps can narrow or default modes via `presentations` and `defaultPresentation`.
- **Reasoning (`AiReasoning`):** Thinking traces from Anthropic (`thinking_delta` / `redacted_thinking`), OpenAI (`reasoning_content` / `reasoning_effort`), Gemini (`thinkingConfig` / `thought`), and scripted/cassette replays stream live as `event: reasoning` SSE events, persist with per-block timing beside verbatim provider blocks, and render in a collapsible UI SDK `Collapsible` + `ScrollArea` disclosure (`reasoning: 'collapsed' | 'expanded' | 'hidden'`). Setting `effortPicker: true` exposes a per-turn effort selector in the composer.
- **Expanded generative UI blocks:** `show` validates and composes `table`, `metric`, `metrics` (2–4 KPI strip), `chart` (bar, line, donut, waterfall, treemap, heatmap, scatter), `breakdown`, `funnel`, `board`, `timeline`, `record`, `callout` (over `@mistriwork/ui` `Callout`), and `tabs` (over `@mistriwork/ui` `Tabs`), adapting via `@container assistant-pane` across floating, sidebar, fullscreen, and page widths.
- **Programmable agent harness (`@mistriwork/mistri/agents`):** Server-only entry exporting `defineAgent`, `defineTool`, `defineSkill` (progressive on-demand disclosure), `defineBlock` (author-defined server-resolved generative UI blocks), `runAgentTurn` (hooks, artifact offloading, isolated subagent `delegate`), `createDurableAgentWorkflow`, `bindAgentChannel`, `defineAgentEval` / `runAgentEval`, and the multi-provider registry (`registerAssistantProvider`, `geminiModel`, `openaiCompatibleModel`, `withModelFallback`, optional `SandboxAdapter`).
- **Scoped persistent memory (`assistant.memory`):** Stored in `__mistri_assistant_memory` (`mistri.assistant_memory` on Postgres, store layout v2), scoped by `(app, tenant, account)` for `'person'` notes and `(app, tenant)` for `'app'` shared workspace notes. `sharedRoles` restricts who may write or delete shared workspace notes; `maxItems` evicts the oldest note per scope. Exposed to the model via `remember` / `forget` (omitted in Ask mode, delegated subagents, and agents declaring `memory: false`) and to the person via `/api/assistant/memories` and an on-demand **Memory Drawer** (`AssistantMemoryDrawer.tsx`).
- **Authority-scoped knowledge & inline citations (`assistant.knowledge`):** Declarative resource-backed sources (`resource`, `fields`, optional `title`, `description`, `where`, `roles`, `limit`) searched strictly through the person's own loopback HTTP session (`context.run`), enforcing grants, hidden columns, and row policies. Returns numbered excerpts (`[1]`, `[2]`, …) with verifiable Mistri record addresses rendered as clickable inline citation pills and a hairline **Sources** shelf beneath each reply (`AssistantCitations.tsx`).
- **Durable background agent runs, schedules & event triggers (`assistant.backgroundRuns`):** Declarative async execution (`maxConcurrent`, `maxSteps`, role-scoped `presets`, cron `schedules` with IANA `timezone`, and record-change `triggers` on `create`/`update` with optional `fields` & `cooldownSeconds`) stored in `__mistri_assistant_run` and `__mistri_assistant_automation` (`mistri.assistant_run` / `mistri.assistant_automation` on Postgres, store layout v2). Every run owns a real durable conversation in `__mistri_assistant_conversation` + `__mistri_assistant_event`. `POST /api/assistant/runs` returns `202 Accepted` immediately while execution continues asynchronously under a detached viewer-scoped loopback session, streaming live updates over `GET /api/assistant/runs/stream`, pausing durably at approval checkpoints (`awaiting` → `POST /api/assistant/runs/resolve`), deduplicating cron slots (`last_slot`), and surfacing per-person enable/pause toggles and `Run now` controls in the on-demand **Run Monitor** (`AssistantRunMonitor.tsx`).
- **Live Trace Inspector & Declarative App Evals (`assistant.evals`):** Structured step-by-step trace analytics (`GET /api/assistant/runs/trace`) over persisted runs and conversations (`reasoning`, `tool`, `block`, `proposal`, `delegation`, `answer` spans with token/citation/latency rollups) paired with an on-demand ephemeral eval suite runner (`POST /api/assistant/evals/run`) that grades `answerMatches`, `expectedTools`, `forbiddenTools`, `expectedBlocks`, `expectCitations`, `expectReasoning`, `maxTokens`, and `maxSteps` under the viewer's live loopback authority without polluting conversation history or mutating records. Surfaced via the **Trace** detail view and **Evals** tab in `AssistantRunMonitor.tsx` / `AssistantObservability.tsx`.
- **Declarative External Tools, MCP Tool Bridge & Signed Inbound Webhooks (`assistant.externalTools`, `assistant.webhooks`):** Outbound `http` (`GET`/`POST`) and `mcp` (Streamable HTTP JSON-RPC 2.0 `tools/call`) tools route strictly through Mistri's SSRF-protected egress client (`egress.request`) with server-only `${ENV_VAR}` expansion, typed parameter validation, role scoping, and `access: 'write'` approval checkpoints (`POST /api/assistant/external/execute`) so external mutations never auto-execute. Signed inbound webhooks (`POST /api/assistant/webhooks/:app/:id`) verify constant-time HMAC-SHA256 signatures over raw bytes (`secretEnv`, `signatureHeader`) and launch durable background runs with zero private-row escalation on authenticated apps. Browser payloads strip all URLs, credentials, role lists, and secret environment variable names.
- **Live Multi-Provider Routing, Fallback Chains & Cost Telemetry (`provider`, `fallbackModels`):** Apps and individual named agents (`assistant.agents.<id>`) may declare `provider` (`anthropic`, `openai`, `gemini`, `openai-compatible`) and ordered `fallbackModels` (bare model names or `provider:model` specs). `resolveAssistantModel` infers the target provider from model prefixes or explicit `provider`, routes across built-in and `registerAssistantProvider` backends, and wraps `fallbackModels` in `withModelFallback(...)` for automatic resilience. Trace Inspector and Evals Scorecard surface resolved `model`, `provider`, prompt cache read/write token counts, and estimated USD cost (`estimateModelCostUsd`).
- **Declarative Progressive-Disclosure Skills (`assistant.skills` + `load_skill`) & Live MCP Server Discovery (`assistant.mcpServers`):** Apps declare reusable instruction skills (`label`, `description`, `instructions`, optional `roles`) and agent-level `skills` allowlists; only concise names and descriptions enter the system prompt while full `instructions` load on demand through the built-in `load_skill` tool (and are stripped from `/api/app`). Declarative `mcpServers` (`url`, optional `authHeader`/`authValue`, `defaultAccess`, `allowTools`, `roles`) support live Streamable HTTP JSON-RPC 2.0 `tools/list` discovery (`POST /api/assistant/mcp/discover` with 60s caching and SSRF protection), automatically merging namespaced `<server>__<tool>` tools into turns, background runs, evals, and write-approval checkpoints while stripping server URLs and credentials from browser payloads.
- **Client Context Chips, Resumable SSE, Gallery & Calendar Blocks (`useAssistantContext`, `Last-Event-ID`, `gallery`, `calendar`):** Custom pages and components can register live read-only context via `useAssistantContext({ id, label, summary, data? })`, surfaced as dismissible chips above the composer (`PageContextChips`) and forwarded as validated `pageContext` on `POST /api/assistant/turn`. Background run SSE streams (`GET /api/assistant/runs/stream`) emit monotonic `id: <seq>` frames backed by a bounded per-run event buffer and honor `Last-Event-ID` / `?after=` cursor replay for lossless client reconnects. Built-in `show` blocks now include `gallery` (validated visual record cards with safe-URL filtering) and `calendar` (chronologically day-grouped record agenda), both rendered via a lazily loaded `AssistantRichBlocks` chunk so first-paint budgets stay untouched.
- **Per-Role Instructions, Opt-in Low-Risk Auto-Approved Commands & Model Usage Rollups (`roleInstructions`, `autoApproveCommands`, `GET /api/assistant/usage`):** `roleInstructions` maps declared App roles to viewer-scoped prompt guidance merged automatically inside `resolveAgentAssistant` across turns, subagents, background runs, automations, and evals without leaking to `/api/app` or other roles. `autoApproveCommands` allows App authors to name specific low-risk business commands (`commandId` or `resource.actionId`) that `run` executes directly through the viewer's own loopback `/api/commands/execute` (preserving full role grants, row policies, tenant leases, validation, and command journal audit) rather than pausing in the review queue. `GET /api/assistant/usage` aggregates per-`(provider, model)` token volume, prompt-cache hit rate, and estimated USD cost across the person's conversations, surfaced as a hairline editorial rollup strip in the Run Monitor.

- **First-class MCP client & scoped bridge (`@mistriwork/mistri/mcp`) and ACP support (`mistri acp`, `@mistriwork/acp`):** `@mistriwork/mistri/mcp` exports Mistri's zero-dependency `createMcpClient` (MCP `2026-07-28` `server/discover` + `2025-*` `initialize` fallback, Streamable HTTP JSON & SSE responses, `Mcp-Session-Id`, `nextCursor` pagination, full recursive `validateJsonSchema`, resources, and prompts — also powering `assistant.mcpServers`), `mcpToolsToAgentTools`, and `createScopedMcpBridge` (loopback ephemeral-bearer Streamable HTTP MCP server for passing least-privilege Mistri tools into external ACP agents). `@mistriwork/mistri/agents` adds `createPermissionBroker` (`plan`/`ask`/`auto` modes with mid-turn pause/resume and per-principal session `allow_always` LRU), the `ExternalAgentRuntime` seam, and `createMistriAcpAgentSession` (also exposed via `mistri acp`). The opt-in `@mistriwork/acp` workspace package implements the ACP v1 client/host runtime (`createAcpClient`, `createAcpAgentRuntime`, `createStdioMcpClient`, `SandboxAdapter` `fs/*` + `terminal/*` delegation, allowlisted child environments, and `claudeCodeAcp` / `codexAcp` / `geminiAcp` presets).

## Not yet

- Cross-app federation and workspace-level multi-App assistants.

