/**
 * Zero-dependency native OOXML (`.xlsx`) workbook parser.
 *
 * Works identically in Node.js (22+) and modern browsers using standard Web APIs
 * (`DataView`, `TextDecoder`, `DecompressionStream('deflate-raw')`) with zero
 * external npm dependencies and no `node:*` imports.
 *
 * Supports:
 * - ZIP End-of-Central-Directory, Central Directory, and Local File Headers
 *   (`STORE` method 0 and `DEFLATE` method 8, including data-descriptor entries)
 * - Strict zip-bomb, path-traversal, CRC-32, size, row, and column guards
 * - `xl/workbook.xml` + `xl/_rels/workbook.xml.rels` (multi-sheet names & targets, `date1904`)
 * - `xl/sharedStrings.xml` (plain `<t>` and rich-text `<r><t>` runs, ignoring `<rPh>` phonetic runs)
 * - `xl/styles.xml` (built-in date numFmtIds 14–22 & 45–47 plus custom date format codes)
 * - `xl/worksheets/sheet*.xml` (sparse coordinates `A1`..`AA12`, `t="s"`, `t="inlineStr"`,
 *   `t="str"`, `t="b"`, `t="e"`, `t="d"`, numeric cells, and 1900/1904 Excel serial dates)
 */

/** Standard MIME type for OOXML Excel workbooks (`.xlsx`). */
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Typed error codes emitted by `parseXlsxWorkbook`. */
export type XlsxImportErrorCode =
  | 'INVALID_FORMAT'
  | 'CORRUPT_ARCHIVE'
  | 'PATH_TRAVERSAL'
  | 'ARCHIVE_TOO_LARGE'
  | 'TOO_MANY_ENTRIES'
  | 'ZIP_BOMB'
  | 'UNSUPPORTED_COMPRESSION'
  | 'CRC_MISMATCH'
  | 'SIZE_MISMATCH'
  | 'MISSING_WORKBOOK'
  | 'INVALID_SHEET'
  | 'EMPTY_WORKBOOK'
  | 'TOO_MANY_ROWS'
  | 'TOO_MANY_COLUMNS'
  | 'CELL_TOO_LARGE';

/** Typed error thrown when an `.xlsx` archive fails format, security, or structural validation. */
export class XlsxImportError extends Error {
  readonly code: XlsxImportErrorCode;
  constructor(code: XlsxImportErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'XlsxImportError';
  }
}

/** One parsed worksheet with aligned header and data rows. */
export interface XlsxSheet {
  readonly name: string;
  readonly headers: readonly string[];
  readonly rows: ReadonlyArray<readonly string[]>;
}

/** A parsed OOXML workbook containing one or more worksheets in tab order. */
export interface XlsxWorkbook {
  readonly sheets: ReadonlyArray<XlsxSheet>;
}

/** Security and capacity limits enforced during `.xlsx` parsing. */
export interface XlsxParseOptions {
  /** Maximum compressed `.xlsx` archive size in bytes (default: 15 MB). */
  readonly maxArchiveBytes?: number;
  /** Maximum number of ZIP entries allowed in the archive (default: 200). */
  readonly maxEntries?: number;
  /** Maximum uncompressed size of any single ZIP entry in bytes (default: 25 MB). */
  readonly maxEntryUncompressedBytes?: number;
  /** Maximum total uncompressed size across all entries in bytes (default: 40 MB). */
  readonly maxTotalUncompressedBytes?: number;
  /** Maximum uncompressed/compressed ratio for entries above 64 KiB (default: 100). */
  readonly maxCompressionRatio?: number;
  /** Maximum data rows per worksheet, excluding header (default: 50,000). */
  readonly maxRows?: number;
  /** Maximum columns per worksheet (default: 256). */
  readonly maxColumns?: number;
  /** Maximum character length of a single decoded cell (default: 100,000). */
  readonly maxCellChars?: number;
}

