/**
 * Zero-dependency native OOXML (.xlsx) workbook generator and ZIP entry reader.
 *
 * Uses only Node's built-in `node:zlib` (`deflateRawSync` / `inflateRawSync`)
 * and an inline IEEE 802.3 CRC-32 table to assemble a standards-compliant ZIP
 * archive containing the minimum valid OpenXML SpreadsheetML package:
 *
 * - `[Content_Types].xml`
 * - `_rels/.rels`
 * - `xl/workbook.xml`
 * - `xl/_rels/workbook.xml.rels`
 * - `xl/styles.xml` (bold header row + date/number/text cell formats)
 * - `xl/worksheets/sheet1.xml` (frozen header row, auto-filter, typed cells)
 *
 * String values are written as `t="inlineStr"` (`<is><t>...</t></is>`), never
 * as `<f>` formula elements, so Excel and LibreOffice display exact text safely
 * without evaluating formula syntax. Output is deterministic for identical inputs.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** Standard MIME type for OOXML Excel workbooks (`.xlsx`). */
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface XlsxBuildOptions {
  /** Worksheet tab name (sanitized to Excel's 31-character and forbidden-character rules). */
  readonly sheetName?: string;
  /** Column names in left-to-right display order. */
  readonly columns: readonly string[];
  /** Rows to write beneath the frozen header row. */
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

/* ---------- CRC-32 (IEEE 802.3, matching appPwa.ts) ---------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/* ---------- XML & Excel cell helpers ---------- */

/** Control characters forbidden in XML 1.0 (anything < 0x20 except TAB, LF, CR, plus 0xFFFE/0xFFFF). */
// eslint-disable-next-line no-control-regex
const XML_FORBIDDEN_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function escapeXml(text: string): string {
  return text.replace(XML_FORBIDDEN_RE, '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

/** Excel forbids `:\/*?[]`, leading/trailing apostrophes, and names longer than 31 characters. */
function sanitizeSheetName(raw: string | undefined): string {
  const cleaned = String(raw ?? 'Sheet1')
    .replace(XML_FORBIDDEN_RE, '')
    .replace(/[:\\/?*[\]]/g, '_')
    .trim()
    .replace(/^'+|'+$/g, '')
    .slice(0, 31)
    .replace(/^'+|'+$/g, '')
    .trim();
  return cleaned || 'Sheet1';
}

/** Zero-based column index to Excel column letters: `0 -> A`, `25 -> Z`, `26 -> AA`. */
function columnLetter(index: number): string {
  let col = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    n = Math.floor((n - 1) / 26);
  }
  return col;
}

/** Own property lookup only so `constructor` or `__proto__` column names never leak prototype properties. */
function own(row: Readonly<Record<string, unknown>> | undefined, name: string): unknown {
  return row && Object.hasOwn(row, name) ? row[name] : undefined;
}

function inlineStringCell(ref: string, text: string, styleIndex?: number): string {
  const escaped = escapeXml(text);
  const preserve = text.length > 0 && (text[0] === ' ' || text[text.length - 1] === ' ' || text.includes('\n') || text.includes('\t'));
  const styleAttr = styleIndex !== undefined ? ` s="${styleIndex}"` : '';
  const spaceAttr = preserve ? ' xml:space="preserve"' : '';
  return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t${spaceAttr}>${escaped}</t></is></c>`;
}

/** Excel serial date (days since 1899-12-30 UTC, matching Excel's 1900 date system). */
function dateToExcelSerial(date: Date): number {
  return date.getTime() / 86_400_000 + 25569;
}

function serializeDataCell(ref: string, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    if (value === '') return '';
    return inlineStringCell(ref, value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return inlineStringCell(ref, String(value));
    const normalized = Object.is(value, -0) ? 0 : value;
    return `<c r="${ref}" t="n"><v>${normalized}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return '';
    return `<c r="${ref}" t="n" s="2"><v>${dateToExcelSerial(value)}</v></c>`;
  }
  if (typeof value === 'bigint') {
    return inlineStringCell(ref, value.toString());
  }
  if (typeof value === 'object') {
    return inlineStringCell(ref, JSON.stringify(value));
  }
  return inlineStringCell(ref, String(value));
}

/* ---------- OOXML static parts ---------- */

const CONTENT_TYPES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
  '</Types>';

const ROOT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>';

const WORKBOOK_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '</Relationships>';

/**
 * Cell styles:
 * - `s="0"`: default General format
 * - `s="1"`: bold header row
 * - `s="2"`: ISO date-time (`yyyy-mm-dd hh:mm:ss`)
 * - `s="3"`: standard decimal number (`0.00`)
 * - `s="4"`: explicit text (`@`)
 */
const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="1">' +
  '<numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/>' +
  '</numFmts>' +
  '<fonts count="2">' +
  '<font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
  '</fonts>' +
  '<fills count="2">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '</fills>' +
  '<borders count="1">' +
  '<border><left/><right/><top/><bottom/><diagonal/></border>' +
  '</borders>' +
  '<cellStyleXfs count="1">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>' +
  '</cellStyleXfs>' +
  '<cellXfs count="5">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs>' +
  '</styleSheet>';

function buildWorkbookXml(sheetName: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    `<sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/>` +
    '</sheets>' +
    '</workbook>'
  );
}

