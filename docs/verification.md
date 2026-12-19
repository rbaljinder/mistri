# What to verify before deploying an App

Start with a disposable database and synthetic records. Each link below names
a reproducible test. Check the run for skips before counting an engine as tested.
The [source guide](../site/src/content/docs/docs/sources.md) describes the
product boundaries. An adapter that reads an existing table does not necessarily
provide Mistri's internal stores.

## Database evidence by operation

| Operation | SQLite file | PostgreSQL service | Other engines |
| --- | --- | --- | --- |
| Store creation and repeat migration | [App stores](../test/migrate-app-stores.test.ts) | [Journal migration](../test/postgres-command-journal.test.ts) | Internal stores require SQLite or PostgreSQL. |
| Tenant metadata and ownership | [Tenant store](../test/tenant-store.test.ts) | [Tenant store](../test/postgres-tenant-store.test.ts) | No equivalent tenant store in this matrix. |
| Verified command and rollback | [Final owner check](../test/sqlite-verified-command-transaction.test.ts) | [Final owner check](../test/postgres-verified-command-transaction.test.ts) | [Live MySQL](../test/live-adapters.ts) covers adapter updates, stale writes and rollback. ClickHouse refuses writes. |
| Receipt recovery | [Journal](../test/sqlite-command-receipt-recovery.test.ts) | [Journal](../test/postgres-command-receipt-recovery.test.ts) | No receipt coverage claimed. |
| Scoped reads and writes | [Tenant API](../test/tenant-api-owner.test.ts) | [Tenant API](../test/tenant-api-owner.test.ts) | [Live ClickHouse](../test/live-adapters.ts) covers parameter binding and UInt64 precision. It does not exercise tenant policy. |
| Workflow recovery and retries | [Engine](../test/workflow-engine.test.ts) | [Engine](../test/workflow-engine.test.ts) | External providers still need deduplication. |

[Dialect tests](../test/multi-dialect-adapters.test.ts) include compiler and
mock cases. The optional DuckDB cases use local files. Run MySQL and ClickHouse
separately with the [contributor instructions](../CONTRIBUTING.md). A MySQL
pass alone says nothing about a specific MariaDB or SQL Server installation.
Keep atomic work on one connection and one shard.

Use a disposable PostgreSQL server whose test role can create databases.
The runner uses TABLEWALK_TEST_PG for live variants. Never point it at an
application database.

```sh
: "${TABLEWALK_TEST_PG:?Set a disposable PostgreSQL test URL}"
export TABLEWALK_TEST_PG
node scripts/test-node.mjs test/migrate-app-stores.test.ts test/postgres-command-journal.test.ts \
  test/tenant-store.test.ts test/postgres-tenant-store.test.ts test/tenant-api-owner.test.ts \
  test/sqlite-verified-command-transaction.test.ts test/postgres-verified-command-transaction.test.ts \
  test/sqlite-command-receipt-recovery.test.ts test/postgres-command-receipt-recovery.test.ts \
  test/workflow-engine.test.ts
```

## Isolation and provider access

Set up two organizations, one user in both, another in only one and an
operator. Compare the same record through the page, search, export, API,
MCP, jobs and support session. Revoke membership while a session is open.
Assert the next member operation is refused and that no row, secret field
or side effect crossed the boundary. Check background operations against their
own service grants. An event already committed can outlive the member who
emitted it. Test support reads with a failing audit ledger too.

```sh
node scripts/test-node.mjs test/tenant-auth-http.test.ts test/app-api-row-policy.test.ts \
  test/tenant-api-owner.test.ts test/tenant-jobs.test.ts test/tenant-support-read-http.test.ts \
  test/wave-3-v112-tenant-data-export.test.ts test/tenant-assistant.test.ts test/assistant-proposals.test.ts
```

These suites use different fixtures. Repeat the checks against your own roles.
The assistant tests inspect scripted provider calls across the whole turn and
verify that revocation stops new calls. Before connecting a live provider,
inventory the permitted fields and tools, retention and training terms, and
the commands that require human confirmation. Recheck after changing models.

## Recovery drill

```sh
node scripts/test-node.mjs test/loaner-desk-recovery.test.ts test/loaner-desk.test.ts test/command-file-read.test.ts \
  test/tenant-support-audit-store.test.ts test/workflow-engine.test.ts test/event-redrive.test.ts test/jobs-run.test.ts
```

The [Loaner Desk recovery drill](../test/loaner-desk-recovery.test.ts) stops
writers and copies three SQLite files at one checkpoint. It removes the source
workspace, signs in with the restored staff account and replays the original
checkout. It checks the receipt, command audit and a synthetic attachment
byte for byte. A waiting workflow resumes through a signed kiosk callback.
Repeating the event and delivery must leave one return and two receipts in
total. The workflow runs in the test driver with a persistent store.

With `TABLEWALK_TEST_PG` set, the same suite also uses `pg_dump` and
`pg_restore` to recover Loaner Desk on PostgreSQL. Use client tools matching
the server major version on PATH or set `PG_DUMP` and `PG_RESTORE` to the
executables. The test creates its own databases. It stops writers before
dumping the business and authentication databases separately, removes both
source databases, and restores to new names in a fresh workspace. It signs
in as the restored staff member and checks replay, audit rows, attachment
bytes and the pending return. The attachment is a database row. Bucket
versioning and online point-in-time recovery need their own rehearsal.

