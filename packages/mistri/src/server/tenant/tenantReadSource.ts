import { postgresSandboxSession, sandboxRows, sandboxStorePresent } from './tenantSandboxStore.js';
import type { ScopedReads } from '@mistriwork/engine/adapters/adapter.js';
import type { PostgresReadSnapshot } from '@mistriwork/engine/adapters/postgres.js';
import { MAX_REPLICAS, replicaReadWanted } from '@mistriwork/engine/adapters/replicas.js';
import { mapScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
import { snapshotRowScope, type RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { captureTenantData, denyTenant } from '@mistriwork/engine/server/evidence.js';
import { parseTenantSelector, type TenantMembershipEvidence, type TenantMembershipLookup } from './tenantMembership.js';
import { captureTenantOwnership, type TenantOwnershipSnapshot } from './tenantOwnership.js';
import { PLATFORM_TENANT_ID, type PlatformMembershipEvidence, type PlatformMembershipLookup } from './tenantPlatform.js';
import { assertServiceReadCurrent, captureServiceEvidence, composeServiceScope, type TenantServiceEvidence } from './tenantServiceModel.js';
import { AppAccessDenied } from '../app/appAccess.js';
import { composePlatformReadScope, composePublicReadScope, composeTenantReadScope } from './tenantReadScope.js';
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
import { observePostgresSupportMembership, postgresSupportMembershipRows } from './tenantSupportMembershipPostgres.js';
import { postgresTenantLocator, registerTenantSourceIdentity } from './tenantSourceIdentity.js';
import { type TenantMembershipListLookup, type TenantStoreBinding } from './tenantStore.js';
import {
  assertPostgresPlatformMembershipRows,
  assertPostgresPlatformMembershipSnapshot,
  assertPostgresTenantMembershipRows,
  assertPostgresTenantMembershipSnapshot,
  postgresTenantMembershipLookupRows,
  postgresPlatformMembershipRows,
  postgresPlatformMembershipStatement,
  postgresTenantMembershipLookupStatement,
  postgresTenantMembershipsRows,
  postgresTenantMembershipsStatement,
  readPostgresActiveTenants,
  readPostgresIntakeAnchor,
  readPostgresIntakeAnchors,
  readPostgresMembershipDisplayName,
} from './tenantStorePostgres.js';
import { tenantBackstop } from './tenantConnections.js';
import { pinPostgresTenantRelationsStatement, postgresPinnedRelationIds, tenantCatalogTrust } from './tenantPostgresCatalog.js';
import {
  captureAddressesLookup,
  captureIntakeEvidence,
  captureIntakeLookup,
  captureIntakeTenantLookup,
  intakeAddressQuery,
  intakePlace,
  intakeTenantOf,
  tenantOwnAddressesStatement,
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
import {
  type EmailSwitchQuery,
  assertEmailSwitchQuery,
  sandboxLookup,
  intakeResolution,
  intakeResolutionByTenant,
  type TenantNamesLookup,
  type TenantMarks,
  type TenantMarksLookup,
  type TenantRealmFencing,
  namesLookup,
  sources,
  refusedBefore,
  type PostgresReadFence as ReadFence,
  registerTenantRealmFencing,
  type TenantReadSource,
} from './tenantReadSourceShared.js';
export {
  advisoryRecords,
  captureTenantReadSource,
  readSharedProfile,
  tenantRealmFencingOf,
  type TenantReadSource,
} from './tenantReadSourceShared.js';
export { openSqliteTenantReadSource } from './tenantReadSourceSqlite.js';

import {
  SANDBOX_STORE,
  assertFenceRowsFor,
  buildMarksAsked,
  ownAddresses,
  publicFenceRows as parsePublicFenceRows,
  publicFenceStatement as buildPublicFenceStatement,
} from './tenantReadSourcePostgresHelpers.js';
import { OWNER, createPostgresReadSnapshots, type Route, type Snapshot } from './tenantReadSourcePostgresSnapshots.js';
import { createPostgresSharedReadSupport, sharedAddressSnapshot } from './tenantReadSourcePostgresShared.js';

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
export async function openPostgresTenantReadSource(
  url: string,
  ownership: TenantOwnershipSnapshot,
  store: TenantStoreBinding,
  now: () => number = Date.now,
  replicas: readonly string[] = [],
  trustFor: number = tenantCatalogTrust(),
): Promise<TenantReadSource> {
  let snapshots: Awaited<ReturnType<typeof createPostgresReadSnapshots>> | undefined;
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
    const physicalIds = new Map(Object.entries(owned.resources).map(([logical, physical]) => [physical, logical]));
    const logicalIds = new Map(Object.entries(owned.resources));
    const toPhysical = (id: string): string => logicalIds.get(id) ?? denyTenant();
    const toLogical = (id: string): string => physicalIds.get(id) ?? denyTenant();
    const physicalSchema = mapScopeCatalog(owned.physicalSchema, new Map([...physicalIds.keys()].map((id) => [id, id])));
    // A snapshot, so every read's composition with it is kept (tenantReadScope.ts).
    const allTrue: RowScope = snapshotRowScope(owned.schema, Object.fromEntries([...logicalIds.keys()].map((id) => [id, true])));
    // The App's relations only: the store takes no pin, and is attested in the snapshot that attests the catalog.
    // Under the RLS backstop the restricted runtime role holds no privilege on platform-only tables, so its pool pins
    // only tenant-reachable (`tenant` and `global`) relations while the owner pool pins every relation.
    const ownerPin = pinPostgresTenantRelationsStatement([...physicalIds.keys()]) ?? denyTenant();
    const tenantPin = pinPostgresTenantRelationsStatement(postgresPinnedRelationIds(owned, 'tenant')) ?? 'SELECT 1';
    const pin = tenantBackstop(url) ? tenantPin : ownerPin;
    const pinProfile = owned.profile ? (pinPostgresTenantRelationsStatement([toPhysical(owned.profile)]) ?? pin) : pin;
    snapshots = await createPostgresReadSnapshots({
      url,
      owned,
      owner,
      pin,
      ownerPin,
      pinProfile,
      replicas,
      trustFor,
    });
    const { style, ownerTarget, hasStandbys, active, close, trusted, attestedStore, invoke, targetForRoute } = snapshots;
    const publicFenceStatement = (lookup: TenantPublicLookup): string => buildPublicFenceStatement(owned, owner, lookup);
    const publicFenceRows = (lookup: TenantPublicLookup, rows: readonly Record<string, unknown>[]): TenantPublicResolution | null =>
      parsePublicFenceRows(owner, lookup, rows);
    const clock = () => {
      const instant = now();
      active();
      return instant;
    };
    const marksAsked = (query: TenantMarksLookup) => buildMarksAsked(owned, owner, query);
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
    const assertFenceRows = (fence: ReadFence, rows: readonly Record<string, unknown>[]): void =>
      assertFenceRowsFor(owned, owner, clock, fence, rows);
    const fenceRoute = (fence: ReadFence): Route => (fence.kind === 'platform' ? OWNER : fence.evidence.tenantId);
    const { togetherOf, togetherFencedOf, markLastWave, lookAhead, inRequest, bind, batchCore, batch, bindLater } =
      createPostgresSharedReadSupport({
        url,
        owned,
        owner,
        physicalSchema,
        style,
        toPhysical,
        toLogical,
        pinProfile,
        hasOwnerTarget: ownerTarget !== undefined,
        hasStandbys,
        active,
        trusted,
        targetForRoute,
        invoke,
        revalidateFence,
        assertFenceRows,
        fenceRoute,
        policed: new Set(
          tenantBackstop(url)
            ? Object.entries(owned.ownership).flatMap(([id, rule]) => (rule.kind === 'tenant' ? [owned.resources[id]!] : []))
            : [],
        ),
      });
    const source: TenantReadSource = Object.freeze({
      ownership: owned,
      /* Each read in the message that begins its snapshot (`on`'s `lead`), judged as the parameterized read judges its
         own (tenantStorePostgres.ts). */
      readMembership: (lookup: TenantMembershipLookup) =>
        invoke(
          lookup,
          async (query, lease) => {
            const found = postgresTenantMembershipLookupRows(owner, query, lease.lead ?? denyTenant());
            if (!found) return null;
            const displayName = await readPostgresMembershipDisplayName(lease.client, owner, found.tenantId, found.membershipId);
            return displayName !== undefined ? captureTenantData({ ...found, displayName }) : found;
          },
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
          async (query, lease) => {
            const list = postgresTenantMembershipsRows(owner, query, lease.lead ?? denyTenant(), asked!.instant, clock);
            if (!list.length) return list;
            const enriched = await Promise.all(
              list.map(async (entry) => {
                const displayName = await readPostgresMembershipDisplayName(lease.client, owner, entry.tenantId, entry.membershipId);
                return displayName !== undefined ? { ...entry, displayName } : entry;
              }),
            );
            return captureTenantData(enriched);
          },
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
      lookAhead,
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
        if (bridge && bridge.ownerKey === ownKey && bridge.isOpen() && !(hasStandbys() && replicaReadWanted())) {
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
            const nameRows = names
              ? (await lease.client.query(tenantNamesQuery(owned, names.plan, names.tenants.length), [names.tenants])).rows
              : ([] as readonly Record<string, unknown>[]);
            const addressRows = asked.addresses
              ? (await lease.client.query(tenantOwnAddressesStatement(owned, asked.addresses) ?? denyTenant())).rows
              : ([] as readonly Record<string, unknown>[]);
            let sandboxes: ReadonlySet<string> = new Set();
            if (asked.sandboxes) {
              const rows = postgresSandboxSession(lease.client);
              if (await sandboxStorePresent(rows)) {
                sandboxes = await sandboxRows(rows, owner.appId).among(asked.sandboxes);
                /* Attested in full just now, on this snapshot: the next arrival's statement may name it. */
                lease.stores?.keep(SANDBOX_STORE);
              }
            }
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
            const active = await readPostgresActiveTenants(lease.client, owner, query.limit);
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
    registerTenantRealmFencing(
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
      await snapshots?.close();
    } catch {
      /* Construction never publishes its pool. */
    }
    return denyTenant();
  }
}
