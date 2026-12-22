import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import {
  ProposalReviewList,
  classifyActionError,
  useConfirmedAction,
  type ConfirmedActionError,
  type ConfirmedActionErrorKind,
  type ConfirmedActionHandle,
  type ConfirmedActionMessages,
  type ConfirmedActionOutcome,
  type ConfirmedActionStatus,
  type ProposalItem,
  type ProposalReviewListProps,
  type ProposalReviewWords,
  type ProposalStatus,
  type UseConfirmedActionOptions,
} from '../workspace.js';

afterEach(() => {
  cleanup();
});

const SAMPLE_ITEMS: ProposalItem[] = [
  {
    id: 'p1',
    status: 'pending',
    original: 'Ship on Friday at 5pm',
    replacement: 'Ship on Thursday at 2pm after QA sign-off',
    proposer: 'Ada',
    createdAt: '2026-12-22 09:15',
    anchorLabel: 'Launch schedule',
    summary: 'Move launch window earlier to avoid weekend on-call.',
  },
  {
    id: 'p2',
    status: 'stale',
    original: 'Draft budget: $12,000',
    replacement: 'Approved budget: $14,500',
    proposer: 'Sam',
    createdAt: '2026-12-21 16:40',
    reason: 'The underlying paragraph changed in revision 9.',
  },
  {
    id: 'p3',
    status: 'accepted',
    original: 'Beta rollout',
    replacement: 'Phased rollout',
    proposer: 'Nora',
    createdAt: '2026-12-20 11:00',
    reviewer: 'Liam',
    decidedAt: '2026-12-20 14:22',
    reason: 'Clearer for external stakeholders.',
  },
  {
    id: 'p4',
    status: 'rejected',
    original: 'Keep legacy flag enabled',
    replacement: 'Remove legacy flag immediately',
    proposer: 'Kai',
    createdAt: '2026-12-19 08:30',
    reviewer: 'Liam',
    decidedAt: '2026-12-19 09:10',
    reason: 'Wait until migration finishes.',
  },
];

