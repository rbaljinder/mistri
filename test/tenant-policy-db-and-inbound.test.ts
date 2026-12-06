/**
 * Track 1 integration tests:
 *  1. Tenant-scoped read-only `db` on `TenantRowsContext` (`defineAppTenantPolicy` + `tenantPolicyDb.ts`)
 *     across read runtime (`withContext` + `discoveryAdmitters`), command/write runtime (`tenantRequestRuntime.ts`),
 *     and support read runtime (`tenantSupportReadRuntime.ts`).
 *  2. HMAC-verified `defineInbound` on Tenant Apps (`tenantJobs.ts` + `inboundHost.ts`), both alongside
 *     background jobs (`openTenantJobHost` + `manual: true`) and standalone (`openTenantInboundHost`).
 *  3. Opt-in path-based public slug routing (`policy.public.pathPrefix` + `resolvePublicPathPlacement`)
 *     mapping vanity path prefixes to `PublicPlacement = { address }` while keeping `?via=` as default.
 */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { readSqliteReadCatalog } from '../packages/engine/src/adapters/scoped/sqliteScopeCatalog.js';
import { TenantContextError } from '../packages/engine/src/server/evidence.js';
import type { Bound } from '../packages/engine/src/server/http/trust.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { provisionSqliteIntegrations } from '../packages/mistri/src/adapters/integrations/integrationStore.js';
import { appResourceCatalog } from '../packages/mistri/src/server/app/appResources.js';
import { BusinessCommandExecutionError } from '../packages/mistri/src/server/commands/businessCommandExecution.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { appCommandCatalog } from '../packages/mistri/src/server/commands/commandContracts.js';
import { shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { withCommandCatalog } from '../packages/mistri/src/shared/command.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import {
  capturedJobModule,
  defineInbound,
  defineJob,
  defineJobs,
  hmac,
  JobDeclarationError,
} from '../packages/mistri/src/server/jobs/jobModule.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import {
  AppTenantPolicyDefinitionError,
  defineAppTenantPolicy,
  type TenantPolicyPublic,
  type TenantRowsContext,
} from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { createTenantPolicyDb } from '../packages/mistri/src/server/policy/tenantPolicyDb.js';
import { createTenantCommands } from '../packages/mistri/src/server/tenant/tenantCommands.js';
import { createTenantEnrollment } from '../packages/mistri/src/server/tenant/tenantEnrollment.js';
import {
  openTenantInboundHost,
  openTenantJobHost,
  tenantJobDeployment,
  type TenantJobHost,
} from '../packages/mistri/src/server/tenant/tenantJobs.js';
import { captureTenantOwnership } from '../packages/mistri/src/server/tenant/tenantOwnership.js';
import { createTenantPublicReadHttp, resolvePublicPathPlacement } from '../packages/mistri/src/server/tenant/tenantPublicReadHttp.js';
import { bindPublicReadRuntime } from '../packages/mistri/src/server/tenant/tenantPublicReadRuntime.js';
import { bindTenantReadRuntime, discoveryAdmitterOf } from '../packages/mistri/src/server/tenant/tenantReadRuntime.js';
import { openSqliteTenantReadSource } from '../packages/mistri/src/server/tenant/tenantReadSource.js';
import { createSqliteTenantAdministration, provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { TENANT_TABLES } from '../packages/mistri/src/server/tenant/tenantStoreContract.js';
import { createSqliteSupportAudit, provisionSqliteSupportAudit } from '../packages/mistri/src/server/tenant/tenantSupportAudit.js';
import {
  supportAuditKey,
  type SupportEntry,
  type SupportSession,
} from '../packages/mistri/src/server/tenant/tenantSupportAuditContract.js';
import { issueSupportEvidence } from '../packages/mistri/src/server/tenant/tenantSupportLease.js';
import { bindSupportReadRuntime } from '../packages/mistri/src/server/tenant/tenantSupportReadRuntime.js';
import { openSqliteTenantWriteSource } from '../packages/mistri/src/server/tenant/tenantWriteSource.js';
import { parseTestApp } from './support/commandCatalog.js';

const HOUR = 3_600_000;
const LIFETIME_MS = 60_000;
const SUPPORT_SECRET = 'synthetic-policy-db-support-key-at-least-thirty-two-bytes';

/* ============================================================================
 * 1. TenantRowsContext.db — tenant-scoped read-only db in resolveRows
 * ============================================================================ */

interface AclRows {
  readonly project: { readonly id: string; readonly tenant_id: string; readonly name: string; readonly version: number };
  readonly project_member: { readonly id: string; readonly tenant_id: string; readonly project_id: string; readonly account_id: string };
  readonly global_ref: { readonly code: string; readonly label: string };
}

async function aclFixture(t: TestContext, options: { supportAudit?: boolean } = {}) {
  const owner = {
    appId: 'acl-app',
    source: { id: 'business', connection: 'acl-db' },
    storeId: 'acl-store',
  };
  const directory = mkdtempSync(join(tmpdir(), 'mistri-tenant-policy-db-'));
  const path = join(directory, 'business.db');
  const db = new DatabaseSync(path);
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    try {
      await Promise.allSettled(closers.map((close) => close()));
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0;
    CREATE TABLE db_org (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, public_slug TEXT);
    CREATE TABLE db_project (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE db_project_member (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, account_id TEXT NOT NULL);
    CREATE TABLE db_global_ref (code TEXT PRIMARY KEY NOT NULL, label TEXT NOT NULL);

    INSERT INTO db_org VALUES ('north', 'North Corp', 'north_public_address_12345'), ('south', 'South Corp', 'south_public_address_67890');
    INSERT INTO db_project VALUES
      ('p-north-1', 'north', 'North Alpha', 0),
      ('p-north-2', 'north', 'North Beta', 0),
      ('p-south-1', 'south', 'South Gamma', 0);
    INSERT INTO db_project_member VALUES
      ('pm-1', 'north', 'p-north-1', 'alice'),
      ('pm-2', 'north', 'p-north-2', 'bob'),
      ('pm-3', 'south', 'p-south-1', 'alice'),
      ('pm-4', 'north', 'p-north-1', 'olivia'),
      ('pm-5', 'south', 'p-south-1', 'olivia');
    INSERT INTO db_global_ref VALUES ('active', 'Active');`);

  provisionSqliteTenantStore(path, owner);
  migrateSqliteCommandJournal(path);
  if (options.supportAudit) provisionSqliteSupportAudit(path, owner, supportAuditKey(SUPPORT_SECRET));

  const validUntil = Date.now() + HOUR;
  const maintenance = async (run: (admin: ReturnType<typeof createSqliteTenantAdministration>) => Promise<void>) => {
    const operations = new TransactionOperations();
    db.exec('BEGIN IMMEDIATE');
    try {
      await run(createSqliteTenantAdministration(db, operations, owner));
      await operations.finish();
      db.exec('COMMIT');
    } catch (error) {
      await operations.finish().catch(() => {});
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
  await maintenance(async (admin) => {
    await admin.putPlatform({ status: 'active', expectedVersion: null });
    for (const tenantId of ['north', 'south']) {
      await admin.putTenant({ tenantId, status: 'active', expectedVersion: null });
      for (const accountId of ['alice', 'bob', 'carol']) {
        await admin.putMembership({
          tenantId,
          accountId,
          membershipId: `${tenantId}-${accountId}`,
          status: 'active',
          roles: ['member'],
          validUntil,
          expectedVersion: null,
        });
      }
    }
    await admin.putPlatformMembership({
      accountId: 'olivia',
      membershipId: 'platform-olivia',
      status: 'active',
      roles: ['operator'],
      validUntil,
      expectedVersion: null,
    });
  });

  db.exec('BEGIN');
  const physicalSchema = readSqliteReadCatalog(db).schema;
  db.exec('COMMIT');
  const resources = {
    org: 'db_org',
    project: 'db_project',
    project_member: 'db_project_member',
    global_ref: 'db_global_ref',
  };
  const catalog = appResourceCatalog(physicalSchema, resources);
  const ownership = captureTenantOwnership({
    appId: owner.appId,
    source: owner.source,
    physicalSchema,
    schema: catalog.schema,
    resources,
    profile: 'org',
    ownership: {
      org: { kind: 'platform' },
      project: { kind: 'tenant', column: 'tenant_id' },
      project_member: { kind: 'tenant', column: 'tenant_id' },
      global_ref: { kind: 'global', access: 'read-only' },
    },
  });

  const renameInput = { name: { label: 'Name', type: 'text' } } as const;
  const app = parseTestApp(
    {
      id: owner.appId,
      name: 'ACL App',
      sources: { business: { connection: owner.source.connection } },
      resources: {
        org: { physical: 'db_org', owner: 'platform' },
        project: {
          physical: 'db_project',
          owner: 'tenant',
          access: 'write',
          fields: { read: ['id', 'name', 'version'], write: ['id', 'name', 'version'] },
          actions: {
            rename: { label: 'Rename', command: { id: 'rename', version: 1, target: 'project', input: renameInput } },
          },
        },
        project_member: {
          physical: 'db_project_member',
          owner: 'tenant',
          fields: { read: ['id', 'project_id', 'account_id'] },
        },
        global_ref: { physical: 'db_global_ref', owner: 'global' },
      },
      auth: {
        rows: 'tenant',
        tenancy: { label: 'Org', profile: 'org', platform: { label: 'Platform' } },
        public: { read: ['project'] },
        roles: {
          member: { realm: 'tenant', read: true, commands: ['rename'] },
          operator: { realm: 'platform', read: true },
        },
      },
      views: { projects: { kind: 'list', from: 'project' }, orgs: { kind: 'list', from: 'org' } },
      home: 'projects',
      nav: [
        { id: 'workspace', label: 'Workspace', realm: 'tenant', children: ['projects'] },
        { id: 'platform-admin', label: 'Platform', realm: 'platform', children: ['orgs'] },
      ],
    },
    'acl-app.ts',
  );

  const memberScope = { project: true, project_member: true, global_ref: true } as const;
  const openRead = () => {
    const source = openSqliteTenantReadSource(path, ownership, owner);
    closers.push(() => source.close());
    return source;
  };
  const openWrite = async () => {
    const source = await openSqliteTenantWriteSource(path, ownership, owner);
    closers.push(() => source.close());
    return source;
  };

  return { owner, path, db, app, ownership, memberScope, validUntil, openRead, openWrite, closers };
}

describe('TenantRowsContext.db (multi-tenant policy db)', () => {
  test('scopes reads by an in-tenant ACL table, blocks cross-tenant and platform tables, and works in discoveryAdmitters', async (t) => {
    const f = await aclFixture(t);
    const source = f.openRead();
    let seenPlatformKey: boolean | undefined;
    let seenWriteMethod: boolean | undefined;
    let seenCrossTenantCount: number | undefined;
    let stashedDb: TenantRowsContext<AclRows>['db'] | undefined;

    const policy = defineAppTenantPolicy<{ org: never; project: 'tenant_id'; project_member: 'tenant_id'; global_ref: never }, AclRows>({
      kind: 'tenant',
      appId: f.owner.appId,
      storeId: f.owner.storeId,
      ownership: {
        org: { kind: 'platform' },
        project: { kind: 'tenant', column: 'tenant_id' },
        project_member: { kind: 'tenant', column: 'tenant_id' },
        global_ref: { kind: 'global', access: 'read-only' },
      },
      resolveMembershipRows: () => f.memberScope,
      resolvePlatformRows: () => ({ org: true, project: true, project_member: true, global_ref: true }),
      resolveRows: async (principal, { db }) => {
        stashedDb = db;
        seenPlatformKey = 'org' in (db as Record<string, unknown>);
        seenWriteMethod = 'insert' in (db.project_member as unknown as Record<string, unknown>);
        // Even an unfiltered `.where()` MUST only see rows in `principal.tenantId`.
        const allInTenant = await db.project_member.where();
        seenCrossTenantCount = allInTenant.filter((row) => row.tenant_id !== principal.tenantId).length;
        const assignments = await db.project_member.where({ account_id: principal.accountId });
        const projectIds = assignments.map((row) => row.project_id);
        return {
          project_member: true,
          global_ref: true,
          project: projectIds.length ? { groups: [[{ column: 'id', op: 'in', value: projectIds }]] } : false,
        };
      },
    });

    type Req = { accountId: string };
    const runtime = bindTenantReadRuntime<Req>({
      app: f.app,
      source,
      deployment: 'acl-read-1',
      roles: ['member'],
      maxLifetimeMs: LIFETIME_MS,
      verifySession: (req) => ({ id: req.accountId, who: `${req.accountId}@example.com` }),
      resolveMembershipRows: policy.resolveMembershipRows,
      resolveRows: policy.resolveRows as (
        p: Parameters<typeof policy.resolveRows>[0],
        c: TenantRowsContext,
      ) => ReturnType<typeof policy.resolveRows>,
    });
    f.closers.push(() => runtime.retire());

    // Alice in north sees ONLY p-north-1 (not p-north-2, not south's p-south-1).
    const aliceNorth = await runtime.withContext({ accountId: 'alice' }, ['north'], async (ctx) => {
      // Stashed db handle MUST refuse calls after resolveRows settled, even while withContext is still active!
      await assert.rejects(async () => stashedDb!.project_member.where(), TenantContextError);
      return (await ctx.data.query({ table: 'project', limit: 50, offset: 0, orderBy: [{ column: 'id', direction: 'asc' }] })).rows;
    });
    assert.deepEqual(
      aliceNorth.map((r) => r.id),
      ['p-north-1'],
    );
    assert.equal(seenPlatformKey, false, 'platform table must not be exposed on TenantRowsContext.db');
    assert.equal(seenWriteMethod, false, 'TenantRowsContext.db handles must be read-only');
    assert.equal(seenCrossTenantCount, 0, 'TenantRowsContext.db must never return rows from another tenant');

    // Stashed db handle MUST also refuse after withContext returns.
    await assert.rejects(async () => stashedDb!.project_member.where(), TenantContextError);

    // Bob in north sees ONLY p-north-2.
    const bobNorth = await runtime.withContext({ accountId: 'bob' }, ['north'], async (ctx) => {
      return (await ctx.data.query({ table: 'project', limit: 50, offset: 0 })).rows;
    });
    assert.deepEqual(
      bobNorth.map((r) => r.id),
      ['p-north-2'],
    );

    // Alice in south sees ONLY p-south-1.
    const aliceSouth = await runtime.withContext({ accountId: 'alice' }, ['south'], async (ctx) => {
      return (await ctx.data.query({ table: 'project', limit: 50, offset: 0 })).rows;
    });
    assert.deepEqual(
      aliceSouth.map((r) => r.id),
      ['p-south-1'],
    );

    // Carol has no ACL assignments -> project is denied (false), returning zero rows.
    const carolNorth = await runtime.withContext({ accountId: 'carol' }, ['north'], async (ctx) => {
      return (await ctx.data.query({ table: 'project', limit: 50, offset: 0 })).rows;
    });
    assert.deepEqual(carolNorth, []);

    // discoveryAdmitters also runs resolveRows with `db` and fences current membership.
    const admitter = discoveryAdmitterOf(runtime);
    assert.ok(admitter);
    const membership = await source.readMembership({
      appId: f.owner.appId,
      accountId: 'alice',
      tenantId: 'north',
      source: f.owner.source,
      deployment: 'acl-read-1',
    });
    assert.ok(membership);
    const evidence = await admitter({ accountId: 'alice' }, membership, Date.now());
    assert.equal(evidence.tenantId, 'north');
    assert.equal(evidence.accountId, 'alice');
  });

  test('createTenantPolicyDb binds lazily (zero overhead when untouched) and refuses post-close queries', async (t) => {
    const f = await aclFixture(t);
    const source = f.openRead();
    let bindCalls = 0;

    const membership = await source.readMembership({
      appId: f.owner.appId,
      accountId: 'alice',
      tenantId: 'north',
      source: f.owner.source,
      deployment: 'lazy-1',
    });
    assert.ok(membership);
    const evidence = Object.freeze({
      appId: f.owner.appId,
      accountId: 'alice',
      tenantId: 'north',
      source: f.owner.source,
      deployment: 'lazy-1',
      membershipId: membership.membershipId,
      membershipVersion: membership.membershipVersion,
      tenantVersion: membership.tenantVersion,
      roles: membership.roles,
      verifiedAt: Date.now(),
      validUntil: f.validUntil,
    });

    // 1. Untouched handle never invokes bind() and keeps touched === false.
    const untouched = createTenantPolicyDb({
      app: f.app,
      ownership: f.ownership,
      bind: async () => {
        bindCalls++;
        return source.bindReads(evidence, f.memberScope);
      },
    });
    assert.equal('org' in untouched.db, false);
    assert.equal(untouched.touched, false);
    assert.equal(bindCalls, 0);
    await untouched.close();
    assert.equal(bindCalls, 0);
    await assert.rejects(async () => untouched.db.project_member.where(), TenantContextError);

    // 2. Touched handle binds once across multiple queries and closes cleanly.
    const used = createTenantPolicyDb({
      app: f.app,
      ownership: f.ownership,
      bind: async () => {
        bindCalls++;
        return source.bindReads(evidence, f.memberScope);
      },
    });
    const rows = await used.db.project_member.where({ account_id: 'alice' });
    const count = await used.db.project_member.count();
    assert.equal(rows.length, 1);
    assert.equal(count, 3); // pm-1, pm-2, pm-4 in north (never south's pm-3, pm-5)
    assert.equal(bindCalls, 1);
    assert.equal(used.touched, true);
    await used.close();
    await assert.rejects(() => used.db.project_member.count(), TenantContextError);
  });

  test('works in tenantRequestRuntime (commands) and restricts writes to ACL-scoped rows', async (t) => {
    const f = await aclFixture(t);
    const reader = f.openRead();
    const writer = await f.openWrite();

    const registry = defineCommands({
      rename: defineCommand({
        source: f.owner.source.id,
        target: 'project',
        read: ['project'],
        write: ['project'],
        input: { name: { label: 'Name', type: 'text' } },
        output: shape({ id: text(), name: text() }),
        handle: async (ctx, input) => {
          const id = String(ctx.record!.id);
          const version = Number(ctx.record!.version);
          await ctx.tx.update({
            table: 'project',
            key: { id },
            values: { name: String(input.name), version: version + 1 },
          });
          return { id, name: String(input.name) };
        },
      }),
    });

    type Req = { accountId: string };
    const commands = createTenantCommands<Req>({
      app: f.app,
      reader,
      writer,
      deployment: 'acl-cmd-1',
      roles: ['member'],
      maxLifetimeMs: LIFETIME_MS,
      verifySession: (req) => ({ id: req.accountId, who: `${req.accountId}@example.com` }),
      resolveMembershipRows: () => f.memberScope,
      resolveRows: async (principal, { db }) => {
        const assignments = await db.project_member.where({ account_id: principal.accountId });
        const ids = assignments.map((row) => String(row.project_id));
        return {
          project_member: true,
          global_ref: true,
          project: ids.length ? { groups: [[{ column: 'id', op: 'in', value: ids }]] } : false,
        };
      },
      commands: {
        registry,
        resultReferences: {
          rename: (result) => [{ table: 'project', key: { id: String((result as { id: string }).id) } }],
        },
      },
    });
    f.closers.push(() => commands.retire());

    // Alice CAN rename p-north-1 (assigned in ACL).
    const ok = await commands.execute({ accountId: 'alice' }, ['north'], {
      command: 'rename',
      commandVersion: 1,
      key: { id: 'p-north-1' },
      expectedVersion: 0,
      idempotencyKey: 'rename-north-attempt-0001',
      input: { name: 'North Alpha Renamed' },
    });
    assert.equal(ok.status, 'applied');
    const updated = f.db.prepare("SELECT name FROM db_project WHERE id = 'p-north-1'").get() as { name: string };
    assert.equal(updated.name, 'North Alpha Renamed');

    // Alice CANNOT rename p-north-2 (not in her ACL).
    await assert.rejects(
      () =>
        commands.execute({ accountId: 'alice' }, ['north'], {
          command: 'rename',
          commandVersion: 1,
          key: { id: 'p-north-2' },
          expectedVersion: 0,
          idempotencyKey: 'rename-north-attempt-0002',
          input: { name: 'Unauthorized' },
        }),
      (err: unknown) => err instanceof BusinessCommandExecutionError && err.code === 'forbidden',
    );
    const untouched = f.db.prepare("SELECT name FROM db_project WHERE id = 'p-north-2'").get() as { name: string };
    assert.equal(untouched.name, 'North Beta');
  });

  test('works in tenantSupportReadRuntime via bindSupportReads', async (t) => {
    const f = await aclFixture(t, { supportAudit: true });
    const key = supportAuditKey(SUPPORT_SECRET);
    const supportId = randomUUID();
    f.db
      .prepare(
        `INSERT INTO "${TENANT_TABLES.membership}" (id, tenant_id, account_id, status, version, roles_json,
          valid_until, kind, parent_id, parent_version, platform_version)
          VALUES (?, 'north', 'olivia', 'active', '1', ?, ?, 'support', 'platform-olivia', '1', '1')`,
      )
      .run(supportId, JSON.stringify(['member']), f.validUntil);

    const openedAt = new Date().toISOString();
    const session: SupportSession = {
      id: supportId,
      tenantId: 'north',
      accountId: 'olivia',
      operatorName: 'Olivia Operator',
      dealerRole: 'member',
      parentMembershipId: 'platform-olivia',
      parentMembershipVersion: '1',
      platformVersion: '1',
      reason: 'Inspecting project ACL',
      openedAt,
      validUntil: f.validUntil,
      nativeSessionId: 'native-1',
      deployment: 'acl-support-1',
      policyId: 'support-policy',
      policyVersion: '1',
      openReceiptId: randomUUID(),
    };
    const opening: SupportEntry = {
      kind: 'open',
      at: openedAt,
      requestId: randomUUID(),
      actorId: 'olivia',
      tenantVersion: '1',
      supportMembershipVersion: '1',
      parentMembershipVersion: '1',
      platformVersion: '1',
      resource: null,
      operation: null,
      keyJson: null,
      detailJson: '{}',
      commandReceiptId: null,
    };
    const ops = new TransactionOperations();
    f.db.exec('BEGIN IMMEDIATE');
    try {
      await createSqliteSupportAudit(f.db, ops, f.owner, key).open(session, opening);
      await ops.finish();
      f.db.exec('COMMIT');
    } catch (error) {
      await ops.finish().catch(() => {});
      if (f.db.isTransaction) f.db.exec('ROLLBACK');
      throw error;
    }

    const source = f.openRead();
    let seenPlatformKey: boolean | undefined;
    const runtime = bindSupportReadRuntime<{ accountId: string }>({
      app: f.app,
      source,
      deployment: 'acl-support-1',
      verifySession: (req) => ({ id: req.accountId, who: 'olivia@platform.test' }),
      resolveMembershipRows: () => f.memberScope,
      resolveRows: async (principal, { db }) => {
        seenPlatformKey = 'org' in db;
        const assignments = await db.project_member.where({ account_id: principal.accountId });
        const ids = assignments.map((row) => String(row.project_id));
        return {
          project_member: true,
          global_ref: true,
          project: ids.length ? { groups: [[{ column: 'id', op: 'in', value: ids }]] } : false,
        };
      },
    });
    f.closers.push(() => runtime.retire());

    const evidence = issueSupportEvidence({
      realm: 'support',
      appId: f.owner.appId,
      accountId: 'olivia',
      tenantId: 'north',
      source: f.owner.source,
      deployment: 'acl-support-1',
      supportId,
      membershipId: supportId,
      membershipVersion: '1',
      parentId: 'platform-olivia',
      parentVersion: '1',
      tenantVersion: '1',
      platformVersion: '1',
      roles: ['member'],
      verifiedAt: Date.now(),
      validUntil: f.validUntil,
    });

    const rows = await runtime.withContext({ accountId: 'olivia' }, evidence, async (ctx) => {
      return (await ctx.data.query({ table: 'project', limit: 50, offset: 0 })).rows;
    });
    assert.equal(seenPlatformKey, false);
    assert.deepEqual(
      rows.map((r) => r.id),
      ['p-north-1'],
    );
  });
});

/* ============================================================================
 * 2. defineInbound on Tenant Apps (tenantJobs.ts + inboundHost.ts)
 * ============================================================================ */

function signDelivery(secret: string, body: string, timestampSec: number) {
  const sig = createHmac('sha256', secret).update(`${timestampSec}.${body}`).digest('hex');
  return {
    'content-type': 'application/json',
    'x-signature': `sha256=${sig}`,
    'x-timestamp': String(timestampSec),
  };
}

async function inboundFixture(t: TestContext, options: { withBackgroundJob: boolean }) {
  const owner = {
    appId: 'tenant-inbound',
    source: { id: 'business', connection: 'inbound-db' },
    storeId: 'tenant-inbound-store',
  };
  const directory = mkdtempSync(join(tmpdir(), 'mistri-tenant-inbound-'));
  const path = join(directory, 'business.db');
  const db = new DatabaseSync(path);
  let handlerExecutions = 0;

  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0;
    CREATE TABLE org (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
    CREATE TABLE event_log (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, message TEXT NOT NULL);
    INSERT INTO org VALUES ('north', 'North'), ('south', 'South'), ('paused', 'Paused');`);

  provisionSqliteTenantStore(path, owner);
  migrateSqliteCommandJournal(path);

  const registry = defineCommands({
    record_event: defineCommand({
      source: owner.source.id,
      target: 'event_log',
      targets: 'none',
      read: ['event_log'],
      write: ['event_log'],
      input: { id: { label: 'Id', type: 'text' }, message: { label: 'Message', type: 'text' } },
      output: shape({ id: text() }),
      handle: async (ctx, input) => {
        handlerExecutions++;
        await ctx.tx.insert({ table: 'event_log', values: { id: String(input.id), message: String(input.message) } });
        return { id: String(input.id) };
      },
    }),
    sweep_noop: defineCommand({
      source: owner.source.id,
      target: 'event_log',
      targets: 'none',
      read: ['event_log'],
      write: ['event_log'],
      input: {},
      output: shape({}),
      handle: async () => ({}),
    }),
  });

  const app = withCommandCatalog(
    appCommandCatalog(registry, { sources: { business: { connection: owner.source.connection, default: true } } }),
    () =>
      parseAppConfig(
        {
          id: owner.appId,
          name: 'Tenant Inbound',
          sources: { business: { connection: owner.source.connection } },
          resources: {
            org: { owner: 'platform' },
            event_log: {
              owner: 'tenant',
              access: 'write',
            },
          },
          auth: {
            rows: 'tenant',
            tenancy: { label: 'Org', profile: 'org', platform: { label: 'Platform' } },
            roles: {
              member: { realm: 'tenant', read: true },
              operator: { realm: 'platform', read: true },
              hook_service: { realm: 'tenant', service: true, read: true, commands: ['record_event', 'sweep_noop'] },
              platform_service: { realm: 'platform', service: true, read: true },
            },
          },
          views: {
            logs: { kind: 'list', from: 'event_log' },
            orgs: { kind: 'list', from: 'org' },
          },
          home: 'logs',
          nav: [
            { id: 'workspace', label: 'Workspace', realm: 'tenant', children: ['logs'] },
            { id: 'platform-admin', label: 'Platform', realm: 'platform', children: ['orgs'] },
          ],
        },
        'tenant-inbound.ts',
      ),
  );

  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId: owner.appId,
    storeId: owner.storeId,
    ownership: { org: { kind: 'platform' }, event_log: { kind: 'tenant', column: 'tenant_id' } },
    resolveMembershipRows: () => ({ event_log: true }),
    resolveRows: () => ({ event_log: true }),
    resolvePlatformRows: () => ({ org: true, event_log: true }),
    resultReferences: {
      record_event: (result) => [{ table: 'event_log', key: { id: String((result as { id: string }).id) } }],
      sweep_noop: () => [],
    },
  });

  const notify = defineInbound({
    verify: hmac({
      secret: 'TEST_TENANT_INBOUND_SECRET',
      signature: { header: 'x-signature', prefix: 'sha256=' },
      timestamp: { header: 'x-timestamp', window: '5 minutes' },
      signed: '{timestamp}.{body}',
    }),
    runAs: 'hook',
    command: 'record_event',
    key: (body) => String((body as { deliveryId: string }).deliveryId),
    input: (body) => ({
      id: String((body as { recordId: string }).recordId),
      message: String((body as { message: string }).message),
    }),
  });

  const jobs = defineJobs(
    options.withBackgroundJob
      ? {
          hourly: defineJob({
            every: '0 * * * *',
            realm: 'tenant',
            runAs: 'hook',
            command: 'sweep_noop',
          }),
        }
      : {},
    {
      principals: { hook: { roles: ['hook_service'] } },
      inbound: { notify },
    },
  );

  // Provision job/event stores and durable integrations store (seen delivery replay table).
  await provisionStores({ sqlite: path }, { app: { tenant: owner, commands: registry, definition: app }, jobs });
  provisionSqliteIntegrations(path);

  const maintenance = async (run: (admin: ReturnType<typeof createSqliteTenantAdministration>) => Promise<void>) => {
    const ops = new TransactionOperations();
    db.exec('BEGIN IMMEDIATE');
    try {
      await run(createSqliteTenantAdministration(db, ops, owner));
      await ops.finish();
      db.exec('COMMIT');
    } catch (error) {
      await ops.finish().catch(() => {});
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
  await maintenance(async (admin) => {
    await admin.putPlatform({ status: 'active', expectedVersion: null });
    await admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: null });
    await admin.putTenant({ tenantId: 'south', status: 'active', expectedVersion: null });
    await admin.putTenant({ tenantId: 'paused', status: 'active', expectedVersion: null });
    await admin.putTenant({ tenantId: 'paused', status: 'suspended', expectedVersion: '1' });
  });

  const enrollment = await createTenantEnrollment({
    app,
    policy,
    source: { id: owner.source.id, connection: owner.source.connection, existingPath: path },
    deployment: 'inbound-test-1',
    roles: ['member', 'operator'],
    maxLifetimeMs: LIFETIME_MS,
    verifySession: () => null,
    commands: { registry },
    jobs: { module: jobs },
  });

  const secret = 'super-secret-hmac-key';
  const nowMs = 1_750_000_000_000;
  let jobHost: TenantJobHost | undefined;
  let standaloneInbound: Awaited<ReturnType<typeof openTenantInboundHost>>;

  if (options.withBackgroundJob) {
    jobHost = await openTenantJobHost(enrollment, {
      manual: true,
      now: () => nowMs,
      environment: { TEST_TENANT_INBOUND_SECRET: secret },
    });
    assert.ok(jobHost?.inbound, 'openTenantJobHost must expose inbound handler');
  } else {
    assert.equal(await openTenantJobHost(enrollment), undefined, 'inbound-only module opens no background job host');
    standaloneInbound = await openTenantInboundHost(enrollment, {
      now: () => nowMs,
      environment: { TEST_TENANT_INBOUND_SECRET: secret },
    });
    assert.ok(standaloneInbound, 'openTenantInboundHost must open inbound handler for inbound-only module');
  }

  const inbound = jobHost?.inbound ?? standaloneInbound!;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const handled = await inbound.handle(req, res, url);
    if (!handled && !res.writableEnded) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await jobHost?.stop();
      await standaloneInbound?.stop();
      await enrollment.retire();
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  return {
    owner,
    app,
    registry,
    db,
    secret,
    nowSec: Math.floor(nowMs / 1000),
    baseUrl,
    executions: () => handlerExecutions,
  };
}

