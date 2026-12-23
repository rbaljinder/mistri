/**
 * Low-level transaction, validation, App/auth loading, journal commit, and
 * support-session revocation primitives shared by `tenantMaintenance.ts`.
 * Split out to keep the SQLite/PostgreSQL step adapters and input validators
 * separate from high-level tenant maintenance operations.
 */
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { TransactionOutcomeUnknown, type TransactionOperations } from '@mistriwork/engine/adapters/adapter.js';
import { PostgresAdapter } from '@mistriwork/engine/adapters/postgres.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { SqliteAdapter } from '@mistriwork/engine/adapters/sqlite.js';
import { refusalReasons } from '@mistriwork/engine/shared/refusal.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { describePostgresRelations } from '../../adapters/commands/postgresCommandJournal.js';
import { loadApp, type LoadedApp } from '../app/apps.js';
import { captureAppAuthRuntime, createAppAuth, type AppAuthRuntime } from '../auth/auth.js';
import {
  assertSqliteTenantAdministrationJournal,
  createSqliteTenantAdministrationJournal,
  type TenantAdministrationJournal,
} from './tenantAdministrationJournal.js';
import {
  assertPostgresTenantAdministrationJournal,
  createPostgresTenantAdministrationJournal,
} from './tenantAdministrationJournalPostgres.js';
import { membershipRole } from './tenantFeatureMembershipRoles.js';
import { postgresTenantHostOps, sqliteTenantHostOps, type TenantHostOps } from './tenantHostStore.js';
import { assertLinkedTenantInvitations } from './tenantInvitationLinks.js';
import { assertLinkedPostgresTenantInvitations, postgresInvitationStoragePresent } from './tenantInvitationLinksPostgres.js';
import {
  captureMaintenanceChange,
  MAINTENANCE_ACTOR_PREFIX,
  MAINTENANCE_OPERATOR,
  MAINTENANCE_POLICY,
  type MaintenanceAnchorImage,
  type MaintenanceChange,
  type MaintenanceMemberImage,
  type MaintenanceOperation,
} from './tenantMaintenanceChange.js';
import { parseTenantSelector } from './tenantMembership.js';
import { postgresSandboxSession, sqliteSandboxSession, type SandboxSession } from './tenantSandboxStore.js';
import {
  createSqliteTenantAdministration,
  readSqliteActiveTenants,
  TENANT_TABLES,
  type TenantStoreAdministration,
  type TenantStoreBinding,
} from './tenantStore.js';
import { binding as storeBinding } from './tenantStoreContract.js';
import { createPostgresTenantAdministration, readPostgresActiveTenants } from './tenantStorePostgres.js';
import { assertSqliteSupportAudit, createSqliteSupportAuditOwner } from './tenantSupportAudit.js';
import { SUPPORT_AUDIT_KEY_VARIABLE, SUPPORT_AUDIT_PREFIX, supportAuditKey, type SupportAuditOwner } from './tenantSupportAuditContract.js';
import { assertPostgresSupportAudit, createPostgresSupportAuditOwner } from './tenantSupportAuditPostgres.js';
import { MEMBER_COLUMNS, supportMemberRow, type SupportMember } from './tenantSupportTransaction.js';

/** Why a maintenance step changed nothing — or, `unknown`, may have changed
 * something: the commit was sent and its answer lost. Look before retrying. */
export class TenantMaintenanceRefusal extends Error {
  readonly code = 'tenant_maintenance_refused';
  constructor(
    message: string,
    readonly outcome: 'not_applied' | 'unknown' = 'not_applied',
  ) {
    super(message);
    this.name = 'TenantMaintenanceRefusal';
  }
}
export const refuse = (message: string): never => {
  throw new TenantMaintenanceRefusal(message);
};

/** Where the business database is: an existing SQLite file, or a PostgreSQL URL. */
export type TenantMaintenanceTarget = Readonly<{ sqlite: string }> | Readonly<{ postgres: string }>;
export type AnchorStatus = MaintenanceAnchorImage['status'];

