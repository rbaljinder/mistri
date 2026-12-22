---
title: Status & roadmap
description: The 1.25.0 scope, stable and preview features, current limitations and planned work.
---

The scope of this release, stable and preview features, current limitations and planned work.

```sh
npx @mistriwork/mistri check --app .
#   preview: This App uses Preview features (…). They work as documented and may change in any 1.x release.
```

This site describes **mistri 1.25.0**. The App framework is split out of tablewalk, which stays the standalone database browser. A save is a fixed number of
database round trips, the runtime forgets what it wrote about an App after the App's own retention windows, and on
PostgreSQL the runtime lives in one schema named `mistri`. There is no upgrade from a tablewalk 0.9 App database.
Each version's full list is in the changelog (`CHANGELOG.md`).

## Stable and preview

**Stable**: the documented shape holds; a change is named in the changelog.
Every feature below is stable unless marked **Preview**. A Preview feature is
enforced on the server as documented, but its shape may change in any 1.x release,
outside the compatibility promise; `mistri check` lists the Preview features
an App uses, as information. `mistri deploy` with `@mistriwork/cloudflare` / Cloud Run / AWS ECS Fargate stays Preview until live cloud credentials exercise Cloud Run and ECS end-to-end. The [compatibility promise](/docs/compatibility/) covers the rest. The kernel, tenant Apps (including custom tenant domains, platform email fallback, and saved forms with `link`), SAML, SCIM,
flows and machines, the assistant (core and extended multi-agent, background runs, memory, knowledge, MCP, skills, evals, custom blocks), `@mistriwork/mistri/agents`, `@mistriwork/acp`, `@mistriwork/agent-ui`, row-policy triggers (`resources.<t>.triggers`), horizontal PostgreSQL sharding (`sources.*.sharding`, `resources.*.placement`, `mistri shard move`, and `provisionPostgresShardDirectory`), behavior analytics (`analytics`, `useAnalytics`, `mistri analytics`, `inspectFunnel`, `pruneAnalyticsEvents`), the Suite Console (`mistri suite`), public custom sites, web platform primitives (`defineLayout`, `auth.public.cache`, `ui.rewrites`, `ui.redirects`, `defineRoute`, `defineWebhook`, `defineMiddleware`), `@mistriwork/ui`, control kits (`uiKit`), `@mistriwork/mistri/behaviors`, `/views`, `/charts`, `/primitives`, feature flags, audiences, experiments, `@mistriwork/mistri/openfeature`, joined data and CTEs, `@mistriwork/mistri/react/headless`, embed router adapters (`@mistriwork/mistri/react/next`, `/react-router`, `/tanstack-router`), `mistri doctor`, `mistri policy explain`, `mistri diff`, command aggregates, `roundTrips`, `replay`, `gantt()`, `ui.pwa` (installable, shell-offline, and opt-in offline read cache + queued mutation sync), `create-mistri`, full-text `search` (`@mistriwork/mistri/search`, `@mistriwork/search-sqlite`, `@mistriwork/search-postgres`, `@mistriwork/search-typesense`), `@mistriwork/challenge-turnstile`, integrations and durable workflows are
stable.

### The App DSL

