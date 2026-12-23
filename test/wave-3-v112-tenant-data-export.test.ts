/**
 * Wave 3 (v1.12.0) — Verifiable Tenant Data Portability & GDPR Export:
 *
 * 1. SQLite & PostgreSQL collector parity (`collectTenantArchive`, `collectTenantArchivePreview`)
 * 2. Strict tenant isolation (zero platform/global rows, zero cross-tenant leakage, row ceilings)
 * 3. Round-trip `verifyTenantArchive` pass, tamper detection, and dual-secret HMAC rotation
 * 4. Admin-gated HTTP route `/api/tenant/export` (401/403/405/400/200, CSRF/Host door fence, headers, mount helper)
 * 5. CLI `mistri tenant export` & `mistri tenant verify-archive` end-to-end (signed, rotated, tampered, stdout)
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import * as maintenance from '@mistriwork/mistri/maintenance';
import type { PgQuery, PgResult } from '../packages/engine/src/adapters/postgresPool.js';
import type { Bound } from '../packages/engine/src/server/http/trust.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { exportForm } from '../packages/mistri/src/shared/appViews.js';
import { verifyTenantArchive, type TenantArchive } from '../packages/mistri/src/server/tenant/tenantArchive.js';
import {
  collectTenantArchive,
  collectTenantArchivePreview,
  TenantArchiveCollectionError,
} from '../packages/mistri/src/server/tenant/tenantArchiveCollector.js';
import {
  createTenantAuthExport,
  handleTenantExportRequest,
  type TenantArchiveExportAuditEvent,
  type TenantExportCaller,
} from '../packages/mistri/src/server/tenant/tenantAuthHttpExport.js';
import type { ResourceOwnership } from '../packages/mistri/src/server/tenant/tenantOwnership.js';
import { scratch } from './support/scratch.js';

const OWNERSHIP: Readonly<Record<string, ResourceOwnership>> = Object.freeze({
  dealers: { kind: 'platform' },
  currencies: { kind: 'global', access: 'read-only' },
  contacts: { kind: 'tenant', column: 'tenant_id' },
  invoices: { kind: 'tenant', column: 'org_id' },
});

function createSeededSqliteDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE dealers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      secret_margin INTEGER NOT NULL
    );
    CREATE TABLE currencies (
      code TEXT PRIMARY KEY,
      symbol TEXT NOT NULL
    );
    CREATE TABLE contacts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      email TEXT NOT NULL,
      full_name TEXT NOT NULL
    );
    CREATE TABLE invoices (
      id INTEGER PRIMARY KEY,
      org_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL
    );

    INSERT INTO dealers (id, name, secret_margin) VALUES
      ('acme', 'Acme Corp', 22),
      ('globex', 'Globex Inc', 31);
    INSERT INTO currencies (code, symbol) VALUES
      ('USD', '$'),
      ('EUR', '€');
    -- Insert out of PK order to prove deterministic ORDER BY primary key
    INSERT INTO contacts (id, tenant_id, email, full_name) VALUES
      ('c-2', 'acme', 'bob@acme.example', 'Bob'),
      ('c-9', 'globex', 'eve@globex.example', 'Eve'),
      ('c-1', 'acme', 'alice@acme.example', 'Alice');
    INSERT INTO invoices (id, org_id, amount_cents, status) VALUES
      (20, 'acme', 4900, 'paid'),
      (15, 'globex', 9900, 'open'),
      (10, 'acme', 1500, 'open');
  `);
  return db;
}

/**
 * In-memory PostgreSQL PgQuery double implementing the exact SQL queries issued by
 * `tenantArchiveCollector.ts` (PK discovery via information_schema, COUNT(*), and
 * parameterized tenant-filtered SELECT with ORDER BY and LIMIT) for SQLite/PG parity tests.
 */