/** Default security limits enforced by `parseXlsxWorkbook`. */
const XLSX_DEFAULT_LIMITS = Object.freeze({
  maxArchiveBytes: 15 * 1024 * 1024,
  maxEntries: 200,
  maxEntryUncompressedBytes: 25 * 1024 * 1024,
  maxTotalUncompressedBytes: 40 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxRows: 50_000,
  maxColumns: 256,
  maxCellChars: 100_000,
});

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const RATIO_CHECK_MIN_BYTES = 64 * 1024;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

/** True when `bytes` begins with the ZIP local file header signature (`PK\x03\x04`). */
export function isXlsxBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** True when a filename ends with `.xlsx` (case-insensitive). */
export function isXlsxFileName(name: string | undefined): boolean {
  return typeof name === 'string' && /\.xlsx$/i.test(name.trim());
}

/* ---------- CRC-32 (IEEE 802.3) ---------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* ---------- Safe ZIP reader with streaming zip-bomb protection ---------- */

interface ZipEntryMeta {
  readonly name: string;
  readonly method: number;
  readonly expectedCrc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly dataStart: number;
  readonly dataEnd: number;
}

interface ResolvedLimits {
  readonly maxArchiveBytes: number;
  readonly maxEntries: number;
  readonly maxEntryUncompressedBytes: number;
  readonly maxTotalUncompressedBytes: number;
  readonly maxCompressionRatio: number;
  readonly maxRows: number;
  readonly maxColumns: number;
  readonly maxCellChars: number;
}

function validateEntryPath(rawName: string): string {
  if (!rawName || rawName.includes('\0')) {
    throw new XlsxImportError('PATH_TRAVERSAL', 'Invalid XLSX archive: entry path contains null or empty name.');
  }
  if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/.test(rawName)) {
    throw new XlsxImportError('PATH_TRAVERSAL', `Invalid XLSX archive: absolute path "${rawName}" is not allowed.`);
  }
  const normalized = rawName.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '..') {
      throw new XlsxImportError('PATH_TRAVERSAL', `Invalid XLSX archive: path traversal in entry "${rawName}".`);
    }
  }
  return normalized;
}

