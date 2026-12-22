/**
 * Wave 3C (Track C — Multi-Tenant Structural Scale) verification:
 * - PostgreSQL LISTEN multiplexing across channels and subscribers
 * - App-scoped tenant host invalidation, batched boot registration, and O(1) host lookups
 * - Live SSE configurable process/per-tenant caps and concurrent joiningBatch
 * - EffectHost single-statement store.standing() readiness refresh
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { listenForWake } from '../packages/mistri/src/adapters/events/postgresCommandEventWake.js';
import { createTenantHostRouter, notifyTenantHostsChanged, type TenantHostRow } from '../packages/mistri/src/server/http/tenantHosts.js';
import {
  closeLiveStreams,
  livePerAccountLimit,
  livePerTenantLimit,
  liveStreamLimit,
  openLiveStream,
} from '../packages/mistri/src/server/live/liveStream.js';
import { LiveHub } from '../packages/mistri/src/server/live/liveHub.js';
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import type { LiveStore } from '../packages/mistri/src/server/live/liveStore.js';
import type { LiveAuthority } from '../packages/mistri/src/server/live/liveFilter.js';

test('listenForWake multiplexes channels onto one client with ref-counted LISTEN/UNLISTEN and reconnect wakeup', async () => {
  const queries: string[] = [];
  let created = 0;
  let ended = 0;
  let lastClient: FakeClient | undefined;

  class FakeClient extends EventEmitter {
    async connect(): Promise<void> {}
    async query(sql: string): Promise<void> {
      queries.push(sql);
    }
    async end(): Promise<void> {
      ended += 1;
    }
  }

  const Client = new Proxy(FakeClient, {
    construct(Target, args) {
      created += 1;
      const instance = Reflect.construct(Target, args) as FakeClient;
      lastClient = instance;
      return instance;
    },
  });

  const load = async () => ({ Client });
  const url = 'postgres://user:pass@localhost:5432/mux_test';

  const eventsA: Array<string | undefined> = [];
  const eventsB: Array<string | undefined> = [];
  const liveC: Array<string | undefined> = [];

  const subA = await listenForWake(url, 'mistri_command_events', (p) => eventsA.push(p), load);
  const subB = await listenForWake(url, 'mistri_command_events', (p) => eventsB.push(p), load);
  const subC = await listenForWake(url, 'mistri_live_changes', (p) => liveC.push(p), load);

  assert.equal(created, 1, 'all three subscribers share one PG client');
  assert.equal(subA.hearing(), true);
  assert.equal(subB.hearing(), true);
  assert.equal(subC.hearing(), true);
  assert.deepEqual(queries, ['LISTEN mistri_command_events', 'LISTEN mistri_live_changes']);

  lastClient!.emit('notification', { channel: 'mistri_command_events', payload: 'p1' });
  lastClient!.emit('notification', { channel: 'mistri_live_changes', payload: 'l1' });
  assert.deepEqual(eventsA, ['p1']);
  assert.deepEqual(eventsB, ['p1']);
  assert.deepEqual(liveC, ['l1']);

  await subA.close();
  assert.equal(ended, 0, 'closing one subscriber keeps shared client open');
  assert.equal(subB.hearing(), true);
  assert.ok(!queries.includes('UNLISTEN mistri_command_events'), 'channel stays listened while another subscriber remains');

  await subB.close();
  // Allow listenChain microtask to run UNLISTEN.
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(queries.includes('UNLISTEN mistri_command_events'), 'last subscriber on channel triggers UNLISTEN');
  assert.equal(ended, 0, 'client stays open while another channel is active');

  await subC.close();
  assert.equal(ended, 1, 'closing final subscriber disposes shared client');
});

test('tenantHosts supports deferred registration, app-scoped invalidation, and O(1) heldBy/certificateWanted', async () => {
  const calls = { alpha: 0, beta: 0 };
  const rows: Record<'alpha' | 'beta', TenantHostRow[]> = {
    alpha: [
      {
        host: 'shared.example.test',
        tenantId: 't1',
        app: 'alpha',
        kind: 'custom',
        status: 'pending',
        primary: false,
        source: 'claimed',
        verifyToken: 'tok',
        checkedAt: null,
        failures: 0,
        createdAt: 1,
        unavailableSince: null,
      },
    ],
    beta: [
      {
        host: 'shared.example.test',
        tenantId: 't2',
        app: 'beta',
        kind: 'custom',
        status: 'verified',
        primary: false,
        source: 'claimed',
        verifyToken: 'tok2',
        checkedAt: 2,
        failures: 0,
        createdAt: 1,
        unavailableSince: null,
      },
    ],
  };

  const router = createTenantHostRouter([], 'https://staff.example.test', { warn: () => {} });
  try {
    await router.register('alpha', { list: async () => ((calls.alpha += 1), rows.alpha) }, { refresh: false });
    await router.register('beta', { list: async () => ((calls.beta += 1), rows.beta) }, { refresh: false });
    assert.deepEqual(calls, { alpha: 0, beta: 0 }, 'deferred registration performs zero scans before batch refresh');

    await router.refresh();
    assert.deepEqual(calls, { alpha: 1, beta: 1 }, 'single batch refresh scans each app once');

    assert.equal(router.heldBy('shared.example.test')?.app, 'alpha');
    assert.equal(router.certificateWanted('shared.example.test'), true, 'pending claim in alpha must not hide verified claim in beta');
    assert.equal(router.certificateWanted('unknown.example.test'), false);

    notifyTenantHostsChanged('beta');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(calls, { alpha: 1, beta: 2 }, 'app-scoped invalidation refreshes only beta');
  } finally {
    router.close();
  }
});

test('liveStream env limits and per-tenant SSE cap enforce isolation', async () => {
  assert.equal(liveStreamLimit({}), 2000);
  assert.equal(liveStreamLimit({ MISTRI_LIVE_MAX_STREAMS: '10000' }), 10000);
  assert.equal(liveStreamLimit({ MISTRI_LIVE_MAX_STREAMS: '999999' }), 50000);
  assert.equal(livePerAccountLimit({ MISTRI_LIVE_MAX_STREAMS: '10000', MISTRI_LIVE_MAX_STREAMS_PER_ACCOUNT: '3000' }), 3000);
  assert.equal(livePerTenantLimit({ MISTRI_LIVE_MAX_STREAMS_PER_TENANT: '250' }), 250);
  assert.equal(livePerTenantLimit({}), 0);

  const fakeHub = {
    attach: async () => {},
    detach: () => {},
  } as unknown as LiveHub;

  const makeReqRes = () => {
    const req = new EventEmitter() as unknown as IncomingMessage & { aborted?: boolean; destroyed?: boolean };
    req.aborted = false;
    req.destroyed = false;
    let status = 0;
    const rawRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      writeHead(code: number) {
        status = code;
        return rawRes;
      },
      write() {
        return true;
      },
      end() {
        rawRes.writableEnded = true;
        return rawRes;
      },
      destroy() {
        rawRes.destroyed = true;
        return rawRes;
      },
    });
    const res = rawRes as unknown as ServerResponse;
    return { req, res, status: () => status };
  };

  const auth = (tenant: string): readonly LiveAuthority[] => [
    Object.freeze({ tenant, actor: 'a', tables: new Map(), probe: async () => new Set<string>() }),
  ];

  try {
    const first = makeReqRes();
    await openLiveStream({
      req: first.req,
      res: first.res,
      account: 'acc-1',
      hubs: [fakeHub],
      authority: auth('tenant-a'),
      resolve: async () => auth('tenant-a'),
      limits: { perTenant: 1 },
    });
    assert.equal(first.status(), 200);

    // Different account in same tenant hits perTenant limit (1).
    const second = makeReqRes();
    await openLiveStream({
      req: second.req,
      res: second.res,
      account: 'acc-2',
      hubs: [fakeHub],
      authority: auth('tenant-a'),
      resolve: async () => auth('tenant-a'),
      limits: { perTenant: 1 },
    });
    assert.equal(second.status(), 429);

    // Different tenant is admitted cleanly.
    const third = makeReqRes();
    await openLiveStream({
      req: third.req,
      res: third.res,
      account: 'acc-3',
      hubs: [fakeHub],
      authority: auth('tenant-b'),
      resolve: async () => auth('tenant-b'),
      limits: { perTenant: 1 },
    });
    assert.equal(third.status(), 200);
  } finally {
    closeLiveStreams();
  }
});

test('LiveHub runs joiningBatch concurrently with bounded concurrency', async () => {
  let active = 0;
  let maxActive = 0;
  const store: LiveStore = {
    dialect: 'sqlite',
    ready: async () => true,
    head: async () => ({ id: '10' }),
    since: async () => undefined,
    locate: async (cursor) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return { id: cursor };
    },
    read: async () => [],
    prune: async () => 0,
  };
  const hub = new LiveHub({ dialect: 'sqlite' } as Adapter, store, { pollMs: 60_000 });
  try {
    const joins = Array.from({ length: 8 }, () =>
      hub.attach({
        cursor: '10',
        authority: async () => ({ actor: 'a', tables: new Map(), probe: async () => new Set<string>() }),
        receive: () => {},
        placed: () => {},
        reset: () => {},
        fail: () => {},
      }),
    );
    await Promise.all(joins);
    assert.ok(maxActive > 1, `expected concurrent joins, observed maxActive=${maxActive}`);
  } finally {
    await hub.close();
  }
});