function createMockPostgresQuery(): { readonly client: PgQuery; readonly queries: string[] } {
  const queries: string[] = [];
  const data: Record<string, Array<Record<string, unknown>>> = {
    dealers: [
      { id: 'acme', name: 'Acme Corp', secret_margin: 22 },
      { id: 'globex', name: 'Globex Inc', secret_margin: 31 },
    ],
    currencies: [
      { code: 'USD', symbol: '$' },
      { code: 'EUR', symbol: '€' },
    ],
    contacts: [
      { id: 'c-2', tenant_id: 'acme', email: 'bob@acme.example', full_name: 'Bob' },
      { id: 'c-9', tenant_id: 'globex', email: 'eve@globex.example', full_name: 'Eve' },
      { id: 'c-1', tenant_id: 'acme', email: 'alice@acme.example', full_name: 'Alice' },
    ],
    invoices: [
      { id: 20, org_id: 'acme', amount_cents: 4900, status: 'paid' },
      { id: 15, org_id: 'globex', amount_cents: 9900, status: 'open' },
      { id: 10, org_id: 'acme', amount_cents: 1500, status: 'open' },
    ],
  };
  const pkMap: Record<string, string[]> = {
    contacts: ['id'],
    invoices: ['id'],
  };

  const client: PgQuery = {
    query: (async (sql: string, params: unknown[] = []): Promise<PgResult<Record<string, unknown>>> => {
      queries.push(sql);
      if (sql.includes('information_schema.table_constraints')) {
        const table = String(params[1] ?? '');
        const pks = pkMap[table] ?? [];
        return { rows: pks.map((column_name) => ({ column_name })), fields: [{ name: 'column_name' }], rowCount: pks.length };
      }
      const countMatch = /^SELECT COUNT\(\*\) AS count FROM "([^"]+)"\."([^"]+)" WHERE "([^"]+)" = \$1$/.exec(sql.trim());
      if (countMatch) {
        const [, , table, col] = countMatch;
        const tenantId = params[0];
        const rows = (data[table!] ?? []).filter((row) => row[col!] === tenantId);
        return { rows: [{ count: String(rows.length) }], fields: [{ name: 'count' }], rowCount: 1 };
      }
      const selectMatch = /^SELECT \* FROM "([^"]+)"\."([^"]+)" WHERE "([^"]+)" = \$1 ORDER BY "([^"]+)" ASC LIMIT \$2$/.exec(sql.trim());
      if (selectMatch) {
        const [, , table, col, orderCol] = selectMatch;
        const tenantId = params[0];
        const limit = Number(params[1] ?? 1000);
        const rows = (data[table!] ?? [])
          .filter((row) => row[col!] === tenantId)
          .sort((a, b) => {
            const av = a[orderCol!];
            const bv = b[orderCol!];
            if (typeof av === 'number' && typeof bv === 'number') return av - bv;
            return String(av) < String(bv) ? -1 : String(av) > String(bv) ? 1 : 0;
          })
          .slice(0, limit);
        return { rows, fields: [], rowCount: rows.length };
      }
      // No table of insert receipts here.
      if (sql.includes('FROM pg_class')) return { rows: [], fields: [], rowCount: 0 };
      // Nor of saved views.
      if (sql.includes('to_regclass')) return { rows: [{ here: false }], fields: [], rowCount: 1 };
      throw new Error(`Unexpected SQL in mock PgQuery: ${sql}`);
    }) as PgQuery['query'],
  };

  return { client, queries };
}

