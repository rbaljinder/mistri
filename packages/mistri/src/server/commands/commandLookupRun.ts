/**
 * Pre-transaction lookup phase for business commands: reads target records,
 * runs `lookupHeldBy` guard, invokes the command's registered lookup against
 * other sources / integrations / staged files, and captures audited target keys
 * or lookup failures for the transaction phase to inspect after receipt checks.
 */
import type { AppMessageRef } from '@mistriwork/engine/shared/appMessages.js';
import { AppAccessDenied } from '../app/appAccess.js';
import type { BusinessCommandBinding } from './businessCommandAccess.js';
import { registeredLookup, type BusinessCommandActor, type BusinessCommandRegistry } from './businessCommands.js';
import type { CommandFlags } from './commandFlags.js';
import { canonicalKey, keyFilter, normalizeRow, type UntypedRow } from './commandDb.js';
import { auditCommandRead } from '../readAudit.js';
import { zoned } from './currentZone.js';
import { createLookupSources, lookupResult } from './commandLookup.js';
import { lookupHeldBy } from './commandLookupHold.js';
import { lookupSourceFiles } from './commandLookupFiles.js';
import { commandKeyText, type CommandKey } from './commandPayload.js';
import { recordRefusalCause } from '@mistriwork/engine/server/evidence.js';
import {
  BusinessCommandExecutionError,
  carryErrorOwnership,
  carryRefusalKeep,
  isBusinessCommandExecutionError,
  refusalReason,
} from './commandErrors.js';
import type { FileScope } from '../files/fileStorage.js';
import { lookupFileReader, stagedOwner } from './stagedFiles.js';
import { integrationCalls } from '../integrations/integrationRuntime.js';
import { currentCommandUserToken } from '../auth/delegatedTokens.js';
import type { ExecutionOptions } from './businessCommandExecutionTypes.js';

type AuthorizedCommand = ReturnType<BusinessCommandBinding['authorize']>;
type RegisteredCommand = BusinessCommandRegistry[string];

interface CommandLookupInput {
  readonly command: RegisteredCommand;
  readonly authorized: AuthorizedCommand;
  readonly actor: BusinessCommandActor;
  readonly publicActor: boolean;
  readonly request: Readonly<{ command: string; idempotencyKey: string }>;
  readonly scope: Readonly<{ appId: string; actorId: string }>;
  readonly receiptOwner: Readonly<{ tenantId: string }> | undefined;
  readonly keys: readonly CommandKey[];
  readonly creating: boolean;
  readonly many: boolean;
  readonly input: unknown;
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly now: () => Date;
  readonly flags: CommandFlags;
  readonly locale: string;
  readonly fileScope: FileScope | undefined;
  readonly options: ExecutionOptions & { trial?: true };
  readonly flagEnabled: boolean;
  readonly sayRefusal: (ref: AppMessageRef) => string | undefined;
  readonly checkCancelled: () => void;
}

interface CommandLookupOutcome {
  readonly hasLookup: boolean;
  readonly lookup: unknown;
  readonly lookupFailure: BusinessCommandExecutionError | undefined;
  readonly lookupAudited: Set<string>;
  readonly lookupHeld: boolean;
  readonly lookupFiles: ReturnType<typeof lookupFileReader> | undefined;
}

