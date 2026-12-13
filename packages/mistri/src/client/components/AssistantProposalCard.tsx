/**
 * Proposal confirmation cards, Ask query evidence readouts, and client helpers for `AssistantPanel`.
 */
import { createElement, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AppAction, AppCommandAction } from '../../shared/app.js';
import type { AppPayloadApp } from '../../shared/appPayload.js';
import { shown } from '@mistriwork/kit/client/addressMount.js';
import { activeApp } from '../appState.js';
import { api, columnLabel, findTable, humanName, state } from '@mistriwork/kit/client/core.js';
import { approveProposal, dismissProposal } from '../proposalDecisions.js';
import { commandRevision } from './sdk/proposalCommands.js';
import { formProps } from '@mistriwork/kit/client/insert.js';
import { formShownFields } from '@mistriwork/engine/shared/form.js';
import { ownedBy } from '@mistriwork/kit/client/requestIdentity.js';
import { recordKey as checkedRecordKey } from '@mistriwork/kit/client/resourceRequests.js';
import { updateAttempts } from '@mistriwork/kit/client/updateAttempts.js';
import type { CommandOperation } from '../commandState.js';
import { inside, type PanelItem, type Proposal, type ProposalOutcome } from './assistantStream.js';
import { Button } from '@mistriwork/ui/Button.js';
import { EvidenceItem } from './EvidenceList.js';
import { executeExternalProposal } from './assistantRequest.js';
import { mount, unmount } from '@mistriwork/kit/client/components/mount.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import { proposalStateWord } from '../proposalWords.js';
import { say } from '../copy/shell/components/AssistantProposalCard.js';
import { navFollow, portalRoot } from '@mistriwork/kit/client/shellHost.js';
import { Link } from './AssistantPanelBlocks.js';

const CommandForm = onDemand(() => import('./CommandForm.js'), 'CommandForm');
const NewRecordDialog = onDemand(() => import('@mistriwork/kit/client/components/NewRecord.js'), 'NewRecordDialog');
const phone = () => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches;
/** An address inside the App, followed without a reload: the shell's own navigation listener paints it. */
export function follow(address: string): void {
  navFollow(shown(address));
}

/* A settled card says the one vocabulary every proposal does (proposalWords.ts): its action's verb in the past tense
   ("Started" for Start working, a set as much as a command), Dismissed, or Failed with the reason; a New form's label
   names a thing, not a verb, and says Done. A reloaded conversation reads the stored proposal's outcome
   (assistantTurn.ts `itemsOf`), so it says the same and offers no buttons. */
const outcomeWords = (outcome: ProposalOutcome, proposal: Proposal) =>
  outcome.status === 'done'
    ? proposalStateWord('done', proposal.kind === 'new' ? undefined : proposal.label)
    : outcome.status === 'declined'
      ? proposalStateWord('dismissed', undefined)
      : outcome.detail
        ? say('failed', { detail: outcome.detail })
        : proposalStateWord('failed', undefined);

interface CardProps {
  proposal: Proposal;
  outcome?: ProposalOutcome;
  live: boolean;
  onResolve: (outcome: ProposalOutcome) => void;
  onFollow: (address: string) => void;
}

