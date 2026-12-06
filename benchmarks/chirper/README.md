# Chirper API Benchmark Suite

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
- **Peak RPS definition (`analyze.mjs`):** Highest sustained 10-second full window with `0` HTTP errors and `0` k6 check failures.

## API Reference Results (1 vCPU Linux VM, Node 24.23, PostgreSQL 16)

| Target | Auth / RBAC / OpenAPI | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Fastify 5 + `pg`** *(raw Node ceiling)* | None (bare route) | 452 ms | 2.28 / 5.07 / 7.57 ms | 7.1% | 94.5 MiB | **982.8 RPS** | 93,329 | 218.6 MiB |
| **TanStack Start + Nitro + `pg`** | None (bare route) | 352 ms | 3.66 / 10.60 / 16.46 ms | 9.4% | 134.2 MiB | **829.3 RPS** | 78,293 | 368.6 MiB |
| **Laravel Rust**† *(ORM `.paginate(50)`)* | None (bare route) | < 50 ms | 2.59 / 4.76 / 6.96 ms | 5.4% | 26.7 MiB | **740.3 RPS** | 76,354 | 90.0 MiB |
| **Mistri App API** | **Bearer + RBAC + HMAC + OpenAPI** | **1,127 ms** | **4.85 / 12.65 / 20.00 ms** | **12.1%** | **257.3 MiB** | **671.6 RPS** | **68,635** | **393.1 MiB** |
| **Next.js 16 + `pg`** *(App Router)* | None (bare route) | 907 ms | 4.54 / 12.00 / 47.27 ms | 17.5% | 262.7 MiB | **435.8 RPS** | 51,097 | 470.4 MiB |
| **Mistri `/api/view/run`** | Dynamic view planner | 748 ms | 6.81 / 17.91 / 28.00 ms | 13.9% | 266.9 MiB | **407.4 RPS*** | **49,729*** | 481.4 MiB |

## ISR / Cached HTML Reference Results (`bench-ssr.js`, 30s Revalidation, 1 vCPU, Node 24.23, PG 16)

Traffic mix: `70%` latest-50 feed HTML + `30%` single chirp detail HTML (`200` chirp IDs, dynamic metadata). Both frameworks cache feed and detail routes with a `30s` revalidation window.

| Target | Caching Strategy | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Mistri Public SSR + ISR** | Built-in 30s in-memory ISR (`fresh: 30s, stale: 5m`) | 3,010 ms‡ | **2.41 / 17.81 / 28.00 ms** | **10.9%** | 340.4 MiB | **1,844.8 RPS** | **140,615** *(0 errors)* | 537.7 MiB |
| **Next.js 16 App Router ISR** | 30s ISR on `/feed` & `/chirps/[id]` (`generateStaticParams` + `React.cache`) | 857 ms | 4.00 / 24.99 / 36.00 ms | 20.0% | 254.0 MiB | **1,096.2 RPS** | 104,475 | 388.8 MiB |

## Uncached Dynamic SSR Reference Results (`bench-ssr.js`, Live PG + React SSR Every Request)

Every request executes a live PostgreSQL query and renders full HTML dynamically with zero HTML caching.

| Target | Rendering | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **TanStack Start + Nitro SSR** | Minimal React SSR (`<ul><li>` + `createServerFn`) | 352 ms | **4.89 / 12.22 / 19.51 ms** | **17.4%** | **258.2 MiB** | **403.8 RPS** | **48,575** | **366.5 MiB** |
| **Next.js 16 App Router Dynamic** | `force-dynamic` RSC (`<ul><li>` + `React.cache`) | 992 ms | 12.00 / 64.42 / 172.01 ms | 40.8% | 377.3 MiB | **110.6 RPS** | 17,977 | 497.1 MiB |
| **Mistri Public Dynamic SSR** | Uncached `definePage` (`Card`/`Stack` UI + hydration payload) | 2,682 ms‡ | **12.00 / 34.76 / 48.10 ms** | 50.5% | 469.4 MiB | **104.3 RPS** | 16,217 | 597.6 MiB |

### Methodology Notes (Apples-to-Apples Transparency)

