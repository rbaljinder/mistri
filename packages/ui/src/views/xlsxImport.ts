/**
 * Internal zero-dependency OOXML (`.xlsx`) parser for `@mistriwork/ui`'s `CsvImportWizard`.
 *
 * Lazy-loaded via dynamic `import('./xlsxImport.js')` ONLY when a user selects or
 * drops a `.xlsx` file so `@mistriwork/ui` eager bundles pay zero bytes for XLSX support.
 * Uses standard Web APIs (`DataView`, `TextDecoder`, `DecompressionStream('deflate-raw')`)
 * with zero external dependencies, matching `@mistriwork/engine/shared/xlsxImport.js`.
 */

type XlsxImportErrorCode =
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
  | 'EMPTY_WORKBOOK'
  | 'TOO_MANY_ROWS'
  | 'TOO_MANY_COLUMNS'
  | 'CELL_TOO_LARGE';

export class XlsxImportError extends Error {
  readonly code: XlsxImportErrorCode;
  constructor(code: XlsxImportErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'XlsxImportError';
  }
}

interface XlsxSheet {
  readonly name: string;
  readonly headers: readonly string[];
  readonly rows: ReadonlyArray<readonly string[]>;
}

interface XlsxWorkbook {
  readonly sheets: ReadonlyArray<XlsxSheet>;
}

interface XlsxParseOptions {
  readonly maxArchiveBytes?: number;
  readonly maxEntries?: number;
  readonly maxEntryUncompressedBytes?: number;
  readonly maxTotalUncompressedBytes?: number;
  readonly maxCompressionRatio?: number;
  readonly maxRows?: number;
  readonly maxColumns?: number;
  readonly maxCellChars?: number;
}

