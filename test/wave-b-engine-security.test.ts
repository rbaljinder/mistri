import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_POLICY } from '../packages/engine/src/adapters/http/egress.js';
import { draftDescription, describedSchema, readDescription } from '../packages/engine/src/adapters/http/httpDescription.js';
import { HttpAdapter } from '../packages/engine/src/adapters/http/httpAdapter.js';
import { readOpenApi } from '../packages/engine/src/adapters/http/openapi.js';
import { shellEgress, withEgress } from '../packages/engine/src/server/clientHttp.js';
import { loadApp } from '../packages/mistri/src/server/app/apps.js';
import { defineLoader, LOADER_RESULT_MOST } from '../packages/mistri/src/server/commands/pageLoaders.js';
import { appAddressBook, readAppSegments, resolveAppHref } from '../packages/mistri/src/shared/appAddress.js';
import { authorityReport } from '../packages/mistri/src/shared/appAuthority.js';

const MINIMAL_SCHEMA = {
  tables: [{ name: 'item', columns: [{ name: 'id', type: 'integer', primaryKey: true, nullable: false }] }],
  foreignKeys: [],
};

describe('Wave B: ui.csp.imgSrc, POST HTTP/OpenAPI sources, camelCase params & file-based routing, and raised caps', () => {
  it('accepts declarative ui.csp.imgSrc, attests origins in authority facts, merges into CSP header, and rejects wildcards', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-wave-b-csp-'));
    try {
      await mkdir(join(dir, 'pages'), { recursive: true });
      await writeFile(
        join(dir, 'pages', 'home.page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';
export default definePage({ label: 'Home', public: true, reads: [], component: () => <div>Home</div> });
`,
      );
      await writeFile(
        join(dir, 'app.ts'),
        `export default {
  id: 'csp-imgsrc',
  name: 'CSP ImgSrc',
  home: 'home',
  auth: { roles: { staff: { read: ['item'] } }, public: { read: ['item'] } },
  ui: {
    csp: {
      images: ['https://a.example.com'],
      imgSrc: ['data:', 'blob:', 'https://cdn.example.com/', 'https://a.example.com'],
    },
  },
  resources: { item: {} },
  views: {},
};
`,
      );
      const loaded = await loadApp(dir);
      assert.deepEqual(loaded.app.ui.csp?.images, ['https://a.example.com', 'https://cdn.example.com']);
      const report = authorityReport(loaded.app);
      assert.match(report, /egress images https:\/\/cdn\.example\.com/);

      const egress = shellEgress([{ ui: loaded.app.ui, components: true }]);
      const policy = withEgress("default-src 'self'; img-src 'self' data: blob: https:", egress);
      assert.match(policy, /img-src 'self' data: blob: https:\/\/a\.example\.com https:\/\/cdn\.example\.com/);

      await writeFile(
        join(dir, 'app.ts'),
        `export default {
  id: 'csp-bad',
  name: 'CSP Bad',
  home: 'home',
  ui: { csp: { imgSrc: ['https://*.example.com'] } },
  resources: { item: {} },
  views: {},
};
`,
      );
      await assert.rejects(() => loadApp(dir), /ui\.csp\.imgSrc/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('discovers POST search endpoints from OpenAPI, executes POST list/count/facets/operation, and reads items via GET', async () => {
    const spec = {
      openapi: '3.0.3',
      info: { title: 'Catalog API', version: '1.0.0' },
      paths: {
        '/listings/search': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      category: { type: 'string' },
                      sort: { type: 'string', enum: ['price', '-price'] },
                      offset: { type: 'integer' },
                      limit: { type: 'integer' },
                    },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'Search results',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        items: {
                          type: 'array',
                          items: {
                            type: 'object',
                            required: ['id', 'category', 'price'],
                            properties: {
                              id: { type: 'string' },
                              category: { type: 'string' },
                              price: { type: 'integer' },
                            },
                          },
                        },
                        totalCount: { type: 'integer' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '/listings/{id}': {
          get: {
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: {
              '200': {
                description: 'One listing',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['id', 'category', 'price'],
                      properties: {
                        id: { type: 'string' },
                        category: { type: 'string' },
                        price: { type: 'integer' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const catalog = readOpenApi(spec);
    assert.equal(catalog.resources.length, 1);
    const drafted = draftDescription(catalog);
    drafted.resources[0]!.facets = { category: '/facets/category' };
    const description = readDescription(drafted, 'catalog.http.json');
    assert.equal(description.resources[0]!.method, 'POST');
    assert.equal(description.resources[0]!.total, '/totalCount');

    const schema = describedSchema(description, 'catalog');
    assert.equal(schema.tables[0]!.countable, undefined);

    const receivedBodies: unknown[] = [];
    const server = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/listings/search') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        receivedBodies.push(body);
        const all = [
          { id: '1', category: 'sedan', price: 18000 },
          { id: '2', category: 'suv', price: 24000 },
          { id: '3', category: 'sedan', price: 21000 },
        ];
        const filtered = body.category ? all.filter((r) => r.category === body.category) : all;
        const sorted =
          body.sort === '-price'
            ? [...filtered].sort((a, b) => b.price - a.price)
            : body.sort === 'price'
              ? [...filtered].sort((a, b) => a.price - b.price)
              : filtered;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: sorted.slice(Number(body.offset ?? 0), Number(body.offset ?? 0) + Number(body.limit ?? 20)),
            totalCount: filtered.length,
            facets: { category: { sedan: 2, suv: 1 } },
          }),
        );
        return;
      }
      if (req.method === 'GET' && req.url === '/listings/2') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: '2', category: 'suv', price: 24000 }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    try {
      const adapter = new HttpAdapter({
        base: new URL(`http://127.0.0.1:${addr.port}/`),
        description,
        label: 'catalog',
        policy: { ...DEFAULT_POLICY, insecure: true },
      });

      const res = await adapter.query({
        table: 'listings',
        filter: { groups: [[{ column: 'category', op: '=', value: 'sedan' }]] },
        orderBy: [{ column: 'price', direction: 'desc' }],
        limit: 10,
        offset: 0,
      });
      assert.equal(res.rows.length, 2);
      assert.equal(res.rows[0]!.id, '3');
      assert.equal(res.sql.text, 'POST /listings/search');
      assert.deepEqual(receivedBodies[0], { category: 'sedan', sort: '-price', offset: 0, limit: 10 });

      const total = await adapter.count('listings', { groups: [[{ column: 'category', op: '=', value: 'sedan' }]] });
      assert.equal(total, 2);

      const facets = await adapter.facets('listings');
      assert.deepEqual(facets, { category: { sedan: 2, suv: 1 } });

      const op = await adapter.operation('listings', 'list', { category: 'suv', limit: '5', offset: '0' });
      assert.equal(op.request.method, 'POST');
      assert.deepEqual(op.request.body, { category: 'suv', limit: 5, offset: 0 });
      assert.equal(op.status, 200);

      const byKey = await adapter.query({
        table: 'listings',
        filter: { groups: [[{ column: 'id', op: '=', value: '2' }]] },
        limit: 1,
        offset: 0,
      });
      assert.equal(byKey.rows.length, 1);
      assert.equal(byKey.rows[0]!.category, 'suv');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('supports camelCase definePage params, file-based [id] and [...segments] routes, and zero-segment catch-all matching', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mistri-wave-b-routing-'));
    try {
      await mkdir(join(dir, 'pages', 'cars'), { recursive: true });
      await mkdir(join(dir, 'pages', 'vehicles'), { recursive: true });
      await writeFile(
        join(dir, 'pages', 'home.page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Home',
  public: true,
  reads: [],
  params: { minPrice: 'text', maxMiles: 'text' },
  component: () => <div>Home</div>,
});
`,
      );
      await writeFile(
        join(dir, 'pages', 'vehicles', '[vehicleId].page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Vehicle',
  public: true,
  reads: [],
  component: ({ params }) => <div>{params.vehicleId}</div>,
});
`,
      );
      await writeFile(
        join(dir, 'pages', 'cars', '[...segments].page.tsx'),
        `import { definePage } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Cars',
  public: true,
  reads: [],
  component: ({ params }) => <div>{params.segments ?? 'all'}</div>,
});
`,
      );
      await writeFile(
        join(dir, 'app.ts'),
        `export default {
  id: 'routing-test',
  name: 'Routing Test',
  home: 'home',
  auth: { roles: { staff: { read: ['item'] } }, public: { read: ['item'] } },
  resources: { item: {} },
  views: {},
};
`,
      );
      const loaded = await loadApp(dir);
      const vehicleView = loaded.app.views['vehicles-vehicle-id'] as { path?: string; page?: { params?: string[] } } | undefined;
      assert.equal(vehicleView?.path, 'vehicles/:vehicleId');
      assert.ok(vehicleView?.page?.params?.includes('vehicleId'));

      const carsView = loaded.app.views['cars-segments'] as { path?: string; page?: { params?: string[] } } | undefined;
      assert.equal(carsView?.path, 'cars/*segments');

      const book = appAddressBook({
        views: loaded.app.views,
        order: Object.keys(loaded.app.views),
        resources: loaded.app.resources ?? {},
        pages: loaded.pages,
        tables: MINIMAL_SCHEMA.tables.map((t) => ({ id: t.name, name: t.name, columns: t.columns })),
      });
      // Dynamic camelCase param route
      const parsedVehicle = readAppSegments(book, ['vehicles', 'abc123']);
      assert.equal(parsedVehicle?.kind, 'route');
      assert.deepEqual(parsedVehicle?.params, { vehicleId: 'abc123' });

      // Catch-all with 0 trailing segments (`/cars`) AND with 2 trailing segments (`/cars/sedan/honda`)
      const parsedCarsEmpty = readAppSegments(book, ['cars']);
      assert.equal(parsedCarsEmpty?.kind, 'route');
      assert.deepEqual(parsedCarsEmpty?.target, { kind: 'dashboard', view: 'cars-segments', freeForm: true, params: ['segments'] });
      assert.equal(parsedCarsEmpty?.params, undefined);

      const parsedCarsDeep = readAppSegments(book, ['cars', 'sedan', 'honda']);
      assert.equal(parsedCarsDeep?.kind, 'route');
      assert.deepEqual(parsedCarsDeep?.params, { segments: 'sedan/honda' });

      // Reverse href resolution for zero-segment and multi-segment catch-all
      assert.equal(resolveAppHref(book, 'routing-test', { kind: 'page', path: 'cars-segments' }), '/routing-test/cars');
      assert.equal(
        resolveAppHref(book, 'routing-test', { kind: 'page', path: 'cars-segments', params: { segments: 'sedan/honda' } }),
        '/routing-test/cars/sedan/honda',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('raises loader caps to 30 seconds timeout and 1 MiB result budget', () => {
    assert.equal(LOADER_RESULT_MOST, 1024 * 1024);
    assert.doesNotThrow(() => defineLoader({ reads: ['item'], timeout: '25 seconds', load: () => null }));
    assert.throws(() => defineLoader({ reads: ['item'], timeout: '45 seconds' as never, load: () => null }), /30 seconds/);
  });
});
