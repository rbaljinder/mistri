/**
 * Transaction write-guarding, audit change recording, snapshot row caching,
 * and guarded `tx`/`batched` transaction builders for business command execution.
 */
import { collectLockedBefores } from '@mistriwork/engine/adapters/writeAhead.js';
import {
  gathered,
  isWriteConflict,
  TransactionOperations,
  type AggregateRequest,
  type CteRequest,
  type InsertRequest,
  type InsertResult,
  type QueryResult,
  type UpdateRequest,
  type UpdateResult,
  type WriteTransaction,
} from '@mistriwork/engine/adapters/adapter.js';
import { cteTables } from '@mistriwork/engine/shared/cte.js';
import { snapshotScopedData } from '@mistriwork/engine/adapters/scoped/scopedReads.js';
import { carryServerRequest } from '@mistriwork/engine/server/serverRequests.js';
import { snapshot as snapshotCanonicalJson } from '@mistriwork/engine/adapters/commands/canonicalJson.js';
import { recordRefusalCause } from '@mistriwork/engine/server/evidence.js';
import type { QueryPerson } from '@mistriwork/engine/shared/query.js';
import type { CommandJournal } from '../../adapters/commands/commandJournal.js';
import { AUDIT_PART_ENTRIES, AUDIT_TARGET_ENTRIES_MOST } from '../../adapters/commands/commandJournalSchema.js';
import { scopedAudit, splitAudit } from '../../adapters/commands/commandAuditParts.js';
import { commandVisitorAudit } from '../experiments/commandVisitor.js';
import type { BusinessCommandBinding } from './businessCommandAccess.js';
import { AUDIT_REDACTED, type BusinessCommandRegistry } from './businessCommands.js';
import { canonicalKey } from './commandDb.js';
import { whenPerson } from './commandWhen.js';
import { targetWrites } from './commandProvenance.js';
import { canonicalCommandJson, commandKeyText, type CommandKey } from './commandPayload.js';
import { BusinessCommandExecutionError, PUBLIC_REMOVAL } from './commandErrors.js';
import {
  AUDIT_TARGET_BYTES,
  auditRefusal,
  developerError,
  fileInsert,
  footprintFailure,
  projectBeforeRow,
  readBatchBeforeImages,
  resolveBeforeImage,
} from './commandWriteGuards.js';
import { bindMoments, machineInsert, machineUpdate } from './commandWriteStamps.js';
import { assertWriteNotFrozen } from './commandFrozen.js';
import type { CommandFlags } from './commandFlags.js';

type AuthorizedCommand = ReturnType<BusinessCommandBinding['authorize']>;
type RegisteredCommand = BusinessCommandRegistry[string];

const AUDIT_CHUNK_MAX_NODES = 10_000;

function cloneFast<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (value instanceof Uint8Array) return new Uint8Array(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => cloneFast(item)) as unknown as T;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return structuredClone(value);
  const out = proto === null ? Object.create(null) : {};
  for (const key of Object.keys(value)) out[key] = cloneFast((value as Record<string, unknown>)[key]);
  return out as T;
}

interface CommandTxGuardInput {
  readonly commandId: string;
  readonly command: RegisteredCommand;
  readonly authorized: AuthorizedCommand;
  readonly keys: readonly CommandKey[];
  readonly many: boolean;
  readonly scoped: boolean;
  readonly auditing: boolean;
  readonly trial: boolean;
  readonly changeCap: number;
  readonly hasDraft: boolean;
  readonly records: WriteTransaction;
  readonly store: WriteTransaction;
  readonly journal: CommandJournal;
  readonly held: Set<string>;
  readonly removed: Set<string>;
  readonly heldKey: (key: unknown) => string | undefined;
  readonly now: () => Date;
  readonly checkCancelled: () => void;
  readonly unproved: (error: unknown) => boolean;
  readonly onConflictKey: (key: CommandKey) => void;
  readonly onFootprintFault: (compute: () => unknown) => void;
}

/**
 * Build the guarded `tx` and `batched` write transactions, audit change
 * recorder, snapshot row cache, and operation queue for one command transaction.
 */
