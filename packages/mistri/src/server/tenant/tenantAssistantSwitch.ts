/**
 * Each tenant's assistant switch, its conversations at closure and its token
 * counts, as tenant administration reads and writes them: inside the
 * administration owner's own transaction (tenantAdministration.ts), on the
 * tenant source that holds the assistant store beside its records.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { ASSISTANT_TABLES } from '../../adapters/assistant/assistantStore.js';
import { ASSISTANT_FEATURE, TENANT_SWITCH_NAMESPACE, TENANT_SWITCH_TABLES } from '../../adapters/switch/tenantSwitch.js';
import { captureTenantData, denyTenant } from '@mistriwork/engine/server/evidence.js';
import type { AdministrationAssistantImage, AdministrationUsageRow } from '../../shared/tenantAdministration.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import { publish } from '../processBus.js';

/** Drop cached `/api/app` assistant-switch state across workers after a switch or tenant-closure commit. */
export function evictAssistantSwitch(
  app: string,
  intent: { readonly operation: string; readonly tenantId?: string; readonly status?: string },
): void {
  if (
    intent.tenantId &&
    (intent.operation === 'setTenantAssistant' || (intent.operation === 'setTenantStatus' && intent.status === 'closed'))
  )
    publish('tenant-assistant.evict', JSON.stringify([app, intent.tenantId]));
}

export interface AssistantSwitchStore {
  /** The tenant's switch (off and unconsented when never set), or null when the database holds no assistant store. */
  read(tenantId: string): Promise<AdministrationAssistantImage | null>;
  put(tenantId: string, image: AdministrationAssistantImage, at: string): Promise<void>;
  /** A closed tenant's conversations, their events and its switch. Its token counts stay: they are the bill. */
  forget(tenantId: string): Promise<void>;
  /** The named tenants' tokens by tenant and day from `since`, newest day first, at most `limit` rows. */
  usage(tenants: readonly string[], since: string, limit: number): Promise<AdministrationUsageRow[]>;
}

const { conversation, event, usage } = ASSISTANT_TABLES;
const switches = TENANT_SWITCH_TABLES.setting;

const image = (row: Record<string, unknown> | undefined): AdministrationAssistantImage => {
  if (!row) return { enabled: false, consent: '' };
  if (typeof row.value_json !== 'string') return denyTenant();
  let parsed: { enabled?: unknown; consent?: unknown };
  try {
    parsed = JSON.parse(row.value_json) as { enabled?: unknown; consent?: unknown };
  } catch {
    return denyTenant();
  }
  const enabled =
    typeof parsed.enabled === 'boolean'
      ? parsed.enabled
      : Number(parsed.enabled) === 1
        ? true
        : Number(parsed.enabled) === 0
          ? false
          : null;
  if (enabled === null || typeof parsed.consent !== 'string') return denyTenant();
  return captureTenantData({ enabled, consent: parsed.consent });
};

const rows = (found: Record<string, unknown>[]): AdministrationUsageRow[] =>
  found.map((row) => {
    const tokens = Number(row.tokens);
    if (typeof row.tenantId !== 'string' || typeof row.day !== 'string' || !Number.isSafeInteger(tokens)) return denyTenant();
    return { tenantId: row.tenantId, day: row.day, tokens };
  });

