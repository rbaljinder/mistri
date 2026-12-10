/**
 * PostgreSQL-backed self-serve tenant webhook endpoint registry matching the
 * exact contract of SQLite `createTenantWebhookRegistry` (`tenantWebhookRegistry.ts`):
 *
 * - Per-tenant endpoint CRUD (`register`, `list`, `update`, `remove`)
 * - Dual-secret rotation with configurable grace window (`rotateSecret`)
 * - SSRF validation & DNS-rebinding protection via Mistri's core egress
 *   (`@mistriwork/engine/adapters/http/egress.js` & `networkPolicy.js`)
 * - Append-only delivery log & safe replay (`dispatch`, `listDeliveries`, `replayDelivery`)
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_POLICY,
  HttpSourceError,
  request as egressRequest,
  type EgressPolicy,
  type Resolver,
} from '@mistriwork/engine/adapters/http/egress.js';
import { refusedLiteral } from '@mistriwork/engine/adapters/net/networkPolicy.js';
import { withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { RUNTIME_SCHEMA, runtimeRelation } from '@mistriwork/engine/shared/runtimeTables.js';
import { signTenantWebhookPayload, type TenantWebhookDelivery, type TenantWebhookEndpoint } from './tenantWebhookRegistry.js';

const TENANT_WEBHOOK_SCHEMA_VERSION = 1 as const;

export const POSTGRES_TENANT_WEBHOOK_TABLES = Object.freeze({
  endpoints: runtimeRelation('postgres', '__mistri_tenant_webhooks').relname,
  deliveries: runtimeRelation('postgres', '__mistri_tenant_webhook_deliveries').relname,
});

const SCHEMA_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const LOCAL_HOST_SUFFIX_RE = /^(?:localhost|.*\.localhost|.*\.local|.*\.internal)$/i;

function qualify(schema: string, table: string): string {
  if (!SCHEMA_IDENT_RE.test(schema)) throw new Error(`Invalid PostgreSQL schema identifier "${schema}".`);
  return `"${schema}"."${table}"`;
}

/** Build idempotent PostgreSQL DDL statements for the tenant webhook registry tables and indexes. */
export function postgresTenantWebhookSchemaStatements(schema: string = RUNTIME_SCHEMA): readonly string[] {
  const endpointsTable = qualify(schema, POSTGRES_TENANT_WEBHOOK_TABLES.endpoints);
  const deliveriesTable = qualify(schema, POSTGRES_TENANT_WEBHOOK_TABLES.deliveries);
  return Object.freeze([
    `CREATE TABLE IF NOT EXISTS ${endpointsTable} (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      url TEXT NOT NULL,
      events_json TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      description TEXT,
      secret TEXT NOT NULL,
      previous_secret TEXT,
      previous_secret_expires_at BIGINT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS tenant_webhooks_tenant_idx ON ${endpointsTable} (tenant_id)`,
    `CREATE TABLE IF NOT EXISTS ${deliveriesTable} (
      id TEXT PRIMARY KEY,
      endpoint_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      event TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('delivered', 'failed')),
      http_status INTEGER,
      error TEXT,
      attempt INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS tenant_webhook_deliveries_ep_idx ON ${deliveriesTable} (tenant_id, endpoint_id, created_at DESC)`,
  ]);
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '[::1]' || lower === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower);
}

/**
 * Validate a tenant webhook destination URL against Mistri's core SSRF network policy.
 * Refuses non-HTTPS schemes, embedded credentials, loopback/private/CGNAT/ULA literals,
 * cloud metadata/link-local addresses, and `.local`/`.internal`/`.localhost` hostnames
 * unless `allowLocalhost` is explicitly enabled for local development or tests.
 */
