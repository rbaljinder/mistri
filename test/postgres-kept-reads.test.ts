/**
 * A read answered from what is kept is the read PostgreSQL would answer
 * (adapters/postgresKeptReads.ts): one commit by anyone forgets it, a look
 * sent before a read was asked never answers it, and a statement that reads
 * anything besides rows is asked every time.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error pg ships no types and the repository adds none
import pg from 'pg';
import { PostgresKeptReads, readsRowsAlone } from '../packages/engine/src/adapters/postgresKeptReads.js';
import { PgConnectionManager } from '../packages/engine/src/adapters/postgresPool.js';
import { witnessed } from '../packages/engine/src/server/http/keptAnswers.js';
import { StatementStopped, withCancellation } from '../packages/engine/src/adapters/statementControl.js';

const URL = process.env.TABLEWALK_TEST_PG;
const live = { skip: URL ? false : 'TABLEWALK_TEST_PG names no server' };
const FIXTURE = `kept_reads_${process.pid}`;
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A server that says what it is told: which snapshot it is at, and what it was asked. */
function fake(options: { unseen?: string[]; own?: boolean } = {}) {
  const server = {
    snapshot: '10:10: a' as string | null,
    looks: 0,
    reads: 0,
    fails: undefined as unknown,
    hold: undefined as Promise<void> | undefined,
  };
  const kept = new PostgresKeptReads(async (text) => {
    const { snapshot } = server;
    server.looks++;
    await server.hold;
    if (server.fails) throw server.fails;
    return { rows: [text.startsWith('WITH') ? { snapshot, own: options.own ?? true, unseen: options.unseen ?? [] } : { snapshot }] };
  });
  const read = async (text = 'SELECT "name" FROM "item"', ...params: unknown[]) => {
    const answer = await kept.through(text, params, async () => {
      server.reads++;
      return { rows: [{ name: server.snapshot }] as Record<string, unknown>[], fields: [{ name: 'name' }] };
    });
    await settled();
    return answer;
  };
  return { server, kept, read };
}

test('a read is asked once under a snapshot, and again when it moves', async () => {
  const { server, read } = fake();
  for (let i = 0; i < 5; i++) assert.equal((await read()).rows[0]!.name, '10:10: a');
  assert.equal(server.reads, 1);
  server.snapshot = '11:11: a';
  assert.equal((await read()).rows[0]!.name, '11:11: a');
  assert.equal(server.reads, 2);
});

test('a witness is told the snapshot each read saw, and that it stands until anyone commits', async () => {
  const { server, kept, read } = fake({ unseen: ['tally'] });
  await read();
  const seen = async (...text: string[]) => {
    const { from } = await witnessed(async () => {
      for (const one of text) await read(one);
    });
    return from?.states.get(kept);
  };
  const state = (await seen('SELECT "name" FROM "item"', 'SELECT "id" FROM "item"'))!;
  assert.ok(state, 'one read kept and one fresh are of one snapshot');
  assert.equal(await kept.stillStands(state), true);
  assert.equal(await seen('SELECT "name" FROM "item"', 'SELECT "n" FROM "tally"'), undefined, 'a view speaks for nothing');
  assert.equal(await seen('SELECT now() FROM "item"'), undefined, 'nor does the moment');
  server.snapshot = '11:11: a';
  assert.equal(await kept.stillStands(state), false);
  server.snapshot = '10:10: a';
  assert.equal(await kept.stillStands(state), false, 'a state that fell is not the next one, whatever it is called');
  const later = (await seen('SELECT "name" FROM "item"'))!;
  kept.forget();
  assert.equal(await kept.stillStands(later), false, 'a session failed');
});

test('one look answers every read waiting when it is sent, and none asked after', async () => {
  const { server, read } = fake();
  await read();
  server.looks = 0;
  let release!: () => void;
  server.hold = new Promise((resolve) => (release = resolve));
  const early = Array.from({ length: 20 }, () => read());
  await settled();
  assert.equal(server.looks, 1);
  // Asked while that look is out: a commit may have landed since it was sent, so it has to wait for the next.
  const late = Array.from({ length: 20 }, () => read());
  server.snapshot = '12:12: a';
  release();
  await Promise.all(early);
  for (const answer of await Promise.all(late)) assert.equal(answer.rows[0]!.name, '12:12: a');
  assert.equal(server.looks, 2);
});

