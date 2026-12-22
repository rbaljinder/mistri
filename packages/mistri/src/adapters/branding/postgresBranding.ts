/**
 * Tenant branding on PostgreSQL: backed by the unified `mistri.store_meta`,
 * `mistri.app_setting`, and `mistri.app_blob` foundation tables.
 */
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { APP_BLOB_TABLE, ensurePostgresAppBlobTable, postgresAppBlobTableReady } from '@mistriwork/engine/adapters/appBlob.js';
import { APP_SETTING_TABLE, ensurePostgresAppSettingTable, postgresAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import {
  ensurePostgresStoreMeta,
  postgresStoreMetaReady,
  postgresStoreMetaRow,
  postgresStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { withPostgresMaintenanceTransaction } from '../commands/postgresCommandJournal.js';
import {
  BRANDING_LOGO_KIND,
  BRANDING_NAMESPACE,
  BRANDING_STORE_ID,
  BRANDING_VERSION,
  BrandingChanged,
  BrandingUnavailable,
  assertBrandingLogoQuery,
  assertBrandingQuery,
  assertBrandingWrite,
  type BrandingLogoQuery,
  type BrandingQuery,
  type BrandingWrite,
  type StoredBranding,
  type StoredBrandingLogo,
} from './branding.js';

const SETTING = runtimeTable('postgres', APP_SETTING_TABLE);
const BLOB = runtimeTable('postgres', APP_BLOB_TABLE);
const KEY = 'theme';

const layoutMessage = async (client: PgQuery) =>
  layoutRefusal('The branding store', await postgresStoreMetaVersion(client, BRANDING_STORE_ID), BRANDING_VERSION);

/** Whether `mistri.store_meta`, `mistri.app_setting`, and `mistri.app_blob` match this build's exact layout for `branding`. */
export async function postgresBrandingReady(client: PgQuery): Promise<boolean> {
  try {
    return (
      (await postgresAppSettingTableReady(client)) &&
      (await postgresAppBlobTableReady(client)) &&
      (await postgresStoreMetaReady(client, BRANDING_STORE_ID, BRANDING_VERSION)) !== null
    );
  } catch {
    return false;
  }
}

/** Explicit maintenance, under the shared migration lock: ensures `app_setting`, `app_blob`, and `store_meta` hold `branding`. */
export async function provisionPostgresBranding(url: string): Promise<{ version: typeof BRANDING_VERSION; provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url))
    throw new Refusal('Branding store provisioning requires a postgres:// URL.');
  return withPostgresMaintenanceTransaction(url, async (client) => {
    let provisioned = false;
    if ((await postgresStoreMetaRow(client, BRANDING_STORE_ID)) === null) {
      try {
        await ensurePostgresAppSettingTable(client);
        await ensurePostgresAppBlobTable(client);
        await ensurePostgresStoreMeta(client, BRANDING_STORE_ID, BRANDING_VERSION);
      } catch {
        throw new BrandingUnavailable(await layoutMessage(client));
      }
      provisioned = true;
    }
    if (!(await postgresBrandingReady(client))) throw new BrandingUnavailable(await layoutMessage(client));
    return { version: BRANDING_VERSION, provisioned };
  });
}

/** One tenant's saved branding in one App, or null when it has saved none. */
export async function readPostgresBranding(client: PgQuery, query: BrandingQuery, attested = false): Promise<StoredBranding | null> {
  assertBrandingQuery(query);
  if (!attested && !(await postgresBrandingReady(client))) throw new BrandingUnavailable(await layoutMessage(client));
  const row = (
    await client.query(
      `SELECT value_json, revision, updated_at FROM ${SETTING} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = '' AND key = $4`,
      [BRANDING_NAMESPACE, query.app, query.tenant, KEY],
    )
  ).rows[0] as { value_json: string; revision: number; updated_at: string } | undefined;
  if (!row) return null;
  const parsed = JSON.parse(row.value_json) as { value: string; by: string };
  return {
    value: String(parsed.value),
    revision: Number(row.revision),
    by: String(parsed.by),
    at: String(row.updated_at),
  };
}