function indexZipEntries(
  bytes: Uint8Array,
  limits: ResolvedLimits,
): {
  exact: Map<string, ZipEntryMeta>;
  lower: Map<string, ZipEntryMeta>;
} {
  if (bytes.byteLength > limits.maxArchiveBytes) {
    throw new XlsxImportError(
      'ARCHIVE_TOO_LARGE',
      `XLSX archive exceeds maximum size of ${Math.round(limits.maxArchiveBytes / (1024 * 1024))} MB.`,
    );
  }
  if (bytes.byteLength < 22) {
    throw new XlsxImportError('INVALID_FORMAT', 'Invalid XLSX file: file is too small to be a ZIP archive.');
  }
  const magic0 = bytes[0];
  const magic1 = bytes[1];
  const magic2 = bytes[2];
  const magic3 = bytes[3];
  const validMagic = magic0 === 0x50 && magic1 === 0x4b && ((magic2 === 0x03 && magic3 === 0x04) || (magic2 === 0x05 && magic3 === 0x06));
  if (!validMagic) {
    throw new XlsxImportError('INVALID_FORMAT', 'Invalid XLSX file: missing ZIP signature.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 22 - 65535);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: missing ZIP End of Central Directory.');
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdDisk = view.getUint16(eocdOffset + 6, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: multi-disk ZIP archives are not supported.');
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new XlsxImportError('ARCHIVE_TOO_LARGE', 'Invalid XLSX archive: ZIP64 archives are not supported.');
  }
  if (entryCount > limits.maxEntries) {
    throw new XlsxImportError('TOO_MANY_ENTRIES', `XLSX archive contains ${entryCount} entries (maximum ${limits.maxEntries}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: central directory is out of bounds.');
  }

  const exact = new Map<string, ZipEntryMeta>();
  const lower = new Map<string, ZipEntryMeta>();
  let cursor = cdOffset;
  let declaredTotalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: truncated central directory entry.');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_DIR_HEADER_SIG) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: invalid central directory signature.');
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);

    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: central directory entry exceeds directory bounds.');
    }
    if ((flags & 0x0001) !== 0) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', 'Encrypted XLSX archives are not supported.');
    }

    const rawName = UTF8_DECODER.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;
    const name = validateEntryPath(rawName);

    // Skip directory entries after validating their path.
    if (name.endsWith('/')) continue;

    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new XlsxImportError('UNSUPPORTED_COMPRESSION', `Unsupported ZIP compression method ${method} for "${name}".`);
    }
    if (uncompressedSize > limits.maxEntryUncompressedBytes) {
      throw new XlsxImportError(
        'ZIP_BOMB',
        `XLSX entry "${name}" exceeds maximum uncompressed size of ${Math.round(limits.maxEntryUncompressedBytes / (1024 * 1024))} MB.`,
      );
    }
    declaredTotalUncompressed += uncompressedSize;
    if (declaredTotalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new XlsxImportError(
        'ZIP_BOMB',
        `XLSX archive exceeds maximum total uncompressed size of ${Math.round(limits.maxTotalUncompressedBytes / (1024 * 1024))} MB.`,
      );
    }
    if (method === ZIP_METHOD_STORE && compressedSize !== uncompressedSize) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', `Invalid XLSX archive: stored entry "${name}" has mismatched sizes.`);
    }
    if (method === ZIP_METHOD_DEFLATE) {
      if (compressedSize === 0 && uncompressedSize > 0) {
        throw new XlsxImportError('ZIP_BOMB', `Invalid XLSX archive: entry "${name}" has zero compressed size.`);
      }
      if (
        uncompressedSize > RATIO_CHECK_MIN_BYTES &&
        compressedSize > 0 &&
        uncompressedSize / compressedSize > limits.maxCompressionRatio
      ) {
        throw new XlsxImportError('ZIP_BOMB', `XLSX entry "${name}" exceeds maximum compression ratio (${limits.maxCompressionRatio}:1).`);
      }
    }

    if (localOffset + 30 > cdOffset) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', `Invalid XLSX archive: local file header out of bounds for "${name}".`);
    }
    if (view.getUint32(localOffset, true) !== LOCAL_FILE_HEADER_SIG) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', `Invalid XLSX archive: invalid local file header signature for "${name}".`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', `Invalid XLSX archive: entry payload out of bounds for "${name}".`);
    }

    const meta: ZipEntryMeta = {
      name,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      dataStart,
      dataEnd,
    };
    exact.set(name, meta);
    lower.set(name.toLowerCase(), meta);
  }

  return { exact, lower };
}

async function inflateRawBounded(compressed: Uint8Array, maxBytes: number, entryName: string): Promise<Uint8Array> {
  if (typeof globalThis.DecompressionStream !== 'function') {
    throw new XlsxImportError(
      'UNSUPPORTED_COMPRESSION',
      'This runtime does not support DecompressionStream("deflate-raw") required to read compressed .xlsx files.',
    );
  }

  // Copy into a standalone ArrayBuffer-backed view so strict Web Stream implementations never reject shared buffers.
  const input = new Uint8Array(compressed.byteLength);
  input.set(compressed);

  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(input);
      controller.close();
    },
  });
  const ds = new DecompressionStream('deflate-raw');
  const stream = source.pipeThrough(ds as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new XlsxImportError('ZIP_BOMB', `XLSX entry "${entryName}" exceeded maximum uncompressed size while inflating.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof XlsxImportError) throw error;
    throw new XlsxImportError('CORRUPT_ARCHIVE', `Failed to decompress XLSX entry "${entryName}": malformed deflate stream.`);
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

class ZipReader {
  private actualTotalUncompressed = 0;
  private readonly cache = new Map<string, Uint8Array>();
  private readonly bytes: Uint8Array;
  private readonly exact: Map<string, ZipEntryMeta>;
  private readonly lower: Map<string, ZipEntryMeta>;
  private readonly limits: ResolvedLimits;

  constructor(bytes: Uint8Array, exact: Map<string, ZipEntryMeta>, lower: Map<string, ZipEntryMeta>, limits: ResolvedLimits) {
    this.bytes = bytes;
    this.exact = exact;
    this.lower = lower;
    this.limits = limits;
  }

  find(path: string): ZipEntryMeta | undefined {
    const clean = path.replace(/^\/+/, '');
    return this.exact.get(clean) ?? this.lower.get(clean.toLowerCase());
  }

  async readText(path: string): Promise<string | undefined> {
    const entry = this.find(path);
    if (!entry) return undefined;
    const cached = this.cache.get(entry.name);
    if (cached) return UTF8_DECODER.decode(cached);

    const remaining = Math.min(this.limits.maxEntryUncompressedBytes, this.limits.maxTotalUncompressedBytes - this.actualTotalUncompressed);
    if (remaining < 0) {
      throw new XlsxImportError('ZIP_BOMB', 'XLSX archive exceeded maximum total uncompressed size.');
    }

    const payload = this.bytes.subarray(entry.dataStart, entry.dataEnd);
    let inflated: Uint8Array;
    if (entry.method === ZIP_METHOD_STORE) {
      if (payload.byteLength > remaining) {
        throw new XlsxImportError('ZIP_BOMB', `XLSX entry "${entry.name}" exceeds uncompressed size budget.`);
      }
      inflated = payload;
    } else {
      inflated = await inflateRawBounded(payload, remaining, entry.name);
    }

    if (inflated.byteLength !== entry.uncompressedSize) {
      throw new XlsxImportError('SIZE_MISMATCH', `Invalid XLSX archive: uncompressed size mismatch for "${entry.name}".`);
    }
    if (
      entry.method === ZIP_METHOD_DEFLATE &&
      inflated.byteLength > RATIO_CHECK_MIN_BYTES &&
      entry.compressedSize > 0 &&
      inflated.byteLength / entry.compressedSize > this.limits.maxCompressionRatio
    ) {
      throw new XlsxImportError(
        'ZIP_BOMB',
        `XLSX entry "${entry.name}" exceeds maximum compression ratio (${this.limits.maxCompressionRatio}:1).`,
      );
    }
    if (crc32(inflated) !== entry.expectedCrc) {
      throw new XlsxImportError('CRC_MISMATCH', `Invalid XLSX archive: CRC-32 checksum mismatch for "${entry.name}".`);
    }

    this.actualTotalUncompressed += inflated.byteLength;
    this.cache.set(entry.name, inflated);
    return UTF8_DECODER.decode(inflated);
  }
}

/* ---------- Lightweight XML helpers ---------- */

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(XML_ENTITY_RE, (full, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    switch (named) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        return full;
    }
  });
}

const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseXmlAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(raw)) !== null) {
    out[match[1]!] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return out;
}

