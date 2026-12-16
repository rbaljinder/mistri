/**
 * The in-App assistant in a tenant App (docs/tenant-apps.md, "The assistant"),
 * end to end through the real tenant host (test/support/tenantSupportFixture.ts),
 * on live PostgreSQL when TABLEWALK_TEST_PG names a server and SQLite always.
 *
 * A conversation is one tenant's: kept with it, listed and resumed only in it,
 * and gone with it. Every read the assistant makes is the person's own tenant
 * request on their tab's lease, admitted again per call, so a person removed
 * mid-conversation is refused at the next one, and an id from the other tenant
 * reads as nothing. Whether a tenant has the assistant at all is the platform
 * owner's switch, journaled with its consent reference; a tenant's own admin
 * may turn it off, never on. A support session has no assistant.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ASSISTANT_TABLES } from '../packages/mistri/src/adapters/assistant/assistantStore.js';
import { TENANT_SWITCH_NAMESPACE, TENANT_SWITCH_TABLES } from '../packages/mistri/src/adapters/switch/tenantSwitch.js';
import { provisionPostgresAssistant } from '../packages/mistri/src/adapters/assistant/postgresAssistant.js';
import { provisionSqliteAssistant } from '../packages/mistri/src/adapters/assistant/sqliteAssistant.js';
import { setAssistantModel, type AssistantModel, type ModelRequest } from '../packages/mistri/src/server/assistant/assistantModel.js';
import { scriptedModel, type AssistantScript } from '../packages/mistri/src/server/assistant/assistantScripted.js';
import { ADMINISTRATION_JOURNAL_TABLES as journal } from '../packages/mistri/src/server/tenant/tenantAdministrationJournal.js';
import { COMMAND_JOURNAL_TABLES } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { defineCommand, defineCommands, type BusinessCommandRegistry } from '../packages/mistri/src/server/commands/businessCommands.js';
import { createTenantAssistant } from '../packages/mistri/src/server/tenant/tenantAssistant.js';
import { TENANT_TABLES } from '../packages/mistri/src/server/tenant/tenantStoreContract.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { appSurfaceForRealm } from '../packages/mistri/src/shared/appTenancy.js';
import {
  ADMINISTRATION_HTTP_HEADER as administrationHeader,
  ADMINISTRATION_HTTP_ROOT,
} from '../packages/mistri/src/shared/tenantAdministration.js';
import { TENANT_HTTP_HEADERS as headers, type TenantContextReply } from '../packages/mistri/src/shared/tenantContext.js';
import { TENANT_DIALECTS } from './support/tenantDialects.js';
import {
  appId,
  supportManifest,
  tenantSupportFixture,
  type Account,
  type Answer,
  type SupportFixture,
} from './support/tenantSupportFixture.js';

after(() => setAssistantModel(undefined));

const SCRIPT: AssistantScript = {
  turns: [
    {
      when: 'worked out',
      steps: [
        { tools: [{ name: 'describe', input: { resource: 'lead' } }] },
        { tools: [{ name: 'query', input: { q: 'lead stake >= 0' } }] },
        { text: 'There.' },
      ],
    },
    { when: 'chosen leads', steps: [{ tools: [{ name: 'query', input: { q: 'lead id = chosen.site' } }] }, { text: 'At that site.' }] },
    { when: 'leads', steps: [{ tools: [{ name: 'query', input: { q: 'lead' } }] }, { text: 'Here they are.' }] },
    {
      when: 'rename',
      steps: [
        { tools: [{ name: 'show', input: { kind: 'record', resource: 'lead', id: 'n1' } }] },
        { tools: [{ name: 'run', input: { action: 'lead.rename', id: 'n1', values: { name: 'North lead, called' }, why: 'They rang.' } }] },
        { text: 'Kept it for review.' },
      ],
    },
  ],
  otherwise: 'Hello.',
};
interface Event {
  event: string;
  data: any;
}
const of = (events: Event[], kind: string) => events.filter((event) => event.event === kind).map((event) => event.data);

/** The fixture with an assistant, a switch the platform owner holds, and a tenant admin who may turn it off. */
async function assistantFixture(
  t: Parameters<typeof tenantSupportFixture>[0],
  dialect: 'sqlite' | 'postgres',
  cap?: number,
  declared: Record<string, unknown> = {},
  commands?: { registry: BusinessCommandRegistry; manifest: (raw: Record<string, any>) => void; resultReferences: Record<string, unknown> },
  /** Declare `choose: { site: lead }`, for the tests of the picks a chat request carries. */
  choose = false,
  /** More of the manifest, as a test needs it. */
  shape?: (raw: Record<string, any>) => void,
) {
  setAssistantModel(undefined);
  const tenantPolicy: Record<string, unknown> = commands ? { resultReferences: commands.resultReferences } : {};
  const f = await tenantSupportFixture(t, dialect, {
    manifest: (raw) => {
      Object.assign(raw, { assistant: declared });
      if (choose) Object.assign(raw, { choose: { site: { from: 'lead', label: 'name' } } });
      commands?.manifest(raw);
      shape?.(raw);
    },
    tenantPolicy,
    ...(commands ? { commands: commands.registry } : {}),
  });
  const { avery, sam, oscar } = f.accounts;
  // Sam works for both dealers; Oscar is North's own admin.
  const hour = Date.now() + 3_600_000;
  await f.maintenance(async (admin) => {
    await admin.putMembership({
      tenantId: 'south',
      accountId: sam.accountId,
      membershipId: 'south-sam',
      status: 'active',
      roles: ['dealer_staff'],
      validUntil: hour,
      expectedVersion: null,
    });
    await admin.putMembership({
      tenantId: 'north',
      accountId: oscar.accountId,
      membershipId: 'north-oscar',
      status: 'active',
      roles: ['dealer_admin'],
      validUntil: hour,
      expectedVersion: null,
    });
  });
  if (dialect === 'sqlite') provisionSqliteAssistant(f.path);
  else await provisionPostgresAssistant(f.url);
  Object.assign(tenantPolicy, {
    administration: {
      id: 'dealer-management',
      version: 'v1',
      maxMembershipLifetimeMs: 3_600_000,
      operators: [
        { accountId: avery.accountId, tenants: ['north', 'south'], operations: ['setTenantAssistant', 'setTenantStatus'], roles: [] },
      ],
      delegates: [{ role: 'dealer_admin', operations: ['setTenantAssistant'], roles: [] }],
    },
    ...(cap === undefined ? {} : { assistant: { tokensPerTenantPerDay: cap } }),
  });
  const requests: ModelRequest[] = [];
  const model = scriptedModel(SCRIPT);
  let onFirstCall: (() => Promise<void>) | undefined;
  const recording: AssistantModel = {
    async stream(request, onText, signal) {
      requests.push(request);
      if (requests.length === 1) await onFirstCall?.();
      return model.stream(request, onText, signal);
    },
  };
  setAssistantModel(() => recording);
  t.after(() => setAssistantModel(undefined));
  await f.restart();

  /** A tab's lease in a tenant, as the page opens one. */
  const lease = async (who: Account, tenant: string): Promise<TenantContextReply> => {
    const opened = await f.call(`/api/tenant/context/open?app=${appId}&tenant=${tenant}`, {
      body: {},
      headers: { cookie: who.cookie, [headers.account]: who.accountId },
    });
    assert.equal(opened.status, 200, opened.text);
    return opened.body as unknown as TenantContextReply;
  };
  const leaseHeaders = (who: Account, held: TenantContextReply) => ({
    cookie: who.cookie,
    [headers.account]: who.accountId,
    [headers.app]: appId,
    [headers.tab]: held.tabId,
    [headers.context]: held.context,
    [headers.revision]: String(held.revision),
  });
  /** An assistant request as the panel sends one: the lease, and nothing that names a tenant. `extra`: more headers, such as the shell's picks. */
  const assistant = async (
    who: Account,
    held: TenantContextReply,
    path: string,
    body?: Record<string, unknown>,
    extra: Record<string, string> = {},
  ) => {
    const target = body === undefined ? `${path}${path.includes('?') ? '&' : '?'}app=${appId}` : path;
    const response = await fetch(f.origin + target, {
      method: body === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: {
        origin: f.origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...leaseHeaders(who, held),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify({ app: appId, ...body }) }),
    });
    const text = await response.text();
    if (!response.headers.get('content-type')?.startsWith('text/event-stream'))
      return { status: response.status, events: [] as Event[], body: text ? JSON.parse(text) : {} };
    const events = text
      .split('\n\n')
      .filter(Boolean)
      .map((chunk) => ({ event: /^event: (.*)$/m.exec(chunk)![1], data: JSON.parse(/^data: (.*)$/m.exec(chunk)![1]) }));
    return { status: response.status, events, body: {} };
  };
  const servedApp = async (who: Account, held: TenantContextReply) => {
    const answer = await f.call(`/api/app?app=${appId}&tenant=${held.tenantId}`, { headers: leaseHeaders(who, held) });
    assert.equal(answer.status, 200, answer.text);
    return answer.body.app as Record<string, unknown>;
  };

  /** Manage tenants, as the account opens it. */
  const administration = async (who: Account) => {
    const identity = { cookie: who.cookie, [headers.app]: appId, [headers.account]: who.accountId };
    const opened = await f.call(`${ADMINISTRATION_HTTP_ROOT}/open?app=${appId}`, { body: {}, headers: identity });
    assert.equal(opened.status, 200, opened.text);
    const session = opened.body.session as { context: string } | null;
    assert.ok(session, opened.text);
    const owned = { ...identity, [administrationHeader]: session.context };
    let attempt = 0;
    return {
      tenants: () => f.call(`${ADMINISTRATION_HTTP_ROOT}/tenants?app=${appId}`, { headers: owned }),
      usage: (since?: string) =>
        f.call(`${ADMINISTRATION_HTTP_ROOT}/assistant-usage?app=${appId}${since ? `&since=${since}` : ''}`, { headers: owned }),
      execute: (intent: Record<string, unknown>) =>
        f.call(`${ADMINISTRATION_HTTP_ROOT}/execute?app=${appId}`, {
          body: { idempotencyKey: `${who.accountId}-${++attempt}-${Date.now()}`, intent },
          headers: owned,
        }),
    };
  };
  const version = async (tenantId: string) =>
    String((await f.rows(`SELECT version FROM "${TENANT_TABLES.tenant}" WHERE id = ?`, [tenantId]))[0]?.version);
  /** The platform owner sets a tenant's switch. */
  const setSwitch = async (tenantId: string, enabled: boolean, consent = enabled ? `DPA-${tenantId}-2026` : '', who = avery) => {
    const admin = await administration(who);
    return admin.execute({ operation: 'setTenantAssistant', tenantId, expectedTenantVersion: await version(tenantId), enabled, consent });
  };
  return {
    f,
    requests,
    lease,
    assistant,
    servedApp,
    administration,
    setSwitch,
    version,
    duringFirstCall(run: () => Promise<void>) {
      onFirstCall = run;
    },
  };
}
async function revokeNorth(f: SupportFixture) {
  const { sam } = f.accounts;
  const [{ version: membershipVersion }] = await f.rows(`SELECT version FROM "${TENANT_TABLES.membership}" WHERE id = ?`, ['north-sam']);
  await f.maintenance(async (admin) => {
    await admin.putMembership({
      tenantId: 'north',
      accountId: sam.accountId,
      membershipId: 'north-sam',
      status: 'revoked',
      roles: ['dealer_staff'],
      validUntil: Date.now() + 3_600_000,
      expectedVersion: String(membershipVersion),
    });
  });
}