export function createCommandTxGuard(ctx: CommandTxGuardInput) {
  const {
    commandId,
    command,
    authorized,
    keys,
    many,
    scoped,
    auditing,
    trial,
    changeCap,
    hasDraft,
    records,
    store,
    journal,
    held,
    removed,
    heldKey,
    now,
    checkCancelled,
    unproved,
    onConflictKey,
    onFootprintFault,
  } = ctx;

  /* A handler's reads asked together start together here, in the order asked, and the store beneath decides
   whether they leave together: a writer that pipelines sends them in one flight, any other one by one. */
  let operations = new TransactionOperations(true);
  const accept = <Request, Result>(request: Request, run: (snapshot: Request) => Promise<Result>, read = false): Promise<Result> => {
    // Capture before joining the queue: handlers still own their arguments.
    try {
      const snapshot = carryServerRequest(request, scoped ? snapshotScopedData(request) : cloneFast(request));
      return read ? operations.read(() => run(snapshot)) : operations.run(() => run(snapshot));
    } catch (error) {
      return operations.run(async () => {
        throw error;
      });
    }
  };

  // One audit row per target. A write to a target row is that target's;
  // any other write is recorded on the target written most recently
  // before it — the first target's, before any — so a handler that works
  // record by record leaves each record's dependents on its own row.
  const keyTexts = keys.map(commandKeyText);
  const changes: unknown[][] = keys.map(() => []);
  const changeJsons: string[][] = keys.map(() => []);
  // The bytes each target's entries come to as one array, kept as they are added so a long audit is not walked again.
  const changeBytes: number[] = keys.map(() => 1);
  const chunkBytes: number[] = keys.map(() => 1);
  const chunkNodes: number[] = keys.map(() => 1);
  let attributed = 0;

  // What the audit keeps of each image. A public command's default is
  // keys and column names only: an applicant's input is not the journal's
  // to hold outside every role's ceiling unless the command says so.
  const redact = command.audit?.redact ?? (command.public === true ? 'values' : undefined);
  const redacted = Array.isArray(redact) ? new Set<string>(redact) : undefined;
  const image = (row: unknown): unknown =>
    !redact || !row || typeof row !== 'object' || Array.isArray(row)
      ? row
      : Object.fromEntries(
          Object.entries(row).map(([column, value]) => [column, redact === 'values' || redacted!.has(column) ? AUDIT_REDACTED : value]),
        );
  const attribute = (key: unknown) => {
    if (!many) return;
    const index = keyTexts.indexOf(commandKeyText(key));
    if (index >= 0) attributed = index;
  };
  const recordChange = (change: { resource: string; key?: unknown } & Record<string, unknown>) => {
    if (change.resource === command.target) attribute(change.key);
    const list = changes[attributed];
    if (list.length >= changeCap) {
      throw recordRefusalCause(
        new BusinessCommandExecutionError('invalid_result'),
        `Command "${commandId}" made more than ${changeCap.toLocaleString('en-US')} changes for one target; ` +
          `a command may change at most ${changeCap.toLocaleString('en-US')}${command.maxChanges === undefined ? ' unless it declares maxChanges' : ''} ` +
          `(up to ${AUDIT_TARGET_ENTRIES_MOST.toLocaleString('en-US')}), and its audit keeps 4 MiB.`,
      );
    }
    try {
      // Validate and canonicalize once; when redacting, redact the validated copy before measuring its stored form.
      let snapped = snapshotCanonicalJson(change, AUDIT_TARGET_BYTES);
      if (redact) {
        const copy = { ...(snapped.value as Record<string, unknown>) };
        let changed = false;
        for (const side of ['before', 'after']) {
          if (Object.hasOwn(copy, side)) {
            copy[side] = image(copy[side]);
            changed = true;
          }
        }
        if (changed) snapped = snapshotCanonicalJson(copy, AUDIT_TARGET_BYTES);
      }
      // Stored in pieces of AUDIT_PART_ENTRIES, each bounded by node count and bytes.
      if (list.length % AUDIT_PART_ENTRIES === 0) {
        chunkBytes[attributed] = 1;
        chunkNodes[attributed] = 1;
      }
      const nextChunkNodes = chunkNodes[attributed] + snapped.nodes;
      const nextChunkBytes = chunkBytes[attributed] + snapped.bytes + 1;
      const nextTotalBytes = changeBytes[attributed] + snapped.bytes + 1;
      if (nextChunkNodes > AUDIT_CHUNK_MAX_NODES || nextChunkBytes > AUDIT_TARGET_BYTES || nextTotalBytes > AUDIT_TARGET_BYTES)
        throw new Error('over the audit');
      chunkNodes[attributed] = nextChunkNodes;
      chunkBytes[attributed] = nextChunkBytes;
      changeBytes[attributed] = nextTotalBytes;
      list.push(snapped.value);
      changeJsons[attributed].push(snapped.json);
    } catch {
      throw developerError(auditRefusal(commandId, change));
    }
  };

  /* Under snapshot: true (REPEATABLE READ), rows read in this tx cannot silently move (conflicting UPDATE aborts
     with 40001). Caching single-row reads by PK lets updateVia reuse the before-image instead of re-SELECTing. */
  const snapshotRows = command.snapshot === true ? new Map<string, Record<string, unknown>>() : undefined;
  const snapshotRowKey = (tableId: string, rowOrKey: Record<string, unknown>): string | undefined => {
    const meta = authorized.catalog?.[tableId];
    const exact = meta?.key.length ? canonicalKey(meta, rowOrKey) : undefined;
    return exact ? `${tableId}\0${commandKeyText(exact)}` : undefined;
  };
  const rememberSnapshotRow = (tableId: string, row: Record<string, unknown>) => {
    const k = snapshotRows ? snapshotRowKey(tableId, row) : undefined;
    if (k !== undefined) snapshotRows!.set(k, { ...row });
  };
  const lookupSnapshotRow = (tableId: string, key: Record<string, string | number>) => {
    const k = snapshotRows ? snapshotRowKey(tableId, key) : undefined;
    return k !== undefined ? snapshotRows!.get(k) : undefined;
  };
  const forgetSnapshotRow = (tableId: string, key: Record<string, string | number> | undefined) => {
    const k = snapshotRows && key ? snapshotRowKey(tableId, key) : undefined;
    if (k !== undefined) snapshotRows!.delete(k);
  };

  const owed = new Set<string>();
  const guardTarget = (key: Record<string, string | number>) => {
    if (owed.delete(commandKeyText(key))) throw new BusinessCommandExecutionError('stale_record', 'not_applied', undefined, key);
  };

  /* The rows this command has made on its target, by key text: a public command's link names the one it made. */
  const madeOnTarget: string[] = [];
  /* The rows a trial would write, by table: what an import's check says each run would do. */
  const trialWrites: Record<string, number> = {};
  /* The tables this run changed a row of, told to the route with its answer (commandWrites.ts). */
  const wroteTables = new Set<string>();
  const tally = (table: string, rows: number) => {
    if (rows > 0) wroteTables.add(table);
    if (trial && rows > 0) trialWrites[table] = (trialWrites[table] ?? 0) + rows;
  };
  const { written: wroteOnTarget, wrote } = targetWrites(authorized, command.target);

  /* One insert as the handler asked it, written through `write`: the store's own insert for one row, one row of
   one statement for a batch (adapter.ts gathered), with the same stamps, footprint and audit either way. */
  const insertVia = async (request: InsertRequest, write: (request: InsertRequest) => Promise<InsertResult>): Promise<InsertResult> => {
    checkCancelled();
    const said = Object.keys(request.values);
    request = machineInsert(authorized.machine, request, now(), authorized.catalog, authorized.timezone);
    request = bindMoments(authorized, request);
    const file = fileInsert(commandId, authorized, request);
    let result: InsertResult;
    try {
      result = await write(request);
    } catch (error) {
      if (unproved(error)) onFootprintFault(() => footprintFailure(commandId, authorized, request));
      throw error;
    }
    tally(request.table, 1);
    forgetSnapshotRow(request.table, result.key);
    if (request.table === command.target && result.key !== undefined) {
      madeOnTarget.push(commandKeyText(result.key));
      wrote(result.key, Object.keys(request.values), said);
    }
    if (auditing)
      recordChange({
        operation: 'insert',
        resource: request.table,
        key: result.key,
        after: file ? { ...result.applied, ...file } : result.applied,
      });
    return result;
  };

  /* `me` in a `frozen` condition is this actor, read once and only where a condition says it (commandWhen.ts). */
  let frozenPerson: Promise<QueryPerson | undefined> | undefined;
  const frozenMe = authorized.machine?.frozenWhen
    ? () =>
        (frozenPerson ??= whenPerson(
          store,
          authorized.actor,
          authorized.people,
          [...authorized.machine!.frozenWhen!.values()].map((rule) => rule.text),
        ))
    : undefined;

  /* One update, likewise. `read` is the audit's before image where a batch read them all in one statement:
   a row it lacks a column of (a machine's `since`, added here) is read on its own, as a single update's is. */
  const updateVia = async (
    request: UpdateRequest,
    write: (request: UpdateRequest) => Promise<UpdateResult>,
    read?: (request: UpdateRequest) => QueryResult | undefined,
    lockedBefore?: () => Record<string, unknown> | undefined,
  ): Promise<UpdateResult> => {
    checkCancelled();
    if (request.table === command.target) guardTarget(request.key);
    /* A frozen row (`frozen`, appModel.ts) takes no change, judged of the row as stored, before any write. */
    await assertWriteNotFrozen(authorized.machine?.frozenWhen, store, authorized.catalog, request.table, request.key, now(), frozenMe);
    const said = Object.keys(request.values);
    /* A machine's column moves along an edge of its graph, and its `since` with it. The audit's before image
     is read with the state, in its one read, where the machine reads one. */
    let seen: QueryResult | undefined;
    request = await machineUpdate(
      authorized.machine,
      request,
      store,
      now(),
      authorized.catalog,
      authorized.timezone,
      auditing ? Object.keys(request.values) : [],
      (found) => (seen = found),
    );
    request = bindMoments(authorized, request);
    seen ??= auditing ? read?.(request) : undefined;
    // The before image is the audit's; a command that keeps none does not read it.
    const audited = Object.keys(request.values);
    const cachedBefore = !seen && auditing ? lookupSnapshotRow(request.table, request.key) : undefined;
    let before = auditing ? await resolveBeforeImage(store, request, audited, seen, cachedBefore, Boolean(lockedBefore)) : undefined;
    let result: UpdateResult;
    try {
      result = await write(request);
    } catch (error) {
      if (isWriteConflict(error) && request.table === command.target) onConflictKey(request.key);
      else if (unproved(error)) onFootprintFault(() => footprintFailure(commandId, authorized, request));
      throw error;
    }
    forgetSnapshotRow(request.table, request.key);
    tally(request.table, result.affected);
    if (result.affected === 0) return result;
    if (!before && auditing && lockedBefore) {
      const locked = lockedBefore();
      before = locked && audited.every((c) => Object.hasOwn(locked, c)) ? { rows: [projectBeforeRow(locked, audited)] } : { rows: [] };
    }
    if (before && before.rows.length !== 1) {
      throw recordRefusalCause(
        new BusinessCommandExecutionError('invalid_result'),
        `Command "${commandId}" updated ${request.table} by a key that matched ${before.rows.length} rows; an update names exactly one row by its primary key.`,
      );
    }
    if (auditing)
      recordChange({
        operation: 'update',
        resource: request.table,
        key: request.key,
        before: before!.rows[0],
        after: result.applied,
      });
    else if (request.table === command.target) attribute(request.key);
    if (request.table === command.target) wrote(request.key, Object.keys(request.values), said);
    if (scoped && request.table === command.target) {
      const at = heldKey(request.key);
      if (at) held.add(at);
    }
    return result;
  };

  /* A batch update's before images, read in one statement: every row it names, by its key. */
  const beforeImages = (requests: readonly UpdateRequest[]) =>
    auditing && requests.length ? readBatchBeforeImages(store, requests) : Promise.resolve(undefined);

  /* A table the actor cannot read takes this command's new rows and gives nothing back (insertOnly): every
   read, change and removal is refused, but an `elevate: { read }` table is read under the command's authority. */
  const addingOnly = (table: string, reading = false) => {
    const said = authorized.insertOnly?.get(table);
    if (reading && command.elevate?.read.includes(table)) return;
    if (said !== undefined) throw new BusinessCommandExecutionError('forbidden', 'not_applied', undefined, undefined, said);
  };

  // Audit explicit write intent, not trigger/default after-images. Deletions
  // retain identity, not potentially sensitive fields from the deleted row.
  const tx = Object.freeze<WriteTransaction>({
    query: (request) =>
      accept(
        request,
        async (request) => {
          checkCancelled();
          addingOnly(request.table, true);
          const result = await store.query(request);
          if (snapshotRows && result.rows.length === 1) rememberSnapshotRow(request.table, result.rows[0]);
          return result;
        },
        true,
      ),
    count: (table, filter) =>
      accept(
        { table, filter },
        async ({ table, filter }) => {
          checkCancelled();
          addingOnly(table, true);
          return store.count(table, filter);
        },
        true,
      ),
    /* Sums and groups read as `count` reads, through the same store and its scope; a store that cannot say one
     leaves this out, and the handler's db refuses (commandDb.ts). */
    ...(store.aggregate
      ? {
          aggregate: (request: AggregateRequest) =>
            accept(
              request,
              async (request) => {
                checkCancelled();
                addingOnly(request.table, true);
                return store.aggregate!(request);
              },
              true,
            ),
        }
      : {}),
    ...(store.cte
      ? {
          cte: (request: CteRequest) =>
            accept(
              request,
              async (request) => {
                checkCancelled();
                for (const tbl of cteTables(request)) addingOnly(tbl, true);
                return store.cte!(request);
              },
              true,
            ),
        }
      : {}),
    insert: (request) => accept(request, (request) => insertVia(request, (request) => store.insert(request))),
    update: (request) =>
      accept(request, async (request) => {
        addingOnly(request.table);
        return updateVia(request, (request) => store.update(request));
      }),
    remove: (request) =>
      accept(request, async (request) => {
        checkCancelled();
        if (command.public === true && !hasDraft)
          throw recordRefusalCause(
            new BusinessCommandExecutionError('forbidden', 'not_applied', undefined, undefined, PUBLIC_REMOVAL),
            `a public submission removes no ${request.table} row: it may insert and update declared rows`,
          );
        addingOnly(request.table);
        if (request.table === command.target) guardTarget(request.key);
        await assertWriteNotFrozen(authorized.machine?.frozenWhen, store, authorized.catalog, request.table, request.key, now(), frozenMe);
        const own = request.table === command.target ? heldKey(request.key) : undefined;
        if (own && !held.has(own)) await authorized.assertTarget?.(records, request.key);
        const result = await store.remove(request);
        forgetSnapshotRow(request.table, request.key);
        tally(request.table, result.affected);
        if (own) {
          held.delete(own);
          if (result.affected === 1) removed.add(own);
        }
        // A removed row's links end with it, in this transaction: a key reused later opens nothing minted before.
        const linked = authorized.linkedTables?.get(request.table);
        if (linked !== undefined && result.affected > 0 && typeof journal.revokeLinks === 'function')
          await journal.revokeLinks(authorized.actor.appId, linked, commandKeyText(request.key), undefined, now().getTime());
        if (auditing) recordChange({ operation: 'delete', resource: request.table, key: request.key });
        return result;
      }),
  });

  /* The handler's `db` has a transaction with batches beside it; `context.tx`, the escape hatch, keeps its
   one-row surface. A batch: each row through everything above, its write one row of one statement. A store
   that carries none (a draft, a SQLite row scope) leaves these out, and the db writes a row at a time. */
  const batched = Object.freeze<WriteTransaction>({
    ...tx,
    ...(store.insertMany
      ? {
          insertMany: (requests: readonly InsertRequest[]) =>
            accept(requests, (requests) => gathered(requests, insertVia, (rows) => store.insertMany!(rows))),
        }
      : {}),
    ...(store.updateMany
      ? {
          updateMany: (requests: readonly UpdateRequest[]) =>
            accept(requests, async (requests) => {
              for (const request of requests) addingOnly(request.table);
              const defer = scoped && auditing && requests.length >= 2;
              const read = defer ? undefined : await beforeImages(requests);
              let i = 0;
              return collectLockedBefores((sink) =>
                gathered(
                  requests,
                  (req, write) => {
                    const at = i++;
                    return updateVia(req, write, read, defer ? () => sink.rows?.[at] : undefined);
                  },
                  (rows) => store.updateMany!(rows),
                ),
              );
            }),
        }
      : {}),
  });

  const buildAudits = (args: { target: string; publicActor: boolean; hasEvents: boolean; flags: CommandFlags }) => {
    const framedAudit = Boolean((args.publicActor && args.hasEvents) || authorized.actor.scope);
    return keys.map((key, index) => {
      if (!framedAudit) {
        const entries = changeJsons[index];
        const changesJson = `[${entries.slice(0, AUDIT_PART_ENTRIES).join(',')}]`;
        const parts: string[] = [];
        for (let from = AUDIT_PART_ENTRIES; from < entries.length; from += AUDIT_PART_ENTRIES)
          parts.push(`[${entries.slice(from, from + AUDIT_PART_ENTRIES).join(',')}]`);
        return {
          target: args.target,
          keyJson: canonicalCommandJson(key, 8192),
          changesJson,
          ...(parts.length ? { changesParts: Object.freeze(parts) } : {}),
        };
      }
      return {
        target: args.target,
        keyJson: canonicalCommandJson(key, 8192),
        ...splitAudit(changes[index], (head) =>
          args.publicActor && args.hasEvents
            ? commandVisitorAudit(args.flags, head)
            : authorized.actor.scope
              ? scopedAudit(authorized.actor.scope, head)
              : head,
        ),
      };
    });
  };

  return {
    tx,
    batched,
    accept,
    finishOperations: () => operations.finish(),
    resetOperations: () => {
      operations = new TransactionOperations(true);
    },
    attribute,
    rememberSnapshotRow,
    markOwed: (keyText: string) => {
      owed.add(keyText);
    },
    madeOnTarget,
    trialWrites,
    wroteTables,
    wroteOnTarget,
    buildAudits,
  };
}
