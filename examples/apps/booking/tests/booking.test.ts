import { sample } from '../../../testing/studio.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startTestApp } from '@mistriwork/mistri/testing';
import { seed } from '../../../databases/booking/seed.mjs';

test('Clay Studio public booking', { timeout: 100000 }, async (t) => {
  const { workspace, directory, config, database } = await sample(t, new URL('../', import.meta.url), seed);
  const host = await startTestApp({ workspace, directory, config });
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  const reserve = (email: string, submission = randomUUID()) =>
    host.client().request('/api/forms/reserve', { method: 'POST', json: { submission, input: { workshop: 1, email } } });
  const slot = () => db.prepare('SELECT status FROM slot WHERE id=1').get()?.status;
  const latest = () => db.prepare('SELECT * FROM reservation ORDER BY id DESC LIMIT 1').get()!;

  await t.test('two guests competing for the same time receive only one hold', async () => {
    const visitor = host.client();
    assert.equal((await visitor.request('/api/forms/reserve')).status, 200);
    for (const path of ['/availability', '/form/reserve']) {
      const page = await visitor.request(path, { signal: AbortSignal.timeout(60000), headers: { accept: 'text/html' } });
      assert.equal(page.status, 200, path);
    }
    const responses = await Promise.all([reserve('first@example.test'), reserve('second@example.test')]);
    const statuses = responses.map((r) => r.status).sort();
    const bodies = await Promise.all(responses.map((r) => r.text()));
    assert.equal(statuses[0], 200, JSON.stringify(bodies));
    assert.ok(statuses[1] >= 400 && statuses[1] < 500, JSON.stringify(bodies));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reservation').get()?.n, 1);
    assert.equal(slot(), 'held');
    assert.ok(bodies.some((body) => body.includes(String(latest().reference))));
    assert.doesNotMatch(bodies.join(''), /@example/);
  });
});
