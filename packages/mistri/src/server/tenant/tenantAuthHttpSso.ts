/**
 * Self-serve tenant SSO (SAML 2.0 / OpenID Connect) and SCIM 2.0 provisioning
 * HTTP routes and SQLite / PostgreSQL stores:
 *
 * - `GET    /api/tenant/sso`               — Service Provider details, active SSO provider config (zero secrets), and SCIM status
 * - `POST   /api/tenant/sso`               — create or update the active tenant's SAML 2.0 or OIDC provider
 * - `DELETE /api/tenant/sso`               — remove the active tenant's SSO provider configuration
 * - `POST   /api/tenant/sso/test`          — validate current SSO configuration (required fields, cert PEM parse, metadata/discovery reachability)
 * - `POST   /api/tenant/scim/rotate-token` — generate a 32-byte SCIM bearer token (`mstri_scim_...`), persist only SHA-256 hash + prefix, return raw token ONCE
 * - `DELETE /api/tenant/scim/token`        — immediately revoke the active tenant's SCIM bearer token
 *
 * Security invariants:
 * - Enforces the HTTP door fence (`writing: method !== 'GET'`) on every matching request.
 * - Requires an authenticated session (`401`) and tenant-admin authorization (`403`).
 * - Rejects cross-tenant `x-mistri-tenant` header or `tenantId` query mismatches (`403`).
 * - Strictly validates all IdP URLs (`https://` only, no credentials/fragments/NUL/control chars,
 *   no private/loopback/link-local literals unless `allowPrivateUrls: true`).
 * - Strictly validates lowercase RFC email domains (no wildcards, paths, spaces, or IP literals).
 * - Never returns raw OIDC `clientSecret` or raw SCIM bearer tokens on `GET`.
 * - Persists only AES-256-GCM sealed OIDC client secrets and SHA-256 hashed SCIM bearer tokens,
 *   strictly partitioned by `tenant_id`.
 * - Always emits `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
 */
import { createCipheriv, createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { doorRefusal, ipv6Groups, type Bound } from '@mistriwork/engine/server/http/trust.js';
import { RUNTIME_SCHEMA, runtimeRelation } from '@mistriwork/engine/shared/runtimeTables.js';
import { EMAIL_DOMAIN } from '../../shared/appAuthGrants.js';
import { TENANT_HTTP_HEADERS as headers } from '../../shared/tenantContext.js';
import { tenantHttpHeader } from './tenantHttp.js';

export const TENANT_SSO_BASE_PATH = '/api/tenant/sso';
export const TENANT_SCIM_BASE_PATH = '/api/tenant/scim';

const TENANT_SSO_SCHEMA_VERSION = 1 as const;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_TEST_TIMEOUT_MS = 5_000;
const SCIM_TOKEN_PREFIX_TAG = 'mstri_scim_';
const SCIM_TOKEN_PREFIX_LEN = SCIM_TOKEN_PREFIX_TAG.length + 6;
const DEFAULT_ADMIN_ROLES: readonly string[] = Object.freeze(['admin', 'owner', 'tenant_admin']);
const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const SCHEMA_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const SQLITE_PROVIDERS_TABLE = runtimeRelation('sqlite', 'tenant_sso_providers').relname;
const SQLITE_SCIM_TABLE = runtimeRelation('sqlite', 'tenant_scim_tokens').relname;
const POSTGRES_PROVIDERS_TABLE = runtimeRelation('postgres', 'tenant_sso_providers').relname;
const POSTGRES_SCIM_TABLE = runtimeRelation('postgres', 'tenant_scim_tokens').relname;

/** Public (zero-secret) SAML 2.0 or OpenID Connect identity provider configuration for a tenant. */
export type TenantSsoProviderConfig =
  | {
      readonly kind: 'saml';
      readonly displayName: string;
      readonly enabled: boolean;
      readonly domains: readonly string[];
      readonly idpEntityId: string;
      readonly ssoUrl: string;
      readonly certificatePem?: string;
      readonly metadataUrl?: string;
      readonly createdAt?: string;
      readonly updatedAt?: string;
    }
  | {
      readonly kind: 'oidc';
      readonly displayName: string;
      readonly enabled: boolean;
      readonly domains: readonly string[];
      readonly issuer: string;
      readonly clientId: string;
      readonly hasClientSecret: boolean;
      readonly discoveryUrl?: string;
      readonly createdAt?: string;
      readonly updatedAt?: string;
    };

/** Public (zero-secret) SCIM 2.0 provisioning configuration and bearer token metadata for a tenant. */
export interface TenantScimConfig {
  readonly enabled: boolean;
  readonly endpointUrl: string;
  readonly hasToken: boolean;
  readonly tokenPrefix: string | null;
  readonly rotatedAt: string | null;
  readonly domains: readonly string[];
}

interface TenantScimTokenMeta {
  readonly tokenPrefix: string;
  readonly rotatedAt: string;
}

interface TenantSsoProviderWriteInput {
  readonly kind: 'saml' | 'oidc';
  readonly displayName: string;
  readonly enabled: boolean;
  readonly domains: readonly string[];
  readonly idpEntityId?: string;
  readonly ssoUrl?: string;
  readonly certificatePem?: string;
  readonly metadataUrl?: string;
  readonly issuer?: string;
  readonly clientId?: string;
  /** Raw OIDC client secret to seal when provided; `undefined` preserves existing secret; `null` clears it. */
  readonly clientSecret?: string | null;
  readonly discoveryUrl?: string;
}

/** Persistence contract implemented by both SQLite and PostgreSQL tenant SSO/SCIM stores. */
export interface TenantSsoStore {
  getProvider(tenantId: string): TenantSsoProviderConfig | null | Promise<TenantSsoProviderConfig | null>;
  saveProvider(tenantId: string, input: TenantSsoProviderWriteInput): TenantSsoProviderConfig | Promise<TenantSsoProviderConfig>;
  deleteProvider(tenantId: string): boolean | Promise<boolean>;
  getScimTokenMeta(tenantId: string): TenantScimTokenMeta | null | Promise<TenantScimTokenMeta | null>;
  setScimTokenHash(
    tenantId: string,
    record: { readonly tokenHash: string; readonly tokenPrefix: string; readonly rotatedAt: string },
  ): void | Promise<void>;
  verifyScimToken(tenantId: string, rawToken: string): boolean | Promise<boolean>;
  revokeScimToken(tenantId: string): boolean | Promise<boolean>;
  close?(): void | Promise<void>;
}

interface TenantSsoCaller {
  readonly tenantId: string;
  readonly actorId?: string;
  readonly roles?: readonly string[];
  readonly isTenantAdmin?: boolean;
}

interface TenantSsoCheck {
  readonly id: string;
  readonly label: string;
  readonly ok: boolean;
  readonly detail: string;
}

interface TenantSsoRequestOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly bound: Bound;
  readonly store: TenantSsoStore;
  readonly authenticate: (req: IncomingMessage) => TenantSsoCaller | null | Promise<TenantSsoCaller | null>;
  /** Explicit tenant-admin predicate; falls back to `caller.isTenantAdmin` or role check. */
  readonly isTenantAdmin?: (caller: TenantSsoCaller) => boolean;
  /** Roles granted tenant SSO/SCIM administration access (default `['admin', 'owner', 'tenant_admin']`). */
  readonly adminRoles?: readonly string[];
  /** Base origin/URL used to derive Service Provider and SCIM endpoint URLs. */
  readonly baseUrl?: string;
  /** Allow loopback/private IdP URL literals for local integration tests (default `false`). Still requires `https://`. */
  readonly allowPrivateUrls?: boolean;
  /** Injectable HTTP fetch implementation for deterministic offline connection tests. */
  readonly fetch?: typeof fetch;
  /** Optional custom connection validator overriding default checks on `POST /api/tenant/sso/test`. */
  readonly validateConnection?: (provider: TenantSsoProviderConfig) => Promise<readonly TenantSsoCheck[]>;
  /** Injectable clock seam for deterministic timestamps (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Maximum JSON body size in bytes (default 64 KiB). */
  readonly maxBodyBytes?: number;
  /** Route prefix for SSO endpoints (default `'/api/tenant/sso'`). */
  readonly ssoBasePath?: string;
  /** Route prefix for SCIM endpoints (default `'/api/tenant/scim'`). */
  readonly scimBasePath?: string;
}

