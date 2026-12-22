/**
 * Leadership of the scheduled jobs across a connection lost and a server stopped: PostgreSQL holds a session's advisory
 * lock until that session ends, so one nobody closes keeps every other replica from leading.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createPostgresAdvisoryLeaderElector } from '../packages/mistri/src/server/jobs/leaderElection.js';

/** One lock, and the sessions that ask for it as PostgreSQL answers them. */
function database() {
  let holder: object | undefined;
  const sessions: Array<EventEmitter & { broken: boolean; ended: boolean }> = [];
  const connect = async () => {
    const session = Object.assign(new EventEmitter(), {
      broken: false,
      ended: false,
      async query(sql: string) {
        if (session.broken) throw new Error('connection terminated');
        if (sql.includes('pg_try_advisory_lock')) {
          holder ??= session;
          return { rows: [{ acquired: holder === session }] };
        }
        if (sql.includes('pg_advisory_unlock') && holder === session) holder = undefined;
        return { rows: [] };
      },
      async end() {
        session.ended = true;
        if (holder === session) holder = undefined;
      },
    });
    sessions.push(session);
    return session;
  };
  return { connect, sessions, drop: (session: object) => holder === session && (holder = undefined), held: () => holder !== undefined };
}

test('the end of a lost session does not give up the one opened after it', async () => {
  const db = database();
  const elector = createPostgresAdvisoryLeaderElector({ lockKey: '1', connect: db.connect });
  assert.equal(await elector.ensureLeader(), true);
  const [lost] = db.sessions;
  db.drop(lost);
  lost.emit('error', new Error('read ECONNRESET'));
  assert.equal(elector.isLeader(), false);
  assert.equal(await elector.ensureLeader(), true);
  // pg says an error first, and the end of the same connection after it.
  lost.emit('end');
  assert.equal(elector.isLeader(), true);
  assert.equal(await elector.ensureLeader(), true);
  assert.equal(db.sessions.length, 2);
  await elector.close();
  assert.equal(db.held(), false);
});

test('a server stopped while it connects leaves no session holding the lock', async () => {
  const db = database();
  let connected!: () => void;
  const slow = new Promise<void>((resolve) => (connected = resolve));
  const stopping = createPostgresAdvisoryLeaderElector({ lockKey: '1', connect: () => slow.then(db.connect) });
  const asked = stopping.ensureLeader();
  await stopping.close();
  connected();
  assert.equal(await asked, false);
  const other = createPostgresAdvisoryLeaderElector({ lockKey: '1', connect: db.connect });
  assert.equal(await other.ensureLeader(), true);
  await other.close();
});
