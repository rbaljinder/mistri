/**
 * Self-serve Assistant Knowledge Base document store with SQLite and PostgreSQL
 * (`mistri` runtime schema) parity.
 *
 * Stores admin-uploaded markdown, plain-text, and simple PDF reference documents
 * (SOPs, playbooks, FAQs, policies) strictly partitioned by `(app_id, tenant_id)`
 * so plain Apps (`tenant_id = ''`) and multi-tenant Apps (`tenant_id = <tenant>`)
 * share one storage contract with zero cross-tenant leakage.
 *
 * Security & resource bounds:
 * - Allowlisted MIME types only (`text/markdown`, `text/plain`, `application/pdf`).
 * - Rejects binary/unsupported files, invalid UTF-8, NUL bytes, and unreadable PDFs with 422.
 * - Strict size caps (256 KiB extracted text, 1 MiB upload payload) and per-scope quotas
 *   (100 documents, 10 MiB total text) with zip-bomb bounded PDF decompression.
 * - Sanitizes filenames (strips directory prefixes, leading dots, control/bidi chars).
 * - SHA-256 digest & per-scope deduplication.
 * - Composite primary key `(app_id, tenant_id, id)` prevents cross-tenant overwrite at the DB layer.
 */
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { withPostgresMaintenanceTransaction } from '@mistriwork/engine/adapters/postgresMaintenance.js';
import type { PgQuery } from '@mistriwork/engine/adapters/postgresPool.js';
import { RUNTIME_SCHEMA, runtimeRelation } from '@mistriwork/engine/shared/runtimeTables.js';
import { sanitizeAttachmentFilename } from '../../shared/appAssistantAttachments.js';

const KNOWLEDGE_ALLOWED_MIME_TYPES = Object.freeze(['text/markdown', 'text/plain', 'application/pdf'] as const);
type KnowledgeMimeType = (typeof KNOWLEDGE_ALLOWED_MIME_TYPES)[number];

const KNOWLEDGE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_TEXT_BYTES = 256 * 1024;
export const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024;
export const DEFAULT_MAX_DOCS_PER_SCOPE = 100;
const DEFAULT_MAX_SCOPE_BYTES = 10 * 1024 * 1024;

const KNOWLEDGE_EXCERPT_CHARS = 180;
const KNOWLEDGE_PREVIEW_CHARS = 160;
const KNOWLEDGE_MAX_SEARCH_LIMIT = 12;
const MAX_TITLE_CHARS = 160;
const MAX_DOC_ID_CHARS = 128;
const MAX_APP_ID_CHARS = 128;
const MAX_TENANT_ID_CHARS = 128;
const MAX_CREATED_BY_CHARS = 256;
const MAX_PDF_STREAMS = 128;

const SCHEMA_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const DOC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** SQLite physical table name in Mistri's reserved runtime namespace (distinct from ASSISTANT_PREFIX). */
export const SQLITE_KNOWLEDGE_DOCS_TABLE = runtimeRelation('sqlite', 'knowledge_docs').relname;
/** PostgreSQL unqualified table name inside the `mistri` runtime schema (distinct from ASSISTANT_PREFIX). */
export const POSTGRES_KNOWLEDGE_DOCS_TABLE = runtimeRelation('postgres', 'knowledge_docs').relname;

const SQLITE_SCOPE_INDEX = `${SQLITE_KNOWLEDGE_DOCS_TABLE}_scope_idx`;
const SQLITE_SHA_INDEX = `${SQLITE_KNOWLEDGE_DOCS_TABLE}_sha_idx`;
const POSTGRES_SCOPE_INDEX = `${POSTGRES_KNOWLEDGE_DOCS_TABLE}_scope_idx`;
const POSTGRES_SHA_INDEX = `${POSTGRES_KNOWLEDGE_DOCS_TABLE}_sha_idx`;

/** Strict partition scope for knowledge documents: `tenantId` is `''` for plain Apps. */
export interface KnowledgeScope {
  readonly appId: string;
  readonly tenantId: string;
}

