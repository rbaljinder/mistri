/**
 * Regression suite for Wave H (Enterprise & SDK Extensibility):
 *   H1 — HMAC-SHA256 signed outbound webhooks with dual-secret rotation & constant-time verifier
 *   H2 — Direct-to-S3/R2 presigned PUT uploads locking Content-Type, Content-Length & optional SHA-256
 *   H3 — Deterministic TanStack Query hooks generator (`mistri api client --hooks`)
 *   H4 — Opt-in post-commit SIEM read-audit streaming sink (isolated from fail-closed reads)
 *   H5 — Verifiable tenant archive export & manifest integrity verification
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_WEBHOOK_SIGNATURE_HEADER,
  DEFAULT_WEBHOOK_TIMESTAMP_HEADER,
  openWebhook,
  signWebhookPayload,
  verifyWebhookSignature,
  webhookConnectionOf,
} from '../packages/mistri/src/server/webhooks.js';
import { Bucket } from '../packages/mistri/src/server/files/bucket.js';
import { presignUrl } from '../packages/mistri/src/server/files/sigv4.js';
import { renderApiReactHooks } from '../packages/mistri/src/server/api/apiHooksGen.js';
import { runApiClient } from '../packages/mistri/src/server/cli/apiClientCommand.js';
import {
  auditQueryRead,
  forgetReadAuditCoalescing,
  noteReadAuditCommitted,
  ReadAuditFailed,
  withReadRoute,
  type HeldReadAuditEntry,
} from '../packages/mistri/src/server/readAudit.js';
import { createBatchedNdjsonAuditSink, registerReadAuditStreamSink } from '../packages/mistri/src/server/readAuditStream.js';
import { buildTenantArchive, verifyTenantArchive, type TenantArchive } from '../packages/mistri/src/server/tenant/tenantArchive.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';

const sampleOpenApi = () => ({
  openapi: '3.1.0',
  info: { title: 'Billing App', version: '1' },
  servers: [{ url: '/api/apps/billing/v1' }],
  'x-mistri-document': 'app-api',
  components: {
    schemas: {
      Invoice: {
        type: 'object',
        required: ['id', 'amount'],
        properties: { id: { type: 'string' }, amount: { type: 'integer' } },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        operationId: 'get_health',
        summary: 'Read health status',
        responses: { 200: { content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } } },
      },
    },
    '/invoices/{id}': {
      get: {
        operationId: 'read_invoice',
        summary: 'Fetch one invoice',
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Invoice' } } } } },
      },
    },
    '/invoices': {
      get: {
        operationId: 'list_invoices',
        parameters: [{ in: 'query', name: 'limit', schema: { type: 'integer' } }],
        responses: {
          200: { content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Invoice' } } } } },
        },
      },
      post: {
        operationId: 'create_invoice',
        summary: 'Issue an invoice',
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { type: 'object', required: ['amount'], properties: { amount: { type: 'integer' } } } },
          },
        },
        responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Invoice' } } } } },
      },
    },
  },
});

test('H1: HMAC-SHA256 webhook signing supports dual-secret rotation, replay rejection, and live loopback delivery', async () => {
  const now = new Date('2026-11-29T12:00:00.000Z');
  const body = JSON.stringify({ event: 'order.paid', id: 'ord_42' });
  const signed = signWebhookPayload(body, ['secret-new', 'secret-old'], { now });
  assert.ok(signed.headers[DEFAULT_WEBHOOK_SIGNATURE_HEADER].startsWith(`t=${signed.timestamp},v1=`));
  assert.equal(signed.headers[DEFAULT_WEBHOOK_TIMESTAMP_HEADER], String(signed.timestamp));

  // Dual-secret verification accepts either the new or previous secret.
  assert.deepEqual(verifyWebhookSignature({ payload: body, signatureHeader: signed.signature, secrets: 'secret-new', now }), {
    ok: true,
    timestamp: signed.timestamp,
  });
  assert.deepEqual(verifyWebhookSignature({ payload: body, signatureHeader: signed.signature, secrets: 'secret-old', now }), {
    ok: true,
    timestamp: signed.timestamp,
  });
  // Tampered body, unknown secret, or expired replay timestamp are refused.
  assert.deepEqual(verifyWebhookSignature({ payload: `${body} `, signatureHeader: signed.signature, secrets: 'secret-new', now }), {
    ok: false,
    reason: 'invalid_signature',
  });
  assert.deepEqual(verifyWebhookSignature({ payload: body, signatureHeader: signed.signature, secrets: 'wrong-secret', now }), {
    ok: false,
    reason: 'invalid_signature',
  });
  assert.deepEqual(
    verifyWebhookSignature({
      payload: body,
      signatureHeader: signed.signature,
      secrets: 'secret-new',
      toleranceSeconds: 60,
      now: new Date(now.getTime() + 120_000),
    }),
    { ok: false, reason: 'timestamp_out_of_range' },
  );
  assert.deepEqual(verifyWebhookSignature({ payload: body, signatureHeader: undefined, secrets: 'secret-new', now }), {
    ok: false,
    reason: 'missing_signature',
  });

  // Config validation accepts HMAC auth and rejects owned header collisions.
  const cfg = webhookConnectionOf(
    {
      name: 'billing-hooks',
      kind: 'webhook',
      url: 'http://127.0.0.1:9999/hook',
      auth: { hmac: 'secret-live', previousHmac: 'secret-prev' },
    },
    'config',
  );
  assert.equal(cfg.name, 'billing-hooks');
  assert.throws(
    () =>
      webhookConnectionOf(
        { name: 'bad-hooks', kind: 'webhook', url: 'https://hooks.example.test', auth: { hmac: 's', header: 'host' } },
        'config',
      ),
    /auth\.header/,
  );

  // Live loopback webhook receiver verifies exact wire bytes signed by openWebhook.
  let receivedBody = '';
  let receivedSig: string | undefined;
  let receivedTs: string | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      receivedSig = req.headers[DEFAULT_WEBHOOK_SIGNATURE_HEADER] as string | undefined;
      receivedTs = req.headers[DEFAULT_WEBHOOK_TIMESTAMP_HEADER] as string | undefined;
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const webhook = openWebhook({
      kind: 'webhook',
      name: 'loopback-hmac',
      url: `http://127.0.0.1:${addr.port}/events`,
      auth: { hmac: 'wire-secret-v2', previousHmac: 'wire-secret-v1' },
    });
    assert.equal(webhook.credentialHeader, DEFAULT_WEBHOOK_SIGNATURE_HEADER);
    const status = await webhook.post({ command: 'approve', record: { id: 7 } } as never, 'idem-7');
    assert.equal(status, 204);
    assert.ok(receivedSig && receivedTs);
    const checkV2 = verifyWebhookSignature({ payload: receivedBody, signatureHeader: receivedSig, secrets: 'wire-secret-v2' });
    const checkV1 = verifyWebhookSignature({ payload: receivedBody, signatureHeader: receivedSig, secrets: 'wire-secret-v1' });
    assert.equal(checkV2.ok, true);
    assert.equal(checkV1.ok, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('H2: Bucket.presignPut and sigv4 presignUrl lock content-type, content-length, and optional SHA-256 checksum', async () => {
  const fixedNow = new Date('2026-11-29T12:00:00.000Z');
  const creds = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLEKEY' };

  const direct = presignUrl(
    {
      method: 'PUT',
      url: new URL('https://uploads.s3.us-east-1.amazonaws.com/docs/report.pdf'),
      expiresSeconds: 300,
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': '12345' },
    },
    { credentials: creds, region: 'us-east-1', service: 's3', now: fixedNow },
  );
  assert.equal(direct.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host');
  assert.equal(direct.searchParams.get('X-Amz-Expires'), '300');
  assert.match(direct.searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/);

  const bucket = new Bucket(
    { name: 'tenant-files', region: 'auto', endpoint: 'https://r2.example.test', pathStyle: true },
    creds,
    fetch,
    () => fixedNow,
  );
  const presigned = await bucket.presignPut('invoices/2026/inv-1.pdf', 120, {
    contentType: 'application/pdf',
    contentLength: 4096,
    checksumSha256: '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
  });
  assert.equal(presigned.method, 'PUT');
  assert.equal(presigned.expiresAt, '2026-11-29T12:02:00.000Z');
  assert.deepEqual(presigned.headers, {
    'content-type': 'application/pdf',
    'content-length': '4096',
    'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
  });
  const parsed = new URL(presigned.url);
  assert.equal(parsed.pathname, '/tenant-files/invoices/2026/inv-1.pdf');
  assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;x-amz-checksum-sha256');

  // Changing any signed header alters the signature.
  const otherSize = await bucket.presignPut('invoices/2026/inv-1.pdf', 120, {
    contentType: 'application/pdf',
    contentLength: 4097,
    checksumSha256: '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
  });
  assert.notEqual(new URL(otherSize.url).searchParams.get('X-Amz-Signature'), parsed.searchParams.get('X-Amz-Signature'));

  // Rejects invalid expiry, content-length, or header injection.
  await assert.rejects(() => bucket.presignPut('a', 0, { contentType: 'text/plain', contentLength: 1 }), RangeError);
  await assert.rejects(() => bucket.presignPut('a', 60, { contentType: 'text/plain\r\nx: 1', contentLength: 1 }), RangeError);
  await assert.rejects(() => bucket.presignPut('a', 60, { contentType: 'text/plain', contentLength: -1 }), RangeError);
});

test('H3: renderApiReactHooks and mistri api client --hooks emit deterministic TanStack Query hooks', async () => {
  const doc = sampleOpenApi();
  const first = renderApiReactHooks(doc);
  const second = renderApiReactHooks(JSON.parse(JSON.stringify(doc)));
  assert.equal(first, second);
  assert.match(first, /import \{ useQuery, type UseQueryOptions, useMutation, type UseMutationOptions \} from '@tanstack\/react-query';/);
  assert.match(first, /import type \{ ApiError, Client \} from "\.\/client\.js";/);
  assert.match(first, /export const apiQueryKeys = \{/);
  assert.match(first, /export function useGetHealth\(/);
  assert.match(first, /export function useReadInvoice\(/);
  assert.match(first, /export function useListInvoices\(/);
  assert.match(first, /export function useCreateInvoice\(/);
  assert.match(first, /queryKey: apiQueryKeys\.readInvoice\(args\)/);
  assert.match(first, /mutationFn: \(args\) => client\.createInvoice\(args\)/);

  const dir = mkdtempSync(join(tmpdir(), 'mistri-hooks-'));
  try {
    const specPath = join(dir, 'openapi.json');
    const clientPath = join(dir, 'sdk', 'client.ts');
    const hooksPath = join(dir, 'sdk', 'react', 'hooks.ts');
    writeFileSync(specPath, JSON.stringify(doc));
    const exitCode = await runApiClient([specPath, '--out', clientPath, '--hooks', hooksPath]);
    assert.equal(exitCode, 0);
    const hooksContent = readFileSync(hooksPath, 'utf8');
    assert.match(hooksContent, /import type \{ ApiError, Client \} from "\.\.\/client\.js";/);
    assert.ok(readFileSync(clientPath, 'utf8').includes('export function createClient'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H4: Post-commit SIEM read-audit stream batches NDJSON without ever breaking fail-closed reads', async () => {
  forgetReadAuditCoalescing();
  const schema: DatabaseSchema = {
    label: 'main',
    dialect: 'sqlite',
    tables: [
      {
        id: 'patients',
        schema: 'main',
        name: 'patients',
        isView: false,
        columns: [{ name: 'id', type: 'text', nullable: false, primaryKey: true }],
      },
    ],
    foreignKeys: [],
    readAt: '2026-11-29T00:00:00.000Z',
  };
  const batches: string[] = [];
  const sinkErrors: number[] = [];
  const batched = createBatchedNdjsonAuditSink({
    maxBatchSize: 2,
    flushIntervalMs: 0,
    maxQueueSize: 3,
    deliver: async (ndjson) => {
      batches.push(ndjson);
    },
    onError: (_err, count) => {
      sinkErrors.push(count);
    },
  });

  // Also register a hostile throwing listener to confirm complete error isolation.
  const unsubBad = registerReadAuditStreamSink(() => {
    throw new Error('SIEM socket exploded');
  });
  const unsubBatched = registerReadAuditStreamSink(batched.listener);

  try {
    // 1. Committed reads flow to the SIEM sink post-commit even with a throwing sibling listener.
    const committed: string[] = [];
    const access = {
      audited: new Map([['patients', 'patient']]),
      readAudit: {
        app: 'clinic',
        tenant: 't1',
        actor: 'doc-1',
        append: async (row: { record?: string }) => {
          committed.push(row.record ?? '');
        },
      },
    };
    const sql = { text: 'select id from patients where id = ?', params: [] };
    await withReadRoute('api', async () => {
      await auditQueryRead(
        access,
        schema,
        'main',
        { table: 'patients', filter: { groups: [[{ column: 'id', op: '=', value: 'p1' }]] }, offset: 0, limit: 1 },
        { columns: ['id'], rows: [{ id: 'p1' }], ms: 1, sql },
      );
      await auditQueryRead(
        access,
        schema,
        'main',
        { table: 'patients', filter: { groups: [[{ column: 'id', op: '=', value: 'p2' }]] }, offset: 0, limit: 1 },
        { columns: ['id'], rows: [{ id: 'p2' }], ms: 1, sql },
      );
    });
    await batched.flush();
    assert.deepEqual(committed, ['p1', 'p2']);
    assert.equal(batches.length, 1);
    const lines = batches[0]
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].record, 'p1');
    assert.equal(lines[1].record, 'p2');
    assert.equal(lines[0].connection, 'main');
    assert.equal(batched.stats().delivered, 2);

    // 1b. Held command read audits must NOT stream before commit (e.g. if rolled back) and stream once committed.
    const heldRows: HeldReadAuditEntry[] = [];
    const heldAccess = {
      audited: new Map([['patients', 'patient']]),
      readAudit: {
        app: 'clinic',
        tenant: 't1',
        actor: 'doc-1',
        held: true,
        append: async (row: HeldReadAuditEntry['row']) => {
          heldRows.push({ row, connection: 'main' });
        },
      },
    };
    await withReadRoute('command', () =>
      auditQueryRead(
        heldAccess,
        schema,
        'main',
        { table: 'patients', filter: { groups: [[{ column: 'id', op: '=', value: 'p3' }]] }, offset: 0, limit: 1 },
        { columns: ['id'], rows: [{ id: 'p3' }], ms: 1, sql },
      ),
    );
    await batched.flush();
    assert.equal(heldRows.length, 1);
    assert.equal(batched.stats().delivered, 2, 'held audit must not emit before transaction commit');
    noteReadAuditCommitted(heldRows);
    await batched.flush();
    assert.equal(batched.stats().delivered, 3, 'held audit emits once committed');

    // 2. If durable append fails, ReadAuditFailed is still thrown and NOTHING is streamed to SIEM.
    const failingAccess = {
      audited: new Map([['patients', 'patient']]),
      readAudit: {
        app: 'clinic',
        tenant: 't1',
        actor: 'doc-1',
        append: async () => {
          throw new Error('disk full');
        },
      },
    };
    await assert.rejects(
      () =>
        withReadRoute('api', () =>
          auditQueryRead(
            failingAccess,
            schema,
            'main',
            { table: 'patients', filter: { groups: [[{ column: 'id', op: '=', value: 'p3' }]] }, offset: 0, limit: 1 },
            { columns: ['id'], rows: [{ id: 'p3' }], ms: 1, sql },
          ),
        ),
      ReadAuditFailed,
    );
    await batched.close();
    assert.equal(batched.stats().delivered, 3);
    assert.equal(sinkErrors.length, 0);
  } finally {
    unsubBatched();
    unsubBad();
  }
});

test('H5: Verifiable tenant archive exports canonical NDJSON and detects any tampering or wrong signing key', () => {
  const exportedAt = new Date('2026-11-29T12:30:00.000Z');
  const archive = buildTenantArchive({
    app: 'crm',
    tenant: 'acme-corp',
    exportedAt,
    signingSecret: 'archive-key-2026',
    keyId: 'k2026',
    tables: [
      {
        name: 'orders',
        rows: [
          { total: 99n, id: 'o1', createdAt: new Date('2026-01-01T00:00:00.000Z') },
          { id: 'o2', total: 150n, meta: { b: 2, a: 1 } },
        ],
      },
      { name: 'customers', rows: [{ email: 'a@acme.test', id: 'c1' }] },
      { name: 'empty_notes', rows: [] },
    ],
  });

  // Deterministic across table and key ordering.
  const reordered = buildTenantArchive({
    app: 'crm',
    tenant: 'acme-corp',
    exportedAt: '2026-11-29T12:30:00.000Z',
    signingSecret: 'archive-key-2026',
    keyId: 'k2026',
    tables: [
      { name: 'empty_notes', rows: [] },
      { name: 'customers', rows: [{ id: 'c1', email: 'a@acme.test' }] },
      {
        name: 'orders',
        rows: [
          { id: 'o1', createdAt: new Date('2026-01-01T00:00:00.000Z'), total: 99n },
          { meta: { a: 1, b: 2 }, total: 150n, id: 'o2' },
        ],
      },
    ],
  });
  assert.deepEqual(archive, reordered);
  assert.deepEqual(verifyTenantArchive(archive, { signingSecrets: ['archive-key-2027', 'archive-key-2026'], requireSignature: true }), {
    ok: true,
    tableCount: 3,
    totalRows: 3,
  });

  // Tampering with a single byte fails digest check.
  const tamperedRow: TenantArchive = {
    manifest: archive.manifest,
    files: { ...archive.files, customers: archive.files.customers.replace('a@acme.test', 'b@acme.test') },
  };
  const tamperedResult = verifyTenantArchive(tamperedRow, { signingSecrets: 'archive-key-2026' });
  assert.equal(tamperedResult.ok, false);

  // Adding an undeclared file fails closed.
  const extraFile: TenantArchive = {
    manifest: archive.manifest,
    files: { ...archive.files, rogue: '{"x":1}\n' },
  };
  assert.equal(verifyTenantArchive(extraFile, { signingSecrets: 'archive-key-2026' }).ok, false);

  // Wrong signing secret fails closed.
  assert.equal(verifyTenantArchive(archive, { signingSecrets: 'wrong-key' }).ok, false);

  // Unsafe table names are rejected up front.
  assert.throws(
    () => buildTenantArchive({ app: 'crm', tenant: 'acme', tables: [{ name: '../etc/passwd', rows: [] }] }),
    /Invalid archive table name/,
  );
});
