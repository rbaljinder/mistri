/** A tenant App's API through the real CLI, on both engines: the depot App
 * with two tenants — alice in north, bob in south — its tokens issued by the
 * real `api-token issue --tenant --policy --commands`, served by the tenant
 * host under `--policy --api-reads` over loopback HTTP and spoken by
 * `--app-mcp --policy` over stdio. No token reads or runs the other tenant's
 * rows — not by a guessed key, a forged cursor, the document or the tool
 * listing. A new membership version, a suspended tenant and a revoked
 * membership refuse the next request and the next call, and a business
 * database that cannot answer is 503, never 403. Every spawned process is
 * killed at the end; the PostgreSQL case skips unless TABLEWALK_TEST_PG is
 * set, and drops the databases it creates. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { TransactionOperations } from '../packages/engine/src/adapters/adapter.js';
import type { PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import { migratePostgresAuthStore } from '../packages/mistri/src/adapters/auth/postgresAuthStore.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { migratePostgresCommandJournal } from '../packages/mistri/src/adapters/commands/postgresCommandJournal.js';
import { COMMAND_JOURNAL_TABLES } from '../packages/mistri/src/adapters/commands/commandJournalSchema.js';
import { provisionPostgresLiveChange } from '../packages/mistri/src/adapters/live/postgresLiveChange.js';
import { provisionSqliteLiveChange } from '../packages/mistri/src/adapters/live/sqliteLiveChange.js';
import { buildApp } from '../packages/mistri/src/server/build/build.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import {
  createSqliteTenantAdministration,
  provisionSqliteTenantStore,
  type TenantStoreAdministration,
} from '../packages/mistri/src/server/tenant/tenantStore.js';
import {
  createPostgresTenantAdministration,
  migratePostgresTenantStore,
} from '../packages/mistri/src/server/tenant/tenantStorePostgres.js';
import { spawn } from 'node:child_process';
import {
  allPages,
  childEnv,
  cliArgs,
  DEPOT_NOTE_TABLE,
  DEPOT_ROWS,
  DEPOT_STORE,
  DEPOT_TABLE,
  freePort,
  ROOT,
  runCli,
  SESSION_SECRET,
  mcpEnv,
  serveApi,
  startAppMcp,
  toldOnly,
  tokenCli,
  writeDepotApp,
} from './appApiCli.js';
import { liveSkip } from './live.js';
import { postgresRuntimeSql } from './support/runtimeSql.js';

const LIVE = process.env.TABLEWALK_TEST_PG;
interface Client extends PgQuery {
  connect(): Promise<void>;
  end(): Promise<void>;
}

/** The depot deployment on one engine, provisioned as an operator would: its
 * tenant store, journal, native accounts and token store, and a way to change
 * memberships and to make the business database stop answering. */
