/**
 * Regression suite for the v1.16.1 production feedback fixes (F1–F10):
 * - F1: PostgreSQL auth store opt-in twoFactor schema/digests + safe operator causeDetail on NativeAccountRefusal
 * - F2: Reserved `mistri_search` schema in RESERVED_SCHEMAS + optional `schema` config on @mistriwork/search-postgres
 * - F3: `runJob()` error summary on `handler_error` + `{ tenantId }` typo fix
 * - F4: Descriptive `field` & `detail` diagnostics on `Idempotency-Key`, `If-Match`, and unsupported bracket filter operators
 * - F5: Standalone command verbs in `assistant.exclude` alongside `resource.action` and `resource.new`
 * - F6: `PageGrid` columns 2..6 + `minColumnWidth`, and `--status-warn` / `--status-bad` token aliases
 * - F7: One-time warning hint when loopback-only API admission refuses non-loopback peers (Docker bridge NAT)
 * - F9: `createTenantCustomDomainHostBridge().resolveDomain(host)` verified domain resolution
 * - F10: `mistri tenant grant --json` structured output (`accountId`, `membershipId`, `grants`)
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import type { IncomingMessage } from 'node:http';
import { isReservedRelation, RESERVED_SCHEMAS, SEARCH_SCHEMA } from '../packages/engine/src/adapters/reservedSql.js';
import { postgresSearch, postgresSearchConnectionOf } from '../packages/search-postgres/src/index.js';
import { computePostgresAuthStoreLayoutDigests, withPostgresAuthModels } from '../packages/mistri/src/adapters/auth/postgresAuthStore.js';
import { NativeAccountRefusal } from '../packages/mistri/src/server/auth/authAccounts.js';
import { ApiCommandRequestError, readApiCommandHeaders } from '../packages/mistri/src/server/api/apiCommandHeaders.js';
import { apiTransportProblem } from '../packages/mistri/src/server/api/apiCommandResponse.js';
import { ApiListParamError, parseApiListParams } from '../packages/mistri/src/server/api/apiListParams.js';
import { admitApiRequest, apiAdmission } from '../packages/mistri/src/server/api/apiHttpAdmission.js';
import { parseAppAssistant } from '../packages/mistri/src/shared/appAssistant.js';
import { catalogFromApp } from '../packages/mistri/src/server/assistant/assistantCatalog.js';
import { UI_TOKENS } from '../packages/kit/src/shared/uiTokens.js';
import {
  addTenantCustomDomain,
  createTenantCustomDomainHostBridge,
  createTenantCustomDomainStore,
  verifyTenantCustomDomain,
} from '../packages/mistri/src/server/tenant/tenantCustomDomains.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { putTenant } from '../packages/mistri/src/server/tenant/tenantMaintenance.js';
import { provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { provisionSqliteTenantAdministrationJournal } from '../packages/mistri/src/server/tenant/tenantAdministrationJournal.js';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory.js';
import { provisionSqliteLiveChange } from '../packages/mistri/src/adapters/live/sqliteLiveChange.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { openSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStore.js';
import { provisionSqliteJobStore } from '../packages/mistri/src/adapters/jobs/jobStoreSchema.js';
import { createJobRunner } from '../packages/mistri/src/server/jobs/jobRunner.js';
import { defineJobHandler, defineJobHandlers } from '../packages/mistri/src/server/jobs/jobs.js';

describe('v1.16.2 production feedback fixes (F1–F10)', () => {
  test('F1: PostgreSQL auth store computes all 32 layout digests including twoFactor + passkey and renames plugin models', async () => {
    const digests = computePostgresAuthStoreLayoutDigests();
    assert.equal(digests.length, 32);
    assert.equal(new Set(digests).size, 32, 'every feature combination has a distinct digest');
    const { twoFactor } = await import('better-auth/plugins/two-factor');
    const renamed = withPostgresAuthModels({
      plugins: [twoFactor({ issuer: 'Thump' }), { id: 'passkey', schema: { passkey: { fields: { credentialID: { type: 'string' } } } } }],
    }) as { plugins: Array<{ schema?: Record<string, { modelName?: string }> }> };
    assert.equal(renamed.plugins[0]?.schema?.twoFactor?.modelName, 'auth_two_factor');
    assert.equal(renamed.plugins[0]?.schema?.user?.modelName, 'auth_user');
    assert.equal(renamed.plugins[1]?.schema?.passkey?.modelName, 'auth_passkey');
    const refusal = new NativeAccountRefusal('unavailable', 'code 42703: column "twoFactorEnabled" does not exist');
    assert.equal(refusal.message, 'The account could not be created.');
    assert.match(refusal.causeDetail!, /42703.*twoFactorEnabled/);
  });

  test('F2: mistri_search schema is reserved and search-postgres validates optional schema config', async () => {
    assert.equal(SEARCH_SCHEMA, 'mistri_search');
    assert.ok(RESERVED_SCHEMAS.includes('mistri_search'));
    assert.equal(isReservedRelation('mistri_search', 'mistri_thump_monitor'), true);
    assert.equal(isReservedRelation('MISTRI_SEARCH', 'mistri_thump_monitor'), true);
    const parsed = postgresSearchConnectionOf(
      { name: 'pgsearch', url: 'postgres://localhost/app', schema: 'mistri_search' },
      'connection "pgsearch"',
    );
    assert.equal(parsed.schema, 'mistri_search');
    assert.throws(
      () => postgresSearchConnectionOf({ name: 'pgsearch', url: 'postgres://localhost/app', schema: 'bad; DROP TABLE x' }, 'conn'),
      /schema/,
    );
    const provider = postgresSearch([{ name: 'pgsearch', url: 'postgres://localhost/app', schema: 'mistri_search' }]);
    const idx = provider.index('pgsearch') as { schema?: string } | undefined;
    assert.equal(idx?.schema, 'mistri_search');
    await provider.close();
  });

  test('F3: jobRunner notifies onHandlerError on unhandled exceptions and jobHost error text says { tenantId }', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-f3-job-'));
    try {
      const jobDbPath = join(dir, 'jobs.db');
      new DatabaseSync(jobDbPath).close();
      const policy = { namespace: 'demo' };
      provisionSqliteJobStore(jobDbPath, policy);
      const store = openSqliteJobStore(jobDbPath, policy);
      const captured: Array<{ runId: string; job: string; message: string }> = [];
      const registry = defineJobHandlers({
        boom: defineJobHandler({
          version: 1,
          input: { parse: (raw: unknown) => (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}) },
          async handle() {
            throw new Error('upstream check failed');
          },
        }),
      });
      const runner = createJobRunner({
        store,
        registry,
        attemptTimeoutMs: 5_000,
        authorize: () => ({
          audience: 'mistri.jobs',
          job: 'boom',
          version: 1,
          appId: 'demo',
          expiresAt: Date.now() + 60_000,
        }),
        onHandlerError: (runId, job, error) => {
          captured.push({ runId, job, message: error instanceof Error ? error.message : String(error) });
        },
      });
      const enqueued = await store.enqueue(
        {
          job: 'boom',
          version: 1,
          idempotencyKey: 'idempotency-key-f3-0001',
          input: {},
          provenance: { appId: 'demo', actorId: 'test', correlationId: 'req-1', causationId: 'evt-1' },
        },
        Date.now(),
      );
      const tick = await runner.tick();
      assert.equal(tick.outcomes[0]?.code, 'handler_error');
      assert.equal(captured.length, 1);
      assert.equal(captured[0]!.runId, enqueued.id);
      assert.equal(captured[0]!.job, 'boom');
      assert.equal(captured[0]!.message, 'upstream check failed');
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const jobHostSource = readFileSync('packages/mistri/src/server/jobs/jobHost.ts', 'utf8');
    assert.match(jobHostSource, /host\.runJob\('\$\{name\}', \{ tenantId \}\)/);
  });

  test('F4: Idempotency-Key, If-Match, and unsupported bracket operators return safe field & detail diagnostics', () => {
    assert.throws(
      () => readApiCommandHeaders(['Idempotency-Key', 'pg16-hb-1', 'If-Match', '"1"'], 'one'),
      (error: unknown) =>
        error instanceof ApiCommandRequestError &&
        error.code === 'invalid_request' &&
        error.field === 'Idempotency-Key' &&
        /16 to 128/.test(error.detail ?? ''),
    );
    assert.throws(
      () => readApiCommandHeaders(['Idempotency-Key', 'valid-idempotency-key-1234', 'If-Match', 'weak'], 'one'),
      (error: unknown) =>
        error instanceof ApiCommandRequestError &&
        error.code === 'invalid_request' &&
        error.field === 'If-Match' &&
        /quoted canonical revision/.test(error.detail ?? ''),
    );
    const problem = apiTransportProblem('invalid_request', {
      field: 'Idempotency-Key',
      detail: 'Idempotency-Key must be 16 to 128 characters matching [A-Za-z0-9_-].',
    });
    assert.equal(problem.status, 400);
    assert.deepEqual(problem.value, {
      type: 'urn:mistri:problem:invalid_request',
      title: 'The API request is invalid.',
      status: 400,
      code: 'invalid_request',
      field: 'Idempotency-Key',
      detail: 'Idempotency-Key must be 16 to 128 characters matching [A-Za-z0-9_-].',
    });
    const parsed = parseApiListParams('started_at[gte]=2026-01-01T00:00:00Z&started_at[lt]=2026-02-01T00:00:00Z', {
      fields: ['id', 'started_at'],
      filters: ['started_at'],
      sorts: ['id'],
      primaryKey: ['id'],
    });
    assert.deepEqual(parsed.filters, [
      { field: 'started_at', value: { kind: 'gte', value: '2026-01-01T00:00:00Z' } },
      { field: 'started_at', value: { kind: 'lt', value: '2026-02-01T00:00:00Z' } },
    ]);
    assert.throws(
      () =>
        parseApiListParams('started_at[approx]=2026-01-01T00:00:00Z', {
          fields: ['id', 'started_at'],
          filters: ['started_at'],
          sorts: ['id'],
          primaryKey: ['id'],
        }),
      (error: unknown) =>
        error instanceof ApiListParamError &&
        error.field === 'started_at' &&
        /Unsupported filter operator "approx"/.test(error.detail ?? '') &&
        /\[gte\]/.test(error.detail ?? '') &&
        /started_at=min\.\.max/.test(error.detail ?? ''),
    );
  });

  test('F5: assistant.exclude accepts standalone command identifiers and filters them from catalog', () => {
    const parsed = parseAppAssistant(
      {
        exclude: ['monitor.pause', 'deleteMonitor', 'deleteSecret'],
      },
      {
        roles: undefined,
        actions: { monitor: ['pause', 'remove'] },
        views: { monitors: 'monitor' },
      },
      'assistant',
    )!;
    assert.deepEqual(parsed.exclude, ['monitor.pause', 'deleteMonitor', 'deleteSecret']);
    const catalog = catalogFromApp({
      id: 'ops',
      name: 'Ops',
      views: { monitors: { kind: 'list', from: 'monitor' } },
      home: 'monitors',
      nav: ['monitors'],
      resources: {
        monitor: {
          actions: [
            { id: 'pause', label: 'Pause', set: { status: 'paused' } },
            { id: 'remove', label: 'Delete monitor', command: 'deleteMonitor' },
            { id: 'ping', label: 'Ping now', command: 'runMonitorNow' },
          ],
        },
      },
      assistant: parsed,
    } as never);
    const verbs = catalog.resources[0]!.verbs.map((verb) => verb.id);
    assert.deepEqual(verbs, ['new', 'ping']);
  });

  test('F6: --status-warn and --status-bad are registered in UI_TOKENS', () => {
    assert.ok(UI_TOKENS.includes('--status-warn'));
    assert.ok(UI_TOKENS.includes('--status-bad'));
  });

  test('F7: loopback-only API admission warns once with actionable hint on non-loopback Docker bridge peer', () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
    try {
      const admission = apiAdmission(100, { network: false });
      const req = {
        method: 'GET',
        url: '/api/apps/demo/v1/$openapi',
        headers: { host: '127.0.0.1:14111' },
        rawHeaders: ['Host', '127.0.0.1:14111'],
        socket: { remoteAddress: '172.17.0.1' },
      } as unknown as IncomingMessage;
      const first = admitApiRequest(req, { host: '127.0.0.1', port: 14111 }, admission);
      const second = admitApiRequest(req, { host: '127.0.0.1', port: 14111 }, admission);
      assert.deepEqual(first, { ok: false, status: 403, code: 'forbidden' });
      assert.deepEqual(second, { ok: false, status: 403, code: 'forbidden' });
      assert.equal(warnings.length, 1, 'warning should be logged once per host/peer pair');
      assert.match(warnings[0]!, /172\.17\.0\.1.*loopback-only.*api: \{ network: true \}/);
    } finally {
      console.warn = origWarn;
    }
  });

  test('F9: custom domain bridge resolves verified custom domains and returns null for pending/unknown hosts', async () => {
    const store = createTenantCustomDomainStore({ path: ':memory:' });
    const bridge = await createTenantCustomDomainHostBridge({ appId: 'thump', store });
    try {
      const pending = addTenantCustomDomain(store, 'acme', 'status.acme.test');
      assert.equal(await bridge.resolveDomain('status.acme.test'), null);
      assert.equal(await bridge.resolveDomain('unknown.example.test'), null);
      const verified = await verifyTenantCustomDomain(store, 'status.acme.test', {
        resolveTxt: async () => [[`mistri-verify=${pending.verificationToken}`]],
      });
      assert.equal(verified.verified, true);
      assert.deepEqual(await bridge.resolveDomain('STATUS.ACME.TEST:443'), {
        tenantId: 'acme',
        host: 'status.acme.test',
        verified: true,
      });
    } finally {
      bridge.close();
      store.close();
    }
  });

  test('F10: mistri tenant grant --json returns structured accountId, membershipId, and grants array', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-tenant-grant-json-'));
    const prevPassword = process.env.MISTRI_ACCOUNT_PASSWORD;
    const prevSecret = process.env.BETTER_AUTH_SECRET;
    try {
      const dbPath = join(dir, 'biz.db');
      const authPath = join(dir, 'auth.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE item (id TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL, title TEXT NOT NULL);');
      db.close();

      const appDir = join(dir, 'app');
      mkdirSync(join(appDir, 'server'), { recursive: true });
      writeFileSync(
        join(appDir, 'app.json'),
        JSON.stringify({
          id: 'tenantjson',
          name: 'Tenant JSON',
          connection: 'tenantjson',
          home: 'items',
          auth: {
            providers: ['email'],
            store: authPath,
            rows: 'tenant',
            tenancy: { label: 'Org' },
            roles: {
              editor: { read: ['item'], write: ['item'] },
            },
          },
          resources: { item: { owner: 'tenant', access: 'write' } },
          views: { items: { kind: 'list', from: 'item' } },
        }),
      );
      const policyPath = join(appDir, 'server', 'tenant-policy.mjs');
      writeFileSync(
        policyPath,
        `export default {
          kind: 'tenant',
          appId: 'tenantjson',
          storeId: 'tenantjson-store',
          ownership: { item: { kind: 'tenant', column: 'org_id' } },
          resolveMembershipRows: () => ({ item: true }),
          resolveRows: () => ({ item: true }),
        };`,
      );
      const configPath = join(dir, 'mistri.json');
      writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'tenantjson', url: dbPath, writable: true }] }));

      const binding = { appId: 'tenantjson', source: { id: 'tenantjson', connection: 'tenantjson' }, storeId: 'tenantjson-store' };
      provisionSqliteTenantStore(dbPath, binding);
      provisionSqliteTenantAdministrationJournal(dbPath, binding);
      provisionSqliteRecordHistory(dbPath);
      provisionSqliteLiveChange(dbPath);
      migrateSqliteCommandJournal(dbPath);

      await putTenant({ sqlite: dbPath }, binding, {
        tenantId: 'acme',
        status: 'active',
        expectedVersion: null,
        operator: 'ops',
      });

      process.env.MISTRI_ACCOUNT_PASSWORD = 'StrongPassword!2026#9';
      process.env.BETTER_AUTH_SECRET = 'test-secret-that-is-at-least-thirty-two-characters-long';

      const out: string[] = [];
      const code = await runTenantCommand(
        [
          'grant',
          'admin@acme.test',
          '--tenant',
          'acme',
          '--roles',
          'editor',
          '--json',
          '--app',
          appDir,
          '--policy',
          policyPath,
          '--config',
          configPath,
          '--operator',
          'ops',
        ],
        (line) => out.push(line),
      );
      assert.equal(code, 0, out.join('\n'));
      const parsed = JSON.parse(out.join('\n')) as {
        accountId: string;
        email: string;
        created: boolean;
        tenantId: string;
        membershipId: string;
        status: string;
        roles: string[];
        receiptId: string;
        grants: Array<{ accountId: string; membershipId: string }>;
      };
      assert.equal(typeof parsed.accountId, 'string');
      assert.ok(parsed.accountId.length > 0);
      assert.equal(parsed.email, 'admin@acme.test');
      assert.equal(parsed.created, true);
      assert.equal(parsed.tenantId, 'acme');
      assert.equal(typeof parsed.membershipId, 'string');
      assert.ok(parsed.membershipId.length > 0);
      assert.equal(parsed.status, 'granted');
      assert.deepEqual(parsed.roles, ['editor']);
      assert.equal(typeof parsed.receiptId, 'string');
      assert.equal(parsed.grants.length, 1);
      assert.equal(parsed.grants[0]!.accountId, parsed.accountId);
      assert.equal(parsed.grants[0]!.membershipId, parsed.membershipId);
    } finally {
      if (prevPassword === undefined) delete process.env.MISTRI_ACCOUNT_PASSWORD;
      else process.env.MISTRI_ACCOUNT_PASSWORD = prevPassword;
      if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = prevSecret;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
