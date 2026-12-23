/*
 * What says that a PostgreSQL database lacks the schema epoch store (stores/schemaEpochAdvice.ts): `mistri check`,
 * as information that never fails it, and a server once it listens. Only of an App whose writes would read it, and
 * nothing once it is made.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Registry } from '../packages/engine/src/server/connections.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { sayEpochless } from '../packages/mistri/src/server/cli/serveLifecycle.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import { schemaEpochAdvice } from '../packages/mistri/src/server/stores/schemaEpochAdvice.js';
import { ROOT, childEnv, runCli } from './appApiCli.js';
import { pgClient, uuidPostgresDatabase } from './support/tenantDialects.js';

const LIVE = process.env.TABLEWALK_TEST_PG;
const src = (path: string) => JSON.stringify(pathToFileURL(join(ROOT, path)).href);

const registryOf = (url: string, writable = true) => {
  const config = { id: 'desk', name: 'desk', url, writable };
  return { active: 'desk', list: () => [config], configs: () => [config] } as unknown as Registry;
};
const app = (more: object = {}) => ({ app: { id: 'desk', name: 'Desk', connection: 'desk', ...more } }) as unknown as LoadedApp;

test('nothing is asked where no command would read the store, and a database that does not answer says nothing', async () => {
  const nowhere = 'postgres://nobody@127.0.0.1:1/none';
  assert.equal(await schemaEpochAdvice(registryOf('desk.db'), app(), true), undefined, 'SQLite has its own epoch');
  assert.equal(await schemaEpochAdvice(registryOf(nowhere), app(), false), undefined, 'no commands');
  assert.equal(await schemaEpochAdvice(registryOf(nowhere, false), app(), true), undefined, 'not writable');
  assert.equal(await schemaEpochAdvice(registryOf(nowhere), app(), true), undefined, 'no answer');
});

test(
  'mistri check and a start say when the schema epoch store is missing, and stop once it is made',
  { skip: !LIVE, timeout: 120_000 },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mistri-epoch-advice-'));
    const database = await uuidPostgresDatabase('epoch_advice');
    const control = await pgClient(database.url);
    try {
      await control.query('CREATE TABLE job (id serial PRIMARY KEY, title text NOT NULL)');
      const dir = join(directory, 'desk');
      mkdirSync(dir);
      writeFileSync(
        join(dir, 'app.json'),
        JSON.stringify({
          id: 'desk',
          name: 'Desk',
          sources: { desk: { connection: 'desk', default: true } },
          resources: { job: { access: 'write' } },
          auth: { providers: ['email'], store: join(directory, 'auth.db'), roles: { clerk: { read: true, commands: ['stamp'] } } },
          views: { jobs: { kind: 'list', from: 'job' } },
          home: 'jobs',
        }),
      );
      writeFileSync(
        join(dir, 'commands.mjs'),
        `import { defineCommand, defineCommands } from ${src('packages/mistri/src/server/commands.ts')};
export default defineCommands({ stamp: defineCommand({ source: 'desk', target: 'job', targets: 'none',
  async handle({ db }) { await db.job.insert({ title: 'x' }); } }) });
`,
      );
      const config = join(directory, 'mistri.json');
      writeFileSync(config, JSON.stringify({ connections: [{ name: 'desk', url: database.url, writable: true }] }));
      const env = childEnv({
        XDG_CONFIG_HOME: join(directory, 'config'),
        DATABASE_URL: '',
        BETTER_AUTH_SECRET: 'synthetic-epoch-advice-secret-at-least-thirty-two-characters',
      });
      const flags = ['--app', dir, '--commands', join(dir, 'commands.mjs'), '--config', config];
      assert.equal((await runCli(['migrate', 'stores', 'up', ...flags], env)).code, 0);
      const check = async () => {
        const ran = await runCli(['check', ...flags, '--json'], env);
        const report = JSON.parse(ran.out) as { problems: { code: string; severity: string; message: string; fix?: string }[] };
        return { code: ran.code, found: report.problems.filter((problem) => problem.code === 'schema-epoch-missing') };
      };
      const registry = registryOf(database.url);
      const said = async (opts: { commands?: string; dev?: boolean }) => {
        const lines: string[] = [];
        const log = console.log;
        console.log = (line: string) => void lines.push(line);
        try {
          await sayEpochless(registry, [app(), app()], opts as Parameters<typeof sayEpochless>[2]);
        } finally {
          console.log = log;
        }
        return lines;
      };

      const without = await check();
      assert.equal(without.found.length, 1);
      assert.equal(without.found[0]!.severity, 'info');
      assert.match(without.found[0]!.message, /^"desk" has no schema epoch store/);
      assert.match(without.found[0]!.fix!, /provisionStores\(\{ postgres: <url> \}, \{ only: \['schema-epoch'\] \}\)/);
      assert.ok(!JSON.stringify(without.found).includes(database.url), 'and never the address');
      const lines = await said({ commands: 'commands.mjs' });
      assert.equal(lines.length, 1, 'once a database, however many Apps it serves');
      assert.match(lines[0]!, /^mistri: "desk" has no schema epoch store.*event triggers\.$/);
      assert.deepEqual(await said({ commands: 'commands.mjs', dev: true }), [], 'mistri dev starts at every save');

      await provisionStores({ postgres: database.url }, { only: ['schema-epoch'] });
      const made = await check();
      assert.deepEqual(made.found, []);
      assert.equal(made.code, without.code, 'the finding never changed the exit code');
      assert.deepEqual(await said({ commands: 'commands.mjs' }), []);
    } finally {
      await control.end();
      await database.drop();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
