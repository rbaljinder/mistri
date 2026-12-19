/** Built-in SQLite and PostgreSQL RichTextDraftStore persistence, CAS safety, and createRichTextSync integration. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as Y from 'yjs';
import {
  createPostgresRichTextDraftStore,
  createRichTextSync,
  createSqliteRichTextDraftStore,
  type RichTextPgQuery,
} from '../packages/mistri/src/server/commands.js';

function openDoc(base64: string) {
  const doc = new Y.Doc();
  doc.getXmlFragment('body');
  Y.applyUpdate(doc, Buffer.from(base64, 'base64'));
  return doc;
}

function appendBold(base64: string, text: string) {
  const doc = openDoc(base64);
  const vector = Y.encodeStateVector(doc);
  const p = doc.getXmlFragment('body').get(0) as Y.XmlElement;
  const node = new Y.XmlText();
  p.insert(0, [node]);
  node.insert(0, text, { bold: {} });
  return Buffer.from(Y.encodeStateAsUpdate(doc, vector)).toString('base64');
}

function fakePostgresRunner(): RichTextPgQuery & { statements: string[] } {
  const rows = new Map<string, { room: string; version: string; state: Buffer; updated_at: number }>();
  const statements: string[] = [];
  return {
    statements,
    async query(text: string, params: unknown[] = []) {
      statements.push(text.trim());
      if (/^CREATE TABLE IF NOT EXISTS/i.test(text.trim())) return { rows: [], rowCount: 0 };
      if (/^SELECT version, state FROM/i.test(text.trim())) {
        const row = rows.get(String(params[0]));
        return { rows: row ? [{ version: row.version, state: row.state }] : [], rowCount: row ? 1 : 0 };
      }
      if (/^INSERT INTO/i.test(text.trim())) {
        const room = String(params[0]);
        if (rows.has(room)) return { rows: [], rowCount: 0 };
        rows.set(room, { room, version: String(params[1]), state: Buffer.from(params[2] as Uint8Array), updated_at: Number(params[3]) });
        return { rows: [{ room }], rowCount: 1 };
      }
      if (/^UPDATE/i.test(text.trim())) {
        const room = String(params[0]);
        const current = rows.get(room);
        if (!current || current.version !== String(params[4])) return { rows: [], rowCount: 0 };
        rows.set(room, { room, version: String(params[1]), state: Buffer.from(params[2] as Uint8Array), updated_at: Number(params[3]) });
        return { rows: [{ room }], rowCount: 1 };
      }
      if (/^DELETE FROM/i.test(text.trim())) {
        const room = String(params[0]);
        const existed = rows.delete(room);
        return { rows: existed ? [{ room }] : [], rowCount: existed ? 1 : 0 };
      }
      throw new Error(`Unexpected SQL: ${text}`);
    },
  };
}

test('createSqliteRichTextDraftStore persists Yjs drafts across reopen, enforces CAS, and deletes cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-richtext-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'drafts.db');

  const store = createSqliteRichTextDraftStore(dbPath);
  const sync = createRichTextSync(store);
  const post = (body: object, account = 'a') => {
    const req = new Request('https://example.test/drafts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return sync({ req, signal: req.signal, actor: { signedIn: true, account, roles: [] } }, { room: 'tenant-1/doc-9', name: account });
  };

  const first = await (await post({ client: 1 })).json();
  const second = await (await post({ client: 2 }, 'b')).json();
  assert.equal(first.version, second.version);

  const [r1, r2] = await Promise.all([
    post({ client: 1, scope: first.scope, version: first.version, delta: appendBold(first.state, 'Alpha') }, 'a'),
    post({ client: 2, scope: second.scope, version: second.version, delta: appendBold(second.state, 'Beta') }, 'b'),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  await store.close();

  // Reopen the SQLite file in a fresh store and confirm both merged edits survived.
  const reopened = createSqliteRichTextDraftStore(dbPath);
  t.after(() => reopened.close());
  const draft = await reopened.read('tenant-1/doc-9');
  assert.ok(draft);
  const xml = openDoc(Buffer.from(draft.state).toString('base64')).getXmlFragment('body').toString();
  assert.match(xml, /Alpha/);
  assert.match(xml, /Beta/);

  // Compare-and-set rejects stale expected version and insert-if-absent when room exists.
  assert.equal(await reopened.compareAndSet('tenant-1/doc-9', null, { version: 'v0', state: new Uint8Array([1]) }), false);
  assert.equal(await reopened.compareAndSet('tenant-1/doc-9', 'wrong', { version: 'v2', state: new Uint8Array([2]) }), false);
  assert.equal(await reopened.compareAndSet('tenant-1/doc-9', draft.version, { version: 'v2', state: new Uint8Array([3, 4]) }), true);
  const updated = await reopened.read('tenant-1/doc-9');
  assert.equal(updated?.version, 'v2');
  assert.deepEqual([...updated!.state], [3, 4]);

  assert.equal(await reopened.delete('tenant-1/doc-9'), true);
  assert.equal(await reopened.delete('tenant-1/doc-9'), false);
  assert.equal(await reopened.read('tenant-1/doc-9'), undefined);
});

test('createPostgresRichTextDraftStore auto-migrates once, enforces optimistic CAS, and rejects unsafe identifiers', async () => {
  const pg = fakePostgresRunner();
  const store = createPostgresRichTextDraftStore(pg, { schema: 'app', table: 'rich_drafts' });

  assert.equal(await store.read('room/1'), undefined);
  assert.equal(
    pg.statements.filter((s) => s.startsWith('CREATE TABLE IF NOT EXISTS "app"."rich_drafts"')).length,
    1,
    'table migration runs lazily once',
  );

  const inserted = await store.compareAndSet('room/1', null, { version: 'v1', state: new Uint8Array([9, 8, 7]) });
  assert.equal(inserted, true);
  assert.equal(await store.compareAndSet('room/1', null, { version: 'v2', state: new Uint8Array([1]) }), false);
  assert.equal(await store.compareAndSet('room/1', 'stale', { version: 'v2', state: new Uint8Array([1]) }), false);
  assert.equal(await store.compareAndSet('room/1', 'v1', { version: 'v2', state: new Uint8Array([6, 5]) }), true);

  const saved = await store.read('room/1');
  assert.equal(saved?.version, 'v2');
  assert.deepEqual([...saved!.state], [6, 5]);
  assert.equal(await store.delete('room/1'), true);
  assert.equal(await store.read('room/1'), undefined);

  assert.throws(() => createSqliteRichTextDraftStore(':memory:', { table: 'bad; DROP TABLE x' }), RangeError);
  assert.throws(() => createPostgresRichTextDraftStore(pg, { schema: 'bad-schema' }), RangeError);
});
