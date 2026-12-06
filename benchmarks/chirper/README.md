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

## SSR / ISR HTML Reference Results (`bench-ssr.js`, 1 vCPU Linux VM, Node 24.23, PostgreSQL 16)

Traffic mix: `70%` latest-50 feed HTML + `30%` single chirp detail HTML (`200` chirp IDs, dynamic metadata).

| Target | Rendering / Caching | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Mistri Public SSR + ISR** | Built-in 30s ISR (`fresh: 30s, stale: 5m`) + lean site JS | 3,010 ms‡ | **2.41 / 17.81 / 28.00 ms** | **10.9%** | 340.4 MiB | **1,844.8 RPS** | **140,615** *(0 errors)* | 537.7 MiB |
| **TanStack Start + Nitro SSR** | Per-request React SSR (`createServerFn`) | 352 ms | 4.89 / 12.22 / 19.51 ms | 17.4% | 258.2 MiB | **403.8 RPS** | 48,575 | 366.5 MiB |
| **Next.js 16 App Router ISR** | Static ISR `/feed` (`revalidate = 30`) + dynamic `/chirps/[id]` | 860 ms | 4.47 / 24.02 / 96.01 ms | 22.4% | 289.0 MiB | **346.8 RPS** | 73,537 | 432.5 MiB |

### Methodology Notes (Apples-to-Apples Transparency)

- **What Mistri App API includes out of the box:** Every request enforces bearer-token authentication, RBAC role & column projection authorization, AES-256-GCM authenticated keyset cursor sealing/verification, schema-drift protection, and OpenAPI wire codec validation. The Fastify, TanStack Start, Next.js, and Laravel Rust apps in this suite are bare unauthenticated route handlers with none of those layers.
- **Wave 3 deltas on Mistri:** Compared to the prior v1.2 baseline (`509.9 RPS`, `2,058 ms` cold start, `303.9 / 445.5 MiB` RSS), Wave 3 (tuple-mode PG rows, zero-copy streaming JSON serialization, prepared 0-param queries, snapshot catalog trust, lean server/SSR bundles) lifted **Mistri App API** by **+31.7% clean peak RPS** (`671.6 RPS`, **1.54×** bare Next.js 16 and **91%** of bare Laravel Rust), cut cold start by **-45%** (`1,127 ms`), and trimmed steady/peak RSS by **~50 MiB**. **Mistri `/api/view/run`** improved from `356.9` to `407.4 RPS` (+14%) and `17,228` to `49,729` total OK requests (**2.89×**).
- **†Laravel Rust reference row:** Carried forward from the prior 1-vCPU baseline run on the same VM class (`Fastify 5` measured `1,023.7 RPS` in that run vs `982.8 RPS` here, ~4% host variance). Laravel Rust's ORM (`Chirp::query().with(Chirp::author).order_by(Chirp::id.desc()).paginate(50)`) executes 3 SQL queries per feed page (`COUNT(*)`, `chirps`, and eager-loaded `authors`), whereas the Node reference apps and Mistri execute a single `JOIN` query with keyset pagination. Even with 3× SQL queries, native Rust uses 4–10× less RAM, `< 50 ms` cold start, and the lowest idle-load CPU.
- **\*Mistri `/api/view/run` overload shedding:** Sheds excess load past saturation with fast `503`s to keep tail latency bounded rather than queuing unboundedly.
- **‡Mistri SSR caching & cold start:** Mistri's public page cache (`fresh: 30 seconds, stale: 5 minutes`) caches both the feed and individual chirp detail pages (`5.3×` Next.js 16 and `4.6×` TanStack Start peak RPS with `0` HTTP/check errors), whereas Next.js App Router caches `/feed` (`revalidate = 30`) while dynamically rendering `/chirps/[id]` and TanStack Start renders every request dynamically. Mistri's `3,010 ms` SSR cold start includes on-the-fly esbuild compilation of `pages/feed.tsx` and `pages/chirp.tsx` from source on first request (whereas Next.js and TanStack Start pre-compile during `npm run build`).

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

# Next.js 16 App Router ISR (revalidate = 30)
(cd benchmarks/chirper/nextjs && npm install && npm run build && \
  NODE_ENV=production taskset -c 0 node ./node_modules/next/dist/bin/next start -H 127.0.0.1 -p 43310) &
PID=$!
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh nextjs-ssr nextjs-ssr http://127.0.0.1:43310 "$PID" steady 50 50 45s "" identity
BENCH_SCRIPT=bench-ssr.js ./benchmarks/chirper/run-one.sh nextjs-ssr nextjs-ssr http://127.0.0.1:43310 "$PID" ramp 50 2500 120s "" identity
kill -INT "$PID"

# TanStack Start (Nitro SSR)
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
