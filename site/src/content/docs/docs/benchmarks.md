---
title: Performance & benchmarks
description: Head-to-head Chirper API and SSR/ISR comparisons against Next.js 16, TanStack Start, Fastify 5, and Laravel Rust, plus Jepsen chaos, Foundry SSR, round-trip assertions, and client bundle budgets.
keywords: [benchmarks, performance, comparisons, nextjs, fastify, tanstack start, laravel, rust, throughput, latency, p50, p95, postgres, ssr, isr, bundle size, jepsen]
---

Head-to-head Chirper API and SSR/ISR comparisons against **Next.js 16**, **TanStack Start (Nitro)**, **Fastify 5**, and **Laravel Rust** on live PostgreSQL 16—plus Jepsen chaos tiers, Foundry SSR, database round-trip assertions, and client bundle budgets.

```sh title="Terminal"
# Run the head-to-head Chirper suite (PostgreSQL 16 + k6)
cat benchmarks/chirper/README.md

# Run the Web Platform SSR benchmark and compare against any external URL
npm run build
node scripts/bench-web-platform.mjs --production --runs 20 --check --compare http://localhost:3000
node test/load/run.mjs --production
node scripts/bundle-budget.mjs
```

## Methodology & fairness rules

All Chirper numbers below come from [`benchmarks/chirper/README.md`](https://github.com/rbaljinder/mistri/blob/main/benchmarks/chirper/README.md), adapted directly from `laravel/laravel-framework-benchmarking-2026`:

- **Hardware isolation:** Every server is pinned to a **single vCPU** (`taskset -c 0`), `k6` runs on a separate core (`taskset -c 1`), and live **PostgreSQL 16** serves real rows (`chirps JOIN authors`).
- **No synthetic shortcuts:** HTTP compression is turned off for apples-to-apples CPU measurement, JSON API benchmarks run with zero response caching, and `k6` validates every response payload shape and row count.
- **Full production security kept on in Mistri:** While the comparison targets expose bare unauthenticated routes, Mistri's App API keeps bearer-token verification, role and column RBAC, AES-256-GCM authenticated keyset cursors, schema-drift guards, and OpenAPI wire validation enabled on every single request.

## Head-to-head JSON API comparison (PostgreSQL 16, 1 vCPU)

Traffic mix: 50% latest-50 feed (`chirps JOIN authors`), 20% next-page keyset cursor, 10% previous page, 20% single chirp detail. Zero JSON response caching on any target.

| Framework | What each request enforces | Cold start | Steady 50 RPS (p50 / p95) | Steady CPU | Steady RSS | Peak RPS |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **Fastify 5 + `pg`** *(Node ceiling)* | None (bare route) | 468 ms | 3.39 / 10.35 ms | 7.2% | 94 MiB | **1,002.9** |
| **TanStack Start + Nitro + `pg`** | None (bare route) | 297 ms | 3.91 / 9.99 ms | 9.5% | 130 MiB | **921.0** |
| **Mistri App API** | **Bearer + RBAC + HMAC cursor + OpenAPI** | **874 ms** | **2.73 / 7.59 ms** | **11.0%** | **229 MiB** | **820.4** |
| **Laravel Rust** *(ORM `.paginate(50)`)* | None (bare route) | < 50 ms | 2.59 / 4.76 ms | 5.4% | 27 MiB | **740.3** |
| **Mistri `/api/view/run`** | Dynamic view planner + grants | **640 ms** | **4.21 / 13.10 ms** | **9.9%** | **257 MiB** | **706.4** |
| **Next.js 16 + `pg`** *(App Router)* | None (bare route) | 906 ms | 6.48 / 16.35 ms | 15.9% | 263 MiB | **452.6** |

- **1.81× Next.js 16 and 1.11× Laravel Rust** while enforcing auth, RBAC, HMAC-authenticated cursors, and wire validation on every request.
- **Lowest steady median latency among all Node frameworks (`2.73 ms`)** and faster cold start than Next.js 16 (`874 ms` vs `906 ms`).
- **Honest trade-offs:** Native Rust (`Laravel Rust`) uses 4–10× less RAM and `< 50 ms` cold start even when executing 3 ORM queries per page; bare Fastify 5 represents the raw Node + `pg` ceiling with zero framework layer.

## Head-to-head Public SSR + 30s ISR comparison

Traffic mix: 70% latest-50 feed HTML + 30% single chirp detail HTML (`200` chirp IDs, dynamic metadata). Both frameworks cache feed and detail routes with a 30-second revalidation window.

| Framework | Caching strategy | Steady 50 RPS (p50 / p95) | Steady CPU | Steady RSS | Peak RPS | Ramp OK |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **Mistri Public SSR + ISR** | Built-in 30s ISR (`fresh: 30s, stale: 5m`) | **0.98 / 8.86 ms** | **8.4%** | **276 MiB** | **1,992.6** | **146,640** (0 err) |
| **Next.js 16 App Router ISR** | 30s ISR (`generateStaticParams` + `React.cache`) | 2.93 / 25.74 ms | 18.6% | 265 MiB | **1,116.1** | 108,767 |

Mistri's built-in ISR delivers **1.79× Next.js 16 ISR throughput**, **3.0× faster steady p50** (`0.98 ms` vs `2.93 ms`), and **less than half the CPU** (`8.4%` vs `18.6%`) with zero errors.

## Head-to-head Uncached Dynamic SSR comparison

Every request queries live PostgreSQL 16 and renders full React HTML dynamically with zero HTML caching.

| Framework | Rendering | Steady 50 RPS (p50 / p95) | Steady CPU | Steady RSS | Peak RPS |
| --- | --- | ---: | ---: | ---: | ---: |
| **TanStack Start + Nitro** | Minimal `<ul><li>` SSR + `createServerFn` | 4.97 / 11.11 ms | 17.0% | 249 MiB | **459.2** |
| **Mistri Dynamic SSR** | Full `definePage` (`Card`/`Stack` + hydration) | **10.40 / 26.00 ms** | **31.6%** | **316 MiB** | **150.4** |
| **Next.js 16 Dynamic RSC** | `force-dynamic` (`<ul><li>` + `React.cache`) | 9.89 / 41.75 ms | 38.7% | 373 MiB | **128.4** |

With HTML caching disabled, Mistri beats Next.js 16 `force-dynamic` by **+17.1% peak throughput** (`150.4` vs `128.4 RPS`) with **38% lower p95 latency** (`26.0` vs `41.75 ms`), lower CPU (`31.6%` vs `38.7%`), and lower steady memory (`316` vs `373 MiB`), while TanStack Start + Nitro leads thin-markup uncached SSR.

## Chaos & Jepsen load tiers (PostgreSQL 16 + PgBouncer + Valkey)

Under active fault injection (`SIGKILL`, `SIGSTOP`, and PostgreSQL connection cuts) verified by Jepsen / Elle strict-serializability checks on a 2-vCPU runner (full details in [Data-integrity verification](/docs/data-integrity/)):

| Tier | Concurrency | HTTP requests | Goodput | Latency (p50 / p95) | HTTP 500s | Elle anomalies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline** | 32 | 83,641 | 279 req/s | 12 ms / 630 ms | 0 | 0 |
| **High load + chaos** | 64 | 122,456 | 254 req/s | 14 ms / 1.41 s | 0 | 0 |
| **Saturation knee** | 128 | 162,683 | 271 req/s | 16 ms / 2.47 s | 0 | 0 |
| **Overload burst** | 256 | 129,404 | 274 req/s | 25 ms / 3.62 s | 0 | 0 |

## Database round-trip & client bundle budgets

Every release enforces server flight budgets (`Server-Timing: flights=N`), `scripts/bundle-budget.mjs`, and TypeScript 7 type-budget gates in CI:

| Surface / Subpath | Budget / Measured | Notes |
| --- | ---: | --- |
| Record page / list read | ≤ 3 DB flights | Pipelined on one `REPEATABLE READ` snapshot (`pg >= 8.20`) |
| Transactional command | ≤ 6 DB flights | Read + write + audit + outbox in one transaction |
| Foundry warm SSR (`auth.public.cache`) | 1.5–1.8 ms p50 | 0 DB trips, 20/20 cache HIT, 9.9–11.7 KB Brotli HTML |
| `@mistriwork/mistri/react` provider / adapter | 4.8 KB / 1.3 KB br | Headless hooks: 30.5 KB br |
| `@mistriwork/mistri/views/kanban` | 214.3 KiB raw | **−90.4%** vs monolithic `/views` (`2,242.3 KiB`) |
| `@mistriwork/mistri/views/data-table` | 650.8 KiB raw | **−71.0%** vs monolithic `/views` (`2,242.3 KiB`) |
| `SheetGrid` (`Table \| Sheet` mode) | 0 B first-paint tax | Lazy via `onDemand`; 10k-cell summary `< 7 ms`; 50-row drag-fill `< 10 ms` |
| App layouts (`Workstation`, `Docs`, `Inbox`, `Compare`, `Deck`) | 0 B first-paint tax | Shared `PaneLayout` chunk + lazy per-layout chunks loaded only on views that opt in |

### Enforce round-trip budgets in your own CI

Assert `Server-Timing` flight counts automatically in your App's test suite or CI pipeline so N+1 regressions never ship:

```ts title="tests/perf.test.ts"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openApp, roundTrips } from '@mistriwork/mistri/testing';

test('list and record routes stay within 3 database round trips', async () => {
  const app = await openApp({ appDir: '.' });
  try {
    const listRes = await app.fetch('/api/view/run', { method: 'POST', body: JSON.stringify({ view: 'invoices' }) });
    assert.ok(roundTrips(listRes) <= 3, `expected ≤ 3 DB flights, got ${roundTrips(listRes)}`);
  } finally {
    await app.close();
  }
});
```

Or run the CLI gate directly against a staging URL or local App directory:

```sh title="Terminal"
npx @mistriwork/mistri perf --app . --as manager --budget 3
```

## Production tuning checklist

1. **Enable ISR on public marketing & catalog pages:** Configure `auth.public.cache` (`fresh: '30s', stale: '5m'`) to serve warm HTML in `< 2 ms` with zero database trips.
2. **Offload read-heavy dashboards to PostgreSQL replicas:** Add `"replicas": ["${REPLICA_URL}"]` in `mistri.json` so analytical breakdowns never contend with transactional writes.
3. **Add Valkey for multi-pod deployments:** Declare a `"kind": "cache"` connection to share L2 reads and live Pub/Sub invalidation across pods.
4. **Import per-view subpaths in custom React embeds:** Import `@mistriwork/mistri/views/kanban` or `@mistriwork/mistri/views/data-table` instead of the monolithic `/views` barrel to cut client JS by 70–90%.

## Reproduce & compare on your own hardware

- **Head-to-head Chirper API & SSR suite:** follow `benchmarks/chirper/README.md` (Docker PostgreSQL 16 + `k6` against Mistri, Next.js 16, TanStack Start, and Fastify 5)
- **Web platform SSR compare:** `node scripts/bench-web-platform.mjs --production --runs 20 --check --compare <your-url>`
- **Multi-user HTTP + Playwright load test:** `node test/load/run.mjs --production`
- **Tenant writes & read-replica lag:** `mistri perf --mode tenant-writes` / `mistri perf --mode replica-lag`
- **Developer & agent productivity study:** `node benchmarks/productivity/study.mjs` (paired Mistri vs familiar-stack trials)

## Related

- [Performance by default](/docs/performance-by-default/): how Mistri eliminates N+1 queries and lets you feel database latency in dev.
- [Performance and pools](/docs/performance/): connection pools, read replicas, PgBouncer, and Valkey L2 caching.
- [Data-integrity verification](/docs/data-integrity/): full Jepsen / Elle strict-serializability and chaos fault reports.
- [Databases & engines](/docs/databases/): PostgreSQL, MySQL, SQLite, DuckDB, MSSQL, and ClickHouse adapters.
