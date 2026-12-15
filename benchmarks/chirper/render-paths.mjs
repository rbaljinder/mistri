// Run after npm run build with node --conditions=mistri-built benchmarks/chirper/render-paths.mjs.
// Use this same file on both revisions. These timings isolate CPU work and exclude HTTP, SQL and React.
import assert from 'node:assert/strict';
import * as labels from '../../packages/engine/dist/shared/viewLabels.js';
import { firstPaint } from '../../packages/engine/dist/server/http/firstPaint.js';
import { appAddressBook, resolveAppHref } from '../../packages/mistri/dist/shared/appAddress.js';
import { canonicalCacheSearch } from '../../packages/mistri/dist/server/http/handlerLoopback.js';

const fields = ['id', 'text', 'author_id', 'created_at'];
const table = {
  id: 'chirps',
  name: 'chirps',
  schema: 'public',
  isView: false,
  columns: fields.map((name) => ({
    name,
    primaryKey: name === 'id',
    type: name === 'text' ? 'text' : name === 'created_at' ? 'timestamp' : 'integer',
    nullable: false,
  })),
};
const schema = { label: 'Chirper', dialect: 'postgres', readAt: '', tables: [table], foreignKeys: [] };
const view = {
  id: 'feed',
  name: 'feed',
  base: table.id,
  columns: fields.map((path) => ({ path })),
  filter: { groups: [[{ path: 'id', op: '<', value: 100 }]] },
  orderBy: [{ path: 'id', direction: 'desc' }],
};
// Older readView prepared the two sets of fields separately and kept the original plain view.
const prepare =
  labels.withViewCatalog ??
  ((db, input) => {
    const pinned = labels.withViewComputed(db, input);
    const templates = labels.withViewLabels(db, input).labels;
    if (templates || pinned.computed || pinned.expressions || pinned.tagged || pinned.covered) throw new Error('Expected plain columns');
    return input;
  });
assert.deepEqual(prepare(schema, view), view);

const app = { views: { chirp: { sections: [], page: { params: ['id'], recordQuery: { from: table.id, param: 'id' } } } } };
const book = appAddressBook({ ...app, order: ['chirp'], pages: [], resources: {}, tables: [table] });
const targets = Array.from({ length: 50 }, (_, i) => ({ kind: 'page', path: 'chirp', params: { id: String(i + 1) } }));
const searches = targets.map(({ params }) => new URLSearchParams(params));
const links = () => {
  let bytes = 0;
  for (const target of targets) bytes += resolveAppHref(book, 'chirper', target).length;
  return bytes;
};
for (const [i, target] of targets.entries()) {
  assert.equal(resolveAppHref(book, 'chirper', target), `/chirper/chirp/${i + 1}`);
  assert.equal(canonicalCacheSearch(app, 'chirp', searches[i]), `?id=${i + 1}`);
}

const rows = targets.map(({ params }, i) => ({
  id: Number(params.id),
  text: `Chirp ${params.id}`,
  author_id: i % 10,
  created_at: '2026-01-01T12:00:00Z',
}));
const answer = { status: 200, carriable: true, body: { rows } };
const page = {
  path: '/chirper',
  search: '',
  loop: async () => answer,
  rooms: { alone: () => [{ method: 'POST', target: '/api/view/run', body: { view } }] },
};
const paint = async () => (await firstPaint(page)).json;
assert.deepEqual(Object.values(JSON.parse(await paint()).reads), [{ body: answer.body }]);

async function measure(label, iterations, batch) {
  const times = [];
  for (let round = 0; round < 9; round++) {
    const start = performance.now();
    const sum = await batch(iterations);
    const us = ((performance.now() - start) * 1000) / iterations;
    assert.ok(sum > 0);
    if (round >= 2) times.push(us);
  }
  console.log(label, times.sort((a, b) => a - b)[3].toFixed(3), 'µs');
}

await measure('Prepare one dynamic view', 50000, (n) => {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += prepare(schema, view).columns.length;
  return sum;
});
await measure('Resolve 50 record links', 4000, (n) => {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += links();
  return sum;
});
await measure('Pack one 50-row first paint with a stubbed read', 2000, async (n) => {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Buffer.byteLength(await paint());
  return sum;
});
await measure('Canonicalize one ISR detail query', 200000, (n) => {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += canonicalCacheSearch(app, 'chirp', searches[i % searches.length]).length;
  return sum;
});
