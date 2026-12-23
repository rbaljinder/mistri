/** Multi-step CSV upload, column-to-schema mapping, cell validation preview, and import summary wizard. */
'use client';

import { Icon } from '../Icon.js';
import { type ChangeEvent, type DragEvent, type Ref, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import { Button } from '../primitives/actions.js';
import { Badge, Code } from '../primitives/display.js';
import { Alert, EmptyState } from '../primitives/feedback.js';
import { TextArea } from '../TextArea.js';
import { Checkbox, Select, type SelectOption } from '../primitives/selection.js';
import { cx } from '../internal/cx.js';
import { coerceCsvNumber, headerSimilarity, parseCsvText } from './csvRules.js';

/** Supported schema column data type in `CsvImportWizard`. */
export type CsvFieldType = 'string' | 'number' | 'date' | 'email' | 'boolean' | 'enum' | 'money' | 'url';

/** Target schema field definition for `CsvImportWizard`. */
export interface CsvSchemaField {
  key: string;
  label: string;
  required?: boolean;
  type?: CsvFieldType;
  /** Allowed values when `type` is `'enum'`. */
  options?: readonly string[];
  description?: string;
}

/** Mapping from 0-based CSV column index to target schema field key. */
export type CsvColumnMapping = Record<number, string>;

/** Severity level of a cell validation issue in `CsvImportWizard`. */
export type CsvIssueSeverity = 'warning' | 'critical';

/** Cell-level validation diagnostic emitted during `CsvImportWizard` dry-run checks. */
export interface CsvCellIssue {
  fieldKey: string;
  fieldLabel: string;
  severity: CsvIssueSeverity;
  message: string;
}

/** Coerced cell value emitted by `CsvImportWizard`. */
export type CsvCellValue = string | number | boolean | null;

/** Validated CSV row record with coerced field values and cell diagnostics. */
export interface CsvValidatedRow {
  rowNumber: number;
  rawCells: string[];
  record: Record<string, CsvCellValue>;
  displayValues: Record<string, string>;
  issues: Record<string, CsvCellIssue>;
  valid: boolean;
}

/** Committed import payload emitted by `CsvImportWizard`. */
export interface CsvImportResult {
  records: Array<Record<string, CsvCellValue>>;
  validCount: number;
  issueRowCount: number;
  skippedCount: number;
  mapping: Record<string, string>;
}

/** Staged import decision for one row in `CsvImportWizard`'s preview/re-plan/apply mode. */
export type CsvPlannedRowAction = 'create' | 'update' | 'skip' | 'error';

/** Per-row plan diagnostic returned by `onPlanImport`. */
export interface CsvPlannedRow {
  rowNumber: number;
  action: CsvPlannedRowAction;
  /** Idempotency key shown as a badge on the row (e.g., external ID). */
  externalRef?: string;
  skipReason?: string;
  errorReason?: string;
}

/** Staged import plan returned by `onPlanImport` before applying. */
export interface CsvImportPlan {
  planId?: string;
  rows: ReadonlyArray<CsvPlannedRow>;
  summary?: {
    create?: number;
    update?: number;
    skip?: number;
    error?: number;
  };
}

/** Localized UI strings for `CsvImportWizard`. */
export interface CsvImportWizardWords {
  progressAriaLabel: string;
  stepSourceTitle: string;
  stepSourceDescription: string;
  stepMappingTitle: string;
  stepMappingDescription: string;
  stepDryRunTitle: string;
  stepDryRunDescription: string;
  sourceHeading: string;
  sourceDescriptionWithSample: string;
  sourceDescription: string;
  loadSample: string;
  clear: string;
  loadedFile: (fileName: string) => string;
  replaceFileHint: string;
  dropzonePrompt: string;
  dropzoneHint: string;
  rawCsvLabel: string;
  rawCsvPlaceholder: string;
  parseErrorTitle: string;
  columnsCount: (count: number) => string;
  rowsCount: (count: number) => string;
  delimiterComma: string;
  delimiterSemicolon: string;
  delimiterTab: string;
  delimiterSeparated: (name: string) => string;
  pasteHint: string;
  mapColumnsButton: string;
  mappingHeading: string;
  mappingDescription: string;
  autoMatchButton: string;
  targetSchemaFields: string;
  requiredMappedTally: (mapped: number, total: number) => string;
  duplicateMappingTitle: string;
  duplicateMappingDescription: (fields: string) => string;
  csvHeaderColumn: string;
  sampleValuesColumn: string;
  targetFieldColumn: string;
  ignoreColumnOption: string;
  ignoreColumnText: string;
  targetFieldAriaLabel: (header: string) => string;
  emptyValue: string;
  backButton: string;
  missingRequiredHint: (fields: string) => string;
  runValidationButton: string;
  committedTitle: (count: number) => string;
  committedWithSkipped: (valid: number, skipped: number) => string;
  committedClean: (count: number) => string;
  importAnotherButton: string;
  totalRowsLabel: string;
  validRowsLabel: string;
  warningsLabel: string;
  cellCountSuffix: (count: number) => string;
  allRowsTab: (count: number) => string;
  issuesOnlyTab: (count: number) => string;
  skipInvalidLabel: (count: number) => string;
  planErrorTitle: string;
  planBuildError: string;
  planApplyError: string;
  rowColumn: string;
  statusColumn: string;
  actionCreate: string;
  actionUpdate: string;
  actionSkip: string;
  actionError: string;
  statusValid: string;
  statusTypeError: string;
  statusWarning: string;
  previewCapNote: (shown: number, total: number) => string;
  backToMappingButton: string;
  commitButtonWithCount: (label: string, count: number) => string;
  issueRequiredEmpty: (fieldLabel: string) => string;
  issueAmbiguousNumber: (val: string, fieldLabel: string) => string;
  issueInvalidNumber: (val: string, fieldLabel: string) => string;
  issueInvalidEmail: (val: string) => string;
  issueInvalidDate: (val: string) => string;
  issueInvalidBoolean: (val: string, fieldLabel: string) => string;
  issueInvalidEnum: (val: string, fieldLabel: string, options: string) => string;
  issueInvalidMoney: (val: string, fieldLabel: string) => string;
  issueInvalidUrl: (val: string) => string;
}

const DEFAULT_CSV_WORDS: CsvImportWizardWords = {
  progressAriaLabel: 'Import progress',
  stepSourceTitle: 'Source CSV',
  stepSourceDescription: 'Paste, upload, or load sample',
  stepMappingTitle: 'Column mapping',
  stepMappingDescription: 'Match headers to target schema',
  stepDryRunTitle: 'Dry run and commit',
  stepDryRunDescription: 'Validate types & commit import',
  sourceHeading: 'Provide source CSV data',
  sourceDescriptionWithSample:
    'Upload a .csv file, paste comma-separated rows directly, or load sample records to test dry-run validation.',
  sourceDescription: 'Upload a .csv file or paste comma-separated rows directly.',
  loadSample: 'Load sample dataset',
  clear: 'Clear',
  loadedFile: (fileName) => `Loaded ${fileName}`,
  replaceFileHint: 'Click or drop another .csv file to replace',
  dropzonePrompt: 'Drop a .csv file here, or click to browse',
  dropzoneHint: 'RFC-4180 compliant — supports quoted commas & UTF-8 text',
  rawCsvLabel: 'Raw CSV Content',
  rawCsvPlaceholder: 'column_a,column_b\nvalue_1,value_2',
  parseErrorTitle: 'This CSV could not be read to the end',
  columnsCount: (count) => `${count} columns`,
  rowsCount: (count) => `${count} ${count === 1 ? 'data row' : 'data rows'}`,
  delimiterComma: 'Comma',
  delimiterSemicolon: 'Semicolon',
  delimiterTab: 'Tab',
  delimiterSeparated: (name) => `${name}-separated`,
  pasteHint: 'Paste or upload CSV rows with a header line to continue.',
  mapColumnsButton: 'Map columns',
  mappingHeading: 'Map CSV columns to target schema',
  mappingDescription:
    'Columns were auto-matched by header similarity. Ensure all required schema fields are mapped before running dry-run validation.',
  autoMatchButton: 'Auto-Match',
  targetSchemaFields: 'Target schema fields',
  requiredMappedTally: (mapped, total) => `${mapped} of ${total} required mapped`,
  duplicateMappingTitle: 'Duplicate column mapping',
  duplicateMappingDescription: (fields) => `Each target field can only be mapped once: ${fields}.`,
  csvHeaderColumn: 'CSV Header',
  sampleValuesColumn: 'Sample values',
  targetFieldColumn: 'Target schema field',
  ignoreColumnOption: '— Ignore column —',
  ignoreColumnText: 'Ignore column',
  targetFieldAriaLabel: (header) => `Target schema field for ${header}`,
  emptyValue: 'Empty',
  backButton: 'Back',
  missingRequiredHint: (fields) => `Missing required: ${fields}`,
  runValidationButton: 'Run dry-run validation',
  committedTitle: (count) => `Import committed — ${count} ${count === 1 ? 'record' : 'records'} imported`,
  committedWithSkipped: (valid, skipped) => `${valid} clean rows committed and ${skipped} rows with validation issues were skipped.`,
  committedClean: (count) => `All ${count} rows passed dry-run checks and were committed cleanly.`,
  importAnotherButton: 'Import another CSV',
  totalRowsLabel: 'Total rows',
  validRowsLabel: 'Valid rows',
  warningsLabel: 'Warnings / type mismatches',
  cellCountSuffix: (count) => `(${count} ${count === 1 ? 'cell' : 'cells'})`,
  allRowsTab: (count) => `All rows (${count})`,
  issuesOnlyTab: (count) => `Issues only (${count})`,
  skipInvalidLabel: (count) => `Skip ${count} ${count === 1 ? 'row' : 'rows'} with issues on commit`,
  planErrorTitle: 'Import plan error',
  planBuildError: 'Unable to build import plan.',
  planApplyError: 'Unable to apply import plan.',
  rowColumn: 'Row',
  statusColumn: 'Status',
  actionCreate: 'Create',
  actionUpdate: 'Update',
  actionSkip: 'Skip',
  actionError: 'Error',
  statusValid: 'Valid',
  statusTypeError: 'Type error',
  statusWarning: 'Warning',
  previewCapNote: (shown, total) =>
    `Showing the first ${shown} of ${total} rows. Every row is validated and counted above, whether or not it is drawn here.`,
  backToMappingButton: 'Back to Mapping',
  commitButtonWithCount: (label, count) => `${label} (${count} ${count === 1 ? 'row' : 'rows'})`,
  issueRequiredEmpty: (fieldLabel) => `Required field "${fieldLabel}" is empty`,
  issueAmbiguousNumber: (val, fieldLabel) =>
    `"${val}" could be read two ways for "${fieldLabel}" (a thousands comma or a decimal comma); it is kept as text`,
  issueInvalidNumber: (val, fieldLabel) => `Expected number for "${fieldLabel}", got "${val}"`,
  issueInvalidEmail: (val) => `Invalid email address "${val}"`,
  issueInvalidDate: (val) => `Unrecognized date "${val}" (expected YYYY-MM-DD)`,
  issueInvalidBoolean: (val, fieldLabel) => `Expected boolean (true/false/yes/no/1/0) for "${fieldLabel}", got "${val}"`,
  issueInvalidEnum: (val, fieldLabel, options) => `Invalid value "${val}" for "${fieldLabel}" (expected one of: ${options})`,
  issueInvalidMoney: (val, fieldLabel) => `Expected monetary amount for "${fieldLabel}", got "${val}"`,
  issueInvalidUrl: (val) => `Invalid URL "${val}" (expected http:// or https://)`,
};

/** Props for the `CsvImportWizard` component. */
export interface CsvImportWizardProps {
  schemaFields?: ReadonlyArray<CsvSchemaField>;
  sampleCsv?: string;
  initialCsv?: string;
  onCommitImport?: (result: CsvImportResult) => void;
  /** Optional staged planner: turns validated rows into a per-row create/update/skip/error plan before apply. */
  onPlanImport?: (result: CsvImportResult) => CsvImportPlan | Promise<CsvImportPlan>;
  /** Optional apply handler invoked after staging a plan via `onPlanImport`. */
  onApplyPlan?: (plan: CsvImportPlan, result: CsvImportResult) => void | Promise<unknown>;
  /** Optional schema field key whose value is rendered as an `externalRef` idempotency badge on each preview row. */
  externalRefField?: string;
  commitLabel?: string;
  planLabel?: string;
  replanLabel?: string;
  applyLabel?: string;
  words?: Partial<CsvImportWizardWords>;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

const IGNORE_VALUE = '__nx_ignore__';

/* The most rows the dry-run table draws. The counts above it, and the import itself, cover every row. */
const PREVIEW_ROW_CAP = 200;

const EMPTY_SCHEMA_FIELDS: readonly CsvSchemaField[] = [];

interface WizardStepSpec {
  id: string;
  title: string;
  description: string;
}

function autoMatchColumns(headers: string[], schemaFields: readonly CsvSchemaField[]): CsvColumnMapping {
  const candidates: Array<{ colIdx: number; fieldKey: string; score: number }> = [];

  headers.forEach((header, colIdx) => {
    schemaFields.forEach((field) => {
      const score = headerSimilarity(header, field);
      if (score >= 55) {
        candidates.push({ colIdx, fieldKey: field.key, score });
      }
    });
  });

  candidates.sort((a, b) => b.score - a.score);

  const usedCols = new Set<number>();
  const usedFields = new Set<string>();
  const mapping: CsvColumnMapping = {};

  for (const cand of candidates) {
    if (usedCols.has(cand.colIdx) || usedFields.has(cand.fieldKey)) continue;
    mapping[cand.colIdx] = cand.fieldKey;
    usedCols.add(cand.colIdx);
    usedFields.add(cand.fieldKey);
  }

  headers.forEach((_, idx) => {
    if (!mapping[idx]) {
      mapping[idx] = IGNORE_VALUE;
    }
  });

  return mapping;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TRUE_TOKENS = new Set(['true', 'yes', 'y', '1', 'on']);
const FALSE_TOKENS = new Set(['false', 'no', 'n', '0', 'off']);
const CURRENCY_STRIP_RE = /(?:^[\s$€£¥₹CHF]+|(?:USD|EUR|GBP|CAD|AUD|JPY|INR|CHF)\s*|\s*(?:USD|EUR|GBP|CAD|AUD|JPY|INR|CHF)$|[$€£¥₹])/gi;

function coerceCsvMoney(raw: string): ReturnType<typeof coerceCsvNumber> {
  const trimmed = raw.trim();
  const accountingNeg = /^\((.+)\)$/.exec(trimmed);
  const body = (accountingNeg ? accountingNeg[1]! : trimmed).replace(CURRENCY_STRIP_RE, '').trim();
  if (!body) return { kind: 'invalid' };
  const parsed = coerceCsvNumber(body);
  if (accountingNeg && parsed.kind === 'number') {
    return { kind: 'number', value: -Math.abs(parsed.value) };
  }
  return parsed;
}

function validateAndCoerceCell(
  rawValue: string,
  field: CsvSchemaField,
  w: CsvImportWizardWords,
): {
  coerced: CsvCellValue;
  issue?: CsvCellIssue;
} {
  const val = rawValue.trim();
  const severity: CsvIssueSeverity = field.required ? 'critical' : 'warning';

  if (val === '') {
    if (field.required) {
      return {
        coerced: null,
        issue: {
          fieldKey: field.key,
          fieldLabel: field.label,
          severity: 'critical',
          message: w.issueRequiredEmpty(field.label),
        },
      };
    }
    return { coerced: null };
  }

  const fieldType = field.type ?? 'string';

  if (fieldType === 'number') {
    const read = coerceCsvNumber(val);
    if (read.kind === 'number') return { coerced: read.value };
    /* Past 2^53 the value is kept as its digits: an id, which a number would round. */
    if (read.kind === 'text' && read.reason === 'too-large') return { coerced: read.value };
    if (read.kind === 'text') {
      return {
        coerced: read.value,
        issue: {
          fieldKey: field.key,
          fieldLabel: field.label,
          severity,
          message: w.issueAmbiguousNumber(val, field.label),
        },
      };
    }
    return {
      coerced: null,
      issue: {
        fieldKey: field.key,
        fieldLabel: field.label,
        severity,
        message: w.issueInvalidNumber(val, field.label),
      },
    };
  }

  if (fieldType === 'money') {
    const read = coerceCsvMoney(val);
    if (read.kind === 'number') return { coerced: read.value };
    if (read.kind === 'text' && read.reason === 'too-large') return { coerced: read.value };
    if (read.kind === 'text') {
      return {
        coerced: read.value,
        issue: {
          fieldKey: field.key,
          fieldLabel: field.label,
          severity,
          message: w.issueAmbiguousNumber(val, field.label),
        },
      };
    }
    return {
      coerced: null,
      issue: {
        fieldKey: field.key,
        fieldLabel: field.label,
        severity,
        message: w.issueInvalidMoney(val, field.label),
      },
    };
  }

  if (fieldType === 'boolean') {
    const lower = val.toLowerCase();
    if (TRUE_TOKENS.has(lower)) return { coerced: true };
    if (FALSE_TOKENS.has(lower)) return { coerced: false };
    return {
      coerced: null,
      issue: {
        fieldKey: field.key,
        fieldLabel: field.label,
        severity,
        message: w.issueInvalidBoolean(val, field.label),
      },
    };
  }

  if (fieldType === 'enum') {
    if (field.options && field.options.length > 0) {
      const exact = field.options.find((opt) => opt === val);
      if (exact !== undefined) return { coerced: exact };
      const ci = field.options.find((opt) => opt.toLowerCase() === val.toLowerCase());
      if (ci !== undefined) return { coerced: ci };
      return {
        coerced: val,
        issue: {
          fieldKey: field.key,
          fieldLabel: field.label,
          severity,
          message: w.issueInvalidEnum(val, field.label, field.options.join(', ')),
        },
      };
    }
    return { coerced: val };
  }

  if (fieldType === 'url') {
    try {
      const parsed = new URL(val);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { coerced: parsed.toString() };
      }
    } catch {
      /* fall through to invalid URL issue */
    }
    return {
      coerced: val,
      issue: {
        fieldKey: field.key,
        fieldLabel: field.label,
        severity,
        message: w.issueInvalidUrl(val),
      },
    };
  }

  if (fieldType === 'email') {
    if (!EMAIL_RE.test(val)) {
      return {
        coerced: val,
        issue: {
          fieldKey: field.key,
          fieldLabel: field.label,
          severity,
          message: w.issueInvalidEmail(val),
        },
      };
    }
    return { coerced: val };
  }

  if (fieldType === 'date') {
    const parsed = Date.parse(val);
    if (Number.isNaN(parsed) || val.length < 6) {
      return {
        coerced: val,
        issue: {
          fieldKey: field.key,
          fieldLabel: field.label,
          severity,
          message: w.issueInvalidDate(val),
        },
      };
    }
    return { coerced: val };
  }

  return { coerced: val };
}

function WizardStepBar({
  steps,
  currentStep,
  ariaLabel,
  onStepClick,
}: {
  steps: readonly WizardStepSpec[];
  currentStep: number;
  ariaLabel: string;
  onStepClick: (index: number) => void;
}) {
  return (
    <ol className="nx-stepper" data-orientation="horizontal" aria-label={ariaLabel}>
      {steps.map((s, idx) => {
        const status = idx < currentStep ? 'complete' : idx === currentStep ? 'active' : 'upcoming';
        return (
          <li key={s.id} className="nx-stepper-item" data-status={status}>
            <button
              type="button"
              onClick={() => onStepClick(idx)}
              aria-current={status === 'active' ? 'step' : undefined}
              className="nx-stepper-trigger nx-focusable"
            >
              <span className="nx-stepper-badge" data-status={status}>
                {status === 'complete' ? <Icon name="check" size={12} weight="bold" /> : idx + 1}
              </span>
              <span className="nx-stepper-copy">
                <span className="nx-stepper-title">{s.title}</span>
                <span className="nx-stepper-description">{s.description}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** Three-step CSV import wizard with header auto-matching, cell type validation, and dry-run commit summary. */
export function CsvImportWizard({
  schemaFields = EMPTY_SCHEMA_FIELDS,
  sampleCsv,
  initialCsv = '',
  onCommitImport,
  onPlanImport,
  onApplyPlan,
  externalRefField,
  commitLabel = 'Commit import',
  planLabel = 'Preview plan',
  replanLabel = 'Re-plan',
  applyLabel = 'Apply plan',
  words: wordsOverride,
  className,
  ref,
}: CsvImportWizardProps) {
  const w = useMemo<CsvImportWizardWords>(
    () => (wordsOverride ? { ...DEFAULT_CSV_WORDS, ...wordsOverride } : DEFAULT_CSV_WORDS),
    [wordsOverride],
  );
  const wizardSteps = useMemo<readonly WizardStepSpec[]>(
    () => [
      { id: 'source', title: w.stepSourceTitle, description: w.stepSourceDescription },
      { id: 'mapping', title: w.stepMappingTitle, description: w.stepMappingDescription },
      { id: 'dry-run', title: w.stepDryRunTitle, description: w.stepDryRunDescription },
    ],
    [w],
  );
  const delimiterNames = useMemo(() => ({ ',': w.delimiterComma, ';': w.delimiterSemicolon, '\t': w.delimiterTab }) as const, [w]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [csvText, setCsvText] = useState<string>(initialCsv);
  const deferredCsvText = useDeferredValue(csvText);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [workbookSheets, setWorkbookSheets] = useState<ReadonlyArray<{ name: string; rowCount: number; csv: string }>>([]);
  const [selectedSheetIndex, setSelectedSheetIndex] = useState(0);
  const [xlsxError, setXlsxError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const [mapping, setMapping] = useState<CsvColumnMapping>({});
  const [showIssuesOnly, setShowIssuesOnly] = useState(false);
  const [skipInvalidRows, setSkipInvalidRows] = useState(true);
  const [committedResult, setCommittedResult] = useState<CsvImportResult | null>(null);
  const [stagedPlan, setStagedPlan] = useState<CsvImportPlan | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [stageError, setStageError] = useState<string | null>(null);

  /* The text is parsed once, here, and behind the typing: a large paste used to be parsed twice on every keystroke
     (once to draw, once more to match its columns) before the box could show the character typed. */
  const parsed = useMemo(() => parseCsvText(deferredCsvText), [deferredCsvText]);

  /* The columns are matched again when the header line changes, off that one parse. Editing a data row leaves a
     mapping the person has corrected alone. */
  const headerLine = parsed.headers.join('\u001f');
  const [matchedHeaderLine, setMatchedHeaderLine] = useState(headerLine);
  if (matchedHeaderLine !== headerLine) {
    setMatchedHeaderLine(headerLine);
    setMapping(parsed.headers.length > 0 ? autoMatchColumns(parsed.headers, schemaFields) : {});
  }

  /* A file is read in its own time, and another file, the sample or typing may come first: the last given stands. */
  const sources = useRef(0);
  const applyCsvSource = useCallback((nextText: string, fileName: string | null = null) => {
    sources.current++;
    setCsvText(nextText);
    setUploadedFileName(fileName);
    setCommittedResult(null);
    setStagedPlan(null);
    setXlsxError(null);
  }, []);

  const readBlobBytes = (blob: Blob): Promise<Uint8Array> => {
    if (typeof blob.arrayBuffer === 'function') {
      return blob.arrayBuffer().then((buf) => new Uint8Array(buf));
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error ?? new Error('Unable to read file.'));
      reader.readAsArrayBuffer(blob);
    });
  };

  const readImportFile = async (file: File) => {
    const mine = ++sources.current;
    const passed = () => mine !== sources.current;
    setXlsxError(null);
    const isXlsxType = /\.xlsx$/i.test(file.name) || file.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    let isXlsx = isXlsxType;
    if (!isXlsx && file.size >= 4) {
      try {
        const head = await readBlobBytes(file.slice(0, 4));
        isXlsx = head.byteLength >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
      } catch {
        isXlsx = false;
      }
      if (passed()) return;
    }

    if (isXlsx) {
      try {
        const [{ parseXlsxWorkbook, xlsxSheetToCsv, XlsxImportError }, bytes] = await Promise.all([
          import('./xlsxImport.js'),
          readBlobBytes(file),
        ]);
        try {
          const workbook = await parseXlsxWorkbook(bytes);
          if (passed()) return;
          const sheets = workbook.sheets.map((sheet) => ({
            name: sheet.name,
            rowCount: sheet.rows.length,
            csv: xlsxSheetToCsv(sheet),
          }));
          const initialIdx = Math.max(
            0,
            sheets.findIndex((sheet) => sheet.rowCount > 0),
          );
          setWorkbookSheets(sheets);
          setSelectedSheetIndex(initialIdx);
          applyCsvSource(sheets[initialIdx]?.csv ?? '', file.name);
        } catch (err) {
          if (passed()) return;
          setWorkbookSheets([]);
          setSelectedSheetIndex(0);
          setXlsxError(err instanceof XlsxImportError ? err.message : `Unable to read "${file.name}" as an Excel workbook.`);
        }
      } catch {
        if (passed()) return;
        setWorkbookSheets([]);
        setSelectedSheetIndex(0);
        setXlsxError(`Unable to read "${file.name}" as an Excel workbook.`);
      }
      return;
    }

    setWorkbookSheets([]);
    setSelectedSheetIndex(0);
    const reader = new FileReader();
    reader.onload = () => {
      if (passed()) return;
      const content = typeof reader.result === 'string' ? reader.result : '';
      applyCsvSource(content, file.name);
    };
    reader.onerror = () => {
      if (!passed()) setXlsxError(`Unable to read "${file.name}".`);
    };
    reader.readAsText(file);
  };

  const sheetSelectOptions = useMemo<SelectOption<string>[]>(
    () =>
      workbookSheets.map((sheet, idx) => ({
        value: String(idx),
        label: `${sheet.name} (${sheet.rowCount} ${sheet.rowCount === 1 ? 'row' : 'rows'})`,
        textLabel: sheet.name,
      })),
    [workbookSheets],
  );

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void readImportFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void readImportFile(file);
    }
  };

  const proceedToMapping = () => {
    if (parsed.headers.length === 0 || parsed.rows.length === 0 || parsed.error) return;
    const hasExistingKeys = Object.keys(mapping).length === parsed.headers.length;
    if (!hasExistingKeys) {
      setMapping(autoMatchColumns(parsed.headers, schemaFields));
    }
    setStep(1);
  };

  /* --- Mapping Analysis --- */
  const mappedFieldToCols = useMemo(() => {
    const byField = new Map<string, number[]>();
    parsed.headers.forEach((_, colIdx) => {
      const target = mapping[colIdx];
      if (target && target !== IGNORE_VALUE) {
        const list = byField.get(target) ?? [];
        list.push(colIdx);
        byField.set(target, list);
      }
    });
    return byField;
  }, [mapping, parsed.headers]);

  const requiredFields = useMemo(() => schemaFields.filter((f) => f.required), [schemaFields]);

  const unmappedRequiredFields = useMemo(
    () => requiredFields.filter((f) => !mappedFieldToCols.has(f.key)),
    [mappedFieldToCols, requiredFields],
  );

  const duplicateMappedFields = useMemo(
    () => schemaFields.filter((f) => (mappedFieldToCols.get(f.key)?.length ?? 0) > 1),
    [mappedFieldToCols, schemaFields],
  );

  const activeMappedSchemaFields = useMemo(
    () => schemaFields.filter((f) => mappedFieldToCols.has(f.key)),
    [mappedFieldToCols, schemaFields],
  );

  const canAdvanceFromMapping =
    activeMappedSchemaFields.length > 0 && unmappedRequiredFields.length === 0 && duplicateMappedFields.length === 0;

  const selectOptions = useMemo<SelectOption<string>[]>(
    () => [
      {
        value: IGNORE_VALUE,
        label: '— Ignore column —',
        textLabel: 'Ignore column',
      },
      ...schemaFields.map((f) => ({
        value: f.key,
        label: `${f.label}${f.required ? ' *' : ''} (${f.type ?? 'string'})`,
        textLabel: `${f.label}${f.required ? ' *' : ''}`,
      })),
    ],
    [schemaFields],
  );

  /* --- Dry-Run Validation --- */
  const validatedRows = useMemo<CsvValidatedRow[]>(() => {
    if (parsed.rows.length === 0) return [];

    return parsed.rows.map((cells, rIdx) => {
      const record: Record<string, CsvCellValue> = {};
      const displayValues: Record<string, string> = {};
      const issues: Record<string, CsvCellIssue> = {};

      for (const field of activeMappedSchemaFields) {
        const colIdx = mappedFieldToCols.get(field.key)?.[0];
        const rawVal = colIdx !== undefined ? (cells[colIdx] ?? '') : '';
        displayValues[field.key] = rawVal;

        const { coerced, issue } = validateAndCoerceCell(rawVal, field, w);
        record[field.key] = coerced;
        if (issue) {
          issues[field.key] = issue;
        }
      }

      return {
        rowNumber: rIdx + 1,
        rawCells: cells,
        record,
        displayValues,
        issues,
        valid: Object.keys(issues).length === 0,
      };
    });
  }, [activeMappedSchemaFields, mappedFieldToCols, parsed.rows, w]);

  const validRows = useMemo(() => validatedRows.filter((r) => r.valid), [validatedRows]);
  const issueRows = useMemo(() => validatedRows.filter((r) => !r.valid), [validatedRows]);
  const totalCellIssues = useMemo(() => validatedRows.reduce((acc, r) => acc + Object.keys(r.issues).length, 0), [validatedRows]);

  /* Every row is validated and counted; only the first of them are drawn. A table of every row of a fifty-thousand
     line file was fifty thousand table rows built on the main thread to show a screenful. */
  const matchingPreviewRows = showIssuesOnly ? issueRows : validatedRows;
  const displayedPreviewRows = useMemo(() => matchingPreviewRows.slice(0, PREVIEW_ROW_CAP), [matchingPreviewRows]);

  const plannedByRow = useMemo(() => {
    const map = new Map<number, CsvPlannedRow>();
    if (stagedPlan) {
      for (const row of stagedPlan.rows) map.set(row.rowNumber, row);
    }
    return map;
  }, [stagedPlan]);

  const buildImportResult = (): CsvImportResult => {
    const rowsToImport = skipInvalidRows ? validRows : validatedRows;
    const headerToFieldMap: Record<string, string> = {};
    parsed.headers.forEach((h, idx) => {
      const target = mapping[idx];
      if (target && target !== IGNORE_VALUE) {
        headerToFieldMap[h] = target;
      }
    });

    return {
      records: rowsToImport.map((r) => r.record),
      validCount: validRows.length,
      issueRowCount: issueRows.length,
      skippedCount: skipInvalidRows ? issueRows.length : 0,
      mapping: headerToFieldMap,
    };
  };

  const handlePlan = async () => {
    if (!onPlanImport) return;
    setPlanBusy(true);
    setStageError(null);
    try {
      const plan = await onPlanImport(buildImportResult());
      setStagedPlan(plan);
    } catch (err) {
      setStageError(err instanceof Error ? err.message : 'Unable to build import plan.');
    } finally {
      setPlanBusy(false);
    }
  };

  const handleApplyPlan = async () => {
    if (!stagedPlan) return;
    setApplyBusy(true);
    setStageError(null);
    try {
      const result = buildImportResult();
      await onApplyPlan?.(stagedPlan, result);
      setCommittedResult(result);
      onCommitImport?.(result);
    } catch (err) {
      setStageError(err instanceof Error ? err.message : 'Unable to apply import plan.');
    } finally {
      setApplyBusy(false);
    }
  };

  const handleCommit = () => {
    const result = buildImportResult();
    setCommittedResult(result);
    onCommitImport?.(result);
  };

  const resetWizard = () => {
    sources.current++;
    setCsvText('');
    setUploadedFileName(null);
    setWorkbookSheets([]);
    setSelectedSheetIndex(0);
    setXlsxError(null);
    setMapping({});
    setShowIssuesOnly(false);
    setCommittedResult(null);
    setStagedPlan(null);
    setStageError(null);
    setStep(0);
  };

  return (
    <div ref={ref} className={cx('nx-csv-wizard', className)}>
      {/* Top Stepper Header */}
      <div className="nx-csv-wizard-head">
        <WizardStepBar
          steps={wizardSteps}
          currentStep={step}
          ariaLabel={w.progressAriaLabel}
          onStepClick={(nextIdx) => {
            if (nextIdx === 0) setStep(0);
            else if (nextIdx === 1 && parsed.headers.length > 0 && parsed.rows.length > 0) {
              proceedToMapping();
            } else if (nextIdx === 2 && canAdvanceFromMapping) {
              setStep(2);
            }
          }}
        />
      </div>

      {/* STEP 1: SOURCE CSV / XLSX */}
      {step === 0 && (
        <div className="nx-csv-step">
          <div className="nx-csv-source-toolbar">
            <div className="nx-csv-source-copy">
              <h3 className="nx-csv-step-title">Provide source data</h3>
              <p className="nx-csv-step-desc">
                {sampleCsv ? (
                  <>
                    Upload a <Code>.csv</Code> or <Code>.xlsx</Code> file, paste comma-separated rows directly, or load sample records to
                    test dry-run validation.
                  </>
                ) : (
                  <>
                    Upload a <Code>.csv</Code> or <Code>.xlsx</Code> file or paste comma-separated rows directly.
                  </>
                )}
              </p>
            </div>

            <div className="nx-csv-source-actions">
              {sampleCsv !== undefined ? (
                <Button
                  size="sm"
                  variant="soft"
                  leadingIcon={<Icon name="sparkle" size={14} weight="bold" />}
                  onClick={() => {
                    setWorkbookSheets([]);
                    setSelectedSheetIndex(0);
                    applyCsvSource(sampleCsv, 'sample.csv');
                  }}
                >
                  Load sample dataset
                </Button>
              ) : null}
              {(csvText.length > 0 || uploadedFileName !== null) && (
                <Button
                  size="sm"
                  variant="ghost"
                  leadingIcon={<Icon name="trash" size={14} />}
                  onClick={() => {
                    setWorkbookSheets([]);
                    setSelectedSheetIndex(0);
                    applyCsvSource('', null);
                  }}
                >
                  Clear
                </Button>
              )}
            </div>
          </div>

          {/* File Upload / Drag Dropzone */}
          <div
            data-dragging={dragActive ? '' : undefined}
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className="nx-csv-dropzone nx-focusable"
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={handleFileChange}
              className="nx-sr-only"
              tabIndex={-1}
            />
            <div className="nx-csv-dropzone-icon" aria-hidden="true">
              {uploadedFileName ? <Icon name="file-csv" size={22} weight="bold" /> : <Icon name="upload-simple" size={20} weight="bold" />}
            </div>
            <div className="nx-csv-dropzone-text">
              {uploadedFileName ? (
                <>
                  <span className="nx-csv-dropzone-primary">Loaded {uploadedFileName}</span>
                  <span className="nx-csv-dropzone-sub">Click or drop another .csv or .xlsx file to replace</span>
                </>
              ) : (
                <>
                  <span className="nx-csv-dropzone-primary">Drop a .csv or .xlsx file here, or click to browse</span>
                  <span className="nx-csv-dropzone-sub">Supports Excel (.xlsx) workbooks and RFC-4180 CSV text</span>
                </>
              )}
            </div>
          </div>

          {workbookSheets.length > 1 && (
            <div className="nx-csv-sheet-bar">
              <span className="nx-csv-schema-label">Worksheet</span>
              <Badge tone="neutral" pill>
                {workbookSheets.length} sheets
              </Badge>
              <Select<string>
                size="sm"
                ariaLabel="Select worksheet"
                options={sheetSelectOptions}
                value={String(selectedSheetIndex)}
                onValueChange={(next) => {
                  if (next === null) return;
                  const idx = Number(next);
                  const sheet = workbookSheets[idx];
                  if (!sheet) return;
                  setSelectedSheetIndex(idx);
                  setCsvText(sheet.csv);
                  setCommittedResult(null);
                  setStagedPlan(null);
                }}
              />
            </div>
          )}

          {xlsxError ? <Alert tone="critical" title="This workbook could not be read" description={xlsxError} /> : null}

          <TextArea
            label="Raw CSV Content"
            monospace
            rows={7}
            value={csvText}
            onValueChange={(next) => applyCsvSource(next, uploadedFileName)}
            placeholder={'column_a,column_b\nvalue_1,value_2'}
          />

          {parsed.error ? <Alert tone="critical" title="This CSV could not be read to the end" description={parsed.error.message} /> : null}

          <div className="nx-csv-step-footer">
            <div className="nx-csv-parse-status">
              {parsed.headers.length > 0 ? (
                <>
                  <Badge tone="good" pill>
                    {parsed.headers.length} columns
                  </Badge>
                  <Badge tone={parsed.rows.length > 0 ? 'accent' : 'warning'} pill>
                    {parsed.rows.length} {parsed.rows.length === 1 ? 'data row' : 'data rows'}
                  </Badge>
                  {parsed.delimiter !== ',' ? (
                    <Badge tone="neutral" pill>
                      {delimiterNames[parsed.delimiter]}-separated
                    </Badge>
                  ) : null}
                </>
              ) : (
                <span className="nx-csv-muted-note">Paste or upload CSV rows with a header line to continue.</span>
              )}
            </div>

            <Button
              variant="primary"
              trailingIcon={<Icon name="arrow-right" size={14} weight="bold" />}
              disabled={parsed.headers.length === 0 || parsed.rows.length === 0 || parsed.error !== undefined}
              onClick={proceedToMapping}
            >
              Map columns
            </Button>
          </div>
        </div>
      )}

      {/* STEP 2: COLUMN MAPPING */}
      {step === 1 && (
        <div className="nx-csv-step">
          <div className="nx-csv-source-toolbar">
            <div className="nx-csv-source-copy">
              <h3 className="nx-csv-step-title">Map CSV columns to target schema</h3>
              <p className="nx-csv-step-desc">
                Columns were auto-matched by header similarity. Ensure all required schema fields are mapped before running dry-run
                validation.
              </p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              leadingIcon={<Icon name="arrows-left-right" size={14} />}
              onClick={() => setMapping(autoMatchColumns(parsed.headers, schemaFields))}
            >
              Auto-Match
            </Button>
          </div>

          {(uploadedFileName || workbookSheets.length > 1) && (
            <div className="nx-csv-schema-bar">
              <div className="nx-csv-schema-summary">
                <span className="nx-csv-schema-label">
                  {uploadedFileName ?? 'Imported data'} · {parsed.rows.length} {parsed.rows.length === 1 ? 'row' : 'rows'}
                </span>
                {workbookSheets.length > 1 && (
                  <div className="nx-csv-sheet-bar">
                    <Badge tone="neutral" pill>
                      {workbookSheets.length} sheets
                    </Badge>
                    <Select<string>
                      size="sm"
                      ariaLabel="Select worksheet"
                      options={sheetSelectOptions}
                      value={String(selectedSheetIndex)}
                      onValueChange={(next) => {
                        if (next === null) return;
                        const idx = Number(next);
                        const sheet = workbookSheets[idx];
                        if (!sheet) return;
                        setSelectedSheetIndex(idx);
                        setCsvText(sheet.csv);
                        setCommittedResult(null);
                        setStagedPlan(null);
                      }}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Schema Field Coverage Bar */}
          <div className="nx-csv-schema-bar">
            <div className="nx-csv-schema-summary">
              <span className="nx-csv-schema-label">Target schema fields</span>
              <span className="nx-csv-schema-tally">
                {requiredFields.length - unmappedRequiredFields.length} of {requiredFields.length} required mapped
              </span>
            </div>
            <div className="nx-csv-schema-pills">
              {schemaFields.map((field) => {
                const mappedCount = mappedFieldToCols.get(field.key)?.length ?? 0;
                const isMapped = mappedCount === 1;
                const isDuplicate = mappedCount > 1;
                const tone = isDuplicate ? 'critical' : isMapped ? 'good' : field.required ? 'warning' : 'neutral';

                return (
                  <Badge
                    key={field.key}
                    tone={tone}
                    icon={
                      isMapped ? (
                        <Icon name="check" size={11} weight="bold" />
                      ) : field.required ? (
                        <Icon name="warning" size={11} weight="bold" />
                      ) : undefined
                    }
                  >
                    {field.label}
                    {field.required ? ' *' : ''}
                  </Badge>
                );
              })}
            </div>
          </div>

          {duplicateMappedFields.length > 0 && (
            <Alert
              tone="critical"
              title="Duplicate column mapping"
              description={`Each target field can only be mapped once: ${duplicateMappedFields.map((f) => f.label).join(', ')}.`}
            />
          )}

          {/* Column Mapping Rows */}
          <div className="nx-csv-mapping-table-wrap">
            <table className="nx-csv-mapping-table">
              <thead>
                <tr>
                  <th>CSV Header</th>
                  <th>Sample values</th>
                  <th aria-hidden="true" />
                  <th>Target schema field</th>
                </tr>
              </thead>
              <tbody>
                {parsed.headers.map((header, colIdx) => {
                  const selectedTarget = mapping[colIdx] ?? IGNORE_VALUE;
                  const isIgnored = selectedTarget === IGNORE_VALUE;
                  const sampleVals = parsed.rows
                    .slice(0, 2)
                    .map((r) => r[colIdx])
                    .filter(Boolean);
                  const matchedSchema = schemaFields.find((f) => f.key === selectedTarget);

                  return (
                    <tr key={`${header}-${colIdx}`} data-ignored={isIgnored ? '' : undefined}>
                      <td>
                        <div className="nx-csv-col-name">
                          <span className="nx-csv-col-index">#{colIdx + 1}</span>
                          <span>{header}</span>
                        </div>
                      </td>
                      <td>
                        <div className="nx-csv-samples">
                          {sampleVals.length > 0 ? (
                            sampleVals.map((sv, sIdx) => <Code key={sIdx}>{sv}</Code>)
                          ) : (
                            <span className="nx-csv-muted-note">Empty</span>
                          )}
                        </div>
                      </td>
                      <td className="nx-csv-map-arrow" aria-hidden="true">
                        <Icon name="arrow-right" size={14} />
                      </td>
                      <td className="nx-csv-map-select-cell">
                        <div className="nx-csv-map-select-row">
                          <Select<string>
                            size="sm"
                            ariaLabel={`Target schema field for ${header}`}
                            options={selectOptions}
                            value={selectedTarget}
                            onValueChange={(next) => {
                              if (next !== null) {
                                setMapping((prev) => ({
                                  ...prev,
                                  [colIdx]: next,
                                }));
                              }
                            }}
                          />
                          {matchedSchema && (
                            <Badge tone="good" pill icon={<Icon name="check" size={11} weight="bold" />}>
                              {matchedSchema.type ?? 'string'}
                            </Badge>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="nx-csv-step-footer">
            <Button variant="secondary" leadingIcon={<Icon name="arrow-left" size={14} weight="bold" />} onClick={() => setStep(0)}>
              Back
            </Button>

            <div className="nx-csv-footer-end">
              {unmappedRequiredFields.length > 0 && (
                <span className="nx-csv-unmapped-hint">Missing required: {unmappedRequiredFields.map((f) => f.label).join(', ')}</span>
              )}
              <Button
                variant="primary"
                trailingIcon={<Icon name="arrow-right" size={14} weight="bold" />}
                disabled={!canAdvanceFromMapping}
                onClick={() => setStep(2)}
              >
                Run dry-run validation
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* STEP 3: DRY-RUN VALIDATION & COMMIT */}
      {step === 2 && (
        <div className="nx-csv-step">
          {committedResult ? (
            <EmptyState
              icon={<Icon name="check-circle" size={28} weight="bold" />}
              title={
                <>
                  Import committed — {committedResult.records.length} {committedResult.records.length === 1 ? 'record' : 'records'} imported
                </>
              }
              body={
                committedResult.skippedCount > 0
                  ? `${committedResult.validCount} clean rows committed and ${committedResult.skippedCount} rows with validation issues were skipped.`
                  : `All ${committedResult.records.length} rows passed dry-run checks and were committed cleanly.`
              }
              action={
                <Button variant="secondary" onClick={resetWizard}>
                  Import another CSV
                </Button>
              }
            />
          ) : (
            <>
              {/* Dry-Run Summary Strip */}
              <div className="nx-csv-dryrun-stats">
                <div className="nx-csv-stat-pill" data-tone="neutral">
                  <span className="nx-csv-stat-label">Total rows</span>
                  <span className="nx-csv-stat-val">{validatedRows.length}</span>
                </div>
                <div className="nx-csv-stat-pill" data-tone="good">
                  <span className="nx-csv-stat-label">Valid rows</span>
                  <span className="nx-csv-stat-val">{validRows.length}</span>
                </div>
                <div className="nx-csv-stat-pill" data-tone={issueRows.length > 0 ? 'warning' : 'neutral'}>
                  <span className="nx-csv-stat-label">Warnings / type mismatches</span>
                  <span className="nx-csv-stat-val">
                    {issueRows.length} {totalCellIssues > 0 ? `(${totalCellIssues} ${totalCellIssues === 1 ? 'cell' : 'cells'})` : ''}
                  </span>
                </div>
              </div>

              {/* Filter & Skip Controls */}
              <div className="nx-csv-dryrun-controls">
                <div className="nx-csv-filter-tabs">
                  <Button size="xs" variant={!showIssuesOnly ? 'secondary' : 'ghost'} onClick={() => setShowIssuesOnly(false)}>
                    All rows ({validatedRows.length})
                  </Button>
                  <Button
                    size="xs"
                    variant={showIssuesOnly ? 'secondary' : 'ghost'}
                    disabled={issueRows.length === 0}
                    onClick={() => setShowIssuesOnly(true)}
                  >
                    Issues only ({issueRows.length})
                  </Button>
                </div>

                {issueRows.length > 0 && (
                  <Checkbox
                    size="sm"
                    checked={skipInvalidRows}
                    onCheckedChange={(checked) => setSkipInvalidRows(Boolean(checked))}
                    label={`Skip ${issueRows.length} ${issueRows.length === 1 ? 'row' : 'rows'} with issues on commit`}
                  />
                )}
              </div>

              {stageError ? <Alert tone="critical" title="Import plan error" description={stageError} /> : null}

              {/* Preview Table Highlighting Invalid / Warning Cells */}
              <div className="nx-csv-preview-wrap">
                <table className="nx-csv-preview-table">
                  <thead>
                    <tr>
                      <th>Row</th>
                      <th>Status</th>
                      {activeMappedSchemaFields.map((field) => (
                        <th key={field.key}>
                          <span>{field.label}</span>
                          <span className="nx-csv-th-type">{field.type ?? 'string'}</span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {displayedPreviewRows.map((row) => {
                      const issueList = Object.values(row.issues);
                      const hasCritical = issueList.some((iss) => iss.severity === 'critical');
                      const planned = plannedByRow.get(row.rowNumber);
                      const extRef =
                        planned?.externalRef ??
                        (externalRefField && row.displayValues[externalRefField] ? row.displayValues[externalRefField] : undefined);

                      return (
                        <tr key={row.rowNumber} data-invalid={!row.valid ? '' : undefined} data-plan-action={planned?.action}>
                          <td className="nx-csv-row-num">
                            <span>#{row.rowNumber}</span>
                            {extRef ? (
                              <span className="nx-csv-ext-ref" data-external-ref={extRef}>
                                <Badge tone="info">{extRef}</Badge>
                              </span>
                            ) : null}
                          </td>
                          <td>
                            <div className="nx-csv-status-cell">
                              {planned ? (
                                <Badge
                                  tone={
                                    planned.action === 'error'
                                      ? 'critical'
                                      : planned.action === 'skip'
                                        ? 'warning'
                                        : planned.action === 'update'
                                          ? 'info'
                                          : 'good'
                                  }
                                >
                                  {planned.action === 'create'
                                    ? 'Create'
                                    : planned.action === 'update'
                                      ? 'Update'
                                      : planned.action === 'skip'
                                        ? 'Skip'
                                        : 'Error'}
                                </Badge>
                              ) : row.valid ? (
                                <Badge tone="good" icon={<Icon name="check" size={10.5} weight="bold" />}>
                                  Valid
                                </Badge>
                              ) : hasCritical ? (
                                <Badge tone="critical" icon={<Icon name="warning" size={11} weight="bold" />}>
                                  Type error
                                </Badge>
                              ) : (
                                <Badge tone="warning" icon={<Icon name="warning" size={11} weight="bold" />}>
                                  Warning
                                </Badge>
                              )}
                              {planned?.skipReason ? (
                                <span className="nx-csv-plan-reason" data-reason-kind="skip">
                                  {planned.skipReason}
                                </span>
                              ) : null}
                              {planned?.errorReason ? (
                                <span className="nx-csv-plan-reason" data-reason-kind="error">
                                  {planned.errorReason}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          {activeMappedSchemaFields.map((field) => {
                            const cellIssue = row.issues[field.key];
                            const rawDisplay = row.displayValues[field.key] ?? '';

                            return (
                              <td
                                key={field.key}
                                data-issue={cellIssue?.severity}
                                title={cellIssue?.message}
                                className="nx-csv-preview-cell"
                              >
                                <div className="nx-csv-cell-inner">
                                  <span className="nx-csv-cell-value">
                                    {rawDisplay || <span className="nx-csv-cell-empty">empty</span>}
                                  </span>
                                  {cellIssue && <span className="nx-csv-cell-issue-msg">{cellIssue.message}</span>}
                                </div>
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {matchingPreviewRows.length > displayedPreviewRows.length ? (
                <p className="nx-csv-muted-note">
                  Showing the first {displayedPreviewRows.length} of {matchingPreviewRows.length} rows. Every row is validated and counted
                  above, whether or not it is drawn here.
                </p>
              ) : null}

              <div className="nx-csv-step-footer">
                <Button variant="secondary" leadingIcon={<Icon name="arrow-left" size={14} weight="bold" />} onClick={() => setStep(1)}>
                  Back to Mapping
                </Button>

                {onPlanImport ? (
                  <div className="nx-csv-footer-end">
                    <Button
                      variant={stagedPlan ? 'secondary' : 'primary'}
                      disabled={planBusy || (skipInvalidRows && validRows.length === 0)}
                      onClick={() => void handlePlan()}
                    >
                      {stagedPlan ? replanLabel : planLabel}
                    </Button>
                    {stagedPlan ? (
                      <Button
                        variant="primary"
                        leadingIcon={<Icon name="check" size={14} weight="bold" />}
                        disabled={applyBusy}
                        onClick={() => void handleApplyPlan()}
                      >
                        {applyLabel}
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <Button
                    variant="primary"
                    leadingIcon={<Icon name="check" size={14} weight="bold" />}
                    disabled={skipInvalidRows && validRows.length === 0}
                    onClick={handleCommit}
                  >
                    {commitLabel} ({skipInvalidRows ? validRows.length : validatedRows.length}{' '}
                    {(skipInvalidRows ? validRows.length : validatedRows.length) === 1 ? 'row' : 'rows'})
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
