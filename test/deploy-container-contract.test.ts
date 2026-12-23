/**
 * Automated Cloud Run and AWS ECS container-contract proof tests:
 * - IP-addressed LB/orchestrator probes (/healthz, /readyz) under MISTRI_ALLOWED_HOSTS and MISTRI_BASE_PATH
 * - Cloud Run SIGTERM drain=0 + bounded grace (well inside 10s SIGKILL)
 * - ECS/ALB SIGTERM drain>0 (/readyz -> 503 while /healthz -> 200 and reads still answer)
 * - Suite front-door probe bypass (IP Host + stopping JSON 503 on /readyz)
 * - Tenant paused-writer readiness flip, multi-replica SQLite refusal, and rolling key-rotation overlap
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from '../packages/mistri/src/server/build/build.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { frontDoor } from '@mistriwork/engine/server/http/frontDoor.js';
import { probe } from '@mistriwork/engine/server/http/probes.js';
import { multiInstanceStartupRefusals } from '../packages/mistri/src/server/build/checkDeploy.js';
import { sealSecretWithEnv, openSecretForRotation } from '../packages/mistri/src/server/integrations/integrationSecrets.js';
import { markTenantWriterPaused, pausedTenantWriters } from '../packages/mistri/src/server/tenant/tenantWriterHealth.js';
import { issueTicket, ticketRefusal } from '../packages/mistri/src/server/forms/publicTicket.js';

const CLI = fileURLToPath(new URL('../packages/mistri/src/server/index.ts', import.meta.url));
const APP = ['--demo', '--app', 'test/fixtures/apps/fieldops', '--no-config'];

function envFor(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XDG_CONFIG_HOME: join(dir, 'xdg'),
    MISTRI_OPEN: '0',
    MISTRI_DEMO_DB: join(dir, 'demo.db'),
    ...extra,
  };
}

function start(args: string[], env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess; port: number; output: () => string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no listening line:\n${output}`)), 60_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const listening = /Listening on http:\/\/[^:]+:(\d+)/.exec(output);
      if (listening) {
        clearTimeout(timer);
        resolve({ child, port: Number(listening[1]), output: () => output });
      }
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`exited ${code}:\n${output}`));
    });
  });
}

function rawGet(port: number, path: string, hostHeader: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { host: hostHeader, connection: 'close' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.once('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.once('error', reject);
    req.end();
  });
}

test(
  'container probes accept IP Host header under MISTRI_ALLOWED_HOSTS and MISTRI_BASE_PATH while app routes enforce Host',
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-contract-probes-'));
    const server = await start(
      [...APP, '--port', '0', '--base-path', '/app', '--allowed-host', 'shop.example.com', '--trust-proxy-hops', '1'],
      envFor(dir, { MISTRI_DEPLOY_ID: 'deploy-cloudrun-42' }),
    );
    try {
      const health = await rawGet(server.port, '/app/healthz', '10.0.1.42:4111');
      assert.equal(health.status, 200);
      assert.equal(JSON.parse(health.body).status, 'ok');
      assert.equal(JSON.parse(health.body).deploy, 'deploy-cloudrun-42');

      const ready = await rawGet(server.port, '/app/readyz', '10.0.1.42:4111');
      assert.equal(ready.status, 200);
      assert.equal(JSON.parse(ready.body).status, 'ok');
      assert.equal(JSON.parse(ready.body).deploy, 'deploy-cloudrun-42');

      const badHost = await rawGet(server.port, '/app/', '10.0.1.42:4111');
      assert.equal(badHost.status, 403, 'App route must refuse unknown IP Host header');

      const goodHost = await rawGet(server.port, '/app/', 'shop.example.com');
      assert.ok(goodHost.status === 200 || goodHost.status === 302, `Allowed Host expected 200/302, got ${goodHost.status}`);
    } finally {
      server.child.kill('SIGTERM');
      await new Promise<void>((resolve) => server.child.once('exit', () => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('Cloud Run SIGTERM profile (drain=0, grace=2) cuts stalled socket inside 10s SIGKILL window', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-contract-cloudrun-'));
  const server = await start(
    [...APP, '--port', '0'],
    envFor(dir, { MISTRI_DRAIN_DELAY: '0', MISTRI_SHUTDOWN_GRACE: '2', MISTRI_TRUST_PROXY_HOPS: '1' }),
  );
  const exited = new Promise<number>((resolve) => server.child.once('exit', () => resolve(Date.now())));
  const stalled = connect(server.port, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      stalled.once('connect', resolve);
      stalled.once('error', reject);
    });
    stalled.on('error', () => {});
    stalled.write(
      `POST /api/update HTTP/1.1\r\nHost: localhost:${server.port}\r\nContent-Type: application/json\r\nContent-Length: 512\r\nConnection: keep-alive\r\n\r\n{"partial":`,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    const signalled = Date.now();
    server.child.kill('SIGTERM');
    const gone = await Promise.race([exited, new Promise<number>((resolve) => setTimeout(() => resolve(Number.NaN), 9_000))]);
    assert.ok(Number.isFinite(gone), `Cloud Run container did not exit inside 9s:\n${server.output()}`);
    assert.ok(gone - signalled < 7_000, `expected bounded shutdown within grace window, took ${gone - signalled}ms`);
  } finally {
    stalled.destroy();
    if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'ECS/ALB SIGTERM profile (drain=2, grace=2) flips /readyz to 503 while /healthz stays 200 and reads answer during drain',
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-contract-ecs-'));
    const server = await start(
      [...APP, '--port', '0'],
      envFor(dir, { MISTRI_DRAIN_DELAY: '2', MISTRI_SHUTDOWN_GRACE: '2', MISTRI_TRUST_PROXY: '10.0.0.0/16' }),
    );
    const exited = new Promise<number>((resolve) => server.child.once('exit', () => resolve(Date.now())));
    try {
      assert.equal((await rawGet(server.port, '/readyz', `127.0.0.1:${server.port}`)).status, 200);
      // Compiled on its first request here, which on a busy machine outlasts the drain and its grace: the drain is what is timed.
      await rawGet(server.port, '/', `localhost:${server.port}`);
      const signalled = Date.now();
      server.child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 350));

      const readyDuringDrain = await rawGet(server.port, '/readyz', '10.0.2.15:4111');
      assert.equal(readyDuringDrain.status, 503, '/readyz must return 503 during ALB drain');
      assert.equal(JSON.parse(readyDuringDrain.body).status, 'unavailable');

      const healthDuringDrain = await rawGet(server.port, '/healthz', '10.0.2.15:4111');
      assert.equal(healthDuringDrain.status, 200, '/healthz must remain 200 during drain');

      const pageDuringDrain = await rawGet(server.port, '/', `localhost:${server.port}`);
      assert.ok(
        pageDuringDrain.status === 200 || pageDuringDrain.status === 302,
        'in-flight ALB traffic must still be served during drain',
      );

      const gone = await Promise.race([exited, new Promise<number>((resolve) => setTimeout(() => resolve(Number.NaN), 10_000))]);
      assert.ok(Number.isFinite(gone), `ECS container did not exit after drain:\n${server.output()}`);
      assert.ok(gone - signalled >= 1_800, `drain delay should hold listener ~2s, exited in ${gone - signalled}ms`);
    } finally {
      if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('suite frontDoor probe bypass answers IP Host probes and JSON 503 on /readyz when stopping', async (t) => {
  let stopping = false;
  const server = frontDoor(
    {
      guard(req, res) {
        let pathname = '';
        try {
          pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        } catch {
          return false;
        }
        if (probe(req, res, pathname, () => !stopping && pausedTenantWriters().length === 0)) return true;
        if (stopping) {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('The server is stopping.');
          return true;
        }
        return false;
      },
    },
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('suite-app');
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const ipReady = await rawGet(port, '/readyz', '10.0.0.9:4111');
  assert.equal(ipReady.status, 200);
  assert.equal(JSON.parse(ipReady.body).status, 'ok');

  const releaseWriter = markTenantWriterPaused({}, 'shop/main');
  try {
    const pausedReady = await rawGet(port, '/readyz', '10.0.0.9:4111');
    assert.equal(pausedReady.status, 503);
    assert.equal(JSON.parse(pausedReady.body).status, 'unavailable');
  } finally {
    releaseWriter();
  }

  stopping = true;
  const stoppingReady = await rawGet(port, '/readyz', '10.0.0.9:4111');
  assert.equal(stoppingReady.status, 503);
  assert.equal(JSON.parse(stoppingReady.body).status, 'unavailable');
  const stoppingHealth = await rawGet(port, '/healthz', '10.0.0.9:4111');
  assert.equal(stoppingHealth.status, 200);
});

test('multi-replica guard refuses SQLite stores and rolling key rotation accepts previous keys across instances', () => {
  const refusals = multiInstanceStartupRefusals({
    app: { id: 'shop', name: 'Shop', connection: 'main', views: {}, resources: {} } as never,
    connections: [{ id: 'main', name: 'main', url: './local.db' }],
    activeId: 'main',
    cache: false,
    replicas: 2,
    env: {},
  });
  const texts = refusals.map((f) => f.message).join('\n');
  assert.match(texts, /SQLite/i);
  assert.match(texts, /cache|Valkey/i);

  /* Rolling two-instance public ticket & integration secret key rotation overlap */
  const oldKey = 'form-key-previous-32-bytes-minimum-111';
  const newKey = 'form-key-current--32-bytes-minimum-222';
  const savedPrimary = process.env.MISTRI_FORM_KEY;
  const savedPrevious = process.env.MISTRI_FORM_KEY_PREVIOUS;
  try {
    const issuedAt = Date.now() - 10_000;
    process.env.MISTRI_FORM_KEY = oldKey;
    delete process.env.MISTRI_FORM_KEY_PREVIOUS;
    const ticketFromOldInstance = issueTicket('shop', 'intake', issuedAt);

    process.env.MISTRI_FORM_KEY = newKey;
    process.env.MISTRI_FORM_KEY_PREVIOUS = oldKey;
    assert.equal(
      ticketRefusal(ticketFromOldInstance, 'shop', 'intake', issuedAt + 5_000),
      undefined,
      'new instance must accept public tickets issued by old instance during rollout',
    );
  } finally {
    if (savedPrimary === undefined) delete process.env.MISTRI_FORM_KEY;
    else process.env.MISTRI_FORM_KEY = savedPrimary;
    if (savedPrevious === undefined) delete process.env.MISTRI_FORM_KEY_PREVIOUS;
    else process.env.MISTRI_FORM_KEY_PREVIOUS = savedPrevious;
  }

  const place = { app: 'shop', tenant: '', integration: 'stripe', name: 'apiKey' };
  const sealedOnOld = sealSecretWithEnv(place, 'sk_live_rolling', { MISTRI_SECRETS_KEY: oldKey });
  const openedOnNew = openSecretForRotation(place, sealedOnOld, {
    MISTRI_SECRETS_KEY: newKey,
    MISTRI_SECRETS_KEY_PREVIOUS: oldKey,
  });
  assert.deepEqual(openedOnNew, { value: 'sk_live_rolling', needsReseal: true });
});