type Harness = Awaited<ReturnType<typeof assistantFixture>>;
const applied = (answer: Answer) => {
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.outcome, 'applied', answer.text);
  return answer;
};
const count = async (f: SupportFixture, table: string, where = '1 = 1', params: unknown[] = []) =>
  Number((await f.rows(`SELECT count(*) AS n FROM "${table}" WHERE ${where}`, params))[0].n);

for (const { dialect, skip } of TENANT_DIALECTS) {
  test(
    `${dialect}: a tenant chat request's x-mistri-chosen reaches the assistant's tool call, read again in the lease's tenant`,
    { skip },
    async (t) => {
      const h: Harness = await assistantFixture(t, dialect, undefined, {}, undefined, true);
      const { sam } = h.f.accounts;
      applied(await h.setSwitch('north', true));
      const north = await h.lease(sam, 'north');
      const evidence = async (chosen?: string) => {
        const asked = await h.assistant(
          sam,
          north,
          '/api/assistant/turn',
          { text: 'which chosen leads', mode: 'ask' },
          chosen ? { 'x-mistri-chosen': chosen } : {},
        );
        assert.equal(asked.status, 200, JSON.stringify(asked.body));
        return JSON.stringify(asked.events);
      };
      // The tenant's own key narrows the read to that row.
      assert.match(await evidence('site=n1'), /North lead/);
      // Another tenant's key reads as nothing under this member's reach: no rows, and no South lead anywhere.
      const foreign = await evidence('site=s1');
      assert.doesNotMatch(foreign, /South lead|North lead/);
      // No pick (and none stored): nothing is chosen, so the question matches nothing and refuses.
      assert.doesNotMatch(await evidence(), /South lead|North lead/);
    },
  );

  test(
    `${dialect}: one person in two tenants: no conversation, event or usage row crosses, and a forged id reads as nothing`,
    { skip },
    async (t) => {
      const h: Harness = await assistantFixture(t, dialect);
      const { f, requests } = h,
        { sam } = f.accounts;
      applied(await h.setSwitch('north', true));
      applied(await h.setSwitch('south', true));
      const north = await h.lease(sam, 'north'),
        south = await h.lease(sam, 'south');
      assert.ok((await h.servedApp(sam, north)).assistant);

      const asked = await h.assistant(sam, north, '/api/assistant/turn', { text: 'show me the leads' });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      const conversation = of(asked.events, 'conversation')[0]?.id ?? of(asked.events, 'done').at(-1)?.conversation;
      assert.equal(typeof conversation, 'string', JSON.stringify(asked.events));
      // The tool's read was North's own: its lead, never South's.
      const sent = JSON.stringify(requests.at(-1)!.messages);
      assert.match(sent, /North lead/);
      assert.doesNotMatch(sent, /South lead/);

      // In South the history is South's: empty, and North's id reads as nothing however it is asked for.
      assert.deepEqual((await h.assistant(sam, south, '/api/assistant')).body.conversations, []);
      assert.equal((await h.assistant(sam, south, `/api/assistant/conversation?id=${conversation}`)).status, 404);
      assert.equal((await h.assistant(sam, south, '/api/assistant/turn', { conversation, text: 'show me the leads' })).status, 404);
      assert.equal((await h.assistant(sam, south, '/api/assistant/rename', { conversation, title: 'Taken' })).status, 404);
      assert.equal((await h.assistant(sam, south, '/api/assistant/delete', { conversation })).status, 404);
      const southTurn = await h.assistant(sam, south, '/api/assistant/turn', { text: 'show me the leads' });
      assert.equal(southTurn.status, 200);
      const southSent = JSON.stringify(requests.at(-1)!.messages);
      assert.match(southSent, /South lead/);
      assert.doesNotMatch(southSent, /North lead/);

      // A tenant the request names is refused outright: the tenant is the lease's alone.
      const named = await fetch(`${f.origin}/api/assistant?app=${appId}`, {
        headers: {
          origin: f.origin,
          cookie: sam.cookie,
          [headers.account]: sam.accountId,
          [headers.app]: appId,
          [headers.tenant]: 'north',
        },
      });
      assert.equal(named.status, 403);

      // Back in North the conversation is there, whole, and the stores agree row for row.
      const listed = (await h.assistant(sam, north, '/api/assistant')).body.conversations as { id: string }[];
      assert.deepEqual(
        listed.map((each) => each.id),
        [conversation],
      );
      const { conversation: conversations, event, usage } = ASSISTANT_TABLES;
      assert.equal(await count(f, conversations, 'tenant = ?', ['north']), 1);
      assert.equal(await count(f, conversations, 'tenant = ?', ['south']), 1);
      assert.equal((await count(f, event, `conversation IN (SELECT id FROM "${conversations}" WHERE tenant = ?)`, ['south'])) > 0, true);
      assert.equal(await count(f, usage, 'tenant = ?', ['north']), 1);
      assert.equal(await count(f, usage, 'tenant = ?', ['south']), 1);
      assert.equal(await count(f, usage, "tenant NOT IN ('north', 'south')"), 0);

      // The platform owner's usage reads by tenant and day.
      const usageRows = (await (await h.administration(f.accounts.avery)).usage()).body.usage as { rows: { tenantId: string }[] };
      assert.deepEqual(usageRows.rows.map((row) => row.tenantId).sort(), ['north', 'south']);
    },
  );

  test(`${dialect}: Ask reads in the lease's tenant alone: its query and evidence are that tenant's rows`, { skip }, async (t) => {
    const h: Harness = await assistantFixture(t, dialect);
    const { f, requests } = h,
      { sam } = f.accounts;
    applied(await h.setSwitch('north', true));
    applied(await h.setSwitch('south', true));
    const north = await h.lease(sam, 'north'),
      south = await h.lease(sam, 'south');
    const cited = async (lease: typeof north) => {
      const start = requests.length;
      const asked = await h.assistant(sam, lease, '/api/assistant/turn', { text: 'which leads', mode: 'ask' });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      const [read] = of(asked.events, 'query');
      assert.equal(read?.q, 'lead', JSON.stringify(asked.events));
      return { said: JSON.stringify(read.evidence), sent: JSON.stringify(requests.slice(start)) };
    };
    const inNorth = await cited(north);
    assert.match(inNorth.said, /North lead/);
    assert.doesNotMatch(inNorth.said + inNorth.sent, /South lead/);
    const inSouth = await cited(south);
    assert.match(inSouth.said, /South lead/);
    assert.doesNotMatch(inSouth.said + inSouth.sent, /North lead/);
  });

  test(`${dialect}: membership revoked during a model call stops the next call in the same turn`, { skip }, async (t) => {
    const h = await assistantFixture(t, dialect);
    const { sam } = h.f.accounts;
    applied(await h.setSwitch('north', true));
    const north = await h.lease(sam, 'north');
    h.duringFirstCall(() => revokeNorth(h.f));
    const asked = await h.assistant(sam, north, '/api/assistant/turn', { text: 'show me the leads', mode: 'ask' });
    assert.equal(asked.status, 200);
    assert.equal(h.requests.length, 1);
    assert.equal(of(asked.events, 'done')[0]?.state, 'idle');
    assert.match(of(asked.events, 'note')[0]?.text ?? '', /access/i);
    assert.doesNotMatch(JSON.stringify(asked.events), /North lead|South lead/);
    assert.equal((await h.assistant(sam, north, '/api/assistant')).status, 403);
  });

  test(`${dialect}: a person removed mid-conversation is refused at the next call`, { skip }, async (t) => {
    const h = await assistantFixture(t, dialect);
    const { f } = h;
    const { sam } = f.accounts;
    applied(await h.setSwitch('south', true));
    const south = await h.lease(sam, 'south');
    applied(await h.setSwitch('north', true));
    const north = await h.lease(sam, 'north');
    assert.equal((await h.assistant(sam, north, '/api/assistant/turn', { text: 'show me the leads' })).status, 200);
    const sent = h.requests.length;
    assert.ok(sent > 0);
    await revokeNorth(f);
    assert.equal((await h.assistant(sam, north, '/api/assistant/turn', { text: 'show me the leads' })).status, 403);
    assert.equal((await h.assistant(sam, north, '/api/assistant')).status, 403);
    assert.equal(h.requests.length, sent, 'revocation must stop the turn before sending any messages to the provider');
    const allowed = await h.assistant(sam, south, '/api/assistant/turn', { text: 'show me the leads' });
    assert.equal(allowed.status, 200);
    const forwarded = JSON.stringify(h.requests.slice(sent));
    assert.match(forwarded, /South lead/);
    assert.doesNotMatch(forwarded, /North lead/);
  });

  test(
    `${dialect}: the switch is the platform owner's, journaled with its consent; off, the panel is gone and the turn refused`,
    { skip },
    async (t) => {
      const h = await assistantFixture(t, dialect);
      const { f } = h,
        { sam, oscar, avery } = f.accounts;
      const north = await h.lease(sam, 'north');
      // Off by default.
      assert.equal((await h.servedApp(sam, north)).assistant, undefined);
      assert.equal((await h.assistant(sam, north, '/api/assistant/turn', { text: 'hello' })).status, 403);
      // Turning it on names a consent reference.
      assert.equal((await h.setSwitch('north', true, '   ')).body.outcome, 'not_applied');
      applied(await h.setSwitch('north', true, 'DPA-north-2026'));
      assert.ok((await h.servedApp(sam, north)).assistant);
      assert.equal((await h.assistant(sam, north, '/api/assistant/turn', { text: 'hello' })).status, 200);
      const listing = (await (await h.administration(avery)).tenants()).body.page as { items: { tenantId: string; assistant?: unknown }[] };
      assert.deepEqual(listing.items.find((item) => item.tenantId === 'north')!.assistant, { enabled: true, consent: 'DPA-north-2026' });

      // North's own admin may turn it off, never on.
      applied(await h.setSwitch('north', false, 'Asked by the dealer', oscar));
      assert.equal((await h.servedApp(sam, north)).assistant, undefined);
      assert.equal((await h.assistant(sam, north, '/api/assistant/turn', { text: 'hello' })).status, 403);
      assert.equal((await h.assistant(sam, north, '/api/assistant')).status, 403);
      assert.notEqual((await h.setSwitch('north', true, 'DPA-north-2026', oscar)).body.outcome, 'applied');
      assert.equal((await h.servedApp(sam, north)).assistant, undefined);

      // Every change is journaled: who, when and the consent reference.
      const changes = await f.rows(
        `SELECT r.actor_id, r.completed_at, r.change_json FROM "${journal.receipt}" r
       WHERE r.operation = 'setTenantAssistant' ORDER BY r.completed_at, ${dialect === 'sqlite' ? 'r.rowid' : 'r.id'}`,
      );
      assert.equal(changes.length, 2);
      const [on, off] = changes.map((row) => ({
        actor: row.actor_id,
        at: String(row.completed_at),
        change: JSON.parse(String(row.change_json)),
      }));
      assert.equal(on.actor, avery.accountId);
      assert.deepEqual(on.change.after.assistant, { enabled: true, consent: 'DPA-north-2026' });
      assert.deepEqual(on.change.before.assistant, { enabled: false, consent: '' });
      assert.equal(off.actor, oscar.accountId);
      assert.deepEqual(off.change.after.assistant, { enabled: false, consent: 'Asked by the dealer' });
      assert.ok(Date.parse(off.at));
    },
  );

  test(`${dialect}: a switch turned off mid-conversation refuses the next turn before the model is asked`, { skip }, async (t) => {
    const h = await assistantFixture(t, dialect);
    const { f, requests } = h,
      { sam } = f.accounts;
    applied(await h.setSwitch('north', true));
    const north = await h.lease(sam, 'north');
    const first = await h.assistant(sam, north, '/api/assistant/turn', { text: 'hello' });
    assert.equal(first.status, 200);
    const asked = requests.length;
    applied(await h.setSwitch('north', false));
    assert.equal((await h.assistant(sam, north, '/api/assistant/turn', { text: 'hello again' })).status, 403);
    assert.equal(requests.length, asked);
  });

  test(`${dialect}: the per-tenant daily cap holds for the tenant, not for the other`, { skip }, async (t) => {
    const h = await assistantFixture(t, dialect, 1);
    const { f, requests } = h,
      { sam, oscar } = f.accounts;
    applied(await h.setSwitch('north', true));
    applied(await h.setSwitch('south', true));
    const north = await h.lease(sam, 'north');
    assert.deepEqual(of((await h.assistant(sam, north, '/api/assistant/turn', { text: 'hello' })).events, 'note'), []);
    const asked = requests.length;
    // Another person in the same tenant meets the tenant's limit too.
    const oscarNorth = await h.lease(oscar, 'north');
    const capped = await h.assistant(oscar, oscarNorth, '/api/assistant/turn', { text: 'hello' });
    assert.match(of(capped.events, 'note')[0]?.text ?? '', /customer's assistant has reached its limit for today/);
    assert.equal(requests.length, asked);
    // South's day is its own.
    const south = await h.lease(sam, 'south');
    assert.deepEqual(of((await h.assistant(sam, south, '/api/assistant/turn', { text: 'hello' })).events, 'note'), []);
  });

  test(`${dialect}: an assistant placed as a page is the tenant's room, and answers inside the customer`, { skip }, async (t) => {
    /* A field report: `placement: [..., 'page']` in an App with the platform realm threw "Cannot read properties of
       undefined (reading 'realm')" at load, since the page's nav word has no view behind it. */
    const h = await assistantFixture(t, dialect, undefined, { placement: ['panel', 'record', 'page'] });
    const { f } = h,
      { sam } = f.accounts;
    applied(await h.setSwitch('north', true));
    const north = await h.lease(sam, 'north');
    const served = (await h.servedApp(sam, north)) as { assistant?: { page?: true }; nav: Array<{ view?: string }> };
    assert.equal(served.assistant?.page, true);
    assert.ok(
      served.nav.some((node) => node.view === 'assistant'),
      JSON.stringify(served.nav),
    );
    const asked = await h.assistant(sam, north, '/api/assistant/turn', { text: 'show me the leads' });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.match(JSON.stringify(h.requests.at(-1)!.messages), /North lead/);
    // The page is the tenant's: the platform realm's menu does not name it, and placing it in a platform group is refused.
    const app = parseAppConfig({ ...supportManifest(f.path), assistant: { placement: ['panel', 'page'] } }, 'page');
    const menu = (realm: 'tenant' | 'platform') =>
      JSON.stringify(appSurfaceForRealm(app, [], realm).app.nav).includes('"view":"assistant"');
    assert.deepEqual([menu('tenant'), menu('platform')], [true, false]);
    const manifest = supportManifest(f.path);
    manifest.nav[1].children.push('assistant');
    assert.throws(
      () => parseAppConfig({ ...manifest, assistant: { placement: ['panel', 'page'] } }, 'page'),
      /places the assistant's page in a "platform" group/,
    );
  });

  test(`${dialect}: a support session has no assistant`, { skip }, async (t) => {
    const h = await assistantFixture(t, dialect);
    const { f } = h,
      { olivia } = f.accounts;
    applied(await h.setSwitch('north', true));
    const opened = await f.open(olivia, 'north', 'dealer_staff');
    assert.equal(opened.status, 200, opened.text);
    const support = opened.body.context as TenantContextReply;
    assert.equal(support.realm, 'support');
    const page = await f.call(`/api/app?${new URLSearchParams({ app: appId, realm: 'support', tenant: 'north' })}`, {
      headers: {
        cookie: olivia.cookie,
        [headers.account]: olivia.accountId,
        [headers.tab]: support.tabId,
        [headers.context]: support.context,
        [headers.revision]: String(support.revision),
      },
    });
    assert.equal(page.status, 200, page.text);
    assert.equal((page.body.app as Record<string, unknown>).assistant, undefined);
    assert.equal((await h.assistant(olivia, support, '/api/assistant')).status, 403);
    assert.equal((await h.assistant(olivia, support, '/api/assistant/turn', { text: 'hello' })).status, 403);
  });

  test(`${dialect}: conversations are kept for the retention period and go with their tenant; the bill stays`, { skip }, async (t) => {
    const h = await assistantFixture(t, dialect);
    const { f } = h,
      { sam } = f.accounts;
    applied(await h.setSwitch('north', true));
    applied(await h.setSwitch('south', true));
    for (const tenant of ['north', 'south'])
      assert.equal((await h.assistant(sam, await h.lease(sam, tenant), '/api/assistant/turn', { text: 'hello' })).status, 200);
    const { conversation, event, usage } = ASSISTANT_TABLES;
    const switches = TENANT_SWITCH_TABLES.setting;

    // Within the period nothing goes; past it, every untouched conversation does.
    const app = parseAppConfig({ ...supportManifest(f.path), assistant: {} }, 'retention');
    const where = dialect === 'sqlite' ? { path: f.path } : { url: f.url };
    const unused = () => assert.fail('the purge makes no request');
    const today = createTenantAssistant({ app, dispatch: unused, binding: unused, where, policy: { retentionDays: 30 } });
    t.after(() => today.close());
    assert.equal(await today.purge(), 0);
    assert.equal(await count(f, conversation), 2);

    // Closing a tenant deletes its conversations and switch with it; its token counts stay.
    applied(
      await (
        await h.administration(f.accounts.avery)
      ).execute({ operation: 'setTenantStatus', tenantId: 'south', expectedTenantVersion: await h.version('south'), status: 'closed' }),
    );
    assert.equal(await count(f, conversation, 'tenant = ?', ['south']), 0);
    assert.equal(await count(f, switches, 'namespace = ? AND tenant = ?', [TENANT_SWITCH_NAMESPACE, 'south']), 0);
    assert.equal(await count(f, event, `conversation NOT IN (SELECT id FROM "${conversation}")`), 0);
    assert.equal(await count(f, usage, 'tenant = ?', ['south']), 1);
    assert.equal(await count(f, conversation, 'tenant = ?', ['north']), 1);

    const later = createTenantAssistant({
      app,
      dispatch: unused,
      binding: unused,
      where,
      policy: { retentionDays: 30 },
      now: () => Date.now() + 31 * 86_400_000,
    });
    t.after(() => later.close());
    assert.equal(await later.purge(), 1);
    assert.equal(await count(f, conversation), 0);
    assert.equal(await count(f, event), 0);
    assert.equal(await count(f, usage, 'tenant = ?', ['north']), 1);
  });

  test(
    `${dialect}: a command verb is kept in the person's own tenant for review, with its evidence, and the turn goes on`,
    { skip },
    async (t) => {
      let runs = 0;
      const registry = defineCommands({
        rename: defineCommand({
          source: 'business',
          target: 'lead',
          input: { name: { label: 'Name', type: 'text' } },
          async handle({ db, record }, input) {
            runs++;
            await db.lead.update(record, { name: (input as { name: string }).name });
          },
        }),
      });
      const h: Harness = await assistantFixture(
        t,
        dialect,
        undefined,
        {},
        {
          registry,
          manifest: (raw) => {
            raw.resources.lead.actions = {
              rename: { label: 'Rename', command: { id: 'rename', version: 1, target: 'lead', input: { name: { type: 'text' } } } },
            };
            raw.auth.roles.dealer_staff.commands = ['rename'];
            // The command is how a lead changes here: no role also edits it in place.
            raw.auth.roles.dealer_admin.write = [];
          },
          resultReferences: { rename: () => [] },
        },
      );
      const { f } = h,
        { sam } = f.accounts;
      applied(await h.setSwitch('north', true));
      applied(await h.setSwitch('south', true));
      const north = await h.lease(sam, 'north');
      const asked = await h.assistant(sam, north, '/api/assistant/turn', { text: 'rename the north lead' });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      const [card] = of(asked.events, 'proposal');
      assert.ok(card?.proposal.review, JSON.stringify(asked.events));
      assert.equal(of(asked.events, 'done').at(-1).state, 'idle');
      assert.match(
        of(asked.events, 'text')
          .map((each) => each.delta)
          .join(''),
        /Kept it for review/,
      );
      assert.equal(runs, 0);
      const kept = await f.rows(
        `SELECT id, tenant_id, command, target, actor_kind, evidence, reason, state FROM "${COMMAND_JOURNAL_TABLES.proposal}"`,
      );
      assert.equal(kept.length, 1, JSON.stringify(kept));
      const [row] = kept as Record<string, string>[];
      assert.equal(row.id, card.proposal.review);
      assert.deepEqual(
        {
          tenant: row.tenant_id,
          command: row.command,
          target: JSON.parse(row.target),
          kind: row.actor_kind,
          reason: row.reason,
          state: row.state,
        },
        { tenant: 'north', command: 'rename', target: { id: 'n1' }, kind: 'assistant', reason: 'They rang.', state: 'proposed' },
      );
      assert.deepEqual(
        (typeof row.evidence === 'string' ? JSON.parse(row.evidence) : row.evidence).map((each: { ref: string }) => each.ref),
        ['lead/{"id":"n1"}'],
      );

      // In South the same verb on North's lead finds nothing to propose into: no second row, nowhere.
      const south = await h.lease(sam, 'south');
      await h.assistant(sam, south, '/api/assistant/turn', { text: 'rename the north lead' });
      assert.equal(await count(f, COMMAND_JOURNAL_TABLES.proposal), 1);
      assert.equal(runs, 0);
    },
  );

  test(
    `${dialect}: a page hands the assistant a lead of the lease's tenant only, and a computed column is a column to it`,
    { skip },
    async (t) => {
      const h: Harness = await assistantFixture(t, dialect, undefined, {}, undefined, false, (raw) => {
        raw.resources.lead = {
          ...raw.resources.lead,
          computed: { stake: { type: 'number', value: 'version * 100' } },
          display: { stake: { format: 'money', minor: true } },
        };
      });
      const { f, requests } = h,
        { sam } = f.accounts;
      applied(await h.setSwitch('north', true));
      const north = await h.lease(sam, 'north');
      // North's own lead is named for the panel; South's, asked from North's lease, is refused, never read as nothing.
      const own = await h.assistant(sam, north, '/api/assistant/about', { resource: 'lead', id: 'n1' });
      assert.equal(own.status, 200, JSON.stringify(own.body));
      assert.deepEqual({ key: own.body.key, label: own.body.label }, { key: { id: 'n1' }, label: 'North lead' });
      const foreign = await h.assistant(sam, north, '/api/assistant/about', { resource: 'lead', id: 's1' });
      assert.equal(foreign.status, 404);
      const turn = await h.assistant(sam, north, '/api/assistant/turn', { text: 'hi', context: { resource: 'lead', key: { id: 's1' } } });
      assert.equal(turn.status, 404);
      assert.equal(requests.length, 0);

      const asked = await h.assistant(sam, north, '/api/assistant/turn', { text: 'what is worked out?' });
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      const [described, read] = requests
        .at(-1)!
        .messages.flatMap((message) =>
          typeof message.content === 'string'
            ? []
            : message.content.filter((block) => block.type === 'tool_result').map((block) => JSON.parse(String(block.content))),
        );
      assert.deepEqual(
        described.fields.find((field: { name: string }) => field.name === 'stake'),
        { name: 'stake', type: 'number', derived: 'computed', figures: 'money in USD, kept in minor units: 12500 is 125.00 USD' },
      );
      assert.equal(read.total, 1, JSON.stringify(read));
      assert.equal(read.rows[0].stake, 0);
      assert.ok(read.columns.includes('stake'));
    },
  );
}
