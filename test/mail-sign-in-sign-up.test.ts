/**
 * Who a mailed link or code lets in. Mail proves an address, and not that its holder was invited: Better Auth's
 * magic-link and email-otp plugins make an account for any address that answers, so an App that adds its people
 * itself (`signUp: 'invite'`) or through their organization's provider (`{ providers, domains }`) has to tell
 * them not to. Through the real App, with its mail kept in a file.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { createTestWorkspace, startTestApp } from '../packages/mistri/src/server/testing.js';

const PASSWORD = 'only-for-this-test-7';
type Host = Awaited<ReturnType<typeof startTestApp>>;
type Person = ReturnType<Host['client']>;

function through(signUp: unknown, provider = false) {
  let workspace: Awaited<ReturnType<typeof createTestWorkspace>>, host: Host, box: string;
  before(async () => {
    workspace = await createTestWorkspace();
    const directory = workspace.path('app');
    mkdirSync(directory);
    const auth = { providers: ['email', ...(provider ? ['oidc:work'] : [])], signUp, magicLink: true, emailOtp: true };
    writeFileSync(
      join(directory, 'app.json'),
      JSON.stringify({
        name: 'Jot',
        id: 'jot',
        connection: 'jot',
        auth: { ...auth, roles: { user: { read: true } } },
        resources: { note: {} },
        views: { notes: { kind: 'list', from: 'note' } },
        home: 'notes',
      }),
    );
    const db = new DatabaseSync(workspace.path('app.db'));
    db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY, title TEXT NOT NULL); INSERT INTO note VALUES (1, 'the staff only')");
    db.close();
    box = workspace.path('mail.log');
    const connections = [
      { name: 'jot', url: workspace.path('app.db') },
      { name: 'mail', kind: 'email', url: `log:${box}`, from: 'Jot <no-reply@example.test>' },
      // Never asked: `domains` and `providers` want an identity provider to be there.
      ...(provider ? [{ name: 'work', kind: 'oidc', issuer: 'https://idp.example.test', clientId: 'jot' }] : []),
    ];
    writeFileSync(workspace.path('mistri.json'), JSON.stringify({ connections }));
    host = await startTestApp({ workspace, directory, config: workspace.path('mistri.json') });
  });
  after(async () => {
    await host?.close();
    await workspace?.close();
  });

  const letters = () => (existsSync(box) ? readFileSync(box, 'utf8') : '');
  const ask = async (who: Person, path: string, json?: unknown) => {
    const response = await who.request(path, json === undefined ? { redirect: 'manual' } : { method: 'POST', json });
    return { status: response.status, location: response.headers.get('location') ?? '', text: await response.text() };
  };
  return {
    /** What was mailed to `address`, once `find` is in it. */
    async mailed(find: RegExp) {
      for (let tries = 0; tries < 200; tries += 1) {
        const found = find.exec(letters());
        if (found) return found[1]!;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return assert.fail(`nothing like ${String(find)} was mailed`);
    },
    letters,
    ask,
    client: () => host.client(),
    async accounts(): Promise<string[]> {
      const admin = await host.as('admin');
      const response = await admin.request('/api/accounts?app=jot');
      const { accounts } = (await response.json()) as { accounts: { email: string }[] };
      return accounts.map((account) => account.email).sort();
    },
    async add(email: string) {
      const admin = await host.as('admin');
      const response = await admin.request('/api/accounts', {
        method: 'POST',
        json: { app: 'jot', operation: 'create', email, name: 'Ada', password: PASSWORD, roles: ['user'] },
      });
      assert.ok(response.ok, await response.text());
    },
    async reads(who: Person) {
      const { text } = await ask(who, '/api/run', { app: 'jot', q: 'note show id, title', limit: 5, offset: 0, exactCount: false });
      return text.includes('the staff only');
    },
    /** Asks for a link, and follows it. */
    async byLink(who: Person, email: string) {
      const asked = await ask(who, '/api/auth/sign-in/magic-link', { email, callbackURL: '/' });
      assert.equal(asked.status, 200, asked.text);
      const link = new URL(
        await this.mailed(new RegExp(`${email.replaceAll('.', '\\.')}[^]*?(https?://[^\\s"\\\\<]*magic-link/verify[^\\s"\\\\<]*)`)),
      );
      return ask(who, link.pathname + link.search);
    },
    askCode: (who: Person, email: string) => ask(who, '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' }),
    giveCode: (who: Person, email: string, otp: string) => ask(who, '/api/auth/sign-in/email-otp', { email, otp }),
  };
}

const CODE = /code for Jot is: (\d+)/;
for (const [says, signUp, address] of [
  ['an App that invites its people', 'invite', 'stranger.example'],
  [
    "an App that takes a provider's people, asked from their own domain",
    { providers: ['oidc:work'], domains: ['crew.example'] },
    'crew.example',
  ],
] as const) {
  describe(says, () => {
    const app = through(signUp, signUp !== 'invite');

    test('a mailed link makes no account, and says so', async () => {
      const before = await app.accounts();
      const who = app.client();
      const opened = await app.byLink(who, `link@${address}`);
      assert.equal(opened.status, 302);
      assert.equal(new URL(opened.location, 'http://app.test').searchParams.get('error'), 'new_user_signup_disabled');
      assert.equal(await app.reads(who), false);
      assert.deepEqual(await app.accounts(), before);
    });

    test('a mailed link signs in an account that is there', async () => {
      await app.add('bo@staff.example');
      const bo = app.client();
      const opened = await app.byLink(bo, 'bo@staff.example');
      assert.equal(new URL(opened.location, 'http://app.test').searchParams.get('error'), null);
      assert.equal(await app.reads(bo), true);
    });

    test('a mailed code makes no account: none is sent, and nothing tells that apart from one that is', async () => {
      await app.add('ada@staff.example');
      const before = await app.accounts();
      const who = app.client();
      const stranger = await app.askCode(who, `code@${address}`);
      const member = await app.askCode(app.client(), 'ada@staff.example');
      assert.deepEqual(stranger, member);
      // Ada's was asked for second, so whatever the stranger was to get has been sent by now.
      const code = await app.mailed(CODE);
      assert.ok(!app.letters().includes(`code@${address}`), 'a code went to somebody with no account');
      assert.equal((await app.giveCode(who, `code@${address}`, code)).status, 400);
      assert.equal(await app.reads(who), false);
      assert.deepEqual(await app.accounts(), before);
      const ada = app.client();
      assert.equal((await app.giveCode(ada, 'ada@staff.example', code)).status, 200);
      assert.equal(await app.reads(ada), true, 'an account that is there still signs in');
    });
  });
}

describe('an App anybody may join', () => {
  const app = through('open');

  test('a mailed link and a mailed code each make an account', async () => {
    const [link, code] = [app.client(), app.client()];
    const opened = await app.byLink(link, 'link@stranger.example');
    assert.equal(new URL(opened.location, 'http://app.test').searchParams.get('error'), null);
    assert.equal(await app.reads(link), true);
    assert.equal((await app.askCode(code, 'code@stranger.example')).status, 200);
    assert.equal((await app.giveCode(code, 'code@stranger.example', await app.mailed(CODE))).status, 200);
    assert.equal(await app.reads(code), true);
    const accounts = await app.accounts();
    assert.ok(accounts.includes('link@stranger.example') && accounts.includes('code@stranger.example'));
  });
});