function httpCall(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: {
          host: `127.0.0.1:${port}`,
          connection: 'close',
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('collectTenantArchive & collectTenantArchivePreview (SQLite + PostgreSQL parity)', () => {
  test('produces identical deterministic archives across SQLite and PostgreSQL with zero platform/global/other-tenant leakage', async () => {
    const db = createSeededSqliteDb();
    const pg = createMockPostgresQuery();
    const exportedAt = '2026-12-12T03:00:00.000Z';

    try {
      const [sqlitePreview, pgPreview] = await Promise.all([
        collectTenantArchivePreview({
          app: 'crm',
          tenantId: 'acme',
          ownership: OWNERSHIP,
          source: { sqlite: db },
        }),
        collectTenantArchivePreview({
          app: 'crm',
          tenantId: 'acme',
          ownership: OWNERSHIP,
          source: { postgres: pg.client },
        }),
      ]);

      assert.deepEqual(sqlitePreview, pgPreview);
      assert.equal(sqlitePreview.totalRows, 4);
      assert.deepEqual(
        sqlitePreview.tables.map((t) => [t.name, t.rowCount]),
        [
          ['contacts', 2],
          ['invoices', 2],
        ],
      );

      const [sqliteArchive, pgArchive] = await Promise.all([
        collectTenantArchive({
          app: 'crm',
          tenantId: 'acme',
          ownership: OWNERSHIP,
          source: { sqlite: db },
          signingKey: 'archive-key-2026',
          keyId: 'k-2026',
          exportedAt,
        }),
        collectTenantArchive({
          app: 'crm',
          tenantId: 'acme',
          ownership: OWNERSHIP,
          source: { postgres: pg.client },
          signingKey: 'archive-key-2026',
          keyId: 'k-2026',
          exportedAt,
        }),
      ]);

      // Exact byte-for-byte & digest parity between SQLite and PostgreSQL
      assert.deepEqual(sqliteArchive, pgArchive);
      assert.equal(sqliteArchive.manifest.tableCount, 2);
      assert.equal(sqliteArchive.manifest.totalRows, 4);
      assert.equal(sqliteArchive.manifest.rootSha256, pgArchive.manifest.rootSha256);
      assert.equal(sqliteArchive.manifest.signature?.algorithm, 'hmac-sha256');
      assert.equal(sqliteArchive.manifest.signature?.keyId, 'k-2026');

      // Zero platform or global tables exported
      assert.equal('dealers' in sqliteArchive.files, false);
      assert.equal('currencies' in sqliteArchive.files, false);

      // Deterministic PK ordering & zero cross-tenant leakage
      const contactRows = sqliteArchive.files.contacts
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(
        contactRows.map((r) => r.id),
        ['c-1', 'c-2'],
      );
      assert.equal(JSON.stringify(sqliteArchive).includes('globex'), false);
      assert.equal(JSON.stringify(sqliteArchive).includes('secret_margin'), false);

      // Verify round-trip + dual-secret rotation + tamper detection
      assert.deepEqual(verifyTenantArchive(sqliteArchive, { signingSecrets: 'archive-key-2026', requireSignature: true }), {
        ok: true,
        tableCount: 2,
        totalRows: 4,
      });
      assert.deepEqual(
        verifyTenantArchive(sqliteArchive, { signingSecrets: ['archive-key-2027', 'archive-key-2026'], requireSignature: true }),
        { ok: true, tableCount: 2, totalRows: 4 },
      );

      // Tampered row fails
      const tamperedRow: TenantArchive = {
        manifest: sqliteArchive.manifest,
        files: {
          ...sqliteArchive.files,
          contacts: sqliteArchive.files.contacts.replace('Alice', 'Malory'),
        },
      };
      const rowFailure = verifyTenantArchive(tamperedRow, { signingSecrets: 'archive-key-2026' });
      assert.equal(rowFailure.ok, false);

      // Tampered manifest fails
      const tamperedManifest: TenantArchive = {
        manifest: { ...sqliteArchive.manifest, exportedAt: '2099-01-01T00:00:00.000Z' },
        files: sqliteArchive.files,
      };
      const manifestFailure = verifyTenantArchive(tamperedManifest, { signingSecrets: 'archive-key-2026' });
      assert.equal(manifestFailure.ok, false);
      assert.match(manifestFailure.reason, /rootSha256/);

      // Bad signature fails
      const badKey = verifyTenantArchive(sqliteArchive, { signingSecrets: 'wrong-key' });
      assert.equal(badKey.ok, false);
      assert.match(badKey.reason, /signature/i);
    } finally {
      db.close();
    }
  });

  test('refuses platform/global/unknown table requests and enforces bounded row ceilings', async () => {
    const db = createSeededSqliteDb();
    try {
      await assert.rejects(
        () =>
          collectTenantArchive({
            app: 'crm',
            tenantId: 'acme',
            ownership: OWNERSHIP,
            source: { sqlite: db },
            tables: ['dealers'],
          }),
        (err: unknown) => err instanceof TenantArchiveCollectionError && err.code === 'table_not_exportable' && err.status === 400,
      );

      await assert.rejects(
        () =>
          collectTenantArchive({
            app: 'crm',
            tenantId: 'acme',
            ownership: OWNERSHIP,
            source: { sqlite: db },
            tables: ['currencies'],
          }),
        (err: unknown) => err instanceof TenantArchiveCollectionError && err.code === 'table_not_exportable' && err.status === 400,
      );

      await assert.rejects(
        () =>
          collectTenantArchive({
            app: 'crm',
            tenantId: 'acme',
            ownership: OWNERSHIP,
            source: { sqlite: db },
            maxRowsPerTable: 1,
          }),
        (err: unknown) => err instanceof TenantArchiveCollectionError && err.code === 'row_limit_exceeded' && err.status === 413,
      );

      await assert.rejects(
        () =>
          collectTenantArchive({
            app: 'crm',
            tenantId: 'acme',
            ownership: OWNERSHIP,
            source: { sqlite: db },
            maxRows: 3,
          }),
        (err: unknown) => err instanceof TenantArchiveCollectionError && err.code === 'row_limit_exceeded' && err.status === 413,
      );

      // Valid subset export succeeds
      const subset = await collectTenantArchive({
        app: 'crm',
        tenantId: 'acme',
        ownership: OWNERSHIP,
        source: { sqlite: db },
        tables: ['invoices'],
      });
      assert.equal(subset.manifest.tableCount, 1);
      assert.equal(subset.manifest.totalRows, 2);
      assert.deepEqual(Object.keys(subset.files), ['invoices']);
    } finally {
      db.close();
    }
  });
});

describe('HTTP /api/tenant/export route & createTenantAuthExport mount helper', () => {
  test('enforces door fence, auth, admin role, tenant isolation, and streams verifiable archives with headers', async (t) => {
    const db = createSeededSqliteDb();
    t.after(() => db.close());

    const auditEvents: TenantArchiveExportAuditEvent[] = [];
    let currentCaller: TenantExportCaller | null = { tenantId: 'acme', actorId: 'acct-admin', roles: ['admin'] };
    const signingKey = 'http-archive-secret-2026';

    let bound!: Bound;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handleTenantExportRequest({
        req,
        res,
        bound,
        app: 'crm',
        ownership: OWNERSHIP,
        source: { sqlite: db },
        signingKey,
        keyId: 'http-k1',
        authenticate: () => currentCaller,
        onExport: (event) => {
          auditEvents.push(event);
        },
      }).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end('not found');
        }
      });
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    bound = { host: '127.0.0.1', port };
    t.after(async () => {
      server.close();
      await once(server, 'close');
    });

    // 1. Foreign Host rejected by door fence (403)
    const foreignHost = await httpCall(port, {
      method: 'GET',
      path: '/api/tenant/export',
      headers: { host: 'evil.example' },
    });
    assert.equal(foreignHost.status, 403);
    assert.equal(foreignHost.headers['cache-control'], 'no-store');
    assert.equal(foreignHost.headers['x-content-type-options'], 'nosniff');

    // 2. Cross-origin POST rejected by CSRF door fence (403)
    const crossOriginPost = await httpCall(port, {
      method: 'POST',
      path: '/api/tenant/export',
      headers: {
        origin: 'http://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(crossOriginPost.status, 403);

    // 3. Non-JSON POST rejected by door fence (403)
    const nonJsonPost = await httpCall(port, {
      method: 'POST',
      path: '/api/tenant/export',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'content-type': 'text/plain',
      },
      body: 'hello',
    });
    assert.equal(nonJsonPost.status, 403);

    // 4. Unauthenticated -> 401
    currentCaller = null;
    const unauth = await httpCall(port, { method: 'GET', path: '/api/tenant/export' });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers['cache-control'], 'no-store');

    // 5. Non-admin member -> 403
    currentCaller = { tenantId: 'acme', actorId: 'acct-member', roles: ['member'] };
    const nonAdmin = await httpCall(port, { method: 'GET', path: '/api/tenant/export' });
    assert.equal(nonAdmin.status, 403);

    // 6. Cross-tenant header / query mismatch -> 403
    currentCaller = { tenantId: 'acme', actorId: 'acct-admin', roles: ['owner'] };
    const headerMismatch = await httpCall(port, {
      method: 'GET',
      path: '/api/tenant/export',
      headers: { 'x-mistri-tenant': 'globex' },
    });
    assert.equal(headerMismatch.status, 403);
    const queryMismatch = await httpCall(port, {
      method: 'GET',
      path: '/api/tenant/export?tenantId=globex',
    });
    assert.equal(queryMismatch.status, 403);

    // 7. Disallowed method -> 405
    const methodNotAllowed = await httpCall(port, {
      method: 'DELETE',
      path: '/api/tenant/export',
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
    });
    assert.equal(methodNotAllowed.status, 405);
    assert.equal(methodNotAllowed.headers.allow, 'GET, POST');

    // 8. Admin GET preview -> 200
    const previewRes = await httpCall(port, { method: 'GET', path: '/api/tenant/export' });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers['cache-control'], 'no-store');
    assert.equal(previewRes.headers['x-content-type-options'], 'nosniff');
    const preview = JSON.parse(previewRes.body) as {
      app: string;
      tenantId: string;
      tables: Array<{ name: string; rowCount: number }>;
      totalRows: number;
      signed: boolean;
      keyId?: string;
    };
    assert.equal(preview.app, 'crm');
    assert.equal(preview.tenantId, 'acme');
    assert.equal(preview.totalRows, 4);
    assert.equal(preview.signed, true);
    assert.equal(preview.keyId, 'http-k1');
    assert.deepEqual(
      preview.tables.map((entry) => [entry.name, entry.rowCount]),
      [
        ['contacts', 2],
        ['invoices', 2],
      ],
    );

    // 9. Admin POST requesting platform table -> 400
    const platformRefusal = await httpCall(port, {
      method: 'POST',
      path: '/api/tenant/export',
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tables: ['dealers'] }),
    });
    assert.equal(platformRefusal.status, 400);

    // 10. Admin POST full archive -> 200 downloadable verifiable archive
    const downloadRes = await httpCall(port, {
      method: 'POST',
      path: '/api/tenant/export',
      headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(downloadRes.headers['content-disposition'], 'attachment; filename="tenant-acme-archive.json"');
    assert.equal(downloadRes.headers['cache-control'], 'no-store');
    assert.equal(downloadRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(downloadRes.headers['x-mistri-archive-signed'], 'true');

    const downloaded = JSON.parse(downloadRes.body) as TenantArchive;
    assert.equal(downloadRes.headers['x-mistri-archive-sha256'], downloaded.manifest.rootSha256);
    assert.deepEqual(verifyTenantArchive(downloaded, { signingSecrets: signingKey, requireSignature: true }), {
      ok: true,
      tableCount: 2,
      totalRows: 4,
    });
    assert.equal(auditEvents.length, 1);
    assert.equal(auditEvents[0]!.tenantId, 'acme');
    assert.equal(auditEvents[0]!.actorId, 'acct-admin');
    assert.equal(auditEvents[0]!.rootSha256, downloaded.manifest.rootSha256);
  });

  test('createTenantAuthExport mount helper wires session auth, env signing key, and non-matching passthrough', async (t) => {
    const db = createSeededSqliteDb();
    t.after(() => db.close());

    const prevKey = process.env.MISTRI_ARCHIVE_SIGNING_KEY;
    process.env.MISTRI_ARCHIVE_SIGNING_KEY = 'env-mounted-key-2026';
    t.after(() => {
      if (prevKey === undefined) delete process.env.MISTRI_ARCHIVE_SIGNING_KEY;
      else process.env.MISTRI_ARCHIVE_SIGNING_KEY = prevKey;
    });

    const mount = createTenantAuthExport({
      exportConfig: { keyId: 'env-k1' },
      appId: 'crm',
      ownership: OWNERSHIP,
      source: { sqlite: db },
      enrollment: {
        discover: async () => ({ status: 'ready', memberships: [{ tenantId: 'acme' }] }) as never,
      },
      verify: async () =>
        ({
          identity: { id: 'acct-1', who: 'admin@acme.example' },
          expiresAt: Date.now() + 60_000,
        }) as never,
      active: () => {},
      now: () => Date.now(),
      mappedHost: () => undefined,
      memberOf: async (_accountId, tenantId) => ({ tenantId, roles: ['admin'] }),
    });

    assert.equal(mount.exportBasePath, '/api/tenant/export');
    assert.ok(mount.exportHandler);

    let bound!: Bound;
    const server = createServer((req, res) => {
      void mount.exportHandler!(req, res, bound).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end('passthrough');
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    bound = { host: '127.0.0.1', port };
    t.after(async () => {
      server.close();
      await once(server, 'close');
    });

    const other = await httpCall(port, { method: 'GET', path: '/api/other' });
    assert.equal(other.status, 404);
    assert.equal(other.body, 'passthrough');

    const ok = await httpCall(port, { method: 'GET', path: '/api/tenant/export' });
    assert.equal(ok.status, 200);
    const parsed = JSON.parse(ok.body) as { tenantId: string; signed: boolean; keyId: string; totalRows: number };
    assert.equal(parsed.tenantId, 'acme');
    assert.equal(parsed.signed, true);
    assert.equal(parsed.keyId, 'env-k1');
    assert.equal(parsed.totalRows, 4);
  });
});

describe('CLI mistri tenant export & mistri tenant verify-archive end-to-end', () => {
  async function cliFixture(t: TestContext) {
    const { directory } = scratch(t, 'mistri-tenant-export-cli-');
    const appDir = join(directory, 'app');
    mkdirSync(appDir);
    const data = join(directory, 'business.db');
    const config = join(directory, 'config.json');
    const policy = join(directory, 'policy.mjs');
    const binding = { appId: 'lending', source: { id: 'business', connection: 'business-db' }, storeId: 'lending-store' };

    const db = new DatabaseSync(data);
    db.exec(`
      CREATE TABLE dealer (id TEXT PRIMARY KEY, tier TEXT NOT NULL);
      CREATE TABLE lead (id TEXT NOT NULL PRIMARY KEY, tenant_id TEXT NOT NULL, email TEXT NOT NULL);
      INSERT INTO dealer (id, tier) VALUES ('north', 'gold'), ('south', 'silver');
      INSERT INTO lead (id, tenant_id, email) VALUES
        ('l-2', 'north', 'two@north.example'),
        ('l-9', 'south', 'nine@south.example'),
        ('l-1', 'north', 'one@north.example');
    `);
    db.close();

    await maintenance.provisionStores({ sqlite: data }, { app: { tenant: binding }, only: ['tenant-store', 'tenant-administration'] });

    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        id: 'lending',
        name: 'Lending',
        sources: { business: { connection: 'business-db' } },
        resources: {
          dealer: { owner: 'platform' },
          lead: { owner: 'tenant' },
        },
        auth: {
          store: join(directory, 'auth.db'),
          signUp: 'invite',
          rows: 'tenant',
          tenancy: { label: 'Dealer', platform: { label: 'Lender' } },
          roles: {
            staff: { realm: 'tenant', read: true },
            manager: { realm: 'platform', read: true },
          },
        },
        views: {
          leads: { kind: 'list', from: 'lead' },
          dealers: { kind: 'list', from: 'dealer', realm: 'platform' },
        },
        nav: [
          { id: 'dealership', label: 'Dealership', realm: 'tenant', children: ['leads'] },
          { id: 'lender', label: 'Lender', realm: 'platform', children: ['dealers'] },
        ],
        home: 'leads',
      }),
    );
    writeFileSync(config, JSON.stringify({ connections: [{ name: 'business-db', url: data }] }));
    writeFileSync(
      policy,
      `const rows = () => ({ dealer: true, lead: true });
      export default {
        kind: 'tenant',
        appId: 'lending',
        storeId: 'lending-store',
        ownership: {
          dealer: { kind: 'platform' },
          lead: { kind: 'tenant', column: 'tenant_id' },
        },
        resolveMembershipRows: rows,
        resolveRows: rows,
        resolvePlatformRows: rows,
      };`,
    );

    const run = async (argv: string[]) => {
      const lines: string[] = [];
      const errors: string[] = [];
      const origError = console.error;
      console.error = (line: unknown) => errors.push(String(line));
      try {
        const code = await runTenantCommand(argv, (line) => lines.push(line));
        return { code, out: lines.join('\n'), err: errors.join('\n') };
      } finally {
        console.error = origError;
      }
    };

    return { directory, appDir, config, policy, run };
  }

  test('exports signed archive, verifies with current & rotated keys, detects tampering, and supports stdout mode', async (t) => {
    const f = await cliFixture(t);
    const outFile = join(f.directory, 'north-archive.json');
    const tamperedFile = join(f.directory, 'north-tampered.json');

    const prevPrimary = process.env.TEST_WAVE3_ARCHIVE_KEY;
    const prevNext = process.env.TEST_WAVE3_ARCHIVE_KEY_NEXT;
    const prevWrong = process.env.TEST_WAVE3_ARCHIVE_KEY_WRONG;
    process.env.TEST_WAVE3_ARCHIVE_KEY = 'wave3-primary-secret-2026';
    process.env.TEST_WAVE3_ARCHIVE_KEY_NEXT = 'wave3-rotated-secret-2027';
    process.env.TEST_WAVE3_ARCHIVE_KEY_WRONG = 'wave3-wrong-secret';
    t.after(() => {
      if (prevPrimary === undefined) delete process.env.TEST_WAVE3_ARCHIVE_KEY;
      else process.env.TEST_WAVE3_ARCHIVE_KEY = prevPrimary;
      if (prevNext === undefined) delete process.env.TEST_WAVE3_ARCHIVE_KEY_NEXT;
      else process.env.TEST_WAVE3_ARCHIVE_KEY_NEXT = prevNext;
      if (prevWrong === undefined) delete process.env.TEST_WAVE3_ARCHIVE_KEY_WRONG;
      else process.env.TEST_WAVE3_ARCHIVE_KEY_WRONG = prevWrong;
    });

    // 1. Export signed archive to --out with --json
    const exported = await f.run([
      'export',
      'north',
      '--app',
      f.appDir,
      '--policy',
      f.policy,
      '--config',
      f.config,
      '--out',
      outFile,
      '--sign-key-env',
      'TEST_WAVE3_ARCHIVE_KEY',
      '--json',
    ]);
    assert.equal(exported.code, 0, exported.err);
    const summary = JSON.parse(exported.out) as {
      ok: boolean;
      tenant: string;
      tableCount: number;
      totalRows: number;
      signed: boolean;
      rootSha256: string;
    };
    assert.equal(summary.ok, true);
    assert.equal(summary.tenant, 'north');
    assert.equal(summary.tableCount, 1);
    assert.equal(summary.totalRows, 2);
    assert.equal(summary.signed, true);

    const writtenArchive = JSON.parse(readFileSync(outFile, 'utf8')) as TenantArchive;
    assert.deepEqual(Object.keys(writtenArchive.files), ['lead']);
    assert.equal(JSON.stringify(writtenArchive).includes('south'), false);
    assert.equal(JSON.stringify(writtenArchive).includes('dealer'), false);

    // 2. Verify with primary signing key
    const verified = await f.run(['verify-archive', outFile, '--sign-key-env', 'TEST_WAVE3_ARCHIVE_KEY', '--json']);
    assert.equal(verified.code, 0, verified.err);
    const verifiedJson = JSON.parse(verified.out) as { ok: boolean; signatureVerified: boolean; totalRows: number };
    assert.equal(verifiedJson.ok, true);
    assert.equal(verifiedJson.signatureVerified, true);
    assert.equal(verifiedJson.totalRows, 2);

    // 3. Verify with dual-secret rotation (--sign-key-env NEW --previous-sign-key-env OLD)
    const rotated = await f.run([
      'verify-archive',
      outFile,
      '--sign-key-env',
      'TEST_WAVE3_ARCHIVE_KEY_NEXT',
      '--previous-sign-key-env',
      'TEST_WAVE3_ARCHIVE_KEY',
    ]);
    assert.equal(rotated.code, 0, rotated.err);
    assert.match(rotated.out, /Verified tenant archive: lending \/ north/);
    assert.match(rotated.out, /signature: verified/);

    // 4. Verify with wrong key fails non-zero
    const wrongKey = await f.run(['verify-archive', outFile, '--sign-key-env', 'TEST_WAVE3_ARCHIVE_KEY_WRONG', '--json']);
    assert.equal(wrongKey.code, 1);
    const wrongKeyJson = JSON.parse(wrongKey.out) as { ok: boolean; reason: string };
    assert.equal(wrongKeyJson.ok, false);
    assert.match(wrongKeyJson.reason, /signature/i);

    // 5. Verify tampered table row fails non-zero with mismatch details
    const tampered: TenantArchive = {
      manifest: writtenArchive.manifest,
      files: {
        lead: writtenArchive.files.lead.replace('one@north.example', 'tampered@evil.example'),
      },
    };
    writeFileSync(tamperedFile, JSON.stringify(tampered), 'utf8');
    const tamperedResult = await f.run(['verify-archive', tamperedFile, '--sign-key-env', 'TEST_WAVE3_ARCHIVE_KEY']);
    assert.equal(tamperedResult.code, 1);
    assert.match(tamperedResult.err, /mismatch/i);

    // 6. Missing env var fails closed
    const missingEnv = await f.run([
      'export',
      'north',
      '--app',
      f.appDir,
      '--policy',
      f.policy,
      '--config',
      f.config,
      '--sign-key-env',
      'DEFINITELY_UNSET_WAVE3_ENV_VAR',
    ]);
    assert.equal(missingEnv.code, 1);
    assert.match(missingEnv.err, /not set or empty/i);

    // 7. Export without --out streams valid verifiable archive JSON directly to stdout
    const stdoutExport = await f.run(['export', 'north', '--app', f.appDir, '--policy', f.policy, '--config', f.config]);
    assert.equal(stdoutExport.code, 0, stdoutExport.err);
    const streamed = JSON.parse(stdoutExport.out) as TenantArchive;
    assert.deepEqual(verifyTenantArchive(streamed), { ok: true, tableCount: 1, totalRows: 2 });
  });

  test('exportForm() parses cleanly as a table-less dashboard Settings section', () => {
    const parsed = parseAppConfig(
      {
        id: 'export-settings',
        name: 'Export Settings',
        connection: 'main',
        home: 'settings',
        views: {
          settings: {
            kind: 'dashboard',
            label: 'Settings',
            sections: [exportForm('Data export', { width: 'full' })],
          },
        },
      },
      'app.ts',
    );
    const dash = parsed.views.settings;
    assert.ok(dash && 'sections' in dash);
    assert.equal(dash.sections[0]?.kind, 'dataExport');
    assert.equal(dash.sections[0]?.title, 'Data export');
    assert.equal(dash.sections[0]?.width, 'full');
  });
});
