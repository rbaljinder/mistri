/**
 * Custom tenant domain mappings and DNS TXT ownership verification, stored in
 * an isolated sibling SQLite store so core provisioned tenant store schemas
 * remain untouched.
 *
 * Each custom domain (`portal.acme.com` -> tenant `acme`) starts as `pending`
 * with a random verification token. Only after `_mistri-verify.<domain>` serves
 * a TXT record containing `mistri-verify=<token>` does the domain move to
 * `verified` and participate in host allowlisting, origin acceptance, tenant
 * routing, and capability/intake link rendering.
 */
import { randomBytes } from 'node:crypto';
import { resolveTxt as dnsResolveTxt } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createTenantHostRouter, getTenantHostIntent, type TenantHostRow } from '../http/tenantHosts.js';

export type TenantCustomDomainStatus = 'pending' | 'verified';

export interface TenantCustomDomainRecord {
  readonly domain: string;
  readonly tenantId: string;
  readonly verificationToken: string;
  readonly status: TenantCustomDomainStatus;
  readonly createdAt: string;
  readonly verifiedAt: string | null;
}

export type ResolveTxtFn = (hostname: string) => Promise<string[][]>;

export interface TenantCustomDomainVerifyResult {
  readonly verified: boolean;
  readonly record: TenantCustomDomainRecord;
  readonly expectedHost: string;
  readonly expectedValue: string;
  readonly reason?: string;
}

interface TenantCustomDomainStoreOptions {
  /** SQLite file path or `:memory:` (default `:memory:`). */
  readonly path?: string;
  /** Injectable DNS TXT resolver (defaults to `node:dns/promises.resolveTxt`). */
  readonly resolveTxt?: ResolveTxtFn;
  /** Clock seam for deterministic timestamps (defaults to `Date.now`). */
  readonly now?: () => number;
}

interface TenantCustomDomainStore {
  add(tenantId: string, domain: string): TenantCustomDomainRecord;
  list(tenantId?: string): readonly TenantCustomDomainRecord[];
  get(domain: string): TenantCustomDomainRecord | null;
  verify(domain: string, options?: Readonly<{ resolveTxt?: ResolveTxtFn }>): Promise<TenantCustomDomainVerifyResult>;
  remove(domain: string): boolean;
  resolveTenantByHost(host: string | undefined): string | undefined;
  primaryDomainForTenant(tenantId: string): string | undefined;
  onChange(listener: () => void | Promise<void>): () => void;
  close(): void;
}

/** Unified contract satisfied by both SQLite `TenantCustomDomainStore` and PostgreSQL `PostgresTenantCustomDomainStore`. */
export interface TenantCustomDomainStoreLike {
  add(tenantId: string, domain: string): TenantCustomDomainRecord | Promise<TenantCustomDomainRecord>;
  list(tenantId?: string): readonly TenantCustomDomainRecord[] | Promise<readonly TenantCustomDomainRecord[]>;
  get(domain: string): TenantCustomDomainRecord | null | Promise<TenantCustomDomainRecord | null>;
  verify(domain: string, options?: Readonly<{ resolveTxt?: ResolveTxtFn }>): Promise<TenantCustomDomainVerifyResult>;
  remove(domain: string): boolean | Promise<boolean>;
  resolveTenantByHost(host: string | undefined): string | undefined;
  primaryDomainForTenant(tenantId: string): string | undefined;
  onChange(listener: () => void | Promise<void>): () => void;
  sync?(): Promise<void>;
  close(): void | Promise<void>;
}

const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Validate a tenant identifier used in custom domain mappings. */
export function assertCustomDomainTenantId(tenantId: string): void {
  if (typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) {
    throw new Error(`Invalid tenant id "${String(tenantId)}".`);
  }
}

/** Sibling SQLite store path beside a tenant SQLite database file. */
export function tenantCustomDomainStorePath(sqliteSourcePath: string): string {
  return `${sqliteSourcePath}.custom-domains.db`;
}

/** Normalize and validate a bare custom domain hostname (rejects IPs, loopback, wildcards, schemes). */
export function normalizeCustomDomain(raw: string): string {
  if (typeof raw !== 'string') throw new Error('Custom domain must be a hostname.');
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!trimmed || trimmed.length > 253 || /[\s/:?#@\\*]/.test(trimmed)) {
    throw new Error(`Invalid custom domain "${raw}": provide a bare hostname such as "portal.acme.com".`);
  }
  if (LOOPBACK_HOSTS.has(trimmed) || isIP(trimmed) !== 0 || !trimmed.includes('.')) {
    throw new Error(`Custom domain "${raw}" must be a registrable domain name, not an IP address, bare label, or loopback host.`);
  }
  const labels = trimmed.split('.');
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) {
    throw new Error(`Invalid custom domain "${raw}": each DNS label must contain only a-z, 0-9, or internal hyphens.`);
  }
  return trimmed;
}

