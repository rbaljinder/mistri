/**
 * Two servers over one PostgreSQL database with `leaderElection: 'postgres-advisory'`: one enqueues the jobs at times,
 * the other waits to. What a schedule owes is the same whichever of them is leading when it falls due, and waiting is quiet.
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { PgConnectionManager } from '../packages/engine/src/adapters/postgresPool.js';
import { migratePostgresJobStore, openPostgresJobStore } from '../packages/mistri/src/adapters/jobs/postgresJobStore.js';
import { defineCommand, defineCommands } from '../packages/mistri/src/server/commands.js';
import { openJobHost, type JobHost } from '../packages/mistri/src/server/jobs/jobHost.js';
import { jobDeployment } from '../packages/mistri/src/server/jobs/jobLoader.js';
import { capturedJobModule, defineJob, defineJobs, type CapturedJobModule } from '../packages/mistri/src/server/jobs/jobModule.js';
import { liveSkip } from './live.js';
import { LIVE_PG as LIVE, ownedPostgresDatabase, pgControl, resetPostgresJobs, type Control } from './support/jobStoreEngines.js';

const at = (iso: string) => Date.parse(iso);
const commands = defineCommands({
  close: defineCommand({ source: 'desk', target: 'tick', targets: 'none', async handle() {} }),
});
const declared = capturedJobModule(
  defineJobs(
    { nightly: defineJob({ every: '0 6 * * *', runAs: 'clock', command: 'close' }) },
    { principals: { clock: { roles: ['automation'] } }, store: { namespace: 'leaders' }, leaderElection: 'postgres-advisory' },
  ),
);
/** The same module with a record timer beside it, as an App's machine adds one (`after`). */
const withTimer: CapturedJobModule = {
  ...declared,
  jobs: new Map([
    ...declared.jobs,
    [
      'after-ticket-expire',
      {
        ...declared.jobs.get('nightly')!,
        id: 'after-ticket-expire',
        every: undefined,
        timer: { resource: 'ticket', column: 'state', state: 'open', since: 'opened_at', ms: 60_000, after: '1 minute' },
      },
    ],
  ]),
};

describe('two servers and one leader on PostgreSQL', { skip: liveSkip('postgres', LIVE) }, () => {
  let control: Control;
  let url: string;
  const hosts: JobHost[] = [];
  /** The clock both servers read. */
  let clock = 0;
  let read = 0;
  before(async () => {
    url = await ownedPostgresDatabase();
    control = await pgControl(url);
  });
  beforeEach(async () => {
    await resetPostgresJobs(control);
    clock = at('2026-03-02T12:00:00Z');
  });
  // The lock is the App's: a server left running would lead the next test.
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.stop()));
  });
  after(async () => {
    await resetPostgresJobs(control).catch(() => {});
    await control.end();
  });

  const serve = async (module: CapturedJobModule = declared): Promise<JobHost> => {
    const deployment = jobDeployment(declared, { appId: 'desk', commands });
    await migratePostgresJobStore(url, deployment.store);
    const host = await openJobHost({
      module,
      deployment,
      target: { postgres: url },
      app: () => ({}) as never,
      // The runs are only looked at here, never run: no App is bound.
      bind: (() => Promise.reject(new Error('unbound'))) as never,
      admit: async () => false,
      sweep: async () => [],
      wakeInProcess: false,
      now: () => (read++, clock),
    });
    hosts.push(host);
    return host;
  };
  const slots = async (): Promise<string[]> => {
    const pool = new PgConnectionManager(url);
    const store = await openPostgresJobStore(pool, jobDeployment(declared, { appId: 'desk', commands }).store);
    try {
      return (await store.inspect({ job: 'nightly' }, 10)).map((run) => new Date(run.runAt).toISOString()).sort();
    } finally {
      await store.close().catch(() => {});
      await pool.close().catch(() => {});
    }
  };
  /** Cycles a started host makes in half a second, by how often it reads the clock. */
  const reads = async (host: JobHost): Promise<number> => {
    host.start();
    await new Promise((done) => setTimeout(done, 300));
    read = 0;
    await new Promise((done) => setTimeout(done, 500));
    return read;
  };

  test('the first slot of a new job is run by the server that takes over around it', async () => {
    const leader = await serve();
    const standby = await serve();
    await leader.tick();
    await standby.tick();
    clock = at('2026-03-03T05:59:50Z');
    await leader.stop();
    clock = at('2026-03-03T06:00:20Z');
    await standby.tick();
    assert.deepEqual(await slots(), ['2026-03-03T06:00:00.000Z']);
  });

  test('a server that takes over runs no slot from before it started, and none twice', async () => {
    const leader = await serve();
    const standby = await serve();
    await leader.tick();
    await standby.tick();
    clock = at('2026-03-03T06:00:05Z');
    await leader.tick();
    await standby.tick();
    clock = at('2026-03-03T09:00:00Z');
    await leader.stop();
    await standby.tick();
    assert.deepEqual(await slots(), ['2026-03-03T06:00:00.000Z']);
    clock = at('2026-03-04T06:00:05Z');
    await standby.tick();
    assert.deepEqual(await slots(), ['2026-03-03T06:00:00.000Z', '2026-03-04T06:00:00.000Z']);
  });

  test('a standby with record timers to sweep waits as an idle server does', async () => {
    clock = Date.now();
    const leader = await serve(withTimer);
    const standby = await serve(withTimer);
    await leader.tick();
    const idle = await reads(leader);
    await leader.tick();
    const waiting = (await reads(standby)) - idle;
    assert.ok(idle < 60, `the leader read the clock ${idle} times in half a second`);
    assert.ok(waiting < 60, `the standby read the clock ${waiting} times in half a second`);
  });

  test('a server that led once waits quietly when a slot passes under another', async () => {
    const first = await serve();
    await first.tick();
    // Its session is lost, and another server has the lock before it asks again.
    await control.query(
      "SELECT pg_terminate_backend(l.pid) FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE l.locktype = 'advisory' AND d.datname = current_database()",
    );
    await new Promise((done) => setTimeout(done, 100));
    const second = await serve();
    await second.tick();
    clock = Date.now();
    // The slot it noted while it led is months past by the real clock the wait is measured on.
    const heard = await reads(first);
    assert.ok(heard < 60, `${heard} clock reads in half a second`);
  });
});
