/**
 * Regression tests for:
 *  1. SQLite App API read fast path (cached frozen lane schema/catalog + stable grants + serializeApiReadResult)
 *  2. Apps combining native auth with custom routes (`routes/*.route.ts`) and `middleware.ts`
 *  3. API views / segments with unary standing predicates (`is empty` / `is not empty`)
 *  4. `commandDb` `.select(...).include(...).page(...)` projection, relation hydration, and keyset cursor continuity
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteAdapter } from '../packages/engine/src/adapters/sqlite.js';
import { parseViewQuery } from '../packages/engine/src/shared/view.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { planApiViewReadRequest } from '../packages/mistri/src/server/api/apiReadRequest.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { commandCatalog, createCommandDb } from '../packages/mistri/src/server/commands/commandDb.js';
import { apiOwnerFixture, bodyOf, readOwner } from './support/apiOwnerFixture.js';

test('Fix 3: parseViewQuery omits undefined value on isNull/isNotNull so API view standing queries plan cleanly', () => {
  const schema: DatabaseSchema = {
    label: 'Posts',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'posts',
        name: 'posts',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
          { name: 'deleted_at', type: 'TEXT', nullable: true, primaryKey: false },
          { name: 'published_at', type: 'TEXT', nullable: true, primaryKey: false },
        ],
      },
    ],
  };
  const now = new Date('2026-12-03T12:00:00Z');
  for (const [query, expectedOp] of [
    ['deleted_at is empty', 'isNull'],
    ['published_at is not empty', 'isNotNull'],
  ] as const) {
    const parsed = parseViewQuery(schema, 'posts', query, now);
    assert.equal(parsed.errors.length, 0);
    const cond = parsed.filter.groups[0]![0]!;
    assert.equal(cond.op, expectedOp);
    assert.equal(Object.hasOwn(cond, 'value'), false);

    const app = parseAppConfig(
      {
        id: 'blog',
        name: 'Blog',
        resources: { posts: {} },
        auth: { roles: { reader: { read: true } } },
        views: { active: { kind: 'list', from: 'posts', query } },
        home: 'active',
        api: {
          version: 1,
          roles: ['reader'],
          integers: 'number',
          requestsPerMinute: 600,
          resources: { posts: { fields: ['id', 'title', 'deleted_at', 'published_at'] } },
          views: ['active'],
        },
      },
      'test',
    );
    const plan = planApiViewReadRequest(app, schema, 'view:active', 'limit=10', { integers: 'number' }, now);
    assert.equal(plan.operationId, 'view:active');
    const standingCond = (plan.standingFilter as { groups: Array<Array<{ op: string; path: string }>> }).groups[0]![0]!;
    assert.equal(standingCond.op, expectedOp);
  }
});

test('Fix 4: commandDb .select().include().page() hydrates relations, projects selected columns, and preserves raw keyset cursor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-page-include-'));
  const dbPath = join(dir, 'app.sqlite');
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE category (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        internal_note TEXT NOT NULL
      );
      CREATE TABLE post (
        id INTEGER PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        price INTEGER NOT NULL,
        category_id INTEGER NOT NULL REFERENCES category(id)
      );
      INSERT INTO category VALUES (1, 'Guides', 'hidden-1'), (2, 'News', 'hidden-2');
      INSERT INTO post VALUES
        (1, 'Alpha', 'long body alpha', 100, 1),
        (2, 'Beta', 'long body beta', 300, 2),
        (3, 'Gamma', 'long body gamma', 200, 1);
    `);
    raw.close();

    const adapter = new SqliteAdapter(dbPath);
    try {
      const schema = await adapter.introspect();
      const catalog = commandCatalog(schema, ['post', 'category'], (name) => name)!;
      const db = createCommandDb({
        tx: adapter,
        catalog,
        read: ['post', 'category'],
        write: [],
        now: () => new Date('2026-12-03T00:00:00Z'),
      });

      const page1 = await db.post
        .where({})
        .orderBy('price', 'desc')
        .select('id', 'title')
        .include({ category_id: ['id', 'title'] })
        .page({ size: 2 });

      assert.equal(page1.rows.length, 2);
      assert.deepEqual(page1.rows[0], { id: 2, title: 'Beta', category_id: { id: 2, title: 'News' } });
      assert.deepEqual(page1.rows[1], { id: 3, title: 'Gamma', category_id: { id: 1, title: 'Guides' } });
      assert.equal(Object.hasOwn(page1.rows[0]!, 'body'), false);
      assert.equal(Object.hasOwn(page1.rows[0]!, 'price'), false);
      // Keyset cursor still carries raw order column (`price`) and PK (`id`) even though `price` was not in .select()
      assert.deepEqual(page1.next, { price: 200, id: 3 });

      const page2 = await db.post
        .where({})
        .orderBy('price', 'desc')
        .select('id', 'title')
        .include({ category_id: ['id', 'title'] })
        .page({ after: page1.next, size: 2 });

      assert.equal(page2.rows.length, 1);
      assert.deepEqual(page2.rows[0], { id: 1, title: 'Alpha', category_id: { id: 1, title: 'Guides' } });
      assert.equal(page2.next, undefined);
    } finally {
      await adapter.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix 2: createAppAuth succeeds for an App that declares both native auth and custom routes/middleware', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-auth-routes-'));
  const authPath = join(dir, 'auth.db');
  const dataPath = join(dir, 'data.db');
  try {
    const raw = new DatabaseSync(dataPath);
    raw.exec(`CREATE TABLE item (id INTEGER PRIMARY KEY, title TEXT NOT NULL);`);
    raw.close();

    mkdirSync(join(dir, 'node_modules', '@mistriwork'), { recursive: true });
    symlinkSync(resolve('packages/mistri'), join(dir, 'node_modules', '@mistriwork', 'mistri'), 'dir');
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
    mkdirSync(join(dir, 'routes'), { recursive: true });

    writeFileSync(
      join(dir, 'app.ts'),
      `export default {
  id: 'authroutes',
  name: 'Auth Routes',
  connection: 'main',
  resources: { item: {} },
  views: { items: { kind: 'list', from: 'item' } },
  home: 'items',
  auth: {
    providers: ['email'],
    store: ${JSON.stringify(authPath)},
    roles: { reader: { read: true } },
  },
};
`,
    );
    writeFileSync(
      join(dir, 'routes', 'ping.route.ts'),
      `import { defineRoute } from '@mistriwork/mistri/commands';
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  handle: () => new Response('pong'),
});
`,
    );
    writeFileSync(
      join(dir, 'middleware.ts'),
      `import { defineMiddleware } from '@mistriwork/mistri/commands';
export default defineMiddleware({
  handle: async (_ctx, next) => next(),
});
`,
    );

    const loaded = await loadApp(dir);
    assert.equal(loaded.routes?.length, 1);
    assert.ok(loaded.middleware);

    const auth = await createAppAuth(loaded, {
      baseURL: 'http://127.0.0.1:4111',
      trustedOrigins: ['http://127.0.0.1:4111'],
      environment: { ...process.env, BETTER_AUTH_SECRET: 'test-secret-with-at-least-thirty-two-characters' },
    });
    try {
      assert.equal(typeof auth.close, 'function');
    } finally {
      await auth.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix 1 & 3 end-to-end: SQLite App API read owner serves list, standing is-empty view, keyset cursor, item, and 404 via cached schema/catalog', async (t) => {
  const f = await apiOwnerFixture(t, {
    engine: 'sqlite',
    app: (store) => ({
      id: 'apifast',
      name: 'API Fast',
      connection: 'main',
      resources: { post: {} },
      views: {
        active: { kind: 'list', from: 'post', query: 'deleted_at is empty', sort: 'created_at desc' },
      },
      home: 'active',
      auth: {
        providers: ['email'],
        store,
        roles: { reader: { read: true } },
      },
      api: {
        version: 1,
        roles: ['reader'],
        integers: 'number',
        requestsPerMinute: 600,
        resources: {
          post: { fields: ['id', 'title', 'created_at', 'deleted_at'], sorts: ['id', 'created_at'] },
        },
        views: ['active'],
      },
    }),
    connections: {
      main: {
        sql: `
          CREATE TABLE post (
            id INTEGER PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            deleted_at TEXT
          );
          INSERT INTO post VALUES
            (1, 'First', '2026-01-01 00:00:01', NULL),
            (2, 'Second', '2026-01-01 00:00:02', NULL),
            (3, 'Third', '2026-01-01 00:00:03', NULL),
            (4, 'Deleted', '2026-01-01 00:00:04', '2026-01-02 00:00:00');
        `,
      },
    },
    accounts: { u1: 'reader' },
  });

  const token = await f.issue('u1', ['reader']);
  const api = await readOwner(f, 'sqlite', 'number');

  // Standing view with `deleted_at is empty` + count + limit=2
  const v1 = await api.list(token, 'view:active', 'limit=2&count=true');
  const body1 = JSON.parse(bodyOf(v1)) as { items: Array<{ id: number; title: string }>; next: string | null; count?: { value: number } };
  assert.equal('status' in v1 && v1.status, 200);
  assert.deepEqual(
    body1.items.map((r) => r.id),
    [3, 2],
  );
  assert.equal(body1.count?.value, 3);
  assert.equal(typeof body1.next, 'string');

  // Keyset cursor continuation (hits cached frozen laneSchema + laneCatalog)
  const v2 = await api.list(token, 'view:active', `limit=2&count=true&cursor=${encodeURIComponent(body1.next!)}`);
  const body2 = JSON.parse(bodyOf(v2)) as { items: Array<{ id: number }>; next: string | null };
  assert.equal('status' in v2 && v2.status, 200);
  assert.deepEqual(
    body2.items.map((r) => r.id),
    [1],
  );
  assert.equal(body2.next, null);

  // Item read (200) and missing item (404)
  const itemRes = await api.item(token, 'item:post', '2');
  assert.equal((JSON.parse(bodyOf(itemRes)) as { title: string }).title, 'Second');
  assert.equal('status' in itemRes && itemRes.status, 200);

  const missingRes = await api.item(token, 'item:post', '999');
  assert.equal('status' in missingRes && missingRes.status, 404);
});