test('a read with nothing kept for it goes straight to the server', async () => {
  const { server, read } = fake();
  await read();
  server.looks = 0;
  for (let i = 0; i < 10; i++) await read('SELECT "name" FROM "item" WHERE "id" = $1', i);
  assert.equal(server.looks, 0);
  // And what it read is dropped, not trusted, if someone committed since the last look.
  server.snapshot = '13:13: a';
  assert.equal((await read('SELECT "name" FROM "item" WHERE "id" = $1', 3)).rows[0]!.name, '13:13: a');
  assert.equal(server.looks, 1);
});

test('a caller who hangs up while a look is out is let go, and the others are not', async () => {
  const { server, read } = fake();
  await read();
  let release!: () => void;
  server.hold = new Promise((resolve) => (release = resolve));
  const gone = new AbortController();
  const leaving = assert.rejects(
    withCancellation(gone.signal, () => read()),
    StatementStopped,
  );
  const staying = read();
  await settled();
  gone.abort();
  await leaving;
  release();
  assert.equal((await staying).rows[0]!.name, '10:10: a');
});

test('a caller writing on its rows writes on no one else’s', async () => {
  const { read } = fake();
  await read();
  const mine = await read();
  mine.rows[0]!.name = 'changed';
  assert.equal((await read()).rows[0]!.name, '10:10: a');
});

test('a standby, a server without the function, and one that is not PostgreSQL’s own keep nothing', async () => {
  for (const arrange of [
    (f: ReturnType<typeof fake>) => (f.server.snapshot = null),
    (f: ReturnType<typeof fake>) => (f.server.fails = Object.assign(new Error('no such function'), { code: '42883' })),
  ]) {
    const made = fake();
    arrange(made);
    for (let i = 0; i < 4; i++) await made.read();
    assert.equal(made.server.reads, 4);
    assert.equal(made.server.looks, 1, 'and it is not asked again');
  }
  const citus = fake({ own: false });
  for (let i = 0; i < 4; i++) await citus.read();
  assert.equal(citus.server.reads, 4);
});

test('a failed look, or a failed session, forgets everything', async () => {
  const { server, kept, read } = fake();
  await read();
  await read();
  assert.equal(server.reads, 1);
  server.fails = new Error('terminating connection');
  await read();
  server.fails = undefined;
  await read();
  assert.equal(server.reads, 3);
  await read();
  assert.equal(server.reads, 3);
  kept.forget();
  await read();
  assert.equal(server.reads, 4);
});