export function sqliteAssistantSwitch(db: DatabaseSync, app: string): AssistantSwitchStore {
  const present = () => !!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ? COLLATE BINARY`).get(conversation);
  return {
    async read(tenantId) {
      if (!present()) return null;
      return image(
        db
          .prepare(
            `SELECT value_json FROM main."${switches}" WHERE namespace = ? AND app = ? COLLATE BINARY AND tenant = ? COLLATE BINARY AND owner = '' AND key = ?`,
          )
          .get(TENANT_SWITCH_NAMESPACE, app, tenantId, ASSISTANT_FEATURE) as Record<string, unknown> | undefined,
      );
    },
    async put(tenantId, value, at) {
      if (!present()) return denyTenant();
      const payload = JSON.stringify({ enabled: value.enabled, consent: value.consent });
      db.prepare(
        `INSERT INTO main."${switches}" (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES (?, ?, ?, '', ?, ?, 1, ?)
        ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, revision = revision + 1, updated_at = excluded.updated_at`,
      ).run(TENANT_SWITCH_NAMESPACE, app, tenantId, ASSISTANT_FEATURE, payload, at);
    },
    async forget(tenantId) {
      if (!present()) return;
      db.prepare(
        `DELETE FROM main."${event}" WHERE conversation IN
        (SELECT id FROM main."${conversation}" WHERE app = ? COLLATE BINARY AND tenant = ? COLLATE BINARY)`,
      ).run(app, tenantId);
      db.prepare(`DELETE FROM main."${conversation}" WHERE app = ? COLLATE BINARY AND tenant = ? COLLATE BINARY`).run(app, tenantId);
      db.prepare(
        `DELETE FROM main."${switches}" WHERE namespace = ? AND app = ? COLLATE BINARY AND tenant = ? COLLATE BINARY AND owner = '' AND key = ?`,
      ).run(TENANT_SWITCH_NAMESPACE, app, tenantId, ASSISTANT_FEATURE);
    },
    async usage(tenants, since, limit) {
      if (!present()) return [];
      return rows(
        db
          .prepare(
            `SELECT tenant AS tenantId, day, SUM(tokens) AS tokens FROM main."${usage}"
          WHERE kind = 'assistant' AND app = ? COLLATE BINARY AND tenant IN (SELECT value FROM json_each(?)) AND day >= ?
          GROUP BY tenant, day ORDER BY day DESC, tenant LIMIT ?`,
          )
          .all(app, JSON.stringify(tenants), since, limit) as Record<string, unknown>[],
      );
    },
  };
}

export function postgresAssistantSwitch(client: PgQuery, app: string): AssistantSwitchStore {
  const present = async () =>
    (await client.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [runtimeTable('postgres', conversation)])).rows[0]?.present ===
    true;
  const pgSwitches = runtimeTable('postgres', switches);
  return {
    async read(tenantId) {
      if (!(await present())) return null;
      return image(
        (
          await client.query(
            `SELECT value_json FROM ${pgSwitches} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = '' AND key = $4 FOR UPDATE`,
            [TENANT_SWITCH_NAMESPACE, app, tenantId, ASSISTANT_FEATURE],
          )
        ).rows[0],
      );
    },
    async put(tenantId, value, at) {
      if (!(await present())) return denyTenant();
      const payload = JSON.stringify({ enabled: value.enabled, consent: value.consent });
      await client.query(
        `INSERT INTO ${pgSwitches} AS s (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES ($1, $2, $3, '', $4, $5, 1, $6)
        ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, revision = s.revision + 1, updated_at = excluded.updated_at`,
        [TENANT_SWITCH_NAMESPACE, app, tenantId, ASSISTANT_FEATURE, payload, at],
      );
    },
    async forget(tenantId) {
      if (!(await present())) return;
      await client.query(
        `DELETE FROM ${runtimeTable('postgres', event)} WHERE conversation IN (SELECT id FROM ${runtimeTable('postgres', conversation)} WHERE app = $1 AND tenant = $2)`,
        [app, tenantId],
      );
      await client.query(`DELETE FROM ${runtimeTable('postgres', conversation)} WHERE app = $1 AND tenant = $2`, [app, tenantId]);
      await client.query(`DELETE FROM ${pgSwitches} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = '' AND key = $4`, [
        TENANT_SWITCH_NAMESPACE,
        app,
        tenantId,
        ASSISTANT_FEATURE,
      ]);
    },
    async usage(tenants, since, limit) {
      if (!(await present())) return [];
      return rows(
        (
          await client.query(
            `SELECT tenant AS "tenantId", day, SUM(tokens)::float8 AS tokens FROM ${runtimeTable('postgres', usage)}
            WHERE kind = 'assistant' AND app = $1 AND tenant = ANY($2::text[]) AND day >= $3 GROUP BY tenant, day ORDER BY day DESC, tenant LIMIT $4`,
            [app, [...tenants], since, limit],
          )
        ).rows,
      );
    },
  };
}
