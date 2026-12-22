---
name: mistri
description: Decision guide for building or changing a mistri App, the TypeScript DSL from @mistriwork/mistri/app. Load it for new and existing Apps before choosing dependencies or schemas. Covers built-in authentication, login, sessions, SSO, roles, row policies, tenancy, secrets, pages, forms, dashboards, commands, workflows, email, integrations, APIs and tests. Not needed for browsing a database with the standalone tablewalk browser.
license: MIT
compatibility: the mistri that installed it (mistri agent init) on Node 24, run as npx @mistriwork/mistri in the App's project; mistri shot needs Playwright's Chromium or a local Chrome (--browser <path> names one).
---

# Building a mistri App

**Before planning a new App or changing an existing one**, inspect `app.ts` if present. Run `npx @mistriwork/mistri plan "<request>" --json` with a short task description and check the matches against `npx @mistriwork/mistri docs builtins`.
Read the matching `npx @mistriwork/mistri docs <topic>` and name what you'll reuse. Explain the gap before adding a dependency, table or route.
For login, read `npx @mistriwork/mistri docs sign-in`. Preview with `npx @mistriwork/mistri add auth --dry-run --json`. Review grants and the test with the owner before applying, then verify access on disposable data. Use App `auth` for accounts and sessions, preserve existing providers and keep only business data in profile tables.
`npx @mistriwork/mistri docs` lists topics. `app-dsl` indexes keys. Sample Apps ship in `node_modules/@mistriwork/mistri/examples/apps/`.

## The loop: brief → scaffold → seed → check (`--defaults`, `--design --fix`) → dev → test init → grade

0. **Brief**: interview first, in rounds of at most four questions with a default each, skipping what the request or
   `npx @mistriwork/mistri schema --brief` says; fill [BRIEF.md](references/brief-template.md) and get it approved
   ([interview.md](references/interview.md)). Nothing is scaffolded or seeded before approval; then `npx @mistriwork/mistri new --brief BRIEF.md ./my-app`. For resumable evaluations see `--exact` in the interview guide.
1. **Orient**: `npx @mistriwork/mistri schema --brief`. Tell the person the records, the first journey, who uses it
   and what the App cannot do. Ask before touching existing data or widening scope.
2. **Settle the hard-to-undo choices** with the person: [choices.md](references/choices.md),
   [security.md](references/security.md); a public form's human check, tenant placement and limits are among them.
