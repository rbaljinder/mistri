/**
 * A decision's suggestion at a record's field (design §7): the answer in muted ink and how sure it was in a word,
 * Accept (quiet) and ⋯ — Change…, Dismiss, Why this?. In the empty mark's place on an empty field, trailing the value
 * on a filled one; the same height either way, so nothing moves when it arrives or goes.
 *
 * Accept and Change… run the answer command as the person, through the one command pipeline (sdk/commands.tsx):
 * their grants, their click. What landed is then told to the server, which reads the record to see whether it was
 * the suggestion or something else. A reader not granted the command sees the suggestion and why, and nothing to press.
 */
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@mistriwork/ui/Button.js';
import { DropItem, DropMenu } from '@mistriwork/ui/DropMenu.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import { api, findTable, state, toast } from '@mistriwork/kit/client/core.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { Value } from '@mistriwork/kit/client/components/Value.js';
import type { ColumnMeta, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { confidenceOf, type DecisionWhy, type FieldSuggestion } from '../../shared/decisionSuggestions.js';
import { commandHandle } from './sdk/commands.js';
import { commandRevision } from './sdk/proposalCommands.js';
import { reviewQuery } from '../commandProposals.js';
import { approveProposal } from '../proposalDecisions.js';
import { openProposal } from './ProposalPanel.js';
import { queryClient } from '@mistriwork/kit/client/components/mount.js';
import { say } from '../copy/record/components/DecisionChip.js';
import './DecisionChip.css';

/* The confidence in words (design: a percent only in "Why this?"), each said by its key so the catalog knows it is. */
const sayConfidence = (probability: number): string =>
  ({ almostCertain: say('almostCertain'), veryLikely: say('veryLikely'), likely: say('likely'), possible: say('possible') })[
    confidenceOf(probability)
  ];

export default function DecisionChip({
  suggestion,
  table,
  recordKey,
  onSettled,
}: {
  suggestion: FieldSuggestion;
  table: string;
  recordKey: Readonly<Record<string, unknown>>;
  /** The suggestion moved on (accepted, corrected, dismissed): the record and its suggestions are asked again. */
  onSettled: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const handle = commandHandle(suggestion.command);
  const confidence = sayConfidence(suggestion.probability);
  const settle = async (action: 'done' | 'dismiss') => {
    try {
      await api('/api/record-decisions/settle', { id: suggestion.id, action });
    } catch {
      toast(say('couldNotSettle'), 'error');
    }
    onSettled();
  };
  /* One press at a time, and one that fails outright (the connection, a part that did not load) is said: it used to end
     the wait and say nothing. */
  const press = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const run = async (how: 'run' | 'open') => {
    const outcome = await handle[how](recordKey, { [suggestion.field]: suggestion.answer });
    if (outcome.status === 'applied') await settle('done');
  };
  /* Accept approves the decision's stored proposal as it stands, so the receipt names it and the field stays marked
     as the decision's, confirmed by the person (proposals.ts). A decision written before proposals were (none stored,
     404), or a command with no record action here, runs as the person's own, as it always did. Change... is the
     person's own answer and runs as theirs; the settle then records it corrected. */
  const accept = async () => {
    if (!suggestion.proposal) return run('run');
    const expectedVersion = await commandRevision(suggestion.command, recordKey);
    if (expectedVersion === undefined) return run('run');
    try {
      await approveProposal(state.activeConnection ?? null, { id: suggestion.proposal, command: suggestion.command, expectedVersion });
    } catch (error) {
      if ((error as { status?: number }).status === 404) return run('run');
      throw error;
    }
    void queryClient.invalidateQueries();
    await settle('done');
  };
  /* Change... opens the decision's stored proposal in the proposal panel, prefilled and editable beside its evidence;
     Approve there sends the corrected input, so the receipt still names the proposal. With none stored (or not in the
     reader's review list), the person's own form opens as it always did. */
  const change = async () => {
    if (!suggestion.proposal) return run('open');
    const connection = state.activeConnection ?? null;
    const review = await queryClient.fetchQuery(reviewQuery(connection)).catch(() => undefined);
    const proposal = review?.proposals.find((each) => each.id === suggestion.proposal && each.state === 'proposed');
    if (!proposal) return run('open');
    const outcome = await openProposal(proposal, connection);
    if (outcome?.status === 'applied') {
      void queryClient.invalidateQueries();
      await settle('done');
    }
  };
  return (
    <span className={`decision-chip${suggestion.filled ? ' decision-chip-trailing' : ''}`}>
      <span className="decision-chip-value" aria-label={say('suggestion', { value: suggestion.label, confidence })}>
        <span aria-hidden="true">{suggestion.label}</span>
        <span className="decision-chip-word" aria-hidden="true">
          {confidence}
        </span>
      </span>
      {handle.granted && (
        <Button variant="ghost" size="sm" className="decision-chip-accept" loading={busy} onClick={() => void press(accept)}>
          {say('accept')}
        </Button>
      )}
      <DropMenu
        className="decision-chip-menu"
        triggerClassName="decision-chip-more"
        triggerLabel={say('more', { value: suggestion.label })}
        triggerTitle={say('more', { value: suggestion.label })}
        label="⋯"
        popupClassName="page-actions-popup"
        align="start"
        finalFocus={more}
      >
        {handle.granted && (
          <DropItem className="page-actions-item" disabled={busy} onClick={() => void press(change)}>
            {say('change')}
          </DropItem>
        )}
        {handle.granted && (
          <DropItem className="page-actions-item" disabled={busy} onClick={() => void press(() => settle('dismiss'))}>
            {say('dismiss')}
          </DropItem>
        )}
        <DropItem className="page-actions-item" onClick={() => setWhy(true)}>
          {say('whyThis')}
        </DropItem>
      </DropMenu>
      {why && <WhyThis suggestion={suggestion} table={table} onClose={() => setWhy(false)} />}
    </span>
  );
}

/** What was asked, of whom, how surely and when: the inputs by name with what this reader may read of them now. No reasoning. */
function WhyThis({ suggestion, table, onClose }: { suggestion: FieldSuggestion; table: string; onClose: () => void }) {
  const asked = useQuery({
    queryKey: ['record-decision-why', suggestion.id],
    queryFn: async () => (await api('/api/record-decisions/why', { id: suggestion.id })) as DecisionWhy,
    staleTime: 60_000,
  });
  const meta = findTable(table) as TableMeta | undefined;
  const column = (name: string): ColumnMeta =>
    meta?.columns.find((each) => each.name === name) ?? ({ name, type: 'TEXT', nullable: true, primaryKey: false } as ColumnMeta);
  const reason = asked.data;
  return (
    <Modal className="decision-why" ariaLabel={say('whyTitle', { value: suggestion.label })} onClose={onClose} fullscreen={false}>
      <h2>{say('whyTitle', { value: suggestion.label })}</h2>
      {!reason ? (
        <p className="note">{say('reading')}</p>
      ) : (
        <dl className="decision-why-facts">
          <div>
            <dt>{say('asked')}</dt>
            <dd>{reason.question}</dd>
          </div>
          <div>
            <dt>{say('inputs')}</dt>
            <dd>
              <dl className="decision-why-inputs">
                {reason.inputs.map((input) => (
                  <div key={input.name}>
                    <dt>{input.label}</dt>
                    <dd>
                      {input.readable ? (
                        <Value col={column(input.name)} value={input.value} tableId={table} compact links={false} />
                      ) : (
                        <span className="decision-why-hidden">{say('notYours')}</span>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </dd>
          </div>
          <div>
            <dt>{say('answeredBy')}</dt>
            <dd>{[reason.provider, reason.model, reason.modelVersion].filter(Boolean).join(' · ')}</dd>
          </div>
          {reason.probability !== null && (
            <div>
              <dt>{say('sure')}</dt>
              <dd>{`${Math.round(reason.probability * 100)}% · ${sayConfidence(reason.probability)}`}</dd>
            </div>
          )}
          <div>
            <dt>{say('when')}</dt>
            <dd>{formatDateTime(reason.at)}</dd>
          </div>
        </dl>
      )}
      <div className="decision-why-actions">
        <Button onClick={onClose}>{say('close')}</Button>
      </div>
    </Modal>
  );
}
