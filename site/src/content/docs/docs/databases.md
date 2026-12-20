---
title: Databases & engines
description: Connect PostgreSQL, MySQL, SQLite, DuckDB, Microsoft SQL Server, or ClickHouse through one parameterized adapter layer with read-only defaults, read replicas, and pool protection.
keywords: [database, postgres, postgresql, mysql, sqlite, duckdb, mssql, sql server, clickhouse, adapter, replicas, pgbouncer, valkey]
---

Connect **PostgreSQL**, **SQLite**, **MySQL / MariaDB**, **Microsoft SQL Server**, **DuckDB**, or **ClickHouse** through one parameterized adapter layer. Every connection shares Mistri's compiled query AST, catalog introspection, hidden-column stripping, fair pool admission, and read-only-by-default guardrails.

```json title="mistri.json"
{
  "connections": [
    {
      "name": "primary",
      "url": "${DATABASE_URL}",
      "writable": true,
      "replicas": ["${DATABASE_REPLICA_URL}"],
      "pool": { "read": 16, "write": 8 }
    },
    {
      "name": "warehouse",
      "url": "${CLICKHOUSE_URL}"
    },
    {
      "name": "cache",
      "kind": "cache",
      "url": "${VALKEY_URL}"
    }
  ]
}
```

## Supported engines & capabilities

Optional database drivers are declared as optional peer dependencies so installing `@mistriwork/mistri` stays lean—install only the driver your project uses.

| Engine | URL / Target | Driver | Reads | Writes | Live sync / Search | Best for |
| --- | --- | --- | :---: | :---: | --- | --- |
| **PostgreSQL 14–17** | `postgres://…`, `postgresql://…` | Built in (`pg`) | Yes | Transactional | `LISTEN/NOTIFY`, `tsvector` (`@mistriwork/search-postgres`) | Primary production runtime, multi-tenant apps, read replicas, PgBouncer, horizontal sharding |
| **SQLite 3** | `./app.db`, `sqlite:…`, `:memory:` | Built in (`node:sqlite`) | Yes | Transactional (WAL) | In-process pub/sub, FTS5 (`@mistriwork/search-sqlite`) | Zero-dependency local dev, CI tests, single-node & embedded edge deployments |
| **MySQL / MariaDB** | `mysql://…`, `mysql2://…` | `npm i mysql2` | Yes | Transactional | Introspection + schema diffs | Existing MySQL/MariaDB operational databases and line-of-business apps |
| **Microsoft SQL Server** | `mssql://…`, `sqlserver://…` | `npm i mssql` | Yes | Transactional | Catalog introspection + bound parameters | Enterprise ERP, finance, and legacy SQL Server back-offices |
| **DuckDB** | `duckdb:./analytics.duckdb` | `npm i @duckdb/node-api` | Yes | Read-focused | Parquet/CSV views, fast rollups | Embedded OLAP dashboards, warehouse snapshots, and analytical breakdowns |
| **ClickHouse** | `clickhouse://…`, `https://…` | `npm i @clickhouse/client` | Yes | Read-focused | High-volume HTTP/HTTPS aggregations | Event telemetry, observability dashboards, and billion-row time-series metrics |

## Per-dialect connection recipes

### PostgreSQL with read replicas & PgBouncer

Mistri works cleanly behind PgBouncer in **transaction pooling** mode (no session-level prepared statement assumptions) and automatically routes read-only queries to `replicas` while pinning writes and immediate read-after-write refreshes to the primary:

```json title="mistri.json"
{
  "connections": [
    {
      "name": "primary",
      "url": "${DATABASE_URL}",
      "writable": true,
      "replicas": ["${REPLICA_1_URL}", "${REPLICA_2_URL}"],
      "pool": { "read": 16, "write": 8 }
    }
  ]
}
```

### SQLite for zero-config dev & single-node edge

Point `-d` or `mistri.json` at a local file path. Mistri enables WAL mode and foreign-key enforcement automatically:

```json title="mistri.json"
{
  "connections": [
    {
      "name": "local",
      "url": "./data/app.db",
      "writable": true
    }
  ]
}
```

### Combining operational + analytical sources in one App

Pair a writable PostgreSQL primary with a read-only ClickHouse or DuckDB warehouse in `app.ts`. Each resource declares which named source owns its table, while Mistri enforces the same role and row-policy rules across both:

```ts title="app.ts"
import { dashboard, defineApp, listView, metric } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'ops-console',
  name: 'Operations Console',
  sources: {
    primary: { connection: 'primary' },
    warehouse: { connection: 'warehouse' },
  },
  resources: {
    account: { source: 'primary', access: 'write' },
    daily_usage: { source: 'warehouse', access: 'read' },
  },
  views: {
    accounts: listView('Accounts', 'account', { show: ['name', 'plan', 'status'] }),
    overview: dashboard('Usage', [
      metric('Active accounts', 'account', { query: 'status = active' }),
      metric('Events (30d)', 'daily_usage', { measure: 'sum events as total', over: 'day' }),
    ]),
  },
  nav: ['accounts', 'overview'],
  home: 'overview',
});
```

