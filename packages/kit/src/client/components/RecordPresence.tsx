/**
 * Real-time record presence and soft-lock pill rendered in a record's header
 * when live presence is active.
 *
 * Exported from `@mistriwork/kit/client/components/RecordPresence.js` so both
 * Mistri Apps and the `tablewalk` Workbench (behind `--auth-proxy-header`)
 * share live "who is editing this row" soft-locks out of the box.
 */
import { Button } from '@mistriwork/ui/Button.js';
import { liveKeyText, useFieldLocks, useRecordPresenceViewers, type LivePresenceViewer } from '../liveState.js';
import { useRecordPresence, type RecordPresenceMode } from '../livePresenceClient.js';
import type { RemoteFieldConflict } from '../../shared/liveRecordMerge.js';
import { say } from '../copy/record/components/RecordPresence.js';
import './RecordPresence.css';

export interface RecordPresenceProps {
  /** Logical table id of the open record. */
  readonly table: string;
  /** Primary key object of the open record. */
  readonly recordKey: Readonly<Record<string, unknown>>;
  /** Current viewer's mode on this record (`'viewing'` by default, `'editing'` when a draft is active). */
  readonly mode?: RecordPresenceMode;
  /** Optional focused column name broadcast as a soft field lock while editing. */
  readonly activeField?: string | null;
  /** Surface where presence is rendered (`'record'` or `'board'`). */
  readonly surface?: 'record' | 'board';
  /** Optional connection/app id override. */
  readonly connection?: string | null;
  /** Optional explicit viewers list (for pure rendering/tests without network calls). */
  readonly viewers?: readonly LivePresenceViewer[];
}

function sortViewers(viewers: readonly LivePresenceViewer[]): LivePresenceViewer[] {
  return [...viewers].sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === 'editing' ? -1 : 1;
    const byName = a.displayName.localeCompare(b.displayName);
    if (byName !== 0) return byName;
    return a.accountId.localeCompare(b.accountId);
  });
}

function presenceSummary(viewers: readonly LivePresenceViewer[]): { text: string; editing: boolean } {
  const lead = viewers[0];
  const anyEditing = viewers.some((viewer) => viewer.mode === 'editing');
  if (viewers.length === 1) {
    return {
      text: lead.mode === 'editing' ? say('editingOne', { name: lead.displayName }) : say('viewingOne', { name: lead.displayName }),
      editing: anyEditing,
    };
  }
  const others = say('others', { count: viewers.length - 1 });
  return {
    text: anyEditing ? say('editingMany', { name: lead.displayName, others }) : say('viewingMany', { name: lead.displayName, others }),
    editing: anyEditing,
  };
}

export function RecordPresence({ table, recordKey, mode = 'viewing', activeField, surface, connection, viewers }: RecordPresenceProps) {
  const liveViewers = useRecordPresence({
    table,
    recordKey,
    mode,
    activeField,
    surface,
    enabled: viewers === undefined,
    connection,
  });
  const active = sortViewers(viewers ?? liveViewers);
  if (!active.length) return null;
  const { text, editing } = presenceSummary(active);
  return (
    <span
      className={`record-presence${editing ? ' is-editing' : ''}`}
      role="status"
      aria-live="polite"
      data-presence-mode={editing ? 'editing' : 'viewing'}
    >
      <span className="record-presence-badges" aria-hidden="true">
        {active.slice(0, 3).map((viewer) => (
          <span
            key={`${viewer.accountId}:${viewer.tabId}`}
            className={`record-presence-badge${viewer.mode === 'editing' ? ' is-editing' : ''}`}
          >
            {viewer.initials}
          </span>
        ))}
      </span>
      <span className="record-presence-dot" aria-hidden="true" />
      <span className="record-presence-text">{text}</span>
    </span>
  );
}

export interface RecordSoftLockBannerProps {
  /** Logical table id of the open record. */
  readonly table: string;
  /** Primary key object of the open record. */
  readonly recordKey: Readonly<Record<string, unknown>>;
  /** Optional explicit viewers list (for pure rendering/tests). */
  readonly viewers?: readonly LivePresenceViewer[];
}

