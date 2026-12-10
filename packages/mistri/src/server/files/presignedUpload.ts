/**
 * Direct-to-bucket presigned PUT uploads (`Bucket.presignPut()`): eliminates
 * Node.js memory/JSON buffering for S3/R2/MinIO-backed file resources while
 * preserving Mistri's strict authorization, MIME/size/quota checks, tenant key
 * isolation, and commit verification.
 *
 * Flow:
 * 1. `POST /api/files/presign` — checks write grants, file rule (`storage: 'bucket'`),
 *    filename, MIME allowlist, `maxBytes`, and optional storage quota; issues a
 *    short-lived SigV4 PUT URL locking `content-type` and `content-length`, plus
 *    a single-use server-bound `ticket`.
 * 2. Browser streams bytes directly to S3/R2 via XHR `PUT` using the exact
 *    signed headers (no credentials or Node.js proxying).
 * 3. `POST /api/files/commit` — consumes the ticket, verifies `objectBelongs()`,
 *    verifies the uploaded object exists with exact byte length via `Bucket.head()`,
 *    binds parent/stamps, and inserts the metadata row pointing at the object key.
 *
 * Non-bucket (database/local) file resources return 404 `bucket_not_configured`
 * on presign so clients fall back seamlessly to the existing direct upload path.
 */
import { randomBytes } from 'node:crypto';
import type { InsertRequest } from '@mistriwork/engine/adapters/adapter.js';
import type { PostContext } from '@mistriwork/engine/server/http/context.js';
import { send } from '@mistriwork/engine/server/http/reply.js';
import type { RecordHooks } from '@mistriwork/engine/server/http/recordWrites.js';
import { recordedInsert } from '@mistriwork/engine/server/recordWriteOperations.js';
import { serverRequest } from '@mistriwork/engine/server/serverRequests.js';
import { findTable } from '@mistriwork/engine/shared/schema.js';
import { appFileRules, type AppFileRule } from '../../shared/app.js';
import { appForConnection } from '../app/apps.js';
import { enforceTenantUploadQuota } from '../tenant/tenantQuotaEnforcement.js';
import type { TenantQuotaPolicy } from '../tenant/tenantQuotas.js';
import type { Bucket } from './bucket.js';
import { bucketOf, fileStoreTrouble, newObjectKey, objectBelongs, writePlaced, type FileScope } from './fileStorage.js';
import { bindUploadParent, readUploadParent } from './uploadParent.js';

const PRESIGN_UPLOAD_PATH = '/api/files/presign';
const COMMIT_UPLOAD_PATH = '/api/files/commit';

const DEFAULT_PRESIGN_SECONDS = 300;
const MAX_TICKETS = 4096;

/** Sanitize filename identically to `fileRows.ts` (strip control chars and bidi overrides). */
const sanitizeFileName = (name: string): string => name.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, '_').trim();

function matchesAccept(accept: readonly string[], name: string, mediaType: string): boolean {
  if (!accept.length) return true;
  const lowerName = name.toLowerCase();
  const lowerType = mediaType.toLowerCase();
  for (const raw of accept) {
    const token = raw.trim().toLowerCase();
    if (!token || token === '*/*') return true;
    if (token.startsWith('.')) {
      if (lowerName.endsWith(token)) return true;
    } else if (token.endsWith('/*')) {
      if (lowerType.startsWith(token.slice(0, -1))) return true;
    } else if (lowerType === token) {
      return true;
    }
  }
  return false;
}

interface PresignUploadInput {
  readonly name: unknown;
  readonly contentType?: unknown;
  readonly contentLength: unknown;
  readonly checksumSha256?: unknown;
  readonly accept?: readonly string[];
}

interface PresignedUploadGrant {
  readonly objectKey: string;
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
  readonly maxBytes: number;
  readonly name: string;
  readonly contentType: string;
  readonly contentLength: number;
  readonly checksumSha256?: string;
}

interface PresignRefusal {
  readonly status: number;
  readonly code: string;
  readonly error: string;
  readonly limit?: number;
  readonly current?: number;
  readonly addingBytes?: number;
}

