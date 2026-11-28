/**
 * Each tenant's decision switches (one per model provider), their records at
 * closure and their usage, as tenant administration reads and writes them.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { DECISION_TABLES } from '../../adapters/decide/decisionStore.js';
import {
  DECIDE_FEATURES,
  TENANT_SWITCH_NAMESPACE,
  TENANT_SWITCH_TABLES,
  decideFeature,
  providerOf,
} from '../../adapters/switch/tenantSwitch.js';
import { denyTenant } from '@mistriwork/engine/server/evidence.js';
import type { AdministrationDecisionSwitch, AdministrationDecisionUsageRow } from '../../shared/tenantAdministration.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';

export interface DecisionSwitchStore {
  /** One switch per named provider, in the order given (off and unconsented when never set), or null when the database holds no decision store. */
  read(tenantId: string, providers: readonly string[]): Promise<AdministrationDecisionSwitch[] | null>;
  put(tenantId: string, value: AdministrationDecisionSwitch, at: string): Promise<void>;
  /** A closed tenant's decision records and its switches. Its usage stays: it is the bill. */
  forget(tenantId: string): Promise<void>;
  /** The named tenants' decision usage by tenant and day from `since`, newest day first, at most `limit` rows. */
  usage(tenants: readonly string[], since: string, limit: number): Promise<AdministrationDecisionUsageRow[]>;
}

const { record, usage } = DECISION_TABLES;
const switches = TENANT_SWITCH_TABLES.setting;

const switchesOf = (found: Record<string, unknown>[], providers: readonly string[]): AdministrationDecisionSwitch[] => {
  const stored = new Map<string, AdministrationDecisionSwitch>();
  for (const row of found) {
    if (typeof row.key !== 'string' || !row.key.startsWith('decide:') || typeof row.value_json !== 'string') return denyTenant();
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
    const provider = providerOf(row.key);
    stored.set(provider, {
      provider,
      enabled,
      consent: parsed.consent,
    });
  }
  return providers.map((provider) => stored.get(provider) ?? { provider, enabled: false, consent: '' });
};

const rows = (found: Record<string, unknown>[]): AdministrationDecisionUsageRow[] =>
  found.map((row) => {
    const calls = Number(row.calls);
    const units = Number(row.units);
    const costMicros = Number(row.costMicros);
    if (
      typeof row.tenantId !== 'string' ||
      typeof row.day !== 'string' ||
      !Number.isSafeInteger(calls) ||
      !Number.isSafeInteger(units) ||
      !Number.isSafeInteger(costMicros)
    )
      return denyTenant();
    return { tenantId: row.tenantId, day: row.day, calls, units, costMicros };
  });

export function sqliteDecisionSwitch(db: DatabaseSync, app: string): DecisionSwitchStore {
  const present = () => !!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ? COLLATE BINARY`).get(record);
  return {
    async read(tenantId, providers) {
      if (!present()) return null;
      return switchesOf(
        db
          .prepare(
            `SELECT key, value_json FROM main."${switches}" WHERE namespace = ? AND app = ? COLLATE BINARY AND tenant = ? COLLATE BINARY AND owner = '' AND key LIKE ?`,
          )
          .all(TENANT_SWITCH_NAMESPACE, app, tenantId, DECIDE_FEATURES) as Record<string, unknown>[],
        providers,
      );
    },
    async put(tenantId, value, at) {
      if (!present()) return denyTenant();
      const payload = JSON.stringify({ enabled: value.enabled, consent: value.consent });
      db.prepare(
        `INSERT INTO main."${switches}" (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES (?, ?, ?, '', ?, ?, 1, ?)
        ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, revision = revision + 1, updated_at = excluded.updated_at`,
      ).run(TENANT_SWITCH_NAMESPACE, app, tenantId, decideFeature(value.provider), payload, at);
    },
    async forget(tenantId) {
      if (!present()) return;
      db.prepare(`DELETE FROM main."${record}" WHERE app = ? COLLATE BINARY AND tenant = ? COLLATE BINARY`).run(app, tenantId);
      db.prepare(
        `DELETE FROM main."${switches}" WHERE namespace = ? AND app = ? COLLATE BINARY AND tenant = ? COLLATE BINARY AND owner = '' AND key LIKE ?`,
      ).run(TENANT_SWITCH_NAMESPACE, app, tenantId, DECIDE_FEATURES);
    },
    async usage(tenants, since, limit) {
      if (!present()) return [];
      return rows(
        db
          .prepare(
            `SELECT tenant AS tenantId, day, SUM(calls) AS calls, SUM(units) AS units, SUM(cost_micros) AS costMicros
          FROM main."${usage}"
          WHERE kind = 'decision' AND app = ? COLLATE BINARY AND tenant IN (SELECT value FROM json_each(?)) AND day >= ?
          GROUP BY tenant, day ORDER BY day DESC, tenant LIMIT ?`,
          )
          .all(app, JSON.stringify(tenants), since, limit) as Record<string, unknown>[],
      );
    },
  };
}

export function postgresDecisionSwitch(client: PgQuery, app: string): DecisionSwitchStore {
  const present = async () =>
    (await client.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [runtimeTable('postgres', record)])).rows[0]?.present === true;
  const pgSwitches = runtimeTable('postgres', switches);
  return {
    async read(tenantId, providers) {
      if (!(await present())) return null;
      return switchesOf(
        (
          await client.query(
            `SELECT key, value_json FROM ${pgSwitches} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = '' AND key LIKE $4 FOR UPDATE`,
            [TENANT_SWITCH_NAMESPACE, app, tenantId, DECIDE_FEATURES],
          )
        ).rows,
        providers,
      );
    },
    async put(tenantId, value, at) {
      if (!(await present())) return denyTenant();
      const payload = JSON.stringify({ enabled: value.enabled, consent: value.consent });
      await client.query(
        `INSERT INTO ${pgSwitches} AS s (namespace, app, tenant, owner, key, value_json, revision, updated_at) VALUES ($1, $2, $3, '', $4, $5, 1, $6)
        ON CONFLICT (namespace, app, tenant, owner, key) DO UPDATE SET value_json = excluded.value_json, revision = s.revision + 1, updated_at = excluded.updated_at`,
        [TENANT_SWITCH_NAMESPACE, app, tenantId, decideFeature(value.provider), payload, at],
      );
    },
    async forget(tenantId) {
      if (!(await present())) return;
      await client.query(`DELETE FROM ${runtimeTable('postgres', record)} WHERE app = $1 AND tenant = $2`, [app, tenantId]);
      await client.query(`DELETE FROM ${pgSwitches} WHERE namespace = $1 AND app = $2 AND tenant = $3 AND owner = '' AND key LIKE $4`, [
        TENANT_SWITCH_NAMESPACE,
        app,
        tenantId,
        DECIDE_FEATURES,
      ]);
    },
    async usage(tenants, since, limit) {
      if (!(await present())) return [];
      return rows(
        (
          await client.query(
            `SELECT tenant AS "tenantId", day, SUM(calls)::float8 AS calls, SUM(units)::float8 AS units, SUM(cost_micros)::float8 AS "costMicros"
            FROM ${runtimeTable('postgres', usage)}
            WHERE kind = 'decision' AND app = $1 AND tenant = ANY($2::text[]) AND day >= $3 GROUP BY tenant, day ORDER BY day DESC, tenant LIMIT $4`,
            [app, [...tenants], since, limit],
          )
        ).rows,
      );
    },
  };
}
