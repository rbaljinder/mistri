/** First-class App API support: OpenAPI YAML serving & export (`/$openapi.yaml`,
 * `Accept: application/yaml`, `--export openapi-yaml`), the self-hosted OpenAPI
 * Explorer (`api.explorer`, `/$docs`), and automatic exposure (`api.auto` +
 * `mistri api init`) — verified end-to-end with real bearer authz over SQLite. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseAppApi, composeAppApi } from '../packages/mistri/src/shared/appApi.js';
import { apiAuthorityFacts } from '../packages/mistri/src/shared/apiAuthority.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { DatabaseSchema } from '../packages/engine/src/shared/schema.js';
import { renderOpenApiYaml, wantsOpenApiYaml } from '../packages/mistri/src/server/api/apiYaml.js';
import { renderApiExplorerHtml } from '../packages/mistri/src/server/api/apiExplorer.js';
import { deriveAutoApi, formatApiInitSnippet } from '../packages/mistri/src/server/api/apiAutoExposure.js';
import { renderApiReadOpenApi } from '../packages/mistri/src/server/api/apiReadOpenApi.js';
import { parseApiReadRoute } from '../packages/mistri/src/server/api/apiReadRoute.js';
import { createApp } from '../packages/mistri/src/server/http/server.js';
import { loadApp, type AppHost } from '../packages/mistri/src/server/app/apps.js';
import { createAppAuth } from '../packages/mistri/src/server/auth/auth.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { loadAppRuntimeResources } from '../packages/mistri/src/server/app/appRuntimeResources.js';
import { defineCommands } from '../packages/mistri/src/server/commands/businessCommands.js';
import { migrateSqliteCommandJournal } from '../packages/mistri/src/adapters/commands/commandJournal.js';
import { provisionStores } from '../packages/mistri/src/server/maintenance.js';
import { provisionSqliteApiTokenStore } from '../packages/mistri/src/server/auth/provisionSqliteApiTokenStore.js';
import { issueSqliteApiCommandToken } from '../packages/mistri/src/server/auth/sqliteApiTokenMaintenance.js';
import { captureAuthStoreExclusion } from '../packages/mistri/src/server/auth/authStoreSeparation.js';
import { appOpenApi } from '../packages/mistri/src/server/cli/oneShot.js';
import { runApiInit } from '../packages/mistri/src/server/cli/apiInitCommand.js';
import { SESSION_SECRET } from './appApiCli.js';

const STORE_ID = '9a4b7c12-1111-4222-8333-444455556666';

test('OpenAPI YAML serializer quotes reserved tokens, status codes, patterns and special paths deterministically', () => {
  const sample = {
    openapi: '3.1.0',
    info: { title: 'My: App #1', version: '1', description: 'true' },
    servers: [{ url: '/api/apps/demo/v1' }],
    paths: {
      '/item/{id}': {
        get: {
          summary: 'Read item',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[0-9]+$' } }],
          responses: {
            '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/Row_1' } } } },
          },
        },
      },
    },
    components: {
      schemas: {
        Row_1: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: {
            id: { type: 'string' },
            emptyObj: {},
            emptyArr: [],
            flag: { type: 'boolean', default: false },
            note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
      },
    },
  };
  const yaml = renderOpenApiYaml(sample);
  assert.equal(yaml, renderOpenApiYaml(sample), 'YAML output must be deterministic');
  assert.match(yaml, /^openapi: 3\.1\.0\n/);
  assert.match(yaml, /title: "My: App #1"/);
  assert.match(yaml, /version: "1"/);
  assert.match(yaml, /description: "true"/);
  assert.match(yaml, /"\/item\/\{id\}":/);
  assert.match(yaml, /"200":/);
  assert.match(yaml, /"\$ref": "#\/components\/schemas\/Row_1"/);
  assert.match(yaml, /emptyObj: \{\}/);
  assert.match(yaml, /emptyArr: \[\]/);
  assert.ok(yaml.endsWith('\n'));
});

test('HTTP Accept negotiation prefers YAML only when explicitly ranked above JSON', () => {
  assert.equal(wantsOpenApiYaml(undefined), false);
  assert.equal(wantsOpenApiYaml('*/*'), false);
  assert.equal(wantsOpenApiYaml('application/json'), false);
  assert.equal(wantsOpenApiYaml('application/json, application/yaml;q=0.5'), false);
  assert.equal(wantsOpenApiYaml('application/yaml'), true);
  assert.equal(wantsOpenApiYaml('text/yaml; charset=utf-8'), true);
  assert.equal(wantsOpenApiYaml('application/x-yaml'), true);
  assert.equal(wantsOpenApiYaml('application/openapi+yaml'), true);
  assert.equal(wantsOpenApiYaml('application/json;q=0.5, application/yaml;q=0.9'), true);
  assert.equal(wantsOpenApiYaml('application/yaml;q=0'), false);
});

