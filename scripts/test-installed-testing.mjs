/** Fresh tarball consumer: public declarations, real App process and virtual CLI.
 * Usage: node scripts/test-installed-testing.mjs <tarball>…
 * Every workspace package's tarball (`npm pack --workspaces`): mistri needs @mistriwork/kit, @mistriwork/ui and
 * @mistriwork/engine at its own version, which the registry may not have yet, so every one is installed from the files. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const tarballs = process.argv.slice(2);
assert.ok(tarballs.length, "Pass the built packages' tarballs.");
const directory = await mkdtemp(join(tmpdir(), 'mistri-installed-testing-'));
const run = promisify(execFile),
  require = createRequire(import.meta.url);
const environment = { ...process.env };
for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'TSX_TSCONFIG_PATH']) delete environment[key];
const options = { cwd: directory, env: environment, timeout: 120000, maxBuffer: 1024 * 1024 };
try {
  await writeFile(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const typescript = JSON.parse(await readFile(require.resolve('typescript/package.json'), 'utf8')).version;
  const nodeTypes = JSON.parse(await readFile(require.resolve('@types/node/package.json'), 'utf8')).version;
  /* TypeScript 7's compiler is a native binary in an optional package per platform, which --omit=optional
     drops with the database drivers it is here to leave out; name this platform's one so tsc can run. */
  const compiler = `@typescript/typescript-${process.platform}-${process.arch}@${typescript}`;
  // The two signed-in projects also need the auth packages excluded by --omit=optional.
  const { optionalDependencies } = JSON.parse(await readFile(new URL('../packages/mistri/package.json', import.meta.url), 'utf8'));
  const auth = Object.entries(optionalDependencies)
    .filter(([name]) => name === 'better-auth' || name.startsWith('@better-auth/'))
    .map(([name, version]) => name + '@' + version);
  // --omit=peer can place these under better-auth, out of reach of its sibling core package.
  const { packages } = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  for (const name of ['better-call', '@better-auth/utils']) auth.push(name + '@' + packages['node_modules/' + name].version);
  await run(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--omit=optional',
      '--omit=peer',
      '--no-audit',
      '--no-fund',
      ...tarballs.map((tarball) => resolve(tarball)),
      `typescript@${typescript}`,
      compiler,
      ...auth,
      `@types/node@${nodeTypes}`,
    ],
    options,
  );
  // Rebuild the released source with just the packages an App author receives.
  const release = new URL('../test/fixtures/releases/1.15.7/', import.meta.url);
  const source = (await readFile(new URL('tick.ts.txt', release), 'utf8')).replaceAll('\r\n', '\n');
  assert.equal(createHash('sha256').update(source).digest('hex'), '760da0f02bb61dd973595cc09c2b52b733dd7f35cd9f12f4e592aedbdfd350cf');
  await access(join(directory, 'node_modules/@mistriwork/mistri/schema/app.mjs'));
  await mkdir(join(directory, 'old-tick'));
  await writeFile(join(directory, 'old-tick/app.ts'), source);
  await cp(new URL('tick.sql', release), join(directory, 'tick.sql'));
  const publishing = new URL('../test/fixtures/releases/1.15.11/', import.meta.url);
  await mkdir(join(directory, 'old-news'));
  const modules = {
    'app.ts': '8e4fa1bfe75b464f1858a7b52a81bc7eeae8688e04a90d6c3fde4047863ccf53',
    'commands.ts': '71537c0eab6171540bcf5bc1f8c523712ee96ccb0fb4f3276fbd9e6ac2470352',
    'mistri-schema.d.ts': 'c8c0ce10aae46499d5949325c0920acf8b2c7717c5e0e0c62cf1da4ddfb5bdba',
  };
  for (const [name, digest] of Object.entries(modules)) {
    const original = (await readFile(new URL(name + '.txt', publishing), 'utf8')).replaceAll('\r\n', '\n');
    assert.equal(createHash('sha256').update(original).digest('hex'), digest, name);
    await writeFile(join(directory, 'old-news', name), original);
  }
  await writeFile(
    join(directory, 'consumer.ts'),
    `
import { createTestWorkspace, startTestApp, startTestSuite, createTestClock, validateTestApp, assertAuthorizationMatrix, defineService, startService, type TestHost, type TestClient } from '@mistriwork/mistri/testing';
const clock: number = createTestClock(0).now();
const service = defineService({ name: 'typed', state: { count: 0 }, routes: [{ id: 'read', match: { method: 'GET', path: '/ready' }, reply: context => ({ body: { count: ++context.state.count, now: context.clock.now() } }) }] });
async function check(): Promise<void> {
  await using workspace = await createTestWorkspace();
  const host: TestHost = await startTestApp({ workspace, directory: workspace.path('app') });
  const client: TestClient = host.client();
  await assertAuthorizationMatrix([{ name: 'ready', client, path: '/readyz', status: 200 }]);
  const suite = await startTestSuite({ workspace, configuration: { apps: [] } });
  const account: string = await suite.account({ email: 'user@example.test', name: 'User', password: 'test-password' });
  await suite.grant({ appId: 'app', subjectId: account, roles: ['reader'], expectedRevision: 0 });
  await startService(service); await validateTestApp(workspace.path('app')); void clock;
}
void check;
`,
  );
  await writeFile(
    join(directory, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: ['node'],
      },
      include: ['consumer.ts'],
    }),
  );
  await run(process.execPath, ['node_modules/typescript/bin/tsc', '--project', 'tsconfig.json'], options);
  await writeFile(
    join(directory, 'service.mjs'),
    `import { defineService } from '@mistriwork/mistri/testing'; export default defineService({ name: 'installed-cli', routes: [{ id: 'ping', match: { method: 'GET', path: '/ping' }, reply: { body: { pong: true } } }] });\n`,
  );
  await cp(new URL('../test/fixtures/apps/loaner-desk/', import.meta.url), join(directory, 'loaner-desk'), { recursive: true });
  await writeFile(
    join(directory, 'smoke.mjs'),
    `
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestWorkspace, startTestApp, validateTestApp, defineService, startService } from '@mistriwork/mistri/testing';
assert.ok(import.meta.resolve('@mistriwork/mistri/testing').endsWith('/node_modules/@mistriwork/mistri/dist/server/testing.js'));
await assert.rejects(import('@mistriwork/mistri/src/server/testing/host.js'), error => error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED');
// Exercise a real commands.ts against the packed SDK, outside the workspace.
assert.equal((await validateTestApp('loaner-desk')).id, 'loaner-desk');
await using workspace = await createTestWorkspace();
const tick = await workspace.database('tick.db', db => db.exec(readFileSync('tick.sql', 'utf8')));
writeFileSync('tick.json', JSON.stringify({ connections: [{ name: 'tick', url: tick, writable: true }] }));
const build = execFileSync(process.execPath, [
  'node_modules/@mistriwork/mistri/dist/server/index.js', 'build', '--app', 'old-tick', '--config', 'tick.json', '--out', 'built-tick'
], { encoding: 'utf8', timeout: 60000 });
assert.match(build, /typecheck: passed/);
const upgraded = await startTestApp({ workspace, directory: 'built-tick', database: tick });
const client = upgraded.client();
assert.equal((await client.request('/readyz')).status, 200);
const view = { id: 'tasks', name: 'Tasks', base: 'task', columns: ['id', 'name', 'is_overdue'].map(path => ({ path })) };
const response = await client.request('/api/view/run', { method: 'POST', json: { app: 'tick', view } });
assert.equal(response.status, 200);
const { rows } = await response.json();
assert.deepEqual(rows.sort((a, b) => a.id - b.id).map(row => [row.id, row.name, row.is_overdue]),
  [[1, 'Existing task', 1], [2, 'Finished task', 0]]);
console.log('Installed CLI rebuilt v1.15.7 Tick and read its existing tasks.');
const cli = 'node_modules/@mistriwork/mistri/dist/server/index.js';
const news = await workspace.database('news.db',db=>db.exec("CREATE TABLE article(id INTEGER PRIMARY KEY, body TEXT NOT NULL, published_at DATETIME NOT NULL); INSERT INTO article VALUES (17, 'Existing article', '2025-01-01T00:00:00Z')"));
writeFileSync('news.json', JSON.stringify({connections:[{name:'publishing',url:news,writable:true}]}));
execFileSync(process.execPath,[cli,'migrate','stores','up','--app','old-news','--config','news.json'],{encoding:'utf8',timeout:30000});
const builtNews = execFileSync(process.execPath,[cli,'build','--app','old-news','--config','news.json','--out','built-news'],{encoding:'utf8',timeout:60000});
assert.match(builtNews,/typecheck: passed/);
const studio = await startTestApp({workspace,directory:'built-news',database:news});
const reader = await studio.as('reader');
const articles = await reader.rows('article',{limit:2});
assert.ok(articles.ok && articles.value.length===1 && articles.value[0].id===17);
console.log('Installed CLI rebuilt v1.15.11 Studio news and served the existing article to a reader.');
const database = await workspace.database('business.db', db => db.exec('CREATE TABLE note(id INTEGER PRIMARY KEY, body TEXT)'));
await workspace.write('app/app.json', { id: 'installed-notes', name: 'Installed notes', resources: { note: {} }, views: { notes: { kind: 'list', from: 'note' } }, home: 'notes', nav: ['notes'] });
assert.equal((await validateTestApp(workspace.path('app'))).id, 'installed-notes');
const host = await startTestApp({ workspace, directory: workspace.path('app'), database });
assert.equal((await host.client().request('/readyz')).status, 200);
await using service = await startService(defineService({ name: 'installed', state: { count: 0 }, routes: [{ id: 'ping', match: { method: 'POST', path: '/ping' }, reply: ({ state }) => ({ body: { count: ++state.count } }) }] }));
assert.deepEqual(await (await fetch(service.url + '/ping', { method: 'POST' })).json(), { count: 1 });
service.verify({ method: 'POST', path: '/ping' }, { times: 1 });
const child = spawn(process.execPath, ['node_modules/@mistriwork/mistri/dist/server/index.js', 'virtual', 'service.mjs', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stdout.on('data', value => { logs += value; }); child.stderr.on('data', value => { logs += value; });
const exited = once(child, 'exit');
try {
  const deadline = Date.now() + 15000;
  while (!logs.includes('Virtual service listening on ') && Date.now() < deadline && child.exitCode === null) await delay(20);
  const url = /Virtual service listening on (http:\\/\\/127\\.0\\.0\\.1:\\d+)/.exec(logs)?.[1];
  assert.ok(url, logs);
  assert.deepEqual(await (await fetch(url + '/ping')).json(), { pong: true });
} finally { child.kill('SIGTERM'); }
const [code] = await exited; assert.equal(code, 0, logs);
console.log('Installed testing declarations, App host, embedded service and virtual CLI passed.');
`,
  );
  // The worker must recognize a declaration from the installed workflows entry point.
  await writeFile(
    join(directory, 'expense.mjs'),
    `
import { defineEvent, shape, text } from '@mistriwork/mistri/commands';
import { defineWorkflow } from '@mistriwork/mistri/workflows';
const filed = defineEvent('expense.filed', shape({ id: text() }));
export const review = defineWorkflow({
  runAs: 'reviewer', start: { event: filed, key: e => e.id },
  async run(w) { await w.sleep('delay', '1 day'); await w.run('notify', 'notifyStaff', { input: {} }); },
});
`,
  );
  await writeFile(
    join(directory, 'review.json'),
    JSON.stringify({
      start: '2026-06-01T00:00:00Z',
      event: { id: 'expense1' },
      commands: { notifyStaff: {} },
      steps: [{ restart: true }, { advance: 86400000 }],
    }),
  );
  const simulation = await run(
    process.execPath,
    [
      'node_modules/@mistriwork/mistri/dist/server/index.js',
      'simulate',
      'expense.mjs',
      '--workflow',
      'review',
      '--scenario',
      'review.json',
      '--json',
    ],
    options,
  );
  assert.deepEqual(
    JSON.parse(simulation.stdout).frames.map((frame) => frame.executed),
    [[], [], ['notifyStaff']],
  );
  const result = await run(process.execPath, ['smoke.mjs'], options);
  assert.equal(await readFile(join(directory, 'old-tick/app.ts'), 'utf8'), source);
  process.stdout.write(result.stdout);
  // A generated project resolves the packed testing kit without the workspace loader.
  await run(
    process.execPath,
    ['node_modules/@mistriwork/mistri/dist/server/index.js', 'new', '--template', 'approvals', 'Expenses'],
    options,
  );
  const expense = { ...options, cwd: join(directory, 'expenses') };
  await run(process.execPath, ['--test', 'tests/approval.test.ts'], expense);
  console.log('Installed approval template passed its generated acceptance test.');
  await rm(directory, { recursive: true, force: true });
} catch (error) {
  console.error(`Consumer artifacts preserved at ${directory}`);
  if (error.stdout) console.error(error.stdout);
  if (error.stderr) console.error(error.stderr);
  throw error;
}