async function depot(
  t: TestContext,
  dialect: 'sqlite' | 'postgres',
  options: {
    tokens?: boolean;
    commands?: boolean;
    notes?: boolean;
    api?: Record<string, unknown>;
    roles?: Record<string, unknown>;
    /** Ask for live sync, and provision its store in the business database. */
    live?: boolean;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), `tw-tenant-cli-${dialect}-`));
  const cleanup: Array<() => unknown> = [() => rmSync(directory, { recursive: true, force: true })];
  t.after(async () => {
    for (const step of cleanup.reverse())
      await Promise.resolve()
        .then(step)
        .catch(() => {});
  });
  const store = { appId: 'depot', source: { id: 'business', connection: 'data' }, storeId: DEPOT_STORE };
  let business: string, authStore: string, physical: string, notes: string | undefined;
  let maintenance: (run: (admin: TenantStoreAdministration) => Promise<void>) => Promise<void>;
  let accounts: (ids: string[]) => Promise<void>;
  let outage: (down: boolean) => Promise<void>;
  let version: (id: string) => Promise<number>;
  // Each receipt's tenant, actor kind and actor, by idempotency key: a service token's writes are `service:<role>`'s.
  let actors: () => Promise<string[]>;
  const ACTORS = `SELECT tenant_id, actor_kind, actor_id FROM "${COMMAND_JOURNAL_TABLES.receipt}" ORDER BY idempotency_key`;
  const actor = (row: Record<string, unknown>) => `${String(row.tenant_id)} ${String(row.actor_kind)} ${String(row.actor_id)}`;
  if (dialect === 'sqlite') {
    business = join(directory, 'business.db');
    authStore = join(directory, 'auth.db');
    physical = 'physical_item';
    const db = new DatabaseSync(business);
    cleanup.push(() => db.close());
    // Beside two serving processes: wait for their locks rather than fail.
    db.exec(`PRAGMA busy_timeout = 10000; ${DEPOT_TABLE(physical)}; ${DEPOT_ROWS(physical)}`);
    if (options.notes) db.exec(DEPOT_NOTE_TABLE((notes = 'physical_note'), physical));
    migrateSqliteCommandJournal(business);
    provisionSqliteTenantStore(business, store);
    if (options.live) provisionSqliteLiveChange(business);
    actors = async () => db.prepare(ACTORS).all().map(actor);
    maintenance = async (run) => {
      const operations = new TransactionOperations();
      db.exec('BEGIN IMMEDIATE');
      try {
        await run(createSqliteTenantAdministration(db, operations, store));
        await operations.finish();
        db.exec('COMMIT');
      } catch (error) {
        await operations.finish().catch(() => {});
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    };
    version = async (id) => Number(db.prepare(`SELECT version FROM ${physical} WHERE id = ?`).get(id)!.version);
    // An exclusive lock from another connection: every reader is busy past its timeout.
    let blocker: DatabaseSync | undefined;
    cleanup.push(() => blocker?.close());
    outage = async (down) => {
      if (down) {
        blocker = new DatabaseSync(business);
        blocker.exec('BEGIN EXCLUSIVE');
        return;
      }
      blocker?.exec('ROLLBACK');
      blocker?.close();
      blocker = undefined;
    };
    accounts = async (ids) => {
      const native = new DatabaseSync(authStore);
      try {
        for (const id of ids)
          native
            .prepare('INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES (?,?,?,1,?,?,?,0)')
            .run(id, id, `${id}@example.test`, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', null);
      } finally {
        native.close();
      }
    };
  } else {
    const module = 'pg';
    const pg = (await import(module)) as { default: { Client: new (options: unknown) => Client } };
    const control = new pg.default.Client({ connectionString: LIVE, statement_timeout: 10000 });
    await control.connect();
    const names = ['auth', 'business'].map((kind) => `tw_tenant_cli_${kind}_${randomUUID().replaceAll('-', '')}`);
    cleanup.unshift(async () => {
      for (const name of names) await control.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await control.end();
    });
    for (const name of names) await control.query(`CREATE DATABASE "${name}"`);
    [authStore, business] = names.map((name) => {
      const url = new URL(LIVE!);
      url.pathname = `/${name}`;
      return url.href;
    });
    physical = 'public.physical_item';
    const client = new pg.default.Client({ connectionString: business, statement_timeout: 10000 });
    await client.connect();
    cleanup.push(() => client.end());
    await client.query(`${DEPOT_TABLE('physical_item')}; ${DEPOT_ROWS('physical_item')}`);
    if (options.notes) {
      await client.query(DEPOT_NOTE_TABLE('physical_note', 'physical_item'));
      notes = 'public.physical_note';
    }
    await migratePostgresCommandJournal(business);
    await migratePostgresTenantStore(business, store);
    if (options.live) await provisionPostgresLiveChange(business);
    actors = async () => (await client.query(postgresRuntimeSql(ACTORS))).rows.map(actor);
    maintenance = async (run) => {
      const operations = new TransactionOperations();
      await client.query('BEGIN');
      try {
        await run(createPostgresTenantAdministration(client, operations, store));
        await operations.finish();
        await client.query('COMMIT');
      } catch (error) {
        await operations.finish().catch(() => {});
        await client.query('ROLLBACK');
        throw error;
      }
    };
    version = async (id) => Number((await client.query('SELECT version FROM physical_item WHERE id = $1', [id])).rows[0].version);
    // The business database refuses new connections and its backends are
    // terminated — the serving processes' — all but this maintenance client.
    const businessName = names[1],
      spared = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    cleanup.unshift(() => control.query(`ALTER DATABASE "${businessName}" ALLOW_CONNECTIONS true`));
    outage = async (down) => {
      await control.query(`ALTER DATABASE "${businessName}" ALLOW_CONNECTIONS ${down ? 'false' : 'true'}`);
      if (down)
        await control.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> $2', [
          businessName,
          spared,
        ]);
    };
    await migratePostgresAuthStore(authStore);
    accounts = async (ids) => {
      const native = new pg.default.Client({ connectionString: authStore, statement_timeout: 10000 });
      await native.connect();
      try {
        for (const id of ids)
          await native.query(
            `INSERT INTO mistri.auth_user(id,name,email,"emailVerified","createdAt","updatedAt",role,banned)
          VALUES($1,$1,$2,true,now(),now(),NULL,false)`,
            [id, `${id}@example.test`],
          );
      } finally {
        await native.end();
      }
    };
  }
  await maintenance(async (admin) => {
    // An active platform row, as a service's anchors (a service token's, a job's) require.
    await admin.putPlatform({ status: 'active', expectedVersion: null });
    for (const tenantId of ['north', 'south']) await admin.putTenant({ tenantId, status: 'active', expectedVersion: null });
    for (const [account, tenantId] of [
      ['alice', 'north'],
      ['bob', 'south'],
    ]) {
      await admin.putMembership({
        tenantId,
        accountId: account,
        membershipId: `m-${account}-${tenantId}`,
        status: 'active',
        roles: ['member'],
        validUntil: Date.now() + 3600000,
        expectedVersion: null,
      });
    }
  });
  const written = writeDepotApp(directory, {
    business,
    authStore,
    physical,
    commands: options.commands !== false,
    ...(notes ? { notes } : {}),
    ...(options.api ? { api: options.api } : {}),
    ...(options.roles ? { roles: options.roles } : {}),
    ...(options.live ? { live: true } : {}),
  });
  writeFileSync(join(written.appDir, 'authority.lock'), (await loadApp(written.appDir, { lock: 'report' })).authority!.report);
  if (dialect === 'sqlite') {
    // The native auth store as the tenant host creates it, then the accounts.
    const saved = process.env.BETTER_AUTH_SECRET;
    process.env.BETTER_AUTH_SECRET = SESSION_SECRET;
    try {
      (
        await createAppAuth(await loadApp(written.appDir), { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] })
      ).close();
    } finally {
      if (saved === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = saved;
    }
  }
  await accounts(['alice', 'bob', 'operator']);
  const common = ['--app', written.appDir, '--config', written.config, '--store-id', randomUUID()];
  if (options.tokens !== false) {
    const provisioned = await tokenCli(['provision', ...common]);
    assert.equal(provisioned.code, 0, provisioned.err);
  }
  const issue = async (subject: string, tenant: string, scope?: string, role = 'member') => {
    const issued = await tokenCli([
      'issue',
      ...common,
      '--tenant',
      tenant,
      '--policy',
      written.policy,
      '--commands',
      written.commands!,
      '--subject',
      subject,
      '--actor',
      'operator',
      '--role',
      role,
      '--label',
      'Tenant CLI',
      '--expires-at',
      new Date(Date.now() + 600000).toISOString(),
      ...(scope ? ['--scope', scope] : []),
    ]);
    assert.equal(issued.code, 0, issued.err);
    return (JSON.parse(issued.out) as { result: { token: string; tokenId: string } }).result;
  };
  const revoke = async (tokenId: string) => {
    const revoked = await tokenCli(['revoke', ...common, '--token-id', tokenId, '--expected-version', '1', '--actor', 'operator']);
    assert.equal(revoked.code, 0, revoked.err);
  };
  /** `issue --service`: a tenant service token of `role` in `tenant`, the CLI's answer as it gave it. */
  const service = (role: string, tenant: string) =>
    tokenCli([
      'issue',
      ...common,
      '--service',
      role,
      '--tenant',
      tenant,
      '--policy',
      written.policy,
      ...(written.commands ? ['--commands', written.commands] : []),
      '--actor',
      'operator',
      '--label',
      'Ledger sync',
      '--expires-at',
      new Date(Date.now() + 600000).toISOString(),
    ]);
  return { ...written, commands: written.commands!, issue, revoke, service, maintenance, outage, version, actors };
}