const DAY = 24 * 60 * 60 * 1000;
const MAXIMUM_LIFETIME = 366 * DAY;
/** A step's refusal of a version that is not the current one; with `expectedVersion: null`, the row already exists. */
export const STALE = 'The change was refused and nothing was written: the version given is not the current one, or the row is missing.';
const invitationTables = `SELECT 1 FROM main.sqlite_schema WHERE substr(name, 1, 23) = '__mistri_invitation_' COLLATE NOCASE LIMIT 1`;
const supportAuditTables =
  `SELECT 1 FROM main.sqlite_schema WHERE substr(name, 1, ${SUPPORT_AUDIT_PREFIX.length}) ` +
  `= '${SUPPORT_AUDIT_PREFIX}' COLLATE NOCASE LIMIT 1`;
/** A live support session under a membership being revoked, and no audit to
 * end it in: the operator is told which key to set rather than given a
 * half-recorded revocation. */
const SUPPORT_AUDIT_NEEDED =
  'This platform membership holds a live support session and the support audit could not be opened to end it: ' +
  `set ${SUPPORT_AUDIT_KEY_VARIABLE} to the key the audit was provisioned with, then revoke again.`;
const utf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
export const sorted = (values: readonly string[]) => [...new Set(values)].sort(utf8);

/* ---------- inputs ---------- */

export function request(value: unknown, required: readonly string[], what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    return refuse(`${what} takes an object: { ${required.join(', ')} }.`);
  }
  const keys = Reflect.ownKeys(value);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !required.includes(key) || !descriptor || !('value' in descriptor)) {
      return refuse(`${what} takes exactly { ${required.join(', ')} }.`);
    }
    out[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(out, key))) return refuse(`${what} takes exactly { ${required.join(', ')} }.`);
  return out;
}
/* A lone surrogate would be stored as U+FFFD on PostgreSQL and match a
   different identity, so every identity input refuses one. */
export function text(value: unknown, maximum: number, what: string): string {
  if (typeof value !== 'string' || !value.length || value.length > maximum || value !== value.trim() || /[\p{Cc}\p{Cs}]/u.test(value))
    return refuse(`${what} is not valid.`);
  return value;
}
export function operatorOf(value: unknown): string {
  if (typeof value !== 'string' || !MAINTENANCE_OPERATOR.test(value)) {
    return refuse(
      'operator names who ran the step: 1 to 128 characters of letters, digits, ".", "_", "@" and "-", starting with a letter or digit.',
    );
  }
  return value;
}
export function tenantOf(value: unknown): string {
  try {
    return parseTenantSelector([value as string]);
  } catch {
    return refuse('tenantId is not a tenant id: 1 to 128 characters of a–z, 0–9, "_" and "-", starting with a letter or digit.');
  }
}
export function statusOf(value: unknown): AnchorStatus {
  if (value !== 'active' && value !== 'suspended' && value !== 'closed') return refuse('status is "active", "suspended" or "closed".');
  return value;
}
export function versionOf(value: unknown, nullable: boolean): string | null {
  if (value === null && nullable) return null;
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,127}$/.test(value)) {
    return refuse(`expectedVersion is the row's current version, a decimal string${nullable ? ', or null to create it' : ''}.`);
  }
  return value;
}
export function bindingOf(value: unknown): TenantStoreBinding {
  try {
    return storeBinding(value as TenantStoreBinding);
  } catch {
    return refuse('The binding is { appId, source: { id, connection }, storeId }, as the tenant store was provisioned with.');
  }
}
export function targetOf(value: unknown): Readonly<{ sqlite: string }> | Readonly<{ postgres: string }> {
  const where = value as Record<string, unknown> | null;
  if (where && typeof where === 'object' && Object.keys(where).length === 1) {
    if (typeof where.sqlite === 'string' && where.sqlite.length) {
      let file = false;
      try {
        file = statSync(where.sqlite).isFile();
      } catch {
        /* Refused below. */
      }
      if (!file) return refuse('The SQLite business database must be an existing file; maintenance never creates one.');
      return Object.freeze({ sqlite: where.sqlite });
    }
    if (typeof where.postgres === 'string' && /^postgres(ql)?:\/\//i.test(where.postgres))
      return Object.freeze({ postgres: where.postgres });
  }
  return refuse('The target is { sqlite: path } or { postgres: url }.');
}
export function rolesOf(value: unknown, ceiling: ReadonlySet<string>, realm: 'platform' | 'tenant'): readonly string[] {
  if (!Array.isArray(value) || !value.length || value.length > 256 || new Set(value).size !== value.length) {
    return refuse('roles is a list of 1 to 256 distinct role names.');
  }
  for (const role of value) {
    if (typeof role !== 'string' || !ceiling.has(role)) {
      return refuse(
        `${JSON.stringify(role)} is not one of this App's ${realm}-realm roles a person holds (a service role is a jobs principal's), so a ${realm} membership cannot hold it.`,
      );
    }
  }
  return Object.freeze([...(value as string[])]);
}
export function validUntilOf(value: unknown, now: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= now || value > now + MAXIMUM_LIFETIME) {
    return refuse('validUntil is a future instant, in epoch milliseconds, at most 366 days away.');
  }
  return value;
}

