---
title: Databases & engines
description: Connect PostgreSQL, MySQL, SQLite, DuckDB, Microsoft SQL Server, or ClickHouse through one parameterized adapter layer with read-only defaults and pool protection.
keywords: [database, postgres, postgresql, mysql, sqlite, duckdb, mssql, sql server, clickhouse, adapter, replicas]
---

Connect PostgreSQL, MySQL, SQLite, DuckDB, Microsoft SQL Server, or ClickHouse through one parameterized adapter layer with read-only defaults and pool protection.

```json title="mistri.json"
{
  "connections": [
    {
      "name": "primary",
      "url": "${DATABASE_URL}",
      "writable": true,
      "replicas": ["${DATABASE_REPLICA_URL}"],
      "pool": { "max": 20, "idleSeconds": 300 }
    },
    {
      "name": "warehouse",
      "url": "${CLICKHOUSE_URL}"
    }
  ]
}
```

Every database connection in Mistri shares the same compiled query AST, catalog introspection, hidden-column stripping, fair pool admission, and read-only-by-default guardrails.

## Supported engines

| Engine | URL / Target | Packaging | Capabilities |
| --- | --- | --- | --- |
| **PostgreSQL** | `postgres://…`, `postgresql://…` | Built in (`pg`) | Full production runtime: transactional writes, read replicas, PgBouncer transaction pooling, LISTEN/NOTIFY live sync, horizontal sharding, `tsvector` search (`@mistriwork/search-postgres`), and Jepsen-verified serializability. |
| **SQLite** | `./app.db`, `sqlite:…`, `:memory:` | Built in (`node:sqlite`) | Zero-dependency local dev, tests, embedded edge apps, transactional writes, WAL mode, and FTS5 search (`@mistriwork/search-sqlite`). |
| **MySQL / MariaDB** | `mysql://…`, `mysql2://…` | Optional peer (`mysql2`) | Catalog introspection, parameterized reads, transactional writes, connection pooling, and schema diffs. |
| **Microsoft SQL Server** | `mssql://…`, `sqlserver://…` | Optional peer (`mssql`) | Enterprise ERP/line-of-business reads and transactional writes with catalog introspection and parameter binding. |
| **DuckDB** | `duckdb:./analytics.duckdb` | Optional peer (`@duckdb/node-api`) | Embedded analytical OLAP tables, Parquet/CSV views, fast rollups, and dashboard breakdowns. |
| **ClickHouse** | `clickhouse://…` | Optional peer (`@clickhouse/client`) | High-volume analytical event tables and dashboard aggregations over HTTP/HTTPS. |

Optional database drivers are declared as optional peer dependencies so installing `@mistriwork/mistri` stays lean—install only the driver your project uses (for example, `npm install mysql2` or `npm install @duckdb/node-api`).

## Read-only by default & multi-source Apps

- **Explicit write opt-in:** Connections are read-only until `"writable": true` is declared in `mistri.json`. Even when writable, every read query still runs in a read-only transaction.
- **Mix operational and analytical sources:** Declare multiple named `sources` in `app.ts` to combine a transactional PostgreSQL primary with a read-only ClickHouse or DuckDB warehouse (or an OpenAPI HTTP source) in one App—see [Sources](/docs/sources/).
- **SQLite to PostgreSQL promotion:** Start locally with a zero-config SQLite file, then copy rows cleanly in foreign-key topological order with `mistri data copy` when moving to PostgreSQL.

## Performance & pool protection

- **Read replicas:** Add `"replicas": ["${REPLICA_URL}"]` on a PostgreSQL connection to offload read-only queries automatically while keeping writes and read-after-write refreshes pinned to the primary.
- **PgBouncer & Valkey L2 cache:** Mistri works cleanly behind PgBouncer in transaction pooling mode and pairs with Valkey (`"kind": "cache"`) for cross-pod read caching and Pub/Sub invalidation.
- **Pre-flight sizing:** Run `mistri check --deploy --replicas <n> --connection-limit <max>` and `mistri doctor --live` to verify pool math and live database health before deploying.

## Related

- [Sources](/docs/sources/): bind multiple databases, schemas, and HTTP APIs in `app.ts`.
- [Horizontal sharding & portability](/docs/sharding/): scale PostgreSQL horizontally across shards and move tenants cleanly.
- [Performance and pools](/docs/performance/): pool sizing, read replicas, and L2 Valkey caching.
- [Change your schema](/docs/change-your-schema/): versioned SQL migrations and zero-downtime migration checks.
