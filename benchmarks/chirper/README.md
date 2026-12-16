# Chirper API and SSR Benchmark Suite

Reproducible head-to-head benchmark comparing **Mistri** (App API and `/api/view/run`) against minimal equivalent **Next.js 16**, **TanStack Start (Nitro)**, **Fastify 5**, and **Laravel Rust** apps on an identical live PostgreSQL 16 workload.

Adapted directly from [`laravel/laravel-framework-benchmarking-2026`](https://github.com/laravel/laravel-framework-benchmarking-2026) (`k6/benchmark.js`).

## Workload & Methodology

- **Database:** PostgreSQL 16 (`postgres:16-alpine`), `10` authors (`author1..10`) and `200` chirps (`Chirp 1..200`), `max: 20` connection pool, `ANALYZE` run prior to load.
- **Traffic mix (`bench.js`):**
  - `50%` latest feed (`50` rows, `chirps JOIN authors`, ordered `id DESC`, keyset pagination)
  - `20%` next page (keyset cursor continuation)
  - `10%` previous page
  - `20%` single chirp detail (`1` row, `chirps JOIN authors`)
- **Profiles:**
  - `steady`: constant `50 RPS` for `45s`
  - `ramp`: linear ramp `50 -> 2500 RPS` over `120s`
- **CPU isolation:** Server pinned to **1 vCPU** (`taskset -c 0`); k6 load generator pinned to a separate core (`taskset -c 1`); HTTP compression disabled (`encoding=identity`); every response parsed and validated row-by-row in k6.
- **Latency** comes from every load-phase `http_req_duration` sample, including failures, early traffic and the final partial window. Setup requests are excluded. The analyzer reports the sample count, p50, p95, p99 and maximum in milliseconds for the entire run, each operation, each HTTP status and each 10-second window.
- **Arrival bursts** are estimated by `peakStartsPer100Ms`, the most HTTP sends in any rolling 100 ms interval. At 300 requests/s, expect about 30 sends per interval under steady load. A much larger peak can expose a load generator catching up after a pause. The estimate subtracts k6's HTTP duration from each completion timestamp, excludes connection setup and has millisecond timestamp precision. It cannot establish the cause of a stall.
- **Long API runs** keep the 15-minute Mistri pagination cursor valid. Every 10–11 minutes each next-page virtual user spends one scheduled iteration reading the first page and saving its new cursor. This shifts a few next-page requests to first-page reads while preserving the offered rate. Those reads and their checks count in the load results. See `byOperation.cursor_refresh` for their timing. A missing cursor fails a check and the next scheduled iteration tries again.
- **Clean peak RPS** is the highest success rate in a full, non-overlapping 10-second window with no HTTP errors, failed checks or dropped iterations. Windows start at the earliest load sample. The peak is `null` if no window qualifies.

### Reading a result

`iteration` measures the whole k6 load iteration. Each Chirper iteration makes one HTTP request, so this also captures connection setup, script work and response checks. It starts when the virtual user runs. Check `totalDropped` separately for scheduled iterations that never ran.

`byHttpPhase` reports independent k6 timing distributions in milliseconds. Check `waiting` for time from sending the request to the first response byte, including network and server queueing, then `receiving` for body transfer. A high `waiting` value alone cannot distinguish application work from time spent waiting for the server to accept the socket. `http_req_duration` includes sending, waiting and receiving. Connection setup is separate. The `blocked` interval can include `connecting` and `tls_handshaking`. The slowest samples in different phases can belong to different requests, so do not add the percentiles.

`run-one.sh` writes `results/<name>-<profile>/analysis.json` after k6 and the analyzer succeed. If a rerun fails, the runner exits nonzero and removes the stale summary. The last successful sample file stays in place.

Compare top-level `p99Ms` across repeated steady runs. Use `byWindow` to see when spikes occurred and `byOperation` to distinguish feed and detail requests. On overloaded runs compare `byStatus["200"]` with `byStatus["503"]` to see whether fast rejections are pulling the overall median down. A 200 response can still fail a content check. On a ramp, the top-level percentiles include any overload period. Match `bestWindowStartSec` to `byWindow[].startSec` for latency at the clean peak.

The reference tables below predate this change. The earlier analyzer reported percentiles from the busiest qualifying window and could fall back to a window with errors. Reanalyze saved samples before comparing historical and current runs.

```bash
node benchmarks/chirper/analyze.mjs benchmarks/chirper/results/mistri-api-steady/samples.json.gz \
  benchmarks/chirper/results/mistri-api-steady/proc.csv
```

## API Reference Results (1 vCPU Linux VM, Node 24.23, PostgreSQL 16, Mistri Wave 4)

| Target | Auth / RBAC / OpenAPI | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Fastify 5 + `pg`** *(raw Node ceiling)* | None (bare route) | 468 ms | 3.39 / 10.35 / 18.73 ms | 7.2% | 94.0 MiB | **1,002.9 RPS** | 90,406 | 223.7 MiB |
| **TanStack Start + Nitro + `pg`** | None (bare route) | 297 ms | 3.91 / 9.99 / 16.00 ms | 9.5% | 129.7 MiB | **921.0 RPS** | 90,591 | 344.6 MiB |
| **Mistri App API** | **Bearer + RBAC + HMAC + OpenAPI** | **874 ms** | **2.73 / 7.59 / 219.65 ms** | **11.0%** | **229.4 MiB** | **820.4 RPS** | **81,358** | **394.5 MiB** |
| **Laravel Rust**† *(ORM `.paginate(50)`)* | None (bare route) | < 50 ms | 2.59 / 4.76 / 6.96 ms | 5.4% | 26.7 MiB | **740.3 RPS** | 76,354 | 90.0 MiB |
| **Mistri `/api/view/run`** | Dynamic view planner | **640 ms** | **4.21 / 13.10 / 23.11 ms** | **9.9%** | **257.3 MiB** | **706.4 RPS*** | **63,960*** | **437.8 MiB** |
| **Next.js 16 + `pg`** *(App Router)* | None (bare route) | 906 ms | 6.48 / 16.35 / 26.26 ms | 15.9% | 262.5 MiB | **452.6 RPS** | 55,258 | 418.5 MiB |

## ISR / Cached HTML Reference Results (`bench-ssr.js`, 30s Revalidation, 1 vCPU, Node 24.23, PG 16)

Traffic mix: `70%` latest-50 feed HTML + `30%` single chirp detail HTML (`200` chirp IDs, dynamic metadata). Both frameworks cache feed and detail routes with a `30s` revalidation window.

| Target | Caching Strategy | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Mistri Public SSR + ISR** | Built-in 30s in-memory ISR (`fresh: 30s, stale: 5m`) | **1,906 ms‡** | **0.98 / 8.86 / 16.25 ms** | **8.4%** | **275.6 MiB** | **1,992.6 RPS** | **146,640** *(0 errors)* | **500.9 MiB** |
| **Next.js 16 App Router ISR** | 30s ISR on `/feed` & `/chirps/[id]` (`generateStaticParams` + `React.cache`) | 819 ms | 2.93 / 25.74 / 44.32 ms | 18.6% | 265.3 MiB | **1,116.1 RPS** | 108,767 | 386.6 MiB |

## Uncached Dynamic SSR Reference Results (`bench-ssr.js`, Live PG + React SSR Every Request)

Every request executes a live PostgreSQL query and renders full HTML dynamically with zero HTML caching.

| Target | Rendering | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **TanStack Start + Nitro SSR** | Minimal React SSR (`<ul><li>` + `createServerFn`) | 375 ms | **4.97 / 11.11 / 21.25 ms** | **17.0%** | **249.2 MiB** | **459.2 RPS** | **54,139** | **370.4 MiB** |
| **Mistri Public Dynamic SSR** | Uncached `definePage` (`Card`/`Stack` UI + hydration payload) | **1,425 ms‡** | 10.40 / **26.00** / **53.94 ms** | **31.6%** | **315.6 MiB** | **150.4 RPS** | **26,587** | 573.8 MiB |
| **Next.js 16 App Router Dynamic** | `force-dynamic` RSC (`<ul><li>` + `React.cache`) | 933 ms | **9.89** / 41.75 / 62.53 ms | 38.7% | 372.8 MiB | **128.4 RPS** | 20,831 | **516.9 MiB** |

### Methodology Notes (Apples-to-Apples Transparency)

- **What Mistri App API includes out of the box (zero response caching):** Every API request hits live PostgreSQL 16 (`SELECT ... FROM chirps JOIN authors ...`). Neither Mistri nor any reference app caches JSON API responses. Mistri's default 30s `MISTRI_API_READ_CACHE` caches only bearer-token verification (push-invalidated via `LISTEN/NOTIFY` on revoke) and schema-catalog trust (reset immediately on DDL drift). Every request still enforces bearer-token auth, RBAC role & column projection, AES-256-GCM authenticated cursor sealing/verification, schema-drift protection, and OpenAPI wire codec validation, whereas the Fastify, TanStack Start, Next.js, and Laravel Rust routes are bare unauthenticated handlers.
- **Wave 4 deltas vs `v1.7.0`:**
  - **Mistri App API:** `717.7` → **`820.4 RPS`** (**+14.3%**, **1.11×** bare Laravel Rust and **1.81×** bare Next.js 16), `76,457` → **`81,358`** total OK, cold start `1,025` → **`874 ms`** (**-14.7%**, faster than Next.js 16), steady p50 `3.47` → **`2.73 ms`** (**-21.3%**), steady RSS `255.6` → **`229.4 MiB`** (**-26.2 MiB**).
  - **Mistri `/api/view/run`:** `561.2` → **`706.4 RPS`** (**+25.9%**, **1.56×** bare Next.js 16), `59,508` → **`63,960`** total OK, cold start `686` → **`640 ms`**, steady CPU `12.8%` → **`9.9%`** (**-22.7%**), peak RSS `469.5` → **`437.8 MiB`**.
  - **Mistri Public SSR + 30s ISR:** `1,954.2` → **`1,992.6 RPS`** (**1.79×** Next.js 16 ISR, `146,640` OK, `0` errors), cold start `2,339` → **`1,906 ms`** (**-18.5%**), sub-millisecond steady p50 `1.39` → **`0.98 ms`** (**-29.5%**), steady RSS `333.9` → **`275.6 MiB`** (**-58.3 MiB**).
  - **Mistri Public Dynamic SSR (uncached):** `120.9` → **`150.4 RPS`** (**+24.4%**, **1.17×** Next.js 16 `force-dynamic`), `19,284` → **`26,587`** total OK (**+37.9%**), cold start `1,770` → **`1,425 ms`** (**-19.5%**), steady p99 `88.67` → **`53.94 ms`** (**-39.2%**), steady CPU `40.1%` → **`31.6%`**, steady RSS `485.8` → **`315.6 MiB`** (**-170.2 MiB / -35.0%**).
- **†Laravel Rust reference row:** Carried forward from the prior 1-vCPU baseline run on the same VM class (`Fastify 5` measured `1,023.7 RPS` in that run vs `1,002.9 RPS` here, ~2% host variance). Laravel Rust's ORM (`Chirp::query().with(Chirp::author).order_by(Chirp::id.desc()).paginate(50)`) executes 3 SQL queries per feed page (`COUNT(*)`, `chirps`, and eager-loaded `authors`), whereas the Node reference apps and Mistri execute a single `JOIN` query with keyset pagination. Even with 3× SQL queries, native Rust uses 4–10× less RAM, `< 50 ms` cold start, and the lowest idle-load CPU.
- **\*Mistri `/api/view/run` overload shedding:** Sheds excess load past saturation with fast `503`s to keep tail latency bounded rather than queuing unboundedly.
- **ISR vs Uncached Dynamic SSR transparency:** Splitting cached ISR from uncached dynamic SSR keeps both comparisons apples-to-apples. With `30s` ISR enabled on both feed and detail routes, Mistri's in-memory ISR cache delivers **1.79×** Next.js 16 ISR (`1,992.6` vs `1,116.1 RPS`) at **less than half the steady CPU** (`8.4%` vs `18.6%`), **3.0× faster steady p50** (`0.98` vs `2.93 ms`), and `0` errors. With HTML caching completely disabled (live PG + React SSR on every request), Mistri (`150.4 RPS`, `31.6%` steady CPU, `315.6 MiB` steady RSS) now beats Next.js 16 `force-dynamic` (`128.4 RPS`, `38.7%` CPU, `372.8 MiB` RSS) by **+17.1%** while rendering full `@mistriwork/mistri/page` components (`Card`, `Stack`, `Heading`) and hydration payloads; TanStack Start + Nitro (`459.2 RPS`) leads uncached bare SSR with minimal markup and thin Nitro routing.
- **‡Mistri SSR cold start:** Includes on-the-fly Rolldown compilation of `pages/feed.page.tsx` and `pages/chirp.page.tsx` from source on first request (whereas Next.js and TanStack Start pre-compile during `npm run build`).

## Running Locally

### Prerequisites
- Docker (for PostgreSQL 16)
- Node.js 24+ and `npm run build` completed at the repository root
- [`k6`](https://grafana.com/docs/k6/latest/set-up/install-k6/) on `PATH` (or pass `K6_BIN=/path/to/k6`)

### 1. Start and seed PostgreSQL 16

```bash
docker run -d --name chirper-pg \
  -e POSTGRES_USER=bench \
  -e POSTGRES_PASSWORD=bench \
  -e POSTGRES_DB=chirper \
  -p 127.0.0.1:54329:5432 \
  postgres:16-alpine

until docker exec chirper-pg pg_isready -U bench -d chirper >/dev/null 2>&1; do sleep 0.5; done
docker exec -i chirper-pg psql -U bench -d chirper < benchmarks/chirper/schema.sql
```

### Mixed API, dynamic views and SSR

For this trial use a disposable database and pass `-c max_connections=220` after
`postgres:16-alpine` in step 1. Five independent Mistri processes each prewarm
20 PostgreSQL readers. The signed-in fixture allows registration and creates a
test reader. Leave loopback ports 25450 through 25454 free. On Linux the
default CPU sets are `CHIRPER_APP_CPUS=0,2` and `CHIRPER_CLIENT_CPUS=1`.
Set both to fit the available CPUs and record the CPU quota and steal time.

```bash
node --conditions=mistri-built benchmarks/chirper/setup-mistri.mjs

# Immediate load on fresh servers, 60 seconds at 500 total requests per second.
bash benchmarks/chirper/run-mixed.sh 500 60

# Fresh servers, 120 seconds at 750 RPS.
bash benchmarks/chirper/run-mixed.sh 750 120

# Fresh servers, 90 seconds from 50 to 750 RPS, then 120 seconds at 750.
bash benchmarks/chirper/run-mixed.sh 750 120 90
```

Each invocation launches and stops its own servers. Readiness, sign-up,
cursor preparation and fixture requests (including SSR feed and detail)
precede a synchronized start. Immediate load measures the first sustained
traffic after setup. It excludes the time to start Node and build the first
page. The optional ramp keeps the same clients through the steady interval.
Report its duration alongside the steady results.

The open-loop load splits evenly between API, dynamic views and SSR.
Dynamic views split evenly between public and signed-in. Of SSR requests,
80% use the cache-enabled fixture and 20% always render. At 750 RPS the
five targets are 250, 125, 125, 200 and 50. Each client preallocates 200
virtual users unless `CHIRPER_PREALLOCATED_VUS` is set.

The JSON report shows successful steady requests per second and HTTP p99
in milliseconds for each workload. `first10sP99` covers requests issued
in the first ten seconds, including the start of the ramp when selected.
Use it with `first10sRequests` to spot a short burst that a longer run can
hide. It is a diagnostic, separate from the pass criteria. `loadP99`, `maxMs`, response counts,
drops and failures include the optional ramp. Every workload must reach
99% of its own steady rate, keep both p99 values below 100 ms and record
zero drops, non-200 responses and failed checks. The process exits nonzero
if any condition fails. Raw k6 summaries can contain session data and are
removed with the private temporary directory.

### 2a. Run Mistri (App API)

```bash
node --conditions=mistri-built benchmarks/chirper/setup-mistri.mjs
TOKEN=$(cat benchmarks/chirper/mistri-token.txt)

MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long \
  taskset -c 0 node --conditions=mistri-built packages/mistri/dist/server/index.js \
  --app benchmarks/chirper/mistri/app \
  --config benchmarks/chirper/mistri/mistri.json \
  --port 43340 &
PID=$!
curl --retry 20 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:43340/readyz || exit 1

./benchmarks/chirper/run-one.sh mistri-api mistri-api http://127.0.0.1:43340 "$PID" steady 50 50 45s "$TOKEN" identity
./benchmarks/chirper/run-one.sh mistri-api mistri-api http://127.0.0.1:43340 "$PID" ramp 50 2500 120s "$TOKEN" identity
kill -INT "$PID"
```

### 2b. Run Mistri dynamic views

Use the public fixture for the `/api/view/run` workload. After stopping the App API server, run the same steady and ramp profiles.

```bash
MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long \
  taskset -c 0 node --conditions=mistri-built packages/mistri/dist/server/index.js \
  --app benchmarks/chirper/mistri-public/app \
  --config benchmarks/chirper/mistri-public/mistri.json \
  --port 43340 &
PID=$!
curl --retry 20 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:43340/readyz || exit 1

./benchmarks/chirper/run-one.sh mistri-run mistri-run http://127.0.0.1:43340 "$PID" steady 50 50 45s "" identity
./benchmarks/chirper/run-one.sh mistri-run mistri-run http://127.0.0.1:43340 "$PID" ramp 50 2500 120s "" identity
kill -INT "$PID"
```

### 2c. Measure signed-in views

This fixture requires a session to read the same tables as the public view benchmark. Use a fresh, disposable configuration directory and bind only to loopback. Email registration is open in this fixture. Sessions live in SQLite under the temporary directory, while the business data lives in the same PostgreSQL database as before.

```bash
(
  set -eu
  scratch=$(mktemp -d)
  XDG_CONFIG_HOME="$scratch" MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long \
    taskset -c 0 node --conditions=mistri-built packages/mistri/dist/server/index.js \
    --app benchmarks/chirper/mistri-session/app \
    --config benchmarks/chirper/mistri-public/mistri.json \
    --host 127.0.0.1 --port 43340 &
  PID=$!
  trap 'kill -INT "$PID" 2>/dev/null || true; wait "$PID" || true; rm -rf "$scratch"' EXIT
  curl --retry 20 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:43340/readyz
  BENCH_SCRIPT=bench-session.js ./benchmarks/chirper/run-one.sh signed-in mistri-run http://127.0.0.1:43340 "$PID" steady 60 60 20s "" identity
)
```

Setup verifies an anonymous refusal, registers one random reader and checks the session identity. All virtual users share that reader's session for the trial. Setup traffic is excluded from load percentiles. This measures repeated authenticated reads. It does not measure login throughput or distinct concurrent users.

### Optional concurrent writes and background work

Repeat a trial with `CHIRPER_CONTENTION=1` and a different result name. For example, change the last command inside the subshell above to

```bash
CHIRPER_CONTENTION=1 BENCH_SCRIPT=bench-session.js ./benchmarks/chirper/run-one.sh signed-in-mixed mistri-run http://127.0.0.1:43340 "$PID" steady 60 60 20s "" identity
```

The same switch works with the App API, public views and both SSR workloads. Use only the disposable PostgreSQL instance from step 1 on port 54329. Two independent SQL clients increment counters for the ten authors, waiting 20 ms after each commit. Every 100 ms after finishing its previous pass, a background SQL job counts chirps per author and reconciles the counters. The launcher creates a uniquely named table for the trial and drops it on exit. The authors and chirps stay unchanged.

`contention.json` records commits per writer, background passes, updates processed during the run and the total after draining. Counts cover k6 setup through process exit. Reconciliation must match committed writes. Compare these counts alongside HTTP errors, content checks, dropped iterations and latency. The writers and reconciler share the load generator CPU with k6. They exercise PostgreSQL contention outside Mistri's command and job runners, with no page invalidation from the writes.

### 3. Run Next.js 16 / TanStack Start / Fastify 5

Install & build each reference app in its subdirectory, start it pinned to CPU 0 (`taskset -c 0`), and invoke `run-one.sh` with `TARGET=laravel-rust`:

```bash
# Next.js 16
(cd benchmarks/chirper/nextjs && npm install && npm run build && \
  NODE_ENV=production taskset -c 0 node ./node_modules/next/dist/bin/next start -H 127.0.0.1 -p 43310) &
./benchmarks/chirper/run-one.sh nextjs laravel-rust http://127.0.0.1:43310 "$PID" steady 50 50 45s "" identity
./benchmarks/chirper/run-one.sh nextjs laravel-rust http://127.0.0.1:43310 "$PID" ramp 50 2500 120s "" identity

# TanStack Start (Nitro)
(cd benchmarks/chirper/tanstack-start && npm install && npm run build && \
  NODE_ENV=production PORT=43320 HOST=127.0.0.1 taskset -c 0 node .output/server/index.mjs) &
./benchmarks/chirper/run-one.sh tanstack laravel-rust http://127.0.0.1:43320 "$PID" steady 50 50 45s "" identity
./benchmarks/chirper/run-one.sh tanstack laravel-rust http://127.0.0.1:43320 "$PID" ramp 50 2500 120s "" identity

# Fastify 5
(cd benchmarks/chirper/fastify && npm install && \
  NODE_ENV=production PORT=43330 taskset -c 0 node server.mjs) &
./benchmarks/chirper/run-one.sh fastify laravel-rust http://127.0.0.1:43330 "$PID" steady 50 50 45s "" identity
./benchmarks/chirper/run-one.sh fastify laravel-rust http://127.0.0.1:43330 "$PID" ramp 50 2500 120s "" identity
```

### 4. Run SSR / ISR HTML Benchmark (`bench-ssr.js`)

Compare full HTML SSR/ISR rendering (`70%` latest-50 feed HTML + `30%` single chirp detail HTML with dynamic metadata) across **Mistri** (`benchmarks/chirper/mistri-ssr`), **Next.js 16** (`/feed` & `/chirps/[id]` with `revalidate = 30`), and **TanStack Start** (`/feed` & `/chirps/$id`):

```bash
# Mistri public SSR + built-in 30s ISR cache + lean site JS bundle
MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long \
  taskset -c 0 node --conditions=mistri-built packages/mistri/dist/server/index.js \
  --app benchmarks/chirper/mistri-ssr/app \
  --config benchmarks/chirper/mistri-ssr/mistri.json \
  --port 43341 &
PID=$!
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh mistri-ssr mistri-ssr http://127.0.0.1:43341 "$PID" steady 50 50 45s "" identity
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh mistri-ssr mistri-ssr http://127.0.0.1:43341 "$PID" ramp 50 2500 120s "" identity
kill -INT "$PID"

# Mistri public uncached dynamic SSR (no HTML cache)
MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long \
  taskset -c 0 node --conditions=mistri-built packages/mistri/dist/server/index.js \
  --app benchmarks/chirper/mistri-ssr-dynamic/app \
  --config benchmarks/chirper/mistri-ssr-dynamic/mistri.json \
  --port 43343 &
PID=$!
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh mistri-ssr-dynamic mistri-ssr http://127.0.0.1:43343 "$PID" steady 50 50 45s "" identity
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh mistri-ssr-dynamic mistri-ssr http://127.0.0.1:43343 "$PID" ramp 50 2500 120s "" identity
kill -INT "$PID"

# Next.js 16 App Router ISR (revalidate = 30) & Dynamic SSR (force-dynamic)
(cd benchmarks/chirper/nextjs && npm install && npm run build && \
  NODE_ENV=production taskset -c 0 node ./node_modules/next/dist/bin/next start -H 127.0.0.1 -p 43310) &
PID=$!
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh nextjs-ssr nextjs-ssr http://127.0.0.1:43310 "$PID" steady 50 50 45s "" identity
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh nextjs-ssr nextjs-ssr http://127.0.0.1:43310 "$PID" ramp 50 2500 120s "" identity
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh nextjs-ssr-dynamic nextjs-ssr-dynamic http://127.0.0.1:43310 "$PID" steady 50 50 45s "" identity
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh nextjs-ssr-dynamic nextjs-ssr-dynamic http://127.0.0.1:43310 "$PID" ramp 50 2500 120s "" identity
kill -INT "$PID"

# TanStack Start (Nitro dynamic SSR)
(cd benchmarks/chirper/tanstack-start && npm install && npm run build && \
  NODE_ENV=production PORT=43320 HOST=127.0.0.1 taskset -c 0 node .output/server/index.mjs) &
PID=$!
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh tanstack-ssr tanstack-ssr http://127.0.0.1:43320 "$PID" steady 50 50 45s "" identity
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh tanstack-ssr tanstack-ssr http://127.0.0.1:43320 "$PID" ramp 50 2500 120s "" identity
kill -INT "$PID"
```

### 5. Clean up

```bash
docker rm -f chirper-pg
```

### Diagnose slow responses

For a separate diagnostic trial on a private fixture, start the server with
`MISTRI_SERVER_TIMING=request` and run the same workload with
`CHIRPER_TIMING=1`. The API, public and signed-in views, and both HTML
workloads group measurements from each successful response by its own k6 HTTP
duration. The analyzer reports `serverTimingByHttpDuration` for responses
through 100 ms, over 100 through 500 ms, and over 500 ms.

Compare `total` (server time through headers), `pool_app_read` (checkout, including
connecting) and `db_app` (summed query waits). The `pool_app_read_admission` measurement
covers the first part of checkout, before the driver is asked for a client.
When it rises alongside checkout, inspect queue pressure. When checkout is
high and admission stays low, inspect driver and connection setup times.
Avoid subtracting percentiles across distributions. Auth measurements appear when
available. These can overlap. Check sample counts before comparing percentiles.
Missing total timing on a successful response fails a check. A missing pool or
query measurement stays absent. Timing adds overhead, so repeat without it.
For capacity claims keep the load generator off the application host, use the
same data, concurrency and route shares, and include failed checks and drops.

When starting all five fixtures together, budget connections across the
whole deployment. Five processes each prewarming 20 PostgreSQL readers
already occupy 100 slots. Leave room for authentication, writers, background
work and administrative connections. Check startup logs for failed warmups
and require successful setup on every route before measuring mixed traffic.

### Locating latency spikes on one host

For low-rate experiments set `CHIRPER_PREALLOCATED_VUS=20` on the runner to
reduce the number of k6 JavaScript runtimes initialized per process. The default
is 200, split by operation with a minimum of four per scenario. The maximum
and target rates stay the same. Report this setting, failures and drops.
Provision enough VUs before measuring capacity. Growing a pool during load
can itself introduce stalls.

With `CHIRPER_TIMING=1`, `outside` subtracts the server's time through headers
from the same successful response's HTTP duration. It includes dispatch,
transport, response transfer and client scheduling. `receiving` measures the
body transfer phase within that duration. Differences below −0.05 ms are
omitted because they exceed the server clock's rounding tolerance.

For a single Node server, preload the optional process sampler. Use a fresh
path per server. After the run, analyze its own k6 output on the same clock.

```sh
events="$(mktemp -d)/events.jsonl"
CHIRPER_EVENTS="$events" node --import ./benchmarks/chirper/process-events.mjs \
  --conditions=mistri-built packages/mistri/dist/server/index.js "$@"
# After the server exits, supply the matching samples file.
CHIRPER_EVENTS="$events" node benchmarks/chirper/analyze.mjs "$samples"
```

`processOverlapByHttpDuration` counts HTTP attempts, including failures,
overlapping a garbage collection of at least 1 ms or a 20 ms timer running
at least 10 ms late. Each request counts once per kind. These counts can
overlap. They show coincidence only. Compare with CPU steal time, throttling
and a repeat without diagnostics. The sampler writes only event types and
times. It adds no public response headers.