test(
  'restart the previous compiled App after a newer build and read rows added after schema expansion',
  { timeout: 120_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-rollback-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const app = join(dir, 'source');
    mkdirSync(app);
    const release = async (name: string) => {
      writeFileSync(
        join(app, 'app.json'),
        JSON.stringify({
          id: 'shop',
          name,
          resources: { ticket: {} },
          views: { ticket: { kind: 'list', from: 'ticket' } },
          home: 'ticket',
        }),
      );
      return buildApp({ app, out: join(dir, name) }, { typecheck: false });
    };
    const db = join(dir, 'shop.db');
    const previous = await release('Stable');
    const store = new DatabaseSync(db);
    try {
      store.exec("CREATE TABLE ticket(id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO ticket VALUES(1,'Original ticket')");
      store.exec("ALTER TABLE ticket ADD COLUMN details TEXT; INSERT INTO ticket VALUES(2,'New ticket','Added after expansion')");
    } finally {
      store.close();
    }
    const current = await release('Candidate');
    assert.notEqual(previous.manifest.id, current.manifest.id);
    for (const [build, deploy] of [
      [current, 'candidate-deploy'],
      [previous, 'stable-deploy'],
    ] as const) {
      const server = await start(['--db', db, '--app', build.out, '--no-config', '--port', '0'], envFor(dir, { MISTRI_DEPLOY_ID: deploy }));
      try {
        const origin = `http://127.0.0.1:${server.port}`;
        const ready = await fetch(origin + '/readyz');
        assert.equal(ready.status, 200);
        const status = (await ready.json()) as { deploy: string; build: string };
        assert.equal(status.deploy, deploy);
        assert.equal(status.build, build.manifest.id);
        const query = await fetch(origin + '/api/query', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ table: 'ticket' }),
        });
        const rows = await query.text();
        assert.equal(query.status, 200, rows);
        assert.match(rows, /Original ticket/);
        assert.match(rows, /New ticket/);
      } finally {
        server.child.kill('SIGTERM');
        await new Promise<void>((resolve) => server.child.once('exit', () => resolve()));
      }
    }
  },
);
