/**
 * Wave 5A (v1.12.0): Native `.xlsx` Import (Zero-Dep OOXML Parser + Server Routes).
 *
 * Covers:
 * - Full round-trip: `buildXlsx` (`xlsxExport.ts`) -> `parseXlsxWorkbook` (`xlsxImport.ts`)
 * - Real-world OOXML features: multi-sheet workbooks, `sharedStrings` with `<r><t>` & `<rPh>`,
 *   `inlineStr`, `t="str"`, `t="b"`, `t="e"`, `t="d"`, sparse coordinates (`A1`, `D1`, `AA1`),
 *   Excel 1900 serial dates (including 1900 leap-year bug) & `date1904="1"`, STORE + DEFLATE
 * - Security guards: zip bombs (ratio, declared size, spoofed-header streaming), path traversal,
 *   corrupted/truncated ZIP, CRC-32 mismatch, non-ZIP input, row/column limits
 * - Server `POST /api/import` integration: JSON base64 `.xlsx` + `sheet`, raw binary `.xlsx`,
 *   preview (`check`) + apply (`commit`), and clear 400/422 error responses
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';

import { buildXlsx, XLSX_MIME } from '../packages/engine/src/server/http/xlsxExport.js';
import {
  excelSerialToIso,
  isXlsxBytes,
  parseXlsxWorkbook,
  XlsxImportError,
  xlsxSheetToCsv,
} from '../packages/engine/src/shared/xlsxImport.js';
import { parseCsv } from '../packages/mistri/src/shared/csvParse.js';
import type { AppHost } from '../packages/mistri/src/server/app/apps.js';
import type { Identity } from '../packages/mistri/src/server/auth/auth.js';
import { Registry } from '../packages/engine/src/server/connections.js';
import { clearJournal } from '../packages/engine/src/server/journal.js';
import { parseAppConfig } from '../packages/mistri/src/shared/app.js';
import { parsePagesConfig } from '../packages/engine/src/shared/page.js';
import { createApp } from './support/createApp.js';

/* ---------- Minimal ZIP builder for custom OOXML & security fixtures ---------- */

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

interface RawZipEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  spoofUncompressedSize?: number;
  spoofCrc?: number;
}

