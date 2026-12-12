/**
 * Wave 5B (v1.12.0) — Self-Serve Assistant Knowledge Base:
 * - SQLite & PostgreSQL (`mistri.assistant_knowledge_docs`) store parity
 * - Lazy idempotent table & `(app_id, tenant_id)` index provisioning
 * - Strict cross-tenant isolation across CRUD & search
 * - Filename sanitization (strip directories, leading dots, control/bidi chars)
 * - MIME allowlist, text & PDF extraction (uncompressed + FlateDecode), binary/422 rejections,
 *   size/count/storage quotas, and SHA-256 deduplication
 * - `search_knowledge` integration returning verifiable numbered citations alongside
 *   declared DB knowledge sources with zero cross-tenant leakage
 * - Admin-gated HTTP routes (`/api/tenant/knowledge` and `/api/assistant/knowledge`) with
 *   CSRF/Host/Origin protection, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import type { PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import type { Bound } from '../packages/engine/src/server/http/trust.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { knowledgeForm } from '../packages/mistri/src/shared/appViews.js';
import {
  DEFAULT_MAX_DOCS_PER_SCOPE,
  DEFAULT_MAX_TEXT_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  KnowledgeValidationError,
  POSTGRES_KNOWLEDGE_DOCS_TABLE,
  SQLITE_KNOWLEDGE_DOCS_TABLE,
  createPostgresKnowledgeStore,
  createSqliteKnowledgeStore,
  extractTextFromPdf,
  postgresKnowledgeSchemaStatements,
  provisionPostgresKnowledgeStore,
  provisionSqliteKnowledgeStore,
  sanitizeKnowledgeFilename,
  type KnowledgeDocStore,
} from '../packages/mistri/src/server/assistant/knowledgeStore.js';
import { UPLOADED_KNOWLEDGE_SOURCE, searchKnowledge } from '../packages/mistri/src/server/assistant/assistantToolKnowledge.js';
import { ToolRefusal, type ToolContext, type ToolSession } from '../packages/mistri/src/server/assistant/assistantToolTypes.js';
import {
  ASSISTANT_KNOWLEDGE_BASE_PATH,
  TENANT_KNOWLEDGE_BASE_PATH,
  createKnowledgeRouteHandler,
  handleKnowledgeRequest,
  isKnowledgeAdmin,
  type KnowledgeCaller,
} from '../packages/mistri/src/server/tenant/tenantAuthHttpKnowledge.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';

const FIXED_NOW = Date.UTC(2026, 11, 12, 3, 45, 0);

function buildUncompressedPdf(lines: readonly string[]): Buffer {
  const ops = lines.map((line) => `(${line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')}) Tj`).join('\nT* ');
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n${ops}\nET\n`;
  const pdf =
    '%PDF-1.4\n' +
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n' +
    `4 0 obj << /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream\nendobj\n` +
    '%%EOF\n';
  return Buffer.from(pdf, 'latin1');
}

function buildFlatePdf(text: string): Buffer {
  const stream = `BT\n/F1 12 Tf\n[(${text.replace(/\(/g, '\\(').replace(/\)/g, '\\)')})] TJ\nET\n`;
  const compressed = deflateSync(Buffer.from(stream, 'latin1'));
  const head = Buffer.from(
    '%PDF-1.4\n' +
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
      `2 0 obj << /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
    'latin1',
  );
  const tail = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1');
  return Buffer.concat([head, compressed, tail]);
}

/**
 * Deterministic SQLite-backed `PgQuery` emulator translating PostgreSQL `$1..$N`
 * queries against `"mistri"."assistant_knowledge_docs"` so PG contract parity
 * runs offline without an external PostgreSQL daemon.
 */