for (const { dialect, skip } of [
  { dialect: 'sqlite' as const, skip: false as const },
  { dialect: 'postgres' as const, skip: liveSkip('postgres', LIVE) },
]) {
  test(
    `a tenant App's API on ${dialect}, through the real CLI: two tenants, each token its own membership's rows only, over HTTP and App MCP`,
    { skip, timeout: 600000 },
    async (t) => {
      const f = await depot(t, dialect);
      const alice = await f.issue('alice', 'north'),
        bob = await f.issue('bob', 'south');
      const s = await serveApi(t, { config: f.config, appDir: f.appDir, commands: f.commands }, 'depot', ['--policy', f.policy]);
      await s.started;
      const as = (token: string) => ({ authorization: `Bearer ${token}` });
      const get = async (token: string, path: string) => {
        const response = await fetch(`${s.base}${path}`, { headers: as(token) });
        return { status: response.status, body: (await response.json()) as Record<string, unknown> };
      };
      let counter = 0;
      const touch = async (
        token: string,
        key: string,
        version: number,
        idempotencyKey = `tenant-cli-${dialect}-${String(++counter).padStart(8, '0')}`,
      ) => {
        const response = await fetch(`${s.base}/item/${key}/commands/touch/v1`, {
          method: 'POST',
          headers: { ...as(token), 'if-match': `"${version}"`, 'idempotency-key': idempotencyKey, 'content-type': 'application/json' },
          body: '{}',
        });
        return {
          status: response.status,
          replayed: response.headers.get('idempotent-replayed') === 'true',
          body: (await response.json()) as Record<string, unknown>,
        };
      };

      // Reads: one's own rows, and another tenant's guessed key is not found.
      assert.deepEqual(await get(alice.token, '/item/north-1'), { status: 200, body: { id: 'north-1', version: '0', name: 'North one' } });
      assert.equal((await get(alice.token, '/item/south-1')).status, 404);
      assert.deepEqual(
        (await allPages(s.base, as(alice.token), 'limit=1&sort=id')).map((row) => row.id),
        ['north-1', 'north-2'],
      );
      assert.deepEqual(
        (await allPages(s.base, as(bob.token), 'limit=1&sort=-id')).map((row) => row.id),
        ['south-2', 'south-1'],
      );
      // A cursor is its membership's: alice's, under bob's token, is refused.
      const page = await get(alice.token, '/item?limit=1&sort=id');
      assert.equal(typeof page.body.next, 'string');
      const forged = await fetch(`${s.base}/item?limit=1&sort=id&cursor=${encodeURIComponent(page.body.next as string)}`, {
        headers: as(bob.token),
      });
      assert.equal(forged.status, 400);
      await forged.body?.cancel();
      // The document offers the command and no recovery.
      const paths = Object.keys((await get(alice.token, '/$openapi')).body.paths as object);
      assert.ok(
        paths.includes('/item/{id}/commands/touch/v1') && !paths.some((path) => path.includes('/receipts/')),
        JSON.stringify(paths),
      );

      // Commands: applied once, replayed under its key; another tenant's key
      // is refused and its row unchanged; recovery is not a tenant token's.
      const applied = await touch(alice.token, 'north-1', 0, `tenant-cli-${dialect}-applied-1`);
      assert.equal(applied.status, 200, JSON.stringify(applied.body));
      assert.equal((await touch(alice.token, 'north-1', 0, `tenant-cli-${dialect}-applied-1`)).replayed, true);
      assert.equal(await f.version('north-1'), 1);
      const crossed = await touch(alice.token, 'south-1', 0);
      assert.equal(crossed.status, 403, JSON.stringify(crossed.body));
      assert.equal(await f.version('south-1'), 0);
      const recovery = await get(alice.token, `/commands/touch/v1/receipts/tenant-cli-${dialect}-applied-1`);
      assert.deepEqual([recovery.status, recovery.body.code, recovery.body.outcome], [422, 'invalid_input', 'unknown']);
      // A signed-in form's command names no record: it adds one in the token's own tenant.
      const stocked = await fetch(`${s.base}/item/commands/stock/v1`, {
        method: 'POST',
        headers: { ...as(alice.token), 'idempotency-key': `tenant-cli-${dialect}-stock-1`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'north-3', name: 'North three' }),
      });
      assert.equal(stocked.status, 200, await stocked.text());
      assert.equal((await get(alice.token, '/item/north-3')).status, 200);
      assert.equal((await get(bob.token, '/item/north-3')).status, 404);

      // App MCP, beside the HTTP host: the same token, the same membership.
      const mcp = startAppMcp(
        t,
        ['--app-mcp', '--config', f.config, '--app', f.appDir, '--policy', f.policy, '--commands', f.commands],
        mcpEnv(alice.token),
      );
      await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
      mcp.notify('notifications/initialized');
      const tools = (await mcp.request('tools/list')).result.tools as { name: string }[];
      // `stock` is a form command (`targets: 'none'`): one run tool takes its input alone, beside touch's run and prepare.
      assert.deepEqual(tools.map((tool) => tool.name.split('_')[0]).sort(), ['get', 'list', 'prepare', 'run', 'run']);
      assert.ok(tools.some((tool) => tool.name.startsWith('run_stock_')));
      const tool = (prefix: string) => tools.find((value) => value.name.startsWith(prefix))!.name;
      const call = (name: string, args: object) => mcp.request('tools/call', { name, arguments: args });
      const code = (reply: { result: { content: { text: string }[] } }) => {
        const body = JSON.parse(reply.result.content[0].text) as { error?: { code: string }; code?: string };
        return body.error?.code ?? body.code;
      };
      const first = await call(tool('get_'), { id: 'north-1' });
      assert.deepEqual(first.result?.structuredContent, { id: 'north-1', version: '1', name: 'North one' }, JSON.stringify(first));
      const hidden = await call(tool('get_'), { id: 'south-1' });
      assert.equal(hidden.result.isError, true);
      const listed = await call(tool('list_'), {});
      assert.deepEqual((listed.result.structuredContent.items as { id: string }[]).map((row) => row.id).sort(), [
        'north-1',
        'north-2',
        'north-3',
      ]);
      const ran = await call(tool('run_touch_'), {
        key: { id: 'north-2' },
        version: 0,
        idempotencyKey: `tenant-mcp-${dialect}-00000001`,
        input: {},
      });
      assert.equal(ran.result.isError, false, JSON.stringify(ran));
      assert.equal(await f.version('north-2'), 1);

      // The business database stops answering: 503 over HTTP, the same
      // temporarily_unavailable over MCP — never forbidden — and both answer
      // again once it does.
      await f.outage(true);
      try {
        const down = await get(alice.token, '/item/north-1');
        assert.deepEqual([down.status, (down.body.error as { code: string }).code], [503, 'temporarily_unavailable']);
        const unknown = await touch(bob.token, 'south-2', 0, `tenant-cli-${dialect}-outage-1`);
        assert.deepEqual([unknown.status, unknown.body.code, unknown.body.outcome], [503, 'temporarily_unavailable', 'unknown']);
        assert.equal(code(await call(tool('get_'), { id: 'north-1' })), 'temporarily_unavailable');
      } finally {
        await f.outage(false);
      }
      const recovers = async (attempt: () => Promise<boolean>) => {
        for (let tries = 0; tries < 8; tries++) {
          if (await attempt()) return;
          await new Promise((done) => setTimeout(done, 250));
        }
        assert.fail('The API did not answer again after the database did.');
      };
      await recovers(async () => (await get(alice.token, '/item/north-1')).status === 200);
      await recovers(async () => (await call(tool('get_'), { id: 'north-1' })).result.isError === false);
      // Retried under the same key, the command applies once.
      await recovers(async () => (await touch(bob.token, 'south-2', 0, `tenant-cli-${dialect}-outage-1`)).status === 200);
      assert.equal(await f.version('south-2'), 1);

      // A new membership version ends alice's tokens on the next request and call.
      await f.maintenance((admin) =>
        admin.putMembership({
          tenantId: 'north',
          accountId: 'alice',
          membershipId: 'm-alice-north',
          status: 'active',
          roles: ['member'],
          validUntil: Date.now() + 3600000,
          expectedVersion: '1',
        }),
      );
      assert.equal((await get(alice.token, '/item/north-1')).status, 403);
      const refused = await touch(alice.token, 'north-1', 1);
      assert.deepEqual([refused.status, refused.body.code, refused.body.outcome], [403, 'forbidden', 'not_applied']);
      assert.equal(code(await call(tool('get_'), { id: 'north-1' })), 'forbidden');
      // A suspended tenant, then a revoked membership: refused, nothing changed.
      await f.maintenance((admin) => admin.putTenant({ tenantId: 'south', status: 'suspended', expectedVersion: '1' }));
      assert.equal((await get(bob.token, '/item/south-1')).status, 403);
      await f.maintenance((admin) => admin.putTenant({ tenantId: 'south', status: 'active', expectedVersion: '2' }));
      assert.equal((await get(bob.token, '/item/south-1')).status, 200);
      await f.maintenance((admin) =>
        admin.putMembership({
          tenantId: 'south',
          accountId: 'bob',
          membershipId: 'm-bob-south',
          status: 'revoked',
          roles: ['member'],
          validUntil: Date.now() + 3600000,
          expectedVersion: '1',
        }),
      );
      assert.equal((await get(bob.token, '/item/south-1')).status, 403);
      const revoked = await touch(bob.token, 'south-1', 0);
      assert.deepEqual([revoked.status, revoked.body.outcome], [403, 'not_applied']);
      assert.equal(await f.version('south-1'), 0);

      mcp.end();
      assert.equal(await mcp.closed, 0);
      s.child.kill('SIGTERM');
      assert.equal(await s.closed, 0);
      // stdout is the protocol alone, and no token is in any stream.
      for (const line of mcp.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
      for (const token of [alice.token, bob.token]) {
        assert.equal([s.output(), ...mcp.lines, mcp.stderr()].join('\n').includes(token), false);
      }
    },
  );
}

