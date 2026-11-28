import { postgresSandboxSession, sandboxAmongStatement, sandboxRows, sandboxStorePresent } from './tenantSandboxStore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { TransactionOutcomeUnknown, type ScopedReads } from '@mistriwork/engine/adapters/adapter.js';
import type { PostgresAdapter, PostgresReadSnapshot } from '@mistriwork/engine/adapters/postgres.js';
import { tenantAdapter, tenantBackstop } from './tenantConnections.js';
import {
  MAX_REPLICAS,
  primaryReads,
  ReplicaSet,
  ReplicaUnavailable,
  replicaFailure,
  replicaReadWanted,
} from '@mistriwork/engine/adapters/replicas.js';
import { StatementStopped } from '@mistriwork/engine/adapters/statementControl.js';
import { createScopedReads } from '@mistriwork/engine/adapters/scoped/scopedReads.js';
import { assertScopeCatalog, captureScopeCatalog, isFixedScopeCatalog, mapScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
import { isRowScopeSnapshot, snapshotRowScope, type RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { mapAppScopedReads } from '../app/appResources.js';
import { captureTenantData, denyTenant, denyTenantFor, TenantContextError } from '@mistriwork/engine/server/evidence.js';
import {
  parseTenantSelector,
  type TenantMembershipEvidence,
  type TenantMembershipLookup,
  type TenantMembershipRecord,
} from './tenantMembership.js';
import { captureTenantOwnership, type TenantOwnershipSnapshot } from './tenantOwnership.js';
import type { PlatformMembershipEvidence, PlatformMembershipLookup, PlatformMembershipRecord } from './tenantPlatform.js';
import { assertServiceReadCurrent, captureServiceEvidence, composeServiceScope, type TenantServiceEvidence } from './tenantServiceModel.js';
import { AppAccessDenied } from '../app/appAccess.js';
import { composePlatformReadScope, composePublicReadScope, composeTenantReadScope, physicalRowScope } from './tenantReadScope.js';
import {
  assertPublicResolved,
  capturePublicEvidence,
  capturePublicLookup,
  intakeVisitor,
  publicLookupOf,
  publicResolution,
  publicTenantOf,
  type TenantPublicEvidence,
  type TenantPublicLookup,
  type TenantPublicResolution,
} from './tenantPublicRead.js';
import { assertSupportEvidenceObserved, supportAsMember } from './tenantSupportMembership.js';
import type { SupportMembershipEvidence } from './tenantSupportLease.js';
import {
  observePostgresSupportMembership,
  postgresSupportMembershipRows,
  postgresSupportMembershipStatement,
} from './tenantSupportMembershipPostgres.js';
import { postgresTenantLocator, registerTenantSourceIdentity } from './tenantSourceIdentity.js';
import { type TenantMembershipListLookup, type TenantStoreBinding } from './tenantStore.js';
import {
  assertPostgresPlatformMembershipRows,
  assertPostgresPlatformMembershipSnapshot,
  assertPostgresTenantMembershipRows,
  assertPostgresTenantMembershipSnapshot,
  assertPostgresTenantStore,
  attestedPostgresTenantStore,
  postgresPlatformMembershipEvidenceStatement,
  postgresTenantMembershipLookupRows,
  postgresPlatformMembershipRows,
  postgresPlatformMembershipStatement,
  postgresTenantMembershipLookupStatement,
  postgresTenantMembershipsRows,
  postgresTenantMembershipsStatement,
  postgresTenantMembershipStatement,
  readPostgresActiveTenants,
  readPostgresIntakeAnchor,
  readPostgresIntakeAnchors,
} from './tenantStorePostgres.js';
import {
  attestPostgresTenantRelations,
  pinPostgresTenantRelationsStatement,
  postgresCatalogFingerprintOf,
  tenantCatalogTrust,
} from './tenantPostgresCatalog.js';
import { postgresCatalogDigestStatement } from '@mistriwork/engine/adapters/postgresCatalogDigest.js';
import { SCHEMA_EPOCH_TABLE, schemaEpochOf, schemaEpochStatement, schemaMoved } from '@mistriwork/engine/adapters/postgresSchemaEpoch.js';
import { SYSTEM_SCHEMAS } from '@mistriwork/engine/adapters/postgresCatalog.js';
import { pipelinesAs, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { suspectsStores } from '@mistriwork/engine/adapters/postgresTransactionHandle.js';
import {
  captureAddressesLookup,
  captureIntakeEvidence,
  captureIntakeLookup,
  captureIntakeTenantLookup,
  heldAddress,
  intakeAddressQuery,
  intakePlace,
  intakeTenantOf,
  tenantOwnAddress,
  tenantOwnAddressesStatement,
  ownAddressResolution,
  literal,
  type TenantAddresses,
  type TenantAddressesLookup,
  type TenantProfileLookup,
  captureProfileLookup,
  heldProfile,
  type ActiveTenant,
  type ActiveTenantsQuery,
  readActiveWith,
  tenantProfileQuery,
  tenantProfileStatement,
  type TenantIntakeEvidence,
  type TenantIntakeLookup,
  type TenantIntakeTenantLookup,
} from './tenantIntakeModel.js';
import type { TenantValue } from '@mistriwork/engine/shared/queryOperands.js';
import type { AppDef } from '../../shared/app.js';
import { PLATFORM_TENANT_ID } from './tenantPlatform.js';
import { findPostgresLink, readPostgresLink } from '../../adapters/commands/commandLinks.js';
import {
  assertLinkReadCurrent,
  assertLinkRowCurrent,
  captureLinkEvidence,
  captureLinkLookup,
  composeLinkScope,
  linkResolution,
  type TenantLinkEvidence,
  type TenantLinkLookup,
} from './tenantLinkModel.js';
import { dueTimersPlan, type DueTimersQuery } from './tenantDueTimers.js';
import { tenantNamesOf, tenantNamesQuery, tenantNamesStatement } from './tenantNames.js';
import { postgresTenantHostOps } from './tenantHostStore.js';
import {
  assertActivityQuery,
  assertHistoryQuery,
  type RecordActivityQuery,
  type RecordHistoryQuery,
} from '../../adapters/history/recordHistory.js';
import { readPostgresRecordActivity, readPostgresRecordHistory } from '../../adapters/history/postgresRecordHistory.js';
import { assertInboxQuery, type InboxQuery } from '../../adapters/inbox/inbox.js';

import {
  assertBrandingLogoQuery,
  assertBrandingQuery,
  type BrandingLogoQuery,
  type BrandingQuery,
} from '../../adapters/branding/branding.js';
import { readPostgresBranding, readPostgresBrandingLogo } from '../../adapters/branding/postgresBranding.js';
import { postgresInboxMail, readPostgresInbox } from '../../adapters/inbox/postgresInbox.js';
import { TENANT_TABLES } from './tenantStoreContract.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import {
  type EmailSwitchQuery,
  assertEmailSwitchQuery,
  sandboxLookup,
  intakeResolution,
  intakeResolutionByTenant,
  type TenantNamesLookup,
  type TenantMarks,
  type TenantMarksLookup,
  namesLookup,
  sources,
  refusedBefore,
  readBatch,
  type TenantReadSource,
} from './tenantReadSourceShared.js';
export { advisoryRecords, captureTenantReadSource, type TenantReadSource } from './tenantReadSourceShared.js';
export { openSqliteTenantReadSource } from './tenantReadSourceSqlite.js';

/** Internal realm-aware fencing hooks for PostgreSQL read sources (platform, support, public, and fenced advisory batches). */
interface TenantRealmFencing {
  togetherPlatform<T>(evidence: PlatformMembershipEvidence, work: () => Promise<T>): Promise<T>;
  togetherFencedPlatform<T>(
    evidence: PlatformMembershipEvidence,
    work: () => Promise<T>,
    options?: { readonly lastWave?: boolean },
  ): Promise<{ value: T; fenced: boolean }>;
  togetherFencedSupport<T>(
    evidence: SupportMembershipEvidence,
    work: () => Promise<T>,
    options?: { readonly lastWave?: boolean },
  ): Promise<{ value: T; fenced: boolean }>;
  togetherFencedPublic<T>(
    evidence: TenantPublicEvidence,
    work: () => Promise<T>,
    options?: { readonly lastWave?: boolean },
  ): Promise<{ value: T; fenced: boolean }>;
  withReadsFenced<T>(
    evidence: TenantMembershipEvidence,
    rows: RowScope,
    work: (reads: ScopedReads) => T | Promise<T>,
    options?: { readonly lastWave?: boolean },
  ): Promise<{ value: T; fenced: boolean }>;
  withPlatformReadsFenced<T>(
    evidence: PlatformMembershipEvidence,
    rows: RowScope,
    work: (reads: ScopedReads) => T | Promise<T>,
    options?: { readonly lastWave?: boolean },
  ): Promise<{ value: T; fenced: boolean }>;
  readDiscoveryWithMarks?(
    lookup: TenantMembershipListLookup,
    platform: PlatformMembershipLookup | undefined,
    marks: TenantMarksLookup,
  ): Promise<{
    readonly memberships: readonly TenantMembershipRecord[];
    readonly platform?: PlatformMembershipRecord | null;
    readonly marks?: TenantMarks;
  }>;
  lastWave(): void;
}
const realmFencings = new WeakMap<TenantReadSource, TenantRealmFencing>();
export const tenantRealmFencingOf = (source: TenantReadSource): TenantRealmFencing | undefined => realmFencings.get(source);

type ReadFence =
  | { readonly kind: 'tenant'; readonly evidence: TenantMembershipEvidence }
  | { readonly kind: 'platform'; readonly evidence: PlatformMembershipEvidence }
  | { readonly kind: 'support'; readonly evidence: SupportMembershipEvidence }
  | { readonly kind: 'public'; readonly evidence: TenantPublicEvidence };

const TENANT_ANCHOR_TABLE = runtimeTable('postgres', TENANT_TABLES.tenant);

/* A whole snapshot begun under an attestation another has replaced since: asked again with the catalog attested. */
const MOVED: unique symbol = Symbol('moved');
/* A snapshot's route for what crosses tenants by design (openPostgresTenantReadSource's `snapshot`). */
const OWNER: unique symbol = Symbol('owner');
/* Where a PostgreSQL snapshot reads: for a tenant, for none (`null`), or as the owner. */
type Route = string | null | typeof OWNER;
/** A read snapshot as the PostgreSQL source hands it to its work: begun, where `fenced` says so, with
 * this evidence's fence read in the message that began it, its rows still on their way. */
type Snapshot = PostgresReadSnapshot & {
  readonly fenced?: Readonly<{ fence: ReadFence; rows: Promise<readonly Record<string, unknown>[]>; ahead: boolean }>;
  /** The rows of the statement the snapshot was begun with (`on`'s `lead`), read once its catalog had stood. */
  readonly lead?: readonly Record<string, unknown>[];
  /** The rows of every statement it was begun with, in the order asked: `lead` is the first. */
  readonly leads?: readonly (readonly Record<string, unknown>[])[];
  /** For a fenced snapshot asked ahead: the reader itself, for a reserved store's read (the inbox's), sent at once
   * behind the BEGIN still in flight and answered only once the catalog has stood. `client` waits to send. */
  readonly behind?: PgQuery;
  /** The reserved stores attested on this snapshot's database under the catalog attestation it began on, where one
   * stood (`on`): absent otherwise, and every store read attests in full. */
  readonly stores?: StoreLedger;
};
interface StoreLedger {
  has(store: string): boolean;
  keep(store: string): void;
  forget(): void;
}
/* The statements a snapshot begins with (`on`'s `lead`): one, or several chosen once the snapshot's database is known,
   by the stores attested on it — a statement that names a reserved store's table rides only where that store's layout
   stands attested, since a table that is not there fails the whole message. None chosen, the snapshot begins without. */
type Lead = string | ((stores: StoreLedger | undefined) => readonly string[] | undefined);
/* The sandbox store in a snapshot's ledger of attested stores (`attestedStore`). */
const SANDBOX_STORE = 'sandbox';

/**
 * The PostgreSQL counterpart of openSqliteTenantReadSource: the same source
 * contract on a dedicated read pool. Every operation is one REPEATABLE READ,
 * READ ONLY snapshot on one leased reader (`PostgresAdapter.readSnapshot`),
 * where SQLite uses a deferred BEGIN on its read-only handle. Each snapshot
 * first locks the mapped relations ACCESS SHARE — PostgreSQL
 * takes the snapshot at the first query after them — then attests the whole
 * catalog, the pinned pg_catalog description and the store, and only then
 * reads. That attestation is repeated in full when a digest of the catalog
 * rows it reads has moved since it last passed, and otherwise stands on the
 * digest (adapters/postgresCatalogDigest.ts); the digest itself is read at
 * most once per `trustFor`, and a snapshot begun within it takes the LOCK
 * alone. Membership is revalidated in that
 * same snapshot, unlocked, every time: nothing it did not show is released.
 * PostgreSQL snapshots are independent leases from the reader pool; close
 * drains them before ending that pool.
 *
 * `replicas` are the source's read replicas. A snapshot taken where the
 * request tolerates lag (adapters/replicas.ts) runs on one of them under
 * exactly this contract — the same LOCK and digest prologue, the same full
 * catalog and store attestation on its first use and whenever its digest
 * moves, the same relation description (which must match the primary's,
 * row scopes and all), and the same membership revalidation, against the
 * replica's own rows. The scope is compiled into the SQL, so no session
 * state has to be set up there. A replica that cannot answer — unreachable,
 * a catalog that does not attest, a member it has not seen yet — hands the
 * read to the primary, which stays the authority: a revocation reaches a
 * replica's reads after its replication lag, and every write and command
 * revalidates on the primary.
 */
/* Cross-handle bridge for a boot's shared snapshot (`togetherFenced`): lets `discovery.readTenantAddresses`
   on the exact same database/app/store/source (when no RLS backstop isolates OWNER) ride behind the boot's
   BEGIN in Flight 1 instead of opening a second connection and round trip. */
const sharedAddressSnapshot = new AsyncLocalStorage<{
  readonly ownerKey: string;
  readonly isOpen: () => boolean;
  readonly queryRows: (sql: string) => Promise<Record<string, unknown>[]>;
}>();

export async function openPostgresTenantReadSource(
  url: string,
  ownership: TenantOwnershipSnapshot,
  store: TenantStoreBinding,
  now: () => number = Date.now,
  replicas: readonly string[] = [],
  trustFor: number = tenantCatalogTrust(),
): Promise<TenantReadSource> {
  let opened: PostgresAdapter | undefined;
  try {
    const owned = captureTenantOwnership(ownership);
    const owner = captureTenantData(store);
    if (
      owned.physicalSchema.dialect !== 'postgres' ||
      owner.appId !== owned.appId ||
      owner.source.id !== owned.source.id ||
      owner.source.connection !== owned.source.connection ||
      typeof now !== 'function' ||
      !Number.isSafeInteger(trustFor) ||
      trustFor < 0 ||
      typeof url !== 'string' ||
      !/^postgres(ql)?:\/\//i.test(url) ||
      !Array.isArray(replicas) ||
      replicas.length > MAX_REPLICAS ||
      replicas.some((replica) => typeof replica !== 'string' || !/^postgres(ql)?:\/\//i.test(replica))
    )
      return denyTenant();
    const locator = postgresTenantLocator(url);
    /* Its readers pipeline: a snapshot's BEGIN, its membership and its read
       leave in one flight (`on`, below), where each was a round trip. */
    const reader = (opened = tenantAdapter(url, 'Private tenant reader'));
    const physicalIds = new Map(Object.entries(owned.resources).map(([logical, physical]) => [physical, logical]));
    const logicalIds = new Map(Object.entries(owned.resources));
    const toPhysical = (id: string): string => logicalIds.get(id) ?? denyTenant();
    const toLogical = (id: string): string => physicalIds.get(id) ?? denyTenant();
    const physicalSchema = mapScopeCatalog(owned.physicalSchema, new Map([...physicalIds.keys()].map((id) => [id, id])));
    // A snapshot, so every read's composition with it is kept (tenantReadScope.ts).
    const allTrue: RowScope = snapshotRowScope(owned.schema, Object.fromEntries([...logicalIds.keys()].map((id) => [id, true])));
    // The App's relations only: the store takes no pin, and is attested in the snapshot that attests the catalog.
    const pinned = [...physicalIds.keys()];
    /* What every snapshot begins with, in the message that begins it: the
       LOCK, then the digest as its first query, where PostgreSQL takes the
       snapshot. One round trip where BEGIN, LOCK and digest were three. */
    const pin = pinPostgresTenantRelationsStatement(pinned) ?? denyTenant();
    const pinProfile = owned.profile ? (pinPostgresTenantRelationsStatement([toPhysical(owned.profile)]) ?? pin) : pin;
    // The runtime schema stays in: the tenant store attested in this snapshot is in it, and a change there must move the digest.
    const digest = postgresCatalogDigestStatement(SYSTEM_SCHEMAS);
    const prologue = `${pin}; ${digest}`;
    const epochSql = schemaEpochStatement();
    const epochPrologue = `${pin}; ${epochSql}`;
    let definitions: string | undefined;
    /* Each database this source reads — the primary, and each replica — with
       the digest of its catalog as the last full attestation that passed
       there saw it, read in that attestation's own snapshot
       (adapters/postgresCatalogDigest.ts). Nothing a request says reaches it. */
    type Target = {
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
    type Attesting = { readonly pool: PostgresAdapter; readonly done: Promise<void>; readonly settle: () => void };
    /* Lets every snapshot waiting on `target`'s attestation go: the one in flight has landed or ended. */
    const settled = (target: Target, flight: Attesting | undefined = target.attesting) => {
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
    const trusted = (target: Target): string | undefined => {
      const at = target.checked,
        now = Date.now();
      return target.attested !== undefined && at !== undefined && now >= at && now - at < trustFor ? target.attested : undefined;
    };
    const primary: Target = { url, reader };
    /* Under the backstop the description attests the pinned policy too, on every pool, the owner's included: what
       the runtime role is held to is the database's to say wherever it is read from. */
    const backstop = tenantBackstop(url);
    const security = backstop ? { rowSecurity: { role: backstop.role } } : {};
    const standbys = new ReplicaSet<Target>(
      replicas.map((replica) => ({
        url: replica,
        reader: tenantAdapter(replica, 'Private tenant replica reader', true),
      })),
    );
    /* Returns the store handle this snapshot's membership reads go through:
       the store is attested here with the catalog, so they need not repeat it. */
    const assertCatalog = async (
      snapshot: PostgresReadSnapshot,
      target: Target = primary,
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
          const hasTrigger =
            (
              await snapshot.client.query(
                `SELECT 1 FROM pg_catalog.pg_event_trigger WHERE evtname = '__mistri_schema_epoch' AND evtenabled = 'A'`,
              )
            ).rows.length === 1;
          if (hasTrigger) {
            try {
              const ep = schemaEpochOf(await snapshot.client.query(epochSql));
              if (ep !== undefined) {
                target.epochStore = true;
                fingerprint = `epoch:${ep}`;
              } else target.epochStore = false;
            } catch {
              target.epochStore = false;
            }
          } else target.epochStore = false;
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
    const ownerTarget: Target | undefined = backstop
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
    const renew = (target: Target, failed: PostgresAdapter) => {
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
    const ledgerOf = (target: Target, pool: PostgresAdapter, fingerprint: string): StoreLedger =>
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
    const publicFenceStatement = (lookup: TenantPublicLookup): string => {
      const value = capturePublicLookup(lookup, owner);
      if (value.address === null) {
        const id = value.tenant as string;
        return `SELECT 'anchor'::text AS _role, id, status, version, kind FROM ${TENANT_ANCHOR_TABLE} WHERE id IN (${literal(PLATFORM_TENANT_ID)}, ${literal(id)})`;
      }
      const addressSql = intakeAddressQuery(owned, value.column).replace(/\$1\b/, () => literal(value.address!));
      return (
        `WITH matched AS (${addressSql}), ` +
        `chosen AS (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(tenant) ELSE NULL END AS tenant_id FROM matched), ` +
        `anc AS (SELECT id, status, version, kind FROM ${TENANT_ANCHOR_TABLE} WHERE id = ${literal(PLATFORM_TENANT_ID)} OR id = (SELECT tenant_id FROM chosen)) ` +
        `SELECT 'match'::text AS _role, tenant AS id, NULL::text AS status, NULL::text AS version, NULL::text AS kind FROM matched ` +
        `UNION ALL ` +
        `SELECT 'anchor'::text AS _role, id, status, version, kind FROM anc`
      );
    };
    const publicFenceRows = (lookup: TenantPublicLookup, rows: readonly Record<string, unknown>[]): TenantPublicResolution | null => {
      const value = capturePublicLookup(lookup, owner);
      const matched: Record<string, unknown>[] = [];
      const anchors = new Map<string, string | null>();
      for (const row of rows) {
        if (row._role === 'match') matched.push({ tenant: row.id });
        else if (row._role === 'anchor') {
          const id = row.id as string;
          const expectedKind = id === PLATFORM_TENANT_ID ? 'platform' : 'tenant';
          if (row.kind === expectedKind && row.status === 'active') {
            if (typeof row.version !== 'string') return denyTenant();
            anchors.set(id, row.version);
          }
        } else return denyTenant();
      }
      const tenantId = value.address === null ? (value.tenant as string) : publicTenantOf(matched);
      if (tenantId === undefined) return null;
      return publicResolution(tenantId, (id) => anchors.get(id) ?? null);
    };
    const fenceSql = (fence: ReadFence): string => {
      switch (fence.kind) {
        case 'tenant':
          return postgresTenantMembershipStatement(owner, fence.evidence);
        case 'platform':
          return postgresPlatformMembershipEvidenceStatement(owner, fence.evidence);
        case 'support':
          return postgresSupportMembershipStatement(owner, {
            supportId: fence.evidence.supportId,
            accountId: fence.evidence.accountId,
            tenantId: fence.evidence.tenantId,
          });
        case 'public':
          return publicFenceStatement(publicLookupOf(capturePublicEvidence(fence.evidence, owned)));
      }
    };
    type WholeLock = 'all' | 'profile' | 'none';
    const on = async <T>(
      target: Target,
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
      const usingEpoch = standing === undefined && target.epochStore === true;
      const activePrologue = usingEpoch ? epochPrologue : prologue;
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
        const question = membership !== undefined ? (alone ? membership : undefined) : lead;
        if (question !== undefined && standing !== undefined) {
          const lockPrefix = wholeLock === 'none' ? undefined : wholeLock === 'profile' ? pinProfile : pin;
          const leadStart = lockPrefix === undefined ? 0 : 1;
          const answered = await pool.readSnapshot(
            async (lease): Promise<T | typeof MOVED> => {
              if (lease.prologue?.length !== leadStart + (membership !== undefined ? 1 : leads!.length)) return denyTenant();
              if (target.attested !== standing) return MOVED;
              const rows = lease.prologue[leadStart]!.rows;
              const result = await work(
                Object.freeze({
                  client: lease.client,
                  describe: lease.describe,
                  execute: lease.execute,
                  ...(membership !== undefined
                    ? { fenced: Object.freeze({ fence: fence!, rows: Promise.resolve(rows), ahead: true }) }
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
            `${standing === undefined ? activePrologue : pin}; ${membership}`,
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
            `${standing === undefined ? activePrologue : pin}; ${lead}`,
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
            pin,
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
            return await on(target, work, fence, asked, alone, tenant, wholeLock);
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
      target: Target,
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
    ): Promise<T> => {
      active();
      if (route === OWNER && ownerTarget) return on(ownerTarget, work, fence, lead, alone, null, wholeLock);
      const tenant = route === OWNER ? null : route;
      return standbys.read(
        (target) => onReplica(target, work, fence, lead, alone, tenant, wholeLock),
        () => on(primary, work, fence, lead, alone, tenant, wholeLock),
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
    const clock = () => {
      const instant = now();
      active();
      return instant;
    };
    /* A tenant's own addresses from `tenantOwnAddressesStatement`'s rows: each kind's held address, where it resolves
       back to this tenant alone. */
    const ownAddresses = (lookup: TenantAddressesLookup, rows: readonly Record<string, unknown>[]): TenantAddresses => {
      const found: Record<string, string> = {};
      for (const kind of Object.keys(lookup.columns)) {
        if (lookup.columns[kind as keyof typeof lookup.columns] === undefined) continue;
        const own = rows.filter((row) => row.kind === kind);
        const address = heldAddress(own);
        const mine = address && tenantOwnAddress(lookup.tenantId, address, ownAddressResolution(own));
        if (mine) found[kind] = mine;
      }
      return Object.freeze(found) as TenantAddresses;
    };
    /* What an arrival's marks ask (`readTenantMarks`), each part checked as its own read checks it, and the
       statements they are sent as, in the one order their answers are read in: names, addresses, sandboxes. Asked
       with the sandbox store unattested, no statement at all: the store's layout is read first, on the snapshot. */
    const marksAsked = (query: TenantMarksLookup) => {
      const names = namesLookup(owned, query.names);
      const addresses = query.addresses === undefined ? undefined : captureAddressesLookup(owned, query.addresses);
      const tenants = query.sandboxes === undefined ? [] : sandboxLookup(query.sandboxes);
      const sandboxes = tenants.length ? tenants : undefined;
      return {
        names,
        addresses,
        sandboxes,
        statements: (sandboxStoreAttested: boolean): readonly string[] | undefined =>
          sandboxes && !sandboxStoreAttested
            ? undefined
            : [
                ...(names ? [tenantNamesStatement(owned, names.plan, names.tenants)] : []),
                ...(addresses ? [tenantOwnAddressesStatement(owned, addresses) ?? denyTenant()] : []),
                ...(sandboxes ? [sandboxAmongStatement(owner.appId, sandboxes, literal)] : []),
              ],
        fromLeads: (leads: readonly (readonly Record<string, unknown>[])[]): TenantMarks => {
          const rest = [...leads];
          const foundNames = names ? tenantNamesOf(names.plan, rest.shift()!, names.tenants) : Object.freeze({});
          const foundAddresses = addresses ? ownAddresses(addresses, rest.shift()!) : undefined;
          const foundSandboxes = sandboxes ? new Set<string>(rest.shift()!.map((row) => String(row.tenant_id))) : new Set<string>();
          return Object.freeze({ names: foundNames, sandboxes: foundSandboxes, ...(foundAddresses ? { addresses: foundAddresses } : {}) });
        },
      };
    };
    const current = async (lease: Snapshot, evidence: TenantMembershipEvidence) => {
      /* Read as the snapshot began, where it was begun for this evidence; asked in its turn otherwise. */
      if (lease.fenced?.fence.kind === 'tenant' && lease.fenced.fence.evidence === evidence)
        assertPostgresTenantMembershipRows(owner, evidence, await lease.fenced.rows, clock);
      else await assertPostgresTenantMembershipSnapshot(lease.client, owner, evidence, clock);
      // A trusted clock can retire the source synchronously. Never run SQL or
      // return a newly bound reader after that retirement.
      active();
    };
    const currentPlatform = async (lease: Snapshot, evidence: PlatformMembershipEvidence) => {
      if (lease.fenced?.fence.kind === 'platform' && lease.fenced.fence.evidence === evidence)
        assertPostgresPlatformMembershipRows(owner, evidence, await lease.fenced.rows, clock);
      else await assertPostgresPlatformMembershipSnapshot(lease.client, owner, evidence, clock);
      active();
    };
    /* The support fence, as on SQLite: the support row with its parent, the
       platform anchor and the dealer, on this snapshot's own client — and
       without row locks, which `BEGIN READ ONLY` refuses. The snapshot is one
       consistent state, so the unlocked reads see the same rows a locked pass
       would; a revocation landing afterwards is caught by the revalidation the
       bound reader runs before its next operation. */
    const currentSupport = async (lease: Snapshot, evidence: SupportMembershipEvidence) => {
      const instant = clock();
      const lookup = { supportId: evidence.supportId, accountId: evidence.accountId, tenantId: evidence.tenantId, at: instant };
      const observed =
        lease.fenced?.fence.kind === 'support' && lease.fenced.fence.evidence === evidence
          ? postgresSupportMembershipRows(owner, lookup, await lease.fenced.rows)
          : await observePostgresSupportMembership(lease.client, owner, lookup, false);
      assertSupportEvidenceObserved(observed, evidence, instant);
      active();
    };
    /* A visitor's placement on this snapshot, as on SQLite: the address by
       the policy's column, then both anchors, each unlocked in one state. */
    const resolvePublicIn = async (lease: Snapshot, lookup: TenantPublicLookup): Promise<TenantPublicResolution | null> => {
      if (lease.lead !== undefined) return publicFenceRows(lookup, lease.lead);
      const value = capturePublicLookup(lookup, owner),
        sql = intakeAddressQuery(owned, value.column);
      const tenantId =
        value.address === null ? (value.tenant as string) : publicTenantOf((await lease.client.query(sql, [value.address])).rows);
      if (tenantId === undefined) return null;
      const anchors = await readPostgresIntakeAnchors(lease.client, owner, [PLATFORM_TENANT_ID, tenantId]);
      return publicResolution(tenantId, (id) => anchors.get(id) ?? null);
    };
    const currentService = async (lease: PostgresReadSnapshot, evidence: TenantServiceEvidence) => {
      const anchors = await readPostgresIntakeAnchors(lease.client, owner, [evidence.tenantId!, PLATFORM_TENANT_ID]);
      const found = {
        tenantVersion: anchors.get(evidence.tenantId!) ?? null,
        platformVersion: anchors.get(PLATFORM_TENANT_ID) ?? null,
      };
      assertServiceReadCurrent(evidence, found, clock());
      active();
    };
    const currentLink = async (lease: PostgresReadSnapshot, evidence: TenantLinkEvidence) => {
      const anchors = await readPostgresIntakeAnchors(lease.client, owner, [evidence.tenantId, PLATFORM_TENANT_ID]);
      const found = {
        tenantVersion: anchors.get(evidence.tenantId) ?? null,
        platformVersion: anchors.get(PLATFORM_TENANT_ID) ?? null,
      };
      const instant = clock();
      assertLinkReadCurrent(evidence, found, instant);
      assertLinkRowCurrent(await readPostgresLink(lease.client, owner.appId, evidence.tenantId, evidence.linkId, instant), evidence);
      active();
    };
    const currentPublic = async (lease: Snapshot, evidence: TenantPublicEvidence) => {
      const value = capturePublicEvidence(evidence, owned);
      const lookup = publicLookupOf(value);
      const resolved =
        lease.fenced?.fence.kind === 'public' && lease.fenced.fence.evidence === evidence
          ? publicFenceRows(lookup, await lease.fenced.rows)
          : await resolvePublicIn(lease, lookup);
      assertPublicResolved(value, resolved, clock());
      active();
    };
    const revalidateFence = (lease: Snapshot, fence: ReadFence): Promise<void> => {
      switch (fence.kind) {
        case 'tenant':
          return current(lease, fence.evidence);
        case 'platform':
          return currentPlatform(lease, fence.evidence);
        case 'support':
          return currentSupport(lease, fence.evidence);
        case 'public':
          return currentPublic(lease, fence.evidence);
      }
    };
    const assertFenceRows = (fence: ReadFence, rows: readonly Record<string, unknown>[]): void => {
      switch (fence.kind) {
        case 'tenant':
          assertPostgresTenantMembershipRows(owner, fence.evidence, rows, clock);
          break;
        case 'platform':
          assertPostgresPlatformMembershipRows(owner, fence.evidence, rows, clock);
          break;
        case 'support': {
          const instant = clock();
          assertSupportEvidenceObserved(
            postgresSupportMembershipRows(
              owner,
              {
                supportId: fence.evidence.supportId,
                accountId: fence.evidence.accountId,
                tenantId: fence.evidence.tenantId,
                at: instant,
              },
              rows,
            ),
            fence.evidence,
            instant,
          );
          break;
        }
        case 'public': {
          const value = capturePublicEvidence(fence.evidence, owned);
          assertPublicResolved(value, publicFenceRows(publicLookupOf(value), rows), clock());
          break;
        }
      }
    };
    const fenceRoute = (fence: ReadFence): Route => (fence.kind === 'platform' ? OWNER : fence.evidence.tenantId);
    const fenceKeyOf = (f: ReadFence): string =>
      f.kind === 'tenant'
        ? `t\0${f.evidence.tenantId}\0${f.evidence.accountId}\0${f.evidence.membershipId}\0${f.evidence.membershipVersion}\0${f.evidence.tenantVersion}\0${f.evidence.validUntil}\0${f.evidence.roles.join(',')}`
        : f.kind === 'platform'
          ? `p\0${f.evidence.accountId}\0${f.evidence.membershipId}\0${f.evidence.membershipVersion}\0${f.evidence.platformVersion}\0${f.evidence.validUntil}\0${f.evidence.roles.join(',')}`
          : f.kind === 'support'
            ? `s\0${f.evidence.tenantId}\0${f.evidence.supportId}\0${f.evidence.membershipVersion}\0${f.evidence.tenantVersion}\0${f.evidence.parentId}\0${f.evidence.parentVersion}\0${f.evidence.platformVersion}\0${f.evidence.validUntil}\0${f.evidence.roles.join(',')}`
            : `u\0${f.evidence.tenantId}\0${f.evidence.tenantVersion}\0${f.evidence.platformVersion}\0${f.evidence.validUntil}\0${f.evidence.column}\0${f.evidence.address ?? ''}`;
    const targetForRoute = (route: Route): Target => (route === OWNER && ownerTarget ? ownerTarget : primary);

    // One compiled reader per admitted scope, tenant, platform, support or public. Each call
    // executes on the snapshot its own invocation leased, after revalidating
    // there the principal it was bound for.
    /* The physical scope each composed scope maps to. A composition is a snapshot, kept by the scope and the
       evidence it was composed from (tenantReadScope.ts), so the same request shape hands the same object back;
       a snapshot cannot change, and the mapping reads nothing else that can, so its mapped twin is kept with it.
       Anything else is mapped and checked afresh, as before. */
    const physicalScopes = new WeakMap<RowScope, RowScope>();
    const scoped = (scope: RowScope) => {
      /* Checked once here against the physical catalog, so the reader bound for each operation, and each of its
         statements, finds it checked (rowScope.ts) rather than copying it again. */
      let physicalScope = physicalScopes.get(scope);
      if (!physicalScope) {
        physicalScope = snapshotRowScope(physicalSchema, physicalRowScope(scope, toPhysical));
        if (isRowScopeSnapshot(scope) && isFixedScopeCatalog(physicalSchema)) physicalScopes.set(scope, physicalScope);
      }
      return (lease: PostgresReadSnapshot) =>
        mapAppScopedReads(
          createScopedReads(physicalSchema, physicalScope, style, async (sql, hint) => lease.execute(sql, hint)),
          { schema: owned.schema, toPhysical, toLogical },
        );
    };
    /* The snapshot `together` shares, for the fence it was asked under: opened by the first read, held while its
       work runs. Reads find it by the async context they were asked in, never by an argument, so nothing a request
       says can point a read at another's snapshot; and only a read bound for the very same fence joins it. */
    interface Shared {
      readonly readFence: ReadFence;
      readonly key: string;
      open: boolean;
      lease?: Promise<Snapshot>;
      readonly running: Set<Promise<unknown>>;
      /* Resolved once `together` has ended: the snapshot is let go then. */
      readonly ended: Promise<void>;
      /* `togetherFenced`'s: the release fence rides the message that ends the snapshot, once `ended` resolved. */
      fence: boolean;
      /* Settled once the snapshot is let go: whether the release fence rode its end, and held. */
      closed?: Promise<boolean>;
      /* `togetherFenced`'s alone: its fence may leave with the work's last wave of reads (`lastWave`). */
      readonly closable: boolean;
      /* Asked by `lastWave`: the fence leaves behind the next statement sent on the snapshot. */
      closing?: boolean;
      /* The fence, once it has left: the attestation it was sent under, and its answers. A read asked from then on
         is refused, and the request with it. */
      finishing?: { readonly standing: string; readonly answers: ReturnType<NonNullable<Snapshot['finish']>> };
      /* A read was asked after the fence left: the request is denied even where its work caught the refusal. */
      overrun?: boolean;
    }
    const sharing = new AsyncLocalStorage<Shared>();
    /* The release fence in the message that ends the shared snapshot (PostgresReadSnapshot.finish): its COMMIT, then
       the realm's fence in a fresh snapshot of its own, after every read on this one has settled. Store-only fences
       (tenant, platform, support) read only mistri.tenant_* / support_* and need no business-table LOCK TABLE; a
       public fence reads the tenant profile's intake column and locks only that profile table. Only on an attestation
       that stands, as a whole snapshot is (`on`), and heard as one: a fence that no longer holds refuses here. Where
       it cannot ride, the snapshot ends with a bare COMMIT and the caller fences as before. */
    const fenceNeedsPin = (fence: ReadFence) => fence.kind === 'public';
    const fenceStatement = (fence: ReadFence) => (fenceNeedsPin(fence) ? `${pinProfile}; ${fenceSql(fence)}` : fenceSql(fence));
    /* The fence's answers, heard: an attestation replaced while it was out is no fence (the caller fences again). */
    const fenceHeld = (
      answers: Awaited<ReturnType<NonNullable<Snapshot['finish']>>>,
      standing: string,
      fence: ReadFence,
      target: Target,
    ): boolean => {
      const expected = fenceNeedsPin(fence) ? 2 : 1;
      if (answers.length !== expected) return denyTenant();
      if (target.attested !== standing) return false;
      assertFenceRows(fence, answers[expected - 1]!.rows);
      active();
      return true;
    };
    const releaseFence = async (lease: Snapshot, fence: ReadFence, target: Target): Promise<boolean> => {
      const standing = trusted(target);
      if (standing === undefined || target.attested !== standing || !lease.finish) return false;
      return fenceHeld(await lease.finish(fenceStatement(fence)), standing, fence, target);
    };
    /* The shared snapshot, on the primary (or owner target for platform): begun as any fenced read begins (its fence
       in the BEGIN's flight where the attestation stands), proved once, and each read's rows held for that proof as
       `bind` holds them. */
    const openShared = (shared: Shared): Promise<Snapshot> =>
      new Promise<Snapshot>((resolve, reject) => {
        const route = fenceRoute(shared.readFence);
        const sharedTarget = targetForRoute(route);
        const held = primaryReads(() =>
          invoke(
            shared.readFence,
            async (fence, lease): Promise<boolean> => {
              /* What the reads on it are handed: never the snapshot's end, which is its owner's. */
              const { finish: _finish, behind: _behind, ...readable } = lease;
              /* After `lastWave`, the fence leaves behind the wave's statements: scheduled once the first of them is
                 sent, for when the turn that sent them is done, so the rest of the wave, asked in that same turn,
                 is sent before it. Pipelined, the fence then shares their flight; it is still run after them. Only
                 on an attestation that stands, as `releaseFence` is; where it cannot ride, nothing leaves here and
                 the snapshot ends as before. */
              let due: NodeJS.Immediate | undefined;
              let settledFence = false;
              const ride = () => {
                if (!shared.closing || shared.finishing || due || settledFence) return;
                due = setImmediate(() => {
                  due = undefined;
                  const standing = trusted(sharedTarget);
                  if (settledFence || standing === undefined || sharedTarget.attested !== standing || !lease.finish) return;
                  const answers = lease.finish(fenceStatement(fence));
                  void answers.catch(() => {});
                  shared.finishing = { standing, answers };
                });
              };
              const sending =
                <A extends unknown[], R>(send: (...args: A) => Promise<R>) =>
                (...args: A): Promise<R> => {
                  const asked = send(...args);
                  ride();
                  return asked;
                };
              /* The snapshot's end: the fence that left with the last wave, heard once the snapshot is let go, or the
                 one `releaseFence` sends now. A failed read is no fence either way: its request is denied. */
              const release = async (): Promise<boolean> => {
                settledFence = true;
                if (due) clearImmediate(due);
                const left = shared.finishing;
                if (!left) return shared.fence && (await releaseFence(lease, fence, sharedTarget));
                const answers = await left.answers;
                return shared.fence && fenceHeld(answers, left.standing, fence, sharedTarget);
              };
              if (!lease.fenced?.ahead) {
                await revalidateFence(lease, fence);
                const client: PgQuery = Object.freeze({
                  query: sending((...args: unknown[]) =>
                    (lease.client.query as (...values: unknown[]) => Promise<unknown>)(...args),
                  ) as PgQuery['query'],
                });
                pipelinesAs(client, lease.client);
                resolve(
                  Object.freeze({
                    ...readable,
                    client,
                    execute: sending(lease.execute as (...values: unknown[]) => Promise<unknown>) as Snapshot['execute'],
                  }),
                );
                await shared.ended;
                return release();
              }
              const proved = revalidateFence(lease, fence);
              void proved.catch(() => {});
              const gated = async <R>(asked: Promise<R>): Promise<R> => {
                const [read, membership] = await Promise.allSettled([asked, proved]);
                if (membership.status === 'rejected') throw membership.reason;
                if (read.status === 'rejected') throw read.reason;
                return read.value;
              };
              const query = sending((...args: unknown[]) =>
                ((lease.behind ?? lease.client).query as (...values: unknown[]) => Promise<unknown>)(...args),
              );
              const execute = sending(lease.execute as (...values: unknown[]) => Promise<unknown>);
              resolve(
                Object.freeze({
                  ...readable,
                  /* A store's read (the inbox's) asks the client: sent behind the BEGIN, and held for the proof as
                     every read is. */
                  client: Object.freeze({
                    query: ((...args: unknown[]) => gated(query(...args))) as PgQuery['query'],
                  }),
                  execute: ((...args: unknown[]) => gated(execute(...args))) as Snapshot['execute'],
                }),
              );
              await shared.ended;
              /* A fence that already left is heard before the proof's refusal is, so no answer is left unheard. */
              const fencing = release();
              void fencing.catch(() => {});
              await proved;
              return fencing;
            },
            (fence) => fence,
            undefined,
            false,
            () => route,
          ),
        );
        shared.closed = held;
        held.catch(reject);
      });
    /* One read on the shared snapshot: its arguments captured as `invoke` captures them, counted until it settles
       (the snapshot ends only after every read on it has), and its failure mapped as any snapshot's is. */
    const onShared = <A, R>(shared: Shared, input: A, work: (captured: A, lease: Snapshot) => Promise<R>): Promise<R> => {
      let value: A;
      try {
        active();
        /* The fence left with what was asked as the last wave: a read asked after it would read past the state the
           fence proved, so the request is refused rather than answered from it. */
        if (shared.finishing) {
          shared.overrun = true;
          throw new TenantContextError();
        }
        value = captureTenantData(input);
      } catch (error) {
        return refusedBefore(error);
      }
      const sharedTarget = targetForRoute(fenceRoute(shared.readFence));
      const operation = (async () => {
        try {
          const result = await work(value, await (shared.lease ??= openShared(shared)));
          active();
          return result;
        } catch (error) {
          if (schemaMoved(error)) sharedTarget.attested = sharedTarget.checked = undefined;
          return denyTenantFor(error);
        }
      })();
      const settled = operation.then(
        () => {},
        () => {},
      );
      shared.running.add(settled);
      void settled.then(() => shared.running.delete(settled));
      return operation;
    };
    const togetherOf = async <T>(readFence: ReadFence, work: () => Promise<T>): Promise<T> => {
      if (typeof work !== 'function') return Promise.reject(new TenantContextError());
      /* Inside another `together` of this source: its snapshot is the one. */
      if (sharing.getStore()) return work();
      let captured: ReadFence;
      try {
        active();
        captured = captureTenantData(readFence);
      } catch (error) {
        return refusedBefore(error);
      }
      let end!: () => void;
      const shared: Shared = {
        readFence: captured,
        key: fenceKeyOf(captured),
        open: true,
        fence: false,
        closable: false,
        running: new Set(),
        ended: new Promise<void>((resolve) => {
          end = resolve;
        }),
      };
      try {
        return await sharing.run(shared, work);
      } finally {
        /* Asked from now on, a read takes a snapshot of its own; one already on this one is let finish first. */
        shared.open = false;
        while (shared.running.size) await Promise.allSettled([...shared.running]);
        end();
      }
    };
    const togetherFencedOf = async <T>(
      readFence: ReadFence,
      work: () => Promise<T>,
      options?: { readonly lastWave?: boolean },
    ): Promise<{ value: T; fenced: boolean }> => {
      if (typeof work !== 'function') return Promise.reject(new TenantContextError());
      /* Inside another `together` of this source: its snapshot is the one, and its owner fences. */
      if (sharing.getStore()) return { value: await work(), fenced: false };
      let captured: ReadFence;
      try {
        active();
        captured = captureTenantData(readFence);
      } catch (error) {
        return refusedBefore(error);
      }
      let end!: () => void;
      const shared: Shared = {
        readFence: captured,
        key: fenceKeyOf(captured),
        open: true,
        fence: false,
        /* A boot or a composed page asks many waves, and a read of one saying "last" must not send the fence ahead
           of the rest: only a request that declares its last wave (withBoundedReads) may. */
        closable: options?.lastWave !== false,
        running: new Set(),
        ended: new Promise<void>((resolve) => {
          end = resolve;
        }),
      };
      const ownKey = `${url}\0${owner.appId}\0${owner.storeId}\0${owner.source.id}`;
      const runShared = () =>
        !ownerTarget
          ? sharedAddressSnapshot.run(
              {
                ownerKey: ownKey,
                isOpen: () => shared.open && !shared.finishing,
                queryRows: (sql) => onShared(shared, undefined, async (_q, lease) => (await lease.client.query(sql)).rows),
              },
              work,
            )
          : work();
      let value: T;
      try {
        value = await sharing.run(shared, runShared);
        /* Only an answer is fenced: a failure lets the snapshot go with a bare COMMIT. */
        shared.fence = true;
      } finally {
        shared.open = false;
        while (shared.running.size) await Promise.allSettled([...shared.running]);
        end();
      }
      /* Never opened (nothing read), or let go without the fence: the caller fences as before. A refused
         fence, or a database that failed to answer it, is the answer. */
      const fenced = shared.lease === undefined ? false : await shared.closed!;
      /* It asked more than it said its last wave was: an answer built past what the fence proved fails closed. */
      if (shared.overrun) return denyTenant(new Error('Tenant read snapshot ran a query after lastWave().'));
      return { value, fenced };
    };
    const markLastWave = () => {
      /* Only the fenced snapshot this context began, while its work runs: a nested `together`'s owner fences. */
      const shared = sharing.getStore();
      if (shared?.closable && shared.open) shared.closing = true;
    };
    /* A store's read the request's own context asks (its inbox: tenantHttp.ts names the lease's own): on the
       request's shared snapshot where one is open — its rows held for the fence that snapshot proves, as every
       read on it is — and on a snapshot of its own otherwise. It admits nobody either way; what it reads is named by
       the caller, and the snapshot it joins is only ever found in the async context the request itself began. */
    const inRequest = <A, R>(input: A, work: (captured: A, lease: Snapshot) => Promise<R>): Promise<R> => {
      const shared = sharing.getStore();
      if (shared?.open && !(standbys.pools.length && replicaReadWanted())) return onShared(shared, input, work);
      // A store's rows, which no policy binds: no tenant is needed to read them.
      return invoke(input, work, undefined, undefined, false, () => null);
    };
    const bind = (
      scope: RowScope,
      revalidate: (lease: Snapshot) => Promise<void>,
      fence: ReadFence | undefined,
      /* Where each of its snapshots reads (`snapshot`): the tenant its scope is for, or OWNER for the platform's. */
      route: Route,
    ): ScopedReads => {
      const reads = scoped(scope);
      const fenceKey = fence === undefined ? undefined : fenceKeyOf(fence);
      const run = <A extends unknown[], R>(args: A, work: (bound: ScopedReads, ...args: A) => Promise<R>) => {
        /* Asked inside `together` for this same fence: on its snapshot, which proved the fence once. One
           that wants a replica keeps to one, on a snapshot of its own (the shared one is the primary's). */
        const shared = fenceKey === undefined ? undefined : sharing.getStore();
        if (shared?.open && shared.key === fenceKey && !(standbys.pools.length && replicaReadWanted()))
          return onShared(shared, args, (capturedArgs, lease) => work(reads(lease), ...capturedArgs));
        return invoke(
          args,
          async (capturedArgs, next) => {
            if (!next.fenced?.ahead) {
              await revalidate(next);
              return work(reads(next), ...capturedArgs);
            }
            /* The fence is on its way with the BEGIN: the read is sent now, behind it in the same flight,
               and its rows wait for the fence's answer. A refusal there is the answer, whatever the read
               said; the read's own failure is heard only once the fence held. The SQL is the scope's,
               compiled from this evidence alone, so what it reads is this realm's whatever the answer. */
            const proved = revalidate(next);
            void proved.catch(() => {});
            const answer = Promise.resolve().then(() => work(reads(next), ...capturedArgs));
            void answer.catch(() => {});
            await proved;
            return answer;
          },
          fence === undefined ? undefined : () => fence,
          undefined,
          false,
          () => route,
        );
      };
      return Object.freeze({
        query: (request) => run([request] as [typeof request], (bound, value) => bound.query(value)),
        count: (table, filter, limit) =>
          run([table, filter, limit] as [typeof table, typeof filter, typeof limit], (bound, id, value, boundLimit) =>
            bound.count(id, value, boundLimit),
          ),
        runView: (view, offset) =>
          run([view, offset] as [typeof view, typeof offset], (bound, value, boundOffset) => bound.runView(value, boundOffset)),
        // The bound reaches the statement: never counted past it.
        countView: (view, limit) =>
          run([view, limit] as [typeof view, typeof limit], (bound, value, boundLimit) => bound.countView(value, boundLimit)),
        runBreakdown: (breakdown, offset) =>
          run([breakdown, offset] as [typeof breakdown, typeof offset], (bound, value, boundOffset) =>
            bound.runBreakdown(value, boundOffset),
          ),
        countBreakdown: (breakdown, limit) =>
          run([breakdown, limit] as [typeof breakdown, typeof limit], (bound, value, boundLimit) =>
            bound.countBreakdown(value, boundLimit),
          ),
        // On the same snapshot, under the same fence, as `count` is.
        aggregate: (request) =>
          run([request] as [typeof request], (bound, value) =>
            bound.aggregate ? bound.aggregate(value) : Promise.reject(new TenantContextError()),
          ),
        cte: (request) =>
          run([request] as [typeof request], (bound, value) => (bound.cte ? bound.cte(value) : Promise.reject(new TenantContextError()))),
      } satisfies ScopedReads);
    };
    /* A batch is one leased snapshot, revalidated once, its reads on that lease. When `fenceRelease` is true, the
       release fence rides the COMMIT that ends the snapshot, turning advisoryReads' 3 flights into 2. */
    const batchCore = <C, T>(
      input: C,
      open: (captured: C, lease: Snapshot) => Promise<RowScope>,
      work: (reads: ScopedReads) => T | Promise<T>,
      fence: ((captured: C) => ReadFence) | undefined,
      /* For a fenced batch whose check rides with its BEGIN (`fenced.ahead`): the scope, composed from the
         evidence alone, and the revalidation, asked of the same flight rather than waited on before the reads. */
      ahead: Readonly<{ scope: (captured: C) => RowScope; proof: (captured: C, lease: Snapshot) => Promise<void> }> | undefined,
      route: (captured: C) => Route,
      fenceRelease = false,
      lastWave = false,
    ): Promise<{ value: T; fenced: boolean }> => {
      if (typeof work !== 'function') return Promise.reject(new TenantContextError());
      let own: { error: unknown } | undefined;
      const heard = (error: unknown) => {
        own = { error };
      };
      return invoke(
        input,
        async (captured, lease) => {
          const readFence = fenceRelease && fence ? fence(captured) : undefined;
          const target = readFence ? targetForRoute(route(captured)) : undefined;
          let finishing: { readonly standing: string; readonly answers: ReturnType<NonNullable<Snapshot['finish']>> } | undefined;
          let due: NodeJS.Immediate | undefined;
          let settledFence = false;
          let overrun = false;
          const finishWithFence = async (value: T): Promise<{ value: T; fenced: boolean }> => {
            settledFence = true;
            if (due) clearImmediate(due);
            if (!readFence || !target) return { value, fenced: false };
            if (overrun) return denyTenant();
            if (finishing) {
              const answers = await finishing.answers;
              return { value, fenced: fenceHeld(answers, finishing.standing, readFence, target) };
            }
            const fenced = await releaseFence(lease, readFence, target);
            return { value, fenced };
          };
          if (!ahead || !lease.fenced?.ahead) {
            const value = await readBatch(scoped(await open(captured, lease))(lease), active, work, heard);
            return finishWithFence(value);
          }
          const ride = () => {
            if (!lastWave || !readFence || !target || finishing || due || settledFence) return;
            due = setImmediate(() => {
              due = undefined;
              const standing = trusted(target);
              if (settledFence || standing === undefined || target.attested !== standing || !lease.finish) return;
              const answers = lease.finish(fenceStatement(readFence));
              void answers.catch(() => {});
              finishing = { standing, answers };
            });
          };
          /* `work` reads at once, behind the BEGIN and the fence in one flight, and no read's rows reach it
             before the fence's answer has: a refusal there is every read's answer, whatever the read said,
             and the batch's, though it asked nothing at all. */
          const proved = ahead.proof(captured, lease);
          void proved.catch(() => {});
          const held = async <R>(asked: Promise<R>): Promise<R> => {
            const [read, membership] = await Promise.allSettled([asked, proved]);
            if (membership.status === 'rejected') throw membership.reason;
            if (read.status === 'rejected') throw read.reason;
            return read.value;
          };
          const gated: Snapshot = Object.freeze({
            ...lease,
            execute: ((...args: unknown[]) => {
              if (finishing) {
                overrun = true;
                return Promise.reject(new TenantContextError());
              }
              const asked = (lease.execute as (...values: unknown[]) => Promise<unknown>)(...args);
              ride();
              return held(asked);
            }) as Snapshot['execute'],
          });
          const [answer, membership] = await Promise.allSettled([
            readBatch(scoped(ahead.scope(captured))(gated), active, work, heard),
            proved,
          ]);
          /* Whatever `work` made of a held read — availability turns a failed one into "temporarily unavailable" —
             a refused fence is the answer, as it was when the fence was read first. */
          if (membership.status === 'rejected') {
            settledFence = true;
            if (due) clearImmediate(due);
            if (finishing) await finishing.answers.catch(() => {});
            own = undefined;
            throw membership.reason;
          }
          if (answer.status === 'rejected') {
            settledFence = true;
            if (due) clearImmediate(due);
            if (finishing) await finishing.answers.catch(() => {});
            throw answer.reason;
          }
          return finishWithFence(answer.value);
        },
        fence,
        undefined,
        false,
        route,
      ).catch((error: unknown) => {
        throw own ? own.error : error;
      });
    };
    const batch = <C, T>(
      input: C,
      open: (captured: C, lease: Snapshot) => Promise<RowScope>,
      work: (reads: ScopedReads) => T | Promise<T>,
      fence: ((captured: C) => ReadFence) | undefined,
      ahead: Readonly<{ scope: (captured: C) => RowScope; proof: (captured: C, lease: Snapshot) => Promise<void> }> | undefined,
      route: (captured: C) => Route,
    ): Promise<T> => batchCore(input, open, work, fence, ahead, route, false).then((res) => res.value);
    // Arguments captured now, as `invoke` captures them; no snapshot is leased.
    const bindLater = <A>(input: A, make: (captured: A) => ScopedReads): Promise<ScopedReads> => {
      try {
        active();
        return Promise.resolve(make(captureTenantData(input)));
      } catch (error) {
        return refusedBefore(error);
      }
    };
    const source: TenantReadSource = Object.freeze({
      ownership: owned,
      /* Each read in the message that begins its snapshot (`on`'s `lead`), judged as the parameterized read judges its
         own (tenantStorePostgres.ts). */
      readMembership: (lookup: TenantMembershipLookup) =>
        invoke(
          lookup,
          (query, lease) => postgresTenantMembershipLookupRows(owner, query, lease.lead ?? denyTenant()),
          undefined,
          (query) => postgresTenantMembershipLookupStatement(owner, query),
          false,
          // The membership store's rows, which no policy binds.
          () => null,
          'none',
        ),
      readMemberships: (lookup: TenantMembershipListLookup) => {
        let asked: { readonly sql: string; readonly instant: number } | undefined;
        return invoke(
          lookup,
          (query, lease) => postgresTenantMembershipsRows(owner, query, lease.lead ?? denyTenant(), asked!.instant, clock),
          undefined,
          (query) => (asked = postgresTenantMembershipsStatement(owner, query, clock)).sql,
          false,
          () => null,
          'none',
        );
      },
      assertCurrent: (evidence: TenantMembershipEvidence) =>
        invoke(
          evidence,
          (value, lease) => current(lease, value),
          (value) => ({ kind: 'tenant', evidence: value }),
          undefined,
          true,
          (value) => value.tenantId,
        ),
      scopeReads: (evidence: TenantMembershipEvidence, rows: RowScope) =>
        invoke(
          { evidence, rows },
          async (captured, lease) => {
            await current(lease, captured.evidence);
            return bind(
              composeTenantReadScope(owned, captured.evidence, captured.rows, allTrue),
              (next) => current(next, captured.evidence),
              { kind: 'tenant', evidence: captured.evidence },
              captured.evidence.tenantId,
            );
          },
          (captured) => ({ kind: 'tenant', evidence: captured.evidence }),
          undefined,
          false,
          (captured) => captured.evidence.tenantId,
        ),
      bindReads: (evidence: TenantMembershipEvidence, rows: RowScope) =>
        bindLater({ evidence, rows }, (captured) =>
          bind(
            composeTenantReadScope(owned, captured.evidence, captured.rows, allTrue),
            (next) => current(next, captured.evidence),
            { kind: 'tenant', evidence: captured.evidence },
            captured.evidence.tenantId,
          ),
        ),
      together: <T>(evidence: TenantMembershipEvidence, work: () => Promise<T>): Promise<T> =>
        togetherOf({ kind: 'tenant', evidence }, work),
      togetherFenced: <T>(
        evidence: TenantMembershipEvidence,
        work: () => Promise<T>,
        options?: { readonly lastWave?: boolean },
      ): Promise<{ value: T; fenced: boolean }> => togetherFencedOf({ kind: 'tenant', evidence }, work, options),
      lastWave: markLastWave,
      withReads: <T>(evidence: TenantMembershipEvidence, rows: RowScope, work: (reads: ScopedReads) => T | Promise<T>) =>
        batch(
          { evidence, rows },
          async (captured, lease) => {
            await current(lease, captured.evidence);
            return composeTenantReadScope(owned, captured.evidence, captured.rows, allTrue);
          },
          work,
          (captured) => ({ kind: 'tenant', evidence: captured.evidence }),
          {
            scope: (captured) => composeTenantReadScope(owned, captured.evidence, captured.rows, allTrue),
            proof: (captured, lease) => current(lease, captured.evidence),
          },
          (captured) => captured.evidence.tenantId,
        ),
      /* Its statement rides in the message that begins the snapshot (`lead`), as a membership list's does. */
      readPlatformMembership: (lookup: PlatformMembershipLookup) =>
        invoke(
          lookup,
          (query, lease) => postgresPlatformMembershipRows(owner, query, lease.lead ?? denyTenant()),
          undefined,
          (query) => postgresPlatformMembershipStatement(owner, query),
          false,
          () => null,
          'none',
        ),
      /* Both statements in the message that begins the snapshot, each answer judged as its own read judges it: the
         two were asked at once on a snapshot apiece, a round trip and a reader more on every arrival. */
      readMembershipsWithPlatform: (lookup: TenantMembershipListLookup, platform: PlatformMembershipLookup) => {
        let asked: { readonly sql: string; readonly instant: number } | undefined;
        return invoke(
          { lookup, platform },
          (query, lease) => {
            if (lease.leads?.length !== 2) return denyTenant();
            return Object.freeze({
              memberships: postgresTenantMembershipsRows(owner, query.lookup, lease.leads[0]!, asked!.instant, clock),
              platform: postgresPlatformMembershipRows(owner, query.platform, lease.leads[1]!),
            });
          },
          undefined,
          (query) => {
            const statements = [
              (asked = postgresTenantMembershipsStatement(owner, query.lookup, clock)).sql,
              postgresPlatformMembershipStatement(owner, query.platform),
            ];
            return () => statements;
          },
          false,
          () => null,
          'none',
        );
      },
      /* The platform's realm reads every tenant's rows its scope reaches, so it reads as the owner. */
      assertPlatformCurrent: (evidence: PlatformMembershipEvidence) =>
        invoke(
          evidence,
          (value, lease) => currentPlatform(lease, value),
          (value) => ({ kind: 'platform', evidence: value }),
          undefined,
          true,
          () => OWNER,
        ),
      // The source recomposes the platform scope itself, as on SQLite.
      scopePlatformReads: (evidence: PlatformMembershipEvidence, rows: RowScope) =>
        invoke(
          { evidence, rows },
          async (captured, lease) => {
            await currentPlatform(lease, captured.evidence);
            return bind(
              composePlatformReadScope(owned, captured.evidence, captured.rows),
              (next) => currentPlatform(next, captured.evidence),
              { kind: 'platform', evidence: captured.evidence },
              OWNER,
            );
          },
          (captured) => ({ kind: 'platform', evidence: captured.evidence }),
          undefined,
          false,
          () => OWNER,
        ),
      bindPlatformReads: (evidence: PlatformMembershipEvidence, rows: RowScope) =>
        bindLater({ evidence, rows }, (captured) =>
          bind(
            composePlatformReadScope(owned, captured.evidence, captured.rows),
            (next) => currentPlatform(next, captured.evidence),
            { kind: 'platform', evidence: captured.evidence },
            OWNER,
          ),
        ),
      withPlatformReads: <T>(evidence: PlatformMembershipEvidence, rows: RowScope, work: (reads: ScopedReads) => T | Promise<T>) =>
        batch(
          { evidence, rows },
          async (captured, lease) => {
            await currentPlatform(lease, captured.evidence);
            return composePlatformReadScope(owned, captured.evidence, captured.rows);
          },
          work,
          (captured) => ({ kind: 'platform', evidence: captured.evidence }),
          {
            scope: (captured) => composePlatformReadScope(owned, captured.evidence, captured.rows),
            proof: (captured, lease) => currentPlatform(lease, captured.evidence),
          },
          () => OWNER,
        ),
      assertSupportCurrent: (evidence: SupportMembershipEvidence) =>
        invoke(
          evidence,
          (value, lease) => currentSupport(lease, value),
          (value) => ({ kind: 'support', evidence: value }),
          undefined,
          true,
          (value) => value.tenantId,
        ),
      /* The dealer's scope, composed by the same rule its own members get, on a
         member view of the support evidence — one rule, so a second cannot
         disagree and quietly widen what a session reads. Fenced on the support
         row, as on SQLite. */
      scopeSupportReads: (evidence: SupportMembershipEvidence, rows: RowScope) =>
        invoke(
          { evidence, rows },
          async (captured, lease) => {
            await currentSupport(lease, captured.evidence);
            return bind(
              composeTenantReadScope(owned, supportAsMember(captured.evidence), captured.rows, allTrue),
              (next) => currentSupport(next, captured.evidence),
              { kind: 'support', evidence: captured.evidence },
              captured.evidence.tenantId,
            );
          },
          (captured) => ({ kind: 'support', evidence: captured.evidence }),
          undefined,
          false,
          (captured) => captured.evidence.tenantId,
        ),
      bindSupportReads: (evidence: SupportMembershipEvidence, rows: RowScope) =>
        bindLater({ evidence, rows }, (captured) =>
          bind(
            composeTenantReadScope(owned, supportAsMember(captured.evidence), captured.rows, allTrue),
            (next) => currentSupport(next, captured.evidence),
            { kind: 'support', evidence: captured.evidence },
            captured.evidence.tenantId,
          ),
        ),
      /* An address is resolved among every tenant's, so as the owner; what the visitor then reads is that tenant's
         alone, its placement proved again under the tenant it resolved to (assertPublicCurrent, the bound reads). */
      resolvePublic: (lookup: TenantPublicLookup) =>
        invoke(
          lookup,
          (value, lease) => resolvePublicIn(lease, value),
          undefined,
          (value) => publicFenceStatement(value),
          false,
          () => OWNER,
        ),
      assertPublicCurrent: (evidence: TenantPublicEvidence) =>
        invoke(
          evidence,
          (value, lease) => currentPublic(lease, value),
          (value) => ({ kind: 'public', evidence: value }),
          undefined,
          true,
          (value) => value.tenantId,
        ),
      // The source recomposes the visitor's scope itself, as on SQLite.
      bindPublicReads: (evidence: TenantPublicEvidence, rows: RowScope) =>
        bindLater({ evidence, rows }, (captured) =>
          bind(
            composePublicReadScope(owned, captured.evidence, captured.rows),
            (next) => currentPublic(next, captured.evidence),
            { kind: 'public', evidence: captured.evidence },
            captured.evidence.tenantId,
          ),
        ),
      bindIntakeReads: (evidence: TenantIntakeEvidence, rows: RowScope) =>
        bindLater({ evidence, rows }, (captured) => {
          const value = captureIntakeEvidence(captured.evidence, owned);
          if (intakePlace(value) !== 'tenant') throw new AppAccessDenied();
          const visitor = intakeVisitor(value);
          return bind(
            composePublicReadScope(owned, visitor, captured.rows),
            (next) => currentPublic(next, visitor),
            { kind: 'public', evidence: visitor },
            visitor.tenantId,
          );
        }),
      // The source recomposes the service's scope itself, as on SQLite.
      bindServiceReads: (evidence: TenantServiceEvidence, rows: RowScope) =>
        bindLater({ evidence, rows }, (captured) => {
          const value = captureServiceEvidence(captured.evidence, owned);
          if (value.place !== 'tenant') throw new AppAccessDenied();
          // `place` is 'tenant', so the service has its tenant.
          return bind(composeServiceScope(owned, value, captured.rows), (next) => currentService(next, value), undefined, value.tenantId);
        }),
      // The source recomposes the link's scope itself, as on SQLite.
      bindLinkReads: (evidence: TenantLinkEvidence, rows: RowScope) =>
        bindLater({ evidence, rows }, (captured) => {
          const value = captureLinkEvidence(captured.evidence, owned);
          return bind(composeLinkScope(owned, value, captured.rows), (next) => currentLink(next, value), undefined, value.tenantId);
        }),
      /* A link, an intake address and the anchors are found among every tenant's rows: as the owner. */
      resolveLink: (lookup: TenantLinkLookup) =>
        invoke(
          lookup,
          async (query, lease) => {
            const { id } = captureLinkLookup(query);
            const row = await findPostgresLink(lease.client, owner.appId, id, clock());
            if (!row) return null;
            const anchors = await readPostgresIntakeAnchors(lease.client, owner, [PLATFORM_TENANT_ID, row.tenant]);
            return linkResolution(row, (tenant) => anchors.get(tenant) ?? null);
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      resolveIntake: (lookup: TenantIntakeLookup) =>
        invoke(
          lookup,
          async (query, lease) => {
            const value = captureIntakeLookup(query, owner),
              sql = intakeAddressQuery(owned, value.column);
            const tenantId = value.address === null ? undefined : intakeTenantOf((await lease.client.query(sql, [value.address])).rows);
            const ids = [...(tenantId === undefined ? [] : [tenantId]), PLATFORM_TENANT_ID];
            const anchors = await readPostgresIntakeAnchors(lease.client, owner, ids);
            return intakeResolution(tenantId, (id) => anchors.get(id) ?? null);
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      resolveIntakeByTenant: (lookup: TenantIntakeTenantLookup) =>
        invoke(
          lookup,
          async (query, lease) => {
            const value = captureIntakeTenantLookup(query, owner);
            const anchors = await readPostgresIntakeAnchors(lease.client, owner, [value.tenantId, PLATFORM_TENANT_ID]);
            return intakeResolutionByTenant(value.tenantId, (id) => anchors.get(id) ?? null);
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      /* What the platform and the jobs read across tenants by design (docs/postgresql.md): as the owner. */
      /* The names in the message that begins the snapshot (`lead`), as the addresses below: one round trip, where
         the read behind its BEGIN and the COMMIT after it were two. */
      readTenantNames: (lookup: TenantNamesLookup) =>
        invoke(
          lookup,
          async (query, lease) => {
            const asked = namesLookup(owned, query);
            if (!asked) return Object.freeze({});
            const rows =
              lease.lead ?? (await lease.client.query(tenantNamesQuery(owned, asked.plan, asked.tenants.length), [asked.tenants])).rows;
            return tenantNamesOf(asked.plan, rows, asked.tenants);
          },
          undefined,
          (query) => () => {
            const asked = namesLookup(owned, query);
            return asked && [tenantNamesStatement(owned, asked.plan, asked.tenants)];
          },
          false,
          () => OWNER,
        ),
      /* Every address and its resolution: inside a boot's shared snapshot (when no RLS backstop isolates OWNER)
         rides behind its BEGIN so boot/reenter drop from 3 flights to 2; otherwise in the message that begins
         a snapshot (`lead`), which on an attestation that stands ends it too. */
      readTenantAddresses: (lookup: TenantAddressesLookup) => {
        const ownKey = `${url}\0${owner.appId}\0${owner.storeId}\0${owner.source.id}`;
        const bridge = !ownerTarget ? sharedAddressSnapshot.getStore() : undefined;
        if (bridge && bridge.ownerKey === ownKey && bridge.isOpen() && !(standbys.pools.length && replicaReadWanted())) {
          return (async () => {
            try {
              active();
              const captured = captureAddressesLookup(owned, captureTenantData(lookup));
              const sql = tenantOwnAddressesStatement(owned, captured) ?? denyTenant();
              const rows = await bridge.queryRows(sql);
              active();
              return ownAddresses(captured, rows);
            } catch (error) {
              return refusedBefore(error);
            }
          })();
        }
        return invoke(
          lookup,
          (query, lease) => ownAddresses(captureAddressesLookup(owned, query), lease.lead ?? denyTenant()),
          undefined,
          (query) => tenantOwnAddressesStatement(owned, captureAddressesLookup(owned, query)) ?? denyTenant(),
          false,
          () => OWNER,
        );
      },
      /* What an arrival asks before anyone is admitted, in one message: the names, the entered tenant's addresses
         and which of the tenants are sandboxes, each the statement its own read sends, behind one BEGIN and ended by
         one COMMIT (`lead`). Each on a snapshot of its own was a flight for the names and one for their COMMIT, one
         for the addresses, and four for the sandboxes (the store's layout, its version, the rows, the COMMIT): seven
         before a chooser could draw, on every page load. The sandbox statement names the store's table, so it rides
         only where the store's layout stands attested on this database (`Lead`); until then, and wherever the
         catalog is attested afresh, the three are asked on the snapshot in their turn, the store attested in full. */
      readTenantMarks: (lookup: TenantMarksLookup) =>
        invoke(
          lookup,
          async (query, lease): Promise<TenantMarks> => {
            const asked = marksAsked(query);
            if (lease.leads) {
              if (lease.leads.length !== asked.statements(true)?.length) return denyTenant();
              return asked.fromLeads(lease.leads);
            }
            const names = asked.names;
            const [nameRows, addressRows, sandboxes] = await Promise.all([
              names
                ? lease.client
                    .query(tenantNamesQuery(owned, names.plan, names.tenants.length), [names.tenants])
                    .then((answer) => answer.rows)
                : ([] as readonly Record<string, unknown>[]),
              asked.addresses
                ? lease.client.query(tenantOwnAddressesStatement(owned, asked.addresses) ?? denyTenant()).then((answer) => answer.rows)
                : ([] as readonly Record<string, unknown>[]),
              asked.sandboxes
                ? (async () => {
                    const rows = postgresSandboxSession(lease.client);
                    if (!(await sandboxStorePresent(rows))) return new Set<string>();
                    const found = await sandboxRows(rows, owner.appId).among(asked.sandboxes!);
                    /* Attested in full just now, on this snapshot: the next arrival's statement may name it. */
                    lease.stores?.keep(SANDBOX_STORE);
                    return found;
                  })()
                : new Set<string>(),
            ]);
            return Object.freeze({
              names: asked.names ? tenantNamesOf(asked.names.plan, nameRows, asked.names.tenants) : Object.freeze({}),
              sandboxes,
              ...(asked.addresses ? { addresses: ownAddresses(asked.addresses, addressRows) } : {}),
            });
          },
          undefined,
          (query) => (stores) => {
            const asked = marksAsked(query);
            return asked.statements(stores?.has(SANDBOX_STORE) === true);
          },
          false,
          () => OWNER,
        ),
      readTenantProfile: (lookup: TenantProfileLookup) =>
        invoke(
          lookup,
          async (query, lease) => {
            const { tenantId, columns } = captureProfileLookup(owned, query);
            const rows = lease.lead ?? (await lease.client.query(tenantProfileQuery(owned, columns), [tenantId])).rows;
            return heldProfile(owned, columns, rows);
          },
          undefined,
          (query) => tenantProfileStatement(owned, query),
          false,
          () => OWNER,
          'profile',
        ),
      readServiceAnchors: (tenantId: string | null) =>
        invoke(
          tenantId,
          async (id, lease) => {
            if (id === null)
              return Object.freeze({
                tenantVersion: null,
                platformVersion: await readPostgresIntakeAnchor(lease.client, owner, PLATFORM_TENANT_ID),
              });
            const validId = parseTenantSelector([id]);
            const anchors = await readPostgresIntakeAnchors(lease.client, owner, [validId, PLATFORM_TENANT_ID]);
            return Object.freeze({
              tenantVersion: anchors.get(validId) ?? null,
              platformVersion: anchors.get(PLATFORM_TENANT_ID) ?? null,
            });
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      readActiveTenants: (options?: ActiveTenantsQuery) =>
        invoke(
          options ?? {},
          async (query, lease): Promise<readonly ActiveTenant[]> => {
            const active = await readPostgresActiveTenants(lease.client, owner);
            return readActiveWith(owned, query, active, async (sql) => (await lease.client.query(sql)).rows as Record<string, unknown>[]);
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      readHosts: () =>
        invoke(
          null,
          async (_none, lease) => postgresTenantHostOps(lease.client, () => {}).list(),
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      readSandboxClocks: () =>
        invoke(
          null,
          async (_none, lease) => {
            const rows = postgresSandboxSession(lease.client);
            return (await sandboxStorePresent(rows)) ? sandboxRows(rows, owner.appId).clocks() : Object.freeze([]);
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      readSandboxes: (tenants: readonly string[]) =>
        invoke(
          sandboxLookup(tenants),
          async (asked, lease) => {
            const rows = postgresSandboxSession(lease.client);
            return (await sandboxStorePresent(rows)) ? sandboxRows(rows, owner.appId).among(asked) : new Set<string>();
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      readDueTimers: (query: DueTimersQuery) =>
        invoke(
          query,
          async (value, lease) => {
            const plan = dueTimersPlan(owned, value);
            const active = plan.tenants ? await readPostgresActiveTenants(lease.client, owner) : [];
            if (plan.tenants && !active.length) return Object.freeze([]);
            return plan.decode((await lease.client.query(plan.sql, plan.params(active))).rows);
          },
          undefined,
          undefined,
          false,
          () => OWNER,
        ),
      // The stores' own rows, which no policy binds: read as the runtime, sharing the request's snapshot when one is open.
      readRecordHistory: (query: RecordHistoryQuery) =>
        inRequest(query, (value, lease) => {
          assertHistoryQuery(value);
          return attestedStore(lease, 'history', (attested) => readPostgresRecordHistory(lease.client, value, attested));
        }),
      readRecordActivity: (query: RecordActivityQuery) =>
        inRequest(query, (value, lease) => {
          assertActivityQuery(value);
          return attestedStore(lease, 'history', (attested) => readPostgresRecordActivity(lease.client, value, attested));
        }),
      readInbox: (query: InboxQuery) =>
        inRequest(query, (value, lease) => {
          assertInboxQuery(value);
          return attestedStore(lease, 'inbox', (attested) => readPostgresInbox(lease.client, value, attested));
        }),
      readEmailOff: (query: EmailSwitchQuery) =>
        inRequest(query, (value, lease) => {
          assertEmailSwitchQuery(value);
          return postgresInboxMail((work) => work(lease.client)).emailOff(value.app, value.recipient);
        }),
      readBranding: (query: BrandingQuery) =>
        inRequest(query, (value, lease) => {
          assertBrandingQuery(value);
          return attestedStore(lease, 'branding', (attested) => readPostgresBranding(lease.client, value, attested));
        }),
      readBrandingLogo: (query: BrandingLogoQuery) =>
        invoke(
          query,
          (value, lease) => {
            assertBrandingLogoQuery(value);
            return attestedStore(lease, 'branding', (attested) => readPostgresBrandingLogo(lease.client, value, attested));
          },
          undefined,
          undefined,
          false,
          () => null,
        ),
      close,
    });
    realmFencings.set(
      source,
      Object.freeze<TenantRealmFencing>({
        togetherPlatform: (evidence, work) => togetherOf({ kind: 'platform', evidence }, work),
        togetherFencedPlatform: (evidence, work, options) => togetherFencedOf({ kind: 'platform', evidence }, work, options),
        togetherFencedSupport: (evidence, work, options) => togetherFencedOf({ kind: 'support', evidence }, work, options),
        togetherFencedPublic: (evidence, work, options) => togetherFencedOf({ kind: 'public', evidence }, work, options),
        withReadsFenced: (evidence, rows, work, options) =>
          batchCore(
            { evidence, rows },
            async (captured, lease) => {
              await current(lease, captured.evidence);
              return composeTenantReadScope(owned, captured.evidence, captured.rows, allTrue);
            },
            work,
            (captured) => ({ kind: 'tenant', evidence: captured.evidence }),
            {
              scope: (captured) => composeTenantReadScope(owned, captured.evidence, captured.rows, allTrue),
              proof: (captured, lease) => current(lease, captured.evidence),
            },
            (captured) => captured.evidence.tenantId,
            true,
            options?.lastWave === true,
          ),
        withPlatformReadsFenced: (evidence, rows, work, options) =>
          batchCore(
            { evidence, rows },
            async (captured, lease) => {
              await currentPlatform(lease, captured.evidence);
              return composePlatformReadScope(owned, captured.evidence, captured.rows);
            },
            work,
            (captured) => ({ kind: 'platform', evidence: captured.evidence }),
            {
              scope: (captured) => composePlatformReadScope(owned, captured.evidence, captured.rows),
              proof: (captured, lease) => currentPlatform(lease, captured.evidence),
            },
            () => OWNER,
            true,
            options?.lastWave === true,
          ),
        ...(ownerTarget
          ? {}
          : {
              readDiscoveryWithMarks: (
                lookup: TenantMembershipListLookup,
                platform: PlatformMembershipLookup | undefined,
                marks: TenantMarksLookup,
              ) => {
                let askedList: { readonly sql: string; readonly instant: number } | undefined;
                let askedMarks: ReturnType<typeof marksAsked> | undefined;
                let marksCount = 0;
                return invoke(
                  { lookup, platform, marks },
                  (query, lease) => {
                    const base = query.platform ? 2 : 1;
                    const leads = lease.leads;
                    if (!leads || leads.length !== base + marksCount) return denyTenant();
                    const memberships = postgresTenantMembershipsRows(owner, query.lookup, leads[0]!, askedList!.instant, clock);
                    const plat = query.platform ? postgresPlatformMembershipRows(owner, query.platform, leads[1]!) : undefined;
                    const foundMarks = marksCount > 0 && askedMarks ? askedMarks.fromLeads(leads.slice(base)) : undefined;
                    return Object.freeze({
                      memberships,
                      ...(query.platform ? { platform: plat } : {}),
                      ...(foundMarks ? { marks: foundMarks } : {}),
                    });
                  },
                  undefined,
                  (query) => (stores) => {
                    const stmts = [(askedList = postgresTenantMembershipsStatement(owner, query.lookup, clock)).sql];
                    if (query.platform) stmts.push(postgresPlatformMembershipStatement(owner, query.platform));
                    askedMarks = marksAsked(query.marks);
                    const mStmts = askedMarks.statements(stores?.has(SANDBOX_STORE) === true);
                    marksCount = mStmts ? mStmts.length : 0;
                    if (mStmts) stmts.push(...mStmts);
                    return stmts;
                  },
                  false,
                  () => null,
                );
              },
            }),
        lastWave: markLastWave,
      }),
    );
    sources.add(source);
    registerTenantSourceIdentity(source, { ...owner, canonicalPath: locator });
    return source;
  } catch {
    try {
      await opened?.close();
    } catch {
      /* Construction never publishes its pool. */
    }
    return denyTenant();
  }
}

const NO_PROFILE: Readonly<Record<string, TenantValue>> = Object.freeze({});
/** The tenant's shared profile columns (`auth.tenancy.shared`) for one request, read before its row scope is asked for:
 * nothing is read where the App shares none, nor in the platform realm, where no one tenant is meant. A failed read
 * fails the request; a row scope never guesses a value. */
export function readSharedProfile(
  source: Pick<TenantReadSource, 'readTenantProfile'>,
  app: AppDef,
  tenantId: string,
): Promise<Readonly<Record<string, TenantValue>>> {
  const columns = app.auth?.tenancy?.shared;
  return columns?.length && tenantId !== PLATFORM_TENANT_ID ? source.readTenantProfile({ tenantId, columns }) : Promise.resolve(NO_PROFILE);
}