/** A logo by the hash of its bytes. */
export async function readPostgresBrandingLogo(
  client: PgQuery,
  query: BrandingLogoQuery,
  attested = false,
): Promise<StoredBrandingLogo | null> {
  assertBrandingLogoQuery(query);
  if (!attested && !(await postgresBrandingReady(client))) throw new BrandingUnavailable(await layoutMessage(client));
  const row = (
    await client.query(`SELECT content_type, bytes FROM ${BLOB} WHERE kind = $1 AND app = $2 AND tenant = '' AND id = $3`, [
      BRANDING_LOGO_KIND,
      query.app,
      query.hash,
    ])
  ).rows[0] as { content_type: string; bytes: Uint8Array } | undefined;
  return row ? { type: row.content_type, bytes: new Uint8Array(row.bytes) } : null;
}

/**
 * A save, on a writer's client inside a transaction the caller owns: the new
 * logo, the value at the next revision, and the removal of this App's logos
 * no tenant's value names any more. Returns the new revision.
 */
export async function writePostgresBranding(client: PgQuery, write: BrandingWrite, attested = false): Promise<number> {
  assertBrandingWrite(write);
  if (!attested && !(await postgresBrandingReady(client))) throw new BrandingUnavailable(await layoutMessage(client));
  const putBlob = async (blob: { hash: string; type: string; bytes: Uint8Array }) => {
    await client.query(
      `INSERT INTO ${BLOB} (kind, app, tenant, id, content_type, bytes, meta_json, created_at, expires_at)
       VALUES ($1, $2, '', $3, $4, $5, NULL, $6, NULL)
       ON CONFLICT (kind, app, tenant, id) DO NOTHING`,
      [BRANDING_LOGO_KIND, write.app, blob.hash, blob.type, Buffer.from(blob.bytes), write.at],
    );
  };
  if (write.logo) await putBlob(write.logo);
  if (write.darkLogo) await putBlob(write.darkLogo);
  if (write.favicon) await putBlob(write.favicon);

  const parsedValue = JSON.parse(write.value) as { favicon?: { hash?: string }; logoDark?: { hash?: string } };
  const iconHash = parsedValue.favicon?.hash ?? null;
  const darkHash = parsedValue.logoDark?.hash ?? null;
  const hasBlob = async (hash: string) =>
    (
      await client.query(`SELECT 1 FROM ${BLOB} WHERE kind = $1 AND app = $2 AND tenant = '' AND id = $3`, [
        BRANDING_LOGO_KIND,
        write.app,
        hash,
      ])
    ).rows.length > 0;

  if (iconHash && !(await hasBlob(iconHash))) throw new Refusal('Branding: the favicon the value names is not stored.');
  if (darkHash && !(await hasBlob(darkHash))) throw new Refusal('Branding: the dark logo the value names is not stored.');
  if (write.logoHash !== null && !(await hasBlob(write.logoHash))) throw new Refusal('Branding: the logo the value names is not stored.');

  const payload = JSON.stringify({
    value: write.value,
    logoHash: write.logoHash,
    darkHash,
    iconHash,
    by: write.by,
  });
  const saved = await client.query(
    `INSERT INTO ${SETTING} (namespace, app, tenant, owner, key, value_json, revision, updated_at)
     VALUES ($1, $2, $3, '', $4, $5, 1, $6)
     ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE
       SET value_json = EXCLUDED.value_json,
           revision = ${SETTING}.revision + 1,
           updated_at = EXCLUDED.updated_at
     RETURNING revision`,
    [BRANDING_NAMESPACE, write.app, write.tenant, KEY, payload, write.at],
  );
  /* The next revision after the one expected, or somebody saved in between (or the row is gone): thrown inside the
     caller's transaction, which takes the write back. Judged here, under the row's lock, so two saves cannot both pass. */
  if (write.expected !== undefined && Number(saved.rows[0].revision) !== write.expected + 1) throw new BrandingChanged();

  await client.query(
    `DELETE FROM ${BLOB}
     WHERE kind = $1 AND app = $2 AND tenant = ''
       AND id NOT IN (SELECT value_json::json->>'logoHash' FROM ${SETTING} WHERE namespace = $3 AND app = $2 AND value_json::json->>'logoHash' IS NOT NULL)
       AND id NOT IN (SELECT value_json::json->>'darkHash' FROM ${SETTING} WHERE namespace = $3 AND app = $2 AND value_json::json->>'darkHash' IS NOT NULL)
       AND id NOT IN (SELECT value_json::json->>'iconHash' FROM ${SETTING} WHERE namespace = $3 AND app = $2 AND value_json::json->>'iconHash' IS NOT NULL)`,
    [BRANDING_LOGO_KIND, write.app, BRANDING_NAMESPACE],
  );
  return Number(saved.rows[0].revision);
}
