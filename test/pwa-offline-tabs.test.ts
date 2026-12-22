/**
 * The offline write queue is one queue however many tabs of the App are open: each keeps it in the same storage, comes
 * back online with the others, and may be signed out while it sends (`/{app}/pwa/offline.js`).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { pwaOfflineScript } from '../packages/mistri/src/server/app/appPwa.js';

interface Queue {
  enqueue(input: { url: string; body: unknown }): Promise<{ id: string }>;
  flush(fetcher: (url: string, init: { body: string }) => Promise<{ status: number }>): Promise<{ paused: boolean }>;
  list(): Promise<Array<{ body: string }>>;
  conflicts(): Promise<unknown[]>;
  cancel(id: string): Promise<boolean>;
  purge(): Promise<void>;
  setScope(scope: string): void;
}
type Stored = { pending: unknown[]; conflicts: unknown[] };

/** A browser: what its tabs share, IndexedDB's one-transaction change and the Web Locks. */
function browser() {
  const stored = new Map<string, string>();
  const turn = () => new Promise((done) => setImmediate(done));
  const read = (key: string) => (stored.has(key) ? (JSON.parse(stored.get(key)!) as Stored) : undefined);
  const storage = {
    read: async (key: string) => (await turn(), read(key)),
    write: async (key: string, value: Stored) => (await turn(), void stored.set(key, JSON.stringify(value))),
    remove: async (key: string) => (await turn(), void stored.delete(key)),
    async update(key: string, change: (raw: Stored | undefined) => Stored | null) {
      await turn();
      const next = change(read(key));
      if (next) stored.set(key, JSON.stringify(next));
      else stored.delete(key);
    },
  };
  let held: Promise<unknown> = Promise.resolve();
  const locks = { request: (_name: string, run: () => Promise<unknown>) => (held = held.then(run, run)) };
  const tab = (): Queue => {
    const window = Object.assign(new EventTarget(), {}) as EventTarget & { createOfflineSyncQueue?: (options: object) => Queue };
    vm.runInNewContext(pwaOfflineScript({ id: 'desk', ui: { pwa: { offline: { queue: true } } } }), {
      window,
      CustomEvent,
      navigator: { locks },
    });
    return window.createOfflineSyncQueue!({ scopeKey: 'alice', storage });
  };
  return { tab };
}
const write = (body: string) => ({ url: '/api/insert', body });
/** A server whose answers wait until they are let go. */
function server(status = 200) {
  const got: string[] = [];
  const waiting: Array<() => void> = [];
  let heard!: () => void;
  const first = new Promise<void>((done) => (heard = done));
  const send = (_url: string, init: { body: string }) => {
    got.push(init.body);
    heard();
    return new Promise<{ status: number }>((done) => waiting.push(() => done({ status })));
  };
  const finish = async (until: Promise<unknown>) => {
    let ended = false;
    void until.finally(() => (ended = true)).catch(() => {});
    while (!ended) {
      for (const answer of waiting.splice(0)) answer();
      await new Promise((done) => setImmediate(done));
    }
  };
  return { got, send, first, finish };
}
// Into an array of this realm: an empty queue's is the script's own.
const bodies = async (queue: Queue) => Array.from(await queue.list(), (item) => item.body).sort();

test('writes queued from two tabs at once are all kept', async () => {
  const { tab } = browser();
  const [one, two] = [tab(), tab()];
  await Promise.all(['a', 'b', 'c'].flatMap((name) => [one.enqueue(write(`1${name}`)), two.enqueue(write(`2${name}`))]));
  assert.deepEqual(await bodies(one), ['1a', '1b', '1c', '2a', '2b', '2c']);
});

for (const status of [200, 503, 409])
  test(`a write queued in one tab while another is answered ${status} is kept or sent`, async () => {
    const { tab } = browser();
    const [one, two] = [tab(), tab()];
    await one.enqueue(write('first'));
    const { got, send, first, finish } = server(status);
    const flushing = one.flush(send);
    await first;
    await two.enqueue(write('second'));
    await finish(flushing);
    const kept = [...(await bodies(two)), ...(await two.conflicts()).map((each) => (each as { item: { body: string } }).item.body)];
    assert.ok(kept.includes('second') || (status === 200 && got.includes('second')), JSON.stringify({ kept, got }));
  });

test('two tabs back online together send each write once', async () => {
  const { tab } = browser();
  const [one, two] = [tab(), tab()];
  for (const name of ['a', 'b']) await one.enqueue(write(name));
  const { got, send, finish } = server();
  await finish(Promise.all([one.flush(send), two.flush(send)]));
  assert.deepEqual(got, ['a', 'b']);
  assert.deepEqual(await bodies(one), []);
});

test('a write cancelled in one tab while another sends it is not brought back', async () => {
  const { tab } = browser();
  const [one, two] = [tab(), tab()];
  const { id } = await one.enqueue(write('a'));
  const { send, first, finish } = server(503);
  const flushing = one.flush(send);
  await first;
  assert.equal(await two.cancel(id), true);
  await finish(flushing);
  assert.deepEqual(await bodies(two), []);
});

test('signing out while a write is out clears the queue of the account that asked, whoever is in by then', async () => {
  const { tab } = browser();
  const queue = tab();
  await queue.enqueue(write('hers'));
  const { send, first, finish } = server(503);
  const flushing = queue.flush(send);
  await first;
  const purged = queue.purge();
  queue.setScope('bob');
  const his = queue.enqueue(write('his'));
  await finish(Promise.all([flushing, purged, his]));
  assert.deepEqual(await bodies(queue), ['his']);
  queue.setScope('alice');
  assert.deepEqual(await bodies(queue), []);
});
