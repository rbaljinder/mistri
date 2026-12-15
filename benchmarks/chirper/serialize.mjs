// After npm run build, run with node --conditions=mistri-built benchmarks/chirper/serialize.mjs.
// Time only the App API's list serializer and the cost of flattening its output.
// SQL, planning, cursor encryption, network I/O and fixture construction are outside the timer.
import assert from 'node:assert/strict';
import { markArrayRowMode } from '../../packages/engine/dist/adapters/postgresPrepared.js';
import { executeReadStatement, isTrustedSnapshotTuples } from '../../packages/engine/dist/adapters/postgresReadSnapshot.js';
import { createApiReadView } from '../../packages/mistri/dist/server/api/apiReadView.js';
import { materializeApiReadResult, serializeApiReadResult } from '../../packages/mistri/dist/server/api/apiReadResult.js';
import { parseAppConfig } from '../../packages/mistri/dist/shared/app.js';

const columns = {
  id: 'bigint',
  text: 'text',
  author_id: 'bigint',
  username: 'text',
  created_at: 'timestamp',
  updated_at: 'timestamptz',
};
const fields = Object.keys(columns);
const schema = {
  label: 'Local',
  dialect: 'postgres',
  readAt: '',
  foreignKeys: [],
  tables: [
    {
      id: 'feed',
      name: 'feed',
      schema: '',
      isView: false,
      columns: Object.entries(columns).map(([name, type]) => ({ name, type, primaryKey: name === 'id', nullable: false })),
    },
  ],
};
const app = parseAppConfig(
  {
    name: 'Feed',
    resources: { feed: {} },
    home: 'feed',
    auth: { roles: { reader: { read: true } } },
    views: { feed: { kind: 'list', from: 'feed' } },
    api: {
      version: 1,
      roles: ['reader'],
      integers: 'number',
      requestsPerMinute: 600,
      resources: { feed: { fields, sorts: ['id'] } },
    },
  },
  'benchmark',
);
const checked = createApiReadView(app, schema, { operationId: 'list:feed', query: 'limit=50' }, { integers: 'number' }, new Date());

async function makePage(start, text, repeated, largeIds) {
  const rows = Array.from({ length: 50 }, (_, i) => {
    const id = start + i + 1;
    const author = (id % 10) + 1;
    const instant = new Date(Date.UTC(2026, 0, 1, 0, 0, repeated ? 0 : id)).toISOString().slice(0, -1).replace('T', ' ');
    const key = largeIds ? Number.MAX_SAFE_INTEGER - id : id;
    const owner = largeIds ? Number.MAX_SAFE_INTEGER - author : author;
    return [String(key), text + id, String(owner), 'author' + author, instant, instant + '+00'];
  });
  const client = {
    async query() {
      return { fields: fields.map((name) => ({ name })), rows };
    },
  };
  markArrayRowMode(client);
  const page = await executeReadStatement(client, { text: 'SELECT 1', params: [] }, { tupleRows: true });
  assert.ok(isTrustedSnapshotTuples(page.rows, fields));
  const expected = materializeApiReadResult(checked, page);
  assert.equal(serializeApiReadResult(checked, page).body, JSON.stringify({ items: expected.items, next: null }));
  return page;
}

for (const [name, pageCount, text, iterations, repeated = false, largeIds = false] of [
  ['repeated timestamps', 4, 'Chirp ', 3000, true],
  ['16-digit integer IDs', 4, 'Chirp ', 3000, true, true],
  ['distinct timestamps', 4, 'Chirp ', 3000],
  // Each timestamp codec sees 6,400 values per cycle, exceeding its 4,096 entries.
  ['timestamp eviction', 128, 'Chirp ', 1024],
  ['long ASCII', 4, 'abcdef'.repeat(128), 1000],
  ['escaped Unicode', 4, '漢字👋\n'.repeat(96), 512],
]) {
  const pages = [];
  for (let i = 0; i < pageCount; i++) pages.push(await makePage(50 * i, text, repeated, largeIds));
  const samples = [];
  for (let round = 0; round < 9; round++) {
    let checksum = 0;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      const body = serializeApiReadResult(checked, pages[i % pages.length]).body;
      checksum += body.charCodeAt(body.length >> 1);
    }
    const elapsed = performance.now() - start;
    assert.ok(checksum > 0);
    if (round >= 2) samples.push((elapsed * 1000) / iterations);
  }
  const median = samples.sort((a, b) => a - b)[3];
  console.log(name, median.toFixed(2), 'µs/page');
}
