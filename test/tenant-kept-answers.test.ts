/**
 * A tenant member's finished answer that is kept (server/tenant/tenantKeptAnswers.ts)
 * is the one the server would work out now, for the person asking: never
 * another tenant's, another role's or another row scope's, never one from
 * before a commit, and never given to a person who may no longer ask.
 *
 * Over HTTP, as an operator starts it, on both engines. Each question is asked
 * until it is answered without reading a row, so what is said of a kept answer
 * is said of one that was, and then something it was made from is changed.
 */
// test-lane: serial — a look says what the whole PostgreSQL server committed, so another file's writes would be seen as ours.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test, type TestContext } from 'node:test';
import type { ConnectionConfig } from '../packages/engine/src/server/connections.js';
import { keptAnswerCount } from '../packages/engine/src/server/http/keptAnswers.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { provisionPostgresReadAudit } from '../packages/mistri/src/adapters/readAudit/postgresReadAudit.js';
import { provisionSqliteReadAudit } from '../packages/mistri/src/adapters/readAudit/sqliteReadAudit.js';
import { createTenantAuthenticatedHttpServer } from '../packages/mistri/src/server/tenant/tenantAuthenticatedHttp.js';
import { prepareTenantStartup } from '../packages/mistri/src/server/tenant/tenantStartup.js';
import { backstopSql, readBackstopPlan } from '../packages/mistri/src/server/tenant/tenantBackstop.js';
import type { AppTenantPolicy } from '../packages/mistri/src/server/policy/appTenantPolicy.js';
import type { MembershipChange } from '../packages/mistri/src/server/tenant/tenantStore.js';
import { startLatencyProxy, type LatencyProxy } from '../e2e/support/latencyProxy.js';
import { holdPort } from './support/heldPort.js';
import { countStatements, type PgClientClass } from './support/sqlCount.js';
import { dropDedicatedPostgresDatabase, openTenantEngine, TENANT_DIALECTS, type TenantDialect } from './support/tenantDialects.js';

const appId = 'kept-tenants';
const password = 'Disposable-local-password-123!';
const binding = { appId, source: { id: 'business', connection: 'kept-business' }, storeId: 'kept-tenants-store' };
const DATABASE = `kept_answers_${randomUUID().replaceAll('-', '')}`;
const RUNTIME_ROLE = `kept_runtime_${randomUUID().slice(0, 8)}`;
const TABLES = ['kept_item', 'kept_zone'];
const SETUP = `
  CREATE TABLE kept_item (id text NOT NULL PRIMARY KEY, tenant_id text NOT NULL, keeper text NOT NULL, name text NOT NULL, due date);
  CREATE TABLE kept_zone (id text NOT NULL PRIMARY KEY, tenant_id text NOT NULL, name text NOT NULL);
  INSERT INTO kept_item VALUES ('n1','north','ann','North one','2020-01-01'), ('n2','north','ben','North two','2020-01-02'),
    ('s1','south','ann','South one','2020-01-01');
  INSERT INTO kept_zone VALUES ('z1','north','Hall'), ('z2','south','Yard');`;

type Answer = { status: number; headers: Headers; text: string; body: Record<string, unknown> };
type Role = 'member' | 'keeper' | 'plain';
const list = { q: 'item', limit: 50 };
const names = (answer: Answer) => {
  assert.equal(answer.status, 200, answer.text);
  return (answer.body.rows as Array<{ name: string }>).map((row) => row.name).sort();
};