/** Normalize an incoming HTTP Host header into a bare custom domain hostname when eligible. */
export function normalizeCustomHostHeader(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const match = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(raw.trim());
  if (!match) return undefined;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (port < 1 || port > 65535) return undefined;
  }
  const host = match[1].toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253 || LOOPBACK_HOSTS.has(host) || isIP(host) !== 0 || !host.includes('.')) return undefined;
  if (!host.split('.').every((label) => DNS_LABEL_RE.test(label))) return undefined;
  return host;
}

/** DNS TXT lookup host for verifying ownership of a custom domain. */
export function verificationHostOf(domain: string): string {
  return `_mistri-verify.${domain}`;
}

/** DNS TXT record value expected at `_mistri-verify.<domain>`. */
export function verificationValueOf(token: string): string {
  return `mistri-verify=${token}`;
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

/** Create an isolated SQLite store for custom tenant domain mappings and verification state. */
export function createTenantCustomDomainStore(options: TenantCustomDomainStoreOptions = {}): TenantCustomDomainStore {
  const db = new DatabaseSync(options.path ?? ':memory:');
  const defaultResolveTxt: ResolveTxtFn = options.resolveTxt ?? dnsResolveTxt;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void | Promise<void>>();
  let closed = false;

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS __mistri_tenant_custom_domains (
      domain TEXT COLLATE BINARY PRIMARY KEY NOT NULL,
      tenant_id TEXT COLLATE BINARY NOT NULL,
      verification_token TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'verified')),
      created_at TEXT NOT NULL,
      verified_at TEXT
    );
    CREATE INDEX IF NOT EXISTS __mistri_tenant_custom_domains_tenant
      ON __mistri_tenant_custom_domains (tenant_id);
  `);

  const assertOpen = () => {
    if (closed) throw new Error('Custom domain store is closed.');
  };

  const emitChangeSync = () => {
    for (const listener of listeners) {
      try {
        void Promise.resolve(listener()).catch(() => {});
      } catch {
        /* Keep store mutations isolated from listener failures. */
      }
    }
  };

  const emitChangeAsync = async () => {
    await Promise.allSettled([...listeners].map((listener) => Promise.resolve().then(() => listener())));
  };

  const get = (domain: string): TenantCustomDomainRecord | null => {
    assertOpen();
    let normalized: string;
    try {
      normalized = normalizeCustomDomain(domain);
    } catch {
      return null;
    }
    const row = db
      .prepare(
        `SELECT domain, tenant_id, verification_token, status, created_at, verified_at
         FROM __mistri_tenant_custom_domains
         WHERE domain = ? COLLATE BINARY`,
      )
      .get(normalized) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  };

  const add = (tenantId: string, domain: string): TenantCustomDomainRecord => {
    assertOpen();
    assertCustomDomainTenantId(tenantId);
    const normalized = normalizeCustomDomain(domain);
    const existing = get(normalized);
    if (existing) {
      throw new Error(`Custom domain "${normalized}" is already registered.`);
    }
    const record: TenantCustomDomainRecord = Object.freeze({
      domain: normalized,
      tenantId,
      verificationToken: randomBytes(24).toString('hex'),
      status: 'pending',
      createdAt: new Date(now()).toISOString(),
      verifiedAt: null,
    });
    const inserted = db
      .prepare(
        `INSERT INTO __mistri_tenant_custom_domains (domain, tenant_id, verification_token, status, created_at, verified_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (domain) DO NOTHING`,
      )
      .run(record.domain, record.tenantId, record.verificationToken, record.status, record.createdAt, record.verifiedAt);
    if (inserted.changes !== 1) {
      throw new Error(`Custom domain "${normalized}" is already registered.`);
    }
    emitChangeSync();
    return record;
  };

  const list = (tenantId?: string): readonly TenantCustomDomainRecord[] => {
    assertOpen();
    if (tenantId !== undefined) assertCustomDomainTenantId(tenantId);
    const rows = (
      tenantId !== undefined
        ? db
            .prepare(
              `SELECT domain, tenant_id, verification_token, status, created_at, verified_at
               FROM __mistri_tenant_custom_domains
               WHERE tenant_id = ? COLLATE BINARY
               ORDER BY domain COLLATE BINARY`,
            )
            .all(tenantId)
        : db
            .prepare(
              `SELECT domain, tenant_id, verification_token, status, created_at, verified_at
               FROM __mistri_tenant_custom_domains
               ORDER BY domain COLLATE BINARY`,
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return Object.freeze(rows.map(rowToRecord));
  };

  const verify = async (
    domain: string,
    verifyOptions?: Readonly<{ resolveTxt?: ResolveTxtFn }>,
  ): Promise<TenantCustomDomainVerifyResult> => {
    assertOpen();
    const normalized = normalizeCustomDomain(domain);
    const existing = get(normalized);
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
    const updatedChanges = db
      .prepare(
        `UPDATE __mistri_tenant_custom_domains
         SET status = 'verified', verified_at = ?
         WHERE domain = ? COLLATE BINARY`,
      )
      .run(verifiedAt, existing.domain).changes;
    if (updatedChanges !== 1) {
      throw new Error(`Custom domain "${normalized}" was removed during verification.`);
    }
    const updated = get(existing.domain)!;
    await emitChangeAsync();
    return Object.freeze({
      verified: true,
      record: updated,
      expectedHost,
      expectedValue,
    });
  };

  const remove = (domain: string): boolean => {
    assertOpen();
    const normalized = normalizeCustomDomain(domain);
    const removed = db.prepare(`DELETE FROM __mistri_tenant_custom_domains WHERE domain = ? COLLATE BINARY`).run(normalized).changes === 1;
    if (removed) emitChangeSync();
    return removed;
  };

  const resolveTenantByHost = (host: string | undefined): string | undefined => {
    if (closed) return undefined;
    const normalized = normalizeCustomHostHeader(host);
    if (!normalized) return undefined;
    const row = db
      .prepare(
        `SELECT tenant_id
         FROM __mistri_tenant_custom_domains
         WHERE domain = ? COLLATE BINARY AND status = 'verified'`,
      )
      .get(normalized) as { tenant_id?: unknown } | undefined;
    return typeof row?.tenant_id === 'string' ? row.tenant_id : undefined;
  };

  const primaryDomainForTenant = (tenantId: string): string | undefined => {
    if (closed || typeof tenantId !== 'string' || !TENANT_ID_RE.test(tenantId)) return undefined;
    const row = db
      .prepare(
        `SELECT domain
         FROM __mistri_tenant_custom_domains
         WHERE tenant_id = ? COLLATE BINARY AND status = 'verified'
         ORDER BY verified_at ASC, domain COLLATE BINARY ASC
         LIMIT 1`,
      )
      .get(tenantId) as { domain?: unknown } | undefined;
    return typeof row?.domain === 'string' ? row.domain : undefined;
  };

  return Object.freeze({
    add,
    list,
    get,
    verify,
    remove,
    resolveTenantByHost,
    primaryDomainForTenant,
    onChange(listener: () => void | Promise<void>) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      db.close();
    },
  });
}

export function addTenantCustomDomain(store: TenantCustomDomainStore, tenantId: string, domain: string): TenantCustomDomainRecord {
  return store.add(tenantId, domain);
}

export function listTenantCustomDomains(store: TenantCustomDomainStore, tenantId?: string): readonly TenantCustomDomainRecord[] {
  return store.list(tenantId);
}

export function verifyTenantCustomDomain(
  store: TenantCustomDomainStore,
  domain: string,
  options?: Readonly<{ resolveTxt?: ResolveTxtFn }>,
): Promise<TenantCustomDomainVerifyResult> {
  return store.verify(domain, options);
}

export function removeTenantCustomDomain(store: TenantCustomDomainStore, domain: string): boolean {
  return store.remove(domain);
}

export function resolveTenantByHost(store: TenantCustomDomainStore, host: string | undefined): string | undefined {
  return store.resolveTenantByHost(host);
}

/**
 * Bridges verified custom domains into the dedicated tenant HTTP server's host
 * allowlist, `http/tenantHosts.ts` request intent map, and tenant link origin
 * renderer. Supports both SQLite and async PostgreSQL custom domain stores, and
 * never creates a sibling SQLite file on disk unless one already exists or an
 * explicit store is supplied.
 */
export async function createTenantCustomDomainHostBridge(
  options: Readonly<{
    appId: string;
    store?: TenantCustomDomainStoreLike;
    sourcePath?: string;
  }>,
) {
  const siblingPath = options.sourcePath ? tenantCustomDomainStorePath(options.sourcePath) : undefined;
  let attachedStore: TenantCustomDomainStoreLike | undefined = options.store;
  let ownedStore: TenantCustomDomainStore | undefined;
  let unsubscribe: (() => void) | undefined;
  let router: ReturnType<typeof createTenantHostRouter> | undefined;
  let closed = false;

  const currentStore = (): TenantCustomDomainStoreLike | undefined => {
    if (closed) return undefined;
    if (attachedStore) return attachedStore;
    if (!ownedStore && siblingPath && existsSync(siblingPath)) {
      ownedStore = createTenantCustomDomainStore({ path: siblingPath });
    }
    return ownedStore;
  };

  const verifiedHostRows = async (): Promise<readonly TenantHostRow[]> => {
    const store = currentStore();
    if (!store) return Object.freeze([]);
    const all = await store.list();
    return Object.freeze(
      all
        .filter((record) => record.status === 'verified')
        .map((record) =>
          Object.freeze<TenantHostRow>({
            host: record.domain,
            tenantId: record.tenantId,
            app: options.appId,
            kind: 'custom',
            status: 'live',
            primary: false,
            source: 'claimed',
            verifyToken: record.verificationToken,
            checkedAt: record.verifiedAt ? Date.parse(record.verifiedAt) : null,
            failures: 0,
            createdAt: Date.parse(record.createdAt) || 0,
            unavailableSince: null,
          }),
        ),
    );
  };

  const ensureRouter = async (): Promise<ReturnType<typeof createTenantHostRouter>> => {
    if (!router) {
      router = createTenantHostRouter([], undefined);
      await router.register(options.appId, { list: verifiedHostRows });
    }
    return router;
  };

  const subscribeToStore = async (store: TenantCustomDomainStoreLike): Promise<void> => {
    unsubscribe?.();
    if (store.sync) await store.sync();
    const activeRouter = await ensureRouter();
    await activeRouter.refresh(options.appId);
    unsubscribe = store.onChange(async () => {
      if (closed || !router) return;
      await router.refresh(options.appId);
    });
  };

  if (options.store) {
    await subscribeToStore(options.store);
  } else if (siblingPath && existsSync(siblingPath)) {
    await ensureRouter();
  }

  return Object.freeze({
    /** Attach a lazily provisioned store (e.g. from `/api/tenant/custom-domains`) to the live host router. */
    async attachStore(store: TenantCustomDomainStoreLike): Promise<void> {
      if (closed || attachedStore === store) return;
      attachedStore = store;
      if (ownedStore) {
        ownedStore.close();
        ownedStore = undefined;
      }
      await subscribeToStore(store);
    },
    /** True when `host` is a currently verified custom domain in the store. */
    allowsHost(host: string): boolean {
      const store = currentStore();
      return Boolean(store?.resolveTenantByHost(host));
    },
    /** Resolve a verified custom domain hostname to `{ tenantId, host, verified: true }`, or `null`. */
    async resolveDomain(host: string): Promise<Readonly<{ tenantId: string; host: string; verified: true }> | null> {
      const normalized = normalizeCustomHostHeader(host);
      if (!normalized) return null;
      const store = currentStore();
      if (!store) return null;
      let tenantId = store.resolveTenantByHost(normalized);
      if (!tenantId && store.sync) {
        await store.sync();
        tenantId = store.resolveTenantByHost(normalized);
      }
      return tenantId ? Object.freeze({ tenantId, host: normalized, verified: true as const }) : null;
    },
    /** Primary verified custom domain for `tenantId`, for capability and intake links. */
    primaryDomain(tenantId: string): string | undefined {
      return currentStore()?.primaryDomainForTenant(tenantId);
    },
    /** Synchronous fast path on request arrival. */
    acceptSync(req: IncomingMessage): void {
      const store = currentStore();
      if (!store || !router || getTenantHostIntent(req)) return;
      if (!store.resolveTenantByHost(req.headers.host)) return;
      router.accept(req);
    },
    /** Ensures cross-process CLI or PostgreSQL verifications are visible on the very next request. */
    async ensureRequestIntent(req: IncomingMessage): Promise<void> {
      const store = currentStore();
      if (!store || getTenantHostIntent(req)) return;
      let tenantId = store.resolveTenantByHost(req.headers.host);
      if (!tenantId && store.sync && normalizeCustomHostHeader(req.headers.host)) {
        await store.sync();
        tenantId = store.resolveTenantByHost(req.headers.host);
      }
      if (!tenantId) return;
      const activeRouter = await ensureRouter();
      if (!activeRouter.accept(req)) {
        await activeRouter.refresh(options.appId);
        activeRouter.accept(req);
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      router?.close();
      ownedStore?.close();
    },
  });
}