const PHONETIC_RE = /<(?:[\w-]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?rPh>/g;
const TEXT_TAG_RE = /<(?:[\w-]+:)?t\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?t>)/g;
const CDATA_RE = /^<!\[CDATA\[([\s\S]*)\]\]>$/;

function decodeXmlText(raw: string): string {
  const cdata = CDATA_RE.exec(raw);
  return cdata ? cdata[1]! : decodeXmlEntities(raw);
}

/** Extract concatenated text from `<t>` and `<r><t>` runs inside `<si>` or `<is>`, stripping `<rPh>` phonetic runs. */
function extractTextRuns(fragment: string): string {
  const cleaned = fragment.includes('rPh') ? fragment.replace(PHONETIC_RE, '') : fragment;
  let out = '';
  TEXT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEXT_TAG_RE.exec(cleaned)) !== null) {
    if (match[1] !== undefined) out += decodeXmlText(match[1]);
  }
  return out;
}

function resolveRelativePath(baseDir: string, target: string): string {
  const clean = target.replace(/\\/g, '/').trim();
  const combined = clean.startsWith('/') ? clean.slice(1) : `${baseDir}${clean}`;
  const segments: string[] = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) {
        throw new XlsxImportError('PATH_TRAVERSAL', `Invalid XLSX relationship target "${target}".`);
      }
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.join('/');
}

/* ---------- OOXML part decoders ---------- */

const RELATIONSHIP_RE = /<(?:[\w-]+:)?Relationship\b([^>]*?)\/?>/g;

function parseRelationships(xml: string): Map<string, { type: string; target: string }> {
  const rels = new Map<string, { type: string; target: string }>();
  RELATIONSHIP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RELATIONSHIP_RE.exec(xml)) !== null) {
    const attrs = parseXmlAttrs(match[1]!);
    if (attrs.Id && attrs.Target) {
      rels.set(attrs.Id, { type: attrs.Type ?? '', target: attrs.Target });
    }
  }
  return rels;
}

