import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { liveSkip } from './live.js';
import { uuidPostgresDatabase } from './support/tenantDialects.js';
import { withPostgresMaintenanceTransaction, withPostgresClient } from '../packages/engine/src/adapters/postgresMaintenance.js';
import {
  STORE_META_TABLE,
  ensurePostgresStoreMeta,
  ensureSqliteStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaTableReady,
  postgresStoreMetaVersion,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaTableReady,
  sqliteStoreMetaVersion,
} from '../packages/engine/src/adapters/storeMeta.js';
import {
  ensurePostgresAppSettingTable,
  ensureSqliteAppSettingTable,
  postgresAppSettingTableReady,
  sqliteAppSettingTableReady,
} from '../packages/engine/src/adapters/appSetting.js';
import {
  ensurePostgresAppBlobTable,
  ensureSqliteAppBlobTable,
  postgresAppBlobTableReady,
  sqliteAppBlobTableReady,
} from '../packages/engine/src/adapters/appBlob.js';

const LIVE = process.env.TABLEWALK_TEST_PG;

test('sqlite store_meta: provisions idempotently, attests layout, enforces immutable rows, and refuses tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-store-meta-'));
  try {
    const db = new DatabaseSync(join(dir, 'app.db'));
    try {
      assert.equal(sqliteStoreMetaTableReady(db), false);
      assert.equal(sqliteStoreMetaReady(db, 'inbox', 1), null);
      assert.equal(sqliteStoreMetaVersion(db, 'inbox'), null);

      db.exec('BEGIN IMMEDIATE');
      const first = ensureSqliteStoreMeta(db, 'inbox', 1);
      assert.equal(first.created, true);
      assert.deepEqual(first.row, { storeId: 'inbox', version: 1, bindingJson: null, immutable: false });

      const second = ensureSqliteStoreMeta(db, 'inbox', 1);
      assert.equal(second.created, false);

      const bound = ensureSqliteStoreMeta(db, 'suite-grants', 1, {
        bindingJson: JSON.stringify({ suiteId: 's1' }),
        immutable: true,
      });
      assert.equal(bound.created, true);
      assert.equal(bound.row.immutable, true);
      db.exec('COMMIT');

      assert.equal(sqliteStoreMetaTableReady(db), true);
      assert.deepEqual(sqliteStoreMetaReady(db, 'inbox', 1), { storeId: 'inbox', version: 1, bindingJson: null, immutable: false });
      assert.equal(sqliteStoreMetaReady(db, 'inbox', 2), null);
      assert.equal(sqliteStoreMetaVersion(db, 'inbox'), 1);
      assert.deepEqual(sqliteStoreMetaRow(db, 'suite-grants'), {
        storeId: 'suite-grants',
        version: 1,
        bindingJson: '{"suiteId":"s1"}',
        immutable: true,
      });

      // Mutable row can be upgraded.
      db.prepare(`UPDATE main."${STORE_META_TABLE}" SET version = 2 WHERE store_id = 'inbox'`).run();
      assert.equal(sqliteStoreMetaVersion(db, 'inbox'), 2);

      // Immutable row cannot be updated or deleted.
      assert.throws(() => db.prepare(`UPDATE main."${STORE_META_TABLE}" SET version = 2 WHERE store_id = 'suite-grants'`).run());
      assert.throws(() => db.prepare(`DELETE FROM main."${STORE_META_TABLE}" WHERE store_id = 'suite-grants'`).run());

      // Tampering with a trigger fails attestation.
      db.exec(`DROP TRIGGER main."${STORE_META_TABLE}_no_delete"`);
      assert.equal(sqliteStoreMetaTableReady(db), false);
      assert.equal(sqliteStoreMetaReady(db, 'suite-grants', 1), null);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'postgres store_meta: provisions idempotently, attests layout, enforces immutable rows, and refuses tampering',
  { skip: liveSkip('postgres', LIVE) },
  async () => {
    const database = await uuidPostgresDatabase('store_meta');
    try {
      await withPostgresMaintenanceTransaction(database.url, async (client) => {
        assert.equal(await postgresStoreMetaTableReady(client), false);
        const first = await ensurePostgresStoreMeta(client, 'inbox', 1);
        assert.equal(first.created, true);
        const again = await ensurePostgresStoreMeta(client, 'inbox', 1);
        assert.equal(again.created, false);
        const bound = await ensurePostgresStoreMeta(client, 'suite-grants', 1, {
          bindingJson: JSON.stringify({ suiteId: 's1' }),
          immutable: true,
        });
        assert.equal(bound.created, true);
        assert.equal(bound.row.immutable, true);
      });

      await withPostgresClient(database.url, async (client) => {
        assert.equal(await postgresStoreMetaTableReady(client), true);
        assert.deepEqual(await postgresStoreMetaReady(client, 'inbox', 1), {
          storeId: 'inbox',
          version: 1,
          bindingJson: null,
          immutable: false,
        });
        assert.equal(await postgresStoreMetaReady(client, 'inbox', 2), null);
        assert.equal(await postgresStoreMetaVersion(client, 'inbox'), 1);
        assert.deepEqual(await postgresStoreMetaRow(client, 'suite-grants'), {
          storeId: 'suite-grants',
          version: 1,
          bindingJson: '{"suiteId":"s1"}',
          immutable: true,
        });

        await client.query(`UPDATE mistri."store_meta" SET version = 2 WHERE store_id = 'inbox'`);
        assert.equal(await postgresStoreMetaVersion(client, 'inbox'), 2);

        await assert.rejects(
          () => client.query(`UPDATE mistri."store_meta" SET version = 2 WHERE store_id = 'suite-grants'`),
          /immutable/i,
        );
        await assert.rejects(() => client.query(`DELETE FROM mistri."store_meta" WHERE store_id = 'suite-grants'`), /immutable/i);

        await client.query(`DROP TRIGGER store_meta_immutable ON mistri."store_meta"`);
        assert.equal(await postgresStoreMetaTableReady(client), false);
        assert.equal(await postgresStoreMetaReady(client, 'suite-grants', 1), null);
      });
    } finally {
      await database.drop();
    }
  },
);

test('sqlite app_setting and app_blob: provision idempotently and attest layout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-foundation-'));
  try {
    const db = new DatabaseSync(join(dir, 'app.db'));
    try {
      assert.equal(sqliteAppSettingTableReady(db), false);
      assert.equal(sqliteAppBlobTableReady(db), false);
      db.exec('BEGIN IMMEDIATE');
      assert.equal(ensureSqliteAppSettingTable(db), true);
      assert.equal(ensureSqliteAppSettingTable(db), false);
      assert.equal(ensureSqliteAppBlobTable(db), true);
      assert.equal(ensureSqliteAppBlobTable(db), false);
      db.exec('COMMIT');
      assert.equal(sqliteAppSettingTableReady(db), true);
      assert.equal(sqliteAppBlobTableReady(db), true);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('postgres app_setting and app_blob: provision idempotently and attest layout', { skip: liveSkip('postgres', LIVE) }, async () => {
  const database = await uuidPostgresDatabase('app_foundation');
  try {
    await withPostgresMaintenanceTransaction(database.url, async (client) => {
      assert.equal(await postgresAppSettingTableReady(client), false);
      assert.equal(await postgresAppBlobTableReady(client), false);
      assert.equal(await ensurePostgresAppSettingTable(client), true);
      assert.equal(await ensurePostgresAppSettingTable(client), false);
      assert.equal(await ensurePostgresAppBlobTable(client), true);
      assert.equal(await ensurePostgresAppBlobTable(client), false);
    });
    await withPostgresClient(database.url, async (client) => {
      assert.equal(await postgresAppSettingTableReady(client), true);
      assert.equal(await postgresAppBlobTableReady(client), true);
    });
  } finally {
    await database.drop();
  }
});

test('postgresRuntimeSchemaProblems uses PostgreSQL 16 ROWS FROM for backstop role pairs', async () => {
  const { declareBackstopRoles, forgetBackstopRoles, postgresRuntimeSchemaProblems } =
    await import('../packages/engine/src/adapters/postgresMaintenance.js');
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const fakeClient = {
    async query(sql: string | { text: string; values?: unknown[] }, params?: unknown[]) {
      queries.push({ sql: typeof sql === 'string' ? sql : sql.text, params: typeof sql === 'string' ? params : sql.values });
      return {
        fields: [],
        rowCount: 1,
        rows: [
          {
            schema_present: true,
            schema_ours: true,
            schema_foreign_acl: [],
            foreign_objects: [],
            unowned_relations: [],
            relation_foreign_acl: [],
            column_foreign_acl: [],
          },
        ],
      };
    },
  };
  declareBackstopRoles('app_runtime', 'app_owner');
  try {
    await postgresRuntimeSchemaProblems(fakeClient as unknown as Parameters<typeof postgresRuntimeSchemaProblems>[0], 'auth_');
    assert.equal(queries.length, 1);
    assert.match(queries[0]!.sql, /ROWS FROM \(pg_catalog\.unnest\(\$7::text\[\]\), pg_catalog\.unnest\(\$8::text\[\]\)\)/);
    assert.doesNotMatch(queries[0]!.sql, /pg_catalog\.unnest\(\$7::text\[\],\s*\$8::text\[\]\)/);
  } finally {
    forgetBackstopRoles();
  }
});
