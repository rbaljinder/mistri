---
title: Build an App with a coding agent
description: Install the agent skill, hand the agent a brief, and let it build page by page against `mistri check`, screenshots and a rubric.
---

Install the agent skill, hand the agent a brief, and let it build page by page against `mistri check`, screenshots and a rubric.

```sh
npm init -y && npm install @mistriwork/mistri typescript
npx @mistriwork/mistri agent init
npx @mistriwork/mistri plan "staff login and password resets"
```

Everything here works from the npm package in your App's project; the agent
needs no mistri checkout. It suits Claude Code, Codex, Cursor and GitHub
Copilot, and any agent that reads `AGENTS.md`. Screenshots need a headless
Chromium, installed once with
`npm install --save-dev playwright && npx playwright install --only-shell chromium`.

<span id="the-agent-skill"></span>
## 1. Install the skill

In an empty folder, or the project the App will live in:

```sh
npm init -y && npm install @mistriwork/mistri typescript
npx @mistriwork/mistri agent init
```

The skill is a decision guide in the [Agent Skills](https://agentskills.io)
format: a first-shot recipe per kind of App (CRM, service desk, inventory,
forum, admin tool), a pattern for each kind of room (a list of work, a record page, a home, a board, a calendar, a
public listing) with the rows to judge it on, which look and which block fits an intent, how each page
should look, which choices are hard to undo (data, access, secrets, public
forms, environment), and the loop and rubric below. Each rule links one line of a sample App. For keys, it
sends the agent to `npx @mistriwork/mistri docs <topic>`, which ships in the package.

| Agent | Reads | `--tool` |
| --- | --- | --- |
| Claude Code | `.claude/skills/mistri/` | `claude` |
| Codex | `.agents/skills/mistri/` | `codex` |
| Cursor | `.agents/skills/mistri/` | `cursor` |
| GitHub Copilot | `.agents/skills/mistri/` (and `.claude/skills/`) | `copilot` |

With no `--tool` it writes both folders, and adds a short marked block to
`AGENTS.md` naming the skill; the rest of that file is left alone.

**You should now see** `SKILL.md` under `.claude/skills/mistri/` and
`.agents/skills/mistri/`, each with a `.mistri-skill.json` beside it.
Commit them with the project.

After upgrading mistri, run `npx @mistriwork/mistri agent init` again. An untouched
copy is updated; one the project has edited is left alone, the command names
the files that differ and exits 1, and `--force` replaces them. `mistri check`
warns (`skill-stale`) when a copy was installed by an older mistri.

## 2. Hand it the brief

Start with [what Mistri includes](/docs/builtins/). Ask the agent to name the built-in feature and the work left for your App. In an existing project, try this prompt on its own.

> Add staff login. Inspect our App and read `npx @mistriwork/mistri docs sign-in` first. Show how you'll reuse our identity provider or Mistri's built-in accounts and sessions, keep staff details in our existing table and test which records each role can read. Explain any need for a new package, table or route before adding it.

Newly scaffolded projects include `npm run plan -- "staff login"`. This offline
lookup can suggest a dry run or a check. The JSON report exposes each suggested
command as an argument array in `nextSteps`. Run it from the App directory
after review. Add `--app .` only for a trusted App. If inspection fails, the
CLI exits 1 and reports `app-path-missing` or `app-load-failed` in JSON.

Use `mistri plan` for short descriptions of the task. The observer MCP tool `plan` accepts `{ "request": "staff login" }`. An ACP session accepts `/plan staff login`. Both consult the installed catalog without loading the App.
The same guide is available offline. In versions that include `builtins`, the CLI accepts `auth`, `authentication` and `login` as aliases for `sign-in`.

| Where the agent works | Find a feature | Read the login guide |
| --- | --- | --- |
| Project terminal | `npx @mistriwork/mistri docs builtins` | `npx @mistriwork/mistri docs sign-in` |
| `mistri acp` session | `/docs builtins` | `/docs auth` |
| `mistri observe --mcp` resources | `mistri://docs/topic/builtins` | `mistri://docs/topic/sign-in` |

For a login request, run `npx @mistriwork/mistri add auth --dry-run --json` in the App directory. Ask the agent to explain which provider and grants it will preserve. [Review the proposed change](/docs/sign-in/#apply-a-reviewed-change) with the owner before using `--apply`. Run the generated account access test on disposable data.

For a new App, replace the bracketed part below with who uses the App, the records they work with
and one complete journey, for example "a clinic's front desk: book a visit,
check the patient in, record the claim".

```text
Build a mistri App for [users, records and first complete journey].
Use the mistri skill in this project, and the mistri installed here
(npx @mistriwork/mistri). Look up keys with npx @mistriwork/mistri docs <topic>.

Before proposing a schema or dependencies, check the existing App. If the
installed CLI supports it, run npx @mistriwork/mistri plan "<task>" --json.
Review the suggestions with npx @mistriwork/mistri docs builtins. If this version lacks the guide, search
with npx @mistriwork/mistri docs --search <words>. Name the feature
and guide you checked and what still needs custom code. For login, read
npx @mistriwork/mistri docs sign-in and use App auth for accounts and sessions.

Before editing, brief me (the skill's step 0): ask in rounds of at most four
questions, each with a default, skipping what is known, then fill BRIEF.md
and wait for my approval. Write nothing to the App until I approve it.
1. Inspect the actual database schema. Summarize the data model, permissions,
   first journey and unsupported needs.
2. Ask before touching existing data, exposing a server publicly or widening
   the requested scope. Work on a disposable copy of the database.

Build in the skill's loop:
1. Scaffold and seed: draft the App from the database (npx @mistriwork/mistri
   --scaffold-app), fill the disposable copy with npx @mistriwork/mistri seed --app
   <dir> instead of writing a seed script, and run npx @mistriwork/mistri check --app
   <dir>. Take the first-shot recipe the draft's README names for the look,
   the home dashboard and each list's presentation.
2. Then page by page (shell, lists, dashboard, each record page, each form):
   read that page type's guide (npx @mistriwork/mistri docs compose-record-page, and so
   on), edit, run npx @mistriwork/mistri check, screenshot the page with
   npx @mistriwork/mistri shot --both (once, before the first shot:
   npm install --save-dev playwright && npx playwright install --only-shell chromium), compare it with the guide's worked example, and
   fix what differs before the next page.
3. Grade every screenshot against the skill's rubric, at a desk and on a
   phone. A page is done when every check passes.
4. Before handing back: npx @mistriwork/mistri test init and green tests,
   npx @mistriwork/mistri grade with nothing to fix, and every item of the skill's
   hand-back checklist (references/handback.md).

Rules:
- Use the TypeScript DSL from @mistriwork/mistri/app with the generated schema types
  (TypeScript 7 or later).
- Business handlers go in a separate server module (@mistriwork/mistri/commands).
- Connections and secrets stay in mistri.json and the environment. Opt in
  to only the writes the App needs; hiding a button is not security.
- Use the documented public entry points for the features you need. Verify
  keys in the installed docs. Keep custom code limited to the gaps in the brief.
- For access changes, test an allowed and a denied request over HTTP.
- Walk the whole journey in a browser: reload persistence, invalid input, the
  empty state and the keyboard. Do not call unrun checks passed.

Deliver the App, a README with exact setup, check and start commands, the
screenshots with each page's rubric result, the local URL and anything left.
Do not deploy or publish unless explicitly requested.
```

**You should now see** the agent ask a short round of questions, then show a
BRIEF.md (what it heard, the schema sketch, the screens, the commands with what
they refuse, roles and a look) and wait for your word before it writes a page.

### The brief

The skill's step 0 is an interview (`references/interview.md`): rounds of at
most four questions, each with a sensible default, on purpose, people and roles,
the things and their life cycles, rules, data, the outside world, look and
locale. What you answer, and what the agent derives, goes in `BRIEF.md`, which
you approve before anything is built. Hand over a full brief up front and it
asks only the gaps. A brief for a new database ends in a small machine block, and

```sh
npx @mistriwork/mistri new --brief BRIEF.md ./my-app
```

drafts the App from it: the schema and first migration, a SQLite database, the
lists, record pages and dashboard, the roles, a stub per command (its refusals
left as TODO lines for the agent to write; until they are, the command refuses)
and the look. For a database that
already exists, the agent drafts with `--scaffold-app` and carries the brief's
roles and commands in by hand.

<span id="scaffold-then-curate-your-own-app"></span>
### The loop it runs

In order: scaffold → seed → check (`--defaults`, `--design --fix`) → dev →
test init → grade, then the skill's hand-back checklist. SKILL.md walks the
same loop.

**Scaffold and seed.** Over a disposable copy of the database, named in a
`mistri.json` beside the project as
`{ "connections": [{ "name": "ops", "url": "${DATABASE_URL}", "writable": true }] }`
(a SQLite file can be named on the command line instead, as in the
[quickstart](/docs/quickstart-app/), but `seed` writes only through a
config that says `"writable": true`):

```sh
npx @mistriwork/mistri --config mistri.json --scaffold-app ./my-app --name "Front desk"
cd my-app && npm install && npx @mistriwork/mistri check --app . --config ../mistri.json
npx @mistriwork/mistri seed --app . --config ../mistri.json   # about 40 rows per main table
```

`seed` is the seed script you would otherwise write: rows that keep the
schema's vocabularies, keys and unique columns, each status spread the way
the App's machine moves it with matching stamps, and dates over the last 90
days with some work due today or overdue. `--seed <n>` makes the same rows
again; a table that already holds rows is refused unless `--append`.

The draft passes `check` and `check --design` as written: Workshop, a logo and
a grouped menu with the lookups folded; an Overview home of counts, the main
table's flow as steps, a trend by month and a donut where its columns allow;
statuses as tones; records named by their parent; a record page for every
table others point at; and New forms in named groups. Over a writable
connection it reads more off the schema: a status vocabulary becomes a
`machine` (a path forward, a cancel or reject that asks first, final states
last) with the stamps its verbs set; a staff table with an email becomes the
sign-in (`auth.me`) and a "My …" queue; a line's total is computed and summed
on its parent. Its README names the nearest first-shot recipe, and why.

**Then, page by page** (shell, lists, dashboard, record pages, forms):

1. **Read its guide**: `npx @mistriwork/mistri docs compose-shell`, `compose-list`,
   `compose-dashboard`, `compose-record-page`, `compose-overview` or
   `compose-form`. Each rule is "when X, use Y" with one sample line.
2. **Edit**, then run `npx @mistriwork/mistri check --app . --json` until it exits 0.
   Each problem carries its `code`, `file`, `line`, definition `path` and,
   where known, a `fix` ([check codes](/docs/check-codes/)).
3. **Lint the composition**: `npx @mistriwork/mistri check --app . --design` warns where
   a page will come out basic, each with its fix ([design checks](/docs/design-lint/)).
4. **Screenshot it**: `npx @mistriwork/mistri shot --app . <route> --both` prints a PNG
   at a desk and on a phone (`--as <role>` signs in). `--click Printer`,
   `--type Search lap`, `--press Enter` and `--wait-for Laptop` get the page to
   a record, a filled box or an opened menu first, and `--matrix` shoots every
   look, light and dark, at a desk and on a phone, with an index page. Install the browser once
   with `npm install --save-dev playwright && npx playwright install --only-shell chromium`, before the first shot.
   A shot serves the App with its jobs off and runs against a throwaway copy of local SQLite databases by default (cleaning it up on exit, so even `--click` leaves the live SQLite file untouched; pass `--live` to run against the live file); `--full` writes a page taller than one
   picture holds in pieces (`name-2.png`); a public form is shot by its view or its `/form/` address.
5. **Compare and fix** against the guide's worked example, then go round again.
6. **Grade it**: `npx @mistriwork/mistri grade --config ../mistri.json` measures
   every page at a desk, on a phone and in the dark ([below](#grade-before-handing-back)).

To spend fewer tokens, ask for the short forms: `npx @mistriwork/mistri schema --brief`
(one line per table), `npx @mistriwork/mistri check --app . --brief` (one line per
problem with its fix), `npx @mistriwork/mistri explain <code>` (one screen on a check code or runtime refusal code)
and `npx @mistriwork/mistri shot --app . <route> --text` (what the page shows as text:
title, headings, table columns and row count, actions, empty states, errors).
Keep the screenshot for questions of layout.

<span id="check-every-edit"></span>
`mistri check` runs these steps, each with its own exit code:

| Step | What it does | Exit code on failure |
| --- | --- | --- |
| Schema types | Regenerates `mistri-schema.d.ts` when the database or the App's rollups or segments changed | 2 |
| Typecheck | The App's `tsconfig.json`; errors as `file:line`, the mismatch and a hint | 3 |
| Validation | The App against the database; preview lines never fail, and warnings do not fail unless `--max-warnings <n>` is exceeded or `--fail-on-design-warning` is passed | 4 |
| Components | Only with [custom components](/docs/custom-components/): compile and source checks | 5 |

`--routes` prints every address the App serves. A running server reloads the
App but never rewrites its types, so run `check` after a migration
([change your schema](/docs/change-your-schema/)).

<span id="a-standalone-project"></span>
The scaffold writes the App's `package.json` (`"type": "module"`, mistri
and TypeScript 7 or later) and a
`tsconfig.json` like the samples'. Commands also need `@types/node` named in
the tsconfig (`"types": ["node"]`; TypeScript 7 loads no `@types` package it is
not told to), and their
journal and event store are provisioned once, with the server stopped:
`npx @mistriwork/mistri migrate stores up --app .`.

**Run it and test it.** `npx @mistriwork/mistri dev` serves the App with a
throwaway session secret and prints a sign-in for every role, kept in
`.mistri/` (which the scaffold's `.gitignore` names). With `auth.me`, each
role's account takes the email of a row of that table, so `me` is someone in
the data. `npx @mistriwork/mistri test init`
writes `tests/`: a journey per role and a permissions matrix from
`authority.lock`, run with `node --test 'tests/*.test.ts'`. They stand on
`@mistriwork/mistri/testing`: `host.as(role)` signs a role in, and `.update`, `.command`
and `.act` return a result, a refusal with its status and code, so no test
hand-writes a request ([testing an App](/docs/testing-apps/)).

<span id="before-handing-back"></span>
**Before handing back**, the skill's `references/handback.md` asks for what
a finished App has beyond its pages, or the reason the domain needs none:
`notify` on the machine's edges, a `document()` where the domain has paper,
a public command form or page where customers interact, `history()`, a
`recordLabel` people search by, `mistri seed` rather than a seed script,
`mistri test init` with green tests, `check --design` clean and
`mistri grade` with nothing to fix.

### Resume a standalone build

Use `mistri new --brief BRIEF.md ./my-app --exact` for a standalone npm project. This pins the Mistri
runtime and writes `mistri.setup.json` beside the generated files. Keep the npm lockfile to reproduce
transitive versions. The manifest lists the runtime, relative file names and SHA-256 hashes. The SQLite
file and regenerated schema declarations can change during setup and are excluded from hashing.

The examples below assume the local Mistri binary is on your path. With a local npm install,
use `npx @mistriwork/mistri` in place of `mistri`.

After an interruption, inspect the manifest and package lock as plain files. If your execution host
requires confirmation, describe what succeeded and which command needs approval. A checkpoint conveys
no permission to execute. Once permitted, run `mistri agent setup --json` from the generated directory.
This reads local files without importing the application or connecting to its database.

- Follow the reported installation step, then inspect again. Keep the existing scaffold.
- When asked for `migrate`, run `mistri migrate up`. After success, run `mistri agent setup --record migrate`.
- For a disposable sample database run `mistri seed`, then `mistri agent setup --record seed` on success.
- Run `mistri check` and, if successful, `mistri agent setup --record check`.

A record is the operator's acknowledgement. If a command completed before a pause, verify the log before
recording it. Never reseed on the strength of a missing acknowledgement. The report returns zero for
`pending` or `complete`, and a nonzero status for an untracked project, invalid input or drift requiring
review. Changes to tracked files or a missing database require inspection. The report describes initial
setup only. It cannot detect every local edit or prove that a database still has its original contents.

## 3. Acceptance: the rubric

<!-- The same checks are the skill's (skills/mistri/references/rubric.md); test/agent-skill.test.ts keeps the two identical. -->

Grade each screenshot, desk and phone, against its page type. Every check is
yes or no; a no is fixed before the page is done.

**Record page**
- The name is words (not "Visit #12" or a bare code), with the state beside it.
- Three or four facts under the name, with units; none repeats the name.
- The figures share one row; no card wraps alone.
- Child lists are tabs; no column is cut and the status is visible.
- The aside holds the parent's card, the current child and a property rail,
  nothing wider than two columns.
- On a phone, the main work comes before the aside.
- The filled button is the forward verb; destructive verbs come last.

**Form**
- A sentence under the heading says what a new record is for.
- Fields sit in groups named by nouns, none longer than seven.
- Every required field starts filled or is plainly the reader's to fill;
  created-on dates start today.
- Choices read as words, references as names.
- Long text has a box of several lines; a dependent picker offers only the
  chosen parent's records.
- Add and Cancel sit together at the end.

**Overview page**
- The name appears once, with its avatar or mark.
- A row of three to five figures, each with its unit or word.
- A chart of activity in time order, no taller than it needs.
- Lists of what it made, every column readable; an empty one is left out.
- No aside half empty beside a long main column.

**List**
- The first column names the row; no raw id, and a reference reads by name.
- Four to seven columns fit at 1280 wide without cutting the status.
- Tabs are in working order, All last (opt in with `tabCounts: true` when badge counts help).
- Money has its currency, states are a tone and a word, due dates say how far.
- The filters are the ways it is narrowed (a rail for three or more).
- On a phone the rows read without a sideways scroll.

**Dashboard**
- The first row is three or four figures of one width.
- Every figure says its window; a compared one says against what.
- Charts run in time order with readable axes.
- A chart has one measure per axis, at most four colors, a legend where
  color means something, and its categories in their fixed order.
- A breakdown's words are words, and its total matches the figure it divides.
- The page ends where its content ends.

**Navigation and shell**
- A look chosen for the work and written in `ui.theme`, and a mark beside the
  App's name.
- At most seven top-level entries; groups named by the work; a section used
  rarely starts folded.
- Primary navigation stays concise (at most 16 visible entries across 3–4 groups), with create forms launched from list actions or the command palette rather than listed in the sidebar.
- Every entry has an icon of what it lists; counts beside the lists.
- Home is the page a person starts the day on.
- The folded rail and the phone menu still reach every entry.

**Before calling it done**
- The look was chosen on purpose (one of the eleven built-in looks — Workshop,
  Lumen, Mono, Ledger, Atelier, Graphite, Gallery, Parlor, Signal, Porcelain, Storefront — or a theme of
  the App's own), and a theme of its own passes `mistri check`.
- The brand's own accent and mark (`ui.logo`) are configured, and custom pages compose `@mistriwork/mistri/page` and chart primitives (`StatCard`, `Figure`, `Sparkline`) rather than unstyled inline-CSS boxes.
- Home is a dashboard a person starts the day on.
- Status, money, people and dates are drawn (a tone, a currency, an avatar, a
  relative date); no raw code, id or timestamp is printed anywhere.
- The menu is grouped by the work, with rarely used sections folded.
- No page scrolls sideways on a phone, at 390 and at 320 wide.
- Every chart passes the color check: the look's own colors in order, a
  custom theme's validated for color-vision deficiency, no color by position alone.
- Nothing jumps after the first paint: reload a page and watch its first second.
- Every list and section that can be empty says what belongs there.
- `mistri check --app .` exits 0 (typecheck and validation), and
  `check --design` has nothing left to fix.
- `mistri grade` reports no error: it measures what this list can be
  measured on, every page at a desk, on a phone and in the dark.

## Grade before handing back

About two thirds of the rubric is measurement, and `mistri grade` takes it:
it serves the App, opens every view, a record of each page and its documents
at 1280, 768, 390 and 320 wide and at 390 in the dark, and prints one line per
finding with its fix, at the file and line that declares the page, then what
it covered and skipped. An error fails it, whatever the score.

```sh
npx @mistriwork/mistri grade --config ../mistri.json            # findings, coverage, then the verdict
npx @mistriwork/mistri grade --config ../mistri.json --as desk  # as a role sees it
```

Seed first (`npx @mistriwork/mistri seed --app .`): pages measured with nothing on them say little, and where
most lists are empty the grade says so (`unseeded-list`) with that command as its fix.
Run it last, after `check` and `check --design`, and fix each error (exit code
2) before handing back: a page that scrolls sideways, a cut figure, two
controls on each other, text under the contrast rule, a jump after the first
paint, a page error or a failed request. Fix the warnings you can; a warning
about one of the platform's own controls goes in the report rather than into a
restyle. Put the score in the report. The screenshots are left for questions
of taste: the order of a page, its words, whether it is the right page. The
codes are on [design checks](/docs/design-lint/#measured-in-a-browser-mistri-grade).

## Choose the right building block

The skill starts with [what Mistri includes](/docs/builtins/). It then sends the agent to [Choose a building block](/docs/choose/) for
which view, section or command a need calls for; `npx @mistriwork/mistri docs choose`
prints it offline. Tenant Apps have their own startup contract: do not fake
tenancy with a `tenant_id` filter. An App split into one folder a feature lists
its modules in an index file, kept honest by a test
([Organizing a larger App](/docs/dsl-tour/#organizing-a-larger-app)); there is
no `import.meta.glob`. MCP can inspect a development database but
does not act as an App user, so test authorization over HTTP.

## Definition of done

The agent's report shows evidence, not "it should work":

- **Setup:** a new engineer can follow the App's README without a missing
  table, hidden variable or private import.
- **Checks:** `mistri check` exits 0 against the real fixture, and
  `mistri grade` reports no error, with its score.
- **Pages:** each page's desk and phone screenshots (`mistri shot --both`),
  each looked at, with its rubric passed and nothing left that `check --design`
  could fix.
- **Journey:** create, read and change a record; state survives a reload.
- **Failure states:** empty lists, invalid values, denied operations and
  failed writes behave honestly; an unknown command outcome is not a failure.
- **Limits:** unsupported needs, checks not run and production work left.

Keep the handoff compact, with distinct evidence for each claim:

| Evidence | Record in the App handoff |
| --- | --- |
| Reuse | Built-in features used and the requirement behind each custom dependency, route or store |
| Routes and layout | Local URL and route list; desk and phone PNG paths, rubric result and any failed item per page |
| Static checks | Exact `check` command and exit status; design findings, including warnings |
| Journeys | Actions actually performed, user/role, resulting rows and reload result; empty and invalid-input cases |
| Authorization and concurrency | Denied requests and overlapping writes tested against a disposable database, or explicitly **not tested** |
| Deployment | Environment/build/production checks performed, or explicitly **not deployed** |

Screenshots establish layout, not write safety, authorization, concurrency or
production readiness. Do not promote an untested claim into a pass.

## From a source checkout

Everything above runs the installed package. To build against a clone of the repository instead, run the same
commands through the checkout's entry, with Node 24 first on `PATH`:

```sh
M="npx --prefix /path/to/mistri tsx /path/to/mistri/packages/mistri/src/server/index.ts"
$M new --brief BRIEF.md my-app && cd my-app
$M migrate up --app . && $M seed --app .
$M check --app . --design     # schema types, typecheck, validation, design findings
$M dev --app .                # serve it; a save reloads it
$M grade --app . --as <role>  # the drawn pages, measured
$M shot --app . /             # look at a page
$M test init --app .          # a starter suite
```

An App outside the checkout has no `node_modules` above it. The checkout answers its `@mistriwork/…` imports for
every command above, so none of them needs an install. Two things are the project's own and still need one line each:

- **Typecheck** reads TypeScript and Node's types from the App's project: `npm i -D typescript @types/node`, or
  `check` says the step was skipped.
- **The generated tests** are run by Node, not by `mistri`: `test init` prints the exact command for a checkout
  (`node --import <checkout>/node_modules/tsx/dist/loader.mjs --test 'tests/*.test.ts'`) and, for an App outside
  the checkout, the one `ln -s` that lets Node find the packages.

Inside the checkout (`examples/apps/<name>`), nothing extra is needed: `npm run start -- --app examples/apps/tick`.

## Related

- [Choose a building block](/docs/choose/): the intent-to-block rules the skill routes to.
- [mistri check](/docs/check-codes/): every check code, with its fix.
- [Design checks](/docs/design-lint/): what `check --design` and `mistri grade` measure.
- [Observe and operate](/docs/observe/): the dev observer and its MCP tools.
- [Test an App](/docs/testing-apps/): the suite an agent leaves behind.
