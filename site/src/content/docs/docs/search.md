---
title: Full-text search
description: Declare ranked, row-policy-scoped search on any resource with the built-in memory provider or an external search pack.
keywords: [search, full-text, memory, typesense, postgres, sqlite, reindex, ranking, row policy, list search]
---

Declare ranked, row-policy-scoped search on any resource with the built-in `memory` provider or an external search pack.

```ts title="app.ts"
import { defineApp, listView } from '@mistriwork/mistri/app';

export default defineApp({
  name: 'Shipments',
  connection: 'freight',
  resources: {
    shipment: {
      access: 'write',
      search: {
        connection: 'memory',
        fields: ['reference', 'origin', 'destination', 'client.name'],
      },
    },
  },
  views: { shipments: listView('Shipments', 'shipment') },
});
```

## How it works

- **Zero-config `memory` connection.** Naming `connection: 'memory'` uses Mistri's built-in in-process search index with no extra packages or services. The server automatically warms the index from your database on startup / first query and keeps it in sync on every insert, update, delete, command, and import.
- **Multi-field list search & ranking.** Typing into a list's search box searches every field listed in `search.fields` (including one-hop references such as `client.name`), ranked with whole-phrase hits above word hits and earlier fields above later ones. `GET /api/search?q=…` and the command palette use the same index.
- **Row policies and tenant boundaries stay authoritative.** The search index returns candidate primary keys only; every returned row is still read through the caller's own adapter, grants, row policy, and tenant scope. An index never exposes a row the caller cannot read.
- **Graceful fallback.** If an external search engine is unreachable, Mistri falls back to database filtering and sets `x-mistri-search: database` on the response.

## Production search packs

Use `connection: 'memory'` for local development and moderate tables. For large or multi-process deployments, declare a top-level `"search"` section in `mistri.json` (recommended — no custom server code required) or plug in a provider programmatically via `createHandler({ search })` / `plugSearch(registry, provider)` from `@mistriwork/mistri/search`:

```json title="mistri.json"
{
  "connections": [{ "name": "freight", "url": "${DATABASE_URL}" }],
  "search": {
    "catalog": {
      "provider": "postgres",
      "url": "${DATABASE_URL}",
      "schema": "mistri_search",
      "collectionPrefix": "prod"
    }
  }
}
```

Supported providers:

- `postgres` (`@mistriwork/search-postgres`) — PostgreSQL full-text (`tsvector` + GIN) in a dedicated `mistri_search` schema (`url`, optional `schema`, `collectionPrefix`).
- `sqlite` (`@mistriwork/search-sqlite`) — SQLite FTS5 index beside your SQLite database (`file`, optional `collectionPrefix`).
- `typesense` (`@mistriwork/search-typesense`) — Typesense cluster for high-throughput typo-tolerant catalogs (`url`, `auth: { apiKey }`, optional `collectionPrefix`).

Run `mistri --reindex` (plus `--policy <file>` for tenant apps) after bulk external writes or when first enabling a persistent pack.

## See also

- [Lists](/docs/lists/): search boxes, filters, and saved views.
- [Row access](/docs/row-access/): how row policies filter every search hit.
- [CLI reference](/docs/cli/): `--reindex` flags and options.
