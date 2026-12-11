/**
 * Pure 3-way field-level merge model for optimistic concurrency conflict resolution.
 *
 * Classifies every changed column between the loaded `base` row, the user's
 * pending `yours` edits, and the latest saved `theirs` row on the server:
 *   - `auto_theirs`: only the server changed this column (preserved safely)
 *   - `auto_yours`: only you changed this column (applied safely)
 *   - `conflict`: both you and the server changed this column to different values
 *
 * Builds the merged retry payload (`values`, `expected`, `resolved`) from
 * per-field `'yours' | 'theirs'` choices so the retry `/api/update` applies
 * cleanly against the latest server row and version token.
 */
import type { RecordConflictResolution } from '@mistriwork/kit/client/shellMode.js';

type RecordFieldDiffKind = 'auto_theirs' | 'auto_yours' | 'conflict';
export type ConflictResolutionChoice = 'yours' | 'theirs';

interface RecordFieldDiff {
  readonly field: string;
  readonly label: string;
  readonly kind: RecordFieldDiffKind;
  readonly base: unknown;
  readonly yours: unknown;
  readonly theirs: unknown;
}

interface RecordFieldDiffResult {
  readonly diffs: readonly RecordFieldDiff[];
  readonly conflicts: readonly RecordFieldDiff[];
  readonly autoYours: readonly RecordFieldDiff[];
  readonly autoTheirs: readonly RecordFieldDiff[];
  readonly hasConflicts: boolean;
  readonly hasServerChanges: boolean;
}

interface ComputeRecordFieldDiffsOptions {
  /** Column names excluded from field-level diffing (for example an optimistic concurrency `version` column). */
  readonly ignoreFields?: readonly string[];
}

interface BuildMergedRecordPayloadOptions {
  /** Latest server row, used to read optimistic concurrency tokens such as `version`. */
  readonly theirs?: Readonly<Record<string, unknown>>;
  /** Optional optimistic concurrency version column name (e.g. `'version'`). */
  readonly versionColumn?: string;
  /** Optional explicit latest version value when not present on `theirs`. */
  readonly latestVersion?: unknown;
  /**
   * When true and `versionColumn` holds a safe integer on `theirs`/`latestVersion`,
   * increment `versionColumn` in `values` and guard the prior value in `expected`
   * so both `values` and `expected` satisfy Mistri's `expectedCovers` contract.
   */
  readonly incrementVersion?: boolean;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/** Compare two record field values using the same null/stringified-scalar semantics as Mistri staging. */
export function conflictValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'object' || typeof b === 'object') {
    if (typeof a !== 'object' || typeof b !== 'object') return false;
    return stableJson(a) === stableJson(b);
  }
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  return String(a) === String(b);
}

/** Format a scalar or structured field value for conflict display. */
export function formatConflictValue(value: unknown, emptyLabel: string): string {
  if (value === null || value === undefined || value === '') return emptyLabel;
  if (typeof value === 'object') return stableJson(value);
  return String(value);
}

/**
 * Compute 3-way field-level diffs between `base` (loaded row), `yours` (pending draft),
 * and `theirs` (latest server row).
 */
