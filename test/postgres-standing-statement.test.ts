/*
 * A standing statement (postgresPrepared.ts keepStanding): the catalog digest that ends the message opening a scoped
 * write where a database has no schema epoch store. In a message of several statements the protocol can name none,
 * so the server planned it at every command; it is now prepared by SQL's own PREPARE in the same message. What must
 * hold is that nothing else changes: the caller's answers, the one round trip, a schema change made by anyone being
 * seen by the next write, and a connection that keeps no session being sent the text it always was.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepStanding, preparedClient, preparedClientStats, syncPreparedClient } from '../packages/engine/src/adapters/postgresPrepared.js';
import { PostgresAdapter } from '../packages/engine/src/adapters/postgres.js';
import { configurePostgresPools, type PgQuery } from '../packages/engine/src/adapters/postgresPool.js';
import { migratePostgresCommandJournal } from '../packages/mistri/src/adapters/commands/postgresCommandJournal.js';
import { commandsOf } from '../packages/mistri/src/server/stores/commandStores.js';
import { statementsOf } from './support/statements.js';
import { pgClient, uuidPostgresDatabase } from './support/tenantDialects.js';

const DIGEST = 'SELECT 7 AS standing_probe';
keepStanding(DIGEST, 'the probe');
const OPENING = `BEGIN; LOCK TABLE t IN ROW EXCLUSIVE MODE; ${DIGEST}`;

/** A driver client that answers one result a statement, as `pg` does a message of several. */
function client() {
  const sent: string[] = [];
  let failing: { code: string } | undefined;
  const raw = {
    connection: { parsedStatements: {} },
    async query(text: string) {
      sent.push(text);
      if (failing) {
        const error = Object.assign(new Error('refused'), failing);
        failing = undefined;
        throw error;
      }
      const answers = text.split('; ').map((statement) => ({
        rows: /SELECT 7|EXECUTE/.test(statement) && !statement.startsWith('PREPARE') ? [{ standing_probe: 7 }] : [],
        fields: [],
        rowCount: 0,
        command: statement.split(' ')[0],
      }));
      return answers.length === 1 ? answers[0] : answers;
    },
  };
  return {
    raw: raw as unknown as PgQuery,
    wrapped: preparedClient(raw as unknown as PgQuery),
    sent,
    fail: (code: string) => (failing = { code }),
  };
}
const answered = async (query: Promise<unknown>) => (await query) as { command: string; rows: { standing_probe?: number }[] }[];

test('a standing statement is prepared the second time in the message it ends, then sent by name, and answered the same', async () => {
  const c = client();
  for (const last of ['SELECT', 'EXECUTE', 'EXECUTE']) {
    const answers = await answered(c.wrapped.query(OPENING));
    assert.deepEqual(
      answers.map((answer) => answer.command),
      ['BEGIN', 'LOCK', last],
      'the PREPARE is not among the answers the caller counts',
    );
    assert.equal(answers.at(-1)!.rows[0]!.standing_probe, 7);
  }
  assert.equal(c.sent[0], OPENING, 'a connection used once is left as it was');
  assert.match(
    c.sent[1]!,
    /^BEGIN; LOCK TABLE t IN ROW EXCLUSIVE MODE; PREPARE ("[\w-]+") AS SELECT 7 AS standing_probe; EXECUTE \1 \/\* the probe \*\/$/,
  );
  assert.match(c.sent[2]!, /^BEGIN; LOCK TABLE t IN ROW EXCLUSIVE MODE; EXECUTE "[\w-]+" \/\* the probe \*\/$/);
  assert.equal(c.sent.length, 3, 'no round trip of its own');
  // Another statement, and the same one with something after it, are nobody's standing statement.
  await c.wrapped.query('SELECT 1');
  await c.wrapped.query(`${DIGEST}; SELECT 1`);
  assert.deepEqual(c.sent.slice(3), ['SELECT 1', `${DIGEST}; SELECT 1`]);
});

test('a message that failed while it was being prepared is prepared afresh, and one that failed later keeps its name', async () => {
  const c = client();
  await c.wrapped.query(OPENING);
  c.fail('42P01'); // the LOCK's table is gone
  await assert.rejects(answered(c.wrapped.query(OPENING)), { code: '42P01' });
  assert.equal(preparedClientStats(c.raw).needsReset, true, 'the name may or may not have been taken, so the client is flushed');
  await c.wrapped.query(OPENING);
  assert.equal(c.sent.at(-1), OPENING, 'and named nothing until it is');
  await syncPreparedClient(c.raw);
  assert.equal(c.sent.at(-1), 'DEALLOCATE ALL');
  await c.wrapped.query(OPENING);
  await c.wrapped.query(OPENING);
  const named = /EXECUTE ("[\w-]+")/.exec(c.sent.at(-1)!)![1];
  c.fail('55P03'); // the LOCK waited too long
  await assert.rejects(answered(c.wrapped.query(OPENING)), { code: '55P03' });
  await c.wrapped.query(OPENING);
  assert.equal(/EXECUTE ("[\w-]+")/.exec(c.sent.at(-1)!)![1], named);
});

