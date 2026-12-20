/**
 * Collaborative conflict resolution & soft-lock guard in two independent Chromium
 * browser contexts (Wave 3, v1.11.0):
 *   - Alice and Bob open the same versioned record (`/tickets/1`, `live: true`,
 *     optimistic concurrency `version` column);
 *   - Alice enters Edit mode -> Bob enters Edit mode and sees the non-blocking
 *     soft-lock warning banner naming Alice (`[data-soft-lock="active"]`);
 *   - Alice changes `title` and saves (`version` advances 1 -> 2);
 *   - Bob changes `title` (conflicting) and `notes` (non-conflicting) and clicks
 *     Save changes -> `RecordConflictDialog` opens showing both values for `title`
 *     plus Bob's non-conflicting `notes` edit;
 *   - Bob selects resolution (`Take theirs` for `title`) and clicks `Apply & save`
 *     -> save retries cleanly against `version` 2, persists resolved values
 *     (`title` from Alice, `notes` from Bob, `version` advances to 3).
 */
import type { BrowserContext } from '@playwright/test';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { provisionSqliteLiveChange } from '../packages/mistri/src/adapters/live/sqliteLiveChange';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory';
import { withFreePort } from './support/freePort';
import { expect, test } from './support/harness';
import { spawn } from './support/spawned';

const APP_ID = 'conflict-workspace';