/* ---------- the App: its roles and its auth store ---------- */

export async function loadedApp(target: unknown, deploymentAuth?: LoadedApp['deploymentAuth']): Promise<LoadedApp> {
  const path = text(target, 4096, 'The App directory');
  try {
    return await loadApp(path, deploymentAuth ? { deploymentAuth } : undefined);
  } catch (error) {
    return refuse(`The App could not be loaded: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}
/** The tenant App the binding names, whose roles are the grant's ceiling. */
export async function appOf(target: unknown, owner: TenantStoreBinding, deploymentAuth?: LoadedApp['deploymentAuth']): Promise<LoadedApp> {
  const loaded = await loadedApp(target, deploymentAuth);
  if (loaded.app.id !== owner.appId) return refuse(`The App is "${loaded.app.id}", not "${owner.appId}", the App this binding names.`);
  if (loaded.app.auth?.rows !== 'tenant') return refuse("The App is not a tenant App (auth.rows: 'tenant').");
  return loaded;
}
export function ceilingOf(loaded: LoadedApp, realm: 'platform' | 'tenant'): ReadonlySet<string> {
  const auth = loaded.app.auth!;
  if (realm === 'platform' && !auth.tenancy?.platform) return refuse('The App declares no platform realm (auth.tenancy.platform).');
  // A service role is a jobs module principal's, never a membership's: nobody signs in as it.
  return new Set(Object.keys(auth.roles ?? {}).filter((name) => membershipRole(loaded.app, name, realm)));
}
/** The App's own auth store, opened as serving opens it but with no sign-in:
 * no session secret, no provider, no admin bootstrap (auth.ts). A file store
 * that does not exist yet is created and migrated, as the first start would. */
export async function accountsOf<T>(loaded: LoadedApp, work: (runtime: AppAuthRuntime) => Promise<T>): Promise<T> {
  let runtime: AppAuthRuntime;
  try {
    runtime = await createAppAuth(loaded, {
      baseURL: 'http://127.0.0.1',
      trustedOrigins: [],
      sessions: false,
    });
  } catch (error) {
    return refuse(`The App's auth store could not be opened: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  try {
    return await work(runtime);
  } finally {
    runtime.close();
  }
}
export async function assertAccount(loaded: LoadedApp, accountId: string): Promise<void> {
  const found = await accountsOf(loaded, async (runtime) => {
    try {
      return await captureAppAuthRuntime(runtime).lookupAccountCurrent(accountId);
    } catch {
      return null;
    }
  });
  if (found?.accountId !== accountId)
    refuse("No account with that id exists in the App's auth store; create it first (createAppAccounts).");
}

/* ---------- one transaction ---------- */

export interface Step {
  readonly store: TenantStoreAdministration;
  readonly journal: TenantAdministrationJournal;
  /** The anchor row of this kind, locked FOR UPDATE on PostgreSQL, or null. */
  anchor(id: string, kind: 'tenant' | 'platform'): Promise<MaintenanceAnchorImage | null>;
  /** The active tenants by id, in byte order, as the server reads them at a job's slot. */
  activeTenants(): Promise<readonly string[]>;
  /** One ordinary membership by id, locked FOR UPDATE on PostgreSQL, or null. */
  member(id: string): Promise<MaintenanceMemberImage | null>;
  /** Whether the account holds a live (active or invited) membership under the anchor. */
  live(anchorId: string, accountId: string): Promise<boolean>;
  /** The live support rows under a parent platform membership, read without
   * locks: locators, rechecked against the locked row. */
  supportUnder(parentId: string): Promise<readonly SupportMember[]>;
  /** One support row by id, locked FOR UPDATE on PostgreSQL, or null. */
  support(id: string): Promise<SupportMember | null>;
  /** Compare-and-set revoke of one live support row. */
  revokeSupport(id: string, expectedVersion: string): Promise<void>;
  /** The support audit on this transaction, attested; null when the store has
   * none at all. Opened only when a support row has to be ended. */
  audit(): Promise<SupportAuditOwner | null>;
  /** This transaction's statements, for a clone, an import plan or a sandbox's clock (tenantCloneEngine.ts). */
  readonly rows: SandboxSession;
  /** The host table, on this transaction (tenantHostStore.ts). */
  readonly hosts: TenantHostOps;
}
function anchorImage(row: Record<string, unknown> | undefined): MaintenanceAnchorImage | null {
  if (!row) return null;
  return Object.freeze({
    tenantId: row.id as string,
    status: row.status as AnchorStatus,
    version: row.version as string,
  });
}
function memberImage(row: Record<string, unknown> | undefined): MaintenanceMemberImage | null {
  if (!row) return null;
  if (typeof row.roles_json !== 'string') return refuse(STALE);
  return Object.freeze({
    membershipId: row.id as string,
    tenantId: row.tenant_id as string,
    accountId: row.account_id as string,
    status: row.status as MaintenanceMemberImage['status'],
    version: row.version as string,
    roles: Object.freeze(JSON.parse(row.roles_json) as string[]),
    validUntil: row.valid_until as number,
  });
}

function sqliteStep(db: DatabaseSync, operations: TransactionOperations, owner: TenantStoreBinding, assertCurrent: () => void): Step {
  const get = (sql: string, ...params: (string | number)[]) => {
    assertCurrent();
    return db.prepare(sql).get(...params);
  };
  const many = (sql: string, ...params: (string | number)[]) => {
    assertCurrent();
    return db.prepare(sql).all(...params);
  };
  return {
    rows: sqliteSandboxSession(db, assertCurrent),
    hosts: sqliteTenantHostOps(db, assertCurrent),
    store: createSqliteTenantAdministration(db, operations, owner, assertCurrent),
    journal: createSqliteTenantAdministrationJournal(db, operations, owner, assertCurrent),
    activeTenants: async () => {
      assertCurrent();
      return readSqliteActiveTenants(db, owner);
    },
    anchor: async (id, kind) =>
      anchorImage(
        get(
          `SELECT id, status, version FROM main."${TENANT_TABLES.tenant}"
      WHERE id = ? COLLATE BINARY AND kind = ?`,
          id,
          kind,
        ),
      ),
    member: async (id) =>
      memberImage(
        get(
          `SELECT id, tenant_id, account_id, status, version, roles_json, valid_until
      FROM main."${TENANT_TABLES.membership}" WHERE id = ? COLLATE BINARY AND kind = 'member'`,
          id,
        ),
      ),
    live: async (anchorId, accountId) =>
      !!get(
        `SELECT 1 FROM main."${TENANT_TABLES.membership}" WHERE tenant_id = ? COLLATE BINARY
      AND account_id = ? COLLATE BINARY AND kind = 'member' AND status <> 'revoked'`,
        anchorId,
        accountId,
      ),
    // BEGIN IMMEDIATE already excludes every other writer, so these need no
    // lock of their own; the order still matches PostgreSQL's.
    supportUnder: async (parentId) =>
      Object.freeze(
        many(
          `SELECT ${MEMBER_COLUMNS} FROM main."${TENANT_TABLES.membership}"
      WHERE parent_id = ? COLLATE BINARY AND kind = 'support' AND status = 'active' ORDER BY id COLLATE BINARY`,
          parentId,
        ).map((row) => supportMemberRow({ ...row })),
      ),
    support: async (id) => {
      const row = get(
        `SELECT ${MEMBER_COLUMNS} FROM main."${TENANT_TABLES.membership}"
        WHERE id = ? COLLATE BINARY AND kind = 'support'`,
        id,
      );
      return row ? supportMemberRow({ ...row }) : null;
    },
    revokeSupport: async (id, expectedVersion) => {
      assertCurrent();
      const result = db
        .prepare(
          `UPDATE main."${TENANT_TABLES.membership}" SET status = 'revoked', version = ?
        WHERE id = ? COLLATE BINARY AND kind = 'support' AND status = 'active' AND version = ?`,
        )
        .run(next(expectedVersion), id, expectedVersion);
      if (result.changes !== 1) refuse(STALE);
    },
    audit: async () => {
      assertCurrent();
      if (!get(supportAuditTables)) return null;
      try {
        const key = supportAuditKey();
        assertSqliteSupportAudit(db, owner, key);
        return createSqliteSupportAuditOwner(db, operations, owner, key, assertCurrent);
      } catch {
        return refuse(SUPPORT_AUDIT_NEEDED);
      }
    },
  };
}
function postgresStep(client: PgQuery, operations: TransactionOperations, owner: TenantStoreBinding, assertCurrent: () => void): Step {
  const get = async (sql: string, params: (string | number)[]) => {
    assertCurrent();
    const rows = (await client.query(sql, params)).rows;
    assertCurrent();
    if (rows.length > 1) return refuse(STALE);
    return rows[0] as Record<string, unknown> | undefined;
  };
  const many = async (sql: string, params: (string | number)[]) => {
    assertCurrent();
    const rows = (await client.query(sql, params)).rows;
    assertCurrent();
    return rows as Record<string, unknown>[];
  };
  /** A bigint instant renders as text, as the support owner's facts read it. */
  const supportColumns = MEMBER_COLUMNS.replace('valid_until', 'valid_until::text AS valid_until');
  return {
    rows: postgresSandboxSession(client, assertCurrent),
    hosts: postgresTenantHostOps(client, assertCurrent),
    store: createPostgresTenantAdministration(client, operations, owner, assertCurrent),
    journal: createPostgresTenantAdministrationJournal(client, operations, owner, assertCurrent),
    activeTenants: async () => {
      assertCurrent();
      const active = await readPostgresActiveTenants(client, owner);
      assertCurrent();
      return active;
    },
    anchor: async (id, kind) =>
      anchorImage(
        await get(
          `SELECT id, status, version FROM ${runtimeTable('postgres', TENANT_TABLES.tenant)}
      WHERE id = $1 AND kind = $2 FOR UPDATE`,
          [id, kind],
        ),
      ),
    member: async (id) =>
      memberImage(
        await get(
          `SELECT id, tenant_id, account_id, status, version, roles_json, valid_until::float8 AS valid_until
      FROM ${runtimeTable('postgres', TENANT_TABLES.membership)} WHERE id = $1 AND kind = 'member' FOR UPDATE`,
          [id],
        ),
      ),
    live: async (anchorId, accountId) =>
      !!(await get(
        `SELECT id FROM ${runtimeTable('postgres', TENANT_TABLES.membership)} WHERE tenant_id = $1
      AND account_id = $2 AND kind = 'member' AND status <> 'revoked' FOR UPDATE`,
        [anchorId, accountId],
      )),
    // Locators read without locks; the caller rechecks each against its locked
    // row, and a locator that moved refuses rather than being followed.
    supportUnder: async (parentId) =>
      Object.freeze(
        (
          await many(
            `SELECT ${supportColumns} FROM ${runtimeTable('postgres', TENANT_TABLES.membership)}
      WHERE parent_id = $1 AND kind = 'support' AND status = 'active' ORDER BY id`,
            [parentId],
          )
        ).map((row) => supportMemberRow({ ...row })),
      ),
    support: async (id) => {
      const row = await get(
        `SELECT ${supportColumns} FROM ${runtimeTable('postgres', TENANT_TABLES.membership)}
        WHERE id = $1 AND kind = 'support' FOR UPDATE`,
        [id],
      );
      return row ? supportMemberRow({ ...row }) : null;
    },
    revokeSupport: async (id, expectedVersion) => {
      assertCurrent();
      const result = await client.query(
        `UPDATE ${runtimeTable('postgres', TENANT_TABLES.membership)} SET status = 'revoked', version = $1
        WHERE id = $2 AND kind = 'support' AND status = 'active' AND version = $3`,
        [next(expectedVersion), id, expectedVersion],
      );
      assertCurrent();
      if (result.rowCount !== 1) refuse(STALE);
    },
    audit: async () => {
      assertCurrent();
      if (!(await describePostgresRelations(client, SUPPORT_AUDIT_PREFIX)).length) return null;
      assertCurrent();
      try {
        const key = supportAuditKey();
        await assertPostgresSupportAudit(client, owner, key);
        return createPostgresSupportAuditOwner(client, operations, owner, key, assertCurrent);
      } catch {
        return refuse(SUPPORT_AUDIT_NEEDED);
      }
    },
  };
}

/** One maintenance transaction: the journal (and the store beneath it)
 * attested at its start and again before COMMIT, linked invitations, where
 * provisioned, consistent at both ends. */
export async function transact<T>(where: unknown, owner: TenantStoreBinding, work: (step: Step) => Promise<T>): Promise<T> {
  const at = targetOf(where);
  try {
    if ('sqlite' in at) {
      const writer = new SqliteAdapter(at.sqlite, 'Tenant maintenance');
      try {
        let invitations = false;
        return await writer.runtimeMaintenanceTransaction(
          (db) => {
            assertSqliteTenantAdministrationJournal(db, owner);
            invitations = !!db.prepare(invitationTables).get();
          },
          async (db, operations, assertCurrent) => {
            if (invitations) assertLinkedTenantInvitations(db, owner);
            // Every facade call is awaited in the work, so its queue has drained.
            const result = await work(sqliteStep(db, operations, owner, assertCurrent));
            if (invitations) assertLinkedTenantInvitations(db, owner);
            return result;
          },
        );
      } finally {
        await writer.close().catch(() => {});
      }
    }
    const writer = new PostgresAdapter(at.postgres, 'Tenant maintenance');
    try {
      return await writer.runtimeMaintenanceTransaction(
        async (client) => {
          await assertPostgresTenantAdministrationJournal(client, owner);
          if (await postgresInvitationStoragePresent(client)) await assertLinkedPostgresTenantInvitations(client, owner);
        },
        (client, operations, assertCurrent) => work(postgresStep(client, operations, owner, assertCurrent)),
      );
    } finally {
      await writer.close().catch(() => {});
    }
  } catch (error) {
    if (error instanceof TenantMaintenanceRefusal) throw error;
    if (error instanceof TransactionOutcomeUnknown) {
      throw new TenantMaintenanceRefusal(
        'The commit was sent and its answer lost: the change may or may not have applied. Read the store before retrying.',
        'unknown',
      );
    }
    const causeMsg = [error instanceof Error ? error.message : String(error ?? ''), ...refusalReasons(error)].join('\n');
    if (/tenant administration journal|__mistri_tenant_admin/i.test(causeMsg)) {
      throw new TenantMaintenanceRefusal(
        'This policy has no administration part (or its tenant-administration journal has not been provisioned), which opening a tenant needs. Add an administration section to the tenant policy and run mistri migrate stores up.',
      );
    }
    throw new TenantMaintenanceRefusal(
      'The tenant store refused the change and nothing was written: a version that is no longer current, ' +
        "a missing or closed row, a live membership already there, or a store and journal that are not this binding's.",
    );
  }
}

/** The receipt and its audit, in the step's transaction. A fresh key: every
 * maintenance call is its own attempt, recovered by reading the store. */
export async function record(
  step: Step,
  owner: TenantStoreBinding,
  operator: string,
  operation: MaintenanceOperation,
  tenantId: string,
  intent: Record<string, unknown>,
  change: MaintenanceChange,
): Promise<string> {
  const resultJson = JSON.stringify(captureMaintenanceChange(change, operation, tenantId));
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        'mistri:tenant-maintenance:v1',
        owner.appId,
        owner.storeId,
        owner.source.id,
        operation,
        tenantId,
        Object.keys(intent)
          .sort()
          .map((key) => [key, intent[key]]),
      ]),
    )
    .digest('hex');
  const id = randomUUID();
  await step.journal.commit(
    {
      id,
      actorId: `${MAINTENANCE_ACTOR_PREFIX}${operator}`,
      tenantId,
      operation,
      operationVersion: 1,
      idempotencyKey: randomUUID(),
      fingerprint,
      requestId: randomUUID(),
      completedAt: new Date().toISOString(),
      resultJson,
    },
    {
      policyId: MAINTENANCE_POLICY.id,
      policyVersion: MAINTENANCE_POLICY.version,
      deployment: 'maintenance',
      sessionId: `${MAINTENANCE_ACTOR_PREFIX}${randomUUID()}`,
      changeJson: resultJson,
    },
  );
  return id;
}
export const next = (version: string) => String(BigInt(version) + 1n);

