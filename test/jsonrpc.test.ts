/**
 * Unit tests for `@mistriwork/engine/server/jsonrpc.js`: NDJSON framing,
 * strict JSON-RPC 2.0 parsing, bidirectional peer requests/callbacks,
 * cancellation/timeouts, and SSE Streamable HTTP parsing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import {
  createJsonRpcPeer,
  formatNdjsonLine,
  JSON_RPC_ERRORS,
  JsonRpcError,
  parseJsonRpcLine,
  parseSseMessages,
} from '@mistriwork/engine/server/jsonrpc.js';

test('formatNdjsonLine and parseJsonRpcLine handle valid frames, line separators, and invalid inputs', () => {
  const line = formatNdjsonLine({ jsonrpc: '2.0', id: 1, method: 'ping', params: { note: 'a\nb\u2028c\u2029d' } });
  assert.equal(line.endsWith('\n'), true);
  assert.equal(line.slice(0, -1).includes('\n'), false);
  assert.equal(line.includes('\u2028'), false);
  assert.equal(line.includes('\u2029'), false);

  const parsed = parseJsonRpcLine(line.trim());
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal('method' in parsed.message && parsed.message.method, 'ping');
  }

  const badJson = parseJsonRpcLine('{not json');
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.code, JSON_RPC_ERRORS.PARSE_ERROR);

  const batch = parseJsonRpcLine('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
  assert.equal(batch.ok, false);
  if (!batch.ok) assert.equal(batch.code, JSON_RPC_ERRORS.INVALID_REQUEST);

  const wrongVersion = parseJsonRpcLine('{"jsonrpc":"1.0","id":1,"method":"ping"}');
  assert.equal(wrongVersion.ok, false);
});

test('createJsonRpcPeer supports concurrent bidirectional requests, notifications, and typed errors', async () => {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  const receivedNotifications: Array<{ method: string; params: Record<string, unknown> }> = [];

  const peerA = createJsonRpcPeer({
    input: bToA,
    output: aToB,
    onRequest: async (method, params) => {
      if (method === 'client/ask') return { approved: true, target: params.target };
      throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Unknown: ${method}`);
    },
    onNotification: (method, params) => {
      receivedNotifications.push({ method, params });
    },
  });

  const peerB = createJsonRpcPeer({
    input: aToB,
    output: bToA,
    onRequest: async (method, params) => {
      if (method === 'agent/run') {
        peerB.notify('session/update', { stage: 'starting', task: params.task });
        const perm = await peerB.request<{ approved: boolean; target: string }>('client/ask', { target: 'edit' });
        peerB.notify('session/update', { stage: 'done' });
        return { ok: perm.approved, target: perm.target };
      }
      if (method === 'agent/fail') {
        throw new JsonRpcError(JSON_RPC_ERRORS.AUTH_REQUIRED, 'Authentication required', { reason: 'expired' });
      }
      throw new JsonRpcError(JSON_RPC_ERRORS.METHOD_NOT_FOUND, 'Not found');
    },
  });

  const result = await peerA.request<{ ok: boolean; target: string }>('agent/run', { task: 'build' });
  assert.deepEqual(result, { ok: true, target: 'edit' });
  assert.deepEqual(receivedNotifications, [
    { method: 'session/update', params: { stage: 'starting', task: 'build' } },
    { method: 'session/update', params: { stage: 'done' } },
  ]);

  await assert.rejects(
    () => peerA.request('agent/fail'),
    (err: unknown) => err instanceof JsonRpcError && err.code === JSON_RPC_ERRORS.AUTH_REQUIRED,
  );

  aToB.end();
  bToA.end();
  await Promise.all([peerA.closed, peerB.closed]);
});

test('createJsonRpcPeer honors AbortSignal cancellation and timeouts', async () => {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  const peer = createJsonRpcPeer({ input: bToA, output: aToB });

  const ac = new AbortController();
  const p = peer.request('slow/op', {}, { signal: ac.signal });
  ac.abort();
  await assert.rejects(
    () => p,
    (err: unknown) => err instanceof JsonRpcError && err.code === JSON_RPC_ERRORS.REQUEST_CANCELLED,
  );

  await assert.rejects(
    () => peer.request('never/answers', {}, { timeoutMs: 25 }),
    (err: unknown) => err instanceof JsonRpcError && /timed out/i.test(err.message),
  );

  peer.close();
  aToB.end();
  bToA.end();
  await peer.closed;
});

test('parseSseMessages decodes multi-line data events, ids, and ignores comments', () => {
  const payload = [
    ': keepalive',
    'event: message',
    'id: 1',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"step":1}}',
    '',
    'id: 2',
    'data: {"jsonrpc":"2.0",',
    'data: "id":7,"result":{"ok":true}}',
    '',
  ].join('\r\n');

  const events = parseSseMessages(payload);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.event, 'message');
  assert.equal(events[0]?.id, '1');
  assert.deepEqual(JSON.parse(events[1]!.data), { jsonrpc: '2.0', id: 7, result: { ok: true } });
});

test('a broken JSON-RPC pipe rejects all calls and isolates peers without exposing adapter output', async () => {
  const input = new PassThrough();
  const output = new Writable({
    write(_chunk, _encoding, done) {
      process.nextTick(() => done(Object.assign(Error('private contents'), { code: 'EPIPE' })));
    },
  });
  const broken = createJsonRpcPeer({ input, output });
  const goodInput = new PassThrough();
  const healthy = createJsonRpcPeer({
    input: goodInput,
    output: {
      write() {
        goodInput.write('{"jsonrpc":"2.0","id":1,"result":"ready"}\n');
      },
    },
  });
  const fails = (error: unknown) => {
    assert.ok(error instanceof JsonRpcError);
    assert.deepEqual(error.data, { reason: 'output_failed' });
    assert.doesNotMatch(error.message, /private contents/);
    return true;
  };
  await Promise.all([
    assert.rejects(broken.request('initialize'), fails),
    assert.rejects(broken.request('session/prompt'), fails),
    broken.closed,
  ]);
  assert.equal(await healthy.request('initialize'), 'ready');
  await assert.rejects(broken.request('again'), fails);
  assert.equal(output.listenerCount('error'), 0);
  healthy.close();
});

test('a thrown write closes the peer including calls already waiting, without leaking the thrown message', async () => {
  let writes = 0;
  const peer = createJsonRpcPeer({
    input: new PassThrough(),
    output: {
      write() {
        if (++writes === 2) throw Error('private contents');
      },
    },
  });
  const request = peer.request('initialize');
  peer.notify('session/update');
  await assert.rejects(request, /^JsonRpcError: JSON-RPC output failed\. Work may have started\.$/);
  await peer.closed;
  await assert.rejects(peer.request('another'), /output failed/);
  assert.equal(writes, 2);
});

test('reader teardown still contains delayed writes and reused streams keep one guard until close', async () => {
  const output = new PassThrough();
  const input = new PassThrough();
  const prior = input.listenerCount('error');
  for (let i = 0; i < 16; i++) {
    const peer = createJsonRpcPeer({ input, output });
    peer.close();
    await peer.closed;
    assert.equal(input.listenerCount('error'), prior);
    assert.equal(output.listenerCount('error'), 1);
  }
  const peer = createJsonRpcPeer({ input, output });
  const pending = peer.request('session/prompt');
  input.end();
  await assert.rejects(pending, /transport closed/);
  await peer.closed;
  const closed = new Promise<void>((resolve) => output.once('close', resolve));
  output.destroy(Object.assign(Error('late error'), { code: 'EPIPE' }));
  await closed;
  assert.equal(output.listenerCount('error'), 0);
});

test('a reader error rejects calls and a late approval response cannot be written', async () => {
  let release!: () => void;
  const input = new PassThrough();
  const writes: string[] = [];
  const peer = createJsonRpcPeer({
    input,
    output: { write: (s) => writes.push(s) },
    onRequest: () =>
      new Promise<void>((r) => {
        release = r;
      }),
  });
  input.write('{"jsonrpc":"2.0","id":2,"method":"session/request_permission"}\n');
  const call = peer.request('session/prompt');
  input.destroy(Error('private details'));
  await assert.rejects(call, /input failed/);
  release();
  await peer.closed;
  assert.equal(writes.length, 1);
});
