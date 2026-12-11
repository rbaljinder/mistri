/**
 * Wave 5 — Multi-Format Data Exports (CSV, JSON, NDJSON, Native XLSX) & Scheduled Reports:
 * - Zero-dependency OOXML XLSX builder & ZIP entry reader (`xlsxExport.ts`)
 * - `/api/export` serving CSV, JSON, NDJSON, and XLSX with role grants, hidden columns, and row-policy isolation
 * - App API `?format=csv|json|ndjson|xlsx` on SQLite and Tenant list/view endpoints (plus 400 on invalid format)
 * - `@mistriwork/mistri/jobs` scheduled report helpers (`formatReport`, `exportReport`, `defineScheduledReport`)
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { EXPORT_XLSX_MAX_ROWS } from '../packages/engine/src/server/http/exportRoute.js';
import { buildXlsx, readXlsxEntries, XLSX_MIME, type XlsxBuildOptions } from '../packages/engine/src/server/http/xlsxExport.js';
import { parsePagesConfig } from '../packages/engine/src/shared/page.js';
import { createApp } from './support/createApp.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { loadAppRuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { createAppAuth, type Identity } from '../packages/mistri/src/server/auth/auth.js';
import { captureAuthStoreExclusion } from '../packages/mistri/src/server/auth/authStoreSeparation.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import { issueSqliteApiTenantToken, issueSqliteApiToken } from '../packages/mistri/src/server/auth/sqliteApiTokenMaintenance.js';
import { createSqliteApiReadHttp } from '../packages/mistri/src/server/api/sqliteApiReadHttp.js';
import { createApiReadHandoffHttp } from '../packages/mistri/src/server/api/postgresApiReadHttp.js';
import { createTenantApiOwner } from '../packages/mistri/src/server/api/tenantApiReadOwner.js';
import { parseApiListParams } from '../packages/mistri/src/server/api/apiListParams.js';
import type { ApiReadExportFormat } from '../packages/mistri/src/server/api/apiReadExportFormat.js';
import { checkApiTenantReadCatalog } from '../packages/mistri/src/server/api/apiTenantReadCatalog.js';
import { readApiApp } from '../packages/mistri/src/server/api/appApiValidation.js';
import { loadHttpAppPolicy } from '../packages/mistri/src/server/policy/appPolicyHttp.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { captureTenantEnrollment, createTenantEnrollment } from '../packages/mistri/src/server/tenant/tenantEnrollment.js';
import { withTenantApiRequests } from '../packages/mistri/src/server/tenant/tenantApiRequest.js';
import { createSqliteTenantAdministration, provisionSqliteTenantStore } from '../packages/mistri/src/server/tenant/tenantStore.js';
import {
  defineJobs,
  defineScheduledReport,
  exportReport,
  formatReport,
  type ExportReportOptions,
  type ExportReportResult,
  type FormatReportOptions,
  type FormattedReport,
  type ReportEmailDelivery,
  type ReportFormat,
  type ReportStorageDelivery,
  type ScheduledReportDeclaration,
} from '../packages/mistri/src/server/jobs.js';
import { DEPOT_ROWS, DEPOT_STORE, DEPOT_TABLE, SESSION_SECRET, writeDepotApp } from './appApiCli.js';

const LOOPBACK = Object.freeze({ host: '127.0.0.1', port: 0, trustProxy: [] as const });

async function withSecret<T>(work: () => Promise<T>): Promise<T> {
  const names = ['BETTER_AUTH_SECRET', 'MISTRI_AUTH_ADMIN_EMAIL', 'MISTRI_AUTH_ADMIN_PASSWORD'] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  process.env.BETTER_AUTH_SECRET = SESSION_SECRET;
  delete process.env.MISTRI_AUTH_ADMIN_EMAIL;
  delete process.env.MISTRI_AUTH_ADMIN_PASSWORD;
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function insertAuthUsers(authPath: string, users: ReadonlyArray<{ id: string; role: string }>) {
  const db = new DatabaseSync(authPath);
  try {
    for (const user of users) {
      db.prepare('INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES (?,?,?,1,?,?,?,0)').run(
        user.id,
        user.id,
        `${user.id}@example.test`,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        user.role,
      );
    }
  } finally {
    db.close();
  }
}

async function serveHandlers(
  t: TestContext,
  handlers: ReadonlyArray<(req: IncomingMessage, res: ServerResponse) => Promise<boolean>>,
): Promise<string> {
  const server = createServer((req, res) => {
    void (async () => {
      for (const handle of handlers) {
        if (await handle(req, res)) return;
      }
      if (!res.writableEnded) {
        res.writeHead(404);
        res.end();
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/* =========================================================================
   1. Zero-dependency Native OOXML XLSX Builder
   ========================================================================= */

