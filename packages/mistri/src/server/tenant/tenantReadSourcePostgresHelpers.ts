/**
 * Pure PostgreSQL fence, marks, and address-resolution helpers extracted from
 * `tenantReadSource.ts`.
 */
import { denyTenant } from '@mistriwork/engine/server/evidence.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import type { TenantOwnershipSnapshot } from './tenantOwnership.js';
import { PLATFORM_TENANT_ID } from './tenantPlatform.js';
import {
  assertPublicResolved,
  capturePublicEvidence,
  capturePublicLookup,
  publicLookupOf,
  publicResolution,
  publicTenantOf,
  type TenantPublicLookup,
  type TenantPublicResolution,
} from './tenantPublicRead.js';
import { assertSupportEvidenceObserved } from './tenantSupportMembership.js';
import { postgresSupportMembershipRows, postgresSupportMembershipStatement } from './tenantSupportMembershipPostgres.js';
import type { TenantStoreBinding } from './tenantStore.js';
import {
  assertPostgresPlatformMembershipRows,
  assertPostgresTenantMembershipRows,
  postgresPlatformMembershipEvidenceStatement,
  postgresTenantMembershipStatement,
} from './tenantStorePostgres.js';
import {
  captureAddressesLookup,
  heldAddress,
  intakeAddressQuery,
  literal,
  ownAddressResolution,
  tenantOwnAddress,
  tenantOwnAddressesStatement,
  type TenantAddresses,
  type TenantAddressesLookup,
} from './tenantIntakeModel.js';
import { tenantNamesOf, tenantNamesStatement } from './tenantNames.js';
import { sandboxAmongStatement } from './tenantSandboxStore.js';
import { TENANT_TABLES } from './tenantStoreContract.js';
import {
  namesLookup,
  sandboxLookup,
  type PostgresReadFence as ReadFence,
  type TenantMarks,
  type TenantMarksLookup,
} from './tenantReadSourceShared.js';

const TENANT_ANCHOR_TABLE = runtimeTable('postgres', TENANT_TABLES.tenant);

/* The sandbox store in a snapshot's ledger of attested stores (`attestedStore`). */
export const SANDBOX_STORE = 'sandbox';

export function publicFenceStatement(owned: TenantOwnershipSnapshot, owner: TenantStoreBinding, lookup: TenantPublicLookup): string {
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
}

export function publicFenceRows(
  owner: TenantStoreBinding,
  lookup: TenantPublicLookup,
  rows: readonly Record<string, unknown>[],
): TenantPublicResolution | null {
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
}

export function fenceSqlFor(owned: TenantOwnershipSnapshot, owner: TenantStoreBinding, fence: ReadFence): string {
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
      return publicFenceStatement(owned, owner, publicLookupOf(capturePublicEvidence(fence.evidence, owned)));
  }
}

export function assertFenceRowsFor(
  owned: TenantOwnershipSnapshot,
  owner: TenantStoreBinding,
  clock: () => number,
  fence: ReadFence,
  rows: readonly Record<string, unknown>[],
): void {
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
      assertPublicResolved(value, publicFenceRows(owner, publicLookupOf(value), rows), clock());
      break;
    }
  }
}

export function fenceKeyOf(f: ReadFence): string {
  return f.kind === 'tenant'
    ? `t\0${f.evidence.tenantId}\0${f.evidence.accountId}\0${f.evidence.membershipId}\0${f.evidence.membershipVersion}\0${f.evidence.tenantVersion}\0${f.evidence.validUntil}\0${f.evidence.roles.join(',')}`
    : f.kind === 'platform'
      ? `p\0${f.evidence.accountId}\0${f.evidence.membershipId}\0${f.evidence.membershipVersion}\0${f.evidence.platformVersion}\0${f.evidence.validUntil}\0${f.evidence.roles.join(',')}`
      : f.kind === 'support'
        ? `s\0${f.evidence.tenantId}\0${f.evidence.supportId}\0${f.evidence.membershipVersion}\0${f.evidence.tenantVersion}\0${f.evidence.parentId}\0${f.evidence.parentVersion}\0${f.evidence.platformVersion}\0${f.evidence.validUntil}\0${f.evidence.roles.join(',')}`
        : `u\0${f.evidence.tenantId}\0${f.evidence.tenantVersion}\0${f.evidence.platformVersion}\0${f.evidence.validUntil}\0${f.evidence.column}\0${f.evidence.address ?? ''}`;
}

/** A tenant's own addresses from `tenantOwnAddressesStatement`'s rows: each kind's held address, where it resolves back to this tenant alone. */
export function ownAddresses(lookup: TenantAddressesLookup, rows: readonly Record<string, unknown>[]): TenantAddresses {
  const found: Record<string, string> = {};
  for (const kind of Object.keys(lookup.columns)) {
    if (lookup.columns[kind as keyof typeof lookup.columns] === undefined) continue;
    const own = rows.filter((row) => row.kind === kind);
    const address = heldAddress(own);
    const mine = address && tenantOwnAddress(lookup.tenantId, address, ownAddressResolution(own));
    if (mine) found[kind] = mine;
  }
  return Object.freeze(found) as TenantAddresses;
}

/**
 * What an arrival's marks ask (`readTenantMarks`), each part checked as its own read checks it, and the
 * statements they are sent as, in the one order their answers are read in: names, addresses, sandboxes. Asked
 * with the sandbox store unattested, no statement at all: the store's layout is read first, on the snapshot.
 */
export function buildMarksAsked(owned: TenantOwnershipSnapshot, owner: TenantStoreBinding, query: TenantMarksLookup) {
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
}
