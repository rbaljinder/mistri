/**
 * What a deletion would do, and the word to go ahead: the dialog DeleteButton.tsx opens once the server has counted what
 * points at the row. A chunk of its own, since most pages are left without deleting anything.
 */
import { useRef } from 'react';
import { Modal, type ModalHandle } from '@mistriwork/ui/Modal.js';
import { Button } from '@mistriwork/ui/Button.js';
import { useMutation } from '@tanstack/react-query';
import { api, go, state, toast } from '../core.js';
import { countsChanged } from './navCounts.js';
import { captureSessionIdentity, sessionIdentity } from '../sessionIdentity.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { HttpRecordKey } from '@mistriwork/engine/shared/resourceHttp.js';
import { shell } from '../shellMode.js';
import { hostCurrent, type DeleteButtonHost, type DeleteState, type Report } from './DeleteButton.js';
import { say } from '../copy/record/components/DeleteConfirm.js';

const UNKNOWN = say('deletionWasNotConfirmed');
const refusedError = (err: { status?: number; outcome?: string }) =>
  err.outcome !== 'unknown' &&
  (err.outcome === 'rejected' ||
    err.outcome === 'not_applied' ||
    (err.outcome === undefined && [400, 401, 403, 404, 409, 422, 501].includes(err.status ?? 0)));

const CONSEQUENCE: Record<string, { tone: string; says: (n: string, t: string) => string }> = {
  cascade: { tone: 'bad', says: (n, t) => say('inWillBeDeleted', { n, t }) },
  'set null': { tone: 'warn', says: (n, t) => say('inWillBeKept', { n, t }) },
  'set default': { tone: 'warn', says: (n, t) => say('inWillBeKeptWithTheReference', { n, t }) },
  restrict: { tone: 'stop', says: (n, t) => say('inWillBlockThisTheDatabase', { n, t }) },
  'no action': { tone: 'stop', says: (n, t) => say('inWillBlockThisTheDatabase', { n, t }) },
};

const rows = (n: number) => say('common.rows2', { count: n });

export function DeleteConfirm({
  table,
  recordKey,
  label,
  report,
  onClose,
  setBlocked,
  host,
}: {
  table: TableMeta;
  recordKey: HttpRecordKey;
  label: string;
  report: Report;
  onClose: () => void;
  setBlocked: (blocked: boolean) => void;
  host?: DeleteButtonHost;
}) {
  const dialog = useRef<ModalHandle>(null);
  const owner = useRef({ identity: captureSessionIdentity(), connection: state.activeConnection, route: location.href }).current;
  const current = () =>
    owner.identity === sessionIdentity() &&
    owner.connection === state.activeConnection &&
    owner.route === location.href &&
    hostCurrent(host);
  const submitted = useRef(false);
  // A presentation failure after dispatch must never reclassify a known result
  // or release a pending/unknown close guard. The host retains its last status.
  const notify = (status: DeleteState) => {
    try {
      host?.onStateChange(status);
    } catch {
      /* presentation only */
    }
  };
  const remove = useMutation({
    mutationFn: async () => {
      if (!current()) throw new Error(say('thisDeletionBelongsToAPrevious'));
      const tracked = shell().mutations.start('delete', owner.identity);
      try {
        const result: Report = await api('/api/delete', { table: table.id, key: recordKey, confirm: true });
        const definite =
          (result.deleted === true && !result.errors?.length && (result.outcome === undefined || result.outcome === 'applied')) ||
          (result.deleted === false && result.outcome === 'rejected');
        if (definite) shell().mutations.settle(tracked);
        else shell().mutations.unknown(tracked);
        return result;
      } catch (error) {
        if (error && typeof error === 'object' && refusedError(error)) shell().mutations.settle(tracked);
        else shell().mutations.unknown(tracked);
        throw error;
      }
    },
    onSuccess: (result: Report) => {
      if (!current()) return;
      if (result.deleted !== true || result.errors?.length || (result.outcome !== undefined && result.outcome !== 'applied')) {
        const rejected = result.deleted === false && result.outcome === 'rejected';
        setBlocked(!rejected);
        notify(rejected ? 'rejected' : 'uncertain');
        if (!rejected) void shell().undo.refresh();
        toast(rejected ? (result.errors?.[0]?.message ?? say('theRowWasNotDeleted')) : UNKNOWN, 'error');
        return;
      }
      void shell().undo.refresh();
      /* The reader is on the list by the time they read this; Undo puts the
         record back into it (the list and its counts refresh, the reader stays). */
      toast(
        say('deleted', { name: table.name, label }),
        'ok',
        shell().undo.toast(result.undoId, () => countsChanged()),
      );
      notify('applied');
      /* Back to the table, not to the record that no longer exists. */
      if (host) {
        if (current())
          try {
            host.onDeleted();
          } catch {
            /* a confirmed deletion is never retried */
          }
      } else go({ kind: 'table', table: table.id, query: table.id, tab: 'rows' }, 'reset');
      // One row fewer on every count of the connection, the menu's included.
      countsChanged();
    },
    onError: (err: Error & { status?: number; outcome?: string }) => {
      if (!current()) return;
      const rejected = refusedError(err);
      setBlocked(!rejected);
      notify(rejected ? 'rejected' : 'uncertain');
      if (!rejected) void shell().undo.refresh();
      toast(rejected ? err.message : UNKNOWN, 'error');
    },
  });
  const impact = report.impact ?? [];
  const blocked = impact.some((i) => i.onDelete === 'restrict' || i.onDelete === 'no action');
  return (
    <Modal className="confirm delete-confirm" ref={dialog} onClose={onClose}>
      <h2>{say('deleteNameLabel', { name: table.name, label })}</h2>
      {impact.length ? (
        <div>
          <p>{say('thisRowIsReferenced')}</p>
          <ul className="delete-impact">
            {impact.map((i, k) => {
              const rule = i.onDelete ? CONSEQUENCE[i.onDelete] : undefined;
              return (
                <li key={k} className={`impact-${rule?.tone ?? 'unknown'}`}>
                  <span className="impact-what">
                    {i.count < 0
                      ? say('couldNotBeCounted', { table: i.table })
                      : rule
                        ? rule.says(rows(i.count), i.table)
                        : say('inThisConstraintsRule', { rows: rows(i.count), table: i.table })}
                  </span>
                  <span className="impact-rule">{i.onDelete ? say('onDeleteRule', { rule: i.onDelete }) : say('ruleUnknown')}</span>
                </li>
              );
            })}
          </ul>
          {impact.some((i) => i.onDelete === 'cascade') && <p className="delete-note">{say('cascadesAreCountedOne')}</p>}
        </div>
      ) : (
        <p>{say('nothingPointsAtThis')}</p>
      )}
      {blocked && <p className="delete-blocked">{say('theDatabaseWillRefuse')}</p>}
      <div className="confirm-actions">
        <Button variant="secondary" onClick={onClose}>
          {say('common.cancel')}
        </Button>
        <Button
          variant="danger"
          onClick={() => {
            if (submitted.current || !current()) return;
            // Fail closed if the host cannot retain the pending operation. This
            // runs before closing the nested confirmation or dispatching a write.
            try {
              host?.onStateChange('pending');
            } catch {
              return;
            }
            if (!current()) return;
            submitted.current = true;
            setBlocked(true);
            onClose();
            remove.mutate();
          }}
        >
          {blocked ? say('tryAnyway') : 'Delete'}
        </Button>
      </div>
    </Modal>
  );
}
