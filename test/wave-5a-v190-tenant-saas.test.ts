/**
 * Wave 5a (v1.9.0) Multi-Tenant SaaS capabilities:
 * 1. Custom tenant domains & host-based tenant routing (isolated sibling store,
 *    DNS TXT verification, CLI `mistri tenant domain <add|list|verify|remove>`,
 *    host/origin acceptance, cross-tenant refusal, custom domain link rendering).
 * 2. Platform email fallback for tenant Apps (tenant-branded From display name,
 *    optional Reply-To, platform SPF/DKIM envelope alignment, invitation &
 *    verification & notice mail fallback, and tenant `mail` jobs precedence).
 * 3. Tenant App saved forms with `link` (no longer refused by checks or intake,
 *    strict `(appId, tenantId, formKey)` scoping for draft/claim/verification
 *    tokens, verified-email linking, member linking, and cross-tenant refusal).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { readSqliteReadCatalog } from '../packages/engine/src/adapters/scoped/sqliteScopeCatalog.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { resetPublicFormLimits } from '../packages/engine/src/server/http/rateLimit.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory.js';
import { provisionSqliteInbox } from '../packages/mistri/src/adapters/inbox/sqliteInbox.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { runTenantCommand } from '../packages/mistri/src/server/cli/tenantCommand.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { literal, shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import { emailConnectionOf, type OutboundMail } from '../packages/mistri/src/server/email/email.js';
import { resetOneTimeCodes } from '../packages/mistri/src/server/forms/oneTimeCode.js';
import { savedFormProblem } from '../packages/mistri/src/server/forms/savedFormChecks.js';
import { resetStatusLockouts } from '../packages/mistri/src/server/forms/statusCheck.js';
import { defineAppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import { createTenantAuthenticatedHttpServer } from '../packages/mistri/src/server/tenant/tenantAuthenticatedHttp.js';
import {
  addTenantCustomDomain,
  createTenantCustomDomainStore,
  listTenantCustomDomains,
  removeTenantCustomDomain,
  resolveTenantByHost,
  tenantCustomDomainStorePath,
  verifyTenantCustomDomain,
  type ResolveTxtFn,
} from '../packages/mistri/src/server/tenant/tenantCustomDomains.js';
import { createTenantEnrollment } from '../packages/mistri/src/server/tenant/tenantEnrollment.js';
import { openTenantNoticeMail } from '../packages/mistri/src/server/tenant/tenantNoticeMail.js';
import {
  createTenantPlatformEmailFallback,
  formatTenantFallbackFrom,
  resolveTenantEmailRoute,
} from '../packages/mistri/src/server/tenant/tenantPlatformEmail.js';
import { sendTenantInvitationEmail, sendTenantVerificationEmail } from '../packages/mistri/src/server/tenant/tenantSelfServe.js';
import { provisionSqliteTenantStore, TENANT_TABLES } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { PLATFORM_TENANT_ID } from '../packages/mistri/src/shared/tenantContext.js';
import { parseTestApp } from './support/commandCatalog.js';

const APP_ID = 'saasportal';
const ACME_VIA = 'acme-intake-AAAAAAAAAAAAAAAAAA';
const BETA_VIA = 'beta-intake-BBBBBBBBBBBBBBBBBB';
const BINDING = { appId: APP_ID, source: { id: 'business', connection: 'saas-db' }, storeId: 'saas-store' };

interface HttpAnswer {
  status: number;
  headers: IncomingMessage['headers'];
  body: unknown;
  text: string;
}

function sendHttp(
  port: number,
  path: string,
  init: { method?: string; host?: string; origin?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<HttpAnswer> {
  const payload = init.body === undefined ? undefined : JSON.stringify(init.body);
  const method = init.method ?? (payload === undefined ? 'GET' : 'POST');
  const headers: Record<string, string> = {
    host: init.host ?? `127.0.0.1:${port}`,
    ...(init.origin ? { origin: init.origin } : {}),
    ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
    ...(init.headers ?? {}),
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          /* Non-JSON body stays as text. */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function cookiePair(headers: IncomingMessage['headers'], prefix: string): string | undefined {
  const lines = ([] as string[]).concat(headers['set-cookie'] ?? []);
  const hit = lines.find((line) => line.startsWith(prefix));
  return hit?.split(';')[0];
}

function allCookiePairs(headers: IncomingMessage['headers']): string {
  return ([] as string[])
    .concat(headers['set-cookie'] ?? [])
    .map((line) => line.split(';')[0])
    .filter(Boolean)
    .join('; ');
}

function mergeCookies(...parts: Array<string | undefined>): string {
  const jar = new Map<string, string>();
  for (const part of parts) {
    if (!part) continue;
    for (const entry of part.split(';')) {
      const idx = entry.indexOf('=');
      if (idx < 0) continue;
      const key = entry.slice(0, idx).trim();
      const val = entry.slice(idx + 1).trim();
      if (!val) jar.delete(key);
      else jar.set(key, `${key}=${val}`);
    }
  }
  return [...jar.values()].join('; ');
}