const WORKBOOK_PR_RE = /<(?:[\w-]+:)?workbookPr\b([^>]*?)\/?>/;
const SHEET_TAG_RE = /<(?:[\w-]+:)?sheet\b([^>]*?)\/?>/g;

function parseWorkbookXml(xml: string): {
  date1904: boolean;
  sheets: Array<{ name: string; rId: string }>;
} {
  let date1904 = false;
  const prMatch = WORKBOOK_PR_RE.exec(xml);
  if (prMatch) {
    const attrs = parseXmlAttrs(prMatch[1]!);
    date1904 = attrs.date1904 === '1' || attrs.date1904?.toLowerCase() === 'true';
  }

  const sheets: Array<{ name: string; rId: string }> = [];
  SHEET_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SHEET_TAG_RE.exec(xml)) !== null) {
    const attrs = parseXmlAttrs(match[1]!);
    const name = attrs.name ?? `Sheet${sheets.length + 1}`;
    const rId = attrs['r:id'] ?? attrs.id ?? Object.entries(attrs).find(([key]) => key.endsWith(':id'))?.[1] ?? '';
    if (rId) sheets.push({ name, rId });
  }
  return { date1904, sheets };
}

const SI_RE = /<(?:[\w-]+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?si>)/g;

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  SI_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SI_RE.exec(xml)) !== null) {
    strings.push(match[1] !== undefined ? extractTextRuns(match[1]) : '');
  }
  return strings;
}

const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function isDateFormatCode(formatCode: string): boolean {
  // Use the positive (first) section of multi-section Excel number formats.
  const firstSection = formatCode.split(';')[0] ?? '';
  // Check for elapsed time brackets like [h]:mm:ss before stripping bracketed locale/color tokens.
  const hasElapsedTime = /\[[hms]+\]/i.test(firstSection);
  const cleaned = firstSection
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .trim();
  if (!cleaned || /^general$/i.test(cleaned) || cleaned === '@') return hasElapsedTime;
  if (hasElapsedTime) return true;
  if (/[ydhs]/i.test(cleaned) || /(?:am\/pm|a\/p)/i.test(cleaned)) return true;
  // Month/minute token `m` accompanied by date/time separators (e.g. `mm/yy`, `mm:ss`)
  return /m/i.test(cleaned) && /[/:.-]/.test(cleaned);
}

const NUM_FMTS_BLOCK_RE = /<(?:[\w-]+:)?numFmts\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?numFmts>/;
const NUM_FMT_RE = /<(?:[\w-]+:)?numFmt\b([^>]*?)\/?>/g;
const CELL_XFS_BLOCK_RE = /<(?:[\w-]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?cellXfs>/;
const XF_RE = /<(?:[\w-]+:)?xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[\w-]+:)?xf>)/g;

function parseDateStylesXml(xml: string): boolean[] {
  const customDateIds = new Set<number>();
  const numFmtsMatch = NUM_FMTS_BLOCK_RE.exec(xml);
  if (numFmtsMatch) {
    NUM_FMT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = NUM_FMT_RE.exec(numFmtsMatch[1]!)) !== null) {
      const attrs = parseXmlAttrs(match[1]!);
      const id = Number(attrs.numFmtId);
      if (Number.isInteger(id) && attrs.formatCode && isDateFormatCode(attrs.formatCode)) {
        customDateIds.add(id);
      }
    }
  }

  const dateStyles: boolean[] = [];
  const xfsMatch = CELL_XFS_BLOCK_RE.exec(xml);
  if (xfsMatch) {
    XF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = XF_RE.exec(xfsMatch[1]!)) !== null) {
      const attrs = parseXmlAttrs(match[1]!);
      const numFmtId = Number(attrs.numFmtId);
      dateStyles.push(Number.isInteger(numFmtId) && (BUILTIN_DATE_FMT_IDS.has(numFmtId) || customDateIds.has(numFmtId)));
    }
  }
  return dateStyles;
}

