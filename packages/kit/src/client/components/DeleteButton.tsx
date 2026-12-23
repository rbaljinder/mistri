/**
 * Deleting a row, having first said what that would do.
 *
 * The one destructive action here, and the one place the tool has a real
 * advantage: it already counts what points at a row, and the same counts
 * answer "what breaks if this goes" *before* the delete rather than as a
 * constraint violation afterwards. The count alone is not the answer —
 * three rows pointing here means three deleted under `cascade`, three left
 * holding a null under `set null`, a refusal under `restrict` — so the
 * dialog leads with the rule, and a rule the adapter could not determine
 * says so.
 */
import { useState } from 'react';
import { api, state, toast } from '../core.js';
import { recordKey as checkedRecordKey } from '../resourceRequests.js';
import { canDelete } from '../delete.js';
import { captureSessionIdentity, sessionIdentity } from '../sessionIdentity.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { HttpRecordKey } from '@mistriwork/engine/shared/resourceHttp.js';
import { hostCurrent, type DeleteButtonHost, type Report } from './deleteHost.js';
import { onDemand } from './onDemand.js';
import { say } from '../copy/record/components/DeleteButton.js';

export type { DeleteButtonHost, DeleteState } from './deleteHost.js';

/* What the deletion would do, and the word to go ahead: a chunk of its own, fetched while the server counts what points
   at the row, so it is here by the time there is something to ask. */
const DeleteConfirm = onDemand(() => import('./DeleteConfirm.js'), 'DeleteConfirm', { quiet: true });

interface DeleteProps {
  table: TableMeta;
  recordKey: Record<string, unknown>;
  label: string;
  host?: DeleteButtonHost;
}

/**
 * Delete for one record, for a host that draws the trigger itself. A menu
 * item unmounts when its menu closes, so the confirmation lives with the
 * host (`dialog`), not with the item that opened it.
 */
export function useDelete({ table, recordKey, label, host }: DeleteProps) {
  const [report, setReport] = useState<{ data: Report; key: HttpRecordKey; host?: DeleteButtonHost } | null>(null);
  const [blocked, setBlocked] = useState(false);
  const available = canDelete(table);
  const ask = async () => {
    if (blocked || !hostCurrent(host)) return;
    const identity = captureSessionIdentity();
    const connection = state.activeConnection;
    const route = location.href;
    const current = () =>
      identity === sessionIdentity() && connection === state.activeConnection && route === location.href && hostCurrent(host);
    try {
      const key = checkedRecordKey(recordKey);
      const arriving = DeleteConfirm.ready();
      const result: Report = await api('/api/delete', { table: table.id, key });
      if (!current()) return;
      if (result.deleted !== false || result.errors?.length || !Array.isArray(result.impact)) {
        toast(result.errors?.[0]?.message ?? say('theDeletionPreviewIsUnavailable'), 'error');
        return;
      }
      await arriving;
      if (current()) setReport({ data: result, key, host });
    } catch (err) {
      if (current()) toast((err as Error).message, 'error');
    }
  };
  const dialog = report ? (
    <DeleteConfirm
      table={table}
      recordKey={report.key}
      label={label}
      report={report.data}
      host={report.host}
      setBlocked={setBlocked}
      onClose={() => setReport(null)}
    />
  ) : null;
  return { available, blocked, ask: () => void ask(), dialog };
}

export function DeleteButton(props: DeleteProps) {
  const { available, blocked, ask, dialog } = useDelete(props);
  if (!available) return null;
  return (
    <>
      <button
        type="button"
        className="ghost record-delete"
        disabled={blocked}
        title={say('deleteThisRow', { name: props.table.name })}
        onClick={ask}
      >
        {say('common.delete')}
      </button>
      {dialog}
    </>
  );
}
