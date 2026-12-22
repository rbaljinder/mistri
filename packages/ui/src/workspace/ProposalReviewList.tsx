/** Attributed proposal review list with grouped pending/completed sections and accessible paired diffs. */
import { useId, type ReactNode } from 'react';

export type ProposalStatus = 'pending' | 'accepted' | 'rejected' | 'stale';

export interface ProposalItem {
  readonly id: string;
  readonly status: ProposalStatus;
  readonly original: string;
  readonly replacement: string;
  readonly proposer: string;
  readonly createdAt: string;
  readonly reviewer?: string;
  readonly decidedAt?: string;
  readonly summary?: string;
  readonly reason?: string;
  readonly anchorLabel?: string;
  readonly error?: string;
}

export interface ProposalReviewWords {
  readonly title: string;
  readonly pendingGroup: string;
  readonly completedGroup: string;
  readonly empty: string;
  readonly emptyPending: string;
  readonly emptyCompleted: string;
  readonly accept: string;
  readonly reject: string;
  readonly working: string;
  readonly proposedBy: string;
  readonly reviewedBy: string;
  readonly originalLabel: string;
  readonly replacementLabel: string;
  readonly statusPending: string;
  readonly statusAccepted: string;
  readonly statusRejected: string;
  readonly statusStale: string;
  readonly inspect: string;
  readonly decisionSummary: (item: ProposalItem, statusLabel: string) => string;
}

export interface ProposalReviewListProps<T extends ProposalItem = ProposalItem> {
  readonly items: readonly T[];
  readonly title?: string;
  readonly canReview?: boolean;
  readonly activeId?: string;
  readonly busyIds?: readonly string[] | ReadonlySet<string>;
  readonly onAccept?: (item: T) => void;
  readonly onReject?: (item: T) => void;
  readonly onSelect?: (item: T) => void;
  readonly renderAuthor?: (name: string, role: 'proposer' | 'reviewer', item: T) => ReactNode;
  readonly renderExtra?: (item: T) => ReactNode;
  readonly compact?: boolean;
  readonly className?: string;
  readonly words?: Partial<ProposalReviewWords>;
}

const DEFAULT_WORDS: ProposalReviewWords = {
  title: 'Suggested changes',
  pendingGroup: 'Pending review',
  completedGroup: 'Completed',
  empty: 'No suggested changes yet.',
  emptyPending: 'No pending suggestions.',
  emptyCompleted: 'No completed decisions yet.',
  accept: 'Accept',
  reject: 'Reject',
  working: 'Working…',
  proposedBy: 'Proposed by',
  reviewedBy: 'Reviewed by',
  originalLabel: 'Original',
  replacementLabel: 'Replacement',
  statusPending: 'Pending',
  statusAccepted: 'Accepted',
  statusRejected: 'Rejected',
  statusStale: 'Outdated',
  inspect: 'Show in document',
  decisionSummary: (item, statusLabel) => {
    const base = `${statusLabel}: proposed by ${item.proposer}, ${item.createdAt}`;
    if (item.reviewer) {
      return `${base}; reviewed by ${item.reviewer}${item.decidedAt ? `, ${item.decidedAt}` : ''}`;
    }
    return base;
  },
};

function isBusy(busyIds: readonly string[] | ReadonlySet<string> | undefined, id: string): boolean {
  if (!busyIds) return false;
  return busyIds instanceof Set ? busyIds.has(id) : (busyIds as readonly string[]).includes(id);
}

function statusText(status: ProposalStatus, words: ProposalReviewWords): string {
  switch (status) {
    case 'accepted':
      return words.statusAccepted;
    case 'rejected':
      return words.statusRejected;
    case 'stale':
      return words.statusStale;
    default:
      return words.statusPending;
  }
}

