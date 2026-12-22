/** Conformance tests for @mistriwork/cloudflare/worker-storage over real SQLite-backed D1 and in-memory R2 bindings. */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  AttachmentForbiddenError,
  D1_WORKER_STORAGE_SQL,
  RevisionConflictError,
  createD1RevisionStore,
  createR2AttachmentStore,
  type AttachmentAction,
  type AttachmentAuthContext,
  type AttachmentRecord,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type D1RevisionStoreOptions,
  type GetAttachmentInput,
  type ListAttachmentsInput,
  type R2AttachmentStoreOptions,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectsLike,
  type RemoveAttachmentInput,
  type RevisionRecord,
  type SaveRevisionInput,
  type UploadAttachmentInput,
} from '../packages/cloudflare/src/workerStorage.js';

interface SqliteBoundStmt extends D1PreparedStatementLike {
  readonly sql: string;
  readonly params: unknown[];
}

function createSqliteD1(sqlite: DatabaseSync): D1DatabaseLike {
  function execute(sql: string, params: unknown[]): D1ResultLike {
    const stmt = sqlite.prepare(sql);
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith('SELECT')) {
      const results = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { success: true, results, meta: { changes: 0 } };
    }
    const info = stmt.run(...(params as never[]));
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) },
    };
  }

  function prepare(sql: string, params: unknown[] = []): SqliteBoundStmt {
    return {
      sql,
      params,
      bind(...values: unknown[]) {
        return prepare(sql, values);
      },
      async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
        const res = execute(sql, params);
        const row = res.results?.[0];
        if (!row) return null;
        return (column ? row[column] : row) as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
        return execute(sql, params) as D1ResultLike<T>;
      },
      async run(): Promise<D1ResultLike> {
        return execute(sql, params);
      },
    };
  }

  return {
    prepare(sql: string) {
      return prepare(sql);
    },
    async batch<T = Record<string, unknown>>(statements: readonly D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]> {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const out: D1ResultLike<T>[] = [];
        for (const s of statements as readonly SqliteBoundStmt[]) {
          out.push(execute(s.sql, s.params) as D1ResultLike<T>);
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function createMemoryR2(): R2BucketLike & { keys(): string[] } {
  const objects = new Map<
    string,
    { bytes: Uint8Array; httpMetadata?: { contentType?: string; contentDisposition?: string }; customMetadata?: Record<string, string> }
  >();

  return {
    keys: () => [...objects.keys()].sort(),
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (typeof value === 'string') bytes = new TextEncoder().encode(value);
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      else throw new Error('Unsupported body type in test harness');
      objects.set(key, { bytes: new Uint8Array(bytes), httpMetadata: options?.httpMetadata, customMetadata: options?.customMetadata });
      return { key, size: bytes.byteLength, etag: `etag-${bytes.byteLength}` };
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        etag: `etag-${entry.bytes.byteLength}`,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        async arrayBuffer() {
          return entry.bytes.slice().buffer;
        },
        async text() {
          return new TextDecoder().decode(entry.bytes);
        },
      };
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) objects.delete(k);
    },
    async list(options): Promise<R2ObjectsLike> {
      const prefix = options?.prefix ?? '';
      const matched = [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, size: v.bytes.byteLength }));
      return { objects: matched, truncated: false };
    },
  };
}

