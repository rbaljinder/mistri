/** The operator sees projections only. Delivery leases each due row and
 * rechecks current consent, even when an earlier preview said eligible. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  openIntegrationStore,
  provisionSqliteIntegrations,
  queueSqliteChannelNotice,
  type QueuedChannelNotice,
} from '../packages/mistri/src/adapters/integrations/integrationStore.js';
import {
  channelHolder,
  EMAIL_LIMITS,
  emailChannelSender,
  previewEmailBatch,
} from '../packages/mistri/src/server/integrations/integrationChannels.js';
import { entryFor } from './support/bins.js';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-mail-preview-'));
  const path = join(dir, 'desk.db');
  const db = new DatabaseSync(path);
  provisionSqliteIntegrations(path);
  const store = await openIntegrationStore({ sqlite: path });
  t.after(async () => {
    await store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = Date.now() - 1000;
  const notice = {
    app: 'desk',
    channel: 'email',
    tenant: 'north',
    at,
    consent: true,
    timezone: null,
    text: 'private message',
    actorKind: 'account',
  } as const;
  const queue = (key: string, recipient: string, overrides: Partial<QueuedChannelNotice> = {}) =>
    queueSqliteChannelNotice(db, { ...notice, key, recipient, ...overrides });
  const optOut = (recipient: string) =>
    store.setConsent({
      app: 'desk',
      tenant: 'north',
      channel: 'email',
      holder: channelHolder(recipient, 'email'),
      state: 'out',
      source: 'unsubscribe',
      at,
    });
  const preview = () => previewEmailBatch(store, 'desk', 'north', at);
  const sender = (send: () => Promise<void>, now = () => at) =>
    emailChannelSender({
      appId: 'desk',
      store,
      now,
      transport: { name: 'test', send },
      unsubscribe: () => 'https://example.test/unsubscribe',
    });
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', entryFor([]), 'mail', 'preview', 'desk', '--json', ...args], {
      encoding: 'utf8',
      env: { ...process.env, MISTRI_MAIL_STORE: path },
      timeout: 30000,
    });
  return { at, path, store, queue, optOut, preview, sender, cli };
}
test('CLI reads only this App, tenant and channel, without leasing or returning addresses, identifiers or text', async (t) => {
  const { queue, optOut, store, at, path, cli } = await fixture(t);
  queue('secret-c', 'third@example.test', { actorKind: 'public' });
  queue('secret-a', 'first@example.test');
  queue('secret-b', 'second@example.test', { consent: false });
  queue('secret-d', 'fourth@example.test');
  await optOut('fourth@example.test');
  queue('secret-e', 'fifth@example.test', { tenant: 'south' });
  queue('secret-f', 'sixth@example.test', { app: 'elsewhere' });
  queue('secret-g', 'other@example.test', { channel: 'sms' });
  queue('secret-h', 'later@example.test', { at: at + 3600000 });
  const before = await store.messages('desk', 'north', 100);
  const result = cli('--store', path, '--tenant', 'north');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /@example|secret-|private message|north|desk\.db/);
  assert.deepEqual(
    JSON.parse(result.stdout).items.map((row: { decision: string }) => row.decision),
    ['eligible', 'no_consent', 'unproven', 'opted_out'],
  );
  assert.deepEqual(await store.messages('desk', 'north', 100), before);
  assert.deepEqual(JSON.parse(cli().stdout).items, []);
  assert.equal(cli('--tenant', '').status, 2);
  const missing = cli('--store', path + '-private');
  assert.equal(missing.status, 1);
  assert.doesNotMatch(missing.stderr, /private/);
  assert.equal(existsSync(path + '-private'), false);
});
test('repeated recipients share capacity without collapsing different events or mutating the queue', async (t) => {
  const { queue, preview, sender } = await fixture(t);
  for (let i = 0; i < 6; i++) queue('notice-' + i, 'same@example.test');
  const report = await preview();
  assert.equal(report.recipients, 1);
  assert.equal(report.eligible, 5);
  assert.equal(report.items[5].repeatOf, 1);
  assert.equal(report.items[5].decision, 'address_limit');
  assert.deepEqual(await preview(), report);
  let sent = 0;
  const worker = sender(async () => {
    sent++;
  });
  assert.equal(await worker.sendDue(), true);
  assert.equal(sent, 5);
  assert.equal(await worker.sendDue(), false);
  assert.equal((await preview()).items.length, 0);
});
test('a larger bounded reading carries suppression across item 32 and excludes adjacent tenants', async (t) => {
  const { queue, cli, optOut, store, at } = await fixture(t);
  const address = 'buyer@example.test';
  await optOut('unsubscribed@example.test');
  for (let index = 0; index < 257; index++) {
    const recipient = index < 5 || index === 32 ? address : index === 33 ? 'unsubscribed@example.test' : index + '@example.test';
    queue('notice-' + String(index).padStart(3, '0'), recipient);
  }
  queue('aaa-first', address, { tenant: 'south' });
  const before = await store.messages('desk', 'north', 300);
  const output = cli('--tenant', 'north', '--limit', '256');
  assert.equal(output.status, 0, output.stderr);
  assert.doesNotMatch(output.stdout, /@example|notice-|private message|north/);
  const report = JSON.parse(output.stdout);
  assert.equal(report.items.length, 256);
  assert.equal(report.hasMore, true);
  assert.equal(report.items[32].repeatOf, 1);
  assert.equal(report.items[32].decision, 'address_limit');
  assert.equal(report.totals.address_limit, 1);
  assert.equal(report.totals.opted_out, 1);
  assert.equal(report.totals.eligible, 254);
  assert.equal((await previewEmailBatch(store, 'desk', 'north', at, 34)).eligible, 32);
  assert.deepEqual(await store.messages('desk', 'north', 300), before);
  assert.equal(cli('--limit', '257').status, 2);
  assert.equal(cli('--limit', '0').status, 2);
});
test('the preview stops at 32 and accounts for earlier eligible rows against the hourly cap', async (t) => {
  const { queue, preview, store, at } = await fixture(t);
  for (let i = 0; i < EMAIL_LIMITS.perApp - 1; i++)
    await store.putMessage({
      app: 'desk',
      channel: 'email',
      tenant: 'north',
      key: 'sent-' + i,
      recipient: 'past@example.test',
      text: 'past',
      state: 'sent',
      reason: null,
      providerId: null,
      dueAt: null,
      attempts: 1,
      at: at - 10,
    });
  for (let i = 0; i < 33; i++) queue('notice-' + i, i + '@example.test');
  const report = await preview();
  assert.equal(report.items.length, 32);
  assert.equal(report.hasMore, true);
  assert.equal(report.eligible, 1);
  assert.equal(report.items[1].decision, 'tenant_limit');
});
test('delivery and retries honor opt-outs after preview, and the retry waits for its deadline', async (t) => {
  const { queue, optOut, preview, store, at, sender } = await fixture(t);
  queue('a', 'once@example.test');
  queue('b', 'never@example.test');
  assert.equal((await preview()).eligible, 2);
  await optOut('never@example.test');
  let attempts = 0,
    clock = at;
  const worker = sender(
    async () => {
      attempts++;
      throw new Error('temporary failure');
    },
    () => clock,
  );
  await worker.sendDue();
  assert.equal((await preview()).items.length, 0);
  clock += 60000;
  const retry = await previewEmailBatch(store, 'desk', 'north', clock);
  assert.deepEqual(retry.items, [{ position: 1, attempt: 2, decision: 'eligible' }]);
  await optOut('once@example.test');
  await worker.sendDue();
  assert.equal(attempts, 1);
  for (const key of ['a', 'b']) assert.equal((await store.message('desk', key))?.reason, 'opted_out');
});