export function ProposalReviewList<T extends ProposalItem = ProposalItem>({
  items,
  title,
  canReview = false,
  activeId,
  busyIds,
  onAccept,
  onReject,
  onSelect,
  renderAuthor,
  renderExtra,
  compact = false,
  className,
  words: wordOverrides,
}: ProposalReviewListProps<T>) {
  const words: ProposalReviewWords = { ...DEFAULT_WORDS, ...wordOverrides };
  const baseId = useId();
  const pendingHeadingId = `${baseId}-pending`;
  const completedHeadingId = `${baseId}-completed`;
  const pending = items.filter((item) => item.status === 'pending' || item.status === 'stale');
  const completed = items.filter((item) => item.status === 'accepted' || item.status === 'rejected');

  const renderCard = (item: T) => {
    const busy = isBusy(busyIds, item.id);
    const active = activeId === item.id;
    const badge = statusText(item.status, words);
    const ariaSummary = words.decisionSummary(item, badge);
    const showActions = canReview && item.status === 'pending' && Boolean(onAccept || onReject);
    const proposerNode = renderAuthor ? renderAuthor(item.proposer, 'proposer', item) : item.proposer;
    const reviewerNode = item.reviewer ? (renderAuthor ? renderAuthor(item.reviewer, 'reviewer', item) : item.reviewer) : null;

    return (
      <li key={item.id} className="mw-review-item">
        <article
          className="mw-review-card"
          data-status={item.status}
          data-active={active ? 'true' : undefined}
          aria-label={ariaSummary}
          aria-current={active ? 'true' : undefined}
        >
          <header className="mw-review-card-head">
            <div className="mw-review-meta">
              <span className="mw-review-badge" data-status={item.status}>
                {badge}
              </span>
              {item.anchorLabel &&
                (onSelect ? (
                  <button type="button" className="mw-review-anchor" onClick={() => onSelect(item)}>
                    {item.anchorLabel}
                  </button>
                ) : (
                  <span className="mw-review-anchor-text">{item.anchorLabel}</span>
                ))}
            </div>
            <p className="mw-review-byline">
              <span>{words.proposedBy}</span> <strong className="mw-review-author">{proposerNode}</strong>
              <span aria-hidden="true"> · </span>
              <time className="mw-review-time">{item.createdAt}</time>
            </p>
          </header>

          {item.summary && <p className="mw-review-summary">{item.summary}</p>}

          <div className="mw-review-diff" role="group" aria-label={`${words.originalLabel} / ${words.replacementLabel}`}>
            <div className="mw-review-diff-pane" data-kind="original">
              <span className="mw-review-diff-label">{words.originalLabel}</span>
              <del className="mw-review-diff-text">{item.original}</del>
            </div>
            <div className="mw-review-diff-pane" data-kind="replacement">
              <span className="mw-review-diff-label">{words.replacementLabel}</span>
              <ins className="mw-review-diff-text">{item.replacement}</ins>
            </div>
          </div>

          {reviewerNode && (
            <p className="mw-review-decision">
              <span>{words.reviewedBy}</span> <strong className="mw-review-author">{reviewerNode}</strong>
              {item.decidedAt && (
                <>
                  <span aria-hidden="true"> · </span>
                  <time className="mw-review-time">{item.decidedAt}</time>
                </>
              )}
              {item.reason && <span className="mw-review-reason"> — {item.reason}</span>}
            </p>
          )}
          {!reviewerNode && item.reason && <p className="mw-review-reason">{item.reason}</p>}

          {item.error && (
            <p className="mw-review-error" role="alert">
              {item.error}
            </p>
          )}

          {(showActions || (onSelect && !item.anchorLabel) || renderExtra) && (
            <div className="mw-review-actions">
              {showActions && onAccept && (
                <button type="button" className="mw-primary" disabled={busy} aria-busy={busy || undefined} onClick={() => onAccept(item)}>
                  {busy ? words.working : words.accept}
                </button>
              )}
              {showActions && onReject && (
                <button type="button" disabled={busy} aria-busy={busy || undefined} onClick={() => onReject(item)}>
                  {words.reject}
                </button>
              )}
              {onSelect && !item.anchorLabel && (
                <button type="button" className="mw-review-select" onClick={() => onSelect(item)}>
                  {words.inspect}
                </button>
              )}
              {renderExtra?.(item)}
            </div>
          )}
        </article>
      </li>
    );
  };

  return (
    <div
      className={`mw-review${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      data-compact={compact ? 'true' : undefined}
    >
      {title && <h2 className="mw-review-title">{title}</h2>}
      {items.length === 0 ? (
        <p className="mw-review-empty">{words.empty}</p>
      ) : (
        <>
          <section className="mw-review-group" aria-labelledby={pendingHeadingId} data-group="pending">
            <div className="mw-review-group-head">
              <h3 id={pendingHeadingId}>{words.pendingGroup}</h3>
              <span className="mw-review-count" aria-label={String(pending.length)}>
                {pending.length}
              </span>
            </div>
            {pending.length === 0 ? (
              <p className="mw-review-empty">{words.emptyPending}</p>
            ) : (
              <ol className="mw-review-list">{pending.map(renderCard)}</ol>
            )}
          </section>

          {completed.length > 0 && (
            <section className="mw-review-group" aria-labelledby={completedHeadingId} data-group="completed">
              <div className="mw-review-group-head">
                <h3 id={completedHeadingId}>{words.completedGroup}</h3>
                <span className="mw-review-count" aria-label={String(completed.length)}>
                  {completed.length}
                </span>
              </div>
              <ol className="mw-review-list">{completed.map(renderCard)}</ol>
            </section>
          )}
        </>
      )}
    </div>
  );
}