const DEFAULT_LIMITS = {
  maxArchiveBytes: 15 * 1024 * 1024,
  maxEntries: 200,
  maxEntryUncompressedBytes: 25 * 1024 * 1024,
  maxTotalUncompressedBytes: 40 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxRows: 50_000,
  maxColumns: 256,
  maxCellChars: 100_000,
} as const;

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const RATIO_CHECK_MIN_BYTES = 64 * 1024;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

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
  for (let i = 0; i < bytes.byteLength; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntryMeta {
  readonly name: string;
  readonly method: number;
  readonly expectedCrc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly dataStart: number;
  readonly dataEnd: number;
}

type Limits = { -readonly [K in keyof typeof DEFAULT_LIMITS]: number };

function validateEntryPath(rawName: string): string {
  if (!rawName || rawName.includes('\0') || rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/.test(rawName)) {
    throw new XlsxImportError('PATH_TRAVERSAL', `Invalid XLSX archive entry path "${rawName}".`);
  }
  const normalized = rawName.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (normalized.split('/').includes('..')) {
    throw new XlsxImportError('PATH_TRAVERSAL', `Invalid XLSX archive path traversal in "${rawName}".`);
  }
  return normalized;
}

function indexZipEntries(bytes: Uint8Array, limits: Limits): { exact: Map<string, ZipEntryMeta>; lower: Map<string, ZipEntryMeta> } {
  if (bytes.byteLength > limits.maxArchiveBytes) {
    throw new XlsxImportError(
      'ARCHIVE_TOO_LARGE',
      `XLSX archive exceeds maximum size of ${Math.round(limits.maxArchiveBytes / (1024 * 1024))} MB.`,
    );
  }
  if (
    bytes.byteLength < 22 ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x4b ||
    !((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  ) {
    throw new XlsxImportError('INVALID_FORMAT', 'Invalid XLSX file: missing ZIP signature.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 22 - 65535);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG && i + 22 + view.getUint16(i + 20, true) === bytes.byteLength) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: missing ZIP End of Central Directory.');

  if (view.getUint16(eocdOffset + 4, true) !== 0 || view.getUint16(eocdOffset + 6, true) !== 0) {
    throw new XlsxImportError('CORRUPT_ARCHIVE', 'Multi-disk ZIP archives are not supported.');
  }
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new XlsxImportError('ARCHIVE_TOO_LARGE', 'ZIP64 archives are not supported.');
  }
  if (entryCount > limits.maxEntries) {
    throw new XlsxImportError('TOO_MANY_ENTRIES', `XLSX archive contains ${entryCount} entries (maximum ${limits.maxEntries}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: central directory out of bounds.');
  }

  const exact = new Map<string, ZipEntryMeta>();
  const lower = new Map<string, ZipEntryMeta>();
  let cursor = cdOffset;
  let declaredTotal = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize || view.getUint32(cursor, true) !== CENTRAL_DIR_HEADER_SIG) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: corrupted central directory.');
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
      throw new XlsxImportError('CORRUPT_ARCHIVE', 'Invalid XLSX archive: central directory entry out of bounds.');
    }
    if ((flags & 1) !== 0) throw new XlsxImportError('CORRUPT_ARCHIVE', 'Encrypted XLSX archives are not supported.');

    const name = validateEntryPath(UTF8_DECODER.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen)));
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;

    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new XlsxImportError('UNSUPPORTED_COMPRESSION', `Unsupported ZIP compression method ${method} for "${name}".`);
    }
    if (uncompressedSize > limits.maxEntryUncompressedBytes) {
      throw new XlsxImportError('ZIP_BOMB', `XLSX entry "${name}" exceeds maximum uncompressed size.`);
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > limits.maxTotalUncompressedBytes) {
      throw new XlsxImportError('ZIP_BOMB', 'XLSX archive exceeds maximum total uncompressed size.');
    }
    if (method === ZIP_METHOD_STORE && compressedSize !== uncompressedSize) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', `Stored entry "${name}" has mismatched sizes.`);
    }
    if (
      method === ZIP_METHOD_DEFLATE &&
      ((compressedSize === 0 && uncompressedSize > 0) ||
        (uncompressedSize > RATIO_CHECK_MIN_BYTES && compressedSize > 0 && uncompressedSize / compressedSize > limits.maxCompressionRatio))
    ) {
      throw new XlsxImportError('ZIP_BOMB', `XLSX entry "${name}" exceeds maximum compression ratio.`);
    }
    if (localOffset + 30 > cdOffset || view.getUint32(localOffset, true) !== LOCAL_FILE_HEADER_SIG) {
      throw new XlsxImportError('CORRUPT_ARCHIVE', `Invalid local file header for "${name}".`);
    }
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) throw new XlsxImportError('CORRUPT_ARCHIVE', `Entry payload out of bounds for "${name}".`);

    const meta: ZipEntryMeta = { name, method, expectedCrc, compressedSize, uncompressedSize, dataStart, dataEnd };
    exact.set(name, meta);
    lower.set(name.toLowerCase(), meta);
  }
  return { exact, lower };
}

async function inflateRawBounded(compressed: Uint8Array, maxBytes: number, entryName: string): Promise<Uint8Array> {
  if (typeof globalThis.DecompressionStream !== 'function') {
    throw new XlsxImportError('UNSUPPORTED_COMPRESSION', 'This browser does not support DecompressionStream("deflate-raw").');
  }
  const input = new Uint8Array(compressed.byteLength);
  input.set(compressed);
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(input);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new DecompressionStream('deflate-raw') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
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
        throw new XlsxImportError('ZIP_BOMB', `XLSX entry "${entryName}" exceeded maximum uncompressed size.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof XlsxImportError) throw error;
    throw new XlsxImportError('CORRUPT_ARCHIVE', `Malformed deflate stream in "${entryName}".`);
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
  private actualTotal = 0;
  private readonly cache = new Map<string, Uint8Array>();
  private readonly bytes: Uint8Array;
  private readonly exact: Map<string, ZipEntryMeta>;
  private readonly lower: Map<string, ZipEntryMeta>;
  private readonly limits: Limits;
  constructor(bytes: Uint8Array, exact: Map<string, ZipEntryMeta>, lower: Map<string, ZipEntryMeta>, limits: Limits) {
    this.bytes = bytes;
    this.exact = exact;
    this.lower = lower;
    this.limits = limits;
  }

  async readText(path: string): Promise<string | undefined> {
    const clean = path.replace(/^\/+/, '');
    const entry = this.exact.get(clean) ?? this.lower.get(clean.toLowerCase());
    if (!entry) return undefined;
    const cached = this.cache.get(entry.name);
    if (cached) return UTF8_DECODER.decode(cached);
    const remaining = Math.min(this.limits.maxEntryUncompressedBytes, this.limits.maxTotalUncompressedBytes - this.actualTotal);
    const payload = this.bytes.subarray(entry.dataStart, entry.dataEnd);
    const inflated =
      entry.method === ZIP_METHOD_STORE
        ? payload.byteLength > remaining
          ? (() => {
              throw new XlsxImportError('ZIP_BOMB', `Entry "${entry.name}" exceeds uncompressed budget.`);
            })()
          : payload
        : await inflateRawBounded(payload, remaining, entry.name);
    if (inflated.byteLength !== entry.uncompressedSize) {
      throw new XlsxImportError('SIZE_MISMATCH', `Size mismatch for "${entry.name}".`);
    }
    if (
      entry.method === ZIP_METHOD_DEFLATE &&
      inflated.byteLength > RATIO_CHECK_MIN_BYTES &&
      entry.compressedSize > 0 &&
      inflated.byteLength / entry.compressedSize > this.limits.maxCompressionRatio
    ) {
      throw new XlsxImportError('ZIP_BOMB', `Entry "${entry.name}" exceeds maximum compression ratio.`);
    }
    if (crc32(inflated) !== entry.expectedCrc) {
      throw new XlsxImportError('CRC_MISMATCH', `CRC-32 mismatch for "${entry.name}".`);
    }
    this.actualTotal += inflated.byteLength;
    this.cache.set(entry.name, inflated);
    return UTF8_DECODER.decode(inflated);
  }
}

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;
const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const PHONETIC_RE = /<(?:[\w-]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?rPh>/g;
const TEXT_TAG_RE = /<(?:[\w-]+:)?t\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?t>)/g;
const CDATA_RE = /^<!\[CDATA\[([\s\S]*)\]\]>$/;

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
    return named === 'amp' ? '&' : named === 'lt' ? '<' : named === 'gt' ? '>' : named === 'quot' ? '"' : named === 'apos' ? "'" : full;
  });
}

function decodeXmlText(raw: string): string {
  const cdata = CDATA_RE.exec(raw);
  return cdata ? cdata[1]! : decodeXmlEntities(raw);
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(raw)) !== null) out[match[1]!] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  return out;
}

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
      if (segments.length === 0) throw new XlsxImportError('PATH_TRAVERSAL', `Invalid XLSX relationship target "${target}".`);
      segments.pop();
    } else segments.push(part);
  }
  return segments.join('/');
}

