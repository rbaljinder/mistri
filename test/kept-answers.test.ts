/**
 * A finished answer that is kept (server/http/keptAnswers.ts) is the answer
 * the server would work out now, for the person asking: never another
 * person's, never yesterday's, never one from before a commit. Each question
 * here is asked often enough to be kept, and what follows must be fresh.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import type { Identity } from '../packages/mistri/src/server/auth/auth.js';
import { sayRead, sayUnkept, type ReadOwner } from '../packages/engine/src/adapters/readWitness.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { keptAnswer, keptAnswerCount, witnessed } from '../packages/engine/src/server/http/keptAnswers.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { noteRead } from '../packages/engine/src/shared/query.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import { closeAllReadAuditOutboxes } from '../packages/mistri/src/adapters/readAudit/outbox.js';
import { createApp } from './support/createApp.js';

/** A database that says which state it is in. */
function database(): ReadOwner & { commit(): void; read(): void } {
  let state = {};
  return {
    commit: () => void (state = {}),
    read() {
      sayRead(this, state);
    },
    stillStands: (seen) => seen === state,
  };
}

/** A question asked of `work` under `scope`, with how often it was worked out. */
function question(work: () => unknown, owners: object[] = [{}, {}]) {
  let worked = 0;
  const asked = { now: new Date(2026, 6, 15, 12) };
  const headers = new Map<string, string>();
  const res = {
    headersSent: false,
    setHeader: (name: string, value: string) => void headers.set(name, value),
    getHeader: (name: string) => headers.get(name),
  } as unknown as ServerResponse;
  const ask = async (said: string[] = [], body: Record<string, unknown> = { q: 'item' }) => {
    headers.clear();
    const answer = await keptAnswer(
      { owners, said },
      { path: '/api/run', body, now: () => asked.now, res, headers: ['mistri-reads'] },
      async () => {
        worked++;
        res.setHeader('mistri-reads', 'item');
        return { status: 200, body: (await work()) ?? { rows: [worked] } };
      },
    );
    return { body: answer!.body as Record<string, unknown>, reads: headers.get('mistri-reads') };
  };
  return { ask, asked, worked: () => worked };
}

test('an answer is worked out twice, then kept with its headers until its database changes', async () => {
  const db = database();
  const { ask, worked } = question(() => db.read());
  for (let i = 0; i < 6; i++) assert.equal((await ask()).reads, 'item');
  assert.equal(worked(), 2);
  assert.deepEqual((await ask()).body, { rows: [2] });
  db.commit();
  assert.deepEqual((await ask()).body, { rows: [3] });
});

test('an answer read from two databases falls with either', async () => {
  const [one, two] = [database(), database()];
  const { ask, worked } = question(() => {
    one.read();
    two.read();
  });
  for (let i = 0; i < 4; i++) await ask();
  assert.equal(worked(), 2);
  two.commit();
  await ask();
  assert.equal(worked(), 3);
  one.commit();
  await ask();
  assert.equal(worked(), 4);
});

test('another reader, catalog, role or question is another answer', async () => {
  const db = database();
  const [grant, catalog] = [{}, {}];
  const first = question(() => db.read(), [grant, catalog]);
  for (let i = 0; i < 3; i++) await first.ask(['member']);
  assert.equal(first.worked(), 2);
  await first.ask(['admin']);
  assert.equal(first.worked(), 3, 'the role');
  await first.ask(['member'], { q: 'item closed' });
  assert.equal(first.worked(), 4, 'the question');
  for (const owners of [
    [{}, catalog],
    [grant, {}],
  ]) {
    const other = question(() => db.read(), owners);
    await other.ask(['member']);
    assert.equal(other.worked(), 1, 'what it is read through');
  }
});