test('createD1RevisionStore enforces conditional revisions and atomic D1 batch saves', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = createSqliteD1(sqlite);
  const storeOpts: D1RevisionStoreOptions = { now: () => '2026-12-21T12:00:00.000Z' };
  const store = createD1RevisionStore(db, storeOpts);
  await store.ensureSchema();
  assert.ok(D1_WORKER_STORAGE_SQL.length >= 2);

  // Create initial revision (expectedRevision: 0 -> revision 1).
  const initialInput: SaveRevisionInput = {
    scope: 'ws-1',
    recordId: 'doc-1',
    expectedRevision: 0,
    payload: '{"title":"Draft 1"}',
    updatedBy: 'user-ada',
  };
  const v1: RevisionRecord = await store.save(initialInput);
  assert.equal(v1.revision, 1);

  // Duplicate create fails with RevisionConflictError exposing currentRevision = 1.
  await assert.rejects(
    () =>
      store.save({
        scope: 'ws-1',
        recordId: 'doc-1',
        expectedRevision: 0,
        payload: '{"title":"Overwrite"}',
        updatedBy: 'user-sam',
      }),
    (err: unknown) =>
      err instanceof RevisionConflictError && err.code === 'REVISION_CONFLICT' && err.expectedRevision === 0 && err.currentRevision === 1,
  );

  // Conditional update succeeds when expectedRevision matches.
  const v2 = await store.save({
    scope: 'ws-1',
    recordId: 'doc-1',
    expectedRevision: 1,
    payload: '{"title":"Draft 2"}',
    updatedBy: 'user-ada',
  });
  assert.equal(v2.revision, 2);

  // saveBatch commits multiple records atomically in a single D1 batch.
  const batched = await store.saveBatch([
    { scope: 'ws-1', recordId: 'doc-1', expectedRevision: 2, payload: '{"title":"Draft 3"}', updatedBy: 'user-ada' },
    { scope: 'ws-1', recordId: 'doc-2', expectedRevision: 0, payload: '{"title":"Sibling"}', updatedBy: 'user-ada' },
  ]);
  assert.deepEqual(
    batched.map((r) => [r.recordId, r.revision]),
    [
      ['doc-1', 3],
      ['doc-2', 1],
    ],
  );

  // saveBatch refuses partial mutation when any entry has a stale revision.
  await assert.rejects(
    () =>
      store.saveBatch([
        { scope: 'ws-1', recordId: 'doc-1', expectedRevision: 3, payload: '{"title":"Should not save"}', updatedBy: 'user-ada' },
        { scope: 'ws-1', recordId: 'doc-2', expectedRevision: 0, payload: '{"title":"Stale"}', updatedBy: 'user-ada' },
      ]),
    (err: unknown) => err instanceof RevisionConflictError && err.recordId === 'doc-2' && err.currentRevision === 1,
  );
  assert.equal((await store.get('ws-1', 'doc-1'))?.revision, 3);
  assert.equal((await store.get('ws-1', 'doc-1'))?.payload, '{"title":"Draft 3"}');

  sqlite.close();
});