const RELATIONSHIP_RE = /<(?:[\w-]+:)?Relationship\b([^>]*?)\/?>/g;
const WORKBOOK_PR_RE = /<(?:[\w-]+:)?workbookPr\b([^>]*?)\/?>/;
const SHEET_TAG_RE = /<(?:[\w-]+:)?sheet\b([^>]*?)\/?>/g;
const SI_RE = /<(?:[\w-]+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?si>)/g;
const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
const NUM_FMTS_BLOCK_RE = /<(?:[\w-]+:)?numFmts\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?numFmts>/;
const NUM_FMT_RE = /<(?:[\w-]+:)?numFmt\b([^>]*?)\/?>/g;
const CELL_XFS_BLOCK_RE = /<(?:[\w-]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?cellXfs>/;
const XF_RE = /<(?:[\w-]+:)?xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[\w-]+:)?xf>)/g;
const SHEET_DATA_RE = /<(?:[\w-]+:)?sheetData\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?sheetData>/;
const ROW_RE = /<(?:[\w-]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?row>)/g;
const CELL_RE = /<(?:[\w-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?c>)/g;
const VALUE_TAG_RE = /<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/;
const INLINE_STR_RE = /<(?:[\w-]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?is>/;
const CELL_REF_RE = /^([A-Za-z]+)\d+$/;
const SAFE_INT_RE = /^-?\d+$/;

function parseRelationships(xml: string): Map<string, { type: string; target: string }> {
  const rels = new Map<string, { type: string; target: string }>();
  RELATIONSHIP_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RELATIONSHIP_RE.exec(xml)) !== null) {
    const attrs = parseXmlAttrs(match[1]!);
    if (attrs.Id && attrs.Target) rels.set(attrs.Id, { type: attrs.Type ?? '', target: attrs.Target });
  }
  return rels;
}