/** Full stored knowledge document record. */
interface KnowledgeDoc {
  readonly id: string;
  readonly appId: string;
  readonly tenantId: string;
  readonly title: string;
  readonly filename: string;
  readonly mimeType: KnowledgeMimeType;
  readonly contentText: string;
  readonly contentBytes: number;
  readonly sha256: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Compact knowledge document metadata returned by list and upload responses. */
interface KnowledgeDocSummary {
  readonly id: string;
  readonly appId: string;
  readonly tenantId: string;
  readonly title: string;
  readonly filename: string;
  readonly mimeType: KnowledgeMimeType;
  readonly preview: string;
  readonly contentBytes: number;
  readonly sha256: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Quota utilization and configured limits for one `(appId, tenantId)` scope. */
interface KnowledgeQuota {
  readonly count: number;
  readonly maxCount: number;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly maxDocBytes: number;
  readonly maxUploadBytes: number;
}

/** Input payload for creating or updating a knowledge document. */
interface KnowledgeUpsertInput {
  readonly id?: string;
  readonly title: string;
  readonly filename?: string;
  readonly mimeType?: string;
  /** UTF-8 text or markdown body (used for `text/markdown` and `text/plain`). */
  readonly content?: string;
  /** Base64-encoded file content (required for `application/pdf`; also accepted for text/markdown). */
  readonly base64?: string;
  readonly createdBy?: string;
}

/** Result returned by `upsert`, indicating whether a new doc was created or deduplicated by SHA-256. */
interface KnowledgeUpsertResult {
  readonly doc: KnowledgeDoc;
  readonly created: boolean;
  readonly deduplicated: boolean;
}

/** Ranked search hit returned by `search(scope, queryText, limit)`. */
interface KnowledgeSearchHit {
  readonly id: string;
  readonly title: string;
  readonly filename: string;
  readonly mimeType: KnowledgeMimeType;
  readonly excerpt: string;
  readonly score: number;
  readonly updatedAt: string;
}

/** Configurable store bounds. */
export interface KnowledgeStoreLimits {
  readonly maxTextBytes?: number;
  readonly maxUploadBytes?: number;
  readonly maxDocsPerScope?: number;
  readonly maxScopeBytes?: number;
}

/** Storage contract implemented identically by both SQLite and PostgreSQL backends. */
export interface KnowledgeDocStore {
  list(scope: KnowledgeScope): Promise<readonly KnowledgeDocSummary[]>;
  get(scope: KnowledgeScope, id: string): Promise<KnowledgeDoc | null>;
  upsert(scope: KnowledgeScope, input: KnowledgeUpsertInput): Promise<KnowledgeUpsertResult>;
  remove(scope: KnowledgeScope, id: string): Promise<boolean>;
  search(scope: KnowledgeScope, queryText: string, limit?: number): Promise<readonly KnowledgeSearchHit[]>;
  quota(scope: KnowledgeScope): Promise<KnowledgeQuota>;
  close?(): void | Promise<void>;
}

/** Structured validation/refusal error thrown on invalid uploads, unsupported types, or exceeded quotas. */
export class KnowledgeValidationError extends Error {
  constructor(
    readonly status: 400 | 413 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeValidationError';
  }
}

interface ResolvedLimits {
  readonly maxTextBytes: number;
  readonly maxUploadBytes: number;
  readonly maxDocsPerScope: number;
  readonly maxScopeBytes: number;
}

function resolveLimits(limits?: KnowledgeStoreLimits): ResolvedLimits {
  return Object.freeze({
    maxTextBytes: Math.max(1024, limits?.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES),
    maxUploadBytes: Math.max(1024, limits?.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES),
    maxDocsPerScope: Math.max(1, limits?.maxDocsPerScope ?? DEFAULT_MAX_DOCS_PER_SCOPE),
    maxScopeBytes: Math.max(1024, limits?.maxScopeBytes ?? DEFAULT_MAX_SCOPE_BYTES),
  });
}

function qualifyPostgres(schema: string, table: string): string {
  if (!SCHEMA_IDENT_RE.test(schema)) {
    throw new Error(`Invalid PostgreSQL schema identifier "${schema}".`);
  }
  return `"${schema}"."${table}"`;
}

function hasDisallowedControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeScope(scope: KnowledgeScope): KnowledgeScope {
  if (!scope || typeof scope !== 'object') {
    throw new KnowledgeValidationError(400, 'invalid_scope', 'Knowledge scope is required.');
  }
  const appId = typeof scope.appId === 'string' ? scope.appId.trim() : '';
  if (!appId || appId.length > MAX_APP_ID_CHARS || hasDisallowedControl(appId)) {
    throw new KnowledgeValidationError(400, 'invalid_scope', 'A valid appId is required.');
  }
  const tenantId = typeof scope.tenantId === 'string' ? scope.tenantId.trim() : '';
  if (tenantId.length > MAX_TENANT_ID_CHARS || hasDisallowedControl(tenantId)) {
    throw new KnowledgeValidationError(400, 'invalid_scope', 'A valid tenantId is required.');
  }
  return Object.freeze({ appId, tenantId });
}

function defaultExtensionForMime(mimeType: KnowledgeMimeType): string {
  if (mimeType === 'application/pdf') return '.pdf';
  if (mimeType === 'text/plain') return '.txt';
  return '.md';
}

function inferMimeFromFilename(filename: string | undefined): KnowledgeMimeType | undefined {
  if (!filename) return undefined;
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return undefined;
}

/**
 * Sanitize a knowledge document filename using Mistri's upload policy:
 * strips directory prefixes (`/` and `\`), leading dots, control chars, and bidi overrides.
 * Falls back to a safe slug derived from `fallbackTitle` when the input reduces to empty.
 */
export function sanitizeKnowledgeFilename(
  raw: string | undefined,
  fallbackTitle?: string,
  mimeType: KnowledgeMimeType = 'text/markdown',
): string {
  if (typeof raw === 'string' && raw.trim()) {
    const sanitized = sanitizeAttachmentFilename(raw);
    if (sanitized) return sanitized;
  }
  const ext = defaultExtensionForMime(mimeType);
  const slug = (fallbackTitle ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${slug || 'document'}${ext}`;
}

function normalizeMimeType(rawMime: string | undefined, filename: string | undefined, hasBase64: boolean): KnowledgeMimeType {
  let candidate = typeof rawMime === 'string' ? rawMime.split(';', 1)[0]!.trim().toLowerCase() : '';
  if (!candidate) {
    const inferred = inferMimeFromFilename(filename);
    if (inferred) {
      candidate = inferred;
    } else if (!hasBase64) {
      candidate = 'text/markdown';
    }
  }
  if ((KNOWLEDGE_ALLOWED_MIME_TYPES as readonly string[]).includes(candidate)) {
    return candidate as KnowledgeMimeType;
  }
  throw new KnowledgeValidationError(
    422,
    'unsupported_media_type',
    `Unsupported document type "${candidate || 'unknown'}". Allowed types: text/markdown, text/plain, application/pdf.`,
  );
}

function looksBinaryBytes(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  // Reject well-known binary file signatures masquerading as plain text/markdown.
  if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return true; // %PDF-
  }
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return true; // PNG
  }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return true; // ZIP
  }
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return true; // ELF
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true; // JPEG
  }
  const sampleLen = Math.min(bytes.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i]!;
    if (b === 0x00) return true;
    if ((b < 0x09 || (b > 0x0d && b < 0x20)) && b !== 0x1b) {
      controlCount += 1;
    }
  }
  return controlCount > Math.max(4, sampleLen * 0.05);
}

function looksBinaryString(text: string): boolean {
  if (text.includes('\0')) return true;
  if (text.startsWith('%PDF-')) return true;
  const sampleLen = Math.min(text.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if (code < 0x09 || (code > 0x0d && code < 0x20)) {
      controlCount += 1;
    }
  }
  return controlCount > Math.max(4, sampleLen * 0.05);
}

function decodeStrictBase64(raw: string, maxBytes: number): Buffer {
  const compact = raw.replace(/\s+/g, '');
  if (!compact.length || compact.length % 4 !== 0 || !BASE64_RE.test(compact)) {
    throw new KnowledgeValidationError(422, 'invalid_base64', 'Document base64 payload is invalid.');
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  const estimated = (compact.length / 4) * 3 - padding;
  if (estimated <= 0) {
    throw new KnowledgeValidationError(422, 'empty_content', 'Document payload cannot be empty.');
  }
  if (estimated > maxBytes) {
    throw new KnowledgeValidationError(413, 'upload_too_large', `Uploaded document exceeds the ${maxBytes}-byte limit.`);
  }
  const bytes = Buffer.from(compact, 'base64');
  if (!bytes.length || bytes.toString('base64') !== compact) {
    throw new KnowledgeValidationError(422, 'invalid_base64', 'Document base64 payload is invalid.');
  }
  if (bytes.length > maxBytes) {
    throw new KnowledgeValidationError(413, 'upload_too_large', `Uploaded document exceeds the ${maxBytes}-byte limit.`);
  }
  return bytes;
}

function decodePdfLiteralString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const next = raw[i]!;
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '(':
      case ')':
      case '\\':
        out += next;
        break;
      case '\r':
        if (raw[i + 1] === '\n') i += 1;
        break;
      case '\n':
        break;
      default:
        if (next >= '0' && next <= '7') {
          let oct = next;
          for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7'; k += 1) {
            i += 1;
            oct += raw[i]!;
          }
          const code = parseInt(oct, 8) & 0xff;
          if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
            out += String.fromCharCode(code);
          }
        } else {
          out += next;
        }
        break;
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (!clean.length || !/^[0-9a-fA-F]+$/.test(clean)) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i]! << 8) | bytes[i + 1]!;
      if (code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        out += String.fromCharCode(code);
      }
    }
    return out;
  }
  return bytes.toString('latin1');
}

function stripDisallowedControls(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      out += ' ';
    } else {
      out += text[i]!;
    }
  }
  return out;
}

function extractTextFromPdfContentStream(streamText: string, maxChars: number): string[] {
  const segments: string[] = [];
  let totalChars = 0;
  const pushSegment = (text: string) => {
    const cleaned = stripDisallowedControls(text).trim();
    if (!cleaned || totalChars >= maxChars) return;
    const remaining = maxChars - totalChars;
    const slice = cleaned.length > remaining ? cleaned.slice(0, remaining) : cleaned;
    segments.push(slice);
    totalChars += slice.length;
  };

  // Walk BT ... ET text blocks to extract literal (...) Tj / [...] TJ / <hex> Tj strings.
  const blockRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(streamText)) !== null && totalChars < maxChars) {
    const block = match[1]!;
    const pieces: string[] = [];
    let i = 0;
    while (i < block.length && totalChars < maxChars) {
      const ch = block[i]!;
      if (ch === '(') {
        // Parse balanced PDF literal string
        let depth = 1;
        let buf = '';
        i += 1;
        while (i < block.length && depth > 0) {
          const c = block[i]!;
          if (c === '\\' && i + 1 < block.length) {
            buf += c + block[i + 1]!;
            i += 2;
            continue;
          }
          if (c === '(') depth += 1;
          else if (c === ')') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          buf += c;
          i += 1;
        }
        const decoded = decodePdfLiteralString(buf);
        if (decoded) pieces.push(decoded);
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const close = block.indexOf('>', i + 1);
        if (close > i) {
          const decoded = decodePdfHexString(block.slice(i + 1, close));
          if (decoded) pieces.push(decoded);
          i = close + 1;
          continue;
        }
      }
      i += 1;
    }
    if (pieces.length) {
      pushSegment(pieces.join(' '));
    }
  }
  return segments;
}

/**
 * Safely extract readable text from an uncompressed or FlateDecode-compressed
 * simple PDF with strict memory/decompression bounds (zip-bomb safe).
 */
export function extractTextFromPdf(bytes: Buffer, maxTextBytes: number): string {
  if (bytes.length < 5 || bytes[0] !== 0x25 || bytes[1] !== 0x50 || bytes[2] !== 0x44 || bytes[3] !== 0x46 || bytes[4] !== 0x2d) {
    throw new KnowledgeValidationError(422, 'invalid_pdf', 'Uploaded PDF does not start with a valid %PDF- header.');
  }

  const maxChars = maxTextBytes + 1024;
  const maxTotalInflated = Math.min(4 * 1024 * 1024, maxTextBytes * 4);
  const rawLatin1 = bytes.toString('latin1');
  const extracted: string[] = [];

  // 1. Extract directly from any uncompressed BT..ET blocks.
  extracted.push(...extractTextFromPdfContentStream(rawLatin1, maxChars));

  // 2. Also inspect bounded PDF stream objects (including FlateDecode).
  let streamCount = 0;
  let inflatedBudget = maxTotalInflated;
  let cursor = 0;
  while (cursor < bytes.length && streamCount < MAX_PDF_STREAMS && inflatedBudget > 0) {
    const streamPos = bytes.indexOf('stream', cursor, 'latin1');
    if (streamPos < 0) break;
    // Ensure 'stream' is not part of 'endstream'
    if (streamPos >= 3 && bytes.subarray(streamPos - 3, streamPos).toString('latin1') === 'end') {
      cursor = streamPos + 6;
      continue;
    }
    let dataStart = streamPos + 6;
    if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
    else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;
    else {
      cursor = streamPos + 6;
      continue;
    }
    const endPos = bytes.indexOf('endstream', dataStart, 'latin1');
    if (endPos < 0) break;
    streamCount += 1;
    cursor = endPos + 9;

    const headerSlice = bytes.subarray(Math.max(0, streamPos - 256), streamPos).toString('latin1');
    if (!/\/FlateDecode\b/.test(headerSlice)) continue;

    let streamEnd = endPos;
    while (streamEnd > dataStart && (bytes[streamEnd - 1] === 0x0a || bytes[streamEnd - 1] === 0x0d)) {
      streamEnd -= 1;
    }
    const compressed = bytes.subarray(dataStart, streamEnd);
    if (!compressed.length) continue;

    try {
      const inflated = inflateSync(compressed, { maxOutputLength: Math.min(inflatedBudget, maxTextBytes * 2) });
      inflatedBudget -= inflated.length;
      const text = inflated.toString('latin1');
      if (text.includes('BT')) {
        extracted.push(...extractTextFromPdfContentStream(text, maxChars));
      }
    } catch {
      /* Ignore unreadable/encrypted/oversized FlateDecode streams safely. */
    }
  }

  const normalized = extracted
    .join('\n')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!normalized || !/[A-Za-z0-9]/.test(normalized)) {
    throw new KnowledgeValidationError(
      422,
      'unreadable_pdf',
      'No readable text could be extracted from this PDF. Upload a text-based PDF, Markdown, or plain text file.',
    );
  }
  const textBytes = Buffer.byteLength(normalized, 'utf8');
  if (textBytes > maxTextBytes) {
    throw new KnowledgeValidationError(
      413,
      'document_too_large',
      `Extracted PDF text (${textBytes} bytes) exceeds the ${maxTextBytes}-byte document limit.`,
    );
  }
  return normalized;
}

function normalizeAndValidateInput(
  input: KnowledgeUpsertInput,
  limits: ResolvedLimits,
): {
  readonly id?: string;
  readonly title: string;
  readonly filename: string;
  readonly mimeType: KnowledgeMimeType;
  readonly contentText: string;
  readonly contentBytes: number;
  readonly sha256: string;
  readonly createdBy: string;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new KnowledgeValidationError(400, 'invalid_document', 'Document payload must be an object.');
  }

  let explicitId: string | undefined;
  if (input.id !== undefined) {
    if (typeof input.id !== 'string' || !DOC_ID_RE.test(input.id.trim()) || input.id.trim().length > MAX_DOC_ID_CHARS) {
      throw new KnowledgeValidationError(400, 'invalid_id', 'Document id must be an alphanumeric slug (1-128 characters).');
    }
    explicitId = input.id.trim();
  }

  if (typeof input.title !== 'string' || hasDisallowedControl(input.title)) {
    throw new KnowledgeValidationError(400, 'invalid_title', 'Document title must be a plain text string.');
  }
  const title = input.title.trim();
  if (!title || title.length > MAX_TITLE_CHARS) {
    throw new KnowledgeValidationError(400, 'invalid_title', `Document title must be between 1 and ${MAX_TITLE_CHARS} characters.`);
  }

  const hasBase64 = typeof input.base64 === 'string' && input.base64.trim().length > 0;
  const hasContent = typeof input.content === 'string';
  if (!hasBase64 && !hasContent) {
    throw new KnowledgeValidationError(400, 'missing_content', 'Provide either "content" (text/markdown) or "base64" (file payload).');
  }

  const mimeType = normalizeMimeType(input.mimeType, input.filename, hasBase64);
  const filename = sanitizeKnowledgeFilename(input.filename, title, mimeType);

  let contentText: string;
  if (mimeType === 'application/pdf') {
    if (!hasBase64) {
      throw new KnowledgeValidationError(422, 'invalid_pdf', 'PDF uploads must supply base64-encoded file bytes.');
    }
    const pdfBytes = decodeStrictBase64(input.base64!, limits.maxUploadBytes);
    contentText = extractTextFromPdf(pdfBytes, limits.maxTextBytes);
  } else {
    let rawText: string;
    if (hasBase64) {
      const bytes = decodeStrictBase64(input.base64!, limits.maxUploadBytes);
      if (looksBinaryBytes(bytes)) {
        throw new KnowledgeValidationError(
          422,
          'binary_content',
          'Plain text and markdown documents must contain readable UTF-8 text, not binary data.',
        );
      }
      try {
        rawText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new KnowledgeValidationError(422, 'binary_content', 'Plain text and markdown documents must be valid UTF-8 text.');
      }
    } else {
      rawText = input.content!;
      if (looksBinaryString(rawText)) {
        throw new KnowledgeValidationError(
          422,
          'binary_content',
          'Plain text and markdown documents must contain readable UTF-8 text, not binary data.',
        );
      }
    }
    contentText = rawText.replace(/\r\n?/g, '\n').trim();
    if (!contentText) {
      throw new KnowledgeValidationError(422, 'empty_content', 'Document content cannot be empty.');
    }
    const textBytes = Buffer.byteLength(contentText, 'utf8');
    if (textBytes > limits.maxTextBytes) {
      throw new KnowledgeValidationError(
        413,
        'document_too_large',
        `Document text (${textBytes} bytes) exceeds the ${limits.maxTextBytes}-byte limit.`,
      );
    }
  }

  const contentBytes = Buffer.byteLength(contentText, 'utf8');
  const sha256 = createHash('sha256').update(contentText, 'utf8').digest('hex');
  const rawCreatedBy = typeof input.createdBy === 'string' && !hasDisallowedControl(input.createdBy) ? input.createdBy.trim() : '';
  const createdBy = rawCreatedBy.slice(0, MAX_CREATED_BY_CHARS);

  return Object.freeze({
    ...(explicitId !== undefined ? { id: explicitId } : {}),
    title,
    filename,
    mimeType,
    contentText,
    contentBytes,
    sha256,
    createdBy,
  });
}

function previewOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= KNOWLEDGE_PREVIEW_CHARS) return flat;
  const cut = flat.lastIndexOf(' ', KNOWLEDGE_PREVIEW_CHARS);
  return `${flat.slice(0, cut > 40 ? cut : KNOWLEDGE_PREVIEW_CHARS).trim()}…`;
}

export function summarizeKnowledgeDoc(doc: KnowledgeDoc): KnowledgeDocSummary {
  return Object.freeze({
    id: doc.id,
    appId: doc.appId,
    tenantId: doc.tenantId,
    title: doc.title,
    filename: doc.filename,
    mimeType: doc.mimeType,
    preview: previewOf(doc.contentText),
    contentBytes: doc.contentBytes,
    sha256: doc.sha256,
    createdBy: doc.createdBy,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  });
}

function rowToDoc(row: Record<string, unknown>): KnowledgeDoc {
  const rawMime = String(row.mime_type ?? 'text/markdown');
  const mimeType: KnowledgeMimeType = (KNOWLEDGE_ALLOWED_MIME_TYPES as readonly string[]).includes(rawMime)
    ? (rawMime as KnowledgeMimeType)
    : 'text/markdown';
  const contentText = String(row.content_text ?? '');
  const contentBytes = Number(row.content_bytes ?? Buffer.byteLength(contentText, 'utf8'));
  return Object.freeze({
    id: String(row.id),
    appId: String(row.app_id),
    tenantId: String(row.tenant_id ?? ''),
    title: String(row.title),
    filename: String(row.filename),
    mimeType,
    contentText,
    contentBytes: Number.isFinite(contentBytes) ? contentBytes : Buffer.byteLength(contentText, 'utf8'),
    sha256: String(row.sha256),
    createdBy: String(row.created_by ?? ''),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

function tokenizeQuery(queryText: string): string[] {
  const words = queryText
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
  if (words.length) return [...new Set(words)];
  const fallback = queryText
    .toLowerCase()
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return [...new Set(fallback)];
}

function excerptCenteredAround(text: string, queryText: string, terms: readonly string[]): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= KNOWLEDGE_EXCERPT_CHARS) return flat;

  const lower = flat.toLowerCase();
  const phrase = queryText.replace(/\s+/g, ' ').trim().toLowerCase();
  let hitAt = phrase ? lower.indexOf(phrase) : -1;
  let hitLen = hitAt >= 0 ? phrase.length : 0;

  if (hitAt < 0) {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        hitAt = idx;
        hitLen = term.length;
        break;
      }
    }
  }

  if (hitAt < 0) {
    const cut = flat.lastIndexOf(' ', KNOWLEDGE_EXCERPT_CHARS);
    return `${flat.slice(0, cut > 40 ? cut : KNOWLEDGE_EXCERPT_CHARS).trim()}…`;
  }

  let start = Math.max(0, hitAt - 48);
  if (start > 0) {
    const space = flat.indexOf(' ', start - 1);
    start = space >= 0 && space < hitAt ? space + 1 : hitAt;
  }
  let end = Math.min(flat.length, start + KNOWLEDGE_EXCERPT_CHARS);
  if (end < flat.length) {
    const space = flat.lastIndexOf(' ', end);
    if (space > hitAt + hitLen) end = space;
  }
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

function rankDocs(docs: readonly KnowledgeDoc[], queryText: string, limit: number): readonly KnowledgeSearchHit[] {
  const trimmed = queryText.trim();
  if (!trimmed) return Object.freeze([]);
  const terms = tokenizeQuery(trimmed);
  if (!terms.length) return Object.freeze([]);
  const lowerPhrase = trimmed.replace(/\s+/g, ' ').toLowerCase();
  const cappedLimit = Math.max(1, Math.min(KNOWLEDGE_MAX_SEARCH_LIMIT, Number.isInteger(limit) ? limit : 6));

  const hits: KnowledgeSearchHit[] = [];
  for (const doc of docs) {
    const titleLower = doc.title.toLowerCase();
    const filenameLower = doc.filename.toLowerCase();
    const combinedLower = `${titleLower} ${filenameLower} ${doc.contentText.toLowerCase()}`;

    let score = 0;
    if (lowerPhrase && combinedLower.includes(lowerPhrase)) {
      score += 10;
      if (titleLower.includes(lowerPhrase) || filenameLower.includes(lowerPhrase)) score += 5;
    }
    for (const term of terms) {
      let idx = combinedLower.indexOf(term);
      if (idx >= 0) {
        score += 3;
        if (titleLower.includes(term)) score += 2;
        else if (filenameLower.includes(term)) score += 1;
        let extra = 0;
        while ((idx = combinedLower.indexOf(term, idx + term.length)) >= 0 && extra < 4) {
          score += 0.5;
          extra += 1;
        }
      }
    }
    if (score <= 0) continue;

    hits.push(
      Object.freeze({
        id: doc.id,
        title: doc.title,
        filename: doc.filename,
        mimeType: doc.mimeType,
        excerpt: excerptCenteredAround(doc.contentText, trimmed, terms),
        score,
        updatedAt: doc.updatedAt,
      }),
    );
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
    return a.id.localeCompare(b.id);
  });

  return Object.freeze(hits.slice(0, cappedLimit));
}

function sqliteSchemaStatements(): readonly string[] {
  return Object.freeze([
    `CREATE TABLE IF NOT EXISTS "${SQLITE_KNOWLEDGE_DOCS_TABLE}" (
      id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      content_text TEXT NOT NULL,
      content_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, tenant_id, id)
    )`,
    `CREATE INDEX IF NOT EXISTS "${SQLITE_SCOPE_INDEX}"
      ON "${SQLITE_KNOWLEDGE_DOCS_TABLE}" (app_id, tenant_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS "${SQLITE_SHA_INDEX}"
      ON "${SQLITE_KNOWLEDGE_DOCS_TABLE}" (app_id, tenant_id, sha256)`,
  ]);
}

/**
 * Idempotently provision the SQLite table and `(app_id, tenant_id)` indexes for
 * assistant knowledge documents.
 */
export function provisionSqliteKnowledgeStore(dbOrPath: DatabaseSync | string): {
  readonly version: typeof KNOWLEDGE_SCHEMA_VERSION;
  readonly provisioned: boolean;
  readonly db: DatabaseSync;
} {
  const ownsDb = typeof dbOrPath === 'string';
  const db = ownsDb ? new DatabaseSync(dbOrPath) : dbOrPath;
  const existing = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(SQLITE_KNOWLEDGE_DOCS_TABLE) as
    | { name?: unknown }
    | undefined;
  const present = Boolean(existing?.name);
  for (const stmt of sqliteSchemaStatements()) {
    db.exec(stmt);
  }
  return Object.freeze({ version: KNOWLEDGE_SCHEMA_VERSION, provisioned: !present, db });
}

interface SqliteKnowledgeStoreOptions extends KnowledgeStoreLimits {
  /** SQLite file path or `:memory:` (default `:memory:`). Ignored when `db` is supplied. */
  readonly path?: string;
  /** Existing `DatabaseSync` instance. */
  readonly db?: DatabaseSync;
  /** Injectable clock seam for deterministic timestamps (defaults to `Date.now`). */
  readonly now?: () => number;
}

/**
 * Create a SQLite-backed `KnowledgeDocStore` with lazy idempotent provisioning
 * and strict `(app_id, tenant_id)` partitioning.
 */
export function createSqliteKnowledgeStore(options: SqliteKnowledgeStoreOptions = {}): KnowledgeDocStore {
  const ownsDb = !options.db;
  const db = options.db ?? new DatabaseSync(options.path ?? ':memory:');
  const now = options.now ?? Date.now;
  const limits = resolveLimits(options);
  let closed = false;
  let provisioned = false;

  let selectList: ReturnType<DatabaseSync['prepare']>;
  let selectAllForSearch: ReturnType<DatabaseSync['prepare']>;
  let selectById: ReturnType<DatabaseSync['prepare']>;
  let selectBySha: ReturnType<DatabaseSync['prepare']>;
  let selectQuota: ReturnType<DatabaseSync['prepare']>;
  let upsertStmt: ReturnType<DatabaseSync['prepare']>;
  let deleteStmt: ReturnType<DatabaseSync['prepare']>;

  const ensureReady = () => {
    if (closed) throw new Error('Knowledge document store is closed.');
    if (provisioned) return;
    provisionSqliteKnowledgeStore(db);
    selectList = db.prepare(
      `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
       FROM "${SQLITE_KNOWLEDGE_DOCS_TABLE}"
       WHERE app_id = ? AND tenant_id = ?
       ORDER BY updated_at DESC, id ASC`,
    );
    selectAllForSearch = db.prepare(
      `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
       FROM "${SQLITE_KNOWLEDGE_DOCS_TABLE}"
       WHERE app_id = ? AND tenant_id = ?
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    );
    selectById = db.prepare(
      `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
       FROM "${SQLITE_KNOWLEDGE_DOCS_TABLE}"
       WHERE app_id = ? AND tenant_id = ? AND id = ?`,
    );
    selectBySha = db.prepare(
      `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
       FROM "${SQLITE_KNOWLEDGE_DOCS_TABLE}"
       WHERE app_id = ? AND tenant_id = ? AND sha256 = ?
       LIMIT 1`,
    );
    selectQuota = db.prepare(
      `SELECT COUNT(*) AS doc_count, COALESCE(SUM(content_bytes), 0) AS total_bytes
       FROM "${SQLITE_KNOWLEDGE_DOCS_TABLE}"
       WHERE app_id = ? AND tenant_id = ?`,
    );
    upsertStmt = db.prepare(
      `INSERT INTO "${SQLITE_KNOWLEDGE_DOCS_TABLE}" (
         id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_id, tenant_id, id) DO UPDATE SET
         title = excluded.title,
         filename = excluded.filename,
         mime_type = excluded.mime_type,
         content_text = excluded.content_text,
         content_bytes = excluded.content_bytes,
         sha256 = excluded.sha256,
         created_by = excluded.created_by,
         updated_at = excluded.updated_at`,
    );
    deleteStmt = db.prepare(
      `DELETE FROM "${SQLITE_KNOWLEDGE_DOCS_TABLE}"
       WHERE app_id = ? AND tenant_id = ? AND id = ?`,
    );
    provisioned = true;
  };

