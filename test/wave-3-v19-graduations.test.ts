/**
 * Wave 3 (v1.9.0) verification suite — Preview-to-Stable Graduation Proofs:
 *
 * 1. SCIM 2.0 Okta & Microsoft Entra fixture contract tests:
 *    - Okta user provisioning + PATCH group sync (role add/remove)
 *    - Entra legacy group schema + leaver suspension (ban + session/token revocation) + reactivation
 *    - Email update within domain succeeds; cross-domain email update returns 409
 *    - Tenant SCIM directory role mapping writes tenant memberships without touching global account
 * 2. Cloud Run & AWS ECS Fargate dry-run plan + rollout + rollback contract tests
 * 3. SQLite FlagStore + OpenFeature provider parity & Welch / mSPRT / fixed-horizon experiment statistics
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { SQLITE_API_TOKEN_TABLES } from '../packages/mistri/src/adapters/auth/sqliteApiTokenLayout.js';
import { loadApp, type AppHost, type LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { oidcConnectionOf, type FederatedProviderConfig } from '../packages/mistri/src/server/auth/identityConfig.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import { scimConnectionOf, type ScimDirectoryConfig } from '../packages/mistri/src/server/auth/scimConfig.js';
import { captureAuthStoreExclusion } from '../packages/mistri/src/server/auth/sqliteStoreIdentity.js';
import { createCommandFlags, executeWithCommandFlags } from '../packages/mistri/src/server/commands/commandFlags.js';
import { cloudrunAdapter } from '../packages/mistri/src/server/deploy/targets/cloudrun.js';
import { ecsAdapter } from '../packages/mistri/src/server/deploy/targets/ecs.js';
import type { DeployConfig, DeployFlags, DeployRow, DeployRunner, Exec, ExecOptions } from '../packages/mistri/src/server/deploy/types.js';
import {
  computeContinuousMetricStatistics,
  computeExperimentStatistics,
  computeSequentialMSprt,
} from '../packages/mistri/src/server/experiments/statistics.js';
import { createFlagEvaluator } from '../packages/mistri/src/server/flags/evaluation.js';
import { openSqliteFlagStore, provisionSqliteFlagStore } from '../packages/mistri/src/server/flags/storeSqlite.js';
import { createOpenFeatureProvider } from '../packages/mistri/src/server/openfeature.js';
import { TENANT_TABLES } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { normalizeFlagCatalog, type FlagScope } from '../packages/mistri/src/shared/appFlags.js';
import { makeDemoDatabase, seedDemoDatabase } from './make-demo-db.js';
import { createApp } from './support/createApp.js';
import { startMockOidc, type MockOidc } from './support/mockOidc.js';
import { tenantSupportFixture } from './support/tenantSupportFixture.js';

process.env.BETTER_AUTH_SECRET = 'test-secret-that-is-at-least-thirty-two-characters-long';

const ENTRA_TOKEN = 'w3-entra-scim-token-0123456789abcdefghijkl';
const OKTA_TOKEN = 'w3-okta-scim-token-0123456789abcdefghijklm';
const SCIM_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCIM_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCIM_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const ENTRA_LEGACY_GROUP = 'http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group';

const scimDir = (entry: Record<string, unknown>): ScimDirectoryConfig => scimConnectionOf({ kind: 'scim', ...entry }, 'test');

/* ========================================================================= *
 * 1. SCIM 2.0 Okta & Microsoft Entra Contract Tests                         *
 * ========================================================================= */
