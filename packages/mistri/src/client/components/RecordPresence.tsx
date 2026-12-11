/**
 * Real-time record presence and soft-lock pill rendered in a record's header
 * when live presence is active.
 *
 * Renders nothing when the reader is alone on the record. When one or more
 * other teammates are present, shows compact initials badges beside an
 * accessible `aria-live="polite"` summary ("Alex is viewing", "Alex is
 * editing", "Alex and 2 others viewing"), softly highlighted when someone is
 * actively editing to help teams avoid concurrent write collisions.
 */
import type { LivePresenceViewer } from '@mistriwork/kit/client/liveState.js';
import { useRecordPresence, type RecordPresenceMode } from '../livePresenceClient.js';
import { say } from '../copy/record/components/RecordPresence.js';
import './RecordPresence.css';

interface RecordPresenceProps {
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
      <span className="record-presence-text">{text}</span>
    </span>
  );
}
