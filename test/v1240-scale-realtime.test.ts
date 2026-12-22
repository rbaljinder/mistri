/**
 * v1.24.0 Multi-Replica Scale, Realtime, Enterprise Search v2, Tenant ISR & Policy Custom Routes tests.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as Y from 'yjs';
import { turnstile } from '@mistriwork/challenge-turnstile';
import {
  createD1RichTextDraftStore,
  D1_WORKER_STORAGE_SQL,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1RichTextDraft,
  type D1RichTextDraftStore,
} from '@mistriwork/cloudflare/worker-storage';
import type { CacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import type { RenderedHtmlPage } from '../packages/engine/src/server/clientHttp.js';
import { setFirstPaintBudget } from '../packages/engine/src/server/http/firstPaint.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import {
  createRichTextSync,
  type RichTextDraft,
  type RichTextDraftStore,
  type RichTextSyncHandler,
  type RichTextSyncOptions,
} from '../packages/mistri/src/server/app/richTextSync.js';
import { SearchIndexOutbox } from '../packages/mistri/src/server/app/searchOutbox.js';
import { resolveSavedFormFileCommand } from '../packages/mistri/src/server/commands/stagedFileHttp.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { shape, text } from '../packages/mistri/src/server/commands/commandShapes.js';
import {
  createPostgresRecordCommentsStore,
  createSqliteRecordCommentsStore,
  encodeCommentCursor,
  provisionSqliteRecordComments,
} from '../packages/mistri/src/server/comments/recordComments.js';
import {
  commitDirectUpload,
  completeMultipartDirectUpload,
  DirectUploadTicketStore,
  presignDirectUpload,
  presignDownload,
  presignMultipartUpload,
  sniffUploadedHeader,
} from '../packages/mistri/src/server/files/presignedUpload.js';
import type { Bucket } from '../packages/mistri/src/server/files/bucket.js';
import {
  PublicPageCache,
  resolvePublicCachePlan,
  tenantCacheScopeId,
  type PublicCacheInvalidationEvent,
  type PublicCachePlan,
} from '../packages/mistri/src/server/http/publicPageCache.js';
import {
  createPostgresAdvisoryLeaderElector,
  createPostgresLeaseLeaderElector,
} from '../packages/mistri/src/server/jobs/leaderElection.js';
import { createLivePresenceRegistry } from '../packages/mistri/src/server/live/livePresence.js';
import { loadHttpAppPolicy } from '../packages/mistri/src/server/policy/appPolicyHttp.js';
import { createSharedCache, type SharedCacheHandle } from '../packages/mistri/src/server/cache/sharedCache.js';
import { decodeSearchKey, encodeSearchKey } from '../packages/mistri/src/shared/appSearch.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { SqliteFtsIndex } from '../packages/search-sqlite/src/sqliteFts.js';
import { createApp } from './support/createApp.js';

setFirstPaintBudget(60_000);

function makeSharedCachePair(): { podA: SharedCacheHandle; podB: SharedCacheHandle } {
  const kv = new Map<string, string>();
  const subs = new Map<string, Set<(msg: string) => void>>();
  const store: CacheStore = {
    kind: 'valkey',
    get: async (k) => kv.get(k),
    set: async (k, v) => {
      kv.set(k, v);
    },
    delete: async (k) => {
      kv.delete(k);
    },
    incr: async (k, ttlMs, by = 1) => {
      const next = Number(kv.get(k) ?? 0) + by;
      kv.set(k, String(next));
      return { count: next, ttlMs };
    },
    publish: async (channel, message) => {
      for (const fn of subs.get(channel) ?? []) fn(message);
    },
    subscribe: (channel, handler) => {
      let set = subs.get(channel);
      if (!set) {
        set = new Set();
        subs.set(channel, set);
      }
      set.add(handler);
      return () => {
        set!.delete(handler);
      };
    },
    close: async () => {},
  };
  const secret = '0123456789abcdef0123456789abcdef-shared-cache';
  return {
    podA: createSharedCache({ store, namespace: 'v1240-test', secret }),
    podB: createSharedCache({ store, namespace: 'v1240-test', secret }),
  };
}

function makeFakeD1(): D1DatabaseLike {
  const sqlite = new DatabaseSync(':memory:');
  for (const ddl of D1_WORKER_STORAGE_SQL) sqlite.exec(ddl);
  const wrap = (query: string, params: unknown[] = []): D1PreparedStatementLike => ({
    bind: (...values) => wrap(query, values),
    first: async <T = Record<string, unknown>>(column?: string) => {
      const row = sqlite.prepare(query).get(...(params as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      return (column ? row[column] : row) as T;
    },
    all: async <T = Record<string, unknown>>() => ({
      success: true,
      results: sqlite.prepare(query).all(...(params as never[])) as T[],
    }),
    run: async () => {
      const res = sqlite.prepare(query).run(...(params as never[]));
      return { success: true, meta: { changes: Number(res.changes) } };
    },
  });
  return {
    prepare: (q) => wrap(q),
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out as never;
    },
  };
}

// ---------------------------------------------------------------------------
// Slice 1: Multi-replica direct uploads, magic-byte sniffing, scanner, multipart
// ---------------------------------------------------------------------------
test('v1.24 Slice 1: stateless HMAC direct-upload tickets work across pods and reject replay, active spoofing, and quarantined files', async () => {
  const { podA: cacheA, podB: cacheB } = makeSharedCachePair();
  const secret = '0123456789abcdef0123456789abcdef-multi-pod-secret';
  const podA = new DirectUploadTicketStore({ secret, sharedCache: cacheA });
  const podB = new DirectUploadTicketStore({ secret, sharedCache: cacheB });

  const stored = new Map<string, Buffer>();
  const multipartParts = new Map<string, Map<number, string>>();
  const bucket = {
    get: async (key: string) => {
      const buf = stored.get(key);
      if (!buf) return null;
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(buf));
            controller.close();
          },
        }),
        size: buf.byteLength,
      };
    },
    put: async (key: string, bytes: Uint8Array) => {
      stored.set(key, Buffer.from(bytes));
    },
    delete: async (key: string) => {
      stored.delete(key);
    },
    head: async (key: string) => {
      const buf = stored.get(key);
      return buf ? { size: buf.byteLength } : null;
    },
    list: async () => [...stored.keys()],
    presignPut: (key: string, opts: { contentType: string; contentLength: number }) => ({
      url: `https://bucket.example/${encodeURIComponent(key)}?X-Amz-Signature=put`,
      headers: { 'content-type': opts.contentType, 'content-length': String(opts.contentLength) },
      expiresAt: Date.now() + 60_000,
    }),
    presign: async (key: string) => `https://bucket.example/${encodeURIComponent(key)}?X-Amz-Signature=get`,
    createMultipartUpload: async (key: string) => {
      const uploadId = `up-${key}`;
      multipartParts.set(uploadId, new Map());
      return { uploadId };
    },
    presignPart: (key: string, uploadId: string, partNumber: number) => ({
      url: `https://bucket.example/${encodeURIComponent(key)}?uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`,
      expiresAt: Date.now() + 60_000,
    }),
    completeMultipartUpload: async (key: string, uploadId: string, parts: readonly { partNumber: number; etag: string }[]) => {
      const map = multipartParts.get(uploadId);
      assert.ok(map, 'multipart uploadId exists');
      stored.set(key, Buffer.from(`%PDF-1.7 multipart:${parts.length}`));
    },
    abortMultipartUpload: async (_key: string, uploadId: string) => {
      multipartParts.delete(uploadId);
    },
  } as unknown as Bucket;

  const rule = {
    resource: 'attachment',
    table: 'attachment',
    storage: 'bucket' as const,
    bucket: { name: 'uploads', endpoint: 'https://s3.example.test', region: 'us-east-1', prefix: 'suite/' },
    object: 'object_key',
    name: 'name',
    type: 'content_type',
    size: 'size_bytes',
    content: 'content',
    maxBytes: 100 * 1024 * 1024,
  };
  const scope = { app: 'suite', tenant: 't-1' };

  const grant = await presignDirectUpload(
    rule,
    scope,
    { name: 'invoice.pdf', contentType: 'application/pdf', contentLength: 24, accept: ['application/pdf'] },
    { bucket },
  );
  assert.ok(!('error' in grant));

  // Pod A issues stateless mt1.* ticket; Pod B consumes once and refuses cross-tenant or replay
  const ticket = await podA.issueAsync({ app: 'suite', tenant: 't-1', resource: 'attachment', table: 'attachment', actorId: 'u-1', grant });
  assert.ok(ticket.startsWith('mt1.'));
  const wrongTenant = await podB.consumeAsync(ticket, { app: 'suite', tenant: 't-2', table: 'attachment', actorId: 'u-1' });
  assert.ok('error' in wrongTenant && wrongTenant.status === 403);
  const okConsume = await podB.consumeAsync(ticket, { app: 'suite', tenant: 't-1', table: 'attachment', actorId: 'u-1' });
  assert.ok(!('error' in okConsume));
  const replay = await podB.consumeAsync(ticket, { app: 'suite', tenant: 't-1', table: 'attachment', actorId: 'u-1' });
  assert.ok('error' in replay && replay.status === 404);

  // Magic-byte sniffing catches HTML/SVG active content spoofed as application/pdf
  assert.equal(sniffUploadedHeader(Buffer.from('<!doctype html><script>alert(1)</script>')), 'text/html');
  assert.equal(sniffUploadedHeader(Buffer.from('<svg onload=alert(1)>')), 'image/svg+xml');
  const spoofBytes = Buffer.from('<html><script>x</script>');
  stored.set(grant.objectKey, spoofBytes);
  const spoofRefused = await commitDirectUpload(
    rule,
    scope,
    {
      objectKey: grant.objectKey,
      name: 'invoice.pdf',
      contentType: 'application/pdf',
      expectedBytes: spoofBytes.byteLength,
      accept: ['application/pdf'],
    },
    { bucket },
  );
  assert.ok('error' in spoofRefused, `expected error, got ${JSON.stringify(spoofRefused)}`);
  assert.equal(spoofRefused.code, 'content_type_mismatch');

  // Pluggable FileScanner quarantine refusal vs clean acceptance
  const validPdf = Buffer.from('%PDF-1.7\nhello valid pdf');
  stored.set(grant.objectKey, validPdf);
  const quarantined = await commitDirectUpload(
    rule,
    scope,
    {
      objectKey: grant.objectKey,
      name: 'invoice.pdf',
      contentType: 'application/pdf',
      expectedBytes: validPdf.byteLength,
      accept: ['application/pdf'],
    },
    {
      bucket,
      scanner: async () => ({ status: 'quarantined', reason: 'EICAR test signature' }),
    },
  );
  assert.ok('error' in quarantined && quarantined.code === 'file_quarantined');

  stored.set(grant.objectKey, validPdf);
  const clean = await commitDirectUpload(
    rule,
    scope,
    {
      objectKey: grant.objectKey,
      name: 'invoice.pdf',
      contentType: 'application/pdf',
      expectedBytes: validPdf.byteLength,
      accept: ['application/pdf'],
    },
    {
      bucket,
      scanner: async () => 'clean' as const,
    },
  );
  assert.ok(!('error' in clean));

  // Presigned multipart upload + complete + download URL
  const mp = await presignMultipartUpload(
    rule,
    scope,
    { name: 'archive.pdf', contentType: 'application/pdf', contentLength: 12 * 1024 * 1024, partSize: 6 * 1024 * 1024 },
    { bucket },
  );
  assert.ok(!('error' in mp));
  assert.equal(mp.parts.length, 2);
  stored.set(mp.objectKey, validPdf);
  const mpCompleted = await completeMultipartDirectUpload(
    rule,
    scope,
    {
      objectKey: mp.objectKey,
      uploadId: mp.uploadId,
      parts: [
        { partNumber: 1, etag: '"e1"' },
        { partNumber: 2, etag: '"e2"' },
      ],
      name: 'archive.pdf',
      contentType: 'application/pdf',
      expectedBytes: Buffer.byteLength('%PDF-1.7 multipart:2'),
    },
    { bucket },
  );
  assert.ok(!('error' in mpCompleted), `mpCompleted error: ${JSON.stringify(mpCompleted)}`);

  const dl = await presignDownload(rule, scope, mp.objectKey, {
    bucket,
    disposition: 'attachment; filename="archive.pdf"',
  });
  assert.ok(!('error' in dl) && dl.url.includes('X-Amz-Signature=get'));
});

test('v1.24 Slice 1: lease leader elector supports transaction poolers and advisory elector rejects transaction pooler URLs', async () => {
  assert.throws(
    () =>
      createPostgresAdvisoryLeaderElector({
        url: 'postgresql://user:pass@pgbouncer.internal:6432/app',
        pooler: 'transaction',
        lockKey: 'jobs:test',
      }),
    /transaction/i,
  );

  // In-memory lease table backing mock query
  let nowMs = 10_000;
  let leaseRow: { lease_key: string; holder_id: string; expires_at_ms: number } | undefined;
  const query = async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes('CREATE TABLE')) return { rows: [] };
    if (sql.includes('INSERT INTO')) {
      const [key, holder, expiresAt, curNow] = params as [string, string, number, number];
      if (!leaseRow || leaseRow.holder_id === holder || leaseRow.expires_at_ms <= curNow) {
        leaseRow = { lease_key: key, holder_id: holder, expires_at_ms: expiresAt };
        return { rows: [{ holder_id: holder }] };
      }
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM')) {
      const [key, holder] = params as [string, string];
      if (leaseRow && leaseRow.lease_key === key && leaseRow.holder_id === holder) leaseRow = undefined;
      return { rows: [] };
    }
    return { rows: [] };
  };

  const podA = createPostgresLeaseLeaderElector({
    queryable: { query },
    lockKey: 'jobs:suite',
    holderId: 'pod-a',
    leaseMs: 5_000,
    now: () => nowMs,
  });
  const podB = createPostgresLeaseLeaderElector({
    queryable: { query },
    lockKey: 'jobs:suite',
    holderId: 'pod-b',
    leaseMs: 5_000,
    now: () => nowMs,
  });

  assert.equal(await podA.ensureLeader(), true);
  assert.equal(await podB.ensureLeader(), false, 'pod B blocked while lease is active');
  nowMs += 6_000;
  assert.equal(await podB.ensureLeader(), true, 'pod B takes over after lease expires');
  await podB.close();
  assert.equal(await podA.ensureLeader(), true, 'pod A re-acquires after pod B closes');
  await podA.close();
});

test('v1.24 Slice 1: Turnstile sends idempotency_key, enforces cdata, and blocks SSRF verifyUrl targets', async () => {
  const seenBodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      seenBodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, hostname: 'app.example', cdata: 'expected-ctx' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  try {
    const ok = turnstile({
      siteKey: 'k',
      secret: 's',
      verifyUrl: `http://127.0.0.1:${port}/verify`,
      hostnames: ['app.example'],
      cdata: 'expected-ctx',
    });
    assert.equal(await ok.verify('tok-1', { ip: '203.0.113.1' }), true);
    assert.equal(typeof seenBodies[0]?.idempotency_key, 'string');
    assert.ok(String(seenBodies[0]?.idempotency_key ?? '').length >= 16);

    const wrongCdata = turnstile({
      siteKey: 'k',
      secret: 's',
      verifyUrl: `http://127.0.0.1:${port}/verify`,
      hostnames: ['app.example'],
      cdata: 'other-ctx',
    });
    assert.equal(await wrongCdata.verify('tok-2', { ip: '203.0.113.1' }), false);

    // SSRF targets (link-local metadata & non-loopback HTTP) are refused cleanly without throwing
    const ssrfMeta = turnstile({ siteKey: 'k', secret: 's', verifyUrl: 'http://169.254.169.254/latest/meta-data' });
    assert.equal(await ssrfMeta.verify('tok-3', { ip: '203.0.113.1' }), false);
    const ssrfHttp = turnstile({ siteKey: 'k', secret: 's', verifyUrl: 'http://challenges.cloudflare.com/turnstile/v0/siteverify' });
    assert.equal(await ssrfHttp.verify('tok-4', { ip: '203.0.113.1' }), false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---------------------------------------------------------------------------
// Slice 2: Live presence indexing/cap/pubsub, PG comments, Yjs diffUpdate, D1 drafts
// ---------------------------------------------------------------------------
test('v1.24 Slice 2: live presence indexes listeners, caps buckets per session, and syncs across pods', async () => {
  const { podA: cacheA, podB: cacheB } = makeSharedCachePair();
  const podA = createLivePresenceRegistry({ sharedCache: cacheA, maxBucketsPerSession: 2 });
  const podB = createLivePresenceRegistry({ sharedCache: cacheB, maxBucketsPerSession: 2 });
  try {
    const seenRec1: string[] = [];
    const seenRec2: string[] = [];
    podB.subscribe((e) => seenRec1.push(`${e.table}:${e.recordKey}:${e.viewers.length}`), {
      appId: 'desk',
      scopeKey: 't1',
      table: 'ticket',
      recordKey: '1',
    });
    podB.subscribe((e) => seenRec2.push(`${e.table}:${e.recordKey}:${e.viewers.length}`), {
      appId: 'desk',
      scopeKey: 't1',
      table: 'ticket',
      recordKey: '2',
    });

    podA.heartbeat({
      appId: 'desk',
      scopeKey: 't1',
      table: 'ticket',
      recordKey: '1',
      accountId: 'u1',
      tabId: 'tab1',
      displayName: 'Ada',
      mode: 'editing',
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(seenRec1, ['ticket:1:1']);
    assert.deepEqual(seenRec2, []);

    // Per-session cap of 2 evicts oldest bucket ('1') when tab1 joins '2' then '3'
    podA.heartbeat({
      appId: 'desk',
      scopeKey: 't1',
      table: 'ticket',
      recordKey: '2',
      accountId: 'u1',
      tabId: 'tab1',
      displayName: 'Ada',
      mode: 'viewing',
    });
    podA.heartbeat({
      appId: 'desk',
      scopeKey: 't1',
      table: 'ticket',
      recordKey: '3',
      accountId: 'u1',
      tabId: 'tab1',
      displayName: 'Ada',
      mode: 'viewing',
    });
    assert.equal(
      podA.viewersFor({ appId: 'desk', scopeKey: 't1', table: 'ticket', recordKey: '1' }).length,
      0,
      'oldest bucket evicted by maxBucketsPerSession',
    );
    assert.equal(podA.viewersFor({ appId: 'desk', scopeKey: 't1', table: 'ticket', recordKey: '3' }).length, 1);
  } finally {
    podA.close();
    podB.close();
  }
});

test('v1.24 Slice 2: record comments support cursor pagination, edit-only new mentions, hard erase, and PostgreSQL store', async () => {
  const db = new DatabaseSync(':memory:');
  const mentions: Array<{ to: string; body: string }> = [];
  let tick = Date.parse('2026-01-01T00:00:00.000Z');
  const store = createSqliteRecordCommentsStore(db, {
    now: () => new Date((tick += 1000)).toISOString(),
    onMention: (m) => {
      mentions.push({ to: m.mention, body: m.comment.body });
    },
  });

  const author = { id: 'u1', name: 'Ada' };
  const c1 = await store.create({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10', author, body: 'Hello @bob' });
  await store.create({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10', author, body: 'Second note' });
  const c3 = await store.create({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10', author, body: 'Third note' });

  // Edit fires onMention only for newly added @carol, not existing @bob
  assert.equal(mentions.length, 1);
  await store.update({ appId: 'desk', tenantId: 's1', id: c1.id, actor: author, body: 'Hello @bob and @carol' });
  assert.deepEqual(
    mentions.map((m) => m.to),
    ['bob', 'carol'],
  );

  // Cursor pagination walks deterministically
  const page1 = await store.list({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10', limit: 2 });
  assert.equal(page1.length, 2);
  const nextCursor = encodeCommentCursor(page1[1]!.createdAt, page1[1]!.id);
  const page2 = await store.list({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10', limit: 2, cursor: nextCursor });
  assert.equal(page2.length, 1);
  assert.equal(page2[0]!.id, c3.id);

  // Hard erasure removes all comments for the record
  const erased = await store.erase!({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10' });
  assert.equal(erased, 3);
  const afterErase = await store.list({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10' });
  assert.equal(afterErase.length, 0);

  // PostgreSQL store exercises parameterized SQL queries cleanly
  const executedSql: string[] = [];
  const pgStore = createPostgresRecordCommentsStore({
    query: (async (sql: string | { text: string }) => {
      executedSql.push(typeof sql === 'string' ? sql : sql.text);
      return { rows: [], rowCount: 0, fields: [] };
    }) as never,
  });
  await pgStore.list({ appId: 'desk', tenantId: 's1', resource: 'ticket', recordKey: '10' });
  assert.ok(executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS')));
  assert.ok(executedSql.some((s) => s.includes('SELECT * FROM')));
  db.close();
});

test('v1.24 Slice 2: Yjs richTextSync returns incremental diffUpdate for state vectors and D1 draft store detects conflicts', async () => {
  const rows = new Map<string, RichTextDraft>();
  const drafts: RichTextDraftStore = {
    read: async (k) => rows.get(k),
    compareAndSet: async (k, expected, draft) => {
      if ((rows.get(k)?.version ?? null) !== expected) return false;
      rows.set(k, draft);
      return true;
    },
  };
  const syncOpts: RichTextSyncOptions = { sharedCache: null };
  const sync: RichTextSyncHandler = createRichTextSync(drafts, syncOpts);
  const exchange = async (body: object, account = 'u1') => {
    const req = new Request('https://example.test/rt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const res = await sync({ req, signal: req.signal, actor: { signedIn: true, account, roles: [] } }, { room: 'doc:1', name: account });
    assert.equal(res.status, 200);
    return (await res.json()) as { scope?: string; version?: string; state?: string; diff?: string };
  };
  const woken: string[] = [];
  const unsub = sync.subscribeRoom('doc:1', (ev) => woken.push(ev.version));
  try {
    // Open initial room
    const opened = await exchange({ client: 1 }, 'u1');
    assert.ok(opened.version && opened.scope && opened.state);

    // Peer 1 writes a large initial paragraph
    const docA = new Y.Doc();
    docA.getXmlFragment('body');
    Y.applyUpdate(docA, Buffer.from(opened.state, 'base64'));
    const sv0 = Y.encodeStateVector(docA);
    const p0 = docA.getXmlFragment('body').get(0) as Y.XmlElement;
    const t0 = new Y.XmlText();
    p0.insert(0, [t0]);
    t0.insert(0, 'Hello world '.repeat(200));
    const u1 = Buffer.from(Y.encodeStateAsUpdate(docA, sv0)).toString('base64');
    const r1 = await exchange({ client: 1, scope: opened.scope, version: opened.version, delta: u1 }, 'u1');
    assert.ok(r1.version);
    assert.ok(woken.length >= 1);

    // Client 2 already has docA's state vector -> empty diff is omitted
    const svA = Buffer.from(Y.encodeStateVector(docA)).toString('base64');
    const caughtUp = await exchange({ client: 2, version: r1.version, sv: svA }, 'u2');
    assert.equal(caughtUp.diff, undefined);
    assert.equal(caughtUp.state, undefined);

    // Peer 1 appends small edit -> Peer 2 sending svA gets a tiny incremental diff instead of full state
    const docB = new Y.Doc();
    docB.getXmlFragment('body');
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    const svBeforeDelta = Y.encodeStateVector(docB);
    const pB = docB.getXmlFragment('body').get(0) as Y.XmlElement;
    const tDelta = new Y.XmlText();
    pB.insert(pB.length, [tDelta]);
    tDelta.insert(0, 'delta!');
    const deltaUpdate = Buffer.from(Y.encodeStateAsUpdate(docB, svBeforeDelta)).toString('base64');
    await exchange({ client: 1, scope: opened.scope, version: r1.version, delta: deltaUpdate }, 'u1');

    const inc = await exchange({ client: 2, version: r1.version, sv: svA }, 'u2');
    assert.ok(inc.diff, 'incremental diff returned');
    assert.equal(inc.state, undefined, 'full state omitted when diff suffices');
    assert.ok(Buffer.from(inc.diff, 'base64').byteLength < Buffer.from(u1, 'base64').byteLength);
    Y.applyUpdate(docA, Buffer.from(inc.diff, 'base64'));
    assert.ok(docA.getXmlFragment('body').toString().includes('delta!'));
  } finally {
    unsub();
    sync.close();
  }

  // Cloudflare D1 rich-text draft store compare-and-swap
  const d1Drafts: D1RichTextDraftStore = createD1RichTextDraftStore(makeFakeD1());
  assert.equal(await d1Drafts.read('doc:d1'), undefined);
  assert.equal(await d1Drafts.compareAndSet('doc:d1', null, { version: 'v1', state: new Uint8Array([1, 2, 3]) }), true);
  assert.equal(await d1Drafts.compareAndSet('doc:d1', null, { version: 'v2', state: new Uint8Array([4]) }), false, 'conflict on existing');
  const read1: D1RichTextDraft | undefined = await d1Drafts.read('doc:d1');
  assert.equal(read1?.version, 'v1');
  assert.deepEqual([...(read1?.state ?? [])], [1, 2, 3]);
  assert.equal(await d1Drafts.compareAndSet('doc:d1', 'v1', { version: 'v2', state: new Uint8Array([9, 8]) }), true);
  assert.equal((await d1Drafts.read('doc:d1'))?.version, 'v2');
});

// ---------------------------------------------------------------------------
// Slice 3: Search outbox durability, composite keys, prefix & streaming vectors
// ---------------------------------------------------------------------------
test('v1.24 Slice 3: SearchIndexOutbox survives reopen with backoff/dead-letter, composite keys round-trip, and SQLite FTS supports prefix/offset/streaming vectors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-v124-search-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let nowMs = 1_000;
  const outboxPath = join(dir, 'search-outbox.db');
  const ob1 = new SearchIndexOutbox({ path: outboxPath, maxAttempts: 2, now: () => nowMs });
  ob1.enqueue({ dedupKey: 'k1', appId: 'shop', connection: 'main', resource: 'item', physical: 'item', key: { id: 1 } });
  ob1.enqueue({ dedupKey: 'k1', appId: 'shop', connection: 'main', resource: 'item', physical: 'item', key: { id: 1 }, dependents: true });
  assert.equal(ob1.pendingCount(), 1, 'coalesced on dedupKey');
  ob1.close();

  // Reopen after crash: entry is still durably queued
  const ob2 = new SearchIndexOutbox({ path: outboxPath, maxAttempts: 2, now: () => nowMs });
  const due1 = ob2.claimDue(10);
  assert.equal(due1.length, 1);
  assert.equal(due1[0]!.dependents, true);
  ob2.fail('k1', 'transient network timeout');
  assert.equal(ob2.claimDue(10).length, 0, 'backed off before nextAttemptAt');
  nowMs += 2_000;
  assert.equal(ob2.claimDue(10).length, 1, 'due after backoff');
  ob2.fail('k1', 'permanent failure');
  assert.equal(ob2.pendingCount(), 0);
  assert.equal(ob2.deadLetterCount(), 1);
  ob2.close();

  // Composite PK encoding round-trip
  const enc = encodeSearchKey(['org_id', 'code'], { org_id: 7, code: 'A/B' });
  assert.ok(enc);
  assert.deepEqual(decodeSearchKey(['org_id', 'code'], enc), { org_id: '7', code: 'A/B' });

  // SQLite FTS prefix, offset, and streaming vector search
  const ftsDb = new DatabaseSync(join(dir, 'fts.db'));
  try {
    const fts = new SqliteFtsIndex(ftsDb, 'test');
    await fts.ensureCollection('items', ['title']);
    await fts.upsertBatch('items', [
      { id: '1', title: 'Espresso Machine' },
      { id: '2', title: 'Essential Grinder' },
      { id: '3', title: 'Essence Kettle' },
    ]);
    const prefixed = await fts.search('items', 'ess', ['title'], 10, undefined, { prefix: true });
    assert.ok(prefixed.includes('2') && prefixed.includes('3'), `prefixed: ${JSON.stringify(prefixed)}`);
    const paged = await fts.search('items', 'ess', ['title'], 1, undefined, { prefix: true, offset: 1 });
    assert.equal(paged.length, 1);

    await fts.upsertEmbedding('items', '1', [1, 0, 0]);
    await fts.upsertEmbedding('items', '2', [0.8, 0.2, 0]);
    await fts.upsertEmbedding('items', '3', [0, 1, 0]);
    const vecPage = await fts.searchHybrid('items', '', ['title'], 2, undefined, {
      mode: 'vector',
      queryVector: [1, 0, 0],
    });
    assert.deepEqual(
      vecPage.hits.map((h) => h.id),
      ['1', '2'],
    );
  } finally {
    ftsDb.close();
  }
});

// ---------------------------------------------------------------------------
// Slice 4: Generic L2 & Tenant ISR, Row-Policy custom routes/webhooks/middleware, Saved-Form file resolver
// ---------------------------------------------------------------------------
test('v1.24 Slice 4: PublicPageCache supports non-Valkey L2 stores and strict tenant-scoped ISR isolation', async () => {
  const backing = new Map<string, string>();
  const customL2: CacheStore = {
    kind: 'primary',
    get: async (k) => backing.get(k),
    set: async (k, v) => {
      backing.set(k, v);
    },
    delete: async (k) => {
      backing.delete(k);
    },
    incr: async (k, ttlMs, by = 1) => {
      const next = Number(backing.get(k) ?? 0) + by;
      backing.set(k, String(next));
      return { count: next, ttlMs };
    },
    close: async () => {},
  };
  const purges: PublicCacheInvalidationEvent[] = [];
  const cacheA = new PublicPageCache({
    l2: customL2,
    onInvalidate: (ev) => {
      purges.push(ev);
    },
  });
  const cacheB = new PublicPageCache({ l2: customL2 });
  try {
    const tenantApp = parseAppConfig(
      {
        id: 'store',
        name: 'Store',
        sources: { main: { connection: 'db', default: true } },
        resources: {
          partner: { owner: 'platform' },
          product: { owner: 'tenant' },
        },
        views: { catalog: { kind: 'list', from: 'product', label: 'Catalog', show: ['name'] } },
        nav: [{ id: 'storefront', label: 'Store', realm: 'tenant', children: ['catalog'] }],
        home: 'catalog',
        auth: {
          rows: 'tenant',
          tenancy: { label: 'Partner', profile: 'partner', platform: { label: 'Platform' } },
          roles: {
            ops: { realm: 'platform', read: ['partner'] },
            member: { realm: 'tenant', read: ['product'] },
          },
          public: { read: ['product'], cache: '2 minutes' },
        },
      },
      'store.ts',
    );
    const fakeReq = { method: 'GET', headers: {} } as never;
    assert.equal(
      resolvePublicCachePlan({
        req: fakeReq,
        served: tenantApp,
        identityId: undefined,
        privateBranding: false,
        placedFormPage: false,
        framed: false,
        consenting: false,
        multiLocale: false,
      }),
      undefined,
      'tenant App without verified tenantId is never cached',
    );
    const planT1 = resolvePublicCachePlan({
      req: fakeReq,
      served: tenantApp,
      identityId: undefined,
      privateBranding: false,
      placedFormPage: false,
      framed: false,
      consenting: false,
      multiLocale: false,
      tenantId: 't1',
    });
    assert.ok(planT1 && planT1.tags.includes('mistri:store:t:t1:product'));

    const page = (body: string): RenderedHtmlPage => ({
      html: `<html><body>${body}</body></html>`,
      policy: "default-src 'self'",
      permissions: {},
      supportsCompression: true,
      complete: true,
    });
    const scopeT1 = tenantCacheScopeId('store', 't1');
    const scopeT2 = tenantCacheScopeId('store', 't2');
    const planT2: PublicCachePlan = { ...planT1!, tags: ['mistri:store', 'mistri:store:t:t2', 'mistri:store:t:t2:product'] };

    await cacheA.getOrRender({ key: 't1|/catalog', appId: scopeT1, plan: planT1!, render: async () => page('T1-v1') });
    await cacheA.getOrRender({ key: 't2|/catalog', appId: scopeT2, plan: planT2, render: async () => page('T2-v1') });

    // Pod B gets L2 HIT via generic non-Valkey CacheStore
    const podBHit = await cacheB.getOrRender({
      key: 't1|/catalog',
      appId: scopeT1,
      plan: planT1!,
      render: async () => page('SHOULD-NOT-RENDER'),
    });
    assert.equal(podBHit?.status, 'HIT');
    assert.ok(podBHit?.page.html.includes('T1-v1'));

    // Invalidating tenant t1 table leaves tenant t2 HIT
    cacheA.invalidateTenantTables('store', 't1', ['product']);
    assert.equal(cacheA.peekL1('t1|/catalog', scopeT1), undefined);
    assert.equal(cacheA.peekL1('t2|/catalog', scopeT2)?.status, 'HIT');
    assert.equal(purges[0]?.tenantId, 't1');

    // Invalidating base App invalidates remaining tenant t2 in O(1)
    cacheA.invalidateApp('store');
    assert.equal(cacheA.peekL1('t2|/catalog', scopeT2), undefined);
  } finally {
    cacheA.close();
    cacheB.close();
  }
});

test('v1.24 Slice 4: Row-Policy Apps execute middleware.ts, defineRoute (row-fenced reads), and signed defineWebhook (service role)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mistri-v124-rp-routes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'rp.db');
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec(`
    CREATE TABLE note (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id TEXT NOT NULL,
      title TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO note (owner_id, title, is_public) VALUES
      ('u-alice', 'Alice Private', 0),
      ('u-alice', 'Alice Public', 1),
      ('u-bob', 'Bob Private', 0);
  `);
  sqlite.close();
  migrateSqliteCommandJournal(dbPath);
  provisionSqliteRecordComments(dbPath);

  const owner = 'v124rproutes';
  clearJournal(owner);
  const registry = new Registry();
  registry.add({ id: owner, name: 'RP', url: dbPath, source: 'config', writable: true });

  await mkdir(join(dir, 'node_modules', '@mistriwork'), { recursive: true });
  await symlink(resolve('packages/mistri'), join(dir, 'node_modules', '@mistriwork', 'mistri'), 'dir');
  await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
  await mkdir(join(dir, 'routes', 'webhooks'), { recursive: true });

  await writeFile(
    join(dir, 'app.ts'),
    `export default {
  id: 'notes',
  name: 'Notes',
  comments: true,
  sources: { main: { connection: '${owner}', default: true } },
  resources: { note: { access: 'write' } },
  views: { notes: { kind: 'list', from: 'note', label: 'Notes', show: ['title'] } },
  nav: ['notes'],
  auth: {
    rows: 'policy',
    roles: {
      member: { read: ['note'], commands: ['createNote'] },
      hook: { service: true, read: ['note'], commands: ['createNote'] },
    },
    public: { read: ['note'] },
  },
};`,
  );

  await writeFile(
    join(dir, 'commands.ts'),
    `import { defineCommand, defineCommands, field, shape, text } from '@mistriwork/mistri/commands';
export default defineCommands({
  createNote: defineCommand({
    targets: 'none',
    source: 'main',
    target: 'note',
    read: ['note'],
    write: ['note'],
    input: { owner_id: field.text(), title: field.text() },
    output: shape({ title: text() }),
    async handle(ctx, input) {
      await ctx.db.note.insert({ owner_id: input.owner_id, title: input.title, is_public: 1 });
      return { title: input.title };
    },
  }),
});`,
  );

  await writeFile(
    join(dir, 'policy.ts'),
    `export default {
  appId: 'notes',
  services: ['hook'],
  async resolvePublicRows() {
    return { note: { groups: [[{ column: 'is_public', op: '=', value: 1 }]] } };
  },
  async resolveRows(principal) {
    if (principal.kind === 'service') return { note: true };
    return { note: { groups: [[{ column: 'owner_id', op: '=', value: principal.id }]] } };
  },
  resultReferences: { createNote: () => [] },
};`,
  );

  await writeFile(
    join(dir, 'middleware.ts'),
    `import { defineMiddleware } from '@mistriwork/mistri/commands';
export default defineMiddleware({
  handle(ctx) {
    ctx.header('x-rp-mw', 'active');
  },
});`,
  );

  await writeFile(
    join(dir, 'routes', 'feed.route.ts'),
    `import { defineRoute } from '@mistriwork/mistri/commands';
export default defineRoute({
  methods: ['GET'],
  auth: 'public',
  reads: ['note'],
  async handle(ctx) {
    const rows = await ctx.db.note.where({}).limit(50);
    return { titles: rows.map((r) => r.title) };
  },
});`,
  );

  await writeFile(
    join(dir, 'routes', 'mine.route.ts'),
    `import { defineRoute } from '@mistriwork/mistri/commands';
export default defineRoute({
  methods: ['GET'],
  auth: 'signedIn',
  reads: ['note'],
  async handle(ctx) {
    const rows = await ctx.db.note.where({}).limit(50);
    return { account: ctx.actor.account, titles: rows.map((r) => r.title) };
  },
});`,
  );

  process.env.V124_RP_HOOK_SECRET = 'rp-secret-key';
  t.after(() => {
    delete process.env.V124_RP_HOOK_SECRET;
  });
  await writeFile(
    join(dir, 'routes', 'webhooks', 'ingest.route.ts'),
    `import { defineWebhook } from '@mistriwork/mistri/commands';
export default defineWebhook({
  role: 'hook',
  commands: ['createNote'],
  verify: { hmac: 'sha256', header: 'x-sig', secret: 'V124_RP_HOOK_SECRET' },
  async handle(ctx) {
    const body = ctx.bodyJson<{ owner_id: string; title: string }>();
    const res = await ctx.run('createNote', body);
    return { created: res };
  },
});`,
  );

  const loaded = await loadApp(dir, { lock: 'report' });
  const verifySession = async (req: { headers: Record<string, string | string[] | undefined> }) => {
    const who = req.headers['x-test-user'];
    if (typeof who !== 'string') return null;
    return { id: who, who, role: 'member' };
  };
  const policy = await loadHttpAppPolicy({
    app: loaded.app,
    registry,
    file: join(dir, 'policy.ts'),
    verifySession,
    commands: loaded.commands?.registry,
    triggerLock: false,
  });
  t.after(() => policy.retire());

  const host: AppHost = {
    app: loaded,
    pages: loaded.pages,
    auth: {
      appId: loaded.app.id,
      spec: loaded.app.auth!,
      session: verifySession,
      handler: async () => false,
      close: () => {},
    } as never,
  };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({
    registry,
    apps: [host],
    policy,
    bound,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  bound.port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${bound.port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await registry.closeAll();
  });

  // 1. Public route sees ONLY public rows + middleware header
  const patterns = loaded.routes?.map((r) => `${r.pattern}:${r.route.kind}`) ?? [];
  assert.equal(loaded.routes?.length, 3, `expected 3 loaded routes, got ${JSON.stringify(patterns)}`);
  const pubRes = await fetch(`${base}/feed`, { redirect: 'manual' });
  const pubText = await pubRes.text();
  assert.equal(
    pubRes.status,
    200,
    `pubRes status=${pubRes.status} loc=${pubRes.headers.get('location')} patterns=${JSON.stringify(patterns)} body=${pubText.slice(0, 200)}`,
  );
  assert.equal(pubRes.headers.get('x-rp-mw'), 'active');
  assert.match(
    pubRes.headers.get('content-type') ?? '',
    /application\/json/,
    `patterns=${JSON.stringify(patterns)} pubRes body: ${pubText.slice(0, 200)}`,
  );
  assert.deepEqual(JSON.parse(pubText), { titles: ['Alice Public'] });

  // 2. Signed-in route sees ONLY caller's own rows (Bob never sees Alice's rows)
  const anonMine = await fetch(`${base}/mine`);
  assert.equal(anonMine.status, 401);
  const bobMine = await fetch(`${base}/mine`, { headers: { 'x-test-user': 'u-bob' } });
  assert.equal(bobMine.status, 200, `bobMine body: ${await bobMine.clone().text()}`);
  assert.deepEqual(await bobMine.json(), { account: 'u-bob', titles: ['Bob Private'] });

  // 3. Signed webhook rejects bad sig (401) and runs service command on valid sig (200)
  const payload = JSON.stringify({ owner_id: 'u-hook', title: 'Webhook Public Note' });
  const badSig = await fetch(`${base}/webhooks/ingest`, { method: 'POST', headers: { 'x-sig': 'bad' }, body: payload });
  assert.equal(badSig.status, 401);

  const goodSig = createHmac('sha256', 'rp-secret-key').update(payload).digest('hex');
  const okHook = await fetch(`${base}/webhooks/ingest`, { method: 'POST', headers: { 'x-sig': goodSig }, body: payload });
  assert.equal(okHook.status, 200, `okHook body: ${await okHook.clone().text()}`);
  assert.deepEqual(await okHook.json(), { created: { title: 'Webhook Public Note' } });

  // Verify the row created by the webhook now appears in the public feed
  const pubAfter = await fetch(`${base}/feed`);
  const afterData = (await pubAfter.json()) as { titles: string[] };
  assert.ok(afterData.titles.includes('Webhook Public Note'));

  // 4. Mounted /api/record-comments enforces Row-Policy access: Bob can comment on his own note (id=3)
  //    but is refused on Alice's private note (id=1).
  const bobComment = await fetch(`${base}/api/record-comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': 'u-bob', origin: base },
    body: JSON.stringify({ app: 'notes', resource: 'note', recordKey: { id: 3 }, body: 'Bob reviewing own note' }),
  });
  assert.equal(bobComment.status, 201, `bobComment body: ${await bobComment.clone().text()}`);
  const bobForbidden = await fetch(`${base}/api/record-comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': 'u-bob', origin: base },
    body: JSON.stringify({ app: 'notes', resource: 'note', recordKey: { id: 1 }, body: 'Trying Alice private note' }),
  });
  assert.ok(bobForbidden.status === 403 || bobForbidden.status === 404, `expected 403/404, got ${bobForbidden.status}`);
});

test('v1.24 Slice 4: resolveSavedFormFileCommand resolves step/field commands strictly within formCommands(form)', () => {
  const cmds = defineCommands({
    stepOne: defineCommand({
      targets: 'none',
      source: 'main',
      target: 'app',
      read: ['app'],
      write: ['app', 'doc'],
      public: true,
      input: { id_doc: { label: 'ID', type: 'files', from: 'doc' } },
      output: shape({ ok: text() }),
      handle: async () => ({ ok: 'yes' }),
    }),
    submitApp: defineCommand({
      targets: 'none',
      source: 'main',
      target: 'app',
      read: ['app'],
      write: ['app', 'doc'],
      public: true,
      input: { sig: { label: 'Signature', type: 'signature', from: 'doc' } },
      output: shape({ ok: text() }),
      handle: async () => ({ ok: 'yes' }),
    }),
  });

  const savedForm = {
    command: { id: 'submitApp', version: 1, input: {} },
    steps: [{ id: 'identity', label: 'Identity', command: { id: 'stepOne', version: 1, input: {} } }],
    save: { token: 't', expires: 'e', progress: 'p', after: '7 days' },
  } as never;

  assert.equal(resolveSavedFormFileCommand(savedForm, { step: 'identity', field: 'id_doc' }, cmds), 'stepOne');
  assert.equal(resolveSavedFormFileCommand(savedForm, { field: 'id_doc' }, cmds), 'stepOne');
  assert.equal(resolveSavedFormFileCommand(savedForm, { field: 'sig' }, cmds), 'submitApp');
  // Arbitrary command outside formCommands(form) is ignored and falls back safely
  assert.equal(resolveSavedFormFileCommand(savedForm, { command: 'deleteEverything', field: 'unknown' }, cmds), 'submitApp');
});
