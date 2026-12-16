import assert from 'node:assert/strict';
import { createServer, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { TenantHttpRequests } from '../packages/mistri/src/server/tenant/tenantHttpDrain.js';
import test from 'node:test';
import { closeTenantServices, tenantRetirement } from '../packages/mistri/src/server/tenant/tenantRetirement.js';
import { TenantWriteFailure } from '../packages/mistri/src/server/tenant/tenantWriteSource.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test('retirement synchronously stops every family and waits for the slowest publication before closing sources', async () => {
  const a = gate(),
    b = gate(),
    order: string[] = [];
  const retire = tenantRetirement(
    [
      () => {
        order.push('read stopped');
        return a.promise;
      },
      () => {
        order.push('history stopped');
        return b.promise;
      },
      async () => {
        order.push('requests stopped');
      },
    ],
    [
      async () => {
        order.push('reader closed');
      },
      async () => {
        order.push('writer closed');
      },
    ],
  );
  const pending = retire();
  assert.deepEqual(order, ['read stopped', 'history stopped', 'requests stopped']);
  a.release();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(order.length, 3);
  b.release();
  await pending;
  assert.deepEqual(order.slice(3), ['reader closed', 'writer closed']);
});

for (const phase of ['synchronous drain', 'asynchronous drain', 'synchronous close', 'asynchronous close']) {
  test(`${phase} failure still drains every family and attempts both source closures without private diagnostics`, async () => {
    const order: string[] = [],
      wait = gate();
    const failure = () => {
      throw new Error('PRIVATE_SENTINEL');
    };
    const retire = tenantRetirement(
      [
        () => {
          order.push('first');
          if (phase === 'synchronous drain') return failure();
          return phase === 'asynchronous drain' ? Promise.reject(new Error('PRIVATE_SENTINEL')) : Promise.resolve();
        },
        () => {
          order.push('second');
          return wait.promise;
        },
      ],
      [
        () => {
          order.push('reader');
          if (phase === 'synchronous close') return failure();
          return phase === 'asynchronous close' ? Promise.reject(new Error('PRIVATE_SENTINEL')) : Promise.resolve();
        },
        async () => {
          order.push('writer');
        },
      ],
    );
    const result = retire();
    assert.deepEqual(order, ['first', 'second']);
    wait.release();
    await assert.rejects(result, (error) => {
      assert.ok(error instanceof TenantWriteFailure);
      assert.equal(error.outcome, 'unknown');
      assert.equal('cause' in error, false);
      assert.equal(String(error).includes('PRIVATE_SENTINEL'), false);
      return true;
    });
    assert.deepEqual(order, ['first', 'second', 'reader', 'writer']);
    assert.equal(retire(), result);
  });
}

test('reentrant and repeated retirement share one promise and wait for closure acknowledgment', async () => {
  const wait = gate();
  let nested: Promise<void> | undefined,
    stops = 0,
    closes = 0;
  const retire = tenantRetirement(
    [
      async () => {
        stops++;
        nested = retire();
      },
    ],
    [
      () => {
        closes++;
        return wait.promise;
      },
    ],
  );
  const first = retire();
  assert.equal(nested, first);
  assert.equal(retire(), first);
  let settled = false;
  void first.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  wait.release();
  await first;
  assert.equal(stops, 1);
  assert.equal(closes, 1);
  assert.equal(retire(), first);
});

test('retirement captures internal callback lists instead of following later array mutation', async () => {
  const seen: string[] = [];
  const drains = [
      async () => {
        seen.push('drain');
      },
    ],
    closes = [
      async () => {
        seen.push('close');
      },
    ];
  const retire = tenantRetirement(drains, closes);
  drains[0] = async () => {
    throw new Error('replacement');
  };
  closes.length = 0;
  await retire();
  assert.deepEqual(seen, ['drain', 'close']);
});

test('partial startup releases each acquired service once in order despite a failing close', async () => {
  for (let acquired = 0; acquired <= 5; acquired++) {
    for (let failure = -1; failure < acquired; failure++) {
      const calls: number[] = [];
      const services = Array.from({ length: 5 }, (_, i) =>
        i >= acquired
          ? undefined
          : () => {
              assert.equal(calls.length, i);
              if (i === failure && i % 2 === 0) {
                calls.push(i);
                throw new Error('private');
              }
              return Promise.resolve().then(() => {
                calls.push(i);
                if (i === failure) throw new Error('private');
              });
            },
      );
      const retire = tenantRetirement([() => closeTenantServices(services)], []);
      const result = retire();
      assert.equal(retire(), result);
      if (failure < 0) await result;
      else await assert.rejects(result, TenantWriteFailure);
      assert.deepEqual(
        calls,
        Array.from({ length: acquired }, (_, i) => i),
      );
    }
  }
});

test('tenant HTTP shutdown waits for accepted handlers even after their sockets close', async () => {
  const requests = new TenantHttpRequests();
  const server = createServer();
  const complete = new IncomingMessage(new Socket());
  complete.complete = true;
  const partial = new IncomingMessage(new Socket());
  requests.accept(complete);
  requests.accept(partial);
  let retired = false;
  const drain = requests.drain(server, {
    afterRequests: async () => {
      retired = true;
    },
  });
  const pending = drain();
  assert.equal(partial.destroyed, true);
  assert.equal(complete.destroyed, false);
  requests.finish(partial);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retired, false);
  requests.finish(complete);
  await pending;
  assert.equal(retired, true);
  complete.destroy();
});

test('a failing development client cleanup still closes idle connections and waits for server shutdown', async (t) => {
  const server = createServer();
  let stopped!: () => void;
  t.mock.method(server, 'close', (done: () => void) => {
    stopped = done;
    return server;
  });
  const idle = t.mock.method(server, 'closeIdleConnections', () => {});
  const requests = new TenantHttpRequests();
  const drain = requests.drain(server, {
    graceMs: 1000,
    afterRequests: async () => {
      throw new Error('private failure');
    },
  });
  let settled = false;
  const result = assert.rejects(drain(), TenantWriteFailure).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(idle.mock.callCount(), 1);
  assert.equal(settled, false);
  stopped();
  await result;
});

test('a slow handler outlives the grace period before forceful HTTP close begins', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = createServer();
  let stopped!: () => void;
  t.mock.method(server, 'close', (done: () => void) => {
    stopped = done;
    return server;
  });
  t.mock.method(server, 'closeIdleConnections', () => {});
  const forced = t.mock.method(server, 'closeAllConnections', () => stopped());
  const requests = new TenantHttpRequests();
  const request = new IncomingMessage(new Socket());
  request.complete = true;
  requests.accept(request);
  const result = requests.drain(server, { graceMs: 20 })();
  t.mock.timers.tick(50);
  assert.equal(forced.mock.callCount(), 0);
  requests.finish(request);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(20);
  await result;
  assert.equal(forced.mock.callCount(), 1);
  request.destroy();
});
