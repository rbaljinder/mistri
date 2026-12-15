import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTestApp } from '@mistriwork/mistri/testing';
import { sample } from '../../../testing/studio.ts';
import { seed } from '../../../databases/support/seed.mjs';

test('customers can read their own answers and only staff can respond', async (t) => {
  const { workspace, directory, config } = await sample(t, new URL('../', import.meta.url), seed);
  const host = await startTestApp({ workspace, directory, config, args: ['--policy', 'policy.ts'] });
  const customer = await host.as('customer');
  const ask = await customer.command('ask', {}, { question: 'When can I collect my pot?' });
  assert.ok(ask.ok, JSON.stringify(ask));
  const admin = await host.as('admin');
  const made = await admin.request('/api/accounts', {
    method: 'POST',
    json: {
      app: 'support',
      operation: 'create',
      name: 'Other',
      email: 'other@example.test',
      password: 'second-test-password',
      roles: ['customer'],
    },
  });
  assert.equal(made.status, 200, await made.text());
  const other = host.client();
  await other.signIn('other@example.test', 'second-test-password');
  const unseen = await other.rows('ticket');
  assert.ok(unseen.ok && unseen.value.length === 0, JSON.stringify(unseen));
  const answer = { answer: 'Saturday from noon.' };
  const denied = await customer.command('answer', { id: 1 }, answer, { version: 1 });
  assert.ok(!denied.ok, JSON.stringify(denied));
  const editor = await host.as('editor');
  const replied = await editor.command('answer', { id: 1 }, answer);
  assert.ok(replied.ok, JSON.stringify(replied));
  const mine = await customer.rows('ticket');
  assert.ok(mine.ok && mine.value[0].answer === answer.answer, JSON.stringify(mine));
});