async function openTenantSaasFixture(t: TestContext, opts: { withLink?: boolean } = {}) {
  resetPublicFormLimits();
  resetOneTimeCodes();
  resetStatusLockouts();
  t.after(() => {
    resetPublicFormLimits();
    resetOneTimeCodes();
    resetStatusLockouts();
  });

  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'business.db');
  const authPath = join(dir, 'auth.db');
  const mailLogPath = join(dir, 'mail.log');

  const db = new DatabaseSync(dbPath);
  const linkCols = 'owner_account TEXT, linked_at TEXT, linked_via TEXT, claim_token_hash TEXT, claim_expires_at TEXT, verified_email TEXT';
  const draftCols = `status TEXT NOT NULL, email TEXT, resume_token_hash TEXT, resume_expires_at TEXT, resume_progress TEXT, ${linkCols}`;
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE org (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, intake_address TEXT);
    CREATE TABLE application (
      id TEXT PRIMARY KEY NOT NULL,
      tenant_id TEXT NOT NULL REFERENCES org(id),
      reference TEXT NOT NULL,
      applicant_name TEXT NOT NULL,
      note TEXT,
      watcher TEXT,
      ${draftCols}
    );
    CREATE TABLE intake_submission (
      id TEXT PRIMARY KEY NOT NULL,
      reference TEXT NOT NULL,
      applicant_name TEXT NOT NULL,
      note TEXT,
      ${draftCols}
    );
    INSERT INTO org (id, name, intake_address) VALUES
      ('acme', 'Acme Corp', '${ACME_VIA}'),
      ('beta', 'Beta Labs', '${BETA_VIA}');
  `);
  db.close();
  provisionSqliteTenantStore(dbPath, BINDING);
  migrateSqliteCommandJournal(dbPath);
  provisionSqliteRecordHistory(dbPath);
  provisionSqliteInbox(dbPath);
  const seed = new DatabaseSync(dbPath);
  seed
    .prepare(`INSERT INTO "${TENANT_TABLES.tenant}" (id, status, version, kind) VALUES (?, 'active', '1', ?)`)
    .run(PLATFORM_TENANT_ID, 'platform');
  seed.prepare(`INSERT INTO "${TENANT_TABLES.tenant}" (id, status, version, kind) VALUES (?, 'active', '1', 'tenant')`).run('acme');
  seed.prepare(`INSERT INTO "${TENANT_TABLES.tenant}" (id, status, version, kind) VALUES (?, 'active', '1', 'tenant')`).run('beta');
  seed.close();

  const savedView: Record<string, unknown> = {
    kind: 'form',
    label: 'Application',
    public: true,
    resume: { token: 'resume_token_hash', expires: 'resume_expires_at', progress: 'resume_progress', after: '7 days' },
    draft: { status: 'draft' },
    statusCheck: { receipt: 'reference', confirm: { applicant_name: 'Your name' }, show: ['status'] },
    ...(opts.withLink
      ? {
          link: {
            owner: 'owner_account',
            at: 'linked_at',
            via: 'linked_via',
            sameDevice: { token: 'claim_token_hash', expires: 'claim_expires_at' },
            statusCheck: true,
            email: { column: 'email', verified: 'verified_email' },
          },
        }
      : {}),
    steps: [
      {
        id: 'about',
        label: 'About you',
        command: {
          id: 'saveAbout',
          version: 1,
          input: {
            applicant_name: { label: 'Name', type: 'text', max: 80 },
            email: { label: 'Email', type: 'text', max: 120 },
          },
        },
      },
    ],
    command: {
      id: 'submitApplication',
      version: 1,
      input: {
        note: { label: 'Note', type: 'text', max: 200, optional: true },
      },
    },
  };

  const rawManifest = {
    id: APP_ID,
    name: 'WorkDesk',
    sources: { business: { connection: BINDING.source.connection } },
    resources: {
      org: { owner: 'platform' },
      application: {
        access: 'write',
        owner: 'tenant',
        notify: [{ on: 'update', to: 'watcher', when: 'status = submitted', email: true, title: 'App {reference} ready' }],
      },
      intake_submission: { access: 'write', owner: 'platform' },
    },
    auth: {
      providers: ['email'],
      signUp: 'open',
      rows: 'tenant',
      store: authPath,
      tenancy: { label: 'Organization', profile: 'org', platform: { label: 'Platform' } },
      roles: {
        member: { realm: 'tenant', read: true },
        ops: { realm: 'platform', read: true },
      },
    },
    views: {
      applications: { kind: 'list', from: 'application' },
      triage: { kind: 'list', from: 'intake_submission' },
      apply: savedView,
    },
    nav: [
      { id: 'org', label: 'Org', realm: 'tenant', children: ['applications'] },
      { id: 'platform', label: 'Platform', realm: 'platform', children: ['triage'] },
    ],
    home: 'applications',
  };
  const app = parseTestApp(rawManifest, 'wave5a-app');

  const commands = defineCommands({
    saveAbout: defineCommand({
      targets: 'none',
      source: 'business',
      target: 'application',
      public: true,
      read: ['application', 'intake_submission'],
      write: ['application', 'intake_submission'],
      input: {
        applicant_name: { label: 'Name', type: 'text', max: 80 },
        email: { label: 'Email', type: 'text', max: 120 },
      },
      output: shape({ message: literal('Saved.') }),
      async handle({ tx, draft, intake }, value) {
        const table = intake === 'tenant' ? 'application' : 'intake_submission';
        if (draft?.root) {
          await tx.update({
            table,
            key: { ...draft.root },
            values: { applicant_name: String(value.applicant_name), email: String(value.email) },
          });
        } else {
          const ref = `APP-${randomUUID().slice(0, 6).toUpperCase()}`;
          await tx.insert({
            table,
            values: {
              id: randomUUID(),
              reference: ref,
              applicant_name: String(value.applicant_name),
              email: String(value.email),
              ...(draft?.start ?? {}),
            },
          });
        }
        return { message: 'Saved.' as const };
      },
    }),
    submitApplication: defineCommand({
      targets: 'none',
      source: 'business',
      target: 'application',
      public: true,
      read: ['application', 'intake_submission'],
      write: ['application', 'intake_submission'],
      input: { note: { label: 'Note', type: 'text', max: 200, optional: true } },
      output: shape({ reference: text(), message: literal('Received. See mistri-public:apply') }),
      async handle({ tx, draft, intake }, value) {
        const table = intake === 'tenant' ? 'application' : 'intake_submission';
        const rows = await tx.query({
          table,
          filter: { groups: [[{ column: 'id', op: '=', value: String(draft!.root!.id) }]] },
          columns: ['id', 'reference'],
          limit: 1,
          offset: 0,
        });
        const reference = String(rows.rows[0]!.reference);
        await tx.update({
          table,
          key: { ...draft!.root! },
          values: { status: 'submitted', note: value.note ? String(value.note) : null },
        });
        return { reference, message: 'Received. See mistri-public:apply' as const };
      },
    }),
  });

  const policy = defineAppTenantPolicy({
    kind: 'tenant',
    appId: APP_ID,
    storeId: BINDING.storeId,
    ownership: {
      org: { kind: 'platform' },
      application: { kind: 'tenant', column: 'tenant_id' },
      intake_submission: { kind: 'platform' },
    },
    intake: { address: 'intake_address' },
    resolveMembershipRows: () => ({ org: true, application: true, intake_submission: true }),
    resolveRows: () => ({ org: true, application: true, intake_submission: true }),
    resolvePlatformRows: () => ({ org: true, application: true, intake_submission: true }),
    resultReferences: { saveAbout: () => [], submitApplication: () => [] },
  });

  const registry = new Registry();
  registry.addService(
    emailConnectionOf(
      { name: 'mail', kind: 'email', url: `log:${mailLogPath}`, from: 'WorkDesk <no-reply@platform.example>' },
      'test config',
    ),
  );
  t.after(async () => {
    await registry.closeAll();
  });

  const prevSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = 'wave5a-synthetic-auth-secret-at-least-32-chars';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = prevSecret;
  });

  const customDomains = createTenantCustomDomainStore({ path: tenantCustomDomainStorePath(dbPath) });
  t.after(() => customDomains.close());

  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const loaded = { app, pages: [], sources: {}, path: join(dir, 'app.ts'), dir };
  const origin = `http://127.0.0.1:${port}`;
  const bound = { host: '127.0.0.1', port };
  const auth = await createAppAuth(loaded, {
    baseURL: origin,
    trustedOrigins: [origin, `http://portal.acme.test:${port}`, `https://portal.acme.test:${port}`],
  });
  const host = await createTenantAuthenticatedHttpServer({
    loaded,
    auth,
    enrollment: {
      policy,
      source: { ...BINDING.source, existingPath: dbPath },
      deployment: 'wave5a-test',
      roles: ['member', 'ops'],
      maxLifetimeMs: 60_000,
      commands: { registry: commands },
    },
    bound,
    registry,
    publicURL: 'https://app.platform.example',
    customDomains,
  });
  host.server.listen(port, '127.0.0.1');
  await once(host.server, 'listening');
  t.after(async () => {
    await host.retire();
  });

  const readMailLog = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(mailLogPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };

  return {
    dir,
    dbPath,
    authPath,
    app,
    commands,
    policy,
    port,
    host,
    customDomains,
    readMailLog,
    queryDb: (sql: string, ...params: unknown[]) => {
      const conn = new DatabaseSync(dbPath);
      try {
        return conn.prepare(sql).all(...(params as string[])) as Array<Record<string, unknown>>;
      } finally {
        conn.close();
      }
    },
    execDb: (sql: string) => {
      const conn = new DatabaseSync(dbPath);
      try {
        conn.exec(sql);
      } finally {
        conn.close();
      }
    },
    markEmailVerified: (email: string) => {
      const conn = new DatabaseSync(authPath);
      try {
        conn.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE lower(email) = ?').run(email.toLowerCase());
      } finally {
        conn.close();
      }
    },
    grantMembership: (tenantId: string, accountId: string, roles: string[] = ['member']) => {
      const conn = new DatabaseSync(dbPath);
      try {
        conn
          .prepare(
            `INSERT INTO "__mistri_tenant_membership" (id, tenant_id, account_id, status, version, roles_json, valid_until, kind)
             VALUES (?, ?, ?, 'active', '1', ?, ?, 'member')`,
          )
          .run(randomUUID(), tenantId, accountId, JSON.stringify(roles), Date.now() + 86_400_000);
      } finally {
        conn.close();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Custom Tenant Domains & Host-Based Tenant Routing
// ---------------------------------------------------------------------------
describe('Wave 5a.1: Custom tenant domains & host-based tenant routing', () => {
  test('store lifecycle: add (pending, not routed) -> DNS TXT verify -> resolveTenantByHost -> remove stops routing', async () => {
    const store = createTenantCustomDomainStore({ path: ':memory:' });
    try {
      const added = addTenantCustomDomain(store, 'acme', 'Portal.Acme.com');
      assert.equal(added.domain, 'portal.acme.com');
      assert.equal(added.tenantId, 'acme');
      assert.equal(added.status, 'pending');
      assert.equal(added.verifiedAt, null);
      assert.ok(added.verificationToken.length >= 32);

      // Pending domains MUST NOT route yet.
      assert.equal(resolveTenantByHost(store, 'portal.acme.com'), undefined);
      assert.equal(listTenantCustomDomains(store, 'acme').length, 1);

      // Duplicate domain rejected across tenants.
      assert.throws(() => addTenantCustomDomain(store, 'beta', 'portal.acme.com'), /already registered/i);

      // Invalid domains rejected.
      assert.throws(() => addTenantCustomDomain(store, 'acme', 'localhost'));
      assert.throws(() => addTenantCustomDomain(store, 'acme', '127.0.0.1'));
      assert.throws(() => addTenantCustomDomain(store, 'acme', '*.acme.com'));

      // DNS mismatch leaves status pending.
      const mismatchResolver: ResolveTxtFn = async (host) => {
        assert.equal(host, '_mistri-verify.portal.acme.com');
        return [['mistri-verify=wrong-token']];
      };
      const failed = await verifyTenantCustomDomain(store, 'portal.acme.com', { resolveTxt: mismatchResolver });
      assert.equal(failed.verified, false);
      assert.equal(failed.record.status, 'pending');
      assert.equal(resolveTenantByHost(store, 'portal.acme.com'), undefined);

      // DNS error leaves status pending.
      const errorResolver: ResolveTxtFn = async () => {
        const err = new Error('not found') as NodeJS.ErrnoException;
        err.code = 'ENOTFOUND';
        throw err;
      };
      const errored = await verifyTenantCustomDomain(store, 'portal.acme.com', { resolveTxt: errorResolver });
      assert.equal(errored.verified, false);
      assert.match(errored.reason ?? '', /ENOTFOUND/);

      // Matching DNS TXT record verifies domain and enables host routing.
      const okResolver: ResolveTxtFn = async (host) => {
        assert.equal(host, '_mistri-verify.portal.acme.com');
        return [['unrelated'], ['mistri-verify=', added.verificationToken]];
      };
      const verified = await verifyTenantCustomDomain(store, 'portal.acme.com', { resolveTxt: okResolver });
      assert.equal(verified.verified, true);
      assert.equal(verified.record.status, 'verified');
      assert.ok(verified.record.verifiedAt);

      assert.equal(resolveTenantByHost(store, 'portal.acme.com'), 'acme');
      assert.equal(resolveTenantByHost(store, 'PORTAL.ACME.COM:443'), 'acme');
      assert.equal(resolveTenantByHost(store, 'other.acme.com'), undefined);

      // Removing stops routing immediately.
      assert.equal(removeTenantCustomDomain(store, 'portal.acme.com'), true);
      assert.equal(removeTenantCustomDomain(store, 'portal.acme.com'), false);
      assert.equal(resolveTenantByHost(store, 'portal.acme.com'), undefined);
    } finally {
      store.close();
    }
  });

  test('HTTP host-based routing accepts verified custom domain & Origin, routes intake to tenant, renders links on custom domain, refuses cross-tenant mismatch, and stops after removal', async (t) => {
    const f = await openTenantSaasFixture(t, { withLink: true });
    const customHost = `portal.acme.test:${f.port}`;

    // 1. Add pending domain: Host is NOT accepted yet (403).
    const pending = addTenantCustomDomain(f.customDomains, 'acme', 'portal.acme.test');
    const beforeVerify = await sendHttp(f.port, '/api/forms/apply', { host: customHost });
    assert.equal(beforeVerify.status, 403, `pending custom domain must be refused, got ${beforeVerify.status}: ${beforeVerify.text}`);

    // 2. Verify domain via DNS TXT.
    const verified = await verifyTenantCustomDomain(f.customDomains, 'portal.acme.test', {
      resolveTxt: async (host) => (host === '_mistri-verify.portal.acme.test' ? [[`mistri-verify=${pending.verificationToken}`]] : []),
    });
    assert.equal(verified.verified, true);

    // 3. Verified custom domain is accepted for GET & same-origin POST, and routes to `acme`.
    const formGet = await sendHttp(f.port, '/api/forms/apply', { host: customHost });
    assert.equal(formGet.status, 200, formGet.text);

    // Cross-origin POST on custom domain MUST still be refused.
    const badOrigin = await sendHttp(f.port, '/api/forms/apply/steps/about', {
      host: customHost,
      origin: 'https://evil.example',
      body: { submission: randomUUID(), input: { applicant_name: 'Eve', email: 'eve@evil.example' } },
    });
    assert.equal(badOrigin.status, 403, 'cross-origin POST on custom domain must be refused');

    // Same-origin POST (`Origin: https://portal.acme.test:<port>`) passes CSRF checks and writes to `acme`.
    const step = await sendHttp(f.port, '/api/forms/apply/steps/about', {
      host: customHost,
      origin: `https://${customHost}`,
      body: { submission: randomUUID(), input: { applicant_name: 'Alice', email: 'alice@acme.test' } },
    });
    assert.equal(step.status, 200, step.text);
    const draftCookie = cookiePair(step.headers, 'mistri_form_apply=');
    assert.ok(draftCookie, 'expected draft cookie');

    const submitted = await sendHttp(f.port, '/api/forms/apply', {
      host: customHost,
      origin: `https://${customHost}`,
      headers: { cookie: draftCookie! },
      body: { submission: randomUUID(), input: { note: 'Via custom domain' } },
    });
    assert.equal(submitted.status, 200, submitted.text);
    const submittedBody = submitted.body as { reference?: string; message?: string };
    assert.ok(submittedBody.reference);
    // Rendered public link uses the tenant's verified custom domain.
    assert.ok(
      submittedBody.message?.includes('https://portal.acme.test/'),
      `expected rendered link to use verified custom domain, got: ${submittedBody.message}`,
    );

    const acmeRows = f.queryDb(`SELECT tenant_id, applicant_name FROM application WHERE reference = ?`, submittedBody.reference);
    assert.equal(acmeRows.length, 1);
    assert.equal(acmeRows[0]!.tenant_id, 'acme');
    assert.equal(f.queryDb(`SELECT id FROM intake_submission`).length, 0, 'must not fall through to platform triage');

    // 4. Cross-tenant mismatch (`?tenant=beta` or `?via=BETA_VIA`) on `portal.acme.test` MUST be refused cleanly.
    const queryMismatch = await sendHttp(f.port, `/api/query?app=${APP_ID}&tenant=beta`, {
      host: customHost,
      method: 'POST',
      origin: `https://${customHost}`,
      body: { table: 'application' },
    });
    assert.ok(queryMismatch.status === 400 || queryMismatch.status === 403, `expected 400/403, got ${queryMismatch.status}`);

    const formTenantMismatch = await sendHttp(f.port, '/api/forms/apply?tenant=beta', { host: customHost });
    assert.equal(formTenantMismatch.status, 400, 'query ?tenant=beta on custom domain form must be refused');

    const formViaConflict = await sendHttp(f.port, `/api/forms/apply?via=${encodeURIComponent(BETA_VIA)}`, { host: customHost });
    assert.equal(formViaConflict.status, 400, 'query ?via=BETA on acme custom domain must be refused');

    const whoamiMismatch = await sendHttp(f.port, `/api/whoami?app=${APP_ID}&tenant=beta`, { host: customHost });
    assert.equal(whoamiMismatch.status, 400, '?tenant=beta on whoami must be refused');

    // 5. Remove custom domain -> routing stops immediately.
    assert.equal(removeTenantCustomDomain(f.customDomains, 'portal.acme.test'), true);
    const afterRemove = await sendHttp(f.port, '/api/forms/apply', { host: customHost });
    assert.equal(afterRemove.status, 403, 'removed custom domain must immediately stop routing');
  });

  test('CLI `mistri tenant domain <add|list|verify|remove>` parses arguments and executes full lifecycle', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5a-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storePath = join(dir, 'custom-domains.db');

    const runCli = async (argv: string[], resolveTxt?: ResolveTxtFn) => {
      const lines: string[] = [];
      const code = await runTenantCommand(argv, (line) => lines.push(line), resolveTxt ? { resolveTxt } : undefined);
      return { code, out: lines.join('\n') };
    };

    // Invalid subcommand fails cleanly.
    assert.equal((await runCli(['domain', 'unknown', '--store', storePath])).code, 1);
    assert.equal((await runCli(['domain', 'add', 'acme', '--store', storePath])).code, 1);

    // Add domain.
    const added = await runCli(['domain', 'add', 'acme', 'portal.acme.io', '--store', storePath]);
    assert.equal(added.code, 0, added.out);
    assert.match(added.out, /portal\.acme\.io: pending for acme/);
    const tokenMatch = /mistri-verify=([0-9a-f]+)/.exec(added.out);
    assert.ok(tokenMatch, `expected TXT token in output: ${added.out}`);
    const token = tokenMatch[1]!;

    // List domains.
    const listed1 = await runCli(['domain', 'list', 'acme', '--store', storePath]);
    assert.equal(listed1.code, 0);
    assert.match(listed1.out, /portal\.acme\.io\s+acme\s+pending/);

    // Verify with mismatched TXT fails (exit 1).
    const badVerify = await runCli(['domain', 'verify', 'portal.acme.io', '--store', storePath], async () => [['mistri-verify=nope']]);
    assert.equal(badVerify.code, 1);
    assert.match(badVerify.out, /pending/);

    // Verify with matching TXT succeeds (exit 0).
    const okVerify = await runCli(['domain', 'verify', 'portal.acme.io', '--store', storePath], async (host) =>
      host === '_mistri-verify.portal.acme.io' ? [[`mistri-verify=${token}`]] : [],
    );
    assert.equal(okVerify.code, 0, okVerify.out);
    assert.match(okVerify.out, /portal\.acme\.io: verified for acme/);

    // List shows verified status.
    const listed2 = await runCli(['domain', 'list', '--store', storePath]);
    assert.equal(listed2.code, 0);
    assert.match(listed2.out, /portal\.acme\.io\s+acme\s+verified/);

    // Remove succeeds, second remove returns 1.
    const removed = await runCli(['domain', 'remove', 'portal.acme.io', '--store', storePath]);
    assert.equal(removed.code, 0);
    assert.match(removed.out, /portal\.acme\.io: removed/);
    assert.equal((await runCli(['domain', 'remove', 'portal.acme.io', '--store', storePath])).code, 1);
  });
});

// ---------------------------------------------------------------------------
// 2. Platform Email Fallback for Tenant Apps
// ---------------------------------------------------------------------------
describe('Wave 5a.2: Platform email fallback for tenant Apps', () => {
  test('route selection, tenant-branded From display name, Reply-To, SPF/DKIM envelope alignment, and tenant mail precedence', async () => {
    assert.equal(resolveTenantEmailRoute({ hasTenantMailJobs: false, hasPlatformEmail: true }), 'platform-fallback');
    assert.equal(resolveTenantEmailRoute({ hasTenantMailJobs: true, hasPlatformEmail: true }), 'tenant-mail');
    assert.equal(resolveTenantEmailRoute({ hasTenantMailJobs: false, hasPlatformEmail: false }), 'none');

    const branded = formatTenantFallbackFrom({
      platformFrom: 'WorkDesk <no-reply@platform.example>',
      appName: 'WorkDesk',
      tenantName: 'Acme Corp',
    });
    assert.equal(branded.formatted, '"Acme Corp via WorkDesk" <no-reply@platform.example>');
    assert.equal(branded.envelopeFrom, 'no-reply@platform.example');
    assert.equal(branded.from.address, 'no-reply@platform.example');
    assert.equal(branded.from.name, 'Acme Corp via WorkDesk');

    // Platform fallback delivery for invitations and verification emails.
    const platformSent: Array<{ mail: OutboundMail; envelopeFrom: string }> = [];
    const fallback = createTenantPlatformEmailFallback({
      platformFrom: 'WorkDesk <no-reply@platform.example>',
      appName: 'WorkDesk',
      hasTenantMailJobs: false,
      outboundSender: {
        async send(mail, envelopeFrom) {
          platformSent.push({ mail, envelopeFrom });
        },
      },
      replyToForTenant: (tenantId) => (tenantId === 'acme' ? 'team@acme.example' : undefined),
    });
    assert.equal(fallback.route, 'platform-fallback');

    const inviteDelivery = await sendTenantInvitationEmail(fallback, {
      tenantId: 'acme',
      tenantName: 'Acme Corp',
      appName: 'WorkDesk',
      to: 'newbie@acme.example',
      inviteUrl: 'https://portal.acme.example/invite/abc',
      inviterName: 'Alice',
      roles: ['member'],
      expiresHours: 48,
    });
    assert.equal(inviteDelivery?.route, 'platform-fallback');
    assert.equal(inviteDelivery?.from, '"Acme Corp via WorkDesk" <no-reply@platform.example>');
    assert.equal(inviteDelivery?.envelopeFrom, 'no-reply@platform.example');
    assert.equal(inviteDelivery?.replyTo, 'team@acme.example');
    assert.equal(platformSent.length, 1);
    assert.equal(platformSent[0]!.mail.from.name, 'Acme Corp via WorkDesk');
    assert.equal(platformSent[0]!.mail.from.address, 'no-reply@platform.example');
    assert.equal(platformSent[0]!.mail.replyTo, 'team@acme.example');
    assert.equal(platformSent[0]!.envelopeFrom, 'no-reply@platform.example');

    const verifyDelivery = await sendTenantVerificationEmail(fallback, {
      tenantId: 'acme',
      tenantName: 'Acme Corp',
      appName: 'WorkDesk',
      to: 'applicant@acme.example',
      code: '482910',
      expiresMinutes: 15,
    });
    assert.equal(verifyDelivery?.route, 'platform-fallback');
    assert.equal(platformSent.length, 2);
    assert.equal(platformSent[1]!.mail.from.name, 'Acme Corp via WorkDesk');
    assert.equal(platformSent[1]!.envelopeFrom, 'no-reply@platform.example');
    assert.match(platformSent[1]!.mail.text, /482910/);

    // Explicit tenant `mail` jobs take precedence over platform fallback.
    const tenantMailCaptured: Array<{ tenantId: string; to: string; subject: string }> = [];
    const fallbackUntouched: OutboundMail[] = [];
    const withTenantMail = createTenantPlatformEmailFallback({
      platformFrom: 'WorkDesk <no-reply@platform.example>',
      appName: 'WorkDesk',
      hasTenantMailJobs: true,
      tenantMailSend: async (req) => {
        tenantMailCaptured.push({ tenantId: req.tenantId, to: req.to, subject: req.subject });
      },
      outboundSender: {
        async send(mail) {
          fallbackUntouched.push(mail);
        },
      },
    });
    assert.equal(withTenantMail.route, 'tenant-mail');
    const customDelivery = await sendTenantInvitationEmail(withTenantMail, {
      tenantId: 'acme',
      tenantName: 'Acme Corp',
      appName: 'WorkDesk',
      to: 'ops@acme.example',
      inviteUrl: 'https://portal.acme.example/invite/xyz',
    });
    assert.equal(customDelivery?.route, 'tenant-mail');
    assert.equal(tenantMailCaptured.length, 1);
    assert.equal(fallbackUntouched.length, 0, 'platform fallback must not be used when tenant mail jobs are configured');
  });

  test('openTenantNoticeMail delivers tenant notices via platform email fallback with branded From and Reply-To', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave5a-notice-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'business.db');

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE org (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
      CREATE TABLE ticket (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL REFERENCES org(id), title TEXT NOT NULL, watcher TEXT);
      INSERT INTO org VALUES ('acme', 'Acme Corp');
      INSERT INTO ticket VALUES ('t-1', 'acme', 'Need onboarding help', 'bob@acme.example');
    `);
    db.close();
    provisionSqliteTenantStore(dbPath, BINDING);
    migrateSqliteCommandJournal(dbPath);
    provisionSqliteRecordHistory(dbPath);
    provisionSqliteInbox(dbPath);
    const seed = new DatabaseSync(dbPath);
    seed
      .prepare(`INSERT INTO "${TENANT_TABLES.tenant}" (id, status, version, kind) VALUES (?, 'active', '1', 'platform')`)
      .run(PLATFORM_TENANT_ID);
    seed.prepare(`INSERT INTO "${TENANT_TABLES.tenant}" (id, status, version, kind) VALUES ('acme', 'active', '1', 'tenant')`).run();
    seed
      .prepare(
        `INSERT INTO "${TENANT_TABLES.membership}" (id, tenant_id, account_id, status, version, roles_json, valid_until, kind)
         VALUES ('m-1', 'acme', 'acct-alice', 'active', '1', '["member"]', ?, 'member')`,
      )
      .run(Date.now() + 86_400_000);
    seed
      .prepare(
        `INSERT INTO "${TENANT_TABLES.membership}" (id, tenant_id, account_id, status, version, roles_json, valid_until, kind)
         VALUES ('m-2', 'acme', 'acct-bob', 'active', '1', '["member"]', ?, 'member')`,
      )
      .run(Date.now() + 86_400_000);
    seed.close();

    const app = parseTestApp(
      {
        id: APP_ID,
        name: 'WorkDesk',
        sources: { business: { connection: BINDING.source.connection } },
        resources: {
          org: { owner: 'platform' },
          ticket: {
            access: 'write',
            owner: 'tenant',
            notify: [{ on: 'update', to: 'watcher', email: true, title: 'Ticket updated: {title}' }],
          },
        },
        auth: {
          rows: 'tenant',
          tenancy: { label: 'Organization', profile: 'org', platform: { label: 'Platform' } },
          roles: { member: { realm: 'tenant', read: true, write: true }, ops: { realm: 'platform', read: true } },
        },
        views: { tickets: { kind: 'list', from: 'ticket' } },
        home: 'tickets',
      },
      'wave5a-email-app',
    );

    const policy = defineAppTenantPolicy({
      kind: 'tenant',
      appId: APP_ID,
      storeId: BINDING.storeId,
      ownership: { org: { kind: 'platform' }, ticket: { kind: 'tenant', column: 'tenant_id' } },
      resolveMembershipRows: () => ({ org: true, ticket: true }),
      resolveRows: () => ({ org: true, ticket: true }),
      resolvePlatformRows: () => ({ org: true, ticket: true }),
    });

    const enrollment = await createTenantEnrollment<IncomingMessage>({
      app,
      policy,
      source: { ...BINDING.source, existingPath: dbPath },
      deployment: 'notice-test',
      roles: ['member', 'ops'],
      maxLifetimeMs: 60_000,
      verifySession: async () => ({ id: 'acct-alice', who: 'alice@acme.example' }),
      accountEmail: async (id) => (id === 'acct-alice' ? 'alice@acme.example' : id === 'acct-bob' ? 'bob@acme.example' : null),
    });
    t.after(async () => {
      await enrollment.retire();
    });

    // Trigger an update on ticket so an inbox notice + outbox mail row is enqueued.
    await enrollment.deployment.update({} as IncomingMessage, ['acme'], {
      table: 'ticket',
      key: { id: 't-1' },
      expected: { title: 'Need onboarding help' },
      values: { title: 'Urgent onboarding help' },
    });

    const sentNotices: Array<{ mail: OutboundMail; envelopeFrom: string }> = [];
    const fallback = createTenantPlatformEmailFallback({
      platformFrom: 'WorkDesk <no-reply@platform.example>',
      appName: 'WorkDesk',
      hasTenantMailJobs: false,
      outboundSender: {
        async send(mail, envelopeFrom) {
          sentNotices.push({ mail, envelopeFrom });
        },
      },
    });

    const noticeMail = openTenantNoticeMail<IncomingMessage>({
      loaded: { app, pages: [] },
      deployment: enrollment.deployment,
      account: async (email) =>
        email === 'alice@acme.example' ? { id: 'acct-alice' } : email === 'bob@acme.example' ? { id: 'acct-bob' } : null,
      transport: {
        name: 'unused-direct',
        async send() {
          throw new Error('direct transport should not be used when platformFallback is provided');
        },
      },
      platformFallback: fallback,
      replyTo: (tenantId) => (tenantId === 'acme' ? 'desk@acme.example' : undefined),
      baseURL: 'https://app.platform.example',
      names: enrollment.names,
    });

    const tally = await noticeMail.runOnce();
    assert.equal(tally.sent, 1);
    assert.equal(sentNotices.length, 1);
    assert.equal(sentNotices[0]!.mail.from.name, 'Acme Corp via WorkDesk');
    assert.equal(sentNotices[0]!.mail.from.address, 'no-reply@platform.example');
    assert.equal(sentNotices[0]!.envelopeFrom, 'no-reply@platform.example');
    assert.equal(sentNotices[0]!.mail.replyTo, 'desk@acme.example');
    assert.deepEqual(sentNotices[0]!.mail.to, ['bob@acme.example']);
    assert.match(sentNotices[0]!.mail.subject, /Urgent onboarding help/);
  });
});

// ---------------------------------------------------------------------------
// 3. Tenant App Saved Forms with `link`
// ---------------------------------------------------------------------------
describe('Wave 5a.3: Tenant App saved forms with link', () => {
  test('savedFormProblem accepts a tenant App saved form declaring link', async (t) => {
    const f = await openTenantSaasFixture(t, { withLink: true });
    const db = new DatabaseSync(f.dbPath);
    db.exec('PRAGMA foreign_keys = ON; BEGIN;');
    const schema = readSqliteReadCatalog(db).schema;
    db.exec('COMMIT;');
    db.close();
    const form = f.app.views.apply as Parameters<typeof savedFormProblem>[1];
    assert.equal(savedFormProblem(f.app, form, f.commands, schema), undefined);
  });

  test('verified-email linking works within tenant A and strictly refuses cross-tenant verify, claim, found, and mine attempts from tenant B', async (t) => {
    const f = await openTenantSaasFixture(t, { withLink: true });
    const viaAcme = `?via=${encodeURIComponent(ACME_VIA)}`;
    const viaBeta = `?via=${encodeURIComponent(BETA_VIA)}`;

    // 1. Applicant starts a saved form draft in tenant `acme`.
    const step = await sendHttp(f.port, `/api/forms/apply/steps/about${viaAcme}`, {
      body: { submission: randomUUID(), input: { applicant_name: 'Ada', email: 'ada@acme.test' } },
    });
    assert.equal(step.status, 200, step.text);
    const draftCookie = cookiePair(step.headers, 'mistri_form_apply=');
    assert.ok(draftCookie);

    // 2. Request email verification code for `acme`'s draft -> sent via platform email fallback.
    const sendCode = await sendHttp(f.port, `/api/forms/apply/verify-email${viaAcme}`, {
      headers: { cookie: draftCookie! },
      body: { email: 'ada@acme.test' },
    });
    assert.equal(sendCode.status, 200, sendCode.text);
    assert.deepEqual(sendCode.body, { sent: true });

    // Wait briefly for fire-and-forget log transport write.
    await new Promise((r) => setTimeout(r, 40));
    const mails = f.readMailLog();
    assert.ok(mails.length >= 1, 'expected verification code email in mail log');
    const lastMail = mails[mails.length - 1]!;
    assert.match(String(lastMail.from), /Acme Corp via WorkDesk/);
    const codeMatch = /\b(\d{6})\b/.exec(String(lastMail.text ?? ''));
    assert.ok(codeMatch, `expected 6-digit code in mail: ${JSON.stringify(lastMail)}`);
    const code = codeMatch[1]!;

    // 3. Cross-tenant verification attempt: tenant `beta` MUST refuse `acme`'s draft cookie & code!
    const crossVerify = await sendHttp(f.port, `/api/forms/apply/verify-email${viaBeta}`, {
      headers: { cookie: draftCookie! },
      body: { email: 'ada@acme.test', code },
    });
    assert.equal(crossVerify.status, 404, 'tenant beta must refuse verification code minted for tenant acme');

    // 4. Correct tenant `acme` verifies the email and stamps `verified_email` on the draft row.
    const verifyOk = await sendHttp(f.port, `/api/forms/apply/verify-email${viaAcme}`, {
      headers: { cookie: draftCookie! },
      body: { email: 'ada@acme.test', code },
    });
    assert.equal(verifyOk.status, 200, verifyOk.text);
    assert.deepEqual(verifyOk.body, { verified: true });

    // 5. Submit the draft in tenant `acme` -> receives receipt + same-device claim cookie.
    const submit = await sendHttp(f.port, `/api/forms/apply${viaAcme}`, {
      headers: { cookie: draftCookie! },
      body: { submission: randomUUID(), input: { note: 'Verified applicant' } },
    });
    assert.equal(submit.status, 200, submit.text);
    const ref = (submit.body as { reference: string }).reference;
    const claimCookie = cookiePair(submit.headers, 'mistri_claim_apply=');
    assert.ok(claimCookie, 'expected same-device claim cookie on submit');

    // Create two accounts:
    // - Bob: member of `beta` ONLY (NOT a member of `acme`), email `bob@beta.test` (verified)
    // - Ada: verified email `ada@acme.test` (applicant)
    const signUp = async (name: string, email: string, password: string) => {
      const res = await sendHttp(f.port, '/api/auth/sign-up/email', {
        body: { name, email, password },
      });
      assert.equal(res.status, 200, res.text);
      const userId = ((res.body as { user?: { id?: string } }).user?.id ?? '') as string;
      assert.ok(userId);
      const sessionCookie = allCookiePairs(res.headers);
      assert.ok(sessionCookie);
      return { userId, sessionCookie };
    };

    const bob = await signUp('Bob Beta', 'bob@beta.test', 'Wave5a-Bob-Password-123!');
    f.markEmailVerified('bob@beta.test');
    f.grantMembership('beta', bob.userId, ['member']);

    const ada = await signUp('Ada Acme', 'ada@acme.test', 'Wave5a-Ada-Password-123!');

    // 6. Cross-tenant attacks by Bob (member of `beta`) MUST ALL FAIL:
    // 6a. Bob trying to claim `acme`'s claim cookie under `beta`: token bound to (app, acme, apply) -> 404.
    const bobClaimBeta = await sendHttp(f.port, `/api/forms/apply/claim${viaBeta}`, {
      headers: { cookie: mergeCookies(bob.sessionCookie, claimCookie) },
      body: { answer: 'yes' },
    });
    assert.equal(bobClaimBeta.status, 404, 'beta must not find or claim acme claim cookie');

    // 6b. Bob trying to claim `acme`'s claim cookie under `acme` without `acme` membership and non-matching email -> 404.
    const bobClaimAcme = await sendHttp(f.port, `/api/forms/apply/claim${viaAcme}`, {
      headers: { cookie: mergeCookies(bob.sessionCookie, claimCookie) },
      body: { answer: 'yes' },
    });
    assert.equal(bobClaimAcme.status, 404, 'non-member from tenant beta must not claim acme application');

    // 6c. Bob trying `found` under `beta` or `acme` links nothing.
    const bobFoundAcme = await sendHttp(f.port, `/api/forms/apply/found${viaAcme}`, {
      headers: { cookie: bob.sessionCookie },
      body: {},
    });
    assert.equal(bobFoundAcme.status, 200);
    assert.deepEqual(bobFoundAcme.body, { linked: [], found: [] });

    // 7. Unverified Ada cannot link via `found` until her account email is verified.
    const unverifiedFound = await sendHttp(f.port, `/api/forms/apply/found${viaAcme}`, {
      headers: { cookie: ada.sessionCookie },
      body: {},
    });
    assert.equal(unverifiedFound.status, 401, 'unverified non-member must not link via found');

    // 8. Verify Ada's account email -> `found` in `beta` returns nothing; `found` in `acme` silently links the verified application!
    resetPublicFormLimits();
    f.markEmailVerified('ada@acme.test');

    const adaFoundBeta = await sendHttp(f.port, `/api/forms/apply/found${viaBeta}`, {
      headers: { cookie: ada.sessionCookie },
      body: {},
    });
    assert.equal(adaFoundBeta.status, 200, adaFoundBeta.text);
    assert.deepEqual(adaFoundBeta.body, { linked: [], found: [] });

    const adaFoundAcme = await sendHttp(f.port, `/api/forms/apply/found${viaAcme}`, {
      headers: { cookie: ada.sessionCookie },
      body: {},
    });
    assert.equal(adaFoundAcme.status, 200, adaFoundAcme.text);
    assert.deepEqual(adaFoundAcme.body, { linked: [ref], found: [] });

    // 9. `mine` shows Ada's linked application ONLY in tenant `acme`, NEVER in tenant `beta`.
    const adaMineAcme = await sendHttp(f.port, `/api/forms/apply/mine${viaAcme}`, {
      headers: { cookie: ada.sessionCookie },
      body: {},
    });
    assert.equal(adaMineAcme.status, 200, adaMineAcme.text);
    assert.equal((adaMineAcme.body as { applications: Array<{ reference: string }> }).applications.length, 1);
    assert.equal((adaMineAcme.body as { applications: Array<{ reference: string }> }).applications[0]!.reference, ref);

    const adaMineBeta = await sendHttp(f.port, `/api/forms/apply/mine${viaBeta}`, {
      headers: { cookie: ada.sessionCookie },
      body: {},
    });
    assert.equal(adaMineBeta.status, 200, adaMineBeta.text);
    assert.deepEqual(adaMineBeta.body, { applications: [] });

    // 10. Authenticated member of `acme` can claim a same-device submission in `acme` (while `beta`'s member cannot).
    const acmeMember = await signUp('Carl Acme', 'carl@acme.test', 'Wave5a-Carl-Password-123!');
    f.grantMembership('acme', acmeMember.userId, ['member']);

    const step2 = await sendHttp(f.port, `/api/forms/apply/steps/about${viaAcme}`, {
      body: { submission: randomUUID(), input: { applicant_name: 'Carl', email: 'other@acme.test' } },
    });
    assert.equal(step2.status, 200);
    const draftCookie2 = cookiePair(step2.headers, 'mistri_form_apply=')!;
    const submit2 = await sendHttp(f.port, `/api/forms/apply${viaAcme}`, {
      headers: { cookie: draftCookie2 },
      body: { submission: randomUUID(), input: { note: 'Member same-device claim' } },
    });
    assert.equal(submit2.status, 200);
    const ref2 = (submit2.body as { reference: string }).reference;
    const claimCookie2 = cookiePair(submit2.headers, 'mistri_claim_apply=')!;

    const memberClaimOk = await sendHttp(f.port, `/api/forms/apply/claim${viaAcme}`, {
      headers: { cookie: mergeCookies(acmeMember.sessionCookie, claimCookie2) },
      body: { answer: 'yes' },
    });
    assert.equal(memberClaimOk.status, 200, memberClaimOk.text);
    assert.deepEqual(memberClaimOk.body, { linked: { reference: ref2 } });
  });
});
