/**
 * Wave 3 (v1.10.0) — Self-serve tenant security & audit log viewer HTTP API
 * (`/api/tenant/audit-log` and `/api/tenant/audit-log/export`):
 *
 * - 401 anonymous, 403 non-admin, 403 cross-tenant `x-mistri-tenant` mismatch, 405 on POST
 * - Strict tenant isolation across in-memory, custom callback, read-audit, support-audit, and SQLite sources
 * - Filtering by actor, resource, kind, since, until, bounded limit, and cursor/before pagination
 * - Export formats: RFC 4180 CSV, NDJSON, and native OOXML `.xlsx` verified via `readXlsxEntries`, plus 400 on invalid format
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { auditLog } from '../packages/mistri/src/shared/appViews.js';
import { describe, test, type TestContext } from 'node:test';
import { readXlsxEntries, XLSX_MIME } from '../packages/engine/src/server/http/xlsxExport.js';
import { READ_AUDIT_TABLES, type StoredReadAudit } from '../packages/mistri/src/adapters/readAudit/readAudit.js';
import {
  createDefaultTenantAuditLogSource,
  createTenantAuthAuditLogHandler,
  TENANT_AUDIT_LOG_EXPORT_PATH,
  TENANT_AUDIT_LOG_PATH,
  type TenantAuditLogCaller,
  type TenantAuditLogEntry,
  type TenantAuditLogHandlerOptions,
} from '../packages/mistri/src/server/tenant/tenantAuthHttpAuditLog.js';
import { SUPPORT_AUDIT_TABLES, type SupportEntryRow } from '../packages/mistri/src/server/tenant/tenantSupportAuditContract.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';

interface TestServer {
  readonly origin: string;
  readonly close: () => Promise<void>;
}

async function startHandlerServer(options: TenantAuditLogHandlerOptions): Promise<TestServer> {
  const handler = createTenantAuthAuditLogHandler(options);
  const server: Server = createServer(async (req, res) => {
    try {
      const handled = await handler(req, res);
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Not found', code: 'not_found' }));
      }
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Internal error' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function tokenAuthenticator(tokens: Record<string, TenantAuditLogCaller>) {
  return (req: IncomingMessage): TenantAuditLogCaller | null => {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
    const token = auth.slice('Bearer '.length).trim();
    return tokens[token] ?? null;
  };
}

const SAMPLE_ENTRIES: readonly TenantAuditLogEntry[] = [
  {
    id: 'evt-01',
    tenantId: 'north',
    at: '2026-12-11T09:00:00.000Z',
    kind: 'read',
    actor: 'alice@north.example',
    roles: ['admin'],
    resource: 'orders',
    action: 'opened',
    record: 'ord-101',
    summary: 'Opened orders record ord-101',
  },
  {
    id: 'evt-02',
    tenantId: 'north',
    at: '2026-12-11T10:00:00.000Z',
    kind: 'command',
    actor: 'bob@north.example',
    roles: ['operator'],
    resource: 'orders',
    action: 'approve_order',
    record: 'ord-101',
    summary: 'Approved order ord-101',
  },
  {
    id: 'evt-03',
    tenantId: 'north',
    at: '2026-12-11T11:00:00.000Z',
    kind: 'support',
    actor: 'support:ops-7',
    resource: 'invoices',
    action: 'read:list',
    summary: 'Support session inspected invoices',
    count: 14,
  },
  {
    id: 'evt-04',
    tenantId: 'north',
    at: '2026-12-11T12:00:00.000Z',
    kind: 'account',
    actor: 'alice@north.example',
    roles: ['admin'],
    action: 'mfa_enabled',
    summary: 'Enabled TOTP MFA for alice@north.example',
  },
  {
    id: 'evt-05',
    tenantId: 'north',
    at: '2026-12-11T13:00:00.000Z',
    kind: 'admin',
    actor: 'alice@north.example',
    roles: ['owner', 'admin'],
    resource: 'webhooks',
    action: 'rotate_secret',
    record: 'wh-9',
    summary: '=HYPERLINK("https://evil.example","Rotated secret")',
  },
  {
    id: 'evt-06',
    tenantId: 'south',
    at: '2026-12-11T14:00:00.000Z',
    kind: 'admin',
    actor: 'carol@south.example',
    roles: ['admin'],
    resource: 'orders',
    action: 'delete_secret',
    record: 'south-secret-999',
    summary: 'South tenant confidential action',
  },
];

const TOKENS: Record<string, TenantAuditLogCaller> = {
  'north-admin': { tenantId: 'north', actorId: 'acct-north-admin', roles: ['admin'] },
  'north-member': { tenantId: 'north', actorId: 'acct-north-member', roles: ['member'] },
  'south-admin': { tenantId: 'south', actorId: 'acct-south-admin', roles: ['owner'] },
};

describe('Wave 3 (v1.10.0) — Tenant Security & Audit Log HTTP API', () => {
  test('enforces 401 anonymous, 403 non-admin, 403 cross-tenant header/query mismatch, 405 on POST, and security headers', async (t: TestContext) => {
    const server = await startHandlerServer({
      authenticate: tokenAuthenticator(TOKENS),
      entries: SAMPLE_ENTRIES,
    });
    t.after(() => server.close());

    // 401 anonymous on JSON and export routes
    for (const path of [TENANT_AUDIT_LOG_PATH, TENANT_AUDIT_LOG_EXPORT_PATH]) {
      const anon = await fetch(`${server.origin}${path}`);
      assert.equal(anon.status, 401);
      assert.equal(anon.headers.get('cache-control'), 'no-store');
      assert.equal(anon.headers.get('x-content-type-options'), 'nosniff');
      const body = (await anon.json()) as { code: string };
      assert.equal(body.code, 'unauthorized');
    }

    // 403 non-admin
    const memberRes = await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}`, {
      headers: { authorization: 'Bearer north-member', [TENANT_HTTP_HEADERS.tenant]: 'north' },
    });
    assert.equal(memberRes.status, 403);
    assert.equal(memberRes.headers.get('cache-control'), 'no-store');
    assert.equal(memberRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(((await memberRes.json()) as { code: string }).code, 'forbidden');

    // 403 cross-tenant x-mistri-tenant header mismatch
    const crossHeader = await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}`, {
      headers: { authorization: 'Bearer north-admin', [TENANT_HTTP_HEADERS.tenant]: 'south' },
    });
    assert.equal(crossHeader.status, 403);
    assert.equal(((await crossHeader.json()) as { code: string }).code, 'forbidden');

    // 403 cross-tenant query param mismatch
    const crossQuery = await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?tenantId=south`, {
      headers: { authorization: 'Bearer north-admin' },
    });
    assert.equal(crossQuery.status, 403);
    assert.equal(((await crossQuery.json()) as { code: string }).code, 'forbidden');

    // 405 on POST (with admin auth)
    const postRes = await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer north-admin',
        [TENANT_HTTP_HEADERS.tenant]: 'north',
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET');
    assert.equal(postRes.headers.get('cache-control'), 'no-store');
    assert.equal(postRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(((await postRes.json()) as { code: string }).code, 'method_not_allowed');

    // Unrelated route falls through (returns 404 from test server wrapper)
    const unrelated = await fetch(`${server.origin}/api/tenant/other`);
    assert.equal(unrelated.status, 404);
  });

  test('enforces strict tenant isolation even if a shared source returns cross-tenant rows', async (t: TestContext) => {
    const server = await startHandlerServer({
      authenticate: tokenAuthenticator(TOKENS),
      source: {
        // Deliberately returns both north and south entries to verify handler defense-in-depth
        listEntries: () => SAMPLE_ENTRIES,
      },
    });
    t.after(() => server.close());

    const northRes = await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}`, {
      headers: { authorization: 'Bearer north-admin', [TENANT_HTTP_HEADERS.tenant]: 'north' },
    });
    assert.equal(northRes.status, 200);
    const northBody = (await northRes.json()) as { tenantId: string; entries: TenantAuditLogEntry[] };
    assert.equal(northBody.tenantId, 'north');
    assert.equal(northBody.entries.length, 5);
    assert.ok(northBody.entries.every((e) => e.tenantId === 'north'));
    assert.ok(!northBody.entries.some((e) => e.id === 'evt-06' || e.record === 'south-secret-999'));

    const southRes = await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}`, {
      headers: { authorization: 'Bearer south-admin', [TENANT_HTTP_HEADERS.tenant]: 'south' },
    });
    assert.equal(southRes.status, 200);
    const southBody = (await southRes.json()) as { tenantId: string; entries: TenantAuditLogEntry[] };
    assert.equal(southBody.tenantId, 'south');
    assert.deepEqual(
      southBody.entries.map((e) => e.id),
      ['evt-06'],
    );
  });

  test('filters by actor, resource, kind, since, until, and paginates deterministically with nextCursor & before', async (t: TestContext) => {
    const server = await startHandlerServer({
      authenticate: tokenAuthenticator(TOKENS),
      entries: SAMPLE_ENTRIES,
    });
    t.after(() => server.close());
    const authHeaders = { authorization: 'Bearer north-admin', [TENANT_HTTP_HEADERS.tenant]: 'north' };

    // Filter by actor substring (case-insensitive)
    const byActor = (await (await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?actor=ALICE`, { headers: authHeaders })).json()) as {
      entries: TenantAuditLogEntry[];
    };
    assert.deepEqual(
      byActor.entries.map((e) => e.id),
      ['evt-05', 'evt-04', 'evt-01'],
    );

    // Filter by resource
    const byResource = (await (
      await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?resource=orders`, { headers: authHeaders })
    ).json()) as { entries: TenantAuditLogEntry[] };
    assert.deepEqual(
      byResource.entries.map((e) => e.id),
      ['evt-02', 'evt-01'],
    );

    // Filter by kind
    const byKind = (await (await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?kind=support`, { headers: authHeaders })).json()) as {
      entries: TenantAuditLogEntry[];
    };
    assert.deepEqual(
      byKind.entries.map((e) => e.id),
      ['evt-03'],
    );

    // Filter by since + until window
    const byWindow = (await (
      await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?since=2026-12-11T10:00:00.000Z&until=2026-12-11T12:00:00.000Z`, {
        headers: authHeaders,
      })
    ).json()) as { entries: TenantAuditLogEntry[] };
    assert.deepEqual(
      byWindow.entries.map((e) => e.id),
      ['evt-04', 'evt-03', 'evt-02'],
    );

    // Cursor pagination walking page-by-page (limit=2)
    const page1 = (await (await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?limit=2`, { headers: authHeaders })).json()) as {
      entries: TenantAuditLogEntry[];
      nextCursor?: string;
    };
    assert.deepEqual(
      page1.entries.map((e) => e.id),
      ['evt-05', 'evt-04'],
    );
    assert.ok(page1.nextCursor);

    const page2 = (await (
      await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`, {
        headers: authHeaders,
      })
    ).json()) as { entries: TenantAuditLogEntry[]; nextCursor?: string };
    assert.deepEqual(
      page2.entries.map((e) => e.id),
      ['evt-03', 'evt-02'],
    );
    assert.ok(page2.nextCursor);

    const page3 = (await (
      await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?limit=2&cursor=${encodeURIComponent(page2.nextCursor!)}`, {
        headers: authHeaders,
      })
    ).json()) as { entries: TenantAuditLogEntry[]; nextCursor?: string };
    assert.deepEqual(
      page3.entries.map((e) => e.id),
      ['evt-01'],
    );
    assert.equal(page3.nextCursor, undefined);

    // Direct `before=<entryId>` pagination
    const beforeRes = (await (
      await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?before=evt-03&limit=10`, { headers: authHeaders })
    ).json()) as { entries: TenantAuditLogEntry[] };
    assert.deepEqual(
      beforeRes.entries.map((e) => e.id),
      ['evt-02', 'evt-01'],
    );

    // Validation errors return 400 invalid_request
    for (const badQs of ['kind=bogus', 'since=not-a-date', 'until=nope', 'limit=0', 'limit=abc']) {
      const bad = await fetch(`${server.origin}${TENANT_AUDIT_LOG_PATH}?${badQs}`, { headers: authHeaders });
      assert.equal(bad.status, 400, `expected 400 for ?${badQs}`);
      assert.equal(((await bad.json()) as { code: string }).code, 'invalid_request');
    }
  });

  test('exports CSV (RFC 4180 + formula-safe), NDJSON, and native XLSX verified with readXlsxEntries, rejecting unknown formats with 400', async (t: TestContext) => {
    const server = await startHandlerServer({
      authenticate: tokenAuthenticator(TOKENS),
      entries: SAMPLE_ENTRIES,
    });
    t.after(() => server.close());
    const authHeaders = { authorization: 'Bearer north-admin', [TENANT_HTTP_HEADERS.tenant]: 'north' };

    // CSV (default format when omitted)
    const csvRes = await fetch(`${server.origin}${TENANT_AUDIT_LOG_EXPORT_PATH}?actor=alice`, { headers: authHeaders });
    assert.equal(csvRes.status, 200);
    assert.equal(csvRes.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(csvRes.headers.get('content-disposition'), 'attachment; filename="audit-log-north.csv"');
    assert.equal(csvRes.headers.get('cache-control'), 'no-store');
    assert.equal(csvRes.headers.get('x-content-type-options'), 'nosniff');
    const csvText = await csvRes.text();
    assert.ok(csvText.endsWith('\r\n'));
    const csvLines = csvText.trim().split('\r\n');
    assert.equal(csvLines[0], 'id,at,kind,actor,roles,resource,action,record,summary,count');
    assert.equal(csvLines.length, 4); // header + 3 alice entries (evt-05, evt-04, evt-01)
    assert.ok(csvLines[1]!.includes("'=HYPERLINK("), 'formula-leading CSV values must be neutralized');
    assert.ok(!csvText.includes('south-secret-999'));

    // NDJSON
    const ndjsonRes = await fetch(`${server.origin}${TENANT_AUDIT_LOG_EXPORT_PATH}?format=ndjson&resource=orders`, {
      headers: authHeaders,
    });
    assert.equal(ndjsonRes.status, 200);
    assert.equal(ndjsonRes.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    assert.equal(ndjsonRes.headers.get('content-disposition'), 'attachment; filename="audit-log-north.ndjson"');
    const ndjsonLines = (await ndjsonRes.text()).trim().split('\n');
    assert.equal(ndjsonLines.length, 2);
    const parsedNdjson = ndjsonLines.map((line) => JSON.parse(line) as TenantAuditLogEntry);
    assert.deepEqual(
      parsedNdjson.map((e) => e.id),
      ['evt-02', 'evt-01'],
    );

    // Native Excel (.xlsx) verified via readXlsxEntries
    const xlsxRes = await fetch(`${server.origin}${TENANT_AUDIT_LOG_EXPORT_PATH}?format=xlsx&kind=admin`, {
      headers: authHeaders,
    });
    assert.equal(xlsxRes.status, 200);
    assert.equal(xlsxRes.headers.get('content-type'), XLSX_MIME);
    assert.equal(xlsxRes.headers.get('content-disposition'), 'attachment; filename="audit-log-north.xlsx"');
    assert.equal(xlsxRes.headers.get('cache-control'), 'no-store');
    assert.equal(xlsxRes.headers.get('x-content-type-options'), 'nosniff');
    const xlsxBuffer = Buffer.from(await xlsxRes.arrayBuffer());
    const archive = readXlsxEntries(xlsxBuffer);
    assert.ok(archive['[Content_Types].xml']);
    assert.ok(archive['xl/workbook.xml']);
    assert.ok(archive['xl/worksheets/sheet1.xml']);
    const sheetXml = archive['xl/worksheets/sheet1.xml']!.toString('utf8');
    assert.ok(sheetXml.includes('evt-05'));
    assert.ok(sheetXml.includes('rotate_secret'));
    assert.ok(sheetXml.includes('alice@north.example'));
    assert.ok(!sheetXml.includes('south-secret-999'));
    assert.ok(!sheetXml.includes('evt-01'));

    // Unknown format rejected with 400 invalid_request
    const invalidFormat = await fetch(`${server.origin}${TENANT_AUDIT_LOG_EXPORT_PATH}?format=xml`, {
      headers: authHeaders,
    });
    assert.equal(invalidFormat.status, 400);
    assert.equal(((await invalidFormat.json()) as { code: string }).code, 'invalid_request');
  });

  test('default aggregator unifies readAudit, supportAudit, custom listEntries, and SQLite tables with strict tenant isolation', async (t: TestContext) => {
    // 1. Callback-based readAudit + supportAudit + listEntries aggregation
    const readRow: StoredReadAudit = {
      id: 42,
      at: '2026-12-11T15:00:00.000Z',
      app: 'demo',
      tenant: 'north',
      actor: 'dana@north.example',
      roles: ['auditor'],
      resource: 'patients',
      route: 'page',
      record: 'pat-7',
    };
    const otherTenantReadRow: StoredReadAudit = {
      ...readRow,
      id: 43,
      tenant: 'south',
      record: 'pat-south-only',
    };
    const supportRow: SupportEntryRow = {
      sessionId: 'sup-1',
      seq: 1,
      tenantId: 'north',
      realm: 'tenant',
      kind: 'write',
      at: '2026-12-11T16:00:00.000Z',
      requestId: 'req-1',
      actorId: 'support:op-1',
      tenantVersion: 'v1',
      supportMembershipVersion: 'v1',
      parentMembershipVersion: 'v1',
      platformVersion: 'v1',
      resource: 'orders',
      operation: 'update',
      keyJson: '"ord-55"',
      detailJson: '{}',
      commandReceiptId: null,
      prevMac: '0',
      mac: '1',
    };
    const callbackSource = createDefaultTenantAuditLogSource({
      readAudit: () => [readRow, otherTenantReadRow],
      supportAudit: () => [supportRow],
      listEntries: () => [
        {
          id: 'cmd-1',
          tenantId: 'north',
          at: '2026-12-11T15:30:00.000Z',
          kind: 'command',
          actor: 'dana@north.example',
          resource: 'orders',
          action: 'cancel_order',
          record: 'ord-55',
          summary: 'Canceled order ord-55',
        },
      ],
    });
    const combined = await callbackSource.listEntries('north', { limit: 10 });
    const entries = Array.isArray(combined) ? combined : (combined as { entries: readonly TenantAuditLogEntry[] }).entries;
    assert.deepEqual(
      entries.map((e) => e.id),
      ['support:sup-1:1', 'cmd-1', 'read:42'],
    );
    assert.ok(!entries.some((e) => e.record === 'pat-south-only'));

    // 2. Real SQLite database file read lazily by default aggregator
    const dir = mkdtempSync(join(tmpdir(), 'mistri-audit-log-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'app.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE "${READ_AUDIT_TABLES.row}" (
          id INTEGER PRIMARY KEY,
          at TEXT NOT NULL,
          app TEXT NOT NULL,
          tenant TEXT NOT NULL,
          actor TEXT NOT NULL,
          visit TEXT,
          resource TEXT NOT NULL,
          route TEXT NOT NULL,
          record_key TEXT,
          query_json TEXT,
          row_count INTEGER,
          ids_json TEXT,
          command TEXT,
          roles_json TEXT,
          membership TEXT,
          scope TEXT
        );
        CREATE TABLE "${SUPPORT_AUDIT_TABLES.entry}" (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          tenant_id TEXT NOT NULL,
          realm TEXT NOT NULL,
          kind TEXT NOT NULL,
          at TEXT NOT NULL,
          request_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          tenant_version TEXT NOT NULL,
          support_membership_version TEXT NOT NULL,
          parent_membership_version TEXT NOT NULL,
          platform_version TEXT NOT NULL,
          resource TEXT,
          operation TEXT,
          key_json TEXT,
          detail_json TEXT NOT NULL,
          command_receipt_id TEXT,
          prev_mac TEXT NOT NULL,
          mac TEXT NOT NULL
        );
      `);
      db.prepare(
        `INSERT INTO "${READ_AUDIT_TABLES.row}" (id, at, app, tenant, actor, resource, route, record_key, roles_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(1, '2026-12-11T17:00:00.000Z', 'demo', 'north', 'eve@north.example', 'invoices', 'api', 'inv-1', '["admin"]');
      db.prepare(
        `INSERT INTO "${READ_AUDIT_TABLES.row}" (id, at, app, tenant, actor, resource, route, record_key, roles_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(2, '2026-12-11T17:05:00.000Z', 'demo', 'south', 'mallory@south.example', 'invoices', 'api', 'inv-south', '["admin"]');
    } finally {
      db.close();
    }

    const sqliteServer = await startHandlerServer({
      authenticate: tokenAuthenticator(TOKENS),
      sqlitePath: dbPath,
    });
    t.after(() => sqliteServer.close());

    const sqliteRes = await fetch(`${sqliteServer.origin}${TENANT_AUDIT_LOG_PATH}`, {
      headers: { authorization: 'Bearer north-admin', [TENANT_HTTP_HEADERS.tenant]: 'north' },
    });
    assert.equal(sqliteRes.status, 200);
    const sqliteBody = (await sqliteRes.json()) as { entries: TenantAuditLogEntry[] };
    assert.deepEqual(
      sqliteBody.entries.map((e) => ({ id: e.id, record: e.record, actor: e.actor })),
      [{ id: 'read:1', record: 'inv-1', actor: 'eve@north.example' }],
    );
  });

  test('auditLog() parses cleanly as a table-less dashboard Settings section', () => {
    const app = parseAppConfig(
      {
        name: 'Audit App',
        resources: { item: {} },
        views: {
          items: { kind: 'list', from: 'item' },
          security: { kind: 'dashboard', label: 'Security', sections: [auditLog('Security audit log', { width: 'full' })] },
        },
        home: 'items',
        nav: ['items', 'security'],
      },
      'audit.ts',
    );
    const security = app.views.security;
    assert.ok(security && 'sections' in security);
    assert.deepEqual(security.sections[0], { kind: 'auditLog', title: 'Security audit log', width: 'full' });
  });
});
