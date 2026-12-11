/**
 * Scheduled report formatting and multi-destination delivery helpers (`@mistriwork/mistri/jobs`).
 *
 * `formatReport` deterministically serializes tabular rows into CSV, JSON, NDJSON, or native
 * OOXML Excel (`.xlsx`) bytes. `exportReport` formats a report once and delivers it to an
 * email transport attachment and/or object storage target. `defineScheduledReport` is a thin
 * ergonomic wrapper around `defineJob` for recurring report jobs.
 */
import { CRLF, csvField, csvRecord, jsonRecord } from '@mistriwork/engine/shared/csv.js';
import { buildXlsx, XLSX_MIME } from '@mistriwork/engine/server/http/xlsxExport.js';
import { defineJob, type Job } from './jobModule.js';

export type ReportFormat = 'csv' | 'json' | 'ndjson' | 'xlsx';

export interface FormatReportOptions {
  readonly format: ReportFormat;
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly filename?: string;
  readonly sheetName?: string;
}

export interface FormattedReport {
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly rowCount: number;
}

export interface ReportEmailDelivery {
  readonly send: (message: {
    to: string | readonly string[];
    subject: string;
    text: string;
    attachments: readonly { filename: string; contentType: string; content: Buffer }[];
  }) => Promise<unknown>;
  readonly to: string | readonly string[];
  readonly subject: string;
  readonly text?: string;
}

export interface ReportStorageDelivery {
  readonly put: (key: string, data: Buffer, options?: { contentType?: string }) => Promise<unknown>;
  readonly key: string;
}

export interface ExportReportOptions extends FormatReportOptions {
  readonly email?: ReportEmailDelivery;
  readonly storage?: ReportStorageDelivery;
}

export interface ExportReportResult extends FormattedReport {
  readonly delivered: Readonly<{ email: boolean; storage: boolean }>;
}

export interface ScheduledReportDeclaration {
  readonly every: string | Readonly<{ column: string; default: string }>;
  readonly timezone?: string | 'tenant';
  readonly realm?: 'tenant' | 'platform';
  readonly runAs: string;
  readonly command: string;
  readonly format: ReportFormat;
  readonly filename?: string;
  readonly sheetName?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly leaseMs?: number;
  readonly timeoutMs?: number;
}

const REPORT_FORMATS: Readonly<Record<ReportFormat, { readonly contentType: string; readonly extension: string }>> = Object.freeze({
  csv: { contentType: 'text/csv; charset=utf-8', extension: 'csv' },
  json: { contentType: 'application/json; charset=utf-8', extension: 'json' },
  ndjson: { contentType: 'application/x-ndjson; charset=utf-8', extension: 'ndjson' },
  xlsx: { contentType: XLSX_MIME, extension: 'xlsx' },
});

function resolveFilename(requested: string | undefined, extension: string): { filename: string; stem: string } {
  const cleaned = (requested ?? '').replace(/[\\/\0]+/g, '_').trim();
  const suffix = `.${extension}`;
  if (!cleaned) return { filename: `report${suffix}`, stem: 'report' };
  if (cleaned.toLowerCase().endsWith(suffix)) {
    const stem = cleaned.slice(0, -suffix.length) || 'report';
    return { filename: cleaned, stem };
  }
  return { filename: `${cleaned}${suffix}`, stem: cleaned };
}

/**
 * Deterministically serialize tabular rows into CSV, JSON, NDJSON, or native XLSX bytes.
 */
export function formatReport(options: FormatReportOptions): FormattedReport {
  if (!Object.hasOwn(REPORT_FORMATS, options.format)) {
    throw new Error(`Unsupported report format "${String(options.format)}". Expected "csv", "json", "ndjson" or "xlsx".`);
  }
  const spec = REPORT_FORMATS[options.format];
  const { filename, stem } = resolveFilename(options.filename, spec.extension);
  const columns = options.columns;
  const rows = options.rows;

  let bytes: Buffer;
  if (options.format === 'csv') {
    const lines = [columns.map(csvField).join(',')];
    for (const row of rows) lines.push(csvRecord(columns, row));
    bytes = Buffer.from(`\ufeff${lines.join(CRLF)}${CRLF}`, 'utf8');
  } else if (options.format === 'json') {
    const projected = rows.map((row) => jsonRecord(columns, row));
    bytes = Buffer.from(`${JSON.stringify(projected, null, 2)}\n`, 'utf8');
  } else if (options.format === 'ndjson') {
    const text = rows.length > 0 ? `${rows.map((row) => JSON.stringify(jsonRecord(columns, row))).join('\n')}\n` : '';
    bytes = Buffer.from(text, 'utf8');
  } else {
    bytes = buildXlsx({ sheetName: options.sheetName ?? stem, columns, rows });
  }

  return Object.freeze({
    filename,
    contentType: spec.contentType,
    bytes,
    rowCount: rows.length,
  });
}

/**
 * Format a report once and deliver it to email attachment(s) and/or object storage.
 */
export async function exportReport(options: ExportReportOptions): Promise<ExportReportResult> {
  const formatted = formatReport(options);
  let emailDelivered = false;
  let storageDelivered = false;

  if (options.email) {
    const text =
      options.email.text ?? `Attached report ${formatted.filename} (${formatted.rowCount} ${formatted.rowCount === 1 ? 'row' : 'rows'}).`;
    await options.email.send({
      to: options.email.to,
      subject: options.email.subject,
      text,
      attachments: [
        {
          filename: formatted.filename,
          contentType: formatted.contentType,
          content: formatted.bytes,
        },
      ],
    });
    emailDelivered = true;
  }

  if (options.storage) {
    await options.storage.put(options.storage.key, formatted.bytes, { contentType: formatted.contentType });
    storageDelivered = true;
  }

  return Object.freeze({
    ...formatted,
    delivered: Object.freeze({ email: emailDelivered, storage: storageDelivered }),
  });
}

/**
 * Declare a recurring scheduled report job on top of `defineJob`, passing report format
 * and optional naming metadata into the command's JSON input.
 */
export function defineScheduledReport(declaration: ScheduledReportDeclaration): Job {
  if (!Object.hasOwn(REPORT_FORMATS, declaration.format)) {
    throw new Error(`Unsupported report format "${String(declaration.format)}". Expected "csv", "json", "ndjson" or "xlsx".`);
  }
  const input: Record<string, unknown> = {
    ...(declaration.input ?? {}),
    format: declaration.format,
    ...(declaration.filename !== undefined ? { filename: declaration.filename } : {}),
    ...(declaration.sheetName !== undefined ? { sheetName: declaration.sheetName } : {}),
  };
  return defineJob({
    every: declaration.every,
    runAs: declaration.runAs,
    command: declaration.command,
    ...(declaration.timezone !== undefined ? { timezone: declaration.timezone } : {}),
    ...(declaration.realm !== undefined ? { realm: declaration.realm } : {}),
    ...(declaration.leaseMs !== undefined ? { leaseMs: declaration.leaseMs } : {}),
    ...(declaration.timeoutMs !== undefined ? { timeoutMs: declaration.timeoutMs } : {}),
    input,
  });
}
