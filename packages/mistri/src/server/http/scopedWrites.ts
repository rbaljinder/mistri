/**
 * Writes under a row policy: the data-changing routes, answered by the
 * policy's own update facade inside its context rather than by the ordinary
 * write path. First in the chain because the context is already open and
 * nothing below it may see these bodies. A file upload is one of them: its
 * row is an insert like any other, so the policy that judges an insert
 * judges it, and nothing else may write a file under a row policy.
 */
import type { IncomingMessage } from 'node:http';
import { columnCaption } from '@mistriwork/engine/shared/columnCaption.js';
import { findTable, isFlagColumn } from '@mistriwork/engine/shared/schema.js';
import { AppAccessDenied } from '../app/appAccess.js';
import { signedInAs } from '../app/appStamps.js';
import { clockNow } from '@mistriwork/engine/server/http/clock.js';
import { attributeAction } from '@mistriwork/engine/adapters/writeAttribution.js';
import { updateActionLabel } from '../recordHistory.js';
import { FILE_UPLOAD_BODY, FILE_UPLOAD_PATH, readJson, send, sendResource } from '@mistriwork/engine/server/http/reply.js';
import { uploadValues } from './fileRows.js';
import { readUploadParent } from '../files/uploadParent.js';
import { fileStoreTrouble, placeFile, writePlaced } from '../files/fileStorage.js';
import { appFileRules } from '../../shared/appResourceRules.js';
import type { RequestContext } from '@mistriwork/engine/server/http/context.js';
import { judgeLines } from './formLinesWrite.js';
import type { LineCollection } from '@mistriwork/engine/server/recordWriteOperations.js';
import { insertOnce, visibleKey } from '../../adapters/receipts/insertReceipt.js';
import { invalidatePublicTables } from './publicPageCache.js';

let assistantAutomationsMod: Promise<typeof import('../assistant/assistantAutomations.js')> | undefined;
const loadAssistantAutomations = () => (assistantAutomationsMod ??= import('../assistant/assistantAutomations.js'));

/**
 * What the App calls a column of the table a Save or New is writing, by request: the handler's refusal says a
 * required field by it (appErrors.ts namedRequired). Only a column of that table on this principal's own catalog has
 * one, so no physical name or hidden column is said.
 */
const writtenCaptions = new WeakMap<IncomingMessage, (column: string) => string | undefined>();
export const writtenCaption = (req: IncomingMessage) => writtenCaptions.get(req);

