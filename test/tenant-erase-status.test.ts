/**
 * `mistri tenant erase` (server/tenant/tenantErase.ts) erases only a tenant that is suspended or closed, unless `--force`. The status is
 * the one the App's own tenant store holds, so the store here is provisioned and written as the App does it, on SQLite and on
 * PostgreSQL: a table made by hand for the test once agreed with a name no store has, and an open tenant was erased.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, test, type TestContext } from 'node:test';
import { eraseTenantData } from '../packages/mistri/src/server/tenant/tenantErase.js';
import { dropDedicatedPostgresDatabase, openTenantEngine, TENANT_DIALECTS } from './support/tenantDialects.js';

const binding = { appId: 'desk', source: { id: 'main', connection: 'main' }, storeId: 'desk' };
const ownership = { lead: { kind: 'tenant', column: 'tenant_id' } } as const;
const SCHEMA = `
  CREATE TABLE lead (id text PRIMARY KEY, tenant_id text NOT NULL);
  INSERT INTO lead VALUES ('l1', 'acme'), ('l2', 'acme'), ('l3', 'globex');
`;
const OPEN = /Tenant "acme" has status "active"\. Suspend or close the tenant before erasing \(or pass --force\)/;

for (const { dialect, skip } of TENANT_DIALECTS)
  describe(`a tenant is erased only once it is suspended or closed (${dialect})`, { skip }, () => {
    const database = `erase_${randomUUID().replaceAll('-', '')}`;
    after(async () => {
      if (dialect === 'postgres') await dropDedicatedPostgresDatabase(database);
    });

    const opened = async (t: TestContext) => {
      const engine = await openTenantEngine(dialect, { sqlite: SCHEMA, postgres: SCHEMA, tables: ['lead'], database });
      t.after(() => engine.close());
      const erase = (more: object = {}) =>
        eraseTenantData({ app: 'desk', tenantId: 'acme', ownership, target: engine.path || engine.url, confirm: 'acme', ...more });
      const left = async () => (await engine.all('SELECT id FROM lead ORDER BY id')).map((row) => row.id);
      return { engine, erase, left };
    };
    const stored = async (t: TestContext) => {
      const app = await opened(t);
      await app.engine.provisionStore(binding);
      const put = (tenantId: string, status: 'active' | 'suspended' | 'closed', expectedVersion: string | null) =>
        app.engine.maintenance(binding, (admin) => admin.putTenant({ tenantId, status, expectedVersion }));
      await put('acme', 'active', null);
      await put('globex', 'active', null);
      return { ...app, put };
    };

    test('an open tenant is refused, looked at first or not, and nothing of it goes', async (t) => {
      const { erase, left } = await stored(t);
      await assert.rejects(erase(), OPEN);
      await assert.rejects(erase({ dryRun: true }), OPEN);
      assert.deepEqual(await left(), ['l1', 'l2', 'l3']);
    });

    test('--force erases it open, and the receipt says so', async (t) => {
      const { erase, left } = await stored(t);
      const receipt = await erase({ force: true });
      assert.equal(receipt.statusChecked, 'active');
      assert.equal(receipt.totalRowsDeleted, 2);
      assert.deepEqual(await left(), ['l3']);
    });

    for (const status of ['suspended', 'closed'] as const)
      test(`one that is ${status} is erased, and the open one beside it is left alone`, async (t) => {
        const { erase, left, put } = await stored(t);
        await put('acme', status, '1');
        const receipt = await erase();
        assert.equal(receipt.statusChecked, status);
        assert.equal(receipt.totalRowsDeleted, 2);
        assert.deepEqual(await left(), ['l3']);
      });

    test('a database with no tenant store has no status to go by', async (t) => {
      const { erase, left } = await opened(t);
      assert.equal((await erase()).statusChecked, null);
      assert.deepEqual(await left(), ['l3']);
    });
  });