type UsedStorageResolver = number | ((tenantId: string) => number | Promise<number>);

async function resolveUsedBytes(source: UsedStorageResolver | undefined, tenantId: string): Promise<number> {
  if (source === undefined) return 0;
  return typeof source === 'function' ? await source(tenantId) : source;
}

interface PresignOptions {
  readonly bucket?: Bucket;
  readonly expiresSeconds?: number;
  /** Optional tenant/app storage quota ceiling in bytes (B6 quota hook). */
  readonly maxStorageBytes?: number;
  /** Optional declarative `TenantQuotaPolicy` enforced via `enforceTenantUploadQuota`. */
  readonly quotaPolicy?: TenantQuotaPolicy;
  /** Optional tenant identifier used when resolving `quotaPolicy` (defaults to `scope.tenant`). */
  readonly tenantId?: string;
  /** Current storage used in bytes (or async resolver) when enforcing storage quotas. */
  readonly usedStorageBytes?: UsedStorageResolver;
  /** Sign the declared MIME type rather than `application/octet-stream` (default false for bucket origin safety). */
  readonly rawContentType?: boolean;
}

/**
 * Validate a direct-to-bucket upload request and sign a short-lived PUT URL.
 * Returns a refusal when the resource is not bucket-backed, the file exceeds
 * `rule.maxBytes` or storage quota, or the MIME/name is invalid.
 */
export async function presignDirectUpload(
  rule: AppFileRule | undefined,
  scope: FileScope,
  input: PresignUploadInput,
  options: PresignOptions = {},
): Promise<PresignedUploadGrant | PresignRefusal> {
  if (!rule) return { status: 404, code: 'not_file_resource', error: 'This resource does not hold files.' };
  if (rule.storage !== 'bucket' || !rule.bucket || !rule.object) {
    return {
      status: 404,
      code: 'bucket_not_configured',
      error: 'Direct presigned uploads require a bucket-backed file resource.',
    };
  }
  const named = typeof input.name === 'string' ? sanitizeFileName(input.name) : '';
  if (!named || named.length > 255) {
    return { status: 400, code: 'invalid_name', error: 'A file needs a name of at most 255 characters.' };
  }
  const contentLength = typeof input.contentLength === 'number' ? input.contentLength : Number(input.contentLength);
  if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
    return { status: 400, code: 'invalid_size', error: 'contentLength must be a non-negative safe integer.' };
  }
  if (contentLength > rule.maxBytes) {
    return {
      status: 413,
      code: 'file_too_large',
      error: `"${named}" exceeds the maximum file size of ${rule.maxBytes.toLocaleString('en-US')} bytes.`,
    };
  }
  if (options.quotaPolicy) {
    const quotaTenantId = options.tenantId ?? scope.tenant ?? scope.app;
    const usedBytes = await resolveUsedBytes(options.usedStorageBytes, quotaTenantId);
    const quotaDecision = await enforceTenantUploadQuota({
      policy: options.quotaPolicy,
      tenantId: quotaTenantId,
      usedBytes,
      addingBytes: contentLength,
    });
    if (!quotaDecision.ok) {
      return {
        status: 413,
        code: quotaDecision.code,
        error: quotaDecision.error,
        limit: quotaDecision.limit,
        current: quotaDecision.current,
        addingBytes: quotaDecision.addingBytes,
      };
    }
  } else if (options.maxStorageBytes !== undefined && Number.isSafeInteger(options.maxStorageBytes) && options.maxStorageBytes >= 0) {
    const usedBytes = await resolveUsedBytes(options.usedStorageBytes, options.tenantId ?? scope.tenant ?? scope.app);
    if (usedBytes + contentLength > options.maxStorageBytes) {
      return {
        status: 413,
        code: 'storage_quota_exceeded',
        error: 'This upload would exceed the storage quota.',
      };
    }
  }
  const rawType = input.contentType;
  const media =
    typeof rawType === 'string' && rawType.length <= 127 && /^[\w.+-]+\/[\w.+-]+$/.test(rawType)
      ? rawType.toLowerCase()
      : 'application/octet-stream';
  if (input.accept?.length && !matchesAccept(input.accept, named, media)) {
    return { status: 415, code: 'unsupported_media_type', error: `File type "${media}" is not permitted for this upload.` };
  }
  const checksumSha256 = typeof input.checksumSha256 === 'string' && input.checksumSha256.trim() ? input.checksumSha256.trim() : undefined;
  if (checksumSha256 !== undefined && !/^[A-Za-z0-9+/=-]{16,128}$/.test(checksumSha256)) {
    return { status: 400, code: 'invalid_checksum', error: 'checksumSha256 must be a valid SHA-256 digest.' };
  }
  const bucket = options.bucket ?? bucketOf(rule);
  const objectKey = newObjectKey({ ...rule, bucket: rule.bucket }, scope);
  const signedContentType = options.rawContentType ? media : 'application/octet-stream';
  const seconds = options.expiresSeconds ?? DEFAULT_PRESIGN_SECONDS;
  const signed = await bucket.presignPut(objectKey, seconds, {
    contentType: signedContentType,
    contentLength,
    ...(checksumSha256 ? { checksumSha256 } : {}),
  });
  return {
    objectKey,
    url: signed.url,
    method: signed.method,
    headers: signed.headers,
    expiresAt: signed.expiresAt,
    maxBytes: rule.maxBytes,
    name: named,
    contentType: media,
    contentLength,
    ...(checksumSha256 ? { checksumSha256 } : {}),
  };
}