describe('ProposalReviewList', () => {
  it('groups pending/stale and completed proposals with full attribution, paired diffs, and accessible decision summaries', () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    const onSelect = vi.fn();

    const listProps: ProposalReviewListProps = {
      items: SAMPLE_ITEMS,
      title: 'Document proposals',
      canReview: true,
      activeId: 'p1',
      onAccept,
      onReject,
      onSelect,
      renderAuthor: (name, role) => <span data-role={role}>{name}</span>,
    };

    const { container } = render(<ProposalReviewList {...listProps} />);

    const pendingSection = container.querySelector('[data-group="pending"]')!;
    const completedSection = container.querySelector('[data-group="completed"]')!;
    expect(pendingSection.querySelectorAll('article')).toHaveLength(2);
    expect(completedSection.querySelectorAll('article')).toHaveLength(2);

    // Explicit text status badges (never relying on color alone).
    expect(screen.getByText('Pending')).toBeTruthy();
    expect(screen.getByText('Outdated')).toBeTruthy();
    expect(screen.getByText('Accepted')).toBeTruthy();
    expect(screen.getByText('Rejected')).toBeTruthy();

    // Paired semantic <del> and <ins> diff elements with explicit labels.
    const firstCard = pendingSection.querySelector('article[data-active="true"]')!;
    expect(firstCard.getAttribute('aria-current')).toBe('true');
    expect(firstCard.getAttribute('aria-label')).toContain('Pending: proposed by Ada');
    expect(firstCard.querySelector('del')?.textContent).toBe('Ship on Friday at 5pm');
    expect(firstCard.querySelector('ins')?.textContent).toBe('Ship on Thursday at 2pm after QA sign-off');

    // Completed item includes reviewer and decision timestamp in both visible text and aria-label.
    const acceptedCard = completedSection.querySelector('article[data-status="accepted"]')!;
    expect(acceptedCard.getAttribute('aria-label')).toContain('Accepted: proposed by Nora');
    expect(acceptedCard.getAttribute('aria-label')).toContain('reviewed by Liam, 2026-12-20 14:22');
    expect(acceptedCard.textContent).toContain('Reviewed by');
    expect(acceptedCard.textContent).toContain('Liam');

    // Anchor jump button selects the proposal.
    fireEvent.click(screen.getByRole('button', { name: 'Launch schedule' }));
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_ITEMS[0]);

    // Accept / Reject only render for pending items (not stale, accepted, or rejected).
    const acceptButtons = screen.getAllByRole('button', { name: 'Accept' });
    const rejectButtons = screen.getAllByRole('button', { name: 'Reject' });
    expect(acceptButtons).toHaveLength(1);
    expect(rejectButtons).toHaveLength(1);

    fireEvent.click(acceptButtons[0]);
    fireEvent.click(rejectButtons[0]);
    expect(onAccept).toHaveBeenCalledWith(SAMPLE_ITEMS[0]);
    expect(onReject).toHaveBeenCalledWith(SAMPLE_ITEMS[0]);
  });

  it('hides review actions when canReview is false, supports busy/error states, compact layout, and localized words', () => {
    const words: Partial<ProposalReviewWords> = {
      pendingGroup: 'Awaiting approval',
      accept: 'Approve',
      working: 'Applying…',
      originalLabel: 'Before',
      replacementLabel: 'After',
    };
    const statusCheck: ProposalStatus = 'pending';
    expect(statusCheck).toBe('pending');

    const { rerender, container } = render(
      <ProposalReviewList
        items={[{ ...SAMPLE_ITEMS[0], error: 'Document changed on server (409).' }]}
        canReview={false}
        compact
        words={words}
        onAccept={() => {}}
        onReject={() => {}}
      />,
    );

    expect(container.querySelector('.mw-review.is-compact')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('409');
    expect(screen.getByText('Before')).toBeTruthy();
    expect(screen.getByText('After')).toBeTruthy();

    // Busy item disables review buttons and shows localized working text.
    rerender(
      <ProposalReviewList
        items={[SAMPLE_ITEMS[0]]}
        canReview
        busyIds={new Set(['p1'])}
        words={words}
        onAccept={() => {}}
        onReject={() => {}}
      />,
    );

    const applying = screen.getByRole('button', { name: 'Applying…' }) as HTMLButtonElement;
    expect(applying.disabled).toBe(true);
    expect(applying.getAttribute('aria-busy')).toBe('true');

    // Empty state renders cleanly.
    rerender(<ProposalReviewList items={[]} />);
    expect(screen.getByText('No suggested changes yet.')).toBeTruthy();
  });
});

