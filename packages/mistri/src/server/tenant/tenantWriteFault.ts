/**
 * A tenant write or command that failed because the database did not answer —
 * a connection cut, a backend terminated, a pool that could not lend one —
 * decided nothing about the person, and answering it as a refusal ("The
 * change is unavailable under the current permissions or record state", 403)
 * told them they could not edit a record they could. The tenant writer's
 * failure is value-free on purpose (tenantWriteKindContract.ts), so what
 * failed is read from the causes recorded beneath it, as the read path reads
 * a fault (evidence.ts databaseFault): positively, and a denial anywhere on
 * the way down stays a denial.
 */
import { POOL_BUSY_MESSAGE, PoolBusy } from '@mistriwork/engine/adapters/poolMetrics.js';
import { ReferencedRefusal } from '@mistriwork/engine/adapters/scoped/scopedTransaction.js';
import { isFrozenRefusal, refusalCause } from '@mistriwork/engine/shared/refusal.js';
import { safeTriggerMessage, writeRefusalStatus } from '@mistriwork/engine/server/constraints.js';
import { TenantContextError, TenantUnavailableError } from '@mistriwork/engine/server/evidence.js';
import { appError, namedRequired } from '../app/appErrors.js';
import { AppFrozenDenied } from '../app/appTransitions.js';

/* The walk lives beside `databaseFault` (evidence.ts), since the read path's
   `denyTenantFor` reads a fault the same way. */
export { databaseUnanswered } from '@mistriwork/engine/server/evidence.js';

/* A pool that would not lend a writer in time, or a person's earlier saves still ahead of this one
   (tenantHistoryPartitions.ts): the server busy, under however many value-free failures it was recorded. */
function busyBeneath(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; at !== null && typeof at === 'object' && depth < 16; depth++) {
    if (at instanceof PoolBusy) return true;
    at = refusalCause(at) ?? (at instanceof Error ? at.cause : undefined);
  }
  return false;
}

/** What a write route answers when the database did not: nothing was applied, and asking again may work. A busy
 * server says so in the words and code a single-database App's write does (reply.ts sendBusy). */
export function unansweredWrite(
  path: string,
  error?: unknown,
): { status: 503; code: 'server_busy' | 'temporarily_unavailable'; body: Record<string, unknown> } {
  const busy = busyBeneath(error);
  const message = busy ? POOL_BUSY_MESSAGE : 'The change could not be made: the database did not answer. Nothing was changed; try again.';
  const code = busy ? 'server_busy' : 'temporarily_unavailable';
  return {
    status: 503,
    code,
    body: {
      error: message,
      ...(busy ? { code } : {}),
      errors: [{ code, message }],
      outcome: 'not_applied',
      ...(path === '/api/delete' ? { deleted: false } : path === '/api/revert' ? { reverted: false } : {}),
    },
  };
}

/**
 * A tenant write the database refused for good — a key already taken, a reference to nothing, a value its column
 * cannot hold — is the record's to fix: answered as a single-database App answers it (appErrors.ts), by the same
 * code, at the same status (constraints.ts writeRefusalStatus), never as the database not answering. Only in the
 * fixed sentence that names no column: the engine's own names are physical, the tenant's column among them, and its
 * detail carries values. A key is global while rows are a tenant's, so an id another tenant holds is refused exactly
 * as one this tenant holds, word for word: the reply is chosen by the SQLSTATE alone, and says nothing more of whose
 * row it met. A delete refused for the rows still pointing at it is answered the same way, by reference_conflict.
 * Undefined for anything else, and for a denial on the way down, which stays a denial.
 *
 * One refusal names its field: a required value missing from the row being written. That row is the caller's own and
 * the name carries no value, and a New form answered "a required value is missing" left the person to guess which of
 * its fields (a field report). `caption` says what the App calls a column of the written table, and nothing for any
 * other name the engine reports — the tenant's own column, a column a trigger wrote elsewhere — so the sentence
 * names a field only where every column it reports is one the App shows by that table.
 */
export function refusedWrite(
  path: string,
  error: unknown,
  caption?: (column: string) => string | undefined,
): { status: 409 | 422; code: string; body: Record<string, unknown> } | undefined {
  let at: unknown = error;
  for (let depth = 0; at !== null && typeof at === 'object' && depth < 16; depth++) {
    /* A frozen record (`frozen`): the record's state, answered as a conflict is, by its own code and sentence. */
    if (isFrozenRefusal(at)) {
      const failure = appError(at, 'write');
      return {
        status: 409,
        code: failure.code,
        body: {
          code: failure.code,
          message: failure.message,
          error: failure.message,
          errors: [{ code: failure.code, message: failure.message }],
          outcome: 'rejected',
          ...(path === '/api/delete' ? { deleted: false } : path === '/api/revert' ? { reverted: false } : {}),
        },
      };
    }
    if (at instanceof AppFrozenDenied) {
      return {
        status: 409,
        code: 'ineligible_state',
        body: {
          code: 'ineligible_state',
          message: at.message,
          error: at.message,
          errors: [{ code: 'ineligible_state', message: at.message }],
          outcome: 'rejected',
          ...(path === '/api/delete' ? { deleted: false } : path === '/api/revert' ? { reverted: false } : {}),
        },
      };
    }
    /* A delete refused while rows still point at it (scopedTransaction.ts ReferencedRefusal): its sentence names
       only the rows this tenant reads, or nothing, so it is said as it stands. */
    const referenced = at instanceof ReferencedRefusal;
    const status = referenced ? 409 : writeRefusalStatus(at);
    if (status) {
      // Its codes and nothing else: no column, constraint or detail reaches appError, so it says the fixed sentence,
      // except an explicit author-opted-in `MISTRI_SAFE:` trigger message (Gap 828).
      const { code, errcode, severity } = at as { code?: unknown; errcode?: unknown; severity?: unknown };
      const triggerSafe = referenced ? undefined : safeTriggerMessage(at);
      /* A required value missing from the row written, by the App's word for each column (namedRequired). */
      const named = caption && !referenced ? namedRequired(at, caption) : undefined;
      const failure = referenced
        ? appError(at, 'write')
        : (named ??
          (triggerSafe ? { code: 'constraint_failed' as const, message: triggerSafe } : appError({ code, errcode, severity }, 'write')));
      return {
        status,
        code: failure.code,
        body: {
          error: failure.message,
          errors: [{ code: failure.code, message: failure.message, ...(failure.fields ? { fields: failure.fields } : {}) }],
          outcome: 'rejected',
          ...(path === '/api/delete' ? { deleted: false } : path === '/api/revert' ? { reverted: false } : {}),
        },
      };
    }
    if (at instanceof TenantContextError && !(at instanceof TenantUnavailableError)) return undefined;
    at = refusalCause(at) ?? (at instanceof Error ? at.cause : undefined);
  }
  return undefined;
}
