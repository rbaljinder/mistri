/**
 * Wave 4 — Real-Time Record Presence & Soft-Lock Indicators (v1.10.0).
 *
 * Verifies:
 *   1. `LivePresenceRegistry`: heartbeat, `viewing` -> `editing` promotion,
 *      immediate `leave`, TTL expiry, multi-tab deduplication per account,
 *      and strict cross-app / cross-tenant isolation.
 *   2. `POST /api/live/presence` and `GET /api/live/presence`: 401 anonymous,
 *      403 unauthorized table, 403 CSRF/origin & non-JSON refusal, multi-viewer
 *      presence exchange, and `Cache-Control: no-store` / `nosniff` headers.
 *   3. `/api/live` SSE `event: presence` delivery strictly scoped to authorized
 *      same-scope listeners, plus immediate presence cleanup on SSE disconnect.
 *   4. `handleTenantLivePresence` helper enforcing `tenant:<id>` isolation,
 *      read grants, and `doorRefusal`.
 */
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  appScopeKey,
  canonicalPresenceKey,
  createLivePresenceRegistry,
  tenantScopeKey,
  type PresenceEvent,
} from '../packages/mistri/src/server/live/livePresence.js';
import { handleTenantLivePresence, LIVE_PRESENCE_PATH } from '../packages/mistri/src/server/live/livePresenceRoute.js';
import type { AppDef } from '../packages/mistri/src/shared/appModel.js';
import { policyServer } from './support/policyServer.js';

type Server = Awaited<ReturnType<typeof policyServer>>;
interface SseEvent {
  event: string;
  data: any;
}

async function openLive(t: TestContext, server: Server, cookie: string, appId: string, tabId?: string) {
  const controller = new AbortController();
  const headers: Record<string, string> = { origin: server.origin, cookie };
  if (tabId) headers['x-mistri-tab'] = tabId;
  const response = await fetch(`${server.origin}/api/live?app=${appId}`, {
    headers,
    signal: controller.signal,
  });
  let text = '';
  const done = (async () => {
    if (response.status !== 200 || !response.body) return;
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body) text += decoder.decode(chunk as Uint8Array, { stream: true });
    } catch {
      /* aborted */
    }
  })();
  const close = async () => {
    controller.abort();
    await done;
  };
  t.after(close);
  const events = (): SseEvent[] =>
    text
      .split('\n\n')
      .filter((block) => block.startsWith('event: '))
      .map((block) => ({
        event: block.slice(7, block.indexOf('\n')),
        data: JSON.parse(block.slice(block.indexOf('data: ') + 6)),
      }));
  const presenceEvents = () => events().filter((event) => event.event === 'presence');
  const until = async (predicate: () => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!predicate() && Date.now() < deadline) await delay(20);
    assert.ok(predicate(), `timed out waiting for SSE condition; stream had:\n${text}`);
  };
  if (response.status === 200) await until(() => events().some((event) => event.event === 'hello'));
  return { response, events, presenceEvents, until, close, text: () => text };
}

/* ---------- 1. LivePresenceRegistry unit tests ---------- */

