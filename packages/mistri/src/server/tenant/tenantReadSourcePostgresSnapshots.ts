/**
 * PostgreSQL tenant read snapshot pool, catalog/epoch attestation, replica
 * fallback, pool renewal, and store-layout ledger extracted from
 * `tenantReadSource.ts`.
 */
import { TransactionOutcomeUnknown } from '@mistriwork/engine/adapters/adapter.js';
import type { PostgresAdapter, PostgresReadSnapshot } from '@mistriwork/engine/adapters/postgres.js';
import { ReplicaSet, ReplicaUnavailable, replicaFailure } from '@mistriwork/engine/adapters/replicas.js';
import { StatementStopped } from '@mistriwork/engine/adapters/statementControl.js';
import { assertScopeCatalog, captureScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
import { captureTenantData, denyTenant, denyTenantFor } from '@mistriwork/engine/server/evidence.js';
import { postgresCatalogDigestStatement } from '@mistriwork/engine/adapters/postgresCatalogDigest.js';
import { SCHEMA_EPOCH_TABLE, schemaEpochOf, schemaEpochStatement, schemaMoved } from '@mistriwork/engine/adapters/postgresSchemaEpoch.js';
import { SYSTEM_SCHEMAS } from '@mistriwork/engine/adapters/postgresCatalog.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { suspectsStores } from '@mistriwork/engine/adapters/postgresTransactionHandle.js';
import { tenantAdapter, tenantBackstop } from './tenantConnections.js';
import type { TenantOwnershipSnapshot } from './tenantOwnership.js';
import type { TenantStoreBinding } from './tenantStore.js';
import { assertPostgresTenantStore, attestedPostgresTenantStore } from './tenantStorePostgres.js';
import { attestPostgresTenantRelations, detectPostgresSchemaEpoch, postgresCatalogFingerprintOf } from './tenantPostgresCatalog.js';
import {
  refusedBefore,
  type PostgresLead as Lead,
  type PostgresReadFence as ReadFence,
  type PostgresStoreLedger as StoreLedger,
} from './tenantReadSourceShared.js';
import { fenceSqlFor } from './tenantReadSourcePostgresHelpers.js';

/* A whole snapshot begun under an attestation another has replaced since: asked again with the catalog attested. */
const MOVED: unique symbol = Symbol('moved');
/* A snapshot's route for what crosses tenants by design (openPostgresTenantReadSource's `snapshot`). */
export const OWNER: unique symbol = Symbol('owner');
/* Where a PostgreSQL snapshot reads: for a tenant, for none (`null`), or as the owner. */
export type Route = string | null | typeof OWNER;
export type WholeLock = 'all' | 'profile' | 'none';

/** A read snapshot as the PostgreSQL source hands it to its work: begun, where `fenced` says so, with
 * this evidence's fence read in the message that began it, its rows still on their way. */
export type Snapshot = PostgresReadSnapshot & {
  readonly fenced?: Readonly<{ fence: ReadFence; rows: Promise<readonly Record<string, unknown>[]>; ahead: boolean }>;
  /** The rows of the statement the snapshot was begun with (`on`'s `lead`), read once its catalog had stood. */
  readonly lead?: readonly Record<string, unknown>[];
  /** The rows of every statement it was begun with, in the order asked: `lead` is the first. */
  readonly leads?: readonly (readonly Record<string, unknown>[])[];
  /** For a fence that is the snapshot's whole question: the rows of the one statement asked beside it (`on`'s
   * `beside`), where the snapshot was begun on an attestation that stands. */
  readonly beside?: readonly Record<string, unknown>[];
  /** For a fenced snapshot asked ahead: the reader itself, for a reserved store's read (the inbox's), sent at once
   * behind the BEGIN still in flight and answered only once the catalog has stood. `client` waits to send. */
  readonly behind?: PgQuery;
  /** The reserved stores attested on this snapshot's database under the catalog attestation it began on, where one
   * stood (`on`): absent otherwise, and every store read attests in full. */
  readonly stores?: StoreLedger;
};

type Attesting = { readonly pool: PostgresAdapter; readonly done: Promise<void>; readonly settle: () => void };

/* Each database this source reads — the primary, and each replica — with
   the digest of its catalog as the last full attestation that passed
   there saw it, read in that attestation's own snapshot
   (adapters/postgresCatalogDigest.ts). Nothing a request says reaches it. */
export type PostgresReadTarget = {
  readonly url: string;
  reader: PostgresAdapter;
  attested?: string;
  checked?: number;
  /** Whether mistri.schema_epoch is provisioned and active on this target; avoids full pg_catalog scans every trust window. */
  epochStore?: boolean;
  readonly owner?: true;
  /* The snapshot reading the digest again now that the window has passed, on `pool`: settled once its
     attestation lands, or once that snapshot ends without one. */
  attesting?: Attesting;
};

export async function createPostgresReadSnapshots(deps: {
  readonly url: string;
  readonly owned: TenantOwnershipSnapshot;
  readonly owner: TenantStoreBinding;
  readonly pin: string;
  readonly ownerPin?: string;
  readonly pinProfile: string;
  readonly replicas: readonly string[];
  readonly trustFor: number;
}) {
  const { url, owned, owner, pin, pinProfile, replicas, trustFor } = deps;
  const ownerPin = deps.ownerPin ?? pin;
  /* Its readers pipeline: a snapshot's BEGIN, its membership and its read
     leave in one flight (`on`, below), where each was a round trip. */
  const reader = tenantAdapter(url, 'Private tenant reader');
  try {
    // The runtime schema stays in: the tenant store attested in this snapshot is in it, and a change there must move the digest.
    const digest = postgresCatalogDigestStatement(SYSTEM_SCHEMAS);
    const pinFor = (target: PostgresReadTarget) => (target.owner ? ownerPin : pin);
    const prologue = `${pin}; ${digest}`;
    const ownerPrologue = `${ownerPin}; ${digest}`;
    const epochSql = schemaEpochStatement();
    const epochPrologue = `${pin}; ${epochSql}`;
    const ownerEpochPrologue = `${ownerPin}; ${epochSql}`;
    let definitions: string | undefined;

    /* Lets every snapshot waiting on `target`'s attestation go: the one in flight has landed or ended. */
    const settled = (target: PostgresReadTarget, flight: Attesting | undefined = target.attesting) => {
      if (flight === undefined) return;
      if (target.attesting === flight) target.attesting = undefined;
      flight.settle();
    };
    /* The digest walks every catalog row of the database, and read in every
       snapshot it was most of the database's time under a tenant App (a field report,
       on a remote PostgreSQL: three quarters of all statement time, 27,458
       runs in the window its query insights covered). So an attestation that
       passed, or a digest that proved it still stood, stands for the snapshots
       begun within `trustFor` after it (tenantCatalogTrust, EPOCHLESS_TTL_MS unless a suite says
       otherwise), as the adapter's own catalog answers stand
       without the epoch store (postgresSchemaEpoch.ts): those snapshots take
       the LOCK alone, which still holds DDL off the pinned relations while they
       read, and the first one after the window reads the digest again. A
       statement that fails on a table or column that is not there forgets the
       attestation at once (schemaMoved). */
    const trusted = (target: PostgresReadTarget): string | undefined => {
      const at = target.checked,
        now = Date.now();
      return target.attested !== undefined && at !== undefined && now >= at && now - at < trustFor ? target.attested : undefined;
    };
    const primary: PostgresReadTarget = { url, reader };
    /* Under the backstop the description attests the pinned policy too, on every pool, the owner's included: what
       the runtime role is held to is the database's to say wherever it is read from. */
    const backstop = tenantBackstop(url);
    const security = backstop ? { rowSecurity: { role: backstop.role } } : {};
    const standbys = new ReplicaSet<PostgresReadTarget>(
      replicas.map((replica) => ({
        url: replica,
        reader: tenantAdapter(replica, 'Private tenant replica reader', true),
      })),
    );
    /* Returns the store handle this snapshot's membership reads go through:
       the store is attested here with the catalog, so they need not repeat it. */
    const assertCatalog = async (
      snapshot: PostgresReadSnapshot,
      target: PostgresReadTarget = primary,
      standing?: string,
      pool: PostgresAdapter = target.reader,
      usingEpoch = false,
    ): Promise<PgQuery> => {
      /* Begun with the LOCK alone, on an attestation that still stands: unless another snapshot has attested since,
         which reads the digest here, after the LOCK and before any other query, where the snapshot is taken. */
      if (standing !== undefined) {
        if (snapshot.prologue?.length !== 1) return denyTenant();
        if (target.attested === standing) return attestedPostgresTenantStore(snapshot.client);
      } else if (snapshot.prologue?.length !== 2) return denyTenant();
      let fingerprint: string;
      if (standing === undefined && usingEpoch) {
        const ep = schemaEpochOf(snapshot.prologue![1]);
        if (ep !== undefined) {
          fingerprint = `epoch:${ep}`;
        } else {
          if (target.reader === pool) target.epochStore = false;
          fingerprint = postgresCatalogFingerprintOf(await snapshot.client.query(digest));
        }
      } else {
        fingerprint = postgresCatalogFingerprintOf(standing === undefined ? snapshot.prologue![1] : await snapshot.client.query(digest));
      }
      if (fingerprint !== target.attested) {
        /* `owned` was captured and recursively frozen at construction. The
         * only fresh part of the former reconstructed ownership object is
         * this snapshot's physical catalog, so re-capturing its unchanged
         * ownership, logical schema and resource mapping is redundant.
         * Catalog authority omits display names, but PostgreSQL's qualified
         * physical identity is still an admission invariant: retain that
         * canonical-ID fence before comparing the complete authority catalog. */
        const actual = captureScopeCatalog(await snapshot.describe());
        if (actual.dialect !== 'postgres' || actual.tables.some((table) => !table.schema || table.id !== `${table.schema}.${table.name}`))
          return denyTenant();
        assertScopeCatalog(owned.physicalSchema, actual);
        // Catalog authority omits collations, indexes and triggers; pin the
        // description too, as the SQLite reader pins its CREATE text.
        const described = await attestPostgresTenantRelations(snapshot.client, owned, security);
        if (definitions !== undefined && described !== definitions) return denyTenant();
        await assertPostgresTenantStore(snapshot.client, owner);
        definitions ??= described;
        if (!usingEpoch && target.epochStore === undefined && target.reader === pool) {
          const detected = await detectPostgresSchemaEpoch(snapshot.client, epochSql);
          target.epochStore = detected !== undefined;
          if (detected !== undefined) fingerprint = detected;
        }
        /* Kept only for the pool it was read on: a snapshot that began on a
           pool since replaced (renew) does not hand its attestation to the
           new one, which attests in full. */
        if (target.reader === pool) target.attested = fingerprint;
      }
      if (target.reader === pool) {
        target.checked = Date.now();
        if (target.attesting?.pool === pool) settled(target);
      }
      return attestedPostgresTenantStore(snapshot.client);
    };

    // Construction must fail before publishing a capability, and close its
    // owned pool even when catalog or durable store evidence refuses.
    await reader.readSnapshot(
      async (snapshot) => {
        await assertCatalog(snapshot);
      },
      false,
      prologue,
      false,
      false,
      null,
    );
    // Asked once, at construction: row scopes inline on Postgres 12 and later (rowScope.ts).
    const style = await reader.scopeStyle();
    /* What crosses tenants by design — a public address resolved, the jobs' sweep, every tenant's names — reads on
       the owner's pool under the backstop, which the policy does not bind; on the primary alone, as a write's fence
       does. Attested in full on its first snapshot, as a renewed pool is. Opened once construction has stood. */
    const ownerTarget: PostgresReadTarget | undefined = backstop
      ? { url, reader: tenantAdapter(url, 'Private tenant owner reader', false, 'owner'), owner: true }
      : undefined;

    let closing = false;
    let closed: Promise<void> | undefined;
    const pending = new Set<Promise<void>>();
    const active = () => {
      if (closing) denyTenant('This tenant read source has closed.');
    };
    const close = (): Promise<void> => {
      if (!closed) {
        closing = true;
        closed = (async () => {
          await Promise.allSettled([...pending]);
          try {
            await Promise.all(
              [...standbys.pools.map((standby) => standby.reader), ...retired].map((standby) => standby.close().catch(() => {})),
            );
            await ownerTarget?.reader.close();
            await primary.reader.close();
          } catch {
            return denyTenant();
          }
        })();
      }
      return closed;
    };
    /* A snapshot whose ROLLBACK could not be sent lost its connection: the
       server has ended that transaction, and the client was discarded, not
       pooled. Its request is refused as the database's fault (503), and
       nothing else is. Until rc.1 this retired the whole source, so one
       connection a pooler, failover or idle timeout ended left every sign-in,
       read, stream, job and mail pass refused until a restart. Now the reader
       is replaced, as the writer reopens after an uncertain write
       (tenantWriterLifecycle.ts): a fresh adapter at the same URL, on the
       database's shared pool (tenantConnections.ts) — the lost connection was
       destroyed, not given back — its catalog attested in full again against
       the baseline the source opened with, and the old adapter closed once the
       snapshots still on it settle — closing it under them would turn their
       wait for a connection into a refusal too. A read-only transaction has no outcome to
       reconcile; what stays refused is the request that lost its answer. */
    const lent = new Map<PostgresAdapter, number>();
    const retired = new Set<PostgresAdapter>();
    const renew = (target: PostgresReadTarget, failed: PostgresAdapter) => {
      if (closing || target.reader !== failed) return;
      target.reader = target.owner
        ? tenantAdapter(target.url, 'Private tenant owner reader', false, 'owner')
        : tenantAdapter(target.url, target === primary ? 'Private tenant reader' : 'Private tenant replica reader', target !== primary);
      target.attested = target.checked = target.epochStore = undefined;
      if (lent.has(failed)) retired.add(failed);
      else void failed.close().catch(() => {});
    };
    /* A reserved store's layout — the inbox's, the record history's — attested the first time this source reads it
       and not again, as the adapter keeps its own (attestedStore, postgres.ts): described in full on every read, it
       was three round trips of the five each inbox read took (a field deployment's bell asked two on every page). A
       statement that fails the way a moved store fails one forgets them all, and the next read attests in full. */
    /* Kept per pool — the primary's and each replica's, and a renewed pool starts with none — and under the catalog
       fingerprint they were attested beside: the digest walks the runtime schema the stores live in, so a store
       whose layout changed, column names kept or not, moves it, and a replica that has not replayed a store's
       migration has a fingerprint of its own. Only a snapshot begun on a standing attestation reads with them. */
    const storeLedgers = new WeakMap<PostgresAdapter, { readonly fingerprint: string; readonly stores: Set<string> }>();
    const ledgerOf = (target: PostgresReadTarget, pool: PostgresAdapter, fingerprint: string): StoreLedger =>
      Object.freeze({
        has: (store: string) => {
          const kept = storeLedgers.get(pool);
          return target.reader === pool && target.attested === fingerprint && kept?.fingerprint === fingerprint && kept.stores.has(store);
        },
        keep: (store: string) => {
          if (target.reader !== pool || target.attested !== fingerprint) return;
          let kept = storeLedgers.get(pool);
          if (kept?.fingerprint !== fingerprint) storeLedgers.set(pool, (kept = { fingerprint, stores: new Set() }));
          kept.stores.add(store);
        },
        forget: () => void storeLedgers.delete(pool),
      });
    const attestedStore = async <T>(lease: Snapshot, store: string, read: (attested: boolean) => Promise<T>): Promise<T> => {
      const ledger = lease.stores;
      const attested = ledger?.has(store) === true;
      try {
        const result = await read(attested);
        if (!attested) ledger?.keep(store);
        return result;
      } catch (error) {
        if (suspectsStores(error)) ledger?.forget();
        throw error;
      }
    };
    const fenceSql = (fence: ReadFence): string => fenceSqlFor(owned, owner, fence);
    const on = async <T>(
      target: PostgresReadTarget,
      work: (snapshot: Snapshot) => Promise<T>,
      fence?: ReadFence,
      asked?: Lead,
      /* The fence's check is the snapshot's whole question (assertCurrent et al.): nothing else is read on it. */
      alone = false,
      /* What the row policy reads under the backstop (tenantConnections.ts): the tenant this snapshot is for, `null`
         where it reads no tenant's rows. Without a backstop nothing is sent for it. */
      tenant?: string | null,
      /* What this snapshot pins when the catalog attestation already stands and `question` answers the whole snapshot.
         Store-only membership/fence snapshots touch no business relation at all, avoiding full-app LOCK TABLE contention. */
      wholeLock: WholeLock = alone && fence !== undefined ? (fence.kind === 'public' ? 'profile' : 'none') : 'all',
      /* Asked in the message of a fence that is all the snapshot reads, after it, where the attestation stands
         (Snapshot.beside); not at all where it is due. */
      beside?: string,
    ): Promise<T> => {
      /* Once the window has passed, the first snapshot reads the digest again and the reads asked meanwhile wait for
         it, holding no connection, and begin on the attestation it leaves: a page's reads asked at once each read the
         digest — and, holding it ahead of their own statements, each paid a round trip more (a profile: every read
         of a page at the window's turn). What a snapshot begun after it may trust is what it was: an attestation made
         within the window, read in a snapshot of its own. One that ends without one leaves each to read its own. */
      const due = target.attesting;
      if (due !== undefined && due.pool === target.reader && trusted(target) === undefined) await due.done;
      const pool = target.reader;
      const standing = trusted(target);
      const targetPin = pinFor(target);
      const usingEpoch = standing === undefined && target.epochStore === true;
      const activePrologue = usingEpoch ? (target.owner ? ownerEpochPrologue : epochPrologue) : target.owner ? ownerPrologue : prologue;
      /* Where the snapshot carries a fence (tenant, platform, support, or public), its check rides in the
         message that begins it, after the LOCK (and the digest, where the attestation is due again), and the
         snapshot is handed over with that message still in flight (`ahead`), so the read leaves behind it:
         BEGIN, fence and read are one round trip where they were three or more. All of it is one snapshot, so
         the order they are read in changes nothing they say; and nothing is released before the BEGIN's answer
         has said the catalog stands — attested in full first, where its digest moved — and the fence holds. */
      const membership = fence === undefined ? undefined : fenceSql(fence);
      lent.set(pool, (lent.get(pool) ?? 0) + 1);
      let flight: Attesting | undefined;
      /* The ledger a chosen lead was chosen by: a statement of it that fails as a moved store fails one forgets them. */
      let chosenBy: StoreLedger | undefined;
      try {
        let leads: readonly string[] | undefined;
        if (typeof asked === 'function') {
          chosenBy = standing === undefined ? undefined : ledgerOf(target, pool, standing);
          leads = asked(chosenBy);
          if (!leads?.length) leads = undefined;
        } else if (asked !== undefined) leads = [asked];
        const lead = leads?.join('; ');
        if (standing === undefined && target.attesting === undefined) {
          let settle!: () => void;
          const done = new Promise<void>((resolve) => {
            settle = resolve;
          });
          flight = target.attesting = { pool, done, settle };
        }
        /* A fence that is the snapshot's whole question — an admission's, a release fence's — on an attestation
           that stands: BEGIN, optional LOCK, the fence and the COMMIT in one message (readSnapshot `whole`), one
           round trip where they were two or more. Its rows reach the work only once the BEGIN's answer has said
           the snapshot ran under the attestation it was asked on; another snapshot that attested a moved catalog
           since has it asked again as below, where the catalog is attested in full first. */
        const besides = alone && membership !== undefined && beside !== undefined;
        const question = membership !== undefined ? (alone ? (besides ? `${membership}; ${beside}` : membership) : undefined) : lead;
        if (question !== undefined && standing !== undefined) {
          const lockPrefix = wholeLock === 'none' ? undefined : wholeLock === 'profile' ? pinProfile : targetPin;
          const leadStart = lockPrefix === undefined ? 0 : 1;
          const answered = await pool.readSnapshot(
            async (lease): Promise<T | typeof MOVED> => {
              if (lease.prologue?.length !== leadStart + (membership !== undefined ? (besides ? 2 : 1) : leads!.length))
                return denyTenant();
              if (target.attested !== standing) return MOVED;
              const rows = lease.prologue[leadStart]!.rows;
              const result = await work(
                Object.freeze({
                  client: lease.client,
                  describe: lease.describe,
                  execute: lease.execute,
                  ...(membership !== undefined
                    ? {
                        fenced: Object.freeze({ fence: fence!, rows: Promise.resolve(rows), ahead: true }),
                        ...(besides ? { beside: lease.prologue[leadStart + 1]!.rows } : {}),
                      }
                    : { lead: rows, leads: lease.prologue.slice(leadStart).map((answer) => answer.rows) }),
                }),
              );
              active();
              return result;
            },
            false,
            lockPrefix === undefined ? question : `${lockPrefix}; ${question}`,
            false,
            true,
            tenant,
          );
          if (answered !== MOVED) return answered;
        }
        if (membership !== undefined)
          return await pool.readSnapshot(
            async (lease) => {
              const opened = lease.opened!.then(async (results) => {
                const begun = standing === undefined ? 2 : 1;
                if (results.length !== begun + 1) return denyTenant();
                const store = await assertCatalog(
                  Object.freeze({
                    client: lease.client,
                    prologue: results.slice(0, begun),
                    describe: lease.describe,
                    execute: lease.execute,
                  }),
                  target,
                  standing,
                  pool,
                  usingEpoch,
                );
                return { store, rows: results[begun]!.rows };
              });
              /* The work runs before this attestation lands: one that fails lets its waiters go at once rather
                 than when the work ends, which a work that waits on one of them would never do. */
              void opened.catch(() => settled(target, flight));
              const client: PgQuery = Object.freeze({
                query: ((...args: unknown[]) =>
                  opened.then(({ store }) => (store.query as (...values: unknown[]) => unknown)(...args))) as PgQuery['query'],
              });
              const result = await work(
                Object.freeze({
                  client,
                  describe: lease.describe,
                  execute: lease.execute,
                  ...(lease.finish ? { finish: lease.finish } : {}),
                  ...(standing === undefined
                    ? {}
                    : {
                        stores: ledgerOf(target, pool, standing),
                        behind: Object.freeze({
                          query: ((...args: unknown[]) => {
                            const sent = (lease.client.query as (...values: unknown[]) => Promise<unknown>)(...args);
                            void sent.catch(() => {});
                            return opened.then(() => sent);
                          }) as PgQuery['query'],
                        }),
                      }),
                  /* The read goes ahead only on an attestation that stands: one that is due may find the
                     catalog moved, and is made before anything is read that a moved catalog could fail. */
                  fenced: Object.freeze({ fence: fence!, rows: opened.then(({ rows }) => rows), ahead: standing !== undefined }),
                }),
              );
              active();
              return result;
            },
            false,
            `${standing === undefined ? activePrologue : targetPin}; ${membership}`,
            true,
            false,
            tenant,
          );
        /* A membership read that is the snapshot's whole reason (discovery's, an admission's) rides in the message
           that begins it, as a fence does above: one round trip where BEGIN and the read were two. Its rows
           reach the work only once the catalog — and the store with it — has stood. */
        if (lead !== undefined) {
          if (fence !== undefined) return denyTenant();
          return await pool.readSnapshot(
            async (lease) => {
              const begun = standing === undefined ? 2 : 1;
              if (lease.prologue?.length !== begun + leads!.length) return denyTenant();
              const store = await assertCatalog(
                Object.freeze({ ...lease, prologue: lease.prologue.slice(0, begun) }),
                target,
                standing,
                pool,
                usingEpoch,
              );
              const rows = lease.prologue[begun]!.rows;
              const result = await work(
                Object.freeze({
                  client: store,
                  describe: lease.describe,
                  execute: lease.execute,
                  lead: rows,
                  leads: lease.prologue.slice(begun).map((answer) => answer.rows),
                  ...(standing === undefined ? {} : { stores: ledgerOf(target, pool, standing) }),
                }),
              );
              active();
              return result;
            },
            false,
            `${standing === undefined ? activePrologue : targetPin}; ${lead}`,
            false,
            false,
            tenant,
          );
        }
        /* Any other snapshot on an attestation that stands is handed over with its BEGIN in flight (`ahead`), as a
           fenced snapshot is: its first statements leave behind it, one round trip where BEGIN and they were two, and no
           answer reaches the work before the BEGIN's has said the catalog stands. A tenant's names and addresses,
           asked as a member enters, are such snapshots. */
        if (standing !== undefined)
          return await pool.readSnapshot(
            async (lease) => {
              const opened = lease.opened!.then((results) =>
                assertCatalog(
                  Object.freeze({ client: lease.client, prologue: results, describe: lease.describe, execute: lease.execute }),
                  target,
                  standing,
                  pool,
                ),
              );
              void opened.catch(() => {});
              const held = <R>(sent: Promise<R>): Promise<R> => {
                void sent.catch(() => {});
                return opened.then(() => sent);
              };
              const result = await work(
                Object.freeze({
                  client: attestedPostgresTenantStore(
                    Object.freeze({
                      query: ((...args: unknown[]) =>
                        held((lease.client.query as (...values: unknown[]) => Promise<unknown>)(...args))) as PgQuery['query'],
                    }),
                  ),
                  describe: lease.describe,
                  execute: ((...args: unknown[]) =>
                    held((lease.execute as (...values: unknown[]) => Promise<unknown>)(...args))) as Snapshot['execute'],
                  stores: ledgerOf(target, pool, standing),
                }),
              );
              await opened;
              active();
              return result;
            },
            false,
            targetPin,
            true,
            false,
            tenant,
          );
        return await pool.readSnapshot(
          async (lease) => {
            const store = await assertCatalog(lease, target, standing, pool, usingEpoch);
            const result = await work(Object.freeze({ client: store, describe: lease.describe, execute: lease.execute }));
            active();
            return result;
          },
          false,
          activePrologue,
          false,
          false,
          tenant,
        );
      } catch (error) {
        if (usingEpoch) {
          const failure = error as { code?: unknown; message?: unknown };
          if ((failure.code === '42P01' || failure.code === '42501') && String(failure.message).includes(SCHEMA_EPOCH_TABLE)) {
            target.epochStore = false;
            target.attested = target.checked = undefined;
            return await on(target, work, fence, asked, alone, tenant, wholeLock, beside);
          }
        }
        if (schemaMoved(error)) target.attested = target.checked = undefined;
        if (chosenBy && suspectsStores(error)) chosenBy.forget();
        if (error instanceof TransactionOutcomeUnknown) renew(target, pool);
        throw error;
      } finally {
        settled(target, flight);
        const left = lent.get(pool)! - 1;
        if (left) lent.set(pool, left);
        else {
          lent.delete(pool);
          if (retired.delete(pool)) void pool.close().catch(() => {});
        }
      }
    };
    /* A replica's failure is never the answer: the primary decides. Only a
       stopped statement — the caller cancelled it — is not asked again. */
    const onReplica = async <T>(
      target: PostgresReadTarget,
      work: (snapshot: Snapshot) => Promise<T>,
      fence?: ReadFence,
      lead?: Lead,
      alone = false,
      tenant?: string | null,
      wholeLock?: WholeLock,
    ): Promise<T> => {
      try {
        return await on(target, work, fence, lead, alone, tenant, wholeLock);
      } catch (error) {
        if (error instanceof StatementStopped) throw error;
        // Uncertain, as the primary's can be: `on` replaced that pool, not the source.
        if (error instanceof TransactionOutcomeUnknown)
          throw new ReplicaUnavailable('down', 'The replica reader is uncertain.', { cause: error });
        throw new ReplicaUnavailable(replicaFailure(error) ?? 'retry', 'The replica could not answer this read.', { cause: error });
      }
    };
    /* `route`: the tenant the snapshot reads for, `null` for none, or OWNER for what crosses tenants by design, which
       under the backstop reads on the owner's pool, on the primary alone (tenantConnections.ts). Without a backstop
       OWNER is today's read with no tenant, and no tenant is ever sent. */
    const snapshot = async <T>(
      work: (snapshot: Snapshot) => Promise<T>,
      fence?: ReadFence,
      lead?: Lead,
      alone = false,
      route?: Route,
      wholeLock?: WholeLock,
      beside?: string,
    ): Promise<T> => {
      active();
      if (route === OWNER && ownerTarget) return on(ownerTarget, work, fence, lead, alone, null, wholeLock, beside);
      const tenant = route === OWNER ? null : route;
      return standbys.read(
        (target) => onReplica(target, work, fence, lead, alone, tenant, wholeLock),
        () => on(primary, work, fence, lead, alone, tenant, wholeLock, beside),
      );
    };
    /* `fence`: the realm evidence the work revalidates first, so the snapshot may read it as it begins. */
    const invoke = <A, R>(
      input: A,
      work: (captured: A, lease: Snapshot) => R | Promise<R>,
      fence?: (captured: A) => ReadFence,
      /* The statement the snapshot begins with, its rows the work's `lease.lead` (`on`). */
      lead?: (captured: A) => Lead,
      /* The fence is all the work reads (`on`'s `alone`). */
      alone = false,
      /* Where the snapshot reads (`snapshot`'s `route`). Left out, a backstop's adapter refuses before anything is sent. */
      route?: (captured: A) => Route,
      wholeLock?: WholeLock,
      /* A statement beside a fence that is all the work reads (`on`'s `beside`). Never a replica's to answer. */
      beside?: string,
    ): Promise<R> => {
      let value: A;
      try {
        active();
        value = captureTenantData(input);
      } catch (error) {
        return refusedBefore(error);
      }
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      pending.add(held);
      return (async () => {
        try {
          const result = await snapshot(
            async (lease) => work(value, lease),
            fence?.(value),
            lead?.(value),
            alone,
            route?.(value),
            wholeLock,
            beside,
          );
          active();
          return result;
        }
        // A refusal inside stays one; a database that failed to answer —
        // busy, gone, a statement that could not run — is a fault.
        catch (error) {
          return denyTenantFor(error);
        } finally {
          pending.delete(held);
          finish();
        }
      })();
    };

    const targetForRoute = (route: Route): PostgresReadTarget => (route === OWNER && ownerTarget ? ownerTarget : primary);

    return {
      style,
      ownerTarget,
      hasStandbys: () => standbys.pools.length > 0,
      active,
      close,
      trusted,
      attestedStore,
      invoke,
      targetForRoute,
    };
  } catch (error) {
    try {
      await reader.close();
    } catch {
      /* Construction never publishes its pool. */
    }
    throw error;
  }
}
