import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { createAcpClient, type AcpClientOptions } from '@mistriwork/acp/client';
import { createJsonRpcPeer } from '@mistriwork/engine/server/jsonrpc.js';
import { createPermissionBroker, type PermissionDecisionKind, type PermissionRequest } from '@mistriwork/mistri/agents';

const choice = (kind: string, optionId = kind) => ({ kind, optionId, name: kind });
const cancelled = { outcome: 'cancelled' };
const selected = (optionId: string) => ({ outcome: 'selected', optionId });
const edits = [
  { path: 'a', oldText: 'before', newText: 'after' },
  { path: 'b', oldText: '', newText: 'next' },
];

async function request(options: unknown, outcome?: PermissionDecisionKind, kind = 'edit', strictPermissions = true) {
  const a = new PassThrough(),
    b = new PassThrough();
  let review: PermissionRequest | undefined;
  const permissions: AcpClientOptions['permissions'] =
    outcome &&
    createPermissionBroker({
      onRequest(req) {
        review = req;
        return { outcome };
      },
    });
  const client = createAcpClient({ streams: { input: b, output: a }, permissions, strictPermissions });
  const peer = createJsonRpcPeer({ input: a, output: b });
  try {
    const result = await peer.request<{ outcome: unknown }>('session/request_permission', {
      sessionId: 'review',
      toolCall: { toolCallId: 'change', kind, content: edits.map((edit) => ({ type: 'diff', ...edit })) },
      options,
    });
    return { result: result.outcome, review };
  } finally {
    await client.close();
    peer.close();
    a.end();
    b.end();
  }
}
test('one-time permissions and default decisions never imply persistent choices', async () => {
  for (const strict of [true, false]) {
    const options = [choice('allow_always'), choice('reject_once')];
    assert.deepEqual((await request(options, 'allow_once', 'edit', strict)).result, cancelled);
    assert.deepEqual((await request(options, undefined, 'read', strict)).result, cancelled);
    assert.deepEqual((await request([choice('reject_always')], 'reject_once', 'edit', strict)).result, cancelled);
    assert.deepEqual((await request([choice('reject_always')], undefined, 'delete', strict)).result, cancelled);
  }
  assert.deepEqual((await request([choice('allow_once')], 'allow_always')).result, cancelled);
  assert.deepEqual((await request([choice('allow_once')], 'allow_always', 'edit', false)).result, selected('allow_once'));
});
test('malformed or ambiguous offers are cancelled before a review can be recorded', async () => {
  for (const options of [
    undefined,
    [],
    [null],
    [choice('unknown')],
    [choice('allow_once', ' ')],
    [{ kind: 'allow_once', name: 'OK' }],
    [choice('allow_once'), choice('allow_once', 'another')],
    [choice('allow_once', 'id'), choice('reject_once', 'id')],
  ]) {
    assert.deepEqual(await request(options, 'allow_once'), { result: cancelled, review: undefined });
  }
});
test('review preserves all offered IDs and complete edits, including empty original text', async () => {
  const options = [choice('allow_once', 'unique'), choice('reject_once')];
  const { review, result } = await request(options, 'allow_once');
  assert.deepEqual(result, selected('unique'));
  assert.deepEqual(review?.options, options);
  assert.deepEqual(review?.diffs, edits);
  assert.equal(review?.diff, 'after');
});

test('a selected edit covers only the reviewed contents, once, within its turn', async () => {
  const a = new PassThrough(),
    b = new PassThrough();
  const saved: string[] = [];
  const permissions = createPermissionBroker({
    onRequest(req) {
      return { outcome: req.options ? 'allow_once' : 'reject_once' };
    },
  });
  const client = createAcpClient({
    streams: { input: b, output: a },
    permissions,
    fs: {
      async writeTextFile({ content }) {
        saved.push(content);
      },
    },
  });
  const peer = createJsonRpcPeer({
    input: a,
    output: b,
    onRequest: async (method) => {
      assert.equal(method, 'session/prompt');
      const sessionId = 's';
      const write = (path: string, content: string) => peer.request('fs/write_text_file', { sessionId, path, content });
      const review = async (path: string, kind: string) => {
        const { outcome } = await peer.request<{ outcome: unknown }>('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: path, kind: 'edit', rawInput: { path, content: 'approved' } },
          options: [choice(kind)],
        });
        return outcome;
      };
      assert.deepEqual(await review('a', 'allow_always'), cancelled);
      await assert.rejects(write('a', 'approved'));
      assert.deepEqual(await review('b', 'allow_once'), selected('allow_once'));
      await assert.rejects(write('b', 'changed'));
      assert.deepEqual(await review('c', 'allow_once'), selected('allow_once'));
      await write('c', 'approved');
      await assert.rejects(write('c', 'approved'));
      await assert.rejects(write('other', 'approved'));
      return { stopReason: 'end_turn' };
    },
  });
  try {
    await client.prompt('s', 'fixture', { timeoutMs: 5000 });
    assert.deepEqual(saved, ['approved']);
  } finally {
    await client.close();
    peer.close();
    a.end();
    b.end();
  }
});

test('adapter output failure cancels an outstanding decision and cannot authorize a write', async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  let asked!: (id: string) => void;
  const question = new Promise<string>((r) => {
    asked = r;
  });
  const permissions = createPermissionBroker({
    onRequest(request) {
      asked(request.id);
    },
  });
  const writes: string[] = [];
  const client = createAcpClient({
    streams: { input, output },
    permissions,
    strictPermissions: true,
    fs: {
      async writeTextFile({ content }) {
        writes.push(content);
      },
    },
  });
  try {
    const prompt = client.prompt('s', 'fixture', { timeoutMs: 2000 });
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/request_permission',
        params: {
          sessionId: 's',
          toolCall: { toolCallId: 'change', kind: 'edit', rawInput: { path: 'a', content: 'draft' } },
          options: [choice('allow_once')],
        },
      }) + '\n',
    );
    const id = await question;
    output.destroy(Object.assign(Error('private'), { code: 'EPIPE' }));
    await assert.rejects(prompt, /JSON-RPC output failed/);
    assert.deepEqual(permissions.listPending(), []);
    assert.equal(permissions.resolve(id, { outcome: 'allow_once' }), false);
    assert.deepEqual(writes, []);
  } finally {
    await client.close();
    input.destroy();
  }
});