/**
 * Non-blocking soft-lock warning banner displayed while the current user is editing a record
 * that one or more teammates also have open in `'editing'` mode.
 */
export function RecordSoftLockBanner({ table, recordKey, viewers }: RecordSoftLockBannerProps) {
  const liveViewers = useRecordPresenceViewers(table, liveKeyText(recordKey));
  const editors = sortViewers((viewers ?? liveViewers).filter((viewer) => viewer.mode === 'editing'));
  if (!editors.length) return null;
  const lead = editors[0];
  const fields = [...new Set(editors.map((e) => e.activeField).filter((f): f is string => Boolean(f)))];
  const text =
    editors.length === 1
      ? fields.length
        ? say('softLockOneField', { name: lead.displayName, fields: fields.join(', ') })
        : say('softLockOne', { name: lead.displayName })
      : say('softLockMany', { name: lead.displayName, others: say('others', { count: editors.length - 1 }) });
  return (
    <div className="record-soft-lock" role="status" aria-live="polite" data-soft-lock="active">
      <span className="record-soft-lock-dot" aria-hidden="true" />
      <span className="record-soft-lock-text">{text}</span>
    </div>
  );
}

/** Inline soft field-lock pill displayed beside a specific form field another teammate is editing. */
export function RecordFieldLock({
  table,
  recordKey,
  field,
  viewers,
}: {
  readonly table: string;
  readonly recordKey: Readonly<Record<string, unknown>>;
  readonly field: string;
  readonly viewers?: readonly LivePresenceViewer[];
}) {
  const liveLocks = useFieldLocks(table, liveKeyText(recordKey), field);
  const locks = sortViewers(viewers ? viewers.filter((v) => v.mode === 'editing' && v.activeField === field) : liveLocks);
  if (!locks.length) return null;
  const lead = locks[0]!;
  const text =
    locks.length === 1
      ? say('fieldLockOne', { name: lead.displayName })
      : say('fieldLockMany', { name: lead.displayName, others: say('others', { count: locks.length - 1 }) });
  return (
    <span className="record-field-lock" role="status" aria-live="polite" data-field-lock="active" data-field={field}>
      <span className="record-soft-lock-dot" aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}

/**
 * Non-clobbering remote SSE merge notice displayed when a teammate saves while the user edits:
 * cleanly reports auto-applied non-conflicting fields and lets the user keep their draft or take remote values.
 */
export function RemoteMergeBanner({
  appliedFields,
  conflicts,
  onKeepMine,
  onTakeRemote,
}: {
  readonly appliedFields: readonly string[];
  readonly conflicts: readonly RemoteFieldConflict[];
  readonly onKeepMine?: () => void;
  readonly onTakeRemote?: (fields: readonly RemoteFieldConflict[]) => void;
}) {
  if (!appliedFields.length && !conflicts.length) return null;
  const hasConflicts = conflicts.length > 0;
  const fieldNames = (hasConflicts ? conflicts.map((c) => c.field) : appliedFields).join(', ');
  return (
    <div
      className={`record-remote-merge${hasConflicts ? ' is-conflict' : ''}`}
      role="status"
      aria-live="polite"
      data-remote-merge={hasConflicts ? 'conflict' : 'applied'}
    >
      <span className="record-soft-lock-text">
        {hasConflicts ? say('remoteMergeConflict', { fields: fieldNames }) : say('remoteMergeApplied', { fields: fieldNames })}
      </span>
      {hasConflicts && (onKeepMine || onTakeRemote) && (
        <span className="record-remote-merge-actions">
          {onKeepMine && (
            <Button variant="ghost" size="sm" onClick={onKeepMine}>
              {say('keepMine')}
            </Button>
          )}
          {onTakeRemote && (
            <Button variant="secondary" size="sm" onClick={() => onTakeRemote(conflicts)}>
              {say('takeRemote')}
            </Button>
          )}
        </span>
      )}
    </div>
  );
}
