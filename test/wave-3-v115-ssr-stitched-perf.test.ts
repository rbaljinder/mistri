/**
 * Wave 3 (v1.15.0): Parallel cross-source stitched reads and fast-path SSR hydration escaping.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runStitchedView } from '../packages/mistri/src/server/app/appStitchedReads.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { ViewDef } from '../packages/engine/src/shared/view.js';
import type { ViewResult } from '../packages/engine/src/adapters/adapter.js';
import { escapeSsrJson } from '../packages/mistri/src/shared/ssrHydration.js';

const STITCHED_SCHEMA: DatabaseSchema = {
  dialect: 'postgres',
  label: 'multi',
  readAt: '2026-01-01T00:00:00Z',
  tables: [
    {
      id: 'orders',
      schema: 'public',
      name: 'orders',
      isView: false,
      columns: [
        { name: 'id', type: 'integer', nullable: false, primaryKey: true },
        { name: 'sku', type: 'text', nullable: true, primaryKey: false },
        { name: 'customer_code', type: 'text', nullable: true, primaryKey: false },
        { name: 'region_code', type: 'text', nullable: true, primaryKey: false },
      ],
    },
    {
      id: 'catalog.product',
      schema: 'public',
      name: 'product',
      isView: false,
      columns: [
        { name: 'id', type: 'integer', nullable: false, primaryKey: true },
        { name: 'sku', type: 'text', nullable: false, primaryKey: false },
        { name: 'title', type: 'text', nullable: false, primaryKey: false },
      ],
    },
    {
      id: 'crm.customer',
      schema: 'public',
      name: 'customer',
      isView: false,
      columns: [
        { name: 'id', type: 'integer', nullable: false, primaryKey: true },
        { name: 'code', type: 'text', nullable: false, primaryKey: false },
        { name: 'name', type: 'text', nullable: false, primaryKey: false },
      ],
    },
    {
      id: 'geo.region',
      schema: 'public',
      name: 'region',
      isView: false,
      columns: [
        { name: 'id', type: 'integer', nullable: false, primaryKey: true },
        { name: 'code', type: 'text', nullable: false, primaryKey: false },
        { name: 'label', type: 'text', nullable: false, primaryKey: false },
      ],
    },
  ],
  foreignKeys: [
    {
      name: 'fk_orders_sku',
      from: { table: 'orders', columns: ['sku'] },
      to: { table: 'catalog.product', columns: ['sku'] },
      stitched: true,
    },
    {
      name: 'fk_orders_customer',
      from: { table: 'orders', columns: ['customer_code'] },
      to: { table: 'crm.customer', columns: ['code'] },
      stitched: true,
    },
    {
      name: 'fk_orders_region',
      from: { table: 'orders', columns: ['region_code'] },
      to: { table: 'geo.region', columns: ['code'] },
      stitched: true,
    },
  ],
};

describe('Wave 3 (v1.15.0): Parallel stitched reads & SSR hydration fast-path', () => {
  test('runStitchedView fans out cross-source batched reads in parallel with deterministic results', async () => {
    const view: ViewDef = {
      id: 'orders-multi',
      name: 'Orders',
      base: 'orders',
      columns: [{ path: 'id' }, { path: 'sku.title' }, { path: 'customer_code.name' }, { path: 'region_code.label' }],
      limit: 10,
    };

    const nearResult: ViewResult = {
      columns: ['id', 'sku', 'customer_code', 'region_code'],
      rows: [
        { id: 1, sku: 'SKU-1', customer_code: 'C-1', region_code: 'US' },
        { id: 2, sku: 'SKU-2', customer_code: 'C-2', region_code: 'EU' },
      ],
      ms: 1,
      sql: { text: 'SELECT id, sku, customer_code, region_code FROM orders', params: [] },
      resolved: [
        { name: 'id', path: 'id', table: 'orders', column: 'id', type: 'integer', hops: 0, nullable: false, primaryKey: true },
        { name: 'sku', path: 'sku', table: 'orders', column: 'sku', type: 'text', hops: 0, nullable: true, primaryKey: false },
        {
          name: 'customer_code',
          path: 'customer_code',
          table: 'orders',
          column: 'customer_code',
          type: 'text',
          hops: 0,
          nullable: true,
          primaryKey: false,
        },
        {
          name: 'region_code',
          path: 'region_code',
          table: 'orders',
          column: 'region_code',
          type: 'text',
          hops: 0,
          nullable: true,
          primaryKey: false,
        },
      ],
      joins: [],
    };

    let inFlight = 0;
    let peakInFlight = 0;
    const delayed = async (ms: number, result: ViewResult): Promise<ViewResult> => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight -= 1;
      return result;
    };

    const started = performance.now();
    const out = await runStitchedView(
      { schema: STITCHED_SCHEMA, sourceOf: (r) => (r.includes('.') ? r.split('.')[0]! : 'ops') },
      view,
      0,
      async () => nearResult,
      (edge) => async () => {
        if (edge.to.table === 'catalog.product') {
          return delayed(45, {
            columns: ['sku', 'title'],
            rows: [
              { sku: 'SKU-1', title: 'Lantern' },
              { sku: 'SKU-2', title: 'Compass' },
            ],
            ms: 45,
            sql: { text: 'SELECT sku, title FROM catalog.product', params: [] },
            resolved: [
              {
                name: 'sku',
                path: 'sku',
                table: 'catalog.product',
                column: 'sku',
                type: 'text',
                hops: 0,
                nullable: false,
                primaryKey: false,
              },
              {
                name: 'title',
                path: 'title',
                table: 'catalog.product',
                column: 'title',
                type: 'text',
                hops: 0,
                nullable: false,
                primaryKey: false,
              },
            ],
            joins: [],
          });
        }
        if (edge.to.table === 'crm.customer') {
          return delayed(45, {
            columns: ['code', 'name'],
            rows: [
              { code: 'C-1', name: 'Ada' },
              { code: 'C-2', name: 'Grace' },
            ],
            ms: 45,
            sql: { text: 'SELECT code, name FROM crm.customer', params: [] },
            resolved: [
              {
                name: 'code',
                path: 'code',
                table: 'crm.customer',
                column: 'code',
                type: 'text',
                hops: 0,
                nullable: false,
                primaryKey: false,
              },
              {
                name: 'name',
                path: 'name',
                table: 'crm.customer',
                column: 'name',
                type: 'text',
                hops: 0,
                nullable: false,
                primaryKey: false,
              },
            ],
            joins: [],
          });
        }
        return delayed(45, {
          columns: ['code', 'label'],
          rows: [
            { code: 'US', label: 'United States' },
            { code: 'EU', label: 'Europe' },
          ],
          ms: 45,
          sql: { text: 'SELECT code, label FROM geo.region', params: [] },
          resolved: [
            { name: 'code', path: 'code', table: 'geo.region', column: 'code', type: 'text', hops: 0, nullable: false, primaryKey: false },
            {
              name: 'label',
              path: 'label',
              table: 'geo.region',
              column: 'label',
              type: 'text',
              hops: 0,
              nullable: false,
              primaryKey: false,
            },
          ],
          joins: [],
        });
      },
    );
    const elapsed = performance.now() - started;

    assert.equal(peakInFlight, 3, 'all 3 cross-source stitched reads should run concurrently');
    assert.ok(elapsed < 120, `expected parallel wall clock < 120ms, got ${elapsed.toFixed(1)}ms`);
    assert.deepEqual(out.rows, [
      { id: 1, 'sku.title': 'Lantern', 'customer_code.name': 'Ada', 'region_code.label': 'United States' },
      { id: 2, 'sku.title': 'Compass', 'customer_code.name': 'Grace', 'region_code.label': 'Europe' },
    ]);
    assert.equal(
      out.sql.text,
      [
        'SELECT id, sku, customer_code, region_code FROM orders',
        'SELECT sku, title FROM catalog.product',
        'SELECT code, name FROM crm.customer',
        'SELECT code, label FROM geo.region',
      ].join('\n'),
    );
  });

  test('escapeSsrJson fast-path preserves clean JSON and escapes HTML-breaking characters', () => {
    assert.equal(escapeSsrJson({ ok: true, n: 42 }), '{"ok":true,"n":42}');
    assert.equal(escapeSsrJson({ html: '</script>&>\u2028\u2029' }), '{"html":"\\u003c/script\\u003e\\u0026\\u003e\\u2028\\u2029"}');
  });
});