interface CommitDirectUploadInput {
  readonly objectKey: string;
  readonly name: string;
  readonly contentType?: string;
  readonly expectedBytes: number;
  readonly checksumSha256?: string;
  readonly values?: unknown;
}

interface CommitDirectUploadOptions {
  readonly bucket?: Bucket;
  /** Optional declarative `TenantQuotaPolicy` re-verified against the actual committed byte size. */
  readonly quotaPolicy?: TenantQuotaPolicy;
  /** Optional tenant identifier used when resolving `quotaPolicy` (defaults to `scope.tenant`). */
  readonly tenantId?: string;
  /** Current storage used in bytes (or async resolver) when enforcing `quotaPolicy`. */
  readonly usedStorageBytes?: UsedStorageResolver;
}

interface CommittedDirectUpload {
  readonly values: Record<string, unknown>;
  readonly size: number;
  readonly discard: () => Promise<void>;
}

/**
 * Verify that a previously presigned object actually landed in the scoped bucket
 * with the expected byte size, and build the server-marked row values ready for insert.
 */
export async function commitDirectUpload(
  rule: AppFileRule | undefined,
  scope: FileScope,
  input: CommitDirectUploadInput,
  options: Readonly<CommitDirectUploadOptions> = {},
): Promise<CommittedDirectUpload | PresignRefusal> {
  if (!rule || rule.storage !== 'bucket' || !rule.bucket || !rule.object) {
    return { status: 404, code: 'bucket_not_configured', error: 'This resource does not accept presigned bucket commits.' };
  }
  if (!objectBelongs(rule, scope, input.objectKey)) {
    return { status: 403, code: 'forbidden_object_key', error: 'Object key is outside the authorized scope.' };
  }
  const named = sanitizeFileName(input.name);
  if (!named || named.length > 255) {
    return { status: 400, code: 'invalid_name', error: 'A file needs a name of at most 255 characters.' };
  }
  const given = input.values ?? {};
  if (!given || typeof given !== 'object' || Array.isArray(given)) {
    return { status: 400, code: 'invalid_values', error: 'Upload values must be an object.' };
  }
  const fileColumns = [rule.content, rule.name, rule.type, rule.size, rule.thumbnail, rule.object, rule.hash].filter(Boolean);
  if (Object.keys(given as Record<string, unknown>).some((column) => fileColumns.includes(column))) {
    return { status: 400, code: 'reserved_file_column', error: "The file's own columns come from the upload, not from values." };
  }
  const bucket = options.bucket ?? bucketOf(rule);
  const head = await bucket.head(input.objectKey);
  if (!head) {
    return { status: 404, code: 'object_not_found', error: 'The uploaded object was not found in the bucket.' };
  }
  if (head.size > rule.maxBytes) {
    await bucket.delete(input.objectKey).catch(() => {});
    return { status: 413, code: 'file_too_large', error: 'The uploaded object exceeds the maximum allowed size.' };
  }
  if (head.size !== input.expectedBytes) {
    return {
      status: 400,
      code: 'size_mismatch',
      error: `Uploaded size (${head.size} bytes) does not match expected size (${input.expectedBytes} bytes).`,
    };
  }
  if (options.quotaPolicy) {
    const quotaTenantId = options.tenantId ?? scope.tenant ?? scope.app;
    const usedBytes = await resolveUsedBytes(options.usedStorageBytes, quotaTenantId);
    const quotaDecision = await enforceTenantUploadQuota({
      policy: options.quotaPolicy,
      tenantId: quotaTenantId,
      usedBytes,
      addingBytes: head.size,
    });
    if (!quotaDecision.ok) {
      await bucket.delete(input.objectKey).catch(() => {});
      return {
        status: 413,
        code: quotaDecision.code,
        error: quotaDecision.error,
        limit: quotaDecision.limit,
        current: quotaDecision.current,
        addingBytes: quotaDecision.addingBytes,
      };
    }
  }
  const media =
    typeof input.contentType === 'string' && input.contentType.length <= 127 && /^[\w.+-]+\/[\w.+-]+$/.test(input.contentType)
      ? input.contentType.toLowerCase()
      : 'application/octet-stream';
  const hexHash = input.checksumSha256 && /^[0-9a-f]{64}$/i.test(input.checksumSha256) ? input.checksumSha256.toLowerCase() : undefined;
  return {
    size: head.size,
    values: serverRequest({
      ...(given as Record<string, unknown>),
      [rule.content]: null,
      [rule.object]: input.objectKey,
      [rule.name]: named,
      ...(rule.type ? { [rule.type]: media } : {}),
      ...(rule.size ? { [rule.size]: head.size } : {}),
      ...(rule.hash && hexHash ? { [rule.hash]: hexHash } : {}),
    }),
    discard: () => bucket.delete(input.objectKey).catch(() => {}),
  };
}

