/**
 * Wave 2 (v1.11.0) — Self-serve tenant SSO (SAML 2.0 / OIDC) & SCIM 2.0
 * HTTP handler (`handleTenantSsoRequest`), SQLite & PostgreSQL stores,
 * CSRF/origin `doorRefusal`, strict URL/domain/cert validation, cross-tenant
 * isolation, zero-secret GET responses, SCIM SHA-256 token verification &
 * revocation, and offline connection tests.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import type { PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import type { Bound } from '../packages/engine/src/server/http/trust.js';
import {
  TENANT_SCIM_BASE_PATH,
  TENANT_SSO_BASE_PATH,
  createPostgresTenantSsoStore,
  createSqliteTenantSsoStore,
  handleTenantSsoRequest,
  isTenantAdmin,
  postgresTenantSsoSchemaStatements,
  provisionPostgresTenantSsoStore,
  provisionSqliteTenantSsoStore,
  type TenantScimConfig,
  type TenantSsoProviderConfig,
  type TenantSsoStore,
} from '../packages/mistri/src/server/tenant/tenantAuthHttpSso.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { ssoForm } from '../packages/mistri/src/shared/appViews.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';

const VALID_CERT_PEM = readFileSync(new URL('./fixtures/saml/idp-a.crt', import.meta.url), 'utf8').trim();
const FIXED_NOW = Date.UTC(2026, 11, 11, 22, 15, 0);

interface HttpReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: Record<string, unknown>;
}

async function rawRequest(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: Record<string, unknown> = {};
          try {
            body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {
            /* Non-JSON body */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function startSsoServer(
  t: TestContext,
  options: {
    store: TenantSsoStore;
    baseUrl?: string;
    allowPrivateUrls?: boolean;
    fetch?: typeof fetch;
    now?: () => number;
  },
): Promise<{ port: number; origin: string; bound: Bound }> {
  let bound!: Bound;
  const callers: Record<string, { tenantId: string; actorId: string; roles: readonly string[] }> = {
    'north-admin': { tenantId: 'north', actorId: 'acct-north-admin', roles: ['admin'] },
    'north-member': { tenantId: 'north', actorId: 'acct-north-member', roles: ['member'] },
    'south-admin': { tenantId: 'south', actorId: 'acct-south-admin', roles: ['owner'] },
  };

  const server: Server = createServer(async (req: IncomingMessage, res) => {
    const handled = await handleTenantSsoRequest({
      req,
      res,
      bound,
      store: options.store,
      baseUrl: options.baseUrl ?? 'https://app.mistri.example',
      allowPrivateUrls: options.allowPrivateUrls,
      fetch: options.fetch,
      now: options.now ?? (() => FIXED_NOW),
      authenticate: (incoming) => {
        const token = incoming.headers['x-test-session'];
        if (token === 'throw') throw new Error('session store offline');
        return typeof token === 'string' ? (callers[token] ?? null) : null;
      },
    });
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ handled: false }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  bound = { host: '127.0.0.1', port: addr.port };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: addr.port, origin: `http://127.0.0.1:${addr.port}`, bound };
}