test('buildXlsx produces valid OOXML ZIP package with typed cells, XML escaping, Unicode, styles, and frozen header', () => {
  const columns = ['id', 'label', 'amount', 'active', 'notes', 'created_at', 'meta'] as const;
  const created = new Date('2026-06-15T12:00:00.000Z');
  const rows = [
    {
      id: 1,
      label: `Alpha <&> "quoted" 'single'`,
      amount: 1234.56,
      active: true,
      notes: null,
      created_at: created,
      meta: { tag: 'vip' },
    },
    {
      id: 2,
      label: '日本語 & Café 🚀 =SUM(A1:A2)',
      amount: -42,
      active: false,
      notes: '',
      created_at: undefined,
      meta: '  padded  ',
    },
  ];

  const xlsxOpts: XlsxBuildOptions = {
    sheetName: 'Orders:2026/Q4?[VeryLongSheetNameOver31Chars]',
    columns,
    rows,
  };
  const buffer = buildXlsx(xlsxOpts);

  // Deterministic output
  const second = buildXlsx(xlsxOpts);
  assert.equal(Buffer.compare(buffer, second), 0, 'buildXlsx output must be deterministic');
  assert.equal(buffer.readUInt32LE(0), 0x04034b50, 'starts with ZIP local file header signature');

  // Parse ZIP local headers + central directory + EOCD + CRC32 + inflate
  const entries = readXlsxEntries(buffer);
  const expectedParts = [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/worksheets/sheet1.xml',
  ];
  assert.deepEqual(Object.keys(entries).sort(), [...expectedParts].sort());

  const contentTypes = entries['[Content_Types].xml']!.toString('utf8');
  assert.match(contentTypes, /spreadsheetml\.sheet\.main\+xml/);
  assert.match(contentTypes, /spreadsheetml\.worksheet\+xml/);
  assert.match(contentTypes, /spreadsheetml\.styles\+xml/);

  const rootRels = entries['_rels/.rels']!.toString('utf8');
  assert.match(rootRels, /Target="xl\/workbook\.xml"/);

  const wbRels = entries['xl/_rels/workbook.xml.rels']!.toString('utf8');
  assert.match(wbRels, /Target="worksheets\/sheet1\.xml"/);
  assert.match(wbRels, /Target="styles\.xml"/);

  const workbook = entries['xl/workbook.xml']!.toString('utf8');
  const nameMatch = /<sheet name="([^"]+)"/.exec(workbook);
  assert.ok(nameMatch, 'workbook declares sheet name');
  assert.ok(nameMatch[1]!.length <= 31, `sheet name must be <= 31 chars, got ${nameMatch[1]!.length}`);
  assert.doesNotMatch(nameMatch[1]!, /[:\\/?*[\]]/, 'sheet name must strip Excel-forbidden characters');

  const styles = entries['xl/styles.xml']!.toString('utf8');
  assert.match(styles, /<font><b\/>/, 'styles define bold header font');
  assert.match(styles, /yyyy-mm-dd hh:mm:ss/, 'styles define date format');

  const sheet = entries['xl/worksheets/sheet1.xml']!.toString('utf8');
  assert.match(sheet, /<dimension ref="A1:G3"\/>/);
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.match(sheet, /<autoFilter ref="A1:G3"\/>/);

  // Bold header cells
  assert.match(sheet, /<c r="A1" t="inlineStr" s="1"><is><t>id<\/t><\/is><\/c>/);
  assert.match(sheet, /<c r="G1" t="inlineStr" s="1"><is><t>meta<\/t><\/is><\/c>/);

  // Typed row 2 cells
  assert.match(sheet, /<c r="A2" t="n"><v>1<\/v><\/c>/);
  assert.match(sheet, /<c r="B2" t="inlineStr"><is><t>Alpha &lt;&amp;&gt; &quot;quoted&quot; &apos;single&apos;<\/t><\/is><\/c>/);
  assert.match(sheet, /<c r="C2" t="n"><v>1234\.56<\/v><\/c>/);
  assert.match(sheet, /<c r="D2" t="b"><v>1<\/v><\/c>/);
  assert.doesNotMatch(sheet, /r="E2"/, 'null cell is omitted');
  assert.match(sheet, /<c r="F2" t="n" s="2"><v>46188\.5<\/v><\/c>/, 'Date written as Excel serial with date style s=2');
  assert.match(sheet, /<c r="G2" t="inlineStr"><is><t>\{&quot;tag&quot;:&quot;vip&quot;\}<\/t><\/is><\/c>/);

  // Typed row 3 cells: Unicode, negative number, boolean false, empty omitted, formula stored strictly as inlineStr (no <f>)
  assert.match(sheet, /<c r="B3" t="inlineStr"><is><t>日本語 &amp; Café 🚀 =SUM\(A1:A2\)<\/t><\/is><\/c>/);
  assert.doesNotMatch(sheet, /<f>/, 'never emits formula elements for text values');
  assert.match(sheet, /<c r="C3" t="n"><v>-42<\/v><\/c>/);
  assert.match(sheet, /<c r="D3" t="b"><v>0<\/v><\/c>/);
  assert.doesNotMatch(sheet, /r="E3"/, 'empty string cell is omitted');
  assert.doesNotMatch(sheet, /r="F3"/, 'undefined cell is omitted');
  assert.match(sheet, /<c r="G3" t="inlineStr"><is><t xml:space="preserve">  padded  <\/t><\/is><\/c>/);

  // Empty sheet works cleanly without invalid refs
  const emptyEntries = readXlsxEntries(buildXlsx({ columns: [], rows: [] }));
  assert.match(emptyEntries['xl/worksheets/sheet1.xml']!.toString('utf8'), /<sheetData\/>/);
});

