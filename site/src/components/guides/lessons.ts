import { REPOSITORY_URL } from '../../repository.mjs';
import { tours } from './tours';

// Short introductions for the guided path. The first example comes directly from each article.
interface Lesson {
  lead: string;
  heading: string;
  accent: string;
  text: string;
  screen?: boolean;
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
    text: 'Open the local URL printed by the dev server. Add a task and refresh the page. Your task is saved in billing.db. Open the full documentation to change the schema and build for production.',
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
      ['ui.theme.preset', 'Choose a built-in look or a registered theme by name.'],
      ['ui.customThemes', 'Register the custom themes the app can use.'],
      ['ui.shell.placement', 'Choose where navigation appears.'],
      ['ui.logo', 'Pick the icon shown beside the app name.'],
    ],
    lead: 'Pick a built-in look or register custom themes to give the same app a different visual identity.',
    heading: 'Keep the leases.',
    accent: 'Change the look.',
    text: 'The screenshot shows Lumen. The Lintel sample also registers four custom looks and selects one by its preset name. Compare all ten built-in looks in the full documentation.',
    screen: true,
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
  'docs/lists': {
    props: [
      ['listView()', 'Declare a table, board, split, queue, calendar, tree or Gantt view over one resource.'],
      ['editable', 'Enable inline cell editing and the virtualized Table | Sheet spreadsheet mode (SheetGrid).'],
      ['tabs & filters', 'Slice work into counted tabs and facet filters backed by typed query strings.'],
      ['board & split', 'Group cards into stage lanes or open the selected record beside the list.'],
      ['totals & group', 'Sum columns across the active tab and fold rows under group headers.'],
    ],
    lead: 'Slice a table by tab, filter and presentation—or switch to Sheet mode for 10,000-row virtualized spreadsheet editing.',
    heading: 'Filter, compare,',
    accent: 'edit like a sheet.',
    text: 'Every editable list offers a lazy-loaded `Table | Sheet` switcher with range selection, live Count / Sum / Avg totals, TSV/CSV copy-paste, drag-fill, undo/redo, field lock badges and optimistic `If-Match` saves.',
    screen: true,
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
  'docs/live-sync': {
    props: [
      ['live: true', 'Stream committed record changes to open lists, dashboards and record pages over SSE.'],
      ['/api/live/presence', 'Track each collaborator’s `surface` and focused `activeField` across tabs and pods.'],
      ['RecordFieldLock', 'Show soft field lock badges so teammates see who is actively editing a field.'],
      ['mergeRemoteRecordUpdate', 'Apply non-conflicting remote saves silently without ever clobbering active typing.'],
    ],
    lead: 'Open views follow committed changes live, show active teammate field locks and merge remote updates without clobbering drafts.',
    heading: 'Follow every change,',
    accent: 'never clobber a draft.',
    text: 'Turn on `live: true` and provision the change store. Untouched fields refresh quietly in place while dirty or focused fields stay intact behind a `RemoteMergeBanner`.',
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
      ['mistri policy verify', 'Introspect `--db` and fuzz roles, tenants, hidden fields and write grants automatically in CI.'],
    ],
    lead: 'Every read, write, hidden column and tenant boundary is enforced on the server and verifiable automatically before deploy.',
    heading: 'Every grant enforced,',
    accent: 'verified before deploy.',
    text: 'Run `mistri policy verify --app . --db <path|url> --fail-on-warn` in CI to introspect your real schema, test cross-tenant isolation and hidden-column redaction, and validate `authority.lock`.',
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