export function computeRecordFieldDiffs(
  base: Readonly<Record<string, unknown>>,
  yours: Readonly<Record<string, unknown>>,
  theirs: Readonly<Record<string, unknown>>,
  fieldLabels: Readonly<Record<string, string>> = {},
  options: ComputeRecordFieldDiffsOptions = {},
): RecordFieldDiffResult {
  const ignored = new Set(options.ignoreFields ?? []);
  const orderedFields: string[] = [];
  const seen = new Set<string>();
  const addKeys = (source: Readonly<Record<string, unknown>>) => {
    for (const key of Object.keys(source)) {
      if (ignored.has(key) || seen.has(key)) continue;
      seen.add(key);
      orderedFields.push(key);
    }
  };
  addKeys(yours);
  addKeys(theirs);
  addKeys(base);

  const diffs: RecordFieldDiff[] = [];
  const conflicts: RecordFieldDiff[] = [];
  const autoYours: RecordFieldDiff[] = [];
  const autoTheirs: RecordFieldDiff[] = [];

  for (const field of orderedFields) {
    const baseVal = Object.hasOwn(base, field) ? base[field] : undefined;
    const yourVal = Object.hasOwn(yours, field) ? yours[field] : baseVal;
    const theirVal = Object.hasOwn(theirs, field) ? theirs[field] : baseVal;

    const youChanged = !conflictValuesEqual(yourVal, baseVal);
    const theyChanged = !conflictValuesEqual(theirVal, baseVal);
    if (!youChanged && !theyChanged) continue;

    // Both sides independently changed this field to the exact same value: no conflict and no write needed.
    if (youChanged && theyChanged && conflictValuesEqual(yourVal, theirVal)) continue;

    const kind: RecordFieldDiffKind = youChanged && theyChanged ? 'conflict' : youChanged ? 'auto_yours' : 'auto_theirs';
    const entry: RecordFieldDiff = {
      field,
      label: fieldLabels[field] ?? field,
      kind,
      base: baseVal,
      yours: yourVal,
      theirs: theirVal,
    };
    diffs.push(entry);
    if (kind === 'conflict') conflicts.push(entry);
    else if (kind === 'auto_yours') autoYours.push(entry);
    else autoTheirs.push(entry);
  }

  return {
    diffs,
    conflicts,
    autoYours,
    autoTheirs,
    hasConflicts: conflicts.length > 0,
    hasServerChanges: conflicts.length > 0 || autoTheirs.length > 0,
  };
}

/**
 * Build the merged retry update payload from 3-way diffs and the reader's per-conflict choices.
 *
 * - Every `auto_yours` field is included in `values` and guarded against `theirs` in `expected`.
 * - Every `conflict` field with choice `'yours'` is included in `values` and guarded against `theirs` in `expected`.
 * - Every `conflict` field with choice `'theirs'` keeps the latest server value (included in `resolved`, omitted from `values`).
 * - Every `auto_theirs` field is preserved from the server (included in `resolved`, omitted from `values`).
 * - `expected` always matches the exact columns written in `values` (Mistri's `expectedCovers` contract).
 */
export function buildMergedRecordPayload(
  diffResult: RecordFieldDiffResult,
  choices: Readonly<Record<string, ConflictResolutionChoice>>,
  options: BuildMergedRecordPayloadOptions = {},
): RecordConflictResolution {
  const values: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  const resolved: Record<string, unknown> = {};

  for (const diff of diffResult.autoYours) {
    values[diff.field] = diff.yours;
    expected[diff.field] = diff.theirs === undefined ? null : diff.theirs;
    resolved[diff.field] = diff.yours;
  }

  for (const diff of diffResult.autoTheirs) {
    resolved[diff.field] = diff.theirs;
  }

  for (const diff of diffResult.conflicts) {
    const choice: ConflictResolutionChoice = choices[diff.field] === 'theirs' ? 'theirs' : 'yours';
    if (choice === 'yours') {
      values[diff.field] = diff.yours;
      expected[diff.field] = diff.theirs === undefined ? null : diff.theirs;
      resolved[diff.field] = diff.yours;
    } else {
      resolved[diff.field] = diff.theirs;
    }
  }

  const hasChangesToSave = Object.keys(values).length > 0;
  if (hasChangesToSave && options.incrementVersion && options.versionColumn) {
    const latestVersion =
      options.latestVersion !== undefined
        ? options.latestVersion
        : options.theirs && Object.hasOwn(options.theirs, options.versionColumn)
          ? options.theirs[options.versionColumn]
          : undefined;
    if (typeof latestVersion === 'number' && Number.isSafeInteger(latestVersion)) {
      values[options.versionColumn] = latestVersion + 1;
      expected[options.versionColumn] = latestVersion;
    }
  }

  return {
    values,
    expected,
    resolved,
    hasChangesToSave,
  };
}