async function startConflictApp() {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-conflict-e2e-'));
  const database = join(directory, 'tickets.db');
  let child: ReturnType<typeof spawn> | undefined;
  const stop = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      const force = setTimeout(() => child?.kill('SIGKILL'), 5000);
      try {
        await closed;
      } finally {
        clearTimeout(force);
      }
    }
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    const db = new DatabaseSync(database);
    try {
      db.exec(`
        CREATE TABLE ticket (
          id INTEGER PRIMARY KEY,
          title TEXT NOT NULL,
          notes TEXT NOT NULL,
          status TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TRIGGER ticket_bump_version
          AFTER UPDATE OF title, notes, status ON ticket
        BEGIN
          UPDATE ticket SET version = OLD.version + 1 WHERE id = NEW.id;
        END;
        INSERT INTO ticket (id, title, notes, status, version)
        VALUES (1, 'Initial ticket title', 'Initial ticket notes', 'open', 1);
      `);
    } finally {
      db.close();
    }
    provisionSqliteLiveChange(database);
    provisionSqliteRecordHistory(database);

    const config = join(directory, 'connections.json');
    writeFileSync(config, JSON.stringify({ connections: [{ name: 'ops', url: database, writable: true }] }));
    const authoring = join(directory, 'app');
    mkdirSync(authoring);
    const appPath = join(authoring, 'app.ts');
    writeFileSync(
      appPath,
      `import { defineApp, navGroup, page, history } from ${JSON.stringify(pathToFileURL(resolve('packages/mistri/schema/app.mjs')).href)};
export default defineApp({
  id: '${APP_ID}',
  name: 'Conflict workspace',
  live: true,
  connection: 'ops',
  auth: {
    providers: ['email'],
    signUp: 'open',
    defaultRole: 'agent',
    store: ${JSON.stringify(join(directory, 'sessions.db'))},
    roles: { agent: { read: true, write: true } },
  },
  resources: {
    ticket: { access: 'write' },
  },
  views: {
    tickets: { kind: 'list', label: 'Tickets', from: 'ticket', show: ['title', 'status', 'id'], open: 'page' },
  },
  pages: {
    ticket: page('ticket', [{ kind: 'fields', show: ['title', 'notes', 'status'], columns: 2 }, history()]),
  },
  home: 'tickets',
  nav: [navGroup('records', 'Records', ['tickets'])],
  ui: { shell: { placement: 'top' } },
});
`,
    );

    const origin = await withFreePort(async (port) => {
      child = spawn(
        process.execPath,
        ['--import', 'tsx', 'packages/mistri/src/server/index.ts', '--config', config, '--app', appPath, '--port', String(port)],
        {
          env: {
            ...process.env,
            DATABASE_URL: '',
            XDG_CONFIG_HOME: join(directory, 'xdg'),
            MISTRI_OPEN: '0',
            BETTER_AUTH_SECRET: 'isolated-conflict-e2e-secret-at-least-thirty-two-characters',
            MISTRI_AUTH_ADMIN_EMAIL: '',
            MISTRI_AUTH_ADMIN_PASSWORD: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const proc = child;
      let log = '';
      proc.stdout!.on('data', (chunk) => {
        log += String(chunk);
      });
      proc.stderr!.on('data', (chunk) => {
        log += String(chunk);
      });
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => done(new Error(`Conflict fixture startup timed out: ${log}`)), 30_000);
        const onData = () => {
          if (log.includes('Listening on ')) done();
        };
        const onExit = () => done(new Error(`Conflict fixture exited during startup: ${log}`));
        const done = (error?: Error) => {
          clearTimeout(timer);
          proc.stdout!.off('data', onData);
          proc.off('exit', onExit);
          proc.off('error', done);
          if (error) rejectReady(error);
          else resolveReady();
        };
        proc.stdout!.on('data', onData);
        proc.once('exit', onExit);
        proc.once('error', done);
        onData();
      });
      return `http://127.0.0.1:${port}`;
    });

    const accounts = await Promise.all(
      ['alice', 'bob'].map(async (name) => {
        const credentials = {
          name: `${name[0].toUpperCase()}${name.slice(1)}`,
          email: `${name}@example.test`,
          password: `conflict-fixture-${name}-password`,
        };
        const res = await fetch(`${origin}/api/auth/sign-up/email`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify(credentials),
          signal: AbortSignal.timeout(10_000),
        });
        const data = await res.json();
        if (!res.ok || typeof data.user?.id !== 'string') throw new Error(`Signup failed: ${JSON.stringify(data)}`);
        return { ...credentials, id: data.user.id as string };
      }),
    );

    const sessions = new DatabaseSync(join(directory, 'sessions.db'));
    try {
      sessions.prepare('UPDATE "user" SET emailVerified = 1').run();
    } finally {
      sessions.close();
    }

    return { origin, accounts, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

test.describe('collaborative conflict resolution & soft-lock guard (v1.11.0)', () => {
  test.setTimeout(60_000);
  let app: Awaited<ReturnType<typeof startConflictApp>>;

  test.beforeEach(async () => {
    app = await startConflictApp();
  });

  test.afterEach(async () => {
    await app?.stop();
  });

  async function signedInPage(browser: import('@playwright/test').Browser, who: 0 | 1, path: string) {
    const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const account = app.accounts[who];
    const signed = await context.request.post(`${app.origin}/api/auth/sign-in/email`, {
      headers: { origin: app.origin },
      data: { email: account.email, password: account.password },
    });
    expect(signed.ok()).toBe(true);
    const page = await context.newPage();
    await page.goto(`${app.origin}${path}`);
    return { context, page };
  }

  async function readTicket(context: BrowserContext) {
    const res = await context.request.post(`${app.origin}/api/view/run?app=${APP_ID}`, {
      headers: { origin: app.origin },
      data: {
        count: 'none',
        view: {
          id: 'e2e:ticket',
          name: 'ticket',
          base: 'ticket',
          columns: [{ path: 'id' }, { path: 'title' }, { path: 'notes' }, { path: 'status' }, { path: 'version' }],
          filter: { groups: [[{ path: 'id', op: '=', value: 1 }]] },
          limit: 1,
        },
      },
    });
    expect(res.ok()).toBe(true);
    const body = (await res.json()) as {
      rows: Array<{ id: number; title: string; notes: string; status: string; version: number }>;
    };
    return body.rows[0];
  }

  test('shows soft-lock banner when teammate edits and resolves 409 conflict via 3-way merge dialog', async ({ browser }) => {
    const alice = await signedInPage(browser, 0, '/tickets/1');
    await expect(alice.page.getByText('Initial ticket title').locator('visible=true').first()).toBeVisible();

    const bob = await signedInPage(browser, 1, '/tickets/1');
    await expect(bob.page.getByText('Initial ticket title').locator('visible=true').first()).toBeVisible();

    // Wait for presence exchange before entering edit mode.
    await expect(bob.page.locator('.record-presence')).toContainText('Alice is viewing', { timeout: 10_000 });

    // 1. Alice enters Edit mode on Title -> Bob sees Alice is editing.
    await alice.page
      .getByRole('button', { name: /^Edit Title(?: |$)/ })
      .first()
      .click();
    await expect(bob.page.locator('.record-presence')).toContainText('Alice is editing', { timeout: 10_000 });

    // 2. Bob enters Edit mode on Title -> Bob sees the soft-lock warning banner naming Alice.
    await bob.page
      .getByRole('button', { name: /^Edit Title(?: |$)/ })
      .first()
      .click();
    const softLockBanner = bob.page.locator('[data-soft-lock="active"]');
    await expect(softLockBanner).toBeVisible({ timeout: 10_000 });
    await expect(softLockBanner).toHaveAttribute('role', 'status');
    await expect(softLockBanner).toContainText(
      'Alice is currently editing title on this record. Saving may overwrite or conflict with their changes.',
    );

    // 3. Alice edits Title and saves -> version advances from 1 to 2.
    const aliceTitleInput = alice.page.getByRole('textbox', { name: 'Title', exact: true }).first();
    await aliceTitleInput.fill('Alice saved title');
    await alice.page.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(async () => (await readTicket(alice.context)).version, { timeout: 10_000 }).toBe(2);
    expect((await readTicket(alice.context)).title).toBe('Alice saved title');

    // 4. Bob edits Title (conflicting) and Notes (non-conflicting) and clicks Save changes -> 409 opens RecordConflictDialog.
    const bobTitleInput = bob.page.getByRole('textbox', { name: 'Title', exact: true }).first();
    await bobTitleInput.fill('Bob conflicting title');
    await bob.page
      .getByRole('button', { name: /^Edit Notes(?: |$)/ })
      .first()
      .click();
    const bobNotesInput = bob.page.getByRole('textbox', { name: 'Notes', exact: true }).first();
    await bobNotesInput.fill('Bob merged notes');
    await bob.page.getByRole('button', { name: 'Save changes' }).click();

    const dialog = bob.page.getByRole('dialog', { name: 'Resolve save conflict' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toContainText('version 2');

    const titleConflict = dialog.locator('[data-conflict-field="title"]');
    await expect(titleConflict).toBeVisible();
    await expect(titleConflict).toContainText('Bob conflicting title');
    await expect(titleConflict).toContainText('Alice saved title');
    await expect(titleConflict).toContainText('Initial ticket title');

    // Bob's non-conflicting Notes change is shown in the auto-applied section.
    await expect(dialog.locator('[data-conflict-auto="yours"]')).toContainText('Bob merged notes');

    // 5. Bob picks "Take theirs" for Title (keeping Alice's Title + Bob's Notes) and clicks "Apply & save".
    await titleConflict.getByRole('button', { name: 'Take theirs' }).click();
    await dialog.getByRole('button', { name: 'Apply & save' }).click();

    // Dialog closes and merged values persist cleanly with version advancing to 3.
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
    await expect
      .poll(() => readTicket(bob.context), { timeout: 10_000 })
      .toEqual({
        id: 1,
        title: 'Alice saved title',
        notes: 'Bob merged notes',
        status: 'open',
        version: 3,
      });

    await alice.context.close();
    await bob.context.close();
  });
});
