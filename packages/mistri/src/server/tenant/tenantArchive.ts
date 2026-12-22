/**
 * Verifiable tenant archive export and manifest integrity verifier for GDPR/SOC2
 * data portability and auditable tenant offboarding.
 *
 * Each table is encoded as deterministic canonical NDJSON (sorted keys, stable
 * encoding for bigint, Date, and Uint8Array) with per-table SHA-256 digests, a
 * root manifest SHA-256 over the full archive inventory, and an optional
 * HMAC-SHA256 signature verified in constant time with dual-secret rotation.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const SAFE_TABLE_NAME = /^[A-Za-z0-9_.-]+$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

interface TenantArchiveTableInput {
  readonly name: string;
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

interface TenantArchiveTableManifest {
  readonly name: string;
  readonly rowCount: number;
  readonly bytes: number;
  readonly sha256: string;
}

interface TenantArchiveManifest {
  readonly version: 1;
  readonly app: string;
  readonly tenant: string;
  readonly exportedAt: string;
  readonly tableCount: number;
  readonly totalRows: number;
  readonly tables: readonly TenantArchiveTableManifest[];
  readonly rootSha256: string;
  readonly signature?: {
    readonly algorithm: 'hmac-sha256';
    readonly keyId?: string;
    readonly value: string;
  };
}

export interface TenantArchive {
  readonly manifest: TenantArchiveManifest;
  readonly files: Readonly<Record<string, string>>;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

function canonicalValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort(byText)) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalValue(entry);
    }
    return out;
  }
  return value;
}

export const canonicalJson = (value: unknown): string => JSON.stringify(canonicalValue(value));

function computeTenantArchiveRootSha256(parts: {
  readonly version: 1;
  readonly app: string;
  readonly tenant: string;
  readonly exportedAt: string;
  readonly tableCount: number;
  readonly totalRows: number;
  readonly tables: readonly TenantArchiveTableManifest[];
}): string {
  return sha256Hex(canonicalJson(parts));
}

export function buildSignedTenantArchiveManifest(input: {
  readonly app: string;
  readonly tenant: string;
  readonly exportedAt: string;
  readonly tables: readonly TenantArchiveTableManifest[];
  readonly signingSecret?: string;
  readonly keyId?: string;
}): TenantArchiveManifest {
  const totalRows = input.tables.reduce((sum, t) => sum + t.rowCount, 0);
  const unsigned = {
    version: 1 as const,
    app: input.app,
    tenant: input.tenant,
    exportedAt: input.exportedAt,
    tableCount: input.tables.length,
    totalRows,
    tables: input.tables,
  };
  const rootSha256 = computeTenantArchiveRootSha256(unsigned);
  const signature =
    input.signingSecret !== undefined && input.signingSecret.length > 0
      ? {
          algorithm: 'hmac-sha256' as const,
          ...(input.keyId ? { keyId: input.keyId } : {}),
          value: createHmac('sha256', input.signingSecret).update(rootSha256, 'utf8').digest('hex'),
        }
      : undefined;
  return {
    ...unsigned,
    rootSha256,
    ...(signature ? { signature } : {}),
  };
}

function computeRootSha256(parts: {
  readonly version: 1;
  readonly app: string;
  readonly tenant: string;
  readonly exportedAt: string;
  readonly tableCount: number;
  readonly totalRows: number;
  readonly tables: readonly TenantArchiveTableManifest[];
}): string {
  return computeTenantArchiveRootSha256(parts);
}

function validateTableName(name: string): void {
  if (!name || name === '.' || name === '..' || name.includes('..') || !SAFE_TABLE_NAME.test(name)) {
    throw new Error(`Invalid archive table name "${name}".`);
  }
}

/** Build a deterministic, integrity-checked tenant archive (canonical NDJSON files + signed manifest). */
export function buildTenantArchive(input: {
  readonly app: string;
  readonly tenant: string;
  readonly exportedAt?: Date | string;
  readonly tables: readonly TenantArchiveTableInput[];
  readonly signingSecret?: string;
  readonly keyId?: string;
}): TenantArchive {
  if (!input.app.trim()) throw new Error('Tenant archive requires a non-empty app name.');
  if (!input.tenant.trim()) throw new Error('Tenant archive requires a non-empty tenant identifier.');
  const exportedAt =
    input.exportedAt instanceof Date
      ? input.exportedAt.toISOString()
      : typeof input.exportedAt === 'string'
        ? input.exportedAt
        : new Date().toISOString();

  const seen = new Set<string>();
  const sortedTables = [...input.tables].sort((a, b) => byText(a.name, b.name));
  const files: Record<string, string> = {};
  const manifestTables: TenantArchiveTableManifest[] = [];
  let totalRows = 0;

  for (const table of sortedTables) {
    validateTableName(table.name);
    if (seen.has(table.name)) throw new Error(`Duplicate archive table "${table.name}".`);
    seen.add(table.name);
    const ndjson = table.rows.length > 0 ? `${table.rows.map((row) => canonicalJson(row)).join('\n')}\n` : '';
    const bytes = Buffer.byteLength(ndjson, 'utf8');
    files[table.name] = ndjson;
    manifestTables.push({
      name: table.name,
      rowCount: table.rows.length,
      bytes,
      sha256: sha256Hex(ndjson),
    });
    totalRows += table.rows.length;
  }

  const unsigned = {
    version: 1 as const,
    app: input.app,
    tenant: input.tenant,
    exportedAt,
    tableCount: manifestTables.length,
    totalRows,
    tables: manifestTables,
  };
  const rootSha256 = computeRootSha256(unsigned);
  const signature =
    input.signingSecret !== undefined && input.signingSecret.length > 0
      ? {
          algorithm: 'hmac-sha256' as const,
          ...(input.keyId ? { keyId: input.keyId } : {}),
          value: createHmac('sha256', input.signingSecret).update(rootSha256, 'utf8').digest('hex'),
        }
      : undefined;

  return {
    manifest: {
      ...unsigned,
      rootSha256,
      ...(signature ? { signature } : {}),
    },
    files,
  };
}

