/**
 * Tenant branding on SQLite: backed by the unified `store_meta`, `app_setting`,
 * and `app_blob` foundation tables, provisioned explicitly and attested on open.
 */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { APP_BLOB_TABLE, ensureSqliteAppBlobTable, sqliteAppBlobTableReady } from '@mistriwork/engine/adapters/appBlob.js';
import { APP_SETTING_TABLE, ensureSqliteAppSettingTable, sqliteAppSettingTableReady } from '@mistriwork/engine/adapters/appSetting.js';
import { layoutRefusal } from '@mistriwork/engine/adapters/layoutRefusal.js';
import {
  ensureSqliteStoreMeta,
  sqliteStoreMetaReady,
  sqliteStoreMetaRow,
  sqliteStoreMetaVersion,
} from '@mistriwork/engine/adapters/storeMeta.js';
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

const SETTING = `main."${APP_SETTING_TABLE}"`;
const BLOB = `main."${APP_BLOB_TABLE}"`;
const KEY = 'theme';

/** Whether `store_meta`, `app_setting`, and `app_blob` match this build's exact layout for `branding`. */
export function sqliteBrandingReady(db: DatabaseSync): boolean {
  try {
    return (
      sqliteAppSettingTableReady(db) &&
      sqliteAppBlobTableReady(db) &&
      sqliteStoreMetaReady(db, BRANDING_STORE_ID, BRANDING_VERSION) !== null
    );
  } catch {
    return false;
  }
}

function assertSqliteBranding(db: DatabaseSync): void {
  if (!sqliteBrandingReady(db))
    throw new BrandingUnavailable(layoutRefusal('The branding store', sqliteStoreMetaVersion(db, BRANDING_STORE_ID), BRANDING_VERSION));
}

/**
 * Explicit maintenance. Never run when an App opens: ensures `app_setting`, `app_blob`,
 * and `store_meta` hold `branding`; idempotent; refuses a foreign layout unchanged.
 */
