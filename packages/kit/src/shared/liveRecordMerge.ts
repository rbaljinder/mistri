/**
 * Non-clobbering SSE remote record merge for collaborative forms and boards.
 *
 * When another collaborator saves changes to a record while the current user is
 * viewing or editing it, `mergeRemoteRecordUpdate`:
 * - Automatically applies remote field updates that do NOT conflict with the
 *   user's locally edited (`dirty`) fields or currently focused `activeField`.
 * - Preserves the user's active input untouched and reports exact conflicting
 *   fields so the UI can show a soft collision banner without data loss.
 */

export interface RemoteFieldConflict {
  readonly field: string;
  readonly baselineValue: unknown;
  readonly localValue: unknown;
  readonly remoteValue: unknown;
}

export interface RemoteMergeResult {
  /** Next form draft values with non-conflicting remote changes cleanly applied. */
  readonly mergedDraft: Readonly<Record<string, unknown>>;
  /** Updated baseline reflecting the latest committed server row. */
  readonly nextBaseline: Readonly<Record<string, unknown>>;
  /** Fields silently refreshed from the remote SSE update (no local conflict). */
  readonly appliedRemoteFields: readonly string[];
  /** Fields where both local user and remote collaborator changed the value (local kept, banner shown). */
  readonly conflicts: readonly RemoteFieldConflict[];
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Merge a freshly arrived remote record snapshot into a local form draft without
 * clobbering active user input or dirty fields.
 */
export function mergeRemoteRecordUpdate(input: {
  readonly baseline: Readonly<Record<string, unknown>>;
  readonly localDraft: Readonly<Record<string, unknown>>;
  readonly remoteRow: Readonly<Record<string, unknown>>;
  /** Optional field currently focused by the local user (never overwritten mid-keystroke). */
  readonly activeField?: string | null;
}): RemoteMergeResult {
  const keys = new Set([...Object.keys(input.baseline), ...Object.keys(input.localDraft), ...Object.keys(input.remoteRow)]);
  const mergedDraft: Record<string, unknown> = { ...input.localDraft };
  const nextBaseline: Record<string, unknown> = { ...input.baseline, ...input.remoteRow };
  const appliedRemoteFields: string[] = [];
  const conflicts: RemoteFieldConflict[] = [];

  for (const field of [...keys].sort()) {
    const baseVal = input.baseline[field];
    const localVal = Object.hasOwn(input.localDraft, field) ? input.localDraft[field] : baseVal;
    const remoteVal = Object.hasOwn(input.remoteRow, field) ? input.remoteRow[field] : baseVal;

    const remoteChanged = !sameValue(remoteVal, baseVal);
    if (!remoteChanged) continue;

    const localDirty = !sameValue(localVal, baseVal);
    const isFocused = Boolean(input.activeField && input.activeField === field);

    if (isFocused || (localDirty && !sameValue(localVal, remoteVal))) {
      conflicts.push(
        Object.freeze({
          field,
          baselineValue: baseVal,
          localValue: localVal,
          remoteValue: remoteVal,
        }),
      );
      continue;
    }

    mergedDraft[field] = remoteVal;
    appliedRemoteFields.push(field);
  }

  return Object.freeze({
    mergedDraft: Object.freeze(mergedDraft),
    nextBaseline: Object.freeze(nextBaseline),
    appliedRemoteFields: Object.freeze(appliedRemoteFields),
    conflicts: Object.freeze(conflicts),
  });
}