test('LivePresenceRegistry: heartbeat, viewing -> editing promotion, multi-tab dedup, leave, TTL expiry, and scope isolation', () => {
  let clock = 10_000;
  const registry = createLivePresenceRegistry({ ttlMs: 30_000, now: () => clock });
  const received: PresenceEvent[] = [];
  const unsub = registry.subscribe((event) => received.push(event));

  const appId = 'crm';
  const tenantA = tenantScopeKey('tenant-a');
  const tenantB = tenantScopeKey('tenant-b');
  const key = canonicalPresenceKey({ id: 42 });
  assert.equal(key, canonicalPresenceKey({ id: '42' }));

  // Alex opens two tabs on tenant-a: tab-1 viewing, tab-2 editing.
  registry.heartbeat({
    appId,
    scopeKey: tenantA,
    table: 'deal',
    recordKey: key,
    accountId: 'acc-alex',
    tabId: 'tab-alex-1',
    displayName: 'Alex Morgan',
    mode: 'viewing',
  });
  registry.heartbeat({
    appId,
    scopeKey: tenantA,
    table: 'deal',
    recordKey: key,
    accountId: 'acc-alex',
    tabId: 'tab-alex-2',
    displayName: 'Alex Morgan',
    mode: 'editing',
  });
  // Sam opens one viewing tab on tenant-a.
  registry.heartbeat({
    appId,
    scopeKey: tenantA,
    table: 'deal',
    recordKey: key,
    accountId: 'acc-sam',
    tabId: 'tab-sam-1',
    displayName: 'Sam Rivera',
    mode: 'viewing',
  });
  // Mallory on tenant-b and another app on the same table/key MUST stay strictly isolated.
  registry.heartbeat({
    appId,
    scopeKey: tenantB,
    table: 'deal',
    recordKey: key,
    accountId: 'acc-mallory',
    tabId: 'tab-mallory-1',
    displayName: 'Mallory',
    mode: 'editing',
  });
  registry.heartbeat({
    appId: 'other-app',
    scopeKey: appScopeKey('other-app'),
    table: 'deal',
    recordKey: key,
    accountId: 'acc-other',
    tabId: 'tab-other-1',
    displayName: 'Other User',
    mode: 'viewing',
  });

  // Deduplication: Alex's 2 tabs collapse into 1 entry promoted to 'editing', sorted ahead of Sam.
  const allA = registry.viewersFor({ appId, scopeKey: tenantA, table: 'deal', recordKey: key });
  assert.equal(allA.length, 2);
  assert.equal(allA[0].accountId, 'acc-alex');
  assert.equal(allA[0].mode, 'editing');
  assert.equal(allA[0].initials, 'AM');
  assert.equal(allA[1].accountId, 'acc-sam');
  assert.equal(allA[1].mode, 'viewing');
  assert.equal(allA[1].initials, 'SR');

  // Exclude by account or tab.
  const withoutAlexAccount = registry.viewersFor({
    appId,
    scopeKey: tenantA,
    table: 'deal',
    recordKey: key,
    excludeAccountId: 'acc-alex',
  });
  assert.deepEqual(
    withoutAlexAccount.map((v) => v.accountId),
    ['acc-sam'],
  );

  // Strict cross-tenant isolation: tenantB only sees Mallory, never Alex or Sam.
  const allB = registry.viewersFor({ appId, scopeKey: tenantB, table: 'deal', recordKey: key });
  assert.deepEqual(
    allB.map((v) => v.accountId),
    ['acc-mallory'],
  );

  // Leaving Alex's editing tab demotes Alex cleanly back to viewing (tab-alex-1 remains).
  assert.equal(registry.leave({ appId, scopeKey: tenantA, accountId: 'acc-alex', tabId: 'tab-alex-2', table: 'deal', recordKey: key }), 1);
  const afterDemote = registry.viewersFor({ appId, scopeKey: tenantA, table: 'deal', recordKey: key });
  assert.equal(afterDemote.length, 2);
  const alexAfter = afterDemote.find((v) => v.accountId === 'acc-alex')!;
  assert.equal(alexAfter.mode, 'viewing');

  // Wildcard leave (no table/recordKey) removes remaining Alex tabs in tenantA without touching Sam or tenantB.
  assert.equal(registry.leave({ appId, scopeKey: tenantA, accountId: 'acc-alex' }), 1);
  assert.deepEqual(
    registry.viewersFor({ appId, scopeKey: tenantA, table: 'deal', recordKey: key }).map((v) => v.accountId),
    ['acc-sam'],
  );
  assert.deepEqual(
    registry.viewersFor({ appId, scopeKey: tenantB, table: 'deal', recordKey: key }).map((v) => v.accountId),
    ['acc-mallory'],
  );

  // Automatic TTL expiry after 30s.
  clock += 30_000;
  const pruned = registry.prune();
  assert.equal(pruned, 3);
  assert.deepEqual(registry.viewersFor({ appId, scopeKey: tenantA, table: 'deal', recordKey: key }), []);
  assert.deepEqual(registry.viewersFor({ appId, scopeKey: tenantB, table: 'deal', recordKey: key }), []);
  assert.ok(received.length >= 6);

  unsub();
  registry.close();
});

/* ---------- 2. HTTP & SSE end-to-end presence tests ---------- */

const APP = {
  id: 'spoke-presence',
  name: 'Spoke Presence',
  live: true,
  auth: {
    signUp: 'open',
    defaultRole: 'rider',
    roles: {
      admin: { read: true, write: true },
      rider: { read: ['job'], write: ['job'], fields: { job: { read: ['id', 'title'], write: ['title'] } } },
    },
  },
  resources: { job: { access: 'write' }, ledger: { access: 'write' } },
  views: { jobs: { kind: 'list', from: 'job' } },
  home: 'jobs',
  nav: ['jobs'],
};

