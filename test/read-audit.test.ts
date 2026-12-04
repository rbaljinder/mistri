/**
 * The read audit (`audit: { reads: true }`): its store, the one row each
 * door writes, the refusal when a row cannot be written, coalescing, the
 * tenant and support rows, the CLI, and what it costs a request.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { QueryResult } from '../packages/engine/src/shared/reads.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { POOL_BUSY_MESSAGE, PoolBusy } from '../packages/engine/src/adapters/poolMetrics.js';
import { TenantUnavailableError } from '../packages/engine/src/server/evidence.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import type { Identity } from '../packages/mistri/src/server/auth/auth.js';
import { parsePagesConfig } from '../packages/engine/src/shared/page.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { resolveAppAccess } from '../packages/mistri/src/shared/appAccess.js';
import { authorizeResources } from '../packages/mistri/src/server/app/appAccess.js';
import { appEntrypoint } from '../packages/mistri/src/server/app/appEntrypoint.js';
import { loadAppRuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import {
  appendSqliteReadAudit,
  provisionSqliteReadAudit,
  readSqliteReadAudit,
  sqliteReadAuditReady,
} from '../packages/mistri/src/adapters/readAudit/sqliteReadAudit.js';
import { ReadAuditUnavailable, type ReadAuditRow } from '../packages/mistri/src/adapters/readAudit/readAudit.js';
import { closeAllReadAuditOutboxes, ReadAuditOutbox } from '../packages/mistri/src/adapters/readAudit/outbox.js';
import { DEFAULT_READ_AUDIT_COALESCE_MS, readAuditPolicyOf } from '../packages/mistri/src/shared/appModel.js';
import {
  auditEventFeed,
  READ_NOT_RECORDED,
  auditQuery,
  auditQueryRead,
  currentReadRoute,
  forgetReadAuditCoalescing,
  readRouteOf,
  ReadAuditFailed,
  withoutReadAudit,
  withReadKind,
  withReadRoute,
  type AuditedAccess,
  type ReadAuditSink,
} from '../packages/mistri/src/server/readAudit.js';
import { ensureAppReadAudit, readAppReadAudit, withReadAuditSink } from '../packages/mistri/src/server/readAuditStore.js';
import { withTenantReadAudit } from '../packages/mistri/src/server/tenant/tenantReadAudit.js';
import { runAuditCommand, sinceInstant } from '../packages/mistri/src/server/cli/auditCommand.js';
import { renderApiReadOpenApi } from '../packages/mistri/src/server/api/apiReadOpenApi.js';
import { tenantBatchRequest } from '../packages/mistri/src/shared/tenantBoot.js';
import { defineLoader, defineLoaders } from '../packages/mistri/src/server/commands/pageLoaders.js';
import { tenantReadRefusal } from '../packages/mistri/src/server/tenant/tenantReadRefusal.js';
import { composeTenantRecordPage } from '../packages/mistri/src/server/tenant/tenantCompose.js';
import { readAuditUnrecordable } from '../packages/mistri/src/server/build/checkReadAudit.js';
import { createApp } from './support/createApp.js';
import { statementsOf } from './support/statements.js';

const connection = 'audited-database';
const appId = 'audited-desk';
const viewer: Identity = { id: 'account-viewer', who: 'viewer@example.test', role: 'viewer' };

const manifest = parseAppConfig(
  {
    id: appId,
    name: 'Audited desk',
    connection,
    resources: { incident: { audit: { reads: true } }, service: {} },
    auth: {
      providers: ['email'],
      defaultRole: 'viewer',
      roles: { viewer: { read: ['incident', 'service'], export: ['incident', 'service'] } },
    },
    views: {
      incidents: { kind: 'list', from: 'incident', label: 'Incidents' },
      services: { kind: 'list', from: 'service', label: 'Services' },
    },
    home: 'incidents',
    nav: ['incidents', 'services'],
  },
  'read audit fixture',
);

function database(directory: string): string {
  const path = join(directory, 'desk.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE service (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE incident (id INTEGER PRIMARY KEY, name TEXT NOT NULL, service_id INTEGER REFERENCES service(id));
    INSERT INTO service VALUES (1, 'Identity'), (2, 'Billing');
    INSERT INTO incident VALUES (1, 'Sign-in is slow', 1), (2, 'Invoices doubled', 2), (3, 'Password reset fails', 1);
  `);
  db.close();
  return path;
}

interface Context {
  base: string;
  path: string;
  registry: Registry;
  host: AppHost;
  rows: () => ReturnType<typeof readSqliteReadAudit>;
  post: (path: string, body: Record<string, unknown>, headers?: Record<string, string>) => Promise<{ status: number; text: string }>;
}

async function fixture(
  run: (context: Context) => Promise<void>,
  provision = true,
  served: { app?: typeof manifest; loaders?: object; pages?: ReturnType<typeof parsePagesConfig> } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-read-audit-'));
  const path = database(directory);
  if (provision) await provisionStores({ sqlite: path }, { only: ['read-audit'] });
  const registry = new Registry();
  registry.add({ id: connection, name: 'Audited database', url: path, source: 'config' });
  const host: AppHost = {
    app: {
      path: join(directory, 'app.ts'),
      app: served.app ?? manifest,
      pages: served.pages ?? [],
      sources: {},
      ...(served.loaders ? { loaders: served.loaders as never } : {}),
    },
    pages: served.pages ?? [],
    auth: {
      spec: (served.app ?? manifest).auth!,
      store: join(directory, 'sessions.db'),
      handler: async () => {},
      close: async () => {},
      session: async (req: { headers: { cookie?: string } }) => (req.headers.cookie === 'session=viewer' ? viewer : null),
    },
  };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages: served.pages ?? [], views: [] });
  const reader = new DatabaseSync(path);
  forgetReadAuditCoalescing();
  try {
    server.listen(0, bound.host);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    bound.port = address.port;
    const base = `http://${bound.host}:${bound.port}`;
    await run({
      base,
      path,
      registry,
      host,
      rows: () => readSqliteReadAudit(reader, { app: appId, limit: 100 }),
      post: async (route, body, headers = {}) => {
        const response = await fetch(`${base}${route}`, {
          signal: AbortSignal.timeout(5_000),
          method: 'POST',
          headers: { Cookie: 'session=viewer', 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ app: appId, ...body }),
        });
        return { status: response.status, text: await response.text() };
      },
    });
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await closeAllReadAuditOutboxes();
    await registry.closeAll();
    reader.close();
    forgetReadAuditCoalescing();
    rmSync(directory, { recursive: true, force: true });
  }
}

const byId = (key: number) => ({ groups: [[{ column: 'id', op: '=', value: key }]] });

test('the store: provisioned only when asked, append-only, and a tampered layout is refused', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-read-audit-store-'));
  try {
    const path = database(directory);
    const db = new DatabaseSync(path);
    assert.equal(sqliteReadAuditReady(db), false, 'opening a database makes no store');
    const first = await provisionStores({ sqlite: path }, { only: ['read-audit'] });
    assert.equal(first.stores['read-audit']?.provisioned, true);
    const again = await provisionStores({ sqlite: path }, { only: ['read-audit'] });
    assert.equal(again.stores['read-audit']?.provisioned, false, 'the same layout again changes nothing');
    assert.equal(sqliteReadAuditReady(db), true);

    const row: ReadAuditRow = {
      at: new Date().toISOString(),
      app: appId,
      tenant: '',
      actor: 'account-1',
      resource: 'incident',
      route: 'page',
      record: '1',
    };
    appendSqliteReadAudit(db, row);
    /* --record also finds a list read that returned the record, by its exact id: "10" is not "1". */
    const list = { ...row, record: undefined, query: '{}', count: 2 };
    appendSqliteReadAudit(db, { ...list, ids: '["2","1"]' });
    appendSqliteReadAudit(db, { ...list, ids: '["10","21"]' });
    assert.deepEqual(
      readSqliteReadAudit(db, { record: '1', limit: 10 }).map((read) => read.record ?? read.ids),
      ['["2","1"]', '1'],
    );
    /* Paging is a keyset on the row id, and a time range has two ends: neither stops at the 10,000-row ceiling. */
    const [newest, middle, oldest] = readSqliteReadAudit(db, { limit: 10 });
    assert.deepEqual(
      readSqliteReadAudit(db, { before: newest.id, limit: 1 }).map((read) => read.id),
      [middle.id],
    );
    assert.deepEqual(
      readSqliteReadAudit(db, { before: middle.id, limit: 10 }).map((read) => read.id),
      [oldest.id],
    );
    assert.equal(readSqliteReadAudit(db, { until: row.at, limit: 10 }).length, 0, 'until is exclusive');
    assert.equal(
      readSqliteReadAudit(db, { since: row.at, until: new Date(Date.parse(row.at) + 60_000).toISOString(), limit: 10 }).length,
      3,
    );
    assert.throws(() => readSqliteReadAudit(db, { before: 0, limit: 10 }), /before/);
    assert.throws(() => readSqliteReadAudit(db, { until: 'later', limit: 10 }), /until/);
    assert.throws(() => db.exec(`UPDATE "__mistri_read_audit_row" SET actor = 'someone-else'`), /append-only/);
    assert.throws(() => db.exec(`DELETE FROM "__mistri_read_audit_row"`), /append-only/);
    assert.equal(readSqliteReadAudit(db, { limit: 10 }).length, 3);
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO "__mistri_read_audit_row" (at, app, tenant, actor, resource, route) VALUES (?, ?, '', 'a', 'incident', 'page')`,
          )
          .run(row.at, appId),
      /CHECK/,
      'a row is either one record or a query',
    );

    /* The layout check counts the triggers: one dropped is a store refused, not one quietly writable. */
    db.exec('DROP TRIGGER "__mistri_read_audit_row_no_delete"');
    assert.equal(sqliteReadAuditReady(db), false);
    assert.throws(() => appendSqliteReadAudit(db, row), /read audit store/i);
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an App that audits reads refuses to start on a database without the store, naming the command', async () => {
  await fixture(async ({ registry, host }) => {
    await assert.rejects(ensureAppReadAudit(registry, host), /mistri migrate stores up/);
  }, false);
});

test('each door writes one row before its rows leave, and an unaudited resource writes none', async () => {
  await fixture(async ({ registry, host, post, rows }) => {
    await ensureAppReadAudit(registry, host);

    const list = await post('/api/query', { table: 'incident', limit: 50 });
    assert.equal(list.status, 200, list.text);
    let written = rows();
    assert.equal(written.length, 1);
    assert.equal(written[0].route, 'page');
    assert.equal(written[0].actor, 'account-viewer');
    assert.deepEqual(written[0].roles, ['viewer'], 'the roles the reader held when it read');
    assert.equal(written[0].membership, undefined, 'a single App has no membership');
    assert.equal(written[0].resource, 'incident');
    assert.equal(written[0].tenant, '');
    assert.equal(written[0].count, 3);
    assert.deepEqual(JSON.parse(written[0].ids!).sort(), ['1', '2', '3']);
    assert.equal(written[0].record, undefined);
    assert.ok(!JSON.stringify(written[0]).includes('Sign-in is slow'), 'a field value is never stored');

    const one = await post('/api/query', { table: 'incident', filter: byId(1), limit: 1 });
    assert.equal(one.status, 200, one.text);
    written = rows();
    assert.equal(written.length, 2);
    assert.equal(written[0].record, '1');
    assert.equal(written[0].query, undefined);

    const picker = await post('/api/query', { table: 'incident', filter: byId(2), limit: 1 }, { 'x-mistri-read': 'picker' });
    assert.equal(picker.status, 200, picker.text);
    assert.equal(rows()[0].route, 'picker');

    const related = await post(
      '/api/query',
      { table: 'incident', filter: { groups: [[{ column: 'service_id', op: '=', value: 1 }]] }, limit: 20 },
      {
        'x-mistri-read': 'related',
      },
    );
    assert.equal(related.status, 200, related.text);
    written = rows();
    assert.equal(written[0].route, 'related');
    assert.deepEqual(JSON.parse(written[0].ids!).sort(), ['1', '3']);

    const exported = await post('/api/export', { q: 'incident', format: 'ndjson' });
    assert.equal(exported.status, 200, exported.text);
    assert.equal(rows()[0].route, 'export');

    const before = rows().length;
    const unaudited = await post('/api/query', { table: 'service', limit: 50 });
    assert.equal(unaudited.status, 200, unaudited.text);
    assert.equal(rows().length, before, 'a resource that does not audit its reads writes nothing');

    /* Coalescing: the same read again inside the minute is the one row; another page of it is a new read. */
    const again = await post('/api/query', { table: 'incident', limit: 50 });
    assert.equal(again.status, 200);
    assert.equal(rows().length, before);
    const nextPage = await post('/api/query', { table: 'incident', limit: 50, offset: 1 });
    assert.equal(nextPage.status, 200);
    assert.equal(rows().length, before + 1);
    const sameQueryOtherRoute = await post('/api/query', { table: 'incident', limit: 50 }, { 'x-mistri-read': 'related' });
    assert.equal(sameQueryOtherRoute.status, 200);
    assert.equal(rows().length, before + 2, 'a new route always writes');

    /* A record's readers are those who read it by its key and those a list showed it to. */
    const shown = (row: { record?: string; ids?: string }) =>
      row.record === '1' || (row.ids !== undefined && JSON.parse(row.ids).includes('1'));
    const listed = await readAppReadAudit(registry, host, { resource: 'incident', record: '1' });
    assert.deepEqual(
      listed.map((row) => row.id),
      rows()
        .filter((row) => row.resource === 'incident' && shown(row))
        .map((row) => row.id),
    );
    assert.equal(listed.filter((row) => row.record === '1').length, 1);
    assert.ok(
      listed.some((row) => row.route === 'page' && row.record === undefined),
      'the list page that showed it',
    );
    assert.ok(!listed.some((row) => row.route === 'picker'), 'the picker read record 2 alone');
  });
});

test('a composed record page asks its related lists as related reads, not as the page', async () => {
  const pages = parsePagesConfig(
    {
      pages: [
        {
          id: 'service-page',
          label: 'Service',
          base: 'service',
          sections: [{ kind: 'fields' }, { kind: 'list', from: 'incident', whose: 'service_id' }],
        },
      ],
    },
    'read audit pages',
  );
  await fixture(
    async ({ registry, host, post, rows }) => {
      await ensureAppReadAudit(registry, host);
      const composed = await post('/api/pages/compose', { page: 'service-page', key: { id: 1 }, rows: 10 });
      assert.equal(composed.status, 200, composed.text);
      assert.equal(JSON.parse(composed.text).planned, true);
      const written = rows();
      assert.ok(written.length >= 1, 'the related list read an audited resource');
      assert.ok(
        written.every((row) => row.resource === 'incident' && row.route === 'related'),
        JSON.stringify(written.map((row) => [row.resource, row.route])),
      );
      assert.deepEqual(JSON.parse(written[0].ids!).sort(), ['1', '3']);
    },
    true,
    { pages },
  );
});

test('a composed record page whose related-list audit write fails is refused whole: 503, no record data', async () => {
  const pages = parsePagesConfig(
    {
      pages: [
        {
          id: 'service-page',
          label: 'Service',
          base: 'service',
          sections: [{ kind: 'fields' }, { kind: 'list', from: 'incident', whose: 'service_id' }],
        },
      ],
    },
    'read audit pages',
  );
  await fixture(
    async ({ registry, host, path, post }) => {
      await ensureAppReadAudit(registry, host);
      const db = new DatabaseSync(path);
      db.exec('DROP TABLE "__mistri_read_audit_row"');
      db.close();
      const refused = await post('/api/pages/compose', { page: 'service-page', key: { id: 1 }, rows: 10 });
      assert.equal(refused.status, 503, refused.text);
      assert.deepEqual(JSON.parse(refused.text), READ_NOT_RECORDED);
      assert.ok(!refused.text.includes('Identity') && !refused.text.includes('Sign-in'), 'no record data');
    },
    true,
    { pages },
  );
});

test('a read on "is empty" or "is not empty" is recorded, and a query the audit cannot keep is a read not recorded, never a lost context', async () => {
  /* A field report: a page's `name is not empty` on an audited resource was refused as the tenant context lost. */
  await fixture(async ({ registry, host, post, rows }) => {
    await ensureAppReadAudit(registry, host);
    for (const q of ['incident name is not empty', 'incident name is empty']) {
      const exported = await post('/api/export', { q, format: 'ndjson' });
      assert.equal(exported.status, 200, exported.text);
      assert.equal(rows()[0].route, 'export');
      assert.match(rows()[0].query!, /"op":"is(Not)?Null"/);
    }
  });
  assert.equal(
    auditQuery([[{ path: 'name', op: 'isNotNull', value: undefined }]], [], 0),
    '{"offset":0,"sort":[],"where":[[{"op":"isNotNull","path":"name"}]]}',
  );
  const huge = [[{ path: 'name', op: 'in', value: Array.from({ length: 2_000 }, (_, at) => `value number ${at}`) }]];
  let thrown: unknown;
  try {
    auditQuery(huge, [], 0);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof ReadAuditFailed);
  assert.deepEqual(tenantReadRefusal(thrown), { status: 503, code: 'read_not_recorded', message: READ_NOT_RECORDED.error, said: true });
});

test('check refuses, by view and tab, a query over an audited resource that the read audit could not keep', async () => {
  const schema: DatabaseSchema = {
    label: 'audited',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'incident',
        name: 'incident',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'name', type: 'TEXT', nullable: true, primaryKey: false },
        ],
      },
    ],
  } as never;
  /* A view's query and a segment are each at most 500 characters; what reaches past what the audit keeps is a query
     naming many segments, each expanded where it is named. */
  const segments = Object.fromEntries(
    Array.from({ length: 60 }, (_, at) => [
      `named${at}`,
      { label: `Named ${at}`, query: `name in (${Array.from({ length: 40 }, (_, value) => `"n${at}v${value}"`).join(', ')})` },
    ]),
  );
  const app = (audit: boolean) =>
    parseAppConfig(
      {
        id: 'audited-check',
        name: 'Audited check',
        connection,
        resources: {
          incident: {
            ...(audit ? { audit: { reads: true } } : {}),
            segments: { ...segments, unnamed: { label: 'Unnamed', query: 'name is empty' } },
          },
        },
        auth: { providers: ['email'], defaultRole: 'viewer', roles: { viewer: { read: ['incident'] } } },
        views: {
          incidents: { kind: 'list', from: 'incident', query: 'name is not empty', tabs: ['unnamed'] },
          everything: { kind: 'list', from: 'incident', query: Object.keys(segments).join(' or ') },
        },
      },
      'check fixture',
    );
  const said = readAuditUnrecordable(app(true), schema);
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], /^view "everything": reads of incident are audited, and the read audit cannot record this query/);
  assert.deepEqual(readAuditUnrecordable(app(false), schema), []);
});

test('the tenant host says a read the audit could not record in the same words, however it was wrapped', () => {
  const failed = new ReadAuditFailed('x', { cause: new TenantUnavailableError() });
  for (const error of [failed, new Error('wrapped', { cause: failed })])
    assert.deepEqual(tenantReadRefusal(error), { status: 503, code: 'read_not_recorded', message: READ_NOT_RECORDED.error, said: true });
  assert.equal(tenantReadRefusal(new TenantUnavailableError()).code, 'tenant_temporarily_unavailable');
});

test('the tenant host says a read whose row the pool lent no writer is the server busy, with when to ask again', () => {
  const busy = new ReadAuditFailed('x', { cause: new Error('flush', { cause: new PoolBusy('write', 'queue_timeout') }) });
  for (const error of [busy, new Error('wrapped', { cause: busy })]) {
    const refusal = tenantReadRefusal(error);
    assert.deepEqual(
      { ...refusal, retryAfter: undefined },
      { status: 503, code: 'server_busy', message: POOL_BUSY_MESSAGE, said: true, retryAfter: undefined },
    );
    assert.ok(Number(refusal.retryAfter) > 0, 'Retry-After is said');
  }
  /* A store error is still the fixed refusal, and says no Retry-After of its own. */
  assert.deepEqual(tenantReadRefusal(new ReadAuditFailed('x', { cause: new Error('no such table') })), {
    status: 503,
    code: 'read_not_recorded',
    message: READ_NOT_RECORDED.error,
    said: true,
  });
});

test("a tenant App's composed record page asks its related lists through the related door too", async () => {
  const column = (name: string, primaryKey = false) => ({ name, type: 'INTEGER', nullable: false, primaryKey });
  const schema = {
    label: 'Desk',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [{ from: { table: 'incident', columns: ['service_id'] }, to: { table: 'service', columns: ['id'] } }],
    tables: [
      { id: 'service', name: 'service', schema: '', isView: false, columns: [column('id', true)] },
      { id: 'incident', name: 'incident', schema: '', isView: false, columns: [column('id', true), column('service_id')] },
    ],
  } as unknown as DatabaseSchema;
  const doors: Array<[string, string | undefined]> = [];
  const view = { base: 'incident', filter: { groups: [[{ column: 'service_id', op: '=', value: 1 }]] } };
  await withReadRoute('page', () =>
    composeTenantRecordPage({
      schema,
      planned: {
        page: {
          id: 'service-page',
          base: 'service',
          sections: [{ kind: 'fields' }, { kind: 'list', from: 'incident', whose: 'service_id' }],
        },
        plans: [{ index: 1, view }],
      },
      key: { id: 1 },
      rows: 10,
      tab: undefined,
      app: { resources: {} },
      ask: async (path, body) => {
        doors.push([`${path} ${(body.view as { base?: string } | undefined)?.base ?? ''}`.trim(), currentReadRoute()]);
        return { status: 200, body: { rows: [] } };
      },
    }),
  );
  assert.deepEqual(
    doors.find(([ask]) => ask === '/api/view/run incident'),
    ['/api/view/run incident', 'related'],
  );
  assert.deepEqual(
    doors.find(([ask]) => ask === '/api/view/run service'),
    ['/api/view/run service', 'page'],
    "the record's own row is the page's",
  );
});

test("a custom page's loader reads an audited resource: one row, by the custom-page door, for the right actor", async () => {
  const app = parseAppConfig(
    {
      id: appId,
      name: 'Audited desk',
      connection,
      resources: { incident: { audit: { reads: true } }, service: {} },
      auth: { providers: ['email'], defaultRole: 'viewer', roles: { viewer: { read: ['incident', 'service'] } } },
      views: {
        board: {
          kind: 'page',
          label: 'Board',
          component: { id: 'page-board', module: './pages/board.page.tsx', kind: 'page' },
          reads: ['incident'],
          loader: 'board',
        },
      },
      home: 'board',
      nav: ['board'],
    },
    'read audit custom page fixture',
  );
  const loaders = defineLoaders({
    board: defineLoader({
      reads: ['incident'],
      load: async ({ db }) => ({ names: (await db.incident.where({}).orderBy('id')).map((row) => String(row.name)) }),
    }),
  });
  await fixture(
    async ({ registry, host, post, rows }) => {
      await ensureAppReadAudit(registry, host);
      const loaded = await post('/api/pages/load', { page: 'board' });
      assert.equal(loaded.status, 200, loaded.text);
      assert.equal(JSON.parse(loaded.text).data.names.length, 3);
      const written = rows();
      assert.equal(written.length, 1, JSON.stringify(written));
      assert.equal(written[0].route, 'custom-page');
      assert.equal(written[0].actor, 'account-viewer');
      assert.deepEqual(written[0].roles, ['viewer']);
      assert.equal(written[0].resource, 'incident');
      assert.deepEqual(JSON.parse(written[0].ids!).sort(), ['1', '2', '3']);
    },
    true,
    { app, loaders },
  );
});

test('a row that cannot be written stops the read: 503, the fixed JSON refusal both hosts send, and no data', async () => {
  await fixture(async ({ registry, host, path, post }) => {
    await ensureAppReadAudit(registry, host);
    const db = new DatabaseSync(path);
    db.exec('DROP TABLE "__mistri_read_audit_row"');
    db.close();
    const refused = await post('/api/query', { table: 'incident', limit: 50 });
    assert.equal(refused.status, 503);
    assert.deepEqual(JSON.parse(refused.text), READ_NOT_RECORDED);
    assert.equal(READ_NOT_RECORDED.code, 'read_not_recorded');
    assert.ok(!refused.text.includes('Sign-in'), 'no audited data in the body');
    const unaudited = await post('/api/query', { table: 'service', limit: 50 });
    assert.equal(unaudited.status, 200, 'an unaudited resource is not held hostage by the audit store');
  });
});

test('a row the pool lent no writer is the server busy: 503 server_busy with Retry-After, which the client retries, and no data', async () => {
  await fixture(async ({ registry, host, base }) => {
    await ensureAppReadAudit(registry, host);
    const { adapter } = await registry.open(connection);
    /* The writer queue refuses as a full pool does (poolMetrics.ts), for the audit row's flush only: nothing else writes here. */
    const own = adapter as unknown as { queueWrite: unknown };
    own.queueWrite = () => Promise.reject(new PoolBusy('write', 'queue_timeout'));
    try {
      const refused = await fetch(`${base}/api/query`, {
        method: 'POST',
        headers: { Cookie: 'session=viewer', 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: appId, table: 'incident', limit: 50 }),
      });
      const text = await refused.text();
      assert.equal(refused.status, 503, text);
      assert.deepEqual(JSON.parse(text), { error: POOL_BUSY_MESSAGE, code: 'server_busy' });
      assert.ok(Number(refused.headers.get('retry-after')) > 0, 'Retry-After is said');
      assert.equal(refused.headers.get('cache-control'), 'no-store');
      assert.ok(!text.includes('Sign-in'), 'no audited data in the body');
    } finally {
      delete (own as { queueWrite?: unknown }).queueWrite;
    }
  });
});

test('the doors: api, mcp and assistant actors, every address, and a read by no door', async () => {
  const schema = {
    tables: [{ id: 'incident', columns: [{ name: 'id', primaryKey: true }, { name: 'name' }] }],
  } as unknown as DatabaseSchema;
  const appended: ReadAuditRow[] = [];
  const sink: ReadAuditSink = { app: appId, tenant: '', actor: 'account-7', append: async (row) => void appended.push(row) };
  const access = { audited: new Map([['incident', 'incident']]), readAudit: sink };
  const result = { columns: ['id', 'name'], rows: [{ id: 4, name: 'x' }] } as unknown as QueryResult;
  const read = (offset = 0) => auditQueryRead(access, schema, connection, { table: 'incident', offset } as never, result);
  forgetReadAuditCoalescing();

  await withReadRoute('api', () => read(), 'api-token:12');
  await withReadRoute('mcp', () => read(), 'api-token:13');
  await withReadRoute('assistant', () => read());
  assert.deepEqual(
    appended.map((row) => [row.route, row.actor]),
    [
      ['api', 'api-token:12'],
      ['mcp', 'api-token:13'],
      ['assistant', 'assistant:account-7'],
    ],
  );
  assert.ok(
    appended.every((row) => !JSON.stringify(row).includes('"x"')),
    'no field value',
  );

  await assert.rejects(read(1), ReadAuditFailed, 'a read by no door is refused');
  await withoutReadAudit(() => read(2));
  assert.equal(appended.length, 3, "the server's own read writes nothing");
  await assert.rejects(
    withReadRoute('page', () =>
      auditQueryRead({ audited: access.audited }, schema, connection, { table: 'incident', offset: 3 } as never, result),
    ),
    ReadAuditFailed,
    'a grant nobody gave a sink is refused',
  );
  const failing: ReadAuditSink = { ...sink, append: async () => Promise.reject(new Error('disk full')) };
  await assert.rejects(
    withReadRoute('page', () =>
      auditQueryRead({ ...access, readAudit: failing }, schema, connection, { table: 'incident', offset: 4 } as never, result),
    ),
    ReadAuditFailed,
  );
  /* A failed row is not remembered as written: the same read tries again. */
  await withReadRoute('page', () => read(4));
  assert.equal(appended.length, 4);

  assert.equal(readRouteOf('/api/query'), 'page');
  assert.equal(readRouteOf('/api/record'), 'page');
  assert.equal(readRouteOf('/api/query', { 'x-mistri-read': 'picker' }), 'picker');
  assert.equal(readRouteOf('/api/query', { 'x-mistri-read': 'related' }), 'related');
  assert.equal(readRouteOf('/api/query', { 'x-mistri-page': 'board' }), 'custom-page');
  assert.equal(readRouteOf('/api/pages/load'), 'custom-page');
  assert.equal(readRouteOf('/api/references'), 'picker');
  assert.equal(readRouteOf('/api/export'), 'export');
  /* A header refines a page's read only: it cannot relabel an export or an API read in the log. */
  assert.equal(readRouteOf('/api/export', { 'x-mistri-read': 'picker' }), 'export');
  assert.equal(readRouteOf('/api/v1/leads', { 'x-mistri-page': 'board' }), 'api');
  assert.equal(readRouteOf('/api/assistant/turn'), 'assistant');
  assert.equal(readRouteOf('/mcp'), 'mcp');
  assert.equal(readRouteOf('/api/v1/incidents'), 'api');
  /* `/api/view/run` is the shell's own list/related read, not the versioned API: it is a page read the header refines. */
  assert.equal(readRouteOf('/api/view/run'), 'page');
  assert.equal(readRouteOf('/api/view/run', { 'x-mistri-read': 'related' }), 'related');
  assert.equal(readRouteOf('/api/v1'), 'api');

  /* A batched read says what it is on its item (`POST /api/boot` with `reads`): audited by that door, the same vocabulary,
     and only a page's read is refined, as a header refines it. */
  const doorOf = (path: string, kind: string | undefined, route: Parameters<typeof withReadRoute>[0] = 'page') =>
    withReadRoute(route, () => withReadKind(path, kind, () => currentReadRoute()));
  assert.equal(doorOf('/api/query', 'picker'), 'picker');
  assert.equal(doorOf('/api/query', 'related'), 'related');
  assert.equal(doorOf('/api/query', undefined), 'page');
  assert.equal(doorOf('/api/query', 'export'), 'page', 'a word the header does not know says nothing');
  assert.equal(doorOf('/api/export', 'picker'), 'export');
  assert.equal(doorOf('/api/query', 'picker', 'assistant'), 'assistant', 'a request that came by another door keeps it');
});

test('an event feed page: one row per audited resource it names, the api door, a failed write refuses the page', async () => {
  const table = (id: string) => ({ id, columns: [{ name: 'id', primaryKey: true }, { name: 'name' }] });
  const schema = { tables: [table('incident'), table('service'), table('note')] } as unknown as DatabaseSchema;
  const appended: ReadAuditRow[] = [];
  const sink: ReadAuditSink = { app: appId, tenant: '', actor: 'api-token:7', append: async (row) => void appended.push(row) };
  const audited = new Map([
    ['incident', 'incident'],
    ['service', 'service'],
  ]);
  const items = [
    { resource: 'incident', key: { id: '1' } },
    { resource: 'incident', key: { id: '1' } },
    { resource: 'incident', key: { id: '2' } },
    { resource: 'service', key: { id: 9 } },
    { resource: 'note', key: { id: 5 } },
  ];
  forgetReadAuditCoalescing();
  await auditEventFeed({ audited, readAudit: sink }, schema, () => connection, items);
  assert.deepEqual(
    appended.map((row) => [row.resource, row.route, row.actor, row.count, row.ids, row.record, row.query]).sort(),
    [
      ['incident', 'api', 'api-token:7', 2, '["1","2"]', undefined, '"$events"'],
      ['service', 'api', 'api-token:7', 1, '["9"]', undefined, '"$events"'],
    ],
    'the unaudited note is not in the log',
  );
  const before = appended.length;
  await auditEventFeed({ audited }, schema, () => connection, []);
  await auditEventFeed({}, schema, () => connection, items);
  assert.equal(appended.length, before, 'an empty page, and an App that audits nothing, write nothing');
  await assert.rejects(
    auditEventFeed({ audited }, schema, () => connection, items),
    ReadAuditFailed,
    'a grant nobody gave a sink is refused',
  );
  forgetReadAuditCoalescing();
  const failing: ReadAuditSink = { ...sink, append: async () => Promise.reject(new Error('disk full')) };
  await assert.rejects(
    auditEventFeed({ audited, readAudit: failing }, schema, () => connection, items),
    ReadAuditFailed,
  );
});

test('a batch item says only what a picker or related read would have said', () => {
  const item = { method: 'POST', path: '/api/query', body: { table: 'item' } };
  assert.equal(tenantBatchRequest({ reads: [{ ...item, read: 'picker' }] })?.[0].read, 'picker');
  assert.equal(tenantBatchRequest({ reads: [{ ...item, read: 'related' }] })?.[0].read, 'related');
  assert.equal(tenantBatchRequest({ reads: [item] })?.[0].read, undefined);
  for (const read of ['export', 'custom-page', 'page', '', 1, null])
    assert.equal(tenantBatchRequest({ reads: [{ ...item, read }] }), undefined);
});

test('a tenant row carries its tenant, a support visit its operator, and one tenant never reads another', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-read-audit-tenant-'));
  try {
    const path = database(directory);
    await provisionStores({ sqlite: path }, { only: ['read-audit'] });
    const db = new DatabaseSync(path);
    const schema = { tables: [{ id: 'incident', columns: [{ name: 'id', primaryKey: true }] }] } as unknown as DatabaseSchema;
    const result = { columns: ['id'], rows: [{ id: 1 }] } as unknown as QueryResult;
    const audited: AuditedAccess = { audited: new Map([['incident', 'incident']]) };
    const append = async (row: ReadAuditRow) => appendSqliteReadAudit(db, row);
    forgetReadAuditCoalescing();

    const memberA = withTenantReadAudit(
      audited,
      { app: appId, tenant: 'a', actor: 'account-a', roles: ['front-desk', 'billing', 'front-desk'], membership: 'membership-a' },
      append,
    );
    const memberB = withTenantReadAudit(audited, { app: appId, tenant: 'b', actor: 'account-b' }, append);
    const support = withTenantReadAudit(audited, { app: appId, tenant: 'a', actor: 'support:operator-1', visit: 'visit-9' }, append);
    for (const access of [memberA, memberB, support])
      await withReadRoute('page', () =>
        auditQueryRead(access, schema, connection, { table: 'incident', filter: byId(1) } as never, result),
      );

    const a = readSqliteReadAudit(db, { tenant: 'a', limit: 10 });
    assert.deepEqual(a.map((row) => [row.tenant, row.actor, row.visit ?? null, row.record]).sort(), [
      ['a', 'account-a', null, '1'],
      ['a', 'support:operator-1', 'visit-9', '1'],
    ]);
    /* A member's line names its membership and its roles, sorted and once each; a support visit has neither. */
    assert.deepEqual(a.map((row) => [row.actor, row.roles ?? null, row.membership ?? null]).sort(), [
      ['account-a', ['billing', 'front-desk'], 'membership-a'],
      ['support:operator-1', null, null],
    ]);
    const b = readSqliteReadAudit(db, { tenant: 'b', limit: 10 });
    assert.deepEqual(
      b.map((row) => row.actor),
      ['account-b'],
      "tenant b's log holds none of a's rows",
    );

    const unwired = withTenantReadAudit(audited, { app: appId, tenant: 'a', actor: 'account-a' }, undefined);
    await assert.rejects(unwired.readAudit!.append({ ...a[0], at: new Date().toISOString() }, connection), TenantUnavailableError);
    const broken = withTenantReadAudit(audited, { app: appId, tenant: 'a', actor: 'account-a' }, () =>
      Promise.reject(new Error('writer paused')),
    );
    await assert.rejects(broken.readAudit!.append({ ...a[0] }, connection), TenantUnavailableError);
    assert.equal(
      withTenantReadAudit<AuditedAccess>({ audited: new Map() }, { app: appId, tenant: 'a', actor: 'x' }, append).readAudit,
      undefined,
      'nothing audited, no sink',
    );
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('mistri audit reads: --since, and its refusals', async () => {
  const now = Date.parse('2026-11-09T12:00:00.000Z');
  assert.equal(sinceInstant('24h', now), '2026-11-08T12:00:00.000Z');
  assert.equal(sinceInstant('30m', now), '2026-11-09T11:30:00.000Z');
  assert.equal(sinceInstant('2026-11-01T00:00:00Z', now), '2026-11-01T00:00:00.000Z');
  assert.equal(sinceInstant('yesterday', now), undefined);

  const lines: string[] = [];
  const write = (line: string) => void lines.push(line);
  const errors: string[] = [];
  const error = console.error;
  console.error = (line: string) => void errors.push(line);
  try {
    assert.equal(await runAuditCommand([], write), 1);
    assert.equal(await runAuditCommand(['--help'], write), 0);
    assert.match(lines.at(-1)!, /mistri audit reads/);
    assert.equal(await runAuditCommand(['writes'], write), 1);
    assert.equal(await runAuditCommand(['reads', '--since', 'soon'], write), 1);
    assert.equal(await runAuditCommand(['reads', '--limit', '0'], write), 1);
    assert.equal(await runAuditCommand(['reads', '--before', '0'], write), 1);
    assert.equal(await runAuditCommand(['reads', '--until', 'soon'], write), 1);
    assert.equal(await runAuditCommand(['reads', '--all', '--limit', '5'], write), 1);
    assert.equal(await runAuditCommand(['reads', '--resource'], write), 1);
    assert.equal(await runAuditCommand(['reads', '--app', join(tmpdir(), 'no-such-app-dir-mistri')], write), 1);
  } finally {
    console.error = error;
  }
  assert.ok(errors.some((line) => /not an audit command/.test(line)));
  assert.ok(errors.some((line) => /--since takes/.test(line)));
});

test('what it costs: one statement for an audited read, none for an unaudited one', async () => {
  await fixture(async ({ registry, host }) => {
    const releases: Array<() => void> = [];
    try {
      const resources = await loadAppRuntimeResources(registry, manifest, appEntrypoint(host, registry)!, (owner) =>
        releases.push(registry.lease(owner)),
      );
      const { adapter } = await registry.open(connection);
      const access = withReadAuditSink(
        resolveAppAccess(manifest, resources.schema, ['viewer']),
        { app: appId, tenant: '', actor: 'account-viewer' },
        adapter,
        connection,
      );
      const facade = authorizeResources(resources, access);
      const read = (table: string, offset: number) =>
        withReadRoute('page', () => facade.adapter.query({ table, limit: 50, offset } as never));
      /* Warm: the first read attests the store and prepares its statements. */
      await read('incident', 0);
      await read('service', 0);
      const audited = await statementsOf(() => read('incident', 1));
      const plain = await statementsOf(() => read('service', 1));
      const appends = audited.statements.filter((sql) => /__mistri_read_audit_row/.test(sql));
      assert.equal(appends.length, 1, audited.statements.join('\n'));
      assert.equal(
        audited.total - plain.total,
        1,
        `audited ${audited.total} vs unaudited ${plain.total}:\n${audited.statements.join('\n')}`,
      );
      assert.ok(!plain.statements.some((sql) => /__mistri_read_audit/.test(sql)));
    } finally {
      for (const release of releases.reverse()) release();
    }
  });
});

/** The writes an audited burst committed: a write transaction (BEGIN IMMEDIATE … COMMIT) that holds audit rows, or an audit row committed on its own. */
function auditCommits(statements: readonly string[]): { inserts: number; commits: number } {
  let inserts = 0;
  let commits = 0;
  let open: { rows: number } | undefined;
  for (const sql of statements) {
    if (/^\s*BEGIN IMMEDIATE\b/i.test(sql)) open = { rows: 0 };
    else if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql)) {
      if (open?.rows && /^\s*COMMIT/i.test(sql)) commits += 1;
      open = undefined;
    } else if (/INSERT INTO main\."__mistri_read_audit_row"/.test(sql)) {
      inserts += 1;
      if (open) open.rows += 1;
      else commits += 1;
    }
  }
  return { inserts, commits };
}

test('what a burst costs: eight audited reads at once share one or two writes, not eight', async () => {
  await fixture(async ({ registry, host, rows }) => {
    const releases: Array<() => void> = [];
    try {
      const resources = await loadAppRuntimeResources(registry, manifest, appEntrypoint(host, registry)!, (owner) =>
        releases.push(registry.lease(owner)),
      );
      const { adapter } = await registry.open(connection);
      const access = withReadAuditSink(
        resolveAppAccess(manifest, resources.schema, ['viewer']),
        { app: appId, tenant: '', actor: 'account-viewer' },
        adapter,
        connection,
      );
      const facade = authorizeResources(resources, access);
      const read = (offset: number) => withReadRoute('page', () => facade.adapter.query({ table: 'incident', limit: 50, offset } as never));
      await read(0);
      /* A page's boot: eight reads sent together, each its own query, so none is coalesced into another. */
      const burst = await statementsOf(() => Promise.all(Array.from({ length: 8 }, (_, i) => read(i + 1))));
      const { inserts, commits } = auditCommits(burst.statements);
      assert.equal(inserts, 8, 'every read keeps its own row');
      assert.ok(commits <= 2, `eight audited reads took ${commits} writes:\n${burst.statements.join('\n')}`);
      assert.equal(rows().length, 9);
    } finally {
      for (const release of releases.reverse()) release();
    }
  });
});

test('a burst whose write fails is refused whole: every read in it answers 503 and none hands out rows', async () => {
  await fixture(async ({ registry, host, path, post }) => {
    await ensureAppReadAudit(registry, host);
    const warm = await post('/api/query', { table: 'incident', limit: 1 });
    assert.equal(warm.status, 200, warm.text);
    const db = new DatabaseSync(path);
    db.exec('DROP TABLE "__mistri_read_audit_row"');
    db.close();
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => post('/api/query', { table: 'incident', limit: 50, offset: i })));
    for (const answer of answers) {
      assert.equal(answer.status, 503, answer.text);
      assert.deepEqual(JSON.parse(answer.text), READ_NOT_RECORDED);
      assert.ok(!answer.text.includes('Sign-in'), 'no audited data in the body');
    }
  });
});

test('the App API says which reads are audited, and that one it cannot record answers 503', () => {
  const definition = parseAppConfig(
    {
      id: 'directory',
      name: 'Directory',
      resources: { person: { audit: { reads: true } }, team: {} },
      auth: { roles: { reader: { read: true } } },
      home: 'people',
      views: { people: { kind: 'list', from: 'person' }, teams: { kind: 'list', from: 'team' } },
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        resources: { person: { fields: ['id', 'name'] }, team: { fields: ['id', 'name'] } },
      },
    },
    'openapi',
  );
  const table = (id: string) => ({
    id,
    name: id,
    schema: '',
    isView: false,
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
    ],
  });
  const catalog: DatabaseSchema = {
    label: 'Logical',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [table('person'), table('team')],
  };
  const { paths } = renderApiReadOpenApi(definition, catalog, { integers: 'number' }).document as unknown as {
    paths: Record<string, { get: Record<string, unknown> }>;
  };
  const operations = Object.values(paths).map((path) => path.get);
  const person = operations.filter(
    (operation) => String(operation.summary).includes('person') || String(operation.summary).includes('people'),
  );
  const team = operations.filter((operation) => String(operation.summary).includes('team'));
  assert.ok(person.length && team.length, JSON.stringify(Object.keys(paths)));
  assert.ok(person.every((operation) => operation['x-mistri-read-audit'] === true && /503/.test(String(operation.description))));
  assert.ok(team.every((operation) => operation['x-mistri-read-audit'] === undefined));
});

test('audit.reads options: parses coalesce and delivery, resolves policies, and refuses invalid values', () => {
  const make = (reads: unknown) =>
    parseAppConfig(
      {
        id: appId,
        name: 'Audited desk',
        connection,
        resources: { incident: { audit: { reads } } },
        views: { incidents: { kind: 'list', from: 'incident' } },
        home: 'incidents',
      },
      'read audit options',
    );

  const plain = make(true);
  assert.deepEqual(readAuditPolicyOf(plain.resources?.incident.audit?.reads), {
    coalesceMs: DEFAULT_READ_AUDIT_COALESCE_MS,
    delivery: 'sync',
  });

  const configured = make({ coalesce: '1 hour', delivery: 'outbox' });
  assert.deepEqual(configured.resources?.incident.audit?.reads, { coalesce: '1 hour', delivery: 'outbox' });
  assert.deepEqual(readAuditPolicyOf(configured.resources?.incident.audit?.reads), {
    coalesceMs: 3_600_000,
    delivery: 'outbox',
  });

  const uncoalesced = make({ coalesce: false });
  assert.deepEqual(readAuditPolicyOf(uncoalesced.resources?.incident.audit?.reads), {
    coalesceMs: 0,
    delivery: 'sync',
  });

  assert.throws(() => make(false), /reads/);
  assert.throws(() => make({ coalesce: 'soon' }), /coalesce/);
  assert.throws(() => make({ coalesce: '0 seconds' }), /coalesce/);
  assert.throws(() => make({ delivery: 'async' }), /delivery/);
  assert.throws(() => make({ extra: 1 }), /no "extra"/);
});

test('configurable coalescing: coalesce: false writes every repeat read; coalesce: 1 hour suppresses repeats beyond 1 minute', async () => {
  const schema = {
    tables: [{ id: 'incident', columns: [{ name: 'id', primaryKey: true }, { name: 'name' }] }],
  } as unknown as DatabaseSchema;
  const result = { columns: ['id', 'name'], rows: [{ id: 1, name: 'x' }] } as unknown as QueryResult;

  const appended: Array<{ row: ReadAuditRow; delivery: string | undefined }> = [];
  const sink: ReadAuditSink = {
    app: appId,
    tenant: '',
    actor: 'account-7',
    append: async (row, _conn, delivery) => void appended.push({ row, delivery }),
  };

  // coalesce: false disables deduplication completely
  forgetReadAuditCoalescing();
  const uncoalesced: AuditedAccess = {
    audited: new Map([['incident', 'incident']]),
    auditPolicies: new Map([['incident', { coalesceMs: 0, delivery: 'sync' }]]),
    readAudit: sink,
  };
  await withReadRoute('page', () => auditQueryRead(uncoalesced, schema, connection, { table: 'incident', limit: 50 } as never, result));
  await withReadRoute('page', () => auditQueryRead(uncoalesced, schema, connection, { table: 'incident', limit: 50 } as never, result));
  assert.equal(appended.length, 2, 'coalesce: false records every repeat read');
  assert.equal(appended[0].delivery, 'sync');

  // coalesce: 1 hour keeps suppressing well past the 60s default, then writes once expired
  appended.length = 0;
  forgetReadAuditCoalescing();
  const realNow = Date.now;
  let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
  Date.now = () => clock;
  try {
    const hourly: AuditedAccess = {
      audited: new Map([['incident', 'incident']]),
      auditPolicies: new Map([['incident', { coalesceMs: 3_600_000, delivery: 'outbox' }]]),
      readAudit: sink,
    };
    await withReadRoute('page', () => auditQueryRead(hourly, schema, connection, { table: 'incident', limit: 50 } as never, result));
    assert.equal(appended.length, 1);
    assert.equal(appended[0].delivery, 'outbox');

    clock += 10 * 60_000; // +10 minutes (past default 60s, still inside 1 hour)
    await withReadRoute('page', () => auditQueryRead(hourly, schema, connection, { table: 'incident', limit: 50 } as never, result));
    assert.equal(appended.length, 1, 'still coalesced inside 1 hour window');

    clock += 51 * 60_000; // +61 minutes total (past 1 hour)
    await withReadRoute('page', () => auditQueryRead(hourly, schema, connection, { table: 'incident', limit: 50 } as never, result));
    assert.equal(appended.length, 2, 'writes again once 1 hour window expires');
  } finally {
    Date.now = realNow;
    forgetReadAuditCoalescing();
  }
});

test('ReadAuditOutbox: commits locally while remote is blocked, drains concurrently enqueued rows, recovers after crash, and fails closed at maxRows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-outbox-'));
  const filePath = join(dir, 'outbox.db');
  const sample = (record: string): ReadAuditRow => ({
    at: new Date().toISOString(),
    app: appId,
    tenant: '',
    actor: 'account-1',
    resource: 'incident',
    route: 'page',
    record,
  });

  // The outbox drainer timer is unref'd so it never holds a server open; keep the test event loop alive until the drainer fires.
  const keepAlive = setInterval(() => {}, 50);
  try {
    // 1. Local commit resolves even when remote flush is blocked, and rows enqueued mid-flush are not stranded.
    const delivered: ReadAuditRow[] = [];
    let releaseFirst: (() => void) | undefined;
    let firstBlocked = true;
    let flushEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      flushEntered = resolve;
    });
    const box = new ReadAuditOutbox(
      'test-outbox-1',
      async (rows) => {
        if (firstBlocked) {
          firstBlocked = false;
          flushEntered();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        delivered.push(...rows);
      },
      { filePath, maxRows: 100 },
    );

    await box.enqueue(sample('1'));
    assert.equal(box.pending, 1, 'local WAL commit returned before remote flush finished');
    await entered;
    // Enqueue a second row while the first remote batch is still in flight.
    await box.enqueue(sample('2'));
    releaseFirst!();
    await box.flush();
    assert.equal(box.pending, 0);
    assert.deepEqual(
      delivered.map((r) => r.record),
      ['1', '2'],
      'both initial and mid-flight enqueued rows drained cleanly',
    );
    await box.close();

    // 2. Crash recovery + fail-closed maxRows cap.
    const crashPath = join(dir, 'crash.db');
    const failing = new ReadAuditOutbox(
      'test-outbox-crash',
      async () => {
        throw new Error('remote db offline');
      },
      { filePath: crashPath, maxRows: 2 },
    );
    await failing.enqueue(sample('10'));
    await failing.enqueue(sample('11'));
    await assert.rejects(() => failing.enqueue(sample('12')), ReadAuditUnavailable, 'backlog cap fails closed');
    await failing.close(200);

    // Reopen on the same SQLite WAL file after simulated crash: rows recover and drain automatically.
    const recovered: ReadAuditRow[] = [];
    const resumed = new ReadAuditOutbox(
      'test-outbox-crash',
      async (rows) => {
        recovered.push(...rows);
      },
      { filePath: crashPath, maxRows: 2 },
    );
    assert.equal(resumed.pending, 2, 'undelivered rows survived close/restart');
    await resumed.flush();
    assert.equal(resumed.pending, 0);
    assert.deepEqual(
      recovered.map((r) => r.record),
      ['10', '11'],
    );
    await resumed.close();
  } finally {
    clearInterval(keepAlive);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outbox delivery end-to-end: audited reads commit via local WAL outbox and flush before readAppReadAudit', async () => {
  const outboxDir = mkdtempSync(join(tmpdir(), 'mistri-outbox-e2e-'));
  const previousOutboxDir = process.env.MISTRI_READ_AUDIT_OUTBOX_DIR;
  process.env.MISTRI_READ_AUDIT_OUTBOX_DIR = outboxDir;
  const outboxApp = parseAppConfig(
    {
      id: appId,
      name: 'Audited desk (outbox)',
      connection,
      resources: { incident: { audit: { reads: { delivery: 'outbox', coalesce: '1 hour' } } }, service: {} },
      auth: {
        providers: ['email'],
        defaultRole: 'viewer',
        roles: { viewer: { read: ['incident', 'service'] } },
      },
      views: {
        incidents: { kind: 'list', from: 'incident', label: 'Incidents' },
        services: { kind: 'list', from: 'service', label: 'Services' },
      },
      home: 'incidents',
      nav: ['incidents', 'services'],
    },
    'outbox e2e fixture',
  );
  try {
    await fixture(
      async ({ registry, host, post }) => {
        await ensureAppReadAudit(registry, host);
        const first = await post('/api/query', { table: 'incident', limit: 50 });
        assert.equal(first.status, 200, first.text);
        const repeat = await post('/api/query', { table: 'incident', limit: 50 });
        assert.equal(repeat.status, 200, repeat.text);
        const recorded = await readAppReadAudit(registry, host, { resource: 'incident', limit: 10 });
        assert.equal(recorded.length, 1, 'outbox flushed before readAppReadAudit and coalesced repeat read');
        assert.equal(recorded[0].route, 'page');
        assert.deepEqual(JSON.parse(recorded[0].ids!).sort(), ['1', '2', '3']);
      },
      true,
      { app: outboxApp },
    );
  } finally {
    if (previousOutboxDir === undefined) delete process.env.MISTRI_READ_AUDIT_OUTBOX_DIR;
    else process.env.MISTRI_READ_AUDIT_OUTBOX_DIR = previousOutboxDir;
    rmSync(outboxDir, { recursive: true, force: true });
  }
});

test('read-audit upgrade: pre-1.1.0 SQLite store lacking the link route upgrades in place, preserves rows, and refuses tampered layouts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-read-audit-upgrade-'));
  const file = join(dir, 'audit.db');
  const tamperedFile = join(dir, 'tampered.db');
  try {
    // Provision the current layout first to get exact store_meta, app_setting, indexes, and triggers,
    // then rewrite the log table to the exact pre-1.1.0 9-route CHECK constraint (without 'link').
    new DatabaseSync(file).close();
    provisionSqliteReadAudit(file);
    let db = new DatabaseSync(file);
    try {
      const tableName = '__mistri_read_audit_row';
      const currentDdl = (
        db.prepare(`SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(tableName) as { sql: string }
      ).sql;
      const oldDdl = currentDdl.replace(", 'link')", ')');
      assert.notEqual(oldDdl, currentDdl, 'current read-audit DDL should include link route');
      const triggers = db
        .prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`)
        .all(tableName) as Array<{ name: string; sql: string }>;
      const indexes = db
        .prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`)
        .all(tableName) as Array<{ name: string; sql: string }>;
      db.exec(`DROP TABLE "${tableName}"`);
      db.exec(oldDdl);
      for (const idx of indexes) db.exec(idx.sql);
      for (const trg of triggers) db.exec(trg.sql);

      // Seed a pre-upgrade row with an explicit id.
      db.prepare(
        `INSERT INTO "${tableName}" (id, at, app, tenant, actor, visit, resource, route, record_key, query_json, row_count, ids_json, command, roles_json, membership, scope)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, 1, ?, NULL, ?, NULL, NULL)`,
      ).run(42, '2026-01-02T00:00:00.000Z', 'desk', '', 'user:1', 'incident', 'page', '{"id":1}', '["1"]', '["viewer"]');

      assert.equal(sqliteReadAuditReady(db), false);
    } finally {
      db.close();
    }

    const upgraded = provisionSqliteReadAudit(file);
    assert.equal(upgraded.provisioned, true);

    db = new DatabaseSync(file);
    try {
      assert.equal(sqliteReadAuditReady(db), true);

      // Existing row and its exact id survived the rebuild.
      const existing = readSqliteReadAudit(db, { app: 'desk', limit: 10 });
      assert.equal(existing.length, 1);
      assert.equal(existing[0].id, 42);
      assert.equal(existing[0].route, 'page');

      // New 'link' route is now accepted, and re-running provision is idempotent.
      appendSqliteReadAudit(db, {
        at: '2026-01-03T00:00:00.000Z',
        app: 'desk',
        tenant: '',
        actor: 'link:abc',
        resource: 'incident',
        route: 'link',
        record: '1',
      });
      const after = readSqliteReadAudit(db, { app: 'desk', limit: 10 });
      assert.equal(after.length, 2);
      assert.equal(after[0].route, 'link');
    } finally {
      db.close();
    }
    assert.equal(provisionSqliteReadAudit(file).provisioned, false);

    // Tampered/foreign layout is still strictly refused.
    const tampered = new DatabaseSync(tamperedFile);
    try {
      tampered.exec('CREATE TABLE "__mistri_read_audit_row" (id INTEGER PRIMARY KEY, bogus TEXT)');
    } finally {
      tampered.close();
    }
    assert.throws(() => provisionSqliteReadAudit(tamperedFile), ReadAuditUnavailable);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