describe('defineInbound on Tenant Apps', () => {
  test('delivers signed HMAC webhooks to active tenant, isolates receipts per tenant, and refuses bad signatures/replays/inactive tenants', async (t) => {
    const f = await inboundFixture(t, { withBackgroundJob: true });

    // 1. Valid HMAC delivery to active tenant `north` -> 204, writes row scoped to `north`.
    const body1 = JSON.stringify({ deliveryId: 'evt-1', recordId: 'rec-north-1', message: 'Hello North' });
    const res1 = await fetch(`${f.baseUrl}/api/inbound/notify/north`, {
      method: 'POST',
      headers: signDelivery(f.secret, body1, f.nowSec),
      body: body1,
    });
    assert.equal(res1.status, 204);
    assert.equal(f.executions(), 1);
    const northRows = f.db.prepare("SELECT id, tenant_id, message FROM event_log WHERE tenant_id = 'north'").all();
    assert.deepEqual(
      northRows.map((row) => ({ ...row })),
      [{ id: 'rec-north-1', tenant_id: 'north', message: 'Hello North' }],
    );

    // 2. Exact replay of the same signed delivery -> 204, handler does NOT run a second time.
    const replay = await fetch(`${f.baseUrl}/api/inbound/notify/north`, {
      method: 'POST',
      headers: signDelivery(f.secret, body1, f.nowSec),
      body: body1,
    });
    assert.equal(replay.status, 204);
    assert.equal(f.executions(), 1, 'replayed delivery must not re-execute command handler');

    // 3. Same deliveryId `evt-1` sent to tenant `south` executes independently (isolated per-tenant receipt namespace).
    const bodySouth = JSON.stringify({ deliveryId: 'evt-1', recordId: 'rec-south-1', message: 'Hello South' });
    const resSouth = await fetch(`${f.baseUrl}/api/inbound/notify/south`, {
      method: 'POST',
      headers: signDelivery(f.secret, bodySouth, f.nowSec),
      body: bodySouth,
    });
    assert.equal(resSouth.status, 204);
    assert.equal(f.executions(), 2);
    const southRows = f.db.prepare("SELECT id, tenant_id, message FROM event_log WHERE tenant_id = 'south'").all();
    assert.deepEqual(
      southRows.map((row) => ({ ...row })),
      [{ id: 'rec-south-1', tenant_id: 'south', message: 'Hello South' }],
    );

    // 4. Bad HMAC signature -> 401.
    const badSigBody = JSON.stringify({ deliveryId: 'evt-2', recordId: 'rec-bad', message: 'Bad' });
    const badSig = await fetch(`${f.baseUrl}/api/inbound/notify/north`, {
      method: 'POST',
      headers: signDelivery('wrong-secret', badSigBody, f.nowSec),
      body: badSigBody,
    });
    assert.equal(badSig.status, 401);
    assert.equal(f.executions(), 2);

    // 5. Stale timestamp (outside 5m window) -> 401.
    const staleBody = JSON.stringify({ deliveryId: 'evt-3', recordId: 'rec-stale', message: 'Stale' });
    const stale = await fetch(`${f.baseUrl}/api/inbound/notify/north`, {
      method: 'POST',
      headers: signDelivery(f.secret, staleBody, f.nowSec - 600),
      body: staleBody,
    });
    assert.equal(stale.status, 401);
    assert.equal(f.executions(), 2);

    // 6. Suspended tenant -> 404 (even with valid HMAC).
    const pausedBody = JSON.stringify({ deliveryId: 'evt-4', recordId: 'rec-paused', message: 'Paused' });
    const paused = await fetch(`${f.baseUrl}/api/inbound/notify/paused`, {
      method: 'POST',
      headers: signDelivery(f.secret, pausedBody, f.nowSec),
      body: pausedBody,
    });
    assert.equal(paused.status, 404);
    assert.equal(f.executions(), 2);

    // 7. Unknown tenant -> 404; missing tenant segment -> 404; GET -> 405.
    const ghost = await fetch(`${f.baseUrl}/api/inbound/notify/ghost`, {
      method: 'POST',
      headers: signDelivery(f.secret, pausedBody, f.nowSec),
      body: pausedBody,
    });
    assert.equal(ghost.status, 404);
    const missingTenant = await fetch(`${f.baseUrl}/api/inbound/notify`, { method: 'POST', body: pausedBody });
    assert.equal(missingTenant.status, 404);
    const wrongMethod = await fetch(`${f.baseUrl}/api/inbound/notify/north`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);
  });

  test('supports inbound-only tenant jobs modules via openTenantInboundHost', async (t) => {
    const f = await inboundFixture(t, { withBackgroundJob: false });
    const body = JSON.stringify({ deliveryId: 'only-1', recordId: 'rec-only-1', message: 'Standalone inbound' });
    const res = await fetch(`${f.baseUrl}/api/inbound/notify/north`, {
      method: 'POST',
      headers: signDelivery(f.secret, body, f.nowSec),
      body,
    });
    assert.equal(res.status, 204);
    assert.equal(f.executions(), 1);
  });

  test('refuses platform commands in defineInbound on tenant Apps', () => {
    const owner = { appId: 'refuse-inbound', source: { id: 'business', connection: 'db' }, storeId: 'refuse-store' };
    const registry = defineCommands({
      platform_cmd: defineCommand({
        realm: 'platform',
        source: owner.source.id,
        target: 'org',
        targets: 'none',
        read: ['org'],
        write: ['org'],
        input: {},
        output: shape({}),
        handle: async () => ({}),
      }),
    });
    const jobs = defineJobs(
      {},
      {
        principals: { hook: { roles: ['hook_service'] } },
        inbound: {
          bad: defineInbound({
            verify: hmac({
              secret: 'S',
              signature: { header: 'x-sig' },
              timestamp: { header: 'x-ts', window: '5 minutes' },
              signed: '{timestamp}.{body}',
            }),
            runAs: 'hook',
            command: 'platform_cmd',
            key: () => 'k',
            input: () => ({}),
          }),
        },
      },
    );
    assert.throws(
      () => tenantJobDeployment(capturedJobModule(jobs), { binding: owner, commands: registry }),
      (error: unknown) => error instanceof JobDeclarationError && /platform command/.test(error.message),
    );
  });
});