/* =========================================================================
   2. /api/export: CSV, JSON, NDJSON, XLSX with grants, hidden cols, row policy
   ========================================================================= */

test('/api/export serves csv, json, ndjson, and xlsx while enforcing role grants and hidden columns', async (t) => {
  assert.equal(EXPORT_XLSX_MAX_ROWS, 100_000);
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'data.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE invoice (id INTEGER PRIMARY KEY, title TEXT NOT NULL, amount INTEGER NOT NULL, secret TEXT NOT NULL);
    INSERT INTO invoice VALUES (1, 'Acme <Inc>', 1999, 'TOP_SECRET_1');
    INSERT INTO invoice VALUES (2, 'Globex', 2500, 'TOP_SECRET_2');
  `);
  db.close();

  const appDef = parseAppConfig(
    {
      id: 'billing',
      name: 'Billing',
      connection: 'data',
      resources: {
        invoice: {
          hidden: ['secret'],
          display: { amount: { format: 'money', minor: true, currency: 'USD' } },
        },
      },
      auth: {
        providers: ['email'],
        defaultRole: 'reader',
        roles: {
          exporter: { read: ['invoice'], export: ['invoice'] },
          reader: { read: ['invoice'], export: false },
        },
      },
      views: { invoices: { kind: 'list', from: 'invoice', label: 'Invoices' } },
      home: 'invoices',
    },
    'wave5 export app',
  );

  const sessions: Record<string, Identity> = {
    exporter: { id: 'u-exp', who: 'exp@example.test', role: 'exporter' },
    reader: { id: 'u-read', who: 'read@example.test', role: 'reader' },
  };
  const registry = new Registry();
  registry.add({ id: 'data', name: 'Data', url: dbPath, source: 'config' });
  const pages = parsePagesConfig({ pages: [] }, 'wave5 export pages');
  const host: AppHost = {
    app: { path: '/operator/app.ts', app: appDef, pages, sources: {} },
    pages: [],
    auth: {
      spec: appDef.auth!,
      store: '/operator/sessions.db',
      handler: async () => {},
      close: async () => {},
      session: async (req: { headers: { cookie?: string } }) => sessions[req.headers.cookie?.replace(/^session=/, '') ?? ''] ?? null,
    },
  };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  bound.port = address.port;
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await registry.closeAll();
  });
  const base = `http://${bound.host}:${bound.port}`;

  const ask = (who: string, body: Record<string, unknown>) =>
    fetch(`${base}/api/export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `session=${who}` },
      body: JSON.stringify(body),
    });

  // Role grant refusal applies to xlsx as well
  const denied = await ask('reader', { q: 'invoice', format: 'xlsx' });
  assert.equal(denied.status, 403);

  // Invalid format rejected with 400
  const badFmt = await ask('exporter', { q: 'invoice', format: 'xml' });
  assert.equal(badFmt.status, 400);

  // CSV: excludes hidden column, formats minor money as 19.99 / 25.00
  const csvRes = await ask('exporter', { q: 'invoice', format: 'csv' });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type') ?? '', /^text\/csv/);
  const csvText = await csvRes.text();
  assert.doesNotMatch(csvText, /TOP_SECRET/);
  assert.match(csvText, /19\.99/);

  // JSON: excludes hidden column
  const jsonRes = await ask('exporter', { q: 'invoice', format: 'json' });
  assert.equal(jsonRes.status, 200);
  const jsonRows = (await jsonRes.json()) as Array<Record<string, unknown>>;
  assert.equal(jsonRows.length, 2);
  assert.equal('secret' in jsonRows[0]!, false);

  // NDJSON: excludes hidden column
  const ndjsonRes = await ask('exporter', { q: 'invoice', format: 'ndjson' });
  assert.equal(ndjsonRes.status, 200);
  assert.match(ndjsonRes.headers.get('content-type') ?? '', /^application\/x-ndjson/);
  const ndLines = (await ndjsonRes.text()).trim().split('\n');
  assert.equal(ndLines.length, 2);
  assert.equal('secret' in JSON.parse(ndLines[0]!), false);

  // XLSX: valid OOXML with XLSX_MIME, Content-Disposition, formatted amounts, no hidden column
  const xlsxRes = await ask('exporter', { q: 'invoice', format: 'xlsx' });
  assert.equal(xlsxRes.status, 200);
  assert.equal(xlsxRes.headers.get('content-type'), XLSX_MIME);
  assert.equal(xlsxRes.headers.get('content-disposition'), 'attachment; filename="invoice.xlsx"');
  const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
  const entries = readXlsxEntries(xlsxBuf);
  const sheetXml = entries['xl/worksheets/sheet1.xml']!.toString('utf8');
  assert.match(sheetXml, /Acme &lt;Inc&gt;/);
  assert.match(sheetXml, /19\.99/);
  assert.doesNotMatch(sheetXml, /TOP_SECRET/, 'hidden column must not appear in XLSX');
  assert.doesNotMatch(sheetXml, />secret</, 'hidden column header must not appear in XLSX');

  // Explicitly asking for hidden column is refused
  const hiddenAsk = await ask('exporter', { q: 'invoice', format: 'xlsx', columns: ['id', 'secret'] });
  assert.notEqual(hiddenAsk.status, 200);
});

test('/api/export enforces row-policy isolation on XLSX exports', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5-policy-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'desk.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE ticket (id INTEGER PRIMARY KEY, desk INTEGER NOT NULL, subject TEXT NOT NULL);
    INSERT INTO ticket VALUES (1, 1, 'Desk 1 Alpha');
    INSERT INTO ticket VALUES (2, 2, 'Desk 2 Confidential');
    INSERT INTO ticket VALUES (3, 1, 'Desk 1 Beta');
  `);
  db.close();

  const policyFile = join(dir, 'policy.mjs');
  writeFileSync(
    policyFile,
    `export default {
      appId: 'helpdesk',
      resolveRows: (principal) => ({ ticket: { groups: [[{ column: 'desk', op: '=', value: principal.id === 'alice' ? 1 : 2 }]] } }),
    };\n`,
  );

  const appDef = parseAppConfig(
    {
      id: 'helpdesk',
      name: 'Helpdesk',
      connection: 'data',
      resources: { ticket: {} },
      auth: {
        providers: ['email'],
        defaultRole: 'agent',
        rows: 'policy',
        roles: { agent: { read: ['ticket'], export: ['ticket'] } },
      },
      views: { tickets: { kind: 'list', from: 'ticket', label: 'Tickets' } },
      home: 'tickets',
    },
    'wave5 policy export app',
  );

  const sessions: Record<string, Identity> = {
    alice: { id: 'alice', who: 'alice@example.test', role: 'agent' },
    bob: { id: 'bob', who: 'bob@example.test', role: 'agent' },
  };
  const sessionOf = async (req: { headers: { cookie?: string } }) => sessions[req.headers.cookie?.replace(/^session=/, '') ?? ''] ?? null;
  const registry = new Registry();
  registry.add({ id: 'data', name: 'Data', url: dbPath, source: 'config' });
  const pages = parsePagesConfig({ pages: [] }, 'wave5 policy pages');
  const host: AppHost = {
    app: { path: '/operator/app.ts', app: appDef, pages, sources: {} },
    pages: [],
    auth: {
      spec: appDef.auth!,
      store: '/operator/sessions.db',
      handler: async () => {},
      close: async () => {},
      session: sessionOf,
    },
  };
  const policy = await loadHttpAppPolicy({ app: appDef, registry, file: policyFile, verifySession: sessionOf });
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages, policy });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  bound.port = address.port;
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await registry.closeAll();
  });
  const base = `http://${bound.host}:${bound.port}`;

  const aliceRes = await fetch(`${base}/api/export`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'session=alice' },
    body: JSON.stringify({ q: 'ticket', format: 'xlsx' }),
  });
  assert.equal(aliceRes.status, 200);
  const aliceSheet = readXlsxEntries(Buffer.from(await aliceRes.arrayBuffer()))['xl/worksheets/sheet1.xml']!.toString('utf8');
  assert.match(aliceSheet, /Desk 1 Alpha/);
  assert.match(aliceSheet, /Desk 1 Beta/);
  assert.doesNotMatch(aliceSheet, /Desk 2 Confidential/, 'row policy must isolate XLSX export rows');
});

