import {
  type Adapter,
  type QueryRequest,
  type QueryResult,
  type ScopedReads,
  type ViewResult,
  type WriteTransaction,
  type InsertRequest,
  type UpdateRequest,
  type DeleteRequest,
} from '@mistriwork/engine/adapters/adapter.js';
import { columnKind, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import type { ViewDef } from '@mistriwork/engine/shared/viewPaths.js';
import type { QueryPerson } from '@mistriwork/engine/shared/query.js';
import type { RuntimeResources } from './appRuntimeResources.js';
import { snapshotRowScope, type RowScope } from '@mistriwork/engine/shared/rowScope.js';
import { snapshotScopedData } from '@mistriwork/engine/adapters/scoped/scopedReads.js';
import { runScopedTransactionFacade } from '../policy/scopedTransactionFacade.js';
import { assertScopeCatalog, captureScopeCatalog, mapScopeCatalog } from '@mistriwork/engine/shared/scopeCatalog.js';
// Plain Workbench/MCP column grants need this facade, but App write rules only
// load when a transaction actually carries them.
import type { AppValidationRules } from './appValidation.js';
import type { AppTransitionRules } from './appTransitions.js';
import type { AppUpdateAction } from '../../shared/app.js';
import { consumesImage, consumesOf, moveConsumed } from './appConsumes.js';
import { holdNoOverlap, noOverlapOf, sayingDeclared } from './appDataRules.js';
import { auditQueryRead, auditViewRead, type AuditedAccess } from '../readAudit.js';
import { byKeyAdapter } from './publicByKey.js';
import { randomUUID } from 'node:crypto';
import { filledKey } from '@mistriwork/engine/shared/form.js';
import { carryServerRequest, isServerRequest } from '@mistriwork/engine/server/serverRequests.js';
import { AppValidationDenied } from './appValidationDenied.js';

import {
  AppAccessDenied,
  authorizeColumnWrites,
  captureGrant,
  expectedCovers,
  registerWritePreflight,
  requestData,
  resourceChecks,
  type ColumnGrant,
  type ResourceChecks,
  type WriteRules,
} from '@mistriwork/engine/server/columnGrants.js';
export {
  AppAccessDenied,
  accessibleSchema,
  markStableGrant,
  pruneCounters,
  validateResourceView,
} from '@mistriwork/engine/server/columnGrants.js';

/** A role's grant in an App: the columns it reads and writes (columnGrants.ts), and the App's rules over its writes. */
export interface ResourceAccess extends ColumnGrant, AuditedAccess {
  /** App-level invariants, independent of a particular form or nav entry. */
  validation?: AppValidationRules;
  /** Declared transitions: columns that change only through the App's actions (appTransitions). */
  transitions?: AppTransitionRules;
  /** A fixed action's stamps ('now', 'me'), resolved with this request's
      moment and person once its transitions are judged (appStamps). */
  stamp?: (request: UpdateRequest, reader: { query: (request: QueryRequest) => Promise<QueryResult> }) => Promise<UpdateRequest>;
  /** A New form's `today`, `now` and `me` defaults, written into a create the
      same way (appStamps stampInsert); never into one the server makes itself. */
  fill?: (request: InsertRequest, reader: { query: (request: QueryRequest) => Promise<QueryResult> }) => Promise<InsertRequest>;
  /** Who `me` is in an action's `when`, looked up through the reader it is given (appMe). */
  me?: (reader: { query: (request: QueryRequest) => Promise<QueryResult> }) => Promise<QueryPerson>;
  /** Fixed actions granted without write (`roles.<role>.actions`), by table id:
      an update to a table outside `writable` is admitted only as one of these. */
  actions?: ReadonlyMap<string, readonly AppUpdateAction[]>;
  /** The App's zone (`ui.timezone`), by whose wall clock a granted action's `when` reads a date phrase. */
  zone?: string;
  /** The person a command runs for, as their own grants read: what a refusal may say of a record the command's
      footprint does not read (a line's `consumes` parent). Resolved only when a refusal is said; absent, the
      grants above are the reader's. */
  reader?: () => Pick<ResourceAccess, 'readable' | 'fields' | 'internal'>;
  /** A visitor's `auth.public.byKey`: of `readable`, the tables read one record at a time by its key and never
      listed (publicByKey.ts), held on every read this facade hands out. */
  byKey?: ReadonlySet<string>;
}

/** This call's grant, its App rules copied beside the columns (columnGrants.ts `captureGrant`). */
function captureAccess(access: ResourceAccess): ResourceAccess {
  return {
    ...captureGrant(access),
    ...(access.validation
      ? { validation: new Map([...access.validation].map(([table, rules]) => [table, Object.freeze([...rules])])) }
      : {}),
    ...(access.transitions ? { transitions: new Map(access.transitions) } : {}),
    ...(access.actions ? { actions: new Map([...access.actions].map(([table, list]) => [table, Object.freeze([...list])])) } : {}),
  };
}

/** Synchronous check for `resources.*.immutable` fields on update (Gap 827 & Gap 825 part 2). */
function assertStaticImmutableFields(
  validation: AppValidationRules | undefined,
  table: string,
  values: Readonly<Record<string, unknown>> | undefined,
): void {
  if (!validation || !values) return;
  const rules = validation.get(table);
  if (!rules?.length) return;
  const blocked: string[] = [];
  for (const rule of rules) {
    if (!('kind' in rule) || rule.kind !== 'immutable') continue;
    for (const column of Object.keys(values)) {
      if (rule.fields.has(column)) blocked.push(column);
    }
  }
  if (!blocked.length) return;
  const unique = [...new Set(blocked)];
  throw new AppValidationDenied(
    unique,
    Object.fromEntries(unique.map((field) => [field, 'This field can only be set when created and cannot be changed.'])),
  );
}

/**
 * Gap 825 part 2: Pre-transaction static write grant fast-reject.
 * Rejects writes refused strictly by static role grants (table not writable/creatable,
 * field not writable or create-only on update, or field listed in `resources.<table>.immutable`
 * on update) BEFORE opening a SQLite/PostgreSQL write transaction (`BEGIN IMMEDIATE` / `withWriteClient`)
 * so refused writes never contend on the writer lock.
 */
export function assertStaticWriteGrant(
  full: DatabaseSchema,
  access: ResourceAccess,
  kind: 'insert' | 'update' | 'delete',
  request: InsertRequest | UpdateRequest | DeleteRequest,
  options?: { readonly skipDeleteFieldCheck?: boolean },
): void {
  if (!request || typeof request !== 'object' || typeof request.table !== 'string') throw new AppAccessDenied();
  const table = request.table;
  const checks = resourceChecks(full, access);
  const server = isServerRequest(request);
  if (kind === 'insert') {
    checks.assertWrite(table);
    if (access.creatable && !access.creatable.has(table)) throw new AppAccessDenied();
    const values = (request as InsertRequest).values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new AppAccessDenied();
    checks.assertFields(table, Object.keys(values), 'create', server);
    return;
  }
  if (kind === 'update') {
    const values = (request as UpdateRequest).values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new AppAccessDenied();
    const viaGrantedAction = (!access.writable.has(table) || Boolean(access.appendOnly?.has(table))) && Boolean(access.actions?.has(table));
    if (!viaGrantedAction) {
      if (access.appendOnly?.has(table)) throw new AppAccessDenied();
      checks.assertWrite(table);
      checks.assertFields(table, Object.keys(values), 'write', server);
    } else {
      checks.assertRead(table);
    }
    assertStaticImmutableFields(access.validation, table, values);
    return;
  }
  checks.assertWrite(table);
  if (access.appendOnly?.has(table)) throw new AppAccessDenied();
  if (!options?.skipDeleteFieldCheck) {
    checks.assertAllFields(table, 'write', true);
    checks.assertRelatedWrites(table);
  }
}

/* A write's rich text columns and immutable fields (Gap 827), checked on the caller's incoming values
   before server stamps/defaults run. */
async function cleanIncomingValues<R extends InsertRequest | UpdateRequest>(
  operationAccess: ResourceAccess,
  request: R,
  isUpdate: boolean,
): Promise<R> {
  if (!operationAccess.validation?.has(request.table)) return request;
  if (isUpdate) assertStaticImmutableFields(operationAccess.validation, request.table, request.values);
  const { cleanRichTextValues } = await import('./appValidation.js');
  const values = cleanRichTextValues(operationAccess.validation, request.table, request.values);
  return values === request.values ? request : { ...request, values };
}

/* Gap 826: Calendar-valid date/datetime/timestamp check run AFTER server stamps/defaults expand
   `'now'`, `'today'`, and constant expressions, so SQLite and PostgreSQL enforce the same rules. */
async function validateDateValues<R extends InsertRequest | UpdateRequest>(full: DatabaseSchema, request: R): Promise<R> {
  const table = full.tables.find((item) => item.id === request.table);
  const writesDate =
    table !== undefined &&
    request.values !== undefined &&
    Object.keys(request.values).some((col) => {
      const meta = table.columns.find((c) => c.name === col);
      return meta !== undefined && columnKind(meta.type) === 'date';
    });
  if (!writesDate) return request;
  const { assertValidDateColumns } = await import('./appValidation.js');
  assertValidDateColumns(full, request.table, request.values);
  return request;
}

/**
 * The grant's checks on an already-owned transaction handle (columnGrants.ts
 * `authorizeColumnWrites`), with the App's rules over each write that passes
 * them: a fixed action's columns, transitions and stamps, a form's defaults,
 * rich text cleaned, the stored row validated, and what a line consumes.
 */
export function authorizeTransaction(full: DatabaseSchema, access: ResourceAccess, writer: WriteTransaction): WriteTransaction {
  return authorizeColumnWrites(full, access, writer, (checks) => appWriteRules(full, writer, checks));
}

/**
 * A new row given no key where the table's text key is nothing the catalog fills (filledKey): the store's to fill with
 * a fresh UUID, after the grant is judged on what the caller sent and never over a key that was sent. One rule for a
 * New form, a CSV import (a file seldom carries an opaque key) and the row policy's writer. Only Apps call it; the
 * Workbench keeps autoKey's behavior.
 */
export function withFilledKey(schema: DatabaseSchema, request: InsertRequest): InsertRequest {
  const table = schema.tables.find((item) => item.id === request.table);
  const key = table && filledKey(table);
  if (!key || (request.values?.[key] ?? null) !== null) return request;
  return carryServerRequest(request, { ...request, values: { ...request.values, [key]: randomUUID() } });
}

function appWriteRules(full: DatabaseSchema, writer: WriteTransaction, checks: ResourceChecks): WriteRules<ResourceAccess> {
  const { assertRead, recordFields, keyFields, assertRelatedWrites } = checks;
  /* A line's `consumes` (appConsumes.ts), held around the write: what the
     refusal may say of the record it takes from is what this reader may read. */
  const parentReadable = (operationAccess: ResourceAccess) => (table: string, column: string) => {
    const reader = operationAccess.reader?.() ?? operationAccess;
    return reader.readable.has(table) && (reader.fields?.get(table)?.read.has(column) ?? true) && !reader.internal?.get(table)?.has(column);
  };
  /* The App's declared data rules (appDataRules.ts) around one write of a row: a constraint the database refused
     by is said as the App's refusal for it, and on SQLite a `noOverlap` rule is read for once the row is stored. */
  const declared = async <R extends { key?: Record<string, string | number>; affected?: number }>(
    operationAccess: ResourceAccess,
    table: string,
    write: () => Promise<R>,
    keyOf: (result: R) => Record<string, string | number> | undefined,
    written?: readonly string[],
  ): Promise<R> => {
    const result = await sayingDeclared(full, operationAccess.validation, table, write);
    const rules = noOverlapOf(operationAccess.validation, table);
    const key = rules.length ? keyOf(result) : undefined;
    if (key) await holdNoOverlap(writer, full, rules, table, key, written);
    return result;
  };
  /* An update that writes a line's reference or amount moves the balance by
     the change: the line is locked first, so its before-image is the one the
     write replaces. */
  const consumedUpdate = async (
    operationAccess: ResourceAccess,
    request: UpdateRequest,
    write: () => Promise<Awaited<ReturnType<WriteTransaction['update']>>>,
  ): Promise<Awaited<ReturnType<WriteTransaction['update']>>> => {
    const rules = consumesOf(operationAccess.validation, request.table).filter(
      (rule) => Object.hasOwn(request.values, rule.reference) || (rule.by !== undefined && Object.hasOwn(request.values, rule.by)),
    );
    if (!rules.length) return write();
    if (writer.lockRecord) await writer.lockRecord({ table: request.table, key: request.key });
    const before = await consumesImage(writer, request.table, request.key, rules);
    const result = await write();
    if (result.affected === 1) {
      const { postImageKey } = await import('./appValidation.js');
      const after = await consumesImage(writer, request.table, postImageKey(full, request.table, request.key, result.applied), rules);
      await moveConsumed(writer, rules, before, after, parentReadable(operationAccess));
    }
    // Balances moved since the UPDATE answered: the stored row is read again, not taken from it.
    const { row: _moved, ...said } = result;
    return said;
  };
  /* An update under those rules: judged of the row as stored, and only where it wrote a column a rule reads. */
  const declaredUpdate = (
    operationAccess: ResourceAccess,
    request: UpdateRequest,
    write: () => Promise<Awaited<ReturnType<WriteTransaction['update']>>>,
  ) =>
    declared(
      operationAccess,
      request.table,
      write,
      (result) =>
        result.affected === 1
          ? {
              ...request.key,
              ...keyValues(full, request.table, result.applied),
            }
          : undefined,
      Object.keys(request.values ?? {}),
    );
  /* The action's own columns are the write's authority, not the role's field
     grants; the row, its key and what the action's `when` reads must still be
     the principal's to read, and every other check an update gets still runs. */
  const grantedUpdate = (
    request: UpdateRequest,
    granted: readonly AppUpdateAction[],
    operationAccess: ResourceAccess,
    write: WriteTransaction['update'] = (stamped) => writer.update(stamped),
  ) => {
    assertRead(request.table);
    keyFields(request.table, request.key);
    const declared = full.tables.find((item) => item.id === request.table);
    if (
      !request.values ||
      typeof request.values !== 'object' ||
      Array.isArray(request.values) ||
      Object.keys(request.values).some((column) => !declared?.columns.some((item) => item.name === column && !item.primaryKey)) ||
      Object.values(request.values).some(
        (value) => value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean',
      )
    )
      throw new AppAccessDenied();
    if (request.expected !== undefined) {
      recordFields(request.table, request.expected, 'read');
      if (!expectedCovers(full, request)) throw new AppAccessDenied();
    }
    assertRelatedWrites(request.table, Object.keys(request.values));
    const me = operationAccess.me && (() => operationAccess.me!(writer));
    /* Undo of this principal's own action (journal.revert) puts back the
       recorded before-image of those same columns; nothing a browser sends
       carries `restore`. */
    const judged =
      request.restore === true
        ? Promise.resolve(
            granted.some((action) =>
              Object.keys(request.values).every((column) => Object.hasOwn(action.set, column) || column === action.reason),
            ),
          ).then(async (ok) => {
            if (!ok) throw new AppAccessDenied();
            // An undo is a write too: a frozen record is not put back.
            if (operationAccess.transitions?.has(request.table))
              await import('./appTransitions.js').then(({ assertNotFrozen }) =>
                assertNotFrozen(writer, operationAccess.transitions, request, undefined, full, me),
              );
          })
        : import('./appTransitions.js').then(async ({ assertGrantedAction, assertTransitions }) => {
            await assertGrantedAction(writer, full, granted, request, undefined, me, operationAccess.zone, operationAccess.transitions);
            return operationAccess.transitions?.has(request.table)
              ? assertTransitions(writer, full, operationAccess.transitions, request, undefined, undefined, me)
              : undefined;
          });
    const stamped = async (since: Record<string, string> | undefined | void, cleaned: UpdateRequest) => {
      const moved = since ? { ...cleaned, values: { ...cleaned.values, ...since } } : cleaned;
      const resolved = operationAccess.stamp && request.restore !== true ? await operationAccess.stamp(moved, writer) : moved;
      return validateDateValues(full, resolved);
    };
    return judged
      .then(async (since) =>
        consumedUpdate(operationAccess, request, async () =>
          declaredUpdate(operationAccess, request, async () =>
            write(await stamped(since, await cleanIncomingValues(operationAccess, request, true))),
          ),
        ),
      )
      .then(async (result) => {
        if (result.affected === 1 && operationAccess.validation?.has(request.table)) {
          const { validateStoredPostImage, postImageKey } = await import('./appValidation.js');
          await validateStoredPostImage(
            writer,
            full,
            operationAccess.validation,
            request.table,
            postImageKey(full, request.table, request.key, result.applied),
            Object.keys(request.values),
            result.row,
          );
        }
        return result;
      });
  };
  return {
    capture: captureAccess,
    // A recorded update locks its row first, a granted action's included.
    locksUnwritable: (table, access) => access.actions?.has(table) ?? false,
    insert: (request, operationAccess, server, write = (filled) => writer.insert(filled)) => {
      const insert = (cleaned: InsertRequest, initial?: InsertRequest['values']) => {
        const keyed = withFilledKey(full, cleaned);
        return declared(
          operationAccess,
          request.table,
          () =>
            write(
              initial
                ? carryServerRequest(cleaned, {
                    ...keyed,
                    values: { ...keyed.values, ...initial },
                  })
                : keyed,
            ),
          (result) => result.key,
        );
      };
      /* A value the form takes from a referenced record (`{ from: 'service_id.price' }`), left out, is read here. */
      const filledIn = cleanIncomingValues(operationAccess, request, false).then(async (said) => {
        const cleaned = operationAccess.fill && !server ? await operationAccess.fill(said, writer) : said;
        const dated = await validateDateValues(full, cleaned);
        if (!operationAccess.validation?.has(request.table)) return dated;
        const { fillDerived } = await import('./appValidation.js');
        const values = await fillDerived(operationAccess.validation, request.table, dated.values, (read) => writer.query(read));
        return values === dated.values ? dated : { ...dated, values };
      });
      const written = filledIn.then((cleaned) =>
        operationAccess.transitions?.has(request.table)
          ? import('./appTransitions.js').then(({ assertTransitionInsert }) =>
              insert(cleaned, assertTransitionInsert(operationAccess.transitions, cleaned, full)),
            )
          : insert(cleaned),
      );
      return written.then(async (result) => {
        if (operationAccess.validation?.has(request.table)) {
          const { validateStoredPostImage } = await import('./appValidation.js');
          await validateStoredPostImage(writer, full, operationAccess.validation, request.table, result.key, 'insert');
        }
        const consumed = consumesOf(operationAccess.validation, request.table);
        if (consumed.length)
          await moveConsumed(
            writer,
            consumed,
            undefined,
            await consumesImage(writer, request.table, result.key, consumed),
            parentReadable(operationAccess),
          );
        return result;
      });
    },
    /* A table this principal does not write, where a role runs some of its
       fixed actions: the update is one of those actions or nothing. */
    unwritable: (request, operationAccess, write) => {
      const granted = operationAccess.actions?.get(request.table);
      return granted ? grantedUpdate(request, granted, operationAccess, write) : undefined;
    },
    update: (request, operationAccess, write = (stamped) => writer.update(stamped)) => {
      /* Judged on the row before it is written: a declared column moves only through an action. */
      const judged = operationAccess.transitions?.has(request.table)
        ? import('./appTransitions.js').then(({ assertTransitions }) =>
            assertTransitions(
              writer,
              full,
              operationAccess.transitions!,
              request,
              undefined,
              undefined,
              operationAccess.me && (() => operationAccess.me!(writer)),
            ),
          )
        : Promise.resolve(undefined);
      // Judged on the words an action sets, then written as what they mean now, with the machine's `since` where it moved.
      const stamped = async (since: Record<string, string> | undefined, cleaned: UpdateRequest) => {
        const moved = since ? { ...cleaned, values: { ...cleaned.values, ...since } } : cleaned;
        const resolved = operationAccess.stamp && request.restore !== true ? await operationAccess.stamp(moved, writer) : moved;
        return validateDateValues(full, resolved);
      };
      return judged
        .then(async (since) =>
          consumedUpdate(operationAccess, request, async () =>
            declaredUpdate(operationAccess, request, async () =>
              write(await stamped(since, await cleanIncomingValues(operationAccess, request, true))),
            ),
          ),
        )
        .then(async (result) => {
          if (result.affected === 1 && operationAccess.validation?.has(request.table)) {
            const { validateStoredPostImage, postImageKey } = await import('./appValidation.js');
            await validateStoredPostImage(
              writer,
              full,
              operationAccess.validation,
              request.table,
              postImageKey(full, request.table, request.key, result.applied),
              Object.keys(request.values),
              result.row,
            );
          }
          return result;
        });
    },
    remove: (request, access) => {
      /* A frozen row is not deleted either: judged of the stored row, once it is locked, on every door that removes. */
      const notFrozen = async () => {
        if (!access.transitions?.get(request.table)?.frozenWhen) return;
        if (writer.lockRecord) await writer.lockRecord({ table: request.table, key: request.key });
        const { assertRowNotFrozen } = await import('./appTransitions.js');
        await assertRowNotFrozen(writer, full, access.transitions, request.table, request.key, access.me && (() => access.me!(writer)));
      };
      // A removed line gives back what it took.
      const consumed = consumesOf(access.validation, request.table);
      if (!consumed.length) return notFrozen().then(() => writer.remove(request));
      const readable = parentReadable(captureAccess(access));
      return (async () => {
        if (writer.lockRecord) await writer.lockRecord({ table: request.table, key: request.key });
        await notFrozen();
        const before = await consumesImage(writer, request.table, request.key, consumed);
        const result = await writer.remove(request);
        if (result.affected === 1) await moveConsumed(writer, consumed, before, undefined, readable);
        return result;
      })();
    },
  };
}

/* The key columns an update moved, as written: the row is read back by where it now is. */
function keyValues(full: DatabaseSchema, table: string, applied: Record<string, unknown> | undefined): Record<string, string | number> {
  const keys = new Set(
    full.tables
      .find((item) => item.id === table)
      ?.columns.filter((column) => column.primaryKey)
      .map((column) => column.name),
  );
  return Object.fromEntries(
    Object.entries(applied ?? {}).filter(
      (entry): entry is [string, string | number] => keys.has(entry[0]) && (typeof entry[1] === 'string' || typeof entry[1] === 'number'),
    ),
  );
}

/** Request-owned facade. Every executable method checks the server-resolved grant. */
export function authorizeResources(resources: RuntimeResources, access: ResourceAccess, assertActive?: () => void): RuntimeResources {
  // Lifetime enforcement depends on scoped readers and the physical commit
  // boundary; ordinary adapters cannot provide that assurance.
  if (assertActive !== undefined && access.rows === undefined) throw new AppAccessDenied();
  // This baseline belongs to the deployed facade, not a mutable caller catalog.
  // A schema refresh must resolve fresh grants and construct a new facade too.
  const full = access.rows !== undefined ? captureScopeCatalog(resources.schema) : resources.schema;
  const capturedRows = access.rows === undefined ? undefined : snapshotRowScope(full, access.rows);
  // Physical post-image checks also follow outgoing parents. A row predicate
  // must not grant parent visibility that the resource ceiling denied.
  /* A snapshot (rowScope.ts), and the captured one itself where the ceiling
     takes nothing from it: every read the facade binds hands this scope on,
     and a snapshot is checked once rather than copied at each of them. */
  /* A table a readable resource's scope reads through (`via`) decides which of that resource's rows show, so its own
     rule stays whole though the role cannot read it: reading it directly is refused by the grant, not by this rule. */
  const decides = new Set<string>();
  if (capturedRows !== undefined) {
    const walk = (resource: string) => {
      const rule = capturedRows[resource];
      if (rule === undefined || rule === true || rule === false) return;
      for (const group of rule.groups)
        for (const condition of group) {
          const target = (condition.via as { resource?: unknown } | undefined)?.resource;
          if (typeof target === 'string' && !decides.has(target)) {
            decides.add(target);
            walk(target);
          }
        }
    };
    for (const resource of access.readable) walk(resource);
  }
  const kept = (resource: string) => access.readable.has(resource) || decides.has(resource);
  const rows =
    capturedRows === undefined
      ? undefined
      : Object.entries(capturedRows).every(([resource, rule]) => rule === false || kept(resource))
        ? capturedRows
        : snapshotRowScope(
            full,
            Object.fromEntries(Object.entries(capturedRows).map(([resource, rule]) => [resource, kept(resource) ? rule : false])),
          );
  if (rows !== undefined) {
    access = { ...access, rows };
    // A table a role runs granted actions on is written through the same scoped writer.
    for (const resource of [...access.writable, ...(access.actions?.keys() ?? [])]) {
      if (!access.readable.has(resource) || !full.tables.some((table) => table.id === resource)) throw new AppAccessDenied();
      const owner = resources.connectionFor(resource);
      if (typeof resources.forConnection(owner).scopeTransaction !== 'function') throw new AppAccessDenied();
    }
  }
  const { schema, assertRead, assertAllFields, queryFor, filterFor, viewFor, breakdownFor, aggregateFor, cteFor } = resourceChecks(
    full,
    access,
  );
  /* The read audit (../readAudit.ts): a row per read of an audited table, written before its rows are handed on.
     Only `query` and `runView` hand rows out; a count, a breakdown and a sum say how many, never which. A grant
     that audits nothing takes the plain path, with nothing to look up. */
  const audits = Boolean(access.audited?.size);
  const auditing: AuditedAccess = {
    audited: access.audited,
    ...(access.auditPolicies ? { auditPolicies: access.auditPolicies } : {}),
    readAudit: access.readAudit,
  };
  const audited = (owner: string | undefined, request: QueryRequest, result: QueryResult) =>
    auditQueryRead(auditing, full, owner ?? resources.connectionFor(request.table), request, result);
  const auditedView = (owner: string | undefined, view: ViewDef, offset: number | undefined, result: ViewResult) =>
    auditViewRead(auditing, full, owner ?? resources.connectionFor(view.base), view, offset ?? 0, result);
  const wrap = (underlying: Adapter, owner?: string): Adapter => {
    if (rows !== undefined) {
      if (!underlying.scopeReads) throw new AppAccessDenied();
      // Validate the full merged policy above before selecting this owner's
      // exact merged IDs. Source adapters independently reject foreign rules.
      const scope =
        owner === undefined
          ? rows
          : Object.freeze(Object.fromEntries(Object.entries(rows).filter(([id]) => resources.connectionFor(id) === owner)));
      let pending: Promise<ScopedReads> | undefined;
      const reads = (): Promise<ScopedReads> =>
        (pending ??= Promise.resolve()
          .then(() => underlying.scopeReads!(scope))
          .then((bound) => {
            if (
              !bound ||
              ['query', 'count', 'runView', 'countView', 'runBreakdown', 'countBreakdown'].some(
                (method) => typeof bound[method as keyof ScopedReads] !== 'function',
              )
            )
              throw new AppAccessDenied();
            return bound;
          }));
      const read = <A, R>(check: () => A, run: (bound: ScopedReads, checked: A) => Promise<R>): Promise<R> => {
        assertActive?.();
        const checked = check();
        return reads().then((bound) => {
          assertActive?.();
          const result = run(bound, checked);
          return assertActive
            ? result.then((value) => {
                assertActive();
                return value;
              })
            : result;
        });
      };
      // Capture and check before awaiting a potentially queued capability bind.
      // No unscoped read, introspection estimate or rebinding escapes.
      const guarded: Adapter = {
        dialect: underlying.dialect,
        introspect: async () => {
          assertActive?.();
          return schema;
        },
        close: async () => {},
        query: (request) =>
          read(
            () => queryFor(request),
            (bound, checked) => (audits ? bound.query(checked).then((result) => audited(owner, checked, result)) : bound.query(checked)),
          ),
        count: (table, filter, limit) =>
          read(
            () => filterFor(table, filter),
            (bound, checked) => bound.count(table, checked, limit),
          ),
        /* One statement for the badges of a source, where its reader can say
           them in one; each item is checked and scoped exactly as `count` is. */
        countEach: (items, limit) =>
          read(
            () => items.map((item) => ({ table: item.table, filter: filterFor(item.table, item.filter) })),
            async (bound, checked) =>
              bound.countEach
                ? bound.countEach(checked, limit)
                : Promise.all(checked.map((item) => bound.count(item.table, item.filter, limit))),
          ),
        runView: (view, offset) =>
          read(
            () => viewFor(view),
            (bound, checked) =>
              audits
                ? bound.runView(checked, offset).then((result) => auditedView(owner, checked, offset, result))
                : bound.runView(checked, offset),
          ),
        countView: (view, limit) =>
          read(
            () => viewFor(view),
            (bound, checked) => bound.countView(checked, limit),
          ),
        runBreakdown: (def, offset) =>
          read(
            () => breakdownFor(def),
            (bound, checked) => bound.runBreakdown(checked, offset),
          ),
        countBreakdown: (def, limit) =>
          read(
            () => breakdownFor(def),
            (bound, checked) => bound.countBreakdown(checked, limit),
          ),
        /* A sum or a group, read under the same rows and the same granted columns as `count`; a reader whose scope
           cannot say one refuses, never reads the rows to add them up. */
        aggregate: (request) =>
          read(
            () => aggregateFor(request),
            (bound, checked) => (bound.aggregate ? bound.aggregate(checked) : Promise.reject(new AppAccessDenied())),
          ),
        cte: (request) =>
          read(
            () => cteFor(request),
            (bound, checked) => (bound.cte ? bound.cte(checked) : Promise.reject(new AppAccessDenied())),
          ),
      };
      const writable = [...access.writable, ...(access.actions?.keys() ?? [])].some(
        (resource) => owner === undefined || resources.connectionFor(resource) === owner,
      );
      if (writable) {
        const ownerScope = (connection: string): RowScope =>
          Object.freeze(Object.fromEntries(Object.entries(rows).filter(([id]) => resources.connectionFor(id) === connection)));
        const execute = <T>(
          source: Adapter,
          connection: string,
          policy: RowScope,
          run: (tx: WriteTransaction) => Promise<T>,
        ): Promise<T> => {
          assertActive?.();
          if (typeof source.scopeTransaction !== 'function') throw new AppAccessDenied();
          const ownedAccess = captureAccess(access);
          const ids = new Map(
            full.tables.filter((table) => resources.connectionFor(table.id) === connection).map((table) => [table.id, table.id]),
          );
          const expected = mapScopeCatalog({ ...full, dialect: source.dialect }, ids);
          return source.scopeTransaction(policy, async (records, evidence) => {
            assertActive?.();
            assertScopeCatalog(expected, evidence);
            const authorized = authorizeTransaction(full, { ...ownedAccess, rows: undefined }, records);
            const { assertParentReads } = resourceChecks(full, ownedAccess);
            const readResult = <R>(result: Promise<R>): Promise<R> =>
              assertActive
                ? result.then((value) => {
                    assertActive();
                    return value;
                  })
                : result;
            // These checks execute inside the facade's failure accounting.
            // A callback that catches expiry must still roll back prior writes.
            const result = await runScopedTransactionFacade(
              {
                query: (request) => {
                  assertActive?.();
                  return readResult(authorized.query(request));
                },
                count: (table, filter) => {
                  assertActive?.();
                  return readResult(authorized.count(table, filter));
                },
                insert: (request) => {
                  assertActive?.();
                  assertParentReads(request.table, request.values, true);
                  return authorized.insert(request);
                },
                update: (request) => {
                  assertActive?.();
                  assertParentReads(request.table, request.values, false);
                  return authorized.update(request);
                },
                remove: (request) => {
                  assertActive?.();
                  return authorized.remove(request);
                },
              },
              run,
            );
            // Drain accepted work before the last check, while rollback is
            // still possible. Never turn a completed commit into a refusal.
            assertActive?.();
            return result;
          });
        };
        const single = <R extends { table: string }, T>(
          input: R,
          kind: 'insert' | 'update' | 'delete',
          run: (tx: WriteTransaction, request: R) => Promise<T>,
        ) => {
          assertActive?.();
          const request = snapshotScopedData(input);
          assertStaticWriteGrant(full, access, kind, request as unknown as InsertRequest | UpdateRequest | DeleteRequest);
          const connection = resources.connectionFor(request.table);
          if (owner !== undefined && connection !== owner) throw new AppAccessDenied();
          const source = owner === undefined ? resources.forConnection(connection) : underlying;
          return execute(source, connection, ownerScope(connection), (tx) => run(tx, request));
        };
        guarded.insert = (request: InsertRequest) => single(request, 'insert', (tx, input) => tx.insert(input));
        guarded.update = (request: UpdateRequest) => single(request, 'update', (tx, input) => tx.update(input));
        guarded.remove = (request: DeleteRequest) => single(request, 'delete', (tx, input) => tx.remove(input));
        // A composite reader cannot promise one atomic writer. Only an already
        // anchored/single-source adapter exposes this callback capability.
        if (typeof underlying.scopeTransaction === 'function')
          guarded.transaction = (run) => {
            if (owner === undefined && resources.connections.length !== 1) throw new AppAccessDenied();
            return execute(underlying, owner ?? resources.connections[0], scope, run);
          };
      }
      return guarded;
    }
    const guarded: Adapter = {
      dialect: underlying.dialect,
      introspect: async () => schema,
      close: async () => {},
      query: (request) => {
        const checked = queryFor(request);
        return audits ? underlying.query(checked).then((result) => audited(owner, checked, result)) : underlying.query(checked);
      },
      count: (table, filter, limit) => underlying.count(table, filterFor(table, filter), limit),
    };
    if (underlying.estimateCount)
      guarded.estimateCount = (table) => {
        assertRead(table);
        return underlying.estimateCount!(table);
      };
    if (underlying.profile)
      guarded.profile = (table, limits) => {
        assertAllFields(table);
        return underlying.profile!(table, limits);
      };
    if (underlying.runView)
      guarded.runView = (view, offset) => {
        const checked = viewFor(view);
        return audits
          ? underlying.runView!(checked, offset).then((result) => auditedView(owner, checked, offset, result))
          : underlying.runView!(checked, offset);
      };
    if (underlying.countView) guarded.countView = (view, limit) => underlying.countView!(viewFor(view), limit);
    if (underlying.runBreakdown) guarded.runBreakdown = (def, offset) => underlying.runBreakdown!(breakdownFor(def), offset);
    if (underlying.countBreakdown) guarded.countBreakdown = (def, limit) => underlying.countBreakdown!(breakdownFor(def), limit);
    if (underlying.aggregate) guarded.aggregate = (request) => underlying.aggregate!(aggregateFor(request));
    if (underlying.cte) guarded.cte = (request) => underlying.cte!(cteFor(request));
    /* Each item checked as `count` checks one — the table readable, every
       filtered field granted — before any of them reaches the statement. */
    if (underlying.countEach)
      guarded.countEach = (items, limit) =>
        underlying.countEach!(
          requestData(items).map((item) => ({ table: item.table, filter: filterFor(item.table, item.filter) })),
          limit,
        );
    if (underlying.insert || underlying.update || underlying.remove || underlying.transaction) {
      const writes = (writer: WriteTransaction) => authorizeTransaction(full, access, writer);
      if (underlying.insert || underlying.update || underlying.remove) {
        const methods = writes({
          query: (request) => underlying.query(request),
          count: (table, filter) => underlying.count(table, filter),
          insert: (request) => underlying.insert!(request),
          update: (request) => underlying.update!(request),
          remove: (request) => underlying.remove!(request),
        });
        if (underlying.insert) guarded.insert = methods.insert;
        if (underlying.update) guarded.update = methods.update;
        if (underlying.remove) guarded.remove = methods.remove;
      }
      if (underlying.transaction) guarded.transaction = (run) => underlying.transaction!((transaction) => run(writes(transaction)));
    }
    // Raw SQL and DDL are deliberately not part of the authorized App adapter.
    return guarded;
  };
  /* Outside the grant's own checks, so a byKey table is judged before anything is read; held from here, the same
     sets the grant was resolved with, so no later change to the caller's grant widens it. */
  const byKey = access.byKey?.size ? new Set(access.byKey) : undefined;
  const keyed = byKey ? captureAccess(access) : undefined;
  const preflight = (kind: 'insert' | 'update' | 'delete', request: InsertRequest | UpdateRequest | DeleteRequest) => {
    assertActive?.();
    assertStaticWriteGrant(full, access, kind, request);
  };
  const fenced = (adapter: Adapter): Adapter => {
    const out = byKey ? byKeyAdapter(adapter, full, keyed!, byKey) : adapter;
    registerWritePreflight(out, preflight);
    return out;
  };
  return {
    ...resources,
    schema,
    adapter: fenced(wrap(resources.adapter)),
    forConnection: (owner) => fenced(wrap(resources.forConnection(owner), owner)),
  };
}
