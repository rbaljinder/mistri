---
title: Horizontal sharding & portability
description: Scale multi-tenant PostgreSQL Apps horizontally across shards, declare co-location groups and resource placement, rebalance tenants online, and export or restore verified tenant archives.
keywords: [sharding, postgres, horizontal scaling, tenant import, tenant export, shard move, placement, rebalance, portability]
---

When a single PostgreSQL primary reaches write, storage, or noisy-neighbor limits, Mistri routes every tenant's reads, transactional commands, background jobs, and per-shard read replicas to that tenant's assigned PostgreSQL shard through a lightweight shard directory—without rewriting your views, commands, or policies.

```ts title="app.ts"
import { defineApp, listView } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'billing-cloud',
  name: 'Billing Cloud',
  auth: {
    rows: 'tenant',
    tenancy: { label: 'Tenant', platform: { label: 'Platform' } },
    roles: {
      owner: { label: 'Owner', realm: 'tenant', read: ['plan', 'account', 'invoice'], write: ['account', 'invoice'] },
      ops: { label: 'Ops', realm: 'platform', read: ['plan', 'account', 'invoice', 'system_audit'] },
    },
  },
  sources: {
    main: {
      connection: 'main',
      default: true,
      sharding: {
        buckets: 256,
        groups: {
          tenant_core: { strategy: 'directory', keyType: 'text' },
        },
      },
    },
  },
  resources: {
    plan: {
      owner: 'global',
      placement: { kind: 'reference', writable: false },
    },
    account: {
      owner: 'tenant',
      access: 'write',
      placement: {
        kind: 'sharded',
        group: 'tenant_core',
        key: 'tenant_id',
        id: 'vbucket-ulid',
        scatter: 'refuse',
      },
    },
    invoice: {
      owner: 'tenant',
      access: 'write',
      placement: {
        kind: 'sharded',
        group: 'tenant_core',
        key: 'tenant_id',
        id: 'vbucket-ulid',
        scatter: 'refuse',
      },
    },
    system_audit: {
      owner: 'platform',
      placement: { kind: 'unsharded' },
    },
  },
  views: {
    invoices: listView('Invoices', 'invoice', {
      realm: 'tenant',
      show: ['account_id', 'total', 'status', 'due_on'],
    }),
    audit: listView('System audit', 'system_audit', {
      realm: 'platform',
      show: ['action', 'created_at'],
    }),
  },
  nav: ['invoices', 'audit'],
  home: [{ roles: ['ops'], view: 'audit' }, { view: 'invoices' }],
});
```

## Declaring shard topology & resource placement

Mistri splits sharding configuration into two explicit declarations so `mistri check` can prove every join, foreign key, and multi-table command stays single-shard before deployment.

### 1. Source co-location groups (`sources.*.sharding`)

| Option | Values | Purpose |
| --- | --- | --- |
| `buckets` | `1`–`4096` (e.g. `256`) | Virtual bucket space used by hash/directory routing and rebalance planning |
| `groups.<name>.strategy` | `'directory' \| 'hash' \| 'range' \| 'list'` | How shard keys map to physical shards (`'directory'` supports online per-tenant moves) |
| `groups.<name>.keyType` | `'text' \| 'uuid' \| 'bigint' \| 'int'` | Exact SQL type of the shard key column across every table in the group |

### 2. Per-resource placement (`resources.*.placement`)

| Placement `kind` | Options | Semantics |
| --- | --- | --- |
| `'sharded'` | `group`, `key`, `id?`, `scatter?` | Rows live on the shard assigned to `key` inside `group`. All tables in the same `group` co-locate on the same physical shard so joins and transactions stay ACID. |
| `'reference'` | `writable?: false` | Small, read-only lookup tables (`plan`, `currency`, `country`) replicated to every shard so sharded queries can join them locally. |
| `'unsharded'` | *(none)* | Control-plane or platform-wide tables kept on the primary/control database only. |

#### Sharded ID & cross-shard query policies

- **`id` strategy (`'vbucket-ulid' | 'vbucket-int64' | 'composite' | 'directory'`):** Embeds routing metadata in primary keys (for example `vbucket-ulid` or `vbucket-int64`) or resolves via the directory so direct record lookups (`/invoices/:id`) route in one hop without fanning out across shards.
- **`scatter` policy (`'refuse' | 'bounded' | 'allow'`):** Controls what happens if a query omits the shard key. Default to `'refuse'` in production multi-tenant Apps so an accidental cross-shard full-cluster scan is rejected immediately instead of saturating every shard.

## Static co-location verification (`mistri check`)

Before code reaches production, `mistri check` validates your schema and App declarations against the placement model:

