import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serveShotApp } from '../packages/mistri/src/server/build/shot.js';

test('shot recovers from a lost port without retrying unrelated startup refusals', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-port-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: dir, MISTRI_DEMO_DB: join(dir, 'demo.db'), MISTRI_OPEN: '0' };
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => listener.close());
  const busy = (listener.address() as AddressInfo).port;
  const args = ['--demo', '--app', 'test/fixtures/apps/fieldops', '--no-config'];
  let attempts = 0;
  // This demo has no sign-in origin and can ask the OS to bind an ephemeral port on retry.
  const server = await serveShotApp(args, env, undefined, async () => (++attempts === 1 ? busy : 0));
  try {
    assert.equal(attempts, 2);
    assert.notEqual(server.origin, `http://127.0.0.1:${busy}`);
    assert.equal((await fetch(server.origin + '/readyz')).status, 200);
  } finally {
    const stopped = once(server.child, 'exit');
    server.child.kill('SIGTERM');
    await stopped;
  }
  attempts = 0;
  await assert.rejects(
    serveShotApp(['--no-config', '--app', join(dir, 'missing')], env, undefined, async () => {
      attempts++;
      return busy;
    }),
    /stopped before it listened/,
  );
  assert.equal(attempts, 1);
});