test('an answer that cannot say what it was made from is never kept', async () => {
  const db = database();
  const spoils: Record<string, () => unknown> = {
    'nothing said': () => undefined,
    'a read no state speaks for': () => {
      db.read();
      sayUnkept();
    },
    'the instant': () => {
      db.read();
      noteRead(2);
    },
    'the person': () => {
      db.read();
      noteRead(0, true);
    },
    'two states of one database': () => {
      db.read();
      db.commit();
      db.read();
    },
    'a spoiled part of it': async () => {
      db.read();
      await witnessed(async () => sayUnkept());
    },
    'a refusal': () => {
      db.read();
      return { errors: [{ message: 'no' }] };
    },
    'a refusal in a batch': () => {
      db.read();
      return { results: [{ status: 200, body: { errors: [{ message: 'no' }] } }] };
    },
  };
  for (const [why, work] of Object.entries(spoils)) {
    const { ask, worked } = question(work);
    for (let i = 0; i < 4; i++) await ask();
    assert.equal(worked(), 4, why);
  }
});

test('an answer that read the day is kept for that day', async () => {
  const db = database();
  const { ask, asked, worked } = question(() => {
    db.read();
    noteRead(1);
  });
  for (let i = 0; i < 4; i++) await ask();
  assert.equal(worked(), 2);
  asked.now = new Date(2026, 6, 15, 23, 59);
  await ask();
  assert.equal(worked(), 2);
  asked.now = new Date(2026, 6, 16, 0, 0);
  await ask();
  assert.equal(worked(), 3);
});

test('a commit while an answer is worked out does not leave the old one kept', async () => {
  const db = database();
  let during = () => {};
  const { ask, worked } = question(() => {
    db.read();
    during();
  });
  await ask();
  during = () => db.commit();
  await ask();
  during = () => {};
  await ask();
  assert.equal(worked(), 3);
});

test('work that uses a kept answer is made from what that was', async () => {
  const db = database();
  const { ask } = question(() => {
    db.read();
    noteRead(1);
  });
  for (let i = 0; i < 3; i++) await ask();
  const { from } = await witnessed(async () => void (await ask()));
  assert.equal(from?.clock, 1);
  assert.equal(from?.states.size, 1);
});

const connection = 'kept-answers-connection';
const appId = 'kept-answers';

