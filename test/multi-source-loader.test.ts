/**
 * Multi-source page loaders (`defineLoader({ reads, sources })`):
 * One server loader reads from the primary database (`db`) and any number of secondary databases or
 * `"kind": "http"` OpenAPI sources (`sources.<alias>`) in parallel, under the same per-reader grants,
 * read-only guard, timeout, and `mistri-reads` invalidation tracking.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { draftDescription } from '../packages/engine/src/adapters/http/httpDescription.js';
import { readOpenApi } from '../packages/engine/src/adapters/http/openapi.js';
import { loadConfig, Registry } from '../packages/engine/src/server/connections.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { checkPageLoaders } from '../packages/mistri/src/server/app/pageLoaderCheck.js';
import type { Identity } from '../packages/mistri/src/server/auth/auth.js';
import { defineLoader, defineLoaders } from '../packages/mistri/src/server/commands/pageLoaders.js';
import { CONFIG_SECTIONS } from '../packages/mistri/src/server/serviceConnections.js';
import { createApp } from './support/createApp.js';
import { startFakeRest } from './support/fakeRest.js';

const spec = JSON.parse(readFileSync(new URL('./fixtures/http/openapi.json', import.meta.url), 'utf8'));

const DESK_SQL = `CREATE TABLE ticket (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  INSERT INTO ticket VALUES (1, 'Printer jam'), (2, 'No badge');`;

const BILLING_SQL = `CREATE TABLE invoice (id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, amount_cents INTEGER NOT NULL);
  INSERT INTO invoice VALUES (10, 1, 4500), (11, 2, 12000);`;

const APP = {
  id: 'deskcrm',
  name: 'Desk and CRM',
  sources: {
    desk: { connection: 'desk-db', default: true },
    billing: { connection: 'billing-db' },
    crm: { connection: 'crm-api' },
  },
  resources: {
    ticket: {},
    'billing.invoice': {},
    'crm.contacts': {},
  },
  auth: {
    providers: ['email'],
    roles: {
      all: { read: ['ticket', 'billing.invoice', 'crm.contacts'] },
      deskOnly: { read: ['ticket'] },
    },
  },
  views: {
    tickets: { kind: 'list', from: 'ticket', label: 'Tickets' },
  },
  home: 'tickets',
  nav: ['tickets'],
};

const COMMANDS_IMPORT = new URL('../packages/mistri/src/server/commands.ts', import.meta.url).href;

const COMMANDS = `import { defineCommands, defineLoader, defineLoaders, defineSource } from ${JSON.stringify(COMMANDS_IMPORT)};
const billing = defineSource('billing');
export const loaders = defineLoaders({
  overview: defineLoader({
    reads: ['ticket'],
    sources: {
      billing: { source: billing, reads: ['invoice'] },
      crm: ['contacts'],
    },
    async load({ db, sources }) {
      const [tickets, invoices, contacts] = await Promise.all([
        db.ticket.where({}).orderBy('id', 'asc').limit(10),
        sources.billing.invoice.where({}).orderBy('id', 'asc').limit(10),
        sources.crm.contacts.where({}).limit(10),
      ]);
      return {
        tickets: tickets.map((t) => ({ id: t.id, name: t.name })),
        invoices: invoices.map((i) => ({ id: i.id, amount_cents: i.amount_cents })),
        contactCount: contacts.length,
      };
    },
  }),
  tryWrite: defineLoader({
    reads: ['ticket'],
    sources: { billing: ['invoice'] },
    async load({ sources }) {
      await sources.billing.invoice.insert({ ticket_id: 1, amount_cents: 100 });
      return { ok: true };
    },
  }),
});
export default defineCommands({});
`;

const PAGE = `import { definePage, EmptyState } from '@mistriwork/mistri/page';
export default definePage({
  label: 'Overview',
  reads: ['ticket', 'billing.invoice', 'crm.contacts'],
  loader: 'overview',
  loaders: ['tryWrite'],
  component: () => <EmptyState title="Overview" />,
});
`;

async function serve(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-multi-loader-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const api = await startFakeRest();
  t.after(() => api.close());
  const appDir = join(directory, 'app');
  mkdirSync(join(appDir, 'pages'), { recursive: true });
  writeFileSync(join(appDir, 'app.json'), JSON.stringify(APP));
  writeFileSync(join(appDir, 'commands.ts'), COMMANDS);
  writeFileSync(join(appDir, 'pages', 'overview.page.tsx'), PAGE);

  const deskFile = join(directory, 'desk.db');
  const deskDb = new DatabaseSync(deskFile);
  deskDb.exec(DESK_SQL);
  deskDb.close();

  const billingFile = join(directory, 'billing.db');
  const billingDb = new DatabaseSync(billingFile);
  billingDb.exec(BILLING_SQL);
  billingDb.close();

  writeFileSync(join(directory, 'crm.http.json'), JSON.stringify(draftDescription(readOpenApi(spec))));
  const config = join(directory, 'mistri.json');
  writeFileSync(
    config,
    JSON.stringify({
      connections: [
        { id: 'desk-db', name: 'desk-db', url: deskFile },
        { id: 'billing-db', name: 'billing-db', url: billingFile },
        { id: 'crm-api', name: 'crm-api', kind: 'http', url: `${api.origin}/v1`, description: 'crm.http.json', insecure: true },
      ],
    }),
  );

  const registry = new Registry();
  t.after(() => registry.closeAll());
  for (const c of (await loadConfig(config, CONFIG_SECTIONS))!.connections) {
    registry.add({ ...c, writable: false, source: 'config' });
  }
  const loaded = await loadApp(appDir);
  const control = { identity: null as Identity | null };
  const host: AppHost = {
    app: loaded,
    pages: loaded.pages,
    auth: {
      spec: loaded.app.auth!,
      store: 'test',
      handler: async () => {},
      session: async () => control.identity,
      close: async () => {},
    },
  };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages: loaded.pages });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  bound.port = port;

  t.after(async () => {
    const closed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    server.closeAllConnections();
    await closed;
  });

  return { origin: `http://127.0.0.1:${port}`, control, loaded };
}

test('single defineLoader reads primary DB, secondary DB, and HTTP OpenAPI source in parallel', async (t) => {
  const { origin, control } = await serve(t);
  control.identity = { id: 'u1', email: 'a@example.com', role: 'all' };

  const res = await fetch(`${origin}/api/pages/load?app=deskcrm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ page: 'overview', params: {} }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    data: {
      tickets: Array<{ id: number; name: string }>;
      invoices: Array<{ id: number; amount_cents: number }>;
      contactCount: number;
    };
  };
  assert.deepEqual(body.data.tickets, [
    { id: 1, name: 'Printer jam' },
    { id: 2, name: 'No badge' },
  ]);
  assert.deepEqual(body.data.invoices, [
    { id: 10, amount_cents: 4500 },
    { id: 11, amount_cents: 12000 },
  ]);
  assert.ok(body.data.contactCount > 0, 'expected contacts from live HTTP OpenAPI source');

  // mistri-reads header should track tables across primary and extra sources
  const readsHeader = res.headers.get('mistri-reads') ?? '';
  assert.match(readsHeader, /ticket/);
  assert.match(readsHeader, /invoice/);
  assert.match(readsHeader, /contacts/);
});

test('multi-source loader enforces per-reader role grants and read-only guard on extra sources', async (t) => {
  const { origin, control } = await serve(t);

  // Role without secondary source grants is refused
  control.identity = { id: 'u2', email: 'b@example.com', role: 'deskOnly' };
  const denied = await fetch(`${origin}/api/pages/load?app=deskcrm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ page: 'overview', params: {} }),
  });
  assert.equal(denied.status, 404);

  // Write attempt on secondary source handle is refused as read-only
  control.identity = { id: 'u1', email: 'a@example.com', role: 'all' };
  const writeAttempt = await fetch(`${origin}/api/pages/load?app=deskcrm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ page: 'overview', loader: 'tryWrite', params: {} }),
  });
  assert.equal(writeAttempt.status, 403);
  const err = (await writeAttempt.json()) as { code?: string };
  assert.equal(err.code, 'loader_refused');
});

test('checkPageLoaders refuses undeclared extra source tables', () => {
  const loaders = defineLoaders({
    bad: defineLoader({
      reads: ['ticket'],
      sources: { crm: ['contacts'] },
      async load() {
        return {};
      },
    }),
  });
  const fakeApp = {
    id: 'deskcrm',
    name: 'Desk',
    sources: { desk: { connection: 'desk-db', default: true }, crm: { connection: 'crm-api' } },
    resources: { ticket: {}, 'crm.contacts': {} },
    views: {
      overview: {
        label: 'Overview',
        sections: [],
        page: {
          reads: ['ticket'], // missing 'crm.contacts'
          commands: [],
          params: [],
          loader: 'bad',
        },
      },
    },
  } as unknown as Parameters<typeof checkPageLoaders>[0];

  assert.throws(() => checkPageLoaders(fakeApp, loaders, 'test'), /reads "crm\.contacts", which the page does not declare/);
});