3. **Scaffold and seed** a disposable copy: `npx @mistriwork/mistri --config mistri.json --scaffold-app ./my-app`, then
   `npx @mistriwork/mistri migrate up --app ./my-app --config mistri.json` (migrations, the stores it uses, check) and `seed` with the same flags (its connection `"writable": true`); a seed script
   (outside the App's folder) only for rows it cannot make ([handback.md](references/handback.md)). The draft has a look, an Overview, a machine per status, sign-in for staff, and its recipe.
4. **Aim for a branded, finished first shot**: pick the domain look (`ui.theme` with `preset` + brand `accent`/palette + custom `ui.logo` mark), take the recipe from [recipes.md](references/recipes.md), build each room from [patterns.md](references/patterns.md) (built-in lists/forms for CRUD; composed custom pages for signature home/cockpit/catalog screens), keep primary navigation concise (≤ 16 links across 3–4 groups, never mounting create `commandForm` entries in the sidebar), and dress every status, amount, person and date ([design-language.md](references/design-language.md)).
5. **Page by page** (shell, home dashboard, lists, record pages, forms), in the App's folder:
   1. pick blocks by intent (`npx @mistriwork/mistri docs choose`) and read the page's guide (`compose-shell`,
      `compose-list`, `compose-dashboard`, `compose-record-page`, `compose-overview`, `compose-form`); a form's rows,
      steps and the intake style are in [recipes.md](references/recipes.md#forms-a-record-form-in-rows-an-application-as-an-intake);
   2. edit, then `npx @mistriwork/mistri check --app . --brief` until it exits 0: one line per problem,
      `code file:line message — fix: …`; an unfamiliar code is `npx @mistriwork/mistri explain <code>` (no database? `check --schema-file`);
   3. `npx @mistriwork/mistri check --app . --design --brief`, and fix every warning (`--fix` deletes `restated` ones;
      `--defaults` prints what the platform infers, which the App need not say);
   4. `npx @mistriwork/mistri shot --app . <route> --text` to verify headings, columns, row counts, actions and empty states;
   5. **inspect real screenshots**: run `npx @mistriwork/mistri shot --app . <route> --both` (and `--dark` on home + primary list), open the PNGs, and grade them against [rubric.md](references/rubric.md) — never ship on `--text` alone.
6. **Walk the journey**: create, change, reload, an invalid value, an empty list, a denied action, a phone. Serve with
   `npx @mistriwork/mistri dev --db-latency 20` (a printed throwaway sign-in per role; each database round trip waits 20 ms, a typical cloud distance, so a page that asks too many questions is slow here too): a refusal names its cause (`because: …`), and
   `npx @mistriwork/mistri observe --mcp` gives `tail`, `recent_errors`, `get_trace`, `explain_access`, `n_plus_one`, `slow_queries`.
   One App is served at the root (`/leads/127`); `check --routes` prints its addresses.
7. **Test it**: `npx @mistriwork/mistri test init` writes a journey per role and a permissions matrix; then the
   five layers ([testing.md](references/testing.md)).
8. **Grade and finish**: `npx @mistriwork/mistri grade --config ../mistri.json` measures every page at a desk, on a phone
   and in the dark, one `code page@width — fix: …` line per finding; fix until it reports no error, then every item of
   [handback.md](references/handback.md) (notifications, documents, public side, history, search, seed, tests).
   **Report evidence**: commands and exit codes, each page's rubric, the grade's score, the whole-App checks ("Before
   calling it done"), the hand-back items and what is left; never claim an unrun check.

## Hard rules

- Public entry points only: `@mistriwork/mistri/app` in the App; `@mistriwork/mistri/commands` and `@mistriwork/mistri/policy`
  in server-only modules (`commands.ts`, `--jobs`, `--policy`), loaded, never imported. Never
  import or patch mistri's `src/`; report a missing capability instead. No `import.meta.glob`: list feature folders one line a module in `modules/index.ts`, tested against `readdirSync('modules')` (`docs dsl-tour`).
- Type the definition `satisfies App` from the generated
  `mistri-schema.d.ts`; never edit it, never cast a name (`as never`).
  Change the schema only by migration: `npx @mistriwork/mistri migrate new <name> --app .`,
  `npx @mistriwork/mistri check --app . --pending`, then `npx @mistriwork/mistri migrate up --app .`;
  a database that already has tables is baselined first, with the person's word.
- Name an action by its id (`actions: { withdraw: action('Withdraw application', …) }`) and refer to the id
  everywhere: `header({ destructive: ['withdraw'] })`, a role's `actions`. Keep actions inline in their resource.
- A value worked out from the record's own columns is a computed column:
  `computed.boolean('due_on < today and not completed')`; one copied from a chosen record is `{ from: 'service_id.price' }`.
- The server is the security boundary: `hidden`, `fields` ceilings, grants, row policies and
  database privileges protect; `show`, `when`, `masked` and a missing button only hide.
- Five rules `check` refuses on a first App: a segment named like a machine state, column or rollup (rename it, keep the words in `label`); a role that edits a table a command writes without `fields: { table: { write: [...] } }` leaving `version` out; a checklist's `checked` that is not a local boolean column (`BOOLEAN` in SQLite); a calendar `primary` that is not text or a one-hop label path; a role's field list naming a rollup or computed column, or leaving out part of the primary key.
- `auth: { rows: 'policy' }`, a tenant App or `--jobs`: name each once in the App's own `mistri.json` (`"app": { "dir": ".", "policy": "policy.ts", "jobs": "jobs.ts" }`), which every App command reads; a flag overrides it.
- Writes are opt-in twice: `"writable": true` on the connection and `access: 'write'` on the
  resource. Credentials stay in `mistri.json` as `${VARIABLE}` references, never in `app.ts`.
  Never reseed, migrate or write to an existing database without asking.
- Use built-in views for standard CRUD, and compose rich signature screens (home cockpits, branded catalogs, dense telemetry or review boards) with `@mistriwork/mistri/page`, `@mistriwork/mistri/ui`, `@mistriwork/mistri/charts` (`Sparkline`, `AreaChart`, `DonutChart`, `BreakdownList`), `@mistriwork/mistri/primitives` and `@mistriwork/mistri/views` — never bare `<Card>` + inline `<div style={{ fontSize }}>` stat boxes. Spell every key as the docs do; never guess one.
- A `role=` written by hand in a custom component is almost always a bug: use the shipped primitive (`Dropdown`, `Select`, `Tabs`, `Modal`, `Drawer`); `mistri check` names it. A menu is `DropdownMenu` and a combobox `Combobox`, from `@mistriwork/mistri/primitives`.
- A whole screen no built-in view draws is a free-form page: `pages/<path>.page.tsx`, `definePage` from `@mistriwork/mistri/page`, declaring `reads`, `commands`, `params` and `loader`/`loaders` (`page.useLoader`); compose from `@mistriwork/mistri/page` + chart primitives with zero or minimal token-only CSS ([design-language.md](references/design-language.md)), run `check --app . --warnings`, and write only through commands, never `fetch`.
- Join related data server-side instead of client waterfalls or N+1 loops: `include` on `useRows`/`useRecord`, `.select()`/`getMany`/`by`/`.include()` and `ctx.cte` on `ctx.db`, and `defineQuery` (`derived`) for reusable CTE-backed resources ([choices.md](references/choices.md#joining-data-across-tables)); organize catalogs with nested `defineMessages`.
- A branded public site, a React-owned flow, or a non-command route takes the general path, settled in step 2: [choices.md](references/choices.md#the-general-path), with Ladle, Foundry, and `@mistriwork/mistri/react/headless` (`useRows`, `useRecord`, `useCommand`).
- Newer platform primitives (`v1.4–v1.8`): use `auth: { mode: 'local', defaultRole, roles }` for loopback-only local tools; `prepare()` and `field.int()` on `defineCommand`; `defineInbound` and `public.pathPrefix` on Tenant Apps; `createHandler` (also accepts a programmatic config object + `fetchClientAddress`), `handler.runJob()`, and `handler.notifyChange()` for embedded hosts; durable workflow combinators `w.all`, `w.race`, and `w.compensate`; multi-provider `defineDecision` (`anthropic`, `openai`, `google`, `openai-compatible`); SQLite `FlagStore`; opt-in `@mistriwork/acp`, `@mistriwork/agent-ui` (`/pierre`), `page.useAgentStream` / `page.useAgentStreams`; and CLI helpers `mistri test` (`test run` / `test init`), `mistri check --watch`, `mistri completion <bash|zsh|fish>`, `mistri perf --app`, `mistri migrate check`, `mistri agent status`, `mistri acp`, and `mistri mcp config`.

## Reference files, loaded when the step needs them

- [interview.md](references/interview.md), [brief-template.md](references/brief-template.md): step 0, the questions and the brief.
- [choices.md](references/choices.md), [security.md](references/security.md): identity, data, multi-table reads, access mode, public forms, environment, workflows; what only hides a value, and the checks before shipping.
- [recipes.md](references/recipes.md), [patterns.md](references/patterns.md), [design-language.md](references/design-language.md): what a finished App of each kind holds; each room made well, with Lintel's lines, and the rows to judge it on; looks and themes, drawn values, inputs, dashboard blocks, chart rules.
- [rubric.md](references/rubric.md), [handback.md](references/handback.md): the per-page and whole-App yes/no checks; what a finished App has beyond its pages.