export function provisionSqliteBranding(existingPath: string): {
  version: typeof BRANDING_VERSION;
  provisioned: boolean;
} {
  if (!statSync(existingPath).isFile()) throw new Refusal('Branding store provisioning requires an existing SQLite file.');
  const db = new DatabaseSync(existingPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      let provisioned = false;
      if (sqliteStoreMetaRow(db, BRANDING_STORE_ID) === null) {
        try {
          ensureSqliteAppSettingTable(db);
          ensureSqliteAppBlobTable(db);
          ensureSqliteStoreMeta(db, BRANDING_STORE_ID, BRANDING_VERSION);
        } catch {
          throw new BrandingUnavailable();
        }
        provisioned = true;
      }
      assertSqliteBranding(db);
      db.exec('COMMIT');
      return { version: BRANDING_VERSION, provisioned };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* Preserve the provisioning failure. */
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

/** One tenant's saved branding in one App, or null when it has saved none. */
export function readSqliteBranding(db: DatabaseSync, query: BrandingQuery, attested = false): StoredBranding | null {
  assertBrandingQuery(query);
  if (!attested) assertSqliteBranding(db);
  const row = db
    .prepare(
      `SELECT value_json, revision, updated_at FROM ${SETTING} WHERE namespace = ? AND app = ? AND tenant = ? AND owner = '' AND key = ?`,
    )
    .get(BRANDING_NAMESPACE, query.app, query.tenant, KEY) as { value_json: string; revision: number; updated_at: string } | undefined;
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
export function readSqliteBrandingLogo(db: DatabaseSync, query: BrandingLogoQuery, attested = false): StoredBrandingLogo | null {
  assertBrandingLogoQuery(query);
  if (!attested) assertSqliteBranding(db);
  const row = db
    .prepare(`SELECT content_type, bytes FROM ${BLOB} WHERE kind = ? AND app = ? AND tenant = '' AND id = ?`)
    .get(BRANDING_LOGO_KIND, query.app, query.hash) as { content_type: string; bytes: Uint8Array } | undefined;
  return row ? { type: row.content_type, bytes: new Uint8Array(row.bytes) } : null;
}

/**
 * A save, on the writer's own handle inside a transaction the caller owns:
 * the new logo, the value at the next revision, and the removal of this App's
 * logos no tenant's value names any more. Returns the new revision.
 */
export function writeSqliteBranding(db: DatabaseSync, write: BrandingWrite, attested = false): number {
  assertBrandingWrite(write);
  if (!attested) assertSqliteBranding(db);
  const putBlob = (blob: { hash: string; type: string; bytes: Uint8Array }) => {
    db.prepare(
      `INSERT OR IGNORE INTO ${BLOB} (kind, app, tenant, id, content_type, bytes, meta_json, created_at, expires_at) VALUES (?, ?, '', ?, ?, ?, NULL, ?, NULL)`,
    ).run(BRANDING_LOGO_KIND, write.app, blob.hash, blob.type, blob.bytes, write.at);
  };
  if (write.logo) putBlob(write.logo);
  if (write.darkLogo) putBlob(write.darkLogo);
  if (write.favicon) putBlob(write.favicon);

  const parsedValue = JSON.parse(write.value) as { favicon?: { hash?: string }; logoDark?: { hash?: string } };
  const iconHash = parsedValue.favicon?.hash ?? null;
  const darkHash = parsedValue.logoDark?.hash ?? null;
  const hasBlob = (hash: string) =>
    !!db.prepare(`SELECT 1 FROM ${BLOB} WHERE kind = ? AND app = ? AND tenant = '' AND id = ?`).get(BRANDING_LOGO_KIND, write.app, hash);

  if (iconHash && !hasBlob(iconHash)) throw new Refusal('Branding: the favicon the value names is not stored.');
  if (darkHash && !hasBlob(darkHash)) throw new Refusal('Branding: the dark logo the value names is not stored.');
  if (write.logoHash !== null && !hasBlob(write.logoHash)) throw new Refusal('Branding: the logo the value names is not stored.');

  const payload = JSON.stringify({
    value: write.value,
    logoHash: write.logoHash,
    darkHash,
    iconHash,
    by: write.by,
  });
  const saved = db
    .prepare(
      `INSERT INTO ${SETTING} (namespace, app, tenant, owner, key, value_json, revision, updated_at)
       VALUES (?, ?, ?, '', ?, ?, 1, ?)
       ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE
         SET value_json = excluded.value_json,
             revision = ${SETTING}.revision + 1,
             updated_at = excluded.updated_at
       RETURNING revision`,
    )
    .get(BRANDING_NAMESPACE, write.app, write.tenant, KEY, payload, write.at) as { revision: number };
  /* The next revision after the one expected, or somebody saved in between (or the row is gone): thrown inside the
     caller's transaction, which takes the write back. Judged here, under the row's lock, so two saves cannot both pass. */
  if (write.expected !== undefined && Number(saved.revision) !== write.expected + 1) throw new BrandingChanged();

  db.prepare(
    `DELETE FROM ${BLOB}
     WHERE kind = ? AND app = ? AND tenant = ''
       AND id NOT IN (SELECT json_extract(value_json, '$.logoHash') FROM ${SETTING} WHERE namespace = ? AND app = ? AND json_extract(value_json, '$.logoHash') IS NOT NULL)
       AND id NOT IN (SELECT json_extract(value_json, '$.darkHash') FROM ${SETTING} WHERE namespace = ? AND app = ? AND json_extract(value_json, '$.darkHash') IS NOT NULL)
       AND id NOT IN (SELECT json_extract(value_json, '$.iconHash') FROM ${SETTING} WHERE namespace = ? AND app = ? AND json_extract(value_json, '$.iconHash') IS NOT NULL)`,
  ).run(BRANDING_LOGO_KIND, write.app, BRANDING_NAMESPACE, write.app, BRANDING_NAMESPACE, write.app, BRANDING_NAMESPACE, write.app);
  return Number(saved.revision);
}
