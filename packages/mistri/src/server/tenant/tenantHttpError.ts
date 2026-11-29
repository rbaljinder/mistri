/**
 * Error-to-HTTP response mapping for tenant data server requests, extracted from
 * `tenantHttp.ts`. Preserves every refusal boundary: support refusals, lease
 * renewal conflicts, command failures, write validation/conflict refusals,
 * context-busy 429s, and read refusal reporting.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TenantRequestFault } from '@mistriwork/engine/server/evidence.js';
import { reportRefusal } from '@mistriwork/engine/server/http/refusalReport.js';
import { FILE_UPLOAD_PATH, TENANT_FILE_MOST } from '@mistriwork/engine/server/http/reply.js';
import { columnCaption } from '@mistriwork/engine/shared/columnCaption.js';
import { refusalSaid } from '@mistriwork/engine/shared/refusal.js';
import { findTable, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { AppDef } from '../../shared/app.js';
import { AppAccessDenied } from '../app/appAccessDenied.js';
import { BusinessCommandExecutionError } from '../commands/businessCommandExecution.js';
import { businessCommandHttpError } from '../commands/businessCommandHttp.js';
import { lostContext, refusedWriteBody, TenantContextsBusy, tenantLeaseFailureCode } from './tenantContexts.js';
import { TENANT_COMMAND_ROUTES as commands, TENANT_WRITE_ROUTES as writes } from './tenantHttpRoutes.js';
import { readRefusalHeaders, tenantReadRefusal } from './tenantReadRefusal.js';
import { tenantSupportRefusal, tenantSupportRefused } from './tenantSupportLease.js';
import { InvalidRequest, send } from './tenantWire.js';
import { databaseUnanswered, refusedWrite, unansweredWrite } from './tenantWriteFault.js';
import { TenantWriteFailure } from './tenantWriteSource.js';

interface TenantHttpErrorContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly path: string;
  readonly app: AppDef;
  readonly ownership: {
    readonly schema: DatabaseSchema;
    readonly ownership: Readonly<Record<string, { readonly kind: string; readonly column?: string }>>;
  };
  readonly completedWrite: boolean;
  readonly writtenTable: string | undefined;
}

/** Map a caught tenant HTTP request failure to its canonical HTTP refusal response. */
export function handleTenantHttpError(ctx: TenantHttpErrorContext, error: unknown): void {
  const { req, res, path, app, ownership, completedWrite, writtenTable } = ctx;
  // A support refusal: nothing ran, and the reply says which support rule
  // refused — business work not being available on this lease, or the
  // account being inside a dealer while another tab asked to act as the
  // platform. Both are plain, and neither says anything private.
  if (tenantSupportRefused(error)) return send(req, res, 403, refusedWriteBody(path, tenantSupportRefusal(error), 'not_applied'));
  const leaseCode = tenantLeaseFailureCode(error);
  if (leaseCode) {
    // Keep a post-commit/receipt-uncertain result uncertain. Renewing access
    // never makes replaying the business operation safe.
    const outcome =
      error instanceof BusinessCommandExecutionError || error instanceof TenantWriteFailure
        ? error.outcome
        : completedWrite
          ? 'unknown'
          : undefined;
    return send(req, res, 409, {
      error: 'The selected tenant lease must be renewed before continuing.',
      code: leaseCode,
      ...(outcome === undefined ? {} : { outcome }),
      ...(path === '/api/delete' ? { deleted: outcome === 'unknown' ? null : false } : path === '/api/revert' ? { reverted: false } : {}),
    });
  }
  const lost = lostContext(error, path);
  if (lost) {
    reportRefusal(req, 403, lost.code, lost.error, error);
    return send(req, res, 403, lost, {}, error);
  }
  if (commands.has(path) || path.startsWith('/api/commands/')) {
    const failure = businessCommandHttpError(
      error instanceof BusinessCommandExecutionError || error instanceof AppAccessDenied
        ? error
        : new BusinessCommandExecutionError(
            error instanceof InvalidRequest ? 'invalid_input' : databaseUnanswered(error) ? 'temporarily_unavailable' : 'forbidden',
            'unknown',
          ),
      path.endsWith('/status'),
    );
    const cause = reportRefusal(req, failure.status, failure.body.code, failure.body.message, error);
    const headers: Record<string, string> = {
      ...(failure.retryAfter !== undefined ? { 'retry-after': String(failure.retryAfter) } : {}),
      ...(failure.errorClaim !== undefined ? { 'x-mistri-error-claim': failure.errorClaim } : {}),
    };
    return send(req, res, failure.status, cause ? { ...failure.body, cause } : failure.body, headers, error);
  }
  if (writes.has(path)) {
    const unknown = completedWrite || (error instanceof TenantWriteFailure && error.outcome === 'unknown');
    /* A column of the written table by the App's word for it, on the deployment's own catalog: nothing for the
       tenant's column or any other name the engine reports (refusedWrite). */
    const written = writtenTable === undefined ? undefined : findTable(ownership.schema, writtenTable);
    const owner = written ? ownership.ownership[written.id] : undefined;
    const tenantColumn = owner?.kind === 'tenant' ? owner.column : undefined;
    const caption = written
      ? (column: string) =>
          written.columns.some((at) => at.name === column && at.name !== tenantColumn)
            ? columnCaption(app.resources ?? {}, ownership.schema, written.id, column)
            : undefined
      : undefined;
    const refused = unknown ? undefined : refusedWrite(path, error, caption);
    if (refused) {
      reportRefusal(req, refused.status, refused.code, String(refused.body.error), error);
      return send(req, res, refused.status, refused.body, {}, error);
    }
    if (!unknown && databaseUnanswered(error)) {
      const failure = unansweredWrite(path, error);
      reportRefusal(req, failure.status, failure.code, String(failure.body.error), error, true);
      return send(req, res, failure.status, failure.body, {}, error);
    }
    /* The App's rules refused the record: the same rejected envelope a
       plain App answers (dataWriteRoutes.ts), so the form keeps the
       draft and marks the fields. Names and fixed sentences only. */
    if (!unknown && error instanceof TenantWriteFailure && error.fields?.length && (path === '/api/insert' || path === '/api/update')) {
      const message = 'The record does not satisfy the application rules.';
      reportRefusal(req, 422, 'validation_failed', message, error);
      return send(req, res, 422, { errors: [{ code: 'validation_failed', message, fields: error.fields }], outcome: 'rejected' });
    }
    const outcome = unknown ? 'unknown' : path === '/api/revert' ? 'not_applied' : 'rejected';
    /* A body past its ceiling is a matter of size, not of permission (tenantWire.ts body). */
    const tooLarge = !unknown && error instanceof InvalidRequest && error.status === 413;
    const message = unknown
      ? 'The change could not be confirmed. Refresh and reconcile before trying again.'
      : tooLarge
        ? path === FILE_UPLOAD_PATH
          ? `The file is too large; a tenant App takes files up to ${TENANT_FILE_MOST / 1024 / 1024} MB.`
          : 'The request is too large.'
        : (refusalSaid(error) ?? 'The change is unavailable under the current permissions or record state.');
    const said = unknown ? 'write_unconfirmed' : tooLarge ? 'too_large' : 'forbidden';
    reportRefusal(req, unknown ? 503 : tooLarge ? 413 : 403, said, message, error);
    return send(req, res, unknown ? 200 : error instanceof InvalidRequest ? error.status : 403, {
      error: message,
      errors: [{ code: said, message }],
      outcome,
      ...(path === '/api/delete' ? { deleted: unknown ? null : false } : path === '/api/revert' ? { reverted: false } : {}),
    });
  }
  /* The database failing to answer a read — a statement it refused, a
   lock, a dropped connection — decided nothing about the tenant, and
   answering it as a denial told the browser its tenant context was gone:
   one bad count in a menu blanked the whole shell. It is the 503 the
   unavailable error exists for; a denial stays a 403. Either way the
   operator hears why (refusalReport.ts), and the caller does not. */
  /* Neither of these says anything about the context, and answering
   either as its denial ended a session the person still held: a record
   page for another customer's address, or a read the client asked
   wrongly (a label path where a view belongs). The first is the
   ordinary not-found, said the same for a missing record; the second
   is the request's fault, and says no more than that. */
  /* Every context the account holds is in use (tenantContexts.ts): not
     a denial, so not its words. The person is told to finish or close a
     tab, and the operator always hears it, which the opaque refusal
     never let them. */
  if (error instanceof TenantContextsBusy) {
    reportRefusal(req, 429, error.code, error.message, error, true);
    /* A tab closing frees a context within seconds: say when to ask again instead of leaving a client to guess. */
    return send(req, res, 429, { error: error.message, code: error.code }, { 'retry-after': '5' });
  }
  if (error instanceof TenantRequestFault) {
    reportRefusal(req, error.status, error.code, error.message, error);
    return send(req, res, error.status, { error: error.message, code: error.code });
  }
  const refusal = tenantReadRefusal(error);
  reportRefusal(req, refusal.status, refusal.code, refusal.message, error, refusal.said);
  return send(req, res, refusal.status, { error: refusal.message, code: refusal.code }, readRefusalHeaders(refusal), error);
}
