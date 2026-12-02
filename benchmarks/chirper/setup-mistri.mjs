import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { loadApp } from '../../packages/mistri/dist/server/app/apps.js';
import { migratePostgresAuthStore } from '../../packages/mistri/dist/adapters/auth/postgresAuthStore.js';

const BENCH_DIR = import.meta.dirname;
const REPO_ROOT = resolve(BENCH_DIR, '../..');
const AUTH_URL = process.env.MISTRI_BENCH_AUTH_URL ?? 'postgres://bench:bench@127.0.0.1:54329/chirper_auth';
const APP_DIR = join(BENCH_DIR, 'mistri/app');
const CONFIG = join(BENCH_DIR, 'mistri/mistri.json');
const CLI = join(REPO_ROOT, 'packages/mistri/dist/server/index.js');

await migratePostgresAuthStore(AUTH_URL);

const client = new pg.Client({ connectionString: AUTH_URL });
await client.connect();
try {
  await client.query(`
    INSERT INTO mistri.auth_user(id, name, email, "emailVerified", "createdAt", "updatedAt", role, banned)
    VALUES ('reader', 'Reader', 'reader@example.test', true, now(), now(), 'reader', false)
    ON CONFLICT (id) DO NOTHING
  `);
} finally {
  await client.end();
}

const loaded = await loadApp(APP_DIR);
writeFileSync(join(APP_DIR, 'authority.lock'), loaded.authority.report);

const storeId = randomUUID();
const env = {
  ...process.env,
  MISTRI_OPEN: '0',
  MISTRI_WORKERS: '1',
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? 'bench-chirper-secret-at-least-thirty-two-characters-long',
};

const runMistri = (args) =>
  execFileSync(process.execPath, ['--conditions=mistri-built', CLI, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
  });

console.log('Provisioning API token store...');
runMistri(['api-token', 'provision', '--app', APP_DIR, '--config', CONFIG, '--store-id', storeId]);

console.log('Issuing reader API token...');
const issuedRaw = runMistri([
  'api-token',
  'issue',
  '--app',
  APP_DIR,
  '--config',
  CONFIG,
  '--store-id',
  storeId,
  '--subject',
  'reader',
  '--actor',
  'reader',
  '--role',
  'reader',
  '--label',
  'Benchmark reader',
  '--expires-at',
  '2030-01-01T00:00:00Z',
]);
const issued = JSON.parse(issuedRaw).result;
writeFileSync(join(BENCH_DIR, 'mistri-token.txt'), issued.token);
console.log('Issued token ID:', issued.tokenId);