/* --dev on a tenant App was once silently ignored, and the App kept /{app}
   while every other single App moved to the root (KS-OBSERVE #2, #3). */
test(
  "a tenant App under --dev and --base-path: the observer answers, the App is at the base's root, and mistri observe finds it",
  { timeout: 300000 },
  async (t) => {
    const f = await depot(t, 'sqlite');
    const xdg = mkdtempSync(join(tmpdir(), 'tw-tenant-dev-xdg-'));
    t.after(() => rmSync(xdg, { recursive: true, force: true }));
    const port = await freePort(),
      origin = `http://127.0.0.1:${port}`;
    const child = spawn(
      process.execPath,
      cliArgs([
        '--config',
        f.config,
        '--app',
        f.appDir,
        '--policy',
        f.policy,
        '--commands',
        f.commands,
        '--dev',
        '--base-path',
        '/tools',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
      ]),
      { cwd: ROOT, env: childEnv({ XDG_CONFIG_HOME: xdg }), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    const closed = new Promise<void>((done) => child.once('close', () => done()));
    t.after(async () => {
      if (child.exitCode === null) child.kill('SIGTERM');
      await closed;
    });
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`not listening: ${output}`)), 120000);
      const read = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('dev observer at')) {
          clearTimeout(timer);
          done();
        }
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.once('close', () => {
        clearTimeout(timer);
        fail(new Error(`closed: ${output}`));
      });
    });
    assert.match(output, /dev observer at http:\/\/localhost:\d+\/tools\/_mistri\/observe\//);
    const status = await fetch(`${origin}/tools/_mistri/observe/api/status`);
    assert.equal(status.status, 200);
    assert.deepEqual(
      ((await status.json()) as { apps: Array<{ id: string }> }).apps.map((app) => app.id),
      ['depot'],
    );
    // One App: at the root of the base, its page carrying its mount, its name and the observer's address.
    const home = await fetch(`${origin}/tools/`, { redirect: 'manual' });
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(
      html,
      /<meta name="mistri-mount" content="\{&quot;base&quot;:&quot;\/tools&quot;,&quot;apps&quot;:\{&quot;depot&quot;:&quot;&quot;\}\}">/,
    );
    assert.match(html, /<meta name="mistri-observe" content="\/tools\/_mistri\/observe\/">/);
    assert.match(html, /<title>[^<]+<\/title>/);
    assert.doesNotMatch(html, /<title>tablewalk<\/title>/);
    assert.equal((await fetch(`${origin}/tools/item`)).status, 200, 'a view is read at the root, not as an App id');
    assert.equal((await fetch(`${origin}/`)).status, 404, 'outside the base names nothing');
    const whoami = await fetch(`${origin}/tools/api/whoami?app=depot`);
    assert.equal(whoami.status, 200, await whoami.clone().text());
    // The request was traced, and is listed under the App it served.
    const traces = (await (await fetch(`${origin}/tools/_mistri/observe/api/traces?app=depot`)).json()) as {
      traces: Array<{ path?: string }>;
    };
    assert.ok(
      traces.traces.some((trace) => trace.path === '/api/whoami?app=depot'),
      JSON.stringify(traces),
    );
    // `mistri observe` finds it from the file a --dev start writes.
    const found = await runCli(['observe'], childEnv({ XDG_CONFIG_HOME: xdg }));
    assert.equal(found.code, 0, found.err);
    assert.equal(found.out.trim(), `http://localhost:${port}/tools/_mistri/observe/`);
  },
);

