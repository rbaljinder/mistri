/**
 * Shared multi-format serializer for App API list and view read endpoints (`?format=csv|json|ndjson|xlsx`).
 *
 * Serialization always runs synchronously on the already-authorized, role-projected JSON
 * response produced by the SQLite, PostgreSQL, row-policy, or tenant read owner — inside
 * the owner's handoff/consumption stack with no intervening awaits — so bearer grants,
 * exposed fields, hidden columns, row policies, and tenant boundaries are never bypassed.
 */
import { CRLF, csvField, csvRecord } from '@mistriwork/engine/shared/csv.js';
import { buildXlsx, XLSX_MIME } from '@mistriwork/engine/server/http/xlsxExport.js';
import { ApiReadFailure } from './apiReadFailure.js';

export type ApiReadExportFormat = 'csv' | 'json' | 'ndjson' | 'xlsx';

const API_READ_EXPORT_FORMATS: ReadonlySet<ApiReadExportFormat> = new Set(['csv', 'json', 'ndjson', 'xlsx']);

export function isApiReadExportFormat(value: string): value is ApiReadExportFormat {
  return API_READ_EXPORT_FORMATS.has(value as ApiReadExportFormat);
}

interface ParsedApiReadExportQuery {
  readonly format?: ApiReadExportFormat;
  readonly fields?: readonly string[];
}

function decodePart(raw: string): string {
  try {
    const decoded = raw.includes('%') || raw.includes('+') ? decodeURIComponent(raw.replace(/\+/g, ' ')) : raw;
    for (let i = 0; i < decoded.length; i++) {
      const code = decoded.charCodeAt(i);
      if (code < 32 || code === 127) throw new ApiReadFailure('invalid_request');
      if (code >= 0xd800 && code <= 0xdfff) {
        encodeURIComponent(decoded);
        break;
      }
    }
    return decoded;
  } catch (error) {
    if (error instanceof ApiReadFailure) throw error;
    throw new ApiReadFailure('invalid_request');
  }
}

/**
 * Extract and strictly validate `?format=csv|json|ndjson|xlsx` (and optional `fields`) from a raw list/view query.
 * Omitting `format` returns `{}` so default JSON envelope responses are completely unchanged.
 */
export function parseApiReadExportFormat(rawQuery: string): ParsedApiReadExportQuery {
  const query = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (!query) return {};
  let format: ApiReadExportFormat | undefined;
  let fields: string[] | undefined;
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = decodePart(part.slice(0, eq));
    if (name === 'format') {
      const value = decodePart(part.slice(eq + 1));
      if (!isApiReadExportFormat(value)) throw new ApiReadFailure('invalid_request');
      format = value;
    } else if (name === 'fields') {
      const value = decodePart(part.slice(eq + 1));
      if (value) fields = value.split(',').filter(Boolean);
    }
  }
  return {
    ...(format ? { format } : {}),
    ...(fields?.length ? { fields } : {}),
  };
}

interface FormattedApiReadExport {
  readonly contentType: string;
  readonly contentDisposition: string;
  readonly body: Buffer;
}

function filenameStem(operationId: string): string {
  const bare = operationId.replace(/^(?:list|view):/, '');
  return bare.replace(/[^\w.-]+/g, '_') || 'export';
}

/**
 * Format an authorized list/view JSON envelope (`{ items, next, count? }`) into the requested download format.
 */
export function formatApiReadExport(
  format: ApiReadExportFormat,
  operationId: string,
  jsonEnvelopeBody: string,
  requestedFields?: readonly string[],
): FormattedApiReadExport {
  const parsed = JSON.parse(jsonEnvelopeBody) as { items?: ReadonlyArray<Record<string, unknown>> };
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const stem = filenameStem(operationId);
  const columns: readonly string[] = items.length > 0 ? Object.keys(items[0]!) : (requestedFields ?? []);

  if (format === 'csv') {
    const lines: string[] = [];
    if (columns.length > 0) lines.push(columns.map(csvField).join(','));
    for (const row of items) lines.push(csvRecord(columns, row));
    const text = lines.length > 0 ? `\ufeff${lines.join(CRLF)}${CRLF}` : '\ufeff';
    return Object.freeze({
      contentType: 'text/csv; charset=utf-8',
      contentDisposition: `attachment; filename="${stem}.csv"`,
      body: Buffer.from(text, 'utf8'),
    });
  }

  if (format === 'json') {
    const text = `${JSON.stringify(items, null, 2)}\n`;
    return Object.freeze({
      contentType: 'application/json; charset=utf-8',
      contentDisposition: `attachment; filename="${stem}.json"`,
      body: Buffer.from(text, 'utf8'),
    });
  }

  if (format === 'ndjson') {
    const text = items.length > 0 ? `${items.map((row) => JSON.stringify(row)).join('\n')}\n` : '';
    return Object.freeze({
      contentType: 'application/x-ndjson; charset=utf-8',
      contentDisposition: `attachment; filename="${stem}.ndjson"`,
      body: Buffer.from(text, 'utf8'),
    });
  }

  const workbook = buildXlsx({ sheetName: stem, columns, rows: items });
  return Object.freeze({
    contentType: XLSX_MIME,
    contentDisposition: `attachment; filename="${stem}.xlsx"`,
    body: workbook,
  });
}