/* =========================================================================
   3. App API ?format=csv|json|ndjson|xlsx (SQLite + Tenant Isolation)
   ========================================================================= */

test('App API SQLite list and view endpoints support ?format=csv|json|ndjson|xlsx with auth, field exclusions, and 400 on invalid format', async (t) => {
  // Unit check parseApiListParams format validation
  const exposure = {
    fields: ['id', 'title', 'status'],
    primaryKey: ['id'],
    filters: ['status'],
    sorts: ['id'],
  };
  const parsedFormat: ApiReadExportFormat | undefined = parseApiListParams('format=xlsx', exposure).format;
  assert.equal(parsedFormat, 'xlsx');
  assert.equal(parseApiListParams('', exposure).format, undefined);
  assert.throws(() => parseApiListParams('format=xml', exposure), /format must be/);

  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5-api-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const db = new DatabaseSync(businessPath);
  db.exec(`
    CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, secret TEXT NOT NULL);
    INSERT INTO item VALUES (1, 'Widget <A>', 'open', 'HIDDEN_1');
    INSERT INTO item VALUES (2, 'Gadget B', 'closed', 'HIDDEN_2');
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
    INSERT INTO audit_log VALUES (1, 'internal');
  `);
  db.close();

  const appDir = join(dir, 'app');
  mkdirSync(appDir);
  writeFileSync(
    join(appDir, 'app.json'),
    JSON.stringify({
      id: 'shop',
      name: 'Shop',
      connection: 'data',
      resources: {
        item: { hidden: ['secret'] },
        audit_log: {},
      },
      views: {
        'open-items': { kind: 'list', from: 'item', label: 'Open Items', query: 'status = open' },
        audits: { kind: 'list', from: 'audit_log', label: 'Audits' },
      },
      home: 'open-items',
      auth: {
        store: authPath,
        roles: {
          reader: { read: ['item'] },
          admin: { read: ['item', 'audit_log'] },
        },
      },
      api: {
        version: 1,
        roles: ['reader', 'admin'],
        integers: 'number',
        requestsPerMinute: 600,
        resources: {
          item: { fields: ['id', 'title', 'status'], filters: ['status'], sorts: ['id'] },
          audit_log: { fields: ['id', 'note'] },
        },
        views: ['open-items'],
      },
    }),
  );

  const loaded = await loadApp(appDir);
  const auth = await withSecret(() => createAppAuth(loaded, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] }));
  t.after(() => auth.close());
  insertAuthUsers(authPath, [{ id: 'reader-1', role: 'reader' }]);
  const storeId = randomUUID();
  const exclusions = [captureAuthStoreExclusion(businessPath)];
  provisionSqliteApiTokenStore(authPath, { appId: 'shop', storeId, exclusions });
  const registry = new Registry();
  registry.add({ id: 'data', name: 'data', url: businessPath, source: 'config' });
  t.after(() => registry.closeAll());
  const runtime = await loadAppRuntimeResources(registry, loaded.app, 'data');
  const readerToken = issueSqliteApiToken(
    authPath,
    loaded.app,
    runtime.schema,
    {
      storeId,
      exclusions,
      subjectId: 'reader-1',
      actorId: 'reader-1',
      roles: ['reader'],
      label: 'Reader',
      expiresAt: Date.parse('2035-06-15T12:00:00.000Z'),
    },
    Date.now(),
  );

  const host = { app: loaded, auth } as unknown as AppHost;
  const http = createSqliteApiReadHttp(registry, host, {
    bound: LOOPBACK,
    integers: 'number',
    requestsPerMinute: 600,
  });
  t.after(() => http.retire());
  await http.prepare();
  const base = await serveHandlers(t, [(req, res) => http.handle(req, res)]);
  const headers = { Authorization: `Bearer ${readerToken.token}` };

  // Default omitted format remains backwards-compatible JSON envelope
  const defaultRes = await fetch(`${base}/api/apps/shop/v1/item`, { headers });
  assert.equal(defaultRes.status, 200);
  assert.equal(defaultRes.headers.get('content-disposition'), null);
  const envelope = (await defaultRes.json()) as { items: Array<Record<string, unknown>>; next: unknown };
  assert.equal(envelope.items.length, 2);
  assert.equal('secret' in envelope.items[0]!, false);

  // ?format=csv on list:<resource>
  const csvRes = await fetch(`${base}/api/apps/shop/v1/item?format=csv`, { headers });
  assert.equal(csvRes.status, 200);
  assert.equal(csvRes.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(csvRes.headers.get('content-disposition'), 'attachment; filename="item.csv"');
  const csvText = Buffer.from(await csvRes.arrayBuffer()).toString('utf8');
  assert.equal(csvText.startsWith('\ufeffid,title,status\r\n'), true);
  assert.match(csvText, /1,Widget <A>,open/);
  assert.doesNotMatch(csvText, /HIDDEN_/);

  // ?format=json returns downloadable JSON array
  const jsonRes = await fetch(`${base}/api/apps/shop/v1/item?format=json`, { headers });
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(jsonRes.headers.get('content-disposition'), 'attachment; filename="item.json"');
  const jsonArray = (await jsonRes.json()) as Array<Record<string, unknown>>;
  assert.equal(Array.isArray(jsonArray), true);
  assert.equal(jsonArray.length, 2);
  assert.equal('secret' in jsonArray[0]!, false);

  // ?format=ndjson returns newline-delimited JSON objects
  const ndRes = await fetch(`${base}/api/apps/shop/v1/item?format=ndjson&sort=id`, { headers });
  assert.equal(ndRes.status, 200);
  assert.equal(ndRes.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(ndRes.headers.get('content-disposition'), 'attachment; filename="item.ndjson"');
  const ndLines = (await ndRes.text()).trim().split('\n');
  assert.equal(ndLines.length, 2);
  assert.equal(JSON.parse(ndLines[0]!).title, 'Widget <A>');
  assert.equal(JSON.parse(ndLines[1]!).title, 'Gadget B');

  // ?format=xlsx returns valid OOXML workbook
  const xlsxRes = await fetch(`${base}/api/apps/shop/v1/item?format=xlsx&fields=title`, { headers });
  assert.equal(xlsxRes.status, 200);
  assert.equal(xlsxRes.headers.get('content-type'), XLSX_MIME);
  assert.equal(xlsxRes.headers.get('content-disposition'), 'attachment; filename="item.xlsx"');
  const xlsxSheet = readXlsxEntries(Buffer.from(await xlsxRes.arrayBuffer()))['xl/worksheets/sheet1.xml']!.toString('utf8');
  assert.match(xlsxSheet, /Widget &lt;A&gt;/);
  assert.doesNotMatch(xlsxSheet, /HIDDEN_/);
  assert.doesNotMatch(xlsxSheet, />status</, 'sparse fields= projection respected in XLSX');

  // ?format=csv on view:<view> honors standing filter
  const viewRes = await fetch(`${base}/api/apps/shop/v1/views/open-items?format=csv`, { headers });
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.headers.get('content-disposition'), 'attachment; filename="open-items.csv"');
  const viewCsv = await viewRes.text();
  assert.match(viewCsv, /Widget <A>/);
  assert.doesNotMatch(viewCsv, /Gadget B/);

  // Invalid format rejected cleanly with 400 invalid_request
  const badRes = await fetch(`${base}/api/apps/shop/v1/item?format=xml`, { headers });
  assert.equal(badRes.status, 400);
  assert.equal(((await badRes.json()) as { error: { code: string } }).error.code, 'invalid_request');

  // Role grant refusal (reader cannot read audit_log even with ?format=csv)
  const forbiddenRes = await fetch(`${base}/api/apps/shop/v1/audit_log?format=csv`, { headers });
  assert.equal(forbiddenRes.status, 403);

  // Unauthenticated request refused with 401
  const unauthRes = await fetch(`${base}/api/apps/shop/v1/item?format=xlsx`);
  assert.equal(unauthRes.status, 401);
});