/** A proposed change: what, to which record, and why — and nothing done until Confirm. */
export function ProposalCard({ proposal, outcome, live, onResolve, onFollow }: CardProps) {
  const app = activeApp() as AppPayloadApp | null;
  const action = (app?.resources[proposal.resource]?.actions as AppAction[] | undefined)?.find((each) => each.id === proposal.action);
  const reasonColumn =
    action && !action.command && typeof (action as { reason?: unknown }).reason === 'string'
      ? (action as { reason: string }).reason
      : undefined;
  const [reason, setReason] = useState(() =>
    reasonColumn && typeof proposal.values[reasonColumn] === 'string' ? String(proposal.values[reasonColumn]) : '',
  );
  const [busy, setBusy] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const queryClient = useQueryClient();
  const settled = (result: ProposalOutcome) => {
    setBusy(false);
    if (result.status === 'done') void queryClient.invalidateQueries();
    onResolve(result);
  };

  const confirmSet = async () => {
    if (proposal.kind === 'external') {
      setBusy(true);
      settled(await executeExternalProposal(app?.id, proposal.action, proposal.values));
      return;
    }
    if (!action || action.command || !proposal.key) return settled({ status: 'failed', detail: say('failedPlain') });
    const values = {
      ...(action as { set: Record<string, string | number | boolean | null> }).set,
      ...(reasonColumn ? { [reasonColumn]: reason.trim() } : {}),
    };
    const owner = { connection: state.activeConnection ?? null, table: proposal.resource, key: { ...proposal.key } };
    setBusy(true);
    try {
      const key = checkedRecordKey(owner.key);
      const result = await updateAttempts.run(owner, values, () =>
        api('/api/update', { ...ownedBy(owner.connection), table: owner.table, key, values }),
      );
      settled(result.kind === 'applied' ? { status: 'done' } : { status: 'failed', detail: result.message });
    } catch (error) {
      settled({ status: 'failed', detail: error instanceof Error ? error.message : undefined });
    }
  };

  const confirmNew = () => {
    const table = findTable(proposal.resource);
    if (!table) return settled({ status: 'failed', detail: say('failedPlain') });
    const view = Object.values(app?.views ?? {}).find(
      (each) => (each as { table?: string; form?: unknown }).table === proposal.resource && (each as { form?: unknown }).form,
    ) as { form?: { defaults?: Record<string, unknown> } } | undefined;
    /* A proposal fills only the fields the form shows. Its values ride in as defaults, and a default for a column the
       form does not show is still written (insertValues): one the model named outside the form would be written
       unseen. The server refuses those (assistantTools.ts propose); this holds for a proposal that predates it. */
    const asked = new Set(
      formShownFields(view?.form as never) ?? table.columns.filter((column) => !column.primaryKey).map((column) => column.name),
    );
    const proposed = Object.fromEntries(Object.entries(proposal.values).filter(([name]) => asked.has(name)));
    const form = { ...(view?.form ?? {}), defaults: { ...(view?.form?.defaults ?? {}), ...proposed } };
    const host = document.createElement('div');
    host.className = 'insert-host';
    portalRoot().append(host);
    let added = false;
    setBusy(true);
    const close = () => {
      unmount(host);
      host.remove();
      // The form closes before it reports what it added; a close with nothing added is the person stepping back.
      queueMicrotask(() => {
        if (!added) setBusy(false);
      });
    };
    mount(
      host,
      createElement(
        NewRecordDialog,
        formProps(
          table,
          form as never,
          host,
          close,
          () => {
            added = true;
            settled({ status: 'done' });
          },
          { app: true },
        ),
      ),
    );
  };

  /* A command kept for review is the stored proposal: Confirm approves it as the person, on the record as it is now, so
     the receipt names the proposal (proposals.ts); Decline dismisses it. Either is the queue's own verb. */
  const confirmReview = async () => {
    const review = proposal.review;
    const stored = action?.command ? (action as AppCommandAction) : undefined;
    if (!review || !stored || !proposal.key) return settled({ status: 'failed', detail: say('failedPlain') });
    setBusy(true);
    try {
      const expectedVersion = await commandRevision(stored.command.id, { ...proposal.key });
      if (expectedVersion === undefined) return settled({ status: 'failed', detail: say('failedPlain') });
      await approveProposal(state.activeConnection ?? null, { id: review, command: stored.command.id, expectedVersion });
      settled({ status: 'done' });
    } catch (error) {
      settled({ status: 'failed', detail: error instanceof Error ? error.message : undefined });
    }
  };
  const declineReview = async () => {
    const review = proposal.review;
    const stored = action?.command ? (action as AppCommandAction) : undefined;
    if (!review || !stored) return settled({ status: 'declined' });
    setBusy(true);
    try {
      await dismissProposal(state.activeConnection ?? null, { id: review, command: stored.command.id });
      settled({ status: 'declined' });
    } catch (error) {
      settled({ status: 'failed', detail: error instanceof Error ? error.message : undefined });
    }
  };

  const confirm = () => {
    if (proposal.review) void confirmReview();
    else if (proposal.kind === 'set' || proposal.kind === 'external') void confirmSet();
    else if (proposal.kind === 'command') setCommandOpen(true);
    else confirmNew();
  };
  const command = action?.command ? (action as AppCommandAction) : undefined;
  const values = Object.entries(proposal.values).filter(([name]) => name !== reasonColumn);
  return (
    <section className={`assistant-proposal${outcome ? ` assistant-proposal-${outcome.status}` : ''}`} aria-label={say('proposedChange')}>
      <div className="assistant-proposal-head">
        <span className="assistant-proposal-verb">
          {proposal.kind === 'new'
            ? say('newRecord', { resource: findTable(proposal.resource)?.name ?? proposal.resource })
            : proposal.label}
        </span>
        {proposal.record &&
          (proposal.address && inside(proposal.address) ? (
            <Link to={proposal.address} onFollow={onFollow}>
              {proposal.record}
            </Link>
          ) : (
            <span>{proposal.record}</span>
          ))}
      </div>
      {proposal.why && <p className="assistant-proposal-why">{proposal.why}</p>}
      {values.length > 0 && (
        <dl className="assistant-proposal-values">
          {values.map(([name, value]) => (
            <div key={name}>
              <dt>{columnLabel(proposal.resource, name) ?? humanName(name)}</dt>
              <dd>
                <Value
                  col={findTable(proposal.resource)?.columns.find((column) => column.name === name)}
                  value={value}
                  tableId={proposal.resource}
                  compact
                  links={false}
                />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {outcome ? (
        <p className="assistant-proposal-outcome">{outcomeWords(outcome, proposal)}</p>
      ) : live ? (
        <>
          {reasonColumn && (
            <label className="assistant-proposal-reason">
              <span>{columnLabel(proposal.resource, reasonColumn) ?? say('reason')}</span>
              <textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} disabled={busy} />
            </label>
          )}
          <div className="assistant-proposal-actions">
            <Button variant="primary" onClick={confirm} disabled={busy || (reasonColumn !== undefined && !reason.trim())}>
              {proposal.kind === 'set' || proposal.kind === 'external' ? say('confirm') : say('review')}
            </Button>
            <Button onClick={() => (proposal.review ? void declineReview() : settled({ status: 'declined' }))} disabled={busy}>
              {say('decline')}
            </Button>
          </div>
        </>
      ) : null}
      {commandOpen && command && proposal.key && (
        <CommandForm
          action={command}
          owner={{
            connection: state.activeConnection ?? '',
            target: command.command.target,
            command: command.command.id,
            commandVersion: command.command.version,
            key: { ...proposal.key },
          }}
          label={proposal.record ?? proposal.label}
          initial={proposal.values}
          onDone={() => {}}
          onClose={(operation?: CommandOperation) => {
            setCommandOpen(false);
            if (operation?.phase === 'success') settled({ status: 'done' });
            else if (operation?.phase === 'error') settled({ status: 'failed', detail: operation.message });
          }}
        />
      )}
    </section>
  );
}

/** Whether the screen is a phone's, kept current as it turns or resizes. */
export function usePhone(): boolean {
  const [on, setOn] = useState(phone);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(max-width: 640px)');
    const changed = () => setOn(query.matches);
    query.addEventListener?.('change', changed);
    return () => query.removeEventListener?.('change', changed);
  }, []);
  return on;
}

/* The room's Conversations control on a phone: a pane with its list at the side, drawn here so it rides this chunk. */
export function ListMark() {
  return (
    <svg className="icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="2" y="2.75" width="12" height="10.5" rx="1.5" />
      <path d="M6.25 2.75v10.5" />
    </svg>
  );
}

/** What an Ask read: the line it ran, in the App's query language, and the rows it read there, each opening as its
 * record. The reader's own read, so nothing here is anything they could not have opened themselves. */
export function AskRead({ read }: { read: Extract<PanelItem, { type: 'query' }> }) {
  return (
    <section className="assistant-ask-read" aria-label={say('askRan')}>
      <p className="assistant-ask-query">
        <span className="assistant-ask-ran">{say('askRan')}</span> <code>{read.q}</code>{' '}
        <span className="assistant-ask-total">{say('askRows', { count: read.total })}</span>
      </p>
      {read.evidence.length > 0 && (
        <ul className="proposal-evidence-list assistant-ask-evidence" aria-label={say('askEvidence')}>
          {read.evidence.map((each, index) => (
            <EvidenceItem key={`${each.ref}:${index}`} evidence={{ kind: 'record', ref: each.ref, label: each.label }} />
          ))}
        </ul>
      )}
    </section>
  );
}

export async function fileToBase64(file: File): Promise<string> {
  if (typeof file.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error());
    reader.readAsDataURL(file);
  });
}
