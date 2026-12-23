# Performance notes

Measurements that a budget or a decision rests on. Each says how it was taken,
so it can be taken again.

## A database a network away

Every request that reads the database pays the round trip once per statement
it has to wait for, so what matters is the number of sequential waves, not
the number of statements. `scripts/delay-proxy.mjs` stands a local
PostgreSQL 16 a network away by holding each chunk 10 ms each way (a 20 ms
round trip, the next availability zone):

```sh
node scripts/delay-proxy.mjs --listen 55433 --to 127.0.0.1:5432 --ms 10
```

Point a connection at the proxy's port, serve the built App
(`node dist/server/index.js --config … --app …`) and ask for a record page
twice; the second is the warm one. The schema epoch store is provisioned
(`provisionStores(…, { only: ['schema-epoch'] })`), so a warm request reads no catalog.
The target is a warm record page under 300 ms.

Measured on a laptop with a load average near 17 (other work was running), so
the absolute figures are upper bounds; the wave counts are exact (PostgreSQL's
`log_min_duration_statement = 0`, one request).

Compass and Keystone are the CRM and Keystone regression fixtures
(`test/fixtures/apps/crm`, `test/fixtures/apps/keystone`) since 0.9.2; the
figures were taken when they were samples.

| Page | Statements | Sequential waves | Warm document, 20 ms RTT | Same, no proxy |
| --- | --- | --- | --- | --- |
| Compass, lead 127 | 12 | 2 | 73 ms quiet, median 180 ms loaded | 31 ms best, median 89 ms loaded |
| Keystone Lender, an application | 17 (was 31) | about 7 | 285 ms (was 385 to 420 ms) | not taken |

In a browser (navigation until the record's last section paints, median of 14
warm loads, loaded machine): Compass 380 ms through the proxy against 360 ms
direct, so the remote database adds about 40 ms (two waves) and the rest is
the client; Keystone Lender 1.0 to 1.6 s.

Compass meets the target on the server. Keystone Lender's application record
now does too, narrowly. The shell's navigation badges were some 16 `COUNT(*)`
statements that queued four at a time on the pool, because an App's
multi-source adapter and its row-scoped reader did not pass `countEach` on: the badges of one source are now one
statement (a `UNION ALL` of bounded counts under one set of scope CTEs, each
badge keeping its own row policy and filter), and a view count, which cannot
join that statement, runs beside it instead of ahead of it. Measured on the
same laptop (load average above 30, so these are upper bounds), 20 ms RTT,
median of five warm requests of one application: 31 statements (21 counts)
and 385 to 420 ms before; 17 statements (7 counts) and 281 to 297 ms after.

What remains is the record's own chain of about six dependent statements (the
row, its row-scope check, the sections) and the two badges that count through
a rollup (a view count each, `decision_alert` and `payment`), which wait one
wave behind the first paint's reads. The next cost to remove is the chain.

Without the epoch store a Keystone request also reads the catalog and the
store's meta row (two more waves, 31 statements); that is the reason to
provision it for a database that is not on the same host.

## What a save costs

A save is a fixed number of round trips, not one per statement: flight 1 is the
`BEGIN` with the record's lock and row behind it, then one flight per awaited
dependent read or write, then one that carries the `COMMIT` with history,
notices and the receipt. Preparing a command is `BEGIN` and `COMMIT`, and a
one-click command skips it. At 25 ms from the database, a warm Qualify lead in
Ignition executes in 6 round trips (0.38 s); before the writer pipelined it took
28 (1.58 s). `test/write-flights.test.ts` holds one write of each sample App to
its budget against a 10 ms relay, and fails a write that falls back to one
flight per statement.

## What the client costs a browser

Moved here from the site's Performance page, which now covers sizing and
measuring only. The client ships built in the package; nobody builds anything.

| First page | Script, brotli |
| --- | --- |
| Sign-in screen or public form | 163 KB |
| An App page | 314 KB |
| The Workbench | 318 KB |

- **Only what the page draws.** The SQL editor, dashboards and charts, boards
  and calendars, the New form and the account dialogs load the first time they
  are used, and the server preloads each page's part. `npm run build` fails
  when the first paint passes its budget (`scripts/bundle-budget.mjs`).
- **Nothing moves.** A page is shown once its room has answered, and a release
  is held to Web Vitals tighter than Google's "good": layout shift 0.01,
  largest paint 1.2 s, interactions 100 ms on a slowed CPU
  (`npm run test:built:vitals`).