class ValidationError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}

function assertTenantId(tenantId: string): void {
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    throw new Error(`Invalid tenant id "${String(tenantId)}".`);
  }
}

function qualifyPostgres(schema: string, table: string): string {
  if (!SCHEMA_IDENT_RE.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema identifier "${schema}".`);
  }
  return `"${schema}"."${table}"`;
}

function deriveSecretKey(secretKey?: string | Buffer): Buffer {
  if (secretKey !== undefined) {
    return createHash('sha256').update(secretKey).digest();
  }
  const envKey = process.env.MISTRI_SSO_SECRET_KEY;
  if (envKey && envKey.trim()) {
    return createHash('sha256').update(envKey, 'utf8').digest();
  }
  return randomBytes(32);
}

function sealSecret(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function rowToProvider(row: Record<string, unknown>): TenantSsoProviderConfig {
  const kind = row.kind === 'oidc' ? 'oidc' : 'saml';
  let domains: string[] = [];
  try {
    const parsed = JSON.parse(String(row.domains_json ?? '[]')) as unknown;
    if (Array.isArray(parsed)) {
      domains = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    domains = [];
  }
  const enabled = row.enabled === true || row.enabled === 1 || row.enabled === '1';
  const displayName = String(row.display_name ?? '');
  const createdAt = typeof row.created_at === 'string' ? row.created_at : undefined;
  const updatedAt = typeof row.updated_at === 'string' ? row.updated_at : undefined;

  if (kind === 'saml') {
    const certificatePem = typeof row.certificate_pem === 'string' && row.certificate_pem.length > 0 ? row.certificate_pem : undefined;
    const metadataUrl = typeof row.metadata_url === 'string' && row.metadata_url.length > 0 ? row.metadata_url : undefined;
    return Object.freeze({
      kind: 'saml' as const,
      displayName,
      enabled,
      domains: Object.freeze(domains),
      idpEntityId: String(row.idp_entity_id ?? ''),
      ssoUrl: String(row.sso_url ?? ''),
      ...(certificatePem !== undefined ? { certificatePem } : {}),
      ...(metadataUrl !== undefined ? { metadataUrl } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  }

  const discoveryUrl = typeof row.discovery_url === 'string' && row.discovery_url.length > 0 ? row.discovery_url : undefined;
  const hasClientSecret = typeof row.client_secret_enc === 'string' && row.client_secret_enc.length > 0;
  return Object.freeze({
    kind: 'oidc' as const,
    displayName,
    enabled,
    domains: Object.freeze(domains),
    issuer: String(row.issuer ?? ''),
    clientId: String(row.client_id ?? ''),
    hasClientSecret,
    ...(discoveryUrl !== undefined ? { discoveryUrl } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  });
}

function sqliteSchemaStatements(): readonly string[] {
  return Object.freeze([
    `CREATE TABLE IF NOT EXISTS "${SQLITE_PROVIDERS_TABLE}" (
      tenant_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('saml', 'oidc')),
      display_name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      domains_json TEXT NOT NULL,
      idp_entity_id TEXT,
      sso_url TEXT,
      certificate_pem TEXT,
      metadata_url TEXT,
      issuer TEXT,
      client_id TEXT,
      client_secret_enc TEXT,
      discovery_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS "${SQLITE_SCIM_TABLE}" (
      tenant_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      token_prefix TEXT NOT NULL,
      rotated_at TEXT NOT NULL
    )`,
  ]);
}

/**
 * Idempotently provision the SQLite tables backing tenant SSO providers and
 * hashed SCIM bearer tokens.
 */
export function provisionSqliteTenantSsoStore(dbOrPath: DatabaseSync | string): {
  readonly version: typeof TENANT_SSO_SCHEMA_VERSION;
  readonly provisioned: boolean;
  readonly db: DatabaseSync;
} {
  const ownsDb = typeof dbOrPath === 'string';
  const db = ownsDb ? new DatabaseSync(dbOrPath) : dbOrPath;
  const existing = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(SQLITE_PROVIDERS_TABLE) as
    | { name?: unknown }
    | undefined;
  const present = Boolean(existing?.name);
  for (const stmt of sqliteSchemaStatements()) {
    db.exec(stmt);
  }
  return Object.freeze({ version: TENANT_SSO_SCHEMA_VERSION, provisioned: !present, db });
}

interface SqliteTenantSsoStoreOptions {
  /** SQLite file path or `:memory:` (default `:memory:`). Ignored when `db` is supplied. */
  readonly path?: string;
  /** Existing `DatabaseSync` instance (caller retains lifecycle ownership unless `close()` is called). */
  readonly db?: DatabaseSync;
  /** Clock seam for deterministic timestamps (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Secret key used to AES-256-GCM seal OIDC client secrets at rest. */
  readonly secretKey?: string | Buffer;
}

/**
 * Create a SQLite-backed `TenantSsoStore` with strict `tenant_id` partitioning,
 * sealed OIDC client secrets, and SHA-256 hashed SCIM bearer tokens.
 */
export function createSqliteTenantSsoStore(options: SqliteTenantSsoStoreOptions = {}): TenantSsoStore {
  const ownsDb = !options.db;
  const { db } = provisionSqliteTenantSsoStore(options.db ?? options.path ?? ':memory:');
  const now = options.now ?? Date.now;
  const key = deriveSecretKey(options.secretKey);
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error('Tenant SSO store is closed.');
  };

  const selectProvider = db.prepare(
    `SELECT tenant_id, kind, display_name, enabled, domains_json, idp_entity_id, sso_url, certificate_pem, metadata_url,
            issuer, client_id, client_secret_enc, discovery_url, created_at, updated_at
     FROM "${SQLITE_PROVIDERS_TABLE}"
     WHERE tenant_id = ?`,
  );

  const upsertProvider = db.prepare(
    `INSERT INTO "${SQLITE_PROVIDERS_TABLE}" (
       tenant_id, kind, display_name, enabled, domains_json, idp_entity_id, sso_url, certificate_pem, metadata_url,
       issuer, client_id, client_secret_enc, discovery_url, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id) DO UPDATE SET
       kind = excluded.kind,
       display_name = excluded.display_name,
       enabled = excluded.enabled,
       domains_json = excluded.domains_json,
       idp_entity_id = excluded.idp_entity_id,
       sso_url = excluded.sso_url,
       certificate_pem = excluded.certificate_pem,
       metadata_url = excluded.metadata_url,
       issuer = excluded.issuer,
       client_id = excluded.client_id,
       client_secret_enc = excluded.client_secret_enc,
       discovery_url = excluded.discovery_url,
       updated_at = excluded.updated_at`,
  );

  const deleteProviderStmt = db.prepare(`DELETE FROM "${SQLITE_PROVIDERS_TABLE}" WHERE tenant_id = ?`);

  const selectScim = db.prepare(
    `SELECT tenant_id, token_hash, token_prefix, rotated_at
     FROM "${SQLITE_SCIM_TABLE}"
     WHERE tenant_id = ?`,
  );

  const upsertScim = db.prepare(
    `INSERT INTO "${SQLITE_SCIM_TABLE}" (tenant_id, token_hash, token_prefix, rotated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (tenant_id) DO UPDATE SET
       token_hash = excluded.token_hash,
       token_prefix = excluded.token_prefix,
       rotated_at = excluded.rotated_at`,
  );

  const deleteScimStmt = db.prepare(`DELETE FROM "${SQLITE_SCIM_TABLE}" WHERE tenant_id = ?`);

  return Object.freeze({
    getProvider(tenantId: string): TenantSsoProviderConfig | null {
      assertOpen();
      assertTenantId(tenantId);
      const row = selectProvider.get(tenantId) as Record<string, unknown> | undefined;
      return row ? rowToProvider(row) : null;
    },

    saveProvider(tenantId: string, input: TenantSsoProviderWriteInput): TenantSsoProviderConfig {
      assertOpen();
      assertTenantId(tenantId);
      const existing = selectProvider.get(tenantId) as Record<string, unknown> | undefined;
      const timestamp = new Date(now()).toISOString();
      const createdAt = typeof existing?.created_at === 'string' ? existing.created_at : timestamp;

      let nextSecretEnc: string | null = null;
      if (input.kind === 'oidc') {
        if (typeof input.clientSecret === 'string' && input.clientSecret.length > 0) {
          nextSecretEnc = sealSecret(input.clientSecret, key);
        } else if (input.clientSecret === null) {
          nextSecretEnc = null;
        } else if (existing?.kind === 'oidc' && typeof existing.client_secret_enc === 'string' && existing.client_secret_enc.length > 0) {
          nextSecretEnc = existing.client_secret_enc;
        }
      }

      upsertProvider.run(
        tenantId,
        input.kind,
        input.displayName,
        input.enabled ? 1 : 0,
        JSON.stringify([...input.domains]),
        input.kind === 'saml' ? (input.idpEntityId ?? null) : null,
        input.kind === 'saml' ? (input.ssoUrl ?? null) : null,
        input.kind === 'saml' ? (input.certificatePem ?? null) : null,
        input.kind === 'saml' ? (input.metadataUrl ?? null) : null,
        input.kind === 'oidc' ? (input.issuer ?? null) : null,
        input.kind === 'oidc' ? (input.clientId ?? null) : null,
        nextSecretEnc,
        input.kind === 'oidc' ? (input.discoveryUrl ?? null) : null,
        createdAt,
        timestamp,
      );

      const saved = selectProvider.get(tenantId) as Record<string, unknown>;
      return rowToProvider(saved);
    },

    deleteProvider(tenantId: string): boolean {
      assertOpen();
      assertTenantId(tenantId);
      const res = deleteProviderStmt.run(tenantId);
      return Number(res.changes ?? 0) > 0;
    },

    getScimTokenMeta(tenantId: string): TenantScimTokenMeta | null {
      assertOpen();
      assertTenantId(tenantId);
      const row = selectScim.get(tenantId) as Record<string, unknown> | undefined;
      if (!row) return null;
      return Object.freeze({
        tokenPrefix: String(row.token_prefix),
        rotatedAt: String(row.rotated_at),
      });
    },

    setScimTokenHash(
      tenantId: string,
      record: { readonly tokenHash: string; readonly tokenPrefix: string; readonly rotatedAt: string },
    ): void {
      assertOpen();
      assertTenantId(tenantId);
      upsertScim.run(tenantId, record.tokenHash, record.tokenPrefix, record.rotatedAt);
    },

    verifyScimToken(tenantId: string, rawToken: string): boolean {
      assertOpen();
      assertTenantId(tenantId);
      if (typeof rawToken !== 'string' || !rawToken) return false;
      const row = selectScim.get(tenantId) as Record<string, unknown> | undefined;
      if (!row || typeof row.token_hash !== 'string') return false;
      return timingSafeHexEqual(row.token_hash, sha256Hex(rawToken));
    },

    revokeScimToken(tenantId: string): boolean {
      assertOpen();
      assertTenantId(tenantId);
      const res = deleteScimStmt.run(tenantId);
      return Number(res.changes ?? 0) > 0;
    },

    close(): void {
      if (closed) return;
      closed = true;
      if (ownsDb) db.close();
    },
  });
}

/** Build idempotent PostgreSQL DDL statements for the tenant SSO & SCIM tables in the `mistri` schema. */
export function postgresTenantSsoSchemaStatements(schema: string = RUNTIME_SCHEMA): readonly string[] {
  const providersTable = qualifyPostgres(schema, POSTGRES_PROVIDERS_TABLE);
  const scimTable = qualifyPostgres(schema, POSTGRES_SCIM_TABLE);
  return Object.freeze([
    `CREATE TABLE IF NOT EXISTS ${providersTable} (
      tenant_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('saml', 'oidc')),
      display_name TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      domains_json TEXT NOT NULL,
      idp_entity_id TEXT,
      sso_url TEXT,
      certificate_pem TEXT,
      metadata_url TEXT,
      issuer TEXT,
      client_id TEXT,
      client_secret_enc TEXT,
      discovery_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${scimTable} (
      tenant_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      token_prefix TEXT NOT NULL,
      rotated_at TEXT NOT NULL
    )`,
  ]);
}

/**
 * Provision the PostgreSQL tenant SSO and SCIM token tables idempotently inside
 * the `mistri` runtime schema. Accepts either a `postgres://` URL or a `PgQuery` client/pool.
 */
export async function provisionPostgresTenantSsoStore(
  poolOrUrl: string | PgQuery,
  options: { readonly schema?: string } = {},
): Promise<{ readonly version: typeof TENANT_SSO_SCHEMA_VERSION; readonly provisioned: boolean }> {
  const schema = options.schema ?? RUNTIME_SCHEMA;
  const statements = postgresTenantSsoSchemaStatements(schema);

  const applyWith = async (client: PgQuery) => {
    const existing = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`, [
      schema,
      POSTGRES_PROVIDERS_TABLE,
    ]);
    const present = existing.rows.length > 0;
    for (const stmt of statements) {
      await client.query(stmt);
    }
    return Object.freeze({ version: TENANT_SSO_SCHEMA_VERSION, provisioned: !present });
  };

  if (typeof poolOrUrl === 'string') {
    if (!/^postgres(ql)?:\/\//i.test(poolOrUrl)) {
      throw new Error('Tenant SSO provisioning requires a postgres:// URL.');
    }
    return withPostgresMaintenanceTransaction(poolOrUrl, applyWith);
  }
  if (poolOrUrl && typeof poolOrUrl.query === 'function') {
    return applyWith(poolOrUrl);
  }
  throw new Error('Tenant SSO provisioning requires a postgres:// URL or PgQuery client.');
}

interface PostgresTenantSsoStoreOptions {
  /** PostgreSQL schema containing the SSO/SCIM tables (default `RUNTIME_SCHEMA`, i.e. `mistri`). */
  readonly schema?: string;
  /** Clock seam for deterministic timestamps (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Secret key used to AES-256-GCM seal OIDC client secrets at rest. */
  readonly secretKey?: string | Buffer;
}

/**
 * Create a PostgreSQL-backed `TenantSsoStore` in the `mistri` schema with full
 * storage parity to `createSqliteTenantSsoStore`.
 */
export function createPostgresTenantSsoStore(pool: PgQuery, options: PostgresTenantSsoStoreOptions = {}): TenantSsoStore {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('createPostgresTenantSsoStore requires a PostgreSQL PgQuery pool or client.');
  }
  const schema = options.schema ?? RUNTIME_SCHEMA;
  const providersTable = qualifyPostgres(schema, POSTGRES_PROVIDERS_TABLE);
  const scimTable = qualifyPostgres(schema, POSTGRES_SCIM_TABLE);
  const now = options.now ?? Date.now;
  const key = deriveSecretKey(options.secretKey);
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error('Tenant SSO store is closed.');
  };

  return Object.freeze({
    async getProvider(tenantId: string): Promise<TenantSsoProviderConfig | null> {
      assertOpen();
      assertTenantId(tenantId);
      const res = await pool.query(
        `SELECT tenant_id, kind, display_name, enabled, domains_json, idp_entity_id, sso_url, certificate_pem, metadata_url,
                issuer, client_id, client_secret_enc, discovery_url, created_at, updated_at
         FROM ${providersTable}
         WHERE tenant_id = $1`,
        [tenantId],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? rowToProvider(row) : null;
    },

    async saveProvider(tenantId: string, input: TenantSsoProviderWriteInput): Promise<TenantSsoProviderConfig> {
      assertOpen();
      assertTenantId(tenantId);
      const existingRes = await pool.query(`SELECT kind, client_secret_enc, created_at FROM ${providersTable} WHERE tenant_id = $1`, [
        tenantId,
      ]);
      const existing = existingRes.rows[0] as Record<string, unknown> | undefined;
      const timestamp = new Date(now()).toISOString();
      const createdAt = typeof existing?.created_at === 'string' ? existing.created_at : timestamp;

      let nextSecretEnc: string | null = null;
      if (input.kind === 'oidc') {
        if (typeof input.clientSecret === 'string' && input.clientSecret.length > 0) {
          nextSecretEnc = sealSecret(input.clientSecret, key);
        } else if (input.clientSecret === null) {
          nextSecretEnc = null;
        } else if (existing?.kind === 'oidc' && typeof existing.client_secret_enc === 'string' && existing.client_secret_enc.length > 0) {
          nextSecretEnc = existing.client_secret_enc;
        }
      }

      const savedRes = await pool.query(
        `INSERT INTO ${providersTable} (
           tenant_id, kind, display_name, enabled, domains_json, idp_entity_id, sso_url, certificate_pem, metadata_url,
           issuer, client_id, client_secret_enc, discovery_url, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (tenant_id) DO UPDATE SET
           kind = EXCLUDED.kind,
           display_name = EXCLUDED.display_name,
           enabled = EXCLUDED.enabled,
           domains_json = EXCLUDED.domains_json,
           idp_entity_id = EXCLUDED.idp_entity_id,
           sso_url = EXCLUDED.sso_url,
           certificate_pem = EXCLUDED.certificate_pem,
           metadata_url = EXCLUDED.metadata_url,
           issuer = EXCLUDED.issuer,
           client_id = EXCLUDED.client_id,
           client_secret_enc = EXCLUDED.client_secret_enc,
           discovery_url = EXCLUDED.discovery_url,
           updated_at = EXCLUDED.updated_at
         RETURNING tenant_id, kind, display_name, enabled, domains_json, idp_entity_id, sso_url, certificate_pem, metadata_url,
                   issuer, client_id, client_secret_enc, discovery_url, created_at, updated_at`,
        [
          tenantId,
          input.kind,
          input.displayName,
          input.enabled,
          JSON.stringify([...input.domains]),
          input.kind === 'saml' ? (input.idpEntityId ?? null) : null,
          input.kind === 'saml' ? (input.ssoUrl ?? null) : null,
          input.kind === 'saml' ? (input.certificatePem ?? null) : null,
          input.kind === 'saml' ? (input.metadataUrl ?? null) : null,
          input.kind === 'oidc' ? (input.issuer ?? null) : null,
          input.kind === 'oidc' ? (input.clientId ?? null) : null,
          nextSecretEnc,
          input.kind === 'oidc' ? (input.discoveryUrl ?? null) : null,
          createdAt,
          timestamp,
        ],
      );
      return rowToProvider(savedRes.rows[0] as Record<string, unknown>);
    },

    async deleteProvider(tenantId: string): Promise<boolean> {
      assertOpen();
      assertTenantId(tenantId);
      const res = await pool.query(`DELETE FROM ${providersTable} WHERE tenant_id = $1 RETURNING tenant_id`, [tenantId]);
      return (res.rowCount ?? res.rows.length) > 0;
    },

    async getScimTokenMeta(tenantId: string): Promise<TenantScimTokenMeta | null> {
      assertOpen();
      assertTenantId(tenantId);
      const res = await pool.query(`SELECT token_prefix, rotated_at FROM ${scimTable} WHERE tenant_id = $1`, [tenantId]);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      if (!row) return null;
      return Object.freeze({
        tokenPrefix: String(row.token_prefix),
        rotatedAt: String(row.rotated_at),
      });
    },

    async setScimTokenHash(
      tenantId: string,
      record: { readonly tokenHash: string; readonly tokenPrefix: string; readonly rotatedAt: string },
    ): Promise<void> {
      assertOpen();
      assertTenantId(tenantId);
      await pool.query(
        `INSERT INTO ${scimTable} (tenant_id, token_hash, token_prefix, rotated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET
           token_hash = EXCLUDED.token_hash,
           token_prefix = EXCLUDED.token_prefix,
           rotated_at = EXCLUDED.rotated_at`,
        [tenantId, record.tokenHash, record.tokenPrefix, record.rotatedAt],
      );
    },

    async verifyScimToken(tenantId: string, rawToken: string): Promise<boolean> {
      assertOpen();
      assertTenantId(tenantId);
      if (typeof rawToken !== 'string' || !rawToken) return false;
      const res = await pool.query(`SELECT token_hash FROM ${scimTable} WHERE tenant_id = $1`, [tenantId]);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      if (!row || typeof row.token_hash !== 'string') return false;
      return timingSafeHexEqual(row.token_hash, sha256Hex(rawToken));
    },

    async revokeScimToken(tenantId: string): Promise<boolean> {
      assertOpen();
      assertTenantId(tenantId);
      const res = await pool.query(`DELETE FROM ${scimTable} WHERE tenant_id = $1 RETURNING tenant_id`, [tenantId]);
      return (res.rowCount ?? res.rows.length) > 0;
    },

    close(): void {
      closed = true;
    },
  });
}

function hasControlOrNul(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain') {
    return true;
  }
  const ipFamily = isIP(host);
  if (ipFamily === 4) {
    const [a, b] = host.split('.').map(Number);
    return isPrivateIpv4Octets(a!, b!);
  }
  if (ipFamily === 6) {
    const groups = ipv6Groups(host);
    if (!groups) return true;
    const allZero = groups.every((g) => g === 0);
    if (allZero) return true;
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true;
    // IPv4-mapped IPv6 `::ffff:a.b.c.d`
    const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    if (isV4Mapped) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      return isPrivateIpv4Octets(a, b);
    }
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((groups[0]! & 0xfe00) === 0xfc00) return true;
    if ((groups[0]! & 0xffc0) === 0xfe80) return true;
    if ((groups[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  // Single-label internal hostnames (e.g. `metadata`, `intranet`) have no dot.
  if (!host.includes('.')) return true;
  return false;
}

function validateIdpUrl(raw: unknown, field: string, allowPrivateUrls: boolean): string {
  if (typeof raw !== 'string') {
    throw new ValidationError(400, 'invalid_url', `"${field}" must be a valid https:// URL.`);
  }
  if (raw.includes('\0')) {
    throw new ValidationError(400, 'invalid_url', `"${field}" must not contain NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasControlOrWhitespace(trimmed)) {
    throw new ValidationError(400, 'invalid_url', `"${field}" must be a valid https:// URL without spaces or control characters.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(400, 'invalid_url', `"${field}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new ValidationError(400, 'invalid_url', `"${field}" must use the https:// scheme.`);
  }
  if (!parsed.hostname) {
    throw new ValidationError(400, 'invalid_url', `"${field}" must include a hostname.`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new ValidationError(400, 'invalid_url', `"${field}" must not include credentials or URL fragments.`);
  }
  const schemeSep = trimmed.indexOf('://');
  const authority = schemeSep >= 0 ? (trimmed.slice(schemeSep + 3).split(/[/?#]/, 1)[0] ?? '') : '';
  if (authority.includes('@')) {
    throw new ValidationError(400, 'invalid_url', `"${field}" must not include credentials.`);
  }
  if (!allowPrivateUrls && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new ValidationError(400, 'invalid_url', `"${field}" cannot target a loopback or private network address.`);
  }
  return parsed.href;
}

function validateDomains(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ValidationError(400, 'invalid_domain', '"domains" must be a non-empty array of lowercase hostnames.');
  }
  if (raw.length > 50) {
    throw new ValidationError(400, 'invalid_domain', 'At most 50 domains may be configured per tenant.');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item.includes('\0')) {
      throw new ValidationError(400, 'invalid_domain', 'Each domain must be a lowercase RFC hostname string.');
    }
    if (/\s/.test(item) || !EMAIL_DOMAIN.test(item) || isIP(item) !== 0) {
      throw new ValidationError(
        400,
        'invalid_domain',
        `Invalid domain "${item}": expected a lowercase RFC hostname such as "acme.com" with no wildcards, paths, or spaces.`,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return Object.freeze(out);
}

function validateCertificatePem(raw: unknown): string {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new ValidationError(400, 'invalid_certificate', '"certificatePem" must be a PEM-encoded X.509 certificate.');
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith('-----BEGIN CERTIFICATE-----') || !trimmed.includes('-----END CERTIFICATE-----')) {
    throw new ValidationError(
      400,
      'invalid_certificate',
      '"certificatePem" must begin with "-----BEGIN CERTIFICATE-----" and end with "-----END CERTIFICATE-----".',
    );
  }
  if (trimmed.length > 32 * 1024) {
    throw new ValidationError(400, 'invalid_certificate', '"certificatePem" exceeds maximum allowed size.');
  }
  return trimmed;
}

function validateProviderPayload(body: Record<string, unknown>, allowPrivateUrls: boolean): TenantSsoProviderWriteInput {
  const kind = body.kind;
  if (kind !== 'saml' && kind !== 'oidc') {
    throw new ValidationError(400, 'invalid_kind', '"kind" must be "saml" or "oidc".');
  }

  if (typeof body.displayName !== 'string' || body.displayName.includes('\0') || hasControlOrNul(body.displayName)) {
    throw new ValidationError(400, 'invalid_display_name', '"displayName" must be a non-empty string.');
  }
  const displayName = body.displayName.trim();
  if (!displayName || displayName.length > 120) {
    throw new ValidationError(400, 'invalid_display_name', '"displayName" must be between 1 and 120 characters.');
  }

  const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
  const domains = validateDomains(body.domains);

  if (kind === 'saml') {
    if (typeof body.idpEntityId !== 'string' || hasControlOrNul(body.idpEntityId) || !body.idpEntityId.trim()) {
      throw new ValidationError(400, 'invalid_entity_id', '"idpEntityId" is required for SAML 2.0 providers.');
    }
    const idpEntityId = body.idpEntityId.trim();
    if (idpEntityId.length > 1024) {
      throw new ValidationError(400, 'invalid_entity_id', '"idpEntityId" must be 1024 characters or fewer.');
    }
    const ssoUrl = validateIdpUrl(body.ssoUrl, 'ssoUrl', allowPrivateUrls);
    const hasCert = typeof body.certificatePem === 'string' && body.certificatePem.trim().length > 0;
    const hasMeta = typeof body.metadataUrl === 'string' && body.metadataUrl.trim().length > 0;
    if (!hasCert && !hasMeta) {
      throw new ValidationError(400, 'missing_saml_trust', 'Provide either "certificatePem" or "metadataUrl" for SAML 2.0 providers.');
    }
    const certificatePem = hasCert ? validateCertificatePem(body.certificatePem) : undefined;
    const metadataUrl = hasMeta ? validateIdpUrl(body.metadataUrl, 'metadataUrl', allowPrivateUrls) : undefined;
    return Object.freeze({
      kind: 'saml',
      displayName,
      enabled,
      domains,
      idpEntityId,
      ssoUrl,
      ...(certificatePem !== undefined ? { certificatePem } : {}),
      ...(metadataUrl !== undefined ? { metadataUrl } : {}),
    });
  }

  // OIDC
  const issuer = validateIdpUrl(body.issuer, 'issuer', allowPrivateUrls);
  if (typeof body.clientId !== 'string' || hasControlOrNul(body.clientId) || !body.clientId.trim()) {
    throw new ValidationError(400, 'invalid_client_id', '"clientId" is required for OIDC providers.');
  }
  const clientId = body.clientId.trim();
  if (clientId.length > 256) {
    throw new ValidationError(400, 'invalid_client_id', '"clientId" must be 256 characters or fewer.');
  }

  let clientSecret: string | null | undefined;
  if (body.clientSecret === null) {
    clientSecret = null;
  } else if (body.clientSecret !== undefined) {
    if (typeof body.clientSecret !== 'string' || body.clientSecret.includes('\0')) {
      throw new ValidationError(400, 'invalid_client_secret', '"clientSecret" must be a string without NUL bytes.');
    }
    if (body.clientSecret.length > 4096) {
      throw new ValidationError(400, 'invalid_client_secret', '"clientSecret" exceeds maximum allowed length.');
    }
    clientSecret = body.clientSecret.length > 0 ? body.clientSecret : undefined;
  }

  const discoveryUrl =
    typeof body.discoveryUrl === 'string' && body.discoveryUrl.trim().length > 0
      ? validateIdpUrl(body.discoveryUrl, 'discoveryUrl', allowPrivateUrls)
      : undefined;

  return Object.freeze({
    kind: 'oidc',
    displayName,
    enabled,
    domains,
    issuer,
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(discoveryUrl !== undefined ? { discoveryUrl } : {}),
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new ValidationError(413, 'payload_too_large', `Request body exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    throw new ValidationError(400, 'invalid_json', 'A JSON object body is required.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError(400, 'invalid_json', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function resolveBaseUrl(req: IncomingMessage, configuredBaseUrl?: string): string {
  if (configuredBaseUrl && configuredBaseUrl.trim()) {
    return configuredBaseUrl.trim().replace(/\/+$/, '');
  }
  const host = (req.headers.host ?? 'localhost').trim();
  const isLoopback = /^(localhost|127\.0\.0\.1|\[::1\]|::1)(:\d+)?$/i.test(host);
  const proto = (req.socket as { encrypted?: boolean } | undefined)?.encrypted || !isLoopback ? 'https' : 'http';
  return `${proto}://${host}`;
}

function buildServiceProvider(baseUrl: string, tenantId: string) {
  const encoded = encodeURIComponent(tenantId);
  return Object.freeze({
    acsUrl: `${baseUrl}/api/auth/sso/saml2/sp/acs/${encoded}`,
    entityId: `${baseUrl}/api/auth/sso/saml2/sp/metadata?providerId=${encoded}`,
    callbackUrl: `${baseUrl}/api/auth/oauth2/callback/${encoded}`,
  });
}

function buildScimConfig(baseUrl: string, tokenMeta: TenantScimTokenMeta | null, domains: readonly string[]): TenantScimConfig {
  return Object.freeze({
    enabled: tokenMeta !== null,
    endpointUrl: `${baseUrl}/api/auth/scim/v2`,
    hasToken: tokenMeta !== null,
    tokenPrefix: tokenMeta?.tokenPrefix ?? null,
    rotatedAt: tokenMeta?.rotatedAt ?? null,
    domains: Object.freeze([...domains]),
  });
}

async function runConnectionChecks(
  provider: TenantSsoProviderConfig,
  options: {
    readonly allowPrivateUrls: boolean;
    readonly fetchImpl: typeof fetch;
    readonly nowMs: number;
  },
): Promise<readonly TenantSsoCheck[]> {
  const checks: TenantSsoCheck[] = [];

  if (provider.kind === 'saml') {
    const requiredOk =
      Boolean(provider.displayName.trim()) &&
      provider.domains.length > 0 &&
      Boolean(provider.idpEntityId.trim()) &&
      Boolean(provider.ssoUrl.trim()) &&
      Boolean(provider.certificatePem || provider.metadataUrl);
    checks.push({
      id: 'required_fields',
      label: 'Required SAML fields',
      ok: requiredOk,
      detail: requiredOk
        ? 'Entity ID, SSO URL, domains, and trust material are configured.'
        : 'One or more required SAML fields are missing.',
    });

    try {
      validateIdpUrl(provider.ssoUrl, 'ssoUrl', options.allowPrivateUrls);
      checks.push({
        id: 'sso_url',
        label: 'SAML SSO URL',
        ok: true,
        detail: `Validated HTTPS endpoint ${provider.ssoUrl}.`,
      });
    } catch (err) {
      checks.push({
        id: 'sso_url',
        label: 'SAML SSO URL',
        ok: false,
        detail: err instanceof Error ? err.message : 'Invalid SAML SSO URL.',
      });
    }

    if (provider.certificatePem) {
      try {
        const cert = new X509Certificate(provider.certificatePem);
        const validToMs = Date.parse(cert.validTo);
        const expired = Number.isFinite(validToMs) && validToMs <= options.nowMs;
        checks.push({
          id: 'certificate',
          label: 'Signing certificate',
          ok: !expired,
          detail: expired ? `Certificate expired on ${cert.validTo}.` : `Valid X.509 certificate (expires ${cert.validTo}).`,
        });
      } catch {
        checks.push({
          id: 'certificate',
          label: 'Signing certificate',
          ok: false,
          detail: 'Certificate PEM could not be parsed as a valid X.509 certificate.',
        });
      }
    }

    if (provider.metadataUrl) {
      try {
        validateIdpUrl(provider.metadataUrl, 'metadataUrl', options.allowPrivateUrls);
        const res = await options.fetchImpl(provider.metadataUrl, {
          method: 'GET',
          headers: { accept: 'application/samlmetadata+xml, application/xml, text/xml' },
          signal: AbortSignal.timeout(DEFAULT_TEST_TIMEOUT_MS),
        });
        const text = await res.text();
        const looksXml = res.ok && /EntityDescriptor/i.test(text);
        checks.push({
          id: 'metadata_url',
          label: 'SAML metadata URL',
          ok: looksXml,
          detail: !res.ok
            ? `Metadata endpoint returned HTTP ${res.status}.`
            : looksXml
              ? 'Fetched SAML metadata document containing EntityDescriptor.'
              : 'Metadata response did not contain a SAML EntityDescriptor.',
        });
      } catch (err) {
        checks.push({
          id: 'metadata_url',
          label: 'SAML metadata URL',
          ok: false,
          detail: err instanceof Error ? `Metadata fetch failed: ${err.message}` : 'Metadata fetch failed.',
        });
      }
    }

    return Object.freeze(checks);
  }

  // OIDC checks
  const requiredOk =
    Boolean(provider.displayName.trim()) &&
    provider.domains.length > 0 &&
    Boolean(provider.issuer.trim()) &&
    Boolean(provider.clientId.trim());
  checks.push({
    id: 'required_fields',
    label: 'Required OIDC fields',
    ok: requiredOk,
    detail: requiredOk ? 'Issuer, client ID, and domains are configured.' : 'One or more required OIDC fields are missing.',
  });

  const discoveryTarget = provider.discoveryUrl ?? `${provider.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  try {
    validateIdpUrl(discoveryTarget, provider.discoveryUrl ? 'discoveryUrl' : 'issuer', options.allowPrivateUrls);
    const res = await options.fetchImpl(discoveryTarget, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(DEFAULT_TEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      checks.push({
        id: 'discovery_url',
        label: 'OIDC discovery document',
        ok: false,
        detail: `Discovery endpoint returned HTTP ${res.status}.`,
      });
    } else {
      const doc = (await res.json()) as Record<string, unknown>;
      const hasEndpoints = typeof doc.authorization_endpoint === 'string' && typeof doc.token_endpoint === 'string';
      const issuerMatches = typeof doc.issuer !== 'string' || doc.issuer.replace(/\/+$/, '') === provider.issuer.replace(/\/+$/, '');
      const ok = hasEndpoints && issuerMatches;
      checks.push({
        id: 'discovery_url',
        label: 'OIDC discovery document',
        ok,
        detail: !hasEndpoints
          ? 'Discovery document is missing authorization_endpoint or token_endpoint.'
          : !issuerMatches
            ? `Discovery issuer "${String(doc.issuer)}" does not match configured issuer "${provider.issuer}".`
            : 'Discovery document verified with authorization and token endpoints.',
      });
    }
  } catch (err) {
    checks.push({
      id: 'discovery_url',
      label: 'OIDC discovery document',
      ok: false,
      detail: err instanceof Error ? `Discovery fetch failed: ${err.message}` : 'Discovery fetch failed.',
    });
  }

  checks.push({
    id: 'client_credentials',
    label: 'Client configuration',
    ok: Boolean(provider.clientId.trim()),
    detail: provider.hasClientSecret ? 'Confidential client with secret stored.' : 'Public client configured (PKCE).',
  });

  return Object.freeze(checks);
}

/** True when `caller` is authorized to administer tenant SSO and SCIM settings. */
export function isTenantAdmin(caller: TenantSsoCaller | null | undefined, adminRoles: readonly string[] = DEFAULT_ADMIN_ROLES): boolean {
  if (!caller || typeof caller.tenantId !== 'string' || !caller.tenantId.trim()) return false;
  if (typeof caller.isTenantAdmin === 'boolean') return caller.isTenantAdmin;
  if (!Array.isArray(caller.roles)) return false;
  const allowed = new Set(adminRoles);
  return caller.roles.some((role) => typeof role === 'string' && allowed.has(role));
}

/**
 * Handle self-serve tenant SSO (`/api/tenant/sso*`) and SCIM (`/api/tenant/scim*`)
 * HTTP requests. Returns `false` when the request path does not belong to these routes.
 */
export async function handleTenantSsoRequest(options: TenantSsoRequestOptions): Promise<boolean> {
  const { req, res, bound, store } = options;
  const ssoBase = (options.ssoBasePath ?? TENANT_SSO_BASE_PATH).replace(/\/+$/, '') || TENANT_SSO_BASE_PATH;
  const scimBase = (options.scimBasePath ?? TENANT_SCIM_BASE_PATH).replace(/\/+$/, '') || TENANT_SCIM_BASE_PATH;

  const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

  const isSsoPath = pathname === ssoBase || pathname.startsWith(`${ssoBase}/`);
  const isScimPath = pathname === scimBase || pathname.startsWith(`${scimBase}/`);
  if (!isSsoPath && !isScimPath) {
    return false;
  }

  const method = (req.method ?? 'GET').toUpperCase();

  // Enforce Host, Origin, and JSON write protection on every request.
  const refused = doorRefusal(req, bound, { writing: method !== 'GET' });
  if (refused) {
    sendJson(res, 403, { error: refused.error, code: 'forbidden' });
    return true;
  }

  // Require authenticated caller.
  let caller: TenantSsoCaller | null = null;
  try {
    caller = await options.authenticate(req);
  } catch {
    sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
    return true;
  }
  if (!caller || typeof caller.tenantId !== 'string' || !caller.tenantId.trim()) {
    sendJson(res, 401, { error: 'Authentication required.', code: 'unauthorized' });
    return true;
  }

  const tenantId = caller.tenantId.trim();
  if (!TENANT_ID_RE.test(tenantId)) {
    sendJson(res, 403, { error: 'Invalid tenant context.', code: 'forbidden' });
    return true;
  }

  // Fail closed on any cross-tenant header or query mismatch.
  const headerTenant = tenantHttpHeader(req, headers.tenant)?.trim();
  if (headerTenant && headerTenant !== tenantId) {
    sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'tenant_mismatch' });
    return true;
  }
  const queryTenant = parsedUrl.searchParams.get('tenantId')?.trim();
  if (queryTenant && queryTenant !== tenantId) {
    sendJson(res, 403, { error: 'Cross-tenant access denied.', code: 'tenant_mismatch' });
    return true;
  }

  // Require tenant-admin authorization.
  const adminAllowed = options.isTenantAdmin
    ? options.isTenantAdmin(caller)
    : isTenantAdmin(caller, options.adminRoles ?? DEFAULT_ADMIN_ROLES);
  if (!adminAllowed) {
    sendJson(res, 403, { error: 'Tenant administrator role required.', code: 'forbidden' });
    return true;
  }

  const baseUrl = resolveBaseUrl(req, options.baseUrl);
  const sp = buildServiceProvider(baseUrl, tenantId);
  const allowPrivateUrls = options.allowPrivateUrls === true;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const now = options.now ?? Date.now;

  try {
    // /api/tenant/sso
    if (pathname === ssoBase) {
      if (method === 'GET') {
        const [provider, scimMeta] = await Promise.all([store.getProvider(tenantId), store.getScimTokenMeta(tenantId)]);
        sendJson(res, 200, {
          tenantId,
          sp,
          provider,
          scim: buildScimConfig(baseUrl, scimMeta, provider?.domains ?? []),
        });
        return true;
      }

      if (method === 'POST') {
        const body = await readJsonBody(req, maxBodyBytes);
        const validated = validateProviderPayload(body, allowPrivateUrls);
        const provider = await store.saveProvider(tenantId, validated);
        const scimMeta = await store.getScimTokenMeta(tenantId);
        sendJson(res, 200, {
          tenantId,
          sp,
          provider,
          scim: buildScimConfig(baseUrl, scimMeta, provider.domains),
        });
        return true;
      }

      if (method === 'DELETE') {
        const removed = await store.deleteProvider(tenantId);
        sendJson(res, 200, { removed, tenantId });
        return true;
      }

      sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'GET, POST, DELETE' });
      return true;
    }

    // /api/tenant/sso/test
    if (pathname === `${ssoBase}/test`) {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'POST' });
        return true;
      }
      const provider = await store.getProvider(tenantId);
      if (!provider) {
        sendJson(res, 404, { error: 'No SSO provider is configured for this tenant.', code: 'not_found' });
        return true;
      }
      const checks = options.validateConnection
        ? await options.validateConnection(provider)
        : await runConnectionChecks(provider, {
            allowPrivateUrls,
            fetchImpl: options.fetch ?? fetch,
            nowMs: now(),
          });
      const ok = checks.every((check) => check.ok);
      sendJson(res, 200, { ok, checks });
      return true;
    }

    // /api/tenant/scim/rotate-token
    if (pathname === `${scimBase}/rotate-token`) {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'POST' });
        return true;
      }
      const token = `${SCIM_TOKEN_PREFIX_TAG}${randomBytes(32).toString('hex')}`;
      const tokenHash = sha256Hex(token);
      const tokenPrefix = token.slice(0, SCIM_TOKEN_PREFIX_LEN);
      const rotatedAt = new Date(now()).toISOString();
      await store.setScimTokenHash(tenantId, { tokenHash, tokenPrefix, rotatedAt });
      sendJson(res, 200, {
        token,
        tokenPrefix,
        rotatedAt,
        endpointUrl: `${baseUrl}/api/auth/scim/v2`,
      });
      return true;
    }

    // /api/tenant/scim/token
    if (pathname === `${scimBase}/token`) {
      if (method !== 'DELETE') {
        sendJson(res, 405, { error: 'Method not allowed.', code: 'method_not_allowed' }, { allow: 'DELETE' });
        return true;
      }
      const revoked = await store.revokeScimToken(tenantId);
      sendJson(res, 200, { revoked, tenantId });
      return true;
    }

    sendJson(res, 404, { error: 'Not found.', code: 'not_found' });
    return true;
  } catch (error) {
    if (error instanceof ValidationError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return true;
    }
    sendJson(res, 500, { error: 'Unable to complete SSO request.', code: 'sso_unavailable' });
    return true;
  }
}