describe('SQLite tenant SSO/SCIM store', () => {
  test('provisions idempotently, seals OIDC client secrets, hashes SCIM tokens, and isolates tenants', () => {
    const db = new DatabaseSync(':memory:');
    const first = provisionSqliteTenantSsoStore(db);
    assert.equal(first.version, 1);
    assert.equal(first.provisioned, true);

    const second = provisionSqliteTenantSsoStore(db);
    assert.equal(second.provisioned, false);

    const store = createSqliteTenantSsoStore({ db, now: () => FIXED_NOW, secretKey: 'unit-test-key' });

    // Save OIDC for north with secret
    const saved = store.saveProvider('north', {
      kind: 'oidc',
      displayName: 'North OIDC',
      enabled: true,
      domains: ['north.example'],
      issuer: 'https://login.north.example/v2.0',
      clientId: 'north-client-1',
      clientSecret: 'super-secret-oidc-value',
    }) as TenantSsoProviderConfig;
    assert.equal(saved.kind, 'oidc');
    assert.equal(saved.hasClientSecret, true);
    assert.equal('clientSecret' in saved, false);

    // Raw DB row must NOT contain plaintext clientSecret
    const rawRow = db.prepare(`SELECT client_secret_enc FROM "__mistri_tenant_sso_providers" WHERE tenant_id = ?`).get('north') as {
      client_secret_enc: string;
    };
    assert.ok(rawRow.client_secret_enc.startsWith('enc:v1:'));
    assert.equal(rawRow.client_secret_enc.includes('super-secret-oidc-value'), false);

    // Updating OIDC without clientSecret preserves existing sealed secret
    const updated = store.saveProvider('north', {
      kind: 'oidc',
      displayName: 'North OIDC Updated',
      enabled: false,
      domains: ['north.example', 'corp.north.example'],
      issuer: 'https://login.north.example/v2.0',
      clientId: 'north-client-1',
    }) as TenantSsoProviderConfig;
    assert.equal(updated.kind, 'oidc');
    assert.equal(updated.hasClientSecret, true);
    assert.equal(updated.displayName, 'North OIDC Updated');

    // Cross-tenant isolation: south sees nothing
    assert.equal(store.getProvider('south'), null);

    // SCIM token hash storage & verification
    const rawScimToken = 'mstri_scim_abcdef0123456789abcdef0123456789abcdef0123456789abcdef01';
    const expectedHash = createHash('sha256').update(rawScimToken, 'utf8').digest('hex');
    store.setScimTokenHash('north', {
      tokenHash: expectedHash,
      tokenPrefix: rawScimToken.slice(0, 17),
      rotatedAt: new Date(FIXED_NOW).toISOString(),
    });
    const rawScimRow = db
      .prepare(`SELECT token_hash, token_prefix FROM "__mistri_tenant_scim_tokens" WHERE tenant_id = ?`)
      .get('north') as {
      token_hash: string;
      token_prefix: string;
    };
    assert.equal(rawScimRow.token_hash, expectedHash);
    assert.equal(rawScimRow.token_hash.includes(rawScimToken), false);
    assert.equal(store.verifyScimToken('north', rawScimToken), true);
    assert.equal(store.verifyScimToken('north', 'wrong-token'), false);
    assert.equal(store.verifyScimToken('south', rawScimToken), false);

    assert.equal(store.revokeScimToken('north'), true);
    assert.equal(store.verifyScimToken('north', rawScimToken), false);
    assert.equal(store.getScimTokenMeta('north'), null);

    assert.equal(store.deleteProvider('north'), true);
    assert.equal(store.getProvider('north'), null);
    db.close();
  });
});