/**
 * The support memberships a revoked platform membership ends, in the same
 * transaction: each live one under `membershipId` is revoked and its audit
 * chain closed with end reason `parent_revoked`. Their ids go in the receipt.
 *
 * The locks continue the order every support fence takes. The caller already
 * holds `@platform` and the parent membership; this adds the dealers and then
 * the support rows, each in byte order, so a revocation racing an opening
 * waits on it instead of deadlocking. Locators are read without locks and
 * rechecked against the locked row; one that moved refuses the step.
 *
 * The end reason lives in the audit session, so ending a session appends an
 * `exit` entry to its chain. What keeps a lease out is the membership row, so
 * a store with no support audit at all, or a session already closed, is still
 * revoked rather than left live — revocation never waits on a record it
 * cannot repair.
 *
 * Nor does it wait on a record someone has damaged. A chain that exists and
 * does not verify once refused this whole step, which handed anyone able to
 * edit an audit row a way to keep the access that row covers: corrupt the
 * chain, and the revocation that would cut it off refuses. So the row is
 * revoked either way, and the session's id is returned as unverifiable for
 * the receipt to state. The chain is asked with `verify`, which answers,
 * rather than `readHeader`, which refuses — and a refused queue operation
 * would fail the transaction at its drain however it were caught.
 *
 * A missing key or a layout that is not this one still refuses (`step.audit`),
 * because that is repairable: set the key the audit was provisioned with and
 * revoke again, and the end is recorded properly.
 */