- **Allowed:** Foreign keys and joins between two `'sharded'` tables in the **same `group`** sharing the same shard key; joins from a `'sharded'` table to a `'reference'` table; single-shard commands touching multiple tables in one `group`.
- **Refused at check time:** Foreign keys crossing two different shard groups, a `'sharded'` table referencing an `'unsharded'` table across shards, or a transactional command attempting to write to both an `'unsharded'` table and a `'sharded'` table in one local database transaction.

## Provisioning & operating shards

Provision the directory tables once on your control PostgreSQL database, inspect tenant distribution across shards, preview a non-destructive rebalance plan, and execute an online tenant move:

```sh title="Terminal"
# 1. Provision the shard routing directory schema
npx @mistriwork/mistri shard provision \
  --url "$SHARD_DIR_URL" \
  --strategy directory \
  --buckets 256

# 2. Inspect live shard membership, status, and tenant counts
npx @mistriwork/mistri shard status --url "$SHARD_DIR_URL"

# 3. Compute a deterministic, read-only rebalance plan toward a new shard
npx @mistriwork/mistri shard rebalance-plan \
  --url "$SHARD_DIR_URL" \
  --target-shard shard-c

# 4. Preview a single-tenant move with zero mutations
npx @mistriwork/mistri shard move \
  --tenant acme \
  --to shard-c \
  --url "$SHARD_DIR_URL" \
  --dry-run

# 5. Execute the online tenant move
npx @mistriwork/mistri shard move \
  --tenant acme \
  --to shard-c \
  --url "$SHARD_DIR_URL" \
  --batch-size 500
```

### How `mistri shard move` prevents split-brain & data loss

1. **Pre-flight validation:** Verifies source and target shards differ and the target shard is `active` in the shard directory.
2. **FK-topological discovery:** Discovers every tenant-scoped table and orders parent tables before child tables (and self-referencing rows parents-first).
3. **Write fence:** Marks the tenant `migrating` in `ShardDirectory` and acquires the write fence so in-flight mutations never split across two shards.
4. **Transactional batched copy & verification:** Copies all tenant rows into the target shard inside one transaction in batches (`--batch-size`, default `500`, max `5000`), then verifies exact per-table row counts between source and target.
5. **Atomic lease flip & rollback safety:** Flips directory routing atomically to the target shard. If any copy, count check, or commit fails, Mistri deletes copied target rows in reverse FK order and restores the source placement cleanly.

## Verified tenant export, offline verification & restore

Export a tenant into a canonical, checksummed archive for customer data portability, regional migration, or compliance audits—and verify it offline before restoring:

```sh title="Terminal"
# Export every tenant-owned table in deterministic PK order with HMAC signature
export ARCHIVE_HMAC_KEY="$(openssl rand -hex 32)"
npx @mistriwork/mistri tenant export acme \
  --app . \
  --policy policy.ts \
  --out ./exports/acme.json \
  --sign-key-env ARCHIVE_HMAC_KEY

# Verify every table SHA-256 digest, row count, root hash, and HMAC offline
npx @mistriwork/mistri tenant verify-archive ./exports/acme.json \
  --expect-tenant acme \
  --sign-key-env ARCHIVE_HMAC_KEY

# Restore a verified archive directory or file into a target database in FK order
npx @mistriwork/mistri tenant import \
  --file ./exports/acme.json \
  --target "$TARGET_DB"
```

- **Zero cross-tenant leakage:** `tenant export` exports only tenant-owned tables scoped to `<tenant>`; platform-owned and global tables are never included.
- **Key rotation support:** Pass `--previous-sign-key-env` to `tenant verify-archive` when verifying historical archives signed before a key rotation, or `--against <restored.json>` to compare pre- and post-restore archives ignoring timestamps.
- **Safe sandboxes:** Clone a tenant into an isolated sandbox with `mistri tenant clone <source> <sandbox> --app . --policy policy.ts`, test schema or time-dependent flows with `mistri tenant clock`, and preview promotion diffs via `mistri tenant import <sandbox>`.

## Common mistakes

- **Leaving `scatter: 'allow'` on high-cardinality tenant tables:** One missing tenant filter in a custom query will fan out across every shard. Keep `scatter: 'refuse'` and require explicit tenant context.
- **Skipping `--dry-run` before large tenant moves:** Always run `mistri shard move --tenant <id> --to <shard> --dry-run --json` first to inspect table ordering and row counts before acquiring the write fence.
- **Putting shared reference catalogs into `'sharded'` groups:** Global pricing plans, tax tables, or feature catalogs belong in `placement: { kind: 'reference', writable: false }`, not duplicated manually across tenant rows.

## Related

- [Tenant Apps](/docs/tenant-apps/): multi-tenant isolation, custom domains, and delegated administration.
- [Databases & engines](/docs/databases/): PostgreSQL, read replicas, PgBouncer, and supported adapters.
- [Data-integrity verification](/docs/data-integrity/): Jepsen & Elle strict-serializability and failover verification.
- [Command line](/docs/cli/): full `mistri shard` and `mistri tenant` CLI reference.