const SQL = `CREATE TABLE job(id INTEGER PRIMARY KEY, title TEXT NOT NULL);
  CREATE TABLE ledger(id INTEGER PRIMARY KEY, amount INTEGER NOT NULL);
  INSERT INTO job VALUES (1, 'Tune wheels');
  INSERT INTO ledger VALUES (1, 500);`;

test(
  'POST/GET /api/live/presence enforces 401 auth, 403 table grants, CSRF/origin fence, and scoped SSE event: presence + disconnect cleanup',
  { timeout: 90_000 },
  async (t) => {
    const server = await policyServer(t, { app: APP, sql: SQL, live: true });
    const owner = await server.owner();
    const rider = await server.signUp('rider');
    const url = `${server.origin}${LIVE_PRESENCE_PATH}?app=spoke-presence`;

    // 1. Signed-out requests must be refused with 401.
    const anonPost = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ table: 'job', key: { id: 1 }, mode: 'viewing', tabId: 'tab-anon' }),
    });
    assert.equal(anonPost.status, 401);
    const anonGet = await fetch(`${url}&table=job&key=${encodeURIComponent(JSON.stringify({ id: 1 }))}`);
    assert.equal(anonGet.status, 401);

    // 2. CSRF / cross-origin POST and non-JSON POST must be refused with 403.
    const crossOrigin = await fetch(url, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json', cookie: rider },
      body: JSON.stringify({ table: 'job', key: { id: 1 }, mode: 'viewing', tabId: 'tab-evil' }),
    });
    assert.equal(crossOrigin.status, 403);
    const nonJson = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'text/plain', cookie: rider },
      body: JSON.stringify({ table: 'job', key: { id: 1 }, mode: 'viewing', tabId: 'tab-plain' }),
    });
    assert.equal(nonJson.status, 403);

    // 3. Unauthorized table grant (rider cannot read ledger) must be refused with 403 on POST and GET.
    const forbiddenPost = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json', cookie: rider },
      body: JSON.stringify({ table: 'ledger', key: { id: 1 }, mode: 'viewing', tabId: 'tab-rider' }),
    });
    assert.equal(forbiddenPost.status, 403);
    const forbiddenGet = await fetch(`${url}&table=ledger&key=${encodeURIComponent(JSON.stringify({ id: 1 }))}`, {
      headers: { cookie: rider },
    });
    assert.equal(forbiddenGet.status, 403);

    // 4. Open SSE streams for both owner and rider; hello must report presence: true.
    const ownerStream = await openLive(t, server, owner, 'spoke-presence', 'tab-owner-1');
    const riderStream = await openLive(t, server, rider, 'spoke-presence', 'tab-rider-1');
    assert.equal(ownerStream.events()[0].data.presence, true);
    assert.equal(riderStream.events()[0].data.presence, true);

    // 5. Owner heartbeats on ledger (unreadable to rider): owner's POST succeeds, rider's SSE gets NOTHING.
    const ledgerBeat = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json', cookie: owner },
      body: JSON.stringify({ table: 'ledger', key: { id: 1 }, mode: 'editing', tabId: 'tab-owner-1' }),
    });
    assert.equal(ledgerBeat.status, 200);
    assert.equal(ledgerBeat.headers.get('cache-control'), 'no-store');
    assert.equal(ledgerBeat.headers.get('x-content-type-options'), 'nosniff');
    await delay(200);
    assert.deepEqual(
      riderStream.presenceEvents().filter((e) => e.data.table === 'ledger'),
      [],
      'rider must never receive presence events for unreadable table ledger',
    );

    // 6. Owner heartbeats on job #1, then rider heartbeats on job #1.
    const ownerBeat = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json', cookie: owner },
      body: JSON.stringify({ table: 'job', key: { id: 1 }, mode: 'viewing', tabId: 'tab-owner-1' }),
    });
    assert.equal(ownerBeat.status, 200);
    assert.deepEqual(((await ownerBeat.json()) as { viewers: unknown[] }).viewers, []);

    const riderBeat = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json', cookie: rider },
      body: JSON.stringify({ table: 'job', key: { id: 1 }, mode: 'viewing', tabId: 'tab-rider-1' }),
    });
    assert.equal(riderBeat.status, 200);
    const riderReply = (await riderBeat.json()) as { viewers: Array<{ displayName: string; mode: string; tabId: string }> };
    assert.equal(riderReply.viewers.length, 1);
    assert.equal(riderReply.viewers[0].mode, 'viewing');
    assert.equal(riderReply.viewers[0].tabId, 'tab-owner-1');

    // Owner's SSE stream receives rider's presence event.
    await ownerStream.until(() =>
      ownerStream.presenceEvents().some((event) => event.data.table === 'job' && event.data.viewers.length === 1),
    );

    // 7. Rider promotes to 'editing': owner's SSE immediately receives mode: 'editing', and GET /api/live/presence agrees.
    const editBeat = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json', cookie: rider },
      body: JSON.stringify({ table: 'job', key: { id: 1 }, mode: 'editing', tabId: 'tab-rider-1' }),
    });
    assert.equal(editBeat.status, 200);
    await ownerStream.until(() =>
      ownerStream
        .presenceEvents()
        .some((event) => event.data.table === 'job' && event.data.viewers.some((v: { mode: string }) => v.mode === 'editing')),
    );

    const getCheck = await fetch(`${url}&table=job&key=${encodeURIComponent(JSON.stringify({ id: 1 }))}&tabId=tab-owner-1`, {
      headers: { cookie: owner },
    });
    assert.equal(getCheck.status, 200);
    assert.equal(getCheck.headers.get('cache-control'), 'no-store');
    assert.equal(getCheck.headers.get('x-content-type-options'), 'nosniff');
    const getBody = (await getCheck.json()) as { viewers: Array<{ mode: string; tabId: string }> };
    assert.equal(getBody.viewers.length, 1);
    assert.equal(getBody.viewers[0].mode, 'editing');
    assert.equal(getBody.viewers[0].tabId, 'tab-rider-1');

    // 8. Disconnecting rider's SSE stream immediately removes rider's presence and notifies owner!
    await riderStream.close();
    await ownerStream.until(() => {
      const jobEvents = ownerStream.presenceEvents().filter((event) => event.data.table === 'job');
      return jobEvents.length > 0 && jobEvents.at(-1)!.data.viewers.length === 0;
    });
  },
);