describe('Wave 3.1 — SCIM 2.0 Okta & Entra graduation contract tests', () => {
  let tmp: string;
  let server: Server;
  let origin = '';
  let host: AppHost;
  let loaded: LoadedApp;
  let oktaOidc: MockOidc;
  let entraOidc: MockOidc;
  let authDbPath: string;
  let authDb: DatabaseSync;
  const savedLog = console.log;
  const envKeys = ['W3_OKTA_OIDC_SECRET', 'W3_ENTRA_OIDC_SECRET', 'W3_OKTA_SCIM_TOKEN', 'W3_ENTRA_SCIM_TOKEN'];

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'mistri-w3-scim-'));
    oktaOidc = await startMockOidc({ clientId: 'w3-okta', path: '/okta' });
    entraOidc = await startMockOidc({ clientId: 'w3-entra', path: '/entra' });
    process.env.W3_OKTA_OIDC_SECRET = oktaOidc.clientSecret;
    process.env.W3_ENTRA_OIDC_SECRET = entraOidc.clientSecret;
    process.env.W3_OKTA_SCIM_TOKEN = OKTA_TOKEN;
    process.env.W3_ENTRA_SCIM_TOKEN = ENTRA_TOKEN;

    const businessDb = join(tmp, 'business.db');
    makeDemoDatabase(businessDb);
    seedDemoDatabase(businessDb, { scale: 2 });

    const appDir = join(tmp, 'crew');
    mkdirSync(appDir, { recursive: true });
    authDbPath = join(tmp, 'auth.db');
    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        name: 'Crew',
        resources: { work_order: { access: 'write' } },
        auth: {
          providers: ['email', 'oidc:okta', 'oidc:entra'],
          signUp: 'open',
          store: authDbPath,
          defaultRole: 'viewer',
          roles: { viewer: { read: true }, manager: { read: true }, auditor: { read: true } },
        },
        views: { 'work-orders': { kind: 'list', from: 'work_order' } },
        home: 'work-orders',
        nav: ['work-orders'],
      }),
    );

    loaded = await loadApp(appDir);
    const registry = new Registry();
    registry.add({ name: 'rw', url: businessDb, source: 'config' });
    registry.setActive('rw');
    await registry.open('rw');
    host = { app: loaded, pages: [] };
    server = createApp({ registry, apps: [host], bound: { host: '127.0.0.1', port: 0 } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const identity: FederatedProviderConfig[] = [
      oidcConnectionOf(
        {
          name: 'okta',
          kind: 'oidc',
          issuer: oktaOidc.issuer,
          clientId: oktaOidc.clientId,
          clientSecret: '${W3_OKTA_OIDC_SECRET}',
          domains: ['okta-co.example'],
          insecure: true,
        },
        'test',
      ),
      oidcConnectionOf(
        {
          name: 'entra',
          kind: 'oidc',
          issuer: entraOidc.issuer,
          clientId: entraOidc.clientId,
          clientSecret: '${W3_ENTRA_OIDC_SECRET}',
          domains: ['entra-co.example'],
          insecure: true,
        },
        'test',
      ),
    ];
    const directories: ScimDirectoryConfig[] = [
      scimDir({ name: 'okta-dir', tokens: ['${W3_OKTA_SCIM_TOKEN}'], provider: 'okta', roles: { manager: ['Okta Managers'] } }),
      scimDir({ name: 'entra-dir', tokens: ['${W3_ENTRA_SCIM_TOKEN}'], provider: 'entra', roles: { auditor: ['Entra Auditors'] } }),
    ];

    console.log = () => {};
    (await createAppAuth(loaded, { baseURL: origin, trustedOrigins: [origin], identity })).close();
    provisionSqliteApiTokenStore(authDbPath, {
      appId: loaded.app.id,
      storeId: randomUUID(),
      exclusions: [captureAuthStoreExclusion(businessDb)],
    });
    host.auth = await createAppAuth(loaded, { baseURL: origin, trustedOrigins: [origin], identity, scim: directories });
    authDb = new DatabaseSync(authDbPath);
  });

  after(async () => {
    console.log = savedLog;
    authDb?.close();
    server?.close();
    server?.closeAllConnections();
    host.auth?.close();
    await oktaOidc?.close();
    await entraOidc?.close();
    for (const k of envKeys) delete process.env[k];
    rmSync(tmp, { recursive: true, force: true });
  });

  const scimCall = async (path: string, init: { method?: string; body?: unknown; token: string }) => {
    const res = await fetch(`${origin}/api/auth/scim/v2${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        authorization: `Bearer ${init.token}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/scim+json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* non-JSON */
    }
    return { status: res.status, json, text };
  };

  test('Okta group sync (create + PATCH add/remove) and in-domain vs out-of-domain email update', async () => {
    const alice = await scimCall('/Users', {
      token: OKTA_TOKEN,
      body: {
        schemas: [SCIM_USER],
        externalId: 'okta-alice-1',
        userName: 'alice@okta-co.example',
        active: true,
        emails: [{ primary: true, type: 'work', value: 'alice@okta-co.example' }],
        name: { givenName: 'Alice', familyName: 'Okta' },
      },
    });
    assert.equal(alice.status, 201, alice.text);
    const aliceScimId = String(alice.json.id);

    // Okta creates group and adds Alice -> grants `manager` role
    const grp = await scimCall('/Groups', {
      token: OKTA_TOKEN,
      body: { schemas: [SCIM_GROUP], displayName: 'Okta Managers', members: [{ value: aliceScimId }] },
    });
    assert.equal(grp.status, 201, grp.text);
    const groupId = String(grp.json.id);

    const readUser = (email: string) =>
      authDb.prepare('SELECT id, email, role, banned, banReason FROM "user" WHERE email = ?').get(email) as
        | { id: string; email: string; role: string; banned: number; banReason: string | null }
        | undefined;
    assert.match(readUser('alice@okta-co.example')?.role ?? '', /\bmanager\b/);

    // Okta PATCH removes Alice from group -> strips `manager` role
    const removeMember = await scimCall(`/Groups/${groupId}`, {
      token: OKTA_TOKEN,
      method: 'PATCH',
      body: {
        schemas: [SCIM_PATCH],
        Operations: [{ op: 'remove', path: `members[value eq "${aliceScimId}"]` }],
      },
    });
    assert.equal(removeMember.status, 200, removeMember.text);
    assert.doesNotMatch(readUser('alice@okta-co.example')?.role ?? '', /\bmanager\b/);

    // Email update within okta-co.example succeeds
    const okEmailUpdate = await scimCall(`/Users/${aliceScimId}`, {
      token: OKTA_TOKEN,
      method: 'PATCH',
      body: {
        schemas: [SCIM_PATCH],
        Operations: [
          { op: 'replace', path: 'userName', value: 'alice.renamed@okta-co.example' },
          { op: 'replace', path: 'emails[type eq "work"].value', value: 'alice.renamed@okta-co.example' },
        ],
      },
    });
    assert.equal(okEmailUpdate.status, 200, okEmailUpdate.text);
    assert.ok(readUser('alice.renamed@okta-co.example'));

    // Cross-domain email update is refused with 409
    const badEmailUpdate = await scimCall(`/Users/${aliceScimId}`, {
      token: OKTA_TOKEN,
      method: 'PATCH',
      body: {
        schemas: [SCIM_PATCH],
        Operations: [{ op: 'replace', path: 'emails[type eq "work"].value', value: 'alice@attacker.example' }],
      },
    });
    assert.equal(badEmailUpdate.status, 409);
  });

  test('Entra legacy group schema + leaver suspension (ban + session & API token revocation) + reactivation', async () => {
    const bob = await scimCall('/Users', {
      token: ENTRA_TOKEN,
      body: {
        schemas: [SCIM_USER, 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'],
        externalId: 'entra-bob-1',
        userName: 'bob@entra-co.example',
        active: true,
        emails: [{ primary: true, type: 'work', value: 'bob@entra-co.example' }],
        displayName: 'Bob Entra',
      },
    });
    assert.equal(bob.status, 201, bob.text);
    const bobScimId = String(bob.json.id);

    // Entra legacy group schema grants `auditor` role
    const grp = await scimCall('/Groups', {
      token: ENTRA_TOKEN,
      body: { schemas: [SCIM_GROUP, ENTRA_LEGACY_GROUP], displayName: 'Entra Auditors', members: [{ value: bobScimId }] },
    });
    assert.equal(grp.status, 201, grp.text);

    const bobRow = () =>
      authDb.prepare('SELECT id, role, banned, banReason FROM "user" WHERE email = ?').get('bob@entra-co.example') as {
        id: string;
        role: string;
        banned: number;
        banReason: string | null;
      };
    assert.match(bobRow().role, /\bauditor\b/);

    // Seed an active session and an API token for Bob to verify leaver revocation
    const now = Date.now() - 1000;
    const bobAccountId = bobRow().id;
    authDb
      .prepare('INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)')
      .run('sess_bob', now + 3_600_000, 'tok_sess_bob', now, now, bobAccountId);
    const tokenId = randomUUID();
    authDb
      .prepare(
        `INSERT INTO "${SQLITE_API_TOKEN_TABLES.token}" (token_id, app_id, subject_kind, subject_id, label, roles_json, created_at, created_by, expires_at, format, digest, version)
         VALUES (?, ?, 'account', ?, 'cli', '["viewer"]', ?, ?, ?, 'twa1', ?, '1')`,
      )
      .run(tokenId, loaded.app.id, bobAccountId, now, bobAccountId, now + 3_600_000, 'a'.repeat(64));

    // Entra leaver suspension (active: false)
    const suspend = await scimCall(`/Users/${bobScimId}`, {
      token: ENTRA_TOKEN,
      method: 'PATCH',
      body: { schemas: [SCIM_PATCH], Operations: [{ op: 'replace', value: { active: false } }] },
    });
    assert.equal(suspend.status, 200, suspend.text);
    assert.equal(bobRow().banned, 1);
    assert.match(bobRow().banReason ?? '', /^mistri:scim:entra-dir/);
    assert.equal(authDb.prepare('SELECT COUNT(*) AS n FROM "session" WHERE userId = ?').get(bobAccountId)?.n, 0);
    const revokedToken = authDb.prepare(`SELECT revoked_at FROM "${SQLITE_API_TOKEN_TABLES.token}" WHERE token_id = ?`).get(tokenId) as {
      revoked_at: number | null;
    };
    assert.ok(revokedToken.revoked_at !== null, 'Leaver suspension must revoke API tokens');

    // Reactivation lifts SCIM ban, but previously revoked API token stays permanently revoked
    const reactivate = await scimCall(`/Users/${bobScimId}`, {
      token: ENTRA_TOKEN,
      method: 'PATCH',
      body: { schemas: [SCIM_PATCH], Operations: [{ op: 'replace', value: { active: true } }] },
    });
    assert.equal(reactivate.status, 200, reactivate.text);
    assert.equal(bobRow().banned, 0);
    const stillRevoked = authDb.prepare(`SELECT revoked_at FROM "${SQLITE_API_TOKEN_TABLES.token}" WHERE token_id = ?`).get(tokenId) as {
      revoked_at: number | null;
    };
    assert.ok(stillRevoked.revoked_at !== null, 'Revoked token must never be un-revoked on reactivation');
  });

  test('Tenant SCIM directory maps group roles to tenant memberships without mutating global account', async (t) => {
    const tenantOidc = await startMockOidc({ clientId: 'w3-north', path: '/w3-north' });
    process.env.W3_NORTH_OIDC_SECRET = tenantOidc.clientSecret;
    process.env.W3_NORTH_SCIM_TOKEN = ENTRA_TOKEN;
    t.after(async () => {
      await tenantOidc.close();
      delete process.env.W3_NORTH_OIDC_SECRET;
      delete process.env.W3_NORTH_SCIM_TOKEN;
    });

    const fixture = await tenantSupportFixture(t, 'sqlite', {
      manifest: (raw) => {
        (raw.auth as Record<string, unknown>).providers = ['email', 'oidc:*'];
      },
      identity: [
        oidcConnectionOf(
          {
            name: 'north-sso',
            kind: 'oidc',
            issuer: tenantOidc.issuer,
            clientId: tenantOidc.clientId,
            clientSecret: '${W3_NORTH_OIDC_SECRET}',
            tenant: 'north',
            domains: ['north-w3.example'],
            insecure: true,
          },
          'test',
        ),
      ],
      scim: [
        scimDir({
          name: 'north-w3-dir',
          tokens: ['${W3_NORTH_SCIM_TOKEN}'],
          provider: 'north-sso',
          roles: { dealer_staff: ['North Crew'] },
        }),
      ],
      tenantPolicy: {
        administration: {
          id: 'dealer-management',
          version: 'v1',
          maxMembershipLifetimeMs: 3_600_000,
          operators: [{ accountId: 'nobody', tenants: ['north'], operations: ['setTenantStatus'], roles: [] }],
        },
      },
    });

    const tCall = async (path: string, init: { method?: string; body?: unknown } = {}) => {
      const res = await fetch(`${fixture.origin}/api/auth/scim/v2${path}`, {
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: {
          authorization: `Bearer ${ENTRA_TOKEN}`,
          ...(init.body === undefined ? {} : { 'content-type': 'application/scim+json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      const text = await res.text();
      return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
    };

    const userRes = await tCall('/Users', {
      body: {
        schemas: [SCIM_USER],
        externalId: 'north-dana',
        userName: 'dana@north-w3.example',
        active: true,
        emails: [{ primary: true, type: 'work', value: 'dana@north-w3.example' }],
        name: { givenName: 'Dana', familyName: 'North' },
      },
    });
    assert.equal(userRes.status, 201, userRes.text);

    const groupRes = await tCall('/Groups', {
      body: { schemas: [SCIM_GROUP], displayName: 'North Crew', members: [{ value: userRes.json.id }] },
    });
    assert.equal(groupRes.status, 201, groupRes.text);

    const globalAccount = fixture.authDb().prepare('SELECT id, banned, role FROM "user" WHERE email = ?').get('dana@north-w3.example') as {
      id: string;
      banned: number;
      role: string | null;
    };
    const memberships = await fixture.rows(
      `SELECT tenant_id, status, roles_json FROM "${TENANT_TABLES.membership}" WHERE account_id = ? AND kind = 'member'`,
      [globalAccount.id],
    );
    assert.equal(memberships.length, 1);
    assert.equal(memberships[0]!.tenant_id, 'north');
    assert.equal(memberships[0]!.status, 'active');
    assert.equal(memberships[0]!.roles_json, '["dealer_staff"]');
    assert.equal(globalAccount.banned, 0);
  });
});

/* ========================================================================= *
 * 2. Cloud Run & AWS ECS Fargate Dry-Run Plan + Rollout + Rollback Tests    *
 * ========================================================================= */
function createFakeDeployRunner(
  execImpl: (cmd: string, args: string[], opts: ExecOptions) => Promise<Exec>,
  httpImpl?: DeployRunner['http'],
): { runner: DeployRunner; calls: Array<{ cmd: string; args: string[] }>; logs: string[] } {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const logs: string[] = [];
  let clock = 1_700_000_000_000;
  const runner: DeployRunner = {
    say: (line) => logs.push(line),
    confirm: async () => true,
    wrangler: async () => ({ code: 0, stdout: '', stderr: '' }),
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args: [...args] });
      return execImpl(cmd, args, opts);
    },
    http:
      httpImpl ??
      (async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'ok', deploy: 'dep_001', build: 'bld_001' }),
      })),
    hook: async () => 0,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    newId: () => 'dep_001',
    env: () => undefined,
    git: async () => ({ sha: 'abcdef1234567890', dirty: false }),
    operator: () => 'ci@mistri.dev',
    check: async () => ({ problems: [], connections: [] }),
    build: async () => ({ buildId: 'bld_001', out: 'dist' }),
    migrations: { pending: async () => ({ files: [], problems: [] }), up: async () => [] },
    ledger: async () => {
      throw new Error('unused in target adapter unit test');
    },
  };
  return { runner, calls, logs };
}