| Feature | Status |
| --- | --- |
| Resources, list and dashboard views, tabs, filters, `sort`, `order`, saved views, `favorite`, `rowActions`, `totals`, `density` | Stable |
| `home` rules, `nav`, nav groups, menu icons, the icon rail and a nav entry's `color` dot | Stable |
| Canonical addresses (`/leads/127`), `path`, natural keys (`address`), public slugs, `mistri check --routes` | Stable |
| Checklist, queue, board, split, calendar, cards and tree presentations; the filter rail (`filterBar: 'rail'`) and a text filter's suggestions (`suggest`) | Stable |
| Cards read through a reference (`vehicle_id.title`, an image's `about`); a calendar's shaded spans (`backdrop`); a conversation's other side (a timeline's `side`) | Stable |
| Board cards' `category` and `footer`, a board's lane `sum` and `folded` lanes | Stable |
| Pages, display rules, record names (`recordLabel` templates) | Stable |
| Display rules `format: 'duration'`, `'avatars'`, `'rating'`, `'color'`, `'time'`, `'month'`, `'year'`, `'json'`, `'qr'`; `icon`, `colors`, `ring`, `slider`; video and audio file previews; the JSON editor, code scanner (`scan`) and signature pad (`signature`) | Stable |
| Record history (`history()`), notifications (`notify`) and the inbox | Stable |
| Rollups (`rollup.count`, `sum`, `avg`, `min`, `max`, `latest`) | Stable |
| Joined data (`include` on reads and queries, `.select()`/`getMany`/`by`, SQL CTEs via `ctx.cte`, `defineQuery`/`derived`), nested `defineMessages` | Stable |
| Editing, autosave, lists edited in place (`editable`), virtualized **Sheet** spreadsheet mode (`Table \| Sheet` with range selection, TSV copy/paste, drag-fill, undo/redo, and version-checked saves), and **Set field…** | Stable |
| Live sync, collaborative presence soft field locks (`/api/live/presence` `activeField` & `surface`), and non-clobbering SSE remote record merge | Stable |
| Files and attachments (`file`), tags (`tags`), CSV import (`import`) | Stable |
| A resource's `search` and `mistri --reindex`: pluggable search packs `@mistriwork/search-sqlite` (SQLite FTS5, no external engine), `@mistriwork/search-postgres` (Postgres tsvector + GIN in your deployment's own database), and `@mistriwork/search-typesense` (Typesense over core egress) via `@mistriwork/mistri/search` or `createHandler({ search })`, plus the built-in `memory` provider | Stable |
| An installable PWA (`ui.pwa`): the App's manifest, worker, painted icons, offline page, plus opt-in scoped offline read cache and idempotent queued mutation sync (`ui.pwa: { offline: { reads, queue } }`) | Stable |
| Resource `validation`, transitions (`machine`) and an action's `reason` | Stable |
| A machine state's `after` and a resource's `at` timers, which run through the jobs, and a machine's service-only moves (`by`) | Stable |
| Dashboards: metrics, charts, breakdowns, `rows`, `activity()`, section `windows`, interactive `embed`, `firstRun()` | Stable |
| `funnel()`; chart shapes `stacked`, `scatter`, `heatmap`, `waterfall`, `treemap`; `target`; `find()`; `week`, `weekday`/`hour` groups | Stable |
| Dashboard `banner()`, `breakdown` `shape: 'steps'`, a donut's `total`, `curve: 'smooth'`, `windowControl: 'button'` | Stable |
| Gallery, `headline()` (and its earlier figure, `was`), `card()`, facts, sheet and property-rail sections, section `tab`, ordered workflow strip, related cards, `related(…, { same, near })` | Stable |
| The Gantt presentation (`gantt()`, `kind: 'gantt'` and its keys) | Stable |
| `roundTrips(response)` in `@mistriwork/mistri/testing`: the database flights a request made, for a test to hold a budget with | Stable |
| `replay(cassette)` in `@mistriwork/mistri/testing`: the assistant answered from recorded model replies, offline | Stable |
| Triggers a row-policy App names (`resources.<t>.triggers`): their keyed effects proven inside the person's rows, approved in `authority.lock`, kept in record history and announced to live sync ([row access](/docs/row-access/#triggers-the-app-names)) | Stable |
| Reactions under a timeline's entries (`reactions: { from, kinds, command }`) | Stable |
| A value's copy button (`copy: true`), the zone a moment is said in (`timezone`), a whole amount without minor digits (`whole: true`, `round: true`), the `address` format, and a dashboard metric's `figure: 'compact'` | Stable |
| A list's `group` and `summary`, a calendar's `span` (`'week'`, `'day'`), a form field's reference `tree`, and the crumb bar's `home` and `top` | Stable |
| Narrowed resources (`resources.<t>.query`), JSON-member `computed` text columns, and section keys `[kind=current].opens`, `[kind=fields].empty` and `[kind=headline].subtitle` | Stable |
| Row-defined fields (`defined`) | Stable |
| Flows from rows (`flows`, `flowRunner`, the `flows()` and `diagram()` sections, `mistri flows start`) | Stable |
| Forms with groups and `when`; multi-step forms (`form.steps`) | Stable |
| Money in minor units (`minor`, `currency: { column }`), a form's `lines` and `live` values | Stable |
| Command forms (`form` views) and public forms: saved on every step, `statusCheck` and its page, `keyed` inputs, `link` to an account (including tenant Apps) | Stable |
| A status check's one-time code by email or an integration's channel (`statusCheck.stepUp`) and a link by verified email (`link.email`) | Stable |
| Public custom sites and landing pages: signed-out reads (`auth.public`), `ui.site`, `ui.footer`, `photos`, `<Photos>`, `<ListFilters>`, `open: { page }`, atomic `claim()`, first-paint SSR | Stable |
| Public HTML caching (`auth.public.cache`), internal rewrites (`ui.rewrites`), object redirects (`ui.redirects` with `{ to, status }`), and nested layouts (`defineLayout` from `@mistriwork/mistri/page`) | Stable |
| The header's New menu (`ui.shell.new`) | Stable |
| [Custom components](/docs/custom-components/): `component()`, sections, value renderers, inputs, `customList()`, `useCommand`, `ui.csp`, public surfaces | Stable |
| [Free-form pages](/docs/custom-components/#free-form-pages) (`definePage` from `@mistriwork/mistri/page`, `pages/*.page.tsx`), their loaders and blocks, and a role's `service` | Stable |
| [Control kits](/docs/control-kits/) (`uiKit`, `defineUiKit` and `UiKitSlots` from `@mistriwork/mistri/page`, `@mistriwork/ui/conformance`) | Stable |
| [The behaviors](/docs/behaviors/) a component is built on (`@mistriwork/mistri/behaviors`: `Sortable`, `Transfer`, `Days`, `Spans`, `Scrub`, `Pick`, `Turns`, `Widths`, `Editable`) and the bundled views, charts and operational controls (`@mistriwork/mistri/views`, `@mistriwork/mistri/charts`, `@mistriwork/mistri/primitives`) | Stable |
| [The assistant](/docs/assistant/) (`assistant()`): panel, floating and full-screen presentations, multi-agent delegation (`agents`, `defaultAgent`), `backgroundRuns`, `memory`, `knowledge`, `mcpServers`, `externalTools`, `skills`, `evals`, `customBlocks`, `provider`/`fallbackModels`, `reasoning`/`effort`/`effortPicker`, `roleInstructions`, `autoApproveCommands`, `webhooks`, and `useAssistantContext` | Stable |
| Horizontal PostgreSQL sharding (`sources.<name>.sharding`, `resources.<name>.placement`, `mistri shard move`, cross-shard `mistri check` diagnostics, and per-shard read replicas) | Stable |

### Looks

| Feature | Status |
| --- | --- |
| The eleven built-in looks: Workshop (the default, set in Barlow), Lumen (set in Inter), Mono, Ledger (figures in IBM Plex Mono), Atelier (titles in the machine's book serif), Graphite, Gallery, Parlor (set in Onest and Gabarito), Signal (Geist Mono over Inter on a dot-matrix field), Porcelain (light Porcelain / dark Obsidian) and Storefront (Newsreader editorial serif over crisp white and warm ivory); `defineTheme`, `ui.theme` and `customThemes`; the fourteen palettes every look offers; the theme validator in `mistri check` | Stable |
| Tenant branding (`branding`, `brandingForm()`, the `branding` store) | Stable |

### Access, commands and data

| Feature | Status |
| --- | --- |
| Sign-in, role grants for resources, fields, commands and operations | Stable |
| Fixed actions granted without write (`auth.roles.<role>.actions`) | Stable |
| Account administration and settings records | Stable |
| Row policies (`auth.rows: 'policy'`), named sources | Stable |
| Tenant Apps (`auth.rows: 'tenant'`, the platform realm, invitations, public intake, delegated administration, support access, custom tenant domains with DNS TXT verification via `mistri tenant domain`, and platform email fallback), a form's `realm` | Stable |
| Commands: declared inputs (including `field.files`, `field.signature`, `field.time`, `field.int`, `as: 'rating'`, `'scan'`, `'color'`, and `field.reference({ tree })`), typed `db`, checked record, `refuse`, output shapes, `actor`, `prepare()` | Stable |
| The command aggregates in `@mistriwork/mistri/commands`: `count`, `sum`, `avg`, `min`, `max`, `period` and the types that go with them (`Grouped`, `Measure`, …) | Stable |
| Custom App routes (`routes/*.route.ts`, `defineRoute`, `defineWebhook`) and scoped middleware (`middleware.ts`, `defineMiddleware`) | Stable |
| Command `lookup`, `effects` and webhooks; events, jobs and typed AI decisions (`@mistriwork/mistri/jobs`, `defineDecision`, `defineDecisions`, `--jobs`); the App's default `track` | Stable |
| Durable workflows (`@mistriwork/mistri/workflows`), their `workflows` operations grant and `createWorkflowDriver` | Stable |
| Email (`"kind": "email"`): notify `email` and `mentions`, step-up codes, links by verified email, and tenant App platform email fallback | Stable |
| Tenant App mail (`defineJobs` `mail`): the signed inbound webhook, the send loop with DKIM, signed record links, `mistri mail-dns` | Stable |
| HTTP sources (`--openapi`, `--from-openapi`, `"kind": "http"`) | Stable |
| [Sign-in from a host app](/docs/embed-sign-in/) (`"kind": "embed"`, `/api/auth/embed/exchange`) | Stable |
| [Read replicas](/docs/performance/#read-replicas) (a connection's `"replicas"`), sealed L2 Valkey cache with Pub/Sub invalidation, and fair pool admission | Stable |
| The App API and App MCP (`api`, `api.auto`, `api.explorer` at `/$docs`, `/$whoami`, `--app-mcp`, `mistri api-token`, `mistri api init`, `mistri new --api`, the OpenAPI JSON/YAML and AsyncAPI exports, `compare-openapi`, `mistri api client --hooks`), over loopback or, with `api.network`, beyond it | Stable |
| `mistri build`, `mistri doctor`, `mistri policy explain`, `mistri policy verify`, `mistri diff`, `mistri acp`, `mistri mcp` | Stable |
| [App testing](/docs/testing-apps/) (`@mistriwork/mistri/testing`, `@mistriwork/mistri/ui/testing`) and [service virtualization](/docs/service-virtualization/) (`mistri virtual`) | Stable |
| [Feature flags](/docs/dsl-flags/#feature-flags), `useFlags`, command `enabledBy`, scoped flag capabilities, `@mistriwork/mistri/openfeature` | Stable |
| [Suite Console](/docs/suites/#flags-and-console): targeting, rollouts, history and revision-checked changes; Welch continuous & sequential mSPRT experiment monitoring; its Operations and Analytics rooms (the `jobs`, `deliveries`, `stores`, `analytics` and `workflows` operations grants); its Governance room (an App's `admin` role) | Stable |
| [Behavior analytics](/docs/analytics/): `analytics` collection and funnels, the `analytics` store and sinks, sink presets (Segment, PostHog, Amplitude, GA4, a warehouse), `useAnalytics` | Stable |
| [Experiments](/docs/experiments/) (`experiments`, `experiment()`, a role's `experiments`, `defineExperimentConversion`, `useVisitor`, `mistri experiments`) and [audiences](/docs/dsl-flags/#audiences) (`audiences`), on an App's public forms and a tenant's public intake too | Stable |
| [SCIM provisioning](/docs/scim/) (`"kind": "scim"`, a directory's accounts and leavers) | Stable |
| [Mounting an App in your server](/docs/mount-in-your-server/) (`@mistriwork/mistri/handler`) | Stable |
| [Embedding in a React app](/docs/embed-in-a-react-app/) (`@mistriwork/mistri/react`) and headless React hooks (`@mistriwork/mistri/react/headless`) | Stable |
| The embed router adapters (`@mistriwork/mistri/react/next`, `/react-router`, `/tanstack-router`) | Stable |
| Programmable server agent harness (`@mistriwork/mistri/agents`, including `runMultiAgentDag` / `validateAndLayerDag` / `formatAgentDagSseEvent`), ACP host (`@mistriwork/acp`) and agent workbench UI (`@mistriwork/agent-ui`, including `<AgentDagView>` & `useAgentDagStream`) | Stable |
| [Integrations](/docs/integrations/) (`@mistriwork/mistri/integration`, a jobs module's `integrations`, a command's `integrations` and `send(...)`, `integrationsForm()`, a `notify` rule's `send`) and effects on a tenant App | Stable |

### The packages

`@mistriwork/ui` is Stable: both mistri Apps and the database browser are drawn with its standalone React primitives.

| Package | What it is | Status |
| --- | --- | --- |
| `@mistriwork/mistri` | The App framework and its command (`npx @mistriwork/mistri`) | Stable |
| `create-mistri` | Project scaffold (`npm create mistri`) | Stable |
| `tablewalk` | The [database browser](https://tablewalk.dev) and its MCP server (`npx tablewalk`), released from [its own repository](https://github.com/rbaljinder/tablewalk) | Stable |
| `@mistriwork/ui` | The React primitives both are drawn with, usable [on their own](/docs/mistri-ui/) | Stable |
| `@mistriwork/search-sqlite` | SQLite FTS5 search provider pack over Node's built-in `node:sqlite` | Stable |
| `@mistriwork/search-postgres` | PostgreSQL `tsvector` + GIN search provider pack over `pg` | Stable |
| `@mistriwork/search-typesense` | Typesense search provider pack over core egress | Stable |
| `@mistriwork/challenge-turnstile` | Cloudflare Turnstile human-check pack for public doors (`auth.challenge`) | Stable |
| Dev observer activity | Inspect workflow progress, log-only notification mail and role grants on loopback | Stable |
| `mistri mail preview` | Read-only eligibility report for due customer notices in one App and tenant scope | Stable |
| `mistri simulate` | Trusted workflow scenarios, fixture commands and calls, controlled time, decisions and worker restarts | Stable |
| `mistri add` | Reviewed sign-in, approvals, notifications, workflow and API additions with `--dry-run` / `--apply` | Stable |
| `mistri plan` | Offline capability catalog, request matching, optional App inspection and JSON output | Stable |
| `@mistriwork/cloudflare` and `mistri deploy` | Deploy orchestration (`init`, `plan`, deploy/rollback) for Cloudflare Containers, Google Cloud Run, and AWS ECS Fargate | Preview |
| `@mistriwork/acp` | Opt-in ACP v1 host runtime, coding-agent presets, workspace/worktree sandboxes and stdio MCP client | Stable |
| `@mistriwork/agent-ui` | Opt-in React workbench, orchestrator, live DAG stream (`@mistriwork/agent-ui/agent-dag`), and AI IDE primitive kit (including `@mistriwork/agent-ui/pierre` and `@mistriwork/agent-ui/style.css`) | Stable |
| `@mistriwork/engine`, `@mistriwork/kit` | The engine and the shared client both install; internal, with no promise to an App's author | Internal |

### Entry points

Every public import path of the published packages, with the status its
documentation gives it. An entry point marked Stable is under the
[compatibility promise](/docs/compatibility/) except for the Preview names it
exports, which the tables above mark one by one. The `schema/*` pattern export
and `package.json` are files, not entry points.

| Entry point | What it is | Status |
| --- | --- | --- |
| `mistri` (the command, `node_modules/.bin/mistri`) | The [command line](/docs/cli/) (`deploy` is Preview) | Stable |
| `@mistriwork/mistri/app` | Types for an App's `app.ts` | Stable |
| `@mistriwork/mistri/page` | `definePage`, `defineLayout`, `defineUiKit`, `useAssistantContext`, and the free-form page API | Stable |
| `@mistriwork/mistri/ui` | Custom components, `useCommand`, `useFlags`, `useVisitor`, `useAnalytics`, `useAssistantContext`, the kit | Stable |
| `@mistriwork/mistri/ui/testing` | Rendering a component against a served App in a test | Stable |
| `@mistriwork/mistri/commands` | `defineCommand`, `defineEvent`, `defineChallenges`, `defineRoute`, `defineWebhook`, `defineMiddleware`, `defineExperimentConversion`, `createRichTextSync`, `createSqliteRichTextDraftStore`, `createPostgresRichTextDraftStore`, aggregates, effects | Stable |
| `@mistriwork/mistri/policy` | `defineAppRowPolicy`, `defineAppTenantPolicy` and `via()` (a row scope through a relationship) | Stable |
| `@mistriwork/mistri/jobs` | `defineJobs`, `defineJob`, `defineInbound`, `defineDecision`, `defineDecisions` | Stable |
| `@mistriwork/mistri/workflows` | `defineWorkflow`, `defineWorkflows`, `flowRunner` | Stable |
| `@mistriwork/mistri/integration` | `defineIntegration` and `extendIntegration`, for a vendor package | Stable |
| `@mistriwork/mistri/search` | Search provider pack contract (`SearchProvider`, `SearchIndex`, `SearchUnavailable`, `plugSearch`, `memorySearchProvider`) | Stable |
| `@mistriwork/mistri/mcp` | First-class MCP client (`createMcpClient`, `createStreamableHttpMcpTransport`, `mcpToolsForAgent`, `mcpResourcesForAgent`, `createScopedMcpBridge`) | Stable |
| `@mistriwork/mistri/handler` | [Mount an App in your server](/docs/mount-in-your-server/), `mintEmbedAssertion` | Stable |
| `@mistriwork/mistri/testing` | Test helpers for Apps | Stable |
| `@mistriwork/mistri/maintenance` | Operator steps: `provisionStores`, `applyMigrations`, `inspectFunnel`, `pruneAnalyticsEvents`, `provisionPostgresShardDirectory`, inspect, redrive, prune, and read-audit stream sinks (`registerReadAuditStreamSink`, `createBatchedNdjsonAuditSink`) | Stable |
| `@mistriwork/mistri/react` | [Embed in a React app](/docs/embed-in-a-react-app/) | Stable |
| `@mistriwork/mistri/react/headless` | Headless React hooks (`useRows`, `useRecord`, `useCommand`) for custom front ends over a mistri App | Stable |
| `@mistriwork/mistri/react/next`, `/react/react-router`, `/react/tanstack-router` | The embed router adapters | Stable |
| `@mistriwork/mistri/agents` | Programmable server agent harness and multi-agent DAG orchestrator (`runMultiAgentDag`, `validateAndLayerDag`, `formatAgentDagSseEvent`) | Stable |
| `@mistriwork/mistri/behaviors` | [The behaviors](/docs/behaviors/) a custom component is built on | Stable |
| `@mistriwork/mistri/views`, `/views/*`, `/charts`, `/primitives` | Bundled and granular per-view composite views (`kanban`, `data-table`, `calendar`, `gantt`, `tree`, `card-grid`, `split`, `review-queue`, `activity-timeline`, `ai-assistant`, `csv-import`), SVG charts and operational controls | Stable |
| `@mistriwork/mistri/openfeature` | An OpenFeature provider over the App's flags | Stable |
| `@mistriwork/ui` (the root, each component path, `style.css`, and `styles/surfaces/*.css`) | The [primitives](/docs/mistri-ui/) and modular surface stylesheets | Stable |
| `@mistriwork/ui/workspace.js`, `@mistriwork/ui/workspace.css` | Opt-in collaborative workspace views (`RangeGrid`, `DeckStage`, `useDataViews`, `useWorkspacePreferences`, `ViewSwitcher`, `Presence`, `Discussion`, `DraftWizard`, `PlanReview`, `WorkspaceSplit`, `createRangeGridCommitter`, `createPresenceTransport`, `createDiscussionTransport`) | Stable |
| `@mistriwork/kit/editor.js`, `@mistriwork/kit/editor.css` | Standalone browser-safe rich-text and collaborative Yjs editor entry point (`RichTextEditor`, `CollaborativeRichText`, `openDraft`, `useDraftSession`) | Stable |
| `@mistriwork/search-sqlite`, `@mistriwork/search-postgres`, `@mistriwork/search-typesense` | SQLite FTS5, PostgreSQL `tsvector`, and Typesense search provider packs | Stable |
| `@mistriwork/challenge-turnstile` | Cloudflare Turnstile human-check pack and local test stub | Stable |
| `@mistriwork/cloudflare`, `@mistriwork/cloudflare/worker-storage` | Cloudflare Containers deploy target (`mistri deploy`) and plain Worker D1 + R2 revision/attachment storage helpers | Preview |
| `@mistriwork/acp`, `@mistriwork/acp/client` | ACP v1 client/host runtime, standalone client subpath, agent presets, workspace/worktree sandboxes and stdio MCP client | Stable |
| `@mistriwork/agent-ui`, `/agent-dag`, `/pierre`, `/style.css` | Standalone agent workbench React primitives, live DAG stream hooks, `@scope`-isolated stylesheet, and optional `@pierre/diffs` / `@pierre/trees` adapter | Stable |
| `create-mistri` (a command, no import path) | The project scaffold | Stable |
| `@mistriwork/engine/*`, other `@mistriwork/kit/*` subpaths | What the Apps and the database browser share | Internal: no promise |

Where a status here is not stated by a table above, it follows the rule in
[compatibility](/docs/compatibility/): an export of `@mistriwork/mistri` is
Stable unless listed as Preview.

### An extension package

A package that adds to mistri, such as a vendor integration or a shared
component library, depends on `@mistriwork/mistri` and imports only the Stable
entry points above:

```json title="package.json"
{
  "name": "mistri-integration-fakepay",
  "version": "1.0.0",
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "peerDependencies": { "@mistriwork/mistri": "^1.25.0" }
}
```

The `^1.0.0` range accepts every 1.x release of `@mistriwork/mistri`.

```ts title="src/index.ts"
import { defineIntegration, int, shape, text } from '@mistriwork/mistri/integration';

export const fakepay = () =>
  defineIntegration({
    name: 'fakepay',
    secrets: ['apiKey'],
    client: ({ secrets }) => ({ apiKey: secrets.apiKey }),
    actions: {
      ping: { input: shape({ note: text() }), output: shape({ ok: int() }), run: async () => ({ ok: 1 }) },
    },
  });
```

The upgrade guarantee: every 1.x release of `@mistriwork/mistri` keeps these
imports and their documented shapes working until 2.0, and a change to one is
named in the changelog ([compatibility](/docs/compatibility/#stable)). The same
package importing a Preview package (`@mistriwork/cloudflare`) or an Internal one (`@mistriwork/engine/*`) has no such
promise, and may break in any 1.x release.

The database browser, `@mistriwork/engine`, and Mistri Apps support SQLite, PostgreSQL, MySQL 8 / MariaDB (read+write), SQL Server / MSSQL (read, plus opt-in `"writable": true`), DuckDB / Parquet / CSV / TSV / JSONL / Iceberg (read, plus opt-in `"writable": true` on `.duckdb` / `:memory:`), and ClickHouse (read-only analytical). All connections are read-only by default, held by the adapter; writes are opt-in per connection with `"writable": true`, checked by the server before a statement reaches it. Platform internal stores (auth, jobs, workflows, comments, assistant) run on PostgreSQL or SQLite.

## Still refused

- Multi-hop cross-source traversals and generic writes across sources in the App API (`api-multi-source`): opt-in `api.resources.<name>.stitch: true` unlocks bounded single-hop stitched read projections, non-PK foreign-key lookups and standing query filters (capped by fan-out), and bounded stitched sorting with deterministic cursor pagination.
- A row-policy App's default event feed and generic writes through the App API (`policy-events-feed`, `api-write-unsupported`): opt-in `api.eventScope: 'policy'` enables row-scope-filtered event feeds (`$events` and SSE `events/stream`) for `auth.rows: 'policy'` Apps; writes continue to go through the commands the App exposes.
- A suite's App API beyond loopback without explicit opt-in: set both suite `"api": { "network": ... }` and the App's `api.network` to serve suite App APIs beyond loopback (with unified discovery at `GET /api/suite/discovery`).
- A second tenant App on a database that already holds one: a tenant store is
  one App's tenants and memberships. Give each its own database.
- An App over the database browser's MCP server (`--mcp`), and a Workbench
  inside an App: an App serves only its declared resources; the standalone
  browser is the tool for the rest.
- Pre-1.0 store databases created before `1.0.0-rc.94` (before unified `store_meta`
  versioning): reset and re-provision cleanly (local SQLite sign-in stores
  auto-migrate). From 1.0.0 every layout change moves forward in place with
  `mistri migrate stores up --app <dir>`.

## Roadmap

mistri 1.0.0 has shipped, and the 1.x [compatibility promise](/docs/compatibility/) is in effect. None of the post-1.0 work below has a date.

A field deployment has run on Cloudflare Containers against PlanetScale
PostgreSQL, with a load test (one `standard-1` instance held 25 heavy users
steady for an hour). Next up in the 1.x line:

1. **Live cloud deploy proof on Google Cloud Run and AWS ECS** (beyond the automated container-contract suite and `mistri deploy init` / `plan`) to graduate `mistri deploy` and `@mistriwork/cloudflare`.

### Not planned

- A visual drag-and-drop page editor.
- HTML or scripts in an App definition. An App's own code runs only as
  [custom components](/docs/custom-components/), referenced by path, with
  declared reads and changes through its commands.
- Anonymous reads an App did not name: a signed-out visitor reads only what
  `auth.public` lists.
- A Workbench inside an App, or an opt-in to one: it would read past the
  declared resources, the grants and the rest.

## Related

- [Changelog](/docs/changelog/): each release's full list.
- [Compatibility](/docs/compatibility/): what the 1.0 promise covers and what may change in a 1.x release.
- [Glossary](/docs/glossary/): what Stable and Preview mean, with the other terms.
