/**
 * Wave 4 (v1.11.0) — Multimodal Assistant Attachments & USD Spend Guardrails:
 * - Attachment validation & magic-byte sniffing (PNG, JPEG, WEBP, GIF, PDF pass;
 *   SVG, HTML, executables, spoofed magic bytes, oversize, path-traversal/NUL filenames,
 *   and over-count rejected with 400).
 * - Anthropic, OpenAI, and Google Gemini request payload builders for image + PDF blocks.
 * - End-to-end HTTP scripted assistant turn receiving attachments and storing compact
 *   metadata (`name`, `mediaType`, `sizeBytes`) without raw base64 bloat.
 * - Daily USD spend guardrails (`usdPerPersonPerDay`, `usdPerTenantPerDay`, `usdPerDay`)
 *   enforced before model calls and surfaced in `/api/tenant/usage` (`aiBudget`) and
 *   Console Agents (`spend.dailyBudget`).
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test, type TestContext } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { createApp } from './support/createApp.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { ASSISTANT_TABLES } from '../packages/mistri/src/adapters/assistant/assistantStore.js';
import { openSqliteAssistant, provisionSqliteAssistant } from '../packages/mistri/src/adapters/assistant/sqliteAssistant.js';
import {
  attachmentBlocksOf,
  sniffAssistantAttachment,
  validateAssistantAttachments,
} from '../packages/mistri/src/server/assistant/assistantAttachments.js';
import {
  anthropicBody,
  setAssistantModel,
  type AssistantModel,
  type ModelRequest,
  type ModelUsage,
} from '../packages/mistri/src/server/assistant/assistantModel.js';
import { openaiBody } from '../packages/mistri/src/server/assistant/assistantOpenAI.js';
import { googleBody } from '../packages/mistri/src/server/assistant/assistantGoogle.js';
import { scriptedModel, type AssistantScript } from '../packages/mistri/src/server/assistant/assistantScripted.js';
import { continueTurn } from '../packages/mistri/src/server/assistant/assistantTurn.js';
import {
  createTenantAuthUsageHandler,
  TENANT_USAGE_PATH,
  type TenantUsageSnapshot,
} from '../packages/mistri/src/server/tenant/tenantAuthHttpUsage.js';
import { createConsoleAgentsProvider } from '../packages/mistri/src/server/console/agents.js';
import { createAiUsageTracker } from '../packages/mistri/src/server/agents/aiUsage.js';
import { TENANT_HTTP_HEADERS } from '../packages/mistri/src/shared/tenantContext.js';
import type { VerifiedSessionInstance } from '../packages/mistri/src/server/auth/auth.js';

// Minimal valid magic-byte buffers for each allowed multimodal format.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP_BYTES = Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8 ', 'latin1');
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'latin1');
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
const HTML_BYTES = Buffer.from('<!doctype html><html><body>hi</body></html>', 'utf8');

const attachmentOf = <M extends string>(name: string, mediaType: M, bytes: Buffer) => ({
  name,
  mediaType,
  dataBase64: bytes.toString('base64'),
  sizeBytes: bytes.length,
});

after(() => setAssistantModel(undefined));

describe('DSL parsing for attachments & USD spend limits', () => {
  test('parses assistant.attachments and USD daily limits and rejects unsafe declarations', () => {
    const base = {
      id: 'wave4-dsl',
      name: 'Wave 4 DSL',
      resources: { lead: {} },
      views: { leads: { kind: 'list', from: 'lead' } },
      home: 'leads',
    };

    const enabled = parseAppConfig(
      {
        ...base,
        assistant: {
          attachments: true,
          limits: {
            usdPerPersonPerDay: 2.5,
            usdPerTenantPerDay: 25,
            usdPerDay: 100,
          },
        },
      },
      'wave4-dsl.app.json',
    );
    assert.deepEqual(enabled.assistant?.attachments, {
      maxFiles: 4,
      maxBytesPerFile: 5 * 1024 * 1024,
      accept: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'],
    });
    assert.equal(enabled.assistant?.limits.usdPerPersonPerDay, 2.5);
    assert.equal(enabled.assistant?.limits.usdPerTenantPerDay, 25);
    assert.equal(enabled.assistant?.limits.usdPerDay, 100);

    const custom = parseAppConfig(
      {
        ...base,
        assistant: {
          attachments: { maxFiles: 2, maxBytesPerFile: 2048, accept: ['image/png', 'application/pdf'] },
        },
      },
      'wave4-dsl.app.json',
    );
    assert.deepEqual(custom.assistant?.attachments, {
      maxFiles: 2,
      maxBytesPerFile: 2048,
      accept: ['image/png', 'application/pdf'],
    });

    assert.throws(
      () => parseAppConfig({ ...base, assistant: { attachments: { accept: ['image/svg+xml'] } } }, 'wave4-dsl.app.json'),
      /allowed MIME types/i,
    );
    assert.throws(
      () => parseAppConfig({ ...base, assistant: { limits: { usdPerPersonPerDay: 0 } } }, 'wave4-dsl.app.json'),
      /positive number of US dollars/i,
    );
    assert.throws(
      () => parseAppConfig({ ...base, assistant: { limits: { usdPerDay: -5 } } }, 'wave4-dsl.app.json'),
      /positive number of US dollars/i,
    );
  });
});

describe('Attachment validation & magic-byte sniffing', () => {
  const defaultCfg = {
    maxFiles: 4,
    maxBytesPerFile: 1024,
    accept: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'] as const,
  };

  test('accepts valid PNG, JPEG, WEBP, GIF, and PDF attachments and sanitizes benign directory/leading-dot names', () => {
    assert.equal(sniffAssistantAttachment(PNG_BYTES), 'image/png');
    assert.equal(sniffAssistantAttachment(JPEG_BYTES), 'image/jpeg');
    assert.equal(sniffAssistantAttachment(WEBP_BYTES), 'image/webp');
    assert.equal(sniffAssistantAttachment(GIF_BYTES), 'image/gif');
    assert.equal(sniffAssistantAttachment(PDF_BYTES), 'application/pdf');
    assert.equal(sniffAssistantAttachment(SVG_BYTES), undefined);
    assert.equal(sniffAssistantAttachment(HTML_BYTES), undefined);

    const validated = validateAssistantAttachments(
      [
        attachmentOf('uploads/receipt.png', 'image/png', PNG_BYTES),
        attachmentOf('.scan.jpg', 'image/jpeg', JPEG_BYTES),
        attachmentOf('banner.webp', 'image/webp', WEBP_BYTES),
        attachmentOf('statement.pdf', 'application/pdf', PDF_BYTES),
      ],
      defaultCfg,
    );
    assert.equal(validated.length, 4);
    assert.equal(validated[0]!.name, 'receipt.png');
    assert.equal(validated[1]!.name, 'scan.jpg');
    assert.equal(validated[2]!.mediaType, 'image/webp');
    assert.equal(validated[3]!.mediaType, 'application/pdf');

    const gifOnly = validateAssistantAttachments([attachmentOf('anim.gif', 'image/gif', GIF_BYTES)], defaultCfg);
    assert.equal(gifOnly[0]!.mediaType, 'image/gif');
  });

  test('rejects SVG, HTML, spoofed magic bytes, oversize, path-traversal/NUL filenames, and over-count with 400', () => {
    const expect400 = (fn: () => unknown, pattern: RegExp) => {
      assert.throws(fn, (err: unknown) => {
        assert.equal((err as { status?: number }).status, 400);
        assert.match((err as Error).message, pattern);
        return true;
      });
    };

    // Disabled config
    expect400(() => validateAssistantAttachments([attachmentOf('a.png', 'image/png', PNG_BYTES)], undefined), /not enabled/i);

    // Disallowed MIME types (SVG, HTML, executables)
    expect400(() => validateAssistantAttachments([attachmentOf('x.svg', 'image/svg+xml', SVG_BYTES)], defaultCfg), /not allowed/i);
    expect400(() => validateAssistantAttachments([attachmentOf('x.html', 'text/html', HTML_BYTES)], defaultCfg), /not allowed/i);
    expect400(
      () => validateAssistantAttachments([attachmentOf('x.exe', 'application/x-msdownload', Buffer.from('MZ1234'))], defaultCfg),
      /not allowed/i,
    );

    // Spoofed magic bytes
    expect400(() => validateAssistantAttachments([attachmentOf('fake.png', 'image/png', HTML_BYTES)], defaultCfg), /does not match/i);
    expect400(() => validateAssistantAttachments([attachmentOf('fake.pdf', 'application/pdf', PNG_BYTES)], defaultCfg), /does not match/i);

    // Invalid base64
    expect400(
      () =>
        validateAssistantAttachments(
          [{ name: 'bad.png', mediaType: 'image/png', dataBase64: '!!!not-base64!!!', sizeBytes: 12 }],
          defaultCfg,
        ),
      /valid base64/i,
    );

    // Oversize
    const bigPng = Buffer.concat([PNG_BYTES, Buffer.alloc(2000, 0x41)]);
    expect400(() => validateAssistantAttachments([attachmentOf('huge.png', 'image/png', bigPng)], defaultCfg), /maximum size/i);

    // Path traversal & NUL bytes
    expect400(
      () => validateAssistantAttachments([attachmentOf('../../etc/passwd.png', 'image/png', PNG_BYTES)], defaultCfg),
      /path traversal/i,
    );
    expect400(
      () => validateAssistantAttachments([attachmentOf('..\\secret.pdf', 'application/pdf', PDF_BYTES)], defaultCfg),
      /path traversal/i,
    );
    expect400(() => validateAssistantAttachments([attachmentOf('evil.png\0.html', 'image/png', PNG_BYTES)], defaultCfg), /NUL/i);

    // Over-count (> maxFiles)
    expect400(
      () =>
        validateAssistantAttachments(
          [
            attachmentOf('1.png', 'image/png', PNG_BYTES),
            attachmentOf('2.png', 'image/png', PNG_BYTES),
            attachmentOf('3.png', 'image/png', PNG_BYTES),
            attachmentOf('4.png', 'image/png', PNG_BYTES),
            attachmentOf('5.png', 'image/png', PNG_BYTES),
          ],
          defaultCfg,
        ),
      /At most 4 attachments/i,
    );
  });
});

describe('Provider payload formatting for image & PDF attachments', () => {
  const imageAtt = attachmentOf('chart.png', 'image/png', PNG_BYTES);
  const pdfAtt = attachmentOf('invoice.pdf', 'application/pdf', PDF_BYTES);
  const baseRequest: ModelRequest = {
    model: 'claude-sonnet-5-5',
    system: 'Be helpful.',
    tools: [],
    maxTokens: 1024,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Inspect these files.' }, ...attachmentBlocksOf([imageAtt, pdfAtt])],
      },
    ],
  };

  test('Anthropic body formats image and PDF document base64 content blocks cleanly without extra fields', () => {
    const body = anthropicBody(baseRequest);
    const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.equal(messages.length, 1);
    const blocks = messages[0]!.content;
    assert.equal(blocks.length, 3);
    assert.deepEqual(blocks[0], { type: 'text', text: 'Inspect these files.' });
    assert.deepEqual(blocks[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_BYTES.toString('base64') },
    });
    assert.deepEqual(blocks[2], {
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: PDF_BYTES.toString('base64') },
      cache_control: { type: 'ephemeral' },
    });
    assert.equal('name' in blocks[1]!, false);
    assert.equal('sizeBytes' in blocks[1]!, false);
  });

  test('OpenAI body formats image_url data URL block and PDF file input block', () => {
    const body = openaiBody({ ...baseRequest, model: 'gpt-4.1' });
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    assert.equal(messages.length, 2);
    const userContent = messages[1]!.content as Array<Record<string, unknown>>;
    assert.equal(userContent.length, 3);
    assert.deepEqual(userContent[0], { type: 'text', text: 'Inspect these files.' });
    assert.deepEqual(userContent[1], {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${PNG_BYTES.toString('base64')}` },
    });
    assert.deepEqual(userContent[2], {
      type: 'file',
      file: { filename: 'invoice.pdf', file_data: `data:application/pdf;base64,${PDF_BYTES.toString('base64')}` },
    });
  });

  test('Google Gemini body formats image and PDF blocks as inlineData parts', () => {
    const body = googleBody({ ...baseRequest, model: 'gemini-2.5-flash' });
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    assert.equal(contents.length, 1);
    const parts = contents[0]!.parts;
    assert.equal(parts.length, 3);
    assert.deepEqual(parts[0], { text: 'Inspect these files.' });
    assert.deepEqual(parts[1], {
      inlineData: { mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
    });
    assert.deepEqual(parts[2], {
      inlineData: { mimeType: 'application/pdf', data: PDF_BYTES.toString('base64') },
    });
  });
});

interface HttpFixture {
  as(person: 'ann' | 'bob'): void;
  turn(
    body: Record<string, unknown>,
  ): Promise<{ status: number; events: Array<{ event: string; data: Record<string, unknown> }>; body?: Record<string, unknown> }>;
  get(path: string): Promise<{ status: number; body: Record<string, unknown> }>;
  db: DatabaseSync;
  dbPath: string;
}

async function withAssistantHttpFixture(
  t: TestContext,
  options: {
    assistant: Record<string, unknown>;
    model: AssistantModel;
  },
): Promise<HttpFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-wave4-v111-'));
  const dbPath = join(dir, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE person (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
    INSERT INTO person VALUES (1, 'Ann', 'ann@example.test'), (2, 'Bob', 'bob@example.test');
    CREATE TABLE ticket (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
    INSERT INTO ticket VALUES (1, 'Broken invoice');
  `);
  provisionSqliteAssistant(dbPath);

  const registry = new Registry();
  registry.add({ id: 'wave4-db', name: 'Wave4', url: dbPath, source: 'config', writable: true });
  const appId = 'wave4-app';
  const def = parseAppConfig(
    {
      id: appId,
      name: 'Wave 4 App',
      connection: 'wave4-db',
      resources: { person: {}, ticket: {} },
      auth: {
        me: { from: 'person', column: 'email' },
        roles: { rep: { read: ['person', 'ticket'] } },
      },
      views: { tickets: { kind: 'list', from: 'ticket' } },
      home: 'tickets',
      assistant: options.assistant,
    },
    'wave4-app.json',
  );

  setAssistantModel(() => options.model);
  const people = {
    ann: { id: 'acct-ann', who: 'ann@example.test', role: 'rep' },
    bob: { id: 'acct-bob', who: 'bob@example.test', role: 'rep' },
  };
  let who: 'ann' | 'bob' = 'ann';
  const host: AppHost = {
    app: { path: 'wave4-fixture.ts', app: def, pages: [], sources: {} },
    pages: [],
    auth: {
      spec: def.auth!,
      store: 'not-used',
      handler: async () => {},
      close: async () => {},
      session: async () => ({ ...people[who] }),
    },
  };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages: [] });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  bound.port = port;
  const origin = `http://127.0.0.1:${port}`;

  t.after(async () => {
    setAssistantModel(undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    as(person) {
      who = person;
    },
    db,
    dbPath,
    async get(path) {
      const res = await fetch(`${origin}${path}`);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async turn(body) {
      const res = await fetch(`${origin}/api/assistant/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app: appId, ...body }),
      });
      const ct = res.headers.get('content-type') ?? '';
      if (!ct.includes('text/event-stream')) {
        return { status: res.status, events: [], body: (await res.json()) as Record<string, unknown> };
      }
      const raw = await res.text();
      const events: Array<{ event: string; data: Record<string, unknown> }> = [];
      for (const frame of raw.split('\n\n').filter(Boolean)) {
        let ev = 'message';
        const dataLines: string[] = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) events.push({ event: ev, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
      }
      return { status: res.status, events };
    },
  };
}

describe('End-to-end scripted turn with multimodal attachments', () => {
  test('delivers attachments to scripted model, rejects bad attachments with 400, and persists metadata without base64 bloat', async (t) => {
    const receivedAttachments: Array<readonly { name: string; mediaType: string; sizeBytes: number }[]> = [];
    const script: AssistantScript = {
      turns: [
        {
          when: 'review',
          whenAttachment: 'invoice\\.pdf',
          steps: [{ text: 'Received: $attachments.' }],
        },
      ],
      otherwise: 'No match.',
    };
    const model = scriptedModel(script, {
      onRequest: (_req, atts) => {
        receivedAttachments.push(atts.map(({ name, mediaType, sizeBytes }) => ({ name, mediaType, sizeBytes })));
      },
    });

    const f = await withAssistantHttpFixture(t, {
      assistant: { attachments: { maxFiles: 2, maxBytesPerFile: 4096 } },
      model,
    });

    // Reject spoofed/path-traversal over HTTP with 400
    const badMime = await f.turn({
      text: 'review',
      attachments: [attachmentOf('evil.svg', 'image/svg+xml', SVG_BYTES)],
    });
    assert.equal(badMime.status, 400);

    const badTraversal = await f.turn({
      text: 'review',
      attachments: [attachmentOf('../../etc/passwd.png', 'image/png', PNG_BYTES)],
    });
    assert.equal(badTraversal.status, 400);

    // Valid PNG + PDF turn succeeds
    const ok = await f.turn({
      text: 'Please review these files',
      attachments: [attachmentOf('folder/receipt.png', 'image/png', PNG_BYTES), attachmentOf('invoice.pdf', 'application/pdf', PDF_BYTES)],
    });
    assert.equal(ok.status, 200);
    const spoken = ok.events
      .filter((e) => e.event === 'text')
      .map((e) => String(e.data.delta ?? ''))
      .join('');
    assert.match(spoken, /receipt\.png \(image\/png\)/);
    assert.match(spoken, /invoice\.pdf \(application\/pdf\)/);
    assert.equal(receivedAttachments.length, 1);
    assert.deepEqual(receivedAttachments[0], [
      { name: 'receipt.png', mediaType: 'image/png', sizeBytes: PNG_BYTES.length },
      { name: 'invoice.pdf', mediaType: 'application/pdf', sizeBytes: PDF_BYTES.length },
    ]);

    // Verify stored event metadata has NO raw base64 bytes
    const convId = String(ok.events.find((e) => e.event === 'conversation')?.data.id ?? '');
    assert.ok(convId);
    const rawEvents = f.db
      .prepare(`SELECT kind, body_json FROM "${ASSISTANT_TABLES.event}" WHERE conversation = ? ORDER BY seq`)
      .all(convId) as Array<{ kind: string; body_json: string }>;
    const personRow = rawEvents.find((row) => row.kind === 'person');
    assert.ok(personRow);
    assert.equal(personRow.body_json.includes(PNG_BYTES.toString('base64')), false);
    assert.equal(personRow.body_json.includes(PDF_BYTES.toString('base64')), false);
    assert.equal(personRow.body_json.includes('dataBase64'), false);
    const parsedPerson = JSON.parse(personRow.body_json) as { attachments?: unknown };
    assert.deepEqual(parsedPerson.attachments, [
      { name: 'receipt.png', mediaType: 'image/png', sizeBytes: PNG_BYTES.length },
      { name: 'invoice.pdf', mediaType: 'application/pdf', sizeBytes: PDF_BYTES.length },
    ]);

    // Reopening conversation surfaces attachment metadata cleanly
    const reopened = await f.get(`/api/assistant/conversation?app=wave4-app&id=${encodeURIComponent(convId)}`);
    assert.equal(reopened.status, 200);
    const items = reopened.body.items as Array<{ type: string; attachments?: unknown }>;
    assert.deepEqual(items[0]?.attachments, [
      { name: 'receipt.png', mediaType: 'image/png', sizeBytes: PNG_BYTES.length },
      { name: 'invoice.pdf', mediaType: 'application/pdf', sizeBytes: PDF_BYTES.length },
    ]);
  });
});

describe('USD daily spend guardrails & usage reporting', () => {
  function fixedCostModel(usage: ModelUsage): AssistantModel {
    const inner = scriptedModel({ turns: [{ when: '.*', steps: [{ text: 'Budget reply.' }] }] });
    return {
      async stream(request, sink, signal) {
        const reply = await inner.stream(request, sink, signal);
        return { ...reply, usage };
      },
    };
  }

  test('enforces usdPerPersonPerDay and usdPerDay caps and records cost_micros in __mistri_ai_usage', async (t) => {
    // claude-sonnet-5-5 rates: $3 / 1M input, $15 / 1M output -> 100k input + 20k output = $0.30 + $0.30 = $0.60 per call
    const model = fixedCostModel({ input: 100_000, output: 20_000, cacheRead: 0, cacheWrite: 0 });
    const f = await withAssistantHttpFixture(t, {
      assistant: {
        model: 'claude-sonnet-5-5',
        limits: {
          tokensPerPersonPerDay: 10_000_000,
          usdPerPersonPerDay: 0.5,
          usdPerDay: 1.0,
        },
      },
      model,
    });

    // Ann's first turn succeeds ($0.60 recorded -> crosses $0.50 person cap)
    f.as('ann');
    const first = await f.turn({ text: 'First turn' });
    assert.equal(first.status, 200);
    assert.equal(
      first.events.some((e) => e.event === 'text'),
      true,
    );

    // Ann's second turn is refused by usdPerPersonPerDay
    const second = await f.turn({ text: 'Second turn' });
    assert.equal(second.status, 200);
    const annNote = second.events.find((e) => e.event === 'note');
    assert.match(String(annNote?.data.text ?? ''), /daily assistant spend limit \(\$0\.50\)/i);

    // Bob can still run once ($0.60 -> total App spend = $1.20 >= $1.00 usdPerDay)
    f.as('bob');
    const bobFirst = await f.turn({ text: 'Bob turn' });
    assert.equal(bobFirst.status, 200);
    assert.equal(
      bobFirst.events.some((e) => e.event === 'text'),
      true,
    );

    // Next turn hits App-wide usdPerDay (or person cap) — verify App-wide cap via fresh person in same DB
    const store = openSqliteAssistant(f.dbPath);
    t.after(() => store.close());
    const today = new Date().toISOString().slice(0, 10);
    const spentTotals = await store.spent({ app: 'wave4-app', tenant: '', account: 'acct-carol' }, today);
    assert.equal(spentTotals.appUsd, 1.2);
    assert.equal(spentTotals.personUsd, 0);

    const appRefusedNotes: string[] = [];
    const conv = await store.create({ app: 'wave4-app', tenant: '', account: 'acct-carol' }, 'Carol', new Date().toISOString());
    await store.append(
      { app: 'wave4-app', tenant: '', account: 'acct-carol' },
      conv.id,
      [{ kind: 'person', body: { text: 'Hello' } }],
      'idle',
      new Date().toISOString(),
    );
    await continueTurn({
      store,
      owner: { app: 'wave4-app', tenant: '', account: 'acct-carol' },
      conversation: conv.id,
      model,
      assistant: parseAppConfig(
        {
          id: 'wave4-app',
          name: 'Wave 4 App',
          resources: { ticket: {} },
          views: { tickets: { kind: 'list', from: 'ticket' } },
          home: 'tickets',
          assistant: { model: 'claude-sonnet-5-5', limits: { usdPerDay: 1.0 } },
        },
        'wave4-app.json',
      ).assistant!,
      system: 'Help',
      tools: [],
      session: {
        loop: async () => undefined,
        app: 'wave4-app',
        payload: { id: 'wave4-app', name: 'Wave 4 App', views: {}, nav: [], resources: {}, ui: {} },
        assistant: parseAppConfig(
          {
            id: 'wave4-app',
            name: 'Wave 4 App',
            resources: { ticket: {} },
            views: { tickets: { kind: 'list', from: 'ticket' } },
            home: 'tickets',
            assistant: { model: 'claude-sonnet-5-5', limits: { usdPerDay: 1.0 } },
          },
          'wave4-app.json',
        ).assistant!,
        catalog: { app: 'Wave 4 App', resources: [], views: [] },
        signal: new AbortController().signal,
      },
      emit: (ev, data) => {
        if (ev === 'note') appRefusedNotes.push(String((data as { text?: string }).text ?? ''));
      },
    });
    assert.match(appRefusedNotes[0] ?? '', /The App's assistant has reached its daily spend limit \(\$1\.00\)/i);
  });

  test('enforces usdPerTenantPerDay across accounts in the same tenant without blocking other tenants', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-wave4-tenant-usd-'));
    const dbPath = join(dir, 'tenant.db');
    new DatabaseSync(dbPath).close();
    provisionSqliteAssistant(dbPath);
    const store = openSqliteAssistant(dbPath);
    t.after(async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const appDef = parseAppConfig(
      {
        id: 'tenant-usd-app',
        name: 'Tenant USD',
        resources: { item: {} },
        views: { items: { kind: 'list', from: 'item' } },
        home: 'items',
        assistant: {
          model: 'claude-sonnet-5-5',
          limits: { tokensPerPersonPerDay: 10_000_000, usdPerTenantPerDay: 0.5 },
        },
      },
      'tenant-usd-app.json',
    );
    const assistant = appDef.assistant!;
    const model = fixedCostModel({ input: 100_000, output: 20_000, cacheRead: 0, cacheWrite: 0 }); // $0.60

    const runOne = async (tenant: string, account: string, compact = false) => {
      const owner = { app: appDef.id, tenant, account };
      const conv = await store.create(owner, 'Turn', new Date().toISOString());
      if (compact)
        await store.append(owner, conv.id, [{ kind: 'person', body: { text: 'Earlier message' } }], 'idle', new Date().toISOString());
      await store.append(owner, conv.id, [{ kind: 'person', body: { text: 'Hi' } }], 'idle', new Date().toISOString());
      const events: Array<{ ev: string; data: unknown }> = [];
      await continueTurn({
        store,
        owner,
        ...(compact ? { compactAt: 1 } : {}),
        conversation: conv.id,
        model,
        assistant,
        system: 'Help',
        tools: [],
        session: {
          loop: async () => undefined,
          app: appDef.id,
          payload: { id: appDef.id, name: appDef.name, views: {}, nav: [], resources: {}, ui: {} },
          assistant,
          catalog: { app: appDef.name, resources: [], views: [] },
          signal: new AbortController().signal,
        },
        emit: (ev, data) => events.push({ ev, data }),
      });
      return events;
    };

    // Summarising the conversation is a billable model call. It uses up this tenant's daily allowance.
    const compacted = await runOne('west', 'acct-4', true);
    const totals = await store.spent({ app: appDef.id, tenant: 'west', account: 'acct-4' }, new Date().toISOString().slice(0, 10));
    assert.equal(totals.tenantUsd, 0.6);
    assert.equal(
      compacted.some((event) => event.ev === 'text'),
      false,
    );
    assert.match(JSON.stringify(compacted), /daily spend limit/);

    // Account 1 in tenant "north" spends $0.60
    const ev1 = await runOne('north', 'acct-1');
    assert.equal(
      ev1.some((e) => e.ev === 'text'),
      true,
    );

    // Account 2 in tenant "north" is blocked by usdPerTenantPerDay
    const ev2 = await runOne('north', 'acct-2');
    const note2 = ev2.find((e) => e.ev === 'note')?.data as { text?: string } | undefined;
    assert.match(note2?.text ?? '', /customer's assistant has reached its daily spend limit \(\$0\.50\)/i);

    // Account 3 in tenant "south" is unaffected
    const ev3 = await runOne('south', 'acct-3');
    assert.equal(
      ev3.some((e) => e.ev === 'text'),
      true,
    );
  });

  test('reports aiBudget in GET /api/tenant/usage and dailyBudget in Console Agents spend summary', async (t) => {
    const fixedNow = Date.UTC(2026, 11, 11, 18, 0, 0);
    const session = {
      identity: { id: 'acct-admin', who: 'admin@example.test', emailVerified: true },
      expiresAt: fixedNow + 60_000,
    } as unknown as VerifiedSessionInstance;

    const { usageHandler } = createTenantAuthUsageHandler({
      now: () => fixedNow,
      usageConfig: {
        plan: { id: 'pro', name: 'Pro', status: 'active' },
        readAiBudget: async (tenantId) => ({
          spentUsdToday: tenantId === 'north' ? 12.5 : 3.25,
          limitUsdPerDay: 10,
        }),
      },
      verify: async (req: IncomingMessage) => (req.headers['x-test-session'] === 'admin' ? session : null),
      memberOf: async (_accountId, tenantId) => ({
        tenantId,
        membershipId: 'm1',
        membershipVersion: '1',
        roles: ['admin'],
      }),
    });
    assert.ok(usageHandler);
    const server: Server = createServer(async (req, res) => {
      const handled = await usageHandler(req, res);
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}${TENANT_USAGE_PATH}`, {
      headers: { 'x-test-session': 'admin', [TENANT_HTTP_HEADERS.tenant]: 'north' },
    });
    assert.equal(res.status, 200);
    const snap = (await res.json()) as TenantUsageSnapshot;
    assert.deepEqual(snap.aiBudget, {
      spentUsdToday: 12.5,
      limitUsdPerDay: 10,
      percentUsed: 100,
      exceeded: true,
    });

    // Console Agents provider exposes dailyBudget alongside spend summary
    const appDef = parseAppConfig(
      {
        id: 'ops-app',
        name: 'Ops App',
        resources: { job: {} },
        views: { jobs: { kind: 'list', from: 'job' } },
        home: 'jobs',
        assistant: {
          limits: { usdPerDay: 1.0 },
        },
      },
      'ops-app.json',
    );
    const tracker = createAiUsageTracker();
    tracker.record({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      inputTokens: 200_000,
      outputTokens: 20_000,
      tenantId: 'acme',
    }); // $0.60 + $0.30 = $0.90 -> 90% warning
    const provider = createConsoleAgentsProvider({
      app: () => appDef,
      usage: () => tracker.records(),
    });
    const spend = await provider.spend!();
    assert.ok(spend.dailyBudget);
    assert.equal(spend.dailyBudget.limitUsdPerDay, 1.0);
    assert.equal(spend.dailyBudget.spentUsdToday, 0.9);
    assert.equal(spend.dailyBudget.percentUsed, 90);
    assert.equal(spend.dailyBudget.status, 'warning');
  });
});
