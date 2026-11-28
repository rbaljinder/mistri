/**
 * The tenant switch on PostgreSQL: backed by the unified `mistri.store_meta`
 * and `mistri.app_setting` foundation tables, shared by the assistant and decision stores.
 */
import { ensurePostgresAppSettingTable, postgresAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  ensurePostgresStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournal.js';
import { TENANT_SWITCH_STORE_ID, TENANT_SWITCH_VERSION } from './tenantSwitch.js';

/** Whether `mistri.store_meta` holds this version of `tenant-switch` and `mistri.app_setting` matches this build's exact layout. */
export async function postgresTenantSwitchReady(client: PgQuery): Promise<boolean> {
  try {
    return (
      (await postgresAppSettingTableReady(client)) &&
      (await postgresStoreMetaReady(client, TENANT_SWITCH_STORE_ID, TENANT_SWITCH_VERSION)) !== null
    );
  } catch {
    return false;
  }
}

/**
 * Inside the caller's maintenance transaction: ensures `app_setting` and `store_meta` hold `tenant-switch`.
 * Returns whether this call made it.
 */
export async function provisionPostgresTenantSwitch(client: PgQuery): Promise<boolean> {
  let provisioned = false;
  if ((await postgresStoreMetaRow(client, TENANT_SWITCH_STORE_ID)) === null) {
    await ensurePostgresAppSettingTable(client);
    await ensurePostgresStoreMeta(client, TENANT_SWITCH_STORE_ID, TENANT_SWITCH_VERSION);
    provisioned = true;
  }
  if (!(await postgresTenantSwitchReady(client)))
    throw new Refusal(
      layoutRefusal('The tenant switch store', await postgresStoreMetaVersion(client, TENANT_SWITCH_STORE_ID), TENANT_SWITCH_VERSION) ??
        'The tenant switch store is not the layout this version expects.',
    );
  return provisioned;
}

/** Explicit maintenance for the store on its own, under the shared migration lock. */
export async function provisionPostgresTenantSwitchAt(
  url: string,
): Promise<{ version: typeof TENANT_SWITCH_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Tenant switch store provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => ({
    version: TENANT_SWITCH_VERSION,
    provisioned: await provisionPostgresTenantSwitch(client),
  }));
}