test('a served App: every reader, every commit and every kind of question', { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-kept-answers-'));
  const path = join(directory, 'forum.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE member (id INTEGER PRIMARY KEY, handle TEXT NOT NULL, email TEXT);
    CREATE TABLE post (id INTEGER PRIMARY KEY, body TEXT NOT NULL, posted_on DATE, author_id INTEGER NOT NULL REFERENCES member(id));
    INSERT INTO member VALUES (1, 'bo', 'bo@example.test'), (2, 'ada', 'ada@example.test');
    INSERT INTO post VALUES (1, 'First', date('now', 'localtime'), 2), (2, 'Second', '2001-01-01', 1), (3, 'Third', '2001-01-01', 2);
  `);
  const registry = new Registry();
  registry.add({ id: connection, name: 'Forum', url: path, source: 'config', writable: true });
  const manifest = parseAppConfig(
    {
      id: appId,
      name: 'Forum',
      connection,
      resources: { member: {}, post: { segments: { mine: 'author_id = me' } } },
      auth: {
        providers: ['email'],
        defaultRole: 'member',
        me: { from: 'member', column: 'email' },
        roles: {
          admin: { read: true },
          member: { read: true, fields: { member: { read: ['id', 'handle'] } } },
          stranger: { read: ['post'] },
        },
      },
      views: { posts: { kind: 'list', from: 'post', tabs: ['mine', { label: 'All' }] } },
      home: 'posts',
      nav: ['posts'],
    },
    'kept answers fixture',
  );
  const people: Record<string, Identity> = {
    ada: { id: 'account-ada', who: 'ada@example.test', role: 'member' },
    bo: { id: 'account-bo', who: 'bo@example.test', role: 'member' },
    boss: { id: 'account-boss', who: 'boss@example.test', role: 'admin' },
    stranger: { id: 'account-stranger', who: 'bo@example.test', role: 'stranger' },
  };
  const host: AppHost = {
    app: { path: '/forum/app.ts', app: manifest, pages: [], sources: {} },
    pages: [],
    auth: {
      spec: manifest.auth!,
      store: join(directory, 'sessions.db'),
      handler: async () => {},
      close: async () => {},
      session: async (req: { headers: Record<string, unknown> }) => people[String(req.headers['x-test-person'])] ?? {},
    } as unknown as AppHost['auth'],
  };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages: [] });
  try {
    server.listen(0, bound.host);
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const askOnce = async (person: string, route: string, body: Record<string, unknown>) => {
      const response = await fetch(`http://${bound.host}:${port}${route}`, {
        signal: AbortSignal.timeout(5_000),
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-person': person },
        body: JSON.stringify({ app: appId, ...body }),
      });
      return { status: response.status, reads: response.headers.get('mistri-reads'), body: await response.json() };
    };
    /* Timing is the one part of an answer that is about the asking. */
    const plain = (answer: unknown) => JSON.stringify(answer, (key, value) => (key === 'ms' ? undefined : value));
    /** Asked until it is kept, saying the same each time. */
    const often = async (person: string, route: string, body: Record<string, unknown>) => {
      const first = await askOnce(person, route, body);
      for (let i = 0; i < 4; i++)
        assert.equal(plain(await askOnce(person, route, body)), plain(first), `${person} ${route} ${plain(body)}`);
      return first;
    };
    const run = (person: string, q: string) => often(person, '/api/run', { q, exactCount: true });
    const ids = async (person: string, q: string) =>
      ((await run(person, q)).body.rows as Array<{ id: number }>).map((row) => row.id).sort((a, b) => a - b);

    // `me` is each person's own, whoever asked first.
    for (let round = 0; round < 2; round++) {
      assert.deepEqual(await ids('ada', 'post author_id = me'), [1, 3]);
      assert.deepEqual(await ids('bo', 'post author_id = me'), [2]);
    }
    const mine = { items: [{ text: 'post author_id = me count' }] };
    const countOf = async (person: string) => {
      const { results } = (await often(person, '/api/breakdowns', mine)).body;
      assert.ok(results[0].body.rows, plain(results));
      return plain(results[0].body.rows);
    };
    assert.match(await countOf('ada'), /2/);
    assert.match(await countOf('bo'), /1/);

    // What a role may not read is never in an answer kept for one that may.
    assert.match(plain((await run('boss', 'member')).body), /ada@example\.test/);
    assert.doesNotMatch(plain((await run('ada', 'member')).body), /example\.test/);
    assert.doesNotMatch(plain((await run('stranger', 'member')).body), /ada/);
    assert.ok((await askOnce('nobody', '/api/run', { q: 'post' })).status >= 400, 'signed out is asked to sign in, not answered');

    // A commit by anyone, on any handle, is in the next answer.
    const all = await run('ada', 'post');
    assert.equal(all.body.rows.length, 3);
    assert.match(all.reads ?? '', /post/, 'a kept answer still says which tables it read');
    db.exec("INSERT INTO post VALUES (4, 'Fourth', '2001-01-01', 2)");
    assert.deepEqual(await ids('ada', 'post'), [1, 2, 3, 4]);
    assert.deepEqual(await ids('ada', 'post author_id = me'), [1, 3, 4]);
    db.exec('DELETE FROM post WHERE id = 4');
    assert.deepEqual(await ids('bo', 'post'), [1, 2, 3]);

    // A day's window is a kept answer's too, and still the day's.
    assert.deepEqual(await ids('ada', 'post posted_on = today'), [1]);
    assert.ok(keptAnswerCount() > 0, 'some of all this was kept, or none of it was tested');
    process.env.MISTRI_CLOCK = '2001-01-01T12:00:00Z';
    assert.deepEqual(await ids('ada', 'post posted_on = today'), [2, 3], 'the day turned and nothing was committed');
    process.env.MISTRI_CLOCK = '2001-01-02T12:00:00Z';
    assert.deepEqual(await ids('ada', 'post posted_on = today'), []);
    assert.deepEqual(await ids('ada', 'post posted_on = yesterday'), [2, 3]);
  } finally {
    delete process.env.MISTRI_CLOCK;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    db.close();
    await registry.closeAll();
    clearJournal(connection);
    rmSync(directory, { recursive: true, force: true });
  }
});

