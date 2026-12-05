/**
 * A store written by another tablewalk says which way it differs. The attestation compares a
 * whole catalog and can only say "not the layout this version expects"; the version row, read
 * after it has failed, names the store, the version found and the one expected, and what to do:
 * upgrade to open it for a newer store, `mistri migrate stores up` for an older one. The
 * PostgreSQL authentication store's own cases are in postgres-auth-store.test.ts (live).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { layoutRefusal } from '../packages/engine/src/adapters/layoutRefusal.js';
import { STORE_META_TABLE } from '../packages/engine/src/adapters/storeMeta.js';
import { BRANDING_STORE_ID, BRANDING_VERSION } from '../packages/mistri/src/adapters/branding/branding.js';
import { provisionSqliteBranding } from '../packages/mistri/src/adapters/branding/sqliteBranding.js';
import { INBOX_STORE_ID, INBOX_VERSION } from '../packages/mistri/src/adapters/inbox/inbox.js';
import { provisionSqliteInbox } from '../packages/mistri/src/adapters/inbox/sqliteInbox.js';
import { RECORD_HISTORY_VERSION } from '../packages/mistri/src/adapters/history/recordHistory.js';
import { provisionSqliteRecordHistory } from '../packages/mistri/src/adapters/history/sqliteRecordHistory.js';

test('the message names the store, both versions and the way forward, and is silent when the version explains nothing', () => {
  const newer = layoutRefusal('The thing store', 5, 2)!;
  assert.match(newer, /^The thing store is at layout version 5, newer than the version 2 this build expects\./);
  assert.match(newer, /upgrade to open it/);
  assert.doesNotMatch(newer, /migrate stores up/);
  const older = layoutRefusal('The thing store', 1, 2)!;
  assert.match(older, /^The thing store is at layout version 1, older than the version 2 this build expects\./);
  assert.match(older, /Stop the server and run `mistri migrate stores up`/);
  assert.equal(layoutRefusal('The thing store', 2, 2), undefined, 'the expected version is a foreign layout, not a version difference');
  assert.equal(layoutRefusal('The thing store', null, 2), undefined);
  assert.equal(layoutRefusal('The thing store', 'x', 2), undefined);
  assert.equal(layoutRefusal('The thing store', '7', 2)?.includes('version 7'), true, 'PostgreSQL may hand a count back as text');
});

const stores = [
  {
    name: 'branding',
    label: 'The branding store',
    storeId: BRANDING_STORE_ID,
    meta: STORE_META_TABLE,
    version: BRANDING_VERSION,
    provision: provisionSqliteBranding,
  },
  {
    name: 'inbox',
    label: 'The notification store',
    storeId: INBOX_STORE_ID,
    meta: STORE_META_TABLE,
    version: INBOX_VERSION,
    provision: provisionSqliteInbox,
  },
  {
    name: 'record history',
    label: 'The record history store',
    storeId: 'record-history',
    meta: STORE_META_TABLE,
    version: RECORD_HISTORY_VERSION,
    provision: provisionSqliteRecordHistory,
  },
];

for (const store of stores) {
  test(`${store.name} on SQLite: a newer and an older layout each say so at open`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'mistri-layout-'));
    try {
      const path = join(dir, 'app.db');
      new DatabaseSync(path).close();
      store.provision(path);
      const setVersion = (version: number) => {
        const db = new DatabaseSync(path);
        // The table's own CHECK pins the version it was made for; a store of another version has another CHECK.
        if (store.storeId) {
          db.exec(
            `PRAGMA ignore_check_constraints = ON; UPDATE "${store.meta}" SET version = ${version} WHERE store_id = '${store.storeId}'`,
          );
        } else {
          db.exec(`PRAGMA ignore_check_constraints = ON; UPDATE "${store.meta}" SET version = ${version}`);
        }
        db.close();
      };
      setVersion(store.version + 1);
      assert.throws(
        () => store.provision(path),
        (error: Error) =>
          error.message.startsWith(`${store.label} is at layout version ${store.version + 1}, newer than the version ${store.version}`) &&
          /upgrade to open it/.test(error.message),
      );
      setVersion(store.version - 1);
      assert.throws(
        () => store.provision(path),
        (error: Error) =>
          error.message.startsWith(`${store.label} is at layout version ${store.version - 1}, older than the version ${store.version}`) &&
          /mistri migrate stores up/.test(error.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('every SQLite runtime store in STORES rejects newer and unreachable older store_meta versions', async () => {
  const [{ STORES, storeStatuses }, { openMigrationDb }, { PROVISION, scratch }] = await Promise.all([
    import('../packages/mistri/src/server/storeLayouts.js'),
    import('../packages/engine/src/server/migrate/database.js'),
    import('./support/storeLayouts.js'),
  ]);
  const multi = new Set(['command-events', 'event-delivery', 'jobs', 'workflows']);
  for (const layout of STORES) {
    const current = layout.current.sqlite;
    if (current === undefined) continue;
    const where = await scratch('sqlite', `refusal_${layout.id}`);
    try {
      await PROVISION[layout.id].sqlite!(where.url);
      const setVersion = (version: number) => {
        const db = new DatabaseSync(where.url);
        db.exec('PRAGMA ignore_check_constraints = ON');
        if (multi.has(layout.id)) {
          db.prepare(`UPDATE "${STORE_META_TABLE}" SET version = ? WHERE store_id = ? OR store_id LIKE ?`).run(
            version,
            layout.id,
            `${layout.id}:%`,
          );
        } else {
          db.prepare(`UPDATE "${STORE_META_TABLE}" SET version = ? WHERE store_id = ?`).run(version, layout.id);
        }
        db.close();
      };
      for (const [version, pattern] of [
        [current + 1, /newer than this mistri/],
        [0, /no upgrade from version 0/],
      ] as const) {
        setVersion(version);
        const migDb = await openMigrationDb(where.url, [], false);
        try {
          const status = (await storeStatuses(migDb, [layout]))[0]!;
          assert.equal(status.found, version, `${layout.id}: read skewed version ${version}`);
          assert.match(status.refused ?? '', pattern, `${layout.id}: refused skewed version ${version}`);
        } finally {
          await migDb.close();
        }
        if (layout.attest?.sqlite) {
          const ro = new DatabaseSync(where.url, { readOnly: true });
          try {
            assert.equal(await layout.attest.sqlite(ro), false, `${layout.id}: attest refuses skewed version ${version}`);
          } finally {
            ro.close();
          }
        }
      }
    } finally {
      await where.drop();
    }
  }
});