  return Object.freeze({
    async list(rawScope: KnowledgeScope): Promise<readonly KnowledgeDocSummary[]> {
      ensureReady();
      const scope = normalizeScope(rawScope);
      const rows = selectList.all(scope.appId, scope.tenantId) as Array<Record<string, unknown>>;
      return Object.freeze(rows.map((row) => summarizeKnowledgeDoc(rowToDoc(row))));
    },

    async get(rawScope: KnowledgeScope, id: string): Promise<KnowledgeDoc | null> {
      ensureReady();
      const scope = normalizeScope(rawScope);
      if (typeof id !== 'string' || !id.trim()) return null;
      const row = selectById.get(scope.appId, scope.tenantId, id.trim()) as Record<string, unknown> | undefined;
      return row ? rowToDoc(row) : null;
    },

    async upsert(rawScope: KnowledgeScope, input: KnowledgeUpsertInput): Promise<KnowledgeUpsertResult> {
      ensureReady();
      const scope = normalizeScope(rawScope);
      const validated = normalizeAndValidateInput(input, limits);
      const timestamp = new Date(now()).toISOString();

      let existingRow: Record<string, unknown> | undefined;
      let deduplicated = false;
      if (validated.id) {
        existingRow = selectById.get(scope.appId, scope.tenantId, validated.id) as Record<string, unknown> | undefined;
      } else {
        existingRow = selectBySha.get(scope.appId, scope.tenantId, validated.sha256) as Record<string, unknown> | undefined;
        if (existingRow) deduplicated = true;
      }

      const existingDoc = existingRow ? rowToDoc(existingRow) : null;
      const stats = selectQuota.get(scope.appId, scope.tenantId) as { doc_count?: unknown; total_bytes?: unknown };
      const currentCount = Number(stats?.doc_count ?? 0);
      const currentBytes = Number(stats?.total_bytes ?? 0);

      if (!existingDoc && currentCount >= limits.maxDocsPerScope) {
        throw new KnowledgeValidationError(
          422,
          'quota_exceeded',
          `Knowledge base document limit reached (${limits.maxDocsPerScope} documents maximum).`,
        );
      }

      const projectedBytes = currentBytes - (existingDoc?.contentBytes ?? 0) + validated.contentBytes;
      if (projectedBytes > limits.maxScopeBytes) {
        throw new KnowledgeValidationError(
          422,
          'quota_exceeded',
          `Knowledge base storage limit reached (${limits.maxScopeBytes} bytes maximum).`,
        );
      }

      const id = existingDoc?.id ?? validated.id ?? `kdoc_${randomUUID().replace(/-/g, '')}`;
      const createdAt = existingDoc?.createdAt ?? timestamp;
      const createdBy = existingDoc?.createdBy || validated.createdBy;

      upsertStmt.run(
        id,
        scope.appId,
        scope.tenantId,
        validated.title,
        validated.filename,
        validated.mimeType,
        validated.contentText,
        validated.contentBytes,
        validated.sha256,
        createdBy,
        createdAt,
        timestamp,
      );

      const saved = selectById.get(scope.appId, scope.tenantId, id) as Record<string, unknown>;
      return Object.freeze({
        doc: rowToDoc(saved),
        created: existingDoc === null,
        deduplicated,
      });
    },

    async remove(rawScope: KnowledgeScope, id: string): Promise<boolean> {
      ensureReady();
      const scope = normalizeScope(rawScope);
      if (typeof id !== 'string' || !id.trim()) return false;
      const result = deleteStmt.run(scope.appId, scope.tenantId, id.trim());
      return Number(result.changes ?? 0) > 0;
    },

    async search(rawScope: KnowledgeScope, queryText: string, limit = 6): Promise<readonly KnowledgeSearchHit[]> {
      ensureReady();
      const scope = normalizeScope(rawScope);
      const rows = selectAllForSearch.all(scope.appId, scope.tenantId, limits.maxDocsPerScope) as Array<Record<string, unknown>>;
      const docs = rows.map(rowToDoc);
      return rankDocs(docs, queryText, limit);
    },

    async quota(rawScope: KnowledgeScope): Promise<KnowledgeQuota> {
      ensureReady();
      const scope = normalizeScope(rawScope);
      const stats = selectQuota.get(scope.appId, scope.tenantId) as { doc_count?: unknown; total_bytes?: unknown };
      return Object.freeze({
        count: Number(stats?.doc_count ?? 0),
        maxCount: limits.maxDocsPerScope,
        totalBytes: Number(stats?.total_bytes ?? 0),
        maxBytes: limits.maxScopeBytes,
        maxDocBytes: limits.maxTextBytes,
        maxUploadBytes: limits.maxUploadBytes,
      });
    },

    close(): void {
      if (closed) return;
      closed = true;
      if (ownsDb) db.close();
    },
  });
}

/** Build idempotent PostgreSQL DDL statements for `mistri.knowledge_docs`. */
export function postgresKnowledgeSchemaStatements(schema: string = RUNTIME_SCHEMA): readonly string[] {
  const table = qualifyPostgres(schema, POSTGRES_KNOWLEDGE_DOCS_TABLE);
  return Object.freeze([
    `CREATE TABLE IF NOT EXISTS ${table} (
      id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      content_text TEXT NOT NULL,
      content_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, tenant_id, id)
    )`,
    `CREATE INDEX IF NOT EXISTS "${POSTGRES_SCOPE_INDEX}"
      ON ${table} (app_id, tenant_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS "${POSTGRES_SHA_INDEX}"
      ON ${table} (app_id, tenant_id, sha256)`,
  ]);
}

/**
 * Provision the PostgreSQL `mistri.knowledge_docs` table and indexes
 * idempotently. Accepts either a `postgres://` URL or a `PgQuery` client/pool.
 */
export async function provisionPostgresKnowledgeStore(
  poolOrUrl: string | PgQuery,
  options: { readonly schema?: string } = {},
): Promise<{ readonly version: typeof KNOWLEDGE_SCHEMA_VERSION; readonly provisioned: boolean }> {
  const schema = options.schema ?? RUNTIME_SCHEMA;
  const statements = postgresKnowledgeSchemaStatements(schema);

  const applyWith = async (client: PgQuery) => {
    const existing = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`, [
      schema,
      POSTGRES_KNOWLEDGE_DOCS_TABLE,
    ]);
    const present = existing.rows.length > 0;
    for (const stmt of statements) {
      await client.query(stmt);
    }
    return Object.freeze({ version: KNOWLEDGE_SCHEMA_VERSION, provisioned: !present });
  };

  if (typeof poolOrUrl === 'string') {
    if (!/^postgres(ql)?:\/\//i.test(poolOrUrl)) {
      throw new Error('Knowledge store provisioning requires a postgres:// URL.');
    }
    return withPostgresMaintenanceTransaction(poolOrUrl, applyWith);
  }
  if (poolOrUrl && typeof poolOrUrl.query === 'function') {
    return applyWith(poolOrUrl);
  }
  throw new Error('Knowledge store provisioning requires a postgres:// URL or PgQuery client.');
}

interface PostgresKnowledgeStoreOptions extends KnowledgeStoreLimits {
  /** PostgreSQL schema containing `knowledge_docs` (default `RUNTIME_SCHEMA`, i.e. `mistri`). */
  readonly schema?: string;
  /** Injectable clock seam for deterministic timestamps (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Lazily run idempotent `CREATE TABLE IF NOT EXISTS` on first operation (default `true`). */
  readonly autoProvision?: boolean;
}

/**
 * Create a PostgreSQL-backed `KnowledgeDocStore` in the `mistri` runtime schema
 * with full behavioral and security parity to `createSqliteKnowledgeStore`.
 */
export function createPostgresKnowledgeStore(pool: PgQuery, options: PostgresKnowledgeStoreOptions = {}): KnowledgeDocStore {
  if (!pool || typeof pool.query !== 'function') {
    throw new Error('createPostgresKnowledgeStore requires a PostgreSQL PgQuery pool or client.');
  }
  const schema = options.schema ?? RUNTIME_SCHEMA;
  const table = qualifyPostgres(schema, POSTGRES_KNOWLEDGE_DOCS_TABLE);
  const now = options.now ?? Date.now;
  const limits = resolveLimits(options);
  const autoProvision = options.autoProvision !== false;
  let closed = false;
  let provisionPromise: Promise<void> | undefined;

  const ensureReady = async () => {
    if (closed) throw new Error('Knowledge document store is closed.');
    if (!autoProvision) return;
    if (!provisionPromise) {
      provisionPromise = (async () => {
        for (const stmt of postgresKnowledgeSchemaStatements(schema)) {
          await pool.query(stmt);
        }
      })().catch((err) => {
        provisionPromise = undefined;
        throw err;
      });
    }
    await provisionPromise;
  };

  return Object.freeze({
    async list(rawScope: KnowledgeScope): Promise<readonly KnowledgeDocSummary[]> {
      await ensureReady();
      const scope = normalizeScope(rawScope);
      const res = await pool.query(
        `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
         FROM ${table}
         WHERE app_id = $1 AND tenant_id = $2
         ORDER BY updated_at DESC, id ASC`,
        [scope.appId, scope.tenantId],
      );
      return Object.freeze(res.rows.map((row) => summarizeKnowledgeDoc(rowToDoc(row as Record<string, unknown>))));
    },

    async get(rawScope: KnowledgeScope, id: string): Promise<KnowledgeDoc | null> {
      await ensureReady();
      const scope = normalizeScope(rawScope);
      if (typeof id !== 'string' || !id.trim()) return null;
      const res = await pool.query(
        `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
         FROM ${table}
         WHERE app_id = $1 AND tenant_id = $2 AND id = $3`,
        [scope.appId, scope.tenantId, id.trim()],
      );
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? rowToDoc(row) : null;
    },

    async upsert(rawScope: KnowledgeScope, input: KnowledgeUpsertInput): Promise<KnowledgeUpsertResult> {
      await ensureReady();
      const scope = normalizeScope(rawScope);
      const validated = normalizeAndValidateInput(input, limits);
      const timestamp = new Date(now()).toISOString();

      let existingRow: Record<string, unknown> | undefined;
      let deduplicated = false;
      if (validated.id) {
        const res = await pool.query(
          `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
           FROM ${table}
           WHERE app_id = $1 AND tenant_id = $2 AND id = $3`,
          [scope.appId, scope.tenantId, validated.id],
        );
        existingRow = res.rows[0] as Record<string, unknown> | undefined;
      } else {
        const res = await pool.query(
          `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
           FROM ${table}
           WHERE app_id = $1 AND tenant_id = $2 AND sha256 = $3
           LIMIT 1`,
          [scope.appId, scope.tenantId, validated.sha256],
        );
        existingRow = res.rows[0] as Record<string, unknown> | undefined;
        if (existingRow) deduplicated = true;
      }

      const existingDoc = existingRow ? rowToDoc(existingRow) : null;
      const statsRes = await pool.query(
        `SELECT COUNT(*) AS doc_count, COALESCE(SUM(content_bytes), 0) AS total_bytes
         FROM ${table}
         WHERE app_id = $1 AND tenant_id = $2`,
        [scope.appId, scope.tenantId],
      );
      const stats = (statsRes.rows[0] ?? {}) as { doc_count?: unknown; total_bytes?: unknown };
      const currentCount = Number(stats.doc_count ?? 0);
      const currentBytes = Number(stats.total_bytes ?? 0);

      if (!existingDoc && currentCount >= limits.maxDocsPerScope) {
        throw new KnowledgeValidationError(
          422,
          'quota_exceeded',
          `Knowledge base document limit reached (${limits.maxDocsPerScope} documents maximum).`,
        );
      }

      const projectedBytes = currentBytes - (existingDoc?.contentBytes ?? 0) + validated.contentBytes;
      if (projectedBytes > limits.maxScopeBytes) {
        throw new KnowledgeValidationError(
          422,
          'quota_exceeded',
          `Knowledge base storage limit reached (${limits.maxScopeBytes} bytes maximum).`,
        );
      }

      const id = existingDoc?.id ?? validated.id ?? `kdoc_${randomUUID().replace(/-/g, '')}`;
      const createdAt = existingDoc?.createdAt ?? timestamp;
      const createdBy = existingDoc?.createdBy || validated.createdBy;

      const savedRes = await pool.query(
        `INSERT INTO ${table} (
           id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (app_id, tenant_id, id) DO UPDATE SET
           title = EXCLUDED.title,
           filename = EXCLUDED.filename,
           mime_type = EXCLUDED.mime_type,
           content_text = EXCLUDED.content_text,
           content_bytes = EXCLUDED.content_bytes,
           sha256 = EXCLUDED.sha256,
           created_by = EXCLUDED.created_by,
           updated_at = EXCLUDED.updated_at
         RETURNING id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at`,
        [
          id,
          scope.appId,
          scope.tenantId,
          validated.title,
          validated.filename,
          validated.mimeType,
          validated.contentText,
          validated.contentBytes,
          validated.sha256,
          createdBy,
          createdAt,
          timestamp,
        ],
      );
      return Object.freeze({
        doc: rowToDoc(savedRes.rows[0] as Record<string, unknown>),
        created: existingDoc === null,
        deduplicated,
      });
    },

    async remove(rawScope: KnowledgeScope, id: string): Promise<boolean> {
      await ensureReady();
      const scope = normalizeScope(rawScope);
      if (typeof id !== 'string' || !id.trim()) return false;
      const res = await pool.query(
        `DELETE FROM ${table}
         WHERE app_id = $1 AND tenant_id = $2 AND id = $3
         RETURNING id`,
        [scope.appId, scope.tenantId, id.trim()],
      );
      return (res.rowCount ?? res.rows.length) > 0;
    },

    async search(rawScope: KnowledgeScope, queryText: string, limit = 6): Promise<readonly KnowledgeSearchHit[]> {
      await ensureReady();
      const scope = normalizeScope(rawScope);
      const res = await pool.query(
        `SELECT id, app_id, tenant_id, title, filename, mime_type, content_text, content_bytes, sha256, created_by, created_at, updated_at
         FROM ${table}
         WHERE app_id = $1 AND tenant_id = $2
         ORDER BY updated_at DESC, id ASC
         LIMIT $3`,
        [scope.appId, scope.tenantId, limits.maxDocsPerScope],
      );
      const docs = res.rows.map((row) => rowToDoc(row as Record<string, unknown>));
      return rankDocs(docs, queryText, limit);
    },

    async quota(rawScope: KnowledgeScope): Promise<KnowledgeQuota> {
      await ensureReady();
      const scope = normalizeScope(rawScope);
      const res = await pool.query(
        `SELECT COUNT(*) AS doc_count, COALESCE(SUM(content_bytes), 0) AS total_bytes
         FROM ${table}
         WHERE app_id = $1 AND tenant_id = $2`,
        [scope.appId, scope.tenantId],
      );
      const stats = (res.rows[0] ?? {}) as { doc_count?: unknown; total_bytes?: unknown };
      return Object.freeze({
        count: Number(stats.doc_count ?? 0),
        maxCount: limits.maxDocsPerScope,
        totalBytes: Number(stats.total_bytes ?? 0),
        maxBytes: limits.maxScopeBytes,
        maxDocBytes: limits.maxTextBytes,
        maxUploadBytes: limits.maxUploadBytes,
      });
    },

    close(): void {
      closed = true;
    },
  });
}