export async function endSupportUnder(
  step: Step,
  membershipId: string,
  endedAt: string,
  operator: string,
): Promise<{
  readonly ended: readonly string[];
  readonly unverified: readonly string[];
}> {
  const none = Object.freeze({
    ended: Object.freeze([]),
    unverified: Object.freeze([]),
  });
  const located = await step.supportUnder(membershipId);
  if (!located.length) return none;
  const dealers = new Map<string, MaintenanceAnchorImage | null>();
  for (const tenantId of sorted(located.map((row) => row.tenantId))) dealers.set(tenantId, await step.anchor(tenantId, 'tenant'));
  const rows = new Map<string, SupportMember | null>();
  for (const id of sorted(located.map((row) => row.id))) rows.set(id, await step.support(id));
  const audit = await step.audit();
  const ended: string[] = [],
    unverified: string[] = [];
  for (const locator of located) {
    const row = rows.get(locator.id) ?? null,
      dealer = dealers.get(locator.tenantId) ?? null;
    if (!row || !isDeepStrictEqual(row, locator) || row.parentId !== membershipId || !dealer) return refuse(STALE);
    // null: no session of that id, so there is no chain to close.
    const intact = audit ? await audit.audit.verify(row.id) : null;
    if (audit && intact === true) {
      const header = await audit.readHeader(row.id);
      if (header && header.session.endedAt === null) {
        await audit.audit.append(row.id, {
          kind: 'exit',
          at: endedAt,
          requestId: randomUUID(),
          actorId: `${MAINTENANCE_ACTOR_PREFIX}${operator}`,
          tenantVersion: dealer.version,
          supportMembershipVersion: row.version,
          parentMembershipVersion: row.parentVersion!,
          platformVersion: row.platformVersion!,
          resource: null,
          operation: null,
          keyJson: null,
          detailJson: JSON.stringify({ endReason: 'parent_revoked' }),
          commandReceiptId: null,
        });
      }
    } else if (intact === false) unverified.push(row.id);
    await step.revokeSupport(row.id, row.version);
    ended.push(row.id);
  }
  return Object.freeze({
    ended: Object.freeze(ended.sort(utf8)),
    unverified: Object.freeze(unverified.sort(utf8)),
  });
}
