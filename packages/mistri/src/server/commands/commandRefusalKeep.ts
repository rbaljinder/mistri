/**
 * Runs a command refusal's `keep` callback (`refuse(code, { keep })`) in a fresh
 * transaction after the handler's own writes have rolled back, preserving the
 * same principal, write lanes, row scope, frozen checks, and read-audit policy.
 */
import { inWriteLanes } from '@mistriwork/engine/adapters/writeLanes.js';
import { TransactionOperations, type AggregateRequest, type WriteTransaction } from '@mistriwork/engine/adapters/adapter.js';
import { snapshotScopedData } from '@mistriwork/engine/adapters/scoped/scopedReads.js';
import { carryServerRequest } from '@mistriwork/engine/server/serverRequests.js';
import { attributeAction, currentWriteAttribution } from '@mistriwork/engine/adapters/writeAttribution.js';
import type { QueryPerson } from '@mistriwork/engine/shared/query.js';
import type { BusinessCommandBinding } from './businessCommandAccess.js';
import type { BusinessCommandRegistry } from './businessCommands.js';
import { canonicalKey, createCommandDb, keyFilter, normalizeRow, type UntypedRow, type WriteTable } from './commandDb.js';
import { auditCommandRead, flushHeldReadAudits, holdCommandReadAudit, noteReadAuditCommitted } from '../readAudit.js';
import { whenPerson } from './commandWhen.js';
import type { CommandKey } from './commandPayload.js';
import { BusinessCommandExecutionError, type RefusalKeepDb } from './commandErrors.js';
import { developerError } from './commandWriteGuards.js';
import { bindMoments, commandConstant, machineInsert, machineUpdate } from './commandWriteStamps.js';
import { assertWriteNotFrozen, rowFrozen } from './commandFrozen.js';

type AuthorizedCommand = ReturnType<BusinessCommandBinding['authorize']>;
type RegisteredCommand = BusinessCommandRegistry[string];

interface RefusalKeepContext {
  readonly commandId: string;
  readonly command: RegisteredCommand;
  readonly authorized: AuthorizedCommand;
  readonly lanes: readonly string[];
  readonly keys: readonly CommandKey[];
  readonly creating: boolean;
  readonly scoped: boolean;
  readonly now: () => Date;
}

/**
 * Create the runner for `refuse(code, { keep })`. Runs in a fresh transaction
 * (never a savepoint inside the first, since rolling back to a savepoint drops
 * locks taken after it) under the same principal, lanes, and row scope.
 */
