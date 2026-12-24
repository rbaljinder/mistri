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

<figure class="tw-diagram">
  <svg viewBox="0 0 680 112" role="img" aria-label="Online shard move lifecycle: backfill, short write fence, delta catch-up, SHA-256 checksum verification, atomic CAS flip">
    <rect x="8" y="20" width="122" height="72" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="69" y="50" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">1. Backfill</text>
    <text x="69" y="70" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="10">FK-ordered copy</text>
    <line x1="130" y1="56" x2="152" y2="56" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="152" y="20" width="122" height="72" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="213" y="50" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">2. Cutover Fence</text>
    <text x="213" y="70" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="10">CAS migrating</text>
    <line x1="274" y1="56" x2="296" y2="56" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="296" y="20" width="122" height="72" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="357" y="50" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">3. Delta + Hash</text>
    <text x="357" y="70" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="10">SHA-256 parity</text>
    <line x1="418" y1="56" x2="440" y2="56" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="440" y="20" width="112" height="72" rx="8" fill="none" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <text x="496" y="50" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">4. CAS Flip</text>
    <text x="496" y="70" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="10">Target active</text>
    <line x1="552" y1="56" x2="574" y2="56" stroke="var(--sl-color-accent)" stroke-width="1.5" />
    <rect x="574" y="20" width="98" height="72" rx="8" fill="none" stroke="var(--tw-line)" stroke-width="1.5" />
    <text x="623" y="50" text-anchor="middle" fill="var(--sl-color-white)" font-size="12" font-weight="600">5. Retire</text>
    <text x="623" y="70" text-anchor="middle" fill="var(--sl-color-gray-3)" font-size="10">Source cleanup</text>
  </svg>
  <figcaption>Online tenant cutover with compare-and-swap directory versioning, per-table SHA-256 checksums, and automatic rollback on mismatch.</figcaption>
</figure>

1. **Pre-flight & CAS fence:** Verifies source and target shards differ and target is `active`. Directory placement transitions check the expected placement `version` (compare-and-swap) so concurrent moves never race.
2. **Fenced or online backfill (`--mode fenced|online`):** Copies tenant rows in FK-topological order in batches (`--batch-size`, default `500`, max `5000`). In `--mode online`, initial backfill runs while the tenant remains writable, followed by a brief cutover fence and delta catch-up.
3. **Deterministic checksum verification (`--verify-checksums`):** Compares exact per-table row counts and canonical SHA-256 digests between source and target before flipping traffic.
4. **Atomic cutover, rollback & retirement (`--retire-source`):** Flips routing and directory lookups atomically to the target shard; if any check fails before the flip, Mistri cleans up target rows in reverse FK order and restores the source placement cleanly. After the flip the move stands: if retiring the source or releasing the fence then fails, the command says so and exits 1, and the tenant stays on the target.

For an App that [queues writes offline](/docs/pwa/), the move also takes the tenant's receipts of new records, so a record saved before the move and sent again after it is still saved once. The target shard needs the `insert-receipts` store: a tenant that has receipts is refused before anything is copied until `mistri migrate stores up --db <shard-url>` has been run there.

## Verified tenant export, restore & guarded erasure

Export a tenant into a canonical, checksummed archive (single JSON file or streaming directory via `--format dir`) for customer data portability, regional migration, or compliance audits—and verify, restore, or erase with a signed receipt:

```sh title="Terminal"
# Export every tenant-owned table in deterministic PK order with HMAC signature
export ARCHIVE_HMAC_KEY="$(openssl rand -hex 32)"
npx @mistriwork/mistri tenant export acme \
  --app . \
  --policy policy.ts \
  --out ./exports/acme.json \
  --sign-key-env ARCHIVE_HMAC_KEY

# Stream large tenants directly to a manifest + per-table NDJSON directory
npx @mistriwork/mistri tenant export acme \
  --app . \
  --policy policy.ts \
  --format dir \
  --out ./exports/acme-dir \
  --sign-key-env ARCHIVE_HMAC_KEY

# Verify every table SHA-256 digest, row count, root hash, and HMAC offline
npx @mistriwork/mistri tenant verify-archive ./exports/acme.json \
  --expect-tenant acme \
  --sign-key-env ARCHIVE_HMAC_KEY

# Restore a verified archive into SQLite or PostgreSQL in FK order
npx @mistriwork/mistri tenant import \
  --file ./exports/acme.json \
  --target "$TARGET_DB"

# Preview and execute guarded GDPR/offboarding erasure with a signed SHA-256 receipt
npx @mistriwork/mistri tenant erase acme \
  --app . \
  --policy policy.ts \
  --confirm acme \
  --dry-run
```

- **Zero cross-tenant leakage:** `tenant export` exports only tenant-owned tables scoped to `<tenant>`; platform-owned and global tables are never included.
- **A restore writes over nothing:** the target may already hold rows, other tenants' among them. If one has a key of the archive's (or a value only one row may have) and is not that same row, `tenant import` names it and writes nothing. Rows that are already there exactly as archived count as restored, so an import may be run again. To put a tenant back over its own changed rows, erase it there first with `tenant erase`.
- **Nothing saved twice after a restore:** for an App that [queues writes offline](/docs/pwa/), the archive also carries the tenant's receipts of new records (as `__mistri_insert_receipts`: the account that sent each, a hash of the request, and the record's key), so a record saved before the export and sent again after `tenant import` is still saved once. The target needs the `insert-receipts` store: an archive with receipts from the last thirty days is refused, with nothing written, until `mistri migrate stores up` has been run there. An export of only some tables carries none.
- **Saved views go with the tenant:** the archive also carries the views its members saved (as `__mistri_saved_views`: the account, the list, and each view's name and search). `tenant import` restores them where the target has the `saved-views` store, and says how many it left out where it has not.
- **Guarded erasure:** `tenant erase` refuses to run unless `--confirm <tenant>` matches and the tenant is already suspended/archived (unless `--force` is passed), deletes rows in reverse FK order, and with them the receipts of its new records and the views its members saved (every App's in that database), and emits a deterministic SHA-256 erasure receipt (optionally HMAC-signed via `--sign-key-env`).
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