### MySQL, SQL Server, DuckDB & ClickHouse URLs

```json title="mistri.json"
{
  "connections": [
    { "name": "erp", "url": "mysql://app:${ERP_PASS}@db.internal:3306/erp", "writable": true },
    { "name": "ledger", "url": "mssql://svc:${LEDGER_PASS}@sql.internal:1433/finance?encrypt=true" },
    { "name": "lake", "url": "duckdb:./snapshots/quarterly.duckdb" },
    { "name": "events", "url": "clickhouse://analytics.internal:8443/telemetry" }
  ]
}
```

## Read-only by default & query safety

- **Explicit write opt-in:** Every connection is read-only until `"writable": true` is set in `mistri.json`. Even on writable connections, every `GET` list, record, search, and dashboard query runs inside a read-only transaction (`BEGIN READ ONLY` on PostgreSQL) so a misconfigured query or user input can never mutate rows.
- **Hidden-column stripping:** Secret columns (`password_hash`, `api_key`, tokens, and any column marked `hidden: true`) are stripped from compiled `SELECT` projections before SQL leaves the server—they never enter application memory or JSON payloads.
- **Schema-drift detection:** At boot and before migrations, Mistri introspects the live catalog and fails fast with a typed diagnostic if a referenced column, enum value, or foreign key disappeared in the database.

## Promoting from SQLite to PostgreSQL (`mistri data copy`)

Start a new App on SQLite with zero external infrastructure, then migrate cleanly into PostgreSQL without hand-writing ETL scripts:

```sh title="Terminal"
# 1. Apply your SQL migrations to the target PostgreSQL database
npx @mistriwork/mistri migrate up --app . --db "$DATABASE_URL"

# 2. Copy every table in parent-before-child foreign-key topological order
npx @mistriwork/mistri data copy \
  --from ./data/app.db \
  --to "$DATABASE_URL" \
  --batch-size 1000
```

`mistri data copy` orders parent tables before child tables, resolves self-referencing hierarchies parents-first, advances PostgreSQL `SERIAL`/`IDENTITY` sequences automatically, and runs `ANALYZE` so query plans start warm. Add `--truncate` when replacing staging data or `--json` for CI logs.

## Pool sizing, Valkey L2 cache & pre-flight checks

Under multi-replica deployments, database connection exhaustion is the #1 operational failure mode. Size pools against your instance count and verify live connectivity before rolling out:

```sh title="Terminal"
# Verify total connections across 6 pods stay within PostgreSQL's max_connections=200
npx @mistriwork/mistri check --deploy --replicas 6 --connection-limit 200 --config mistri.json

# Run live database, TLS, pool, and Valkey connectivity diagnostics
npx @mistriwork/mistri doctor --live --config mistri.json
```

**Pool math rule of thumb:** Reserve at least 15–20% of PostgreSQL `max_connections` for superuser maintenance, migrations, and replica slots. Across `R` app pods, keep `R × (pool.read + pool.write) ≤ 0.8 × max_connections`—or front PostgreSQL with PgBouncer in transaction mode and pair a `"kind": "cache"` Valkey connection for cross-pod L2 read caching and Pub/Sub invalidation.

## Common mistakes

- **Forgetting `"writable": true`:** Commands and inline `SheetGrid` edits return a clear refusal if the connection omits `"writable": true`. Keep analytical warehouses read-only and enable writes only on operational primaries.
- **Leaving SQLite in multi-replica production:** SQLite is ideal for local development, tests, and single-container edge apps, not multi-pod horizontal scaling. Promote to PostgreSQL with `mistri data copy` before running multiple replicas.
- **Missing peer driver in container images:** If your `Dockerfile` connects to MySQL, MSSQL, DuckDB, or ClickHouse, ensure the matching peer dependency (`mysql2`, `mssql`, `@duckdb/node-api`, or `@clickhouse/client`) is listed in your app's `package.json` `dependencies`.

## Related

- [Sources](/docs/sources/): bind multiple databases, PostgreSQL schemas, and OpenAPI HTTP sources in `app.ts`.
- [Horizontal sharding & portability](/docs/sharding/): scale PostgreSQL horizontally across shards and move tenants cleanly.
- [Performance and pools](/docs/performance/): connection pools, read replicas, PgBouncer, and Valkey L2 caching.
- [Change your schema](/docs/change-your-schema/): versioned SQL migrations and zero-downtime migration checks.