- **What Mistri App API includes out of the box (zero response caching):** Every API request hits live PostgreSQL 16 (`SELECT ... FROM chirps JOIN authors ...`). Neither Mistri nor any reference app caches JSON API responses. Mistri's default 30s `MISTRI_API_READ_CACHE` caches only bearer-token verification (push-invalidated via `LISTEN/NOTIFY` on revoke) and schema-catalog trust (reset immediately on DDL drift). Every request still enforces bearer-token auth, RBAC role & column projection, AES-256-GCM authenticated cursor sealing/verification, schema-drift protection, and OpenAPI wire codec validation, whereas the Fastify, TanStack Start, Next.js, and Laravel Rust routes are bare unauthenticated handlers.
- **Wave 3 deltas on Mistri:** Compared to the prior v1.2 baseline (`509.9 RPS`, `2,058 ms` cold start, `303.9 / 445.5 MiB` RSS), Wave 3 (tuple-mode PG rows, direct streaming JSON serialization, prepared 0-param queries, snapshot catalog trust, lean server/SSR bundles) lifted **Mistri App API** by **+31.7% clean peak RPS** (`671.6 RPS`, **1.54×** bare Next.js 16 and **91%** of bare Laravel Rust), cut cold start by **-45%** (`1,127 ms`), and trimmed steady/peak RSS by **~50 MiB**. **Mistri `/api/view/run`** improved from `356.9` to `407.4 RPS` (+14%) and `17,228` to `49,729` total OK requests (**2.89×**).
- **†Laravel Rust reference row:** Carried forward from the prior 1-vCPU baseline run on the same VM class (`Fastify 5` measured `1,023.7 RPS` in that run vs `982.8 RPS` here, ~4% host variance). Laravel Rust's ORM (`Chirp::query().with(Chirp::author).order_by(Chirp::id.desc()).paginate(50)`) executes 3 SQL queries per feed page (`COUNT(*)`, `chirps`, and eager-loaded `authors`), whereas the Node reference apps and Mistri execute a single `JOIN` query with keyset pagination. Even with 3× SQL queries, native Rust uses 4–10× less RAM, `< 50 ms` cold start, and the lowest idle-load CPU.
- **\*Mistri `/api/view/run` overload shedding:** Sheds excess load past saturation with fast `503`s to keep tail latency bounded rather than queuing unboundedly.
- **ISR vs Uncached Dynamic SSR transparency:** Splitting cached ISR from uncached dynamic SSR keeps both comparisons apples-to-apples. With `30s` ISR enabled on both feed and detail routes, Mistri's in-memory ISR cache delivers **1.68×** Next.js 16 ISR (`1,844.8` vs `1,096.2 RPS`) at **45% less steady CPU** (`10.9%` vs `20.0%`) and `0` errors. With HTML caching completely disabled (live PG + React SSR on every request), Mistri (`104.3 RPS`, steady p99 `48.1 ms`) matches Next.js 16 `force-dynamic` (`110.6 RPS`, steady p99 `172.0 ms`) while rendering full `@mistriwork/mistri/page` components (`Card`, `Stack`, `Heading`) and hydration payloads; TanStack Start + Nitro (`403.8 RPS`) leads uncached dynamic SSR by ~3.7–3.9× with minimal markup and thin Nitro routing.
- **‡Mistri SSR cold start:** Includes on-the-fly esbuild compilation of `pages/feed.page.tsx` and `pages/chirp.page.tsx` from source on first request (whereas Next.js and TanStack Start pre-compile during `npm run build`).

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

### 2. Run Mistri (App API)

```bash
node --conditions=mistri-built benchmarks/chirper/setup-mistri.mjs
TOKEN=$(cat benchmarks/chirper/mistri-token.txt)

MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long \
  taskset -c 0 node --conditions=mistri-built packages/mistri/dist/server/index.js \
  --app benchmarks/chirper/mistri/app \
  --config benchmarks/chirper/mistri/mistri.json \
  --port 43340 &
PID=$!

./benchmarks/chirper/run-one.sh mistri-api mistri-api http://127.0.0.1:43340 "$PID" steady 50 50 45s "$TOKEN" identity
./benchmarks/chirper/run-one.sh mistri-api mistri-api http://127.0.0.1:43340 "$PID" ramp 50 2500 120s "$TOKEN" identity
kill -INT "$PID"
```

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
