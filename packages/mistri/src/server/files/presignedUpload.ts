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
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { InsertRequest } from '@mistriwork/engine/adapters/adapter.js';
import type { PostContext } from '@mistriwork/engine/server/http/context.js';
import { send } from '@mistriwork/engine/server/http/reply.js';
import type { RecordHooks } from '@mistriwork/engine/server/http/recordWrites.js';
import { recordedInsert } from '@mistriwork/engine/server/recordWriteOperations.js';
import { serverRequest } from '@mistriwork/engine/server/serverRequests.js';
import { findTable } from '@mistriwork/engine/shared/schema.js';
import { appFileRules, type AppFileRule } from '../../shared/app.js';
import { appForConnection } from '../app/apps.js';
import { activeSharedCache, type SharedCacheHandle } from '../cache/sharedCache.js';
import { sniffImage } from '../http/imageSniff.js';
import { processKey } from '../processKey.js';
import { enforceTenantUploadQuota } from '../tenant/tenantQuotaEnforcement.js';
import type { TenantQuotaPolicy } from '../tenant/tenantQuotas.js';
import type { Bucket } from './bucket.js';
import { bucketOf, fileStoreTrouble, newObjectKey, objectBelongs, writePlaced, type FileScope } from './fileStorage.js';
import { bindUploadParent, readUploadParent } from './uploadParent.js';

const PRESIGN_UPLOAD_PATH = '/api/files/presign';
const COMMIT_UPLOAD_PATH = '/api/files/commit';

const DEFAULT_PRESIGN_SECONDS = 300;
const MAX_TICKETS = 4096;
const MIN_MULTIPART_PART_BYTES = 5 * 1024 * 1024;
const DEFAULT_MULTIPART_PART_BYTES = 8 * 1024 * 1024;
const MAX_MULTIPART_PARTS = 10_000;
const STATELESS_TICKET_PREFIX = 'mt1.';
const MAGIC_SNIFF_BYTES = 512;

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

type FileScanStatus = 'clean' | 'quarantined' | 'pending_scan';

type FileScanDecision =
  | FileScanStatus
  | {
      readonly status: FileScanStatus;
      readonly reason?: string;
    };

interface FileScannerContext {
  readonly objectKey: string;
  readonly name: string;
  readonly declaredType: string;
  readonly sniffedType?: string;
  readonly size: number;
  readonly headerBytes: Uint8Array;
  readonly scope: FileScope;
  readonly bucket: Bucket;
}

type FileScanner = (context: FileScannerContext) => FileScanDecision | Promise<FileScanDecision>;

interface CommitDirectUploadInput {
  readonly objectKey: string;
  readonly name: string;
  readonly contentType?: string;
  readonly expectedBytes: number;
  readonly checksumSha256?: string;
  readonly values?: unknown;
  readonly accept?: readonly string[];
}

interface CommitDirectUploadOptions {
  readonly bucket?: Bucket;
  /** Optional declarative `TenantQuotaPolicy` re-verified against the actual committed byte size. */
  readonly quotaPolicy?: TenantQuotaPolicy;
  /** Optional tenant identifier used when resolving `quotaPolicy` (defaults to `scope.tenant`). */
  readonly tenantId?: string;
  /** Current storage used in bytes (or async resolver) when enforcing `quotaPolicy`. */
  readonly usedStorageBytes?: UsedStorageResolver;
  /** Disable Range-GET magic-byte inspection (enabled by default whenever `bucket.get` is available). */
  readonly sniffMagic?: boolean;
  /** Optional antivirus / content scanner hook evaluated before metadata commit (`quarantined` deletes object & refuses). */
  readonly scanner?: FileScanner;
}

interface CommittedDirectUpload {
  readonly values: Record<string, unknown>;
  readonly size: number;
  readonly sniffedType?: string;
  readonly scanStatus: FileScanStatus;
  readonly discard: () => Promise<void>;
}