test('createR2AttachmentStore enforces authorization, scopes reads to record, and cleans up orphaned R2 objects on D1 failure', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = createSqliteD1(sqlite);
  const bucket = createMemoryR2();

  const roles = new Map<string, 'editor' | 'viewer' | 'none'>([
    ['ada', 'editor'],
    ['lee', 'viewer'],
    ['mallory', 'none'],
  ]);

  const readActions: readonly AttachmentAction[] = ['read', 'list'];
  const attachmentOptions: R2AttachmentStoreOptions = {
    now: () => '2026-12-21T12:05:00.000Z',
    authorize: (ctx: AttachmentAuthContext) => {
      const role = roles.get(ctx.actorId) ?? 'none';
      if (role === 'editor') return true;
      if (role === 'viewer') return readActions.includes(ctx.action);
      return false;
    },
  };
  const attachments = createR2AttachmentStore(bucket, db, attachmentOptions);
  await attachments.ensureSchema();

  // Unauthorized upload is rejected before touching R2 or D1.
  await assert.rejects(
    () =>
      attachments.upload({
        id: 'att-denied',
        actorId: 'lee',
        scope: 'ws-1',
        recordId: 'doc-1',
        filename: 'secret.txt',
        contentType: 'text/plain',
        body: 'nope',
      }),
    (err: unknown) => err instanceof AttachmentForbiddenError && err.action === 'upload',
  );
  assert.deepEqual(bucket.keys(), []);

  // Authorized upload stores object in R2 and metadata in D1.
  const uploadInput: UploadAttachmentInput = {
    id: 'att-1',
    actorId: 'ada',
    scope: 'ws-1',
    recordId: 'doc-1',
    filename: 'budget.csv',
    contentType: 'text/csv',
    body: 'a,b\n1,2\n',
  };
  const uploaded: AttachmentRecord = await attachments.upload(uploadInput);
  assert.equal(uploaded.r2Key, 'attachments/ws-1/doc-1/att-1');
  assert.deepEqual(bucket.keys(), ['attachments/ws-1/doc-1/att-1']);

  // Viewer can list and read for matching record, but NOT cross-record IDOR.
  const listInput: ListAttachmentsInput = { actorId: 'lee', scope: 'ws-1', recordId: 'doc-1' };
  const listed = await attachments.list(listInput);
  assert.equal(listed.length, 1);
  const getInput: GetAttachmentInput = { actorId: 'lee', scope: 'ws-1', recordId: 'doc-1', attachmentId: 'att-1' };
  const fetched = await attachments.get(getInput);
  assert.equal(await fetched?.object.text(), 'a,b\n1,2\n');
  const wrongRecord = await attachments.get({ actorId: 'lee', scope: 'ws-1', recordId: 'doc-other', attachmentId: 'att-1' });
  assert.equal(wrongRecord, null);

  // If the D1 batch fails after R2 put (for example a failing companion statement), the R2 object is cleaned up automatically!
  await assert.rejects(() =>
    attachments.upload({
      id: 'att-orphan',
      actorId: 'ada',
      scope: 'ws-1',
      recordId: 'doc-1',
      filename: 'rollback.bin',
      contentType: 'application/octet-stream',
      body: 'temporary bytes',
      extraStatements: [db.prepare('INSERT INTO non_existent_table VALUES (1)')],
    }),
  );
  // Orphaned R2 key was removed immediately; only att-1 remains.
  assert.deepEqual(bucket.keys(), ['attachments/ws-1/doc-1/att-1']);

  // reconcileOrphans sweeps stale stranded R2 objects while skipping fresh in-flight uploads under minAgeMs.
  const optsNow: import('../packages/cloudflare/src/workerStorage.js').ReconcileOrphansOptions = { scope: 'ws-1', minAgeMs: 0 };
  await bucket.put('attachments/ws-1/doc-1/stranded-99', 'leftover');
  const swept = await attachments.reconcileOrphans(optsNow);
  assert.deepEqual(swept, ['attachments/ws-1/doc-1/stranded-99']);
  assert.deepEqual(bucket.keys(), ['attachments/ws-1/doc-1/att-1']);

  // Authorized delete removes both D1 metadata and R2 object.
  const removeInput: RemoveAttachmentInput = { actorId: 'ada', scope: 'ws-1', recordId: 'doc-1', attachmentId: 'att-1' };
  const removed = await attachments.remove(removeInput);
  assert.equal(removed, true);
  assert.deepEqual(bucket.keys(), []);
  assert.deepEqual(await attachments.list({ actorId: 'ada', scope: 'ws-1', recordId: 'doc-1' }), []);

  sqlite.close();
});