async function deploy(
  t: TestContext,
  dialect: TenantDialect,
  options: { audited?: boolean; relay?: LatencyProxy; zoned?: boolean; backstop?: boolean } = {},
) {
  const engine = await openTenantEngine(dialect, { tables: TABLES, sqlite: SETUP, postgres: SETUP, database: DATABASE });
  const closing: Array<() => unknown> = [() => engine.close()];
  t.after(async () => {
    for (const close of closing.reverse()) await close();
  });
  await engine.provisionStore(binding);
  await engine.migrateCommandJournal();
  await engine.maintenance(binding, async (admin) => {
    for (const tenantId of ['north', 'south']) await admin.putTenant({ tenantId, status: 'active', expectedVersion: null });
  });
  const directory = mkdtempSync(join(tmpdir(), 'mistri-kept-tenants-'));
  closing.push(() => rmSync(directory, { recursive: true, force: true }));
  const appPath = join(directory, 'app.json'),
    policyFile = join(directory, 'policy.mjs');
  const manifest = {
    id: appId,
    name: 'Kept tenants',
    auth: {
      providers: ['email'],
      signUp: 'open',
      store: './auth.db',
      rows: 'tenant',
      roles: {
        member: { read: true, write: ['item'] },
        keeper: { read: true },
        plain: { read: ['item'] },
      },
    },
    sources: { business: { connection: binding.source.connection } },
    resources: {
      item: {
        physical: engine.id('kept_item'),
        owner: 'tenant',
        access: 'write',
        fields: { read: ['id', 'keeper', 'name', 'due'], write: ['id', 'keeper', 'name', 'due'] },
        ...(options.audited ? { audit: { reads: true } } : {}),
      },
      zone: { physical: engine.id('kept_zone'), owner: 'tenant', fields: { read: ['id', 'name'] } },
    },
    views: { items: { kind: 'list', from: 'item' }, zones: { kind: 'list', from: 'zone' } },
    home: 'items',
    nav: ['items', 'zones'],
    // Each tenant's days are counted in the zone its own row names, so a row is read before any question is.
    ...(options.zoned ? { ui: { timezone: { column: 'zone.name', default: 'Etc/UTC' } } } : {}),
  };
  writeFileSync(appPath, JSON.stringify(manifest));
  /* A keeper sees the items kept under their own name: a scope that names a person. */
  writeFileSync(
    policyFile,
    `const rows = (principal) => ({
       item: principal.roles.includes('keeper') ? { groups: [[{ column: 'keeper', op: '=', value: principal.membershipId.split(':')[1] }]] } : true,
       zone: true,
     });
     export default { kind: 'tenant', appId: ${JSON.stringify(appId)}, storeId: ${JSON.stringify(binding.storeId)},
       ownership: { item: { kind: 'tenant', column: 'tenant_id' }, zone: { kind: 'tenant', column: 'tenant_id' } },
       resolveMembershipRows: rows, resolveRows: rows };`,
  );
  const loaded = await loadApp(appPath);
  if (options.audited) {
    if (dialect === 'postgres') await provisionPostgresReadAudit(engine.url);
    else provisionSqliteReadAudit(engine.path);
  }
  /* Under the backstop the server reads as a role PostgreSQL's row security binds to the tenant its snapshot names. */
  let roles: Pick<ConnectionConfig, 'url' | 'owner' | 'backstop'> | undefined;
  if (options.backstop) {
    const { default: policy } = (await import(pathToFileURL(policyFile).href)) as { default: AppTenantPolicy };
    await engine.exec(backstopSql(await readBackstopPlan({ app: loaded.app, policy, url: engine.url, runtime: RUNTIME_ROLE })));
    await engine.exec(`ALTER ROLE ${RUNTIME_ROLE} LOGIN PASSWORD '${password}'`);
    closing.push(async () => {
      await engine.exec(`DROP OWNED BY ${RUNTIME_ROLE}`);
      await engine.exec(`DROP ROLE ${RUNTIME_ROLE}`);
    });
    const url = new URL(engine.url);
    url.username = RUNTIME_ROLE;
    url.password = encodeURIComponent(password);
    roles = { url: url.href, owner: engine.url, backstop: 'rls' };
  }
  const connection: ConnectionConfig = {
    id: binding.source.connection,
    name: binding.source.connection,
    url: engine.path || (options.relay ? options.relay.route(engine.url) : engine.url),
    source: 'config',
    writable: true,
    ...roles,
  };
  const prepared = await prepareTenantStartup({ loaded, connections: [connection], policyFile });
  const held = await holdPort(),
    origin = `http://127.0.0.1:${held.port}`;
  closing.push(() => held.release());
  const secret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = 'synthetic-kept-tenants-secret-at-least-thirty-two-characters';
  const auth = await createAppAuth(loaded, { baseURL: origin, trustedOrigins: [origin] }).finally(() => {
    if (secret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = secret;
  });
  closing.push(() => auth.close());
  const owner = await createTenantAuthenticatedHttpServer({
    loaded,
    auth,
    enrollment: prepared.enrollment,
    bound: { host: '127.0.0.1', port: held.port },
  });
  closing.push(async () => {
    owner.server.closeAllConnections();
    await owner.retire();
  });
  const specifier = 'pg';
  const pg = ((await import(specifier)) as { default: { Client: PgClientClass } }).default;
  const counter = countStatements(owner.server, pg.Client);
  closing.push(() => counter.restore());
  await held.adopt(owner.server);

  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };
  const enter = async (person: string, tenant: string, role: Role) => {
    const email = `${person}.${tenant}.${role}@example.test`;
    const signed = await call('/api/auth/sign-up/email', { name: person, email, password });
    assert.equal(signed.status, 200, signed.text);
    const accountId = String((signed.body.user as { id: string }).id);
    const cookie = signed.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const grant = (patch: Partial<MembershipChange> = {}) =>
      engine.maintenance(binding, async (admin) => {
        await admin.putMembership({
          tenantId: tenant,
          accountId,
          membershipId: `${tenant}:${person}:${role}`,
          status: 'active',
          roles: [role],
          validUntil: Date.now() + 600_000,
          expectedVersion: null,
          ...patch,
        });
      });
    await grant();
    const identity = { cookie, 'x-mistri-account': accountId };
    const select = (path: string) => `${path}?app=${appId}&tenant=${tenant}`;
    const opened = await call(select('/api/tenant/context/open'), {}, identity);
    assert.equal(opened.status, 200, opened.text);
    const lease = {
      ...identity,
      'x-mistri-tab': String(opened.body.tabId),
      'x-mistri-context': String(opened.body.context),
      'x-mistri-lease-revision': String(opened.body.revision),
    };
    /** What it answered, and the statements over the App's own tables it took. */
    const ask = async (path: string, body: unknown) => {
      counter.clear();
      const answer = await call(select(path), body, lease);
      const read = counter.requests.flatMap((request) => request.statements).filter((text) => /kept_(item|zone)/.test(text)).length;
      return Object.assign(answer, { read });
    };
    return {
      ask,
      items: async () => names(await ask('/api/run', list)),
      /** Asks until the answer is given back without a row being read. */
      kept: async (path: string = '/api/run', body: unknown = list) => {
        const before = keptAnswerCount();
        let last = await ask(path, body);
        for (let i = 0; i < 12; i++) {
          last = await ask(path, body);
          if (!last.read && keptAnswerCount() > before) return last;
        }
        return assert.fail(`never kept: ${path} ${last.text.slice(0, 300)}`);
      },
      /** Asks often enough for the answer to be kept, whoever's asking kept it. */
      warm: async () => {
        for (let i = 0; i < 4; i++) await ask('/api/run', list);
      },
      signOut: () => call('/api/auth/sign-out', {}, { cookie }),
      revoke: () => grant({ status: 'revoked', expectedVersion: '1' }),
    };
  };
  return { engine, enter, counter };
}

