/**
 * A machine's `reason` and `since` columns a role may not read, under `auth.rows: 'policy'`. The rules were compiled
 * against the columns that role reads, so the column was one the App lacked: `mistri check` passed, and every request
 * the role made was a 500. Hiding a staff-only note from the public is what `fields` is for.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import type { Identity } from '../packages/mistri/src/server/auth/auth.js';
import { loadHttpAppPolicy } from '../packages/mistri/src/server/policy/appPolicyHttp.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { createApp } from './support/createApp.js';

async function serve(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-hidden-reason-'));
  const file = join(directory, 'data.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE tool (id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok', repair_note TEXT, status_since DATETIME);
    INSERT INTO tool (id, name) VALUES (1, 'Claw hammer');`);
  const registry = new Registry();
  registry.add({ id: 'data', name: 'Data', url: file, source: 'config', writable: true });
  const app = parseAppConfig(
    {
      id: 'shed',
      name: 'Shed',
      sources: { main: { connection: 'data' } },
      resources: {
        tool: {
          access: 'write',
          machine: {
            column: 'status',
            since: 'status_since',
            states: { ok: { on: { breakIt: { to: 'broken', label: 'Break', reason: 'repair_note' } } }, broken: { final: true } },
          },
        },
      },
      auth: {
        rows: 'policy',
        roles: { staff: { read: true, write: ['tool'] }, helper: { read: ['tool'], fields: { tool: { read: ['id', 'name', 'status'] } } } },
        public: { read: ['tool'], fields: { tool: { read: ['id', 'name', 'status'] } } },
      },
      views: { tools: { kind: 'list', from: 'tool', show: ['name', 'status'] } },
      home: 'tools',
      nav: ['tools'],
    },
    'hidden reason fixture',
  );
  const state = { identity: null as Identity | null };
  const host: AppHost = {
    app: { path: join(directory, 'app.ts'), app, pages: [], sources: {} },
    pages: [],
    auth: {
      spec: app.auth!,
      store: join(directory, 'auth.db'),
      close: async () => {},
      session: async () => state.identity,
      handler: async (_req, res) => void res.writeHead(204).end(),
    },
  };
  const policyFile = join(directory, 'policy.mjs');
  writeFileSync(
    policyFile,
    `export default { appId: 'shed', resolveRows: () => ({ tool: true }), resolvePublicRows: () => ({ tool: true }) };`,
  );
  const policy = await loadHttpAppPolicy({ app, registry, file: policyFile, verifySession: async () => state.identity });
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], policy, pages: [] });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await policy.retire();
    await registry.closeAll();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  bound.port = address.port;
  const call = async (path: string, init?: RequestInit) => {
    const response = await fetch(`http://${bound.host}:${bound.port}${path}`, { signal: AbortSignal.timeout(5000), ...init });
    return { status: response.status, text: await response.text() };
  };
  const as = (role: string | null) => (state.identity = role ? { id: role, who: `${role}@example.test`, role } : null);
  return { call, as, db };
}

test('a visitor and a role that may not read a verb’s reason column are served, and are not told of it', async (t) => {
  const { call, as } = await serve(t);
  for (const role of [null, 'helper']) {
    as(role);
    for (const path of ['/api/app?app=shed', '/api/schema?app=shed']) {
      const answer = await call(path);
      /* Before: 500, "The data could not be loaded. Try again shortly." */
      assert.equal(answer.status, 200, `${role ?? 'visitor'} ${path}: ${answer.text.slice(0, 200)}`);
    }
    const schema = await call('/api/schema?app=shed');
    assert.doesNotMatch(schema.text, /repair_note|status_since/);
  }
});

test('the verb is judged as the App wrote it: it needs its reason, stamps its clock, and is staff’s alone', async (t) => {
  const { call, as, db } = await serve(t);
  const run = (values: Record<string, unknown>) =>
    call('/api/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: 'shed', table: 'tool', key: { id: 1 }, values }),
    });
  const stored = () => db.prepare('SELECT status, repair_note, status_since FROM tool WHERE id = 1').get() as Record<string, unknown>;
  as('helper');
  assert.ok((await run({ status: 'broken', status_since: 'now', repair_note: 'x' })).status >= 400);
  as('staff');
  const wanting = await run({ status: 'broken', status_since: 'now' });
  assert.ok(wanting.status >= 400 && wanting.status < 500, wanting.text);
  assert.equal(stored().status, 'ok');
  const moved = await run({ status: 'broken', status_since: 'now', repair_note: 'Head loose' });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(stored().status, 'broken');
  assert.equal(stored().repair_note, 'Head loose');
  assert.match(String(stored().status_since), /^\d{4}-\d\d-\d\d/);
});
