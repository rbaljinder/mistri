/**
 * The preferences store on PostgreSQL: backed by the unified `mistri.store_meta`
 * and `mistri.app_setting` foundation tables, provisioned explicitly and attested on open.
 */
import { RUNTIME_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { ensurePostgresAppSettingTable, postgresAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { sharedPgConnections, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  ensurePostgresStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournal.js';
import {
  PREFERENCES_STORE_ID,
  PREFERENCES_VERSION,
  PreferencesUnavailable,
  createPreferencesStore,
  type Db,
  type PreferencesStore,
  type Row,
} from './preferences.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

const q = (name: string) => runtimeTable('postgres', name);

/** Whether `mistri.store_meta` holds this version of `preferences` and `mistri.app_setting` matches this build's exact layout. */
export async function postgresPreferencesReady(client: PgQuery): Promise<boolean> {
  try {
    return (
      (await postgresAppSettingTableReady(client)) &&
      (await postgresStoreMetaReady(client, PREFERENCES_STORE_ID, PREFERENCES_VERSION)) !== null
    );
  } catch {
    return false;
  }
}

/** Explicit maintenance, under the shared migration lock: ensures `app_setting` and `store_meta` hold `preferences`. */
export async function provisionPostgresPreferences(url: string): Promise<{ version: typeof PREFERENCES_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Preferences store provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => {
    let provisioned = false;
    if ((await postgresStoreMetaRow(client, PREFERENCES_STORE_ID)) === null) {
      await ensurePostgresAppSettingTable(client);
      await ensurePostgresStoreMeta(client, PREFERENCES_STORE_ID, PREFERENCES_VERSION);
      provisioned = true;
    }
    if (!(await postgresPreferencesReady(client)))
      throw new PreferencesUnavailable(
        layoutRefusal('The preferences store', await postgresStoreMetaVersion(client, PREFERENCES_STORE_ID), PREFERENCES_VERSION),
      );
    return { version: PREFERENCES_VERSION, provisioned };
  });
}

/** `?` placeholders, numbered. The statements carry no `?` in a literal. */
const numbered = (sql: string) => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};

/** The store over the server stores' shared pool; opening attests, and a store that cannot be is not returned. */
export async function openPostgresPreferences(url: string): Promise<PreferencesStore> {
  const connections = sharedPgConnections(url, RUNTIME_STORE_POOL);
  const ready = await connections.withWriteClient((client) => postgresPreferencesReady(client)).catch(() => false);
  if (!ready) {
    const message = await connections
      .withWriteClient(async (client) =>
        layoutRefusal('The preferences store', await postgresStoreMetaVersion(client, PREFERENCES_STORE_ID), PREFERENCES_VERSION),
      )
      .catch(() => undefined);
    await connections.close();
    throw new PreferencesUnavailable(message);
  }
  const transaction = <T>(work: (db: Db) => Promise<T>): Promise<T> =>
    connections.withWriteClient(async (client) => {
      const driver: Db = {
        all: async (sql, ...params) => (await client.query(numbered(sql), params)).rows as Row[],
        run: async (sql, ...params) => (await client.query(numbered(sql), params)).rowCount ?? 0,
      };
      await client.query('BEGIN');
      try {
        const result = await work(driver);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  const read = <T>(work: (db: Db) => Promise<T>): Promise<T> =>
    connections.withReadClient((client) =>
      work({
        all: async (sql, ...params) => (await client.query(numbered(sql), params)).rows as Row[],
        run: async () => {
          throw new Error('Preferences store read client cannot execute writes.');
        },
      }),
    );
  return createPreferencesStore(transaction, q, () => connections.close(), read);
}