test('where every read follows a commit the looks stop for a while, then are tried again', async () => {
  const { server, read } = fake();
  for (let i = 0; i < 200; i++) {
    server.snapshot = `${i}:${i}: a`;
    assert.equal((await read()).rows[0]!.name, server.snapshot);
  }
  assert.equal(server.reads, 200);
  assert.ok(server.looks < 40, `${server.looks} looks for 200 reads`);
  // Left alone, it is found out within a rest and a few asks.
  const quiet = Date.now() + 9_000;
  while (server.reads > 0 && Date.now() < quiet) {
    server.reads = 0;
    for (let i = 0; i < 3; i++) await read();
    if (server.reads) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(server.reads, 0);
});

test('a view is known by its whole name', async () => {
  const { server, read } = fake({ unseen: ['lead', 'a"b'] });
  const ran = async (text: string) => {
    const before = server.reads;
    for (let i = 0; i < 3; i++) await read(text);
    return server.reads - before;
  };
  assert.equal(await ran('SELECT "id" FROM "leads"'), 1);
  assert.equal(await ran('SELECT "id" FROM "public"."lead"'), 3);
  assert.equal(await ran('SELECT "id" FROM Lead'), 3);
  assert.equal(await ran('SELECT "id" FROM "a""b"'), 3);
});

test('a statement that says anything besides rows is not kept', () => {
  for (const text of [
    'SELECT COUNT(*) AS n FROM "public"."lead" "lead_0" WHERE "lead_0"."status" OPERATOR(pg_catalog.=) $1',
    `SELECT to_char("a"."d", 'YYYY-MM') AS "month(d)", SUM("a"."n") FROM "a" WHERE "a"."id" IN ($1, $2) GROUP BY 1`,
    `WITH "s$1" AS (SELECT "id" FROM "lead") SELECT pg_catalog.lower("id") FROM "s$1"`,
    `SELECT "now" FROM "today" WHERE "x" = 'it''s'`,
  ])
    assert.equal(readsRowsAlone(text), true, text);
  for (const text of [
    'SELECT now()',
    'SELECT CURRENT_DATE',
    `SELECT 'now'::timestamptz`,
    'SELECT random() FROM "a"',
    'SELECT pg_catalog.random() FROM "a"',
    `SELECT nextval('s')`,
    'SELECT "public"."f"() FROM "a"',
    'SELECT public.lower("a") FROM "a"',
    'SELECT my_function("a") FROM "a"',
    'SELECT 1 FROM "a" WHERE "x" OPERATOR(public.=) $1',
    'SELECT "relname" FROM pg_class',
    'SELECT 1 FROM pg_catalog.pg_class',
    'SELECT "id" FROM "a" FOR UPDATE',
    'SELECT "id" FROM "a" /* now */',
    `SELECT E'\\' || now() || ' FROM "a"`,
    'SELECT $$a$$ FROM "a"',
    'INSERT INTO "a" DEFAULT VALUES',
    'SELECT 1; SELECT 2',
    'SELECT * FROM "a" TABLESAMPLE system (1)',
  ])
    assert.equal(readsRowsAlone(text), false, text);
});

test('on a live server, no read is ever older than a commit its caller saw', live, async (t) => {
  const writer = new pg.Pool({ connectionString: URL, max: 4 });
  const pool = new PgConnectionManager(URL!);
  t.after(async () => {
    await pool.close();
    await writer.query(`DROP SCHEMA IF EXISTS ${FIXTURE} CASCADE`);
    await writer.end();
  });
  await writer.query(`CREATE SCHEMA ${FIXTURE};
    CREATE TABLE ${FIXTURE}.item (id integer PRIMARY KEY, n integer NOT NULL, doc jsonb);
    INSERT INTO ${FIXTURE}.item VALUES (1, 0, '{"a":1}'), (2, 0, NULL), (3, 0, NULL), (4, 0, NULL);
    CREATE VIEW ${FIXTURE}.seen AS SELECT id, clock_timestamp()::text AS at FROM ${FIXTURE}.item;
    CREATE SEQUENCE ${FIXTURE}.ticket;
    CREATE TABLE ${FIXTURE}.guarded (id integer); ALTER TABLE ${FIXTURE}.guarded ENABLE ROW LEVEL SECURITY;`);
  const reads = await pool.read();
  const n = async (id: number) => Number((await reads.query(`SELECT "n" FROM "${FIXTURE}"."item" WHERE "id" = $1`, [id])).rows[0]!.n);

  await t.test('each reader sees at least what was committed before it asked', async () => {
    const committed = [0, 0, 0, 0, 0];
    const until = Date.now() + 4_000;
    let asked = 0;
    const write = async (id: number) => {
      while (Date.now() < until) {
        await writer.query(`UPDATE ${FIXTURE}.item SET n = n + 1 WHERE id = $1`, [id]);
        committed[id]!++;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 12));
      }
    };
    const watch = async () => {
      while (Date.now() < until) {
        const id = 1 + Math.floor(Math.random() * 4);
        const floor = committed[id]!;
        const got = await n(id);
        asked++;
        assert.ok(got >= floor, `item ${id} read ${got} after ${floor} was committed`);
      }
    };
    await Promise.all([...[1, 2, 3, 4].map(write), ...Array.from({ length: 12 }, watch)]);
    assert.ok(asked > 500, `${asked} reads`);
  });

  await t.test('a transaction that commits late is seen when it commits, and one rolled back never', async () => {
    const held = await writer.connect();
    try {
      const before = await n(2);
      await held.query('BEGIN');
      await held.query(`UPDATE ${FIXTURE}.item SET n = n + 100 WHERE id = 2`);
      for (let i = 0; i < 6; i++) assert.equal(await n(2), before);
      // Another writer's commit in between moves the snapshot with this one still open.
      await writer.query(`UPDATE ${FIXTURE}.item SET n = n + 1 WHERE id = 3`);
      for (let i = 0; i < 6; i++) assert.equal(await n(2), before);
      await held.query('COMMIT');
      assert.equal(await n(2), before + 100);
      await held.query('BEGIN');
      await held.query(`UPDATE ${FIXTURE}.item SET n = 0 WHERE id = 2`);
      await held.query('ROLLBACK');
      assert.equal(await n(2), before + 100);
    } finally {
      held.release();
    }
  });

  await t.test('rows are kept, and what is not rows alone is asked each time', async (after) => {
    const plain = `SELECT "id", "n" FROM "${FIXTURE}"."item" ORDER BY "id"`;
    // A pool of its own: the readers above raced so many commits that theirs has stopped looking for a while.
    const calm = new PgConnectionManager(URL!);
    const reads = await calm.read();
    after.after(() => calm.close());
    /* What reaches a session, counted at the driver. */
    const ran = async (text: string, times = 6) => {
      const { query } = pg.Client.prototype;
      let sent = 0;
      pg.Client.prototype.query = function (this: unknown, asked: unknown, ...rest: unknown[]) {
        if ((typeof asked === 'string' ? asked : (asked as { text?: string } | null)?.text) === text) sent++;
        return Reflect.apply(query, this, [asked, ...rest]);
      };
      try {
        for (let i = 0; i < times; i++) {
          await reads.query(text);
          await settled();
        }
        return sent;
      } finally {
        pg.Client.prototype.query = query;
      }
    };
    assert.equal(await ran(plain), 1);
    assert.equal(await ran(`SELECT "id", "at" FROM "${FIXTURE}"."seen" WHERE "id" = 1`), 6, 'a view that reads the clock');
    assert.equal(await ran(`SELECT "id" FROM "${FIXTURE}"."guarded"`), 6, 'a table under row security');
    await writer.query(`SELECT nextval('${FIXTURE}.ticket')`);
    const ticket = async () => Number((await reads.query(`SELECT "last_value" FROM "${FIXTURE}"."ticket"`)).rows[0]!.last_value);
    const first = await ticket();
    await settled();
    await ticket();
    await writer.query(`SELECT nextval('${FIXTURE}.ticket')`);
    assert.equal(await ticket(), first + 1, 'a sequence moves with no commit of its own');
  });

  await t.test('a view put where a table was is noticed', async () => {
    await writer.query(`CREATE TABLE ${FIXTURE}.swapped AS SELECT 1 AS id, 'table'::text AS at`);
    const text = `SELECT "at" FROM "${FIXTURE}"."swapped"`;
    for (let i = 0; i < 4; i++) assert.equal((await reads.query(text)).rows[0]!.at, 'table');
    await writer.query(`DROP TABLE ${FIXTURE}.swapped; CREATE VIEW ${FIXTURE}.swapped AS SELECT clock_timestamp()::text AS at`);
    const seen = new Set<unknown>();
    for (let i = 0; i < 4; i++) {
      seen.add((await reads.query(text)).rows[0]!.at);
      await settled();
    }
    assert.equal(seen.size, 4);
  });

  await t.test('a parsed document is each caller’s own', async () => {
    const text = `SELECT "doc" FROM "${FIXTURE}"."item" WHERE "id" = 1`;
    for (let i = 0; i < 3; i++) {
      const doc = (await reads.query(text)).rows[0]!.doc as { a: number };
      assert.equal(doc.a, 1);
      doc.a = 2;
      await settled();
    }
  });

  await t.test('losing its sessions forgets, and reads go on', async () => {
    const before = await n(4);
    await n(4);
    await writer.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND query LIKE '%pg_current_snapshot%' AND state = 'idle'`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await n(4), before);
  });
});