export async function scopedWriteRoutes(ctx: RequestContext): Promise<boolean> {
  const { req, res, path, policy, policyContext } = ctx;

  if (policyContext && ['/api/update', '/api/insert', '/api/delete', '/api/revert', FILE_UPLOAD_PATH].includes(path)) {
    res.setHeader('x-mistri-app', policy!.appId);
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      if (req.aborted || res.destroyed) abort();
      const body = await readJson(req, path === FILE_UPLOAD_PATH ? FILE_UPLOAD_BODY : undefined);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppAccessDenied();
      if (Object.hasOwn(body, 'app') && body.app !== policy!.appId) throw new AppAccessDenied();
      if ((path === '/api/insert' || path === '/api/update') && typeof body.table === 'string') {
        const written = policyContext.schema.tables.find((table) => table.id === body.table);
        const host = ctx.appHosts?.find((candidate) => candidate.app.app.id === policy!.appId);
        if (written && host)
          writtenCaptions.set(req, (column) =>
            written.columns.some((at) => at.name === column)
              ? columnCaption(host.app.app.resources ?? {}, policyContext.schema, written.id, column)
              : undefined,
          );
      }
      // An action's stamps: the server's clock and the verified session's person, never the body's.
      const who = signedInAs(ctx.identity);
      const account = who ? ctx.identity.id : undefined;
      const moment = () => ({ now: clockNow(), ...(who ? { who } : {}), ...(account ? { account } : {}) });
      /* A record's lines (formLinesWrite.ts), judged on this principal's own catalog and grants:
         each row is then written as the policy writes that row alone. */
      let lines: LineCollection[] | undefined;
      if (path === '/api/insert' && Object.hasOwn(body, 'lines')) {
        const host = ctx.appHosts?.find((candidate) => candidate.app.app.id === policy!.appId);
        if (!host) throw new AppAccessDenied();
        const { schema } = policyContext;
        const judged = judgeLines(
          {
            app: host.app.app,
            schema,
            refused: (child) => (policy!.updates.canInsert(policyContext, child) ? undefined : 'This App does not add these lines here.'),
          },
          typeof body.table === 'string' ? schema.tables.find((table) => table.id === body.table)?.id : undefined,
          body.lines,
        );
        if ('error' in judged) {
          send(res, judged.status, { error: judged.error });
          return true;
        }
        lines = judged.lines;
        delete body.lines;
      }
      /* Committed: the record's search document follows it, and each line's
         follows that line, as after any other write (dataWriteRoutes.ts). */
      const indexed = (table: string, key: Record<string, unknown>, written?: readonly LineCollection[]) => {
        policy!.indexed(table, key);
        const mutated = [table];
        for (const line of written ?? []) {
          if (line.written?.length) mutated.push(line.table);
          for (const lineKey of line.written ?? []) policy!.indexed(line.table, lineKey);
        }
        invalidatePublicTables(ctx.registry, policy!.appId, mutated);
      };
      const normalizeFlags = <Row extends Record<string, unknown>>(tableName: string, row: Row): Row => {
        if (policyContext.schema.dialect !== 'sqlite') return row;
        const flags = (findTable(policyContext.schema, tableName)?.columns ?? []).filter((c) => isFlagColumn(c)).map((c) => c.name);
        if (!flags.length) return row;
        let changed = false;
        const out: Record<string, unknown> = { ...row };
        for (const col of flags) {
          if (!Object.hasOwn(out, col)) continue;
          if (out[col] === 1) {
            out[col] = true;
            changed = true;
          } else if (out[col] === 0) {
            out[col] = false;
            changed = true;
          }
        }
        return (changed ? out : row) as Row;
      };
      if (path === '/api/update') {
        const host = ctx.appHosts?.find((candidate) => candidate.app.app.id === policy!.appId);
        const updated = await attributeAction(host && updateActionLabel(host.app.app, body.table, body.values), () =>
          policy!.updates.update(policyContext, body, controller.signal, moment),
        );
        indexed(body.table as string, body.key as Record<string, unknown>);
        if (host?.app.app.assistant) {
          void loadAssistantAutomations().then(({ onScopedRecordWritten }) =>
            onScopedRecordWritten(ctx, host, 'update', body.table as string, body.key as Record<string, unknown>, body.values),
          );
        }
        const tableName = body.table as string;
        sendResource(res, path, 200, {
          ...updated,
          applied: normalizeFlags(tableName, updated.applied),
        });
        return true;
      }
      if (path === '/api/insert') {
        const host = ctx.appHosts?.find((candidate) => candidate.app.app.id === policy!.appId);
        // Before the policy takes its fields out of it.
        const request = [body.table, body.values, lines?.map((line) => [line.table, line.rows])];
        const once = await insertOnce(
          { key: req.headers['idempotency-key'], app: policy!.appId, ...(account ? { person: account } : {}), request },
          () => policy!.updates.insert(policyContext, body, controller.signal, lines, moment),
        );
        if ('repeated' in once) {
          sendResource(res, path, 200, {
            key: visibleKey(once.repeated, findTable(policyContext.schema, body.table as string)?.columns),
            applied: {},
          });
          return true;
        }
        const inserted = once.saved;
        indexed(body.table as string, inserted.key, lines);
        if (host?.app.app.assistant) {
          void loadAssistantAutomations().then(({ onScopedRecordWritten }) =>
            onScopedRecordWritten(ctx, host, 'create', body.table as string, inserted.key, body.values),
          );
        }
        const tableName = body.table as string;
        sendResource(res, path, 200, {
          ...inserted,
          applied: normalizeFlags(tableName, inserted.applied),
          ...(inserted.row ? { row: normalizeFlags(tableName, inserted.row) } : {}),
        });
        return true;
      }
      if (path === FILE_UPLOAD_PATH) {
        /* Judged before the file is read: a table this principal may not add
           rows to is refused as any insert is, not told why the bytes are
           wrong. The rule is read off the principal's own catalog, so a file
           whose columns it cannot see is not a file it can upload. */
        const table = body.table;
        if (
          Object.keys(body).some((key) => !['app', 'table', 'values', 'file', 'parent'].includes(key)) ||
          typeof table !== 'string' ||
          !policy!.updates.canInsert(policyContext, table)
        )
          throw new AppAccessDenied();
        const host = ctx.appHosts?.find((candidate) => candidate.app.app.id === policy!.appId);
        const rule = host && appFileRules(host.app.app, policyContext.schema).rules.get(table);
        if (!rule) throw new AppAccessDenied();
        const upload = uploadValues(rule, body);
        if ('error' in upload) {
          send(res, upload.status, { error: upload.error });
          return true;
        }
        /* The record the list hangs off is the list's to say, once, and is read as this principal in the write's own
           transaction (appPolicyUpdates.ts): the link is written from it (files/uploadParent.ts). */
        const named = readUploadParent(body);
        if ('error' in named) {
          send(res, named.status, { error: named.error });
          return true;
        }
        /* Into the bucket before the row is written, when the resource keeps its bytes there (files/fileStorage.ts). */
        let placed: Awaited<ReturnType<typeof placeFile>>;
        try {
          placed = await placeFile(rule, upload.values, { app: policy!.appId });
        } catch (error) {
          const trouble = fileStoreTrouble(error, 'stored');
          if (!trouble) throw error;
          send(res, 503, { error: trouble });
          return true;
        }
        const added = await writePlaced(placed, (values) =>
          policy!.updates.insert(policyContext, { table, values: values as typeof upload.values }, controller.signal, undefined, moment, {
            ...(named.parent ? { parent: named.parent } : {}),
          }),
        );
        indexed(table, added.key);
        /* The bytes just sent are not sent back: the reply names the row, and
           the file is read through /api/file like any other. */
        const drop = <Row extends Record<string, unknown>>(row: Row): Row =>
          normalizeFlags(
            table,
            Object.fromEntries(
              Object.entries(row).filter(([column]) => ![rule.content, rule.thumbnail, rule.object, rule.hash].includes(column)),
            ) as Row,
          );
        sendResource(res, '/api/insert', 200, { key: added.key, row: drop(added.row), applied: drop(added.applied) });
        return true;
      }
      if (path === '/api/delete') {
        const removed = await policy!.updates.remove(policyContext, body, controller.signal);
        // The record is gone: its document goes with it.
        if (removed.deleted) indexed(body.table as string, body.key as Record<string, unknown>);
        sendResource(res, path, 200, removed);
        return true;
      }
      // An App has no Undo: a save is corrected by another save.
      send(res, 404, { error: 'An App has no Undo.' });
      return true;
    } finally {
      req.off('aborted', abort);
      res.off('close', abort);
    }
  }

  return false;
}
