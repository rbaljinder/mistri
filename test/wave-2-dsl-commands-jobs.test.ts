import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  chunked,
  defineCommand,
  defineCommands,
  defineSource,
  formatWallMinute,
  instantOfWall,
  int,
  literal,
  readAll,
  refuse,
  send,
  shape,
  shiftDays,
  text,
  wallParts,
  type CommandMiddleware,
  type ReadDb,
} from '../packages/mistri/src/server/commands.js';
import { runWithinBudget } from '../packages/mistri/src/server/jobs.js';
import {
  createComplianceGuard,
  signHmacPayload,
  vendorCall,
  vendorCallOrRefuse,
  VendorHttpError,
  verifyHmacSignature,
} from '../packages/mistri/src/server/integration.js';
import { classifyColumns } from '../packages/mistri/schema/app.mjs';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { parseResourceLinks } from '../packages/mistri/src/shared/appLinks.js';
import { registeredHandle } from '../packages/mistri/src/server/commands/businessCommands.js';
import { captureCommandEvents, projectCommandEvents } from '../packages/mistri/src/server/commands/businessEvents.js';
import { captureCommandEffects } from '../packages/mistri/src/server/commands/commandEffects.js';
import { typesForSchema } from '../packages/mistri/src/server/typegen.js';
import { publicFormProblems } from '../packages/mistri/src/server/forms/savedFormChecks.js';
import { publicScalars } from '../packages/mistri/src/server/commands/formHttp.js';
import { isBusinessCommandExecutionError } from '../packages/mistri/src/server/commands/commandErrors.js';
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';

const baseSchema: DatabaseSchema = {
  label: 'test',
  dialect: 'sqlite',
  readAt: '2026-01-01T00:00:00Z',
  tables: [
    {
      id: 'order',
      name: 'order',
      schema: 'main',
      isView: false,
      columns: [
        { name: 'id', type: 'INTEGER', primaryKey: true, nullable: false },
        { name: 'status', type: 'TEXT', primaryKey: false, nullable: false, allowed: ['draft', 'open', 'closed'] },
        { name: 'reference', type: 'TEXT', primaryKey: false, nullable: false },
        { name: 'email', type: 'TEXT', primaryKey: false, nullable: true },
        { name: 'zip', type: 'TEXT', primaryKey: false, nullable: true },
        { name: 'revision', type: 'INTEGER', primaryKey: false, nullable: false },
      ],
    },
  ],
  foreignKeys: [],
};

test('Wave 2: frozen.except parses and preserves exempted command list', () => {
  const app = parseAppConfig(
    {
      id: 'shop',
      name: 'Shop',
      sources: { main: { connection: 'main' } },
      resources: {
        order: {
          frozen: {
            when: "status = 'closed'",
            message: 'Closed orders cannot be edited.',
            except: ['reopenOrder', 'mergeOrder'],
          },
        },
      },
      views: {
        orders: { kind: 'list', label: 'Orders', from: 'order', show: ['id', 'status'] },
      },
    },
    'wave-2-test',
  );
  assert.deepEqual(app.resources?.order?.frozen, {
    when: "status = 'closed'",
    message: 'Closed orders cannot be edited.',
    except: ['reopenOrder', 'mergeOrder'],
  });
});

test('Wave 2: defineCommands({ wrap }) runs aroundHandle, onRefuse, respects meta, and preserves handle source', async () => {
  const trace: string[] = [];
  const main = defineSource('main');
  const update = defineCommand({
    source: main,
    target: 'order',
    meta: { skipLog: false },
    output: shape({ ok: literal(true) }),
    handle: async () => {
      trace.push('handle:update');
      return { ok: true as const };
    },
  });
  const failCmd = defineCommand({
    source: main,
    target: 'order',
    meta: { skipLog: true },
    handle: async () => {
      trace.push('handle:fail');
      refuse('ineligible_state');
    },
  });

  const mw: CommandMiddleware = {
    async aroundHandle(_ctx, _input, next, info) {
      trace.push(`before:${info.id}:skip=${String(info.meta.skipLog)}`);
      const res = await next();
      trace.push(`after:${info.id}`);
      return res;
    },
    onRefuse(error, _ctx, _input, info) {
      trace.push(`refuse:${info.id}:${error.code}`);
    },
  };

  const registry = defineCommands({ update, failCmd }, { wrap: [mw] });
  assert.match(String(registry.update.handle), /handle:update/);

  const dummyCtx = {} as Parameters<typeof registeredHandle>[1];
  const out = await registeredHandle(registry.update, dummyCtx, {});
  assert.deepEqual(out, { ok: true });

  await assert.rejects(
    () => registeredHandle(registry.failCmd, dummyCtx, {}),
    (err: unknown) => isBusinessCommandExecutionError(err) && err.code === 'ineligible_state',
  );
  assert.deepEqual(trace, [
    'before:update:skip=false',
    'handle:update',
    'after:update',
    'before:failCmd:skip=true',
    'handle:fail',
    'refuse:failCmd:ineligible_state',
  ]);
});