test('createD1RevisionStore rolls back extraStatements and saveBatch siblings atomically on CAS conflict', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE side_effects (id TEXT PRIMARY KEY, note TEXT NOT NULL)');
  const db = createSqliteD1(sqlite);
  const store = createD1RevisionStore(db, { now: () => '2026-12-21T12:00:00.000Z' });
  await store.ensureSchema();

  await store.save({ scope: 's1', recordId: 'r1', expectedRevision: 0, payload: 'v1', updatedBy: 'ada' });
  await store.save({ scope: 's1', recordId: 'r2', expectedRevision: 0, payload: 'v1', updatedBy: 'ada' });

  // Stale expectedRevision (0 instead of 1) must roll back companion extraStatements atomically.
  await assert.rejects(
    () =>
      store.save({ scope: 's1', recordId: 'r1', expectedRevision: 0, payload: 'stale', updatedBy: 'lee' }, [
        db.prepare('INSERT INTO side_effects (id, note) VALUES (?, ?)').bind('se-1', 'must-rollback'),
      ]),
    RevisionConflictError,
  );
  // Stale non-zero expectedRevision (99 instead of 1) must also roll back extraStatements atomically.
  await assert.rejects(
    () =>
      store.save({ scope: 's1', recordId: 'r1', expectedRevision: 99, payload: 'stale', updatedBy: 'lee' }, [
        db.prepare('INSERT INTO side_effects (id, note) VALUES (?, ?)').bind('se-2', 'must-rollback'),
      ]),
    RevisionConflictError,
  );
  const effects = sqlite.prepare('SELECT id FROM side_effects').all();
  assert.deepEqual(effects, []);

  // saveBatch where entry 0 is valid and entry 1 is stale must roll back entry 0 atomically.
  await assert.rejects(
    () =>
      store.saveBatch([
        { scope: 's1', recordId: 'r1', expectedRevision: 1, payload: 'v2-should-rollback', updatedBy: 'ada' },
        { scope: 's1', recordId: 'r2', expectedRevision: 99, payload: 'conflict', updatedBy: 'ada' },
      ]),
    RevisionConflictError,
  );
  assert.equal((await store.get('s1', 'r1'))?.revision, 1);
  assert.equal((await store.get('s1', 'r1'))?.payload, 'v1');
  sqlite.close();
});

test('reconcileOrphans chunks D1 IN queries past 100 keys and honors minAgeMs grace window', async () => {
  const sqlite = new DatabaseSync(':memory:');
  let maxBindParams = 0;
  const baseDb = createSqliteD1(sqlite);
  const db: D1DatabaseLike = {
    prepare(sql: string) {
      const stmt = baseDb.prepare(sql);
      const wrap = (inner: D1PreparedStatementLike): D1PreparedStatementLike => ({
        ...inner,
        bind(...values: unknown[]) {
          if (values.length > maxBindParams) maxBindParams = values.length;
          return wrap(inner.bind(...values));
        },
      });
      return wrap(stmt);
    },
    batch: (stmts) => baseDb.batch(stmts),
  };

  const stored = new Map<string, { body: string; uploaded: Date }>();
  const oldDate = new Date('2026-12-21T11:00:00.000Z');
  const freshDate = new Date('2026-12-21T11:59:50.000Z');
  for (let i = 0; i < 120; i++) {
    stored.set(`attachments/ws-chunk/doc-1/old-${i}`, { body: 'x', uploaded: oldDate });
  }
  stored.set('attachments/ws-chunk/doc-1/inflight-new', { body: 'y', uploaded: freshDate });

  const bucket: R2BucketLike = {
    async put(key, value) {
      stored.set(key, { body: String(value), uploaded: freshDate });
      return { key, size: 1 };
    },
    async get() {
      return null;
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) stored.delete(k);
    },
    async list(opts) {
      const prefix = opts?.prefix ?? '';
      return {
        objects: [...stored.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, v]) => ({ key, size: v.body.length, uploaded: v.uploaded })),
        truncated: false,
      };
    },
  };

  const attachments = createR2AttachmentStore(bucket, db, {
    authorize: () => true,
    now: () => '2026-12-21T12:00:00.000Z',
  });
  await attachments.ensureSchema();

  const swept = await attachments.reconcileOrphans({ scope: 'ws-chunk', minAgeMs: 60_000 });
  assert.equal(swept.length, 120);
  assert.ok(maxBindParams <= 50, `Expected D1 bind params <= 50, got ${maxBindParams}`);
  assert.equal(stored.has('attachments/ws-chunk/doc-1/inflight-new'), true, 'fresh in-flight upload must not be swept');
  sqlite.close();
});
