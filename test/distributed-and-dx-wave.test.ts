/**
 * Regression suite for Wave F (L2 PG catalog snapshot cache & L1/L2 Valkey Pub/Sub
 * feature-flag snapshot cache) and Wave G (`mistri policy explain` & `mistri diff` CLI).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { CacheStore } from '../packages/engine/src/adapters/cache/cacheStore.js';
import {
  hasCatalogSnapshotCache,
  readSharedCatalogSnapshot,
  registerCatalogSnapshotCache,
  writeSharedCatalogSnapshot,
} from '../packages/engine/src/adapters/catalogSnapshotCache.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { FlagOverrideSnapshot } from '../packages/mistri/src/shared/appFlags.js';
import { configureSharedCache, createSharedCache } from '../packages/mistri/src/server/cache/sharedCache.js';
import { diffAppConfigs, runDiffCommand } from '../packages/mistri/src/server/cli/diffCommand.js';
import { explainAppPolicy, runPolicyCommand } from '../packages/mistri/src/server/cli/policyExplainCommand.js';
import { createFlagSnapshotCache } from '../packages/mistri/src/server/flags/flagSnapshotCache.js';

function createPubSubMemoryStore(): CacheStore & {
  readonly data: Map<string, string>;
  readonly getCount: () => number;
  readonly mgetCount: () => number;
  readonly setCount: () => number;
  readonly triggerReconnect: () => void;
} {
  const data = new Map<string, string>();
  const subs = new Map<string, Set<{ onMsg: (raw: string) => void; onReconnect?: () => void }>>();
  let gets = 0;
  let mgets = 0;
  let sets = 0;
  return {
    kind: 'valkey',
    data,
    getCount: () => gets,
    mgetCount: () => mgets,
    setCount: () => sets,
    triggerReconnect() {
      for (const group of subs.values()) {
        for (const sub of group) sub.onReconnect?.();
      }
    },
    async get(key) {
      gets++;
      return data.get(key);
    },
    async mget(keys) {
      mgets++;
      return keys.map((k) => data.get(k));
    },
    async set(key, value) {
      sets++;
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    async incr(key, ttlMs, by = 1) {
      const count = (Number(data.get(key) ?? '0') || 0) + by;
      data.set(key, String(count));
      return { count, ttlMs };
    },
    async publish(channel, message) {
      for (const sub of subs.get(channel) ?? []) sub.onMsg(message);
    },
    subscribe(channel, listener, options) {
      const entry = { onMsg: listener, onReconnect: options?.onReconnect };
      let group = subs.get(channel);
      if (!group) {
        group = new Set();
        subs.set(channel, group);
      }
      group.add(entry);
      return () => {
        group!.delete(entry);
      };
    },
    async close() {
      subs.clear();
    },
  };
}

function bufferStream() {
  let text = '';
  return {
    stream: {
      write(chunk: string | Uint8Array): boolean {
        text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    },
    read: () => text,
  };
}

const SECRET = 'mistri-wave-fg-test-sealing-secret-32-bytes!';

afterEach(() => {
  configureSharedCache(undefined);
  registerCatalogSnapshotCache(undefined);
});

describe('Wave F1 — L2 attested PostgreSQL catalog snapshot cache', () => {
  it('registers automatically with configureSharedCache, seals via AES-256-GCM, and fails closed on tampering', async () => {
    const store = createPubSubMemoryStore();
    assert.equal(hasCatalogSnapshotCache(), false);

    configureSharedCache({ store, namespace: 'cat-test', secret: SECRET, origin: 'pod-a' });
    assert.equal(hasCatalogSnapshotCache(), true);

    const schema: DatabaseSchema = {
      label: 'primary',
      dialect: 'postgres',
      tables: [
        {
          id: 'orders',
          name: 'orders',
          schema: 'public',
          isView: false,
          columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }],
        },
      ],
      foreignKeys: [],
      readAt: new Date(0).toISOString(),
    };

    const waitUntil = async (check: () => boolean, timeoutMs = 1_500) => {
      const deadline = Date.now() + timeoutMs;
      while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      assert.ok(check(), 'timed out waiting for async cache operation');
    };

    const key = 'db-1\u0000digest:abc123';
    writeSharedCatalogSnapshot(key, schema, 60_000);
    await waitUntil(() => store.setCount() === 1);
    assert.equal(store.setCount(), 1);

    // Cold pod B reads the sealed catalog from L2 with zero DB introspection.
    const restored = await readSharedCatalogSnapshot(key);
    assert.ok(restored);
    assert.equal(restored.tables.length, 1);
    assert.equal(restored.tables[0]!.id, 'orders');

    // Tampered L2 ciphertext fails closed to undefined.
    for (const [k, v] of store.data.entries()) store.data.set(k, `${v}tampered`);
    const tampered = await readSharedCatalogSnapshot(key);
    assert.equal(tampered, undefined);

    configureSharedCache(undefined);
    assert.equal(hasCatalogSnapshotCache(), false);
  });
});

describe('Wave F2 — L1 + L2 feature-flag snapshot cache with Valkey Pub/Sub invalidation', () => {
  it('hits L1 on warm pod, warms cold pod via single MGET L2, and evicts peers on Pub/Sub & reconnect', async () => {
    const store = createPubSubMemoryStore();
    const podAHandle = createSharedCache({ store, namespace: 'flags-test', secret: SECRET, origin: 'pod-a' });
    const podBHandle = createSharedCache({ store, namespace: 'flags-test', secret: SECRET, origin: 'pod-b' });
    const podA = createFlagSnapshotCache({ cache: () => podAHandle });
    const podB = createFlagSnapshotCache({ cache: () => podBHandle });

    let revision = 1;
    let dbReads = 0;
    const loadFromDb = async (tenantId: string | null) => {
      dbReads++;
      const global: FlagOverrideSnapshot = {
        appId: 'crm',
        environment: 'prod',
        tenantId: null,
        revision,
        overrides: {},
      };
      const tenant: FlagOverrideSnapshot | null = tenantId
        ? { appId: 'crm', environment: 'prod', tenantId, revision, overrides: {} }
        : null;
      return Object.freeze({ global, tenant });
    };

    const waitUntil = async (check: () => boolean, timeoutMs = 1_500) => {
      const deadline = Date.now() + timeoutMs;
      while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      assert.ok(check(), 'timed out waiting for async cache operation');
    };

    try {
      const scope = { appId: 'crm', environment: 'prod', tenantId: 'north' };

      // 1. Pod A cold miss -> DB read #1, populates L1 + L2.
      const first = await podA.read(scope, () => loadFromDb('north'));
      assert.equal(first.global.revision, 1);
      assert.equal(dbReads, 1);
      await waitUntil(() => store.data.size >= 2);

      // 2. Pod A second read -> L1 hit (0 DB reads, 0 extra Valkey reads).
      const mgetsBefore = store.mgetCount();
      const second = await podA.read(scope, () => loadFromDb('north'));
      assert.equal(second.global.revision, 1);
      assert.equal(dbReads, 1);
      assert.equal(store.mgetCount(), mgetsBefore);

      // 3. Cold Pod B reads -> single MGET L2 hit (0 DB reads!).
      const third = await podB.read(scope, () => loadFromDb('north'));
      assert.equal(third.global.revision, 1);
      assert.equal(dbReads, 1);
      assert.equal(store.mgetCount(), mgetsBefore + 1);

      // 4. Global flag flip on Pod A -> evicts Pod A L1, deletes global L2 key, broadcasts flags.changed to Pod B.
      revision = 2;
      const beforeInvalidateSize = store.data.size;
      podA.invalidate({ appId: 'crm', environment: 'prod', tenantId: null });
      await waitUntil(() => store.data.size < beforeInvalidateSize);

      // Pod B must see revision 2 immediately without waiting for TTL!
      const fourth = await podB.read(scope, () => loadFromDb('north'));
      assert.equal(fourth.global.revision, 2);
      assert.equal(dbReads, 2);

      // 5. Reconnect flushes L1 cleanly even if a Pub/Sub message was missed.
      revision = 3;
      store.data.clear();
      store.triggerReconnect();
      const fifth = await podB.read(scope, () => loadFromDb('north'));
      assert.equal(fifth.global.revision, 3);
      assert.equal(dbReads, 3);
    } finally {
      podA.close();
      podB.close();
    }
  });
});

describe('Wave G1 — mistri policy explain CLI', () => {
  const sampleApp = parseAppConfig(
    {
      id: 'acme',
      name: 'Acme',
      sources: { main: { connection: 'db' } },
      resources: {
        deal: {
          owner: 'tenant',
          access: 'write',
          fields: { read: ['id', 'title', 'stage', 'secret_margin'], write: ['title', 'stage'] },
          hidden: ['secret_margin'],
        },
        invoice: { owner: 'tenant', audit: { reads: true } },
      },
      views: { deals: { kind: 'list', from: 'deal' } },
      home: 'deals',
      auth: {
        rows: 'tenant',
        roles: {
          rep: { read: ['deal', 'invoice'], write: ['deal'], commands: ['close_deal'] },
          viewer: { read: ['invoice'] },
        },
      },
    },
    'policy test app',
  );

  it('explains table, column, hidden-field, command, and unknown-role access rules accurately', () => {
    const dealRead = explainAppPolicy(sampleApp, { role: 'rep', table: 'deal' });
    assert.equal(dealRead.read, true);
    assert.equal(dealRead.write, true);
    assert.match(dealRead.rowScope ?? '', /tenant row-scoped/);

    const hiddenCol = explainAppPolicy(sampleApp, { role: 'rep', table: 'deal', column: 'secret_margin' });
    assert.equal(hiddenCol.allowed, false);
    assert.match(hiddenCol.because, /hidden/);

    const viewerDeal = explainAppPolicy(sampleApp, { role: 'viewer', table: 'deal' });
    assert.equal(viewerDeal.allowed, false);
    assert.equal(viewerDeal.read, false);

    const cmdAllowed = explainAppPolicy(sampleApp, { role: 'rep', command: 'close_deal' });
    assert.equal(cmdAllowed.allowed, true);

    const cmdDenied = explainAppPolicy(sampleApp, { role: 'viewer', command: 'close_deal' });
    assert.equal(cmdDenied.allowed, false);

    const invoiceAudit = explainAppPolicy(sampleApp, { role: 'viewer', table: 'invoice' });
    assert.equal(invoiceAudit.audited, true);
  });

  it('runs via runPolicyCommand returning exit 0 on allowed, 1 on denied, 2 on invalid args', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-policy-'));
    try {
      const file = join(dir, 'app.json');
      writeFileSync(
        file,
        JSON.stringify({
          id: 'acme',
          name: 'Acme',
          resources: { deal: { access: 'write' } },
          views: { deals: { kind: 'list', from: 'deal' } },
          home: 'deals',
          auth: { roles: { rep: { read: ['deal'], write: ['deal'] }, guest: { read: [] } } },
        }),
      );

      const okOut = bufferStream();
      const okCode = await runPolicyCommand(['explain', '--app', file, '--role', 'rep', '--table', 'deal', '--json'], {
        stdout: okOut.stream,
        stderr: bufferStream().stream,
      });
      assert.equal(okCode, 0);
      assert.equal(JSON.parse(okOut.read()).read, true);

      const denyOut = bufferStream();
      const denyCode = await runPolicyCommand(['explain', '--app', file, '--role', 'guest', '--table', 'deal', '--json'], {
        stdout: denyOut.stream,
        stderr: bufferStream().stream,
      });
      assert.equal(denyCode, 1);
      assert.equal(JSON.parse(denyOut.read()).allowed, false);

      const errOut = bufferStream();
      const badCode = await runPolicyCommand(['explain', '--bogus'], { stdout: bufferStream().stream, stderr: errOut.stream });
      assert.equal(badCode, 2);
      assert.match(errOut.read(), /unknown argument/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave G2 — mistri diff manifest breaking-change preview CLI', () => {
  it('classifies breaking vs non-breaking changes and gates CI with --fail-on-breaking', async () => {
    const v1 = parseAppConfig(
      {
        id: 'acme',
        name: 'Acme',
        resources: {
          deal: { access: 'write', fields: { read: ['id', 'title', 'amount'], write: ['title', 'amount'] } },
          legacy: {},
        },
        views: { deals: { kind: 'list', from: 'deal' } },
        home: 'deals',
        auth: { roles: { rep: { read: ['deal', 'legacy'], commands: ['close_deal'] } } },
      },
      'v1',
    );
    const v2 = parseAppConfig(
      {
        id: 'acme',
        name: 'Acme',
        resources: {
          deal: { fields: { read: ['id', 'title'] }, hidden: ['amount'] },
          contact: { access: 'write' },
        },
        views: { deals: { kind: 'list', from: 'deal' }, contacts: { kind: 'list', from: 'contact' } },
        home: 'deals',
        auth: { roles: { rep: { read: ['deal', 'contact'], commands: ['open_deal'] }, auditor: { read: ['deal'] } } },
      },
      'v2',
    );

    const diff = diffAppConfigs(v1, v2);
    assert.ok(diff.breaking.some((c) => c.area === 'resource' && c.target === 'legacy'));
    assert.ok(diff.breaking.some((c) => c.area === 'resource' && c.target === 'deal' && /narrowed/.test(c.detail)));
    assert.ok(diff.breaking.some((c) => c.area === 'field' && c.target === 'deal.amount'));
    assert.ok(diff.breaking.some((c) => c.area === 'auth' && c.target === 'role:rep' && /close_deal/.test(c.detail)));
    assert.ok(diff.nonBreaking.some((c) => c.area === 'resource' && c.target === 'contact'));
    assert.ok(diff.nonBreaking.some((c) => c.area === 'view' && c.target === 'contacts'));
    assert.ok(diff.nonBreaking.some((c) => c.area === 'auth' && c.target === 'role:rep' && /open_deal/.test(c.detail)));
    assert.ok(diff.nonBreaking.some((c) => c.area === 'auth' && c.target === 'role:auditor'));

    const dir = mkdtempSync(join(tmpdir(), 'mistri-diff-'));
    try {
      const f1 = join(dir, 'v1.json');
      const f2 = join(dir, 'v2.json');
      writeFileSync(
        f1,
        JSON.stringify({
          id: 'acme',
          name: 'Acme',
          resources: { deal: { access: 'write' } },
          views: { deals: { kind: 'list', from: 'deal' } },
          home: 'deals',
        }),
      );
      writeFileSync(
        f2,
        JSON.stringify({
          id: 'acme',
          name: 'Acme',
          resources: { deal: {} },
          views: { deals: { kind: 'list', from: 'deal' } },
          home: 'deals',
        }),
      );
      const out = bufferStream();
      const code = await runDiffCommand([f1, f2, '--fail-on-breaking', '--json'], {
        stdout: out.stream,
        stderr: bufferStream().stream,
      });
      assert.equal(code, 1);
      assert.equal(JSON.parse(out.read()).breakingCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
