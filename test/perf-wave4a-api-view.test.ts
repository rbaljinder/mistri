/**
 * Wave 4 Track 4A regression tests: API & /api/view/run hot-path optimizations
 * (parameterized postgresSnapshotReads SQL templates, markFixedGrantCatalog validatedViews
 * caching, zero-snapshot apiReadContinuation & single-key decode, apiReadCursor frozen
 * binding cache, boundary encode dedup, apiTokenSecret syntax cache, and readBounded).
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import type { ViewDef } from '../packages/engine/src/shared/view.js';
import { markFixedGrantCatalog, markStableGrant, resourceChecks } from '../packages/engine/src/server/columnGrants.js';
import { readBounded } from '../packages/engine/src/server/http/reply.js';
import { composeApiReadContinuation } from '../packages/mistri/src/server/api/apiReadContinuation.js';
import { createApiReadBoundaryCodec } from '../packages/mistri/src/server/api/apiReadBoundary.js';
import { createApiReadCursorCodec } from '../packages/mistri/src/server/api/apiReadCursor.js';
import { createApiReadKeyCodec } from '../packages/mistri/src/server/api/apiReadKey.js';
import { apiTokenSecretId, mintApiTokenSecret } from '../packages/mistri/src/server/api/apiTokenSecret.js';
import { postgresSnapshotReads } from '../packages/mistri/src/server/api/postgresSnapshotReads.js';

const SAMPLE_SCHEMA: DatabaseSchema = {
  label: 'wave4a',
  dialect: 'postgres',
  readAt: '',
  tables: [
    {
      id: 'chirps',
      name: 'chirps',
      schema: 'public',
      approxRows: 100,
      isView: false,
      indexed: ['id', 'created_at'],
      columns: [
        { name: 'id', type: 'integer', nullable: false, primaryKey: true },
        { name: 'body', type: 'text', nullable: false, primaryKey: false },
        { name: 'created_at', type: 'timestamptz', nullable: false, primaryKey: false },
      ],
    },
  ],
  foreignKeys: [],
};

test('4A: postgresSnapshotReads reuses parameterized SQL template across distinct item IDs and cursors', async () => {
  const executed: Array<{ text: string; params: unknown[] }> = [];
  const adapter = postgresSnapshotReads({
    assertCurrent: () => {},
    schema: SAMPLE_SCHEMA,
    execute: async (fragment) => {
      executed.push({ text: fragment.text, params: [...fragment.params] });
      return { columns: ['id', 'body'], rows: [{ id: 1, body: 'hi' }], ms: 0, sql: fragment };
    },
  });

  const makeItemView = (id: number): ViewDef => ({
    id: 'item:chirps',
    name: 'chirps',
    base: 'chirps',
    columns: [{ path: 'id' }, { path: 'body' }],
    filter: { groups: [[{ path: 'id', op: '=', value: id }]] },
    limit: 1,
  });

  await adapter.runView!(makeItemView(42));
  await adapter.runView!(makeItemView(999));
  await adapter.runView!(makeItemView(12345));

  assert.equal(executed.length, 3);
  assert.equal(executed[0]!.text, executed[1]!.text);
  assert.equal(executed[1]!.text, executed[2]!.text);
  assert.equal(executed[0]!.params[0], 42);
  assert.equal(executed[1]!.params[0], 999);
  assert.equal(executed[2]!.params[0], 12345);

  // Multi-branch keyset continuation with distinct cursor tuples must also substitute exact values.
  const makeCursorView = (ts: string, id: number): ViewDef => ({
    id: 'list:chirps',
    name: 'chirps',
    base: 'chirps',
    columns: [{ path: 'id' }, { path: 'created_at' }],
    filter: {
      groups: [
        [{ path: 'created_at', op: '<', value: ts }],
        [
          { path: 'created_at', op: '=', value: ts },
          { path: 'id', op: '<', value: id },
        ],
      ],
    },
    orderBy: [
      { path: 'created_at', direction: 'desc' },
      { path: 'id', direction: 'desc' },
    ],
    limit: 21,
  });

  await adapter.runView!(makeCursorView('2026-01-02T00:00:00Z', 500));
  await adapter.runView!(makeCursorView('2026-01-01T00:00:00Z', 100));
  assert.equal(executed[3]!.text, executed[4]!.text);
  assert.deepEqual(executed[3]!.params.slice(0, 3), ['2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', 500]);
  assert.deepEqual(executed[4]!.params.slice(0, 3), ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 100]);
});

test('4A: markFixedGrantCatalog enables validatedViews caching while preserving unauthorized path refusal', () => {
  const fixedSchema = markFixedGrantCatalog(structuredClone(SAMPLE_SCHEMA));
  const grant = markStableGrant({
    readable: new Set(['chirps']),
    writable: new Set<string>(),
    fields: new Map([['chirps', { read: new Set(['id', 'body']), write: new Set<string>() }]]),
  });
  const checks = resourceChecks(fixedSchema, grant);

  const v1: ViewDef = {
    id: 'v',
    name: 'v',
    base: 'chirps',
    columns: [{ path: 'id' }, { path: 'body' }],
    filter: { groups: [[{ path: 'id', op: '=', value: 1 }]] },
  };
  const v2: ViewDef = { ...v1, filter: { groups: [[{ path: 'id', op: '=', value: 2 }]] } };
  assert.equal(checks.viewFor(v1).base, 'chirps');
  assert.equal(checks.viewFor(v2).base, 'chirps');

  // Unauthorized column must still fail closed even when schema is marked fixed.
  assert.throws(() =>
    checks.viewFor({
      id: 'v-bad',
      name: 'v-bad',
      base: 'chirps',
      columns: [{ path: 'created_at' }],
    }),
  );
});

test('4A: composeApiReadContinuation, single-key decode, boundary dedup, cursor binding cache, and readBounded work cleanly', async () => {
  const frozenView = Object.freeze({
    id: 'list:chirps',
    name: 'chirps',
    base: 'chirps',
    columns: Object.freeze([Object.freeze({ path: 'id' })]),
    orderBy: Object.freeze([Object.freeze({ path: 'id', direction: 'desc' as const })]),
    limit: 21,
  }) as unknown as ViewDef;
  const composed = composeApiReadContinuation(frozenView, [[{ field: 'id', operator: '<', value: 42 }]]);
  assert.equal(composed.rows.filter?.groups.length, 1);
  assert.deepEqual(composed.rows.filter?.groups[0], [{ path: 'id', op: '<', value: 42 }]);

  // Reject unsafe proxy / getter terms fail-closed.
  const getterTerm = Object.defineProperty({ field: 'id', operator: '<' }, 'value', {
    enumerable: true,
    get: () => 1,
  });
  assert.throws(() => composeApiReadContinuation(frozenView, [[getterTerm as never]]));

  const op = {
    id: 'list:chirps',
    kind: 'list' as const,
    resource: 'chirps',
    primaryKey: ['id'],
    fields: ['id', 'body'],
    order: [{ column: 'id', direction: 'desc' as const }],
  };
  const keyCodec = createApiReadKeyCodec(op, SAMPLE_SCHEMA, { integers: 'number' });
  const decodedKey = keyCodec.decode('42');
  assert.equal(Object.getPrototypeOf(decodedKey), null);
  assert.deepEqual({ ...decodedKey }, { id: 42 });
  assert.throws(() => keyCodec.decode('..'));

  const boundaryCodec = createApiReadBoundaryCodec(op as never, SAMPLE_SCHEMA, [{ column: 'id', direction: 'desc' }], {
    integers: 'number',
  });
  const encoded1 = boundaryCodec.encode({ id: 42 });
  const encoded2 = boundaryCodec.encode(encoded1);
  assert.equal(encoded1, encoded2, 're-encoding an already-encoded boundary must short-circuit by identity');

  const cursorCodec = createApiReadCursorCodec(randomBytes(32), op as never, SAMPLE_SCHEMA, [{ column: 'id', direction: 'desc' }], {
    integers: 'number',
  });
  const binding = Object.freeze({
    appId: 'chirper',
    apiVersion: 1,
    operationId: 'list:chirps',
    scopeFingerprint: 'scope-1',
    queryFingerprint: 'q-1',
    orderFingerprint: 'o-1',
    integers: 'number' as const,
  });
  const token = cursorCodec.seal(binding, encoded1, 1_000, 10_000);
  const opened = cursorCodec.open(token, binding, 2_000);
  assert.deepEqual({ ...opened.boundary }, { id: 42 });

  const minted = mintApiTokenSecret('chirper', randomUUID());
  assert.equal(apiTokenSecretId(minted.token), apiTokenSecretId(minted.token));

  const req = Readable.from([Buffer.from('{"a":'), Buffer.from('1}')]) as unknown as IncomingMessage;
  const buf = await readBounded(req, 1024);
  assert.equal(buf?.toString('utf8'), '{"a":1}');
  const bigReq = Readable.from([Buffer.from('x'.repeat(200))]) as unknown as IncomingMessage;
  assert.equal(await readBounded(bigReq, 100), undefined);
});
