import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { TypesenseClient } from '../packages/search-typesense/src/typesenseClient.js';
import { SqliteFtsIndex } from '../packages/search-sqlite/src/sqliteFts.js';
import { decisionProviders, registerDecisionProvider } from '../packages/mistri/src/server/decide/providers/decisionProviders.js';
import { openaiCompatibleDecisions } from '../packages/mistri/src/server/decide/providers/openaiCompatibleDecisions.js';
import { configureReplicaStickiness, lagTolerantReads, noteWrite, readsAs, ReplicaSet } from '../packages/engine/src/adapters/replicas.js';
import {
  fetchGcpMetadataAccessToken,
  platformCredentials,
  platformCredentialsNamed,
} from '../packages/mistri/src/server/files/platformCredentials.js';
import { Bucket } from '../packages/mistri/src/server/files/bucket.js';

describe('Wave 2: Search packs, AI decide providers, replicas, cloud credentials, and S3 multipart upload', () => {
  test('TypesenseClient supports searchRanked and pruneOrphans', async () => {
    const deletedUrls: string[] = [];
    const server = createServer((req, res) => {
      const u = req.url ?? '';
      if (u.includes('/documents/search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            found: 1,
            hits: [
              {
                document: { id: '42', title: 'Boiler repair', notes: 'Urgent valve fix' },
                text_match: 100,
                highlights: [{ field: 'notes', snippet: 'Urgent <mark>valve</mark> fix' }],
              },
            ],
          }),
        );
        return;
      }
      if (u.includes('/documents/export')) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`${JSON.stringify({ id: '42' })}\n${JSON.stringify({ id: '99' })}\n`);
        return;
      }
      if (req.method === 'DELETE') {
        deletedUrls.push(u);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ num_deleted: 1 }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'test_repair', fields: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const client = new TypesenseClient({
        base: new URL(`http://127.0.0.1:${port}/`),
        label: 'test-typesense',
        apiKey: 'ts-key',
        collectionPrefix: 'test',
        policy: {
          allowPrivate: true,
          allowLinkLocal: false,
          insecure: true,
          connectTimeoutMs: 5_000,
          timeoutMs: 5_000,
          maxBytes: 1_048_576,
        },
      });

      const ranked = await client.searchRanked('test_repair', 'valve', ['title', 'notes'], 10);
      assert.equal(ranked.total, 1);
      assert.equal(ranked.hits.length, 1);
      assert.equal(ranked.hits[0]?.id, '42');
      assert.match(ranked.hits[0]?.snippet ?? '', /<mark>valve<\/mark>/);

      const pruned = await client.pruneOrphans('test_repair', new Set(['42']));
      assert.equal(pruned, 1);
      assert.ok(deletedUrls.some((u) => u.includes('99')));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('SqliteFtsIndex falls back to secondary fields for searchRanked highlights', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-fts-w2-'));
    try {
      const db = new DatabaseSync(join(dir, 'search.db'));
      const idx = new SqliteFtsIndex(db, 'test');
      await idx.ensureCollection('ticket', ['title', 'body']);
      await idx.upsert('ticket', { id: '1', title: 'Billing issue', body: 'Duplicate charge on invoice' });
      const res = await idx.searchRanked('ticket', 'Duplicate', ['title', 'body'], 10);
      assert.equal(res.hits.length, 1);
      assert.equal(res.hits[0]?.id, '1');
      assert.match(res.hits[0]?.snippet ?? '', /<mark>Duplicate<\/mark>/);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('decide supports openai, google (Gemini), openai-compatible, and custom registered providers', async () => {
    const providers = decisionProviders({
      OPENAI_API_KEY: 'sk-test-openai',
      GEMINI_API_KEY: 'gm-test-gemini',
      OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:11434/v1',
    });
    assert.ok(providers.openai);
    assert.ok(providers.google);
    assert.ok(providers['openai-compatible']);

    // Verify openaiCompatibleDecisions executes structured tool-call decision cleanly
    const mockOpenAi = openaiCompatibleDecisions({
      name: 'openai',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      fetcher: (async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-4.1-mini-2026-04-01',
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  tool_calls: [{ function: { name: 'answer', arguments: JSON.stringify({ answer: 'urgent', probability: 0.92 }) } }],
                },
              },
            ],
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    const out = await mockOpenAi.decide({
      asks: [
        {
          id: 'priority',
          question: 'Classify priority',
          inputs: { subject: 'Water leak' },
          answer: {
            kind: 'choice',
            options: [
              { value: 'urgent', label: 'Urgent' },
              { value: 'normal', label: 'Normal' },
            ],
          },
        },
      ],
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(out.replies[0]?.answer, 'urgent');
    assert.equal(out.replies[0]?.probability, 0.92);
    assert.equal(out.units, 55);

    const unregister = registerDecisionProvider(mockOpenAi);
    try {
      assert.equal(decisionProviders({}).openai, mockOpenAi);
    } finally {
      unregister();
    }
  });

  test('ReplicaSet respects distributed ReplicaStickinessStore and maxLagBytes', async () => {
    const shared = new Map<string, string>();
    configureReplicaStickiness({
      async get(key) {
        return shared.get(key) ?? null;
      },
      async set(key, value) {
        shared.set(key, value);
      },
    });
    try {
      let lagByReplica = [500_000, 100]; // replica 0 lags past 100 KB, replica 1 is fresh
      const set = new ReplicaSet(['r0', 'r1'], () => 10_000, {
        maxLagBytes: 100_000,
        checkReplicaLag: async (idx) => lagByReplica[idx] ?? null,
      });

      // Lagging replica 0 is skipped in favor of fresh replica 1
      const target = await lagTolerantReads(() =>
        set.read(
          async (pool) => `replica:${pool}`,
          async () => 'primary',
        ),
      );
      assert.equal(target, 'replica:r1');

      // Distributed stickiness written by another pod pins token caller to primary
      shared.set('mistri:ryw:tok-remote', String(9_500));
      const pinned = await readsAs({ fresh: false, key: 'tok-remote' }, () =>
        lagTolerantReads(() =>
          set.read(
            async (pool) => `replica:${pool}`,
            async () => 'primary',
          ),
        ),
      );
      assert.equal(pinned, 'primary');

      // Local noteWrite propagates to shared stickiness store
      readsAs({ fresh: false, key: 'tok-local' }, () => noteWrite(10_000));
      assert.equal(shared.get('mistri:ryw:tok-local'), '10000');

      // When all replicas lag past maxLagBytes, falls back to primary cleanly
      lagByReplica = [200_000, 200_000];
      const fallback = await lagTolerantReads(() =>
        set.read(
          async (pool) => `replica:${pool}`,
          async () => 'primary',
        ),
      );
      assert.equal(fallback, 'primary');
    } finally {
      configureReplicaStickiness(null);
    }
  });

  test('platformCredentials supports AWS EKS IRSA and fetchGcpMetadataAccessToken', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-irsa-w2-'));
    try {
      const tokenPath = join(dir, 'token');
      writeFileSync(tokenPath, 'eyJhbGciOiJSUzI1NiJ9.fake.jwt');
      const env: NodeJS.ProcessEnv = {
        AWS_WEB_IDENTITY_TOKEN_FILE: tokenPath,
        AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/mistri-app',
        AWS_REGION: 'us-east-1',
      };
      assert.equal(platformCredentialsNamed(env), true);
      const source = platformCredentials(env, (async (_url: string | URL | Request, init?: RequestInit) => {
        assert.match(String(init?.body), /Action=AssumeRoleWithWebIdentity/);
        return new Response(
          `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>` +
            `<AccessKeyId>ASIAIRSA123</AccessKeyId><SecretAccessKey>sec-irsa</SecretAccessKey>` +
            `<SessionToken>tok-irsa</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration>` +
            `</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`,
          { status: 200 },
        );
      }) as typeof fetch);
      assert.ok(source);
      const creds = await source();
      assert.equal(creds.accessKeyId, 'ASIAIRSA123');
      assert.equal(creds.sessionToken, 'tok-irsa');

      const gcp = await fetchGcpMetadataAccessToken({
        fetcher: (async (_url: string | URL | Request, init?: RequestInit) => {
          assert.equal(new Headers(init?.headers).get('Metadata-Flavor'), 'Google');
          return new Response(JSON.stringify({ access_token: 'ya29.gcp-token', expires_in: 3599, token_type: 'Bearer' }), { status: 200 });
        }) as typeof fetch,
      });
      assert.equal(gcp.accessToken, 'ya29.gcp-token');
      assert.equal(gcp.expiresIn, 3599);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Bucket.put uses S3 multipart upload past threshold and aborts cleanly on part failure', async () => {
    const ops: string[] = [];
    const bucket = new Bucket(
      {
        name: 'media',
        endpoint: 'https://s3.example.test',
        pathStyle: true,
        multipartThresholdBytes: 10,
        multipartPartBytes: 6,
        unsignedPayload: true,
      },
      { accessKeyId: 'AKIA1', secretAccessKey: 'SECRET1' },
      (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        const method = init?.method ?? 'GET';
        if (method === 'POST' && u.searchParams.has('uploads')) {
          ops.push('init');
          return new Response('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>', { status: 200 });
        }
        if (method === 'PUT' && u.searchParams.has('partNumber')) {
          assert.equal(new Headers(init?.headers).get('x-amz-content-sha256'), 'UNSIGNED-PAYLOAD');
          const partNum = u.searchParams.get('partNumber');
          ops.push(`part:${partNum}`);
          return new Response('', { status: 200, headers: { etag: `"etag-${partNum}"` } });
        }
        if (method === 'POST' && u.searchParams.get('uploadId') === 'up-1') {
          ops.push('complete');
          return new Response('<CompleteMultipartUploadResult/>', { status: 200 });
        }
        return new Response('', { status: 404 });
      }) as typeof fetch,
    );

    await bucket.put('big.bin', new Uint8Array(15), 'application/octet-stream');
    assert.deepEqual(ops, ['init', 'part:1', 'part:2', 'part:3', 'complete']);

    // Verify abort on part failure
    const failOps: string[] = [];
    const failingBucket = new Bucket(
      {
        name: 'media',
        endpoint: 'https://s3.example.test',
        pathStyle: true,
        multipartThresholdBytes: 5,
        multipartPartBytes: 4,
      },
      { accessKeyId: 'AKIA1', secretAccessKey: 'SECRET1' },
      (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        const method = init?.method ?? 'GET';
        if (method === 'POST' && u.searchParams.has('uploads')) {
          failOps.push('init');
          return new Response('<InitiateMultipartUploadResult><UploadId>up-2</UploadId></InitiateMultipartUploadResult>', { status: 200 });
        }
        if (method === 'PUT' && u.searchParams.get('partNumber') === '1') {
          failOps.push('part:1:fail');
          return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
        }
        if (method === 'DELETE' && u.searchParams.get('uploadId') === 'up-2') {
          failOps.push('abort');
          return new Response(null, { status: 204 });
        }
        return new Response('', { status: 500 });
      }) as typeof fetch,
    );

    await assert.rejects(() => failingBucket.put('fail.bin', new Uint8Array(10)), /403/);
    assert.deepEqual(failOps, ['init', 'part:1:fail', 'abort']);
  });
});
