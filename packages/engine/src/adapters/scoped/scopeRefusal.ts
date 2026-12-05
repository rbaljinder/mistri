/** Leaf error types for scoped write transactions, split from scopedTransaction.ts so error handlers never pull the transaction engine. */
import { Refusal } from '../adapter.js';
import { refusalCause, sayRefusal } from '../../shared/refusal.js';

/** A write the row scope refuses: for good, for this request — outside the principal's rows, off the footprint, on a
 * table it cannot bound. Its own class so the executor can say it as forbidden rather than as a while (503); the
 * words stay value-free, the reason recorded beneath them for the owner. */
export class ScopeRefusal extends Refusal {}

/** The sentence a delete hears when every row still referencing it is one its principal cannot read. */
export const IN_USE = "This record is in use and can't be deleted.";

/**
 * A delete refused because rows still reference the row, said as the record's state rather than as the scope: the
 * person can act on it. Its words name only what the principal reads — the referencing table and how many of its
 * rows point here, counted under the principal's own rows — and, where every remaining reference is one the scope
 * hides (another tenant's row on a shared parent, a row the policy keeps from them), name nothing: {@link IN_USE}.
 * That the delete is refused at all is the one thing such a row still says, and it cannot be otherwise: deleting it
 * would reach that row. The total across every row is recorded for the operator only.
 */
export class ReferencedRefusal extends ScopeRefusal {
  constructor(
    /** What the principal reads of the references: the table and its count, or nothing when it reads none. */
    readonly seen?: { readonly table: string; readonly count: number },
  ) {
    super(
      seen
        ? `${seen.count === 1 ? 'A record' : `${seen.count} records`} in "${seen.table}" still ${seen.count === 1 ? 'points' : 'point'} at this one. Change or remove ${seen.count === 1 ? 'it' : 'them'} first, then try again.`
        : IN_USE,
    );
    this.name = 'ReferencedRefusal';
    sayRefusal(this, this.message);
  }
}

/** The ReferencedRefusal a failure was rebuilt over, however many value-free wrappers lie between. */
export function referencedBeneath(error: unknown): ReferencedRefusal | undefined {
  let at: unknown = error;
  for (let depth = 0; at !== null && typeof at === 'object' && depth < 16; depth++) {
    if (at instanceof ReferencedRefusal) return at;
    at = refusalCause(at) ?? (at instanceof Error ? at.cause : undefined);
  }
  return undefined;
}