function createInMemoryPgEmulator(): { readonly pool: PgQuery; readonly statements: string[]; close(): void } {
  const db = new DatabaseSync(':memory:');
  const statements: string[] = [];

  const rewriteSql = (sql: string): string => {
    let rewritten = sql
      .replace(/"mistri"\."assistant_knowledge_docs"/g, `"assistant_knowledge_docs"`)
      .replace(/\bEXCLUDED\./g, 'excluded.')
      .replace(/\$\d+/g, '?');
    return rewritten;
  };

  const pool: PgQuery = {
    async query(sqlOrConfig: unknown, params: unknown[] = []) {
      const sql = typeof sqlOrConfig === 'string' ? sqlOrConfig : String((sqlOrConfig as { text: string }).text);
      const values = typeof sqlOrConfig === 'string' ? params : ((sqlOrConfig as { values?: unknown[] }).values ?? params);
      statements.push(sql);

      if (/FROM\s+information_schema\.tables/i.test(sql)) {
        const tableName = String(values[1] ?? '');
        const found = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName);
        return { rows: found ? [{ table_name: tableName }] : [], rowCount: found ? 1 : 0 };
      }

      const translated = rewriteSql(sql);
      if (/^\s*CREATE\s+(?:TABLE|INDEX)/i.test(translated)) {
        db.exec(translated);
        return { rows: [], rowCount: 0 };
      }

      const stmt = db.prepare(translated);
      if (/^\s*SELECT\b/i.test(translated) || /\bRETURNING\b/i.test(translated)) {
        const rows = stmt.all(...(values as never[])) as Array<Record<string, unknown>>;
        return { rows, rowCount: rows.length };
      }
      const res = stmt.run(...(values as never[]));
      return { rows: [], rowCount: Number(res.changes ?? 0) };
    },
  } as PgQuery;

  return {
    pool,
    statements,
    close: () => db.close(),
  };
}

interface HttpReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: Record<string, unknown>;
}