test('Wave 2: readAll, chunked, ReadDb type, and classifyColumns', async () => {
  assert.deepEqual(chunked([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunked([], 10), []);

  const rows = [
    { id: 1, name: 'a' },
    { id: 2, name: 'b' },
    { id: 3, name: 'c' },
    { id: 4, name: 'd' },
    { id: 5, name: 'e' },
  ];
  const fakeQuery = {
    page: async (options: { size: number; after?: unknown }) => {
      const start = typeof options.after === 'number' ? options.after : 0;
      const slice = rows.slice(start, start + options.size);
      const nextIndex = start + slice.length;
      return {
        rows: slice,
        ...(nextIndex < rows.length ? { next: nextIndex as unknown as never } : {}),
      };
    },
  };
  const collected = await readAll(fakeQuery, { pageSize: 2 });
  assert.equal(collected.length, 5);
  assert.deepEqual(
    collected.map((r) => r.id),
    [1, 2, 3, 4, 5],
  );

  await assert.rejects(() => readAll(fakeQuery, { pageSize: 2, maxRows: 3 }), /exceeded maxRows/);

  const classified = classifyColumns({ id: 'system', status: 'public', email: 'sensitive' });
  assert.equal(Object.isFrozen(classified), true);
  assert.equal(classified.columns.email, 'sensitive');
  assert.deepEqual(classified.in('public', 'system'), ['status', 'id']);
  assert.deepEqual(classified.except('sensitive'), ['id', 'status']);

  type SampleDb = ReadDb<{ readonly order: { id: number; status: string } }, 'order'>;
  const _typeCheck: SampleDb | undefined = undefined;
  assert.equal(_typeCheck, undefined);
});

test('Wave 2: DST-safe wall-clock helpers', () => {
  const beforeDst = instantOfWall({ year: 2026, month: 3, day: 8, hour: 1, minute: 30 }, 'America/New_York');
  const pBefore = wallParts(beforeDst, 'America/New_York');
  assert.equal(pBefore.dateKey, '2026-03-08');
  assert.equal(pBefore.hour, 1);
  assert.equal(pBefore.minute, 30);

  const afterDst = instantOfWall({ year: 2026, month: 3, day: 8, hour: 9, minute: 0 }, 'America/New_York');
  const pAfter = wallParts(afterDst, 'America/New_York');
  assert.equal(pAfter.hour, 9);
  assert.equal(pAfter.minute, 0);
  assert.equal(afterDst.getUTCHours(), 13);
  assert.equal(shiftDays('2026-03-08', 2), '2026-03-10');
  assert.equal(shiftDays('2026-03-01', -1), '2026-02-28');
  assert.match(formatWallMinute(afterDst, 'America/New_York'), /9:00/);
});

test('Wave 2: runWithinBudget respects concurrency, budgetMs, and AbortSignal', async () => {
  let maxConcurrent = 0;
  let active = 0;
  const result = await runWithinBudget([1, 2, 3, 4, 5, 6], { concurrency: 2, budgetMs: 5_000 }, async (item) => {
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return item * 10;
  });
  assert.equal(result.stoppedReason, 'done');
  assert.equal(result.completed, 6);
  assert.equal(result.remaining, 0);
  assert.ok(maxConcurrent <= 2);
  assert.deepEqual(result.results, [10, 20, 30, 40, 50, 60]);

  const ac = new AbortController();
  const aborted = await runWithinBudget([1, 2, 3, 4, 5], { concurrency: 1, signal: ac.signal }, async (item) => {
    if (item === 2) ac.abort();
    return item;
  });
  assert.equal(aborted.stoppedReason, 'aborted');
  assert.equal(aborted.completed, 2);
  assert.equal(aborted.remaining, 3);
});

test('Wave 2: HMAC, compliance guard, and SSRF-safe vendorCall / vendorCallOrRefuse', async () => {
  const secret = 'this-is-a-strong-32-char-secret!!';
  assert.throws(() => signHmacPayload({ secret: 'short', body: 'hi' }), /at least 24/);

  const signed = signHmacPayload({ secret, body: '{"hello":"world"}', timestampSeconds: 1_700_000_000 });
  assert.equal(
    verifyHmacSignature({
      secret,
      body: '{"hello":"world"}',
      timestampSeconds: signed.timestamp,
      signature: signed.signature,
      nowMs: 1_700_000_060_000,
    }),
    true,
  );
  assert.equal(
    verifyHmacSignature({
      secret,
      body: '{"hello":"world"}',
      timestampSeconds: signed.timestamp,
      signature: signed.signature,
      nowMs: 1_700_000_400_000,
    }),
    false,
  );

  const strictGuard = createComplianceGuard({
    mode: 'strict',
    allowedHosts: ['api.example.com'],
    allowedModels: ['gemini-2.5-flash'],
  });
  assert.equal(strictGuard.hostAllowed('https://api.example.com/v1/run'), true);
  assert.equal(strictGuard.hostAllowed('http://127.0.0.1:8080/internal'), false);
  assert.equal(strictGuard.modelAllowed('gemini-2.5-flash'), true);
  assert.equal(strictGuard.modelAllowed('unknown-model'), false);
  // Unknown mode fails closed to strict
  const unknownGuard = createComplianceGuard({ mode: 'production' });
  assert.equal(unknownGuard.isStrict, true);
  assert.equal(unknownGuard.status.failClosed, true);

  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'item_1', idem: req.headers['idempotency-key'] }));
      return;
    }
    if (req.url === '/bad') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Invalid field' }));
      return;
    }
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end('down');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  try {
    const ok = await vendorCall<{ id: string; idem: string }>(`http://127.0.0.1:${port}/ok`, {
      method: 'POST',
      idempotencyKey: 'idem-123',
      json: { a: 1 },
    });
    assert.equal(ok.data.id, 'item_1');
    assert.equal(ok.data.idem, 'idem-123');

    await assert.rejects(() => vendorCall(`http://127.0.0.1:${port}/ok`, { blockLoopback: true }), /loopback host.*blocked/i);
    await assert.rejects(
      () => vendorCallOrRefuse(`http://127.0.0.1:${port}/bad`),
      (err: unknown) => isBusinessCommandExecutionError(err) && /400/.test(err.message),
    );
    await assert.rejects(
      () => vendorCallOrRefuse(`http://127.0.0.1:${port}/down`),
      (err: unknown) => err instanceof VendorHttpError && err.status === 503,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Wave 2: send() multi-message fan-out projection (null, single, array)', async () => {
  const captured = captureCommandEffects({
    notify: send('sms', (output: Record<string, unknown>) => {
      const recipients = (output as { readonly recipients: readonly string[] }).recipients;
      return recipients.length === 0 ? null : recipients.map((to) => ({ to, text: `Hello ${to}`, consent: true }));
    }),
  });
  const capturedEvents = captureCommandEvents(captured.slots);
  const emptyEvents = await projectCommandEvents(capturedEvents, { recipients: [] });
  assert.equal(emptyEvents.length, 0);

  const fanoutEvents = await projectCommandEvents(capturedEvents, { recipients: ['+15550001111', '+15550002222'] });
  assert.equal(fanoutEvents.length, 2);
  const first = JSON.parse(fanoutEvents[0]!.payloadJson) as { body: { to: string } };
  const second = JSON.parse(fanoutEvents[1]!.payloadJson) as { body: { to: string } };
  assert.equal(first.body.to, '+15550001111');
  assert.equal(second.body.to, '+15550002222');
});