/* The kinds of App whose reads are not the same for everyone served alike. Each is the kept App below but for the one thing named. */
const NOTES = {
  id: 'kept-kinds',
  name: 'Notes',
  resources: { note: {} } as Record<string, object>,
  auth: { providers: ['email'], defaultRole: 'reader', roles: { reader: { read: true } }, public: { read: ['note'] } } as Record<
    string,
    unknown
  >,
  views: { notes: { kind: 'list', from: 'note', label: 'Notes' } },
  home: 'notes',
  nav: ['notes'],
};
/** How many are kept: the member's, then the visitor's, each asking one question. */
type Kept = [member: 0 | 1, visitor: 0 | 1];
const KINDS: Record<string, { app?: object; audit?: true; mute?: true; token?: true; kept?: Kept }> = {
  'an ordinary App': { kept: [1, 1] },
  'a read audit': { app: { resources: { note: { audit: { reads: true } } } }, audit: true },
  /* The member reads every record and is let through by no key: that answer is any member's. */
  'records opened by their key': {
    kept: [1, 0],
    app: {
      auth: { ...NOTES.auth, public: { read: ['note'], byKey: ['note'] } },
      views: { notes: { ...NOTES.views.notes, roles: ['reader'] } },
    },
  },
  'a search engine': { app: { resources: { note: { search: { connection: 'memory', fields: ['body'] } } } } },
  'a source that cannot say when it changed': { mute: true },
  /* Only an HTTP source forwards one, and it cannot say either: the setting is put on a file here so it is what refuses. */
  "a person's own token": { token: true },
};

for (const [kind, { app, audit, mute, token, kept = [0, 0] }] of Object.entries(KINDS))
  test(`${kind}: finished answers kept, member's and visitor's: ${kept.join(', ')}`, { timeout: 15_000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mistri-kept-kinds-'));
    const path = join(directory, 'notes.db');
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO note VALUES (1, 'First'), (2, 'Second');");
    db.close();
    if (audit) await provisionStores({ sqlite: path }, { only: ['read-audit'] });
    const id = `kept-kinds-${Object.keys(KINDS).indexOf(kind)}`;
    const registry = new Registry();
    registry.add({ id, name: 'Notes', url: path, source: 'config', ...(token ? { forwardUserBearer: true } : {}) } as Parameters<
      Registry['add']
    >[0]);
    if (mute) Object.defineProperty((await registry.open(id)).adapter, 'saysItsReads', { value: false });
    const manifest = parseAppConfig({ ...NOTES, id, connection: id, ...app }, 'kept kinds fixture');
    const host: AppHost = {
      app: { path: '/notes/app.ts', app: manifest, pages: [], sources: {} },
      pages: [],
      auth: {
        spec: manifest.auth!,
        store: join(directory, 'sessions.db'),
        handler: async () => {},
        close: async () => {},
        session: async (req: { headers: Record<string, unknown> }) =>
          req.headers['x-test-person'] ? { id: 'account-one', who: 'one@example.test', role: 'reader' } : null,
      } as unknown as AppHost['auth'],
    };
    const bound = { host: '127.0.0.1', port: 0 };
    const server = createApp({ registry, bound, apps: [host], pages: [] });
    try {
      server.listen(0, bound.host);
      await once(server, 'listening');
      const { port } = server.address() as { port: number };
      for (const [at, person] of ['one', ''].entries()) {
        const before = keptAnswerCount();
        for (let i = 0; i < 4; i++) {
          const response = await fetch(`http://${bound.host}:${port}/api/query`, {
            signal: AbortSignal.timeout(5_000),
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(person ? { 'x-test-person': person } : {}) },
            body: JSON.stringify({ app: id, table: 'note', filter: { groups: [[{ column: 'id', op: '=', value: 1 }]] }, limit: 1 }),
          });
          const answer = await response.json();
          /* One record by its key, so every kind answers it: a refusal is kept by nobody and would prove nothing. */
          assert.equal(answer.rows?.length, 1, JSON.stringify(answer));
        }
        assert.equal(keptAnswerCount() - before, kept[at], person || 'the visitor');
      }
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      if (audit) await closeAllReadAuditOutboxes();
      await registry.closeAll();
      clearJournal(id);
      rmSync(directory, { recursive: true, force: true });
    }
  });