describe('classifyActionError and useConfirmedAction', () => {
  it('classifies validation, permission, conflict, network, and unknown errors accurately', () => {
    const validation = classifyActionError({ status: 422, message: 'Replacement cannot be empty.' });
    expect(validation).toMatchObject({
      kind: 'validation',
      status: 422,
      recoverable: true,
      retryable: false,
      message: 'Replacement cannot be empty.',
    });

    const permission = classifyActionError({ status: 403, message: 'Reviewer role required.' });
    expect(permission).toMatchObject({
      kind: 'permission',
      status: 403,
      recoverable: false,
      retryable: false,
    });

    const conflict = classifyActionError({ status: 409, code: 'STALE_REVISION', message: 'Revision mismatch.' });
    const conflictKind: ConfirmedActionErrorKind = conflict.kind;
    expect(conflictKind).toBe('conflict');
    expect(conflict).toMatchObject({
      kind: 'conflict',
      status: 409,
      code: 'STALE_REVISION',
      recoverable: true,
      retryable: true,
    });

    const precondition = classifyActionError({ status: 412 });
    expect(precondition.kind).toBe('conflict');

    const network = classifyActionError(new TypeError('Failed to fetch'));
    expect(network).toMatchObject({ kind: 'network', recoverable: true, retryable: true });

    const serverErr = classifyActionError({ status: 503 });
    expect(serverErr).toMatchObject({ kind: 'network', status: 503, retryable: true });

    const codeConflict = classifyActionError({ code: 'revision_mismatch' });
    expect(codeConflict.kind).toBe('conflict');

    const unknown = classifyActionError(new Error('Unexpected failure'));
    expect(unknown).toMatchObject({ kind: 'unknown', recoverable: false, retryable: false });
  });

  it('suppresses duplicate submissions while in flight, announces status, and runs onConfirmed before resolving', async () => {
    let resolveRun!: (value: { revision: number }) => void;
    const runSpy = vi.fn(
      (_payload: { text: string }) =>
        new Promise<{ revision: number }>((resolve) => {
          resolveRun = resolve;
        }),
    );
    const onConfirmed = vi.fn(async () => {});
    const messages: Partial<ConfirmedActionMessages> = {
      pending: 'Submitting proposal…',
      confirmed: 'Proposal recorded.',
    };
    const options: UseConfirmedActionOptions<{ text: string }, { revision: number }> = {
      run: runSpy,
      onConfirmed,
      messages,
    };

    const { result } = renderHook(() => useConfirmedAction(options));
    const handleCheck: ConfirmedActionHandle<{ text: string }, { revision: number }> = result.current;
    const initialStatus: ConfirmedActionStatus = handleCheck.status;
    expect(initialStatus).toBe('idle');

    let firstPromise!: Promise<ConfirmedActionOutcome<{ revision: number }>>;
    let duplicateOutcome!: ConfirmedActionOutcome<{ revision: number }>;

    await act(async () => {
      firstPromise = result.current.run({ text: 'Updated wording' });
      // Rapid second invocation while first is still pending is synchronously dropped.
      duplicateOutcome = await result.current.run({ text: 'Updated wording' });
    });

    expect(duplicateOutcome).toEqual({ ok: false, skipped: true });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(result.current.pending).toBe(true);
    expect(result.current.announcement).toBe('Submitting proposal…');

    let firstOutcome!: ConfirmedActionOutcome<{ revision: number }>;
    await act(async () => {
      resolveRun({ revision: 8 });
      firstOutcome = await firstPromise;
    });

    expect(firstOutcome).toEqual({ ok: true, value: { revision: 8 } });
    expect(onConfirmed).toHaveBeenCalledWith({ revision: 8 }, { text: 'Updated wording' });
    expect(result.current.pending).toBe(false);
    expect(result.current.status).toBe('confirmed');
    expect(result.current.announcement).toBe('Proposal recorded.');

    act(() => result.current.reset());
    expect(result.current.status).toBe('idle');
    expect(result.current.announcement).toBe('');
  });

  it('preserves user-entered form fields and keeps host dialog open on a 409 stale-revision conflict', async () => {
    const conflicts: ConfirmedActionError[] = [];
    const onDialogClose = vi.fn();

    function ProposalDialog() {
      const [replacement, setReplacement] = useState('Revised clause for Q4');
      const [note, setNote] = useState('Aligns with legal sign-off');
      const action = useConfirmedAction<{ replacement: string; note: string }, { id: string }>({
        run: async () => {
          throw { status: 409, code: 'stale_revision', message: 'Document updated to revision 10.' };
        },
        onConfirmed: () => {
          onDialogClose();
        },
        onConflict: (err) => {
          conflicts.push(err);
        },
      });

      return (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void action.run({ replacement, note });
          }}
        >
          <input aria-label="Replacement text" value={replacement} onChange={(e) => setReplacement(e.target.value)} />
          <input aria-label="Reason" value={note} onChange={(e) => setNote(e.target.value)} />
          <button type="submit" disabled={action.pending}>
            Submit proposal
          </button>
          <span role="status" aria-live="polite">
            {action.announcement}
          </span>
          {action.error && (
            <p role="alert" data-kind={action.error.kind}>
              {action.error.message}
            </p>
          )}
        </form>
      );
    }

    render(<ProposalDialog />);
    fireEvent.click(screen.getByRole('button', { name: 'Submit proposal' }));

    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-kind')).toBe('conflict');
    expect(alert.textContent).toBe('Document updated to revision 10.');
    expect(conflicts).toHaveLength(1);
    expect(onDialogClose).not.toHaveBeenCalled();

    // User-entered form inputs remain intact for recovery/retry.
    expect((screen.getByLabelText('Replacement text') as HTMLInputElement).value).toBe('Revised clause for Q4');
    expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Aligns with legal sign-off');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Document updated to revision 10.'));
  });
});