/* ---------- 3. Tenant helper isolation test ---------- */

test('handleTenantLivePresence strictly isolates tenants and enforces read grants and doorRefusal', async (t) => {
  const registry = createLivePresenceRegistry({ ttlMs: 30_000 });
  t.after(() => registry.close());
  const fakeApp = { id: 'fleet', name: 'Fleet', live: true } as unknown as AppDef;

  let port = 0;
  const server = createServer(async (req, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const tenantId = String(req.headers['x-test-tenant'] ?? '');
    const accountId = String(req.headers['x-test-account'] ?? '');
    const displayName = String(req.headers['x-test-name'] ?? 'Member');
    const readable = new Set(
      String(req.headers['x-test-tables'] ?? 'vehicle')
        .split(',')
        .filter(Boolean),
    );
    const handled = await handleTenantLivePresence({
      req,
      res,
      url,
      bound: { host: '127.0.0.1', port },
      app: fakeApp,
      tenantId,
      accountId,
      displayName,
      readableTables: readable,
      registry,
      headers: { 'x-mistri-tenant': tenantId },
    });
    if (!handled) {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // Cross-origin POST refused with 403.
  const evil = await fetch(`${origin}${LIVE_PRESENCE_PATH}`, {
    method: 'POST',
    headers: {
      origin: 'http://evil.example',
      'content-type': 'application/json',
      'x-test-tenant': 'north',
      'x-test-account': 'acc-1',
      'x-test-name': 'Alice',
    },
    body: JSON.stringify({ table: 'vehicle', key: { id: 1 }, mode: 'viewing', tabId: 'tab-1' }),
  });
  assert.equal(evil.status, 403);

  // Unreadable table refused with 403.
  const denied = await fetch(`${origin}${LIVE_PRESENCE_PATH}`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-test-tenant': 'north',
      'x-test-account': 'acc-1',
      'x-test-name': 'Alice',
      'x-test-tables': 'vehicle',
    },
    body: JSON.stringify({ table: 'billing', key: { id: 1 }, mode: 'viewing', tabId: 'tab-1' }),
  });
  assert.equal(denied.status, 403);

  // Alice in tenant "north" views vehicle 1.
  const northBeat = await fetch(`${origin}${LIVE_PRESENCE_PATH}`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-test-tenant': 'north',
      'x-test-account': 'acc-alice',
      'x-test-name': 'Alice',
    },
    body: JSON.stringify({ table: 'vehicle', key: { id: 1 }, mode: 'editing', tabId: 'tab-alice' }),
  });
  assert.equal(northBeat.status, 200);

  // Bob in tenant "south" views vehicle 1 — must NOT see Alice from tenant "north"!
  const southBeat = await fetch(`${origin}${LIVE_PRESENCE_PATH}`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-test-tenant': 'south',
      'x-test-account': 'acc-bob',
      'x-test-name': 'Bob',
    },
    body: JSON.stringify({ table: 'vehicle', key: { id: 1 }, mode: 'viewing', tabId: 'tab-bob' }),
  });
  assert.equal(southBeat.status, 200);
  assert.deepEqual(((await southBeat.json()) as { viewers: unknown[] }).viewers, []);

  // Carol in tenant "north" views vehicle 1 — DOES see Alice editing!
  const carolBeat = await fetch(`${origin}${LIVE_PRESENCE_PATH}`, {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-test-tenant': 'north',
      'x-test-account': 'acc-carol',
      'x-test-name': 'Carol',
    },
    body: JSON.stringify({ table: 'vehicle', key: { id: 1 }, mode: 'viewing', tabId: 'tab-carol' }),
  });
  assert.equal(carolBeat.status, 200);
  const carolBody = (await carolBeat.json()) as { viewers: Array<{ accountId: string; mode: string }> };
  assert.equal(carolBody.viewers.length, 1);
  assert.equal(carolBody.viewers[0].accountId, 'acc-alice');
  assert.equal(carolBody.viewers[0].mode, 'editing');
});

