/**
 * PostgreSQL control-plane routing directory (`mistri.shard_node`,
 * `mistri.shard_route`, and binding in `mistri.store_meta`).
 *
 * Lives in a dedicated PostgreSQL control-plane database (mirroring `auth.store`
 * and `suite-*`). Holds shard node registrations, tenant-to-shard placements,
 * account-to-tenant discovery indexes, custom-domain/subdomain host mappings,
 * and opt-in non-tenant lookup vindex entries in a unified typed `shard_route`
 * table. Emits `NOTIFY mistri_shard_topology` on mutations so every pod's
 * `CachedShardDirectory` invalidates immediately.
 */
import { sharedPgConnections, type PgConnectionManager, type PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { SMALL_STORE_POOL } from '@mistriwork/engine/adapters/connectionBudget.js';
import { ensurePostgresRuntimeSchema } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import { ensurePostgresStoreMeta, postgresStoreMetaReady, postgresStoreMetaRow } from '@mistriwork/engine/adapters/storeMeta.js';
import { runtimeTable } from '@mistriwork/engine/shared/runtimeTables.js';
import {
  createShardRouter,
  DEFAULT_SHARD_BUCKETS,
  isShardId,
  type ShardBucketRange,
  type ShardRouter,
  type ShardStatus,
  type ShardStrategy,
} from '@mistriwork/engine/shared/sharding.js';
import { listenForWake, type CommandEventListener } from '../events/postgresCommandEventWake.js';
import {
  SHARD_DIRECTORY_STORE_ID,
  SHARD_DIRECTORY_TABLES,
  SHARD_DIRECTORY_VERSION,
  SHARD_TOPOLOGY_CHANNEL,
  type DirectoryAccountTenant,
  type DirectoryHostEntry,
  type DirectoryLookupEntry,
  type DirectoryShardNode,
  type DirectoryTenantPlacement,
  type DirectoryTenantStatus,
  type ShardDirectory,
  type ShardDirectoryBinding,
  type TopologyChangeEvent,
} from './shardDirectory.js';

const q = (logical: string): string => runtimeTable('postgres', logical);

const NODE = q(SHARD_DIRECTORY_TABLES.node);
const ROUTE = q(SHARD_DIRECTORY_TABLES.route);

interface ShardDirectoryMeta {
  readonly app_id: string;
  readonly source_id: string;
  readonly store_id: string;
  readonly strategy: ShardStrategy;
  readonly buckets: number;
  readonly created_at: number;
}

function parseMeta(bindingJson: string | null): ShardDirectoryMeta | null {
  if (!bindingJson) return null;
  try {
    const parsed = JSON.parse(bindingJson) as Partial<ShardDirectoryMeta>;
    if (
      typeof parsed.app_id !== 'string' ||
      typeof parsed.source_id !== 'string' ||
      typeof parsed.store_id !== 'string' ||
      typeof parsed.strategy !== 'string' ||
      typeof parsed.buckets !== 'number'
    )
      return null;
    return parsed as ShardDirectoryMeta;
  } catch {
    return null;
  }
}

/** Provision the `mistri.shard_node`, `mistri.shard_route`, and `store_meta` control-plane directory idempotently on `url`. */
export async function provisionPostgresShardDirectory(
  url: string,
  binding: ShardDirectoryBinding,
): Promise<Readonly<{ version: number; provisioned: boolean }>> {
  const manager = sharedPgConnections(url, SMALL_STORE_POOL);
  try {
    return await manager.withWriteClient(async (client) => {
      await client.query('BEGIN');
      try {
        await ensurePostgresRuntimeSchema(client);
        await client.query(`
          CREATE TABLE IF NOT EXISTS ${NODE} (
            shard_id text COLLATE "C" PRIMARY KEY,
            label text NOT NULL,
            status text COLLATE "C" NOT NULL CHECK (status IN ('active', 'draining', 'read_only')),
            buckets_json text,
            weight double precision NOT NULL DEFAULT 1,
            updated_at bigint NOT NULL
          )
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS ${ROUTE} (
            kind text COLLATE "C" NOT NULL CHECK (kind IN ('tenant', 'account_tenant', 'host', 'lookup')),
            route_key text COLLATE "C" NOT NULL,
            sub_key text COLLATE "C" NOT NULL DEFAULT '',
            shard_id text COLLATE "C" NOT NULL REFERENCES ${NODE}(shard_id) ON DELETE RESTRICT,
            tenant_id text COLLATE "C",
            status text COLLATE "C" NOT NULL DEFAULT 'active',
            version integer NOT NULL DEFAULT 1,
            meta_json text,
            updated_at bigint NOT NULL DEFAULT 0,
            PRIMARY KEY (kind, route_key, sub_key)
          )
        `);
        await client.query(`
          CREATE INDEX IF NOT EXISTS shard_route_shard_idx ON ${ROUTE} (kind, shard_id, status)
        `);
        await client.query(`
          CREATE INDEX IF NOT EXISTS shard_route_tenant_idx ON ${ROUTE} (tenant_id) WHERE tenant_id IS NOT NULL
        `);
        const existing = await postgresStoreMetaRow(client, SHARD_DIRECTORY_STORE_ID);
        let provisioned = false;
        if (!existing) {
          const payload: ShardDirectoryMeta = {
            app_id: binding.appId,
            source_id: binding.sourceId,
            store_id: binding.storeId,
            strategy: binding.strategy ?? 'directory',
            buckets: binding.buckets ?? DEFAULT_SHARD_BUCKETS,
            created_at: Date.now(),
          };
          await ensurePostgresStoreMeta(client, SHARD_DIRECTORY_STORE_ID, SHARD_DIRECTORY_VERSION, {
            bindingJson: JSON.stringify(payload),
          });
          provisioned = true;
        } else {
          const parsed = parseMeta(existing.bindingJson);
          if (
            existing.version !== SHARD_DIRECTORY_VERSION ||
            !parsed ||
            parsed.app_id !== binding.appId ||
            parsed.source_id !== binding.sourceId ||
            parsed.store_id !== binding.storeId
          ) {
            throw new Error(`Shard directory at "${binding.storeId}" is bound to another application, source, or layout version.`);
          }
        }
        await client.query('COMMIT');
        return Object.freeze({ version: SHARD_DIRECTORY_VERSION, provisioned });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    });
  } finally {
    await manager.close();
  }
}

/** Check whether the `shard-directory` layout is present at the current version on `client`. */
export async function postgresShardDirectoryReady(client: PgQuery): Promise<boolean> {
  try {
    const row = await postgresStoreMetaReady(client, SHARD_DIRECTORY_STORE_ID, SHARD_DIRECTORY_VERSION);
    return parseMeta(row?.bindingJson ?? null) !== null;
  } catch (error) {
    const code = typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
    if (code === '42P01' || code === '3F000') return false;
    throw error;
  }
}

function parseNodeRow(row: Record<string, unknown>): DirectoryShardNode {
  const buckets =
    typeof row.buckets_json === 'string' && row.buckets_json ? (JSON.parse(row.buckets_json) as ShardBucketRange[]) : undefined;
  return Object.freeze({
    shardId: row.shard_id as string,
    label: row.label as string,
    status: row.status as ShardStatus,
    ...(buckets ? { buckets } : {}),
    weight: Number(row.weight),
    updatedAt: Number(row.updated_at),
  });
}

function parseTenantRow(row: Record<string, unknown>): DirectoryTenantPlacement {
  const meta = typeof row.meta_json === 'string' && row.meta_json ? (JSON.parse(row.meta_json) as { displayName?: string | null }) : {};
  return Object.freeze({
    tenantId: row.route_key as string,
    shardId: row.shard_id as string,
    status: row.status as DirectoryTenantStatus,
    displayName: meta.displayName ?? null,
    version: Number(row.version),
    updatedAt: Number(row.updated_at),
  });
}

function parseHostRow(row: Record<string, unknown>): DirectoryHostEntry {
  const meta = JSON.parse(String(row.meta_json)) as { app: string; kind: 'subdomain' | 'custom'; primary: boolean };
  return Object.freeze({
    host: row.route_key as string,
    tenantId: row.tenant_id as string,
    shardId: row.shard_id as string,
    app: meta.app,
    kind: meta.kind,
    status: row.status as 'active' | 'pending' | 'failed',
    primary: Boolean(meta.primary),
  });
}

/**
 * Open a PostgreSQL-backed `ShardDirectory` over `url`.
 *
 * Optionally attaches a `LISTEN mistri_shard_topology` client (on `listenUrl`
 * or `url`) so topology and placement updates invalidate every pod's cache
 * immediately.
 */
export async function openPostgresShardDirectory(
  url: string,
  options: {
    readonly listenUrl?: string;
    readonly listen?: boolean;
    readonly now?: () => number;
  } = {},
): Promise<ShardDirectory> {
  const manager: PgConnectionManager = sharedPgConnections(url, SMALL_STORE_POOL);
  const now = options.now ?? Date.now;
  const listeners = new Set<(event?: TopologyChangeEvent) => void>();
  let wakeListener: CommandEventListener | undefined;

  const parseNotifyEvent = (payload?: string): TopologyChangeEvent | undefined => {
    if (!payload) return undefined;
    if (payload.startsWith('lookup:')) {
      const rest = payload.slice('lookup:'.length);
      const sep = rest.indexOf('\0');
      if (sep > 0) return { kind: 'lookup', resource: rest.slice(0, sep), lookupKey: rest.slice(sep + 1) };
    }
    return undefined;
  };

  const fireListeners = (event?: TopologyChangeEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        /* Listener errors never fail directory operations. */
      }
    }
  };

  let strategy: ShardStrategy = 'directory';
  let buckets = DEFAULT_SHARD_BUCKETS;

  try {
    const meta = await manager.withReadClient(async (client) => {
      const row = await postgresStoreMetaReady(client, SHARD_DIRECTORY_STORE_ID, SHARD_DIRECTORY_VERSION);
      const parsed = parseMeta(row?.bindingJson ?? null);
      if (!parsed) {
        throw new Error(`Shard directory store is missing or not at version ${SHARD_DIRECTORY_VERSION}.`);
      }
      return parsed;
    });
    strategy = meta.strategy ?? 'directory';
    buckets = Number(meta.buckets) || DEFAULT_SHARD_BUCKETS;
  } catch (error) {
    await manager.close();
    throw error;
  }

  if (options.listen !== false) {
    const target = options.listenUrl ?? (manager.pooler === 'transaction' ? undefined : url);
    if (target) {
      try {
        wakeListener = await listenForWake(target, SHARD_TOPOLOGY_CHANNEL, (payload) => fireListeners(parseNotifyEvent(payload)));
      } catch {
        /* Behind a pooler without a direct listen URL, callers fall back to CachedShardDirectory TTL. */
      }
    }
  }

  const notifyInTx = async (client: PgQuery, payload = '') => {
    await client.query(`SELECT pg_notify('${SHARD_TOPOLOGY_CHANNEL}', $1)`, [payload]);
  };

  const listShards = async (): Promise<readonly DirectoryShardNode[]> => {
    const { rows } = await (
      await manager.read()
    ).query(`SELECT shard_id, label, status, buckets_json, weight, updated_at FROM ${NODE} ORDER BY shard_id COLLATE "C"`);
    return Object.freeze(rows.map((row) => parseNodeRow(row as Record<string, unknown>)));
  };

  return {
    listShards,

    async registerShard(node) {
      if (!isShardId(node.shardId)) throw new RangeError(`Invalid shard id "${node.shardId}".`);
      const updatedAt = now();
      const bucketsJson = node.buckets ? JSON.stringify(node.buckets) : null;
      await manager.withWriteClient(async (client) => {
        await client.query('BEGIN');
        try {
          await client.query(
            `INSERT INTO ${NODE} (shard_id, label, status, buckets_json, weight, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (shard_id) DO UPDATE
               SET label = EXCLUDED.label, status = EXCLUDED.status, buckets_json = EXCLUDED.buckets_json,
                   weight = EXCLUDED.weight, updated_at = EXCLUDED.updated_at`,
            [node.shardId, node.label, node.status, bucketsJson, node.weight, updatedAt],
          );
          await notifyInTx(client);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      fireListeners();
      return Object.freeze({ ...node, updatedAt });
    },

    async updateShardStatus(shardId, status) {
      const updatedAt = now();
      const changed = await manager.withWriteClient(async (client) => {
        await client.query('BEGIN');
        try {
          const res = await client.query(`UPDATE ${NODE} SET status = $2, updated_at = $3 WHERE shard_id = $1`, [
            shardId,
            status,
            updatedAt,
          ]);
          if (res.rowCount) await notifyInTx(client);
          await client.query('COMMIT');
          return Boolean(res.rowCount);
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      if (changed) fireListeners();
      return changed;
    },

    async pickShardForNewTenant() {
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT n.shard_id, n.weight,
                COUNT(r.route_key) FILTER (WHERE r.status <> 'closed')::int AS active_tenants
         FROM ${NODE} n
         LEFT JOIN ${ROUTE} r ON r.kind = 'tenant' AND r.shard_id = n.shard_id
         WHERE n.status = 'active' AND n.weight > 0
         GROUP BY n.shard_id, n.weight
         ORDER BY (COUNT(r.route_key) FILTER (WHERE r.status <> 'closed')::double precision / n.weight) ASC, n.shard_id COLLATE "C" ASC
         LIMIT 1`,
      );
      if (!rows.length) throw new Error('No active shard with positive placement weight is available for new tenants.');
      return (rows[0] as Record<string, unknown>).shard_id as string;
    },

    async getTenant(tenantId) {
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT route_key, shard_id, status, meta_json, version, updated_at FROM ${ROUTE}
         WHERE kind = 'tenant' AND route_key = $1 AND sub_key = ''`,
        [tenantId],
      );
      return rows.length ? parseTenantRow(rows[0] as Record<string, unknown>) : undefined;
    },

    async listTenants() {
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT route_key, shard_id, status, meta_json, version, updated_at FROM ${ROUTE}
         WHERE kind = 'tenant' AND sub_key = ''
         ORDER BY route_key COLLATE "C"`,
      );
      return Object.freeze(rows.map((row) => parseTenantRow(row as Record<string, unknown>)));
    },

    async shardForTenant(tenantId) {
      const { rows } = await (
        await manager.read()
      ).query(`SELECT shard_id FROM ${ROUTE} WHERE kind = 'tenant' AND route_key = $1 AND sub_key = ''`, [tenantId]);
      return rows.length ? ((rows[0] as Record<string, unknown>).shard_id as string) : undefined;
    },

    async placeTenant(input) {
      const updatedAt = now();
      const metaJson = input.displayName !== undefined ? JSON.stringify({ displayName: input.displayName }) : null;
      const placed = await manager.withWriteClient(async (client) => {
        await client.query('BEGIN');
        try {
          const { rows } = await client.query(
            `INSERT INTO ${ROUTE} AS r (kind, route_key, sub_key, shard_id, tenant_id, status, version, meta_json, updated_at)
             VALUES ('tenant', $1, '', $2, $1, $3, 1, $4, $5)
             ON CONFLICT (kind, route_key, sub_key) DO UPDATE
               SET status = EXCLUDED.status,
                   meta_json = COALESCE(EXCLUDED.meta_json, r.meta_json),
                   version = r.version + 1,
                   updated_at = EXCLUDED.updated_at
             WHERE r.shard_id = EXCLUDED.shard_id
             RETURNING route_key, shard_id, status, meta_json, version, updated_at`,
            [input.tenantId, input.shardId, input.status ?? 'active', metaJson, updatedAt],
          );
          if (!rows.length) {
            throw new Error(`Tenant "${input.tenantId}" is already placed on another shard.`);
          }
          await notifyInTx(client);
          await client.query('COMMIT');
          return parseTenantRow(rows[0] as Record<string, unknown>);
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      fireListeners();
      return placed;
    },

    async setTenantStatus(tenantId, status, expectedVersion) {
      const updatedAt = now();
      const updated = await manager.withWriteClient(async (client) => {
        await client.query('BEGIN');
        try {
          const { rows } = await client.query(
            expectedVersion !== undefined
              ? `UPDATE ${ROUTE}
                 SET status = $2, version = version + 1, updated_at = $3
                 WHERE kind = 'tenant' AND route_key = $1 AND sub_key = '' AND version = $4
                 RETURNING route_key, shard_id, status, meta_json, version, updated_at`
              : `UPDATE ${ROUTE}
                 SET status = $2, version = version + 1, updated_at = $3
                 WHERE kind = 'tenant' AND route_key = $1 AND sub_key = ''
                 RETURNING route_key, shard_id, status, meta_json, version, updated_at`,
            expectedVersion !== undefined ? [tenantId, status, updatedAt, expectedVersion] : [tenantId, status, updatedAt],
          );
          if (!rows.length && expectedVersion !== undefined) {
            const exists = await client.query(`SELECT version FROM ${ROUTE} WHERE kind = 'tenant' AND route_key = $1 AND sub_key = ''`, [
              tenantId,
            ]);
            if (exists.rows.length) {
              const err = new Error(
                `Shard placement version conflict for tenant "${tenantId}": expected v${expectedVersion}, found v${Number((exists.rows[0] as { version: number }).version)}.`,
              ) as Error & { code: string };
              err.code = 'version_conflict';
              throw err;
            }
          }
          if (rows.length) await notifyInTx(client);
          await client.query('COMMIT');
          return rows.length ? parseTenantRow(rows[0] as Record<string, unknown>) : undefined;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      if (updated) fireListeners();
      return updated;
    },

    async moveTenantPlacement(tenantId, targetShardId, status = 'active', expectedVersion) {
      const updatedAt = now();
      const moved = await manager.withWriteClient(async (client) => {
        await client.query('BEGIN');
        try {
          const { rows } = await client.query(
            expectedVersion !== undefined
              ? `UPDATE ${ROUTE}
                 SET shard_id = $2, status = $3, version = version + 1, updated_at = $4
                 WHERE kind = 'tenant' AND route_key = $1 AND sub_key = '' AND version = $5
                 RETURNING route_key, shard_id, status, meta_json, version, updated_at`
              : `UPDATE ${ROUTE}
                 SET shard_id = $2, status = $3, version = version + 1, updated_at = $4
                 WHERE kind = 'tenant' AND route_key = $1 AND sub_key = ''
                 RETURNING route_key, shard_id, status, meta_json, version, updated_at`,
            expectedVersion !== undefined
              ? [tenantId, targetShardId, status, updatedAt, expectedVersion]
              : [tenantId, targetShardId, status, updatedAt],
          );
          if (!rows.length) {
            if (expectedVersion !== undefined) {
              const exists = await client.query(`SELECT version FROM ${ROUTE} WHERE kind = 'tenant' AND route_key = $1 AND sub_key = ''`, [
                tenantId,
              ]);
              if (exists.rows.length) {
                const err = new Error(
                  `Shard placement version conflict for tenant "${tenantId}": expected v${expectedVersion}, found v${Number((exists.rows[0] as { version: number }).version)}.`,
                ) as Error & { code: string };
                err.code = 'version_conflict';
                throw err;
              }
            }
            throw new Error(`Unknown tenant "${tenantId}".`);
          }
          await client.query(`UPDATE ${ROUTE} SET shard_id = $2 WHERE tenant_id = $1 AND kind IN ('account_tenant', 'host', 'lookup')`, [
            tenantId,
            targetShardId,
          ]);
          await notifyInTx(client);
          await client.query('COMMIT');
          return parseTenantRow(rows[0] as Record<string, unknown>);
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      fireListeners();
      return moved;
    },

    async indexAccountTenant(entry: DirectoryAccountTenant) {
      await manager.withWriteClient(async (client) => {
        await client.query(
          `INSERT INTO ${ROUTE} (kind, route_key, sub_key, shard_id, tenant_id, status)
           VALUES ('account_tenant', $1, $2, $3, $2, $4)
           ON CONFLICT (kind, route_key, sub_key) DO UPDATE SET shard_id = EXCLUDED.shard_id, status = EXCLUDED.status`,
          [entry.accountId, entry.tenantId, entry.shardId, entry.status],
        );
      });
    },

    async removeAccountTenant(accountId, tenantId) {
      await manager.withWriteClient(async (client) => {
        await client.query(`DELETE FROM ${ROUTE} WHERE kind = 'account_tenant' AND route_key = $1 AND sub_key = $2`, [accountId, tenantId]);
      });
    },

    async tenantsForAccount(accountId) {
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT route_key AS account_id, sub_key AS tenant_id, shard_id, status FROM ${ROUTE}
         WHERE kind = 'account_tenant' AND route_key = $1 AND status = 'active'
         ORDER BY sub_key COLLATE "C"`,
        [accountId],
      );
      return Object.freeze(
        rows.map((row) => {
          const r = row as Record<string, unknown>;
          return Object.freeze({
            accountId: r.account_id as string,
            tenantId: r.tenant_id as string,
            shardId: r.shard_id as string,
            status: r.status as 'active' | 'revoked',
          });
        }),
      );
    },

    async upsertHost(entry) {
      const host = entry.host.toLowerCase();
      const metaJson = JSON.stringify({ app: entry.app, kind: entry.kind, primary: entry.primary });
      await manager.withWriteClient(async (client) => {
        await client.query('BEGIN');
        try {
          await client.query(
            `INSERT INTO ${ROUTE} (kind, route_key, sub_key, shard_id, tenant_id, status, meta_json)
             VALUES ('host', $1, '', $2, $3, $4, $5)
             ON CONFLICT (kind, route_key, sub_key) DO UPDATE
               SET shard_id = EXCLUDED.shard_id, tenant_id = EXCLUDED.tenant_id,
                   status = EXCLUDED.status, meta_json = EXCLUDED.meta_json`,
            [host, entry.shardId, entry.tenantId, entry.status, metaJson],
          );
          await notifyInTx(client);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      fireListeners();
    },

    async removeHost(host) {
      const removed = await manager.withWriteClient(async (client) => {
        await client.query('BEGIN');
        try {
          const res = await client.query(`DELETE FROM ${ROUTE} WHERE kind = 'host' AND route_key = $1 AND sub_key = ''`, [
            host.toLowerCase(),
          ]);
          if (res.rowCount) await notifyInTx(client);
          await client.query('COMMIT');
          return Boolean(res.rowCount);
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      if (removed) fireListeners();
      return removed;
    },

    async getHost(host) {
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT route_key, tenant_id, shard_id, status, meta_json FROM ${ROUTE}
         WHERE kind = 'host' AND route_key = $1 AND sub_key = ''`,
        [host.toLowerCase()],
      );
      return rows.length ? parseHostRow(rows[0] as Record<string, unknown>) : undefined;
    },

    async listHosts() {
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT route_key, tenant_id, shard_id, status, meta_json FROM ${ROUTE}
         WHERE kind = 'host' ORDER BY route_key COLLATE "C"`,
      );
      return Object.freeze(rows.map((row) => parseHostRow(row as Record<string, unknown>)));
    },

    async putLookup(entry: DirectoryLookupEntry) {
      const metaJson = JSON.stringify({ vbucket: entry.vbucket });
      const updated = await manager.withWriteClient(async (client) => {
        const { rows } = await client.query(
          `INSERT INTO ${ROUTE} (kind, route_key, sub_key, shard_id, tenant_id, status, meta_json)
           VALUES ('lookup', $1, $2, $3, $4, 'active', $5)
           ON CONFLICT (kind, route_key, sub_key) DO UPDATE
             SET shard_id = EXCLUDED.shard_id, tenant_id = COALESCE(EXCLUDED.tenant_id, ${ROUTE}.tenant_id), meta_json = EXCLUDED.meta_json
           RETURNING (xmax <> 0) AS updated`,
          [entry.resource, entry.lookupKey, entry.shardId, entry.tenantId ?? null, metaJson],
        );
        const wasUpdate = Boolean((rows[0] as { updated?: boolean } | undefined)?.updated);
        if (wasUpdate) await notifyInTx(client, `lookup:${entry.resource}\0${entry.lookupKey}`);
        return wasUpdate;
      });
      if (updated) fireListeners({ kind: 'lookup', resource: entry.resource, lookupKey: entry.lookupKey });
    },

    async getLookup(resource, lookupKey) {
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT route_key, sub_key, shard_id, tenant_id, meta_json FROM ${ROUTE}
         WHERE kind = 'lookup' AND route_key = $1 AND sub_key = $2`,
        [resource, lookupKey],
      );
      if (!rows.length) return undefined;
      const r = rows[0] as Record<string, unknown>;
      const meta = JSON.parse(String(r.meta_json)) as { vbucket: number };
      return Object.freeze({
        resource: r.route_key as string,
        lookupKey: r.sub_key as string,
        shardId: r.shard_id as string,
        vbucket: Number(meta.vbucket),
        ...(typeof r.tenant_id === 'string' ? { tenantId: r.tenant_id } : {}),
      });
    },

    async getLookups(resource, lookupKeys) {
      const out = new Map<string, DirectoryLookupEntry>();
      if (!lookupKeys.length) return out;
      const unique = [...new Set(lookupKeys)];
      const { rows } = await (
        await manager.read()
      ).query(
        `SELECT route_key, sub_key, shard_id, tenant_id, meta_json FROM ${ROUTE}
         WHERE kind = 'lookup' AND route_key = $1 AND sub_key = ANY($2::text[])`,
        [resource, unique],
      );
      for (const row of rows) {
        const r = row as Record<string, unknown>;
        const meta = JSON.parse(String(r.meta_json)) as { vbucket: number };
        const entry: DirectoryLookupEntry = Object.freeze({
          resource: r.route_key as string,
          lookupKey: r.sub_key as string,
          shardId: r.shard_id as string,
          vbucket: Number(meta.vbucket),
          ...(typeof r.tenant_id === 'string' ? { tenantId: r.tenant_id } : {}),
        });
        out.set(entry.lookupKey, entry);
      }
      return out;
    },

    async removeLookup(resource, lookupKey) {
      const deleted = await manager.withWriteClient(async (client) => {
        const res = await client.query(`DELETE FROM ${ROUTE} WHERE kind = 'lookup' AND route_key = $1 AND sub_key = $2`, [
          resource,
          lookupKey,
        ]);
        if (res.rowCount) await notifyInTx(client, `lookup:${resource}\0${lookupKey}`);
        return Boolean(res.rowCount);
      });
      if (deleted) fireListeners({ kind: 'lookup', resource, lookupKey });
      return deleted;
    },

    async router(): Promise<ShardRouter> {
      const nodes = await listShards();
      return createShardRouter({
        strategy,
        buckets,
        shards: nodes.map((node) => ({
          id: node.shardId,
          status: node.status,
          ...(node.buckets ? { buckets: node.buckets } : {}),
        })),
      });
    },

    onTopologyChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async close() {
      listeners.clear();
      await wakeListener?.close();
      await manager.close();
    },
  };
}
