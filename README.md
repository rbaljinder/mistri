<img src="packages/mistri/mark.svg" alt="mistri" width="48" height="48" />

# mistri

**A few lines of TypeScript. A complete App.** — [mistriwork.dev](https://mistriwork.dev)

[Try Loaner Desk](examples/loaner-desk/README.md) to check out equipment as staff, verify a viewer refusal and replay a kiosk return.

mistri is a full-stack TypeScript framework for **storefronts, research workstations, workspace suites, business apps, and AI agents**. Declare data models, shells, views, forms, dashboards, commands, policies, jobs, and workflows over SQLite or PostgreSQL (plus analytical adapters). Mistri renders the UI, serves SSR/ISR public pages, handles sign-in and row-level security, and exposes typed HTTP + MCP APIs. See the [changelog](CHANGELOG.md) for each release.

```bash
npm create mistri my-app                     # a starter App with its own SQLite database
cd my-app && npm install
npx @mistriwork/mistri dev                   # serve it; a save reloads it (Dev Studio at /__studio)
npx @mistriwork/mistri check --app .         # schema types, typecheck and validation, as CI runs them
```

Node 24 or newer. PostgreSQL and SQLite support the full set of internal
stores, including sign-in, jobs and workflows; MySQL, MSSQL, DuckDB, and
ClickHouse connect through the same parameterized adapter layer. See [databases](https://mistriwork.dev/docs/databases/).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/src/assets/home/hero-dark.webp" />
  <img src="site/src/assets/home/hero.webp" alt="A lease in Lintel, the flagship sample App: its state, its facts, a strip of the states it moves through, its charges, and the home and resident beside it." />
</picture>

## What is in it

Everything below is stable unless it says **Preview**. The
[status page](https://mistriwork.dev/docs/status/) has the full list.

**Shells, Storefronts & UI** — [storefront](https://mistriwork.dev/docs/storefront/) ·
[workstation](https://mistriwork.dev/docs/workstation/) · [app shells & layouts](https://mistriwork.dev/docs/layouts/) ·
[lists & sheets](https://mistriwork.dev/docs/lists/) · [record pages](https://mistriwork.dev/docs/pages/) ·
[forms](https://mistriwork.dev/docs/forms/) · [dashboards](https://mistriwork.dev/docs/dashboards/) ·
[11 looks](https://mistriwork.dev/docs/looks/) · [UI kit](https://mistriwork.dev/docs/mistri-ui/)

- **7 whole-app shells (`ui.shell.layout`):** `default`, `rail`, `focus`, `workstation` (3-pane desk with 56px rail, sparklines, and `[AI]` provenance badges), `docs` (nested wiki tree + canvas + outline/comments drawer), `inbox` (keyboard-first triage stream), and `storefront` (editorial top bar, faceted SRP rail, compare-at pricing `was`, orientation-aware PDP/VDP galleries, and ISR landing pages).
- **14+ native data surfaces:** grids, virtualized 10k-row **Table | Sheet** (`SheetGrid` with formula bar, inline pickers, drag-fill, and TSV paste), `compare()` matrices, live 16:9 `deck()` slides, cards, boards, queues, splits, calendars, gantt timelines, trees, and tonal dashboards with 10 chart shapes.
- **Eleven looks × fourteen palettes:** Workshop, Lumen, Mono, Ledger, Atelier, Graphite, Gallery, Parlor, Signal, Porcelain, and Storefront — system/light-first, dark-ready, and verified automatically against WCAG 4.5:1 text and WCAG 1.4.11 3:1 control-boundary contrast, or author your own with `defineTheme`.
- **Standalone modular UI kit:** `@mistriwork/ui` (30+ primitives, 16 pickers, 13 SVG charts, `@mistriwork/ui/workspace.js` `RangeGrid`/`Presence`/`Discussion`) and 11 granular `@mistriwork/mistri/views/*` subpaths cutting JS up to 90%.
- **Real-time collaboration & PWAs:** [Live sync](https://mistriwork.dev/docs/live-sync/) with soft field locks and non-clobbering SSE merges, `CollaborativeRichText` shared drafts, [installable PWAs](https://mistriwork.dev/docs/pwa/), and React [custom components](https://mistriwork.dev/docs/custom-components/).

**Data, Search & Sharding** — [databases](https://mistriwork.dev/docs/databases/) ·
[sharding](https://mistriwork.dev/docs/sharding/) · [hybrid search](https://mistriwork.dev/docs/search/) ·
[query language](https://mistriwork.dev/docs/query/) · [schema changes](https://mistriwork.dev/docs/change-your-schema/)

- Types generated from your database so a misspelled table, column, or query phrase is a compile error; `mistri check --migrations` lints DDL safety.
- Six database engines (PostgreSQL, SQLite, MySQL, MSSQL, DuckDB, ClickHouse), read replicas, and horizontal PostgreSQL sharding with online `mistri shard move`.
- Hybrid lexical + vector search (`pgvector` HNSW + SQLite Float32 cosine + Reciprocal Rank Fusion) powering instant search and grounded assistant RAG.
- Segments, computed columns, rollups, validation, state machines, files/attachments, record history, notifications, and printable documents.

**Commands, Workflows & Automation** — [commands](https://mistriwork.dev/docs/commands/) ·
[workflows](https://mistriwork.dev/docs/workflows/) · [events and jobs](https://mistriwork.dev/docs/events-and-jobs/) ·
[integrations](https://mistriwork.dev/docs/integrations/)

- Transactional commands with declared inputs, typed `db`, explicit `refuse(…)`, and idempotent receipts.
- Durable workflows with declarative cron schedules (`schedule: { cron, timezone }`), `w.runChild()` sub-workflows, webhook-to-workflow triggers, and `mistri flows dlq` inspection/replay.
- Email rules with consent/unsubscribe checks and batch preview (`mistri mail preview`), signed webhooks with dual-secret rotation, and external integrations.

**Sign-in, Security & Governance** — [roles](https://mistriwork.dev/docs/roles/) ·
[row access](https://mistriwork.dev/docs/row-access/) · [security & verify](https://mistriwork.dev/docs/security/) ·
[sign-in](https://mistriwork.dev/docs/sign-in/) · [tenant Apps](https://mistriwork.dev/docs/tenant-apps/)

- Server-enforced roles, field grants, row policies, passkeys, 2FA, OIDC, SAML 2.0, SCIM provisioning, and multi-tenant isolation with custom domains.
- Diffable `authority.lock`, `mistri policy verify`, which runs the App's own policy as each role and holds what it gives to a committed `policy.lock`, and compliance `mistri audit-report` packs.

**AI Assistants, Multi-Agent DAGs & ACP** — [assistant](https://mistriwork.dev/docs/assistant/) ·
[agents & ACP](https://mistriwork.dev/docs/agents/) · [build with an agent](https://mistriwork.dev/docs/build-with-an-agent/) ·
[App API & MCP](https://mistriwork.dev/docs/app-api/)

- Authority-scoped in-App assistant (Anthropic, OpenAI, Gemini, OpenAI-compatible) with durable `assistant.budgets` cost ledgers, hybrid RAG citations, and `mistri eval run --baseline` CI scorecards.
- Parallel multi-agent DAG orchestration (`@mistriwork/mistri/agents`), OS-sandboxed ACP coding sessions (`@mistriwork/acp`), and live React agent workbenches (`@mistriwork/agent-ui`).
- Coding-agent loop (`mistri agent init`, `mistri check`, `mistri dev`, `mistri observe --mcp`, `mistri shot`, `mistri grade`) plus App reads/commands exposed over OpenAPI HTTP (`/$docs`) and MCP.

**Performance, Integrity & Deploy** — [benchmarks](https://mistriwork.dev/docs/benchmarks/) ·
[Jepsen data integrity](https://mistriwork.dev/docs/data-integrity/) · [SSR & ISR](https://mistriwork.dev/docs/web-platform/) ·
[testing](https://mistriwork.dev/docs/testing-apps/) · [build and deploy](https://mistriwork.dev/docs/build-and-deploy/)

- **1.81× Next.js 16 API RPS** on PostgreSQL 16 (with full Bearer auth, RBAC, and OpenAPI on) and **1.79× ISR RPS at 0.98 ms p50**, with `0 KB` first-paint tax for opt-in layouts.
- **Jepsen & Elle strict-serializability verified** with 0 consistency anomalies and 0 HTTP 500s across 256 concurrent clients under SIGKILL chaos.
- Zero-build dev serving, single-bundle `mistri build`, in-process `createTestHarness`, OpenTelemetry traces/metrics, embedding in Node/React, and `mistri deploy` to Cloudflare Containers, Cloud Run, and AWS ECS (**Preview**).

## Build an App with a coding agent

Point your agent (Claude Code, Codex, Cursor, GitHub Copilot, or any agent that
reads `AGENTS.md`) at this section. Everything runs from the npm package in the
App's own project; no mistri checkout is needed. The full guide, with the
prompt to hand over and the acceptance rubric, is
[Build an App with a coding agent](https://mistriwork.dev/docs/build-with-an-agent/).

**1. Install** the package, the skill and the browser, in the project folder:

```bash
npm init -y && npm install @mistriwork/mistri typescript
npx @mistriwork/mistri agent init        # writes .claude/skills/mistri/, .agents/skills/mistri/ and a block in AGENTS.md
npm install --save-dev playwright && npx playwright install --only-shell chromium
```

`agent init --tool claude` (or `codex`, `cursor`, `copilot`) picks one
agent's folder. Commit the skill with the project, and run `agent init` again
after upgrading mistri. The headless Chromium is for `mistri shot` and
`mistri grade`.

Before proposing tables or dependencies, run `npx @mistriwork/mistri docs builtins`
and name the features the App can reuse. For example, `npx @mistriwork/mistri docs sign-in`
covers built-in accounts, sessions and password resets. Describe any missing behavior in the brief.

**2. Brief first.** Load the skill (`SKILL.md`) and follow its step 0 before
writing any App file:

- Interview the person in rounds of at most four questions, each with a default,
  skipping what the request or `npx @mistriwork/mistri schema --brief` already says
  (`references/interview.md` in the skill).
- Fill `BRIEF.md` from the skill's `references/brief-template.md`, show it, and
  wait for approval.
- For a new database, draft the App from the approved brief:

  ```bash
  npx @mistriwork/mistri new --brief BRIEF.md ./my-app
  cd my-app && npm install
  ```

  It writes the schema and first migration, a seeded SQLite database, the
  lists, record pages and dashboard, the roles, a stub for each command and the
  look. For a database that already exists, draft with
  `npx @mistriwork/mistri --config mistri.json --scaffold-app ./my-app` and seed a disposable
  copy with `npx @mistriwork/mistri seed --app ./my-app --config mistri.json`.

**3. Build page by page** (shell, home dashboard, lists, record pages, forms), in the App's folder:

```bash
npx @mistriwork/mistri docs compose-record-page         # the page type's guide; also compose-shell, compose-list, compose-dashboard, compose-form
npx @mistriwork/mistri check --app . --brief            # after every edit, until it exits 0
npx @mistriwork/mistri check --app . --design --brief   # where a page will come out basic
npx @mistriwork/mistri shot --app . <route> --text      # what the page shows, as text
npx @mistriwork/mistri shot --app . <route> --both      # PNGs at a desk and on a phone, graded with the skill's rubric
```

`npx @mistriwork/mistri explain <code>` explains a check code, and
`npx @mistriwork/mistri docs <topic>` prints the reference offline. When
`mistri.json` sits outside the App's folder, as on the `--scaffold-app` path,
add `--config ../mistri.json` to `check`, `shot`, `dev` and `grade`.

**4. Accept it.** Walk the journey in `npx @mistriwork/mistri dev` (create,
change, reload, an invalid value, an empty list, a denied action, a phone), then:

```bash
npx @mistriwork/mistri test init      # a journey per role and a permissions matrix
node --test 'tests/*.test.ts'
npx @mistriwork/mistri grade          # every page at a desk, on a phone and in the dark; fix until no error
```

Finish with the skill's `references/handback.md` checklist, and report the
commands run with their exit codes, the screenshots and what is left.

**Rules.** Import only `@mistriwork/mistri/app` in the App, and
`@mistriwork/mistri/commands` and `@mistriwork/mistri/policy` in server-only
modules. Never import or patch mistri's own source. When the platform cannot do
what the App needs, say so in the report, and file it at
[github.com/rbaljinder/mistri/issues](https://github.com/rbaljinder/mistri/issues).

## Build a small App

An invoicing App: two tables, a dashboard, a list with tabs, a customer page,
three roles, and a command that refuses a bad payment date. Each step below
was run as written, on SQLite.

In an empty folder:

```bash
npm init -y && npm pkg set type=module
npm install @mistriwork/mistri typescript @types/node
```

and a `tsconfig.json` (the one `npm create mistri` writes):

```json title="tsconfig.json"
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["**/*.ts"]
}
```

**1. The schema.** `schema.sql` is the schema you want; mistri writes the
migration that gets a database there.

```sql title="schema.sql"
create table customer (
  id serial primary key,
  name text not null,
  email text
);

create table invoice (
  id serial primary key,
  customer_id integer not null references customer (id),
  total numeric(10, 2) not null,
  due_on date not null,
  paid boolean not null default false,
  paid_on date
);

create index invoice_customer on invoice (customer_id);
```

**2. The connection.** The App names a connection; the server's config says
where it is. Writing is opt-in for each connection.

```json title="mistri.json"
{
  "connections": [{ "name": "billing", "url": "billing.db", "writable": true }]
}
```

For PostgreSQL, the `url` is `postgres://localhost/billing`; the same
`schema.sql` serves both.

**3. The App.** Resources, a dashboard, two lists, a record page, the menu and
the roles, typed against the database's own columns.

```ts title="app.ts"
import { dashboard, defineApp, header, listView, metric, page, related } from '@mistriwork/mistri/app';
import type { App } from './mistri-schema.d.ts';

export default defineApp({
  id: 'billing',
  name: 'Billing',
  connection: 'billing',
  resources: {
    customer: { access: 'write', recordLabel: '{name}' },
    invoice: {
      access: 'write',
      // A condition named once, in the query language; tabs and metrics use it by name.
      segments: {
        unpaid: 'paid = false',
        overdue: 'paid = false and due_on < today',
        settled: 'paid = true',
      },
    },
  },
  views: {
    overview: dashboard('Overview', [
      metric('Owed', 'invoice', { segment: 'unpaid', measure: 'sum total as owed', to: 'invoices' }),
      metric('Overdue', 'invoice', { segment: 'overdue', measure: 'sum total as overdue', to: 'invoices' }),
    ]),
    invoices: listView('Invoices', 'invoice', {
      show: ['customer_id', 'total', 'due_on', 'paid'],
      tabs: ['unpaid', { segment: 'overdue', sort: 'due_on' }, 'settled'],
    }),
    customers: listView('Customers', 'customer', { show: ['name', 'email'] }),
  },
  pages: {
    customer: page('customer', [
      header({ facts: ['email'] }),
      related('Invoices', 'invoice', 'customer_id', { show: ['total', 'due_on', 'paid'], sort: 'due_on desc' }),
    ]),
  },
  nav: ['overview', 'invoices', 'customers'],
  home: 'overview',
  auth: {
    providers: ['email'],
    roles: {
      // A clerk edits customers and invoices, but not `paid`: step 5's command sets that.
      clerk: {
        label: 'Clerk',
        read: true,
        write: ['customer', 'invoice'],
        create: ['customer', 'invoice'],
        fields: { invoice: { write: ['customer_id', 'total', 'due_on'] } },
      },
      admin: { label: 'Admin', extends: 'clerk' },
      auditor: { label: 'Auditor', read: true },
    },
  },
} satisfies App);
```

`mistri-schema.d.ts` does not exist yet: `mistri check` writes it from the
database, and from then on a column the table lacks fails the typecheck.

**4. Run it.**

```bash
npx @mistriwork/mistri migrate diff init --app .   # writes migrations/V1__init.sql from schema.sql
npx @mistriwork/mistri migrate up --app .          # makes billing.db, then checks the App against it
npx @mistriwork/mistri seed --app .                # a few dozen believable rows to work with
npx @mistriwork/mistri dev                         # serves it, and prints a sign-in for each role
```

Sign in as the clerk: the Overview's two figures open the invoices behind
them, the tabs are counted, **New invoice** asks for a customer, a total and a
due date, and a customer's page lists their invoices. The auditor reads the
same pages and can change nothing. Leave the server running; a save to
`app.ts` reloads it.

**5. A command.** A change that depends on the record's state, or on several
writes agreeing, is server code. It goes in `commands.ts` beside `app.ts`; the
App names it and never imports it.

```ts title="commands.ts"
import { defineCommand, defineCommands, defineSource, field, refuse } from '@mistriwork/mistri/commands';
import type { Rows } from './mistri-schema.d.ts';

const billing = defineSource<Rows>('billing');

export const recordPayment = defineCommand({
  source: billing,
  target: 'invoice',
  // Checked again inside the transaction; it also decides where the button shows.
  when: 'paid = false',
  input: { paid_on: field.date() },
  async handle({ db, record, now }, input) {
    if (input.paid_on > now().toISOString().slice(0, 10)) refuse('A payment cannot be dated in the future.', { field: 'paid_on' });
    await db.invoice.update(record, { paid: true, paid_on: input.paid_on });
  },
});

export default defineCommands({ recordPayment });
```

Give it a button on the invoice, and grant it to the clerk (add `action` to
the import):

```ts title="app.ts, in part"
    invoice: {
      // … segments …
      actions: { pay: action('Record payment', { command: 'recordPayment' }) },
    },
  // …
      clerk: {
        // … read, write, create, fields …
        commands: ['recordPayment'],
      },
```

A command keeps a journal, so the database gets that table once, with the
server stopped:

```bash
npx @mistriwork/mistri migrate stores up --app .
npx @mistriwork/mistri check --app .               # 3 of 3 steps passed
npx @mistriwork/mistri dev
```

An unpaid invoice now has **Record payment**. Given a date after today, it is
refused next to the field and nothing is written. The auditor has no such
button, and the server refuses the command for that role even when it is
called directly. `npx @mistriwork/mistri test init` writes a test suite: a
journey per role and a permissions matrix.

More: [the DSL in one App](https://mistriwork.dev/docs/dsl-tour/) reads the
flagship sample top to bottom, and [Tick in fifteen minutes](https://mistriwork.dev/docs/tick-tutorial/)
edits a running App.

## More

- [Documentation](https://mistriwork.dev/docs/getting-started/), and offline: `npx @mistriwork/mistri docs`
- [Sample Apps](examples/apps/README.md) & [Showcase Workspaces](https://mistriwork.dev/docs/examples/): Tick, Lintel, Ladle, Foundry, and Studio samples — plus **Atelier Store** (`examples/storefront`), **Meridian Research Desk** (`examples/workstation`), **Northstar Workspace Suite** (`examples/suite`), **Relay** (`examples/relay`), **Embedded Next.js** (`examples/embed`), and **MCP/ACP Workbench** (`examples/mcp-acp-workbench`)
- [The package's README](packages/mistri/README.md), the npm page
- [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Deploying](docs/deploy.md)

## Development

```bash
npm install
npm test          # typecheck, lint, client checks, the unit suite, the component tests
npm run build     # emit dist/, runnable by plain node
```

The repository's `.node-version` names the minimum Node (24) for version managers.

The packages live under `packages/` (`mistri`, `create-mistri`,
`@mistriwork/engine`, `@mistriwork/ui`, `@mistriwork/kit`,
`@mistriwork/cloudflare`, `@mistriwork/search-sqlite`,
`@mistriwork/search-postgres`, `@mistriwork/search-typesense`,
`@mistriwork/challenge-turnstile`, `@mistriwork/acp` and
`@mistriwork/agent-ui`); how they depend on one another is
in [docs/boundary.md](docs/boundary.md), and what runs where in
[docs/architecture.md](docs/architecture.md). [CONTRIBUTING.md](CONTRIBUTING.md)
says which constraints are load-bearing.

## License

MIT.

---

**tablewalk**, a standalone database browser that is read-only by default
(`npx tablewalk <db>` opens a SQLite or PostgreSQL database with its foreign
keys as links), is built on the same engine and lives in its own repository:
[rbaljinder/tablewalk](https://github.com/rbaljinder/tablewalk), with its site
at [tablewalk.dev](https://tablewalk.dev).
