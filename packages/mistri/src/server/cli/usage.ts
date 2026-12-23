/**
 * The `mistri` command line in words: `USAGE`, every command and flag of the App framework, and `SHORT_USAGE`, the
 * first screen of it. The database browser's are `tablewalk`'s own, in its own repository.
 * test/prose.test.ts holds this USAGE and the package's README (packages/mistri/README.md) to each other, and
 * scripts/cli-reference.mjs writes the site's CLI page from it.
 */
import { commandWordsOf, flagWordsOf } from '@mistriwork/engine/server/cli/usage.js';
import type { Product } from '@mistriwork/engine/server/cli/startup.js';

export const USAGE = `
mistri — the App framework: a few lines of TypeScript, a complete App
over your own database.

  mistri --app <dir>              serve an App (see --app below)
  mistri check [--app <dir>]      types, typecheck and validation of an App (see below)
  mistri build [--app <dir>]      make an App ready for production (see below)
  mistri new [<name>] [<dir>]     a starter App with its own SQLite database: a task
                                  list in one app.ts, a schema and rows, for mistri dev
  mistri new --brief <BRIEF.md> [<dir>] [--exact]
                                  an App drafted from an approved brief: its schema, database, roles,
                                  commands and look (the mistri skill's step 0)
  mistri new --template approvals|intake|suite|storefront|workstation|agent|embed [<name>] [<dir>]
                                  a domain starter App (approvals, intake, collaborative suite,
                                  storefront, 3-pane workstation, agent workbench, or embedded host)
  mistri new --api <name> [<dir>]
                                  an App that is only an API: a resource, a command,
                                  its event, tokens and MCP; no pages
  mistri suite <suite.json>       serve a local suite with per-App configuration; its
                                  paths are relative to the suite file's folder
  mistri virtual <service.ts>     run a typed virtual HTTP service for tests
  mistri flags --help             explicit flag control-store provisioning
  mistri experiments --help       explicit experiment evidence-store provisioning
  mistri analytics --help         behavior-analytics store provisioning and funnels
  mistri shot [--app <dir>] [<route>…]
                                  an App's pages as PNG files, to look at (see below)
  mistri grade [--app <dir>]      an App's pages measured against the rubric (see below)
  mistri theme show <look|.>      a theme's every color, recipe, type and shape after
                                  extends, inherited values marked (see below)
  mistri schema --brief [<db>]    the schema as one line per table, for an agent's context
  mistri explain <check-code|runtime-code>
                                  what a check code or runtime refusal code (e.g.
                                  invalid_result, ineligible_state) means, with a fix example
  mistri messages extract [--app <dir>] [--locale <tag>]
                                  an App's words for a translator: a catalog's missing
                                  keys appended as comments, or its literal captions
  mistri migrate <command>        change the schema with versioned SQL files (see below)
  mistri data copy                copy rows from SQLite to PostgreSQL in FK-topological order (see below)
  mistri perf [--app <dir>] [--mode tenant-writes|replica-lag] [<url>]
                                  check Server-Timing flights=N round-trip budgets or run tenant/replica benchmarks (see below)
  mistri shard provision|status|rebalance-plan|move --url <postgres-url> [--mode fenced|online] [--verify-checksums] [--retire-source]
                                  PostgreSQL horizontal sharding directory and online tenant migration commands (see below)
  mistri seed [--app <dir>]       believable rows in an App's writable database (see below)
  mistri dev [--app <dir>]        serve an App with a dev secret and a sign-in per role (see below)
  mistri studio [--app <dir>] [--target <url>] [--open]
                                  local loopback Dev Studio cockpit with traces and SQL index advisories (see below)
  mistri test [run|init] [--app <dir>] [--evals [path]]
                                  run the App's test suite, run agent eval gates, or scaffold a starter suite (see below)
  mistri flows start <resource>
                                  start a resource's flows on records already there (see below)
  mistri jobs run <name>          run one of an App's jobs at times now, once (see below)
  mistri audit reads              who read an audited resource's rows, as JSON lines (see below)
  mistri secrets rotate           re-seal integration secrets and delegated OIDC tokens under MISTRI_SECRETS_KEY (see below)
  mistri decide eval <name>       measure a decision on settled records, and pin its model (see below)
  mistri tenant init|grant|brand  a tenant App's first boot: its realms, tenants, first operators and branding (see below)
  mistri tenant clone|import|clock
                                  a tenant App's sandboxes: clone, import plan, dev clock (see below)
  mistri tenant export|verify-archive|erase
                                  verifiable tenant portability archives, offline verification, and guarded erasure (see below)
  mistri deploy [init <cloudflare|cloudrun|ecs|fly|k8s>|doctor|plan|status|verify|rollback|logs]
                                  an App on Cloudflare Containers, Google Cloud Run, AWS ECS Fargate, Fly.io or Kubernetes (see below)
  mistri completion <bash|zsh|fish>
                                  emit shell completion script for bash, zsh, or fish
  mistri add auth|approvals|notifications|workflow|api --dry-run   preview an App change
  mistri mail preview <app-id>    check due customer email without sending
  mistri simulate <module.ts>     rehearse a workflow with fixtures
  mistri plan [<request>]         match a request to built-in features
  mistri docs [topic]             the App reference, offline: access, relationships,
                                  dates, dashboards, reload and restart, …
  mistri agent init|status|setup  install the agent skill or inspect setup progress (see below)
  mistri acp [--app <dir>] [--config <file>] [--sessions-dir <dir>] [--session-store-url <postgres-url>]
                                  run Mistri as an Agent Client Protocol (ACP v1) agent over stdio
  mistri mcp config|inspect       emit safe MCP client config or inspect a Streamable HTTP MCP server
  mistri upgrade [--app <dir>] [--check]
                                  rewrite an App's source to the names this mistri reads (see below)
  mistri verify-upgrade [--app <dir>] [--previous <manifest>] [--json]
                                  run pre-upgrade readiness checks across upgrade, authority.lock, build manifest, and migrations (see below)
  mistri compare-openapi <previous.json> <current.json>
                                  compare two exported App API documents; no server
  mistri api client <spec.json> --out <client.ts> [--hooks <hooks.ts>]
                                  a typed fetch client (and optional TanStack Query hooks) from an exported App API document; no server
  mistri api init --app <dir> [--config <file>] [--commands <file>] [--policy <file>] [--role <role>...] [--no-writes] [--public-spec] [--explorer]
                                  print an explicit expose(...) api declaration derived from an App and its schema; no server
  mistri api-token --help         local token-store maintenance; no server
  mistri mail-dns [<config.json>]
                                  the SPF, DKIM and DMARC records a tenant App's mail
                                  is sent under; makes the DKIM key if it is missing
  mistri doctor [--config <file>]
                                  pre-flight runtime, security, pool sizing, and Valkey/PostgreSQL checks (see below)
  mistri policy explain [--app <dir|file>]
                                  explain why a role can or cannot read/write a resource, column, or command (see below)
  mistri policy verify [--app <dir|file>] [--db <path|url>]
                                  run the App's own policy over a database and hold what it gives to policy.lock (see below)
  mistri diff <previous-app> <current-app>
                                  compare two App manifests for breaking vs additive changes (see below)

Paths: one typed on the command line (--app, --config, --out, <suite.json>, …)
is relative to the current directory; one written in a file (mistri.json,
suite.json) is relative to that file's folder. Every command reads a file's
paths that way, a SQLite url among them; a value from the environment
("\${DATABASE_URL}") is read as given, from the current directory.

Options:
  -d, --db <target>   SQLite file path or postgres:// URL (or set DATABASE_URL,
                      used when no config names connections)
  -p, --port <n>      Port to listen on (default 4111)
      --host <addr>   Interface to bind (default 127.0.0.1, loopback only)
      --allowed-host <name>
                      Also answer for this Host header; repeatable.
                      Needed behind a proxy or in a container reached by name.
                      Or set MISTRI_ALLOWED_HOSTS=a.example,b.example
      --trust-proxy <address|CIDR>
                      A proxy whose X-Forwarded-For the public forms' rate
                      limit may believe: 172.17.0.1 or a range like fd00::/8.
                      Repeatable or comma-separated; loopback is always
                      trusted. Client address only: it never lets a proxy set
                      --auth-proxy-header (that is --auth-proxy-from). Or set
                      MISTRI_TRUST_PROXY=172.17.0.1
      --trust-proxy-hops <n>
                      Behind a managed front end with no address to name
                      (Cloud Run, a cloud load balancer): how many proxies
                      append to X-Forwarded-For. The client is the address
                      n places from the right; anything the visitor wrote
                      left of it is ignored. Rate limiting only. Or set
                      MISTRI_TRUST_PROXY_HOPS=1
      --trust-proxy-cloudflare
                      Read CF-Connecting-IP as the client. Only when the
                      server is reachable through Cloudflare alone (a tunnel
                      or its address ranges): anyone else can write the
                      header. Not with --trust-proxy-hops. Or set
                      MISTRI_TRUST_PROXY_CLOUDFLARE=1
      --insecure-http-sign-in
                      Serve sign-in at an http address beyond this machine,
                      which is otherwise refused: passwords would cross the
                      network in the clear. Prefer MISTRI_PUBLIC_URL set to
                      the https address of a TLS proxy. Or set
                      MISTRI_INSECURE_HTTP_SIGN_IN=1
      --auth-proxy-header <name>
                      Behind a proxy that signs people in: the header it sets
                      with the user (X-Forwarded-User). Requests from beyond
                      loopback must carry it; it is believed only from
                      loopback and --auth-proxy-from peers. Every write is
                      journaled with it. Or set MISTRI_AUTH_PROXY_HEADER.
      --auth-proxy-from <address|CIDR>
                      A peer, beside loopback, whose --auth-proxy-header value
                      is believed: the proxy's own address (10.0.0.7). Same
                      syntax as --trust-proxy, but a separate list; a range
                      lets every peer in it name the signed-in user. Or set
                      MISTRI_AUTH_PROXY_FROM=10.0.0.7
      --schema <name> Postgres only; repeatable. Defaults to all user schemas.
      --read-pool <n> PostgreSQL connections that may read at once, per
                      database (default 4; an App's at least 10 and its writers, at most 64). A connection's
                      "pool": { "read": n } in mistri.json wins.
                      Or set MISTRI_READ_POOL.
      --write-pool <n>
                      Connections an App may write through at once, per
                      PostgreSQL database (default twice the cores, 4 to 16; at most 64).
                      A connection's "pool": { "write": n } wins.
                      Or set MISTRI_WRITE_POOL.
      --lock-timeout <s>
                      Seconds a write waits for a row or table another
                      transaction holds before it is refused (default 5,
                      0.1 to 30). Or set MISTRI_LOCK_TIMEOUT.
      --pooler <mode> session (the default): PostgreSQL is reached directly,
                      or through a pooler that keeps a client on one server
                      connection. transaction: through PgBouncer in
                      transaction mode or RDS Proxy; the read-only guard and
                      the statement cap are then set per transaction.
                      Or set MISTRI_POOLER.
      --drain-delay <s>
                      Seconds /readyz answers 503 before the listener closes
                      on SIGTERM, so a balancer that probes takes this instance
                      out first (default 0, up to 120). Or set
                      MISTRI_DRAIN_DELAY.
      --shutdown-grace <s>
                      Seconds a response still unfinished after the drain may
                      keep the process before it is cut (default 10, 1 to 300).
                      Hold the drain and this inside the platform's stop
                      timeout. Or set MISTRI_SHUTDOWN_GRACE.
      --workers <n|auto>
                      Processes serving the one port (default auto: one per
                      core the container is given, its CPU quota and 256 MiB
                      of its memory limit each, at most 64); a session's
                      requests stay on one. More requests at once, not a
                      faster page. PostgreSQL only: a SQLite start
                      is one process unless asked. 1 turns it off; mistri dev
                      is always one. Or set MISTRI_WORKERS.
      --replicas <n>  Expected instance count behind a load balancer (default
                      1, 1 to 1000). When > 1, startup refuses SQLite stores,
                      missing MISTRI_FORM_KEY on public command pages, and
                      missing Valkey "cache" service. Single-instance SQLite
                      starts unchanged even under NODE_ENV=production. Or set
                      MISTRI_REPLICAS (ignored by mistri dev unless --replicas
                      is passed).
      --config <path> Read connections from this file, and the cache,
                      search, webhook, email (smtps://, smtp:// or log:)
                      and OAuth services beside them; the paths in it are
                      relative to its folder
      --no-config     Ignore any config file
      --no-live       Turn live sync off, even for an App that asks for it
                      (live: true): its open pages then refresh on focus and
                      after their own saves. Nothing is written to the change
                      store and /api/live answers 204.
      --db-latency <ms>
                      Development only: every database round trip waits this
                      long before it is sent (a pipelined batch pays once), to
                      feel a remote database on this machine; 20 is a typical
                      cloud distance. Or set MISTRI_DEV_DB_LATENCY. Refused
                      under NODE_ENV=production and when serving a build.
      --as-of <date>  Development and tests only: App logic's clock starts at
                      this moment and moves on in real time (2026-01-05 is
                      midnight in the App's zone; 2026-01-05T09:30Z an
                      instant), so seed data dated for one day reads as it
                      did. Sign-in, sessions and receipts keep the real
                      clock. Or set MISTRI_AS_OF. Refused under
                      NODE_ENV=production and when serving a build.
      --app <dir>     Serve an app: a directory whose app.ts (or app.mjs /
                      app.json) declares its resources, views, navigation
                      and pages. Repeatable; with more than one, every app
                      names its connection. A save reloads it; a change to
                      its grants, sources or sign-in needs a restart.
                      mistri docs getting-started is where to begin.
                      One App is served at the root (/leases/12); several
                      each under its id (/lintel/leases/12).
                      --app names the App on every command that takes one
                      (check, build, shot, grade, dev, test init, flows, jobs,
                      audit, decide, tenant, deploy init, migrate files). Left
                      out, the App is the current directory when it holds an
                      app.ts (or app.mjs / app.json). seed, migrate, messages
                      extract and theme show read it left out as no App. A
                      directory typed where a database or route goes is
                      refused, never read as the App.
      --mount <app>=<path>
                      Where an App is served, over that default: / makes it
                      the main App at the root, /billing puts it there.
                      Repeatable, one per App. Or "mount" in the config.
      --base-path <path>
                      The path a reverse proxy serves this server under, like
                      /tools: every address, asset, API call, cookie and
                      link carries it. Or "basePath" in the config, or set
                      MISTRI_BASE_PATH.
      --api-base-path <path>
                      Serve the App API under a separate path prefix (like ""
                      for root /api/apps/…) while the browser UI stays under
                      --base-path. Or "apiBasePath" in the config, or set
                      MISTRI_API_BASE_PATH.
      --app-entry <file>
                      With one --app: the manifest to read, when it is not
                      the directory's own app.ts. The directory stays the
                      App's root: its components, pages/, features/ and
                      authority.lock.
      --commands <file>
                      The server-only default defineCommands registry of one
                      --app, when it is not the commands.ts beside the App's
                      manifest, which is read without the flag. The App names
                      its commands and is served their input from it. Requires
                      authenticated access and an explicitly migrated writable
                      SQLite or PostgreSQL command source; restart to reload.
      --jobs <file>   Load a server-only default defineJobs module with one
                      --app and its commands: jobs that run a command, as a
                      declared principal, when a committed event says so or
                      at the times they say (every).
                      Its stores are provisioned once from
                      @mistriwork/mistri/maintenance; restart to reload.
      --policy <file>
                      Load a server-only row or tenant policy for one authenticated,
                      named-source --app whose auth.rows is "policy" or "tenant".
                      Tenant Apps require one existing provisioned SQLite or
                      PostgreSQL source.
                      Row policies support reads and
                      explicit commands and scoped creation/updates with Undo.
                      Delete/restore requires an explicit deleted-record policy.
                      App and policy changes require a restart.
      --from-openapi <spec.json|url>
                      Draft an HTTP connection's description from an
                      OpenAPI 3.0 or 3.1 spec (JSON): the resources, their
                      columns, and what each list can filter, search, sort
                      and page by. Prints the description and exits; what it
                      guessed or skipped goes to stderr, to confirm.
      --openapi <spec.json|url>
                      Serve the API a spec describes, with no config: the
                      description is drafted in memory and the base URL is
                      the spec's server. Plain http only to this machine.
      --api-url <url> With --openapi: the API's base URL, when the spec's
                      servers do not give a usable one.
      --api-token-env <name>
                      With --openapi: send $name as a bearer token.
      --scaffold-app <dir>
                      Draft an App project for the active connection, in
                      TypeScript built from the @mistriwork/mistri/app helpers: list
                      views, display rules, an Overview dashboard, record
                      pages, mistri-schema.d.ts, tsconfig.json, an
                      .oxfmtrc.json and (outside a mistri checkout)
                      package.json with format scripts. A SQLite file is
                      named by a mistri.json beside the App, by a path
                      from there. It passes mistri check as written; a
                      start to curate. With --config naming several
                      connections, one App with a source per connection;
                      a PostgreSQL one holding several schemas is
                      a source per schema on that one connection.
      --name <name>   With --scaffold-app: the App's name, instead of one
                      read off the database file's.
      --write-authority
                      With mistri check: write each app's authority.lock —
                      what it grants, one fact per line, and each command's
                      contract — to commit beside it. The server refuses to
                      start an app whose authority differs from its lock, and
                      a reload that changes it.
      --bump <command>
                      With mistri check: move the command's contract to its
                      next version in authority.lock, when it changed and the
                      App API, a job or kept receipts depend on it.
      --reindex [resource]
                      With --app and a search provider plugged in (search
                      providers are packs): read every searched resource (or
                      the one named) from the database into its search index,
                      then exit. Run it after declaring search, and after
                      writes made outside the App.
      --demo          Build a throwaway sample database and open it. Nothing of
                      yours is touched; it lives in the temp directory.
      --open          Open a browser once the server is up
      --dev           Serve the dev observer at /_mistri/observe: every
                      request's trace with its SQL and parameters, commands
                      with their input and refusal cause, logs, page errors.
                      Loopback only, kept in memory, credentials masked.
                      mistri observe prints its address. With an App,
                      the theme bench too, at /_theme.
      --export <fmt>  Print brief or types, then exit: brief is the schema as one
                      line per table, for an agent's context; types emits a
                      .d.ts of this connection's own table and column names
                      for the app DSL — save it next to the app and
                      "satisfies App" squiggles a typo the editor can catch
                      before the server has to.
                      openapi exports one App's API document (JSON); openapi-yaml
                      exports the same contract as YAML; neither enables API routes.
                      asyncapi exports its AsyncAPI 3 document: feed events,
                      webhooks and, with --jobs, inbound endpoints.
                      The schema as md, mermaid or json is the database
                      browser's: npx tablewalk <db> --export md.
      --app-mcp       Speak one authenticated App's API as MCP tools on stdio
                      instead of serving HTTP: its reads, and with
                      --commands the targeted commands it exposes. The token
                      is read from MISTRI_API_TOKEN, never the command line.
                      Reads integers from the App's api block. SQLite or
                      PostgreSQL; a tenant or row-policy App under its --policy.
  -h, --help          Print the short help and stop; --help all prints this
  -v, --version       Print the version and stop

Checking an App while authoring it — the one command of the loop:

  mistri check [--app <dir>] [--app-entry <file>]
                  [<db> | --db <target> | --config <path>]
                  [--commands <file>] [--jobs <file>] [--policy <file>] [--bump <command>]
                  [--routes [--mount <app>=<path>] [--base-path <path>]]
                  [--design] [--fix] [--defaults] [--fail-on-design-warning] [--warnings] [--max-warnings <n>]
                  [--baseline <file>] [--update-baseline] [--security] [--indexes]
                  [--no-index-check] [--no-query-check]
                  [--pending [--pending-on <url>] [--migrations <dir>] [--history-table <name>]]
                  [--schema-file [<schema.sql>] [--dev-url <url>]]
                  [--deploy [--target <cloudflare|cloudrun|ecs>] [--replicas <n>] [--workers <n|auto>] [--connection-limit <n>] [--cpus <n>] [--strict-migrations]] [--watch] [--json | --brief | --sarif]

  Three or four steps, each with its own verdict line. Schema types: regenerates
  the App's mistri-schema.d.ts from the database when it has drifted (a
  file mistri did not generate is left alone; an App validation refuses is
  still typed from what it declares, a refused segment, computed column or
  tags included, so its typecheck does not bury the one problem), its
  mistri-commands.d.ts
  from its commands module, which types the command names the App uses, and its
  mistri-components.d.ts, a props type for each custom component from its
  declaration (SalesSummaryProps). Typecheck: the App's
  tsconfig.json, or the flags the agent guide gives, errors said as
  file:line, the mismatch and a hint. Validation: the App loaded against its
  database, with its problems and its warnings; an App with an authority.lock
  beside its manifest fails when what it grants differs from the lock. Components, for an App that declares custom
  components: each compiled, its sources failed on markup or code from text
  and the server's environment, warned on what a look cannot dress. Every
  step runs; the errors print first, and warnings are advisory (unless
  --fail-on-design-warning is set, or --max-warnings <n> fails with exit 4
  when warnings exceed <n>) and print as one line a kind unless --warnings
  lists them in full. On PostgreSQL an indexes step names each foreign key, default
  sort, fixed filter, ownership column and search the App reads by that no index
  leads (index-missing), with the CREATE INDEX that adds it; --no-index-check skips it.
  A signed-out byKey read keyed by a number is a bykey-guessable warning: a visitor can walk ids.
  A queries step has the database EXPLAIN each read the App's pages would make
  (lists, related and grouped lists, timelines, breakdowns, figures, rollups, and its own list tabs, dashboard figures and segments): one a
  statement, never run, in a READ ONLY transaction on PostgreSQL. A read it refuses
  is a query-invalid error naming the page:section, list, dashboard or segment; --no-query-check skips it.
  --routes also prints every address the App answers to (/{app}/leads/{id},
  /{app}/leads/new, ...) and what each one opens. --design reads its pages,
  forms and shell for compositions that come out basic (a list cut beside an
  aside, a page that opens on a block of fields), each a warning with its fix:
  mistri docs design; with --fix it first deletes from the App's source
  every rule a restated warning names. --fix also writes into an App theme's
  source each color or chart order its contrast and color-blind failures
  say passes, and checks again; the themes step comes first, a line per
  theme and mode, and fonts says the faces against their 150 KB budget. --defaults prints what each column is
  drawn by when the App says nothing, the layout each page is drawn in and what its default aside draws.
  --pending first applies the pending migrations (mistri migrate) to a
  scratch copy of the database — SQLite: a copy of the file; PostgreSQL:
  CREATE DATABASE … TEMPLATE, which needs CREATEDB and no other session on
  the database — and every step reads the copy. --pending-on <url> (which
  implies --pending) runs them on the scratch database that URL names instead,
  on any engine: a branch or restore of the real one, or an empty one the whole
  history can build; for a hosted role without CREATEDB. It is never dropped
  and never the App's own database; a \${NAME} in the URL is expanded.
  The backstop step is not judged on a copy: once the migrations are applied,
  check without --pending (or mistri migrate backstop status) judges it.
  --schema-file [<schema.sql>] checks an App with no database to reach: the file
  (the App's schema.sql by default) is run on a scratch database, as a migration
  is — SQLite, or PostgreSQL on the server --dev-url names, which needs CREATEDB —
  every step reads it, and it is dropped after. Its tables are empty. --deploy adds a step that
  judges whether the App survives a container being replaced: it refuses a
  source or auth.store on a SQLite file, the default auth.store, a missing
  BETTER_AUTH_SECRET and a \${NAME} the environment lacks (run it with the
  deployment's environment), and with --replicas <n> (or --workers <n|auto>,
  each replica's processes) above one process it warns that rate limits are
  per process without a cache service and refuses a public
  page's door without MISTRI_FORM_KEY. It also prints, per database, the
  connections one process may hold (read and write pools, the background
  writer, LISTEN, each read replica, the sign-in store's pool, and the
  hosts the App serves with: jobs, effects, integrations, decisions, the
  API event feed, the assistant; given --jobs, its module is read for them)
  times the processes (--replicas times --workers), and with --connection-limit <n> (the connections the
  database allows this role) refuses a total above it. Pool defaults follow
  the cores: --cpus <n> says the deployment's (this machine's otherwise,
  and the line says which it assumed). It also reads the migrations not yet
  applied and warns about each statement that breaks the code still running
  (a dropped or renamed column or table, a type change, SET NOT NULL, a NOT
  NULL column without a default, a dropped view or function), with how to
  stage it as expand, deploy, contract; a comment "-- mistri: contract"
  on the line before a deliberate contract step makes it a note, and
  --strict-migrations makes the rest fail. --json prints one JSON
  document instead of the lines (schema/check.schema.json): every finding
  of every step with its code, file, line, column, definition path and fix,
  for an agent. --sarif prints a SARIF 2.1.0 document for CI or an editor.
  Both preserve the exit code. --brief prints one line per
  problem, "code file:line message — fix: …", and one "preview-feature
  (info)" line naming the Preview features the App uses; repeated warnings
  are a line a code and resource with a count (--warnings lists each).
  Exit codes: 1 could not check, 2 schema types, 3 typecheck, 4 validation
  (or --max-warnings exceeded), 5 components, 6 a pending migration failed on the copy, 7 --deploy refused,
  8 a store the App uses is not in its database (store-pending, with the
  migrate up --app that makes it; validation still runs). What each step
  checks and the common fixes: mistri docs check-codes.

Looking at an App — its pages as PNG files, for the agent that built it:

  mistri shot [--app <dir>] [<route>…] [<db> | --db <target> | --config <path>]
                 [--commands <file>] [--jobs <file>] [--policy <file>]
                 [--theme <id|all>] [--palette <id>]
                 [--compare <look>] [--recipes <part>] [--dark | --light] [--phone | --desk | --both]
                 [--click <name>] [--type <field> <text>] [--press <key>] [--wait-for <text>] [--matrix]
                 [--width <px>] [--full] [--scale <1-3>] [--as <role|email> [--tenant <id>] [--store <dir>]]
                 [--out <dir>] [--text] [--live] [--browser <path>]

  Serves the App on a free port with a temporary config directory (none of
  yours is read or written), opens each route in Chromium once it has settled
  and prints the path of each PNG. A route is /{app}/leads/12 or leads/12;
  with none, every view and page the App declares, a page on its first record.
  A record under any list over its table opens at the table's canonical address
  (the resource's view, else the first plain list in menu order); a note says which.
  A public form's page, /{app}/form/{view}, is opened signed out, as a visitor sees it.
      --theme <id|all>  with shot or grade: a built-in look (workshop, lumen,
                      mono, ledger, atelier, graphite, gallery,
                      parlor, signal, porcelain, storefront) or one of the App's own themes instead of the
                      one it wears; with shot, all shoots every built-in
                      look, then the App's. The menu stands where that
                      theme suggests (shell.placement) unless the App's
                      ui.shell says, which a note says
      --palette <id>  with shot or grade: one of that theme's palettes
      --compare <look>  the App's theme (or --theme) beside that look, one
                      picture of the two, <page>-<mode>.png,
                      the look on the left
      --recipes <part>  one page (the home, or the route) in each value of
                      that recipe part, one contact sheet at
                      <part>-<page>-<mode>.png; a note
                      names values that draw the page nearly alike
      --dark, --light
                      the scheme a reader picked: the page wears it as if
                      chosen in its menu, whatever the machine is set to
                      (without either, the machine's, light)
      --click <name>  before the picture, press the button, link, tab, menu
                      item or option with that accessible name, else the
                      visible text; css:<selector> names an element by
                      selector
      --type <field> <text>
                      type into the box with that label or placeholder
                      (css:<selector> likewise)
      --press <key>   press a key (Enter, Escape, ArrowDown)
      --wait-for <text>  wait until that text is visible. These four run in
                      the order given, repeatable, on every route; the page is
                      settled (requests done, nothing busy) before the first
                      and after each, and a name that matches nothing in 15
                      seconds is refused with the step and the address
                      (local SQLite databases are copied to a throwaway copy by
                      default; pass --live to run against the live database
                      file, and shoot only a PostgreSQL database you may change)
      --matrix        every built-in look and the App's own, light and dark, at a
                      desk and on a phone, for the routes: <page>-<look>-
                      <light|dark>-<desk|phone>.png and an index.html laying
                      them out. Takes no --theme, --palette, --dark, --light
                      or size flag
      --phone, --desk, --both
                      390 wide, 1280 wide (the default), or both
      --width <px>    the window's width instead (320 to 2560), with --desk
                      or --phone: a narrow desk, a tablet
      --full          the whole page, not the window
      --scale <1-3>   device pixels per CSS pixel (default 1; 2 for a sharp
                      picture): the page lays out the same, the PNG is larger
      --as <role>     sign in as an account of that role the App's local
                      store holds (one with a person row first, then the
                      earliest made), in a copy of it (its password reset
                      there only), else as a fresh one, which owns no rows;
                      never a service role, which no person signs in as;
                      without it, signed out
      --as <email>    sign in as that account, already made (by mistri dev
                      or a local start), with the password in
                      MISTRI_AS_PASSWORD; its store is read, never written
      --as <role>:<email>
                      a new account of that role with that address, verified, in
                      the run's own store: the household a row policy finds by
                      email (not admin; not a tenant App)
      --tenant <id>   with --as on a tenant App: the tenant the role is held
                      in (a platform role needs none). The account is granted
                      a temporary membership in the App's tenant store,
                      journaled as maintenance:mistri-shot and revoked when
                      the shot ends; each page opens in that context
      --store <dir>   with --as: read the accounts from this folder instead of
                      <app>/.mistri/ and a plain start's. It is shaped as an
                      App's .mistri/ (its config/ holds the auth store): a
                      copy of one, or another checkout's. The only store read;
                      never written
      --out <dir>     with shot: where every file goes, from the current
                      directory (default mistri-shots/<app> in the system's
                      temporary directory, where --compare, --recipes and
                      --matrix each write to compare/, recipes/ or matrix/)
      --text          with shot: print what each page shows (title, headings,
                      table columns and row count, actions, empty states, page
                      errors) as compact text instead of writing PNG files
      --live          with shot: run directly against the live local SQLite
                      database file instead of a throwaway copy
      --browser <path>  a Chromium or Chrome to shoot with (default: the CHROME
                      variable, else Playwright's own, the machine's Chrome,
                      any Chromium another Playwright version installed, then
                      an installed Chrome, Edge or Chromium; CHROME_PATH names
                      one of those)
  Needs Playwright's Chromium: install the playwright package where you run it,
  then install its headless Chromium (shot prints the exact command when it is
  missing); the machine's Chrome serves when Playwright's browser is missing.
  The App is given 90 seconds to start (shot and grade alike); set
  MISTRI_SHOT_START_SECONDS to give a slow start longer.
  Exit codes: 1 could not shoot, 2 a page threw or a
  section could not be drawn.

Rows to look at — a draft judged on believable data, with no seed script:

  mistri seed [--app <dir>] [<db> | --db <target> | --config <path>]
                 [--connection <name>] [--rows <n>] [--seed <n>] [--append]

  Fills the App's database (or every table, without --app) through its
  adapter, parents before children: CHECK vocabularies, keys, NOT NULL and
  unique columns hold. A status the App moves with a machine (or, without
  an App, one read off the vocabulary) is spread over its states — most work
  open, about a third done, a little called off — each record with the
  stamps of the states it passed through. Dates fall across the last 90
  days, and some open work is due today or overdue; a schedule's dates (an
  appointment's, a booking's) fall behind, today and ahead. Names, emails
  (example.com) and phone numbers (555-01xx) come from a small word list.
  Writes only to a connection whose config says "writable": true.
      --rows <n>      rows per main table (default 40); staff and lookups
                      get fewer, lines more
      --seed <n>      the same rows again, on the same day (default: one
                      chosen and printed)
      --append        add to tables that already hold rows; without it, a
                      table with rows is refused before anything is written
  Exit codes: 1 could not run, 2 refused (read-only, or rows already there).

Grading an App — the rubric measured in a browser, not looked at:

  mistri grade [--app <dir>] [<db> | --db <target> | --config <path>]
                  [--commands <file>] [--jobs <file>] [--policy <file>] [<route>…]
                  [--as <role|email|all> [--tenant <id>] [--store <dir>]] [--theme <id|all> [--palette <id|all>]]
                  [--json] [--browser <path>]

  Serves the App as shot does and opens every view, a record of each page and
  each of its documents at 1280, 768, 390 and 320 wide, and at 390 in the dark
  scheme. Each is measured:
  sideways scroll, figures and words cut off, controls drawn over each other,
  targets under 44px on a phone, text and field edges below the contrast
  rule, layout shift after the first paint, page errors and failed requests,
  empty sections, two number formats in one surface, chart axes that are not
  round, a record's name past two lines on a phone. One line per finding,
  errors first, "code file:line page@widths message — fix: …"; then what it
  covered and what it skipped, and why; then the verdict, which an error
  fails whatever the score, and the score out of 100.
  The App is --app <dir>, else the current directory. An App with sign-in is
  graded as the role that reads the most, unless --as names one (or an
  account, as shot's --as <email> does). --store <dir> reads those accounts
  from another folder shaped as .mistri/, as shot's --store does.
  One window is open at a time, and the browser is started again every ten routes, so a
  grade over many routes stays within a bounded memory. Words no reader can see (font-size 0,
  a clear color, visually hidden) are not read for contrast.
      --json          with grade: one JSON document of the findings and score
      --theme <id>    with grade: grade in a built-in look or one of the App's
                      own themes instead of the one it wears; a finding
                      the theme causes is placed at the theme, and any
                      error fails it; all grades every look as one table,
                      a row each and a column each window
  --palette all and --as all add a row for each palette (at 390, light and
  dark, its colors only) and for signed out and each role. A finding of the
  theme contract says its promise, C1 to C13: mistri docs theme-contract.
  Exit codes: 1 could not grade, 2 an error-level finding. The codes and their
  fixes: mistri docs design.

A theme as it is worn — every color, recipe, type and shape after extends:

  mistri theme show <look|theme-id|.> [--app <dir>] [--diff <look|theme-id>] [--json]

  A built-in look (workshop, lumen, mono, ledger, atelier, graphite,
  gallery, parlor, signal, porcelain, storefront), or a theme of the App in --app (else
  the current directory); . is the one the App wears. Every color in light
  and dark and each palette's changes, every recipe, the type and the shape,
  each value it inherits marked with where from: the look it extends, its
  Default palette, the plain structure's default, or derived from its other
  colors.
      --diff <look>   only what differs from that look or theme
      --json          with theme show: one JSON document

Changing the schema — versioned SQL files in Flyway's format, forward only:

  mistri migrate new <name> [--repeatable | --number <n>]
  mistri migrate status | up | validate | baseline | repair
  mistri migrate diff <name> [--from-db <url|path>] | check [--against <config>] [--dir <path>] [--against-dir <path>] | squash
                  [--app <dir>] [<db> | --db <target> | --config <path>]
                  [--connection <name>] [--schema <name>] [--migrations <dir>]
                  [--history-table <name>] [--dry-run] [--no-check] [--tool flyway]
                  [--schema-file <path>] [--dev-url <url>] [--json]
                  [--commands <file>] [--jobs <file>] [--policy <file>]

  V3__add_payoff_quote.sql runs once, in version order, in its own
  transaction (a failure is recorded as failed); R__views.sql runs again whenever it changes.
  up applies what is pending. With --app, status prints the App's bootstrap
  plan and changes nothing, and up carries it out: 1 migrations, 2 stores
  (the ones the App uses, as migrate stores up makes them, with the
  --commands, --jobs and --policy it takes), 3 sign-in store (a postgres://
  auth.store is made; a SQLite one is the first start's), 4 seed (reported,
  never run: mistri seed --app .), 5 check, which names the view, page or
  command a dropped or renamed column breaks. Each phase is done, applied,
  pending, waiting, failed, skipped or passed, and the plan ends with what
  changed. up --dry-run prints the plan; up --no-check applies migrations and
  stores without running check; --json prints it as one document.
  An App with row policies is checked with --policy <file>, as check takes
  it; without it, up says the check was skipped.
  status lists what is applied and pending, the changes
  made outside migrations (drift), and whether the App's types are older than
  the database. validate fails on a changed, missing or failed file, a pending
  one, or drift. baseline records a database that already has tables as
  version 0, touching nothing, and writes its schema beside the migrations
  (baseline.schema.json, never run). repair removes failed entries, accepts
  changed files and marks missing ones deleted. up, baseline and repair write
  to the database, so without --app a connection a config names must say
  "writable": true; a database named with --db, and --dry-run, are not asked.

  diff, check and squash read the schema you want from schema.sql beside the
  migrations (db/migrations -> db/schema.sql). diff writes the next V file
  holding what the migrations still lack to build it, for review: a rename
  comes out as a drop and an add. The first is schema.sql itself, written
  with no download. check fails (exit 2) when the migrations,
  applied to a scratch database, do not build schema.sql. squash folds the V
  files into one V1__baseline.sql, before a database worth keeping exists.
  mistri's own __mistri_* tables are left out. The comparison is Atlas's
  community build, pinned and checked by sha256, fetched on first use into
  .mistri/bin with its update check off (about 40 MB from release.ariga.io;
  the first diff needs none, later ones and check and squash do; where
  there is no network, download Atlas v1.3.0 elsewhere and set
  MISTRI_ATLAS=<path to it>); serving never fetches it. PostgreSQL and SQLite.
      --migrations <dir>
                      where the files are (default: migrations/ in the App, or
                      the connection's "migrations": { "dir": … } in
                      mistri.json, relative to that file)
      --history-table <name>
                      the history table: Flyway's layout, named
                      __mistri_schema_history unless this or the
                      connection's "migrations": { "table" } says otherwise
                      (flyway_schema_history, to take over from Flyway)
      --connection <name>
                      with several connections and no --app: which one
      --dry-run       with up, baseline or repair: print what would run
                      (the SQL, for up) and change nothing
      --no-check      with up --app: apply pending migrations and stores without
                      running mistri check afterwards (useful for fast CLI launchers)
      --tool flyway   run the command with an installed Flyway instead (on the
                      PATH, or MISTRI_FLYWAY), over the same files and history
      --repeatable    with new: an R__ file
      --number <n>    with new: the V file's version as written (0042),
                      refused when a file already has it
      --schema-file <path>
                      with diff, check or squash: the schema you want (default
                      schema.sql beside the migrations directory)
      --dev-url <url> with diff, check or squash on PostgreSQL: the server
                      where two scratch databases are made and dropped
                      (default: the connection's; needs CREATEDB)
  A run holds a lock — PostgreSQL: the advisory lock Flyway takes for the same
  table; SQLite: its write lock — so two deploys never migrate
  at once. Scoped to the App's schemas (or the connection's, or --schema).
  Exit codes: 1 could not run, 2 files and history disagree (with --app,
  validate: a phase pending), 3 a migration failed, 4 applied but the App no
  longer checks, 5 a store or the sign-in store failed or is still absent.

  mistri migrate stores status | up
                  [--suite <suite.json>] [--app <dir> [--jobs <file>] [--policy <file>]]
                  [<db> | --db <target> | --config <path>] [--connection <name>]
  The layouts mistri keeps in a database of its own (auth, tokens, history,
  inbox, command journal and sequences, tenant stores, flags, experiments, analytics,
  the assistant's conversations)
  move forward only here: serving never migrates, and refuses a store behind
  its layout with this command in the message. status prints one line per
  store; up applies each pending step in its own transaction (PostgreSQL: under
  an advisory lock) and is safe to run twice. --suite adds the suite's identity,
  grant, preference, flag and experiment stores and each App's connections.
  With --app, up also creates every store the App uses: the inbox its notify
  rules write, the record history it shows, the assistant's
  conversations, the command journal and event
  store its commands need, their effects' store; --jobs <file> adds the jobs
  module's stores and delivery destinations. The one step before it serves.
  A tenant App's stores are bound to its policy: with --policy <file>, up
  also makes the tenant store and the journals the policy declares.
  --app may name a build (mistri build): its own bundled commands and jobs
  are read, and a --jobs or --commands must name the build's own.
  Exit codes: 1 could not run, 2 a store refused, 3 a step failed.

  mistri migrate files status | verify | up | sweep [--app <dir>]
                  [<db> | --db <target> | --config <path>] [--connection <name>]
                  [--policy <file>] [--dry-run]
  An App's files move to where each resource's storage says: up copies each
  database-kept file to the bucket and then empties its content, or back; a
  file is read from wherever its row says throughout, so up can stop and run
  again anywhere. sweep deletes the bucket's objects no row names (a deleted
  record's, an upload whose row was refused) that are older than an hour. status
  counts both sides. verify reads bucket objects and checks saved SHA-256
  hashes. --dry-run says what up or sweep would do. A tenant App
  names its --policy. Credentials come from MISTRI_S3_ACCESS_KEY_ID and
  MISTRI_S3_SECRET_ACCESS_KEY, else from an ECS task role or (with
  MISTRI_S3_INSTANCE_ROLE=1) an EC2 instance role; a server whose App names a
  bucket does not start without them. Served with --jobs, an App is swept daily by the
  server itself (a tenant App tenant by tenant); otherwise run sweep daily
  from cron.
  Exit codes: 1 could not run, 3 some files did not move.

  mistri migrate backstop status | new --app <dir> --policy <file> [--runtime <role>]
                  [--connection <name>] [--config <path>]
  A tenant App's row-security backstop on PostgreSQL 15 or later
  (docs/postgresql.md), read from the App instead of written by hand: the
  runtime role, what it may touch, and the one policy, mistri_tenant, on each
  tenant table's ownership column. status says what the database lacks of it
  or holds beside it: a policy missing, changed or extra, row security off or
  forced, a grant gone or one the plan does not make (exit 2); new writes the
  next V file, tenant_backstop, idempotent SQL that migrate up applies as the
  owner. The role is made NOLOGIN: its login and password are the operator's
  step, never in the file. --runtime names the role; a connection that
  declares the backstop gives it by its url's user. mistri check judges the
  same, as its backstop step, for a connection that declares it.
  Exit codes: 1 could not run, 2 the database differs from the plan.

Starting flows on records already there — a backfill, run once beside the server:
  mistri flows start <resource> [--app <dir>] --jobs <file>
                  [--where <query>] [--flow <id>] [--tenant <id> --policy <file>]
                  [--dry-run] [<db> | --db <target> | --config <path>]
  Start a resource's created flows on the records already there, as though
  each had just been created: one keyed dispatch per record, in the App's job
  store, which the server started with --jobs runs. Each flow's condition
  still decides. --where narrows the records (the query language over their
  own columns), --flow to one flow; a tenant App runs one --tenant at a time,
  whose owner column its --policy names. Running it again starts nothing new.
  Exit codes: 1 could not run.

Reading the read audit — who read an audited resource's rows, and by which route:
  mistri audit reads [--app <dir>] [--resource <name>] [--record <id>] [--actor <who>]
                  [--tenant <id>] [--since <instant | 30m | 24h | 7d>] [--until <instant | age>]
                  [--before <row id> | --after <row id>] [--limit <n> | --all]
                  [--human] [--resolve-actors] [<db> | --db <target> | --config <path>]
  Prints the reads recorded for the App's resources with audit: { reads: true },
  newest first (or oldest first with --after), one JSON object a line (or a
  human-readable report with --human, and account names resolved from the auth
  store with --resolve-actors): when, the actor, the roles it read under and, on a
  tenant App, its membership, a
  row-scoped token's scope (name:key), the tenant, the resource, the route (page,
  api, mcp, assistant, export, picker, custom-page, related, link, or command
  with the command's id) and the one record read or the query with the count and
  ids it returned; never a field's value. Each flag narrows: --record by the
  record's key, read alone or among the ids a list read returned (a row keeps at
  most 500 of them), --actor an account id, service:<principal>,
  support:<operator>, api-token:<id>, link:<id> or assistant:<account>, --since
  and --until an ISO instant or an age, --before a row id to page older rows,
  --after a row id to catch up newer rows in ascending order (0 reads from the
  beginning), --limit at most n rows (default 1000) or --all for every matching
  row. Read from the database, no server started; the store is made by mistri
  migrate stores up, never here.
  Exit codes: 1 could not run.

Copying data between SQLite and PostgreSQL — FK-topological batched transfer:
  mistri data copy --from <sqlite> --to <pg|sqlite> [--batch-size <n>] [--truncate] [--json]
  Copies every table in parent-before-child FK order, orders self-referencing
  rows parents-first, syncs PostgreSQL sequences, and runs ANALYZE.
  Exit codes: 0 copied, 1 failed.

Checking database round-trip budgets (Server-Timing flights=N):
  mistri perf [--app <dir>] [--config <path>] [--as <role>] [--budget <n>] [--header <Name: Value>] [--json] [<url> ...]
  Fetches each URL (or boots an ephemeral server for --app and probes its routes)
  and verifies Server-Timing flights=N stays within --budget (default 3).
  Exit codes: 0 within budget, 1 over budget or failed, 2 invalid arguments.

Rotating sealing keys — re-sealing stored secrets under a new primary MISTRI_SECRETS_KEY:
  mistri secrets rotate [--app <dir>] [--dry-run] [--store <path|url>]
                        [--provider <name>...] [--operator <name>] [--json]
                        [<db> | --db <target> | --config <path>]
  Re-seals stored integration secrets and delegated OIDC user tokens opened by a
  retired key in MISTRI_SECRETS_KEY_PREVIOUS under the current primary
  MISTRI_SECRETS_KEY, leaving rows already sealed under the primary key
  untouched. Safe to run idempotently before removing MISTRI_SECRETS_KEY_PREVIOUS.
  --dry-run scans and decrypts without writing; --store names the auth store
  holding delegated OIDC tokens (defaults to the App's configured auth.store);
  --provider names an OIDC provider id (repeatable; defaults to forwardTokens
  providers in mistri.json); --operator records who ran the rotation on
  integration secrets; --json prints structured counts.
  Exit codes: 0 rotated cleanly, 1 unreadable rows or runtime error, 2 bad usage.

Running a job now — one of an App's jobs at times, once, by hand:
  mistri jobs run <name> [--app <dir>] --jobs <file> [--wait <seconds>]
                  [--policy <file> [--tenant <id>]] [<db> | --db <target> | --config <path>]
  Enqueues one run of the job in the App's job store, marked manual beside
  the slots the schedule enqueues, for the server started with --jobs to run
  as the job's principal, journaled as a slot's run is; waits --wait seconds
  (default 60; 0 returns at once) and says how it ended. A job at times runs
  one at a time: a manual run waits while the schedule's run of the job holds
  its lease. A name that is not one of the App's jobs at times is refused with
  the names that are. A job store with no run of a job yet starts at its next
  slot: a first start never runs a missed one. On a tenant App, --policy names
  its policy, as its server's start does: a job per tenant runs for the tenant
  --tenant names, or once for each tenant active now, one run at a time; a
  job on the platform runs once and takes no --tenant.
  Exit codes: 1 could not run, 2 still waiting when --wait ran out, 3 the run
  did not succeed.

Measuring a decision before it applies — and pinning the model that earned it:
  mistri decide eval <decision> [--app <dir>] --jobs <file> [--provider jev|anthropic]
                  [--limit <n>] [--truth "<query>"] [--max-cost <dollars>] [--max-error <share>]
                  [--dry-run] [--yes] [--pin] [--json <file>] [--policy <file>] [<db> | --db <target> | --config <path>]
  Asks a provider about records whose answer people settled (--truth narrows
  them; default every record with the field set, at most --limit, 500) and
  reports accuracy, Brier, calibration error, a reliability table and what the
  declared thresholds would have applied, suggested and left. The records are
  read as the decision reads them, put back as they were before the answer was
  settled where the App keeps their history. It prints the count and a price
  that errs high first, and asks nothing without --yes or above --max-cost
  (default $5); --dry-run prints what one record would send. It writes nothing to
  the database and never applies; --pin writes the model version into
  decisions.lock, which is what lets a decision apply, only when the share it
  would apply was wrong at most --max-error of the time (default 0.02).
  Exit codes: 1 could not run, 2 not spent (no --yes, or over --max-cost),
  3 --pin asked and not earned. A row-policy App names its policy with
  --policy, and the records are read as its service reads them when served.

A tenant App's first boot — after mistri migrate stores up --policy:
  mistri tenant init [<tenant>...] [--app <dir>] --policy <file>
  mistri tenant grant <email> --roles <role,...> [--tenant <id>] [--name <name>] [--days <n>] [--store <path|url>]
                  [--app <dir>] --policy <file> [--operator <name>] [<db> | --db <target> | --config <path>]
  mistri tenant grant --account <email>... [--tenant <id>...] --roles <role,...> [--days <n>] [--store <path|url>] [--app <dir>] --policy <file>
  mistri tenant grant --from <file.csv> [--days <n>] [--store <path|url>] [--app <dir>] --policy <file>
  mistri tenant brand <tenant> [--name <name>] [--preset <theme>] [--file <branding.json>]
                  [--app <dir>] --policy <file> [--operator <name>] [<db> | --db <target> | --config <path>]
  init opens the platform realm (when the App declares one) and puts each named
  tenant, active; one already there is left as it is, so it runs again after a
  stop part-way. grant grants <email> a membership of the platform realm, or
  with --tenant of that tenant, with that realm's --roles, for --days (default
  180, at most 366). An address with no account gets one in the App's auth
  store, its password read from MISTRI_ACCOUNT_PASSWORD, never the command
  line: --store when given, else the store the App names, else mistri dev's
  once dev has started the App there (unless an explicit HOME override or
  NODE_ENV=production skips <app>/.mistri/ and writes to the plain-start store
  under HOME), else a plain start's; grant says which.
  Several at once: repeat --account and --tenant (each account in each tenant), or
  --from names a CSV with the header account,tenant,role (an empty tenant is the
  platform realm; several roles are written a|b). Every row is checked first, so a
  wrong one is listed with the others and none is applied; then each tenant is
  granted in one transaction, and an account that already holds a membership there
  is left as it is, so the run can be repeated. A running server reads grants from
  the store as it serves: it is not restarted.
  brand saves a tenant's
  branding, checked as a tenant admin's save is against the App's branding:
  --file names the whole value (JSON), else the saved one is kept, and
  --name and --preset are laid over either; the stored logo is kept. A
  server sharing the cache connection reads it on its next page, one with
  its own cache within five minutes. Exit codes: 1 could not run.

A tenant App's sandboxes — a copy of a tenant to try changes in:
  mistri tenant clone <source> <sandbox> [--app <dir>] --policy <file> [--samples]
  mistri tenant import <sandbox> [--app <dir>] --policy <file>
  mistri tenant clock <sandbox> [--app <dir>] --policy <file> --ahead <duration> [--rate <n>]
                  [--operator <name>] [--commands <file>] [--jobs <file>] [<db> | --db <target> | --config <path>]
  clone makes a new sandbox tenant from a copy of the source's rows of every
  resource the App marks clone: 'config' (and 'sample' with --samples), its
  ids rewritten so the copy names only its own rows. import prints what
  importing the sandbox into its source would change and what conflicts; the
  source's owner approves it in Manage tenants. clock sets a sandbox's dev
  clock, which its machine timers fall due on; a live tenant has none.
  Exit codes: 1 could not run.

A tenant's addresses — custom domains and suite tenantDomain / customDomains:
  mistri tenant init [<tenant>...] [--app <dir>] --policy <file> --suite <suite.json> [--subdomain <label>]
  mistri tenant domain add <tenant> <domain> ([--app <dir>] --policy <file> | --store <path>)
  mistri tenant domain list [<tenant>] ([--app <dir>] --policy <file> | --store <path>)
  mistri tenant domain verify <domain> ([--app <dir>] --policy <file> | --store <path>)
  mistri tenant domain remove <domain> ([--app <dir>] --policy <file> | --store <path>)
  mistri tenant host list [<tenant>] [--app <dir>] --policy <file>
  mistri tenant host add <tenant> (--subdomain <label> --suite <suite.json> | --host <hostname>) [--primary]
                  [--app <dir>] --policy <file> [--operator <name>]
  mistri tenant host add <tenant> --custom <hostname> --suite <suite.json> [--app <dir>] --policy <file>
  mistri tenant host verify <tenant> <host> --suite <suite.json> [--app <dir>] --policy <file>
  mistri tenant host remove <host> [--suite <suite.json>] [--app <dir>] --policy <file>
  mistri tenant host primary <tenant> <host> [--app <dir>] --policy <file>
  domain manages custom tenant domain mappings (e.g. portal.acme.com -> acme)
  with DNS TXT ownership verification (_mistri-verify.<domain> holding
  mistri-verify=<token>) and host-based tenant routing once verified.
  With --suite, init gives each new tenant a subdomain under the suite's
  tenantDomain in the step that makes it (--subdomain chooses the label, for
  one tenant; else its id). host add gives a tenant a subdomain or a whole
  hostname the operator vouches for, remove takes one away, primary picks
  the host its links are written with. A label that is reserved (www, api,
  app, admin, mail, auth, static, assets, status, docs, the suite's own) or
  taken is refused. host add --custom adds a domain the tenant owns, pending
  until its CNAME and its TXT _mistri-verify.<host> record (list prints
  both) are found; host verify checks them over DNS-over-HTTPS, as the
  tenant's Settings > Domains does, and a verified domain goes live once its
  certificate is (the suite's customDomains.certificates). remove with
  --suite releases a custom domain's certificate. Each change writes a
  receipt; a running suite reads it within 30 seconds. Exit codes: 1 could
  not run.

Verifiable tenant data portability archives — GDPR/SOC2 export, offline verification, and guarded erasure:
  mistri tenant export <tenant> [--app <dir>] --policy <file> [--out <file>] [--format json|dir] [--sign-key-env <VAR>] [--json]
                  [<db> | --db <target> | --config <path>]
  mistri tenant verify-archive <file> [--against <restored.json>] [--expect-app <id>] [--expect-tenant <id>] [--sign-key-env <VAR>] [--previous-sign-key-env <VAR>] [--json]
  mistri tenant erase <tenant> [--app <dir>] --policy <file> --confirm <tenant> [--dry-run] [--force] [--sign-key-env <VAR>] [--json]
                  [<db> | --db <target> | --config <path>]
  export collects every tenant-owned table for <tenant> in deterministic primary-key
  order, encoding each table as canonical NDJSON with per-table SHA-256 digests, a
  root manifest SHA-256, and an optional HMAC-SHA256 signature read from --sign-key-env
  (--format dir streams large tenants directly to a directory with identical digests).
  Platform-owned and global tables are never exported. The receipts of new records sent
  offline go with the archive, so a record sent again after a restore is saved once;
  tenant import refuses a target with no insert-receipts store to keep them in (mistri
  migrate stores up). The views its members saved go too, where the target keeps
  a saved-views store. verify-archive validates an
  exported archive JSON file offline against every table digest, byte length, row
  count, root hash, and optional HMAC signature (supporting dual-secret rotation via
  --previous-sign-key-env). Use --against to verify both archives and compare
  their App, tenant, tables, row counts and digests, ignoring export time. erase
  deletes a suspended or archived tenant's rows in reverse FK order (requiring
  --confirm <tenant>, or --force for active tenants), with the receipts of its new records
  sent offline, and emits a signed SHA-256 receipt.
  Exit codes: 0 verified, exported or erased, 1 failed, tampered or different.

Building an App for production — optional; an App also runs from its source:

  mistri build [--app <dir>] [--app-entry <file>] [--out <dir>]
                  [--config <path>] [--commands <file>] [--jobs <file>]
                  [--policy <file>] [--dockerfile <file>] [--profile] [--no-cache]

  Typechecks the App (its tsconfig.json, with the App's or mistri's
  TypeScript), validates it as a start does, bundles its definition and
  server entries (with rolldown when it is installed; otherwise each module
  is type-stripped on its own), and writes app.json, mistri-build.json
  and server/<kind>.mjs, and an App's custom components as components/.
      --out <dir>     Where the build goes, from the current directory as
                      every path on the command line is (default
                      build/<dir name> in the current directory, the project
                      the build must stay inside to resolve mistri; or
                      <dir name>-build beside an App built from its own
                      directory). Replaced whole on success; refused unless
                      it is new, empty or an earlier build.
      --dockerfile <file>  Build nothing: write the Dockerfile that builds this
                      App with these options in a build stage and serves it
                      (tini, uid 1000, PORT, a /healthz health check). Run
                      docker build from the project root; --config is copied
                      in, not built with.
  A --config may list this App (and no other): its apps[].env is what the
  definition is built with. With --config reaching the App's database, it
  also writes the generated types and runs mistri check's validation on the build. Serve
  it with --app <out>: it is served with the entries it was built with,
  and a --commands, --jobs or --policy given must name the build's own
  server/<kind>.mjs. A build is pinned to the mistri version that made
  it and never watched.
  Exit codes: 1 could not build, 2 typecheck, 3 validation, 4 bundle.

Deploying an App — Cloudflare Containers, Google Cloud Run, AWS ECS Fargate, Fly.io, or Kubernetes:

  mistri deploy init <cloudflare|cloudrun|ecs|fly|k8s> [--app <dir>] [--config <path>] [--commands <file>] [--jobs <file>]
                  [--policy <file>] [--app-entry <file>] [--out <dir>] [--dir <dir>] [--force]
  mistri deploy init --target <cloudflare|cloud-run|ecs|fly|k8s> [--out <dir>] [--force]
  mistri deploy doctor [--target <cloudflare|cloud-run|ecs|fly|k8s>] [--env <name>] [--config <path>] [--dir <dir>] [--json]
  mistri deploy plan --target <cloudflare|cloud-run|ecs|fly|k8s> [--env <name>] [--dir <dir>] [--json]
  mistri deploy [--target <cloudflare|cloudrun|ecs|fly|k8s>] [--env <name>] [--dry-run] [--yes] [--allow-contract] [--allow-dirty]
                  [--migrate-url <url>] [--migrations <dir>] [--connection-limit <n>] [--verbose]
                  [--backup-check <cmd>] [--smoke <cmd>] [--roll-timeout <minutes>] [--dir <dir>]
  mistri deploy verify [--local] [--url <origin>] [--target <cloudflare|cloudrun|ecs|fly|k8s>] [--env <name>] [--timeout <ms>] [--json] [--roll] [--roll-timeout <minutes>] [--smoke <cmd>] [--dir <dir>]
  mistri deploy status | rollback [<deploy-id>] [--dry-run] | logs [--target <cloudflare|cloudrun|ecs|fly|k8s>] [--env <name>] [--dir <dir>]

  init writes deploy/<target>/ (Cloudflare: wrangler.jsonc, src/index.ts against
  @mistriwork/cloudflare, package.json; Cloud Run: cloudrun.json and service.yaml
  with minInstances 1 and an 8s shutdown grace; ECS Fargate: ecs.json and
  task-definition.template.json with ARM64 and 30s stopTimeout; Fly.io: fly.toml
  with force_https, /readyz checks, and VM sizing; Kubernetes: k8s.json,
  multi-document manifests.yaml with non-root securityContext and /readyz probes,
  and placeholder-only secret.template.yaml) plus mistri-deploy.json, naming every
  secret mistri.json reads; with --target it generates a pinned GitHub Actions
  workflow (.github/workflows/deploy-mistri.yml) with OIDC/secret placeholders
  and /readyz smoke verification. doctor runs non-destructive preflight checks
  across Cloudflare, Cloud Run, ECS, Fly.io, and Kubernetes (config and --env
  overlay validity, Dockerfile hardening hints, required secret presence with
  values redacted, database dialect/URL validation, target contracts, CLI
  availability, non-root securityContext, secret placeholder checks, and /readyz
  + /healthz probes), exiting 0 on pass/warn or 1 on any failure. --env <name>
  (e.g. staging, production) deep-merges an inline "environments.<name>" block or
  companion mistri.deploy.<name>.json overlay onto the base deploy config while
  rejecting unknown keys and prototype pollution. plan computes a deterministic
  offline deployment diff (image/digest, compute, env/secret keys with values
  redacted, traffic) without requiring live cloud credentials. What
  mistri.json's app block names (the App, its config, entry, commands, jobs and
  policy) is read from there at each deploy and not copied; --app is needed only
  without it. It creates nothing remotely and refuses to replace existing files
  without --force.
  deploy prints a plan and changes nothing until confirmed (--yes in CI;
  --dry-run stops after the plan). It refuses when check --deploy --target fails,
  a secret is missing on the host (compared by name only via wrangler secret list,
  gcloud secrets list, aws secretsmanager list-secrets, flyctl secrets list, or
  kubectl get secret; never read), a pending migration is a contract step marked
  "-- mistri: contract" (unless --allow-contract), or the working tree is dirty
  (unless --allow-dirty). It then builds, runs --backup-check (a non-zero exit
  refuses), applies the migrations and the App's stores from this machine: the
  versioned migrations over --migrate-url or MISTRI_MIGRATE_URL (a direct
  database address, never the container's), the App's stores over the store URLs
  its config names, read from this machine's environment and not from
  --migrate-url. It then pushes the release with a new MISTRI_DEPLOY_ID
  (wrangler deploy, docker buildx + gcloud run deploy, ECR + ECS
  register-task-definition + update-service, flyctl deploy, or docker buildx +
  kubectl apply) and waits until /readyz reports that deploy id and this build's
  id, for up to --roll-timeout minutes (default 20), failing with what it last
  saw (and failing fast on ECS circuit breaker rolloutState FAILED). --smoke runs
  your command afterwards. Each deploy is a row in __mistri_deploys in the
  migration database. A history problem refuses the plan; --migrations <dir>
  overrides the config's directory. A failure after push says the new version is
  serving; verify re-checks the newest deploy against /readyz and the smoke and
  corrects its record, or with --local / --url <origin> (with optional --timeout
  <ms> and --json) runs an automated HTTP production-readiness contract check
  (/readyz, security headers on /, auth session posture, cross-origin write
  refusal, and /api/live). status prints the live /readyz fingerprint, the
  recorded deploys, and recent platform deployments. After a failure, rollback
  restores the last good release. After success, it steps back one good release.
  Supply a full deploy ID or unique prefix to choose a specific build. A later
  contract batch blocks rollback even if it failed. The logs command tails platform logs.
  Run from the project root. wrangler reads its login from $XDG_CONFIG_HOME/.wrangler when set. Exit
  codes: 1 could not, declined or failed, 7 refused.

Writing a client from an exported App API document:

  mistri api client <spec.json> --out <client.ts> [--hooks <hooks.ts>]

  Reads the file --export openapi wrote and writes one TypeScript file with no
  imports: a type for every row, command input and result, a function per
  operation under createClient({ baseUrl, token, fetch? }), and an ApiError
  carrying the status and the parsed problem details of a refusal. With --hooks
  <hooks.ts>, also writes typed TanStack Query hooks against the generated
  client. The same document gives the same bytes. It uses only fetch, URL and
  URLSearchParams, so it runs in a browser, Node 20+, Deno and Workers. Loads
  no App and starts no server. Exit 1: no --out, or a file that is not an App
  API document.

Scaffolding an App API declaration from an existing App:

  mistri api init --app <dir> [--config <file>] [--commands <file>] [--policy <file>]
                  [--role <role>...] [--no-writes] [--public-spec] [--explorer]

  Inspects the App, its database schema, role grants and commands module and
  prints a ready-to-paste TypeScript api block using explicit expose(...)
  declarations. Pass --policy <file> for tenant Apps (required). Skipped
  resources, views or commands are noted on stderr. Starts no server.

Comparing exported App API documents:

  mistri compare-openapi <previous.json> <current.json>

  Reads two bounded local JSON files, prints a conservative change report,
  and exits without loading a config, database or command handlers.
  Requires no-follow/nonblocking file-open support; Windows is not supported.
  Exit 0: version requirement met; 1: a required version increase is missing
  or the version decreased; 2: invalid input or unsupported document.
  Findings remain visible after a version increase. This is not a general
  OpenAPI compatibility proof, and it does not enable API routes.

Checking deployment and environment readiness:

  mistri doctor [--app <dir>] [--config <file>] [--workers <n>] [--pg-max-connections <n>] [--live] [--json]

  Audits Node runtime, security secrets, PostgreSQL connection pool sizing against
  --pg-max-connections (default 100), and optional live Valkey connectivity and
  eviction-policy checks (--live). Exit 0: healthy (or warnings only); 1: one or
  more failures; 2: invalid arguments.

Explaining access policy offline:

  mistri policy explain [--app <dir|file>] [--config <file>] [--db <url>]
                  [--role <role>] [--table <table>] [--column <col>]
                  [--command <name>] [--json]

  Explains why a role can or cannot read/write a resource or column, or run a
  command, without starting a server. Exit 0: allowed or summary; 1: denied for
  the named target; 2: invalid arguments or load error.

Running the App's policy before a deploy:

  mistri policy verify [--app <dir|file>] [--db <sqlite-path|url>] [--config <file>]
                       [--policy <file>] [--commands <file>] [--jobs <file>]
                       [--as <role>:<email or id>]... [--write-lock]
                       [--fail-on-warn] [--json]

  Loads the App's policy module (--policy, or policy.ts beside the App) as a
  start loads it and reads the database under it: as a new account in every
  role, as accounts found in the rows it compares with the reader, as each
  service it names and as a visitor; for a tenant App, as members of two
  tenants. It checks that each reads only rows the policy gives, that no member
  reads another tenant's, and that ungranted tables and hidden columns are
  refused, and says which rows each was given. It writes no row and tries no
  write, command or public form. A row-policy App with commands needs its
  stores first (mistri migrate stores up), as a start does.

  policy.lock, beside the App, holds the rows each role was given; --write-lock
  writes it. Commit it: a policy that gives anything else fails until somebody
  accepts the difference. --as adds a reader the policy finds in the data by
  its email or id. Exit 0: verified; 1: a check failed, the policy is missing,
  there is no database, or a warning with --fail-on-warn; 2: invalid arguments.

Comparing two App manifests:

  mistri diff <previous-app> <current-app> [--fail-on-breaking] [--json]

  Compares two normalized App manifests or directories and classifies breaking
  vs additive changes. Exit 0: ok (or breaking changes without
  --fail-on-breaking); 1: breaking changes with --fail-on-breaking; 2: invalid
  input.

Reading the reference offline:

  mistri docs                     an index: a line a page and what it answers
  mistri docs <topic>             print one (access-model, secrets, relationships, …)
  mistri docs <topic> --brief     its headings and the first sentence under each, one screen
  mistri docs --search <words>    every line of the shipped pages that says them

Adding sign-in, approvals, notifications, workflows and API exposure:

  mistri add auth --dry-run [--app <dir>] [--json]

  mistri add auth --apply <review> [--app <dir>] [--json]
  mistri add approvals --resource <table> --role <name> [--requester <emailColumn>] [--to <column>] --dry-run [--app <dir>] [--json]
  mistri add notifications --resource <table> --to <column> --dry-run [--app <dir>] [--json]
  mistri add workflow --name <id> [--resource <table>] --dry-run [--app <dir>] [--json]
  mistri add api --resource <table> [--role <name>] --dry-run [--app <dir>] [--json]

  For an inline writable resource, preview an approval from pending to approved.
  Choose an existing role with read access and no general writes. --to names an
  email column for an inbox notice. Use notifications alone for an existing
  transition. Use workflow to generate a starter workflow module and simulation
  scenario, or api to add minimal signed-in App API v1 exposure for a resource.
  Replace --dry-run with --apply <review> after checking the edits.
  See mistri docs actions for store setup and limits.

  Read app.ts, app.mjs or app.json in the current directory or --app. No App code
  runs. Inspect the proposed sign-in grants and tests/auth.test.ts before using
  --apply with the review digest. A stale review or file conflict stops the edit.
  Existing auth stays in place. Use a SQLite fixture for the generated test.
  Exit codes: 0 proposed, applied or already declared, 1 manual review, 2 usage error.

Previewing customer email:

  mistri mail preview <app-id> --store <path|url> [--tenant <id>] [--limit <1-256>] [--json]

  Inspect 32 due notices by default, or up to 256 with --limit. Counts are for this sample.
  Set MISTRI_MAIL_STORE instead of --store to keep a URL off the command line.
  Omit --tenant for the non-tenant scope only. Outputs positions, attempts,
  repeat recipients and eligibility, without addresses, keys or bodies.
  Does not lease, acknowledge or send. See mistri docs email.

Simulating a workflow:

  mistri simulate <module.ts> --workflow <export> --scenario <file.json> [--json]

  Run a trusted module in a worker on a temporary SQLite store. Supply a start
  time, event payload, command and call fixtures, and steps in JSON. Advance the
  clock, restart the worker or approve or deny a checkpoint. A workflow module
  executes local code. See mistri docs workflows for the format and limits.

Planning with built-in features:

  mistri plan [<request>] [--app <dir>] [--json]

  Omit the request for the full catalog. Match whole words and phrases offline.
  --app loads a trusted App and its commands to identify existing declarations.
  --json includes the schema and Mistri versions, matching guides and unmatched
  phrases. Check each suggestion against the App. A match does not prove coverage.

Giving a coding agent the App skill:

  mistri agent init [--dir <project>] [--tool claude|codex|cursor|copilot|gemini|windsurf|zed|all] [--force]
  mistri agent status [--dir <project>] [--json]
  mistri agent setup [--dir <project>] [--json] [--record migrate|seed|check] [--upgrade]

  new --brief --exact pins the runtime and writes mistri.setup.json.
  agent setup reads the local files without loading the App. Use --record only
  after the named command succeeds. This records progress without running it.
  Use --upgrade to bump the pinned @mistriwork/mistri version in package.json
  and refresh mistri.setup.json digests atomically when tracked files are clean.

  agent init copies the skill mistri ships (a decision guide for building an App:
  which block fits, the design language, the choices that are hard to undo,
  and a rubric for screenshots) into the project, and points at it from a
  marked block in AGENTS.md. Claude Code reads .claude/skills/mistri;
  Codex, Cursor, Copilot and Zed read .agents/skills/mistri; Gemini CLI reads
  .gemini/skills/mistri; Windsurf reads .windsurf/skills/mistri.
      --dir <project> where to install or inspect (default: the current directory)
      --tool <name>   claude, codex, cursor, copilot, gemini, windsurf, zed or all; comma-separated
      --force         replace a copy the project has changed
      --json          with agent status or setup, print machine-readable JSON
  A re-run updates a copy it installed and says so; one the project changed
  is left alone, and the exit code is 1.

Bringing an App's source up to date:

  mistri upgrade [--app <dir>] [--check]

  Rewrites the App's source files (default: the current directory; not
  node_modules, dist or generated .d.ts): tablewalk/app and the package's
  other entry points become @mistriwork/mistri/*, and the keys and names
  the CHANGELOG renamed are renamed where they mean one thing (a dashboard's
  layout: [...] is areas: [...], a theme's palette: { light, dark } is
  colors). What it cannot place with certainty it leaves alone and prints
  as file:line, for you to change; a second run finds nothing to rewrite.
      --check         write nothing; exit 1 when a run would change a file or
                      refuse something, for CI

Running an App on this machine, and testing it:

  mistri dev [--app <dir>] [--init-env] [<db> | --db <target> | --config <path>] [options]

  Serves the App (default: the current directory) as --app <dir> --dev does,
  with a throwaway session secret and an account per declared role, each
  sign-in printed. They are kept in <dir>/.mistri/ (the auth store too),
  so a restart signs the same people in; delete it to start over. Local and
  for development only: it refuses to run with NODE_ENV=production. The
  database is the App's mistri.json unless one is named. Where auth.me
  names the table people are rows of, each role's account takes the email of
  one of its rows, so a view of "= me" shows that person's records. A
  tenant App, started with its --policy, gets an account per role that is a
  member of every tenant of its profile table, up to the first 100 by its
  key, or of the platform realm for a platform role. An account dev.json
  names that the auth store does not hold (the store deleted, or another
  tree's) is made again with its kept password, and the start says so.
  When a save needs the App started again, mistri dev keeps its port: a
  request sent meanwhile waits for the new start (up to 30 seconds, then
  503 with Retry-After), and an open stream ends with the old one. One
  session per App directory: a second mistri dev on it refuses, naming the
  first one's pid and port (a session that is gone is taken over).

  mistri test init [--app <dir>] [--config <path>] [--force]
  mistri test [run] [--app <dir>] [--config <path>] [--filter <pattern>] [-- <runner args>]

  Writes tests/start.ts, tests/journeys.test.ts and tests/permissions.test.ts
  into the App, on @mistriwork/mistri/testing alone: a journey per role (its views, a
  record, a command it is granted, each machine verb it holds), each job at
  times run now, and every role × resource and command, allowed or refused as
  authority.lock says, for Node's test runner (tests/*.test.ts). Running
  mistri test (or mistri test run) executes those tests with MISTRI_TEST_APP
  and MISTRI_TEST_CONFIG wired automatically. A row-policy
  App is served with the policy.ts and jobs.ts beside its app.ts. A tenant
  App gets tests/tenants.test.ts instead: for two of its tenants, each
  resource a tenant owns, each command a tenant role runs and each platform
  role's reads, served with its tenant policy and commands.ts. A file
  already there is refused unless --force.
      --config <path> with test: the mistri.json the suite copies its
                      database from (default: the App's own); the suite reads
                      MISTRI_TEST_CONFIG first, when it is set
      --filter <pat>  with test run: run only tests whose name matches pattern

Connections can also come from a mistri.json:

  { "connections": [ { "name": "app", "url": "postgres://localhost/app" } ] }

An App's definition reads no environment unless the file lists it:

  { "apps": [ { "dir": "apps/ops", "env": ["REGION"] } ] }

The project profile names an App and its modules once:

  { "app": { "dir": ".", "commands": "commands.ts", "jobs": "jobs.ts", "policy": "policy.ts" } }

Looked for in --config, then <--app dir>/mistri.json, ./mistri.json,
./.mistri.json, then $XDG_CONFIG_HOME/mistri/connections.json, with no
walking up: the one rule a start, dev, check, build, migrate, seed, shot,
grade, tenant, flows, jobs, audit, decide and deploy read. Without --app, the app
block's dir names the App. It takes dir, entry (--app-entry), commands,
jobs and policy, as paths from the file's folder and nothing else: an
unknown key, a \${NAME} or a missing file is refused. A flag beats it,
and it beats the commands.ts beside the App; a tenant App's policy named
there is its enrollment. Where it decided anything, the run prints its
context, each entry with where it came from (flag, mistri.json,
convention, build); check --json and migrate --json carry it as context.

Watching what a --dev server did:

  mistri observe [--url <base>]      print the running dev server's observer address
  mistri observe --errors [--json] [--url <base>]
                                     its recent page and server errors, one line each
                                     (kind, path, message, trace id); --json is the
                                     observer's own answer
  mistri observe --mcp [--url <base>]
                                     speak its telemetry to a coding agent on stdio:
                                     check (mistri check --json; no server needed),
                                     recent_errors, list_traces, get_trace, search_logs,
                                     slow_queries, n_plus_one, explain_access,
                                     page_vitals, tail

OpenTelemetry is on when the standard variables say so: set
OTEL_EXPORTER_OTLP_ENDPOINT (and OTEL_EXPORTER_OTLP_HEADERS, OTEL_SERVICE_NAME,
OTEL_RESOURCE_ATTRIBUTES, OTEL_TRACES_SAMPLER as your collector, Datadog or
Dynatrace asks) and traces, metrics and logs are sent over OTLP/HTTP. Nothing
private is in them: no bodies, row values, SQL parameters, emails or tokens.
GET /healthz and /readyz answer an orchestrator (under --base-path, as every
route is); /robots.txt and /sitemap.xml a crawler, with an App's public
addresses where it has auth.public.

Set MISTRI_DIAGNOSTICS=1 for best-effort HTTP JSONL diagnostics on stderr
and generated X-Request-ID response headers. Disabled by default. These records
omit URLs, bodies, identities, SQL and error messages; existing human CLI logs
are separate.

Browsing a database with no App is the database browser's: npx tablewalk <db>.

`.trim();

