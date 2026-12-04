/**
 * Integration tests for `@mistriwork/mistri/search`, `@mistriwork/search-sqlite`,
 * `@mistriwork/search-postgres`, `createHandler({ search })`, provider shutdown
 * cleanup via `registry.closeServices()`, and built-in `memory` search without
 * plugging an external provider.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHandler } from '@mistriwork/mistri/handler';
import {
  MEMORY_SEARCH_CONNECTION,
  SearchUnavailable,
  memorySearchProvider,
  plugSearch,
  searchProviderOf,
  type SearchProvider,
} from '@mistriwork/mistri/search';
import { sqliteSearch, type SqliteSearchConnectionConfig } from '@mistriwork/search-sqlite';
import { postgresSearch, type PostgresSearchConnectionConfig } from '@mistriwork/search-postgres';
import { typesenseSearch, type TypesenseConnectionConfig } from '@mistriwork/search-typesense';

const _sqliteTypeCheck: SqliteSearchConnectionConfig | undefined = undefined;
const _postgresTypeCheck: PostgresSearchConnectionConfig | undefined = undefined;
const _typesenseTypeCheck: TypesenseConnectionConfig | undefined = undefined;
void _sqliteTypeCheck;
void _postgresTypeCheck;
void _typesenseTypeCheck;
import { Registry } from '../packages/engine/src/server/connections.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { hasSearchFor, indexerFor } from '../packages/mistri/src/server/app/appSearchRuntime.js';

const ROOT = join(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'mistri-search-packs-'));
process.env.BETTER_AUTH_SECRET ??= 'search-packs-integration-test-secret-0123456789';
process.env.MISTRI_OPEN = '0';
process.env.XDG_CONFIG_HOME = join(work, 'xdg');
mkdirSync(join(work, 'node_modules', '@mistriwork'), { recursive: true });
symlinkSync(join(ROOT, 'packages', 'mistri'), join(work, 'node_modules', '@mistriwork', 'mistri'), 'dir');
after(() => rmSync(work, { recursive: true, force: true }));

describe('search pack public seam and handler integration', () => {
  test('plugSearch registers close() on registry.serviceState and resets on closeServices()', async () => {
    const registry = new Registry();
    let closed = 0;
    const provider: SearchProvider = {
      index: () => undefined,
      close() {
        closed += 1;
      },
    };
    plugSearch(registry, provider);
    assert.equal(searchProviderOf(registry), provider);
    await registry.closeServices();
    assert.equal(closed, 1);
    assert.equal(searchProviderOf(registry), undefined);
  });

  test('built-in memory search works without plugging a separate provider', async () => {
    const dbPath = join(work, 'memory-app.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
      INSERT INTO notes (id, title) VALUES (1, 'Granite benchtop'), (2, 'Oak dining table');
    `);
    db.close();

    const registry = new Registry();
    registry.add({ id: 'main', name: 'main', url: dbPath, source: 'config' });
    const app = parseAppConfig(
      {
        name: 'Notes',
        connection: 'main',
        resources: {
          notes: {
            search: { connection: MEMORY_SEARCH_CONNECTION, fields: ['title'] },
          },
        },
        views: { notes: { kind: 'list', from: 'notes' } },
      },
      'notes',
    );
    assert.equal(searchProviderOf(registry), undefined);
    assert.equal(hasSearchFor(registry, app), true);
    assert.ok(memorySearchProvider.index(MEMORY_SEARCH_CONNECTION));

    const results = await indexerFor(registry).reindex(app, 'main');
    assert.deepEqual(results, [{ resource: 'notes', indexed: 2 }]);
    await registry.closeAll();
    await registry.closeServices();
  });

  test('createHandler accepts sqliteSearch provider, indexes through FTS5, and closes it cleanly', async () => {
    const appDir = join(work, 'desk-app');
    mkdirSync(appDir, { recursive: true });
    const dbPath = join(work, 'desk.db');
    const searchPath = join(work, 'desk-search.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
      INSERT INTO items (id, title) VALUES (1, 'Copper kettle'), (2, 'Cast iron skillet');
    `);
    db.close();

    writeFileSync(
      join(appDir, 'app.ts'),
      `import { defineApp } from '@mistriwork/mistri/app';
export default defineApp({
  id: 'desk',
  name: 'Desk',
  resources: {
    items: {
      search: { connection: 'fts', fields: ['title'] },
    },
  },
  views: {
    items: { kind: 'list', from: 'items' },
  },
});
`,
    );
    const configPath = join(work, 'mistri.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        connections: [{ name: 'desk', url: dbPath, writable: true }],
      }),
    );

    const inner = sqliteSearch([{ name: 'fts', file: searchPath }]);
    let closed = false;
    const tracked: SearchProvider = {
      index: (name) => inner.index(name),
      close() {
        closed = true;
        inner.close();
      },
    };
    // Pre-populate the FTS5 index with an old title so a hit proves createHandler queried SQLite FTS5, not SQL LIKE.
    const idx = tracked.index('fts')!;
    await idx.ensureCollection('mistri_desk_items', ['title']);
    await idx.upsert('mistri_desk_items', { id: '1', title: 'Copper kettle antique' });
    await idx.upsert('mistri_desk_items', { id: '2', title: 'Cast iron skillet' });

    const handler = createHandler({
      config: configPath,
      app: appDir,
      basePath: '/desk',
      publicOrigin: 'https://desk.example.com',
      search: tracked,
    });
    try {
      await handler.ready;
      const response = await handler.fetch(
        new Request('https://desk.example.com/desk/api/run', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://desk.example.com' },
          body: JSON.stringify({
            app: 'desk',
            q: 'items title contains "antique"',
            exactCount: true,
          }),
        }),
        { clientAddress: '127.0.0.1' },
      );
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('x-mistri-search'), null, 'served from SQLite FTS5 without fallback');
      const body = (await response.json()) as { rows: Array<{ id: number; title: string }>; total?: number };
      assert.deepEqual(
        body.rows.map((row) => row.title),
        ['Copper kettle'],
      );
      assert.equal(body.total, 1);
    } finally {
      await handler.close();
    }
    assert.equal(closed, true, 'handler.close() closed the plugged search provider');
  });

  test('SearchUnavailable, postgresSearch, and typesenseSearch export cleanly from the public packages', () => {
    const error = new SearchUnavailable('fts unavailable');
    assert.equal(error.name, 'SearchUnavailable');
    const pgProvider = postgresSearch([{ name: 'pg', url: 'postgres://localhost/unused' }]);
    assert.equal(pgProvider.index('other'), undefined);
    const tsProvider = typesenseSearch([{ name: 'ts', url: 'https://search.example.com:8108' }]);
    assert.equal(tsProvider.index('other'), undefined);
    const first = tsProvider.index('ts');
    assert.ok(first);
    assert.equal(tsProvider.index('ts'), first, 'caches opened TypesenseClient');
    tsProvider.close();
    assert.notEqual(tsProvider.index('ts'), first, 'close() clears cached TypesenseClient');
  });
});