interface TicketEntry {
  readonly app: string;
  readonly tenant?: string;
  readonly resource: string;
  readonly table: string;
  readonly actorId?: string;
  readonly grant: PresignedUploadGrant;
  readonly expiresMs: number;
}

/**
 * Single-use server-side ticket registry binding a presigned upload grant to the
 * principal, App, tenant, and resource that requested it, preventing replay or
 * cross-tenant/cross-actor commits.
 */
const SWEEP_INTERVAL_MS = 5_000;

export class DirectUploadTicketStore {
  private readonly entries = new Map<string, TicketEntry>();
  private lastSweep = 0;

  constructor(private readonly now: () => number = Date.now) {}

  issue(entry: Omit<TicketEntry, 'expiresMs'>): string {
    const t = this.now();
    if (this.entries.size >= MAX_TICKETS || (this.entries.size > 0 && t - this.lastSweep >= SWEEP_INTERVAL_MS)) {
      this.sweep(t);
    }
    if (this.entries.size >= MAX_TICKETS) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    const ticket = randomBytes(24).toString('base64url');
    const expiresMs = Date.parse(entry.grant.expiresAt);
    this.entries.set(ticket, { ...entry, expiresMs: Number.isFinite(expiresMs) ? expiresMs : t + 300_000 });
    return ticket;
  }

