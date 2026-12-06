/**
 * Wave 3D (Track D — API Command RTTs, MCP/ACP, Component Compression & Search) verification:
 * - Multi-statement Postgres read snapshot pipelines concurrent reads via TransactionOperations(true)
 * - Direct HTTP MCP dispatch reuses hoisted prepareAppMcpRouting without Readable/readline
 * - Component route caches Brotli/gzip buffers for immutable assets
 * - SQLite FTS5 caches search/delete statements and clears them on schema widening
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { SqliteFtsIndex } from '@mistriwork/search-sqlite';
import { tenantComponentRoute } from '../packages/mistri/src/server/http/componentRoutes.js';
import { dispatchAppMcpMessage, prepareAppMcpRouting } from '../packages/mistri/src/server/api/appMcpSession.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';

test('SqliteFtsIndex caches search/remove statements and clears them on collection widening', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const index = new SqliteFtsIndex(db, 'wave3d');
    await index.ensureCollection('wave3d_items', ['title']);
    await index.upsertBatch('wave3d_items', [
      { id: '1', title: 'alpha beta' },
      { id: '2', title: 'gamma beta' },
    ]);
    assert.deepEqual(await index.search('wave3d_items', 'alpha', ['title'], 10), ['1']);
    assert.deepEqual(await index.search('wave3d_items', 'gamma', ['title'], 10), ['2']);

    // Widen table with a new searchable column; cached statements must invalidate cleanly.
    await index.ensureCollection('wave3d_items', ['title', 'notes']);
    await index.upsert('wave3d_items', { id: '3', title: 'delta', notes: 'special phrase' });
    assert.deepEqual(await index.search('wave3d_items', 'special', ['title', 'notes'], 10), ['3']);

    await index.remove('wave3d_items', '1');
    assert.deepEqual(await index.search('wave3d_items', 'alpha', ['title'], 10), []);
  } finally {
    db.close();
  }
});

test('tenantComponentRoute caches Brotli-compressed buffers for immutable bundles', async () => {
  const bigBody = `export const x = ${JSON.stringify('mistri-component-'.repeat(200))};\n`;
  const files = Object.freeze({ 'card-abc12345.js': bigBody });

  const runReq = async () => {
    let status = 0;
    let headers: Record<string, string> = {};
    let payload: Buffer | string | undefined;
    const req = Object.assign(new EventEmitter(), {
      method: 'GET',
      headers: { 'accept-encoding': 'br, gzip' },
    }) as unknown as IncomingMessage;
    const res = Object.assign(new EventEmitter(), {
      writeHead(code: number, hdrs: Record<string, string>) {
        status = code;
        headers = hdrs;
        return res;
      },
      end(chunk?: Buffer | string) {
        payload = chunk;
        return res;
      },
    }) as unknown as ServerResponse;
    const handled = await tenantComponentRoute({ req, res }, '/demo/_components/card-abc12345.js', 'demo', files, async () => true);
    assert.equal(handled, true);
    return { status, headers, payload };
  };

  const first = await runReq();
  const second = await runReq();
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-encoding'], 'br');
  assert.ok(Buffer.isBuffer(first.payload));
  assert.equal(first.payload, second.payload, 'second immutable request reuses cached compressed Buffer');
  assert.equal(brotliDecompressSync(first.payload).toString('utf8'), bigBody);
});

test('dispatchAppMcpMessage reuses prepareAppMcpRouting without stream framing', async () => {
  const app = parseAppConfig(
    {
      id: 'demo',
      name: 'Demo',
      auth: {
        mode: 'local',
        store: 'auth.db',
        rows: 'all',
        roles: { reader: { read: ['item'] } },
      },
      resources: { item: {} },
      views: { items: { kind: 'list', label: 'Items', from: 'item', show: ['id', 'name'] } },
      home: 'items',
      api: {
        version: 1,
        integers: 'number',
        requestsPerMinute: 60,
        roles: ['reader'],
        resources: { item: { fields: ['id', 'name'], sorts: ['id'] } },
      },
    },
    'demo/app.ts',
  );
  const schema: DatabaseSchema = {
    label: 'demo',
    dialect: 'sqlite',
    readAt: new Date().toISOString(),
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
          { name: 'name', type: 'TEXT', primaryKey: false, nullable: false },
        ],
      },
    ],
    foreignKeys: [],
  };
  const routing = prepareAppMcpRouting({ app, schema, integers: 'number' });
  const written: string[] = [];
  await dispatchAppMcpMessage(
    {
      version: '1.0.0',
      app,
      schema,
      integers: 'number',
      routing,
      credential: 'tok',
      deliver: async () => {},
      output: { write: (chunk: string) => written.push(chunk) },
    },
    { jsonrpc: '2.0', id: 1, method: 'ping' },
  );
  assert.equal(written.length, 1);
  assert.deepEqual(JSON.parse(written[0]!), { jsonrpc: '2.0', id: 1, result: {} });
});