/* --dev is mistri's and --mcp the database browser's, so neither binary serves the pair: mistri names the command
   that runs --mcp, rather than ignoring --dev. */
test('--dev beside --mcp is refused with a sentence, not ignored', async () => {
  const refused = await runCli(['--mcp', '--dev', ':memory:']);
  assert.equal(refused.code, 2, refused.err);
  assert.match(refused.err, /--mcp is the database browser's, a command of its own: npx tablewalk/);
});

/* The startup once said only "The API item read is unavailable." for every
   cause; the operator now reads which. */
test("a tenant App's API with no token store says to provision one, and does not start", { timeout: 300000 }, async (t) => {
  const f = await depot(t, 'sqlite', { tokens: false });
  const s = await serveApi(t, { config: f.config, appDir: f.appDir, commands: f.commands }, 'depot', ['--policy', f.policy]);
  await assert.rejects(s.started, /CLI closed before listening/);
  assert.match(
    s.output(),
    /(?:Cause|because): This App's API token store could not be read: it is not provisioned, or not reachable\. Provision it first: mistri api-token provision/,
  );
});

/* A deploy verifies a roll by the build id /readyz reports (build/fingerprint.ts), and the first deployment that
   needs it is a tenant App: its host answers the probe, so it has to be told the build it serves from. */
test("a tenant App served from a build reports that build's id on /readyz", { timeout: 300000 }, async (t) => {
  const f = await depot(t, 'sqlite', { commands: false });
  const here = process.cwd();
  const out = join(dirname(f.appDir), 'depot-build');
  const built = await buildApp({ app: f.appDir, out, policy: f.policy }, { typecheck: false });
  assert.match(built.manifest.id, /^[0-9a-f]{16}$/);
  assert.equal(process.cwd(), here);
  const s = await serveApi(t, { config: f.config, appDir: out }, 'depot', ['--policy', join(out, 'server', 'policy.mjs')]);
  await s.started;
  const probe = await fetch(`${new URL(s.base).origin}/readyz`);
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { status: 'ok', deploy: null, build: built.manifest.id });
});

// A second role of a membership, which reads an item's id and name and not its version.
for (const { dialect, skip } of [
  { dialect: 'sqlite' as const, skip: false as const },
  { dialect: 'postgres' as const, skip: liveSkip('postgres', LIVE) },
])
  test(
    `on ${dialect} a tenant token's document and MCP tools name only the fields its role reads`,
    { skip, timeout: 600000 },
    async (t) => {
      const f = await depot(t, dialect, {
        roles: { clerk: { read: ['item'], write: false, fields: { item: { read: ['id', 'name'] } } } },
        api: {
          version: 1,
          roles: ['member', 'clerk'],
          integers: 'decimal-string',
          requestsPerMinute: 600,
          resources: { item: { fields: ['id', 'version', 'name'], filters: ['version'], sorts: ['id', 'version'] } },
          commands: ['touch', 'stock'],
        },
      });
      await f.maintenance((admin) =>
        admin.putMembership({
          tenantId: 'north',
          accountId: 'operator',
          membershipId: 'm-operator-north',
          status: 'active',
          roles: ['clerk'],
          validUntil: Date.now() + 3600000,
          expectedVersion: null,
        }),
      );
      const clerk = await f.issue('operator', 'north', undefined, 'clerk');
      const s = await serveApi(t, { config: f.config, appDir: f.appDir, commands: f.commands }, 'depot', ['--policy', f.policy]);
      await s.started;
      await toldOnly(s.base, clerk.token, '/item', ['id', 'name'], 'version');
    },
  );