function makeCustomZip(entries: readonly RawZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const uncompressed = entry.data;
    const compressed = method === 0 ? uncompressed : deflateRawSync(uncompressed, { level: 9 });
    const checksum = entry.spoofCrc ?? crc32(uncompressed);
    const declaredSize = entry.spoofUncompressedSize ?? uncompressed.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(declaredSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(declaredSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeWorkbookZip(options: {
  sheets: Array<{ name: string; xml: string; method?: 0 | 8 }>;
  sharedStringsXml?: string;
  stylesXml?: string;
  date1904?: boolean;
}): Buffer {
  const sheetTags = options.sheets.map((s, idx) => `<sheet name="${s.name}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`).join('');
  const workbookPr = options.date1904 ? '<workbookPr date1904="1"/>' : '';
  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    workbookPr +
    `<sheets>${sheetTags}</sheets>` +
    '</workbook>';

  const relTags = options.sheets.map(
    (_, idx) =>
      `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`,
  );
  let nextRel = options.sheets.length + 1;
  if (options.stylesXml) {
    relTags.push(
      `<Relationship Id="rId${nextRel++}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    );
  }
  if (options.sharedStringsXml) {
    relTags.push(
      `<Relationship Id="rId${nextRel++}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`,
    );
  }
  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relTags.join('')}</Relationships>`;

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const entries: RawZipEntry[] = [
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
  ];
  if (options.stylesXml) entries.push({ name: 'xl/styles.xml', data: Buffer.from(options.stylesXml, 'utf8') });
  if (options.sharedStringsXml) entries.push({ name: 'xl/sharedStrings.xml', data: Buffer.from(options.sharedStringsXml, 'utf8') });
  options.sheets.forEach((s, idx) => {
    entries.push({ name: `xl/worksheets/sheet${idx + 1}.xml`, data: Buffer.from(s.xml, 'utf8'), method: s.method });
  });
  return makeCustomZip(entries);
}

/* ---------- 1. Round-trip with Mistri's native xlsxExport.ts ---------- */

test('round-trips buildXlsx -> parseXlsxWorkbook across strings, numbers, booleans, dates, XML entities, and empty cells', async () => {
  const columns = ['SKU', 'Title', 'Cost', 'Active', 'Launch', 'Updated', 'Notes'];
  const rows = [
    {
      SKU: 'A-100',
      Title: 'Camp & Trail <"Pro"> \'Edition\'',
      Cost: 149.95,
      Active: true,
      Launch: new Date('2025-01-01T00:00:00Z'),
      Updated: new Date('2025-06-15T14:30:45Z'),
      Notes: '  leading & trailing\nsecond line, with comma  ',
    },
    {
      SKU: 'B-200',
      Title: 'Literal &lt;tag&gt; café 🚀',
      Cost: -0,
      Active: false,
      Launch: null,
      Updated: undefined,
      Notes: '',
    },
    {
      SKU: 'C-300',
      Title: 'Zero & Integer',
      Cost: -42,
      Active: true,
      Launch: new Date('1999-12-31T00:00:00Z'),
      Updated: new Date('2026-03-14T08:05:09Z'),
      Notes: '=SUM(A1:A2)',
    },
  ];

  const xlsxBuf = buildXlsx({ sheetName: 'Catalog 2025', columns, rows });
  assert.equal(isXlsxBytes(xlsxBuf), true);

  const parsed = await parseXlsxWorkbook(xlsxBuf);
  assert.equal(parsed.sheets.length, 1);
  const sheet = parsed.sheets[0]!;
  assert.equal(sheet.name, 'Catalog 2025');
  assert.deepEqual(sheet.headers, columns);
  assert.equal(sheet.rows.length, 3);

  assert.deepEqual(sheet.rows[0], [
    'A-100',
    'Camp & Trail <"Pro"> \'Edition\'',
    '149.95',
    'true',
    '2025-01-01',
    '2025-06-15T14:30:45',
    '  leading & trailing\nsecond line, with comma  ',
  ]);
  assert.deepEqual(sheet.rows[1], ['B-200', 'Literal &lt;tag&gt; café 🚀', '0', 'false', '', '', '']);
  assert.deepEqual(sheet.rows[2], ['C-300', 'Zero & Integer', '-42', 'true', '1999-12-31', '2026-03-14T08:05:09', '=SUM(A1:A2)']);

  // Verify xlsxSheetToCsv round-trips identically through parseCsv (no spurious formula quote prefixes)
  const csv = xlsxSheetToCsv(sheet);
  const reparsed = parseCsv(csv, { maxRows: 100, maxColumns: 50, maxField: 10_000 });
  assert.deepEqual(reparsed.header, columns);
  assert.deepEqual(reparsed.rows, sheet.rows);
});

/* ---------- 2. Real-world OOXML features ---------- */

test('parses multi-sheet workbooks, sharedStrings rich-text runs, inlineStr, sparse columns, and 1900/1904 serial dates', async () => {
  const sharedStringsXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="5" uniqueCount="5">' +
    '<si><t>SKU</t></si>' +
    '<si><r><rPr><b/></rPr><t xml:space="preserve">Rich </t></r><r><t>Text &amp; &#x20AC;</t></r><rPh sb="0" eb="4"><t>PHONETIC</t></rPh></si>' +
    '<si/>' +
    '<si><t>Due Date</t></si>' +
    '<si><t>Far Column</t></si>' +
    '</sst>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="2">' +
    '<numFmt numFmtId="165" formatCode="dd/mm/yyyy"/>' +
    '<numFmt numFmtId="166" formatCode="&quot;USD&quot; #,##0.00"/>' +
    '</numFmts>' +
    '<cellXfs count="4">' +
    '<xf numFmtId="0"/>' +
    '<xf numFmtId="14"/>' +
    '<xf numFmtId="165"/>' +
    '<xf numFmtId="166"/>' +
    '</cellXfs>' +
    '</styleSheet>';

  const sheet1Xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1">' +
    '<c r="A1" t="s"><v>0</v></c>' +
    '<c r="D1" t="s"><v>3</v></c>' +
    '<c r="AA1" t="s"><v>4</v></c>' +
    '</row>' +
    '<row r="2"/>' +
    '<row r="3">' +
    '<c r="A3" t="s"><v>1</v></c>' +
    '<c r="B3" t="inlineStr"><is><r><t>Inline</t></r><r><t xml:space="preserve"> Value</t></r></is></c>' +
    '<c r="C3" t="s"><v>2</v></c>' +
    '<c r="D3" s="1"><v>45658</v></c>' +
    '<c r="E3" s="2"><v>45658.5</v></c>' +
    '<c r="F3" s="3"><v>1234.5</v></c>' +
    '<c r="G3" t="str"><v>Computed &lt;ok&gt;</v></c>' +
    '<c r="H3" t="b"><v>1</v></c>' +
    '<c r="I3" t="e"><v>#N/A</v></c>' +
    '<c r="AA3" t="d"><v>2025-12-31</v></c>' +
    '</row>' +
    '</sheetData></worksheet>';

  // Second sheet stored uncompressed (STORE method 0) to verify both ZIP methods.
  const sheet2Xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1"><c r="A1" t="inlineStr"><is><t>Code</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><t>S2-1</t></is></c><c r="B2"><v>99</v></c></row>' +
    '</sheetData></worksheet>';

  const buf = makeWorkbookZip({
    sharedStringsXml,
    stylesXml,
    sheets: [
      { name: 'Orders', xml: sheet1Xml, method: 8 },
      { name: 'Summary', xml: sheet2Xml, method: 0 },
    ],
  });

  const wb = await parseXlsxWorkbook(buf);
  assert.equal(wb.sheets.length, 2);

  const orders = wb.sheets[0]!;
  assert.equal(orders.name, 'Orders');
  assert.equal(orders.headers.length, 27); // A..AA = 27 columns
  assert.equal(orders.headers[0], 'SKU');
  assert.equal(orders.headers[1], '');
  assert.equal(orders.headers[2], '');
  assert.equal(orders.headers[3], 'Due Date');
  assert.equal(orders.headers[26], 'Far Column');

  assert.equal(orders.rows.length, 1);
  assert.equal(orders.rows[0]![0], 'Rich Text & €'); // phonetic run stripped, entity decoded
  assert.equal(orders.rows[0]![1], 'Inline Value');
  assert.equal(orders.rows[0]![2], '');
  assert.equal(orders.rows[0]![3], '2025-01-01'); // built-in numFmtId 14
  assert.equal(orders.rows[0]![4], '2025-01-01T12:00:00'); // custom date format dd/mm/yyyy
  assert.equal(orders.rows[0]![5], '1234.5'); // custom currency format NOT treated as date
  assert.equal(orders.rows[0]![6], 'Computed <ok>');
  assert.equal(orders.rows[0]![7], 'true');
  assert.equal(orders.rows[0]![8], '#N/A');
  assert.equal(orders.rows[0]![26], '2025-12-31');

  const summary = wb.sheets[1]!;
  assert.equal(summary.name, 'Summary');
  assert.deepEqual(summary.headers, ['Code', 'Amount']);
  assert.deepEqual(summary.rows, [['S2-1', '99']]);

  // Verify Excel 1900 leap-year edge cases and date1904 system directly and inside a workbook.
  assert.equal(excelSerialToIso(1, false), '1900-01-01');
  assert.equal(excelSerialToIso(59, false), '1900-02-28');
  assert.equal(excelSerialToIso(61, false), '1900-03-01');
  assert.equal(excelSerialToIso(45658, false), '2025-01-01');
  assert.equal(excelSerialToIso(0, true), '1904-01-01');
  assert.equal(excelSerialToIso(44196, true), '2025-01-01');

  const wb1904 = makeWorkbookZip({
    date1904: true,
    stylesXml,
    sheets: [
      {
        name: 'MacDates',
        xml:
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
          '<row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c></row>' +
          '<row r="2"><c r="A2" s="1"><v>44196</v></c></row>' +
          '</sheetData></worksheet>',
      },
    ],
  });
  const parsed1904 = await parseXlsxWorkbook(wb1904);
  assert.deepEqual(parsed1904.sheets[0]!.rows, [['2025-01-01']]);
});

/* ---------- 3. Security guards ---------- */

test('rejects zip bombs (ratio, declared size, and spoofed streaming header), path traversal, corrupt ZIPs, and non-ZIP files', async () => {
  // 3a. Non-ZIP file
  await assert.rejects(
    () => parseXlsxWorkbook(Buffer.from('sku,name\nA-1,Tent\n', 'utf8')),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'INVALID_FORMAT',
  );

  // 3b. Truncated / corrupted ZIP
  const valid = buildXlsx({ columns: ['A'], rows: [{ A: '1' }] });
  await assert.rejects(
    () => parseXlsxWorkbook(valid.subarray(0, Math.floor(valid.length / 2))),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'CORRUPT_ARCHIVE',
  );

  // 3c. Path traversal entry
  const traversal = makeCustomZip([
    { name: '../etc/passwd', data: Buffer.from('root:x:0:0', 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>', 'utf8') },
  ]);
  await assert.rejects(
    () => parseXlsxWorkbook(traversal),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'PATH_TRAVERSAL',
  );

  // 3d. High compression ratio zip bomb (1 MB of zeros compresses to ~1 KB -> ~1000:1 > 100:1)
  const bombPayload = Buffer.alloc(1024 * 1024, 0x41);
  const ratioBomb = makeCustomZip([
    { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>', 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: bombPayload, method: 8 },
  ]);
  await assert.rejects(
    () => parseXlsxWorkbook(ratioBomb),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'ZIP_BOMB',
  );

  // 3e. Spoofed-header zip bomb: header claims 100 bytes uncompressed, actual stream expands past maxEntryUncompressedBytes
  const spoofBomb = makeCustomZip([
    {
      name: '_rels/.rels',
      data: Buffer.from(
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        'utf8',
      ),
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'utf8',
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        'utf8',
      ),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: Buffer.alloc(256 * 1024, 0x20),
      method: 8,
      spoofUncompressedSize: 100,
    },
  ]);
  await assert.rejects(
    () => parseXlsxWorkbook(spoofBomb, { maxEntryUncompressedBytes: 32 * 1024 }),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'ZIP_BOMB',
  );

  // 3f. CRC-32 mismatch
  const badCrc = makeCustomZip([{ name: 'xl/workbook.xml', data: Buffer.from('<workbook/>', 'utf8'), spoofCrc: 0xdeadbeef }]);
  await assert.rejects(
    () => parseXlsxWorkbook(badCrc),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'CRC_MISMATCH',
  );

  // 3g. Row and column limits
  const manyRows = buildXlsx({
    columns: ['A'],
    rows: Array.from({ length: 6 }, (_, i) => ({ A: `R${i}` })),
  });
  await assert.rejects(
    () => parseXlsxWorkbook(manyRows, { maxRows: 5 }),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'TOO_MANY_ROWS',
  );

  const manyCols = buildXlsx({
    columns: ['C1', 'C2', 'C3', 'C4'],
    rows: [{ C1: 'a', C2: 'b', C3: 'c', C4: 'd' }],
  });
  await assert.rejects(
    () => parseXlsxWorkbook(manyCols, { maxColumns: 3 }),
    (err: unknown) => err instanceof XlsxImportError && err.code === 'TOO_MANY_COLUMNS',
  );
});

/* ---------- 4. Server POST /api/import integration ---------- */

const connection = 'xlsx-import-db';
const appId = 'stock-xlsx';
const buyer: Identity = { id: 'account-buyer', who: 'buyer@example.test', role: 'buyer' };

const APP = {
  id: appId,
  name: 'Stock',
  connection,
  resources: {
    product: {
      access: 'write',
      import: true,
      recordLabel: 'name',
      labels: {
        sku: 'SKU',
        name: 'Product',
        supplier_id: 'Supplier',
        unit_cost: 'Unit cost',
        list_price: 'List price',
        received_on: 'Received',
      },
      validation: [{ must: 'list_price >= unit_cost', message: 'A product sells for at least what it costs.' }],
    },
    supplier: { access: 'write', recordLabel: 'name' },
  },
  auth: {
    providers: ['email'],
    defaultRole: 'buyer',
    roles: { buyer: { read: true, write: ['product', 'supplier'] } },
  },
  views: {
    products: { kind: 'list', from: 'product', label: 'Products' },
  },
  home: 'products',
  nav: ['products'],
};

const SQL = `
  CREATE TABLE supplier (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE product (
    id INTEGER PRIMARY KEY,
    sku TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    supplier_id INTEGER NOT NULL REFERENCES supplier(id),
    unit_cost NUMERIC NOT NULL,
    list_price NUMERIC NOT NULL,
    received_on TEXT
  );
  INSERT INTO supplier VALUES (1, 'Summit Gear');
`;

async function withServer(run: (ctx: { base: string; db: DatabaseSync }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'mistri-xlsx-http-'));
  const file = join(dir, 'stock.db');
  const db = new DatabaseSync(file);
  db.exec(SQL);
  clearJournal(connection);
  const registry = new Registry();
  registry.add({ id: connection, name: 'Stock', url: file, source: 'config', writable: true });
  const definition = parseAppConfig(APP, 'xlsx fixture');
  const pages = parsePagesConfig({ pages: [] }, 'xlsx pages');
  const host: AppHost = {
    app: { path: '/private/stock/app.ts', app: definition, pages, sources: {} },
    pages,
    auth: {
      spec: definition.auth!,
      store: '/private/stock/sessions.db',
      handler: async () => {},
      close: async () => {},
      session: async () => buyer,
    },
  };
  const bound = { host: '127.0.0.1', port: 0 };
  const server = createApp({ registry, bound, apps: [host], pages });
  server.listen(0, bound.host);
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  bound.port = addr.port;
  try {
    await run({ base: `http://${bound.host}:${bound.port}`, db });
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
    await registry.closeAll();
    clearJournal();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('POST /api/import supports JSON base64 .xlsx, multi-sheet selection, raw binary .xlsx, and returns 400/422 for bad workbooks', async () => {
  await withServer(async ({ base, db }) => {
    const columns = ['SKU', 'Product', 'Supplier', 'Unit cost', 'List price', 'Received'];
    const mapping = ['sku', 'name', 'supplier_id', 'unit_cost', 'list_price', 'received_on'];

    // 4a. JSON base64 .xlsx check + commit (including one invalid row skipped on commit)
    const wbBuf = buildXlsx({
      sheetName: 'Products',
      columns,
      rows: [
        {
          SKU: 'XL-1',
          Product: 'Alpine Tent',
          Supplier: 'Summit Gear',
          'Unit cost': 120,
          'List price': 199.5,
          Received: new Date('2025-03-14T00:00:00Z'),
        },
        {
          SKU: 'XL-2',
          Product: 'Too Cheap',
          Supplier: 'Summit Gear',
          'Unit cost': 80,
          'List price': 50,
          Received: new Date('2025-03-15T00:00:00Z'),
        },
      ],
    });

    const checkRes = await fetch(`${base}/api/import?app=${appId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=buyer' },
      body: JSON.stringify({
        table: 'product',
        name: 'products.xlsx',
        xlsx: wbBuf.toString('base64'),
        sheet: 'Products',
        mapping,
        mode: 'check',
      }),
    });
    assert.equal(checkRes.status, 200);
    const checkBody = (await checkRes.json()) as any;
    assert.equal(checkBody.outcome, 'checked');
    assert.equal(checkBody.rows, 2);
    assert.equal(checkBody.ready, 1);
    assert.equal(checkBody.refused.length, 1);
    assert.equal(checkBody.refused[0].row, 2);
    assert.equal(checkBody.refused[0].line, 3);

    const commitRes = await fetch(`${base}/api/import?app=${appId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=buyer' },
      body: JSON.stringify({
        table: 'product',
        name: 'products.xlsx',
        xlsx: wbBuf.toString('base64'),
        sheet: 'Products',
        mapping,
        mode: 'commit',
        skipRefused: true,
      }),
    });
    assert.equal(commitRes.status, 200);
    const commitBody = (await commitRes.json()) as any;
    assert.equal(commitBody.outcome, 'applied');
    assert.equal(commitBody.applied, 1);

    const inserted = db.prepare('SELECT sku, name, unit_cost, list_price, received_on FROM product WHERE sku = ?').get('XL-1') as any;
    assert.equal(inserted.sku, 'XL-1');
    assert.equal(inserted.name, 'Alpine Tent');
    assert.equal(Number(inserted.unit_cost), 120);
    assert.equal(Number(inserted.list_price), 199.5);
    assert.equal(inserted.received_on, '2025-03-14');

    // 4b. Raw binary .xlsx upload selecting the 2nd sheet by name
    const multiSheetBuf = makeWorkbookZip({
      sheets: [
        {
          name: 'Readme',
          xml:
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
            '<row r="1"><c r="A1" t="inlineStr"><is><t>Note</t></is></c></row>' +
            '<row r="2"><c r="A2" t="inlineStr"><is><t>Ignore me</t></is></c></row>' +
            '</sheetData></worksheet>',
        },
        {
          name: 'Batch 2',
          xml:
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
            '<row r="1">' +
            columns.map((c, idx) => `<c r="${String.fromCharCode(65 + idx)}1" t="inlineStr"><is><t>${c}</t></is></c>`).join('') +
            '</row>' +
            '<row r="2">' +
            '<c r="A2" t="inlineStr"><is><t>XL-3</t></is></c>' +
            '<c r="B2" t="inlineStr"><is><t>Trail Pack</t></is></c>' +
            '<c r="C2" t="inlineStr"><is><t>Summit Gear</t></is></c>' +
            '<c r="D2"><v>45</v></c>' +
            '<c r="E2"><v>89</v></c>' +
            '<c r="F2" t="inlineStr"><is><t>2025-04-01</t></is></c>' +
            '</row>' +
            '</sheetData></worksheet>',
        },
      ],
    });

    const params = new URLSearchParams({
      app: appId,
      table: 'product',
      name: 'batch.xlsx',
      sheet: 'Batch 2',
      mapping: JSON.stringify(mapping),
      mode: 'commit',
    });
    const binRes = await fetch(`${base}/api/import?${params.toString()}`, {
      method: 'POST',
      headers: { 'content-type': XLSX_MIME, cookie: 'session=buyer' },
      body: new Uint8Array(multiSheetBuf),
    });
    assert.equal(binRes.status, 200);
    const binBody = (await binRes.json()) as any;
    assert.equal(binBody.outcome, 'applied');
    assert.equal(binBody.applied, 1);

    const row2 = db.prepare('SELECT sku, name FROM product WHERE sku = ?').get('XL-3') as any;
    assert.equal(row2.name, 'Trail Pack');

    // 4c. Error responses: corrupt ZIP -> 422, missing sheet -> 422, empty sheet -> 422, invalid base64 -> 400
    const corruptRes = await fetch(`${base}/api/import?app=${appId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=buyer' },
      body: JSON.stringify({
        table: 'product',
        xlsx: wbBuf.subarray(0, 40).toString('base64'),
        mapping,
        mode: 'check',
      }),
    });
    assert.equal(corruptRes.status, 422);

    const missingSheetRes = await fetch(`${base}/api/import?app=${appId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=buyer' },
      body: JSON.stringify({
        table: 'product',
        xlsx: wbBuf.toString('base64'),
        sheet: 'DoesNotExist',
        mapping,
        mode: 'check',
      }),
    });
    assert.equal(missingSheetRes.status, 422);

    const emptySheetBuf = buildXlsx({ sheetName: 'Empty', columns, rows: [] });
    const emptyRes = await fetch(`${base}/api/import?app=${appId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=buyer' },
      body: JSON.stringify({
        table: 'product',
        xlsx: emptySheetBuf.toString('base64'),
        mapping,
        mode: 'check',
      }),
    });
    assert.equal(emptyRes.status, 422);

    const badB64Res = await fetch(`${base}/api/import?app=${appId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'session=buyer' },
      body: JSON.stringify({
        table: 'product',
        xlsx: 'not!valid!base64!',
        mapping,
        mode: 'check',
      }),
    });
    assert.equal(badB64Res.status, 400);
  });
});
