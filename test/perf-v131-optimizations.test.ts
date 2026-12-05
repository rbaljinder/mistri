import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PoolAdmission, withAdmission } from '@mistriwork/engine/adapters/poolAdmission.js';
import { withPipelinedReadBatch } from '@mistriwork/engine/adapters/postgresPool.js';
import { buildPgViewRows } from '@mistriwork/engine/adapters/postgresValues.js';
import { snapshot as snapshotCanonicalJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { readView } from '@mistriwork/engine/server/resourceReadOperations.js';
import type { Adapter, BreakdownResult, QueryResult, ViewResult } from '@mistriwork/engine/adapters/adapter.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { readApiBearerHeader } from '../packages/mistri/src/server/api/apiBearerHeader.js';
import { mintApiTokenSecret } from '../packages/mistri/src/server/api/apiTokenSecret.js';
import { computePostgresAuthStoreLayoutDigests, authStoreLayoutTrust } from '../packages/mistri/src/adapters/auth/postgresAuthStore.js';
import { foldConstraint, trustStoreLayoutsFor } from '../packages/mistri/src/adapters/commands/postgresRelations.js';

describe('PoolAdmission.wouldRefuse', () => {
  test('matches admission refusal boundary without mutating waiting queues', async () => {
    const admission = new PoolAdmission('read', 1, 2);
    const first = await withAdmission('127.0.0.1', () => admission.enter(500));
    assert.equal(
      withAdmission('127.0.0.1', () => admission.wouldRefuse()),
      false,
    );

    // Queue 1 waiter (single-client fair share for most=2 is floor(2/2)=1)
    const waiter = withAdmission('127.0.0.1', () => admission.enter(500));
    assert.equal(
      withAdmission('127.0.0.1', () => admission.wouldRefuse()),
      true,
    );
    // Repeated checks must not mutate internal queue length
    assert.equal(
      withAdmission('127.0.0.1', () => admission.wouldRefuse()),
      true,
    );
    // A second distinct client is still admitted until global limit is reached
    assert.equal(
      withAdmission('10.0.0.2', () => admission.wouldRefuse()),
      false,
    );

    first();
    const second = await waiter;
    second();
    assert.equal(
      withAdmission('127.0.0.1', () => admission.wouldRefuse()),
      false,
    );
  });
});

describe('withPipelinedReadBatch', () => {
  test('propagates results and errors cleanly including nested batches', async () => {
    const out = await withPipelinedReadBatch(async () => {
      const inner = await withPipelinedReadBatch(async () => 'nested-ok');
      return [inner, 42] as const;
    });
    assert.deepEqual(out, ['nested-ok', 42]);

    await assert.rejects(
      withPipelinedReadBatch(async () => {
        throw new Error('batch boom');
      }),
      /batch boom/,
    );
  });
});

describe('readView single-PK lookup optimization', () => {
  const schema: DatabaseSchema = {
    dialect: 'postgres',
    label: 'test',
    readAt: '2026-01-01T00:00:00.000Z',
    tables: [
      {
        id: 'public.chirps',
        schema: 'public',
        name: 'chirps',
        isView: false,
        columns: [
          { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
          { name: 'body', type: 'text', nullable: false, primaryKey: false },
        ],
      },
      {
        id: 'public.pair',
        schema: 'public',
        name: 'pair',
        isView: false,
        columns: [
          { name: 'a', type: 'integer', nullable: false, primaryKey: true },
          { name: 'b', type: 'integer', nullable: false, primaryKey: true },
        ],
      },
    ],
    foreignKeys: [],
  };

  function makeAdapter(rows: Record<string, unknown>[], countResult: number) {
    let runCount = 0;
    let countCalls = 0;
    const sql = { text: '', params: [] };
    const adapter: Adapter = {
      dialect: 'postgres',
      introspect: async () => schema,
      close: async () => {},
      query: async (): Promise<QueryResult> => ({ columns: ['id', 'body'], rows, ms: 1, sql }),
      count: async () => countResult,
      runView: async (): Promise<ViewResult> => {
        runCount++;
        return { columns: ['id', 'body'], rows, ms: 1, sql, resolved: [], joins: [] };
      },
      countView: async () => {
        countCalls++;
        return countResult;
      },
      runBreakdown: async (): Promise<BreakdownResult> => ({ columns: [], rows: [], ms: 1, sql, resolved: [] }),
      countBreakdown: async () => 0,
    };
    return { adapter, stats: () => ({ runCount, countCalls }) };
  }

  test('skips countView on exact single-column PK equality lookup at offset 0', async () => {
    const hit = makeAdapter([{ id: 42, body: 'hello' }], 999);
    const hitOut = await readView(
      hit.adapter,
      schema,
      {
        id: 'chirp',
        name: 'Chirp',
        base: 'public.chirps',
        columns: [{ path: 'id' }, { path: 'body' }],
        filter: { groups: [[{ path: 'id', op: '=', value: 42 }]] },
      },
      { limit: 1, offset: 0 },
      'exact',
    );
    assert.equal(hitOut.total, 1);
    assert.equal(hit.stats().runCount, 1);
    assert.equal(hit.stats().countCalls, 0);

    const miss = makeAdapter([], 999);
    const missOut = await readView(
      miss.adapter,
      schema,
      {
        id: 'chirp',
        name: 'Chirp',
        base: 'public.chirps',
        columns: [{ path: 'id' }, { path: 'body' }],
        filter: { groups: [[{ path: 'id', op: '=', value: 404 }]] },
      },
      { limit: 1, offset: 0 },
      'exact',
    );
    assert.equal(missOut.total, 0);
    assert.equal(miss.stats().countCalls, 0);
  });

  test('still calls countView for non-zero offset, OR filters, or composite PK tables', async () => {
    const offsetCase = makeAdapter([], 1);
    const offsetOut = await readView(
      offsetCase.adapter,
      schema,
      {
        id: 'chirp',
        name: 'Chirp',
        base: 'public.chirps',
        columns: [{ path: 'id' }],
        filter: { groups: [[{ path: 'id', op: '=', value: 42 }]] },
      },
      { limit: 1, offset: 1 },
      'exact',
    );
    assert.equal(offsetOut.total, 1);
    assert.equal(offsetCase.stats().countCalls, 1);

    const orCase = makeAdapter([{ id: 1 }], 2);
    const orOut = await readView(
      orCase.adapter,
      schema,
      {
        id: 'chirp',
        name: 'Chirp',
        base: 'public.chirps',
        columns: [{ path: 'id' }],
        filter: { groups: [[{ path: 'id', op: '=', value: 1 }], [{ path: 'id', op: '=', value: 2 }]] },
      },
      { limit: 1, offset: 0 },
      'exact',
    );
    assert.equal(orOut.total, 2);
    assert.equal(orCase.stats().countCalls, 1);

    const compCase = makeAdapter([{ a: 1, b: 2 }], 5);
    const compOut = await readView(
      compCase.adapter,
      schema,
      {
        id: 'pair',
        name: 'Pair',
        base: 'public.pair',
        columns: [{ path: 'a' }, { path: 'b' }],
        filter: { groups: [[{ path: 'a', op: '=', value: 1 }]] },
      },
      { limit: 1, offset: 0 },
      'exact',
    );
    assert.equal(compOut.total, 5);
    assert.equal(compCase.stats().countCalls, 1);
  });
});

describe('fast-path parsers, serializers, and digests', () => {
  test('readApiBearerHeader validates rawHeaders and rejects malformed, control-char, or duplicate headers', () => {
    const tokenId = '01234567-89ab-4cde-8f01-23456789abcd';
    const validCred = mintApiTokenSecret('chirper', tokenId).token;
    const parsed = readApiBearerHeader(['Host', 'localhost', 'Authorization', `Bearer ${validCred}`]);
    assert.equal(parsed.credential, validCred);
    assert.equal(parsed.tokenId, tokenId);
    assert.throws(() => readApiBearerHeader(['Authorization', `Bearer ${validCred}`, 'authorization', `Bearer ${validCred}`]));
    assert.throws(() => readApiBearerHeader(['Authorization', `Bearer bad\x00${validCred}`]));
    assert.throws(() => readApiBearerHeader(['Bad Header', 'x', 'Authorization', `Bearer ${validCred}`]));
    assert.throws(() => readApiBearerHeader(['Authorization', `Basic ${validCred}`]));
    assert.throws(() => readApiBearerHeader([]));
  });

  test('canonicalJson snapshot ASCII fast path matches escaped, Unicode, and surrogate strings', () => {
    const plain = snapshotCanonicalJson({ a: 'simple_ascii-123', b: 'quote"and\\slash\n', c: 'café 🚀', d: '\uD800' }, 4096);
    assert.equal(plain.json, '{"a":"simple_ascii-123","b":"quote\\"and\\\\slash\\n","c":"café 🚀","d":"\\ud800"}');
  });

  test('buildPgViewRows handles array-mode rows, numeric coercion, and object-mode fallback', () => {
    const cols = ['id', 'count', 'name'];
    const numCols = ['count'];
    const fromArrays = buildPgViewRows(
      [
        ['1', '42', 'alice'],
        ['2', '3.5', null],
      ],
      cols,
      numCols,
    );
    assert.deepEqual(fromArrays, [
      { id: '1', count: 42, name: 'alice' },
      { id: '2', count: 3.5, name: null },
    ]);
    const fromObjects = buildPgViewRows([{ id: '7', count: '9', name: 'bob' }], cols, numCols);
    assert.deepEqual(fromObjects, [{ id: '7', count: 9, name: 'bob' }]);
  });

  test('foldConstraint preserves canonical folding on nested AND/OR/quoted clauses', () => {
    assert.equal(foldConstraint('CHECK ((version >= 1))'), 'CHECK ((version >= 1))');
    assert.equal(
      foldConstraint("CHECK (((a = 'x AND y') AND (b > 0)) AND (c IS NOT NULL))"),
      "CHECK ((a = 'x AND y') AND (b > 0) AND (c IS NOT NULL))",
    );
    assert.equal(foldConstraint('PRIMARY KEY (id)'), 'PRIMARY KEY (id)');
  });

  test('computePostgresAuthStoreLayoutDigests returns 8 distinct SHA-256 hex digests and layout trust honors window(0)', async () => {
    const digests = computePostgresAuthStoreLayoutDigests();
    assert.equal(digests.length, 8);
    assert.equal(new Set(digests).size, 8);
    for (const d of digests) assert.match(d, /^[0-9a-f]{64}$/);

    const fakePool = {} as never;
    const trust = authStoreLayoutTrust(fakePool);
    let runs = 0;
    const prev = trustStoreLayoutsFor(0);
    try {
      await trust.through('k', async () => {
        runs++;
      });
      await trust.through('k', async () => {
        runs++;
      });
      assert.equal(runs, 2);
    } finally {
      trustStoreLayoutsFor(prev);
    }
  });
});
