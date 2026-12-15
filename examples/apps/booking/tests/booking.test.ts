import { sample } from '../../../testing/studio.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { provisionStores } from '@mistriwork/mistri/maintenance';
import { startTestApp } from '@mistriwork/mistri/testing';
import { seed } from '../../../databases/booking/seed.mjs';
import commands from '../commands.ts';
import jobs from '../jobs.ts';
import { delivery } from '../sandbox.ts';

test('Clay Studio public booking and sandbox payments', { timeout: 100000 }, async (t) => {
  const { workspace, directory, config, database } = await sample(t, new URL('../', import.meta.url), seed);
  await provisionStores({ sqlite: database }, { app: { id: 'booking', source: 'booking', commands }, jobs });
  const host = await startTestApp({
    workspace,
    directory,
    config,
    args: ['--jobs', 'jobs.ts'],
    environment: { MISTRI_SECRETS_KEY: randomBytes(32).toString('hex') },
  });
  const db = new DatabaseSync(database, { readOnly: true });
  t.after(() => db.close());
  const reserve = (email: string, submission = randomUUID()) =>
    host.client().request('/api/forms/reserve', { method: 'POST', json: { submission, input: { workshop: 1, email } } });
  const slot = () => db.prepare('SELECT status FROM slot WHERE id=1').get()?.status;
  const passes = () => db.prepare("SELECT reference FROM reservation WHERE status='paid' AND admitted_at IS NULL").all();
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
    assert.equal(passes().length, 0);
    assert.ok(bodies.some((body) => body.includes(String(latest().reference))));
    assert.doesNotMatch(bodies.join(''), /@example/);
  });
  if (slot() !== 'held') return;
  const key = randomBytes(32).toString('hex');
  const admin = await host.as('admin');
  const saved = await admin.request('/api/integrations/save', {
    method: 'POST',
    json: { app: 'booking', integration: 'studio', secrets: { signingKey: key } },
  });
  assert.equal(saved.status, 200, await saved.text());
  const send = (event: ReturnType<typeof delivery>) => host.client().request('/api/inbound/studio', event);
  const data = { reference: String(latest().reference), payment: 'pay_one', cents: 4500 };
  const paid = delivery(key, 'paid', data);
  await t.test('only a verified payment for the right amount admits the guest once', async () => {
    assert.equal((await send(delivery('wrong', 'paid', data))).status, 401);
    assert.equal((await send(delivery(key, 'paid', data, randomUUID(), Date.now() - 600000))).status, 401);
    assert.ok((await send(delivery(key, 'paid', { ...data, cents: 1 }))).status >= 400);
    assert.equal(passes().length, 0);
    for (const event of [paid, paid, delivery(key, 'paid', data)]) {
      const result = await send(event);
      assert.equal(result.status, 204, await result.text());
      assert.deepEqual(
        passes().map((r) => r.reference),
        [data.reference],
      );
    }
  });
  await t.test('a refund revokes access, an old retry cannot release a new hold and a cancellation reopens it', async () => {
    assert.ok((await send(delivery(key, 'refunded', { ...data, payment: 'wrong' }))).status >= 400);
    assert.equal(passes().length, 1);
    const refunded = delivery(key, 'refunded', data);
    assert.equal((await send(refunded)).status, 204);
    assert.equal(passes().length, 0);
    assert.equal(slot(), 'open');
    assert.equal((await reserve('next@example.test')).status, 200);
    const next = { ...data, reference: String(latest().reference), payment: 'pay_two' };
    assert.notEqual(next.reference, data.reference);
    assert.equal((await send(refunded)).status, 204);
    assert.equal((await send(delivery(key, 'refunded', data))).status, 204);
    assert.equal(slot(), 'held');
    const cancelled = delivery(key, 'cancelled', next);
    assert.equal((await send(cancelled)).status, 204);
    assert.equal((await send(cancelled)).status, 204);
    assert.ok((await send(delivery(key, 'paid', next))).status >= 400);
    assert.equal(slot(), 'open');
    assert.equal(passes().length, 0);
  });

  await t.test('only a paid pass can be used and check-in consumes it once', async () => {
    assert.equal((await reserve('guest@example.test')).status, 200);
    const record = { id: Number(latest().id) };
    const pass = { ...data, reference: String(latest().reference), payment: 'pay_three' };
    const checkIn = () => admin.command('admit', record, {});
    assert.equal((await checkIn()).ok, false);
    assert.equal((await send(delivery(key, 'paid', pass))).status, 204);
    const admitted = await checkIn();
    assert.ok(admitted.ok, JSON.stringify(admitted));
    assert.equal((await checkIn()).ok, false);
    assert.equal(passes().length, 0);
    assert.equal((await send(delivery(key, 'refunded', pass))).status, 204);
    assert.equal(slot(), 'held');
  });
});