export function createRefusalKeeper(ctx: RefusalKeepContext): (keep: (db: RefusalKeepDb) => Promise<unknown>) => Promise<void> {
  const { commandId, command, authorized, lanes, keys, creating, scoped, now } = ctx;
  return (keep) => {
    const refused = command.refused;
    if (!refused)
      throw developerError(
        `Command "${commandId}" refused with a keep but declares no refused: { writes: [...] } for it to write [refused-writes].`,
      );
    const action = `${currentWriteAttribution()?.action ?? commandId} (kept on refusal)`;
    const addingOnly = (table: string, reading = false) => {
      const said = authorized.insertOnly?.get(table);
      if (reading && command.elevate?.read.includes(table)) return;
      if (said !== undefined) throw new BusinessCommandExecutionError('forbidden', 'not_applied', undefined, undefined, said);
    };
    // A binding that opens its command's transaction once per request (a public intake's) opens a keep's apart.
    const transaction = authorized.refusalTransaction ?? authorized.commandTransaction!;
    return inWriteLanes(lanes, () =>
      attributeAction(action, () =>
        transaction(async (records, journal) => {
          /* The targets as the handler's transaction held them (assertTargets): this one is fresh, and the person's
             rows may have moved since. What the keep writes the row scope holds as it holds any write. */
          const targets = async () => {
            for (const key of keys) await authorized.assertTarget?.(records, key);
          };
          await targets();
          let frozenPerson: Promise<QueryPerson | undefined> | undefined;
          const frozenMe = authorized.machine?.frozenWhen
            ? () =>
                (frozenPerson ??= whenPerson(
                  records,
                  authorized.actor,
                  authorized.people,
                  [...authorized.machine!.frozenWhen!.values()].map((rule) => rule.text),
                ))
            : undefined;
          const frozenTarget = command.targets !== 'none' && !creating ? authorized.machine?.frozenWhen?.get(command.target) : undefined;
          const targetTable = authorized.catalog?.[command.target];
          if (frozenTarget && targetTable) {
            const person = await frozenMe?.();
            const me = authorized.tenant ? { ...(person ?? { email: authorized.actor.email ?? null }), tenant: authorized.tenant } : person;
            for (const key of keys) {
              const exact = canonicalKey(targetTable, key);
              if (!exact) continue;
              const found = await records.query({ table: command.target, filter: keyFilter(exact), limit: 2, offset: 0 });
              if (
                found.rows.length === 1 &&
                (await rowFrozen(
                  records,
                  authorized.catalog,
                  command.target,
                  exact,
                  frozenTarget,
                  now(),
                  me,
                  normalizeRow(targetTable, found.rows[0]),
                ))
              )
                throw new BusinessCommandExecutionError('frozen', 'not_applied', undefined, key, frozenTarget.said);
            }
          }
          const { heldAudits, heldAudit } = holdCommandReadAudit(authorized.readAudit, journal.appendReadAudit?.bind(journal));
          const auditedTables = authorized.audited?.tables;
          const operations = new TransactionOperations(true);
          const accept = <Request, Result>(request: Request, run: (request: Request) => Promise<Result>, read = false) => {
            const copy = carryServerRequest(request, scoped ? snapshotScopedData(request) : structuredClone(request));
            return read ? operations.read(() => run(copy)) : operations.run(() => run(copy));
          };
          const tx: WriteTransaction = Object.freeze<WriteTransaction>({
            query: (request) =>
              accept(
                request,
                async (request) => {
                  addingOnly(request.table, true);
                  const result = await records.query(request);
                  const found = auditedTables?.get(request.table);
                  if (found)
                    await auditCommandRead(heldAudit, commandId, {
                      ...found,
                      keys: authorized.catalog?.[request.table]?.key ?? [],
                      groups: request.filter?.groups,
                      sort: request.orderBy,
                      offset: request.offset,
                      rows: result.rows,
                    });
                  return result;
                },
                true,
              ),
            count: (table, filter) =>
              accept({ table, filter }, async ({ table, filter }) => (addingOnly(table, true), records.count(table, filter)), true),
            ...(records.aggregate
              ? {
                  aggregate: (request: AggregateRequest) =>
                    accept(request, async (request) => (addingOnly(request.table, true), records.aggregate!(request)), true),
                }
              : {}),
            insert: (request) =>
              accept(request, (request) =>
                records.insert(
                  bindMoments(authorized, machineInsert(authorized.machine, request, now(), authorized.catalog, authorized.timezone)),
                ),
              ),
            update: (request) =>
              accept(request, async (request) => {
                addingOnly(request.table);
                await assertWriteNotFrozen(
                  authorized.machine?.frozenWhen,
                  records,
                  authorized.catalog,
                  request.table,
                  request.key,
                  now(),
                  frozenMe,
                );
                const moved = await machineUpdate(authorized.machine, request, records, now(), authorized.catalog, authorized.timezone);
                return records.update(bindMoments(authorized, moved));
              }),
            remove: () => Promise.reject(developerError(`Command "${commandId}"'s keep removes nothing; it inserts and updates.`)),
          });
          const db = createCommandDb({
            tx,
            catalog: authorized.catalog ?? {},
            read: refused.writes,
            write: refused.writes,
            now,
            ...(authorized.versionField === undefined ? {} : { versionField: authorized.versionField }),
            target: command.target,
            constant: (table, column, word) => commandConstant(authorized, tx, table.meta, column, word, now()),
          });
          // Insert and update, never remove nor a file: what a refusal leaves behind is a count, a mark, a row.
          const kept: RefusalKeepDb = Object.freeze(
            Object.fromEntries(
              Object.entries(db).map(([name, table]) => {
                const { remove: _remove, insertFile: _insertFile, moveFile: _moveFile, ...rest } = table as WriteTable<UntypedRow>;
                return [name, Object.freeze(rest)];
              }),
            ),
          );
          try {
            await keep(kept);
            await operations.finish();
          } catch (error) {
            await operations.finish().catch(() => {});
            throw error;
          }
          await targets();
          await flushHeldReadAudits(journal.appendReadAudit?.bind(journal), heldAudits);
          return heldAudits;
        }),
      ),
    ).then((committedKeepAudits) => {
      if (committedKeepAudits.length) noteReadAuditCommitted(committedKeepAudits, authorized.readAudit?.policies);
    });
  };
}