test('read route parser recognizes $openapi.yaml and $docs without affecting $openapi', () => {
  assert.deepEqual(parseApiReadRoute('/api/apps/app/v1/$openapi'), {
    appId: 'app',
    version: 1,
    operationId: '$openapi',
    rawQuery: '',
  });
  assert.deepEqual(parseApiReadRoute('/api/apps/app/v1/$openapi.yaml'), {
    appId: 'app',
    version: 1,
    operationId: '$openapi.yaml',
    rawQuery: '',
  });
  assert.deepEqual(parseApiReadRoute('/api/apps/app/v1/$docs'), {
    appId: 'app',
    version: 1,
    operationId: '$docs',
    rawQuery: '',
  });
  assert.throws(() => parseApiReadRoute('/api/apps/app/v1/$openapi.yaml?foo=1'));
  assert.throws(() => parseApiReadRoute('/api/apps/app/v1/$docs?foo=1'));
});

test('parseAppApi, composeAppApi and apiAuthorityFacts handle explorer and auto safely', () => {
  const plain = parseAppApi({ version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600 }, ['reader'])!;
  assert.equal(plain.explorer, undefined);
  assert.equal(plain.auto, undefined);

  const enabled = parseAppApi(
    { version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600, explorer: true, auto: true },
    ['reader'],
  )!;
  assert.equal(enabled.explorer, true);
  assert.deepEqual(enabled.auto, { resources: true, writes: true, views: true, commands: true, events: true, exclude: [] });

  const custom = parseAppApi(
    {
      version: 1,
      roles: ['reader'],
      integers: 'decimal-string',
      requestsPerMinute: 600,
      explorer: false,
      auto: { writes: false, exclude: ['secret_log'] },
    },
    ['reader'],
  )!;
  assert.equal(custom.explorer, undefined);
  assert.deepEqual(custom.auto, { resources: true, writes: false, views: true, commands: true, events: true, exclude: ['secret_log'] });

  const disabled = parseAppApi({ version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600, auto: false }, [
    'reader',
  ])!;
  assert.equal(disabled.auto, undefined);

  assert.throws(
    () => parseAppApi({ version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600, explorer: 'yes' }, ['reader']),
    /explorer/,
  );
  assert.throws(
    () =>
      parseAppApi({ version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600, auto: { writes: 'no' } }, [
        'reader',
      ]),
    /writes/,
  );
  assert.throws(
    () =>
      composeAppApi(
        { version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600 },
        [{ id: 'f', api: { explorer: true } }],
        ['reader'],
      ),
    /root App only/,
  );
  assert.throws(
    () =>
      composeAppApi(
        { version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600 },
        [{ id: 'f', api: { auto: true } }],
        ['reader'],
      ),
    /root App only/,
  );

  const factsPlain = apiAuthorityFacts(plain, {}).map((f) => f.fact);
  assert.ok(!factsPlain.some((f) => f.includes('explorer') || f.includes('auto')));
  const factsEnabled = apiAuthorityFacts(enabled, {}).map((f) => f.fact);
  assert.ok(factsEnabled.includes('api explorer'));
  assert.ok(factsEnabled.some((f) => f.startsWith('api auto ')));
});