function isDateFormatCode(formatCode: string): boolean {
  const first = formatCode.split(';')[0] ?? '';
  const hasElapsed = /\[[hms]+\]/i.test(first);
  const cleaned = first
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .trim();
  if (!cleaned || /^general$/i.test(cleaned) || cleaned === '@') return hasElapsed;
  if (hasElapsed || /[ydhs]/i.test(cleaned) || /(?:am\/pm|a\/p)/i.test(cleaned)) return true;
  return /m/i.test(cleaned) && /[/:.-]/.test(cleaned);
}

function parseDateStylesXml(xml: string): boolean[] {
  const custom = new Set<number>();
  const numFmts = NUM_FMTS_BLOCK_RE.exec(xml);
  if (numFmts) {
    NUM_FMT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = NUM_FMT_RE.exec(numFmts[1]!)) !== null) {
      const attrs = parseXmlAttrs(match[1]!);
      const id = Number(attrs.numFmtId);
      if (Number.isInteger(id) && attrs.formatCode && isDateFormatCode(attrs.formatCode)) custom.add(id);
    }
  }
  const styles: boolean[] = [];
  const xfs = CELL_XFS_BLOCK_RE.exec(xml);
  if (xfs) {
    XF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = XF_RE.exec(xfs[1]!)) !== null) {
      const id = Number(parseXmlAttrs(match[1]!).numFmtId);
      styles.push(Number.isInteger(id) && (BUILTIN_DATE_FMT_IDS.has(id) || custom.has(id)));
    }
  }
  return styles;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad4 = (n: number) => String(n).padStart(4, '0');

