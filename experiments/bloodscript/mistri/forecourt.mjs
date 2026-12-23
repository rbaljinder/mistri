/** Forecourt, seeded once and served from the built mistri, drawn by React or by BloodScript. */
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SERVER = join(REPO, 'packages/mistri/dist/server/index.js');
const APP = join(REPO, 'test/fixtures/apps/forecourt');

/** Why this machine cannot serve it, or nothing. */
export const missing = () =>
  Number(process.versions.node.split('.')[0]) < 24
    ? 'mistri needs Node 24'
    : existsSync(SERVER)
      ? ''
      : 'build mistri first: npm run build, at the repository root';

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer().once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

export function seed() {
  const dir = mkdtempSync(join(tmpdir(), 'bloodscript-forecourt-'));
  const db = join(dir, 'forecourt.db');
  execFileSync(process.execPath, ['--import', 'tsx', 'test/fixtures/databases/forecourt/seed.mjs', db], { cwd: REPO, stdio: 'pipe' });
  return { dir, db, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** @param {'react' | 'blood'} by */
export async function serve({ dir, db }, by) {
  // A database each, so neither server waits on the other's.
  const mine = join(dir, `${by}.db`);
  cpSync(db, mine);
  writeFileSync(`${mine}.json`, readFileSync(`${db}.json`, 'utf8').replaceAll(JSON.stringify(db), JSON.stringify(mine)));
  const drawn = join(dir, `${by}.drawn`);
  writeFileSync(drawn, '');
  const port = await freePort();
  const hook = by === 'blood' ? ['--import', new URL('./hook.mjs', import.meta.url).href] : [];
  const args = [
    '--config',
    `${mine}.json`,
    '--app',
    APP,
    '--commands',
    `${APP}/commands.ts`,
    '--policy',
    `${APP}/policy.ts`,
    '--port',
    `${port}`,
  ];
  const child = spawn(process.execPath, [...hook, '--conditions=mistri-built', SERVER, ...args], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(dir, `${by}-xdg`),
      MISTRI_OPEN: '0',
      BS_DRAWN: drawn,
      BETTER_AUTH_SECRET: 'disposable-forecourt-secret-of-thirty-two-characters',
      MISTRI_AUTH_ADMIN_EMAIL: 'staff@forecourt.example.test',
      MISTRI_AUTH_ADMIN_PASSWORD: 'disposable-forecourt-password',
    },
  });
  let log = '';
  await new Promise((done, fail) => {
    const late = setTimeout(() => fail(new Error(`no answer in 30 s:\n${log}`)), 30_000);
    const hear = (chunk) => {
      log += chunk;
      if (!log.includes('Listening on ')) return;
      clearTimeout(late);
      done();
    };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    child.once('exit', (code) => fail(new Error(`it ended with ${code}:\n${log}`)));
  });
  return {
    origin: `http://127.0.0.1:${port}`,
    rooms: () =>
      readFileSync(drawn, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    stop: () =>
      new Promise((done) => {
        child.removeAllListeners('exit').once('exit', done);
        child.kill();
      }),
  };
}

/** A page as a signed-out visitor is sent it, and the pane the server drew in it. */
export async function visit(origin, path) {
  const answer = await fetch(origin + path);
  const html = (await answer.text()).replaceAll(origin, 'http://forecourt');
  return { status: answer.status, html, pane: /<article class="public-document">[\s\S]*?<\/article>/.exec(html)?.[0] };
}