after(async () => {
  if (TENANT_DIALECTS.some(({ dialect, skip }) => dialect === 'postgres' && !skip)) await dropDedicatedPostgresDatabase(DATABASE);
});

for (const { dialect, skip } of TENANT_DIALECTS)
  describe(`a tenant member's kept answer (${dialect})`, { skip }, () => {
    test('is the one worked out, with its headers, and falls with a commit from anywhere', async (t) => {
      const { engine, enter } = await deploy(t, dialect);
      const ann = await enter('ann', 'north', 'member');
      const first = await ann.ask('/api/run', list);
      const kept = await ann.kept();
      assert.deepEqual(names(kept), names(first));
      // How long it took is said of the one it repeats.
      assert.deepEqual({ ...kept.body, ms: 0 }, { ...first.body, ms: 0 });
      assert.equal(kept.headers.get('mistri-reads'), first.headers.get('mistri-reads'));
      for (const header of ['tenant', 'context', 'tab', 'lease-revision'])
        assert.equal(kept.headers.get(`x-mistri-${header}`), first.headers.get(`x-mistri-${header}`), header);
      assert.equal(kept.headers.get('cache-control'), 'no-store');
      // The control connection's, which no pool of the server's has heard of.
      for (const name of ['Renamed', 'Renamed again', 'And again']) {
        await engine.exec('UPDATE kept_item SET name = ? WHERE id = ?', [name, 'n1']);
        assert.deepEqual(await ann.items(), ['North two', name].sort());
        assert.deepEqual(await ann.items(), ['North two', name].sort());
      }
      await engine.exec("DELETE FROM kept_item WHERE id = 'n2'");
      assert.deepEqual(await ann.items(), ['And again']);
    });

    test("is never another tenant's, another role's or another person's rows", async (t) => {
      const { enter } = await deploy(t, dialect);
      const [ann, bea, south] = [
        await enter('ann', 'north', 'member'),
        await enter('bea', 'north', 'member'),
        await enter('cat', 'south', 'member'),
      ];
      const [own, other] = [await enter('ann', 'north', 'keeper'), await enter('ben', 'north', 'keeper')];
      const plain = await enter('pat', 'north', 'plain');
      await ann.kept();
      // One role, one scope and one tenant are one reader; each asks what the last was answered.
      assert.equal((await bea.ask('/api/run', list)).read, 0, 'a colleague under the same grant is answered alike');
      const expected: Array<[string, typeof ann, string[]]> = [
        ['a colleague', bea, ['North one', 'North two']],
        ['another tenant', south, ['South one']],
        ['a scope naming ann', own, ['North one']],
        ['a scope naming ben', other, ['North two']],
        ['another role', plain, ['North one', 'North two']],
        ['the first', ann, ['North one', 'North two']],
      ];
      for (let round = 0; round < 5; round++) for (const [who, person, rows] of expected) assert.deepEqual(await person.items(), rows, who);
      // A role that may not read zones is refused them however often a colleague was answered.
      const zones = { q: 'zone', limit: 50 };
      await ann.kept('/api/run', zones);
      for (let i = 0; i < 4; i++) {
        const refused = await plain.ask('/api/run', zones);
        assert.equal('rows' in refused.body && (refused.body.rows as unknown[]).length > 0, false, refused.text);
        assert.doesNotMatch(refused.text, /Hall|Yard/);
      }
    });

    test('is withheld from a member revoked and a session signed out', async (t) => {
      const { enter } = await deploy(t, dialect);
      const [ann, bea, cat] = [
        await enter('ann', 'north', 'member'),
        await enter('bea', 'north', 'member'),
        await enter('cat', 'north', 'member'),
      ];
      await ann.kept();
      await bea.signOut();
      const out = await bea.ask('/api/run', list);
      assert.ok(out.status >= 400, out.text);
      assert.doesNotMatch(out.text, /North/);
      await ann.warm();
      await ann.revoke();
      const gone = await ann.ask('/api/run', list);
      assert.ok(gone.status >= 400, gone.text);
      assert.doesNotMatch(gone.text, /North/);
      assert.deepEqual(await cat.items(), ['North one', 'North two']);
    });

    test('holds counts, breakdowns and a batch of reads, each until a commit', async (t) => {
      const { engine, enter } = await deploy(t, dialect);
      const ann = await enter('ann', 'north', 'member');
      const batch = {
        reads: [
          { method: 'POST', path: '/api/run', body: list },
          { method: 'POST', path: '/api/counts', body: { items: ['item', 'zone'] } },
        ],
      };
      const counts = { items: ['item', 'zone'] };
      const before = (await ann.kept('/api/counts', counts)).text;
      const whole = await ann.kept('/api/boot', batch);
      assert.match(whole.text, /North one/);
      await engine.exec("INSERT INTO kept_item VALUES ('n3','north','ann','North three','2020-01-03')");
      assert.notEqual((await ann.ask('/api/counts', counts)).text, before);
      assert.match((await ann.ask('/api/boot', batch)).text, /North three/);
    });

    test('is not made where a read is audited: every one is written', async (t) => {
      const { enter } = await deploy(t, dialect, { audited: true });
      const ann = await enter('ann', 'north', 'member');
      const before = keptAnswerCount();
      for (let i = 0; i < 6; i++) assert.deepEqual(await ann.items(), ['North one', 'North two']);
      assert.equal(keptAnswerCount(), before);
    });

    test('is not made of the instant, and a day it says is asked again', async (t) => {
      const { enter } = await deploy(t, dialect);
      const ann = await enter('ann', 'north', 'member');
      const past = { q: 'item where due < today', limit: 50 };
      assert.deepEqual(names(await ann.kept('/api/run', past)), ['North one', 'North two']);
      const before = keptAnswerCount();
      for (let i = 0; i < 6; i++) await ann.ask('/api/run', { q: 'item where due < now', limit: 50 });
      assert.equal(keptAnswerCount(), before);
    });

    test("is counted in the reader's zone, and falls when the row that names it changes", async (t) => {
      const { engine, enter } = await deploy(t, dialect, { zoned: true });
      const ann = await enter('ann', 'north', 'member');
      const [day] = (await engine.all('SELECT count(*) AS n FROM kept_zone')) as Array<{ n: unknown }>;
      assert.equal(Number(day!.n), 2);
      // Two zones a day apart at any hour, and an item due on the later of the two days.
      const [ahead, behind] = ['Etc/GMT-14', 'Etc/GMT+12'];
      const dayIn = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
      await engine.exec('UPDATE kept_item SET due = ? WHERE id = ?', [dayIn(ahead), 'n1']);
      await engine.exec('UPDATE kept_zone SET name = ? WHERE id = ?', [ahead, 'z1']);
      const today = { q: 'item where due = today', limit: 50 };
      for (let i = 0; i < 6; i++) assert.deepEqual(names(await ann.ask('/api/run', today)), ['North one']);
      await engine.exec('UPDATE kept_zone SET name = ? WHERE id = ?', [behind, 'z1']);
      for (let i = 0; i < 6; i++) assert.deepEqual(names(await ann.ask('/api/run', today)), []);
      await engine.exec('UPDATE kept_zone SET name = ? WHERE id = ?', [ahead, 'z1']);
      assert.deepEqual(names(await ann.ask('/api/run', today)), ['North one']);
    });

    if (dialect === 'postgres') {
      test('costs one flight, its look and the membership in one message, and so does working it out to be kept', async (t) => {
        const relay = await startLatencyProxy(process.env.TABLEWALK_TEST_PG!, 0);
        t.after(() => relay.close());
        const { enter, counter, engine } = await deploy(t, dialect, { relay });
        const ann = await enter('ann', 'north', 'member');
        /** The round trips one request made: what a connection sent together is one. */
        const flights = async () => {
          const since = Date.now();
          const answer = await ann.ask('/api/run', list);
          // A COMMIT is not waited on: let it land before its flight is counted.
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { ...answer, flights: new Set(relay.statements(since).map(({ connection, flight }) => `${connection}:${flight}`)).size };
        };
        await ann.ask('/api/run', { q: 'zone', limit: 50 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        // Met, then asked beside which names a snapshot speaks for, then beside its look, then the look alone.
        for (const time of ['first', 'second', 'third']) {
          const answer = await flights();
          assert.ok(answer.read, `the ${time} is worked out`);
          assert.equal(answer.flights, 1, `the ${time}`);
        }
        let hit = await flights();
        for (let i = 0; i < 8 && hit.read; i++) hit = await flights();
        const sent = counter.on('/api/run', 'postgres');
        assert.equal(hit.read, 0);
        assert.equal(hit.flights, 1);
        assert.equal(sent.length, 1, sent.join('\n'));
        assert.match(sent[0]!, /^BEGIN[^;]*;[\s\S]*tenant_membership[\s\S]*pg_current_snapshot[\s\S]*COMMIT$/);
        // One that finds a commit is a round trip before the reads it could not save, and those are of what is there now.
        await engine.exec("UPDATE kept_item SET name = 'Renamed' WHERE id = 'n1'");
        const stale = await flights();
        assert.deepEqual(names(stale), ['North two', 'Renamed']);
        assert.equal(stale.flights, 2);
      });

      test("under the row-security backstop is still its tenant's alone, and falls with a commit", async (t) => {
        const { engine, enter } = await deploy(t, dialect, { backstop: true });
        const [ann, south] = [await enter('ann', 'north', 'member'), await enter('cat', 'south', 'member')];
        assert.deepEqual(names(await ann.kept()), ['North one', 'North two']);
        assert.deepEqual(names(await south.kept()), ['South one']);
        await engine.exec("UPDATE kept_item SET name = 'Renamed' WHERE id = 's1'");
        assert.deepEqual(await south.items(), ['Renamed']);
        assert.deepEqual(await ann.items(), ['North one', 'North two']);
      });

      test('costs no flight more where the zone is a row: the look leaves with the read of it', async (t) => {
        const relay = await startLatencyProxy(process.env.TABLEWALK_TEST_PG!, 0);
        t.after(() => relay.close());
        const { enter, counter } = await deploy(t, dialect, { relay, zoned: true });
        const ann = await enter('ann', 'north', 'member');
        const flown: number[] = [];
        let given = 0;
        for (let i = 0; i < 10; i++) {
          const since = Date.now();
          await ann.ask('/api/run', list);
          await new Promise((resolve) => setTimeout(resolve, 50));
          flown.push(new Set(relay.statements(since).map(({ connection, flight }) => `${connection}:${flight}`)).size);
          // The zone's own read is made every time; the list's are what is saved.
          if (!counter.on('/api/run', 'postgres').some((text) => text.includes('kept_item') && !text.startsWith('BEGIN'))) given++;
        }
        assert.ok(given >= 4, `given back ${given} times of ten`);
        // Worked out first, in the round trips it takes: none after it took more.
        assert.ok(Math.max(...flown) <= flown[0]!, flown.join());
      });
    }
  });