function buildWorksheetXml(columns: readonly string[], rows: readonly Readonly<Record<string, unknown>>[]): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
  ];
  const colLetters = columns.map((_, idx) => columnLetter(idx));
  const lastRow = rows.length + 1;
  const range = columns.length > 0 ? `A1:${colLetters[columns.length - 1]}${lastRow}` : undefined;

  if (range) parts.push(`<dimension ref="${range}"/>`);
  parts.push(
    '<sheetViews>' +
      '<sheetView tabSelected="1" workbookViewId="0">' +
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
      '</sheetView>' +
      '</sheetViews>',
  );
  parts.push('<sheetFormatPr defaultRowHeight="15"/>');

  if (columns.length === 0) {
    parts.push('<sheetData/>');
  } else {
    parts.push('<sheetData>');
    // Header row (row 1, bold style s="1")
    let headerCells = '';
    for (let c = 0; c < columns.length; c++) {
      headerCells += inlineStringCell(`${colLetters[c]}1`, columns[c]!, 1);
    }
    parts.push(`<row r="1">${headerCells}</row>`);

    // Data rows (rows 2..N+1)
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const rowNum = r + 2;
      let rowCells = '';
      for (let c = 0; c < columns.length; c++) {
        rowCells += serializeDataCell(`${colLetters[c]}${rowNum}`, own(row, columns[c]!));
      }
      parts.push(rowCells ? `<row r="${rowNum}">${rowCells}</row>` : `<row r="${rowNum}"/>`);
    }
    parts.push('</sheetData>');
    if (range) parts.push(`<autoFilter ref="${range}"/>`);
  }

  parts.push('</worksheet>');
  return parts.join('');
}

/* ---------- Minimal deterministic ZIP writer & reader ---------- */

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

function buildZip(entries: readonly Readonly<{ name: string; data: Buffer }>[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const compressed = deflateRawSync(uncompressed, { level: 6 });
    const checksum = crc32(uncompressed);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    localHeader.writeUInt16LE(ZIP_METHOD_DEFLATE, 8);
    localHeader.writeUInt16LE(0, 10); // mod time (deterministic)
    localHeader.writeUInt16LE(0, 12); // mod date (deterministic)
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(ZIP_METHOD_DEFLATE, 10);
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0, 14); // mod date
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(0, 38); // external file attributes
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Build a complete, standards-compliant OOXML `.xlsx` workbook buffer.
 * Zero external dependencies; deterministic for identical inputs.
 */
export function buildXlsx(options: XlsxBuildOptions): Buffer {
  const sheetName = sanitizeSheetName(options.sheetName);
  const workbookXml = buildWorkbookXml(sheetName);
  const worksheetXml = buildWorksheetXml(options.columns, options.rows);
  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES_XML, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(ROOT_RELS_XML, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(WORKBOOK_RELS_XML, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(STYLES_XML, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(worksheetXml, 'utf8') },
  ]);
}

/**
 * Parse a ZIP/XLSX archive by verifying EOCD, Central Directory, Local File Headers,
 * CRC-32 checksums, and inflating entries (`STORE` or `DEFLATE`).
 */
export function readXlsxEntries(buffer: Buffer): Record<string, Buffer> {
  if (buffer.length < 22) throw new Error('Invalid XLSX archive: buffer too small for ZIP EOCD.');
  // Locate EOCD record scanning backward from the end (max comment size 65535).
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid XLSX archive: missing ZIP End of Central Directory.');

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) throw new Error('Invalid XLSX archive: central directory out of bounds.');

  const out: Record<string, Buffer> = Object.create(null);
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) throw new Error('Invalid XLSX archive: truncated central directory entry.');
    if (buffer.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error('Invalid XLSX archive: invalid central directory signature.');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > cdOffset) throw new Error(`Invalid XLSX archive: local header out of bounds for "${name}".`);
    if (buffer.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Invalid XLSX archive: invalid local file header signature for "${name}".`);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) throw new Error(`Invalid XLSX archive: entry payload out of bounds for "${name}".`);

    const payload = buffer.subarray(dataStart, dataEnd);
    let inflated: Buffer;
    if (method === ZIP_METHOD_STORE) {
      inflated = Buffer.from(payload);
    } else if (method === ZIP_METHOD_DEFLATE) {
      inflated = inflateRawSync(payload);
    } else {
      throw new Error(`Invalid XLSX archive: unsupported ZIP compression method ${method} for "${name}".`);
    }
    if (inflated.length !== uncompressedSize) {
      throw new Error(`Invalid XLSX archive: size mismatch for "${name}".`);
    }
    if (crc32(inflated) !== expectedCrc) {
      throw new Error(`Invalid XLSX archive: CRC-32 mismatch for "${name}".`);
    }
    out[name] = inflated;
  }
  return out;
}