function excelSerialToIso(serial: number, date1904 = false): string {
  if (!Number.isFinite(serial)) return String(serial);
  if (!date1904 && serial >= 0 && serial < 1) {
    const secs = Math.round(serial * 86_400);
    return `${pad2(Math.floor(secs / 3600) % 24)}:${pad2(Math.floor((secs % 3600) / 60))}:${pad2(secs % 60)}`;
  }
  let adjusted = serial;
  if (!date1904) {
    if (serial >= 1 && serial < 60) adjusted = serial + 1;
    else if (serial >= 60 && serial < 61) {
      const secs = Math.round((serial - 60) * 86_400);
      return secs === 0
        ? '1900-02-29'
        : `1900-02-29T${pad2(Math.floor(secs / 3600) % 24)}:${pad2(Math.floor((secs % 3600) / 60))}:${pad2(secs % 60)}`;
    }
  }
  const secs = Math.round((adjusted - (date1904 ? 24107 : 25569)) * 86_400);
  const d = new Date(secs * 1000);
  const ymd = `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const s = d.getUTCSeconds();
  return h === 0 && m === 0 && s === 0 ? ymd : `${ymd}T${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

function columnIndexFromRef(ref: string): number {
  const match = CELL_REF_RE.exec(ref);
  if (!match) return -1;
  const letters = match[1]!.toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) col = col * 26 + (letters.charCodeAt(i) - 64);
  return col - 1;
}

function parseWorksheetXml(
  name: string,
  xml: string,
  sharedStrings: readonly string[],
  dateStyles: readonly boolean[],
  date1904: boolean,
  limits: Limits,
): XlsxSheet {
  const dataMatch = SHEET_DATA_RE.exec(xml);
  if (!dataMatch) return { name, headers: [], rows: [] };
  let headerRow: string[] | undefined;
  const rawRows: string[][] = [];
  let maxWidth = 0;

  ROW_RE.lastIndex = 0;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = ROW_RE.exec(dataMatch[1]!)) !== null) {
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
          const trimmed = rawV.trim();
          const styleIdx = attrs.s !== undefined ? Number(attrs.s) : -1;
          const isDate = Number.isInteger(styleIdx) && styleIdx >= 0 && dateStyles[styleIdx] === true;
          if (!trimmed) value = '';
          else if (!isDate && SAFE_INT_RE.test(trimmed) && !Number.isSafeInteger(Number(trimmed))) value = trimmed;
          else {
            const num = Number(trimmed);
            value = !Number.isFinite(num) ? trimmed : isDate ? excelSerialToIso(num, date1904) : String(Object.is(num, -0) ? 0 : num);
          }
        }
      }
      if (value.length > limits.maxCellChars) {
        throw new XlsxImportError('CELL_TOO_LARGE', `A cell in worksheet "${name}" exceeds maximum character length.`);
      }
      if (value !== '') {
        hasNonEmpty = true;
        cells[colIndex] = value;
        if (colIndex + 1 > rowWidth) rowWidth = colIndex + 1;
      }
    }
    if (!hasNonEmpty) continue;
    if (rowWidth > maxWidth) maxWidth = rowWidth;
    if (!headerRow) headerRow = cells;
    else {
      if (rawRows.length >= limits.maxRows) {
        throw new XlsxImportError('TOO_MANY_ROWS', `Worksheet "${name}" exceeds the maximum of ${limits.maxRows} rows.`);
      }
      rawRows.push(cells);
    }
  }

  if (!headerRow || maxWidth === 0) return { name, headers: [], rows: [] };
  const align = (sparse: readonly string[]) => Array.from({ length: maxWidth }, (_, idx) => sparse[idx] ?? '');
  return { name, headers: align(headerRow), rows: rawRows.map(align) };
}

