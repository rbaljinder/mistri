import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PoolBusy } from '../packages/engine/src/adapters/poolMetrics.js';
import type { ColumnMeta, DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { readPostgresReadAudit } from '../packages/mistri/src/adapters/readAudit/postgresReadAudit.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { bool, shape } from '../packages/mistri/src/server/commands/commandShapes.js';
import { checkApiReadCatalog, narrowReadCatalogForRoles } from '../packages/mistri/src/server/api/apiReadCatalog.js';
import { checkApiCommandCatalog } from '../packages/mistri/src/server/api/apiCommandCatalog.js';
import { commandElevations } from '../packages/mistri/src/server/build/checkCommands.js';
import { tenantReadRefusal } from '../packages/mistri/src/server/tenant/tenantReadRefusal.js';
import { formatReadAuditCsv, formatReadAuditNdjson, tenantReadsRoute } from '../packages/mistri/src/server/tenant/tenantReadsRoute.js';
import {
  auditKeyDiffers,
  auditKeyMatches,
  planSupportAppend,
  planSupportOpen,
  supportAuditKey,
  verifySupportSession,
  type SupportEntry,
  type SupportSession,
} from '../packages/mistri/src/server/tenant/tenantSupportAuditContract.js';
import { parseTestApi, parseTestApp } from './support/commandCatalog.js';

test('Wave 1.1: readPostgresReadAudit qualifies ORDER BY table.id for numeric sorting past powers of 10', async () => {
  const captured: { sql: string; values: unknown[] }[] = [];
  const rows = [1000, 999, 100, 99, 10, 9].map((id) => ({
    id: String(id),
    at: '2026-01-01T00:00:00.000Z',
    app: 'demo',
    tenant: 't1',
    actor: 'acct-1',
    visit: null,
    resource: 'item',
    route: 'api',
    record_key: `rec-${id}`,
    query_json: null,
    row_count: null,
    ids_json: null,
    command: null,
    roles_json: null,
    membership: null,
    scope: null,
  }));
  const client = {
    query: async (sqlOrConfig: string | { text: string; values?: unknown[] }, values: unknown[] = []) => {
      const sql = typeof sqlOrConfig === 'string' ? sqlOrConfig : sqlOrConfig.text;
      const vals = typeof sqlOrConfig === 'string' ? values : (sqlOrConfig.values ?? []);
      captured.push({ sql, values: vals });
      return { rows, fields: [], rowCount: rows.length };
    },
  };
  const result = await readPostgresReadAudit(
    client as unknown as Parameters<typeof readPostgresReadAudit>[0],
    { app: 'demo', tenant: 't1', limit: 20 },
    true,
  );
  assert.equal(captured.length, 1);
  assert.match(captured[0]!.sql, /ORDER BY mistri\."read_audit_row"\.id DESC/);
  assert.doesNotMatch(captured[0]!.sql, /ORDER BY id DESC/);
  assert.deepEqual(
    result.map((r) => r.id),
    [1000, 999, 100, 99, 10, 9],
  );
});

test('Wave 1.3: MISTRI_AUDIT_KEY_PREVIOUS verifies sessions signed with previous key and signs new sessions with primary', () => {
  const oldSecret = 'old-support-audit-key-with-at-least-thirty-two-bytes-0001';
  const newSecret = 'new-support-audit-key-with-at-least-thirty-two-bytes-0002';
  const otherSecret = 'unrelated-support-audit-key-at-least-thirty-two-bytes-0003';
  const oldKey = supportAuditKey(oldSecret, '');
  const rotatedKey = supportAuditKey(newSecret, oldSecret);
  const unrelatedKey = supportAuditKey(otherSecret, '');
  const owner = { appId: 'app', source: { id: 'main', connection: 'primary' }, storeId: 'store-1' };

  assert.equal(auditKeyMatches(rotatedKey, oldKey.id), true);
  assert.equal(auditKeyMatches(rotatedKey, rotatedKey.id), true);
  assert.equal(auditKeyMatches(rotatedKey, unrelatedKey.id), false);
  assert.equal(
    auditKeyDiffers(
      { singleton: 1, version: 1, app_id: 'app', source_id: 'main', store_id: 'store-1', key_id: oldKey.id },
      owner,
      rotatedKey,
      1,
    ),
    false,
  );

  const session: SupportSession = {
    id: 'sess-1',
    tenantId: 'tenant-1',
    accountId: 'op-1',
    operatorName: 'Operator',
    dealerRole: 'member',
    parentMembershipId: 'pm-1',
    parentMembershipVersion: '1',
    platformVersion: '1',
    reason: 'Audit rotation test',
    openedAt: '2026-01-01T00:00:00.000Z',
    validUntil: Date.parse('2026-01-01T01:00:00.000Z'),
    nativeSessionId: 'ns-1',
    deployment: 'dep-1',
    policyId: 'pol-1',
    policyVersion: '1',
    openReceiptId: 'rec-1',
  };
  const openEntry: SupportEntry = {
    kind: 'open',
    at: '2026-01-01T00:00:00.000Z',
    requestId: 'req-0',
    actorId: 'op-1',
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

  // Opened under old key, verified and appended under rotated key.
  const openedOld = planSupportOpen(oldKey, owner, session, openEntry);
  assert.equal(verifySupportSession(rotatedKey, owner, openedOld.session, [openedOld.entry]), true);
  assert.equal(verifySupportSession(unrelatedKey, owner, openedOld.session, [openedOld.entry]), false);

  const exitEntry: SupportEntry = {
    ...openEntry,
    kind: 'exit',
    at: '2026-01-01T00:05:00.000Z',
    requestId: 'req-1',
    detailJson: JSON.stringify({ endReason: 'exit' }),
  };
  const appended = planSupportAppend(rotatedKey, owner, openedOld.session, [openedOld.entry], exitEntry);
  const closedSession = {
    ...openedOld.session,
    endedAt: appended.end!.endedAt,
    endReason: appended.end!.endReason,
    headSeq: appended.headSeq,
    headMac: appended.headMac,
  };
  assert.equal(verifySupportSession(rotatedKey, owner, closedSession, [openedOld.entry, appended.entry]), true);
  assert.equal(verifySupportSession(oldKey, owner, closedSession, [openedOld.entry, appended.entry]), true);

  // New session opened under rotatedKey uses primary key (oldKey alone cannot verify it).
  const openedNew = planSupportOpen(rotatedKey, owner, { ...session, id: 'sess-2' }, openEntry);
  assert.equal(verifySupportSession(rotatedKey, owner, openedNew.session, [openedNew.entry]), true);
  assert.equal(verifySupportSession(oldKey, owner, openedNew.session, [openedNew.entry]), false);
});

test('Wave 1.4: tenant read-audit CSV/NDJSON export escapes spreadsheet formulas and supports /api/reads/export', async () => {
  const csv = formatReadAuditCsv([
    {
      id: 12,
      at: '2026-01-01T12:00:00.000Z',
      actor: 'acct-1',
      person: '=CMD|calc',
      roles: ['admin'],
      resource: 'record',
      route: 'api',
      kind: 'opened',
      record: '+1234',
    },
  ]);
  assert.match(csv, /'=CMD\|calc/);
  assert.match(csv, /'\+1234/);
  const ndjson = formatReadAuditNdjson([
    { id: 12, at: '2026-01-01T12:00:00.000Z', actor: 'acct-1', resource: 'record', route: 'api', kind: 'listed', count: 3 },
  ]);
  assert.equal(JSON.parse(ndjson.trim()).count, 3);

  const route = tenantReadsRoute({
    editors: ['admin'],
    resources: ['item'],
    read: async () => [
      { id: 2, at: '2026-01-01T12:00:00.000Z', app: 'demo', tenant: 't1', actor: 'acct-1', resource: 'item', route: 'page', record: '42' },
    ],
    people: async () => new Map([['acct-1', { name: '@Formula', email: 'a@example.test' }]]),
  });
  assert.equal(route.serves('/api/reads/export'), true);
  const res = await route.answer(
    { format: 'csv' },
    { roles: ['admin'], tenantId: 't1' } as never,
    { platform: false, onSupport: false },
    undefined,
    {
      export: true,
    },
  );
  assert.equal(res.status, 200);
  assert.equal(res.contentType, 'text/csv; charset=utf-8');
  assert.match(res.raw!, /'@Formula/);
});

test('Wave 1.5: PoolBusy on tenantReadRefusal emits 503 server_busy with Retry-After', () => {
  const refusal = tenantReadRefusal(new PoolBusy('read', 'connection_limit'));
  assert.equal(refusal.status, 503);
  assert.equal(refusal.code, 'server_busy');
  assert.equal(refusal.retryAfter, 30);
});

test('Wave 1.6 & 1.7: per-role api.resources column projection and elevate.bypassScope guardrails', () => {
  const col = (name: string, primaryKey = false): ColumnMeta => ({
    name,
    type: name === 'id' || name === 'revision' ? 'INTEGER' : 'TEXT',
    primaryKey,
    nullable: false,
  });
  const schema: DatabaseSchema = {
    label: 'Logical',
    dialect: 'sqlite',
    readAt: '2026-01-01',
    tables: [
      { id: 'record', name: 'record', schema: '', isView: false, columns: [col('id', true), col('revision'), col('name'), col('notes')] },
      { id: 'slot', name: 'slot', schema: '', isView: false, columns: [col('id', true), col('revision'), col('starts_at')] },
    ],
    foreignKeys: [],
  };
  const bookRef = { id: 'book', version: 1, target: 'record', targets: 'one' as const, input: {} };
  const app = parseTestApp(
    {
      id: 'app',
      name: 'ProjectionApp',
      sources: { main: { connection: 'primary', default: true } },
      resources: {
        record: { access: 'write', actions: { book: { label: 'Book', command: bookRef } } },
        slot: {},
      },
      auth: {
        roles: {
          full: { read: true, commands: ['book'] },
          partial: { read: ['record'], fields: { record: { read: ['id', 'name'] } }, commands: ['book'] },
        },
      },
      views: { records: { kind: 'list', from: 'record' } },
      home: 'records',
    },
    'fixture',
  );
  const book = defineCommand({
    source: 'main',
    target: 'record',
    read: ['slot'],
    elevate: { read: ['slot'], bypassScope: true },
    output: shape({ ok: bool() }),
    handle: async () => ({ ok: true }),
  });
  const readApi = parseTestApi(
    {
      version: 1,
      roles: ['full', 'partial'],
      integers: 'decimal-string',
      requestsPerMinute: 600,
      resources: { record: { fields: ['id', 'name', 'notes'], filters: ['name', 'notes'], sorts: ['id', 'notes'] } },
    },
    ['full', 'partial'],
    'fixture',
  )!;
  const cmdApi = parseTestApi(
    {
      version: 1,
      roles: ['full', 'partial'],
      integers: 'decimal-string',
      requestsPerMinute: 600,
      resources: { record: { fields: ['id', 'name', 'notes'], filters: ['name', 'notes'], sorts: ['id', 'notes'] } },
      commands: [bookRef],
    },
    ['full', 'partial'],
    'fixture',
  )!;

  const catalog = checkApiReadCatalog(readApi, app, schema);
  const listOp = catalog.operations.find((op) => op.id === 'list:record')!;
  assert.deepEqual(listOp.eligibleRoles, ['full', 'partial']);
  assert.deepEqual(listOp.roleFields, { partial: ['id', 'name'] });

  const narrowed = narrowReadCatalogForRoles(catalog, ['partial']);
  const narrowedList = narrowed.operations.find((op) => op.id === 'list:record')!;
  assert.deepEqual(narrowedList.fields, ['id', 'name']);
  assert.deepEqual(narrowedList.filters, ['name']);
  assert.deepEqual(narrowedList.sorts, ['id']);

  const fullCatalog = narrowReadCatalogForRoles(catalog, ['full']);
  assert.deepEqual(fullCatalog.operations.find((op) => op.id === 'list:record')!.fields, ['id', 'name', 'notes']);

  // elevate.bypassScope rejects written tables (strictly read-only guardrail).
  assert.throws(
    () =>
      defineCommand({
        source: 'main',
        target: 'record',
        read: ['slot'],
        write: ['slot'],
        elevate: { read: ['slot'], bypassScope: true },
        handle: async () => ({}),
      }),
    /strictly read-only/,
  );

  // Valid read-only elevate.bypassScope is accepted, exposed to API roles, and surfaced in check --design.
  const registry = defineCommands({ book });
  const cmdCatalog = checkApiCommandCatalog(cmdApi, app, schema, registry, {
    connectionFor: () => 'primary',
    writableConnection: () => true,
    transactionalConnection: () => true,
  });
  assert.deepEqual(cmdCatalog.operations[0]!.eligibleRoles, ['full', 'partial']);
  const designLines = commandElevations(app, registry, schema);
  assert.match(designLines[0]!, /bypasses token row scope/);
});