/** Verify every table digest, row count, file set parity, root hash, and optional HMAC-SHA256 signature of a tenant archive. */
export function verifyTenantArchive(
  archive: TenantArchive,
  options: { readonly signingSecrets?: string | readonly string[]; readonly requireSignature?: boolean } = {},
): { readonly ok: true; readonly tableCount: number; readonly totalRows: number } | { readonly ok: false; readonly reason: string } {
  const { manifest, files } = archive;
  if (manifest.version !== 1) return { ok: false, reason: `Unsupported manifest version: ${String(manifest.version)}.` };
  if (manifest.tableCount !== manifest.tables.length) {
    return { ok: false, reason: `Manifest tableCount (${manifest.tableCount}) does not match tables length (${manifest.tables.length}).` };
  }

  const fileKeys = new Set(Object.keys(files));
  const seenTables = new Set<string>();
  let totalRows = 0;

  for (const entry of manifest.tables) {
    if (seenTables.has(entry.name)) return { ok: false, reason: `Duplicate table "${entry.name}" in manifest.` };
    seenTables.add(entry.name);
    const content = files[entry.name];
    if (typeof content !== 'string') return { ok: false, reason: `Missing archive file for table "${entry.name}".` };
    const actualBytes = Buffer.byteLength(content, 'utf8');
    if (actualBytes !== entry.bytes) {
      return { ok: false, reason: `Byte length mismatch for table "${entry.name}": expected ${entry.bytes}, got ${actualBytes}.` };
    }
    const actualHash = sha256Hex(content);
    if (actualHash !== entry.sha256) {
      return { ok: false, reason: `SHA-256 digest mismatch for table "${entry.name}".` };
    }
    const actualRows =
      content.length === 0 ? 0 : content.endsWith('\n') ? content.slice(0, -1).split('\n').length : content.split('\n').length;
    if (actualRows !== entry.rowCount) {
      return { ok: false, reason: `Row count mismatch for table "${entry.name}": expected ${entry.rowCount}, got ${actualRows}.` };
    }
    totalRows += actualRows;
  }

  for (const key of fileKeys) {
    if (!seenTables.has(key)) return { ok: false, reason: `Unexpected undeclared archive file "${key}".` };
  }
  if (totalRows !== manifest.totalRows) {
    return { ok: false, reason: `Manifest totalRows (${manifest.totalRows}) does not match sum of table rows (${totalRows}).` };
  }

  const expectedRoot = computeRootSha256({
    version: 1,
    app: manifest.app,
    tenant: manifest.tenant,
    exportedAt: manifest.exportedAt,
    tableCount: manifest.tableCount,
    totalRows: manifest.totalRows,
    tables: manifest.tables,
  });
  if (expectedRoot !== manifest.rootSha256) {
    return { ok: false, reason: 'Manifest rootSha256 does not match archive inventory.' };
  }

  const secrets =
    options.signingSecrets === undefined
      ? []
      : (typeof options.signingSecrets === 'string' ? [options.signingSecrets] : [...options.signingSecrets]).filter((s) => s.length > 0);

  if (options.requireSignature && !manifest.signature) {
    return { ok: false, reason: 'Archive manifest is missing a required HMAC-SHA256 signature.' };
  }
  if (secrets.length === 0 && (options.requireSignature || options.signingSecrets !== undefined)) {
    return { ok: false, reason: 'Signature verification requires a non-empty signing secret.' };
  }
  if (secrets.length > 0) {
    if (!manifest.signature) return { ok: false, reason: 'Archive manifest is unsigned, but signingSecrets were provided.' };
    if (manifest.signature.algorithm !== 'hmac-sha256' || !HEX_SHA256.test(manifest.signature.value)) {
      return { ok: false, reason: 'Archive manifest signature is malformed.' };
    }
    const presented = Buffer.from(manifest.signature.value, 'hex');
    let matched = false;
    for (const secret of secrets) {
      const expected = createHmac('sha256', secret).update(manifest.rootSha256, 'utf8').digest();
      if (presented.length === expected.length && timingSafeEqual(presented, expected)) matched = true;
    }
    if (!matched) return { ok: false, reason: 'Archive manifest HMAC-SHA256 signature verification failed.' };
  }

  return { ok: true, tableCount: manifest.tableCount, totalRows };
}