export function validateTenantWebhookUrl(raw: string, allowLocalhost = false): string {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 2048) {
    throw new Error(`Invalid webhook URL "${String(raw)}".`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid webhook URL "${raw}".`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not embed credentials.');
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(allowLocalhost && loopback && parsed.protocol === 'http:')) {
    throw new Error(`Webhook URL "${raw}" must use https://.`);
  }
  const literalRefusal = refusedLiteral(parsed.hostname, {
    allowPrivate: allowLocalhost && loopback,
    allowLinkLocal: false,
  });
  if (literalRefusal) {
    throw new Error(`Webhook URL "${raw}" targets a private, link-local, or disallowed address (${literalRefusal}) and is refused.`);
  }
  if (!allowLocalhost && LOCAL_HOST_SUFFIX_RE.test(parsed.hostname)) {
    throw new Error(`Webhook URL "${raw}" targets a private or loopback host and is refused.`);
  }
  if (allowLocalhost && !loopback && LOCAL_HOST_SUFFIX_RE.test(parsed.hostname)) {
    throw new Error(`Webhook URL "${raw}" targets an internal host and is refused.`);
  }
  return parsed.toString();
}

function generateSecret(): string {
  return `whsec_${randomBytes(24).toString('hex')}`;
}

export interface PostgresTenantWebhookRegistryOptions {
  /** PostgreSQL schema containing the webhook tables (default `RUNTIME_SCHEMA`, i.e. `mistri`). */
  readonly schema?: string;
  /** Optional custom HTTP fetcher (tests). When omitted, deliveries route through Mistri core egress. */
  readonly fetch?: typeof fetch;
  /** Optional injectable DNS resolver forwarded to core egress for SSRF / DNS-rebinding checks. */
  readonly resolver?: Resolver;
  /** Allow `http://localhost` / loopback endpoints for local development/tests (default `false`: HTTPS public hosts only). */
  readonly allowLocalhost?: boolean;
  /** Per-delivery request timeout in ms (default `10_000`). */
  readonly timeoutMs?: number;
}

