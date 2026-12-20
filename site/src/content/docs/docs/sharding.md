---
title: Horizontal sharding & portability
description: Scale tenant Apps horizontally across PostgreSQL shards, pin co-located resources, rebalance tenants online, and restore verified tenant archives.
keywords: [sharding, postgres, horizontal scaling, tenant import, move-tenant, placement, rebalance, portability]
---

Scale tenant Apps horizontally across PostgreSQL shards, pin co-located resources, rebalance tenants online, and restore verified tenant archives.

```ts title="app.ts"
sources: {
  main: {
    connection: 'main',
    sharding: {
      directory: 'shard_directory',
      key: 'tenant_id',
      groups: {
        core: ['account', 'invoice', 'line_item'],
      },
    },
  },
},
resources: {
  plan: { owner: 'global', placement: { mode: 'global' } },
  invoice: { owner: 'tenant', placement: { mode: 'sharded', group: 'core' } },
},
```

When a single PostgreSQL primary is no longer enough for a multi-tenant App, Mistri routes every tenant's reads, transactional commands, jobs, and read replicas to that tenant's assigned shard using a lightweight shard directory.

## Declaring shard placement

- **Co-location groups (`sources.*.sharding.groups`):** Group tables that join or transact together inside one shard so every multi-table command stays a single-node ACID transaction.
- **Resource placement (`resources.*.placement`):** Mark tenant-owned tables `'sharded'` (referencing a co-location group) and shared reference tables `'global'`.
- **Static cross-shard verification:** `mistri check` flags cross-shard foreign keys, ungrouped joins, and invalid placement declarations before deployment.
- **Per-shard read replicas:** Each shard entry in the directory can declare its own read replicas so analytical and list reads scale independently per shard.

## Provisioning & operating shards

Provision the directory tables once on your control database, inspect shard distribution, generate rebalance plans, and migrate tenants online with zero cross-tenant leakage:

```sh
mistri shard provision --url "$SHARD_DIR_URL"
mistri shard status --url "$SHARD_DIR_URL"
mistri shard rebalance-plan --url "$SHARD_DIR_URL"
mistri shard move-tenant <tenant-id> --from shard-a --to shard-b --url "$SHARD_DIR_URL"
```

During `mistri shard move-tenant`, Mistri verifies row integrity across source and target shards, updates the directory lease atomically, and ensures in-flight requests never split across two shards.

## Verified tenant export & online import

Export a tenant's data into a portable, checksummed archive or restore a tenant directory cleanly in foreign-key topological order:

```sh
mistri tenant import --dir ./exports/acme --app . --db "$DATABASE_URL"
```

- **SHA-256 manifest verification:** Every exported table file is verified against its manifest digest before a single row is written.
- **FK-topological ordering:** Parent tables load ahead of child tables automatically so foreign-key constraints stay enforced throughout restore.
- **Sandbox cloning & promotion:** Use `mistri tenant clone <source> <sandbox>` to test schema or configuration changes safely, then preview diffs with `mistri tenant import <sandbox>`.

## Related

- [Tenant Apps](/docs/tenant-apps/): multi-tenant isolation, custom domains, and delegated administration.
- [Databases & engines](/docs/databases/): PostgreSQL, read replicas, PgBouncer, and supported adapters.
- [Data-integrity verification](/docs/data-integrity/): Jepsen & Elle strict-serializability and failover verification.
- [Command line](/docs/cli/): full `mistri shard` and `mistri tenant` CLI reference.