/** `mistri schema --help`: the one form of the command, with the connection flags it reads. */
/* `mistri dev --help`: the command's own paragraph of USAGE, cut out rather than written twice, so the two cannot
   come to disagree. */
export const DEV_USAGE = (() => {
  const from = USAGE.indexOf('  mistri dev [--app <dir>] [<db>');
  const to = USAGE.indexOf('  mistri test init', from);
  return `${USAGE.slice(from, to).replace(/^ {2}/gm, '').trimEnd()}\n\nEvery serving option applies (mistri --help lists them).\n`;
})();

export const SCHEMA_USAGE = `mistri schema --brief [<db> | --db <target> | --config <path>] [--schema <name>]

The schema as one line per table, for an agent's context: columns with short types,
primary keys (*), nullable columns (?), vocabularies ({a|b}) and foreign keys (→).
The same as --export brief. mistri's own store tables (__mistri_*, the sign-in
store's schema) are left out and counted on the first line.

  <db>               a SQLite file, a postgres:// URL
  --db <target>      the same, as a flag
  --config <path>    a mistri.json naming connections (its first)
  --schema <name>    Postgres only; repeatable. Defaults to all user schemas.
  --brief            required: without it a word after mistri is a SQLite file's name
`;

/**
 * What `--help` prints: the commands a person reaches for first and the options every start takes, on one screen.
 * USAGE is over seven hundred lines, and a first `--help` that scrolls past its own top answers nothing; it is one
 * `--help all` away, and `test/prose.test.ts` holds this list to the commands USAGE names.
 */
