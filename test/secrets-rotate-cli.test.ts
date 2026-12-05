/**
 * Tests for `mistri secrets rotate`, `rotateIntegrationSecrets({ dryRun })`, and
 * `rotateDelegatedTokens` across SQLite (and PostgreSQL when `TABLEWALK_TEST_PG` is set).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PgConnectionManager } from '@mistriwork/engine/adapters/postgresPool.js';
import { openIntegrationStore, provisionSqliteIntegrations } from '../packages/mistri/src/adapters/integrations/integrationStore.js';
import { migratePostgresAuthStore } from '../packages/mistri/src/adapters/auth/postgresAuthStore.js';
import {
  DELEGATED_TOKEN_IDENTIFIER_PREFIX,
  createDelegatedTokenStore,
  tokenRowId,
  type DelegatedTokenAdapter,
} from '../packages/mistri/src/server/auth/delegatedTokens.js';
import { sealSecretWithEnv, openSecretForRotation } from '../packages/mistri/src/server/integrations/integrationSecrets.js';
import { rotateDelegatedTokens, rotateIntegrationSecrets } from '../packages/mistri/src/server/maintenance.js';
import { runSecretsCommand } from '../packages/mistri/src/server/cli/secretsCommand.js';
import { liveSkip } from './live.js';
import { LIVE, scratch } from './support/storeLayouts.js';

const pgSkip = liveSkip('postgres', LIVE);

const KEY_A = 'secret-key-alpha-32-bytes-minimum-1111';
const KEY_B = 'secret-key-bravo-32-bytes-minimum-2222';
const KEY_C = 'secret-key-charlie-32-bytes-min---3333';

function sqliteAuthDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(
    'CREATE TABLE IF NOT EXISTS "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null)',
  );
  return db;
}

function sqliteDelegatedAdapter(db: DatabaseSync): DelegatedTokenAdapter {
  return {
    async create({ data }) {
      const row = data as Record<string, unknown>;
      db.prepare(
        'INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        String(row.id),
        String(row.identifier),
        String(row.value),
        row.expiresAt instanceof Date ? row.expiresAt.toISOString() : String(row.expiresAt),
        row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
        row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
      );
      return data;
    },
    async findOne<T>({ where }: { model: string; where: Array<{ field: string; value: unknown }> }): Promise<T | null> {
      const id = where.find((w) => w.field === 'id')?.value;
      const row = db.prepare('SELECT * FROM "verification" WHERE "id" = ?').get(String(id));
      return (row ?? null) as T | null;
    },
    async findMany<T>({ where }: { model: string; where: Array<{ field: string; value: unknown }> }): Promise<T[]> {
      const ident = where?.find((w) => w.field === 'identifier')?.value;
      return db.prepare('SELECT * FROM "verification" WHERE "identifier" = ?').all(String(ident)) as T[];
    },
    async delete({ where }) {
      const id = where.find((w) => w.field === 'id')?.value;
      db.prepare('DELETE FROM "verification" WHERE "id" = ?').run(String(id));
    },
    async deleteMany() {
      return 0;
    },
  };
}

describe('mistri secrets rotate and maintenance rotation helpers', () => {
  test('rotateIntegrationSecrets supports dryRun and re-seals under primary key', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-secrets-int-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'app.db');
    new DatabaseSync(dbPath).close();
    provisionSqliteIntegrations(dbPath);
    const place = { app: 'ops', tenant: '', integration: 'stripe', name: 'apiKey' };
    const sealedA = sealSecretWithEnv(place, 'sk_live_123', { MISTRI_SECRETS_KEY: KEY_A });
    const store = await openIntegrationStore({ sqlite: dbPath });
    await store.saveSecret({ ...place, sealed: sealedA, at: Date.now(), savedBy: 'alice' });
    await store.close();

    const envRotate = { MISTRI_SECRETS_KEY: KEY_B, MISTRI_SECRETS_KEY_PREVIOUS: KEY_A };
    const dry = await rotateIntegrationSecrets({ sqlite: dbPath }, { app: 'ops', env: envRotate, dryRun: true });
    assert.deepEqual(dry, { scanned: 1, rotated: 1, alreadyCurrent: 0, unreadable: 0 });

    /* Dry-run must not mutate stored ciphertext. */
    const afterDry = await openIntegrationStore({ sqlite: dbPath });
    const [rowAfterDry] = await afterDry.allSecrets('ops');
    await afterDry.close();
    assert.equal(rowAfterDry.sealed, sealedA);
    assert.equal(rowAfterDry.savedBy, 'alice');

    /* Live rotation re-seals under KEY_B and stamps operator. */
    const live = await rotateIntegrationSecrets({ sqlite: dbPath }, { app: 'ops', env: envRotate, operator: 'ops-bot' });
    assert.deepEqual(live, { scanned: 1, rotated: 1, alreadyCurrent: 0, unreadable: 0 });

    const afterLive = await openIntegrationStore({ sqlite: dbPath });
    const [rowAfterLive] = await afterLive.allSecrets('ops');
    await afterLive.close();
    assert.notEqual(rowAfterLive.sealed, sealedA);
    assert.equal(rowAfterLive.savedBy, 'ops-bot');
    const opened = openSecretForRotation(place, rowAfterLive.sealed, { MISTRI_SECRETS_KEY: KEY_B });
    assert.deepEqual(opened, { value: 'sk_live_123', needsReseal: false });
  });

  test('rotateDelegatedTokens re-seals SQLite delegated OIDC tokens, skips other apps, and supports dryRun', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-secrets-oidc-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const authPath = join(dir, 'auth.db');
    const db = sqliteAuthDb(authPath);
    const adapter = sqliteDelegatedAdapter(db);

    const storeOpsA = createDelegatedTokenStore({
      appId: 'ops',
      adapter: async () => adapter,
      providers: new Map(),
      environment: { MISTRI_SECRETS_KEY: KEY_A },
    });
    const storeOpsB = createDelegatedTokenStore({
      appId: 'ops',
      adapter: async () => adapter,
      providers: new Map(),
      environment: { MISTRI_SECRETS_KEY: KEY_B },
    });
    const storeOtherA = createDelegatedTokenStore({
      appId: 'other-app',
      adapter: async () => adapter,
      providers: new Map(),
      environment: { MISTRI_SECRETS_KEY: KEY_A },
    });

    await storeOpsA.save('acct-1', {
      providerId: 'okta',
      accessToken: 'tok-from-key-a',
      refreshToken: 'ref-a',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      scopes: ['openid', 'profile'],
    });
    await storeOpsB.save('acct-2', {
      providerId: 'okta',
      accessToken: 'tok-from-key-b',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      scopes: ['openid'],
    });
    await storeOtherA.save('acct-3', {
      providerId: 'okta',
      accessToken: 'tok-other-app',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      scopes: ['openid'],
    });
    /* Unreadable row belonging to ops/okta sealed with unknown key C. */
    const storeOpsC = createDelegatedTokenStore({
      appId: 'ops',
      adapter: async () => adapter,
      providers: new Map(),
      environment: { MISTRI_SECRETS_KEY: KEY_C },
    });
    await storeOpsC.save('acct-bad', {
      providerId: 'okta',
      accessToken: 'tok-unreadable',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      scopes: ['openid'],
    });
    const beforeRow = db
      .prepare('SELECT value, expiresAt, createdAt FROM "verification" WHERE id = ?')
      .get(tokenRowId('ops', 'acct-1', 'okta')) as {
      value: string;
      expiresAt: string;
      createdAt: string;
    };
    const otherBefore = db.prepare('SELECT value FROM "verification" WHERE id = ?').get(tokenRowId('other-app', 'acct-3', 'okta')) as {
      value: string;
    };
    db.close();

    const envRotate = { MISTRI_SECRETS_KEY: KEY_B, MISTRI_SECRETS_KEY_PREVIOUS: KEY_A };
    const dry = await rotateDelegatedTokens({ sqlite: authPath }, { appId: 'ops', providers: ['okta'], env: envRotate, dryRun: true });
    assert.deepEqual(dry, { scanned: 3, rotated: 1, alreadyCurrent: 1, unreadable: 1 });

    const live = await rotateDelegatedTokens({ sqlite: authPath }, { appId: 'ops', providers: ['okta'], env: envRotate });
    assert.deepEqual(live, { scanned: 3, rotated: 1, alreadyCurrent: 1, unreadable: 1 });

    /* Verify acct-1 now opens with ONLY KEY_B (no PREVIOUS needed), expiresAt/createdAt preserved, and other-app untouched. */
    const checkDb = new DatabaseSync(authPath);
    t.after(() => checkDb.close());
    const afterRow = checkDb
      .prepare('SELECT value, expiresAt, createdAt FROM "verification" WHERE id = ?')
      .get(tokenRowId('ops', 'acct-1', 'okta')) as { value: string; expiresAt: string; createdAt: string };
    const otherAfter = checkDb.prepare('SELECT value FROM "verification" WHERE id = ?').get(tokenRowId('other-app', 'acct-3', 'okta')) as {
      value: string;
    };
    assert.notEqual(afterRow.value, beforeRow.value);
    assert.equal(afterRow.expiresAt, beforeRow.expiresAt);
    assert.equal(afterRow.createdAt, beforeRow.createdAt);
    assert.equal(otherAfter.value, otherBefore.value);

    const storeOpsBOnly = createDelegatedTokenStore({
      appId: 'ops',
      adapter: async () => sqliteDelegatedAdapter(checkDb),
      providers: new Map([['okta', { id: 'okta', refreshAccessToken: async () => null }]]),
      environment: { MISTRI_SECRETS_KEY: KEY_B },
    });
    assert.equal(await storeOpsBOnly.userAccessToken('acct-1', { provider: 'okta' }), 'tok-from-key-a');
    assert.equal(await storeOpsBOnly.userAccessToken('acct-2', { provider: 'okta' }), 'tok-from-key-b');

    /* Idempotent second run rotates 0. */
    const second = await rotateDelegatedTokens({ sqlite: authPath }, { appId: 'ops', providers: ['okta'], env: envRotate });
    assert.deepEqual(second, { scanned: 3, rotated: 0, alreadyCurrent: 2, unreadable: 1 });
  });

  test('mistri secrets rotate CLI handles help, errors, --dry-run, and live rotation of both stores', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-secrets-cli-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const appDir = join(dir, 'app');
    const dbPath = join(dir, 'biz.db');
    const authPath = join(dir, 'auth.db');
    const configPath = join(dir, 'mistri.json');
    const lines: string[] = [];
    const write = (line: string) => {
      lines.push(line);
    };

    assert.equal(await runSecretsCommand(['--help'], write), 0);
    assert.match(lines.join('\n'), /mistri secrets rotate/);
    assert.equal(await runSecretsCommand([], write), 2);
    assert.equal(await runSecretsCommand(['bogus'], write), 2);
    assert.equal(await runSecretsCommand(['rotate', '--unknown'], write, { MISTRI_SECRETS_KEY: KEY_B }), 2);
    assert.equal(await runSecretsCommand(['rotate'], write, { MISTRI_SECRETS_KEY: 'too-short' }), 1);

    /* Create minimal App + config + SQLite business & auth stores. */
    const { mkdirSync } = await import('node:fs');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'app.json'),
      JSON.stringify({
        id: 'ops',
        name: 'Ops',
        connection: 'main',
        resources: { item: {} },
        views: { items: { from: 'item', kind: 'list' } },
      }),
    );
    writeFileSync(
      configPath,
      JSON.stringify({
        connections: [
          { name: 'main', url: dbPath },
          {
            name: 'entra',
            kind: 'oidc',
            issuer: 'https://issuer.example.test',
            clientId: 'cid',
            clientSecret: '${ENTRA_SECRET}',
            forwardTokens: true,
          },
        ],
      }),
    );

    const biz = new DatabaseSync(dbPath);
    biz.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)');
    biz.close();
    provisionSqliteIntegrations(dbPath);
    const place = { app: 'ops', tenant: '', integration: 'slack', name: 'token' };
    const intStore = await openIntegrationStore({ sqlite: dbPath });
    await intStore.saveSecret({
      ...place,
      sealed: sealSecretWithEnv(place, 'xoxb-secret', { MISTRI_SECRETS_KEY: KEY_A }),
      at: Date.now(),
      savedBy: 'setup',
    });
    await intStore.close();

    const auth = sqliteAuthDb(authPath);
    const store = createDelegatedTokenStore({
      appId: 'ops',
      adapter: async () => sqliteDelegatedAdapter(auth),
      providers: new Map(),
      environment: { MISTRI_SECRETS_KEY: KEY_A },
    });
    await store.save('u-1', {
      providerId: 'entra',
      accessToken: 'entra-access-1',
      accessTokenExpiresAt: Date.now() + 3_600_000,
      scopes: ['openid'],
    });
    auth.close();

    const envRotate = { MISTRI_SECRETS_KEY: KEY_B, MISTRI_SECRETS_KEY_PREVIOUS: KEY_A };

    /* Dry-run JSON */
    lines.length = 0;
    const dryCode = await runSecretsCommand(
      ['rotate', '--app', appDir, '--config', configPath, '--store', authPath, '--dry-run', '--json'],
      write,
      envRotate,
    );
    assert.equal(dryCode, 0);
    assert.deepEqual(JSON.parse(lines.join('\n')), {
      dryRun: true,
      integrations: { scanned: 1, rotated: 1, alreadyCurrent: 0, unreadable: 0 },
      delegatedTokens: { scanned: 1, rotated: 1, alreadyCurrent: 0, unreadable: 0 },
    });

    /* Live JSON */
    lines.length = 0;
    const liveCode = await runSecretsCommand(
      ['rotate', '--app', appDir, '--config', configPath, '--store', authPath, '--operator', 'releng', '--json'],
      write,
      envRotate,
    );
    assert.equal(liveCode, 0);
    assert.deepEqual(JSON.parse(lines.join('\n')), {
      dryRun: false,
      integrations: { scanned: 1, rotated: 1, alreadyCurrent: 0, unreadable: 0 },
      delegatedTokens: { scanned: 1, rotated: 1, alreadyCurrent: 0, unreadable: 0 },
    });

    /* Re-run with KEY_B alone -> alreadyCurrent: 1 on both, exit 0 */
    lines.length = 0;
    const idempotentCode = await runSecretsCommand(
      ['rotate', '--app', appDir, '--config', configPath, '--store', authPath, '--json'],
      write,
      { MISTRI_SECRETS_KEY: KEY_B },
    );
    assert.equal(idempotentCode, 0);
    assert.deepEqual(JSON.parse(lines.join('\n')), {
      dryRun: false,
      integrations: { scanned: 1, rotated: 0, alreadyCurrent: 1, unreadable: 0 },
      delegatedTokens: { scanned: 1, rotated: 0, alreadyCurrent: 1, unreadable: 0 },
    });

    /* Unreadable row returns exit code 1 */
    const authCorrupt = new DatabaseSync(authPath);
    authCorrupt
      .prepare('INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        tokenRowId('ops', 'u-bad', 'entra'),
        `${DELEGATED_TOKEN_IDENTIFIER_PREFIX}u-bad`,
        'not-valid-ciphertext',
        new Date(Date.now() + 3_600_000).toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
      );
    authCorrupt.close();
    lines.length = 0;
    const badCode = await runSecretsCommand(
      ['rotate', '--app', appDir, '--config', configPath, '--store', authPath, '--provider', 'entra', '--json'],
      write,
      { MISTRI_SECRETS_KEY: KEY_B },
    );
    assert.equal(badCode, 1);
    const parsedBad = JSON.parse(lines.join('\n'));
    assert.equal(parsedBad.delegatedTokens.unreadable, 1);
  });

  test('rotateDelegatedTokens re-seals PostgreSQL delegated OIDC tokens', { skip: pgSkip }, async (t) => {
    const db = await scratch('postgres', 'delegated_rotate');
    t.after(async () => {
      await db.drop().catch(() => {});
    });
    await migratePostgresAuthStore(db.url);
    const pool = new PgConnectionManager(db.url);
    t.after(async () => {
      await pool.close().catch(() => {});
    });
    const id = tokenRowId('pg-ops', 'pg-acct-1', 'okta');
    const now = new Date();
    const exp = new Date(Date.now() + 3_600_000);
    const storeA = createDelegatedTokenStore({
      appId: 'pg-ops',
      adapter: async () => ({
        async create({ data }) {
          const row = data as Record<string, unknown>;
          await pool.withWriteClient((client) =>
            client.query(
              'INSERT INTO "mistri"."auth_verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6)',
              [row.id, row.identifier, row.value, exp, now, now],
            ),
          );
          return data;
        },
        async findOne() {
          return null;
        },
        async findMany() {
          return [];
        },
        async delete() {},
        async deleteMany() {
          return 0;
        },
      }),
      providers: new Map(),
      environment: { MISTRI_SECRETS_KEY: KEY_A },
    });
    await storeA.save('pg-acct-1', {
      providerId: 'okta',
      accessToken: 'pg-secret-tok',
      accessTokenExpiresAt: exp.getTime(),
      scopes: ['openid'],
    });

    const envRotate = { MISTRI_SECRETS_KEY: KEY_B, MISTRI_SECRETS_KEY_PREVIOUS: KEY_A };
    assert.deepEqual(
      await rotateDelegatedTokens({ postgres: db.url }, { appId: 'pg-ops', providers: ['okta'], env: envRotate, dryRun: true }),
      { scanned: 1, rotated: 1, alreadyCurrent: 0, unreadable: 0 },
    );
    assert.deepEqual(await rotateDelegatedTokens({ postgres: db.url }, { appId: 'pg-ops', providers: ['okta'], env: envRotate }), {
      scanned: 1,
      rotated: 1,
      alreadyCurrent: 0,
      unreadable: 0,
    });
    assert.deepEqual(
      await rotateDelegatedTokens({ postgres: db.url }, { appId: 'pg-ops', providers: ['okta'], env: { MISTRI_SECRETS_KEY: KEY_B } }),
      { scanned: 1, rotated: 0, alreadyCurrent: 1, unreadable: 0 },
    );
    const stored = await pool.withReadClient((client) =>
      client.query('SELECT "id" FROM "mistri"."auth_verification" WHERE "id" = $1', [id]),
    );
    assert.equal(stored.rows.length, 1);
  });
});
