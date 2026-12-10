/**
 * Engine-specific storage adapters (SQLite and PostgreSQL) for tenant administration
 * maintenance transactions, membership queries, and invitation/journal attestation.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { TransactionOperations } from '@mistriwork/engine/adapters/adapter.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { captureTenantData, denyTenant } from '@mistriwork/engine/server/evidence.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import type {
  AdministrationMembershipImage as MembershipImage,
  AdministrationTenantImage as TenantImage,
} from '../../shared/tenantAdministration.js';
import { PLATFORM_TENANT_ID } from '../../shared/tenantContext.js';
import type { AppAuthRuntimeBinding } from '../auth/auth.js';
import { assertAuthStoreSeparation, captureAuthStoreExclusion } from '../auth/authStoreSeparation.js';
import { membershipImage, tenantImage } from './tenantAdministrationImages.js';
import {
  assertSqliteTenantAdministrationJournal,
  createSqliteTenantAdministrationJournal,
  type TenantAdministrationJournal,
} from './tenantAdministrationJournal.js';
import {
  assertPostgresTenantAdministrationJournal,
  createPostgresTenantAdministrationJournal,
} from './tenantAdministrationJournalPostgres.js';
import { decodePlatformRoles } from './tenantAdministrationModel.js';
import * as assistantSwitches from './tenantAssistantSwitch.js';
import { tenantAdapter } from './tenantConnections.js';
import { postgresDecisionSwitch, sqliteDecisionSwitch, type DecisionSwitchStore } from './tenantDecisionSwitch.js';
import { decodeDelegateMembership, decodeDelegateTenants, type DelegateMembership } from './tenantDelegation.js';
import { assertLinkedTenantInvitations } from './tenantInvitationLinks.js';
import { assertLinkedPostgresTenantInvitations, postgresInvitationStoragePresent } from './tenantInvitationLinksPostgres.js';
import { assertSqliteTenantInvitations, createSqliteTenantInvitations } from './tenantInvitationStore.js';
import { assertPostgresTenantInvitations, createPostgresTenantInvitations } from './tenantInvitationStorePostgres.js';
import { createSqliteInvitationTransaction, type InvitationTransaction } from './tenantInvitationTransaction.js';
import { createPostgresInvitationTransaction } from './tenantInvitationTransactionPostgres.js';
import {
  createSqliteTenantAdministration,
  readSqliteMembershipDisplayName,
  TENANT_TABLES,
  type TenantStoreAdministration,
  type TenantStoreBinding,
} from './tenantStore.js';
import { createPostgresTenantAdministration, readPostgresMembershipDisplayName } from './tenantStorePostgres.js';
import { assertSqliteSupportAudit, createSqliteSupportAuditOwner } from './tenantSupportAudit.js';
import type { SupportAuditKey, SupportAuditOwner } from './tenantSupportAuditContract.js';

function readTenant(db: DatabaseSync, id: string): TenantImage | null {
  const row = db
    .prepare(
      `SELECT id AS tenantId, status, version FROM main."${TENANT_TABLES.tenant}"
    WHERE id = ? COLLATE BINARY AND kind = 'tenant'`,
    )
    .get(id);
  if (!row) return null;
  tenantImage(row);
  return captureTenantData(row);
}

function readTenants(db: DatabaseSync, ids: readonly string[]): Map<string, TenantImage> {
  const result = new Map<string, TenantImage>();
  if (!ids.length) return result;
  const rows = db
    .prepare(
      `SELECT id AS tenantId, status, version FROM main."${TENANT_TABLES.tenant}"
    WHERE id IN (${ids.map(() => '?').join(',')}) COLLATE BINARY AND kind = 'tenant'`,
    )
    .all(...ids);
  for (const row of rows) {
    tenantImage(row);
    const image = captureTenantData(row);
    result.set(image.tenantId, image);
  }
  return result;
}

function readMembership(db: DatabaseSync, tenantId: string, id: string): MembershipImage | null {
  const row = db
    .prepare(
      `SELECT id AS membershipId, tenant_id AS tenantId, account_id AS accountId, status, version,
    roles_json AS roles, valid_until AS validUntil FROM main."${TENANT_TABLES.membership}"
    WHERE id = ? COLLATE BINARY AND tenant_id = ? COLLATE BINARY AND kind = 'member'`,
    )
    .get(id, tenantId);
  if (!row) return null;
  if (typeof row.roles !== 'string') return denyTenant();
  const value = { ...row, roles: JSON.parse(row.roles) };
  membershipImage(value);
  return captureTenantData(value);
}

export type StoreSession = DatabaseSync | PgQuery;

/** The engine half of the administration owner: one maintenance transaction
 * on the store's own writer and queue, and the reads and facades composed on
 * it. Policy, sessions, receipts and every authorization rule stay in the one
 * owner below; neither engine decides or grants anything. */
