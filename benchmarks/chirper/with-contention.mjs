#!/usr/bin/env node
// A k6 launcher for the disposable loopback Chirper database only. The two writers
// share counters. A periodic PostgreSQL job reads the feed and reconciles those
// counters. Nothing writes to chirps, authors, authentication or Mistri stores.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

const args = process.argv.slice(2);
const output = args.find((arg) => arg.startsWith('json='));
if (args[0] !== 'run' || !output) throw new Error('Use this launcher with k6 run --out json=<path>');
const reportPath = join(dirname(output.slice('json='.length)), 'contention.json');
const table = 'public.bench_activity_' + randomUUID().replaceAll('-', '');
const pool = new pg.Pool({
  connectionString: 'postgres://bench:bench@127.0.0.1:54329/chirper',
  max: 3,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
});
const writes = [0, 0];
let jobs = 0;
let processed = 0;
let running = true;

async function writer(index) {
  while (running) {
    const author = (writes[index] % 10) + 1;
    const result = await pool.query(`UPDATE ${table} SET queued = queued + 1 WHERE author_id = $1`, [author]);
    assert.equal(result.rowCount, 1);
    writes[index]++;
    await delay(20);
  }
}

async function reconcile() {
  const { rows } = await pool.query(`
    UPDATE ${table} AS activity SET processed = activity.queued
    FROM (SELECT author_id, count(*) AS n FROM public.chirps GROUP BY author_id) AS feed
    WHERE activity.author_id = feed.author_id AND feed.n = 20
    RETURNING activity.processed`);
  assert.equal(rows.length, 10, 'Expected 20 chirps per author');
  processed = rows.reduce((sum, row) => sum + row.processed, 0);
}

async function backgroundJob() {
  while (running) {
    await reconcile();
    jobs++;
    await delay(100);
  }
}

async function measure() {
  const child = spawn(process.env.CHIRPER_K6_BIN || 'k6', args, { stdio: 'inherit' });
  const stop = () => child.kill('SIGTERM');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let failure;
  const tasks = [writer(0), writer(1), backgroundJob()].map((task) =>
    task.catch((error) => {
      failure ??= error;
      running = false;
      stop();
    }),
  );
  let code;
  try {
    [code] = await once(child, 'exit');
  } finally {
    running = false;
    await Promise.all(tasks);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
  if (failure) throw failure;
  if (code !== 0) {
    process.exitCode = code ?? 1;
    return;
  }
  const processedDuringRun = processed;
  await reconcile();
  assert.ok(writes.every((n) => n > 0) && jobs > 0, 'No concurrent work recorded');
  assert.equal(processed, writes[0] + writes[1], 'Lost or duplicate updates');
  writeFileSync(reportPath, JSON.stringify({ writes, jobs, processedDuringRun, processed }, null, 2) + '\n');
}

let created = false;
try {
  await pool.query(`CREATE TABLE ${table} (author_id bigint PRIMARY KEY, queued integer DEFAULT 0, processed integer DEFAULT 0)`);
  created = true;
  const seed = await pool.query(`INSERT INTO ${table} (author_id) SELECT id FROM public.authors`);
  assert.equal(seed.rowCount, 10, 'Expected the seeded Chirper fixture');
  await measure();
} finally {
  try {
    if (created) await pool.query(`DROP TABLE ${table}`);
  } finally {
    await pool.end();
  }
}
