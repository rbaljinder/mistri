/**
 * Self-serve tenant webhook endpoint registry: lets each tenant register,
 * update, rotate signing secrets (with a dual-secret grace window), inspect
 * delivery logs, and replay failed webhook deliveries safely.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface TenantWebhookEndpoint {
  readonly id: string;
  readonly tenantId: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly active: boolean;
  readonly description?: string;
  readonly secretPrefix: string;
  readonly hasPreviousSecret: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TenantWebhookDelivery {
  readonly id: string;
  readonly endpointId: string;
  readonly tenantId: string;
  readonly event: string;
  readonly payloadJson: string;
  readonly status: 'delivered' | 'failed';
  readonly httpStatus: number | null;
  readonly error: string | null;
  readonly attempt: number;
  readonly createdAt: string;
}

export interface TenantWebhookRegistryOptions {
  /** SQLite file path or `:memory:` (default `:memory:`). */
  readonly path?: string;
  /** Optional custom HTTP fetcher (defaults to global `fetch`). */
  readonly fetch?: typeof fetch;
  /** Allow `http://localhost` endpoints for local development/testing (default `false`: HTTPS only). */
  readonly allowLocalhost?: boolean;
  /** Per-delivery request timeout in ms (default 10_000). */
  readonly timeoutMs?: number;
}

