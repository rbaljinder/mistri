/**
 * The views a tenant App's member saves (server/tenant/tenantSavedViews.ts): kept in the App's own database for that
 * member in that tenant, never in a file on the server; carried by the tenant's archive, and gone with the membership or
 * the tenant. Over HTTP as a deployment serves the clinic, and on the rows themselves; on SQLite, and on PostgreSQL
 * where `TABLEWALK_TEST_PG` names a server.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import {
  openPostgresSavedViews,
  openSqliteSavedViews,
  provisionPostgresSavedViews,
  provisionSqliteSavedViews,
  SAVED_VIEWS_LIMITS,
  type SavedViewsStore,
} from '../packages/mistri/src/adapters/savedViews/savedViews.js';
import {
  ARCHIVED_VIEWS,
  forgetPostgresMemberViews,
  forgetSqliteMemberViews,
} from '../packages/mistri/src/adapters/savedViews/tenantSavedViewRows.js';
import { declaredStores } from '../packages/mistri/src/server/stores/declaredStores.js';
import { collectTenantArchive } from '../packages/mistri/src/server/tenant/tenantArchiveCollector.js';
import { importTenantArchiveToPostgres, importTenantArchiveToSqlite } from '../packages/mistri/src/server/tenant/tenantArchiveImport.js';
import { eraseTenantData } from '../packages/mistri/src/server/tenant/tenantErase.js';
import { tenantSavedViews } from '../packages/mistri/src/server/tenant/tenantSavedViews.js';
import { appSavesViews, viewSavesViews, type AppDef } from '../packages/mistri/src/shared/appModel.js';
import { startClinic, type Engine } from './support/clinicFixture.ts';
import { liveSkip } from './live.js';
import { scratch } from './support/scratch.js';
import { pgClient, uuidPostgresDatabase } from './support/tenantDialects.js';

const LIVE = process.env.TABLEWALK_TEST_PG;
const ENGINES: ReadonlyArray<[Engine, false | string]> = [
  ['sqlite', false],
  ['postgres', liveSkip('postgres', LIVE) as false | string],
];
const mine = [{ name: 'Mine', query: 'q=SECRETNAME' }];
const importTenantArchive = async (archivePath: string, target: string) =>
  target.startsWith('postgres')
    ? importTenantArchiveToPostgres({ archivePath, targetUrl: target })
    : importTenantArchiveToSqlite({ archivePath, targetDbPath: target });
const ownership = { task: { kind: 'tenant', column: 'tenant_id' } } as const;
const TASK = 'CREATE TABLE task (id text PRIMARY KEY, tenant_id text NOT NULL)';

for (const [engine, skip] of ENGINES) {
  test("a member's saved views are kept in the clinic's database and in no file", { skip }, async (t) => {
    const { host, workspace, url } = await startClinic(t, engine);
    const north = await host.tenant('north', { roles: ['owner'] });
    const colleague = await host.tenant('north', { roles: ['owner'] });
    const south = await host.tenant('south', { roles: ['owner'] });
    const file = workspace.path('config/mistri/filters.json');
    const read = async (who: typeof north) => (await (await who.request('/api/filters')).json()) as { store: string; filters: object };
    const save = async (who: typeof north, list: string, filters: unknown, more: object = {}) => {
      const reply = await who.request('/api/filters/save', { method: 'POST', json: { list, filters, ...more } });
      return { status: reply.status, body: (await reply.json()) as { error?: string } };
    };

    // What an earlier version filed for south's owner, beside another App's section that is not this one's to move.
    mkdirSync(workspace.path('config/mistri'), { recursive: true });
    const section = `clinic\u0000south\u0000${south.account.accountId}`;
    writeFileSync(file, JSON.stringify({ [section]: { patients: mine }, 'other\u0000south\u0000x': { patients: mine } }));

    assert.deepEqual(await read(north), { store: 'account', filters: {} });
    assert.deepEqual(await save(north, 'patients', mine), { status: 200, body: { ok: true } });
    assert.deepEqual((await read(north)).filters, { patients: mine });
    assert.deepEqual((await read(colleague)).filters, {}, "a colleague reads none of the member's");
    assert.ok(!readFileSync(file, 'utf8').includes(north.account.accountId), "the server's disk holds none of it");

    // Moved out of the old file the first time their owner is here, and only theirs.
    assert.deepEqual((await read(south)).filters, { patients: mine });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object), ['other\u0000south\u0000x']);
    assert.deepEqual((await read(south)).filters, { patients: mine });

    // A list the App lacks, one the member is not shown, and a page that is no list keep nothing.
    for (const list of ['no-such-list', 'clinics', 'book-room', 'constructor', 'table:no_such_table'])
      assert.equal((await save(north, list, mine)).status, 404, list);
    for (const [list, filters] of [
      ['', mine],
      ['patients', 'q=x'],
      ['patients', [{ name: 'x' }]],
      ['patients', [{ name: 'x', query: 'q'.repeat(SAVED_VIEWS_LIMITS.query + 1) }]],
    ] as const)
      assert.equal((await save(north, list, filters)).status, 400, JSON.stringify(filters).slice(0, 40));

    assert.equal((await save(north, 'patients', null)).status, 200);
    assert.deepEqual((await read(north)).filters, {});

    const store = engine === 'sqlite' ? openSqliteSavedViews(url) : await openPostgresSavedViews(url);
    t.after(() => store.close());
    const owned = { app: 'clinic', tenant: 'south', account: south.account.accountId };
    assert.deepEqual(await store.read(owned), { patients: mine }, 'the row is the tenant and the account the session named');
  });

  describe(`saved views as a tenant's rows (${engine})`, { skip }, () => {
    const place = async (t: { after(work: () => unknown): void }, provisioned = true) => {
      if (engine === 'sqlite') {
        const url = `${scratch(t as never, 'mistri-saved-views-').directory}/app.db`;
        const db = new DatabaseSync(url);
        db.exec(TASK);
        if (provisioned) provisionSqliteSavedViews(url);
        const store: SavedViewsStore | undefined = provisioned ? openSqliteSavedViews(url) : undefined;
        t.after(async () => {
          await store?.close();
          db.close();
        });
        return {
          url,
          store: store!,
          source: { path: url },
          forget: async (tenant: string, account: string) => forgetSqliteMemberViews(db, 'desk', tenant, account),
        };
      }
      const owned = await uuidPostgresDatabase('tw_saved_views');
      const control = await pgClient(owned.url);
      await control.query(TASK);
      if (provisioned) await provisionPostgresSavedViews(owned.url);
      const store: SavedViewsStore | undefined = provisioned ? await openPostgresSavedViews(owned.url) : undefined;
      t.after(async () => {
        await store?.close();
        await control.end();
        await owned.drop();
      });
      return {
        url: owned.url,
        store: store!,
        source: { url: owned.url },
        forget: (tenant: string, account: string) => forgetPostgresMemberViews(control, 'desk', tenant, account),
      };
    };
    const who = (tenant: string, account: string) => ({ app: 'desk', tenant, account });

    test('a second view of a list replaces the first, and an older one never does', async (t) => {
      const { store } = await place(t);
      await store.write(who('acme', 'ada'), 'tasks', mine);
      const newer = [{ name: 'Newer', query: 'done = false' }];
      await store.write(who('acme', 'ada'), 'tasks', newer);
      await store.adopt(who('acme', 'ada'), 'tasks', mine);
      await store.adopt(who('acme', 'ada'), 'other', mine);
      assert.deepEqual(await store.read(who('acme', 'ada')), { tasks: newer, other: mine });
    });

    test('they leave with the member, with the tenant, and travel in its archive', async (t) => {
      const from = await place(t);
      for (const [tenant, account] of [
        ['acme', 'ada'],
        ['acme', 'bo'],
        ['birch', 'ada'],
      ] as const)
        await from.store.write(who(tenant, account), 'tasks', mine);

      await from.forget('acme', 'bo');
      assert.deepEqual(await from.store.read(who('acme', 'bo')), {});
      assert.deepEqual(await from.store.read(who('acme', 'ada')), { tasks: mine });

      const archive = await collectTenantArchive({ app: 'desk', tenantId: 'acme', ownership, source: from.source });
      const line = JSON.parse(archive.files[ARCHIVED_VIEWS]!) as Record<string, unknown>;
      assert.deepEqual([line.owner, line.key, JSON.parse(String(line.value_json))], ['ada', 'tasks', mine]);

      const file = `${scratch(t, 'mistri-saved-views-').directory}/acme.json`;
      writeFileSync(file, JSON.stringify(archive));
      const to = await place(t);
      const restored = await importTenantArchive(file, to.url);
      assert.equal(restored.ok, true, restored.error);
      assert.equal(restored.savedViews, 1);
      assert.deepEqual(await to.store.read(who('acme', 'ada')), { tasks: mine });
      // A database that keeps none is restored all the same, and says what it left out.
      const bare = await importTenantArchive(file, (await place(t, false)).url);
      assert.deepEqual([bare.ok, bare.savedViews, bare.savedViewsLeftOut], [true, undefined, 1], bare.error);

      const erase = { app: 'desk', tenantId: 'acme', ownership, target: from.url };
      assert.equal((await eraseTenantData({ ...erase, dryRun: true })).savedViewsDeleted, 1);
      assert.deepEqual(await from.store.read(who('acme', 'ada')), { tasks: mine }, 'a dry run erases nothing');
      assert.equal((await eraseTenantData({ ...erase, confirm: 'acme' })).savedViewsDeleted, 1);
      assert.deepEqual(await from.store.read(who('acme', 'ada')), {});
      assert.deepEqual(await from.store.read(who('birch', 'ada')), { tasks: mine }, "another tenant's stay");
    });
  });
}

test('without a store nothing is kept, and nothing is filed instead', async (t) => {
  const { directory } = scratch(t, 'mistri-saved-views-');
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = directory;
  t.after(() => (saved === undefined ? delete process.env.XDG_CONFIG_HOME : (process.env.XDG_CONFIG_HOME = saved)));
  const said = t.mock.method(console, 'error', () => {});
  const path = `${directory}/app.db`;
  new DatabaseSync(path).close();
  const views = { tasks: { table: 'task' } };
  const service = tenantSavedViews({ id: 'desk', name: 'Desk', views } as unknown as AppDef, { path });
  const owner = { app: 'desk', tenant: 'acme', account: 'ada' };
  assert.deepEqual(await service.read(owner, views), { store: 'none', filters: {} });
  const refused = await service.save(owner, views, { tables: [], foreignKeys: [] } as never, { list: 'tasks', filters: mine });
  assert.deepEqual([refused.status, refused.body.code], [409, 'saved_views_unavailable']);
  assert.equal(existsSync(`${directory}/mistri/filters.json`), false);
  assert.equal(said.mock.callCount(), 1, 'the operator is told once');
  assert.match(String(said.mock.calls[0]!.arguments[0]), /migrate stores up/);
});

test('an App, or one list, turns saved views off, and then asks for no store', async () => {
  const views = { tasks: { table: 'task' }, people: { table: 'person', savedViews: false }, form: { command: 'x' } };
  assert.equal(viewSavesViews(views.tasks), true);
  assert.equal(viewSavesViews(views.people), false);
  assert.equal(viewSavesViews(views.form), false);
  const app = (more: object) => ({ id: 'desk', name: 'Desk', views, ...more }) as unknown as AppDef;
  assert.equal(appSavesViews(app({})), true);
  assert.equal(appSavesViews(app({ savedViews: false })), false);
  assert.equal(appSavesViews(app({ views: { people: views.people } })), false);
  const auth = { rows: 'tenant' };
  assert.ok((await declaredStores(app({ auth }))).includes('saved-views'));
  assert.ok(!(await declaredStores(app({}))).includes('saved-views'), 'an App without tenants asks for none');
  assert.ok(!(await declaredStores(app({ auth, savedViews: false }))).includes('saved-views'));
});
