import { REPOSITORY_URL } from '../../repository.mjs';
import { tours } from './tours';

// Short introductions for the guided path. The first example comes directly from each article.
interface Lesson {
  lead: string;
  heading: string;
  accent: string;
  text: string;
  screen?: boolean;
  screens?: number;
  video?: { src: string; poster?: string; caption?: string };
  props: [string, string][];
}

const lessons: Record<string, Lesson | undefined> = {
  'docs/getting-started': {
    props: [
      ['npm create mistri billing', 'Create a project in a new billing directory.'],
      ['npm install', 'Install dependencies inside the project directory.'],
      ['mistri dev', 'Start the development server and watch for changes.'],
      ['mistri check', 'Check the app definition against the database.'],
    ],
    lead: 'Start with Node.js 24 or newer. Your first app comes with a local SQLite database.',
    heading: 'From an empty folder',
    accent: 'to a running app.',
    text: 'Open the local URL printed by the dev server. Add a task and refresh the page. Your task is saved in billing.db. Follow the full walkthrough below to evolve the schema, pick a shell or look, and deploy for production.',
    video: {
      src: '/assets/mistri-showcase.mp4',
      poster: '/assets/mistri-showcase-poster.webp',
      caption:
        '60-second Code-to-App walkthrough: ~70 lines of TypeScript generating live Workstation, Compare Matrix, SheetGrid, Docs, Deck, and Inbox surfaces.',
    },
  },
  'docs/build-with-an-agent': {
    props: [
      ['agent init', 'Install the Mistri skill in the project.'],
      ['plan', 'Find built-in features and the decisions left for the App.'],
      ['docs sign-in', 'Check built-in accounts, sessions and identity providers.'],
      ['check', 'Validate the app definition and identify the file and key that need attention.'],
      ['Playwright', 'Install Chromium to let the agent inspect the screens it builds.'],
    ],
    lead: 'Give your agent a concrete task. Ask which parts Mistri already handles before it proposes tables, routes or packages.',
    heading: 'Teach your agent',
    accent: 'the framework.',
    text: 'For “add login”, look for a plan that uses `auth` for accounts and sessions. Ask how the agent will test who can read each record. Open the full documentation for a brief you can copy.',
  },
  'docs/pages': {
    props: [
      ['header()', 'Choose the status and key facts shown above the record.'],
      ['card()', 'Follow a reference to show fields from a related record.'],
      ['history()', 'Include the record’s change history.'],
      ['listTabs', 'Organize child lists into tabs.'],
    ],
    lead: 'Bring a record, its relationships and the actions a person can take into one view.',
    heading: 'One lease,',
    accent: 'the whole picture.',
    text: 'Lintel puts the rent and dates in the header, then follows the unit reference to display the home. The history block shows how the lease changed.',
    screen: true,
  },
  'docs/forms': {
    props: [
      ['show', 'List inputs in display order. Nest fields in an array to place them side by side.'],
      ['defaults', 'Supply starting values when creating a record.'],
      ['groups', 'Arrange inputs under labeled sections.'],
      ['when', 'Show an input only when the draft meets a condition.'],
      ['steps', 'Divide a long form into steps with a progress bar.'],
    ],
    lead: 'Choose the fields people fill in, supply defaults for the rest and decide when changes are saved.',
    heading: 'A new task starts',
    accent: 'with a name.',
    text: 'Tick asks for a name and an optional due date. New tasks always start open, so the form sets completed to false without making someone untick a box.',
    screen: true,
  },
  'docs/dashboards': {
    props: [
      ['metric()', 'Calculate a figure from a table over a selected time window.'],
      ['over', 'Choose the date column used to filter records.'],
      ['better', 'Set the direction that represents an improvement.'],
      ['windows', 'List the time periods available to the reader.'],
      ['window', 'Select the initial reporting period.'],
    ],
    lead: 'Combine metrics, charts and work that needs attention. Give readers control over the reporting period.',
    heading: 'How much rent',
    accent: 'came in?',
    text: 'Lintel opens on the last 90 days. Change the window to this month to compare a shorter period. The metric uses the charge due date to place each payment in time.',
    screen: true,
  },
  'docs/looks': {
    props: [
      ['ui.theme.preset', 'Choose one of the eleven built-in looks or a registered custom theme by name.'],
      ['ui.customThemes', 'Register custom themes the app can use.'],
      ['ui.shell.placement', 'Choose where navigation appears.'],
      ['ui.logo', 'Pick the icon shown beside the app name.'],
    ],
    lead: 'Pick from eleven built-in looks × fourteen palettes, or author a custom theme verified automatically for WCAG 1.4.11 contrast.',
    heading: 'Keep the leases.',
    accent: 'Change the look.',
    text: 'Compare all eleven built-in looks below — including Workshop, Gallery, Parlor, Porcelain, and Storefront — each paired with fourteen palettes in light and dark mode.',
  },
  'docs/events-and-jobs': {
    props: [
      ['defineEvent()', 'Name an event and describe its payload.'],
      ['events', 'Map an event to the command output that supplies its fields.'],
      ['defineEventProjection()', 'Choose which successful results emit an event and what data to send.'],
      ['defineJobs()', 'Register the jobs, principals and workflows the runner can use.'],
    ],
    lead: 'Record an event with a successful write. Let a job handle the next task after the transaction commits.',
    heading: 'Post rent once.',
    accent: 'React after commit.',
    text: 'The posted event carries the period and due date from the command output. If the transaction rolls back, no event is delivered. A job can respond to that event or run on a schedule.',
  },
  'docs/integrations': {
    props: [
      ['defineIntegration()', 'Describe a provider and its supported actions in a package.'],
      ['integrations', 'Declare which provider actions this command can call.'],
      ['lookup', 'Call the provider before the database transaction starts.'],
      ['handle', 'Read the lookup result and update the record inside the transaction.'],
    ],
    lead: 'Connect a provider through a package. Give each command access to just the operations it needs.',
    heading: 'Charge an order',
    accent: 'through a provider.',
    text: 'The command declares the charge operation, calls the sample provider in lookup and uses the result to update the order. Keep the provider credentials in the connection configuration.',
  },
  'docs/roles': {
    props: [
      ['write', 'Allow changes to records in named resources.'],
      ['create', 'Allow new records in named resources.'],
      ['commands', 'Grant access to named server operations.'],
      ['fields', 'Limit the columns the role can read or change.'],
    ],
    lead: 'Set the records, fields and commands available to each role. The server checks those grants on every request.',
    heading: 'Give technicians',
    accent: 'the tools for repairs.',
    text: 'A technician needs contact details to arrange a visit. The resident field list limits what the technician can read. Separate grants let them record parts and complete a repair.',
  },
  'docs/row-access': {
    props: [
      ['defineAppRowPolicy()', 'Declare a server policy for one app.'],
      ['appId', 'Identify the app that owns this policy.'],
      ['resolveRows()', 'Return the row scope for the current principal.'],
      ['principal.roles', 'Read the roles assigned to the signed-in person.'],
    ],
    lead: 'Use a server policy to decide which individual records each signed-in person may access.',
    heading: 'One building,',
    accent: 'different views.',
    text: 'Office staff work across households. A resident sees only the records selected by the household policy. Test both accounts against the same record to verify the boundary.',
  },
  'docs/app-api': {
    props: [
      ['roles', 'List the roles allowed to use the API.'],
      ['resources', 'Expose selected fields, filters and sorts for each resource.'],
      ['views', 'Publish named views for clients to query.'],
      ['commands', 'Publish named operations that API clients may invoke.'],
      ['requestsPerMinute', 'Set a rate limit for incoming requests.'],
    ],
    lead: 'Expose selected reads and commands over HTTP or as MCP tools. Use scoped tokens to control access.',
    heading: 'Give a client',
    accent: 'one way to make a change.',
    text: 'The operator can read selected item fields and run the change command. The API lists the filters and sorts a caller may use, and limits how often it may send requests.',
  },
  'docs/testing-apps': {
    props: [
      ['createTestWorkspace()', 'Create a temporary workspace for the test.'],
      ['workspace.copy()', 'Copy the app into that workspace.'],
      ['startTestApp()', 'Launch a server with the test database and selected modules.'],
      ['assertAuthorizationMatrix()', 'Check the expected permissions across roles and cases.'],
    ],
    lead: 'Start a disposable copy of your app and test what people can see and do under different roles.',
    heading: 'A real app,',
    accent: 'a fresh database.',
    text: 'Lintel copies its app into a temporary workspace and starts it with its jobs and row policy. Sign in as a resident, read their lease and check that a different household’s lease stays private.',
  },
  'docs/mistri-ui': {
    props: [
      ['@mistriwork/ui', 'Standalone accessible primitives (`Button`, `Field`, `Modal`, `Drawer`, `Tabs`, `Popover`).'],
      ['@mistriwork/mistri/views/*', 'Granular per-view subpaths (`kanban`, `data-table`, `calendar`, …) cutting JS up to 90%.'],
      ['styles/surfaces/*.css', '22 modular CSS surface layers so Shadow DOM and micro-frontends load only what they render.'],
      ['CollaborativeRichText', 'Multi-editor shared rich-text drafts with live cursors and per-editor undo.'],
    ],
    lead: 'Use Mistri primitives, granular product views and modular CSS layers inside any App or standalone React host.',
    heading: 'One design system,',
    accent: 'imported by slice.',
    text: 'Import `@mistriwork/mistri/views/kanban` or `/views/data-table` instead of the full `/views` barrel to avoid pulling unused views, and pick exact stylesheets from `@mistriwork/ui/styles/surfaces/*.css`.',
  },
  'docs/assistant': {
    props: [
      ['assistant()', 'Add an authority-scoped AI panel, record helper and `/assistant` page with multi-provider routing.'],
      ['roleInstructions', 'Merge per-role system guidance server-side without exposing prompts to the browser.'],
      [
        'runMultiAgentDag()',
        'Orchestrate parallel `readonly` researchers and serialized `writer` checkpoints via `@mistriwork/mistri/agents`.',
      ],
      ['useAgentDagStream()', 'Consume live `dag.node_update`, `dag.checkpoint` and budget SSE frames in `<AgentDagView>`.'],
      ['autoApproveCommands', 'Let low-risk commands run directly under the signed-in person’s grants while other writes stay proposals.'],
    ],
    lead: 'Embed an authority-scoped assistant in your App or orchestrate multi-agent DAG workflows with live SSE streaming and cost guards.',
    heading: 'Ask the records.',
    accent: 'Orchestrate agents.',
    text: 'Every query and proposal runs strictly under the signed-in person’s grants and row policy. For programmatic pipelines, combine `runMultiAgentDag` on the server with `<AgentDagView>` and `useAgentDagStream` on the client.',
    screen: true,
  },
  'docs/security': {
    props: [
      ['writable: true', 'Connections default to read-only until explicitly marked writable in `mistri.json`.'],
      ['hidden', 'Strip sensitive columns from the catalog so queries, sorts and errors never leak them.'],
      ['authority.lock', 'Pin every grant, ceiling and trigger in a diffable lockfile reviewed on every PR.'],
      [
        'mistri policy verify',
        'Run the App’s own policy as each role over `--db`, and fail when the rows it gives are not what `policy.lock` holds.',
      ],
    ],
    lead: 'Every read, write, hidden column and tenant boundary is enforced on the server and verifiable automatically before deploy.',
    heading: 'Every grant enforced,',
    accent: 'verified before deploy.',
    text: 'Run `mistri policy verify --app . --db <path|url> --fail-on-warn` in CI to read a seeded database as each role under your real policy, check that no member reads another tenant’s rows and no role a hidden column, and compare what each was given with `policy.lock`.',
  },
  'docs/databases': {
    props: [
      ['PostgreSQL & SQLite', 'Built-in transactional engines with read replicas, PgBouncer support and full-text search.'],
      ['MySQL & MSSQL', 'Optional peer adapters (`mysql2`, `mssql`) with catalog introspection and parameterized SQL.'],
      ['DuckDB & ClickHouse', 'Optional analytical adapters (`@duckdb/node-api`, `@clickhouse/client`) for OLAP dashboards.'],
      ['mistri data copy', 'Copy rows from SQLite to PostgreSQL in foreign-key topological order without manual scripts.'],
    ],
    lead: 'Connect PostgreSQL, MySQL, SQLite, DuckDB, Microsoft SQL Server or ClickHouse through one parameterized adapter layer.',
    heading: 'Six engines,',
    accent: 'one contract.',
    text: 'Connections stay read-only until `"writable": true` is declared. Mix transactional PostgreSQL with read-only analytical ClickHouse or DuckDB sources inside one App.',
  },
  'docs/sharding': {
    props: [
      ['sources.*.sharding', 'Declare virtual buckets and co-location groups (`strategy` and `keyType`) on a PostgreSQL source.'],
      ['resources.*.placement', 'Pin each resource as `sharded`, `reference`, or `unsharded` with `scatter: "refuse"` protection.'],
      ['mistri shard move', 'Migrate a live tenant between shards with row-count verification and atomic directory cutover.'],
      ['mistri tenant import', 'Restore a SHA-256 checksummed tenant archive in foreign-key topological order.'],
    ],
    lead: 'Scale multi-tenant PostgreSQL horizontally across shards while keeping per-tenant transactions atomic and portable.',
    heading: 'Scale out tenants,',
    accent: 'keep ACID local.',
    text: 'Co-locate tables that transact together in one shard group, verify cross-shard boundaries statically with `mistri check`, and rebalance tenants online with `mistri shard move`.',
  },
  'docs/data-integrity': {
    props: [
      ['Jepsen & Elle', 'Independent strict-serializability and list-append verification under injected crashes and network cuts.'],
      ['0 HTTP 500s', 'Verified across 32 to 256 concurrent clients under SIGKILL, SIGSTOP and PostgreSQL restarts.'],
      ['PgBouncer + Valkey', 'Tested continuously with PostgreSQL 16 primary, streaming replica, PgBouncer and Valkey.'],
      ['Idempotency & journal', 'Every command write records an idempotency key and transaction journal in the same commit.'],
    ],
    lead: 'Data-integrity guarantees proven under continuous Jepsen chaos testing—not just unit tests.',
    heading: 'Crash the process.',
    accent: 'Keep the invariants.',
    text: 'Mistri runs a continuous Jepsen & Elle verification suite against PostgreSQL 16, PgBouncer and Valkey—injecting SIGKILLs, SIGSTOP pauses and connection drops with zero consistency anomalies.',
  },
  'docs/benchmarks': {
    props: [
      ['API vs Next.js 16', '820.4 RPS vs 452.6 RPS (1.81×) with full Bearer + RBAC + OpenAPI vs bare Next.js route.'],
      ['30s ISR vs Next.js 16', '1,992.6 RPS vs 1,116.1 RPS (1.79×) at 0.98 ms steady p50 and less than half the CPU.'],
      ['Dynamic SSR', '150.4 RPS vs Next.js 16 force-dynamic 128.4 RPS (+17.1%) at 38% lower p95 latency.'],
      ['roundTrips() & budgets', 'Enforce DB flight budgets (≤ 3 reads), bundle budgets, and --compare <url> directly in CI.'],
    ],
    lead: 'Head-to-head PostgreSQL 16 API and SSR/ISR benchmarks against Next.js 16, TanStack Start, Fastify 5 and Laravel Rust.',
    heading: '1.8× faster than Next.js,',
    accent: 'with full RBAC on.',
    text: 'Every number comes from Mistri’s reproducible Chirper (`k6` + PG16) and Web Platform harnesses with full authorization, row policies and parameterized SQL enabled—never bare unauthenticated routes.',
  },
  'docs/build-and-deploy': {
    props: [
      ['build', 'Check the app and produce a deployable bundle.'],
      ['migrate up', 'Apply pending schema migrations to the configured database.'],
      ['migrate stores up', 'Prepare the operational stores used by commands and jobs.'],
      ['--app', 'Point the server at the built app directory.'],
    ],
    lead: 'Check and bundle an app once in CI, migrate its database and serve the verified build.',
    heading: 'Build once.',
    accent: 'Run that build.',
    text: 'Run the build before changing the target database. Apply the schema and store migrations, then start the server from the build directory. The server verifies the bundle before serving traffic.',
  },
  'docs/workstation': {
    props: [
      ['ui.shell.layout', "Set 'workstation' so the outer sidebar folds to a clean 56px icon rail with zero duplicate chrome."],
      ['metric / delta / sparkline', 'Dense 36px watchlist rows with tabular numerals, signed delta pills, and mini sparklines.'],
      ['workstation.aiFields', 'Compact [AI] provenance micro-badges marking AI-synthesized fields in the inspector.'],
      ['workstation.askAi', 'Inline Ask AI Assistant button in the 55px sticky inspector header scoped to the open record.'],
      ['workstation.contextPane', 'Collapsible right tabbed pane with field, activity, and AI assistant tabs.'],
    ],
    lead: 'Add ui.shell.layout and an opt-in workstation block to listView() for a 56px icon rail, 36px watchlist rows with sparklines and deltas, a 1-of-N stepper, AI field badges, and a collapsible context pane.',
    heading: 'Sixty lines of TypeScript,',
    accent: 'a three-pane workstation.',
    text: 'Always system/light-first and lazy-loaded on demand. The screenshots above show Meridian Research Desk rendered live in light mode, stepped dark mode, and companion `Table | Sheet` mode — all from one typed `app.ts` file.',
    screen: true,
    screens: 3,
    video: {
      src: '/assets/mistri-showcase.mp4',
      poster: '/assets/mistri-showcase-poster.webp',
      caption:
        '60-second Code-to-App walkthrough: ~70 lines of TypeScript generating live Workstation, Compare Matrix, SheetGrid, Docs, Deck, and Inbox surfaces.',
    },
  },
  'docs/layouts': {
    props: [
      ['ui.shell.layout', "Whole-app shell presets: 'default', 'rail', 'focus', 'workstation', 'docs', 'inbox', and 'storefront'."],
      ['docs: { ... }', 'Collapsible nested page tree, editorial reading canvas, and live Outline / Comments / AI drawer.'],
      ['inbox: { ... }', 'Keyboard-first triage stream with unread indicators, SLA/priority chips, and right properties rail.'],
      ['compare()', 'Side-by-side comparison matrix pinning 2–8 records with best-in-row badges and CSV export.'],
      ['deck()', 'Live 16:9 slide deck with numbered filmstrip, KPI cards, speaker notes, and fullscreen Present mode.'],
    ],
    lead: 'Combine a whole-app shell preset with lazy-loaded Docs, Inbox, Compare Matrix, Live Deck, and Storefront views — with zero first-paint bloat for Apps that do not use them.',
    heading: 'One database,',
    accent: 'seven shells and suites.',
    text: 'Every shell and layout stays opt-in and system/light-first, sharing one responsive `PaneLayout` engine so teams can build storefronts, collaborative docs, live sheets, executive decks, comparison matrices, and triage queues in a single typed file.',
    video: {
      src: '/assets/mistri-showcase.mp4',
      poster: '/assets/mistri-showcase-poster.webp',
      caption:
        '60-second Code-to-App walkthrough: watch one TypeScript schema power Workstation, Compare Matrix, SheetGrid, Docs, Live 16:9 Deck, and Keyboard-First Inbox.',
    },
  },
  'docs/storefront': {
    props: [
      ['ui.shell.layout', "Set 'storefront' for an editorial top bar, centered catalog container, and sticky footer with no admin chrome."],
      ['ui.theme.preset', "Set 'storefront' for Newsreader serif headings & prices, 2px architectural corners, and Fern default accents."],
      ['cards(..., { was })', 'Show compare-at pricing automatically alongside sharp badges, facet facts, and photography.'],
      ['filterBar: "rail"', 'Sticky left facet filter rail on desktop that collapses into a mobile filter drawer.'],
      ['photos.aspect', "Automatically adapts PDP/VDP galleries: '3/4' vertical thumbnail rail vs '4/3' or '16/9' landscape strip."],
    ],
    lead: 'Ship an architectural storefront with an editorial landing page, faceted SRP catalog, and orientation-aware PDP/VDP detail views from one typed app.ts.',
    heading: 'Editorial commerce,',
    accent: 'zero custom CSS.',
    text: 'Pair `ui.shell.layout: "storefront"` with `preset: "storefront"` and `cards(..., { was })` to serve apparel catalogs, studio objects, or automotive/property VDPs with built-in ISR caching and prefilled reservation modals.',
  },
};

export function lessonFor(id: string) {
  return tours[id] ?? lessons[id];
}

export function firstExample(id: string, markdown: string) {
  const match = /^\x60{3}(\w+)(?: title="([^"]+)")?\n([\s\S]*?)^\x60{3}/m.exec(markdown);
  if (!match) throw new Error(`Missing guide example for ${id}`);
  const [, lang, path, raw] = match;
  const lines = raw!.trimEnd().split('\n');
  const indent = Math.min(...lines.filter((line) => line.trim()).map((line) => line.search(/\S/)));
  const file = path?.replace(/^examples\/apps\//, '') ?? (lang === 'sh' ? 'Terminal' : 'app.ts · excerpt');
  const source = REPOSITORY_URL + '/blob/main/' + (path ?? `site/src/content/docs/${id}.md`);
  return { file, source, lang: lang!, code: lines.map((line) => line.slice(indent)).join('\n') };
}