export const SHORT_USAGE = `
mistri — the App framework: a few lines of TypeScript, a complete App
over your own database.

  mistri --app <dir>              serve an App
  mistri dev [--app <dir>]        serve an App with a dev secret and a sign-in per role
  mistri check [--app <dir>]      types, typecheck and validation of an App
  mistri build [--app <dir>]      make an App ready for production
  mistri migrate <command>        change the schema with versioned SQL files
  mistri seed [--app <dir>]       believable rows in an App's writable database
  mistri shot [--app <dir>]       an App's pages as PNG files
  mistri grade [--app <dir>]      an App's pages measured against the rubric
  mistri test [run|init] [--app <dir>]
                                  run the App's test suite or scaffold a starter suite
  mistri add auth|approvals|notifications|workflow|api --dry-run   preview an App change
  mistri mail preview <app-id>    check due customer email without sending
  mistri simulate <module.ts>     rehearse a workflow with fixtures
  mistri plan [<request>]         match a request to built-in features
  mistri docs [topic]             the App reference, offline
  mistri explain <check-code|runtime-code>
                                  what a check code or runtime refusal code means, with a fix
  and: new, deploy, completion, suite, virtual, flags, experiments, analytics, theme, schema, messages,
       flows, jobs, audit, secrets, decide, tenant, agent, acp, mcp, upgrade, verify-upgrade, observe, studio, compare-openapi, api client, api-token, mail-dns,
       doctor, policy, diff, data, perf, shard

Common options:
  -d, --db <target>   SQLite file path or postgres:// URL (or set DATABASE_URL)
  -p, --port <n>      Port to listen on (default 4111)
      --host <addr>   Interface to bind (default 127.0.0.1, loopback only)
      --config <path> Read connections from this file
      --app <dir>     Serve an app: a directory whose app.ts declares it
  -v, --version       Print the version and stop

  mistri --help all               every command and option, in full: the connection pool
                                  sizes (--read-pool, --write-pool), lock timeouts, limits
  mistri <command> --help         one command's options

Browsing a database with no App is tablewalk's: npx tablewalk --help.
`.trim();

/** The App framework, as the shared start reads it (engine cli/startup.ts). */
export const MISTRI: Product = {
  bin: 'mistri',
  usage: USAGE,
  shortUsage: SHORT_USAGE,
  commandWords: commandWordsOf(USAGE, 'mistri'),
  flagWords: flagWordsOf(USAGE),
};