/** Sniff common binary & active-content magic headers from the leading <=512 bytes of an uploaded object. */
export function sniffUploadedHeader(bytes: Uint8Array): string | undefined {
  if (!bytes.byteLength) return undefined;
  const img = sniffImage(bytes);
  if (img) return img;
  // PDF: %PDF-
  if (bytes.byteLength >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return 'application/pdf';
  }
  // ZIP / Office Open XML: PK\x03\x04 or PK\x05\x06
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  ) {
    return 'application/zip';
  }
  // ELF executable: \x7fELF
  if (bytes.byteLength >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return 'application/x-executable';
  }
  // Windows PE executable: MZ
  if (bytes.byteLength >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return 'application/x-executable';
  }
  // Active markup sniffing (HTML / SVG) ignoring leading whitespace or BOM.
  const text = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 256)))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'))) {
    return 'image/svg+xml';
  }
  if (text.startsWith('<!doctype html') || text.startsWith('<html') || text.startsWith('<script') || text.startsWith('<head')) {
    return 'text/html';
  }
  return undefined;
}

async function readHeaderSlice(bucket: Bucket, objectKey: string): Promise<Uint8Array> {
  if (typeof bucket.get !== 'function') return new Uint8Array(0);
  const reply = await bucket.get(objectKey, `bytes=0-${MAGIC_SNIFF_BYTES - 1}`).catch(() => undefined);
  if (!reply || !reply.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = reply.body.getReader();
  try {
    while (total < MAGIC_SNIFF_BYTES) {
      const next = await reader.read();
      if (next.done || !next.value) break;
      const take = Math.min(next.value.byteLength, MAGIC_SNIFF_BYTES - total);
      chunks.push(take === next.value.byteLength ? next.value : next.value.subarray(0, take));
      total += take;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

/**
 * Verify that a previously presigned object actually landed in the scoped bucket
 * with the expected byte size, verify magic-byte safety and optional scanner policy,
 * and build the server-marked row values ready for insert.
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
  const declaredMedia =
    typeof input.contentType === 'string' && input.contentType.length <= 127 && /^[\w.+-]+\/[\w.+-]+$/.test(input.contentType)
      ? input.contentType.toLowerCase()
      : 'application/octet-stream';

  let headerBytes: Uint8Array = new Uint8Array(0);
  let sniffedType: string | undefined;
  if (options.sniffMagic !== false && head.size > 0) {
    headerBytes = await readHeaderSlice(bucket, input.objectKey);
    sniffedType = sniffUploadedHeader(headerBytes);
    const activeSpoof =
      (declaredMedia.startsWith('image/') &&
        declaredMedia !== 'image/svg+xml' &&
        (sniffedType === 'text/html' || sniffedType === 'image/svg+xml' || sniffedType === 'application/x-executable')) ||
      (declaredMedia === 'application/pdf' &&
        (sniffedType === 'text/html' || sniffedType === 'image/svg+xml' || sniffedType === 'application/x-executable'));
    if (activeSpoof) {
      await bucket.delete(input.objectKey).catch(() => {});
      return {
        status: 415,
        code: 'content_type_mismatch',
        error: `Uploaded file bytes (${sniffedType}) do not match declared content type "${declaredMedia}".`,
      };
    }
    if (sniffedType && input.accept?.length && !matchesAccept(input.accept, named, sniffedType)) {
      await bucket.delete(input.objectKey).catch(() => {});
      return {
        status: 415,
        code: 'unsupported_media_type',
        error: `Detected file type "${sniffedType}" is not permitted for this upload.`,
      };
    }
  }

  let scanStatus: FileScanStatus = 'clean';
  if (options.scanner) {
    const rawDecision = await options.scanner({
      objectKey: input.objectKey,
      name: named,
      declaredType: declaredMedia,
      ...(sniffedType ? { sniffedType } : {}),
      size: head.size,
      headerBytes,
      scope,
      bucket,
    });
    const decision = typeof rawDecision === 'string' ? { status: rawDecision } : rawDecision;
    if (decision.status === 'quarantined') {
      await bucket.delete(input.objectKey).catch(() => {});
      return {
        status: 422,
        code: 'file_quarantined',
        error: decision.reason ?? 'The uploaded file failed security scanning and was quarantined.',
      };
    }
    scanStatus = decision.status;
  }

  const media = declaredMedia;
  const hexHash = input.checksumSha256 && /^[0-9a-f]{64}$/i.test(input.checksumSha256) ? input.checksumSha256.toLowerCase() : undefined;
  return {
    size: head.size,
    ...(sniffedType ? { sniffedType } : {}),
    scanStatus,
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

interface PresignedMultipartPart {
  readonly partNumber: number;
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
  readonly size: number;
}

interface PresignedMultipartGrant {
  readonly objectKey: string;
  readonly uploadId: string;
  readonly partSize: number;
  readonly parts: readonly PresignedMultipartPart[];
  readonly expiresAt: string;
  readonly maxBytes: number;
  readonly name: string;
  readonly contentType: string;
  readonly contentLength: number;
}

/**
 * Validate and initiate a direct-to-bucket S3/R2 multipart upload for files exceeding
 * single-PUT thresholds (e.g. > 25 MB), returning presigned URLs for every part.
 */
export async function presignMultipartUpload(
  rule: AppFileRule | undefined,
  scope: FileScope,
  input: PresignUploadInput & { readonly partSize?: number },
  options: PresignOptions = {},
): Promise<PresignedMultipartGrant | PresignRefusal> {
  if (!rule) return { status: 404, code: 'not_file_resource', error: 'This resource does not hold files.' };
  if (rule.storage !== 'bucket' || !rule.bucket || !rule.object) {
    return { status: 404, code: 'bucket_not_configured', error: 'Multipart uploads require a bucket-backed file resource.' };
  }
  const named = typeof input.name === 'string' ? sanitizeFileName(input.name) : '';
  if (!named || named.length > 255) {
    return { status: 400, code: 'invalid_name', error: 'A file needs a name of at most 255 characters.' };
  }
  const contentLength = typeof input.contentLength === 'number' ? input.contentLength : Number(input.contentLength);
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
    return { status: 400, code: 'invalid_size', error: 'contentLength must be a positive safe integer.' };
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
  }
  const rawType = input.contentType;
  const media =
    typeof rawType === 'string' && rawType.length <= 127 && /^[\w.+-]+\/[\w.+-]+$/.test(rawType)
      ? rawType.toLowerCase()
      : 'application/octet-stream';
  if (input.accept?.length && !matchesAccept(input.accept, named, media)) {
    return { status: 415, code: 'unsupported_media_type', error: `File type "${media}" is not permitted for this upload.` };
  }
  const requestedPart = input.partSize ?? DEFAULT_MULTIPART_PART_BYTES;
  const partSize = Math.max(MIN_MULTIPART_PART_BYTES, Math.floor(requestedPart));
  const partCount = Math.ceil(contentLength / partSize);
  if (partCount > MAX_MULTIPART_PARTS) {
    return { status: 400, code: 'too_many_parts', error: `Upload requires ${partCount} parts (max ${MAX_MULTIPART_PARTS}).` };
  }
  const bucket = options.bucket ?? bucketOf(rule);
  const objectKey = newObjectKey({ ...rule, bucket: rule.bucket }, scope);
  const signedContentType = options.rawContentType ? media : 'application/octet-stream';
  const seconds = options.expiresSeconds ?? DEFAULT_PRESIGN_SECONDS;
  const { uploadId } = await bucket.createMultipartUpload(objectKey, signedContentType);
  const parts: PresignedMultipartPart[] = [];
  let expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
  for (let i = 0; i < partCount; i += 1) {
    const partNumber = i + 1;
    const size = Math.min(partSize, contentLength - i * partSize);
    const signed = await bucket.presignPart(objectKey, uploadId, partNumber, seconds, { contentLength: size });
    expiresAt = signed.expiresAt;
    parts.push({ ...signed, size });
  }
  return {
    objectKey,
    uploadId,
    partSize,
    parts,
    expiresAt,
    maxBytes: rule.maxBytes,
    name: named,
    contentType: media,
    contentLength,
  };
}

/** Complete an S3/R2 multipart upload and run full `commitDirectUpload` verification (size, quota, magic bytes, scanner). */
export async function completeMultipartDirectUpload(
  rule: AppFileRule | undefined,
  scope: FileScope,
  input: CommitDirectUploadInput & {
    readonly uploadId: string;
    readonly parts: readonly { readonly partNumber: number; readonly etag: string }[];
  },
  options: Readonly<CommitDirectUploadOptions> = {},
): Promise<CommittedDirectUpload | PresignRefusal> {
  if (!rule || rule.storage !== 'bucket' || !rule.bucket || !rule.object) {
    return { status: 404, code: 'bucket_not_configured', error: 'This resource does not accept multipart bucket commits.' };
  }
  if (!objectBelongs(rule, scope, input.objectKey)) {
    return { status: 403, code: 'forbidden_object_key', error: 'Object key is outside the authorized scope.' };
  }
  const bucket = options.bucket ?? bucketOf(rule);
  try {
    await bucket.completeMultipartUpload(input.objectKey, input.uploadId, input.parts);
  } catch (error) {
    await bucket.abortMultipartUpload(input.objectKey, input.uploadId).catch(() => {});
    throw error;
  }
  return commitDirectUpload(rule, scope, input, options);
}

/** Issue a short-lived presigned GET download URL for an authorized object key in the scoped bucket. */
export async function presignDownload(
  rule: AppFileRule | undefined,
  scope: FileScope,
  objectKey: string,
  options: Readonly<{ bucket?: Bucket; expiresSeconds?: number; contentType?: string; disposition?: string }> = {},
): Promise<{ readonly url: string; readonly expiresAt: string } | PresignRefusal> {
  if (!rule || rule.storage !== 'bucket' || !rule.bucket || !rule.object) {
    return { status: 404, code: 'bucket_not_configured', error: 'Presigned downloads require a bucket-backed file resource.' };
  }
  if (!objectBelongs(rule, scope, objectKey)) {
    return { status: 403, code: 'forbidden_object_key', error: 'Object key is outside the authorized scope.' };
  }
  const seconds = Math.max(1, Math.min(604_800, Math.floor(options.expiresSeconds ?? DEFAULT_PRESIGN_SECONDS)));
  const bucket = options.bucket ?? bucketOf(rule);
  const url = await bucket.presign(objectKey, seconds, {
    ...(options.contentType ? { type: options.contentType } : {}),
    ...(options.disposition ? { disposition: options.disposition } : {}),
  });
  return { url, expiresAt: new Date(Date.now() + seconds * 1000).toISOString() };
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

interface StatelessTicketPayload extends TicketEntry {
  readonly jti: string;
}

interface DirectUploadTicketStoreOptions {
  readonly now?: () => number;
  /** Optional HMAC secret for multi-replica stateless tickets (defaults to env/process key). */
  readonly secret?: string;
  /** Previous HMAC secrets accepted during key rotation. */
  readonly previousSecrets?: readonly string[];
  /** Optional shared cache handle (Valkey/Redis) used for cross-pod single-use replay prevention. */
  readonly sharedCache?: SharedCacheHandle;
  /** Force `'stateless'` HMAC tickets even without a shared cache (default `'auto'`). */
  readonly mode?: 'auto' | 'memory' | 'stateless';
}

function deriveTicketKey(secret: string | Uint8Array): Buffer {
  return Buffer.from(
    hkdfSync('sha256', typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret, 'mistri-upload-ticket', 'v1', 32),
  );
}

/**
 * Single-use server-side ticket registry binding a presigned upload grant to the
 * principal, App, tenant, and resource that requested it, preventing replay or
 * cross-tenant/cross-actor commits.
 *
 * In single-process mode (`issue` / `consume`), tickets stay in memory. Across
 * multiple replicas (`issueAsync` / `consumeAsync` with `sharedCache` or
 * `mode: 'stateless'`), tickets are HMAC-sealed (`mt1.<payload>.<sig>`) so any
 * replica can verify the grant, while `SharedCacheHandle` tracks spent `jti`
 * markers to prevent cross-pod replay.
 */
const SWEEP_INTERVAL_MS = 5_000;

export class DirectUploadTicketStore {
  private readonly entries = new Map<string, TicketEntry>();
  private readonly spentJtis = new Map<string, number>();
  private readonly now: () => number;
  private readonly mode: 'auto' | 'memory' | 'stateless';
  private readonly sharedCache?: SharedCacheHandle;
  private readonly explicitKeys?: readonly Buffer[];
  private lastSweep = 0;

  constructor(nowOrOptions: (() => number) | DirectUploadTicketStoreOptions = Date.now) {
    if (typeof nowOrOptions === 'function') {
      this.now = nowOrOptions;
      this.mode = 'auto';
    } else {
      this.now = nowOrOptions.now ?? Date.now;
      this.mode = nowOrOptions.mode ?? 'auto';
      this.sharedCache = nowOrOptions.sharedCache;
      if (nowOrOptions.secret) {
        this.explicitKeys = [
          deriveTicketKey(nowOrOptions.secret),
          ...(nowOrOptions.previousSecrets ?? []).filter(Boolean).map((s) => deriveTicketKey(s)),
        ];
      }
    }
  }

  private resolveSharedCache(): SharedCacheHandle | undefined {
    return this.sharedCache ?? activeSharedCache();
  }

  private resolveSigningKeys(): readonly Buffer[] {
    if (this.explicitKeys) return this.explicitKeys;
    const envSecret = process.env.MISTRI_UPLOAD_TICKET_KEY ?? process.env.MISTRI_CACHE_KEY ?? process.env.BETTER_AUTH_SECRET ?? '';
    const primary = envSecret ? deriveTicketKey(envSecret) : deriveTicketKey(processKey('upload-ticket.v1'));
    const prev = process.env.MISTRI_UPLOAD_TICKET_KEY_PREVIOUS;
    return prev ? [primary, deriveTicketKey(prev)] : [primary];
  }

  issue(entry: Omit<TicketEntry, 'expiresMs'>): string {
    if (this.mode === 'stateless') {
      return this.sealStateless(entry);
    }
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

  /** Multi-replica issue: emits an HMAC-sealed stateless ticket whenever a shared cache or stateless mode is active. */
  async issueAsync(entry: Omit<TicketEntry, 'expiresMs'>): Promise<string> {
    if (this.mode === 'memory') return this.issue(entry);
    if (this.mode === 'stateless' || this.resolveSharedCache() !== undefined) {
      return this.sealStateless(entry);
    }
    return this.issue(entry);
  }

  private sealStateless(entry: Omit<TicketEntry, 'expiresMs'>): string {
    const t = this.now();
    const expiresMs = Date.parse(entry.grant.expiresAt);
    const payload: StatelessTicketPayload = {
      ...entry,
      expiresMs: Number.isFinite(expiresMs) ? expiresMs : t + 300_000,
      jti: randomBytes(16).toString('base64url'),
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const [key] = this.resolveSigningKeys();
    const sig = createHmac('sha256', key!).update(encoded).digest('base64url');
    return `${STATELESS_TICKET_PREFIX}${encoded}.${sig}`;
  }

  private openStateless(
    ticket: string,
    expected: Readonly<{ app: string; tenant?: string; table: string; actorId?: string }>,
  ): { readonly entry: StatelessTicketPayload } | PresignRefusal {
    const body = ticket.slice(STATELESS_TICKET_PREFIX.length);
    const dot = body.lastIndexOf('.');
    if (dot <= 0) {
      return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
    }
    const encoded = body.slice(0, dot);
    const sigStr = body.slice(dot + 1);
    const sigBuf = Buffer.from(sigStr, 'base64url');
    const keys = this.resolveSigningKeys();
    let verified = false;
    for (const key of keys) {
      const expectedSig = createHmac('sha256', key).update(encoded).digest();
      if (sigBuf.byteLength === expectedSig.byteLength && timingSafeEqual(sigBuf, expectedSig)) {
        verified = true;
        break;
      }
    }
    if (!verified) {
      return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
    }
    let parsed: StatelessTicketPayload;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as StatelessTicketPayload;
    } catch {
      return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
    }
    const t = this.now();
    if (!parsed || typeof parsed.jti !== 'string' || !parsed.grant || typeof parsed.expiresMs !== 'number') {
      return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
    }
    if (parsed.expiresMs <= t) {
      return { status: 410, code: 'ticket_expired', error: 'Upload ticket has expired.' };
    }
    if (
      parsed.app !== expected.app ||
      parsed.tenant !== expected.tenant ||
      parsed.table !== expected.table ||
      parsed.actorId !== expected.actorId
    ) {
      return { status: 403, code: 'ticket_scope_mismatch', error: 'Upload ticket does not belong to this principal or resource.' };
    }
    return { entry: parsed };
  }

  consume(
    ticket: unknown,
    expected: Readonly<{ app: string; tenant?: string; table: string; actorId?: string }>,
  ): TicketEntry | PresignRefusal {
    const t = this.now();
    if ((this.entries.size > 0 || this.spentJtis.size > 0) && t - this.lastSweep >= SWEEP_INTERVAL_MS) {
      this.sweep(t);
    }
    if (typeof ticket !== 'string' || !ticket) {
      return { status: 400, code: 'invalid_ticket', error: 'A valid presign ticket is required to commit an upload.' };
    }
    if (ticket.startsWith(STATELESS_TICKET_PREFIX)) {
      const opened = this.openStateless(ticket, expected);
      if ('error' in opened) return opened;
      if (this.spentJtis.has(opened.entry.jti)) {
        return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
      }
      this.spentJtis.set(opened.entry.jti, opened.entry.expiresMs);
      return opened.entry;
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

  /** Multi-replica consume: verifies stateless HMAC tickets and checks/marks spent `jti` across pods via `SharedCacheHandle`. */
  async consumeAsync(
    ticket: unknown,
    expected: Readonly<{ app: string; tenant?: string; table: string; actorId?: string }>,
  ): Promise<TicketEntry | PresignRefusal> {
    if (typeof ticket === 'string' && ticket.startsWith(STATELESS_TICKET_PREFIX)) {
      const t = this.now();
      if (this.spentJtis.size > 0 && t - this.lastSweep >= SWEEP_INTERVAL_MS) {
        this.sweep(t);
      }
      const opened = this.openStateless(ticket, expected);
      if ('error' in opened) return opened;
      if (this.spentJtis.has(opened.entry.jti)) {
        return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
      }
      const cache = this.resolveSharedCache();
      if (cache) {
        const usedKey = `upload-ticket:used:${opened.entry.jti}`;
        const existing = await cache.mgetRaw([usedKey]).catch(() => [undefined]);
        if (existing[0] !== undefined) {
          this.spentJtis.set(opened.entry.jti, opened.entry.expiresMs);
          return { status: 404, code: 'ticket_not_found', error: 'Upload ticket is unknown, expired, or already committed.' };
        }
        const ttlMs = Math.max(1_000, opened.entry.expiresMs - t);
        await cache.setMarker(usedKey, '1', ttlMs).catch(() => {});
      }
      this.spentJtis.set(opened.entry.jti, opened.entry.expiresMs);
      return opened.entry;
    }
    return this.consume(ticket, expected);
  }

  private sweep(t: number): void {
    this.lastSweep = t;
    for (const [k, v] of this.entries) {
      if (v.expiresMs <= t) this.entries.delete(k);
    }
    for (const [k, exp] of this.spentJtis) {
      if (exp <= t) this.spentJtis.delete(k);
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
      const ticket = await tickets.issueAsync({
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
  const entry = await tickets.consumeAsync(post.body.ticket, {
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