  consume(
    ticket: unknown,
    expected: Readonly<{ app: string; tenant?: string; table: string; actorId?: string }>,
  ): TicketEntry | PresignRefusal {
    const t = this.now();
    if (this.entries.size > 0 && t - this.lastSweep >= SWEEP_INTERVAL_MS) {
      this.sweep(t);
    }
    if (typeof ticket !== 'string' || !ticket) {
      return { status: 400, code: 'invalid_ticket', error: 'A valid presign ticket is required to commit an upload.' };
    }
    const entry = this.entries.get(ticket);
    if (!entry) {
      return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
    }
    if (entry.expiresMs <= t) {
      this.entries.delete(ticket);
      return { status: 410, code: 'ticket_expired', error: 'Upload ticket has expired.' };
    }
    if (
      entry.app !== expected.app ||
      entry.tenant !== expected.tenant ||
      entry.table !== expected.table ||
      entry.actorId !== expected.actorId
    ) {
      return { status: 403, code: 'ticket_scope_mismatch', error: 'Upload ticket does not belong to this principal or resource.' };
    }
    this.entries.delete(ticket);
    return entry;
  }

  private sweep(t: number): void {
    this.lastSweep = t;
    for (const [k, v] of this.entries) {
      if (v.expiresMs <= t) this.entries.delete(k);
    }
  }
}

const defaultTicketStore = new DirectUploadTicketStore();
const fileRulesCache = new WeakMap<object, WeakMap<object, ReturnType<typeof appFileRules>>>();

function cachedAppFileRules(app: Parameters<typeof appFileRules>[0], schema: Parameters<typeof appFileRules>[1]) {
  let bySchema = fileRulesCache.get(app);
  if (bySchema) {
    const hit = bySchema.get(schema);
    if (hit) return hit;
  } else {
    bySchema = new WeakMap();
    fileRulesCache.set(app, bySchema);
  }
  const computed = appFileRules(app, schema);
  bySchema.set(schema, computed);
  return computed;
}

/**
 * HTTP routes `POST /api/files/presign` and `POST /api/files/commit` for single-App
 * hosts, reusing the exact same write gate, parent binding, stamps, and `recordedInsert`
 * path as `/api/upload`.
 */
