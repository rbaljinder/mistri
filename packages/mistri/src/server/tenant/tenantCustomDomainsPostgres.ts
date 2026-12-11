/**
 * PostgreSQL-backed custom tenant domain mappings and DNS TXT ownership
 * verification, providing full storage parity with SQLite
 * `createTenantCustomDomainStore` (`tenantCustomDomains.ts`).
 *
 * Lives in Mistri's runtime schema (`mistri."tenant_custom_domains"`) so core
 * provisioned tenant store schemas remain untouched. Maintains an in-memory
 * snapshot of verified domains (kept fresh on in-process mutations and via
 * `sync()`) so synchronous HTTP host allowlisting and primary-domain link
 * rendering stay O(1) on the hot request path.
 */
import { randomBytes } from 'node:crypto';
import { resolveTxt as dnsResolveTxt } from 'node:dns/promises';
import { withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { RUNTIME_SCHEMA, runtimeRelation } from '@mistriwork/engine/shared/runtimeTables.js';
import {
  assertCustomDomainTenantId,
  normalizeCustomDomain,
  normalizeCustomHostHeader,
  verificationHostOf,
  verificationValueOf,
  type ResolveTxtFn,
  type TenantCustomDomainRecord,
  type TenantCustomDomainStatus,
  type TenantCustomDomainStoreLike,
  type TenantCustomDomainVerifyResult,
} from './tenantCustomDomains.js';

const TENANT_CUSTOM_DOMAINS_SCHEMA_VERSION = 1 as const;
const SCHEMA_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;

export const POSTGRES_TENANT_CUSTOM_DOMAINS_TABLE = runtimeRelation('postgres', '__mistri_tenant_custom_domains').relname;

function qualify(schema: string, table: string): string {
  if (!SCHEMA_IDENT_RE.test(schema)) throw new Error(`Invalid PostgreSQL schema identifier "${schema}".`);
  return `"${schema}"."${table}"`;
}

/** Build idempotent PostgreSQL DDL statements for the tenant custom domains table and index. */
export function postgresTenantCustomDomainsSchemaStatements(schema: string = RUNTIME_SCHEMA): readonly string[] {
  const table = qualify(schema, POSTGRES_TENANT_CUSTOM_DOMAINS_TABLE);
  return Object.freeze([
    `CREATE TABLE IF NOT EXISTS ${table} (
      domain TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      verification_token TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'verified')),
      created_at TEXT NOT NULL,
      verified_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS tenant_custom_domains_tenant_idx ON ${table} (tenant_id)`,
  ]);
}

interface PostgresTenantCustomDomainProvisionOptions {
  /** PostgreSQL schema containing the custom domains table (default `RUNTIME_SCHEMA`, i.e. `mistri`). */
  readonly schema?: string;
}

/**
 * Provision the PostgreSQL tenant custom domains table and index idempotently
 * inside the runtime schema. Accepts either a `postgres://` URL (run inside
 * `withPostgresMaintenanceTransaction`) or a `PgQuery` client/pool.
 */
export async function provisionPostgresTenantCustomDomains(
  poolOrUrl: string | PgQuery,
  options: PostgresTenantCustomDomainProvisionOptions = {},
): Promise<{ readonly version: typeof TENANT_CUSTOM_DOMAINS_SCHEMA_VERSION; readonly provisioned: boolean }> {
  const schema = options.schema ?? RUNTIME_SCHEMA;
  // Validate schema identifier up front before opening any connection.
  const statements = postgresTenantCustomDomainsSchemaStatements(schema);

  const applyWith = async (client: PgQuery) => {
    const existing = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`, [
      schema,
      POSTGRES_TENANT_CUSTOM_DOMAINS_TABLE,
    ]);
    const present = existing.rows.length > 0;
    for (const stmt of statements) {
      await client.query(stmt);
    }
    return Object.freeze({ version: TENANT_CUSTOM_DOMAINS_SCHEMA_VERSION, provisioned: !present });
  };

  if (typeof poolOrUrl === 'string') {
    if (!/^postgres(ql)?:\/\//i.test(poolOrUrl)) {
      throw new Error('Tenant custom domains provisioning requires a postgres:// URL.');
    }
    return withPostgresMaintenanceTransaction(poolOrUrl, applyWith);
  }
  if (poolOrUrl && typeof poolOrUrl.query === 'function') {
    return applyWith(poolOrUrl);
  }
  throw new Error('Tenant custom domains provisioning requires a postgres:// URL or PgQuery client.');
}

export interface PostgresTenantCustomDomainStoreOptions {
  /** PostgreSQL pool or client implementing `PgQuery` (when passed as a single options object). */
  readonly pool?: PgQuery;
  /** PostgreSQL schema containing the custom domains table (default `RUNTIME_SCHEMA`, i.e. `mistri`). */
  readonly schema?: string;
  /** Injectable DNS TXT resolver (defaults to `node:dns/promises.resolveTxt`). */
  readonly resolveTxt?: ResolveTxtFn;
  /** Clock seam for deterministic timestamps (defaults to `Date.now`). */
  readonly now?: () => number;
}

export interface PostgresTenantCustomDomainStore extends TenantCustomDomainStoreLike {
  add(tenantId: string, domain: string): Promise<TenantCustomDomainRecord>;
  list(tenantId?: string): Promise<readonly TenantCustomDomainRecord[]>;
  get(domain: string): Promise<TenantCustomDomainRecord | null>;
  verify(domain: string, options?: Readonly<{ resolveTxt?: ResolveTxtFn }>): Promise<TenantCustomDomainVerifyResult>;
  remove(domain: string): Promise<boolean>;
  sync(): Promise<void>;
  resolveTenantByHost(host: string | undefined): string | undefined;
  primaryDomainForTenant(tenantId: string): string | undefined;
  onChange(listener: () => void | Promise<void>): () => void;
  close(): Promise<void>;
}

function rowToRecord(row: Record<string, unknown>): TenantCustomDomainRecord {
  return Object.freeze({
    domain: String(row.domain),
    tenantId: String(row.tenant_id),
    verificationToken: String(row.verification_token),
    status: row.status as TenantCustomDomainStatus,
    createdAt: String(row.created_at),
    verifiedAt: row.verified_at === null || row.verified_at === undefined ? null : String(row.verified_at),
  });
}

function isPgQuery(value: unknown): value is PgQuery {
  return Boolean(value && typeof value === 'object' && typeof (value as PgQuery).query === 'function');
}

function compareVerifiedOrder(a: TenantCustomDomainRecord, b: TenantCustomDomainRecord): number {
  const aTime = a.verifiedAt ?? '';
  const bTime = b.verifiedAt ?? '';
  if (aTime !== bTime) return aTime < bTime ? -1 : 1;
  return a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0;
}

/**
 * Create a PostgreSQL-backed custom tenant domain store with identical
 * normalization, conflict, and DNS TXT verification semantics to SQLite
 * `createTenantCustomDomainStore`.
 */
export function createPostgresTenantCustomDomainStore(
  pool: PgQuery,
  options?: Omit<PostgresTenantCustomDomainStoreOptions, 'pool'>,
): PostgresTenantCustomDomainStore;
export function createPostgresTenantCustomDomainStore(
  options: PostgresTenantCustomDomainStoreOptions & { readonly pool: PgQuery },
): PostgresTenantCustomDomainStore;
export function createPostgresTenantCustomDomainStore(
  poolOrOptions: PgQuery | (PostgresTenantCustomDomainStoreOptions & { readonly pool: PgQuery }),
  maybeOptions: Omit<PostgresTenantCustomDomainStoreOptions, 'pool'> = {},
): PostgresTenantCustomDomainStore {
  const pool = isPgQuery(poolOrOptions) ? poolOrOptions : poolOrOptions?.pool;
  if (!isPgQuery(pool)) {
    throw new Error('createPostgresTenantCustomDomainStore requires a PostgreSQL PgQuery pool or client.');
  }
  const options: PostgresTenantCustomDomainStoreOptions = isPgQuery(poolOrOptions) ? maybeOptions : poolOrOptions;
  const schema = options.schema ?? RUNTIME_SCHEMA;
  const table = qualify(schema, POSTGRES_TENANT_CUSTOM_DOMAINS_TABLE);
  const defaultResolveTxt: ResolveTxtFn = options.resolveTxt ?? dnsResolveTxt;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void | Promise<void>>();
  const verifiedByDomain = new Map<string, TenantCustomDomainRecord>();
  const primaryByTenant = new Map<string, string>();
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error('Custom domain store is closed.');
  };

  const rebuildPrimaryIndex = () => {
    primaryByTenant.clear();
    const sorted = [...verifiedByDomain.values()].sort(compareVerifiedOrder);
    for (const record of sorted) {
      if (!primaryByTenant.has(record.tenantId)) {
        primaryByTenant.set(record.tenantId, record.domain);
      }
    }
  };

  const emitChangeAsync = async () => {
    await Promise.allSettled([...listeners].map((listener) => Promise.resolve().then(() => listener())));
  };

  const get = async (domain: string): Promise<TenantCustomDomainRecord | null> => {
    assertOpen();
    let normalized: string;
    try {
      normalized = normalizeCustomDomain(domain);
    } catch {
      return null;
    }
    const res = await pool.query(
      `SELECT domain, tenant_id, verification_token, status, created_at, verified_at
       FROM ${table}
       WHERE domain = $1`,
      [normalized],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  };

  const add = async (tenantId: string, domain: string): Promise<TenantCustomDomainRecord> => {
    assertOpen();
    assertCustomDomainTenantId(tenantId);
    const normalized = normalizeCustomDomain(domain);
    const record: TenantCustomDomainRecord = Object.freeze({
      domain: normalized,
      tenantId,
      verificationToken: randomBytes(24).toString('hex'),
      status: 'pending',
      createdAt: new Date(now()).toISOString(),
      verifiedAt: null,
    });
    const inserted = await pool.query(
      `INSERT INTO ${table} (domain, tenant_id, verification_token, status, created_at, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (domain) DO NOTHING
       RETURNING domain, tenant_id, verification_token, status, created_at, verified_at`,
      [record.domain, record.tenantId, record.verificationToken, record.status, record.createdAt, record.verifiedAt],
    );
    const row = inserted.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`Custom domain "${normalized}" is already registered.`);
    }
    const saved = rowToRecord(row);
    await emitChangeAsync();
    return saved;
  };

  const list = async (tenantId?: string): Promise<readonly TenantCustomDomainRecord[]> => {
    assertOpen();
    if (tenantId !== undefined) assertCustomDomainTenantId(tenantId);
    const res =
      tenantId !== undefined
        ? await pool.query(
            `SELECT domain, tenant_id, verification_token, status, created_at, verified_at
             FROM ${table}
             WHERE tenant_id = $1
             ORDER BY domain ASC`,
            [tenantId],
          )
        : await pool.query(
            `SELECT domain, tenant_id, verification_token, status, created_at, verified_at
             FROM ${table}
             ORDER BY domain ASC`,
          );
    return Object.freeze(res.rows.map((row) => rowToRecord(row as Record<string, unknown>)));
  };

  const verify = async (
    domain: string,
    verifyOptions?: Readonly<{ resolveTxt?: ResolveTxtFn }>,
  ): Promise<TenantCustomDomainVerifyResult> => {
    assertOpen();
    const normalized = normalizeCustomDomain(domain);
    const existing = await get(normalized);
    if (!existing) {
      throw new Error(`Custom domain "${normalized}" is not registered.`);
    }
    const expectedHost = verificationHostOf(existing.domain);
    const expectedValue = verificationValueOf(existing.verificationToken);
    const resolver = verifyOptions?.resolveTxt ?? defaultResolveTxt;
    let records: string[][];
    try {
      records = await resolver(expectedHost);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return Object.freeze({
        verified: false,
        record: existing,
        expectedHost,
        expectedValue,
        reason: code ? `DNS TXT lookup failed (${code}).` : 'DNS TXT lookup failed.',
      });
    }
    assertOpen();
    const matched = Array.isArray(records) && records.some((chunks) => Array.isArray(chunks) && chunks.join('').trim() === expectedValue);
    if (!matched) {
      return Object.freeze({
        verified: false,
        record: existing,
        expectedHost,
        expectedValue,
        reason: `Expected TXT record "${expectedValue}" at "${expectedHost}" was not found.`,
      });
    }
    const verifiedAt = new Date(now()).toISOString();
    const updatedRes = await pool.query(
      `UPDATE ${table}
       SET status = 'verified', verified_at = $1
       WHERE domain = $2
       RETURNING domain, tenant_id, verification_token, status, created_at, verified_at`,
      [verifiedAt, existing.domain],
    );
    const updatedRow = updatedRes.rows[0] as Record<string, unknown> | undefined;
    if (!updatedRow) {
      throw new Error(`Custom domain "${normalized}" was removed during verification.`);
    }
    const updated = rowToRecord(updatedRow);
    verifiedByDomain.set(updated.domain, updated);
    rebuildPrimaryIndex();
    await emitChangeAsync();
    return Object.freeze({
      verified: true,
      record: updated,
      expectedHost,
      expectedValue,
    });
  };

  const remove = async (domain: string): Promise<boolean> => {
    assertOpen();
    const normalized = normalizeCustomDomain(domain);
    const res = await pool.query(`DELETE FROM ${table} WHERE domain = $1 RETURNING domain`, [normalized]);
    const removed = (res.rowCount ?? res.rows.length) > 0;
    if (removed) {
      if (verifiedByDomain.delete(normalized)) {
        rebuildPrimaryIndex();
      }
      await emitChangeAsync();
    }
    return removed;
  };

  const sync = async (): Promise<void> => {
    assertOpen();
    const res = await pool.query(
      `SELECT domain, tenant_id, verification_token, status, created_at, verified_at
       FROM ${table}
       WHERE status = 'verified'
       ORDER BY verified_at ASC, domain ASC`,
    );
    verifiedByDomain.clear();
    for (const rawRow of res.rows) {
      const record = rowToRecord(rawRow as Record<string, unknown>);
      verifiedByDomain.set(record.domain, record);
    }
    rebuildPrimaryIndex();
  };

  const resolveTenantByHost = (host: string | undefined): string | undefined => {
    if (closed) return undefined;
    const normalized = normalizeCustomHostHeader(host);
    if (!normalized) return undefined;
    return verifiedByDomain.get(normalized)?.tenantId;
  };

  const primaryDomainForTenant = (tenantId: string): string | undefined => {
    if (closed || typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) return undefined;
    return primaryByTenant.get(tenantId);
  };

  return Object.freeze({
    add,
    list,
    get,
    verify,
    remove,
    sync,
    resolveTenantByHost,
    primaryDomainForTenant,
    onChange(listener: () => void | Promise<void>) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      listeners.clear();
      verifiedByDomain.clear();
      primaryByTenant.clear();
      // Caller owns the PostgreSQL pool lifecycle.
    },
  });
}
