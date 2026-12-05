/**
 * Lightweight HTTP command path predicate and refusal formatter.
 *
 * Kept separate from `businessCommandHttp.ts` and `businessCommandExecution.ts`
 * so `serve-core` does not eagerly pull the business command executor, loader,
 * drafts/forms, and tenant request runtime for servers that never execute
 * business commands.
 */
import { ROW_LOCKED_RETRY_AFTER_SECONDS } from '@mistriwork/engine/adapters/writeLanes.js';
import { AppAccessDenied } from '../app/appAccess.js';
import { BusinessCommandExecutionError, errorClaimOf, errorRetryAfterMs, forbiddenBy } from './commandErrors.js';
import { CommandInputError } from './commandPayload.js';

export const isBusinessCommandPath = (path: string): boolean => path.startsWith('/api/commands/');

/**
 * A proposal refusal the command codes say but not with their usual status: a proposal past its time is 410, gone,
 * where every other `ineligible_state` is 409. `businessCommandHttpError` reads the status this carries.
 */
export class ProposalRefusal extends BusinessCommandExecutionError {
  constructor(
    readonly status: 404 | 409 | 410,
    reason: string,
  ) {
    super(status === 404 ? 'not_found' : 'ineligible_state', 'not_applied', undefined, undefined, reason);
  }
}

/**
 * A refusal's status on the App's own routes. `invalid_result` is the server's own fault — a handler that returned
 * what its declaration does not hold, wrote outside its footprint, or met a stored value the platform will not
 * trust — so it is 500, as the App API says it (api/apiCommandResponse.ts REFUSAL_STATUS): a 503 told every client
 * that retries 502/503/504 (sessionLifecycle.ts, a gateway, an integrator's SDK) to send the same request again, and
 * it fails the same way every time. 503 stays for what a retry can cure: `temporarily_unavailable`, `row_locked`.
 */
export function businessCommandHttpError(error: unknown, statusOnly = false) {
  const safe =
    error instanceof BusinessCommandExecutionError
      ? error
      : error instanceof AppAccessDenied
        ? forbiddenBy(error, 'unknown')
        : new BusinessCommandExecutionError(
            error instanceof CommandInputError ? 'invalid_input' : 'temporarily_unavailable',
            'unknown',
            error instanceof CommandInputError ? error.field : undefined,
          );
  // A proposal past its time is gone, 410, where every other ineligible state is 409 (proposals.ts).
  const status =
    safe instanceof ProposalRefusal
      ? safe.status
      : safe.code === 'unauthenticated'
        ? 401
        : safe.code === 'forbidden'
          ? 403
          : safe.code === 'not_found'
            ? 404
            : safe.code === 'invalid_input'
              ? 400
              : safe.code === 'invalid_result'
                ? 500
                : safe.code === 'consumes_refused' || safe.code === 'out_of_scope' || safe.code === 'command_refused'
                  ? 422
                  : [
                        'stale_account',
                        'stale_record',
                        'command_version_mismatch',
                        'idempotency_conflict',
                        'ineligible_state',
                        'frozen',
                        'reviewer_unavailable',
                        'duplicate_record',
                      ].includes(safe.code)
                    ? 409
                    : 503;
  const downstreamRetryMs = errorRetryAfterMs(safe) ?? errorRetryAfterMs(error);
  const retryAfter =
    safe.code === 'row_locked'
      ? ROW_LOCKED_RETRY_AFTER_SECONDS
      : status === 503 && downstreamRetryMs !== undefined
        ? Math.max(1, Math.ceil(downstreamRetryMs / 1000))
        : undefined;
  const errorClaim = status === 503 ? (errorClaimOf(safe) ?? errorClaimOf(error) ?? 'claimed') : undefined;
  return {
    status,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    ...(errorClaim !== undefined ? { errorClaim } : {}),
    body: {
      code: safe.code,
      message: safe.message,
      error: safe.message,
      outcome: statusOnly ? ('unknown' as const) : safe.outcome,
      ...(safe.field ? { field: safe.field } : {}),
      ...(safe.key ? { key: safe.key } : {}),
    },
  };
}