export interface AdministrationStore {
  readonly invitationStorage: boolean;
  supportAudit?(session: StoreSession, operations: TransactionOperations, active: () => void): SupportAuditOwner;
  maintenance<T>(
    verify: (session: StoreSession) => void | Promise<void>,
    work: (session: StoreSession, operations: TransactionOperations, assertCurrent: () => void) => Promise<T>,
  ): Promise<T>;
  assertJournal(session: StoreSession): void | Promise<void>;
  assertInvitations(session: StoreSession): void | Promise<void>;
  invitations(session: StoreSession, operations: TransactionOperations, active: () => void): InvitationTransaction['invitations'];
  invitationTransaction(
    session: StoreSession,
    operations: TransactionOperations,
    active: () => void,
    assertCurrent: () => void,
  ): InvitationTransaction;
  /** `lock` holds the row for the rest of a mutating transaction where the
   * engine has row locks; SQLite's writer fence already holds everything. */
  readTenant(session: StoreSession, id: string, lock?: boolean): TenantImage | null | Promise<TenantImage | null>;
  /** Batched read of multiple tenant images in one statement. */
  readTenants(session: StoreSession, ids: readonly string[]): Map<string, TenantImage> | Promise<Map<string, TenantImage>>;
  readMembership(
    session: StoreSession,
    tenantId: string,
    id: string,
    lock?: boolean,
  ): MembershipImage | null | Promise<MembershipImage | null>;
  readMembershipDisplayName(session: StoreSession, tenantId: string, id: string): string | undefined | Promise<string | undefined>;
  /** Filtered by status and by the complete role set before the bound, in byte order.
   * `excludeAccount` leaves out one account's own row, before the bound too. */
  listMemberships(
    session: StoreSession,
    tenantId: string,
    after: string,
    activeOnly: boolean,
    roles: readonly string[],
    limit: number,
    excludeAccount?: string,
  ): Record<string, unknown>[] | Promise<Record<string, unknown>[]>;
  /** A delegate's own member row in an active tenant — never a support or
   * platform row — or null. `lock` takes the tenant row, then it, FOR UPDATE
   * where the engine has row locks: the order every administrative change takes. */
  readAccountMembership(
    session: StoreSession,
    tenantId: string,
    accountId: string,
    lock?: boolean,
  ): DelegateMembership | null | Promise<DelegateMembership | null>;
  /** The id of the account's live (active or invited) member row in a tenant, whatever the tenant's status. */
  liveMembershipId(session: StoreSession, tenantId: string, accountId: string): string | null | Promise<string | null>;
  /** The roles of the account's active, unexpired member row in `@platform`,
   * while that tenant row is active, and when it expires; or null. Read only for
   * a policy with a `platformRole` rule. `lock` holds both rows FOR SHARE to
   * COMMIT where the engine has row locks, so a demotion waits for the change. */
  readPlatformRoles(
    session: StoreSession,
    accountId: string,
    now: number,
    lock?: boolean,
  ): ReturnType<typeof decodePlatformRoles> | Promise<ReturnType<typeof decodePlatformRoles>>;
  /** Every active tenant where the account holds an active, unexpired member row. */
  listAccountTenants(
    session: StoreSession,
    accountId: string,
    now: number,
  ): ReturnType<typeof decodeDelegateTenants> | Promise<ReturnType<typeof decodeDelegateTenants>>;
  journal(session: StoreSession, operations: TransactionOperations, active: () => void): TenantAdministrationJournal;
  administration(session: StoreSession, operations: TransactionOperations, active: () => void): TenantStoreAdministration;
  /** The assistant store's switch, conversations and counts, on this transaction's session. */
  assistant(session: StoreSession): assistantSwitches.AssistantSwitchStore;
  /** The decision store's switches, records and usage, on this transaction's session. */
  decisions(session: StoreSession): DecisionSwitchStore;
  close(): Promise<void>;
}