test('deriveAutoApi exposes readable resources, honors role ceilings, hidden columns, excludes, overrides and views', () => {
  const app = parseAppConfig(
    {
      id: 'desk',
      name: 'Desk',
      connection: 'main',
      resources: {
        item: { access: 'write', delete: true, hidden: ['internal_note'] },
        audit_log: {},
        secret: {},
      },
      views: {
        items: { kind: 'list', from: 'item' },
        'item-totals': { kind: 'list', from: 'item', totals: ['qty'] },
      },
      home: 'items',
      auth: {
        roles: {
          operator: { read: ['item', 'audit_log'], write: ['item'], create: ['item'] },
          auditor: { read: ['item'], fields: { item: { read: ['id', 'name', 'qty', 'due_on'] } } },
        },
      },
      api: {
        version: 1,
        roles: ['operator', 'auditor'],
        integers: 'decimal-string',
        requestsPerMinute: 600,
        auto: { exclude: ['audit_log'] },
      },
    },
    'auto-fixture',
  );
  const schema: DatabaseSchema = {
    label: 'Logical',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
          { name: 'qty', type: 'INTEGER', nullable: false, primaryKey: false },
          { name: 'due_on', type: 'DATE', nullable: true, primaryKey: false },
          { name: 'cost', type: 'INTEGER', nullable: true, primaryKey: false },
          { name: 'internal_note', type: 'TEXT', nullable: true, primaryKey: false },
          { name: 'raw_blob', type: 'BLOB', nullable: true, primaryKey: false },
        ],
      },
      {
        id: 'audit_log',
        name: 'audit_log',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'msg', type: 'TEXT', nullable: false, primaryKey: false },
        ],
      },
      {
        id: 'secret',
        name: 'secret',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
          { name: 'val', type: 'TEXT', nullable: false, primaryKey: false },
        ],
      },
    ],
  };

  const { api, skipped } = deriveAutoApi(app, schema);
  // `item` intersects operator & auditor readable columns, excludes hidden `internal_note` and unsupported `BLOB`.
  assert.deepEqual(api.resources.item.fields, ['id', 'name', 'qty', 'due_on']);
  assert.deepEqual(api.resources.item.filters, ['id', 'name', 'qty', 'due_on']);
  // `due_on` (date) is projected & filterable, but not sortable.
  assert.deepEqual(api.resources.item.sorts, ['id', 'name', 'qty']);
  assert.equal(api.resources.item.create, true);
  assert.equal(api.resources.item.update, true);
  assert.equal(api.resources.item.delete, true);
  // `audit_log` was excluded; `secret` has no readable API role.
  assert.equal(api.resources.audit_log, undefined);
  assert.equal(api.resources.secret, undefined);
  assert.ok(skipped.some((s) => s.kind === 'resource' && s.name === 'audit_log'));
  assert.ok(skipped.some((s) => s.kind === 'resource' && s.name === 'secret'));
  // `items` view is auto-exposed; `item-totals` is cleanly skipped.
  assert.deepEqual(
    api.views.map((v) => v.view),
    ['items'],
  );
  assert.ok(skipped.some((s) => s.kind === 'view' && s.name === 'item-totals'));

  // OpenAPI document renders directly from the `api.auto` app.
  const doc = renderApiReadOpenApi(app, schema, { integers: 'decimal-string' }).document as { paths: Record<string, unknown> };
  assert.ok(doc.paths['/item']);
  assert.ok(doc.paths['/item/{id}']);
  assert.ok(doc.paths['/views/items']);

  // Formatted `mistri api init` snippet includes `expose(...)`.
  const snippet = formatApiInitSnippet(api);
  assert.match(snippet, /item: expose\(\['id', 'name', 'qty', 'due_on'\]/);
  assert.match(snippet, /create: true/);
});