test('a late leave or stream disconnect cannot evict the replacement document', (t) => {
  const registry = createLivePresenceRegistry();
  t.after(() => registry.close());
  const record = { appId: 'desk', scopeKey: 'app', table: 'ticket', recordKey: '9' };
  const tab = { accountId: 'sam', tabId: 'first', ...record };
  const beat = { ...tab, displayName: 'Sam', mode: 'editing' as const };
  registry.heartbeat({ ...beat, documentId: 'old' });
  registry.heartbeat({ ...beat, documentId: 'new' });
  assert.equal(registry.leave({ ...tab, documentId: 'old' }), 0);
  assert.equal(registry.leave({ appId: 'desk', scopeKey: 'app', accountId: 'sam', tabId: 'first', documentId: 'old' }), 0);
  assert.equal(registry.viewersFor(record).length, 1);
  assert.equal(registry.viewersFor({ ...record, excludeTabId: 'first' }).length, 0);
  registry.heartbeat({ ...beat, tabId: 'second' });
  assert.equal(registry.viewersFor({ ...record, excludeTabId: 'first' }).length, 1);
  assert.equal(registry.leave({ ...tab, documentId: 'new' }), 1);
});

test('tenant leaseAssertion accepts canonical x-mistri-lease-revision and rejects legacy x-mistri-revision, missing, duplicate, or malformed headers with 400', async () => {
  const { leaseAssertion } = await import('../packages/mistri/src/server/tenant/tenantLeaseRequest.js');
  const { TENANT_HTTP_HEADERS } = await import('../packages/engine/src/shared/sessionLease.js');

  const base = [TENANT_HTTP_HEADERS.tab, 'tab-one', TENANT_HTTP_HEADERS.context, 'ctx-abc', TENANT_HTTP_HEADERS.revision, '7'];
  assert.deepEqual(leaseAssertion({ rawHeaders: base } as never), {
    tabId: 'tab-one',
    expectedContext: 'ctx-abc',
    expectedRevision: 7,
  });

  // Legacy header name, missing revision, duplicate revision, and malformed revision must all fail with 400.
  for (const rawHeaders of [
    [TENANT_HTTP_HEADERS.tab, 'tab-one', TENANT_HTTP_HEADERS.context, 'ctx-abc', 'x-mistri-revision', '7'],
    [TENANT_HTTP_HEADERS.tab, 'tab-one', TENANT_HTTP_HEADERS.context, 'ctx-abc'],
    [...base, TENANT_HTTP_HEADERS.revision, '7'],
    [TENANT_HTTP_HEADERS.tab, 'tab-one', TENANT_HTTP_HEADERS.context, 'ctx-abc', TENANT_HTTP_HEADERS.revision, 'abc'],
  ]) {
    assert.throws(
      () => leaseAssertion({ rawHeaders } as never),
      (err: unknown) => (err as { status?: number })?.status === 400,
    );
  }
});