describe('PostgreSQL tenant SSO/SCIM DDL and store', () => {
  test('generates mistri-schema DDL, validates schema/URL inputs, and supports full PG store parity', async () => {
    const statements = postgresTenantSsoSchemaStatements();
    assert.equal(statements.length, 2);
    assert.match(statements[0]!, /CREATE TABLE IF NOT EXISTS "mistri"\."tenant_sso_providers"/);
    assert.match(statements[0]!, /tenant_id TEXT PRIMARY KEY/);
    assert.match(statements[0]!, /CHECK \(kind IN \('saml', 'oidc'\)\)/);
    assert.match(statements[1]!, /CREATE TABLE IF NOT EXISTS "mistri"\."tenant_scim_tokens"/);
    assert.match(statements[1]!, /token_hash TEXT NOT NULL/);

    assert.throws(() => postgresTenantSsoSchemaStatements('bad-schema; DROP TABLE x'), /Invalid PostgreSQL schema/);
    await assert.rejects(() => provisionPostgresTenantSsoStore('http://not-postgres.example'), /postgres:\/\//);

    // Mock PgQuery implementing the exact SQL patterns used by provision + store
    const providers = new Map<string, Record<string, unknown>>();
    const scimTokens = new Map<string, Record<string, unknown>>();
    const executedSql: string[] = [];

    const mockPool: PgQuery = {
      async query(sqlOrConfig: unknown, params: unknown[] = []) {
        const sql = typeof sqlOrConfig === 'string' ? sqlOrConfig : String((sqlOrConfig as { text?: string }).text ?? '');
        executedSql.push(sql.trim());
        if (/information_schema\.tables/i.test(sql)) {
          return { rows: [], rowCount: 0 } as never;
        }
        if (/^CREATE TABLE/i.test(sql.trim())) {
          return { rows: [], rowCount: 0 } as never;
        }
        if (/INSERT INTO "mistri"\."tenant_sso_providers"/i.test(sql)) {
          const row = {
            tenant_id: params[0],
            kind: params[1],
            display_name: params[2],
            enabled: params[3],
            domains_json: params[4],
            idp_entity_id: params[5],
            sso_url: params[6],
            certificate_pem: params[7],
            metadata_url: params[8],
            issuer: params[9],
            client_id: params[10],
            client_secret_enc: params[11],
            discovery_url: params[12],
            created_at: params[13],
            updated_at: params[14],
          };
          providers.set(String(params[0]), row);
          return { rows: [row], rowCount: 1 } as never;
        }
        if (/SELECT[\s\S]*FROM "mistri"\."tenant_sso_providers"/i.test(sql)) {
          const row = providers.get(String(params[0]));
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as never;
        }
        if (/DELETE FROM "mistri"\."tenant_sso_providers"/i.test(sql)) {
          const existed = providers.delete(String(params[0]));
          return { rows: existed ? [{ tenant_id: params[0] }] : [], rowCount: existed ? 1 : 0 } as never;
        }
        if (/INSERT INTO "mistri"\."tenant_scim_tokens"/i.test(sql)) {
          scimTokens.set(String(params[0]), {
            tenant_id: params[0],
            token_hash: params[1],
            token_prefix: params[2],
            rotated_at: params[3],
          });
          return { rows: [], rowCount: 1 } as never;
        }
        if (/SELECT[\s\S]*FROM "mistri"\."tenant_scim_tokens"/i.test(sql)) {
          const row = scimTokens.get(String(params[0]));
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as never;
        }
        if (/DELETE FROM "mistri"\."tenant_scim_tokens"/i.test(sql)) {
          const existed = scimTokens.delete(String(params[0]));
          return { rows: existed ? [{ tenant_id: params[0] }] : [], rowCount: existed ? 1 : 0 } as never;
        }
        throw new Error(`Unexpected SQL in mock PgQuery: ${sql}`);
      },
    };

    const prov = await provisionPostgresTenantSsoStore(mockPool);
    assert.equal(prov.provisioned, true);
    assert.ok(executedSql.some((s) => s.includes('"mistri"."tenant_sso_providers"')));
    assert.ok(executedSql.some((s) => s.includes('"mistri"."tenant_scim_tokens"')));

    const pgStore = createPostgresTenantSsoStore(mockPool, { now: () => FIXED_NOW, secretKey: 'pg-test-key' });
    const saved = await pgStore.saveProvider('north', {
      kind: 'saml',
      displayName: 'PG SAML',
      enabled: true,
      domains: ['north.example'],
      idpEntityId: 'https://idp.north.example/entity',
      ssoUrl: 'https://idp.north.example/sso',
      certificatePem: VALID_CERT_PEM,
    });
    assert.equal(saved.kind, 'saml');
    assert.equal((await pgStore.getProvider('north'))?.displayName, 'PG SAML');
    assert.equal(await pgStore.getProvider('south'), null);

    const token = 'mstri_scim_1111111111111111111111111111111111111111111111111111111111111111';
    await pgStore.setScimTokenHash('north', {
      tokenHash: createHash('sha256').update(token).digest('hex'),
      tokenPrefix: token.slice(0, 17),
      rotatedAt: new Date(FIXED_NOW).toISOString(),
    });
    assert.equal(await pgStore.verifyScimToken('north', token), true);
    assert.equal(await pgStore.verifyScimToken('south', token), false);
    assert.equal(await pgStore.revokeScimToken('north'), true);
    assert.equal(await pgStore.verifyScimToken('north', token), false);
    assert.equal(await pgStore.deleteProvider('north'), true);
  });
});

describe('handleTenantSsoRequest HTTP security & end-to-end flows', () => {
  test('returns false for non-SSO/SCIM paths, enforces isTenantAdmin, 401/403, and doorRefusal', async (t) => {
    const store = createSqliteTenantSsoStore({ now: () => FIXED_NOW });
    t.after(() => store.close?.());
    const { port, origin } = await startSsoServer(t, { store });

    assert.equal(isTenantAdmin({ tenantId: 'north', roles: ['admin'] }), true);
    assert.equal(isTenantAdmin({ tenantId: 'north', roles: ['member'] }), false);
    assert.equal(isTenantAdmin({ tenantId: 'north', isTenantAdmin: true }), true);
    assert.equal(isTenantAdmin({ tenantId: 'north', isTenantAdmin: false, roles: ['admin'] }), false);

    // Unrelated path returns false -> server falls through to 404 { handled: false }
    const unrelated = await rawRequest(port, '/api/tenant/usage');
    assert.equal(unrelated.status, 404);
    assert.equal(unrelated.body.handled, false);

    // 401 anonymous
    const anon = await rawRequest(port, TENANT_SSO_BASE_PATH);
    assert.equal(anon.status, 401);
    assert.equal(anon.body.code, 'unauthorized');
    assert.equal(anon.headers['cache-control'], 'no-store');
    assert.equal(anon.headers['x-content-type-options'], 'nosniff');

    // 401 authenticator error
    const authErr = await rawRequest(port, TENANT_SSO_BASE_PATH, { headers: { 'x-test-session': 'throw' } });
    assert.equal(authErr.status, 401);

    // 403 non-admin member
    const nonAdmin = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      headers: { 'x-test-session': 'north-member' },
    });
    assert.equal(nonAdmin.status, 403);
    assert.equal(nonAdmin.body.code, 'forbidden');

    // 403 cross-tenant header & query mismatch
    const crossHeader = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      headers: { 'x-test-session': 'north-admin', [TENANT_HTTP_HEADERS.tenant]: 'south' },
    });
    assert.equal(crossHeader.status, 403);
    assert.equal(crossHeader.body.code, 'tenant_mismatch');

    const crossQuery = await rawRequest(port, `${TENANT_SSO_BASE_PATH}?tenantId=south`, {
      headers: { 'x-test-session': 'north-admin' },
    });
    assert.equal(crossQuery.status, 403);
    assert.equal(crossQuery.body.code, 'tenant_mismatch');

    // doorRefusal: bad Host header on GET
    const badHost = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      headers: { host: 'evil.attacker.example', 'x-test-session': 'north-admin' },
    });
    assert.equal(badHost.status, 403);

    // doorRefusal: cross-origin Origin header on POST
    const badOrigin = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      method: 'POST',
      headers: {
        origin: 'https://evil.attacker.example',
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({ kind: 'saml' }),
    });
    assert.equal(badOrigin.status, 403);

    // doorRefusal: missing application/json on POST / DELETE
    const nonJsonPost = await rawRequest(port, `${TENANT_SCIM_BASE_PATH}/rotate-token`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'text/plain',
        'x-test-session': 'north-admin',
      },
      body: '',
    });
    assert.equal(nonJsonPost.status, 403);

    const nonJsonDelete = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      method: 'DELETE',
      headers: {
        origin,
        'x-test-session': 'north-admin',
      },
    });
    assert.equal(nonJsonDelete.status, 403);
  });

  test('validates HTTPS-only IdP URLs, domains, and SAML PEM certificates strictly', async (t) => {
    const store = createSqliteTenantSsoStore({ now: () => FIXED_NOW });
    t.after(() => store.close?.());
    const { port, origin } = await startSsoServer(t, { store });

    const postSso = (payload: Record<string, unknown>) =>
      rawRequest(port, TENANT_SSO_BASE_PATH, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          'x-test-session': 'north-admin',
        },
        body: JSON.stringify(payload),
      });

    // Reject insecure, non-https, private/loopback, credentialed, and NUL-byte URLs
    const badUrls = [
      'http://idp.north.example/sso',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://127.0.0.1/sso',
      'https://localhost/sso',
      'https://10.0.0.5/sso',
      'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.10/sso',
      'https://172.16.0.1/sso',
      'https://[::1]/sso',
      'https://[::ffff:127.0.0.1]/sso',
      'https://[fe80::1]/sso',
      'https://metadata/computeMetadata/v1',
      'https://user:pass@idp.north.example/sso',
      'https://idp.north.example/sso\u0000evil',
    ];

    for (const badUrl of badUrls) {
      const samlRes = await postSso({
        kind: 'saml',
        displayName: 'Bad URL SAML',
        enabled: true,
        domains: ['north.example'],
        idpEntityId: 'https://idp.north.example/entity',
        ssoUrl: badUrl,
        certificatePem: VALID_CERT_PEM,
      });
      assert.equal(samlRes.status, 400, `Expected 400 for SAML ssoUrl=${badUrl}, got ${samlRes.status}`);
      assert.equal(samlRes.body.code, 'invalid_url');

      const oidcRes = await postSso({
        kind: 'oidc',
        displayName: 'Bad URL OIDC',
        enabled: true,
        domains: ['north.example'],
        issuer: badUrl,
        clientId: 'cid',
      });
      assert.equal(oidcRes.status, 400, `Expected 400 for OIDC issuer=${badUrl}, got ${oidcRes.status}`);
      assert.equal(oidcRes.body.code, 'invalid_url');
    }

    // Reject invalid domains (uppercase, wildcards, paths, spaces, IP, single label, NUL)
    const badDomains: unknown[] = [
      [],
      ['NORTH.EXAMPLE'],
      ['*.north.example'],
      ['north.example/path'],
      ['north .example'],
      ['192.0.2.1'],
      ['localhost'],
      ['north.example\u0000'],
    ];
    for (const domains of badDomains) {
      const res = await postSso({
        kind: 'oidc',
        displayName: 'Bad Domain',
        enabled: true,
        domains,
        issuer: 'https://accounts.north.example',
        clientId: 'cid',
      });
      assert.equal(res.status, 400, `Expected 400 for domains=${JSON.stringify(domains)}`);
      assert.equal(res.body.code, 'invalid_domain');
    }

    // Reject bad certificatePem
    const badCert = await postSso({
      kind: 'saml',
      displayName: 'Bad Cert',
      enabled: true,
      domains: ['north.example'],
      idpEntityId: 'https://idp.north.example/entity',
      ssoUrl: 'https://idp.north.example/sso',
      certificatePem: 'NOT A PEM CERT',
    });
    assert.equal(badCert.status, 400);
    assert.equal(badCert.body.code, 'invalid_certificate');

    // allowPrivateUrls allows https://127.0.0.1 in tests, while still rejecting http://
    const privateServer = await startSsoServer(t, { store, allowPrivateUrls: true });
    const allowPrivateHttps = await rawRequest(privateServer.port, TENANT_SSO_BASE_PATH, {
      method: 'POST',
      headers: {
        origin: privateServer.origin,
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({
        kind: 'oidc',
        displayName: 'Local HTTPS OIDC',
        enabled: true,
        domains: ['north.example'],
        issuer: 'https://127.0.0.1:8443/oidc',
        clientId: 'cid',
      }),
    });
    assert.equal(allowPrivateHttps.status, 200);

    const stillRejectHttp = await rawRequest(privateServer.port, TENANT_SSO_BASE_PATH, {
      method: 'POST',
      headers: {
        origin: privateServer.origin,
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({
        kind: 'oidc',
        displayName: 'Local HTTP OIDC',
        enabled: true,
        domains: ['north.example'],
        issuer: 'http://127.0.0.1:8080/oidc',
        clientId: 'cid',
      }),
    });
    assert.equal(stillRejectHttp.status, 400);
    assert.equal(stillRejectHttp.body.code, 'invalid_url');
  });

  test('enforces cross-tenant isolation, zero-secret GET, SCIM rotation/revocation, and offline connection tests', async (t) => {
    const store = createSqliteTenantSsoStore({ now: () => FIXED_NOW, secretKey: 'e2e-key' });
    t.after(() => store.close?.());

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://idp.north.example/metadata.xml') {
        return new Response('<EntityDescriptor entityID="https://idp.north.example/entity"></EntityDescriptor>', {
          status: 200,
          headers: { 'content-type': 'application/samlmetadata+xml' },
        });
      }
      if (url === 'https://accounts.south.example/.well-known/openid-configuration') {
        return new Response(
          JSON.stringify({
            issuer: 'https://accounts.south.example',
            authorization_endpoint: 'https://accounts.south.example/authorize',
            token_endpoint: 'https://accounts.south.example/token',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const { port, origin } = await startSsoServer(t, { store, fetch: mockFetch });

    // Unconfigured test returns 404
    const noProviderTest = await rawRequest(port, `${TENANT_SSO_BASE_PATH}/test`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
      body: '{}',
    });
    assert.equal(noProviderTest.status, 404);

    // North configures SAML with real X.509 cert + metadataUrl
    const northSave = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
      body: JSON.stringify({
        kind: 'saml',
        displayName: 'North Okta SAML',
        enabled: true,
        domains: ['north.example'],
        idpEntityId: 'https://idp.north.example/entity',
        ssoUrl: 'https://idp.north.example/sso/saml',
        metadataUrl: 'https://idp.north.example/metadata.xml',
        certificatePem: VALID_CERT_PEM,
      }),
    });
    assert.equal(northSave.status, 200);

    // North connection test passes all checks (required fields, SSO URL, X.509 cert, metadata XML)
    const northTest = await rawRequest(port, `${TENANT_SSO_BASE_PATH}/test`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
      body: '{}',
    });
    assert.equal(northTest.status, 200);
    assert.equal(northTest.body.ok, true);
    const northChecks = northTest.body.checks as Array<{ id: string; ok: boolean }>;
    assert.ok(northChecks.some((c) => c.id === 'certificate' && c.ok));
    assert.ok(northChecks.some((c) => c.id === 'metadata_url' && c.ok));

    // South configures OIDC with clientSecret
    const secretVal = 'south-oidc-super-secret-9999';
    const southSave = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'south-admin' },
      body: JSON.stringify({
        kind: 'oidc',
        displayName: 'South OIDC',
        enabled: true,
        domains: ['south.example'],
        issuer: 'https://accounts.south.example',
        clientId: 'south-client-id',
        clientSecret: secretVal,
      }),
    });
    assert.equal(southSave.status, 200);
    assert.equal(southSave.text.includes(secretVal), false);

    // South connection test passes OIDC discovery
    const southTest = await rawRequest(port, `${TENANT_SSO_BASE_PATH}/test`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'south-admin' },
      body: '{}',
    });
    assert.equal(southTest.status, 200);
    assert.equal(southTest.body.ok, true);

    // North rotates SCIM token -> raw token returned ONCE
    const rotate1 = await rawRequest(port, `${TENANT_SCIM_BASE_PATH}/rotate-token`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
      body: '{}',
    });
    assert.equal(rotate1.status, 200);
    const token1 = String(rotate1.body.token);
    assert.ok(token1.startsWith('mstri_scim_'));
    assert.ok(token1.length >= 64);
    assert.equal(rotate1.body.tokenPrefix, token1.slice(0, 17));
    assert.equal(rotate1.body.endpointUrl, 'https://app.mistri.example/api/auth/scim/v2');
    assert.equal(await store.verifyScimToken('north', token1), true);
    assert.equal(await store.verifyScimToken('south', token1), false);

    // GET /api/tenant/sso for north returns SP details, north provider, SCIM metadata, ZERO secrets
    const northGet = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      headers: { 'x-test-session': 'north-admin' },
    });
    assert.equal(northGet.status, 200);
    assert.equal(northGet.text.includes(token1), false);
    assert.equal(northGet.text.includes('tokenHash'), false);
    assert.equal((northGet.body.provider as TenantSsoProviderConfig).displayName, 'North Okta SAML');
    const northScim = northGet.body.scim as TenantScimConfig;
    assert.equal(northScim.enabled, true);
    assert.equal(northScim.hasToken, true);
    assert.equal(northScim.tokenPrefix, token1.slice(0, 17));
    assert.deepEqual(northScim.domains, ['north.example']);

    // GET /api/tenant/sso for south returns ONLY south's OIDC (zero secrets) & no SCIM token
    const southGet = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      headers: { 'x-test-session': 'south-admin' },
    });
    assert.equal(southGet.status, 200);
    assert.equal(southGet.text.includes(secretVal), false);
    assert.equal(southGet.text.includes(token1), false);
    assert.equal(southGet.text.includes('North Okta'), false);
    const southProvider = southGet.body.provider as TenantSsoProviderConfig;
    assert.equal(southProvider.kind, 'oidc');
    assert.equal(southProvider.hasClientSecret, true);
    assert.equal((southGet.body.scim as TenantScimConfig).hasToken, false);

    // Rotating north's SCIM token invalidates token1 immediately
    const rotate2 = await rawRequest(port, `${TENANT_SCIM_BASE_PATH}/rotate-token`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
      body: '{}',
    });
    assert.equal(rotate2.status, 200);
    const token2 = String(rotate2.body.token);
    assert.notEqual(token2, token1);
    assert.equal(await store.verifyScimToken('north', token1), false);
    assert.equal(await store.verifyScimToken('north', token2), true);

    // South revoking its own token does NOT affect north
    const southRevoke = await rawRequest(port, `${TENANT_SCIM_BASE_PATH}/token`, {
      method: 'DELETE',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'south-admin' },
    });
    assert.equal(southRevoke.status, 200);
    assert.equal(southRevoke.body.revoked, false);
    assert.equal(await store.verifyScimToken('north', token2), true);

    // North revoking its SCIM token invalidates token2 immediately
    const northRevoke = await rawRequest(port, `${TENANT_SCIM_BASE_PATH}/token`, {
      method: 'DELETE',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
    });
    assert.equal(northRevoke.status, 200);
    assert.equal(northRevoke.body.revoked, true);
    assert.equal(await store.verifyScimToken('north', token2), false);

    // Corrupt SAML cert fails connection test cleanly
    const corruptCertSave = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
      body: JSON.stringify({
        kind: 'saml',
        displayName: 'North Corrupt Cert',
        enabled: true,
        domains: ['north.example'],
        idpEntityId: 'https://idp.north.example/entity',
        ssoUrl: 'https://idp.north.example/sso/saml',
        certificatePem: '-----BEGIN CERTIFICATE-----\nINVALIDDATA\n-----END CERTIFICATE-----',
      }),
    });
    assert.equal(corruptCertSave.status, 200);
    const corruptTest = await rawRequest(port, `${TENANT_SSO_BASE_PATH}/test`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
      body: '{}',
    });
    assert.equal(corruptTest.status, 200);
    assert.equal(corruptTest.body.ok, false);
    assert.ok((corruptTest.body.checks as Array<{ id: string; ok: boolean }>).some((c) => c.id === 'certificate' && c.ok === false));

    // Deleting north's SSO provider does not affect south
    const northDelete = await rawRequest(port, TENANT_SSO_BASE_PATH, {
      method: 'DELETE',
      headers: { origin, 'content-type': 'application/json', 'x-test-session': 'north-admin' },
    });
    assert.equal(northDelete.status, 200);
    assert.equal(northDelete.body.removed, true);
    assert.equal(await store.getProvider('north'), null);
    assert.notEqual(await store.getProvider('south'), null);
  });

  test('ssoForm() parses cleanly as a table-less dashboard Settings section', () => {
    const parsed = parseAppConfig(
      {
        name: 'SSO Demo',
        resources: { item: {} },
        views: {
          items: { kind: 'list', from: 'item' },
          'sso-settings': {
            kind: 'dashboard',
            label: 'Single sign-on',
            sections: [ssoForm('Enterprise SSO', { width: 'full' })],
          },
        },
        home: 'items',
        nav: ['items', 'sso-settings'],
      },
      'sso.ts',
    );
    const view = parsed.views['sso-settings'];
    assert.ok(view && 'sections' in view);
    assert.deepEqual(view.sections[0], { kind: 'sso', title: 'Enterprise SSO', width: 'full' });
  });
});