// A row-scoped token in a tenant App: the scope narrows the membership's rows,
// never widens them. `item` is its own key, so a child sees one row.
const SCOPED_API = {
  version: 1,
  roles: ['member'],
  integers: 'decimal-string',
  requestsPerMinute: 600,
  resources: { item: { fields: ['id', 'version', 'name'], sorts: ['id'] } },
  commands: ['touch', 'stock'],
  scopes: { item: { key: 'item', rows: { item: 'id' } } },
};
for (const { dialect, skip } of [
  { dialect: 'sqlite' as const, skip: false as const },
  { dialect: 'postgres' as const, skip: liveSkip('postgres', LIVE) },
]) {
  test(
    `a tenant App's row-scoped tokens on ${dialect}: a child and an issued scope read and write one row of their membership, and the child ends with its parent`,
    { skip, timeout: 600000 },
    async (t) => {
      const f = await depot(t, dialect, { api: SCOPED_API });
      const alice = await f.issue('alice', 'north');
      const s = await serveApi(t, { config: f.config, appDir: f.appDir, commands: f.commands }, 'depot', ['--policy', f.policy], {
        MISTRI_SERVER_TIMING: '1',
      });
      await s.started;
      const as = (token: string) => ({ authorization: `Bearer ${token}` });
      const status = async (token: string, path: string) => {
        const response = await fetch(`${s.base}${path}`, { headers: as(token) });
        await response.body?.cancel();
        return response.status;
      };
      const ids = async (token: string) => (await allPages(s.base, as(token), 'limit=1&sort=id')).map((row) => row.id);
      const mint = async (token: string, body: object) => {
        const response = await fetch(`${s.base}/$scope`, {
          method: 'POST',
          headers: { ...as(token), 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as Record<string, any> };
      };
      let counter = 0;
      const run = async (token: string, path: string, body: object, ifMatch?: string) => {
        const response = await fetch(`${s.base}${path}`, {
          method: 'POST',
          headers: {
            ...as(token),
            'content-type': 'application/json',
            'idempotency-key': `tenant-scope-${dialect}-${String(++counter).padStart(8, '0')}`,
            ...(ifMatch ? { 'if-match': ifMatch } : {}),
          },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.text() };
      };

      assert.deepEqual(await ids(alice.token), ['north-1', 'north-2']);
      // Another tenant's key answers exactly as a key that is not there.
      const foreign = await mint(alice.token, { scope: 'item', key: 'south-1' });
      const missing = await mint(alice.token, { scope: 'item', key: 'nope' });
      assert.deepEqual([foreign.status, foreign.body], [missing.status, missing.body]);
      assert.equal(missing.status, 404);

      const minted = await mint(alice.token, { scope: 'item', key: 'north-1' });
      assert.equal(minted.status, 201, JSON.stringify(minted.body));
      const child = minted.body.token as string;
      assert.deepEqual(await ids(child), ['north-1']);
      assert.equal(await status(child, '/item/north-1'), 200);
      assert.equal(await status(child, '/item/north-2'), 404);
      assert.equal(await status(child, '/item/south-1'), 404);
      assert.equal((await mint(child, { scope: 'item', key: 'north-1' })).status, 409);
      // The scope is compiled into the statement the read already makes: a child's read costs the round trips its
      // parent's does, each database alike (the parent row its observation reads rides the same transaction).
      const flights = async (token: string, path: string) => {
        const response = await fetch(`${s.base}${path}`, { headers: as(token) });
        await response.body?.cancel();
        const out: Record<string, number> = {};
        for (const match of (response.headers.get('server-timing') ?? '').matchAll(/(?:^|, )db-([a-z-]+);[^,]*?desc="flights=(\d+)/g))
          out[match[1]!] = Number(match[2]);
        return out;
      };
      // The least of a few interleaved reads: the server's own periodic work can land a flight on any one of them.
      const least = (samples: Record<string, number>[]) =>
        Object.fromEntries(Object.keys(samples[0]!).map((label) => [label, Math.min(...samples.map((each) => each[label] ?? Infinity))]));
      for (const path of ['/item/north-1', '/item?sort=id&limit=10']) {
        const parentCost: Record<string, number>[] = [],
          childCost: Record<string, number>[] = [];
        for (let round = 0; round < 3; round++) {
          parentCost.push(await flights(alice.token, path));
          childCost.push(await flights(child, path));
        }
        assert.deepEqual(least(childCost), least(parentCost), path);
      }

      // Writes: a row of the membership outside the scope is not found, the key's row applies,
      // and an insert outside the scope is refused.
      // A tenant App answers a row out of reach as it answers another tenant's and one that is not there: the
      // same refusal, nothing applied.
      const outside = await run(child, '/item/north-2/commands/touch/v1', {}, '"0"');
      const elsewhere = await run(child, '/item/south-1/commands/touch/v1', {}, '"0"');
      const absent = await run(child, '/item/nope/commands/touch/v1', {}, '"0"');
      assert.deepEqual([outside, elsewhere], [absent, absent]);
      assert.equal(await f.version('north-2'), 0);
      const inside = await run(child, '/item/north-1/commands/touch/v1', {}, '"0"');
      assert.equal(inside.status, 200, inside.body);
      assert.equal(await f.version('north-1'), 1);
      const stocked = await run(child, '/item/commands/stock/v1', { id: 'north-9', name: 'North nine' });
      assert.equal(stocked.status, 422, stocked.body);
      assert.match(stocked.body, /out_of_scope/);

      // An operator's scope at issue narrows the same way.
      const issued = await f.issue('alice', 'north', 'item:north-2');
      assert.deepEqual(await ids(issued.token), ['north-2']);

      // Revoking the parent ends its child.
      await f.revoke(alice.tokenId);
      assert.equal(await status(child, '/item/north-1'), 401);
      assert.deepEqual(await ids(issued.token), ['north-2']);
    },
  );
}

// A scope that reaches a table by one hop (`note: 'item_id.id'`): an insert there is proven against its parent item's
// rows, inside the token's membership and scope alike. The parents come from the command's written resources, as a
// single App's policy path takes them (a command's read footprint always holds what it writes, and the reference the
// insert sets must point into it), so a table the command writes is where the proof is looked for.
const HOP_API = {
  version: 1,
  roles: ['member'],
  integers: 'decimal-string',
  requestsPerMinute: 600,
  resources: {
    item: { fields: ['id', 'version', 'name'], sorts: ['id'] },
    note: { fields: ['id', 'item_id', 'body'], sorts: ['id'] },
  },
  commands: ['annotate'],
  scopes: { item: { key: 'item', rows: { item: 'id', note: 'item_id.id' } } },
};
for (const { dialect, skip } of [
  { dialect: 'sqlite' as const, skip: false as const },
  { dialect: 'postgres' as const, skip: liveSkip('postgres', LIVE) },
]) {
  test(
    `a tenant App's scoped token inserts into a hop-mapped table only under an item in its scope, on ${dialect}`,
    { skip, timeout: 600000 },
    async (t) => {
      const f = await depot(t, dialect, { api: HOP_API, notes: true });
      const alice = await f.issue('alice', 'north');
      const s = await serveApi(t, { config: f.config, appDir: f.appDir, commands: f.commands }, 'depot', ['--policy', f.policy]);
      await s.started;
      const as = (token: string) => ({ authorization: `Bearer ${token}` });
      const minted = await fetch(`${s.base}/$scope`, {
        method: 'POST',
        headers: { ...as(alice.token), 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'item', key: 'north-1' }),
      });
      assert.equal(minted.status, 201);
      const child = ((await minted.json()) as { token: string }).token;
      let counter = 0;
      const annotate = async (token: string, id: string, item: string) => {
        const response = await fetch(`${s.base}/note/commands/annotate/v1`, {
          method: 'POST',
          headers: {
            ...as(token),
            'content-type': 'application/json',
            'idempotency-key': `tenant-hop-${dialect}-${String(++counter).padStart(8, '0')}`,
          },
          body: JSON.stringify({ id, item, body: `about ${item}` }),
        });
        return { status: response.status, body: await response.text() };
      };
      const notes = async (token: string) => {
        const response = await fetch(`${s.base}/note?sort=id`, { headers: as(token) });
        return ((await response.json()) as { items: { id: string }[] }).items.map((row) => row.id);
      };
      // Under the item in scope: admitted.
      const inside = await annotate(child, 'n-1', 'north-1');
      assert.equal(inside.status, 200, inside.body);
      // Under another item of the same membership, and under another tenant's: refused as out of scope, nothing applied.
      for (const [id, item] of [
        ['n-2', 'north-2'],
        ['n-3', 'south-1'],
      ] as const) {
        const refused = await annotate(child, id, item);
        assert.equal(refused.status, 422, refused.body);
        assert.match(refused.body, /out_of_scope/);
      }
      assert.deepEqual(await notes(child), ['n-1']);
      // The parent token is not narrowed to the item: it may annotate the membership's other one.
      assert.equal((await annotate(alice.token, 'n-4', 'north-2')).status, 200);
      assert.deepEqual(await notes(alice.token), ['n-1', 'n-4']);
      assert.deepEqual(await notes(child), ['n-1']);
    },
  );
}

// A tenant service token (`api.service`): a program's credential, bound to one tenant and one service role, issued with
// the CLI. It reads every row of its tenant in the tables its role grants and none of another's, runs the role's
// commands as `service:<role>`, follows the tenant's changes on `/api/live`, and is observed again on every request.
const SERVICE_API = {
  version: 1,
  roles: ['member'],
  integers: 'decimal-string',
  requestsPerMinute: 600,
  resources: {
    item: { fields: ['id', 'version', 'name'], sorts: ['id'] },
    note: { fields: ['id', 'item_id', 'body'], sorts: ['id'] },
  },
  commands: ['touch', 'stock', 'annotate'],
  service: { roles: ['sync'], label: 'Ledger sync' },
};
for (const { dialect, skip } of [
  { dialect: 'sqlite' as const, skip: false as const },
  { dialect: 'postgres' as const, skip: liveSkip('postgres', LIVE) },
]) {
  test(
    `a tenant service token on ${dialect}: its tenant's rows and granted commands as service:<role>, its live stream, and refused once suspended or revoked`,
    { skip, timeout: 600000 },
    async (t) => {
      const f = await depot(t, dialect, {
        notes: true,
        live: true,
        api: SERVICE_API,
        roles: { sync: { service: true, read: ['item'], commands: ['touch'] } },
      });
      // Only a role `api.service` lists is a service's: a member's role is refused, and no token is issued.
      const member = await f.service('member', 'north');
      assert.notEqual(member.code, 0);
      assert.match(member.err, /api\.service\.roles/);
      // Nor while @platform is not active: such a token would be refused on every request with nothing saying why.
      await f.maintenance((admin) => admin.putPlatform({ status: 'suspended', expectedVersion: '1' }));
      const platformless = await f.service('sync', 'north');
      assert.notEqual(platformless.code, 0);
      assert.match(platformless.err, /The platform row \(@platform\) must exist and be active: setPlatformStatus creates it\./);
      await f.maintenance((admin) => admin.putPlatform({ status: 'active', expectedVersion: '2' }));
      const issued = await f.service('sync', 'north');
      assert.equal(issued.code, 0, issued.err);
      const sync = (JSON.parse(issued.out) as { result: { token: string; tokenId: string } }).result;
      const alice = await f.issue('alice', 'north'),
        bob = await f.issue('bob', 'south');
      const s = await serveApi(t, { config: f.config, appDir: f.appDir, commands: f.commands }, 'depot', ['--policy', f.policy]);
      await s.started;
      const origin = s.base.slice(0, s.base.indexOf('/api/apps/'));
      const as = (token: string) => ({ authorization: `Bearer ${token}` });
      const status = async (token: string, path: string) => {
        const response = await fetch(`${s.base}${path}`, { headers: as(token) });
        await response.body?.cancel();
        return response.status;
      };
      let counter = 0;
      const run = async (token: string, path: string, body: object, version?: number) => {
        const response = await fetch(`${s.base}${path}`, {
          method: 'POST',
          headers: {
            ...as(token),
            ...(version === undefined ? {} : { 'if-match': `"${version}"` }),
            'idempotency-key': `tenant-service-${dialect}-${String(++counter).padStart(8, '0')}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.text() };
      };
      const follow = async (token: string) => {
        const controller = new AbortController();
        const response = await fetch(`${origin}/api/live`, { headers: as(token), signal: controller.signal });
        let text = '';
        const done = (async () => {
          if (response.status !== 200 || !response.body) return;
          const decoder = new TextDecoder();
          try {
            for await (const chunk of response.body) text += decoder.decode(chunk as Uint8Array, { stream: true });
          } catch {
            /* aborted */
          }
        })();
        const stop = async () => {
          controller.abort();
          await done;
        };
        t.after(stop);
        if (response.status !== 200) text = await response.text();
        const events = () =>
          text
            .split('\n\n')
            .filter((block) => block.startsWith('event: '))
            .map((block) => ({ event: block.slice(7, block.indexOf('\n')), data: block.slice(block.indexOf('data: ') + 6) }));
        const until = async (seen: () => boolean) => {
          const deadline = Date.now() + 5000;
          while (!seen() && Date.now() < deadline) await new Promise((wait) => setTimeout(wait, 20));
          assert.ok(seen(), `timed out; the stream said: ${text}`);
        };
        if (response.status === 200) await until(() => events().some((event) => event.event === 'hello'));
        return {
          status: response.status,
          headers: response.headers,
          text: () => text,
          changes: () => events().filter((event) => event.event === 'change'),
          until,
          stop,
        };
      };

      // Reads: every row of its tenant in a granted table, none of another tenant's, and an ungranted table refused.
      assert.deepEqual(
        (await allPages(s.base, as(sync.token), 'limit=1&sort=id')).map((row) => row.id),
        ['north-1', 'north-2'],
      );
      assert.equal(await status(sync.token, '/item/north-2'), 200);
      assert.equal(await status(sync.token, '/item/south-1'), 404);
      assert.equal(await status(sync.token, '/note'), 403);

      // The stream: the service's tenant's changes reach it, another tenant's do not, and a member's bearer is not admitted.
      const stream = await follow(sync.token);
      assert.equal(stream.status, 200);
      // A member's token is a good credential of the wrong kind: refused in JSON with a bearer challenge, never a 500.
      const refused = await follow(alice.token);
      assert.equal(refused.status, 403, refused.text());
      assert.match(refused.headers.get('content-type') ?? '', /^application\/json/);
      assert.equal((JSON.parse(refused.text()) as { error: { code: string } }).error.code, 'forbidden');
      assert.match(refused.headers.get('www-authenticate') ?? '', /^Bearer.*error="insufficient_scope"/);

      // Commands: its role's, as service:sync in its tenant; another tenant's row and an ungranted command refused.
      const touched = await run(sync.token, '/item/north-1/commands/touch/v1', {}, 0);
      assert.equal(touched.status, 200, touched.body);
      assert.equal(await f.version('north-1'), 1);
      assert.deepEqual(await f.actors(), [`north service service:sync`]);
      await stream.until(() => stream.changes().length === 1);
      assert.match(stream.changes()[0].data, /north-1/);
      const crossed = await run(sync.token, '/item/south-1/commands/touch/v1', {}, 0);
      assert.equal(crossed.status, 403, crossed.body);
      assert.equal(await f.version('south-1'), 0);
      const stocked = await run(sync.token, '/item/commands/stock/v1', { id: 'north-9', name: 'North nine' });
      assert.equal(stocked.status, 403, stocked.body);
      assert.equal(await status(alice.token, '/item/north-9'), 404);
      // A member's write in another tenant is not this stream's to hear.
      assert.equal((await run(bob.token, '/item/south-2/commands/touch/v1', {}, 0)).status, 200);
      await new Promise((wait) => setTimeout(wait, 900));
      assert.equal(stream.changes().length, 1, stream.text());
      assert.doesNotMatch(stream.text(), /south/);

      // Observed on every request: a suspended tenant refuses it, and an active one answers again.
      await f.maintenance((admin) => admin.putTenant({ tenantId: 'north', status: 'suspended', expectedVersion: '1' }));
      assert.equal(await status(sync.token, '/item/north-1'), 403);
      assert.equal((await run(sync.token, '/item/north-1/commands/touch/v1', {}, 1)).status, 403);
      assert.equal(await f.version('north-1'), 1);
      await f.maintenance((admin) => admin.putTenant({ tenantId: 'north', status: 'active', expectedVersion: '2' }));
      assert.equal(await status(sync.token, '/item/north-1'), 200);

      // Revoked: the next request and a new stream are unauthenticated.
      await f.revoke(sync.tokenId);
      assert.equal(await status(sync.token, '/item/north-1'), 401);
      assert.equal((await follow(sync.token)).status, 401);
      await stream.stop();

      s.child.kill('SIGTERM');
      assert.equal(await s.closed, 0);
      for (const token of [sync.token, alice.token, bob.token]) assert.equal(s.output().includes(token), false);
      assert.equal(issued.err.includes(sync.token), false);
    },
  );
}