export async function parseXlsxWorkbook(bytes: Uint8Array, options: XlsxParseOptions = {}): Promise<XlsxWorkbook> {
  const limits: Limits = {
    maxArchiveBytes: options.maxArchiveBytes ?? DEFAULT_LIMITS.maxArchiveBytes,
    maxEntries: options.maxEntries ?? DEFAULT_LIMITS.maxEntries,
    maxEntryUncompressedBytes: options.maxEntryUncompressedBytes ?? DEFAULT_LIMITS.maxEntryUncompressedBytes,
    maxTotalUncompressedBytes: options.maxTotalUncompressedBytes ?? DEFAULT_LIMITS.maxTotalUncompressedBytes,
    maxCompressionRatio: options.maxCompressionRatio ?? DEFAULT_LIMITS.maxCompressionRatio,
    maxRows: options.maxRows ?? DEFAULT_LIMITS.maxRows,
    maxColumns: options.maxColumns ?? DEFAULT_LIMITS.maxColumns,
    maxCellChars: options.maxCellChars ?? DEFAULT_LIMITS.maxCellChars,
  };

  const { exact, lower } = indexZipEntries(bytes, limits);
  const zip = new ZipReader(bytes, exact, lower, limits);

  let workbookPath = 'xl/workbook.xml';
  const rootRelsXml = await zip.readText('_rels/.rels');
  if (rootRelsXml) {
    for (const rel of parseRelationships(rootRelsXml).values()) {
      if (rel.type.endsWith('/officeDocument')) {
        workbookPath = resolveRelativePath('', rel.target);
        break;
      }
    }
  }

  const workbookXml = await zip.readText(workbookPath);
  if (!workbookXml) throw new XlsxImportError('MISSING_WORKBOOK', 'Invalid XLSX archive: missing xl/workbook.xml.');

  const slash = workbookPath.lastIndexOf('/');
  const workbookDir = slash >= 0 ? workbookPath.slice(0, slash + 1) : '';
  const workbookFile = slash >= 0 ? workbookPath.slice(slash + 1) : workbookPath;
  const workbookRelsXml = await zip.readText(`${workbookDir}_rels/${workbookFile}.rels`);
  const workbookRels = workbookRelsXml ? parseRelationships(workbookRelsXml) : new Map<string, { type: string; target: string }>();

  const prMatch = WORKBOOK_PR_RE.exec(workbookXml);
  const prAttrs = prMatch ? parseXmlAttrs(prMatch[1]!) : {};
  const date1904 = prAttrs.date1904 === '1' || prAttrs.date1904?.toLowerCase() === 'true';

  const sheetRefs: Array<{ name: string; rId: string }> = [];
  SHEET_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SHEET_TAG_RE.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttrs(match[1]!);
    const rId = attrs['r:id'] ?? attrs.id ?? Object.entries(attrs).find(([key]) => key.endsWith(':id'))?.[1] ?? '';
    if (rId) sheetRefs.push({ name: attrs.name ?? `Sheet${sheetRefs.length + 1}`, rId });
  }

  let sharedStringsPath = `${workbookDir}sharedStrings.xml`;
  let stylesPath = `${workbookDir}styles.xml`;
  for (const rel of workbookRels.values()) {
    if (rel.type.endsWith('/sharedStrings')) sharedStringsPath = resolveRelativePath(workbookDir, rel.target);
    else if (rel.type.endsWith('/styles')) stylesPath = resolveRelativePath(workbookDir, rel.target);
  }

  const sharedStringsXml = await zip.readText(sharedStringsPath);
  const sharedStrings: string[] = [];
  if (sharedStringsXml) {
    SI_RE.lastIndex = 0;
    while ((match = SI_RE.exec(sharedStringsXml)) !== null) sharedStrings.push(match[1] !== undefined ? extractTextRuns(match[1]) : '');
  }

  const stylesXml = await zip.readText(stylesPath);
  const dateStyles = stylesXml ? parseDateStylesXml(stylesXml) : [];

  const sheets: XlsxSheet[] = [];
  for (const ref of sheetRefs) {
    const rel = workbookRels.get(ref.rId);
    if (!rel || (rel.type && !rel.type.endsWith('/worksheet'))) continue;
    const sheetPath = resolveRelativePath(workbookDir, rel.target);
    const sheetXml = await zip.readText(sheetPath);
    if (!sheetXml) throw new XlsxImportError('CORRUPT_ARCHIVE', `Missing worksheet "${sheetPath}".`);
    sheets.push(parseWorksheetXml(ref.name, sheetXml, sharedStrings, dateStyles, date1904, limits));
  }
  if (sheets.length === 0) throw new XlsxImportError('EMPTY_WORKBOOK', 'The XLSX workbook contains no worksheets.');
  return { sheets };
}

function rfc4180Field(value: string): string {
  return value.includes('"') || value.includes(',') || value.includes('\n') || value.includes('\r')
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

export function xlsxSheetToCsv(sheet: XlsxSheet): string {
  if (sheet.headers.length === 0) return '';
  const lines = [sheet.headers.map(rfc4180Field).join(',')];
  for (const row of sheet.rows) {
    lines.push(sheet.headers.map((_, idx) => rfc4180Field(row[idx] ?? '')).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