/** Provision the PostgreSQL tenant webhook tables and indexes idempotently inside the runtime schema. */
export async function provisionPostgresTenantWebhooks(
  url: string,
): Promise<{ readonly version: typeof TENANT_WEBHOOK_SCHEMA_VERSION; readonly provisioned: boolean }> {
  if (typeof url !== 'string' || !/^postgres(ql)?:\/\//i.test(url)) {
    throw new Error('Tenant webhook provisioning requires a postgres:// URL.');
  }
  return withPostgresMaintenanceTransaction(url, async (client) => {
    const existing = await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[])`,
      [RUNTIME_SCHEMA, [POSTGRES_TENANT_WEBHOOK_TABLES.endpoints, POSTGRES_TENANT_WEBHOOK_TABLES.deliveries]],
    );
    const present = existing.rows.length === 2;
    for (const stmt of postgresTenantWebhookSchemaStatements(RUNTIME_SCHEMA)) {
      await client.query(stmt);
    }
    return Object.freeze({ version: TENANT_WEBHOOK_SCHEMA_VERSION, provisioned: !present });
  });
}

interface RawPgEndpointRow {
  id: string;
  tenant_id: string;
  url: string;
  events_json: string;
  active: boolean | number | string;
  description: string | null;
  secret: string;
  previous_secret: string | null;
  previous_secret_expires_at: string | number | null;
  created_at: string;
  updated_at: string;
}

function parseBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') return value === 'true' || value === 't' || value === '1';
  return false;
}

function parseNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Create a PostgreSQL-backed self-serve tenant webhook registry matching the
 * SQLite `TenantWebhookRegistry` contract, with core-egress SSRF enforcement.
 */
export function createPostgresTenantWebhookRegistry(pool: PgQuery, options: PostgresTenantWebhookRegistryOptions = {}) {
  const schema = options.schema ?? RUNTIME_SCHEMA;
  const endpointsTable = qualify(schema, POSTGRES_TENANT_WEBHOOK_TABLES.endpoints);
  const deliveriesTable = qualify(schema, POSTGRES_TENANT_WEBHOOK_TABLES.deliveries);
  const customFetch = options.fetch;
  const allowLocalhost = options.allowLocalhost === true;
  const timeoutMs = options.timeoutMs ?? 10_000;

  const toPublic = (row: RawPgEndpointRow, nowMs = Date.now()): TenantWebhookEndpoint => {
    const expiresAt = parseNullableNumber(row.previous_secret_expires_at);
    const hasPrev = Boolean(row.previous_secret && (expiresAt === null || expiresAt > nowMs));
    return Object.freeze({
      id: String(row.id),
      tenantId: String(row.tenant_id),
      url: String(row.url),
      events: Object.freeze(JSON.parse(String(row.events_json)) as string[]),
      active: parseBool(row.active),
      ...(row.description ? { description: String(row.description) } : {}),
      secretPrefix: String(row.secret).slice(0, 12),
      hasPreviousSecret: hasPrev,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    });
  };

  const toDelivery = (row: Record<string, unknown>): TenantWebhookDelivery =>
    Object.freeze({
      id: String(row.id),
      endpointId: String(row.endpoint_id),
      tenantId: String(row.tenant_id),
      event: String(row.event),
      payloadJson: String(row.payload_json),
      status: row.status === 'delivered' ? 'delivered' : 'failed',
      httpStatus: parseNullableNumber(row.http_status),
      error: row.error === null || row.error === undefined ? null : String(row.error),
      attempt: Number(row.attempt),
      createdAt: String(row.created_at),
    });

  const deliverToRow = async (
    row: RawPgEndpointRow,
    event: string,
    payloadJson: string,
    attempt: number,
  ): Promise<TenantWebhookDelivery> => {
    const nowMs = Date.now();
    const timestampSec = Math.floor(nowMs / 1000);
    const expiresAt = parseNullableNumber(row.previous_secret_expires_at);
    const prevSecret = row.previous_secret && (expiresAt === null || expiresAt > nowMs) ? String(row.previous_secret) : null;
    const signature = signTenantWebhookPayload(payloadJson, String(row.secret), timestampSec, prevSecret);
    const deliveryId = `whd_${randomUUID()}`;
    let status: 'delivered' | 'failed' = 'failed';
    let httpStatus: number | null = null;
    let error: string | null = null;

    try {
      const validatedUrl = validateTenantWebhookUrl(String(row.url), allowLocalhost);
      const parsed = new URL(validatedUrl);
      const headers: Record<string, string> = {
        'x-mistri-event': event,
        'x-mistri-delivery': deliveryId,
        'x-mistri-signature': signature,
      };
      if (customFetch) {
        const response = await customFetch(validatedUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            ...headers,
          },
          body: payloadJson,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        httpStatus = response.status;
        if (response.ok) {
          status = 'delivered';
        } else {
          error = `HTTP ${response.status}`;
        }
      } else {
        const loopback = isLoopbackHostname(parsed.hostname);
        const policy: EgressPolicy = {
          ...DEFAULT_POLICY,
          allowPrivate: allowLocalhost && loopback,
          allowLinkLocal: false,
          insecure: allowLocalhost && loopback,
          timeoutMs,
          ...(options.resolver ? { resolver: options.resolver } : {}),
        };
        const reply = await egressRequest(
          parsed,
          {
            method: 'POST',
            headers,
            text: { type: 'application/json; charset=utf-8', body: payloadJson },
            discard: true,
            kind: 'webhook',
          },
          policy,
        );
        httpStatus = reply.status;
        if (reply.status >= 200 && reply.status < 300) {
          status = 'delivered';
        } else {
          error = `HTTP ${reply.status}`;
        }
      }
    } catch (cause) {
      if (cause instanceof HttpSourceError) {
        error = cause.message;
        if (cause.status !== undefined) httpStatus = cause.status;
      } else {
        error = cause instanceof Error ? cause.message : String(cause);
      }
    }

    const createdAt = new Date().toISOString();
    await pool.query(
      `INSERT INTO ${deliveriesTable} (id, endpoint_id, tenant_id, event, payload_json, status, http_status, error, attempt, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [deliveryId, row.id, row.tenant_id, event, payloadJson, status, httpStatus, error, attempt, createdAt],
    );

    return Object.freeze({
      id: deliveryId,
      endpointId: String(row.id),
      tenantId: String(row.tenant_id),
      event,
      payloadJson,
      status,
      httpStatus,
      error,
      attempt,
      createdAt,
    });
  };

  return Object.freeze({
    async register(input: {
      readonly tenantId: string;
      readonly url: string;
      readonly events: readonly string[];
      readonly description?: string;
    }): Promise<{ readonly endpoint: TenantWebhookEndpoint; readonly secret: string }> {
      const url = validateTenantWebhookUrl(input.url, allowLocalhost);
      const events = [...new Set(input.events.map((e) => e.trim()).filter(Boolean))];
      if (events.length === 0) throw new Error('Webhook endpoint must subscribe to at least one event.');
      const id = `whe_${randomUUID()}`;
      const secret = generateSecret();
      const now = new Date().toISOString();
      const inserted = await pool.query(
        `INSERT INTO ${endpointsTable} (id, tenant_id, url, events_json, active, description, secret, created_at, updated_at)
         VALUES ($1, $2, $3, $4, TRUE, $5, $6, $7, $8)
         RETURNING *`,
        [id, input.tenantId, url, JSON.stringify(events), input.description ?? null, secret, now, now],
      );
      const row = inserted.rows[0] as unknown as RawPgEndpointRow;
      return Object.freeze({ endpoint: toPublic(row), secret });
    },

    async list(tenantId: string): Promise<readonly TenantWebhookEndpoint[]> {
      const res = await pool.query(`SELECT * FROM ${endpointsTable} WHERE tenant_id = $1 ORDER BY created_at ASC`, [tenantId]);
      return Object.freeze(res.rows.map((row) => toPublic(row as unknown as RawPgEndpointRow)));
    },

    async update(
      tenantId: string,
      endpointId: string,
      patch: { readonly url?: string; readonly events?: readonly string[]; readonly active?: boolean; readonly description?: string },
    ): Promise<TenantWebhookEndpoint> {
      const existingRes = await pool.query(`SELECT * FROM ${endpointsTable} WHERE id = $1 AND tenant_id = $2`, [endpointId, tenantId]);
      const existing = existingRes.rows[0] as unknown as RawPgEndpointRow | undefined;
      if (!existing) throw new Error(`Webhook endpoint "${endpointId}" not found for tenant.`);
      const nextUrl = patch.url !== undefined ? validateTenantWebhookUrl(patch.url, allowLocalhost) : String(existing.url);
      const nextEvents =
        patch.events !== undefined
          ? [...new Set(patch.events.map((e) => e.trim()).filter(Boolean))]
          : (JSON.parse(String(existing.events_json)) as string[]);
      if (nextEvents.length === 0) throw new Error('Webhook endpoint must subscribe to at least one event.');
      const nextActive = patch.active !== undefined ? patch.active : parseBool(existing.active);
      const nextDesc = patch.description !== undefined ? patch.description : existing.description;
      const updatedAt = new Date().toISOString();
      const updatedRes = await pool.query(
        `UPDATE ${endpointsTable}
         SET url = $1, events_json = $2, active = $3, description = $4, updated_at = $5
         WHERE id = $6 AND tenant_id = $7
         RETURNING *`,
        [nextUrl, JSON.stringify(nextEvents), nextActive, nextDesc, updatedAt, endpointId, tenantId],
      );
      return toPublic(updatedRes.rows[0] as unknown as RawPgEndpointRow);
    },

    async rotateSecret(
      tenantId: string,
      endpointId: string,
      rotateOptions?: { readonly gracePeriodMs?: number },
    ): Promise<{ readonly endpoint: TenantWebhookEndpoint; readonly secret: string }> {
      const existingRes = await pool.query(`SELECT * FROM ${endpointsTable} WHERE id = $1 AND tenant_id = $2`, [endpointId, tenantId]);
      const existing = existingRes.rows[0] as unknown as RawPgEndpointRow | undefined;
      if (!existing) throw new Error(`Webhook endpoint "${endpointId}" not found for tenant.`);
      const nextSecret = generateSecret();
      const graceMs = rotateOptions?.gracePeriodMs ?? 24 * 60 * 60_000;
      const expiresAt = graceMs > 0 ? Date.now() + graceMs : null;
      const updatedAt = new Date().toISOString();
      const updatedRes = await pool.query(
        `UPDATE ${endpointsTable}
         SET secret = $1, previous_secret = $2, previous_secret_expires_at = $3, updated_at = $4
         WHERE id = $5 AND tenant_id = $6
         RETURNING *`,
        [nextSecret, graceMs > 0 ? String(existing.secret) : null, expiresAt, updatedAt, endpointId, tenantId],
      );
      return Object.freeze({ endpoint: toPublic(updatedRes.rows[0] as unknown as RawPgEndpointRow), secret: nextSecret });
    },

    async remove(tenantId: string, endpointId: string): Promise<boolean> {
      const res = await pool.query(`DELETE FROM ${endpointsTable} WHERE id = $1 AND tenant_id = $2`, [endpointId, tenantId]);
      return (res.rowCount ?? 0) > 0;
    },

    async dispatch(tenantId: string, event: string, payload: unknown): Promise<readonly TenantWebhookDelivery[]> {
      const res = await pool.query(`SELECT * FROM ${endpointsTable} WHERE tenant_id = $1 AND active = TRUE`, [tenantId]);
      const payloadJson = JSON.stringify(payload);
      const deliveries: TenantWebhookDelivery[] = [];
      for (const rawRow of res.rows) {
        const row = rawRow as unknown as RawPgEndpointRow;
        const events = JSON.parse(String(row.events_json)) as string[];
        if (!events.includes('*') && !events.includes(event)) continue;
        deliveries.push(await deliverToRow(row, event, payloadJson, 1));
      }
      return Object.freeze(deliveries);
    },

    async listDeliveries(tenantId: string, endpointId?: string, limit = 50): Promise<readonly TenantWebhookDelivery[]> {
      const clamped = Math.max(1, Math.min(500, Math.floor(limit)));
      const res = endpointId
        ? await pool.query(`SELECT * FROM ${deliveriesTable} WHERE tenant_id = $1 AND endpoint_id = $2 ORDER BY created_at DESC LIMIT $3`, [
            tenantId,
            endpointId,
            clamped,
          ])
        : await pool.query(`SELECT * FROM ${deliveriesTable} WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`, [tenantId, clamped]);
      return Object.freeze(res.rows.map(toDelivery));
    },

    async replayDelivery(tenantId: string, deliveryId: string): Promise<TenantWebhookDelivery> {
      const priorRes = await pool.query(`SELECT * FROM ${deliveriesTable} WHERE id = $1 AND tenant_id = $2`, [deliveryId, tenantId]);
      const prior = priorRes.rows[0];
      if (!prior) throw new Error(`Webhook delivery "${deliveryId}" not found for tenant.`);
      const epRes = await pool.query(`SELECT * FROM ${endpointsTable} WHERE id = $1 AND tenant_id = $2`, [
        String(prior.endpoint_id),
        tenantId,
      ]);
      const row = epRes.rows[0] as unknown as RawPgEndpointRow | undefined;
      if (!row) throw new Error(`Webhook endpoint "${String(prior.endpoint_id)}" no longer exists.`);
      return deliverToRow(row, String(prior.event), String(prior.payload_json), Number(prior.attempt) + 1);
    },

    async close(): Promise<void> {
      // Caller owns the PostgreSQL pool lifecycle.
    },
  });
}

export type PostgresTenantWebhookRegistry = ReturnType<typeof createPostgresTenantWebhookRegistry>;