/* ---------- Excel coordinates & serial dates ---------- */

const CELL_REF_RE = /^([A-Za-z]+)\d+$/;

function columnIndexFromRef(ref: string): number {
  const match = CELL_REF_RE.exec(ref);
  if (!match) return -1;
  const letters = match[1]!.toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
const pad4 = (n: number): string => String(n).padStart(4, '0');

/**
 * Convert an Excel serial date number into ISO `YYYY-MM-DD` (or `YYYY-MM-DDTHH:MM:SS`
 * when a non-zero time fraction is present, or `HH:MM:SS` for pure time values `< 1`).
 *
 * Accounts for Excel's 1900 leap-year bug (`serial < 60`) and the macOS `date1904` epoch.
 */
export function excelSerialToIso(serial: number, date1904 = false): string {
  if (!Number.isFinite(serial)) return String(serial);

  // Pure time value (no date part, e.g. 0.5 -> 12:00:00)
  if (!date1904 && serial >= 0 && serial < 1) {
    const totalSeconds = Math.round(serial * 86_400);
    const hours = Math.floor(totalSeconds / 3600) % 24;
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }

  let adjustedSerial = serial;
  if (!date1904) {
    // In Excel's 1900 system, serial 1..59 map to 1900-01-01..1900-02-28 (serial 60 is the fictitious 1900-02-29).
    if (serial >= 1 && serial < 60) {
      adjustedSerial = serial + 1;
    } else if (serial >= 60 && serial < 61) {
      const fracSec = Math.round((serial - 60) * 86_400);
      if (fracSec === 0) return '1900-02-29';
      const h = Math.floor(fracSec / 3600) % 24;
      const m = Math.floor((fracSec % 3600) / 60);
      const s = fracSec % 60;
      return `1900-02-29T${pad2(h)}:${pad2(m)}:${pad2(s)}`;
    }
  }

  const epochOffsetDays = date1904 ? 24107 : 25569;
  const totalSeconds = Math.round((adjustedSerial - epochOffsetDays) * 86_400);
  const date = new Date(totalSeconds * 1000);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = date.getUTCSeconds();

  const ymd = `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
  if (hours === 0 && minutes === 0 && seconds === 0) return ymd;
  return `${ymd}T${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

/* ---------- Worksheet XML decoder ---------- */

const SHEET_DATA_RE = /<(?:[\w-]+:)?sheetData\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?sheetData>/;
const ROW_RE = /<(?:[\w-]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?row>)/g;
const CELL_RE = /<(?:[\w-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?c>)/g;
const VALUE_TAG_RE = /<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/;
const INLINE_STR_RE = /<(?:[\w-]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?is>/;
const SAFE_INT_RE = /^-?\d+$/;

function decodeNumericValue(rawValue: string, isDate: boolean, date1904: boolean): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  if (!isDate && SAFE_INT_RE.test(trimmed)) {
    const asNum = Number(trimmed);
    if (!Number.isSafeInteger(asNum)) return trimmed;
    return String(Object.is(asNum, -0) ? 0 : asNum);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return trimmed;
  if (isDate) return excelSerialToIso(num, date1904);
  return String(Object.is(num, -0) ? 0 : num);
}

function parseWorksheetXml(
  name: string,
  xml: string,
  sharedStrings: readonly string[],
  dateStyles: readonly boolean[],
  date1904: boolean,
  limits: ResolvedLimits,
): XlsxSheet {
  const dataMatch = SHEET_DATA_RE.exec(xml);
  if (!dataMatch) return { name, headers: [], rows: [] };
  const sheetData = dataMatch[1]!;

  let headerRow: string[] | undefined;
  const rawRows: string[][] = [];
  let maxWidth = 0;

  ROW_RE.lastIndex = 0;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = ROW_RE.exec(sheetData)) !== null) {
    const rowInner = rowMatch[2];
    if (!rowInner) continue;

    const cells: string[] = [];
    let lastCol = -1;
    let hasNonEmpty = false;
    let rowWidth = 0;

    CELL_RE.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = CELL_RE.exec(rowInner)) !== null) {
      const attrs = parseXmlAttrs(cellMatch[1]!);
      const col = attrs.r ? columnIndexFromRef(attrs.r) : lastCol + 1;
      const colIndex = col >= 0 ? col : lastCol + 1;
      lastCol = colIndex;

      if (colIndex >= limits.maxColumns) {
        throw new XlsxImportError('TOO_MANY_COLUMNS', `Worksheet "${name}" exceeds the maximum of ${limits.maxColumns} columns.`);
      }

      const cellInner = cellMatch[2];
      if (!cellInner) continue;

      const cellType = attrs.t ?? 'n';
      let value = '';

      if (cellType === 'inlineStr') {
        const isMatch = INLINE_STR_RE.exec(cellInner);
        value = isMatch ? extractTextRuns(isMatch[1]!) : extractTextRuns(cellInner);
      } else {
        const vMatch = VALUE_TAG_RE.exec(cellInner);
        const rawV = vMatch ? vMatch[1]! : '';
        if (cellType === 's') {
          const idx = Number(rawV.trim());
          value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : '';
        } else if (cellType === 'b') {
          const lowered = rawV.trim().toLowerCase();
          value = lowered === '1' || lowered === 'true' ? 'true' : lowered === '' ? '' : 'false';
        } else if (cellType === 'str' || cellType === 'e' || cellType === 'd') {
          value = decodeXmlText(rawV);
        } else {
          const styleIdx = attrs.s !== undefined ? Number(attrs.s) : -1;
          const isDate = Number.isInteger(styleIdx) && styleIdx >= 0 && dateStyles[styleIdx] === true;
          value = decodeNumericValue(rawV, isDate, date1904);
        }
      }

      if (value.length > limits.maxCellChars) {
        throw new XlsxImportError(
          'CELL_TOO_LARGE',
          `A cell in worksheet "${name}" exceeds the maximum of ${limits.maxCellChars.toLocaleString('en-US')} characters.`,
        );
      }

      if (value !== '') {
        hasNonEmpty = true;
        cells[colIndex] = value;
        if (colIndex + 1 > rowWidth) rowWidth = colIndex + 1;
      }
    }

    if (!hasNonEmpty) continue;
    if (rowWidth > maxWidth) maxWidth = rowWidth;

    if (!headerRow) {
      headerRow = cells;
    } else {
      if (rawRows.length >= limits.maxRows) {
        throw new XlsxImportError(
          'TOO_MANY_ROWS',
          `Worksheet "${name}" has more than ${limits.maxRows.toLocaleString('en-US')} rows. Split it and import each part.`,
        );
      }
      rawRows.push(cells);
    }
  }

  if (!headerRow || maxWidth === 0) {
    return { name, headers: [], rows: [] };
  }

  const align = (sparse: readonly string[]): string[] => Array.from({ length: maxWidth }, (_, idx) => sparse[idx] ?? '');

  return {
    name,
    headers: align(headerRow),
    rows: rawRows.map(align),
  };
}

/* ---------- Public API ---------- */

/**
 * Parse a binary OOXML `.xlsx` workbook into typed worksheet tables.
 *
 * Enforces strict ZIP and OOXML security guards (archive size, entry count,
 * uncompressed size, compression ratio, path traversal, CRC-32, row/column caps).
 */
export async function parseXlsxWorkbook(bytes: Uint8Array, options: XlsxParseOptions = {}): Promise<XlsxWorkbook> {
  const limits: ResolvedLimits = {
    maxArchiveBytes: options.maxArchiveBytes ?? XLSX_DEFAULT_LIMITS.maxArchiveBytes,
    maxEntries: options.maxEntries ?? XLSX_DEFAULT_LIMITS.maxEntries,
    maxEntryUncompressedBytes: options.maxEntryUncompressedBytes ?? XLSX_DEFAULT_LIMITS.maxEntryUncompressedBytes,
    maxTotalUncompressedBytes: options.maxTotalUncompressedBytes ?? XLSX_DEFAULT_LIMITS.maxTotalUncompressedBytes,
    maxCompressionRatio: options.maxCompressionRatio ?? XLSX_DEFAULT_LIMITS.maxCompressionRatio,
    maxRows: options.maxRows ?? XLSX_DEFAULT_LIMITS.maxRows,
    maxColumns: options.maxColumns ?? XLSX_DEFAULT_LIMITS.maxColumns,
    maxCellChars: options.maxCellChars ?? XLSX_DEFAULT_LIMITS.maxCellChars,
  };

  const { exact, lower } = indexZipEntries(bytes, limits);
  const zip = new ZipReader(bytes, exact, lower, limits);

  // Locate workbook.xml via _rels/.rels when present, falling back to xl/workbook.xml.
  let workbookPath = 'xl/workbook.xml';
  const rootRelsXml = await zip.readText('_rels/.rels');
  if (rootRelsXml) {
    const rootRels = parseRelationships(rootRelsXml);
    for (const rel of rootRels.values()) {
      if (rel.type.endsWith('/officeDocument')) {
        workbookPath = resolveRelativePath('', rel.target);
        break;
      }
    }
  }

  const workbookXml = await zip.readText(workbookPath);
  if (!workbookXml) {
    throw new XlsxImportError('MISSING_WORKBOOK', 'Invalid XLSX archive: missing xl/workbook.xml.');
  }

  const slash = workbookPath.lastIndexOf('/');
  const workbookDir = slash >= 0 ? workbookPath.slice(0, slash + 1) : '';
  const workbookFile = slash >= 0 ? workbookPath.slice(slash + 1) : workbookPath;
  const workbookRelsPath = `${workbookDir}_rels/${workbookFile}.rels`;

  const workbookRelsXml = await zip.readText(workbookRelsPath);
  const workbookRels = workbookRelsXml ? parseRelationships(workbookRelsXml) : new Map<string, { type: string; target: string }>();

  const { date1904, sheets: sheetRefs } = parseWorkbookXml(workbookXml);

  // Locate sharedStrings.xml and styles.xml via relationships or standard paths.
  let sharedStringsPath = `${workbookDir}sharedStrings.xml`;
  let stylesPath = `${workbookDir}styles.xml`;
  for (const rel of workbookRels.values()) {
    if (rel.type.endsWith('/sharedStrings')) sharedStringsPath = resolveRelativePath(workbookDir, rel.target);
    else if (rel.type.endsWith('/styles')) stylesPath = resolveRelativePath(workbookDir, rel.target);
  }

  const sharedStringsXml = await zip.readText(sharedStringsPath);
  const sharedStrings = sharedStringsXml ? parseSharedStringsXml(sharedStringsXml) : [];

  const stylesXml = await zip.readText(stylesPath);
  const dateStyles = stylesXml ? parseDateStylesXml(stylesXml) : [];

  const sheets: XlsxSheet[] = [];
  for (const ref of sheetRefs) {
    const rel = workbookRels.get(ref.rId);
    if (!rel) continue;
    // Skip chartsheets or external relationships that are not worksheets.
    if (rel.type && !rel.type.endsWith('/worksheet')) continue;
    const sheetPath = resolveRelativePath(workbookDir, rel.target);
    const sheetXml = await zip.readText(sheetPath);
    if (!sheetXml) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', `Invalid XLSX archive: missing worksheet "${sheetPath}".`);
    }
    sheets.push(parseWorksheetXml(ref.name, sheetXml, sharedStrings, dateStyles, date1904, limits));
  }

  if (sheets.length === 0) {
    throw new XlsxImportError('EMPTY_WORKBOOK', 'The XLSX workbook contains no worksheets.');
  }

  return { sheets };
}

function rfc4180Field(value: string): string {
  if (value.includes('"') || value.includes(',') || value.includes('\n') || value.includes('\r')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Serialize a parsed `XlsxSheet` into RFC 4180 CSV text (`\r\n` line endings)
 * so `.xlsx` sheets slot cleanly into existing CSV import pipelines.
 */
export function xlsxSheetToCsv(sheet: XlsxSheet): string {
  if (sheet.headers.length === 0) return '';
  const lines: string[] = [sheet.headers.map(rfc4180Field).join(',')];
  for (const row of sheet.rows) {
    lines.push(sheet.headers.map((_, idx) => rfc4180Field(row[idx] ?? '')).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