const PRIVATE_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|\[?fc[0-9a-f]{2}:|\[?fd[0-9a-f]{2}:|\[?fe80:)/i;

function validateWebhookUrl(raw: string, allowLocalhost: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid webhook URL "${raw}".`);
  }
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(allowLocalhost && isLocal && parsed.protocol === 'http:')) {
    throw new Error(`Webhook URL "${raw}" must use https://.`);
  }
  if (!allowLocalhost && PRIVATE_HOST_RE.test(parsed.hostname)) {
    throw new Error(`Webhook URL "${raw}" targets a private or loopback address and is refused.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not embed credentials.');
  }
  return parsed.toString();
}

function generateSecret(): string {
  return `whsec_${randomBytes(24).toString('hex')}`;
}

export function signTenantWebhookPayload(payload: string, secret: string, timestampSec: number, previousSecret?: string | null): string {
  const signed = `${timestampSec}.${payload}`;
  const v1 = createHmac('sha256', secret).update(signed, 'utf8').digest('hex');
  if (previousSecret) {
    const v1Prev = createHmac('sha256', previousSecret).update(signed, 'utf8').digest('hex');
    return `t=${timestampSec},v1=${v1},v1=${v1Prev}`;
  }
  return `t=${timestampSec},v1=${v1}`;
}

/** Verify a `t=<ts>,v1=<hex>[,v1=<hex>]` webhook signature header against one or more secrets in constant time. */
export function verifyTenantWebhookSignature(
  payload: string,
  signatureHeader: string,
  secrets: readonly string[],
  options?: { readonly windowSeconds?: number; readonly nowSeconds?: number },
): boolean {
  if (!signatureHeader || !secrets.length) return false;
  let ts: number | undefined;
  const digests: Buffer[] = [];
  for (const part of signatureHeader.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('t=')) {
      const parsed = Number(trimmed.slice(2));
      if (Number.isSafeInteger(parsed) && parsed > 0) ts = parsed;
    } else if (trimmed.startsWith('v1=')) {
      const hex = trimmed.slice(3);
      if (/^(?:[0-9a-fA-F]{2})+$/.test(hex)) digests.push(Buffer.from(hex, 'hex'));
    }
  }
  if (ts === undefined || !digests.length) return false;
  const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const windowSec = options?.windowSeconds ?? 300;
  if (Math.abs(nowSec - ts) > windowSec) return false;
  const signed = `${ts}.${payload}`;
  let matched = false;
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = createHmac('sha256', secret).update(signed, 'utf8').digest();
    for (const given of digests) {
      if (given.length === expected.length && timingSafeEqual(given, expected)) matched = true;
    }
  }
  return matched;
}

/** Create a SQLite-backed self-serve tenant webhook registry with secret rotation and delivery replay. */
export function createTenantWebhookRegistry(options: TenantWebhookRegistryOptions = {}) {
  const db = new DatabaseSync(options.path ?? ':memory:');
  const fetcher = options.fetch ?? fetch;
  const allowLocalhost = options.allowLocalhost === true;
  const timeoutMs = options.timeoutMs ?? 10_000;

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS __mistri_tenant_webhooks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      url TEXT NOT NULL,
      events_json TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      description TEXT,
      secret TEXT NOT NULL,
      previous_secret TEXT,
      previous_secret_expires_at INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS __mistri_tenant_webhooks_tenant ON __mistri_tenant_webhooks (tenant_id);
    CREATE TABLE IF NOT EXISTS __mistri_tenant_webhook_deliveries (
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
    );
    CREATE INDEX IF NOT EXISTS __mistri_tenant_webhook_deliveries_ep ON __mistri_tenant_webhook_deliveries (tenant_id, endpoint_id, created_at DESC);
  `);

  interface RawEndpointRow {
    id: string;
    tenant_id: string;
    url: string;
    events_json: string;
    active: number;
    description: string | null;
    secret: string;
    previous_secret: string | null;
    previous_secret_expires_at: number | null;
    created_at: string;
    updated_at: string;
  }

  const toPublic = (row: RawEndpointRow, nowMs = Date.now()): TenantWebhookEndpoint => {
    const hasPrev = Boolean(row.previous_secret && (!row.previous_secret_expires_at || row.previous_secret_expires_at > nowMs));
    return Object.freeze({
      id: row.id,
      tenantId: row.tenant_id,
      url: row.url,
      events: Object.freeze(JSON.parse(row.events_json) as string[]),
      active: row.active === 1,
      ...(row.description ? { description: row.description } : {}),
      secretPrefix: row.secret.slice(0, 12),
      hasPreviousSecret: hasPrev,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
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
      httpStatus: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
      error: row.error === null || row.error === undefined ? null : String(row.error),
      attempt: Number(row.attempt),
      createdAt: String(row.created_at),
    });

  const deliverToRow = async (row: RawEndpointRow, event: string, payloadJson: string, attempt: number): Promise<TenantWebhookDelivery> => {
    const nowMs = Date.now();
    const timestampSec = Math.floor(nowMs / 1000);
    const prevSecret =
      row.previous_secret && (!row.previous_secret_expires_at || row.previous_secret_expires_at > nowMs) ? row.previous_secret : null;
    const signature = signTenantWebhookPayload(payloadJson, row.secret, timestampSec, prevSecret);
    const deliveryId = `whd_${randomUUID()}`;
    let status: 'delivered' | 'failed' = 'failed';
    let httpStatus: number | null = null;
    let error: string | null = null;

    try {
      const response = await fetcher(row.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-mistri-event': event,
          'x-mistri-delivery': deliveryId,
          'x-mistri-signature': signature,
        },
        body: payloadJson,
        signal: AbortSignal.timeout(timeoutMs),
      });
      httpStatus = response.status;
      if (response.ok) {
        status = 'delivered';
      } else {
        error = `HTTP ${response.status}`;
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }

    const createdAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO __mistri_tenant_webhook_deliveries (id, endpoint_id, tenant_id, event, payload_json, status, http_status, error, attempt, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(deliveryId, row.id, row.tenant_id, event, payloadJson, status, httpStatus, error, attempt, createdAt);

    return Object.freeze({
      id: deliveryId,
      endpointId: row.id,
      tenantId: row.tenant_id,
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
    register(input: {
      readonly tenantId: string;
      readonly url: string;
      readonly events: readonly string[];
      readonly description?: string;
    }): { readonly endpoint: TenantWebhookEndpoint; readonly secret: string } {
      const url = validateWebhookUrl(input.url, allowLocalhost);
      const events = [...new Set(input.events.map((e) => e.trim()).filter(Boolean))];
      if (events.length === 0) throw new Error('Webhook endpoint must subscribe to at least one event.');
      const id = `whe_${randomUUID()}`;
      const secret = generateSecret();
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO __mistri_tenant_webhooks (id, tenant_id, url, events_json, active, description, secret, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(id, input.tenantId, url, JSON.stringify(events), input.description ?? null, secret, now, now);
      const row = db.prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE id = ?`).get(id) as unknown as RawEndpointRow;
      return Object.freeze({ endpoint: toPublic(row), secret });
    },

    list(tenantId: string): readonly TenantWebhookEndpoint[] {
      const rows = db
        .prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE tenant_id = ? ORDER BY created_at ASC`)
        .all(tenantId) as unknown as RawEndpointRow[];
      return Object.freeze(rows.map((row) => toPublic(row)));
    },

    update(
      tenantId: string,
      endpointId: string,
      patch: { readonly url?: string; readonly events?: readonly string[]; readonly active?: boolean; readonly description?: string },
    ): TenantWebhookEndpoint {
      const existing = db
        .prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE id = ? AND tenant_id = ?`)
        .get(endpointId, tenantId) as unknown as RawEndpointRow | undefined;
      if (!existing) throw new Error(`Webhook endpoint "${endpointId}" not found for tenant.`);
      const nextUrl = patch.url !== undefined ? validateWebhookUrl(patch.url, allowLocalhost) : existing.url;
      const nextEvents =
        patch.events !== undefined
          ? [...new Set(patch.events.map((e) => e.trim()).filter(Boolean))]
          : (JSON.parse(existing.events_json) as string[]);
      if (nextEvents.length === 0) throw new Error('Webhook endpoint must subscribe to at least one event.');
      const nextActive = patch.active !== undefined ? (patch.active ? 1 : 0) : existing.active;
      const nextDesc = patch.description !== undefined ? patch.description : existing.description;
      const updatedAt = new Date().toISOString();
      db.prepare(
        `UPDATE __mistri_tenant_webhooks SET url = ?, events_json = ?, active = ?, description = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
      ).run(nextUrl, JSON.stringify(nextEvents), nextActive, nextDesc, updatedAt, endpointId, tenantId);
      const updated = db.prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE id = ?`).get(endpointId) as unknown as RawEndpointRow;
      return toPublic(updated);
    },

    rotateSecret(
      tenantId: string,
      endpointId: string,
      options?: { readonly gracePeriodMs?: number },
    ): { readonly endpoint: TenantWebhookEndpoint; readonly secret: string } {
      const existing = db
        .prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE id = ? AND tenant_id = ?`)
        .get(endpointId, tenantId) as unknown as RawEndpointRow | undefined;
      if (!existing) throw new Error(`Webhook endpoint "${endpointId}" not found for tenant.`);
      const nextSecret = generateSecret();
      const graceMs = options?.gracePeriodMs ?? 24 * 60 * 60_000;
      const expiresAt = graceMs > 0 ? Date.now() + graceMs : null;
      const updatedAt = new Date().toISOString();
      db.prepare(
        `UPDATE __mistri_tenant_webhooks SET secret = ?, previous_secret = ?, previous_secret_expires_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
      ).run(nextSecret, graceMs > 0 ? existing.secret : null, expiresAt, updatedAt, endpointId, tenantId);
      const updated = db.prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE id = ?`).get(endpointId) as unknown as RawEndpointRow;
      return Object.freeze({ endpoint: toPublic(updated), secret: nextSecret });
    },

    remove(tenantId: string, endpointId: string): boolean {
      const res = db.prepare(`DELETE FROM __mistri_tenant_webhooks WHERE id = ? AND tenant_id = ?`).run(endpointId, tenantId);
      return Number(res.changes) > 0;
    },

    async dispatch(tenantId: string, event: string, payload: unknown): Promise<readonly TenantWebhookDelivery[]> {
      const rows = db
        .prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE tenant_id = ? AND active = 1`)
        .all(tenantId) as unknown as RawEndpointRow[];
      const payloadJson = JSON.stringify(payload);
      const deliveries: TenantWebhookDelivery[] = [];
      for (const row of rows) {
        const events = JSON.parse(row.events_json) as string[];
        if (!events.includes('*') && !events.includes(event)) continue;
        deliveries.push(await deliverToRow(row, event, payloadJson, 1));
      }
      return Object.freeze(deliveries);
    },

    listDeliveries(tenantId: string, endpointId?: string, limit = 50): readonly TenantWebhookDelivery[] {
      const clamped = Math.max(1, Math.min(500, Math.floor(limit)));
      const rows = endpointId
        ? (db
            .prepare(
              `SELECT * FROM __mistri_tenant_webhook_deliveries WHERE tenant_id = ? AND endpoint_id = ? ORDER BY created_at DESC LIMIT ?`,
            )
            .all(tenantId, endpointId, clamped) as Record<string, unknown>[])
        : (db
            .prepare(`SELECT * FROM __mistri_tenant_webhook_deliveries WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`)
            .all(tenantId, clamped) as Record<string, unknown>[]);
      return Object.freeze(rows.map(toDelivery));
    },

    async replayDelivery(tenantId: string, deliveryId: string): Promise<TenantWebhookDelivery> {
      const prior = db
        .prepare(`SELECT * FROM __mistri_tenant_webhook_deliveries WHERE id = ? AND tenant_id = ?`)
        .get(deliveryId, tenantId) as Record<string, unknown> | undefined;
      if (!prior) throw new Error(`Webhook delivery "${deliveryId}" not found for tenant.`);
      const row = db
        .prepare(`SELECT * FROM __mistri_tenant_webhooks WHERE id = ? AND tenant_id = ?`)
        .get(String(prior.endpoint_id), tenantId) as unknown as RawEndpointRow | undefined;
      if (!row) throw new Error(`Webhook endpoint "${String(prior.endpoint_id)}" no longer exists.`);
      return deliverToRow(row, String(prior.event), String(prior.payload_json), Number(prior.attempt) + 1);
    },

    close(): void {
      db.close();
    },
  });
}
