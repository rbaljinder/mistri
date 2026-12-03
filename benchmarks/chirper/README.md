# Chirper API Benchmark Suite

Reproducible head-to-head benchmark comparing **Mistri** (`--api-reads` and `/api/view/run`) against minimal equivalent **Next.js 16**, **TanStack Start (Nitro)**, **Fastify 5**, and **Laravel Rust** apps on an identical live PostgreSQL 16 workload.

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

## Reference Results (1 vCPU Linux VM, Node 24, PostgreSQL 16)

| Target | Auth / RBAC / OpenAPI | Cold Start | Steady 50 RPS (p50 / p95 / p99) | Steady CPU | Steady RSS | Ramp Clean Peak RPS | Ramp Total OK | Ramp Peak RSS |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Fastify 5 + `pg`** *(raw Node ceiling)* | None (bare route) | 402 ms | 2.60 / 5.55 / 11.43 ms | 7.1% | 97.9 MiB | **1,023.7 RPS** | 95,491 | 225.2 MiB |
| **TanStack Start + Nitro + `pg`** | None (bare route) | 273 ms | 3.47 / 7.98 / 23.25 ms | 9.4% | 127.3 MiB | **929.6 RPS** | 88,488 | 348.3 MiB |
| **Laravel Rust** *(ORM `.paginate(50)`)* | None (bare route) | < 50 ms | 2.59 / 4.76 / 6.96 ms | 5.4% | 26.7 MiB | **740.3 RPS** | 76,354 | 90.0 MiB |
| **Mistri `--api-reads` (default 30s cache)** | **Bearer + RBAC + HMAC + OpenAPI** | 2,058 ms | **4.40 / 11.20 / 26.02 ms** | **13.9%** | 303.9 MiB | **509.9 RPS** | **57,640** | 445.5 MiB |
| **Next.js 16 + `pg`** *(App Router)* | None (bare route) | 841 ms | 6.25 / 16.87 / 27.57 ms | 15.3% | 262.4 MiB | **463.1 RPS** | 55,571 | 429.1 MiB |
| **Mistri `/api/view/run`** | Dynamic view planner | 641 ms | 5.99 / 14.27 / 20.78 ms | 15.1% | 264.3 MiB | **356.9 RPS*** | 17,228* | 428.3 MiB |

### Methodology Notes (Apples-to-Apples Transparency)

- **What Mistri `--api-reads` includes out of the box:** Every request enforces bearer-token authentication, RBAC role & column projection authorization, AES-256-GCM authenticated keyset cursor sealing/verification, schema-drift protection, and OpenAPI wire codec validation. The Fastify, TanStack Start, Next.js, and Laravel Rust apps in this suite are bare unauthenticated route handlers with none of those layers.
- **Why Fastify & TanStack Start exceed Laravel Rust on peak RPS here:** Laravel Rust's ORM (`Chirp::query().with(Chirp::author).order_by(Chirp::id.desc()).paginate(50)`) executes 3 SQL queries per feed page (`COUNT(*)`, `chirps`, and eager-loaded `authors`), whereas the Node reference apps and Mistri execute a single `JOIN` query with keyset pagination. Even with 3× SQL queries, Laravel Rust uses 4–10× less RAM and the lowest CPU.
- **\*Mistri `/api/view/run` overload shedding:** Peaks at `~441 RPS` in the next window before its built-in concurrency limiter sheds excess load with fast `503`s to keep tail latency bounded (`p99 161 ms` vs `1,606 ms` under unbounded queuing).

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

### 2. Run Mistri (`--api-reads`)

```bash
node --conditions=mistri-built benchmarks/chirper/setup-mistri.mjs
TOKEN=$(cat benchmarks/chirper/mistri-token.txt)

MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long \
  taskset -c 0 node --conditions=mistri-built packages/mistri/dist/server/index.js \
  --app benchmarks/chirper/mistri/app \
  --config benchmarks/chirper/mistri/mistri.json \
  --port 43340 --api-reads --api-integers number --api-requests-per-minute 1000000 &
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
