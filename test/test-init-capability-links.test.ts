/**
 * Regression coverage for `mistri test init` on an App declaring capability links (`resources.<t>.links`):
 * generated `tests/start.ts`, `tests/journeys.test.ts`, and `tests/permissions.test.ts` write cleanly,
 * `hostFormKey()` supplies a valid signing key automatically when `MISTRI_FORM_KEY` is unset, and
 * link-minting / link-targeted commands appear cleanly in the permissions matrix.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { runTestCommand } from '../packages/mistri/src/server/cli/testInit.js';
import { hostFormKey } from '../packages/mistri/src/server/testing/host.js';

test('hostFormKey provides a >=32-byte key by default and preserves an explicit MISTRI_FORM_KEY', () => {
  const generated = hostFormKey({});
  assert.ok(generated.length >= 64, `expected 32-byte hex key, got length ${generated.length}`);
  assert.equal(
    hostFormKey({ MISTRI_FORM_KEY: 'explicit-form-key-for-links-test-0123456789' }),
    'explicit-form-key-for-links-test-0123456789',
  );
});

test('mistri test init generates a clean starter test suite for an App with capability links', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-test-init-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, 'intake.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE application (
      id INTEGER PRIMARY KEY,
      applicant TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'submitted',
      zip TEXT NOT NULL DEFAULT '94110'
    );
    INSERT INTO application (id, applicant, status, zip) VALUES (1, 'Ada Lovelace', 'submitted', '94110');
  `);
  db.close();
  migrateSqliteCommandJournal(dbPath);

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'intake-test-app', type: 'module' }, null, 2));
  writeFileSync(join(dir, 'mistri.json'), JSON.stringify({ connections: [{ name: 'main', url: './intake.db', writable: true }] }, null, 2));

  writeFileSync(
    join(dir, 'commands.ts'),
    `import { defineCommand, defineCommands, shape, text } from '@mistriwork/mistri/commands';

export default defineCommands({
  sendLink: defineCommand({
    source: 'main',
    target: 'application',
    read: ['application'],
    output: shape({ url: text() }),
    async handle({ links }) {
      const minted = await links.mint('applicant');
      return { url: minted.url };
    },
  }),
  withdraw: defineCommand({
    source: 'main',
    target: 'application',
    read: ['application'],
    write: ['application'],
    async handle({ db, record }) {
      await db.application.update(record, { status: 'withdrawn' });
    },
  }),
});
`,
  );

  writeFileSync(
    join(dir, 'app.ts'),
    `import { defineApp } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'intake',
  name: 'Intake',
  sources: { main: { connection: 'main', default: true } },
  auth: {
    providers: ['email'],
    roles: {
      staff: { read: ['application'], commands: ['sendLink'] },
    },
  },
  resources: {
    application: {
      access: 'write',
      actions: {
        sendLink: { label: 'Send link', command: 'sendLink' },
      },
      links: {
        applicant: {
          show: ['applicant', 'status'],
          commands: ['withdraw'],
          expires: '7 days',
          confirm: { zip: 'ZIP code' },
        },
      },
    },
  },
  views: {
    applications: { kind: 'list', from: 'application', label: 'Applications' },
  },
  home: 'applications',
  nav: ['applications'],
});
`,
  );

  const code = await runTestCommand(['init', '--app', dir]);
  assert.equal(code, 0, 'mistri test init should exit 0 on an App declaring capability links');

  for (const file of ['tests/start.ts', 'tests/journeys.test.ts', 'tests/permissions.test.ts']) {
    assert.ok(existsSync(join(dir, file)), `expected generated ${file}`);
  }

  const start = readFileSync(join(dir, 'tests/start.ts'), 'utf8');
  assert.match(start, /startTestApp/);

  const permissions = readFileSync(join(dir, 'tests/permissions.test.ts'), 'utf8');
  assert.match(permissions, /role: 'staff', read: 'application', allowed: true/);
  assert.match(permissions, /role: 'staff', write: 'application', allowed: false/);
  assert.match(permissions, /role: 'staff', command: 'sendLink', on: 'application', allowed: true/);
  assert.match(permissions, /role: 'staff', command: 'withdraw', on: 'application', allowed: false/);

  const journeys = readFileSync(join(dir, 'tests/journeys.test.ts'), 'utf8');
  assert.match(journeys, /test\('staff:/);
  assert.match(journeys, /sendLink/);
});