test('Tenant App API honors tenant isolation on ?format=csv|json|ndjson|xlsx and rejects invalid format with 400', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5-api-tenant-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const businessPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const storeBinding = { appId: 'depot', source: { id: 'business', connection: 'data' }, storeId: DEPOT_STORE };
  const db = new DatabaseSync(businessPath);
  t.after(() => db.close());
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; ${DEPOT_TABLE('physical_item')}; ${DEPOT_ROWS('physical_item')}`);
  provisionSqliteTenantStore(businessPath, storeBinding);

  const maintenance = async (work: (admin: ReturnType<typeof createSqliteTenantAdministration>) => Promise<void>) => {
    const operations = new TransactionOperations();
    db.exec('BEGIN IMMEDIATE');
    try {
      await work(createSqliteTenantAdministration(db, operations, storeBinding));
      await operations.finish();
      db.exec('COMMIT');
    } catch (error) {
      await operations.finish().catch(() => {});
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
  await maintenance(async (admin) => {
    for (const tenantId of ['north', 'south']) await admin.putTenant({ tenantId, status: 'active', expectedVersion: null });
    for (const [accountId, tenantId] of [
      ['alice', 'north'],
      ['bob', 'south'],
    ]) {
      await admin.putMembership({
        tenantId,
        accountId,
        membershipId: `m-${accountId}-${tenantId}`,
        roles: ['member'],
        status: 'active',
        validUntil: Date.now() + 3600000,
        expectedVersion: null,
      });
    }
  });

  const written = writeDepotApp(dir, { business: businessPath, authStore: authPath, physical: 'physical_item', commands: false });
  const loaded = await loadApp(written.appDir);
  const auth = await withSecret(() => createAppAuth(loaded, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] }));
  t.after(() => auth.close());
  insertAuthUsers(authPath, [
    { id: 'alice', role: 'member' },
    { id: 'bob', role: 'member' },
  ]);
  const storeId = randomUUID();
  const exclusions = [captureAuthStoreExclusion(businessPath)];
  provisionSqliteApiTokenStore(authPath, { appId: 'depot', storeId, exclusions });

  const enrollment = await createTenantEnrollment({
    app: loaded.app,
    pages: loaded.pages,
    policy: defineAppTenantPolicy({
      kind: 'tenant',
      appId: 'depot',
      storeId: DEPOT_STORE,
      ownership: { item: { kind: 'tenant', column: 'tenant_id' } },
      resolveMembershipRows: () => ({ item: true }),
      resolveRows: () => ({ item: true }),
    }),
    source: { id: 'business', connection: 'data', existingPath: businessPath },
    deployment: randomUUID(),
    roles: ['member'],
    maxLifetimeMs: 60000,
    verifySession: withTenantApiRequests(async () => null),
  });
  t.after(() => enrollment.retire());
  const captured = captureTenantEnrollment(enrollment);
  const catalog = checkApiTenantReadCatalog(readApiApp(loaded.app), captured.ownership);
  const owner = await createTenantApiOwner({ enrollment, auth, integers: 'decimal-string' });
  t.after(() => owner.retire());
  const apiHost = { app: loaded, auth } as unknown as AppHost;
  const http = createApiReadHandoffHttp(
    apiHost,
    { bound: LOOPBACK, integers: 'decimal-string', requestsPerMinute: 600 },
    async () => owner,
  );
  t.after(() => http.retire());
  await http.prepare();
  const base = await serveHandlers(t, [(req, res) => http.handle(req, res)]);

  const expiresAt = Date.parse('2035-06-15T12:00:00.000Z');
  const aliceToken = issueSqliteApiTenantToken(
    authPath,
    loaded.app,
    catalog,
    {
      storeId,
      exclusions,
      subjectId: 'alice',
      actorId: 'alice',
      roles: ['member'],
      label: 'Alice',
      expiresAt,
      tenant: { tenantId: 'north', membershipId: 'm-alice-north', membershipVersion: '1', roles: ['member'] },
    },
    Date.now(),
  );
  const bobToken = issueSqliteApiTenantToken(
    authPath,
    loaded.app,
    catalog,
    {
      storeId,
      exclusions,
      subjectId: 'bob',
      actorId: 'bob',
      roles: ['member'],
      label: 'Bob',
      expiresAt,
      tenant: { tenantId: 'south', membershipId: 'm-bob-south', membershipVersion: '1', roles: ['member'] },
    },
    Date.now(),
  );

  // Alice (north) XLSX only contains north rows
  const aliceXlsx = await fetch(`${base}/api/apps/depot/v1/item?format=xlsx`, {
    headers: { Authorization: `Bearer ${aliceToken.token}` },
  });
  assert.equal(aliceXlsx.status, 200);
  assert.equal(aliceXlsx.headers.get('content-type'), XLSX_MIME);
  assert.equal(aliceXlsx.headers.get('content-disposition'), 'attachment; filename="item.xlsx"');
  const aliceXml = readXlsxEntries(Buffer.from(await aliceXlsx.arrayBuffer()))['xl/worksheets/sheet1.xml']!.toString('utf8');
  assert.match(aliceXml, /North/);
  assert.doesNotMatch(aliceXml, /South/);

  // Bob (south) CSV only contains south rows
  const bobCsv = await fetch(`${base}/api/apps/depot/v1/item?format=csv`, {
    headers: { Authorization: `Bearer ${bobToken.token}` },
  });
  assert.equal(bobCsv.status, 200);
  assert.equal(bobCsv.headers.get('content-type'), 'text/csv; charset=utf-8');
  const bobText = await bobCsv.text();
  assert.match(bobText, /South/);
  assert.doesNotMatch(bobText, /North/);

  // Invalid format returns 400 invalid_request
  const badRes = await fetch(`${base}/api/apps/depot/v1/item?format=tsv`, {
    headers: { Authorization: `Bearer ${aliceToken.token}` },
  });
  assert.equal(badRes.status, 400);
  assert.equal(((await badRes.json()) as { error: { code: string } }).error.code, 'invalid_request');
});

/* =========================================================================
   4. Scheduled Report Helpers (@mistriwork/mistri/jobs)
   ========================================================================= */

test('formatReport, exportReport, and defineScheduledReport format and deliver CSV, JSON, NDJSON, and XLSX reports', async () => {
  const columns = ['id', 'customer', 'total', 'paid'] as const;
  const rows = [
    { id: 1, customer: 'Acme & Co', total: 150.5, paid: true },
    { id: 2, customer: 'Beta Corp', total: 80, paid: false },
  ];

  // Format check across all 4 formats
  const formats: readonly ReportFormat[] = ['csv', 'json', 'ndjson', 'xlsx'];
  for (const fmt of formats) {
    const opts: FormatReportOptions = { format: fmt, columns, rows, filename: 'weekly-sales', sheetName: 'Sales' };
    const report: FormattedReport = formatReport(opts);
    assert.equal(report.filename, `weekly-sales.${fmt}`);
    assert.equal(report.rowCount, 2);
    assert.ok(Buffer.isBuffer(report.bytes) && report.bytes.length > 0);
    // Determinism check
    assert.equal(Buffer.compare(report.bytes, formatReport(opts).bytes), 0);
  }
  assert.throws(() => formatReport({ format: 'xml' as ReportFormat, columns, rows }), /Unsupported report format/);

  // Delivery to mock email transport + mock object storage
  const sentEmails: Array<{
    to: string | readonly string[];
    subject: string;
    text: string;
    attachments: readonly { filename: string; contentType: string; content: Buffer }[];
  }> = [];
  const storedObjects: Array<{ key: string; data: Buffer; contentType?: string }> = [];

  const emailDelivery: ReportEmailDelivery = {
    to: ['finance@example.test', 'ops@example.test'],
    subject: 'Weekly Sales Workbook',
    send: async (msg) => {
      sentEmails.push(msg);
    },
  };
  const storageDelivery: ReportStorageDelivery = {
    key: 'reports/2026-12/weekly-sales.xlsx',
    put: async (key, data, opts) => {
      storedObjects.push({ key, data, ...(opts?.contentType ? { contentType: opts.contentType } : {}) });
    },
  };
  const exportOpts: ExportReportOptions = {
    format: 'xlsx',
    columns,
    rows,
    filename: 'weekly-sales.xlsx',
    sheetName: 'Weekly Sales',
    email: emailDelivery,
    storage: storageDelivery,
  };
  const result: ExportReportResult = await exportReport(exportOpts);

  assert.equal(result.filename, 'weekly-sales.xlsx');
  assert.equal(result.contentType, XLSX_MIME);
  assert.equal(result.rowCount, 2);
  assert.deepEqual(result.delivered, { email: true, storage: true });

  // Verify email attachment payload is valid OOXML
  assert.equal(sentEmails.length, 1);
  assert.deepEqual(sentEmails[0]!.to, ['finance@example.test', 'ops@example.test']);
  assert.equal(sentEmails[0]!.subject, 'Weekly Sales Workbook');
  assert.match(sentEmails[0]!.text, /2 rows/);
  assert.equal(sentEmails[0]!.attachments.length, 1);
  assert.equal(sentEmails[0]!.attachments[0]!.filename, 'weekly-sales.xlsx');
  assert.equal(sentEmails[0]!.attachments[0]!.contentType, XLSX_MIME);
  const emailSheet = readXlsxEntries(sentEmails[0]!.attachments[0]!.content)['xl/worksheets/sheet1.xml']!.toString('utf8');
  assert.match(emailSheet, /Acme &amp; Co/);

  // Verify object storage received identical bytes + contentType
  assert.equal(storedObjects.length, 1);
  assert.equal(storedObjects[0]!.key, 'reports/2026-12/weekly-sales.xlsx');
  assert.equal(storedObjects[0]!.contentType, XLSX_MIME);
  assert.equal(Buffer.compare(storedObjects[0]!.data, result.bytes), 0);

  // CSV email-only delivery
  const csvResult = await exportReport({
    format: 'csv',
    columns,
    rows,
    filename: 'daily',
    email: {
      to: 'ops@example.test',
      subject: 'Daily CSV',
      text: 'Custom body text.',
      send: async (msg) => {
        sentEmails.push(msg);
      },
    },
  });
  assert.deepEqual(csvResult.delivered, { email: true, storage: false });
  assert.equal(sentEmails[1]!.text, 'Custom body text.');
  assert.match(sentEmails[1]!.attachments[0]!.content.toString('utf8'), /Acme & Co/);

  // defineScheduledReport wraps defineJob cleanly and integrates with defineJobs
  const decl: ScheduledReportDeclaration = {
    every: '0 8 * * 1',
    timezone: 'UTC',
    runAs: 'reporter',
    command: 'send-weekly-sales',
    format: 'xlsx',
    filename: 'weekly-sales.xlsx',
    sheetName: 'Weekly Sales',
    input: { segment: 'paid' },
  };
  const job = defineScheduledReport(decl);
  assert.equal(job.every, '0 8 * * 1');
  assert.equal(job.runAs, 'reporter');
  assert.equal(job.command, 'send-weekly-sales');
  const mod = defineJobs({ weeklySales: job }, { principals: { reporter: { roles: ['analyst'] } } });
  assert.ok(mod);
  assert.throws(() => defineScheduledReport({ ...decl, format: 'pdf' as ReportFormat }), /Unsupported report format/);
});