test('renderApiExplorerHtml escapes hostile titles, parses as valid JS, and never uses cookies or external CDNs', () => {
  const html = renderApiExplorerHtml({
    appId: 'shop',
    appName: 'Shop </script><img onerror=alert(1)>',
    version: 2,
    publicSpec: true,
  });
  assert.ok(!html.includes('</script><img'));
  assert.ok(!html.includes('https://'));
  assert.ok(html.includes("credentials: 'omit'"));
  assert.ok(html.includes('/$openapi.yaml'));
  assert.ok(html.includes('Prepare (fetch ETag)'));
  assert.ok(html.includes('Next page'));
  // Verify the embedded client script parses cleanly without syntax errors.
  const scriptMatch = /<script>\n([\s\S]*?)\n<\/script>/.exec(html);
  assert.ok(scriptMatch, 'explorer must embed an inline script');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});

async function startAutoApiServer(t: TestContext, opts: { explorer: boolean; publicSpec: boolean }) {
  const directory = mkdtempSync(join(tmpdir(), 'mistri-first-class-api-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const business = join(directory, 'business.db');
  const authPath = join(directory, 'auth.db');
  const db = new DatabaseSync(business);
  try {
    db.exec(`
      CREATE TABLE item (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        qty INTEGER NOT NULL DEFAULT 1,
        secret_note TEXT
      );
      INSERT INTO item (id, name, qty, secret_note) VALUES (1, 'Wrench', 4, 'internal');
    `);
  } finally {
    db.close();
  }
  migrateSqliteCommandJournal(business);
  await provisionStores({ sqlite: business }, { app: { id: 'autoapp', source: 'main' } });

  const appDir = join(directory, 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(
    join(appDir, 'app.json'),
    JSON.stringify(
      {
        id: 'autoapp',
        name: 'Auto Shop',
        sources: { main: { connection: 'main', default: true } },
        resources: {
          item: { access: 'write', delete: true, hidden: ['secret_note'] },
        },
        views: {
          items: { kind: 'list', from: 'item' },
        },
        home: 'items',
        auth: {
          store: authPath,
          roles: {
            operator: { read: ['item'], write: ['item'], create: ['item'] },
            auditor: { read: ['item'] },
          },
        },
        api: {
          version: 1,
          roles: ['operator', 'auditor'],
          integers: 'decimal-string',
          requestsPerMinute: 600,
          auto: true,
          publicSpec: opts.publicSpec,
          ...(opts.explorer ? { explorer: true } : {}),
        },
      },
      null,
      2,
    ),
  );
  const config = join(directory, 'mistri.json');
  writeFileSync(config, JSON.stringify({ connections: [{ name: 'main', url: business, writable: true }] }, null, 2));

  const loaded = await loadApp(appDir);
  writeFileSync(join(appDir, 'authority.lock'), loaded.authority!.report);
  const lockedLoaded = await loadApp(appDir);

  const savedSecret = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = SESSION_SECRET;
  const auth = await createAppAuth(lockedLoaded, { baseURL: 'http://127.0.0.1:1', trustedOrigins: ['http://127.0.0.1:1'] });
  t.after(() => {
    auth.close();
    if (savedSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = savedSecret;
  });

  const accounts = new DatabaseSync(authPath);
  try {
    for (const role of ['operator', 'auditor']) {
      accounts
        .prepare('INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES (?,?,?,1,?,?,?,0)')
        .run(role, role, `${role}@example.test`, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', role);
    }
  } finally {
    accounts.close();
  }

  const exclusions = [captureAuthStoreExclusion(business)];
  provisionSqliteApiTokenStore(authPath, { appId: 'autoapp', storeId: STORE_ID, exclusions });
  const registry = new Registry();
  registry.add({ id: 'main', name: 'main', url: business, writable: true, source: 'config' });
  t.after(() => registry.closeAll());

  const resources = await loadAppRuntimeResources(registry, lockedLoaded.app, 'main', undefined, { deferApiCheck: true });
  const evidence = { connectionFor: resources.connectionFor, writableConnection: () => true, transactionalConnection: () => true };
  const emptyCommands = defineCommands({});
  const tokens: Record<string, string> = {};
  for (const role of ['operator', 'auditor']) {
    tokens[role] = issueSqliteApiCommandToken(
      authPath,
      lockedLoaded.app,
      resources.schema,
      emptyCommands,
      evidence,
      {
        storeId: STORE_ID,
        exclusions,
        subjectId: role,
        actorId: role,
        roles: [role],
        label: role,
        expiresAt: Date.now() + 600_000,
      },
      Date.now(),
    ).token;
  }

  const host: AppHost = { app: lockedLoaded, auth, pages: [] };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({
    registry,
    apps: [host],
    commands: { appId: 'autoapp', registry: emptyCommands },
    apiReads: { integers: 'decimal-string', requestsPerMinute: 120, engine: 'sqlite' },
    bound,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  bound.port = address.port;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    appDir,
    config,
    registry,
    loaded: lockedLoaded,
    tokens,
    base: `http://127.0.0.1:${address.port}/api/apps/autoapp/v1`,
  };
}

test('end-to-end: api.auto + YAML spec + Explorer ($docs) + mistri api init + --export openapi-yaml with full authz', async (t) => {
  const { appDir, config, registry, loaded, tokens, base } = await startAutoApiServer(t, { explorer: true, publicSpec: true });

  // 1. Offline OpenAPI export (JSON & YAML)
  const exportedJson = await appOpenApi(registry, [loaded], 'decimal-string');
  const exportedYaml = renderOpenApiYaml(JSON.parse(exportedJson));
  assert.match(exportedYaml, /^openapi: 3\.1\.0$/m);
  assert.match(exportedYaml, /"\/item":/);
  assert.match(exportedYaml, /"\/item\/commands\/create-item\/v1":/);
  assert.doesNotMatch(exportedYaml, /secret_note/);

  // 2. Offline CLI: mistri api init
  let initOut = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    initOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  let initCode: number;
  try {
    initCode = await runApiInit(['--app', appDir, '--config', config, '--public-spec', '--explorer']);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(initCode, 0);
  assert.match(initOut, /item: expose\(\['id', 'name', 'qty'\]/);
  assert.match(initOut, /publicSpec: true/);
  assert.match(initOut, /explorer: true/);
  assert.match(initOut, /create: true/);

  let noWritesOut = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    noWritesOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  try {
    assert.equal(await runApiInit(['--app', appDir, '--config', config, '--no-writes']), 0);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.match(noWritesOut, /item: expose\(\['id', 'name', 'qty'\]/);
  assert.doesNotMatch(noWritesOut, /create: true/);

  // 3a. Explorer HTML at /$docs
  const docs = await fetch(`${base}/$docs`);
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get('content-type') ?? '', /text\/html/);
  assert.ok(docs.headers.get('content-security-policy'));
  assert.equal(docs.headers.get('cache-control'), 'no-store');
  const docsHtml = await docs.text();
  assert.match(docsHtml, /Auto Shop/);
  assert.match(docsHtml, /OpenAPI 3\.1/);

  // 3b. Public OpenAPI JSON & YAML (both /$openapi.yaml and Accept: application/yaml)
  const pubJson = await fetch(`${base}/$openapi`);
  assert.equal(pubJson.status, 200);
  assert.match(pubJson.headers.get('content-type') ?? '', /application\/json/);
  const pubDoc = (await pubJson.json()) as { openapi: string; paths: Record<string, unknown> };
  assert.equal(pubDoc.openapi, '3.1.0');
  assert.ok(pubDoc.paths['/item']);
  assert.ok(pubDoc.paths['/item/commands/create-item/v1']);

  const pubYaml = await fetch(`${base}/$openapi.yaml`);
  assert.equal(pubYaml.status, 200);
  assert.match(pubYaml.headers.get('content-type') ?? '', /application\/yaml/);
  const pubYamlText = await pubYaml.text();
  assert.match(pubYamlText, /^openapi: 3\.1\.0$/m);
  assert.match(pubYamlText, /"\/item\/commands\/create-item\/v1":/);

  const acceptYaml = await fetch(`${base}/$openapi`, { headers: { Accept: 'application/yaml' } });
  assert.equal(acceptYaml.status, 200);
  assert.match(acceptYaml.headers.get('content-type') ?? '', /application\/yaml/);
  assert.equal(await acceptYaml.text(), pubYamlText);

  // 3c. Token-narrowed YAML: auditor sees /item read, NOT create-item write!
  const auditorYamlRes = await fetch(`${base}/$openapi.yaml`, {
    headers: { Authorization: `Bearer ${tokens.auditor}` },
  });
  assert.equal(auditorYamlRes.status, 200);
  assert.match(auditorYamlRes.headers.get('content-type') ?? '', /application\/yaml/);
  const auditorYaml = await auditorYamlRes.text();
  assert.match(auditorYaml, /"\/item":/);
  assert.doesNotMatch(auditorYaml, /create-item/);

  // 3d. Reads & writes enforce real authn/authz and hidden column exclusion
  const listRes = await fetch(`${base}/item`, { headers: { Authorization: `Bearer ${tokens.auditor}` } });
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()) as { items: Array<Record<string, unknown>> };
  assert.deepEqual(listed.items, [{ id: '1', name: 'Wrench', qty: '4' }]);

  const deniedCreate = await fetch(`${base}/item/commands/create-item/v1`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokens.auditor}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'auditor-denied-00001',
    },
    body: JSON.stringify({ name: 'Hammer', qty: 2 }),
  });
  assert.equal(deniedCreate.status, 403);

  const okCreate = await fetch(`${base}/item/commands/create-item/v1`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokens.operator}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'operator-create-0001',
    },
    body: JSON.stringify({ name: 'Hammer', qty: 2 }),
  });
  assert.equal(okCreate.status, 200);
  const created = (await okCreate.json()) as { receipt: { status: string }; result: { key: { id: number | string } } };
  assert.equal(created.receipt.status, 'applied');
  assert.equal(String(created.result.key.id), '2');
  // 3e. Explorer HEAD/POST semantics and Vary / X-Frame-Options security headers
  assert.equal(docs.headers.get('x-frame-options'), 'DENY');
  assert.equal(pubJson.headers.get('vary'), 'accept, authorization');
  assert.equal(pubYaml.headers.get('vary'), 'accept, authorization');
  assert.equal(auditorYamlRes.headers.get('vary'), 'accept, authorization');
  const headDocs = await fetch(`${base}/$docs`, { method: 'HEAD' });
  assert.equal(headDocs.status, 200);
  assert.equal(await headDocs.text(), '');
  const postDocs = await fetch(`${base}/$docs`, { method: 'POST' });
  assert.equal(postDocs.status, 405);
});

test('Explorer route ($docs) returns 404 when api.explorer is not enabled', async (t) => {
  const { tokens, base } = await startAutoApiServer(t, { explorer: false, publicSpec: true });
  const unauthDocs = await fetch(`${base}/$docs`);
  assert.equal(unauthDocs.status, 401);
  const authDocs = await fetch(`${base}/$docs`, { headers: { Authorization: `Bearer ${tokens.operator}` } });
  assert.equal(authDocs.status, 404);
});

test('hardening: YAML depth/doc-marker/Accept bounds, Explorer U+2028 escaping, hidden-PK skip, and api init flag guards', async () => {
  // Deeply nested object refuses cleanly instead of overflowing the stack
  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 140; i++) deep = { next: deep };
  assert.throws(() => renderOpenApiYaml(deep), /maximum YAML nesting depth/);

  // Document markers and Unicode line breaks are quoted
  const tricky = renderOpenApiYaml({ marker: '---', end: '...', sep: 'a\u2028b\u2029c\u0085d' });
  assert.match(tricky, /marker: "---"/);
  assert.match(tricky, /end: "\.\.\."/);
  assert.match(tricky, /sep: "a\\u2028b\\u2029c/);

  // Invalid q-values (>1) and oversized Accept headers fail closed to JSON
  assert.equal(wantsOpenApiYaml('application/yaml;q=1.5'), false);
  assert.equal(wantsOpenApiYaml('application/yaml;q=NaN'), false);
  assert.equal(wantsOpenApiYaml(`${'a'.repeat(4097)},application/yaml`), false);

  // Explorer JSON script tag escapes U+2028 and U+2029
  const escapedHtml = renderApiExplorerHtml({
    appId: 'safe',
    appName: 'Line\u2028Break\u2029App',
    version: 1,
    publicSpec: true,
  });
  const cfgJson = escapedHtml.match(/<script id="mistri-explorer-config"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? '';
  assert.ok(cfgJson.length > 0);
  assert.doesNotMatch(cfgJson, /\u2028|\u2029/);
  assert.equal((JSON.parse(cfgJson) as { appName: string }).appName, 'Line\u2028Break\u2029App');

  // deriveAutoApi skips tables whose primary key is a server file column, and honors exclude on views
  const schema: DatabaseSchema = {
    label: 'Logical',
    dialect: 'sqlite',
    readAt: '',
    foreignKeys: [],
    tables: [
      {
        id: 'file_pk',
        name: 'file_pk',
        schema: '',
        isView: false,
        columns: [
          { name: 'obj_key', type: 'text', primaryKey: true, nullable: false },
          { name: 'data', type: 'blob', primaryKey: false, nullable: true },
          { name: 'label', type: 'text', primaryKey: false, nullable: false },
          { name: 'mime', type: 'text', primaryKey: false, nullable: false },
          { name: 'bytes', type: 'integer', primaryKey: false, nullable: false },
        ],
      },
      {
        id: 'item',
        name: 'item',
        schema: '',
        isView: false,
        columns: [
          { name: 'id', type: 'integer', primaryKey: true, nullable: false },
          { name: 'name', type: 'text', primaryKey: false, nullable: false },
        ],
      },
    ],
  };
  const app = parseAppConfig(
    {
      id: 'pkguard',
      name: 'PK Guard',
      resources: { file_pk: { file: { content: 'data', name: 'label', type: 'mime', size: 'bytes', object: 'obj_key' } }, item: {} },
      views: { items: { kind: 'list', from: 'item' } },
      home: 'items',
      auth: { roles: { reader: { read: ['file_pk', 'item'] } } },
      api: { version: 1, roles: ['reader'], integers: 'decimal-string', requestsPerMinute: 600, auto: { exclude: ['items'] } },
    },
    'pkguard.json',
  );
  const derived = deriveAutoApi(app, schema);
  assert.equal(Object.hasOwn(derived.api.resources, 'file_pk'), false);
  assert.ok(derived.skipped.some((s) => s.name === 'file_pk' && /file column/.test(s.reason)));
  assert.equal(derived.api.views.length, 0);
  assert.ok(derived.skipped.some((s) => s.kind === 'view' && s.name === 'items' && /exclude/.test(s.reason)));

  // mistri api init refuses missing/flag-like values cleanly
  const origErr = console.error;
  console.error = () => {};
  try {
    assert.equal(await runApiInit(['--app']), 1);
    assert.equal(await runApiInit(['--app=']), 1);
    assert.equal(await runApiInit(['--app', '/tmp', '--role']), 1);
    assert.equal(await runApiInit(['--app', '/tmp', '--role', '--no-writes']), 1);
    assert.equal(await runApiInit(['--app', '/tmp', '--config']), 1);
  } finally {
    console.error = origErr;
  }
});