const invitationTables = `SELECT 1 FROM main.sqlite_schema WHERE substr(name, 1, 20) = '__mistri_invitation_' COLLATE NOCASE LIMIT 1`;

/** The existing business file, never native auth's, on a private writer. */
export async function openSqliteAdministrationStore(
  path: string,
  owner: TenantStoreBinding,
  auth: AppAuthRuntimeBinding,
  authStore: string,
  invitations: boolean,
  supportKey?: SupportAuditKey,
): Promise<AdministrationStore> {
  const excluded = captureAuthStoreExclusion(path);
  assertAuthStoreSeparation(authStore, excluded);
  auth.assertCurrent();
  const writer = new SqliteAdapter(excluded.path, 'Private tenant administration');
  try {
    let invitationStorage = false;
    await writer.runtimeMaintenanceTransaction(
      (db) => {
        auth.assertCurrent();
        assertAuthStoreSeparation(authStore, excluded);
        assertSqliteTenantAdministrationJournal(db, owner);
        if (supportKey) assertSqliteSupportAudit(db, owner, supportKey);
        invitationStorage = !!db.prepare(invitationTables).get();
        if (invitations || invitationStorage) assertLinkedTenantInvitations(db, owner);
      },
      async () => {},
    );
    auth.assertCurrent();
    assertAuthStoreSeparation(authStore, excluded);
    const sqlite = (session: StoreSession) => session as DatabaseSync;
    return Object.freeze<AdministrationStore>({
      invitationStorage,
      ...(supportKey
        ? {
            supportAudit: (session: StoreSession, operations: TransactionOperations, active: () => void) =>
              createSqliteSupportAuditOwner(sqlite(session), operations, owner, supportKey, active),
          }
        : {}),
      maintenance: (verify, work) =>
        writer.runtimeMaintenanceTransaction(
          (db) => {
            // The SQLite writer fence is synchronous, and so is every verifier here.
            // The private support path puts its final native check AFTER every
            // storage check. Ordinary maintenance retains its exact old ordering.
            if (!supportKey && verify(db) !== undefined) return denyTenant();
            const present = !!db.prepare(invitationTables).get();
            if (present !== invitationStorage) return denyTenant();
            if (present) assertSqliteTenantInvitations(db, owner);
            if (supportKey) {
              assertSqliteSupportAudit(db, owner, supportKey);
              if (verify(db) !== undefined) return denyTenant();
            }
          },
          async (db, operations, assertCurrent) => {
            if (invitationStorage) assertLinkedTenantInvitations(db, owner);
            const result = await work(db, operations, assertCurrent);
            if (invitationStorage) assertLinkedTenantInvitations(db, owner);
            return result;
          },
        ),
      assertJournal: (session) => assertSqliteTenantAdministrationJournal(sqlite(session), owner),
      assertInvitations: (session) => assertSqliteTenantInvitations(sqlite(session), owner),
      invitations: (session, operations, active) => createSqliteTenantInvitations(sqlite(session), operations, owner, active),
      invitationTransaction: (session, operations, active, assertCurrent) =>
        createSqliteInvitationTransaction(sqlite(session), operations, owner, active, assertCurrent),
      readTenant: (session, id) => readTenant(sqlite(session), id),
      readTenants: (session, ids) => readTenants(sqlite(session), ids),
      readMembership: (session, tenantId, id) => readMembership(sqlite(session), tenantId, id),
      readMembershipDisplayName: (session, tenantId, id) => readSqliteMembershipDisplayName(sqlite(session), owner, tenantId, id),
      listMemberships: (session, tenantId, after, activeOnly, roles, limit, excludeAccount) =>
        sqlite(session)
          .prepare(
            `SELECT m.id AS membershipId, m.tenant_id AS tenantId, m.account_id AS accountId,
            m.status, m.version, m.roles_json AS roles, m.valid_until AS validUntil
            FROM main."${TENANT_TABLES.membership}" m
            WHERE m.tenant_id = ? COLLATE BINARY AND m.kind = 'member' AND m.id > ? COLLATE BINARY
              AND m.status IN (${activeOnly ? "'active'" : "'active','invited'"})
              AND NOT EXISTS (SELECT 1 FROM json_each(m.roles_json) r
                WHERE r.type <> 'text' OR r.value NOT IN (${roles.map(() => '?').join(',')}))
              ${excludeAccount === undefined ? '' : 'AND m.account_id <> ? COLLATE BINARY'}
            ORDER BY m.id COLLATE BINARY LIMIT ?`,
          )
          .all(tenantId, after, ...roles, ...(excludeAccount === undefined ? [] : [excludeAccount]), limit) as Record<string, unknown>[],
      readAccountMembership: (session, tenantId, accountId) =>
        decodeDelegateMembership(
          sqlite(session)
            .prepare(
              `SELECT m.id AS membershipId,
            m.tenant_id AS tenantId, m.account_id AS accountId, m.status, m.roles_json AS roles, m.valid_until AS validUntil
            FROM main."${TENANT_TABLES.membership}" m JOIN main."${TENANT_TABLES.tenant}" t ON t.id = m.tenant_id
            WHERE m.tenant_id = ? COLLATE BINARY AND m.account_id = ? COLLATE BINARY AND m.kind = 'member' AND m.status <> 'revoked'
              AND t.kind = 'tenant' AND t.status = 'active'`,
            )
            .get(tenantId, accountId),
        ),
      liveMembershipId: (session, tenantId, accountId) => {
        const row = sqlite(session)
          .prepare(
            `SELECT id FROM main."${TENANT_TABLES.membership}"
            WHERE tenant_id = ? COLLATE BINARY AND account_id = ? COLLATE BINARY AND kind = 'member' AND status <> 'revoked'`,
          )
          .get(tenantId, accountId);
        return typeof row?.id === 'string' ? row.id : null;
      },
      readPlatformRoles: (session, accountId, now) =>
        decodePlatformRoles(
          sqlite(session)
            .prepare(
              `SELECT m.roles_json AS roles, m.valid_until AS validUntil
            FROM main."${TENANT_TABLES.membership}" m JOIN main."${TENANT_TABLES.tenant}" t ON t.id = m.tenant_id
            WHERE t.id = ? COLLATE BINARY AND t.kind = 'platform' AND t.status = 'active'
              AND m.account_id = ? COLLATE BINARY AND m.kind = 'member' AND m.status = 'active' AND m.valid_until > ?`,
            )
            .get(PLATFORM_TENANT_ID, accountId, now),
        ),
      listAccountTenants: (session, accountId, now) =>
        decodeDelegateTenants(
          sqlite(session)
            .prepare(
              `SELECT m.tenant_id AS tenantId,
            m.roles_json AS roles FROM main."${TENANT_TABLES.membership}" m JOIN main."${TENANT_TABLES.tenant}" t ON t.id = m.tenant_id
            WHERE m.account_id = ? COLLATE BINARY AND m.kind = 'member' AND m.status = 'active' AND m.valid_until > ?
              AND t.kind = 'tenant' AND t.status = 'active' ORDER BY m.tenant_id COLLATE BINARY LIMIT 257`,
            )
            .all(accountId, now),
        ),
      journal: (session, operations, active) => createSqliteTenantAdministrationJournal(sqlite(session), operations, owner, active),
      administration: (session, operations, active) => createSqliteTenantAdministration(sqlite(session), operations, owner, active),
      assistant: (session) => assistantSwitches.sqliteAssistantSwitch(sqlite(session), owner.appId),
      decisions: (session) => sqliteDecisionSwitch(sqlite(session), owner.appId),
      close: () => writer.close(),
    });
  } catch (error) {
    await writer.close().catch(() => {});
    throw error;
  }
}

