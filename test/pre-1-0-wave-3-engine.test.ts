/**
 * Regression tests for Pre-1.0 Wave 3 Track 1 (Core Engine & SQL):
 * H7 (CTE schema-qualified grant/hidden-column enforcement), H8 (HTTP operation
 * refusal under hidden/shape-only), H9 (rowsMost on /api/query and /api/view/run),
 * H11 (postgresReadCatalog fastRun multi-statement fallback), H12/M12 (HTTP cache
 * key isolation & Registry dial() race), H13/L6 (SQLite lanes param ordering &
 * __proto__ safety), H14 (right-to-left X-Forwarded-For), M7 (postgresPrepared
 * DEALLOCATE ALL tracking), M8 (PostgresAdapter view cache clock safety & param
 * cloning), M10 (exportRoute inFlight leak, any/no filter & tags/cover reach),
 * M11 (viewIncludeExec Object.prototype & composite-PK OR chunking), M13
 * (breakdown emptyLast on measures & CTE SQLite/PG parity), and L6 engine polish.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { ANSI_STYLE, type Adapter, type QueryResult } from '../packages/engine/src/adapters/adapter.js';
import { MemoryCacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import { RespClient } from '../packages/engine/src/adapters/cache/resp.js';
import { DEFAULT_POLICY } from '../packages/engine/src/adapters/http/egress.js';
import { HttpAdapter } from '../packages/engine/src/adapters/http/httpAdapter.js';
import { draftDescription } from '../packages/engine/src/adapters/http/httpDescription.js';
import { readOpenApi } from '../packages/engine/src/adapters/http/openapi.js';
import { PostgresAdapter, type PostgresReadSnapshot } from '../packages/engine/src/adapters/postgres.js';
import {
  invalidatePreparedStatements,
  preparedClient,
  preparedClientStats,
  syncPreparedClient,
} from '../packages/engine/src/adapters/postgresPrepared.js';
import type { PgQuery, PgResult } from '../packages/engine/src/adapters/postgresPool.js';
import { createPinnedPostgresReadOwner } from '../packages/engine/src/adapters/postgresReadCatalog.js';
import { configureServerSettings } from '../packages/engine/src/adapters/serverSettings.js';
import { SqliteAdapter, toJsonSafe, withBytes } from '../packages/engine/src/adapters/sqlite.js';
import { lookFacesFor } from '../packages/engine/src/server/clientSurface.js';
import { AppAccessDenied, resourceChecks, type ColumnGrant } from '../packages/engine/src/server/columnGrants.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { hideColumns } from '../packages/engine/src/server/hiddenColumns.js';
import { exportFile, EXPORTS_IN_FLIGHT } from '../packages/engine/src/server/http/exportRoute.js';
import { operationRefusal } from '../packages/engine/src/server/http/httpOperationRoutes.js';
import { forwardedClient, parseTrustedProxies } from '../packages/engine/src/server/http/trust.js';
import { dispatchResourceReadHttp } from '../packages/engine/src/server/resourceReadHttp.js';
import { shapeOnly } from '../packages/engine/src/server/shapeonly.js';
import { parseChildIncludes, runChildIncludes } from '../packages/engine/src/server/viewIncludeExec.js';
import { compileBreakdown } from '../packages/engine/src/shared/breakdown.js';
import { readStatementInstantFrom } from '../packages/engine/src/shared/computed.js';
import { checkedComputed } from '../packages/engine/src/shared/computedWhere.js';
import { cteReadReferences } from '../packages/engine/src/shared/cte.js';
import { Refusal, RequestFault } from '../packages/engine/src/shared/refusal.js';
import type { DatabaseSchema, TableMeta } from '../packages/engine/src/shared/schema.js';
import type { ThemeDefinition } from '../packages/engine/src/shared/theme.js';
import { PathError } from '../packages/engine/src/shared/view.js';
import { startFakeRest } from './support/fakeRest.js';

const tmpDir = mkdtempSync(join(tmpdir(), 'mistri-wave3-engine-'));
after(() => rmSync(tmpDir, { recursive: true, force: true }));

describe('H7: Postgres CTE schema-qualified alias & unknown-alias fail-closed', () => {
  const pgSchema: DatabaseSchema = {
    label: 'pg',
    dialect: 'postgres',
    readAt: '',
    tables: [
      {
        id: 'public.account',
        schema: 'public',
        name: 'account',
        isView: false,
        columns: [
          { name: 'id', type: 'integer', primaryKey: true, nullable: false },
          { name: 'email', type: 'text', primaryKey: false, nullable: false },
          { name: 'password_hash', type: 'text', primaryKey: false, nullable: false },
        ],
      },
    ],
    foreignKeys: [],
  };
  const grant: ColumnGrant = {
    readable: new Set(['public.account']),
    writable: new Set(),
    fields: new Map([['public.account', { read: new Set(['id', 'email']), write: new Set() }]]),
  };

  test('cteReadReferences resolves bare default alias for schema-qualified tables and blocks hidden columns', () => {
    const req = {
      with: [],
      query: {
        from: 'public.account',
        select: [{ column: 'account.password_hash' }],
      },
    };
    const refs = cteReadReferences(req, pgSchema);
    assert.deepEqual(refs, [{ table: 'public.account', columns: ['password_hash'], allColumns: false }]);
    const checks = resourceChecks(pgSchema, grant);
    assert.throws(() => checks.cteFor(req), AppAccessDenied);
  });

  test('cteReadReferences fails closed on unknown qualified alias and allows readable columns', () => {
    const bad = {
      with: [],
      query: {
        from: 'public.account',
        select: [{ column: 'unknown_alias.email' }],
      },
    };
    assert.throws(() => cteReadReferences(bad, pgSchema), RequestFault);
    const checks = resourceChecks(pgSchema, grant);
    assert.throws(() => checks.cteFor(bad), AppAccessDenied);

    const ok = {
      with: [],
      query: {
        from: 'public.account',
        select: [{ column: 'account.email', alias: 'addr' }],
        orderBy: [{ column: 'addr', direction: 'asc' as const }],
      },
    };
    assert.doesNotThrow(() => checks.cteFor(ok));
  });
});

describe('H8: HTTP operation refused on hidden-column and shape-only connections', () => {
  test('operationRefusal refuses hiddenColumns and adapter wrappers refuse operation()', async () => {
    assert.equal(operationRefusal({ appConfigured: false, dialect: 'http', rowsKept: false, hiddenColumns: true })?.status, 403);
    assert.equal(operationRefusal({ appConfigured: false, dialect: 'http', rowsKept: false, hiddenColumns: false }), undefined);

    const spec = JSON.parse(readFileSync(new URL('./fixtures/http/openapi.json', import.meta.url), 'utf8'));
    const description = draftDescription(readOpenApi(spec));
    const api = await startFakeRest();
    try {
      const raw = new HttpAdapter({
        base: new URL(`${api.origin}/v1/`),
        description,
        label: 'Desk',
        policy: { ...DEFAULT_POLICY, insecure: true },
      });
      const schema = await raw.introspect();
      const before = api.seen.length;

      const hidden = hideColumns(raw, 'desk', { contacts: ['email'] }, schema) as HttpAdapter;
      await assert.rejects(() => hidden.operation('contacts', 'list', {}), Refusal);

      const shaped = shapeOnly(raw, 'desk') as HttpAdapter;
      assert.throws(() => shaped.operation('contacts', 'list', {}), Refusal);

      assert.equal(api.seen.length, before, 'refused operations must not reach the upstream API');
    } finally {
      await api.close();
    }
  });
});

describe('H9: Non-exportable table rowsMost enforced on /api/query and /api/view/run', () => {
  test('clamps limit on /api/query and /api/view/run for base and joined non-exportable tables', async () => {
    const file = join(tmpDir, 'rows-most.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE secrets (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, secret_id INTEGER REFERENCES secrets(id), customer_id INTEGER REFERENCES customers(id));
    `);
    for (let i = 1; i <= 12; i++) {
      db.prepare('INSERT INTO secrets VALUES (?, ?)').run(i, `s-${i}`);
      db.prepare('INSERT INTO customers VALUES (?, ?)').run(i, `c-${i}`);
      db.prepare('INSERT INTO orders VALUES (?, ?, ?)').run(i, i, i);
    }
    db.close();

    const adapter = new SqliteAdapter(file);
    try {
      const schema = await adapter.introspect();
      const rowsMost = (table: string) => (table === 'secrets' ? 4 : undefined);
      const opts = { app: undefined, now: () => new Date(), rowsMost };

      const qRes = await dispatchResourceReadHttp('/api/query', { table: 'secrets', limit: 50 }, adapter, schema, opts);
      assert.equal(qRes?.status, 200);
      assert.equal((qRes?.body as { rows: unknown[] } | undefined)?.rows.length, 4);

      const vBase = await dispatchResourceReadHttp(
        '/api/view/run',
        { view: { base: 'secrets', columns: [{ path: 'id' }, { path: 'label' }] }, limit: 50 },
        adapter,
        schema,
        opts,
      );
      assert.equal(vBase?.status, 200);
      assert.equal((vBase?.body as { rows: unknown[] } | undefined)?.rows.length, 4);

      const vJoined = await dispatchResourceReadHttp(
        '/api/view/run',
        { view: { base: 'orders', columns: [{ path: 'id' }, { path: 'secret_id.label' }] }, limit: 50 },
        adapter,
        schema,
        opts,
      );
      assert.equal(vJoined?.status, 200);
      assert.equal((vJoined?.body as { rows: unknown[] } | undefined)?.rows.length, 4);

      const vExportable = await dispatchResourceReadHttp(
        '/api/view/run',
        { view: { base: 'orders', columns: [{ path: 'id' }, { path: 'customer_id.name' }] }, limit: 50 },
        adapter,
        schema,
        opts,
      );
      assert.equal(vExportable?.status, 200);
      assert.equal((vExportable?.body as { rows: unknown[] } | undefined)?.rows.length, 12);
    } finally {
      await adapter.close();
    }
  });
});

describe('H11: postgresReadCatalog fastRun multi-statement snapshot safety', () => {
  test('single-statement uses fastRun; multi-statement falls back cleanly to transactional snapshot', async () => {
    const prior = process.env.MISTRI_API_READ_CACHE;
    process.env.MISTRI_API_READ_CACHE = '30';
    try {
      const factsRow = {
        schema: 'public',
        name: 'items',
        oid: '100',
        kind: 'r',
        persistence: 'p',
        partition: false,
        rls: false,
        force: false,
        inheritance: false,
        rules: false,
        policies: false,
        columns: [
          {
            name: 'id',
            number: 1,
            typeOid: '23',
            type: 'int4',
            typeSchema: 'pg_catalog',
            typeKind: 'b',
            modifier: -1,
            notnull: true,
            dropped: false,
            generated: '',
            identity: '',
            collation: '0',
          },
        ],
        primary: [{ oid: '101', index: '102', keys: [1], valid: true, ready: true, deferrable: false }],
        fkeys: [],
      };
      const schema: DatabaseSchema = {
        label: '',
        dialect: 'postgres',
        readAt: '',
        foreignKeys: [],
        tables: [
          {
            id: 'public.items',
            schema: 'public',
            name: 'items',
            isView: false,
            columns: [{ name: 'id', type: 'integer', primaryKey: true, nullable: false }],
          },
        ],
      };
      let txRuns = 0;
      let txExecs = 0;
      let fastRuns = 0;
      let fastExecs = 0;
      const run = async <T>(cb: (snapshot: PostgresReadSnapshot) => Promise<T>) => {
        txRuns += 1;
        let held = true;
        const lease = {
          client: {
            query: async (text: string) => {
              if (text.startsWith('LOCK')) return { rows: [] };
              if (text.includes('AS fp')) return { rows: [{ schema: 'public', name: 'items', fp: 'fp1' }] };
              return { rows: [factsRow] };
            },
          },
          assertCurrent: () => {
            if (!held) throw new Error('released');
          },
          describe: async () => schema,
          execute: async (stmt: { text: string }) => {
            txExecs += 1;
            return { columns: ['sql'], rows: [{ sql: stmt.text, tx: txRuns }], ms: 0, sql: { text: stmt.text, params: [] } };
          },
        } as unknown as PostgresReadSnapshot;
        try {
          return await cb(lease);
        } finally {
          held = false;
        }
      };
      const fastRun = async <T>(
        cb: (exec: (stmt: { text: string; params: unknown[] }) => Promise<QueryResult>, current: () => void) => Promise<T>,
      ) => {
        fastRuns += 1;
        return cb(
          async (stmt) => {
            fastExecs += 1;
            return { columns: ['sql'], rows: [{ sql: stmt.text, fast: fastRuns }], ms: 0, sql: { text: stmt.text, params: [] } };
          },
          () => {},
        );
      };

      const owner = await createPinnedPostgresReadOwner(run, [{ schema: 'public', name: 'items' }], () => {}, fastRun);
      assert.equal(txRuns, 1, 'baseline capture ran once');

      // Single-statement read stays on fastRun.
      const single = await owner.withSnapshot(async (read) => read.execute({ text: 'SELECT 1', params: [] }));
      assert.equal(fastRuns, 1);
      assert.equal(fastExecs, 1);
      assert.equal(txRuns, 1);
      assert.equal(single.rows[0]?.fast, 1);

      // Multi-statement read refuses 2nd autocommit exec and retries whole callback in one repeatable-read transaction.
      const multi = await owner.withSnapshot(async (read) => {
        const a = await read.execute({ text: 'SELECT 1', params: [] });
        const b = await read.execute({ text: 'SELECT 2', params: [] });
        return [a.rows[0], b.rows[0]];
      });
      assert.equal(fastExecs, 2, 'fastRun never executed the 2nd statement');
      assert.equal(txRuns, 2, 'fell back to transactional snapshot');
      assert.equal(txExecs, 2, 'both statements executed in the same transaction');
      assert.equal(multi[0]?.tx, 2);
      assert.equal(multi[1]?.tx, 2);

      // Explicit singleStatement: false bypasses fastRun directly.
      const fastBefore = fastRuns;
      const explicit = await owner.withSnapshot(
        async (read) => {
          const a = await read.execute({ text: 'SELECT 3', params: [] });
          return a.rows[0];
        },
        { singleStatement: false },
      );
      assert.equal(fastRuns, fastBefore);
      assert.equal(explicit?.tx, 3);
      await owner.retire();
    } finally {
      if (prior === undefined) delete process.env.MISTRI_API_READ_CACHE;
      else process.env.MISTRI_API_READ_CACHE = prior;
    }
  });
});

describe('H12 & M12: HTTP cache key isolation and Registry dial() stale race', () => {
  test('HttpAdapter isolates cache entries by origin and hashed auth credentials without leaking secrets', async () => {
    const spec = JSON.parse(readFileSync(new URL('./fixtures/http/openapi.json', import.meta.url), 'utf8'));
    const description = draftDescription(readOpenApi(spec));
    const apiA = await startFakeRest();
    const apiB = await startFakeRest();
    try {
      const store = new MemoryCacheStore();
      const policy = { ...DEFAULT_POLICY, insecure: true };
      const a1 = new HttpAdapter({
        base: new URL(`${apiA.origin}/v1/`),
        description,
        label: 'A1',
        auth: { header: 'authorization', value: 'Bearer secret-token-one' },
        policy,
        cache: { store, ttlMs: 60_000 },
      });
      const a2 = new HttpAdapter({
        base: new URL(`${apiA.origin}/v1/`),
        description,
        label: 'A2',
        auth: { header: 'authorization', value: 'Bearer secret-token-two' },
        policy,
        cache: { store, ttlMs: 60_000 },
      });
      const b1 = new HttpAdapter({
        base: new URL(`${apiB.origin}/v1/`),
        description,
        label: 'B1',
        auth: { header: 'authorization', value: 'Bearer secret-token-one' },
        policy,
        cache: { store, ttlMs: 60_000 },
      });

      await a1.query({ table: 'contacts', limit: 2, offset: 0 });
      await a2.query({ table: 'contacts', limit: 2, offset: 0 });
      await b1.query({ table: 'contacts', limit: 2, offset: 0 });

      assert.equal(apiA.seen.length, 2, 'different auth tokens must not share cache entries');
      assert.equal(apiB.seen.length, 1, 'different origins must not share cache entries');
      const keys = [...(store as unknown as { entries: Map<string, unknown> }).entries.keys()];
      assert.equal(keys.length, 3);
      assert.ok(keys.every((k) => !k.includes('secret-token-one') && !k.includes('secret-token-two')));
    } finally {
      await apiA.close();
      await apiB.close();
    }
  });

  test('Registry.dial closes and rejects stale adapter when connection is removed mid-open', async () => {
    const file = join(tmpDir, 'race.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    db.close();

    const registry = new Registry();
    const added = registry.add({ name: 'Race', url: file, source: 'config' });

    // Intercept introspect on SqliteAdapter prototype to pause mid-dial while remove() runs.
    const origIntrospect = SqliteAdapter.prototype.introspect;
    const origClose = SqliteAdapter.prototype.close;
    let entered!: () => void;
    const introspectStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let releaseIntrospect!: () => void;
    const holdIntrospect = new Promise<void>((resolve) => {
      releaseIntrospect = resolve;
    });
    let closedCount = 0;

    SqliteAdapter.prototype.introspect = async function (...args) {
      entered();
      await holdIntrospect;
      return origIntrospect.apply(this, args);
    };
    SqliteAdapter.prototype.close = async function (...args) {
      closedCount += 1;
      return origClose.apply(this, args);
    };
    try {
      const opening = registry.open(added.id);
      await introspectStarted;
      await registry.remove(added.id);
      releaseIntrospect();
      await assert.rejects(opening, /updated, removed, or closed/);
      assert.equal(closedCount, 1, 'stale newly-opened adapter must be closed');
      assert.equal(registry.has(added.id), false);
    } finally {
      SqliteAdapter.prototype.introspect = origIntrospect;
      SqliteAdapter.prototype.close = origClose;
      await registry.closeAll();
    }
  });
});

describe('H13 & L6: SQLite lanes parameter ordering & __proto__ row safety', () => {
  test('lanes with declared-vocabulary orderBy + WHERE filter binds params in SQL lexical order', async () => {
    const file = join(tmpDir, 'lanes-params.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        priority TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'low')),
        team TEXT NOT NULL
      );
      INSERT INTO tasks VALUES
        (1, 'open', 'low', 'alpha'),
        (2, 'open', 'urgent', 'alpha'),
        (3, 'open', 'high', 'alpha'),
        (4, 'open', 'urgent', 'beta'),
        (5, 'done', 'low', 'alpha'),
        (6, 'done', 'urgent', 'alpha');
    `);
    db.close();

    const adapter = new SqliteAdapter(file);
    try {
      const req = {
        table: 'tasks',
        columns: ['id', 'status', 'priority'],
        filter: { groups: [[{ column: 'team', op: '=' as const, value: 'alpha' }]] },
        orderBy: [{ column: 'priority', direction: 'asc' as const }],
        lanes: { by: 'status', limit: 2 },
        limit: 10,
        offset: 0,
      };
      const direct = await adapter.query(req);
      const openPriorities = direct.rows.filter((r) => r.status === 'open').map((r) => r.priority);
      const donePriorities = direct.rows.filter((r) => r.status === 'done').map((r) => r.priority);
      assert.deepEqual(openPriorities, ['urgent', 'high']);
      assert.deepEqual(donePriorities, ['urgent', 'low']);

      const scoped = await adapter.scopeReads({ tasks: true });
      const scopedRes = await scoped.query(req);
      assert.deepEqual(
        scopedRes.rows.filter((r) => r.status === 'open').map((r) => r.priority),
        ['urgent', 'high'],
      );
      assert.deepEqual(
        scopedRes.rows.filter((r) => r.status === 'done').map((r) => r.priority),
        ['urgent', 'low'],
      );
    } finally {
      await adapter.close();
    }
  });

  test('toJsonSafe and withBytes handle __proto__ column without prototype pollution', () => {
    const row = Object.create(null) as Record<string, unknown>;
    row['__proto__'] = 'safe-val';
    row['id'] = 1n;
    const safe = toJsonSafe(row);
    assert.equal(Object.getPrototypeOf(safe), Object.prototype);
    assert.equal(Object.hasOwn(safe, '__proto__'), true);
    assert.equal(safe['__proto__'], 'safe-val');
    assert.equal(safe.id, 1);

    const bytesRow = Object.create(null) as Record<string, unknown>;
    bytesRow['__proto__'] = new Uint8Array([1, 2]);
    const safeBytes = withBytes(bytesRow);
    assert.equal(Object.getPrototypeOf(safeBytes), Object.prototype);
    assert.equal(Object.hasOwn(safeBytes, '__proto__'), true);
    assert.ok(safeBytes['__proto__'] instanceof Uint8Array);
  });
});

describe('H14: X-Forwarded-For right-to-left hop walking', () => {
  test('ignores client-injected malformed/oversized left prefix in both --trust-proxy and --trust-proxy-hops modes', () => {
    const trusted = parseTrustedProxies(['10.0.0.0/8']).ranges;
    assert.equal(
      forwardedClient(
        { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': 'not-an-ip, 203.0.113.7, 10.0.0.9' } },
        trusted,
      ),
      '203.0.113.7',
    );
    assert.equal(
      forwardedClient(
        {
          socket: { remoteAddress: '10.0.0.5' },
          headers: { 'x-forwarded-for': `${Array.from({ length: 50 }, () => 'garbage').join(',')}, 203.0.113.7` },
        },
        trusted,
      ),
      '203.0.113.7',
    );
    assert.equal(
      forwardedClient({ socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': '203.0.113.7, bad-right' } }, trusted),
      '10.0.0.5',
    );

    configureServerSettings({ clientAddress: { hops: 1 } });
    try {
      assert.equal(
        forwardedClient({ socket: { remoteAddress: '34.96.1.1' }, headers: { 'x-forwarded-for': 'not-an-ip, 203.0.113.9' } }),
        '203.0.113.9',
      );
      assert.equal(
        forwardedClient({ socket: { remoteAddress: '34.96.1.1' }, headers: { 'x-forwarded-for': '203.0.113.9, not-an-ip' } }),
        '34.96.1.1',
      );
    } finally {
      configureServerSettings({ clientAddress: {} });
    }
  });
});

describe('M7: postgresPrepared DEALLOCATE ALL tracking', () => {
  test('runs DEALLOCATE ALL after epoch change or failed query even when state.prepared is empty, and retries if DEALLOCATE fails', async () => {
    const calls: string[] = [];
    let epoch = 'e1';
    let failDeallocate = false;
    const raw = {
      connection: { parsedStatements: {} },
      async query(req: string | { text: string; values?: unknown[]; name?: string }): Promise<PgResult<Record<string, unknown>>> {
        const text = typeof req === 'string' ? req : req.text;
        calls.push(text);
        if (text === 'DEALLOCATE ALL' && failDeallocate) {
          failDeallocate = false;
          throw new Error('transient deallocate failure');
        }
        if (text.includes('AS epoch')) return { rows: [{ epoch }], fields: [{ name: 'epoch' }], rowCount: 1 };
        return { rows: [{ ok: 1 }], fields: [{ name: 'ok' }], rowCount: 1 };
      },
    } as unknown as PgQuery;

    const wrapped = preparedClient(raw);
    const sql = 'SELECT id FROM items WHERE id = $1';
    await wrapped.query('SELECT $epoch AS epoch');
    await wrapped.query(sql, [1]);
    await wrapped.query(sql, [2]);
    assert.equal(preparedClientStats(raw).prepared, 1);

    // Epoch change clears state.prepared immediately, but serverPreparedCount stays > 0.
    epoch = 'e2';
    await wrapped.query('SELECT $epoch AS epoch');
    assert.equal(preparedClientStats(raw).prepared, 0);
    assert.equal(preparedClientStats(raw).needsReset, true);

    // First DEALLOCATE ALL fails -> needsReset must remain true so next sync retries.
    failDeallocate = true;
    await assert.rejects(() => syncPreparedClient(raw), /transient deallocate failure/);
    assert.equal(preparedClientStats(raw).needsReset, true);

    // Retry succeeds and clears needsReset.
    await syncPreparedClient(raw);
    assert.equal(calls.filter((c) => c === 'DEALLOCATE ALL').length, 2);
    assert.equal(preparedClientStats(raw).needsReset, false);

    // Subsequent sync with nothing prepared sends no extra DEALLOCATE ALL.
    invalidatePreparedStatements();
    await syncPreparedClient(raw);
    assert.equal(calls.filter((c) => c === 'DEALLOCATE ALL').length, 2);
  });
});

describe('M8: PostgresAdapter runView/countView clock-dependent cache skip and param cloning', () => {
  test('skips view cache for clock-dependent expressions and clones params for cached views', async () => {
    const adapter = new PostgresAdapter('postgres://user@127.0.0.1:1/db', 'test');
    const schema: DatabaseSchema = {
      label: 'pg',
      dialect: 'postgres',
      readAt: '',
      tables: [
        {
          id: 'public.events',
          schema: 'public',
          name: 'events',
          isView: false,
          columns: [
            { name: 'id', type: 'integer', primaryKey: true, nullable: false },
            { name: 'due_at', type: 'timestamp without time zone', primaryKey: false, nullable: true },
          ],
        },
      ],
      foreignKeys: [],
    };
    const seenSql: string[] = [];
    const fakeDb = {
      query: async (text: string | { text: string; values?: unknown[]; rowMode?: string }, _params: unknown[] = []) => {
        seenSql.push(typeof text === 'string' ? text : text.text);
        return { rows: [{ id: 1, n: '1' }], fields: [{ name: 'id' }], rowCount: 1 };
      },
    };
    Object.defineProperty(adapter, 'conn', { value: async () => fakeDb });
    Object.defineProperty(adapter, 'schema', { value: async () => schema });

    // Clock-dependent view (`now`) must NOT be cached and must reflect each request's instant.
    let instant = '2026-01-01T00:00:00Z';
    readStatementInstantFrom(() => instant);
    try {
      const clockView = {
        id: 'v1',
        name: 'v1',
        base: 'public.events',
        columns: [{ path: 'id' }, { path: 'is_past' }],
        filter: { groups: [[{ path: 'is_past', op: '=' as const, value: true }]] },
        expressions: {
          is_past: {
            type: 'boolean' as const,
            on: '',
            reads: ['due_at'],
            expr: { k: 'op' as const, op: '<' as const, left: { k: 'path' as const, path: 'due_at' }, right: { k: 'now' as const } },
          },
        },
      };
      await adapter.runView(clockView, 0);
      instant = '2026-01-02T00:00:00Z';
      await adapter.runView(clockView, 0);
      await adapter.countView(clockView, 100);
      const cacheMaps = (adapter as unknown as { views: { compiledViews: Map<string, unknown>; compiledViewCounts: Map<string, unknown> } })
        .views;
      assert.equal(cacheMaps.compiledViews.size, 0, 'clock-dependent runView must not be cached');
      assert.equal(cacheMaps.compiledViewCounts.size, 0, 'clock-dependent countView must not be cached');
      assert.match(seenSql[0]!, /2026-01-01T00:00:00Z/);
      assert.match(seenSql[1]!, /2026-01-02T00:00:00Z/);

      // Static view IS cached, and mutating returned params must not corrupt cached params.
      const staticView = { id: 'v2', name: 'v2', base: 'public.events', columns: [{ path: 'id' }], limit: 10 };
      const r1 = await adapter.runView(staticView, 0);
      assert.equal(cacheMaps.compiledViews.size, 1);
      r1.sql.params.push('MUTATED');
      const r2 = await adapter.runView(staticView, 0);
      assert.deepEqual(r2.sql.params, [10, 0]);
    } finally {
      readStatementInstantFrom(() => undefined);
    }
    await adapter.close();
  });
});

describe('M10: exportRoute inFlight release, any/no backref matching, and tags/cover checks', () => {
  test('does not leak inFlight on closed res or early refusals, and allows export with any filter', async () => {
    const file = join(tmpDir, 'export-m10.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE customer (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE invoice (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customer(id), total INTEGER NOT NULL);
      INSERT INTO customer VALUES (1, 'Acme'), (2, 'Empty');
      INSERT INTO invoice VALUES (10, 1, 500);
    `);
    db.close();

    const adapter = new SqliteAdapter(file);
    try {
      const schema = await adapter.introspect();
      const fakeRes = (closed = false) => {
        const ee = new EventEmitter() as EventEmitter & {
          closed: boolean;
          destroyed: boolean;
          writableFinished: boolean;
          statusCode: number;
          headers: Record<string, unknown>;
          chunks: string[];
          req?: unknown;
          writeHead: (status: number, headers?: Record<string, unknown>) => void;
          write: (chunk: string | Buffer) => boolean;
          end: (chunk?: string | Buffer) => void;
          destroy: () => void;
        };
        ee.closed = closed;
        ee.destroyed = closed;
        ee.writableFinished = false;
        ee.statusCode = 0;
        ee.headers = {};
        ee.chunks = [];
        ee.writeHead = (status, headers = {}) => {
          ee.statusCode = status;
          ee.headers = headers;
        };
        ee.write = (chunk) => {
          ee.chunks.push(String(chunk));
          return true;
        };
        ee.end = (chunk) => {
          if (chunk) ee.chunks.push(String(chunk));
          ee.writableFinished = true;
          ee.closed = true;
          ee.emit('close');
        };
        ee.destroy = () => {
          ee.destroyed = true;
          ee.closed = true;
          ee.emit('close');
        };
        return ee;
      };

      const who = 'test-user-m10';
      // Already-closed response must not consume inFlight slots.
      for (let i = 0; i < EXPORTS_IN_FLIGHT + 2; i++) {
        const res = fakeRes(true);
        const out = await exportFile({
          res: res as unknown as ServerResponse,
          body: { q: 'customer', format: 'csv' },
          adapter,
          schema,
          now: () => new Date(),
          may: () => true,
          who,
        });
        assert.equal(out, undefined);
      }

      // Early 400 refusals with custom answer (that never closes res) must release inFlight immediately.
      const statuses: number[] = [];
      for (let i = 0; i < EXPORTS_IN_FLIGHT + 2; i++) {
        const res = fakeRes(false);
        await exportFile({
          res: res as unknown as ServerResponse,
          body: { q: 'customer', format: 'xml' },
          adapter,
          schema,
          now: () => new Date(),
          may: () => true,
          who,
          answer: (status) => statuses.push(status),
        });
      }
      assert.deepEqual(statuses, [400, 400, 400, 400], 'early refusals must not leak inFlight into 429');

      // Export with `any invoice` must match child.fkCol (not return 403) when both tables are exportable.
      const okRes = fakeRes(false);
      let okErrStatus = 0;
      const finish = await exportFile({
        res: okRes as unknown as ServerResponse,
        body: { q: 'customer any invoice', format: 'ndjson' },
        adapter,
        schema,
        now: () => new Date(),
        may: () => true,
        who,
        answer: (status) => {
          okErrStatus = status;
        },
      });
      assert.equal(okErrStatus, 0);
      assert.ok(finish);
      finish();
      assert.equal(okRes.statusCode, 200);
      assert.match(okRes.chunks.join(''), /Acme/);
      assert.doesNotMatch(okRes.chunks.join(''), /Empty/);

      // Export with `any invoice` must return 403 when `invoice` is NOT exportable.
      const deniedRes = fakeRes(false);
      let deniedStatus = 0;
      await exportFile({
        res: deniedRes as unknown as ServerResponse,
        body: { q: 'customer any invoice', format: 'ndjson' },
        adapter,
        schema,
        now: () => new Date(),
        may: (t) => t !== 'invoice',
        who,
        answer: (status) => {
          deniedStatus = status;
        },
      });
      assert.equal(deniedStatus, 403);
    } finally {
      await adapter.close();
    }
  });
});

describe('M11: viewIncludeExec Object.prototype safety & composite-PK OR chunking', () => {
  test('handles Object.prototype PK keys safely and chunks large composite-PK includes', async () => {
    const file = join(tmpDir, 'include-m11.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE items (id TEXT PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE notes (id INTEGER PRIMARY KEY, item_id TEXT NOT NULL, body TEXT NOT NULL);
      INSERT INTO items VALUES ('constructor', 'C'), ('toString', 'T'), ('__proto__', 'P');
      INSERT INTO notes VALUES (1, 'constructor', 'n1'), (2, 'toString', 'n2'), (3, '__proto__', 'n3');

      CREATE TABLE parents (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));
      CREATE TABLE children (a INTEGER NOT NULL, b INTEGER NOT NULL, seq INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (a, b, seq));
    `);
    const insP = db.prepare('INSERT INTO parents VALUES (?, ?)');
    const insC = db.prepare('INSERT INTO children VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= 120; i++) {
      insP.run(i, 1);
      insC.run(i, 1, 1, i % 2 === 0 ? 'even' : 'odd');
    }
    db.close();

    const adapter = new SqliteAdapter(file);
    try {
      const schema = await adapter.introspect();
      const parsed = parseChildIncludes({ notes: { from: 'notes', by: 'item_id', show: ['body'] } });
      assert.equal(parsed.ok, true);
      if (!parsed.ok) return;
      const res = await runChildIncludes(
        adapter,
        schema,
        'items',
        { id: 'items', name: 'items', base: 'items', columns: [{ path: 'id' }, { path: 'label' }] },
        ['id', 'label'],
        [
          { id: 'constructor', label: 'C' },
          { id: 'toString', label: 'T' },
          { id: '__proto__', label: 'P' },
        ],
        parsed.specs,
        new Date(),
        {},
      );
      assert.equal(res.ok, true);
      if (!res.ok) return;
      const byParent = res.included.notes.rowsByParent;
      assert.equal(Object.getPrototypeOf(byParent), null);
      assert.equal(byParent['constructor']?.[0]?.body, 'n1');
      assert.equal(byParent['toString']?.[0]?.body, 'n2');
      assert.equal(byParent['__proto__']?.[0]?.body, 'n3');

      // Composite PK with 120 parent tuples + 2 OR groups must chunk rather than blow up into 240 OR groups.
      let maxGroupsSeen = 0;
      let runViewCalls = 0;
      const spyAdapter: Adapter = Object.assign(Object.create(Object.getPrototypeOf(adapter) as object), adapter, {
        runView: async (view: Parameters<NonNullable<Adapter['runView']>>[0], offset?: number) => {
          runViewCalls += 1;
          maxGroupsSeen = Math.max(maxGroupsSeen, view.filter?.groups.length ?? 0);
          return adapter.runView(view, offset);
        },
      });
      const compParsed = parseChildIncludes({
        children: { from: 'children', by: ['a', 'b'], show: ['seq', 'tag'], query: 'tag = even or tag = odd' },
      });
      assert.equal(compParsed.ok, true);
      if (!compParsed.ok) return;
      const parentRows = Array.from({ length: 120 }, (_, i) => ({ a: i + 1, b: 1 }));
      const compRes = await runChildIncludes(
        spyAdapter,
        schema,
        'parents',
        { id: 'parents', name: 'parents', base: 'parents', columns: [{ path: 'a' }, { path: 'b' }] },
        ['a', 'b'],
        parentRows,
        compParsed.specs,
        new Date(),
        {},
      );
      assert.equal(compRes.ok, true);
      if (!compRes.ok) return;
      assert.ok(runViewCalls > 1, `expected chunked queries, got ${runViewCalls}`);
      assert.ok(maxGroupsSeen <= 100, `expected bounded OR groups <= 100, got ${maxGroupsSeen}`);
      assert.equal(Object.keys(compRes.included.children.rowsByParent).length, 120);
    } finally {
      await adapter.close();
    }
  });
});

describe('M13: breakdown emptyLast on measures & CTE SQLite/PG parity', () => {
  test('compileBreakdown rejects emptyLast on a measure while allowing it on a group key', () => {
    const schema: DatabaseSchema = {
      label: 's',
      dialect: 'sqlite',
      readAt: '',
      tables: [
        {
          id: 'orders',
          schema: 'main',
          name: 'orders',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
            { name: 'status', type: 'TEXT', primaryKey: false, nullable: true },
          ],
        },
      ],
      foreignKeys: [],
    };
    assert.throws(
      () =>
        compileBreakdown(
          schema,
          {
            base: 'orders',
            by: [{ path: 'status' }],
            measures: [{ fn: 'count' }],
            orderBy: [{ name: 'count', direction: 'desc', emptyLast: true }],
          },
          ANSI_STYLE,
        ),
      PathError,
    );
    assert.doesNotThrow(() =>
      compileBreakdown(
        schema,
        {
          base: 'orders',
          by: [{ path: 'status' }],
          measures: [{ fn: 'count' }],
          orderBy: [{ name: 'status', direction: 'asc', emptyLast: true }],
        },
        ANSI_STYLE,
      ),
    );
  });

  test('SQLite CTE uses ISO-8601 weeks, sorts decimal SUM numerically, and rejects decimal overflow via readExactly', async () => {
    const file = join(tmpDir, 'cte-m13.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE ledger (id INTEGER PRIMARY KEY, bucket TEXT NOT NULL, day TEXT NOT NULL, amount NUMERIC(12, 2) NOT NULL);
      INSERT INTO ledger VALUES
        (1, 'small', '2025-12-29', 9.50),
        (2, 'big', '2026-01-01', 10.00),
        (3, 'prior', '2023-01-01', 2.25);
      CREATE TABLE huge (id INTEGER PRIMARY KEY, amount NUMERIC(18, 2) NOT NULL);
      INSERT INTO huge VALUES (1, 100000000000000.5);
    `);
    db.close();

    const adapter = new SqliteAdapter(file);
    try {
      const weeks = await adapter.cte({
        with: [],
        query: {
          from: 'ledger',
          by: [{ name: 'wk', column: 'day', bucket: 'week' }],
          measures: [{ name: 'n', fn: 'count' }],
          orderBy: [{ column: 'wk', direction: 'asc' }],
        },
      });
      assert.deepEqual(
        weeks.rows.map((r) => [r.wk, r.n]),
        [
          ['2022-W52', 1],
          ['2026-W01', 2],
        ],
      );

      const sums = await adapter.cte({
        with: [],
        query: {
          from: 'ledger',
          by: [{ name: 'bucket', column: 'bucket' }],
          measures: [{ name: 'total', fn: 'sum', column: 'amount' }],
          orderBy: [{ column: 'total', direction: 'asc' }],
        },
      });
      assert.deepEqual(
        sums.rows.map((r) => [r.bucket, r.total]),
        [
          ['prior', '2.25'],
          ['small', '9.50'],
          ['big', '10.00'],
        ],
      );

      const overflowReq = {
        with: [],
        query: {
          from: 'huge',
          measures: [{ name: 'total', fn: 'sum' as const, column: 'amount' }],
        },
      };
      await assert.rejects(() => adapter.cte(overflowReq), /beyond what SQLite adds exactly/);
      const scoped = await adapter.scopeReads({ huge: true });
      await assert.rejects(() => scoped.cte!(overflowReq), /beyond what SQLite adds exactly/);
    } finally {
      await adapter.close();
    }
  });
});

describe('L6: computedWhere arity/round, resp QUIT, columnGrants 1-hop aggregateFor, clientSurface geistmono', () => {
  test('checkedComputed enforces function arity and round places 0..10', () => {
    const table: TableMeta = {
      id: 'items',
      schema: 'main',
      name: 'items',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'price', type: 'REAL', primaryKey: false, nullable: false },
      ],
    };
    const check = (expr: unknown) => checkedComputed({ groups: [], computed: { calc: { type: 'number', expr: expr as never } } }, table);

    assert.doesNotThrow(() =>
      check({
        k: 'call',
        fn: 'round',
        args: [
          { k: 'path', path: 'price' },
          { k: 'number', value: 2 },
        ],
      }),
    );
    assert.doesNotThrow(() =>
      check({
        k: 'call',
        fn: 'coalesce',
        args: [
          { k: 'path', path: 'price' },
          { k: 'number', value: 0 },
        ],
      }),
    );

    assert.throws(
      () =>
        check({
          k: 'call',
          fn: 'abs',
          args: [
            { k: 'path', path: 'price' },
            { k: 'number', value: 1 },
          ],
        }),
      RequestFault,
    );
    assert.throws(() => check({ k: 'call', fn: 'coalesce', args: [{ k: 'path', path: 'price' }] }), RequestFault);
    assert.throws(() => check({ k: 'call', fn: 'min', args: [{ k: 'path', path: 'price' }] }), RequestFault);
    assert.throws(
      () =>
        check({
          k: 'call',
          fn: 'round',
          args: [
            { k: 'path', path: 'price' },
            { k: 'number', value: -1 },
          ],
        }),
      RequestFault,
    );
    assert.throws(
      () =>
        check({
          k: 'call',
          fn: 'round',
          args: [
            { k: 'path', path: 'price' },
            { k: 'number', value: 11 },
          ],
        }),
      RequestFault,
    );
    assert.throws(
      () =>
        check({
          k: 'call',
          fn: 'round',
          args: [
            { k: 'path', path: 'price' },
            { k: 'number', value: 1.5 },
          ],
        }),
      RequestFault,
    );
    assert.throws(
      () =>
        check({
          k: 'call',
          fn: 'round',
          args: [
            { k: 'path', path: 'price' },
            { k: 'path', path: 'price' },
          ],
        }),
      RequestFault,
    );
  });

  test('RespClient.close sends QUIT before tearing down the socket', async () => {
    const seen: string[] = [];
    const server = createServer((socket) => {
      socket.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        seen.push(text);
        if (text.includes('PING')) socket.write('+PONG\r\n');
        if (text.includes('QUIT')) {
          socket.write('+OK\r\n');
          socket.end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const client = new RespClient({
      host: '127.0.0.1',
      port,
      tls: false,
      policy: { allowPrivate: true, allowLinkLocal: false },
    });
    try {
      assert.equal(await client.command('PING'), 'PONG');
      await client.close();
      assert.ok(
        seen.some((s) => s.includes('QUIT')),
        `expected QUIT command to be sent, saw: ${JSON.stringify(seen)}`,
      );
    } finally {
      server.close();
    }
  });

  test('columnGrants aggregateFor supports 1-hop FK paths and blocks hidden target columns', () => {
    const schema: DatabaseSchema = {
      label: 's',
      dialect: 'sqlite',
      readAt: '',
      tables: [
        {
          id: 'customer',
          schema: 'main',
          name: 'customer',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
            { name: 'region', type: 'TEXT', primaryKey: false, nullable: false },
            { name: 'secret', type: 'TEXT', primaryKey: false, nullable: false },
          ],
        },
        {
          id: 'order',
          schema: 'main',
          name: 'order',
          isView: false,
          columns: [
            { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
            { name: 'customer_id', type: 'INTEGER', primaryKey: false, nullable: false },
            { name: 'total', type: 'INTEGER', primaryKey: false, nullable: false },
          ],
        },
      ],
      foreignKeys: [
        {
          name: 'order_customer_fk',
          from: { table: 'order', columns: ['customer_id'] },
          to: { table: 'customer', columns: ['id'] },
        },
      ],
    };
    const grant: ColumnGrant = {
      readable: new Set(['customer', 'order']),
      writable: new Set(),
      fields: new Map([
        ['customer', { read: new Set(['id', 'region']), write: new Set() }],
        ['order', { read: new Set(['id', 'customer_id', 'total']), write: new Set() }],
      ]),
    };
    const checks = resourceChecks(schema, grant);
    assert.doesNotThrow(() =>
      checks.aggregateFor({
        table: 'order',
        by: [{ name: 'region', column: 'customer_id.region' }],
        measures: [{ name: 'sum_total', fn: 'sum', column: 'total' }],
        limit: 10,
      }),
    );
    assert.throws(
      () =>
        checks.aggregateFor({
          table: 'order',
          by: [{ name: 'secret', column: 'customer_id.secret' }],
          measures: [{ name: 'n', fn: 'count' }],
          limit: 10,
        }),
      AppAccessDenied,
    );
    // 2-hop paths remain refused on aggregates.
    assert.throws(
      () =>
        checks.aggregateFor({
          table: 'order',
          by: [{ name: 'bad', column: 'customer_id.region.extra' }],
          measures: [{ name: 'n', fn: 'count' }],
          limit: 10,
        }),
      AppAccessDenied,
    );
  });

  test('clientSurface preloads geistmono when configured as data font', () => {
    const customTheme: ThemeDefinition = {
      id: 'mono-data',
      label: 'Mono Data',
      fonts: { ui: 'Inter, sans-serif', heading: 'Inter, sans-serif', data: '"Geist Mono", monospace' },
      light: { surface: '#ffffff', ink: '#111111', accent: '#0055ff' },
      dark: { surface: '#111111', ink: '#ffffff', accent: '#66aaff' },
    };
    const faces = lookFacesFor({ theme: { preset: 'mono-data' }, customThemes: [customTheme] });
    assert.ok(faces.includes('geistmono'), `expected geistmono in ${JSON.stringify(faces)}`);
  });
});