/* ============================================================================
 * 3. Opt-in path-based public slug routing (policy.public.pathPrefix)
 * ============================================================================ */

describe('opt-in path-based public slug routing', () => {
  const validAddr = 'north_public_address_12345';

  test('defineAppTenantPolicy validates optional public.pathPrefix while keeping ?via= default', () => {
    const base = {
      kind: 'tenant' as const,
      appId: 'portal',
      storeId: 'portal-store',
      ownership: { org: { kind: 'platform' as const }, project: { kind: 'tenant' as const, column: 'tenant_id' } },
      resolveMembershipRows: () => ({ project: true }),
      resolveRows: () => ({ project: true }),
      resolvePlatformRows: () => ({ org: true, project: true }),
      resolvePublicRows: () => ({ project: true }),
    };

    const defaultPolicy = defineAppTenantPolicy({ ...base, public: { address: 'public_slug' } });
    assert.deepEqual(defaultPolicy.public, { address: 'public_slug' });

    const optInSpec: TenantPolicyPublic = { address: 'public_slug', pathPrefix: 'p' };
    const optInPolicy = defineAppTenantPolicy({ ...base, public: optInSpec });
    assert.deepEqual(optInPolicy.public, { address: 'public_slug', pathPrefix: 'p' });

    for (const bad of ['', 'api', 'form', 'link', '_internal', 'a/b', '../p', 'bad prefix']) {
      assert.throws(
        () => defineAppTenantPolicy({ ...base, public: { address: 'public_slug', pathPrefix: bad } }),
        AppTenantPolicyDefinitionError,
        `expected pathPrefix ${JSON.stringify(bad)} to be refused`,
      );
    }
  });

  test('resolvePublicPathPlacement extracts slug and rewrites paths only when opted in', () => {
    const withoutOptIn = { public: { address: 'public_slug' } };
    assert.equal(resolvePublicPathPlacement('portal', withoutOptIn, `/portal/p/${validAddr}/status`), undefined);

    const optedIn = { public: { address: 'public_slug', pathPrefix: 'p' } };
    assert.deepEqual(resolvePublicPathPlacement('portal', optedIn, `/portal/p/${validAddr}`), {
      address: validAddr,
      rewrittenPath: '/portal',
    });
    assert.deepEqual(resolvePublicPathPlacement('portal', optedIn, `/portal/p/${validAddr}/`), {
      address: validAddr,
      rewrittenPath: '/portal',
    });
    assert.deepEqual(resolvePublicPathPlacement('portal', optedIn, `/portal/p/${validAddr}/status`), {
      address: validAddr,
      rewrittenPath: '/portal/status',
    });
    assert.deepEqual(resolvePublicPathPlacement({ id: 'portal' }, optedIn, `/portal/p/${validAddr}/api/query`), {
      address: validAddr,
      rewrittenPath: '/api/query',
    });
    // Root-mounted form
    assert.deepEqual(resolvePublicPathPlacement('portal', optedIn, `/p/${validAddr}`), {
      address: validAddr,
      rewrittenPath: '/',
    });
    assert.deepEqual(resolvePublicPathPlacement('portal', optedIn, `/p/${validAddr}/status`), {
      address: validAddr,
      rewrittenPath: '/status',
    });
    assert.deepEqual(resolvePublicPathPlacement('portal', optedIn, `/p/${validAddr}/api/app`), {
      address: validAddr,
      rewrittenPath: '/api/app',
    });

    // Invalid / non-matching paths return undefined.
    assert.equal(resolvePublicPathPlacement('portal', optedIn, '/portal/p/too-short/status'), undefined);
    assert.equal(resolvePublicPathPlacement('portal', optedIn, `/portal/other/${validAddr}/status`), undefined);
    assert.equal(resolvePublicPathPlacement('portal', optedIn, `/other/p/${validAddr}/status`), undefined);
    assert.equal(resolvePublicPathPlacement('portal', optedIn, `/portal/p/${validAddr}/../secret`), undefined);
    assert.equal(resolvePublicPathPlacement('portal', optedIn, `/portal/p/${validAddr}/%2e%2e/secret`), undefined);
    assert.equal(resolvePublicPathPlacement('portal', optedIn, `/portal/p//${validAddr}/status`), undefined);
  });

  test('dispatches rewritten path placement through createTenantPublicReadHttp without ?via=', async (t) => {
    const f = await aclFixture(t);
    const source = f.openRead();
    const publicRuntime = bindPublicReadRuntime({
      app: f.app,
      source,
      deployment: 'public-slug-1',
      column: 'public_slug',
      resolvePublicRows: () => ({ project: true }),
      maxLifetimeMs: HOUR,
    });
    f.closers.push(() => publicRuntime.retire());

    const policy = defineAppTenantPolicy({
      kind: 'tenant',
      appId: f.owner.appId,
      storeId: f.owner.storeId,
      ownership: {
        org: { kind: 'platform' },
        project: { kind: 'tenant', column: 'tenant_id' },
        project_member: { kind: 'tenant', column: 'tenant_id' },
        global_ref: { kind: 'global', access: 'read-only' },
      },
      resolveMembershipRows: () => f.memberScope,
      resolveRows: () => f.memberScope,
      resolvePlatformRows: () => ({ org: true, project: true, project_member: true, global_ref: true }),
      public: { address: 'public_slug', pathPrefix: 'p' },
      resolvePublicRows: () => ({ project: true }),
    });

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const placed = resolvePublicPathPlacement(f.app, policy, url.pathname);
      if (!placed) {
        res.writeHead(404);
        res.end();
        return;
      }
      const rewritten = new URL(`${placed.rewrittenPath}${url.search}`, 'http://localhost');
      await dispatch(req, res, rewritten, { address: placed.address });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const bound: Bound = { host: '127.0.0.1', port };
    const dispatch = createTenantPublicReadHttp({
      app: f.app,
      pages: [],
      withPublicContext: publicRuntime.withContext,
      bound,
      now: Date.now,
      assertActive: () => {},
    });
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    // Valid slug in path (NO ?via=!) reads ONLY north's public projects.
    const okRes = await fetch(`http://127.0.0.1:${port}/${f.app.id}/p/${validAddr}/api/query`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ table: 'project', orderBy: [{ column: 'id', dir: 'asc' }] }),
    });
    assert.equal(okRes.status, 200);
    const payload = (await okRes.json()) as { rows: Array<{ id: string }> };
    assert.deepEqual(
      payload.rows.map((r) => r.id),
      ['p-north-1', 'p-north-2'],
    );

    // Unknown valid-shaped address -> 404.
    const missingRes = await fetch(`http://127.0.0.1:${port}/${f.app.id}/p/unknown_public_address_9999/api/query`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ table: 'project' }),
    });
    assert.equal(missingRes.status, 404);
  });
});