/** The store on a PostgreSQL tenant source. A database is not a file native
 * auth could alias; a postgres:// auth store is separated when native auth
 * opens. The store and journal are attested and pinned at the start of every
 * maintenance transaction and again before COMMIT, and a mutation reads the
 * tenant row, then the membership row, FOR UPDATE: its before-images are what
 * it changes, in the lock order the business fence shares. */
export async function openPostgresAdministrationStore(
  url: string,
  owner: TenantStoreBinding,
  auth: AppAuthRuntimeBinding,
): Promise<AdministrationStore> {
  auth.assertCurrent();
  // Administration manages every tenant by design: under the backstop, as the owner (tenantConnections.ts).
  const writer = tenantAdapter(url, 'Private tenant administration', false, 'owner');
  try {
    let invitationStorage: boolean | undefined;
    const attestInvitations = async (client: PgQuery) => {
      const present = await postgresInvitationStoragePresent(client);
      if (invitationStorage !== undefined && invitationStorage !== present) return denyTenant();
      invitationStorage = present;
      if (present) await assertLinkedPostgresTenantInvitations(client, owner);
    };
    await writer.runtimeMaintenanceTransaction(
      async (client) => {
        auth.assertCurrent();
        await assertPostgresTenantAdministrationJournal(client, owner);
        await attestInvitations(client);
      },
      async () => {},
    );
    auth.assertCurrent();
    const pg = (session: StoreSession) => session as PgQuery;
    // A lone surrogate would be stored, and so matched, as U+FFFD.
    const wellFormed = (...values: readonly string[]) => {
      if (values.some((value) => /\p{Cs}/u.test(value))) denyTenant();
    };
    return Object.freeze<AdministrationStore>({
      invitationStorage: invitationStorage!,
      maintenance: (verify, work) =>
        writer.runtimeMaintenanceTransaction(async (client) => {
          // Storage checks precede the caller's final native auth observation.
          // The adapter invokes this again after draining work, just before COMMIT.
          await attestInvitations(client);
          await verify(client);
        }, work),
      assertJournal: (session) => assertPostgresTenantAdministrationJournal(pg(session), owner),
      assertInvitations: (session) => assertPostgresTenantInvitations(pg(session), owner),
      invitations: (session, operations, active) => createPostgresTenantInvitations(pg(session), operations, owner, active),
      invitationTransaction: (session, operations, active, assertCurrent) =>
        createPostgresInvitationTransaction(pg(session), operations, owner, active, assertCurrent),
      async readTenant(session, id, lock = false) {
        wellFormed(id);
        const row = (
          await pg(session).query(
            `SELECT id AS "tenantId", status, version FROM ${runtimeTable('postgres', TENANT_TABLES.tenant)}
          WHERE id = $1 AND kind = 'tenant'${lock ? ' FOR UPDATE' : ''}`,
            [id],
          )
        ).rows[0];
        if (!row) return null;
        tenantImage(row);
        return captureTenantData(row);
      },
      async readTenants(session, ids) {
        const result = new Map<string, TenantImage>();
        if (!ids.length) return result;
        wellFormed(...ids);
        const rows = (
          await pg(session).query(
            `SELECT id AS "tenantId", status, version FROM ${runtimeTable('postgres', TENANT_TABLES.tenant)}
          WHERE id = ANY($1::text[]) AND kind = 'tenant'`,
            [[...ids]],
          )
        ).rows;
        for (const row of rows) {
          tenantImage(row);
          const image = captureTenantData(row);
          result.set(image.tenantId, image);
        }
        return result;
      },
      async readMembership(session, tenantId, id, lock = false) {
        wellFormed(tenantId, id);
        const row = (
          await pg(session).query(
            `SELECT id AS "membershipId", tenant_id AS "tenantId", account_id AS "accountId", status, version,
          roles_json AS roles, valid_until::float8 AS "validUntil" FROM ${runtimeTable('postgres', TENANT_TABLES.membership)}
          WHERE id = $1 AND tenant_id = $2 AND kind = 'member'${lock ? ' FOR UPDATE' : ''}`,
            [id, tenantId],
          )
        ).rows[0];
        if (!row) return null;
        if (typeof row.roles !== 'string') return denyTenant();
        const value = { ...row, roles: JSON.parse(row.roles) };
        membershipImage(value);
        return captureTenantData(value);
      },
      async readMembershipDisplayName(session, tenantId, id) {
        wellFormed(tenantId, id);
        return readPostgresMembershipDisplayName(pg(session), owner, tenantId, id);
      },
      async listMemberships(session, tenantId, after, activeOnly, roles, limit, excludeAccount) {
        wellFormed(tenantId, after, ...roles, ...(excludeAccount === undefined ? [] : [excludeAccount]));
        // Identity columns are COLLATE "C": the bound and the order are byte order.
        return (
          await pg(session).query(
            `SELECT m.id AS "membershipId", m.tenant_id AS "tenantId", m.account_id AS "accountId",
            m.status, m.version, m.roles_json AS roles, m.valid_until::float8 AS "validUntil"
          FROM ${runtimeTable('postgres', TENANT_TABLES.membership)} m
          WHERE m.tenant_id = $1 AND m.kind = 'member' AND m.id > $2 AND m.status = ANY($3::text[])
            AND NOT EXISTS (SELECT 1 FROM json_array_elements(m.roles_json::json) r
              WHERE json_typeof(r) <> 'string' OR NOT ((r #>> '{}') = ANY($4::text[])))
            AND ($6::text IS NULL OR m.account_id <> $6)
          ORDER BY m.id LIMIT $5`,
            [tenantId, after, activeOnly ? ['active'] : ['active', 'invited'], [...roles], limit, excludeAccount ?? null],
          )
        ).rows;
      },
      async liveMembershipId(session, tenantId, accountId) {
        wellFormed(tenantId, accountId);
        const row = (
          await pg(session).query(
            `SELECT id FROM ${runtimeTable('postgres', TENANT_TABLES.membership)}
          WHERE tenant_id = $1 AND account_id = $2 AND kind = 'member' AND status <> 'revoked'`,
            [tenantId, accountId],
          )
        ).rows[0];
        return typeof row?.id === 'string' ? row.id : null;
      },
      async readAccountMembership(session, tenantId, accountId, lock = false) {
        wellFormed(tenantId, accountId);
        const tenant = (
          await pg(session).query(
            `SELECT status FROM ${runtimeTable('postgres', TENANT_TABLES.tenant)}
          WHERE id = $1 AND kind = 'tenant'${lock ? ' FOR UPDATE' : ''}`,
            [tenantId],
          )
        ).rows[0];
        if (!tenant || tenant.status !== 'active') return null;
        const rows = (
          await pg(session).query(
            `SELECT id AS "membershipId", tenant_id AS "tenantId", account_id AS "accountId", status,
          roles_json AS roles, valid_until::float8 AS "validUntil" FROM ${runtimeTable('postgres', TENANT_TABLES.membership)}
          WHERE tenant_id = $1 AND account_id = $2 AND kind = 'member' AND status <> 'revoked'${lock ? ' FOR UPDATE' : ''}`,
            [tenantId, accountId],
          )
        ).rows;
        if (rows.length > 1) return denyTenant();
        return decodeDelegateMembership(rows[0]);
      },
      async readPlatformRoles(session, accountId, now, lock = false) {
        wellFormed(accountId);
        const rows = (
          await pg(session).query(
            `SELECT m.roles_json AS roles, m.valid_until::float8 AS "validUntil"
          FROM ${runtimeTable('postgres', TENANT_TABLES.membership)} m JOIN ${runtimeTable('postgres', TENANT_TABLES.tenant)} t ON t.id = m.tenant_id
          WHERE t.id = $1 AND t.kind = 'platform' AND t.status = 'active'
            AND m.account_id = $2 AND m.kind = 'member' AND m.status = 'active' AND m.valid_until > $3${lock ? ' FOR SHARE' : ''}`,
            [PLATFORM_TENANT_ID, accountId, now],
          )
        ).rows;
        if (rows.length > 1) return denyTenant();
        return decodePlatformRoles(rows[0]);
      },
      async listAccountTenants(session, accountId, now) {
        wellFormed(accountId);
        return decodeDelegateTenants(
          (
            await pg(session).query(
              `SELECT m.tenant_id AS "tenantId", m.roles_json AS roles
          FROM ${runtimeTable('postgres', TENANT_TABLES.membership)} m JOIN ${runtimeTable('postgres', TENANT_TABLES.tenant)} t ON t.id = m.tenant_id
          WHERE m.account_id = $1 AND m.kind = 'member' AND m.status = 'active' AND m.valid_until > $2
            AND t.kind = 'tenant' AND t.status = 'active' ORDER BY m.tenant_id LIMIT 257`,
              [accountId, now],
            )
          ).rows,
        );
      },
      journal: (session, operations, active) => createPostgresTenantAdministrationJournal(pg(session), operations, owner, active),
      administration: (session, operations, active) => createPostgresTenantAdministration(pg(session), operations, owner, active),
      assistant: (session) => assistantSwitches.postgresAssistantSwitch(pg(session), owner.appId),
      decisions: (session) => postgresDecisionSwitch(pg(session), owner.appId),
      close: () => writer.close(),
    });
  } catch (error) {
    await writer.close().catch(() => {});
    throw error;
  }
}
