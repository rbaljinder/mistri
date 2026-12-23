/**
 * An account made with someone else's address does not become theirs when its owner proves it: what the stranger
 * set up (a password, a session, a token) ends, or the proof waits for the account's own password.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { createApp } from './support/createApp.js';

const PASSWORD = 'the-strangers-password-1';
const OWN = 'martas-own-password-2';
const MARTA = 'marta@example.test';

async function desk(
  run: (f: {
    call: (
      path: string,
      body?: Record<string, unknown>,
      cookie?: string,
    ) => Promise<{ status: number; body: any; cookie: string; to: string | null }>;
    mailed: { subject: string; link: string }[];
    proven: () => boolean;
    methods: () => string[];
  }) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-proven-'));
  const store = join(directory, 'sessions.db');
  const path = join(directory, 'desk.db');
  const environment: Record<string, string> = {
    BETTER_AUTH_SECRET: 'isolated-proven-test-secret-at-least-thirty-two-characters',
    XDG_CONFIG_HOME: directory,
    MISTRI_TEST_AUTH_LIMITS: 'off',
    NODE_ENV: 'test',
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE ticket (id INTEGER PRIMARY KEY, subject TEXT NOT NULL)');
  db.close();
  const registry = new Registry();
  registry.add({ id: 'proven', name: 'Desk', url: path, source: 'config', writable: true });
  const app = parseAppConfig(
    {
      id: 'proven-app',
      name: 'Desk',
      connection: 'proven',
      resources: { ticket: {} },
      auth: { providers: ['email'], signUp: 'open', store },
      views: { tickets: { kind: 'list', from: 'ticket', label: 'Tickets' } },
      home: 'tickets',
      nav: ['tickets'],
    },
    'proven fixture',
  );
  const host: AppHost = { app: { path: join(directory, 'app.ts'), app, pages: [], sources: {} }, pages: [] };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, apps: [host], bound });
  const mailed: { subject: string; link: string }[] = [];
  try {
    Object.assign(process.env, environment);
    server.listen(0, bound.host);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    bound.port = address.port;
    const origin = `http://${bound.host}:${bound.port}`;
    host.auth = await createAppAuth(host.app, {
      baseURL: origin,
      trustedOrigins: [origin],
      mail: {
        app: 'Desk',
        send: async (message: { subject: string; text: string }) => {
          mailed.push({ subject: message.subject, link: /https?:\/\/\S+/.exec(message.text)![0] });
        },
      },
    } as never);
    const read = <T>(sql: string) => {
      const sessions = new DatabaseSync(store);
      try {
        return sessions.prepare(sql).all(MARTA) as T[];
      } finally {
        sessions.close();
      }
    };
    await run({
      mailed,
      proven: () => read<{ v: number }>('SELECT emailVerified AS v FROM user WHERE email = ?')[0].v === 1,
      methods: () =>
        read<{ p: string }>('SELECT a.providerId AS p FROM account a JOIN user u ON u.id = a.userId WHERE u.email = ?').map((row) => row.p),
      call: async (to, body, cookie) => {
        const response = await fetch(to.startsWith('http') ? to : `${origin}${to}`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
          headers: { origin, ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        });
        const text = await response.text();
        return {
          status: response.status,
          body: text.startsWith('{') ? JSON.parse(text) : text,
          to: response.headers.get('location'),
          cookie: response.headers
            .getSetCookie()
            .map((value) => value.split(';')[0])
            .join('; '),
        };
      },
    });
  } finally {
    server.close();
    server.closeAllConnections();
    await host.auth?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

const signUp = { name: 'Marta', email: MARTA, password: PASSWORD };
const signIn = (password: string) => ({ email: MARTA, password });

test(
  'the owner of an address who follows the link of an account a stranger made does not open it to the stranger',
  { timeout: 40_000 },
  () =>
    desk(async ({ call, mailed, proven }) => {
      const stranger = await call('/api/auth/sign-up/email', signUp);
      assert.equal(stranger.status, 200, JSON.stringify(stranger.body));
      // Marta, in her own browser, follows the genuine mail: asked for a password she never chose.
      const followed = await call(mailed[0].link);
      assert.equal(followed.status, 302);
      assert.match(followed.to ?? '', /\/sign-in\?confirm=/);
      assert.equal(followed.cookie, '', 'she is not signed in to the account either');
      assert.equal(proven(), false);
      // She makes it hers by a reset, and then the stranger holds nothing.
      await call('/api/auth/request-password-reset', { email: MARTA, redirectTo: '/sign-in?reset=1' });
      const reset = mailed.find((mail) => /reset/i.test(mail.subject))!;
      const landed = await call(reset.link);
      const token = new URL(landed.to!, 'http://here').searchParams.get('token')!;
      assert.equal((await call('/api/auth/reset-password', { newPassword: OWN, token })).status, 200);
      assert.equal(proven(), true, 'a reset that came by mail proves the address');
      assert.equal((await call('/api/auth/get-session', undefined, stranger.cookie)).body, 'null');
      assert.equal((await call('/api/auth/sign-in/email', signIn(PASSWORD))).status, 401);
      assert.equal((await call('/api/auth/sign-in/email', signIn(OWN))).status, 200);
    }),
);

test('the person who made the account proves it in that browser, or in another with its password', { timeout: 40_000 }, () =>
  desk(async ({ call, mailed, proven, methods }) => {
    await call('/api/auth/sign-up/email', signUp);
    // On a phone, signed out: the password first, then the same link.
    const asked = await call(mailed[0].link);
    const token = new URL(asked.to!).searchParams.get('confirm')!;
    const phone = await call('/api/auth/sign-in/email', signIn(PASSWORD));
    assert.equal(phone.status, 200);
    const done = await call(`/api/auth/verify-email?token=${encodeURIComponent(token)}&callbackURL=%2F`, undefined, phone.cookie);
    assert.equal(done.status, 302);
    assert.equal(done.to, '/');
    assert.equal(proven(), true);
    assert.deepEqual(methods(), ['credential']);
    assert.equal((await call('/api/auth/sign-in/email', signIn(PASSWORD))).status, 200, 'the password they chose still works');
  }),
);

test('in the browser that made the account the link confirms at once', { timeout: 40_000 }, () =>
  desk(async ({ call, mailed, proven }) => {
    const made = await call('/api/auth/sign-up/email', signUp);
    // Until then the App says so to them (ConfirmEmail.tsx), and will send the link again.
    const who = async () => (await call('/api/whoami', undefined, made.cookie)).body as unknown as { confirmEmail?: boolean };
    assert.equal((await who()).confirmEmail, true);
    assert.equal((await call('/api/auth/send-verification-email', { email: MARTA, callbackURL: '/' }, made.cookie)).status, 200);
    assert.equal(mailed.length, 2);
    const done = await call(mailed[0].link, undefined, made.cookie);
    assert.equal(done.status, 302);
    assert.doesNotMatch(done.to ?? '', /confirm=/);
    assert.equal(proven(), true);
    assert.equal((await who()).confirmEmail, undefined);
  }),
);