test('Wave 2: typegen emits GroupStates, capability links support maxAttempts/page, and public commands allow bounded int', () => {
  const schemaWithGroups: DatabaseSchema = {
    ...baseSchema,
    tables: [
      {
        ...baseSchema.tables[0]!,
        columns: baseSchema.tables[0]!.columns.map((c) =>
          c.name === 'status'
            ? {
                ...c,
                states: {
                  order: ['draft', 'open', 'closed'],
                  open: ['draft', 'open'],
                  final: ['closed'],
                  groups: { active: ['draft', 'open'], terminal: ['closed'] },
                },
              }
            : c,
        ),
      },
    ],
  };
  const dts = typesForSchema(schemaWithGroups, 'shop');
  assert.match(dts, /export type GroupStates = \{/);
  assert.match(dts, /active: readonly \["draft", "open"\]/);
  assert.match(dts, /terminal: readonly \["closed"\]/);

  const links = parseResourceLinks(
    {
      portal: {
        show: ['reference', 'status'],
        confirm: ['zip'],
        maxAttempts: 5,
        page: 'order-portal',
      },
    },
    'resources.order.links',
    'order',
  );
  assert.equal(links.portal?.maxAttempts, 5);
  assert.equal(links.portal?.page, 'order-portal');

  const outShape = shape({
    reference: text(),
    message: literal('Submitted.'),
    remaining: int({ min: 0, max: 10 }),
  });
  const submitCmd = defineCommand({
    source: 'main',
    target: 'order',
    public: true,
    output: outShape,
    handle: async () => ({ reference: 'ORD-1', message: 'Submitted.' as const, remaining: 3 }),
  });
  const registry = defineCommands({ submitCmd });
  const app = {
    id: 'shop',
    name: 'Shop',
    connection: 'main',
    sources: { main: { connection: 'main', default: true } },
    views: {
      apply: { kind: 'form' as const, label: 'Apply', command: { id: 'submitCmd', version: 1, input: [] }, public: true as const },
    },
    nav: [],
    home: [],
    ui: {},
  };
  assert.equal(publicFormProblems(app, registry, baseSchema), undefined);
  assert.deepEqual(publicScalars({ reference: 'ORD-1', message: 'Submitted.', remaining: 3 }, outShape), { remaining: 3 });
});
