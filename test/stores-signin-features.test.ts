/**
 * `mistri migrate stores up` and `mistri migrate up --app` pass opt-in federation and SCIM feature flags
 * to `migratePostgresAuthStore` when an App uses OIDC/SAML providers or a SCIM directory, and treat an
 * existing Postgres auth.store as incomplete if those opt-in tables have not been created yet.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Registry } from '../packages/engine/src/server/connections.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import type { LoadedApp } from '../packages/mistri/src/server/app/apps.js';
import { provisionSignInStore, signInStoreFeatures, signInStorePresent } from '../packages/mistri/src/server/stores/storesCli.js';
import { migratePostgresAuthStore } from '../packages/mistri/src/adapters/auth/postgresAuthStore.js';
import { liveSkip } from './live.js';
import { LIVE, scratch } from './support/storeLayouts.js';

function makeLoadedApp(id: string, providers: string[], options: { store?: string; tenant?: boolean } = {}): LoadedApp {
  const store = options.store ?? 'postgres://example.invalid/auth';
  return {
    path: `/tmp/${id}/app.ts`,
    pages: [],
    sources: {},
    app: parseAppConfig(
      {
        id,
        name: id,
        ...(options.tenant ? { sources: { home: { connection: 'data', default: true } } } : {}),
        auth: {
          providers: providers as never,
          ...(options.tenant ? { rows: 'tenant' as const } : {}),
          roles: { member: { read: true } },
          store,
        },
        resources: { item: options.tenant ? { owner: 'tenant' as const } : {} },
        views: { items: { kind: 'list', from: 'item', label: 'Items' } },
        home: 'items',
        nav: ['items'],
      },
      'app.ts',
    ),
  };
}

function registryWithOktaAndScim(apps?: string[]): Registry {
  const registry = new Registry();
  registry.addService({
    kind: 'oidc',
    name: 'okta',
    issuer: 'https://idp.example.com',
    clientId: 'client-id',
    clientSecret: '${OKTA_SECRET}',
    label: 'Okta',
  } as never);
  registry.addService({
    kind: 'scim',
    name: 'okta-scim',
    provider: 'okta',
    tokens: ['${SCIM_TOKEN}'],
    roles: { members: 'member' },
    ...(apps ? { apps } : {}),
  } as never);
  return registry;
}

test('signInStoreFeatures detects federation (oidc/saml, named and tenant) and App-scoped SCIM directories', async () => {
  const empty = new Registry();
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('plain', ['email']), empty), {});
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('oidc-app', ['email', 'oidc:okta']), empty), {
    federation: true,
  });
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('saml-app', ['saml:adfs']), empty), {
    federation: true,
  });
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('tenant-oidc', ['oidc:*'], { tenant: true }), empty), {
    federation: true,
  });

  const scoped = registryWithOktaAndScim(['target-app']);
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('target-app', ['oidc:okta']), scoped), {
    federation: true,
    scim: true,
  });
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('other-app', ['email']), scoped), {});

  const implicit = registryWithOktaAndScim();
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('linked-app', ['oidc:okta']), implicit), {
    federation: true,
    scim: true,
  });
  assert.deepEqual(await signInStoreFeatures(makeLoadedApp('unlinked-app', ['email']), implicit), {});
});

test(
  'provisionSignInStore creates missing federation and SCIM tables on an already-provisioned Postgres auth.store',
  { skip: liveSkip('postgres', LIVE) },
  async () => {
    const db = await scratch('postgres', 'signin_features');
    const registry = registryWithOktaAndScim(['fed-scim']);
    try {
      // Simulate an auth.store originally provisioned without federation/SCIM.
      await migratePostgresAuthStore(db.url);
      const plain = makeLoadedApp('plain', ['email'], { store: db.url });
      assert.equal(await signInStorePresent(plain, registry), true);

      // Adding oidc:okta + SCIM makes the existing auth.store incomplete until re-provisioned.
      const fedScim = makeLoadedApp('fed-scim', ['oidc:okta'], { store: db.url });
      assert.equal(await signInStorePresent(fedScim, registry), false);

      const lines: string[] = [];
      const code = await provisionSignInStore(fedScim, (line) => lines.push(line), registry);
      assert.equal(code, 0, lines.join('\n'));
      assert.equal(await signInStorePresent(fedScim, registry), true);
    } finally {
      await db.drop();
    }
  },
);
