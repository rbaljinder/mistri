/**
 * Regression coverage for security, runtime, SDK, and CLI hardening:
 * - tablesReached traversal (within, /api/view/run where, nested child includes)
 * - originRefusal HTTPS scheme enforcement when arriving over HTTPS
 * - plainRecord Proxy rejection in command and job definitions
 * - diagnoseDeployment array mistri.json parsing (pool.read/write, shards.nodes, kind: 'cache', ${ENV})
 * - diffAppConfigs coverage (access: 'create', fields.write allowlist, role write/create/fields, auth.public, page views)
 * - explainAppPolicy unknown-column rejection & CLI missing-flag refusal
 * - scatterQuery / scatterBreakdown cross-shard ordering on Date, bigint, numeric strings, and measure orderBy
 * - pruneOptionalIncludes preserving typos when optional tables are readable
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { AppDef } from '../packages/mistri/src/shared/app.js';
import { tablesReached } from '../packages/mistri/src/server/http/tablesReached.js';
import { originRefusal } from '../packages/engine/src/server/http/trust.js';
import { defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { defineJobHandlers } from '../packages/mistri/src/server/jobs/jobs.js';
import { diagnoseDeployment } from '../packages/mistri/src/server/cli/doctorCommand.js';
import { diffAppConfigs } from '../packages/mistri/src/server/cli/diffCommand.js';
import { explainAppPolicy, runPolicyCommand } from '../packages/mistri/src/server/cli/policyExplainCommand.js';
import { scatterBreakdown, scatterQuery, type ShardedTarget } from '../packages/engine/src/adapters/shardedScatter.js';
import { pruneOptionalIncludes } from '../packages/mistri/src/client/components/sdk/optionalIncludes.js';
import { MISTRI_COMMANDS } from '../packages/mistri/src/server/cli/mistriCommands.js';

const SCHEMA: DatabaseSchema = {
  dialect: 'sqlite',
  label: 'test',
  readAt: new Date(0).toISOString(),
  tables: [
    {
      id: 'orders',
      name: 'orders',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'customer_id', type: 'INTEGER', nullable: false, primaryKey: false, references: { table: 'customers', column: 'id' } },
      ],
    },
    {
      id: 'customers',
      name: 'customers',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
        { name: 'region_id', type: 'INTEGER', nullable: true, primaryKey: false, references: { table: 'regions', column: 'id' } },
      ],
    },
    {
      id: 'regions',
      name: 'regions',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'secret_code', type: 'TEXT', nullable: true, primaryKey: false },
      ],
    },
    {
      id: 'line_items',
      name: 'line_items',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'order_id', type: 'INTEGER', nullable: false, primaryKey: false, references: { table: 'orders', column: 'id' } },
        { name: 'product_id', type: 'INTEGER', nullable: false, primaryKey: false, references: { table: 'products', column: 'id' } },
      ],
    },
    {
      id: 'products',
      name: 'products',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'sku', type: 'TEXT', nullable: false, primaryKey: false },
      ],
    },
  ],
  foreignKeys: [
    { name: 'fk_orders_customer', from: { table: 'orders', columns: ['customer_id'] }, to: { table: 'customers', columns: ['id'] } },
    { name: 'fk_customers_region', from: { table: 'customers', columns: ['region_id'] }, to: { table: 'regions', columns: ['id'] } },
    { name: 'fk_items_order', from: { table: 'line_items', columns: ['order_id'] }, to: { table: 'orders', columns: ['id'] } },
    { name: 'fk_items_product', from: { table: 'line_items', columns: ['product_id'] }, to: { table: 'products', columns: ['id'] } },
  ],
};

describe('security hardening', () => {
  test('tablesReached traverses condition.within, /api/view/run query, and child include show/query', () => {
    const viaWithin = tablesReached(SCHEMA, '/api/view/run', {
      view: {
        base: 'orders',
        columns: [{ path: 'id' }],
        filter: {
          groups: [
            [
              {
                path: 'customer_id',
                op: 'in',
                within: {
                  table: 'customers',
                  column: 'id',
                  filter: { groups: [[{ path: 'region_id.secret_code', op: '=', value: 'x' }]] },
                },
              },
            ],
          ],
        },
      },
    });
    assert.ok(viaWithin?.includes('customers'));
    assert.ok(viaWithin?.includes('regions'));

    const viaViewQuery = tablesReached(SCHEMA, '/api/view/run', {
      view: { base: 'orders', columns: [{ path: 'id' }] },
      query: 'customer_id.region_id.secret_code = "top"',
    });
    assert.ok(viaViewQuery?.includes('customers'));
    assert.ok(viaViewQuery?.includes('regions'));

    const viaChildInclude = tablesReached(SCHEMA, '/api/view/run', {
      view: { base: 'orders', columns: [{ path: 'id' }] },
      include: {
        items: { from: 'line_items', by: 'order_id', show: ['id', 'product_id.sku'], query: 'product_id.sku = "A"' },
      },
    });
    assert.ok(viaChildInclude?.includes('line_items'));
    assert.ok(viaChildInclude?.includes('products'));
  });

  test('originRefusal rejects http:// origin when request arrived over HTTPS', () => {
    const req = {
      method: 'POST',
      headers: { host: 'app.example.com', origin: 'http://app.example.com' },
    } as unknown as IncomingMessage;
    assert.equal(originRefusal(req, false), null);
    assert.match(originRefusal(req, true) ?? '', /Refused/i);

    const httpsReq = {
      method: 'POST',
      headers: { host: 'app.example.com', origin: 'https://app.example.com' },
    } as unknown as IncomingMessage;
    assert.equal(originRefusal(httpsReq, true), null);
  });

  test('defineCommands and defineJobHandlers reject Proxy-wrapped configuration objects', () => {
    const proxied = new Proxy({ version: 1 }, {});
    assert.throws(() => defineCommands(proxied as never), /plain object/i);
    assert.throws(() => defineJobHandlers(proxied as never), /plain object/i);
  });
});

describe('runtime and SDK hardening', () => {
  test('scatterQuery and scatterBreakdown sort Date, bigint, numeric strings, and measure orderBy consistently', async () => {
    const sql = { text: '', params: [] as unknown[] };
    const makeShard = (shardId: string, rows: Record<string, unknown>[], buckets: Record<string, unknown>[]): ShardedTarget => ({
      shardId,
      adapter: {
        dialect: 'sqlite',
        introspect: async () => SCHEMA,
        close: async () => {},
        query: async (req) => {
          const ordered = [...rows];
          const primary = req.orderBy?.[0];
          if (primary?.column === 'created_at') {
            ordered.sort((a, b) => (a.created_at as Date).getTime() - (b.created_at as Date).getTime());
            if (primary.direction === 'desc') ordered.reverse();
          } else if (primary?.column === 'amount') {
            ordered.sort((a, b) => Number(a.amount) - Number(b.amount));
            if (primary.direction === 'desc') ordered.reverse();
          }
          return { table: 'orders', columns: ['id', 'amount', 'created_at'], rows: ordered, total: rows.length, ms: 1, sql };
        },
        count: async () => rows.length,
        runView: async () => ({ columns: ['id'], rows, total: rows.length, ms: 1, resolved: [], joins: [], sql }),
        countView: async () => rows.length,
        runBreakdown: async (req) => {
          const mAlias = req.measures[0]?.alias ?? 'total';
          return {
            columns: ['region', mAlias],
            rows: buckets.map((b) => ({ region: b.region, [mAlias]: b.total })),
            ms: 1,
            resolved: [
              { kind: 'key', name: 'region', path: 'region', type: 'TEXT' },
              { kind: 'measure', name: mAlias, fn: 'sum', path: 'amount' },
            ] as never,
            sql,
          };
        },
        countBreakdown: async () => buckets.length,
      },
    });

    const shards = [
      makeShard(
        's1',
        [
          { id: 10n, amount: '100', created_at: new Date('2026-01-03T00:00:00Z') },
          { id: 2n, amount: '20', created_at: new Date('2026-01-01T00:00:00Z') },
        ],
        [
          { region: 'west', total: 40 },
          { region: 'east', total: 10 },
        ],
      ),
      makeShard(
        's2',
        [{ id: 5n, amount: '30', created_at: new Date('2026-01-02T00:00:00Z') }],
        [
          { region: 'west', total: 5 },
          { region: 'east', total: 80 },
        ],
      ),
    ];

    const byDate = await scatterQuery(shards, {
      table: 'orders',
      limit: 10,
      offset: 0,
      orderBy: [{ column: 'created_at', direction: 'asc' }],
    });
    assert.deepEqual(
      byDate.rows.map((r) => r.id),
      [2n, 5n, 10n],
    );

    const byNumericString = await scatterQuery(shards, {
      table: 'orders',
      limit: 10,
      offset: 0,
      orderBy: [{ column: 'amount', direction: 'desc' }],
    });
    assert.deepEqual(
      byNumericString.rows.map((r) => r.amount),
      ['100', '30', '20'],
    );

    const breakdown = await scatterBreakdown(shards, {
      base: 'orders',
      by: [{ path: 'region', alias: 'region' }],
      measures: [{ fn: 'sum', path: 'amount', alias: 'total' }],
      orderBy: [{ name: 'total', direction: 'desc' }],
    });
    assert.deepEqual(
      breakdown.rows.map((r) => [r.region, r.total]),
      [
        ['east', 90],
        ['west', 45],
      ],
    );
  });

  test('pruneOptionalIncludes keeps typos intact when optional tables are readable', () => {
    const orders = SCHEMA.tables[0]!;
    const result = pruneOptionalIncludes(
      SCHEMA,
      orders,
      ['id', 'nonexistent_col'],
      [{ alias: 'typo', via: 'nonexistent_rel', show: ['name'] }],
      {},
      new Set(['customers']),
    );
    assert.deepEqual(result.readableBasePaths, ['id', 'nonexistent_col']);
    assert.equal(result.readableParents.length, 1);
    assert.equal(result.readableParents[0]!.via, 'nonexistent_rel');
    assert.deepEqual(result.droppedChildAliases, []);
  });
});

describe('CLI hardening', () => {
  test('diagnoseDeployment inspects array-based mistri.json connections, shards, cache, and ${ENV}', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-doctor-array-'));
    try {
      const configPath = join(dir, 'mistri.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          connections: [
            {
              name: 'main',
              url: 'postgres://user:pass@db.example.com:5432/app?sslmode=require',
              pool: { read: 20, write: 10 },
              shards: {
                nodes: [
                  { id: 'shard-a', url: '${SHARD_A_URL}' },
                  { id: 'shard-b', url: 'postgres://user:pass@shard-b.example.com:5432/app' },
                ],
              },
            },
            {
              name: 'cache',
              kind: 'cache',
              url: 'redis://127.0.0.1:6379',
            },
          ],
        }),
      );
      const tight = await diagnoseDeployment({
        configPath,
        workers: 2,
        pgMaxConnections: 200,
        env: {
          NODE_ENV: 'production',
          SHARD_A_URL: 'postgres://user:pass@shard-a.example.com:5432/app?sslmode=require',
        },
      });
      const tightFindings = new Map(tight.findings.map((f) => [f.id, f]));
      assert.equal(tightFindings.get('pg.poolSizing')?.status, 'fail');
      assert.equal(tightFindings.get('cache.sealing')?.status, 'fail');

      const roomy = await diagnoseDeployment({
        configPath,
        workers: 2,
        pgMaxConnections: 300,
        env: {
          NODE_ENV: 'production',
          SHARD_A_URL: 'postgres://user:pass@shard-a.example.com:5432/app?sslmode=require',
        },
      });
      const roomyFindings = new Map(roomy.findings.map((f) => [f.id, f]));
      assert.equal(roomyFindings.get('pg.poolSizing')?.status, 'ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mistri new accepts --api after a positional name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-new-pos-'));
    const outDir = join(dir, 'my-api');
    const prevCwd = process.cwd();
    try {
      process.chdir(dir);
      const code = await MISTRI_COMMANDS.new!.run(['my-api', outDir, '--api']);
      assert.equal(code, 0);
      assert.ok(existsSync(join(outDir, 'app.ts')));
      assert.ok(existsSync(join(outDir, 'commands.ts')));
    } finally {
      process.chdir(prevCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('diffAppConfigs detects create access, fields.write allowlist, role writes/fields, auth.public, and page views', () => {
    const base = {
      id: 'shop',
      name: 'Shop',
      resources: {
        orders: { table: 'orders', access: 'read' as const },
      },
      views: {
        orders: { kind: 'list' as const, table: 'orders', label: 'Orders' },
      },
      auth: {
        rows: 'all' as const,
        roles: {
          staff: { read: ['orders'] },
        },
      },
    } as unknown as AppDef;

    const next = {
      id: 'shop',
      name: 'Shop',
      resources: {
        orders: { table: 'orders', access: 'create' as const, fields: { write: ['status'] } },
      },
      views: {
        orders: { kind: 'list' as const, table: 'orders', label: 'Orders' },
        overview: { sections: [], label: 'Overview', page: { file: 'pages/overview.page.tsx', reads: [], commands: [] } },
      },
      auth: {
        rows: 'all' as const,
        public: { read: ['orders'] },
        roles: {
          staff: { read: ['orders'], write: ['orders'], create: ['orders'], fields: { orders: { write: ['status'] } } },
        },
      },
    } as unknown as AppDef;

    const report = diffAppConfigs(base, next);
    const all = [...report.breaking, ...report.nonBreaking];
    const targets = new Set(all.map((c) => `${c.area}:${c.target}`));
    assert.ok(targets.has('resource:orders'));
    assert.ok(targets.has('field:orders'));
    assert.ok(targets.has('auth:role:staff'));
    assert.ok(targets.has('auth:auth.public'));
    assert.ok(targets.has('view:overview'));
  });

  test('explainAppPolicy rejects unknown columns on real schemas and runPolicyCommand refuses missing flag values', async () => {
    const app = {
      id: 'shop',
      name: 'Shop',
      resources: { orders: { table: 'orders', access: 'write' as const } },
      views: {},
      auth: { rows: 'all' as const, roles: { staff: { read: ['orders'], write: ['orders'] } } },
    } as unknown as AppDef;

    assert.throws(() => explainAppPolicy(app, { role: 'staff', table: 'orders', column: 'does_not_exist' }, SCHEMA), /Unknown column/i);

    let stderr = '';
    const exit = await runPolicyCommand(['explain', '--app', '--role', 'staff'], {
      stdout: { write: () => true },
      stderr: {
        write: (chunk: string | Uint8Array) => {
          stderr += String(chunk);
          return true;
        },
      },
    });
    assert.equal(exit, 2);
    assert.match(stderr, /requires a value/i);
  });
});