- **A return visit downloads nothing.** Assets are content-named and served
  `immutable`; `index.html` answers 304. Each has a `.br` and `.gz` beside it,
  and source maps ship beside the minified code.

## What typechecking an App costs

In a project that installs the package, with TypeScript 7 (the native
compiler, the minimum), on an Apple M2:

| App | Tables | Cold `tsc` |
| --- | --- | --- |
| Compass | 12 | 0.2 s |
| Ignition regression fixture | 20 | 0.3 s |
| Generated, with tenancy | 150 | 0.8 s |

The budget is 5 s cold at 150 tables (`scripts/type-budget.mjs`, run by
`npm run build`), held mostly by counting the types the checker makes, which
do not depend on the machine. Record pages cost the most, since each section is
checked against every table.

## What the server asks of the database

What Compass asks is counted per request, on SQLite and PostgreSQL, so an
unintended statement fails a test.

- **Few statements.** The catalog is read once per connection: Compass's first
  view after start is 1 statement, a list page 2. (On SQLite each read also
  looks at the file's change counter, below; it is not counted.)
- **Bounded counts.** A filtered list counts to 10,000 and says `10,000+`;
  turning a page does not recount. A list's tab badges are one `/api/counts`
  request and, where each tab's conditions are on the table's own columns, one
  statement; so are the menu's counts. A dashboard's breakdowns are one
  `/api/breakdowns` request.
- **A record page is one request.** `/api/pages/compose` answers every read its
  open sections will ask, each under the reader's own grants. A press on a row
  starts it before the click is over; a closed tab reads nothing.
- **A tenant App's first page is one request.** `/api/tenant/enter` is the
  page's first request, asked before it knows who is signed in. It answers who-am-I
  (the same body as `/api/whoami`, from the same function; signed out, that body
  alone), the member's tenants and, for someone in one tenant or whose link or tab
  names one, the lease and the boot: the runtime, the App, its pages and schema and
  the first room's reads on one context. A list or a record settles in one round
  where it took six or seven (`e2e/tenant-boot-budget.spec.ts`). On PostgreSQL
  the entry is nine round trips whatever the App declares
  (`test/postgres-tenant-flights.test.ts`): discovery's three looks at the
  person's memberships, the platform's riding the second; one message for the
  tenants' names, which of them are sandboxes and the entered tenant's
  addresses; the lease's two admissions and its fence; and the boot's snapshot
  with its release fence. The bell's count is asked after it, by the bell.
  A free-form page's loads are read on the boot's snapshot (its `loader`,
  and the named loaders its browser saw it ask as it last opened), where the
  page asked each once the entry had answered: a second wait, and two round
  trips a load.
  A reload takes its tab's released context back with no discovery and
  no admission but the boot's own snapshot (`reenter`): three round trips.
  Where the entry
  is not answered so, the page asks who-am-I as before. A record's references
  are read on one snapshot, its row and then every count at once.
- **No catalog on a warm write.** A command's transaction checks one epoch
  (SQLite's schema version; on PostgreSQL the epoch store).
- **Many rows, one statement.** A handler's `insertMany(rows)` is one
  `INSERT … VALUES (…), (…) RETURNING` for rows that name the same columns,
  its `updateWhere(where, changes)` one read and one `UPDATE … SET c = CASE …`
  guarded per row, plus one before-image read when the command keeps an audit
  (a batch past the engine's parameter limit is split); each row still meets every check a single write
  meets, run beside the statement rather than as one. On PostgreSQL a tenant
  writer and a row scope write the batch the same way, each row's scope and
  parent checks run beside it, so 200 rows take the round trips 50 do
  (`test/postgres-tenant-flights.test.ts`); SQLite's row scope and a draft
  write a row at a time. Under a scope, a table with a trigger that reads other
  rows, or a reference to itself, is also written a row at a time, so each row
  sees the ones before it
  (`test/command-bulk-writes.test.ts`, `test/adapter-batch-writes.test.ts`,
  `test/postgres-tenant-batch-writes.test.ts`).
- **Pages by key.** Next, Previous and Last read the rows after or before the
  ones on screen; a typed page number is read by offset, refused past 10,000.
- **Long SQLite reads off the thread.** A count, filter or sort over 250,000
  rows or more (or a SQL view) runs in a child process, stopped at 30 seconds.
- **Jobs wake on commit.** An idle `--jobs` host polls from every second to
  every 30; on PostgreSQL a commit wakes it at once by `LISTEN`/`NOTIFY` (not
  behind a transaction-mode pooler).
- **Index advice.** `mistri check` and `mistri build` warn where a related
  list's reference, a tenant column or a large list's sort leads no index, and
  on PostgreSQL where a `contains` filter has no `pg_trgm` index.
- **Replies.** JSON of 1 KB or more is compressed; the schema, App, pages and
  runtime answer 304 when unchanged, keyed to the signed-in person (row-policy
  and tenant replies are never stored); a signed-in reader's images are
  `private, no-cache` with `Vary: Cookie`; exports stream in batches.
- **Inlined row scopes** on PostgreSQL 12+ (`NOT MATERIALIZED`).

## What a page document costs the server

A first page is composed by asking the server's own routes in memory, so its
CPU is theirs added up. What only the App and its served catalog decide is
made once and kept with them: the plain form and text of the schema, the App
and its pages (`http/keptJson.ts`), a view's, a count's and a breakdown's
statement and the parse of a line (`fixedViewCatalog`), the rooms a reader can
open and each page checked against the catalog (`http/appProjection.ts`).
Each is kept by the identity of the object it was made from, so a new App,
catalog or role is a new one, and nothing that read the clock or the reader is
kept (`readsOf`).

A SQLite file's rows are kept too, until anyone commits to it: before each
statement the read-only handle asks `PRAGMA data_version`, which moves with
every commit another connection makes, and forgets everything when it has
(`adapters/sqliteKeptReads.ts`). A statement that reads the clock, chance, a
view or a virtual table is never kept, and rows are kept from the second time
they are asked for. It holds 8 MB at most for a connection. Where every read
follows a commit it costs a few microseconds a read. A tenant App's rows on
SQLite are kept the same way, under the statement that holds their tenant and
scope. A read under a row scope in an App of one database goes by its own path
and is not kept.

PostgreSQL's rows are kept until anyone on the server commits a write
(`adapters/postgresKeptReads.ts`): `pg_current_snapshot()` says so, at the
price of a round trip. So a read looks only when rows are kept that could answer
it, one look answers for every read asked in the same turn, and a read never
uses a look sent before it was asked. A statement is kept only if every function
in it is known to depend on its arguments alone and it names no view, foreign
table, sequence or table under row security. Nothing is kept with replicas,
behind a transaction-mode pooler, on a standby, or on Citus or YugabyteDB, where
the snapshot does not say enough. After six looks in a row that answered nothing
the reads stop looking for a quarter of a second, doubling to 8 seconds, so a
database always being written is read as it was before. 8 MB at most for a
connection; `MISTRI_PG_KEPT_READS=off` turns it off.

Over kept rows, the finished answer of a read route is kept
(`http/keptAnswers.ts`), so a list, a count or a dashboard's batch asked again
is not parsed, compiled, shaped and written out again. It must never reach a
person it was not made for, so what it was made from is recorded, not assumed:

- **The reader.** It is kept under the grant and the served catalog, by
  identity: the objects the server already hands to everyone it serves alike.
  An App with a row policy, a read audit, records opened by their key, a search
  engine or a person's own token keeps none; a tenant App's reader is said
  below. An answer that asked who `me` is, is not kept.
- **The data.** Each read says which state of its database it saw
  (`adapters/readWitness.ts`), and every one is looked at again before the
  answer is given. An adapter that cannot say, such as an HTTP source or a
  sharded one, keeps nothing (`Adapter.saysItsReads`).
- **The clock.** An answer that read the day is kept for that day in the App's
  zone; one that read the instant is not kept.

Only a success is kept, from the second time it is asked, 16 MB at most for a
process. The page around the answers is made for each request as before: who is
asking is checked, and its nonce, head and own reads are its own. A record
page's plan, history and available commands are worked out every time too, since
what they read does not all say so.

Compass on SQLite, the built server on Node 24, four requests at a time, the
server's own CPU per request: the lower of two runs' medians, the two builds
alternated on one 4-core container. Nothing was written while it ran, so the
rows of a repeated page were there to find.

| Request | 1.26.0 | After |
| --- | --- | --- |
| `/sales-dashboard` | 24.0 ms | 5.9 ms |
| `/leads` | 10.5 ms | 4.8 ms |
| `/leads/127` | 13.5 ms | 7.0 ms |
| `/accounts/13` | 14.7 ms | 7.4 ms |
| `/api/pages/compose` | 5.3 ms | 2.1 ms |
| `/api/breakdown` | 1.6 ms | 0.4 ms |

The same on PostgreSQL 16, with what a repeated page asks of the database
(its own log, `log_min_duration_statement`; the looks are counted):

| Request | 1.26.0 | After | Statements | Database time |
| --- | --- | --- | --- | --- |
| `/sales-dashboard` | 26.5 ms | 5.4 ms | 24 to 1 | 7.0 to 0.1 ms |
| `/leads` | 10.5 ms | 5.2 ms | 3 to 1 | 0.5 to 0.1 ms |
| `/leads/127` | 14.3 ms | 6.5 ms | 9 to 1 | 2.3 to 0.2 ms |
| `/accounts/13` | 15.6 ms | 7.5 ms | 11 to 1 | 3.5 to 0.2 ms |

How long one visitor waited, at the median, with the database beside the server
and with 10 ms added to each round trip (`MISTRI_DEV_DB_LATENCY`), when nothing
is written and when a row is committed before every page:

| Request | 1.26.0 | After |
| --- | --- | --- |
| `/sales-dashboard`, beside, quiet | 29.9 ms | 8.6 ms |
| `/sales-dashboard`, beside, written | 29.7 ms | 20.5 ms |
| `/sales-dashboard`, 10 ms, quiet | 84.4 ms | 19.7 ms |
| `/sales-dashboard`, 10 ms, written | 84.0 ms | 80.7 ms |
| `/leads/127`, 10 ms, quiet | 25.7 ms | 22.1 ms |
| `/leads/127`, 10 ms, written | 26.0 ms | 20.6 ms |

A page whose answers are kept costs one look, whatever it shows; one asked
just after a commit is read again whole, and gains what it did before.

On SQLite without the kept rows, which is about what a page asked just after a commit
costs, the four pages were 32 to 36% under 1.26.0 in a run of their own. What is left of a page is spread thin: no function is over 6% of a
dashboard.

### A tenant App's answers

A tenant App keeps the finished answer of a member's list, count, breakdown,
batch of them or record page too (`server/tenant/tenantKeptAnswers.ts`). Every check is made on
every request as before: the session, the membership, the row policy and the
fence before anything leaves. Only the rows and the work on them are what is not
done again.

- **The reader** is the composed row scope, which holds the tenant, with the
  grant, the served catalog, the zone and the locale. No person is in it unless
  the policy's rows name one, so colleagues under one role share an answer and
  two people whose rows differ do not.
- **The data.** On PostgreSQL the look at `pg_current_snapshot()` is asked on the
  request's own snapshot, so what an answer is said to have seen is what it saw.
  Asked again, the look leaves in one message with the membership, which is then
  the release fence as well: one round trip, as the reads were.
- **What it costs where it is no use.** A look that finds a commit is one round
  trip more, before the reads. After six of those in a row nothing is looked for
  or kept for a quarter of a second, doubling to 8 seconds.
- **A record page** is kept whole, its plan and every read its sections ask, but
  for two parts asked every time: its history, whose store no look speaks for,
  and which of its commands the record offers. One with a part that was refused,
  or that asks who `me` is, is not kept.

Not kept: a page's first boot and its entry, the inbox, an export, anything in
the platform realm or on a support visit, and every read of an App with a search
engine, of a role whose reads are audited, or of a database with replicas.

CPU per request on one 4-core container, the client in the same process and so
counted in it, nothing written while it ran; each asked 150 times first.
PostgreSQL 16 beside the server is Ignition with 5,000 more leads; SQLite is one
table of 5,000 rows:

| Request | PostgreSQL, before | After | SQLite, before | After |
| --- | --- | --- | --- | --- |
| A list | 8.6 ms | 5.8 ms | 7.2 ms | 5.7 ms |
| Three counts | 7.0 ms | 5.2 ms | 6.3 ms | 4.2 ms |
| A dashboard's breakdowns (six; three on SQLite) | 10.8 ms | 6.2 ms | 10.6 ms | 3.7 ms |

The six breakdowns were waited for 14.1 ms and are now 5.7. What
is left is the checks, which is the point of them.

A lead's record page on Ignition as it is seeded, measured the same way, cost
13.0 ms and now costs 7.6; it was waited for 11.5 ms and is now 6.8. It sends 52
statements where it sent 62: which commands the record offers is asked every
time.

## The load harness's flags

`npm run test:load -- --help` lists them; the gates are:

| Flag | Default | Range |
| --- | --- | --- |
| `--users` | 4 | 1–32 HTTP users (closed loop) |
| `--arrival-rps` | off | 1–100 fixed arrivals a second; `--users` becomes the in-flight cap |
| `--browser-users` | 1 | 1–4 |
| `--duration` | 15 s | 1–300 measured seconds |
| `--rows` | 500 | 24–10,000 issues |
| `--http-p95-ms` | 1000 | successful-request p95 gate |
| `--ui-p95-ms` | 5000 | successful-journey p95 gate |
| `--max-error-rate` | 0 | 0–1 |
| `--production` | off | the built `dist/` server and client instead of source mode |

## Measuring custom page reads under load

For streaming custom pages, the server waits for the reads needed to open
the content pane before sending HTTP 200. This can add database time to the
first byte. Subsequent Suspense boundaries still stream as they resolve.
Measure both the first byte and the complete response.

If a required SSR read returns a server error or page preparation times out,
the page returns HTTP 503 with `Cache-Control: no-store` and `Retry-After: 1`.
The server skips the cache write. A failed background refresh leaves the
existing stale page in place until it expires. A successful query with no rows
can still produce a cacheable empty page.

In load tests, check the expected content as well as the status. Include
timeouts and dropped iterations in the results. Report each route's p99
separately so fast cache hits cannot mask slow uncached reads.

## The web-platform benchmark harness

The benchmark seeds a temporary SQLite database and starts Foundry with
`MISTRI_SERVER_TIMING=1`. By default it runs from source. Build once and use
`--production` to check the built server and linked client assets.

```sh
npm run build
node scripts/bench-web-platform.mjs --production --runs 20 --check --report /tmp/foundry.md
```

Each route gets one cold request followed by sequential warm requests.
Only the first route in a process pays for the first page load. Use
`--routes /browse,/category/lighting,/` to vary the order on a fresh start.

- TTFB measures the time to the first nonempty response body chunk. The
  completion time ends after the whole body arrives. Both exclude the local
  Brotli compression used to estimate transfer sizes. Earlier versions
  reported completion time as TTFB.
- `--check` requires HTTP 200 responses with a body and valid Mistri timing
  data. Every warm response must be a cache HIT with zero database round
  trips. Missing or malformed timings are unknown. A valid Mistri total
  without database entries means zero trips.
- The CSS and JS budgets apply to built assets. The report flags skipped
  checks in source mode. Production checks also fail if built assets are absent.
- Use `--json` for machine-readable results, `--browser` for Chromium LCP and
  CLS, or `--compare <url>` for an external target. The comparison is
  informational and receives no Mistri timing token.

### Foundry 1.15.10 measurement

On 15 December 2026, the corrected harness ran the [1.15.10 server at
e7b754e](https://github.com/rbaljinder/mistri/commit/e7b754e4bbfd088fcd51fd849ef1a5097909e1b2)
with Node 24.22.3 on Linux x64, a two-CPU quota, one worker and loopback
HTTP. Each row covers three fresh production processes, rotating the three
routes so each came first once. Each process made 20 warm requests per
route. The p95 ranges show the lowest and highest per-process values.

| Route | TTFB when first (ms) | Warm TTFB p95 (ms) | Warm completion p95 (ms) |
| --- | ---: | ---: | ---: |
| `/` | 340.3 | 2.7–3.8 | 2.7–3.9 |
| `/browse` | 213.7 | 2.8–4.5 | 2.8–4.6 |
| `/category/lighting` | 232.2 | 2.8–5.9 | 2.8–5.9 |

All 180 warm requests returned HTTP 200 and HIT with zero measured database
trips. The linked CSS and JS measured 74.6 KiB and 243.3 KiB respectively
after Brotli compression. These sequential samples describe this machine
and fixture. Use the load harness above to measure concurrent traffic.

### Foundry 1.16.2 measurement

On 19 December 2026, `node scripts/bench-web-platform.mjs --production --runs 20 --check`
ran on Node 24.24.0 (Linux x64, loopback HTTP) against the built `v1.16.2`
workspace (20 warm requests per route after cold start):

| Route | Cold TTFB (ms) | Warm TTFB p50 / p95 (ms) | Warm completion p50 / p95 (ms) | Warm DB | Cache | HTML br |
| --- | ---: | ---: | ---: | ---: | --- | ---: |
| `/` | 541.1 | 1.8 / 4.7 | 1.8 / 4.8 | 0 | 20/20 HIT | 11.7 KB |
| `/browse` | 17.0 | 1.5 / 2.6 | 1.6 / 2.7 | 0 | 20/20 HIT | 9.9 KB |
| `/category/lighting` | 22.6 | 1.5 / 2.5 | 1.6 / 2.5 | 0 | 20/20 HIT | 10.7 KB |

All 60 warm requests returned HTTP 200 and HIT with zero database round trips.
Linked built assets measured 76.3 KB CSS and 243.5 KB JS after Brotli compression.
