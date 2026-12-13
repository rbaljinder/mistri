/** Convergence, access boundaries and persistence for route-backed rich text drafts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { createRichTextSync, type RichTextDraft, type RichTextDraftStore } from '../packages/mistri/src/server/commands.js';

function room() {
  const rows = new Map<string, RichTextDraft>();
  let conflicts = 0;
  const store: RichTextDraftStore = {
    async read(key) {
      return rows.get(key);
    },
    async compareAndSet(key, expected, draft) {
      if ((rows.get(key)?.version ?? null) !== expected) {
        conflicts++;
        return false;
      }
      rows.set(key, draft);
      return true;
    },
  };
  function server() {
    const sync = createRichTextSync(store);
    return (body: object, account = 'a', key: string | null = 'team/1', contentType = 'application/json') => {
      const req = new Request('https://example.test/notes', {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: JSON.stringify(body),
      });
      return sync(
        { req, signal: req.signal, actor: { signedIn: !!account, account, roles: [] } },
        key ? { room: key, name: account.toUpperCase() } : null,
      );
    };
  }
  return { server, rows, conflicts: () => conflicts };
}
function open(state: string) {
  const doc = new Y.Doc();
  doc.getXmlFragment('body');
  Y.applyUpdate(doc, Buffer.from(state, 'base64'));
  return doc;
}
function edit(state: string, text: string) {
  const doc = open(state);
  const vector = Y.encodeStateVector(doc);
  const p = doc.getXmlFragment('body').get(0) as Y.XmlElement;
  const t = new Y.XmlText();
  p.insert(0, [t]);
  t.insert(0, text, { bold: {} });
  return Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString('base64');
}
test('two concurrent rich text edits survive a store conflict, retry and a fresh server', async () => {
  const { server, conflicts } = room();
  const post = server();
  const [one, two] = await Promise.all([post({ client: 1 }), post({ client: 2 }, 'b')]);
  const a = await one.json(),
    b = await two.json();
  assert.equal(a.state, b.state);
  const send = (client: number, scope: string, text: string) => ({ client, scope, version: a.version, delta: edit(a.state, text) });
  const left = send(1, a.scope, 'First'),
    right = send(2, b.scope, 'Second');
  const [p, q] = await Promise.all([post(left), post(right, 'b')]);
  assert.equal(p.status, 200);
  assert.equal(q.status, 200);
  assert.ok(conflicts() > 0);
  const replay = await (await post(left)).json();
  const latest = await (await server()({ client: 3 })).json();
  assert.equal(replay.version, latest.version);
  const value = open(latest.state).getXmlFragment('body').toString();
  assert.equal(value.match(/First/g)?.length, 1);
  assert.equal(value.match(/Second/g)?.length, 1);
  assert.match(value, /bold/);
  assert.deepEqual(latest.peers, []);
  assert.equal((await (await post({ client: 1, version: latest.version })).json()).state, undefined);
});
test('missing grants, identity changes and different rooms cannot read or write through an old session', async () => {
  const { server, rows } = room();
  const post = server();
  assert.equal((await post({ client: 1 }, '')).status, 401);
  assert.equal((await post({ client: 1 }, 'a', null)).status, 403);
  assert.equal(rows.size, 0);
  const { scope, version, state } = await (await post({ client: 1 })).json();
  const write = { scope, version, client: 1, delta: edit(state, 'unsent') };
  assert.equal((await post(write, 'a', null)).status, 403);
  assert.equal((await post(write, 'b')).status, 403);
  assert.equal((await post(write, 'a', 'other/1')).status, 403);
  assert.equal(rows.size, 1);
  assert.equal(rows.get('team/1')?.version, version);
  assert.deepEqual((await (await post({ client: 3 }, 'a', 'other/1')).json()).peers, []);
  rows.delete('team/1');
  assert.equal((await post(write)).status, 409);
});
test('draft requests accept JSON media type variants and reject other types before creating a room', async () => {
  const { server, rows } = room();
  const post = server();
  const send = (type: string) => post({ client: 1 }, 'a', 'team/1', type);
  assert.equal((await send('text/plain; charset=utf-8')).status, 400);
  assert.equal((await send('application/jsonp')).status, 400);
  assert.equal(rows.size, 0);
  assert.equal((await send('Application/JSON  ; charset=UTF-8')).status, 200);
});
test('an active room drops expired peers between global sweeps and releases their client IDs', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const post = room().server();
  await post({ client: 1 });
  now += 11000;
  await post({ client: 2 }, 'b');
  now += 1001;
  const live = await (await post({ client: 3 }, 'c')).json();
  assert.deepEqual(
    live.peers.map((peer: { client: number }) => peer.client),
    [2],
  );
  assert.equal((await post({ client: 1 }, 'd')).status, 200);
});
test('full presence capacity reclaims idle rooms before the next scheduled sweep', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { server, rows } = room();
  const post = server();
  await post({ client: 1 });
  const draft = rows.get('team/1')!;
  for (let i = 1; i < 1024; i++) {
    const key = 'other/' + i;
    rows.set(key, draft);
    assert.equal((await post({ client: 1, version: draft.version }, 'a', key)).status, 200);
  }
  now += 11000;
  assert.equal((await post({ client: 2 })).status, 200);
  assert.equal((await post({ client: 3 }, 'a', 'new')).status, 429);
  now += 1001;
  assert.equal((await post({ client: 3 }, 'a', 'new')).status, 200);
  assert.deepEqual((await (await post({ client: 4 })).json()).peers, [{ client: 2, name: 'A', cursor: null }]);
});
test('presence is attributed by the server and cleared on leave', async () => {
  const post = room().server();
  const { scope } = await (await post({ client: 1, name: 'Someone else' })).json();
  const second = await (await post({ client: 2 }, 'b')).json();
  assert.deepEqual(second.peers, [{ client: 1, name: 'A', cursor: null }]);
  await post({ client: 1, scope, leave: true });
  assert.deepEqual((await (await post({ client: 2 }, 'b')).json()).peers, []);
});
test('malformed changes and foreign content never reach the next reader', async () => {
  const post = room().server();
  const { scope, version, state } = await (await post({ client: 1 })).json();
  const change = (delta: string) => post({ client: 1, scope, version, delta });
  assert.equal((await change('broken')).status, 422);
  assert.equal((await change('A'.repeat(800000))).status, 413);
  const doc = open(state);
  doc.getXmlFragment('body').insert(0, [new Y.XmlElement('image')]);
  assert.equal((await change(Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'))).status, 422);
  const another = open(state);
  another.getText('foreign').insert(0, 'test');
  assert.equal((await change(Buffer.from(Y.encodeStateAsUpdate(another)).toString('base64'))).status, 422);
  assert.equal((await (await post({ client: 2 })).json()).version, version);
});
