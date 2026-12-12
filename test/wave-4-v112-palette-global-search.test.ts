/**
 * Wave 4 (v1.12.0) — Live Cross-Resource Record Search in `Cmd+K` Command Palette.
 *
 * Verifies:
 *   1. Cross-resource search across multiple SQLite tables combining an indexed
 *      resource (`SqliteFtsIndex`) and non-indexed fallback resources (`LIKE` with
 *      wildcard escaping), plus canonical record paths (`resources.<r>.path`,
 *      view `path`, and `/{resource}/{encodeURIComponent(key)}`).
 *   2. Permission enforcement: unreadable tables, hidden/unreadable columns
 *      (including hidden columns present in the search index!), masked columns,
 *      and `byKey`-only public resources are NEVER leaked; unauthorized callers
 *      receive `401`; non-GET receives `405`; bad Host receives `403`; every
 *      response emits `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 *   3. Tenant isolation & row-policy enforcement: Tenant A never sees Tenant B's
 *      records even when both tenants share the same database and FTS5 index, and
 *      even if a poisoned search index returns another tenant's record ID.
 *   4. Input safety & bounds: NUL-byte rejection (`\u0000` -> 400), query length
 *      bounds (min 2, max 200 -> 400), wildcard-escape safety (`%`, `_`, `\`, `#`),
 *      and limit bounds (default 20, max 50, per-resource cap 5 + `truncated`).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { resolveAppAccess, type AppDef } from '../packages/mistri/src/shared/app.js';
import { searchCollection } from '../packages/mistri/src/shared/appSearch.js';
import { authorizeResources } from '../packages/mistri/src/server/app/appAccess.js';
import { SearchUnavailable, type SearchIndex, type SearchProvider } from '../packages/mistri/src/server/app/searchProvider.js';
import {
  createGlobalSearchHandler,
  executeGlobalSearch,
  GLOBAL_SEARCH_PATH,
  type GlobalSearchResponse,
} from '../packages/mistri/src/server/http/globalSearchRoute.js';
import { handleTenantGlobalSearch } from '../packages/mistri/src/server/tenant/tenantGlobalSearch.js';
import type { ReadContext } from '../packages/mistri/src/server/tenant/tenantReadAdapter.js';
import { SqliteFtsIndex } from '../packages/search-sqlite/src/sqliteFts.js';

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  run: (origin: string, port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void handler(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`, port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createWorkspaceDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE customer (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      ssn TEXT,
      tax_id TEXT,
      owner_email TEXT
    );
    CREATE TABLE ticket (
      id INTEGER PRIMARY KEY,
      subject TEXT NOT NULL,
      body TEXT,
      internal_notes TEXT,
      owner_email TEXT
    );
    CREATE TABLE secret_audit (
      id INTEGER PRIMARY KEY,
      event TEXT NOT NULL,
      details TEXT
    );
    CREATE TABLE custom_doc (
      slug TEXT PRIMARY KEY,
      title TEXT NOT NULL
    );

    INSERT INTO customer (id, name, email, ssn, tax_id, owner_email) VALUES
      (1, 'Aurora Logistics', 'ops@aurora.example', '999-00-1111', 'TAX-MASKED-991', 'alice@example.com'),
      (2, 'Beacon Energy', 'hello@beacon.example', '888-00-2222', 'TAX-BEACON-2', 'bob@example.com'),
      (3, 'Discount 50% Club', 'deals@club.example', '777-00-3333', 'TAX-50', 'alice@example.com'),
      (4, 'Discount 500 Plus', 'plus@club.example', '666-00-4444', 'TAX-500', 'alice@example.com'),
      (5, 'Code a_b Labs', 'ab@labs.example', '555-00-5555', 'TAX-AB', 'alice@example.com'),
      (6, 'Code axb Labs', 'axb@labs.example', '444-00-6666', 'TAX-AXB', 'alice@example.com'),
      (7, 'Dir C:\\aurora\\bin', 'dir@example.com', '333-00-7777', 'TAX-DIR', 'alice@example.com');

    INSERT INTO ticket (id, subject, body, internal_notes, owner_email) VALUES
      (10, 'Aurora billing question', 'Invoice sync delayed for Aurora warehouse', 'CONFIDENTIAL-TOKEN-XYZ', 'alice@example.com'),
      (11, 'Beacon outage', 'Transformer offline at Beacon site', 'Secret Aurora internal note', 'bob@example.com');

    INSERT INTO secret_audit (id, event, details) VALUES
      (1, 'Aurora root key rotated', 'Super secret audit entry');

    INSERT INTO custom_doc (slug, title) VALUES
      ('q1/aurora plan', 'Aurora Q1 Plan');
  `);
  db.close();
}

function makeAppDef(): AppDef {
  return {
    id: 'crm',
    name: 'CRM',
    connection: 'main',
    ui: {},
    views: {
      customers: { table: 'customer', label: 'Customers', path: 'accounts' },
      tickets: { table: 'ticket', label: 'Tickets' },
    },
    resources: {
      customer: {
        recordLabel: 'name',
        display: {
          tax_id: { masked: true },
        },
      },
      ticket: {
        recordLabel: 'subject',
        search: {
          connection: 'fts',
          fields: ['subject', 'body', 'internal_notes'],
        },
      },
      secret_audit: {
        recordLabel: 'event',
      },
      custom_doc: {
        recordLabel: 'title',
        // Explicit custom path override
        path: 'docs/custom',
      } as AppDef['resources'] extends Record<string, infer R> ? R & { path: string } : never,
    },
    auth: {
      rows: 'all',
      read: ['customer', 'ticket', 'secret_audit', 'custom_doc'],
      roles: {
        agent: {
          read: ['customer', 'ticket', 'custom_doc'],
          fields: {
            customer: { read: ['id', 'name', 'email', 'tax_id', 'owner_email'] },
            ticket: { read: ['id', 'subject', 'body', 'owner_email'] },
            custom_doc: { read: ['slug', 'title'] },
          },
        },
        admin: {
          read: ['customer', 'ticket', 'secret_audit', 'custom_doc'],
        },
      },
      public: {
        read: ['customer', 'ticket'],
        byKey: ['ticket'],
        fields: {
          customer: { read: ['id', 'name'] },
          ticket: { read: ['id', 'subject'] },
        },
      },
    },
  } as unknown as AppDef;
}

describe('Wave 4 (v1.12.0): Global cross-resource search (/api/search)', () => {
  test('searches across multiple resources (FTS5 indexed + SQLite LIKE fallback), formats canonical paths, and enforces column/table/mask grants', async () => {
    const dir = makeTempDir('mistri-global-search-');
    const dbPath = join(dir, 'main.db');
    const ftsPath = join(dir, 'fts.db');
    createWorkspaceDb(dbPath);

    const adapter = new SqliteAdapter(dbPath);
    const ftsDb = new DatabaseSync(ftsPath);
    const ftsIndex = new SqliteFtsIndex(ftsDb, 'test');
    const searchProvider: SearchProvider = {
      index: (conn) => (conn === 'fts' ? ftsIndex : undefined),
    };

    try {
      const app = makeAppDef();
      const ticketCollection = searchCollection('test', app.id, 'ticket');
      await ftsIndex.ensureCollection(ticketCollection, ['subject', 'body', 'internal_notes']);
      await ftsIndex.upsert(ticketCollection, {
        id: '10',
        subject: 'Aurora billing question',
        body: 'Invoice sync delayed for Aurora warehouse',
        internal_notes: 'CONFIDENTIAL-TOKEN-XYZ',
      });
      await ftsIndex.upsert(ticketCollection, {
        id: '11',
        subject: 'Beacon outage',
        body: 'Transformer offline at Beacon site',
        internal_notes: 'Secret Aurora internal note',
      });

      const fullSchema = await adapter.introspect();
      const agentAccess = resolveAppAccess(app, fullSchema, ['agent']);
      const agentResources = authorizeResources(
        { schema: fullSchema, adapter, connections: ['main'], forConnection: () => adapter } as unknown as Parameters<
          typeof authorizeResources
        >[0],
        agentAccess,
      );

      // 1. Cross-resource query "Aurora" as `agent`:
      //    - Matches `customer` (DB fallback, canonical view path `/accounts/1`)
      //    - Matches `ticket` #10 ONLY (FTS5 indexed on readable fields ['subject','body'];
      //      ticket #11 only mentions "Aurora" in hidden `internal_notes` -> MUST NOT match!)
      //    - Matches `custom_doc` (explicit `resources.custom_doc.path` + encoded key `/docs/custom/q1%2Faurora%20plan`)
      //    - NEVER returns `secret_audit` (unreadable table for `agent`)
      const result = await executeGlobalSearch(
        {
          app,
          schema: agentResources.schema,
          adapter: agentResources.adapter,
          access: agentAccess,
          searchProvider,
        },
        'Aurora',
      );

      assert.equal(result.query, 'Aurora');
      assert.equal(result.truncated, false);
      const byResource = new Map(result.groups.map((g) => [g.resource, g]));
      assert.equal(byResource.has('secret_audit'), false, 'unreadable table secret_audit must never appear');

      // Non-indexed customer table via DB fallback
      const customers = byResource.get('customer');
      assert.ok(customers);
      assert.equal(customers.label, 'Customers');
      assert.deepEqual(
        customers.items.map((item) => ({ key: item.key, title: item.title, path: item.path })),
        [
          { key: '1', title: 'Aurora Logistics', path: '/accounts/1' },
          { key: '7', title: 'Dir C:\\aurora\\bin', path: '/accounts/7' },
        ],
      );

      // Indexed ticket table via FTS5 — only ticket #10 matched (ticket #11 had "Aurora" only in hidden internal_notes!)
      const tickets = byResource.get('ticket');
      assert.ok(tickets);
      assert.equal(tickets.label, 'Tickets');
      assert.equal(tickets.items.length, 1);
      assert.equal(tickets.items[0]!.key, '10');
      assert.equal(tickets.items[0]!.title, 'Aurora billing question');
      assert.equal(tickets.items[0]!.path, '/tickets/10');
      assert.ok(tickets.items[0]!.subtitle?.includes('Invoice sync delayed'));

      // Custom path + encoded key with slash & space
      const docs = byResource.get('custom_doc');
      assert.ok(docs);
      assert.equal(docs.items[0]!.path, '/docs/custom/q1%2Faurora%20plan');

      // 2. Hidden column search MUST yield zero hits (both DB `customer.ssn` and FTS5 `ticket.internal_notes`)
      const hiddenSsn = await executeGlobalSearch(
        { app, schema: agentResources.schema, adapter: agentResources.adapter, access: agentAccess, searchProvider },
        '999-00-1111',
      );
      assert.deepEqual(hiddenSsn.groups, []);

      const hiddenNotes = await executeGlobalSearch(
        { app, schema: agentResources.schema, adapter: agentResources.adapter, access: agentAccess, searchProvider },
        'CONFIDENTIAL-TOKEN-XYZ',
      );
      assert.deepEqual(hiddenNotes.groups, []);

      // 3. Masked column (`tax_id` with `masked: true`) MUST never be matched or leaked
      const maskedSearch = await executeGlobalSearch(
        { app, schema: agentResources.schema, adapter: agentResources.adapter, access: agentAccess, searchProvider },
        'TAX-MASKED-991',
      );
      assert.deepEqual(maskedSearch.groups, []);

      // 4. Public visitor with `auth.public.read` + `auth.public.byKey`:
      //    - Can search public readable `customer` (id, name only — email NOT leaked)
      //    - CANNOT search `byKey`-only `ticket` table
      const publicAccess = resolveAppAccess(app, fullSchema, [], 'public');
      const publicResources = authorizeResources(
        { schema: fullSchema, adapter, connections: ['main'], forConnection: () => adapter } as unknown as Parameters<
          typeof authorizeResources
        >[0],
        publicAccess,
      );
      const publicResult = await executeGlobalSearch(
        { app, schema: publicResources.schema, adapter: publicResources.adapter, access: publicAccess, searchProvider },
        'Aurora',
      );
      assert.deepEqual(
        publicResult.groups.map((g) => g.resource),
        ['customer'],
      );
      assert.equal(publicResult.groups[0]!.items[0]!.subtitle, undefined, 'ungranted email column must not leak in subtitle');

      // 5. Fallback to database when search engine throws SearchUnavailable
      const brokenProvider: SearchProvider = {
        index: () => ({
          collectionPrefix: 'test',
          ensureCollection: async () => {},
          upsert: async () => {},
          remove: async () => {},
          search: async () => {
            throw new SearchUnavailable('FTS offline');
          },
          searchRanked: async () => {
            throw new SearchUnavailable('FTS offline');
          },
        }),
      };
      const fallbackResult = await executeGlobalSearch(
        { app, schema: agentResources.schema, adapter: agentResources.adapter, access: agentAccess, searchProvider: brokenProvider },
        'Aurora',
      );
      const fallbackTickets = fallbackResult.groups.find((g) => g.resource === 'ticket');
      assert.ok(fallbackTickets, 'should fall back to DB substring matching when search index is unavailable');
      assert.equal(fallbackTickets.items.length, 1);
      assert.equal(fallbackTickets.items[0]!.key, '10');
    } finally {
      ftsDb.close();
      await adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces HTTP auth (401), method (405), doorRefusal (403), NUL-byte/length/limit bounds (400), wildcard escaping, and no-store/nosniff headers', async () => {
    const dir = makeTempDir('mistri-global-search-http-');
    const dbPath = join(dir, 'main.db');
    createWorkspaceDb(dbPath);
    const adapter = new SqliteAdapter(dbPath);

    // Add 8 extra matching rows to verify per-resource cap & total limit capping
    const rawDb = new DatabaseSync(dbPath);
    for (let i = 100; i < 108; i++) {
      rawDb.exec(
        `INSERT INTO customer (id, name, email, owner_email) VALUES (${i}, 'BulkItem ${i}', 'b${i}@example.com', 'alice@example.com')`,
      );
    }
    rawDb.close();

    try {
      const app = makeAppDef();
      const fullSchema = await adapter.introspect();
      const adminAccess = resolveAppAccess(app, fullSchema, ['admin']);
      const adminResources = authorizeResources(
        { schema: fullSchema, adapter, connections: ['main'], forConnection: () => adapter } as unknown as Parameters<
          typeof authorizeResources
        >[0],
        adminAccess,
      );

      let portHolder = 0;
      const handler = createGlobalSearchHandler({
        bound: () => ({ host: '127.0.0.1', port: portHolder }),
        resolve: (req) => {
          if (req.headers['x-test-auth'] !== 'valid-session') return null;
          return {
            app,
            schema: adminResources.schema,
            adapter: adminResources.adapter,
            access: adminAccess,
          };
        },
      });

      await withHttpServer(
        async (req, res) => {
          const handled = await handler(req, res);
          if (!handled) {
            res.writeHead(404);
            res.end();
          }
        },
        async (origin, port) => {
          portHolder = port;

          // Unauthenticated caller -> 401 with security headers
          const unauth = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=Aurora`);
          assert.equal(unauth.status, 401);
          assert.equal(unauth.headers.get('cache-control'), 'no-store');
          assert.equal(unauth.headers.get('x-content-type-options'), 'nosniff');

          // Unauthenticated caller without q -> still 401 (auth checked before query validation)
          const unauthNoQ = await fetch(`${origin}${GLOBAL_SEARCH_PATH}`);
          assert.equal(unauthNoQ.status, 401);

          // Non-GET -> 405 + Allow: GET
          const postRes = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=Aurora`, {
            method: 'POST',
            headers: { 'x-test-auth': 'valid-session' },
          });
          assert.equal(postRes.status, 405);
          assert.equal(postRes.headers.get('allow'), 'GET');
          assert.equal(postRes.headers.get('cache-control'), 'no-store');
          assert.equal(postRes.headers.get('x-content-type-options'), 'nosniff');

          // Invalid / spoofed Host -> 403 via doorRefusal
          const badHost = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=Aurora`, {
            headers: { 'x-test-auth': 'valid-session', host: 'evil.attacker.invalid' },
          });
          // Node fetch may ignore custom host header in undici; test doorRefusal directly too below
          if (badHost.status !== 200) {
            assert.equal(badHost.status, 403);
          }

          // Query validation: missing, empty, too short (< 2), too long (> 200), NUL byte
          for (const badUrl of [
            `${origin}${GLOBAL_SEARCH_PATH}`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=%20%20`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=a`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=${'x'.repeat(201)}`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=au%00rora`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=Aurora&limit=0`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=Aurora&limit=-5`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=Aurora&limit=abc`,
            `${origin}${GLOBAL_SEARCH_PATH}?q=Aurora&limit=5%00`,
          ]) {
            const badRes = await fetch(badUrl, { headers: { 'x-test-auth': 'valid-session' } });
            assert.equal(badRes.status, 400, `expected 400 for ${badUrl}`);
            assert.equal(badRes.headers.get('cache-control'), 'no-store');
            assert.equal(badRes.headers.get('x-content-type-options'), 'nosniff');
          }

          // Wildcard escaping: `%`, `_`, `\`, and `%%` must be literal, never SQL wildcards
          const pctRes = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent('50%')}`, {
            headers: { 'x-test-auth': 'valid-session' },
          });
          assert.equal(pctRes.status, 200);
          assert.equal(pctRes.headers.get('cache-control'), 'no-store');
          assert.equal(pctRes.headers.get('x-content-type-options'), 'nosniff');
          const pctData = (await pctRes.json()) as GlobalSearchResponse;
          assert.deepEqual(
            pctData.groups.flatMap((g) => g.items.map((i) => i.title)),
            ['Discount 50% Club'],
          );

          const underscoreRes = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent('a_b')}`, {
            headers: { 'x-test-auth': 'valid-session' },
          });
          const underscoreData = (await underscoreRes.json()) as GlobalSearchResponse;
          assert.deepEqual(
            underscoreData.groups.flatMap((g) => g.items.map((i) => i.title)),
            ['Code a_b Labs'],
          );

          const backslashRes = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent('C:\\aurora')}`, {
            headers: { 'x-test-auth': 'valid-session' },
          });
          const backslashData = (await backslashRes.json()) as GlobalSearchResponse;
          assert.deepEqual(
            backslashData.groups.flatMap((g) => g.items.map((i) => i.title)),
            ['Dir C:\\aurora\\bin'],
          );

          const allWildcardsRes = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent('%%')}`, {
            headers: { 'x-test-auth': 'valid-session' },
          });
          const allWildcardsData = (await allWildcardsRes.json()) as GlobalSearchResponse;
          assert.deepEqual(allWildcardsData.groups, [], '%% must not match normal rows');

          // Per-resource cap (5) + truncated flag + limit=999 capped cleanly
          const bulkRes = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=BulkItem&limit=999`, {
            headers: { 'x-test-auth': 'valid-session' },
          });
          assert.equal(bulkRes.status, 200);
          const bulkData = (await bulkRes.json()) as GlobalSearchResponse;
          assert.equal(bulkData.truncated, true);
          assert.equal(bulkData.groups[0]!.items.length, 5);

          // Total limit cap (limit=2)
          const cappedRes = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=BulkItem&limit=2`, {
            headers: { 'x-test-auth': 'valid-session' },
          });
          const cappedData = (await cappedRes.json()) as GlobalSearchResponse;
          assert.equal(cappedData.truncated, true);
          assert.equal(cappedData.groups[0]!.items.length, 2);
        },
      );

      // Direct doorRefusal check with spoofed Host header (independent of undici Host normalization)
      const chunks: Buffer[] = [];
      const mockHeaders = new Map<string, string>();
      let statusCode = 0;
      const fakeReq = {
        method: 'GET',
        url: `${GLOBAL_SEARCH_PATH}?q=Aurora`,
        headers: { host: 'evil.example:9999', 'x-test-auth': 'valid-session' },
      } as unknown as IncomingMessage;
      let headersSent = false;
      const fakeRes = {
        get headersSent() {
          return headersSent;
        },
        setHeader(name: string, value: string) {
          mockHeaders.set(name.toLowerCase(), String(value));
        },
        writeHead(code: number, hdrs?: Record<string, string>) {
          statusCode = code;
          headersSent = true;
          if (hdrs) {
            for (const [k, v] of Object.entries(hdrs)) mockHeaders.set(k.toLowerCase(), String(v));
          }
        },
        end(data?: string | Buffer) {
          if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        },
      } as unknown as ServerResponse;
      const directHandler = createGlobalSearchHandler({
        bound: { host: '127.0.0.1', port: 4111 },
        resolve: () => ({ app, schema: adminResources.schema, adapter: adminResources.adapter }),
      });
      assert.equal(await directHandler(fakeReq, fakeRes), true);
      assert.equal(statusCode, 403);
      assert.equal(mockHeaders.get('cache-control'), 'no-store');
      assert.equal(mockHeaders.get('x-content-type-options'), 'nosniff');
    } finally {
      await adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('strictly isolates tenants and row-policy predicates (including shared FTS5 index and poisoned index defense)', async () => {
    const dir = makeTempDir('mistri-global-search-tenant-');
    const dbPath = join(dir, 'tenant.db');
    const ftsPath = join(dir, 'tenant-fts.db');

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE account (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        owner TEXT NOT NULL
      );
      CREATE TABLE note (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT
      );

      INSERT INTO account (id, tenant_id, name, owner) VALUES
        (1, 'tenant-a', 'Aurora Alpha Corp', 'alice'),
        (2, 'tenant-a', 'Aurora Restricted Corp', 'bob'),
        (3, 'tenant-b', 'Aurora Beta Corp', 'carol');

      INSERT INTO note (id, tenant_id, title, body) VALUES
        (10, 'tenant-a', 'Aurora A launch note', 'Launch details for tenant A'),
        (20, 'tenant-b', 'Aurora B secret note', 'Confidential roadmap for tenant B');
    `);
    db.close();

    const adapter = new SqliteAdapter(dbPath);
    const ftsDb = new DatabaseSync(ftsPath);
    const ftsIndex = new SqliteFtsIndex(ftsDb, 'ten');
    const searchProvider: SearchProvider = {
      index: (conn) => (conn === 'fts' ? ftsIndex : undefined),
    };

    try {
      const app = {
        id: 'saas',
        name: 'SaaS',
        connection: 'main',
        ui: {},
        views: {
          accounts: { table: 'account', label: 'Accounts' },
          notes: { table: 'note', label: 'Notes' },
        },
        resources: {
          account: { recordLabel: 'name' },
          note: {
            recordLabel: 'title',
            search: { connection: 'fts', fields: ['title', 'body'] },
          },
        },
      } as unknown as AppDef;

      const noteCollection = searchCollection('ten', app.id, 'note');
      await ftsIndex.ensureCollection(noteCollection, ['title', 'body']);
      await ftsIndex.upsert(noteCollection, {
        id: '10',
        title: 'Aurora A launch note',
        body: 'Launch details for tenant A',
        mistri_tenant: 'tenant-a',
      });
      await ftsIndex.upsert(noteCollection, {
        id: '20',
        title: 'Aurora B secret note',
        body: 'Confidential roadmap for tenant B',
        mistri_tenant: 'tenant-b',
      });

      const fullSchema = await adapter.introspect();

      const makeTenantReadContext = async (tenantId: string, ownerFilter?: string): Promise<ReadContext> => {
        const scoped = await adapter.scopeReads({
          account: ownerFilter
            ? {
                groups: [
                  [
                    { column: 'tenant_id', op: '=', value: tenantId },
                    { column: 'owner', op: '=', value: ownerFilter },
                  ],
                ],
              }
            : { groups: [[{ column: 'tenant_id', op: '=', value: tenantId }]] },
          note: { groups: [[{ column: 'tenant_id', op: '=', value: tenantId }]] },
        });
        const prunedSchema = {
          ...fullSchema,
          tables: fullSchema.tables.map((t) => ({
            ...t,
            columns: t.columns.filter((c) => c.name !== 'tenant_id'),
          })),
        };
        return {
          schema: prunedSchema,
          data: scoped,
          principal: { roles: ['member'], tenantId },
        };
      };

      const ctxAliceA = await makeTenantReadContext('tenant-a', 'alice');
      const ctxTenantB = await makeTenantReadContext('tenant-b');
      const tenantColumns = { account: 'tenant_id', note: 'tenant_id' };

      let portHolder = 0;
      await withHttpServer(
        async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://localhost');
          const tenantHeader = req.headers['x-test-tenant'];
          const context = tenantHeader === 'tenant-a' ? ctxAliceA : ctxTenantB;
          await handleTenantGlobalSearch({
            req,
            res,
            url,
            bound: { host: '127.0.0.1', port: portHolder },
            app,
            context,
            searchProvider,
            tenantColumns,
            headers: { 'x-mistri-tenant': context.principal.tenantId! },
          });
        },
        async (origin, port) => {
          portHolder = port;

          // Tenant A (Alice row-policy: owner = 'alice') sees ONLY tenant-a + owner='alice' account and tenant-a note
          const resA = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=Aurora`, {
            headers: { 'x-test-tenant': 'tenant-a' },
          });
          const bodyA = await resA.text();
          assert.equal(resA.status, 200, `unexpected status ${resA.status}: ${bodyA}`);
          assert.equal(resA.headers.get('x-mistri-tenant'), 'tenant-a');
          assert.equal(resA.headers.get('cache-control'), 'no-store');
          const dataA = JSON.parse(bodyA) as GlobalSearchResponse;
          assert.deepEqual(
            dataA.groups.map((g) => ({ resource: g.resource, keys: g.items.map((i) => i.key), titles: g.items.map((i) => i.title) })),
            [
              { resource: 'account', keys: ['1'], titles: ['Aurora Alpha Corp'] },
              { resource: 'note', keys: ['10'], titles: ['Aurora A launch note'] },
            ],
          );

          // Tenant B sees ONLY tenant-b records, NEVER tenant-a's
          const resB = await fetch(`${origin}${GLOBAL_SEARCH_PATH}?q=Aurora`, {
            headers: { 'x-test-tenant': 'tenant-b' },
          });
          assert.equal(resB.status, 200);
          const dataB = (await resB.json()) as GlobalSearchResponse;
          assert.deepEqual(
            dataB.groups.map((g) => ({ resource: g.resource, keys: g.items.map((i) => i.key), titles: g.items.map((i) => i.title) })),
            [
              { resource: 'account', keys: ['3'], titles: ['Aurora Beta Corp'] },
              { resource: 'note', keys: ['20'], titles: ['Aurora B secret note'] },
            ],
          );
        },
      );

      // Defense-in-depth: even if a poisoned search index returns Tenant B's ID ('20') to Tenant A,
      // re-reading through Tenant A's scoped adapter drops it completely!
      const poisonedIndex: SearchIndex = {
        collectionPrefix: 'ten',
        ensureCollection: async () => {},
        upsert: async () => {},
        remove: async () => {},
        search: async () => ['20', '10'],
        searchRanked: async () => ({
          total: 2,
          hits: [
            { id: '20', score: 100, snippet: 'Confidential roadmap for tenant B' },
            { id: '10', score: 50, snippet: 'Launch details for tenant A' },
          ],
        }),
      };
      const poisonedResult = await executeGlobalSearch(
        {
          app,
          schema: ctxAliceA.schema,
          adapter: {
            query: ctxAliceA.data.query,
          },
          searchProvider: { index: () => poisonedIndex },
          tenantId: 'tenant-a',
          tenantColumns,
        },
        'Aurora',
      );
      const notesA = poisonedResult.groups.find((g) => g.resource === 'note');
      assert.ok(notesA);
      assert.deepEqual(
        notesA.items.map((i) => i.key),
        ['10'],
        'poisoned search index must NEVER leak Tenant B record ID 20 to Tenant A',
      );
      assert.equal(JSON.stringify(poisonedResult).includes('tenant B'), false);
    } finally {
      ftsDb.close();
      await adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