/** Run the pre-transaction lookup phase when the command registers one. */
export async function runCommandLookupPhase(ctx: CommandLookupInput): Promise<CommandLookupOutcome> {
  const {
    command,
    authorized,
    actor,
    publicActor,
    request,
    scope,
    receiptOwner,
    keys,
    creating,
    many,
    input,
    requestId,
    signal,
    now,
    flags,
    locale,
    fileScope,
    options,
    flagEnabled,
    sayRefusal,
    checkCancelled,
  } = ctx;
  const trial = options.trial === true;
  const lookupRun = options.statusOnly || !flagEnabled ? undefined : registeredLookup(command);
  let lookup: unknown;
  let lookupFailure: BusinessCommandExecutionError | undefined;
  /* Targets the lookup's read already wrote to the read audit: the transaction's read of the same row is not a
     second line. */
  const lookupAudited = new Set<string>();
  /* A record its command's machine or `when` plainly refuses as it stands holds the lookup back, so no outside call
     goes out for a command the transaction then refuses (commandWhen.ts plainlyFails). The transaction judges again
     and says why; one that admits the record after all (it moved between the two reads) is refused as stale, since
     the handler would run without its lookup. A `when` naming `me` reads the person here too, through the lookup's
     reader (`own`), so another person's record holds the lookup as well; the transaction reads them again. */
  let lookupHeld = false;
  /* The file bytes lookup read (`files.read`, a source's `readFile`): the handler's readFile starts its budget there,
     so the command's every file read shares one bound. */
  let lookupFiles: ReturnType<typeof lookupFileReader> | undefined;

  if (lookupRun) {
    const reader = authorized.lookup;
    const table = authorized.catalog?.[command.target];
    if (!reader || !table) throw new AppAccessDenied();
    /* A lookup's reads of audited resources — its sources' and the target as it stands — are written as the
       handler's are, under this command; one the audit refuses fails the lookup, so the command, as any lookup failure. */
    const audited = authorized.audited;
    // A trial writes no read audit: it is rolled back, and its reads are said again by the run it previews.
    const lookupQuery: typeof reader.query =
      audited?.lookups.size && !trial
        ? async (source, local, read) => {
            const result = await reader.query(source, local, read);
            const found = audited.lookups.get(source)?.get(local);
            if (found)
              await auditCommandRead(authorized.readAudit, request.command, {
                ...found,
                keys: reader.catalogs[source]?.[local]?.key ?? [],
                groups: read.filter?.groups,
                sort: read.orderBy,
                offset: read.offset,
                rows: result.rows,
              });
            return result;
          }
        : reader.query;
    const targetAudit = audited?.tables.get(command.target);
    try {
      const before: UntypedRow[] = [];
      if (command.targets !== 'none' && !creating) {
        for (const key of keys) {
          const exact = canonicalKey(table, key);
          const row = exact ? await reader.target(exact) : undefined;
          if (exact && targetAudit && !trial) {
            await auditCommandRead(authorized.readAudit, request.command, {
              ...targetAudit,
              keys: table.key,
              groups: keyFilter(exact).groups,
              rows: row ? [row] : [],
            });
            lookupAudited.add(commandKeyText(exact));
          }
          if (!row) throw new BusinessCommandExecutionError('not_found', 'not_applied', undefined, key);
          before.push(normalizeRow(table, row) as UntypedRow);
        }
      }
      const stood = command.targets === 'none' || creating ? {} : many ? { records: Object.freeze(before) } : { record: before[0] };
      /* The files the form attached, read and left held for the handler; only this sender's, a public form's
         visitor by their cookie (stagedFiles.ts: within the one budget the handler's readFile shares). */
      lookupFiles = lookupFileReader(command.fields, input, authorized.commandTransaction, {
        appId: authorized.actor.appId,
        command: request.command,
        owner: stagedOwner(publicActor ? actor : authorized.actor, options.visitor),
        now: () => now().getTime(),
      });
      lookupHeld = !options.statusOnly && (await lookupHeldBy(authorized, command, table, before, reader.own, now));
      const value = lookupHeld
        ? undefined
        : await zoned(authorized.timezone, lookupRun)(
            Object.freeze({
              actor: authorized.actor,
              requestId,
              commandId: request.command,
              version: command.version,
              source: command.source,
              signal,
              now,
              flags,
              locale,
              sources: createLookupSources({
                catalogs: reader.catalogs,
                query: lookupQuery,
                now,
                readFile: lookupSourceFiles(reader, lookupQuery, fileScope, lookupFiles.budget),
              }),
              files: lookupFiles.files,
              // Each call keyed by this request, so a replay re-running lookup is answered from the call's record.
              integrations: integrationCalls({
                appId: scope.appId,
                tenant: receiptOwner?.tenantId ?? '',
                commandId: request.command,
                actorId: scope.actorId,
                idempotencyKey: request.idempotencyKey,
                signal,
                declared: command.integrations,
                outerRetries: options.door === 'workflow' || options.door === 'job',
                userToken:
                  !publicActor && !actor.kind && options.door !== 'workflow' && options.door !== 'job'
                    ? (options.userToken ?? currentCommandUserToken())
                    : undefined,
              }),
              // The tenant it runs in, read before the transaction: a command naming no record has no row to say it.
              ...(receiptOwner ? { tenant: receiptOwner.tenantId, tenantId: receiptOwner.tenantId } : {}),
              ...(process.env.MISTRI_PUBLIC_URL?.trim() ? { publicOrigin: process.env.MISTRI_PUBLIC_URL.trim().replace(/\/+$/, '') } : {}),
              ...stood,
            }),
            input,
          );
      checkCancelled();
      if (!lookupHeld) lookup = lookupResult(value, typeof command.prepare === 'function' ? 512 * 1024 : undefined);
    } catch (error) {
      if (signal.aborted) throw new BusinessCommandExecutionError('cancelled');
      if (error instanceof AppAccessDenied) throw error;
      /* The reason is kept for the operator (a read the audit could not record is said as itself), never the caller;
         and a lookup's refuse(code, { keep }) its keep, run once the transaction this refusal rolls back has. */
      lookupFailure = isBusinessCommandExecutionError(error)
        ? carryErrorOwnership(
            error,
            carryRefusalKeep(
              error,
              new BusinessCommandExecutionError(error.code, 'not_applied', error.field, error.key, refusalReason(error, sayRefusal)),
            ),
          )
        : recordRefusalCause(new BusinessCommandExecutionError('temporarily_unavailable'), error);
    }
  }

  return { hasLookup: Boolean(lookupRun), lookup, lookupFailure, lookupAudited, lookupHeld, lookupFiles };
}