const LIVE = process.env.TABLEWALK_TEST_PG;
test(
  'PostgreSQL: a change made on another connection is seen by a write whose digest is prepared, and a pooled connection prepares nothing',
  { skip: !LIVE, timeout: 60_000 },
  async () => {
    const database = await uuidPostgresDatabase('standing');
    const control = await pgClient(database.url);
    const adapters: PostgresAdapter[] = [];
    const open = async (url: string) => {
      const adapter = new PostgresAdapter(url);
      adapters.push(adapter);
      await adapter.introspect();
      return (values: Record<string, string>) =>
        commandsOf(adapter).scopeCommandTransaction({ 'public.item': true }, (records) =>
          records.update({ table: 'public.item', key: { id: 1 }, values }),
        );
    };
    try {
      await control.query("CREATE TABLE item (id integer PRIMARY KEY, name text NOT NULL); INSERT INTO item VALUES (1, 'one')");
      await migratePostgresCommandJournal(database.url);
      const write = await open(database.url);
      const opening = async (name: string) =>
        (await statementsOf(() => write({ name }))).statements.filter((statement) => statement.startsWith('BEGIN;'));
      await write({ name: 'first' });
      const seen = [await opening('a'), await opening('b'), await opening('c'), await opening('d')];
      assert.ok(
        seen.every((messages) => messages.length === 1),
        'one message opens each',
      );
      assert.match(seen.at(-1)![0]!, /EXECUTE "[\w-]+" \/\* pg_catalog digest \*\/$/);

      // Everything the digest is there to catch, each on another connection, with the plan already kept.
      await control.query('ALTER TABLE item ADD COLUMN extra text');
      await write({ extra: 'x' });
      assert.equal((await control.query('SELECT extra FROM item')).rows[0].extra, 'x');
      await control.query('ALTER TABLE item DROP COLUMN extra');
      await assert.rejects(write({ extra: 'y' }));
      await control.query(`CREATE FUNCTION noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE item SET id = id WHERE false; RETURN NEW; END $$;
        CREATE TRIGGER noop BEFORE UPDATE ON item FOR EACH ROW EXECUTE FUNCTION noop()`);
      await assert.rejects(write({ name: 'refused' }));
      await control.query('DROP TRIGGER noop ON item');
      await write({ name: 'again' });
      assert.equal((await control.query('SELECT name FROM item')).rows[0].name, 'again');

      const plainly = async (why: string) => {
        const plain = await open(database.url);
        for (let i = 0; i < 4; i++) await plain({ name: `plain ${i}` });
        const { statements } = await statementsOf(() => plain({ name: 'plain' }));
        assert.ok(!statements.some((statement) => /EXECUTE "|PREPARE/.test(statement)), `${why}:\n${statements.join('\n')}`);
        assert.ok(statements.some((statement) => / AS fingerprint/.test(statement)));
      };
      const before = process.env.MISTRI_PG_PREPARED;
      process.env.MISTRI_PG_PREPARED = 'off';
      try {
        await plainly('MISTRI_PG_PREPARED=off');
      } finally {
        if (before === undefined) delete process.env.MISTRI_PG_PREPARED;
        else process.env.MISTRI_PG_PREPARED = before;
      }
      configurePostgresPools({ pooler: 'transaction' });
      try {
        await plainly('--pooler transaction');
      } finally {
        configurePostgresPools({ pooler: 'session' });
      }
    } finally {
      for (const adapter of adapters) await adapter.close();
      await control.end();
      await database.drop();
    }
  },
);

// Last: what it finds is kept by the process.
test('a connection that turns out to keep no session is sent the text again, for good', async () => {
  const c = client();
  for (let i = 0; i < 3; i++) await c.wrapped.query(OPENING);
  c.fail('26000'); // prepared statement "m…" does not exist
  await assert.rejects(answered(c.wrapped.query(OPENING)), { code: '26000' });
  const other = client();
  for (const each of [c, other]) for (let i = 0; i < 3; i++) await each.wrapped.query(OPENING);
  assert.deepEqual([...c.sent.slice(-3), ...other.sent], Array(6).fill(OPENING));
});
