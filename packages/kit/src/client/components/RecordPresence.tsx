/**
 * Real-time record presence and soft-lock pill rendered in a record's header
 * when live presence is active.
 *
 * Exported from `@mistriwork/kit/client/components/RecordPresence.js` so both
 * Mistri Apps and the `tablewalk` Workbench (behind `--auth-proxy-header`)
 * share live "who is editing this row" soft-locks out of the box.
 */
import { liveKeyText, useRecordPresenceViewers, type LivePresenceViewer } from '../liveState.js';
import { useRecordPresence, type RecordPresenceMode } from '../livePresenceClient.js';
import { say } from '../copy/record/components/RecordPresence.js';
import './RecordPresence.css';

export interface RecordPresenceProps {
  /** Logical table id of the open record. */
  readonly table: string;
  /** Primary key object of the open record. */
  readonly recordKey: Readonly<Record<string, unknown>>;
  /** Current viewer's mode on this record (`'viewing'` by default, `'editing'` when a draft is active). */
  readonly mode?: RecordPresenceMode;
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

export function RecordPresence({ table, recordKey, mode = 'viewing', connection, viewers }: RecordPresenceProps) {
  const liveViewers = useRecordPresence({
    table,
    recordKey,
    mode,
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
  const text =
    editors.length === 1
      ? say('softLockOne', { name: lead.displayName })
      : say('softLockMany', { name: lead.displayName, others: say('others', { count: editors.length - 1 }) });
  return (
    <div className="record-soft-lock" role="status" aria-live="polite" data-soft-lock="active">
      <span className="record-soft-lock-dot" aria-hidden="true" />
      <span className="record-soft-lock-text">{text}</span>
    </div>
  );
}