The [job restart drill](../test/jobs-run.test.ts) exits a disposable CLI
worker after the command commits and before it records success. A fresh
process waits out the lease and recovers the original receipt. Check for
one business write per job, including the separate missed schedule slot.
This covers SQLite and, with `TABLEWALK_TEST_PG`, PostgreSQL. External
receivers must still deduplicate deliveries.

Separate tests exercise the attachment API and a support audit archive. For
a deployment, agree on maximum recovery time and data loss, then rehearse
a coordinated restore with your own stores and keys.

1. Record a last known good transaction and a pending job. Quiesce writers
   and deliveries. Capture a consistent database backup, internal stores,
   the corresponding bucket object versions, runtime version and secret
   references. Use the SQLite backup API for open databases.
2. Restore to isolated infrastructure with outbound deliveries disabled.
   Restore service credentials from the secret manager. Check sign-in, both
   organizations, receipt replay, attachment hashes, pending jobs and the
   audit chain. Compare restored state with the checkpoint.

The automated [bucket restore drill](../test/bucket-restore-drill.test.ts) rehearses a coordinated database + S3 object-version restore against a SigV4-checked in-process bucket: it proves `mistri migrate files sweep` pauses without deleting objects when `ListObjectsV2` omits a referenced key, `mistri migrate files verify` catches missing keys and SHA-256 mismatches, and both succeed once matching bucket object versions are restored.
3. Resume deliveries against a test receiver. Redrive one interrupted job,
   repeat its callback and verify one business effect. Keep receipts for the
   entire retry window. Record elapsed time and the newest recovered commit.
4. For a change of primary audit key, retain the provisioning and prior
   signing keys in `MISTRI_AUDIT_KEY_PREVIOUS`. Verify both old and new
   sessions and check that the failure list is empty. To retire the old keys
   from the running system, end active sessions and retain the verified
   archive and separately protected old key. Verify the archive under that
   key, provision a fresh store under the new key, and verify both histories.
   These chains are independent. See [key management](../site/src/content/docs/docs/build-and-deploy.md).

## Restore a single tenant into an isolated App

```sh
node scripts/test-node.mjs test/tenant-archive-recovery.test.ts test/wave-3-v112-tenant-data-export.test.ts
```

The [restore drill](../test/tenant-archive-recovery.test.ts) exports one tenant
from SQLite and provisions a separate running App on SQLite and, with
`TABLEWALK_TEST_PG`, PostgreSQL. It checks the signed inventory after a round
trip, including binary data and a 64-bit integer. It also checks that a
broken relationship rolls back the import, the neighboring tenant stays
intact, and a support read produces a verifiable audit entry.

For your own App, provision the destination schema and memberships separately.
Verify the archive with `mistri tenant verify-archive archive.json --sign-key-env ARCHIVE_KEY`.
Without a trusted key, checksum verification alone cannot authenticate the
source. Match the App, tenant, and expected tables before applying your
App's typed inserts in dependency order inside one transaction. Use an
empty destination for the selected tenant. Re-export and compare the table
digests before admitting traffic.

Compare the original and the fresh export offline. Use the App and tenant IDs you expect to restore.

```sh
mistri tenant verify-archive archive.json --against restored.json --expect-app desk --expect-tenant north --sign-key-env ARCHIVE_KEY --json
```

With a key, both signatures must verify. During rotation, add `--previous-sign-key-env OLD_ARCHIVE_KEY`. Without either key, `signatureVerified` is false and the comparison covers checksums alone. Export times may differ. A change to table membership, row count or content returns exit 1 and a table summary without record values.

The collector uses one snapshot for SQLite and PostgreSQL URLs. When
supplying a PostgreSQL query handle, use a single client in a read-only
repeatable-read transaction. Keep external file objects and historical
audit records in separate backups. This drill covers inline attachments
and new audit entries. It does not transfer accounts, grants, or audit history.

## Release gates

Run `node scripts/test-node.mjs test/deploy-cloudrun.test.ts test/deploy-ecs.test.ts test/deploy-container-contract.test.ts`.
The local tests cover process shutdown and simulated provider responses,
including HTTP 200 with a stale build. Keep cloud targets in Preview until
a live run in a disposable project records the revision, build and deployment
IDs, readiness, failed rollout, rollback to a compatible revision and teardown.
Verify the previous fingerprint after rollback. A code rollback cannot undo
a store migration. Never publish credentials with trial results.

Use [Chirper](../benchmarks/chirper/README.md) for latency and
[the trial sheet](../benchmarks/productivity/README.md) for developer and
agent studies. Report environment limits, failed trials and remaining gaps.

### Rehearse the npm package check

From the repository root, run the same package check as CI and release
preflight. The commands build and inspect local packages without publishing.

```sh
npm run build
report=$(mktemp)
npm pack --workspaces --dry-run --json > "$report"
node scripts/check-tarballs.mjs "$report"
```

Each workspace must appear once at its declared version. The check compares
the files npm selected with the published entry points, including conditional
exports, type declarations and CLI binaries. Wildcard targets need at least
one matching file. The separate install check in `scripts/prove-exports.mjs`
exercises module resolution from a consumer project.
