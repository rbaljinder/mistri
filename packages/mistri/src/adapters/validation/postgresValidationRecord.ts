/**
 * The validation record on PostgreSQL: backed by the unified `mistri.store_meta`
 * and `mistri.app_setting` foundation tables, keeping the single-statement read
 * alongside the catalog digest.
 */
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { APP_SETTING_TABLE, ensurePostgresAppSettingTable, postgresAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { postgresCatalogDigestOf, postgresCatalogDigestStatement } from '@mistriwork/engine/adapters/postgresCatalogDigest.js';
import { SYSTEM_SCHEMAS } from '@mistriwork/engine/adapters/postgresCatalog.js';
import { withPostgresClient } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  ensurePostgresStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournal.js';
import { VALIDATION_RECORD_VERSION } from './validationRecord.js';

const VALIDATION_STORE_ID = 'validation-record';
const VALIDATION_NAMESPACE = 'validation_record';
const APP_SETTING = runtimeTable('postgres', APP_SETTING_TABLE);

/** Whether `mistri.store_meta` holds this version of `validation-record` and `mistri.app_setting` matches this build's exact layout. */
export async function postgresValidationRecordReady(client: PgQuery): Promise<boolean> {
  try {
    return (
      (await postgresAppSettingTableReady(client)) &&
      (await postgresStoreMetaReady(client, VALIDATION_STORE_ID, VALIDATION_RECORD_VERSION)) !== null
    );
  } catch {
    return false;
  }
}

async function provisionPostgresValidationRecord(client: PgQuery): Promise<boolean> {
  let provisioned = false;
  if ((await postgresStoreMetaRow(client, VALIDATION_STORE_ID)) === null) {
    await ensurePostgresAppSettingTable(client);
    await ensurePostgresStoreMeta(client, VALIDATION_STORE_ID, VALIDATION_RECORD_VERSION);
    provisioned = true;
  }
  if (!(await postgresValidationRecordReady(client)))
    throw new Refusal(
      layoutRefusal('The validation record', await postgresStoreMetaVersion(client, VALIDATION_STORE_ID), VALIDATION_RECORD_VERSION) ??
        'The validation record is not the layout this version expects.',
    );
  return provisioned;
}

/** Explicit maintenance for the store on its own, under the shared migration lock. */
export async function provisionPostgresValidationRecordAt(
  url: string,
): Promise<{ version: typeof VALIDATION_RECORD_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Validation record provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => ({
    version: VALIDATION_RECORD_VERSION,
    provisioned: await provisionPostgresValidationRecord(client),
  }));
}

/** One App and source's record, as the store holds it. */
export interface StoredValidation {
  readonly build: string;
  readonly declarations: string;
  readonly schema: string;
  readonly migration: string | null;
  /** The per-table checked set: each resource's declaration digest, as the start that wrote it validated it. */
  readonly tables: Readonly<Record<string, string>>;
  /** The stores the deployment's enrollment attested, by their id in the store list. */
  readonly stores: readonly string[];
  readonly mistri: string;
  readonly checkedAt: string;
}

const DIGEST = postgresCatalogDigestStatement(SYSTEM_SCHEMAS);

/* A row is read as the layout holds it; anything else is no record. */
function storedOf(valueJson: unknown, updatedAt: unknown): StoredValidation | undefined {
  if (typeof valueJson !== 'string' || typeof updatedAt !== 'string') return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(valueJson) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed.build !== 'string') return undefined;
  const tables = parsed.tables,
    stores = parsed.stores;
  if (!tables || typeof tables !== 'object' || Array.isArray(tables) || Object.values(tables).some((value) => typeof value !== 'string'))
    return undefined;
  if (!Array.isArray(stores) || stores.some((value) => typeof value !== 'string')) return undefined;
  if (typeof parsed.declarations !== 'string' || typeof parsed.schema !== 'string' || typeof parsed.mistri !== 'string') return undefined;
  return Object.freeze({
    build: parsed.build,
    declarations: parsed.declarations,
    schema: parsed.schema,
    migration: typeof parsed.migration === 'string' ? parsed.migration : null,
    tables: Object.freeze({ ...(tables as Record<string, string>) }),
    stores: Object.freeze([...(stores as string[])]),
    mistri: parsed.mistri,
    checkedAt: updatedAt,
  });
}

/**
 * The catalog digest and this App and source's record, in one statement. It
 * throws where the store is not there or cannot be read; the caller then
 * checks in full.
 */
export async function readPostgresValidationRecord(
  url: string,
  key: { readonly app: string; readonly source: string },
): Promise<{ digest: string; stored?: StoredValidation }> {
  return withPostgresClient(url, async (client) => {
    const result = await client.query(
      `SELECT d.fingerprint, r.value_json, r.updated_at
         FROM (${DIGEST}) d
         LEFT JOIN ${APP_SETTING} r
           ON r.namespace = $1 AND r.app = $2 AND r.tenant = '' AND r.owner = '' AND r.key = $3`,
      [VALIDATION_NAMESPACE, key.app, key.source],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    const stored = storedOf(row?.value_json, row?.updated_at);
    return { digest: postgresCatalogDigestOf(result), ...(stored ? { stored } : {}) };
  });
}

/** A platform-only source's catalog digest: what its part of the schema fingerprint is. */
export async function readPostgresCatalogDigest(url: string): Promise<string> {
  return withPostgresClient(url, async (client) => postgresCatalogDigestOf(await client.query(DIGEST)));
}

/** Keep what a start validated: one upsert keyed by App and source in `mistri.app_setting`. */
export async function writePostgresValidationRecord(
  url: string,
  key: { readonly app: string; readonly source: string },
  value: Omit<StoredValidation, 'migration' | 'checkedAt'>,
): Promise<void> {
  await withPostgresClient(url, async (client) => {
    const payload = JSON.stringify({
      build: value.build,
      declarations: value.declarations,
      schema: value.schema,
      tables: value.tables,
      stores: value.stores,
      mistri: value.mistri,
    });
    await client.query(
      `INSERT INTO ${APP_SETTING} (namespace, app, tenant, owner, key, value_json, revision, updated_at)
       SELECT $1, $2, '', '', $3,
              jsonb_set($4::jsonb, '{migration}', COALESCE(
                CASE WHEN to_regclass('__mistri_schema_history') IS NULL THEN 'null'::jsonb
                     ELSE to_jsonb((xpath('/row/v/text()', query_to_xml(
                       'SELECT version AS v FROM __mistri_schema_history WHERE success AND version IS NOT NULL ORDER BY installed_rank DESC LIMIT 1',
                       false, true, '')))[1]::text) END,
                'null'::jsonb))::text,
              1, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE
         SET value_json = EXCLUDED.value_json,
             revision = ${APP_SETTING}.revision + 1,
             updated_at = EXCLUDED.updated_at`,
      [VALIDATION_NAMESPACE, key.app, key.source, payload],
    );
  });
}