async function rawRequest(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: Record<string, unknown> = {};
          try {
            body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {
            /* Non-JSON response */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function startKnowledgeServer(
  t: TestContext,
  options: {
    store: KnowledgeDocStore;
    basePath?: string;
    requireTenant?: boolean;
    callers?: Record<string, KnowledgeCaller>;
  },
): Promise<{ port: number; origin: string; bound: Bound }> {
  let bound!: Bound;
  const callers: Record<string, KnowledgeCaller> = options.callers ?? {
    'north-admin': { appId: 'helpdesk', tenantId: 'north', actorId: 'acct-north-admin', roles: ['admin'] },
    'north-member': { appId: 'helpdesk', tenantId: 'north', actorId: 'acct-north-member', roles: ['member'] },
    'south-admin': { appId: 'helpdesk', tenantId: 'south', actorId: 'acct-south-admin', roles: ['owner'] },
    'plain-admin': { appId: 'plain-app', tenantId: '', actorId: 'acct-plain-admin', roles: ['admin'] },
    'plain-member': { appId: 'plain-app', tenantId: '', actorId: 'acct-plain-member', roles: ['viewer'] },
  };

  const handler = createKnowledgeRouteHandler({
    store: options.store,
    basePath: options.basePath ?? TENANT_KNOWLEDGE_BASE_PATH,
    requireTenant: options.requireTenant,
    authenticate: (incoming) => {
      const token = incoming.headers['x-test-session'];
      if (token === 'throw') throw new Error('auth backend unreachable');
      return typeof token === 'string' ? (callers[token] ?? null) : null;
    },
  });

  const server: Server = createServer(async (req: IncomingMessage, res) => {
    const handled = await handler(req, res, bound);
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ handled: false }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  bound = { host: '127.0.0.1', port: addr.port };
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: addr.port, origin: `http://127.0.0.1:${addr.port}`, bound };
}

/* ------------------------------------------------------------------------- 1. Store parity & provisioning */

describe('KnowledgeDocStore SQLite & PostgreSQL parity', () => {
  test('provisions SQLite table & indexes lazily and idempotently', () => {
    const db = new DatabaseSync(':memory:');
    const first = provisionSqliteKnowledgeStore(db);
    assert.equal(first.provisioned, true);
    const second = provisionSqliteKnowledgeStore(db);
    assert.equal(second.provisioned, false);

    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).all(SQLITE_KNOWLEDGE_DOCS_TABLE);
    assert.equal(tables.length, 1);
    const indexes = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`).all(SQLITE_KNOWLEDGE_DOCS_TABLE);
    assert.ok(indexes.length >= 2);
    db.close();
  });

  test('emits PostgreSQL DDL in the mistri runtime schema and provisions idempotently', async () => {
    const ddl = postgresKnowledgeSchemaStatements();
    assert.equal(ddl.length, 3);
    assert.match(ddl[0]!, /CREATE TABLE IF NOT EXISTS "mistri"\."assistant_knowledge_docs"/);
    assert.match(ddl[0]!, /PRIMARY KEY \(app_id, tenant_id, id\)/);
    assert.match(ddl[1]!, /CREATE INDEX IF NOT EXISTS "assistant_knowledge_docs_scope_idx"/);
    assert.equal(POSTGRES_KNOWLEDGE_DOCS_TABLE, 'assistant_knowledge_docs');

    const pg = createInMemoryPgEmulator();
    try {
      const first = await provisionPostgresKnowledgeStore(pg.pool);
      assert.equal(first.provisioned, true);
      const second = await provisionPostgresKnowledgeStore(pg.pool);
      assert.equal(second.provisioned, false);
    } finally {
      pg.close();
    }
  });

  for (const backend of ['sqlite', 'postgres'] as const) {
    test(`${backend}: full CRUD, SHA-256 deduplication, ranked search, and strict cross-tenant isolation`, async () => {
      let tick = FIXED_NOW;
      const pg = backend === 'postgres' ? createInMemoryPgEmulator() : undefined;
      const store: KnowledgeDocStore =
        backend === 'sqlite'
          ? createSqliteKnowledgeStore({ now: () => (tick += 1000) })
          : createPostgresKnowledgeStore(pg!.pool, { now: () => (tick += 1000) });

      try {
        const scopeA = { appId: 'support', tenantId: 'tenant-a' };
        const scopeB = { appId: 'support', tenantId: 'tenant-b' };
        const plainScope = { appId: 'support', tenantId: '' };

        // Upload markdown to tenant A
        const contentA = '# Refund Policy\n\nEnterprise customers receive a 30-day full refund guarantee when escalating to billing-ops.';
        const resA = await store.upsert(scopeA, {
          title: 'Refund Policy',
          filename: 'refund-policy.md',
          mimeType: 'text/markdown',
          content: contentA,
          createdBy: 'admin-a',
        });
        assert.equal(resA.created, true);
        assert.equal(resA.deduplicated, false);
        assert.equal(resA.doc.tenantId, 'tenant-a');
        assert.equal(resA.doc.sha256, createHash('sha256').update(contentA, 'utf8').digest('hex'));

        // Re-uploading identical content in same scope deduplicates by SHA-256
        const dupA = await store.upsert(scopeA, {
          title: 'Refund Policy (2026)',
          filename: 'refund-policy-v2.md',
          mimeType: 'text/markdown',
          content: contentA,
          createdBy: 'admin-a',
        });
        assert.equal(dupA.created, false);
        assert.equal(dupA.deduplicated, true);
        assert.equal(dupA.doc.id, resA.doc.id);
        assert.equal(dupA.doc.title, 'Refund Policy (2026)');

        // Upload different secret doc to tenant B using the SAME explicit id as tenant A — must NEVER overwrite tenant A!
        const resB = await store.upsert(scopeB, {
          id: resA.doc.id,
          title: 'Tenant B Confidential Playbook',
          filename: 'secret-b.txt',
          mimeType: 'text/plain',
          content: 'Secret tenant-b escalation code: ZULU-999 and quarterly discount 45%.',
          createdBy: 'admin-b',
        });
        assert.equal(resB.created, true);
        assert.equal(resB.doc.id, resA.doc.id);

        // Upload doc to plain App scope (tenantId = '')
        const resPlain = await store.upsert(plainScope, {
          title: 'Plain App FAQ',
          content: 'General FAQ for single-tenant mode without tenant isolation.',
        });
        assert.equal(resPlain.doc.tenantId, '');

        // Verify strict isolation across list / get / search / quota
        const listA = await store.list(scopeA);
        const listB = await store.list(scopeB);
        const listPlain = await store.list(plainScope);
        assert.equal(listA.length, 1);
        assert.equal(listA[0]!.title, 'Refund Policy (2026)');
        assert.equal(listB.length, 1);
        assert.equal(listB[0]!.title, 'Tenant B Confidential Playbook');
        assert.equal(listPlain.length, 1);
        assert.equal(listPlain[0]!.title, 'Plain App FAQ');

        const gotA = await store.get(scopeA, resA.doc.id);
        assert.equal(gotA?.title, 'Refund Policy (2026)');
        assert.ok(!gotA?.contentText.includes('ZULU-999'));

        // Tenant A search finds tenant A's doc and NEVER leaks tenant B's ZULU-999
        const hitsA = await store.search(scopeA, '30-day refund billing-ops', 5);
        assert.equal(hitsA.length, 1);
        assert.equal(hitsA[0]!.id, resA.doc.id);
        assert.match(hitsA[0]!.excerpt, /30-day full refund/i);

        const leakCheck = await store.search(scopeA, 'ZULU-999 discount', 5);
        assert.equal(leakCheck.length, 0);

        // Tenant B deleting tenant A's doc id only removes tenant B's row; tenant A stays intact
        assert.equal(await store.remove(scopeB, resA.doc.id), true);
        assert.equal((await store.list(scopeB)).length, 0);
        assert.equal((await store.get(scopeA, resA.doc.id))?.title, 'Refund Policy (2026)');

        // Tenant B cannot delete again (returns false)
        assert.equal(await store.remove(scopeB, resA.doc.id), false);

        const quotaA = await store.quota(scopeA);
        assert.equal(quotaA.count, 1);
        assert.equal(quotaA.maxCount, DEFAULT_MAX_DOCS_PER_SCOPE);
        assert.equal(quotaA.totalBytes, Buffer.byteLength(contentA, 'utf8'));
      } finally {
        await store.close?.();
        pg?.close();
      }
    });
  }
});

/* ------------------------------------------------------------------------- 2. Sanitization, PDF extraction & validation */

describe('Knowledge document validation, PDF extraction & filename sanitization', () => {
  test('sanitizes filenames by stripping directories, leading dots, and control/bidi chars (gap 830)', () => {
    assert.equal(sanitizeKnowledgeFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeKnowledgeFilename('C:\\Users\\admin\\secrets\\..hidden-sop.md'), 'hidden-sop.md');
    assert.equal(sanitizeKnowledgeFilename('...env.txt'), 'env.txt');
    assert.equal(sanitizeKnowledgeFilename('sop\u0000\u202Epolicy.md'), 'sop__policy.md');
    assert.equal(sanitizeKnowledgeFilename('///...', 'Escalation Policy', 'text/markdown'), 'escalation-policy.md');
  });

  test('extracts readable text from uncompressed and FlateDecode-compressed PDFs', async () => {
    const store = createSqliteKnowledgeStore({ now: () => FIXED_NOW });
    try {
      const scope = { appId: 'ops', tenantId: 'acme' };

      const plainPdf = buildUncompressedPdf(['Incident Response Runbook', 'Page on-call engineer within 15 minutes for Sev-1 outages.']);
      const r1 = await store.upsert(scope, {
        title: 'Incident Runbook',
        filename: '../runbooks/.sev1-runbook.pdf',
        mimeType: 'application/pdf',
        base64: plainPdf.toString('base64'),
      });
      assert.equal(r1.doc.filename, 'sev1-runbook.pdf');
      assert.equal(r1.doc.mimeType, 'application/pdf');
      assert.match(r1.doc.contentText, /Page on-call engineer within 15 minutes/);

      const flatePdf = buildFlatePdf('SLA credit threshold is 99.95 percent monthly uptime');
      const r2 = await store.upsert(scope, {
        title: 'SLA Policy',
        filename: 'sla.pdf',
        mimeType: 'application/pdf',
        base64: flatePdf.toString('base64'),
      });
      assert.match(r2.doc.contentText, /99\.95 percent monthly uptime/);

      const hits = await store.search(scope, '99.95 uptime', 5);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.id, r2.doc.id);
    } finally {
      await store.close?.();
    }
  });

  test('rejects unsupported MIME types, binary files, invalid PDFs with 422, oversized docs with 413, and quota overflows with 422', async () => {
    const store = createSqliteKnowledgeStore({
      now: () => FIXED_NOW,
      maxTextBytes: 2048,
      maxUploadBytes: 4096,
      maxDocsPerScope: 2,
      maxScopeBytes: 3000,
    });
    const scope = { appId: 'ops', tenantId: 'acme' };

    try {
      // Unsupported MIME type -> 422
      await assert.rejects(
        () =>
          store.upsert(scope, {
            title: 'Bad MIME',
            filename: 'script.js',
            mimeType: 'application/javascript',
            content: 'alert(1)',
          }),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 422 && err.code === 'unsupported_media_type',
      );

      // Binary NUL bytes disguised as text/plain -> 422
      await assert.rejects(
        () =>
          store.upsert(scope, {
            title: 'Binary payload',
            filename: 'notes.txt',
            mimeType: 'text/plain',
            content: 'hello\0world\x01\x02\x03',
          }),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 422 && err.code === 'binary_content',
      );

      // PNG magic bytes disguised as base64 text/markdown -> 422
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
      await assert.rejects(
        () =>
          store.upsert(scope, {
            title: 'PNG as MD',
            filename: 'img.md',
            mimeType: 'text/markdown',
            base64: fakePng.toString('base64'),
          }),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 422 && err.code === 'binary_content',
      );

      // Fake PDF without %PDF- header -> 422
      await assert.rejects(
        () =>
          store.upsert(scope, {
            title: 'Not a PDF',
            filename: 'fake.pdf',
            mimeType: 'application/pdf',
            base64: Buffer.from('NOT A PDF FILE', 'utf8').toString('base64'),
          }),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 422 && err.code === 'invalid_pdf',
      );

      // Valid %PDF- header with zero extractable text -> 422
      assert.throws(
        () => extractTextFromPdf(Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF', 'latin1'), DEFAULT_MAX_TEXT_BYTES),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 422 && err.code === 'unreadable_pdf',
      );

      // Oversized text -> 413
      await assert.rejects(
        () =>
          store.upsert(scope, {
            title: 'Too Big',
            content: 'x'.repeat(2500),
          }),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 413 && err.code === 'document_too_large',
      );

      // Oversized base64 upload -> 413
      await assert.rejects(
        () =>
          store.upsert(scope, {
            title: 'Huge PDF',
            filename: 'huge.pdf',
            mimeType: 'application/pdf',
            base64: Buffer.alloc(5000, 0x41).toString('base64'),
          }),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 413 && err.code === 'upload_too_large',
      );

      // Max docs per scope quota -> 422
      await store.upsert(scope, { title: 'Doc 1', content: 'First document body.' });
      await store.upsert(scope, { title: 'Doc 2', content: 'Second document body.' });
      await assert.rejects(
        () => store.upsert(scope, { title: 'Doc 3', content: 'Third document body.' }),
        (err: unknown) => err instanceof KnowledgeValidationError && err.status === 422 && err.code === 'quota_exceeded',
      );
      assert.equal(DEFAULT_MAX_TEXT_BYTES, 256 * 1024);
      assert.equal(DEFAULT_MAX_UPLOAD_BYTES, 1024 * 1024);
    } finally {
      await store.close?.();
    }
  });
});

/* ------------------------------------------------------------------------- 3. search_knowledge integration */

describe('search_knowledge integration with uploaded knowledge documents', () => {
  function makeStubToolContext(dbRows: Array<Record<string, unknown>> = []): ToolContext {
    const schema: DatabaseSchema = {
      tables: [
        {
          id: 'kb_article',
          name: 'kb_article',
          columns: [
            { name: 'id', type: 'integer', primaryKey: true, nullable: false },
            { name: 'title', type: 'text', primaryKey: false, nullable: false },
            { name: 'body', type: 'text', primaryKey: false, nullable: false },
          ],
          foreignKeys: [],
        },
      ],
    } as unknown as DatabaseSchema;

    return {
      ask: async () => ({ status: 200, body: {} }),
      run: async () => ({ rows: dbRows, columns: ['id', 'title', 'body'] }),
      measure: async () => ({ rows: [], columns: [] }),
      record: async () => undefined,
      naming: async () => 'title',
      tableOf: async () => schema.tables[0]!,
      addressOf: async (table, key) => `/support/${table}/${String(key.id)}`,
      verbOf: () => {
        throw new Error('unused');
      },
      servedAction: () => undefined,
      catalogSchema: async () => schema,
      read: () => {},
      evidenceRead: () => [],
      derivedOf: () => [],
      formatsOf: () => undefined,
    };
  }

  function makeSession(options: {
    store: KnowledgeDocStore;
    tenantId: string;
    withDeclared?: boolean;
    overrideScope?: { appId: string; tenantId: string };
  }): ToolSession {
    return {
      loop: async () => ({ status: 200, body: {}, carriable: true }),
      app: 'support',
      payload: { name: 'Support', resources: {}, views: {} } as unknown as ToolSession['payload'],
      assistant: {
        tools: ['find', 'describe', 'query', 'show'],
        blocks: ['table'],
        ...(options.withDeclared
          ? {
              knowledge: {
                articles: { id: 'articles', resource: 'kb_article', fields: ['title', 'body'], title: 'title' },
              },
            }
          : {}),
      } as unknown as ToolSession['assistant'],
      catalog: {
        app: 'Support',
        resources: options.withDeclared ? [{ name: 'kb_article', label: 'KB Articles', verbs: [] }] : [],
        views: [],
      },
      signal: new AbortController().signal,
      owner: { app: 'support', tenant: options.tenantId, account: `acct-${options.tenantId}` },
      knowledgeStore: options.store,
      ...(options.overrideScope ? { knowledgeScope: options.overrideScope } : {}),
    };
  }

  test('returns verifiable numbered citations from uploaded docs merged with declared DB sources and enforces zero cross-tenant leakage', async () => {
    const store = createSqliteKnowledgeStore({ now: () => FIXED_NOW });
    try {
      const northDoc = await store.upsert(
        { appId: 'support', tenantId: 'north' },
        {
          title: 'North Refund SOP',
          filename: 'north-refund-sop.md',
          content: 'North workspace refund escalation SOP: approve credit memos under $500 within 24 hours.',
        },
      );
      await store.upsert(
        { appId: 'support', tenantId: 'south' },
        {
          title: 'South Secret Refund Override',
          filename: 'south-secret.md',
          content: 'South workspace refund escalation SOP secret code: OMEGA-777.',
        },
      );

      const context = makeStubToolContext([
        { id: 42, title: 'Refund FAQ Article', body: 'Standard refund requests take 3-5 business days to settle.' },
      ]);

      // 1. North assistant searches both declared DB source + North uploaded docs
      const merged = await searchKnowledge(
        context,
        makeSession({ store, tenantId: 'north', withDeclared: true }),
        { query: 'refund escalation SOP' },
        'call-1',
      );
      const parsed = JSON.parse(merged.result) as {
        total: number;
        citations: Array<{
          ref: number;
          source: string;
          sourceLabel?: string;
          title: string;
          snippet: string;
          documentId?: string;
          filename?: string;
          address?: string;
        }>;
      };
      assert.equal(parsed.total, 2);
      // Highest score should be the exact-phrase uploaded North SOP -> citation [1]
      assert.equal(parsed.citations[0]!.ref, 1);
      assert.equal(parsed.citations[0]!.source, UPLOADED_KNOWLEDGE_SOURCE);
      assert.equal(parsed.citations[0]!.sourceLabel, 'Knowledge base');
      assert.equal(parsed.citations[0]!.title, 'North Refund SOP');
      assert.equal(parsed.citations[0]!.documentId, northDoc.doc.id);
      assert.equal(parsed.citations[0]!.filename, 'north-refund-sop.md');
      assert.match(parsed.citations[0]!.snippet, /credit memos under \$500/);

      // Declared DB citation -> [2]
      assert.equal(parsed.citations[1]!.ref, 2);
      assert.equal(parsed.citations[1]!.source, 'articles');
      assert.equal(parsed.citations[1]!.address, '/support/kb_article/42');

      // Zero South leakage anywhere in North results!
      assert.ok(!merged.result.includes('OMEGA-777'));
      assert.ok(!merged.result.includes('South Secret'));

      // Verify display citations item carries numbered refs
      const citationsDisplay = merged.display.find((d) => d.type === 'citations');
      assert.ok(citationsDisplay && citationsDisplay.type === 'citations');
      assert.equal(citationsDisplay.items.length, 2);
      assert.equal(citationsDisplay.items[0]!.ref, 1);
      assert.equal(citationsDisplay.items[1]!.ref, 2);

      // 2. Works even when NO declared DB assistant.knowledge exists (uploaded docs only)
      const docsOnly = await searchKnowledge(
        context,
        makeSession({ store, tenantId: 'north', withDeclared: false }),
        { query: 'credit memos under $500', source: UPLOADED_KNOWLEDGE_SOURCE },
        'call-2',
      );
      const docsOnlyParsed = JSON.parse(docsOnly.result) as { total: number; citations: Array<{ ref: number; title: string }> };
      assert.equal(docsOnlyParsed.total, 1);
      assert.equal(docsOnlyParsed.citations[0]!.ref, 1);
      assert.equal(docsOnlyParsed.citations[0]!.title, 'North Refund SOP');

      // 3. Cross-tenant query from North for South's secret returns 0 hits
      const crossTenant = await searchKnowledge(
        context,
        makeSession({ store, tenantId: 'north', withDeclared: false }),
        { query: 'OMEGA-777' },
        'call-3',
      );
      assert.equal((JSON.parse(crossTenant.result) as { total: number }).total, 0);

      // 4. Fails closed if a misconfigured knowledgeScope disagrees with session.owner
      await assert.rejects(
        () =>
          searchKnowledge(
            context,
            makeSession({ store, tenantId: 'north', withDeclared: false, overrideScope: { appId: 'support', tenantId: 'south' } }),
            { query: 'OMEGA-777' },
            'call-4',
          ),
        (err: unknown) => err instanceof ToolRefusal && /does not match/i.test(err.message),
      );
    } finally {
      await store.close?.();
    }
  });
});

/* ------------------------------------------------------------------------- 4. Admin-gated HTTP routes */

describe('Admin-gated Knowledge HTTP routes (/api/tenant/knowledge & /api/assistant/knowledge)', () => {
  test('enforces admin auth, cross-tenant denial, CSRF door protection, security headers, and CRUD lifecycle', async (t) => {
    const store = createSqliteKnowledgeStore({ now: () => FIXED_NOW });
    t.after(() => store.close?.());
    const { port, origin } = await startKnowledgeServer(t, { store });

    assert.equal(isKnowledgeAdmin({ appId: 'helpdesk', roles: ['admin'] }), true);
    assert.equal(isKnowledgeAdmin({ appId: 'helpdesk', roles: ['member'] }), false);
    assert.equal(isKnowledgeAdmin({ appId: 'helpdesk', isAdmin: true }), true);

    const hostHeader = `127.0.0.1:${port}`;

    // 1. Door protection: foreign Host refused 403 on GET
    const foreignHost = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: { host: 'evil.example', 'x-test-session': 'north-admin' },
    });
    assert.equal(foreignHost.status, 403);
    assert.equal(foreignHost.headers['cache-control'], 'no-store');
    assert.equal(foreignHost.headers['x-content-type-options'], 'nosniff');

    // 2. Door protection: foreign Origin refused 403 on POST
    const foreignOrigin = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'POST',
      headers: {
        host: hostHeader,
        origin: 'https://evil.example',
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({ title: 'CSRF', content: 'Bad' }),
    });
    assert.equal(foreignOrigin.status, 403);

    // 3. Door protection: non-JSON content-type refused 403 on POST
    const formPost = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'POST',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/x-www-form-urlencoded',
        'x-test-session': 'north-admin',
      },
      body: 'title=a&content=b',
    });
    assert.equal(formPost.status, 403);

    // 4. Unauthenticated -> 401; non-admin member -> 403; cross-tenant header/query -> 403
    const unauth = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: { host: hostHeader },
    });
    assert.equal(unauth.status, 401);

    const memberRes = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: { host: hostHeader, 'x-test-session': 'north-member' },
    });
    assert.equal(memberRes.status, 403);

    const mismatchHeader = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: {
        host: hostHeader,
        'x-test-session': 'north-admin',
        [TENANT_HTTP_HEADERS.tenant]: 'south',
      },
    });
    assert.equal(mismatchHeader.status, 403);
    assert.equal(mismatchHeader.body.code, 'tenant_mismatch');

    const mismatchQuery = await rawRequest(port, `${TENANT_KNOWLEDGE_BASE_PATH}?tenantId=south`, {
      method: 'GET',
      headers: { host: hostHeader, 'x-test-session': 'north-admin' },
    });
    assert.equal(mismatchQuery.status, 403);
    assert.equal(mismatchQuery.body.code, 'tenant_mismatch');

    // 5. GET empty list + quota
    const initial = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: { host: hostHeader, 'x-test-session': 'north-admin' },
    });
    assert.equal(initial.status, 200);
    assert.equal(initial.headers['cache-control'], 'no-store');
    assert.equal(initial.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(initial.body.documents, []);
    assert.equal((initial.body.quota as { count: number }).count, 0);

    // 6. POST markdown document -> 201
    const createdMd = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'POST',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({
        title: 'Onboarding Playbook',
        filename: '../../ops/.onboarding.md',
        mimeType: 'text/markdown',
        content: '# Onboarding\n\nProvision SSO before granting production database access.',
      }),
    });
    assert.equal(createdMd.status, 201);
    assert.equal(createdMd.body.created, true);
    const mdDoc = createdMd.body.document as { id: string; filename: string; preview: string };
    assert.equal(mdDoc.filename, 'onboarding.md');
    assert.match(mdDoc.preview, /Provision SSO/);

    // 7. POST base64 PDF document -> 201
    const pdfBytes = buildUncompressedPdf(['Security Policy', 'Rotate API keys every 90 days.']);
    const createdPdf = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'POST',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({
        title: 'Security Policy PDF',
        filename: 'security-policy.pdf',
        mimeType: 'application/pdf',
        base64: pdfBytes.toString('base64'),
      }),
    });
    assert.equal(createdPdf.status, 201);
    assert.match((createdPdf.body.document as { preview: string }).preview, /Rotate API keys every 90 days/);

    // 8. POST unsupported binary file -> 422
    const badMime = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'POST',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({
        title: 'Archive',
        filename: 'archive.zip',
        mimeType: 'application/zip',
        base64: Buffer.from('PK\x03\x04fake').toString('base64'),
      }),
    });
    assert.equal(badMime.status, 422);
    assert.equal(badMime.body.code, 'unsupported_media_type');

    // 9. Cross-tenant isolation: South admin lists 0 docs and gets 404 deleting North's doc
    const southList = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: { host: hostHeader, 'x-test-session': 'south-admin' },
    });
    assert.equal(southList.status, 200);
    assert.equal((southList.body.documents as unknown[]).length, 0);

    const southDeleteNorth = await rawRequest(port, `${TENANT_KNOWLEDGE_BASE_PATH}/${encodeURIComponent(mdDoc.id)}`, {
      method: 'DELETE',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/json',
        'x-test-session': 'south-admin',
      },
    });
    assert.equal(southDeleteNorth.status, 404);

    // 10. North admin deletes its own doc -> 200 and quota decrements
    const northDelete = await rawRequest(port, `${TENANT_KNOWLEDGE_BASE_PATH}/${encodeURIComponent(mdDoc.id)}`, {
      method: 'DELETE',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
    });
    assert.equal(northDelete.status, 200);
    assert.equal(northDelete.body.removed, true);
    assert.equal((northDelete.body.quota as { count: number }).count, 1);

    // 11. Unsupported HTTP method -> 405
    const putNotAllowed = await rawRequest(port, TENANT_KNOWLEDGE_BASE_PATH, {
      method: 'PUT',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/json',
        'x-test-session': 'north-admin',
      },
      body: JSON.stringify({}),
    });
    assert.equal(putNotAllowed.status, 405);
  });

  test('supports plain Apps at /api/assistant/knowledge with empty tenantId scope', async (t) => {
    const store = createSqliteKnowledgeStore({ now: () => FIXED_NOW });
    t.after(() => store.close?.());
    const { port, origin } = await startKnowledgeServer(t, {
      store,
      basePath: ASSISTANT_KNOWLEDGE_BASE_PATH,
      requireTenant: false,
    });
    const hostHeader = `127.0.0.1:${port}`;

    // Non-admin viewer -> 403
    const viewerGet = await rawRequest(port, ASSISTANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: { host: hostHeader, 'x-test-session': 'plain-member' },
    });
    assert.equal(viewerGet.status, 403);

    // Admin uploads plain App doc
    const postRes = await rawRequest(port, ASSISTANT_KNOWLEDGE_BASE_PATH, {
      method: 'POST',
      headers: {
        host: hostHeader,
        origin,
        'content-type': 'application/json',
        'x-test-session': 'plain-admin',
      },
      body: JSON.stringify({
        title: 'Company Holiday Schedule',
        content: 'Offices are closed on New Year Day and Thanksgiving.',
      }),
    });
    assert.equal(postRes.status, 201);

    const getRes = await rawRequest(port, ASSISTANT_KNOWLEDGE_BASE_PATH, {
      method: 'GET',
      headers: { host: hostHeader, 'x-test-session': 'plain-admin' },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.appId, 'plain-app');
    assert.equal(getRes.body.tenantId, '');
    assert.equal((getRes.body.documents as Array<{ title: string }>).length, 1);

    // Verify unmatched routes return false directly from handleKnowledgeRequest
    let handledOther = true;
    const srv = createServer(async (req, res) => {
      handledOther = await handleKnowledgeRequest({
        req,
        res,
        bound: { host: '127.0.0.1', port: 0 },
        store,
        basePath: ASSISTANT_KNOWLEDGE_BASE_PATH,
        authenticate: () => null,
      });
      res.writeHead(200).end('ok');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');
    t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    await rawRequest(addr.port, '/api/other');
    assert.equal(handledOther, false);
  });

  test('knowledgeForm() parses cleanly as a table-less dashboard Settings section', () => {
    const parsed = parseAppConfig(
      {
        id: 'knowledge-settings',
        name: 'Knowledge Settings',
        connection: 'main',
        home: 'settings',
        views: {
          settings: {
            kind: 'dashboard',
            label: 'Settings',
            sections: [knowledgeForm('Knowledge base', { width: 'full' })],
          },
        },
      },
      'app.ts',
    );
    const dash = parsed.views.settings;
    assert.ok(dash && 'sections' in dash);
    assert.equal(dash.sections[0]?.kind, 'knowledge');
    assert.equal(dash.sections[0]?.title, 'Knowledge base');
    assert.equal(dash.sections[0]?.width, 'full');
  });
});