export async function presignedUploadRoutes(
  post: PostContext,
  hooks: Pick<RecordHooks, 'gates' | 'after' | 'rules'>,
  tickets: DirectUploadTicketStore = defaultTicketStore,
  quota?: Readonly<{
    policy?: TenantQuotaPolicy;
    tenantId?: string;
    usedStorageBytes?: UsedStorageResolver;
  }>,
): Promise<boolean> {
  if (post.path !== PRESIGN_UPLOAD_PATH && post.path !== COMMIT_UPLOAD_PATH) return false;
  const tableId = findTable(post.schema, String(post.body.table ?? ''))?.id;
  const refused = hooks.gates.write(post, tableId);
  if (refused) {
    send(post.res, 403, { error: refused, code: 'forbidden' });
    return true;
  }
  const host = appForConnection(post.appHosts ?? [], post.connection, post.registry.configOf(post.connection)?.name);
  const rule = host && tableId ? cachedAppFileRules(host.app.app, post.schema).rules.get(tableId) : undefined;
  const appId = host?.app.app.id;
  if (!host || !tableId || !rule || !appId) {
    send(post.res, 404, { code: 'not_file_resource', error: 'This resource does not hold files.' });
    return true;
  }
  const actorId = post.who;
  const scope: FileScope = quota?.tenantId ? { app: appId, tenant: quota.tenantId } : { app: appId };
  const quotaOpts = quota?.policy
    ? {
        quotaPolicy: quota.policy,
        ...(quota.tenantId ? { tenantId: quota.tenantId } : {}),
        ...(quota.usedStorageBytes !== undefined ? { usedStorageBytes: quota.usedStorageBytes } : {}),
      }
    : {};

  if (post.path === PRESIGN_UPLOAD_PATH) {
    try {
      const grant = await presignDirectUpload(
        rule,
        scope,
        {
          name: post.body.name,
          contentType: post.body.contentType ?? post.body.type,
          contentLength: post.body.contentLength ?? post.body.size,
          checksumSha256: post.body.checksumSha256,
          ...(Array.isArray(post.body.accept) ? { accept: post.body.accept.filter((x): x is string => typeof x === 'string') } : {}),
        },
        quotaOpts,
      );
      if ('error' in grant) {
        send(post.res, grant.status, {
          code: grant.code,
          error: grant.error,
          ...(grant.limit !== undefined ? { limit: grant.limit, current: grant.current, addingBytes: grant.addingBytes } : {}),
        });
        return true;
      }
      const ticket = tickets.issue({
        app: appId,
        ...(quota?.tenantId ? { tenant: quota.tenantId } : {}),
        resource: rule.resource,
        table: tableId,
        actorId,
        grant,
      });
      send(post.res, 200, {
        ticket,
        url: grant.url,
        method: grant.method,
        headers: grant.headers,
        expiresAt: grant.expiresAt,
        maxBytes: grant.maxBytes,
        name: grant.name,
        contentType: grant.contentType,
        contentLength: grant.contentLength,
      });
      return true;
    } catch (error) {
      const trouble = fileStoreTrouble(error, 'stored');
      if (!trouble) throw error;
      send(post.res, 503, { code: 'store_unavailable', error: trouble });
      return true;
    }
  }

  // POST /api/files/commit
  if (!post.adapter.insert) {
    send(post.res, 501, { error: `${post.schema.dialect} connections are read-only in this build.` });
    return true;
  }
  const entry = tickets.consume(post.body.ticket, {
    app: appId,
    ...(quota?.tenantId ? { tenant: quota.tenantId } : {}),
    table: tableId,
    actorId,
  });
  if ('error' in entry) {
    send(post.res, entry.status, { code: entry.code, error: entry.error });
    return true;
  }
  try {
    const committed = await commitDirectUpload(
      rule,
      scope,
      {
        objectKey: entry.grant.objectKey,
        name: entry.grant.name,
        contentType: entry.grant.contentType,
        expectedBytes: entry.grant.contentLength,
        ...(entry.grant.checksumSha256 ? { checksumSha256: entry.grant.checksumSha256 } : {}),
        values: post.body.values,
      },
      quotaOpts,
    );
    if ('error' in committed) {
      send(post.res, committed.status, {
        code: committed.code,
        error: committed.error,
        ...(committed.limit !== undefined
          ? { limit: committed.limit, current: committed.current, addingBytes: committed.addingBytes }
          : {}),
      });
      return true;
    }
    let values = committed.values;
    const named = readUploadParent(post.body);
    if ('error' in named) {
      await committed.discard();
      send(post.res, named.status, { error: named.error });
      return true;
    }
    if (named.parent) {
      const bound = await bindUploadParent(post.schema, tableId, named.parent, values, (request) => post.adapter.query(request));
      if ('error' in bound) {
        await committed.discard();
        send(post.res, bound.status, { error: bound.error });
        return true;
      }
      values = serverRequest(bound.values);
    }
    if (rule.stamps && post.access?.fill) {
      const stamped = await post.access.fill({ table: tableId, values: values as InsertRequest['values'] }, post.adapter);
      values = serverRequest({ ...stamped.values });
    }
    const owner = post.resources?.connectionFor(tableId) ?? post.connection;
    const adapter = post.resources?.forConnection(owner) ?? post.adapter;
    const inserted = await writePlaced({ values, discard: committed.discard }, (placedValues) =>
      recordedInsert(
        { adapter, connection: owner, by: post.who, journal: false },
        { table: tableId, values: placedValues as InsertRequest['values'] },
      ),
    );
    if (inserted.result.key) hooks.after?.write(post, tableId, inserted.result.key);
    const reply = hooks.rules ? hooks.rules.reply({ ...inserted.result }, 'write') : { ...inserted.result };
    send(post.res, 200, reply);
    return true;
  } catch (error) {
    const trouble = fileStoreTrouble(error, 'stored');
    if (trouble) {
      send(post.res, 503, { code: 'store_unavailable', error: trouble });
      return true;
    }
    throw error;
  }
}