function baseDeployFlags(dir: string, target: 'cloudrun' | 'ecs'): DeployFlags {
  return {
    dir,
    target,
    dryRun: true,
    yes: true,
    allowContract: false,
    allowDirty: false,
    verbose: false,
    roll: false,
    rollTimeoutMs: 60_000,
    restartTokenEnv: 'MISTRI_RESTART_TOKEN',
  };
}

describe('Wave 3.2 — Cloud Run & AWS ECS Fargate dry-run plan + rollout + rollback contracts', () => {
  test('Cloud Run: initFiles invariants, dry-run checkPlan (pass + refusals), push, roll, and traffic rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w3-cr-'));
    try {
      const files = cloudrunAdapter.initFiles({
        dir,
        app: './apps/demo',
        appName: 'Demo App',
        configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
        sourceTexts: [],
        force: false,
      });
      for (const f of files) writeFileSync(f.path, f.content, 'utf8');

      // Scaffolded spec should fail checkPlan because of YOUR_GCP_PROJECT_ID placeholder
      const deployConfig = JSON.parse(readFileSync(join(dir, 'mistri-deploy.json'), 'utf8')) as DeployConfig;
      deployConfig.secrets = ['DATABASE_URL', 'BETTER_AUTH_SECRET'];

      const { runner: badRunner } = createFakeDeployRunner(async () => ({
        code: 0,
        stdout: JSON.stringify([{ name: 'projects/p/secrets/DATABASE_URL' }]),
        stderr: '',
      }));
      const badCheck = await cloudrunAdapter.checkPlan(
        badRunner,
        cloudrunAdapter.describe(dir),
        deployConfig,
        baseDeployFlags(dir, 'cloudrun'),
      );
      assert.ok(badCheck.refusals.some((r) => r.includes('YOUR_GCP_PROJECT_ID')));
      assert.ok(badCheck.refusals.some((r) => r.includes('BETTER_AUTH_SECRET')));

      // Configure valid Cloud Run spec & verify dry-run checkPlan passes with 0 refusals
      const specPath = join(dir, 'cloudrun.json');
      const spec = JSON.parse(readFileSync(specPath, 'utf8')) as Record<string, unknown>;
      spec.project = 'mistri-prod-123';
      spec.image = 'us-central1-docker.pkg.dev/mistri-prod-123/mistri/demo-app';
      spec.url = 'https://demo.mistri.example';
      writeFileSync(specPath, JSON.stringify(spec, null, 2));

      const { runner, calls } = createFakeDeployRunner(async (cmd, args) => {
        if (cmd === 'gcloud' && args[0] === 'secrets') {
          return {
            code: 0,
            stdout: JSON.stringify([
              { name: 'projects/mistri-prod-123/secrets/DATABASE_URL' },
              { name: 'projects/mistri-prod-123/secrets/BETTER_AUTH_SECRET' },
            ]),
            stderr: '',
          };
        }
        if (cmd === 'docker') return { code: 0, stdout: 'pushed', stderr: '' };
        if (cmd === 'gcloud' && args[0] === 'run' && args[1] === 'deploy') {
          return { code: 0, stdout: JSON.stringify({ status: { latestCreatedRevisionName: 'demo-app-00002-xyz' } }), stderr: '' };
        }
        if (cmd === 'gcloud' && args[0] === 'run' && args[1] === 'revisions' && args[2] === 'describe') {
          return { code: 0, stdout: JSON.stringify({ status: { conditions: [{ type: 'Ready', status: 'True' }] } }), stderr: '' };
        }
        if (cmd === 'gcloud' && args[0] === 'run' && args[1] === 'services' && args[2] === 'update-traffic') {
          return { code: 0, stdout: '{}', stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      });

      const descriptor = cloudrunAdapter.describe(dir);
      const flags = baseDeployFlags(dir, 'cloudrun');
      const okCheck = await cloudrunAdapter.checkPlan(runner, descriptor, deployConfig, flags);
      assert.deepEqual(okCheck.refusals, []);
      assert.deepEqual(okCheck.secrets.present, ['DATABASE_URL', 'BETTER_AUTH_SECRET']);

      // Push + roll + rollback contract
      const pushed = await cloudrunAdapter.push(runner, descriptor, deployConfig, flags, {
        deployId: 'dep_001',
        buildId: 'bld_001',
        gitSha: 'abcdef1234567890',
      });
      assert.equal(pushed.ok, true);
      assert.equal(pushed.version, 'demo-app-00002-xyz');

      const rolled = await cloudrunAdapter.roll(runner, descriptor, { deployId: 'dep_001', buildId: 'bld_001' }, flags, {
        restart: false,
        timeoutMs: 30_000,
      });
      assert.equal(rolled.ok, true);

      const prevRow: DeployRow = {
        id: 'dep_000',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        operator: 'ci',
        gitSha: '0000000',
        buildId: 'bld_000',
        workerVersion: 'demo-app-00001-abc',
        migrations: [],
        contract: false,
        result: 'ok',
        rollbackOf: null,
        note: null,
      };
      const rb = await cloudrunAdapter.rollback(runner, descriptor, prevRow, flags);
      assert.equal(rb.ok, true);
      const trafficCall = calls.find((c) => c.cmd === 'gcloud' && c.args.includes('update-traffic'));
      assert.ok(trafficCall, 'rollback must invoke gcloud run services update-traffic');
      assert.ok(trafficCall.args.includes('demo-app-00001-abc=100'));

      // Refusal invariant: minInstances: 0 or drain + grace >= 10s
      spec.minInstances = 0;
      (spec.vars as Record<string, string>).MISTRI_SHUTDOWN_GRACE = '10';
      writeFileSync(specPath, JSON.stringify(spec, null, 2));
      const badInv = await cloudrunAdapter.checkPlan(runner, cloudrunAdapter.describe(dir), deployConfig, flags);
      assert.ok(badInv.refusals.some((r) => r.includes('minInstances')));
      assert.ok(badInv.refusals.some((r) => r.includes('SIGKILL 10s')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AWS ECS Fargate: initFiles invariants, dry-run checkPlan (pass + sizing/timeout refusals), push, roll, circuit breaker & rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w3-ecs-'));
    try {
      const files = ecsAdapter.initFiles({
        dir,
        app: './apps/demo',
        appName: 'Demo App',
        configText: JSON.stringify({ connections: [{ name: 'db', url: '${DATABASE_URL}' }] }),
        sourceTexts: [],
        force: false,
      });
      for (const f of files) writeFileSync(f.path, f.content, 'utf8');

      const deployConfig = JSON.parse(readFileSync(join(dir, 'mistri-deploy.json'), 'utf8')) as DeployConfig;
      deployConfig.secrets = ['DATABASE_URL', 'BETTER_AUTH_SECRET'];

      const specPath = join(dir, 'ecs.json');
      const spec = JSON.parse(readFileSync(specPath, 'utf8')) as Record<string, unknown>;
      spec.image = '123456789012.dkr.ecr.us-east-1.amazonaws.com/demo-app';
      spec.executionRoleArn = 'arn:aws:iam::123456789012:role/ecsTaskExecutionRole';
      spec.taskRoleArn = 'arn:aws:iam::123456789012:role/demo-app-task-role';
      spec.url = 'https://demo.mistri.example';
      writeFileSync(specPath, JSON.stringify(spec, null, 2));

      let describeRolloutState: 'COMPLETED' | 'FAILED' = 'COMPLETED';
      const { runner, calls } = createFakeDeployRunner(async (cmd, args) => {
        if (cmd === 'aws' && args[0] === 'secretsmanager') {
          return {
            code: 0,
            stdout: JSON.stringify({
              SecretList: [
                { Name: 'demo-app/DATABASE_URL', ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:demo-app/DATABASE_URL-abc' },
                {
                  Name: 'demo-app/BETTER_AUTH_SECRET',
                  ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:demo-app/BETTER_AUTH_SECRET-xyz',
                },
              ],
            }),
            stderr: '',
          };
        }
        if (cmd === 'aws' && args[0] === 'ecr') return { code: 0, stdout: 'ecr-pass', stderr: '' };
        if (cmd === 'docker') return { code: 0, stdout: 'ok', stderr: '' };
        if (cmd === 'aws' && args[0] === 'ecs' && args[1] === 'register-task-definition') {
          return {
            code: 0,
            stdout: JSON.stringify({
              taskDefinition: { taskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:2' },
            }),
            stderr: '',
          };
        }
        if (cmd === 'aws' && args[0] === 'ecs' && args[1] === 'update-service') {
          return { code: 0, stdout: '{}', stderr: '' };
        }
        if (cmd === 'aws' && args[0] === 'ecs' && args[1] === 'describe-services') {
          return {
            code: 0,
            stdout: JSON.stringify({
              services: [
                {
                  deployments: [
                    {
                      status: 'PRIMARY',
                      rolloutState: describeRolloutState,
                      rolloutStateReason:
                        describeRolloutState === 'FAILED' ? 'ECS deployment circuit breaker: tasks failed to start.' : 'ok',
                      runningCount: 1,
                      desiredCount: 1,
                    },
                  ],
                },
              ],
            }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      });

      const descriptor = ecsAdapter.describe(dir);
      const flags = baseDeployFlags(dir, 'ecs');
      const okCheck = await ecsAdapter.checkPlan(runner, descriptor, deployConfig, flags);
      assert.deepEqual(okCheck.refusals, []);
      assert.deepEqual(okCheck.secrets.present, ['DATABASE_URL', 'BETTER_AUTH_SECRET']);

      const pushed = await ecsAdapter.push(runner, descriptor, deployConfig, flags, {
        deployId: 'dep_001',
        buildId: 'bld_001',
        gitSha: 'abcdef1234567890',
      });
      assert.equal(pushed.ok, true);
      assert.equal(pushed.version, 'arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:2');

      const rolled = await ecsAdapter.roll(runner, descriptor, { deployId: 'dep_001', buildId: 'bld_001' }, flags, {
        restart: false,
        timeoutMs: 30_000,
      });
      assert.equal(rolled.ok, true);

      // Circuit breaker fast-fail contract
      describeRolloutState = 'FAILED';
      const failedRoll = await ecsAdapter.roll(runner, descriptor, { deployId: 'dep_001', buildId: 'bld_001' }, flags, {
        restart: false,
        timeoutMs: 30_000,
      });
      assert.equal(failedRoll.ok, false);
      assert.match(failedRoll.saw ?? '', /FAILED|circuit breaker/i);

      // Rollback contract invokes aws ecs update-service --task-definition <prev-arn>
      const prevRow: DeployRow = {
        id: 'dep_000',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        operator: 'ci',
        gitSha: '0000000',
        buildId: 'bld_000',
        workerVersion: 'arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:1',
        migrations: [],
        contract: false,
        result: 'ok',
        rollbackOf: null,
        note: null,
      };
      const rb = await ecsAdapter.rollback(runner, descriptor, prevRow, flags);
      assert.equal(rb.ok, true);
      const rbCall = calls.filter((c) => c.cmd === 'aws' && c.args.includes('update-service')).pop();
      assert.ok(rbCall?.args.includes('arn:aws:ecs:us-east-1:123456789012:task-definition/demo-app:1'));

      // Invalid Fargate CPU/memory combination & stopTimeout < drain + grace refused
      spec.cpu = '256';
      spec.memory = '8192';
      spec.stopTimeout = 15;
      writeFileSync(specPath, JSON.stringify(spec, null, 2));
      const badSizing = await ecsAdapter.checkPlan(runner, ecsAdapter.describe(dir), deployConfig, flags);
      assert.ok(badSizing.refusals.some((r) => r.includes('Fargate size combination')));
      assert.ok(badSizing.refusals.some((r) => r.includes('stopTimeout')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ========================================================================= *
 * 3. SQLite FlagStore + OpenFeature Parity & Welch/mSPRT Experiment Stats   *
 * ========================================================================= */
describe('Wave 3.3 — SQLite + OpenFeature flag parity & Welch/mSPRT experiment statistics', () => {
  test('SQLite FlagStore overrides evaluate identically via ctx.flags.get and OpenFeature provider', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-w3-flags-'));
    try {
      const dbPath = join(dir, 'flags.db');
      const binding = { suiteId: 'suite-1', deploymentId: 'dep-1' };
      const scope: FlagScope = { appId: 'shop', environment: 'prod', tenantId: 'acme' };
      const catalog = normalizeFlagCatalog({
        roles: ['beta'],
        audiences: {
          beta_testers: { roles: ['beta'] },
        },
        flags: {
          new_checkout: { type: 'boolean', owner: 'checkout', default: false, safeValue: false, tenantManaged: true },
          banner_variant: {
            type: 'string',
            owner: 'growth',
            default: 'control',
            variants: ['control', 'urgent', 'minimal'],
            safeValue: 'control',
            tenantManaged: true,
          },
          discount_pct: { type: 'number', owner: 'pricing', default: 0, variants: [0, 10, 20], safeValue: 0, tenantManaged: true },
          ui_theme: {
            type: 'object',
            owner: 'design',
            default: { density: 'compact' },
            safeValue: { density: 'compact' },
            tenantManaged: true,
          },
        },
      });

      await provisionSqliteFlagStore({ url: dbPath, binding });
      const store = await openSqliteFlagStore({ url: dbPath, binding });
      try {
        // Set targeting rule, rollout/experiment, kill switch, and object override
        const m1 = await store.mutate(
          {
            scope,
            catalog,
            expectedRevision: 0,
            flagId: 'new_checkout',
            operation: 'set',
            actorId: 'admin-1',
            reason: 'Enable for beta testers',
            override: { rules: [{ audiences: ['beta_testers'], value: true }], value: false },
          },
          () => {},
        );
        assert.equal(m1.revision, 1);

        const m2 = await store.mutate(
          {
            scope,
            catalog,
            expectedRevision: 1,
            flagId: 'banner_variant',
            operation: 'set',
            actorId: 'admin-1',
            reason: 'Run 50/50 experiment',
            override: {
              experiment: {
                version: 'exp-v1',
                weights: [
                  { value: 'control', weight: 50 },
                  { value: 'urgent', weight: 50 },
                  { value: 'minimal', weight: 0 },
                ],
              },
            },
          },
          () => {},
        );
        assert.equal(m2.revision, 2);

        const m3 = await store.mutate(
          {
            scope,
            catalog,
            expectedRevision: 2,
            flagId: 'discount_pct',
            operation: 'kill',
            actorId: 'admin-1',
            reason: 'Emergency kill switch',
          },
          () => {},
        );
        assert.equal(m3.revision, 3);

        const m4 = await store.mutate(
          {
            scope,
            catalog,
            expectedRevision: 3,
            flagId: 'ui_theme',
            operation: 'set',
            actorId: 'admin-1',
            reason: 'Cozy theme override',
            override: { value: { density: 'cozy' } },
          },
          () => {},
        );
        assert.equal(m4.revision, 4);

        const persisted = await store.read(scope, catalog);
        assert.equal(persisted.revision, 4);

        const snapshot = createFlagEvaluator({
          catalog,
          scope,
          snapshot: persisted,
          context: { tenantId: 'acme', roles: ['beta'], identity: { kind: 'subject', id: 'user-42' } },
        });

        const reader = createCommandFlags(catalog, snapshot);
        const provider = createOpenFeatureProvider();

        // Outside command context -> INVALID_CONTEXT error with default value
        const outside = await provider.resolveBooleanEvaluation('new_checkout', false);
        assert.equal(outside.reason, 'ERROR');
        assert.equal(outside.errorCode, 'INVALID_CONTEXT');

        // Inside command execution -> exact parity between ctx.flags.get and OpenFeature across all 4 types
        await executeWithCommandFlags(reader, undefined, async (flags) => {
          const ofBool = await provider.resolveBooleanEvaluation('new_checkout', false);
          assert.equal(ofBool.value, flags.get('new_checkout'));
          assert.equal(ofBool.value, true);
          assert.equal(ofBool.reason, 'TARGETING_MATCH');

          const ofStr = await provider.resolveStringEvaluation('banner_variant', 'control');
          assert.equal(ofStr.value, flags.get('banner_variant'));
          assert.equal(ofStr.reason, 'SPLIT');
          assert.ok(ofStr.variant === '0' || ofStr.variant === '1');

          const ofNum = await provider.resolveNumberEvaluation('discount_pct', 10);
          assert.equal(ofNum.value, flags.get('discount_pct'));
          assert.equal(ofNum.value, 0);
          assert.equal(ofNum.reason, 'DISABLED');

          const ofObj = await provider.resolveObjectEvaluation('ui_theme', { density: 'compact' });
          assert.deepEqual(ofObj.value, flags.get('ui_theme'));
          assert.deepEqual(ofObj.value, { density: 'cozy' });
          assert.equal(ofObj.reason, 'DEFAULT');

          // Type mismatch & unknown flag
          const mismatch = await provider.resolveNumberEvaluation('new_checkout', 99);
          assert.equal(mismatch.errorCode, 'TYPE_MISMATCH');
          assert.equal(mismatch.value, 99);

          const missing = await provider.resolveBooleanEvaluation('does_not_exist', true);
          assert.equal(missing.errorCode, 'FLAG_NOT_FOUND');
          assert.equal(missing.value, true);
        });

        // resolveOutsideCommand fallback for SSR / background jobs
        const fallbackProvider = createOpenFeatureProvider({
          resolveOutsideCommand: (flagKey) => {
            const ev = snapshot.evaluate(flagKey);
            return {
              status: 'ok',
              type: catalog.flags[flagKey]!.type,
              value: ev.value,
              reason: ev.reason,
              ...(ev.variant !== undefined ? { variant: String(ev.variant) } : {}),
            };
          },
        });
        const ssrEval = await fallbackProvider.resolveBooleanEvaluation('new_checkout', false);
        assert.equal(ssrEval.value, true);
        assert.equal(ssrEval.reason, 'TARGETING_MATCH');
      } finally {
        await store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Welch continuous revenue stats, mSPRT always-valid sequential test, and fixed-horizon SRM + guardrails', () => {
    // 1. Welch two-sample test for continuous / revenue metrics
    const positive = computeContinuousMetricStatistics(
      { n: 1000, mean: 54.2, variance: 400 },
      { n: 1000, mean: 50.0, variance: 380 },
      { alpha: 0.05, familySize: 2 },
    );
    assert.equal(positive.significance, 'positive');
    assert.ok(positive.difference > 4);
    assert.ok(positive.pValue < 0.001);
    assert.ok(positive.interval.lower > 0);
    assert.ok(positive.degreesOfFreedom > 1900);

    const negative = computeContinuousMetricStatistics({ n: 800, mean: 42.0, variance: 250 }, { n: 800, mean: 48.0, variance: 250 });
    assert.equal(negative.significance, 'negative');
    assert.ok(negative.interval.upper < 0);

    const insufficient = computeContinuousMetricStatistics({ n: 1, mean: 100, variance: 0 }, { n: 50, mean: 50, variance: 10 });
    assert.equal(insufficient.significance, 'insufficient');

    // 2. mSPRT always-valid sequential peeking
    const aaNull = computeSequentialMSprt({ converted: 502, total: 5000 }, { converted: 500, total: 5000 }, { tau: 0.01, alpha: 0.05 });
    assert.equal(aaNull.decision, 'continue');
    assert.ok(aaNull.alwaysValidPValue > 0.05);

    const seqWin = computeSequentialMSprt({ converted: 720, total: 5000 }, { converted: 500, total: 5000 }, { tau: 0.01, alpha: 0.05 });
    assert.equal(seqWin.decision, 'positive');
    assert.ok(seqWin.alwaysValidPValue <= 0.05);
    assert.ok(seqWin.likelihoodRatio >= 20);

    const seqLoss = computeSequentialMSprt({ converted: 350, total: 5000 }, { converted: 500, total: 5000 }, { tau: 0.01, alpha: 0.05 });
    assert.equal(seqLoss.decision, 'negative');
    assert.ok(seqLoss.alwaysValidPValue <= 0.05);

    const seqEmpty = computeSequentialMSprt({ converted: 0, total: 0 }, { converted: 10, total: 100 });
    assert.equal(seqEmpty.decision, 'insufficient');

    // 3. Fixed-horizon binary experiment with SRM check + Wilson/Newcombe/Holm + guardrails
    const finalOk = computeExperimentStatistics({
      epochId: 'ep-1',
      evidenceRevision: 1,
      control: 'control',
      startsAtMs: 1_000,
      endsAtMs: 10_000,
      conversionWindowMs: 2_000,
      deliveryGraceMs: 1_000,
      nowMs: 15_000,
      completeness: { pending: 0, failed: 0, incomplete: 0 },
      guardrails: [{ id: 'error_rate', maxIncrease: 0.01 }],
      arms: [
        { id: 'control', weight: 50, exposed: 5000, mature: 5000, immature: 0, primary: 500, guardrails: [50] },
        { id: 'treatment', weight: 50, exposed: 5020, mature: 5020, immature: 0, primary: 650, guardrails: [52] },
      ],
    });
    assert.equal(finalOk.status, 'final-evidence');
    assert.equal(finalOk.srm.status, 'clear');
    assert.equal(finalOk.comparisons[0]!.significance, 'positive');
    assert.equal(finalOk.comparisons[1]!.guardrail, 'safe');

    // SRM mismatch blocks final decision
    const srmBlocked = computeExperimentStatistics({
      epochId: 'ep-2',
      evidenceRevision: 1,
      control: 'control',
      startsAtMs: 1_000,
      endsAtMs: 10_000,
      conversionWindowMs: 2_000,
      deliveryGraceMs: 1_000,
      nowMs: 15_000,
      completeness: { pending: 0, failed: 0, incomplete: 0 },
      guardrails: [],
      arms: [
        { id: 'control', weight: 50, exposed: 6000, mature: 6000, immature: 0, primary: 600, guardrails: [] },
        { id: 'treatment', weight: 50, exposed: 4000, mature: 4000, immature: 0, primary: 500, guardrails: [] },
      ],
    });
    assert.equal(srmBlocked.status, 'final-blocked');
    assert.equal(srmBlocked.srm.status, 'mismatch');
    assert.ok(srmBlocked.blockers.includes('srm-mismatch'));
  });
});
