/**
 * Write route handlers for the tenant HTTP data server: business commands,
 * bulk import, inline record insert/update/delete/revert, and file uploads.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { InsertRequest, InsertResult, UpdateRequest, UpdateResult } from '@mistriwork/engine/adapters/adapter.js';
import { attributeAction, attributeWrites } from '@mistriwork/engine/adapters/writeAttribution.js';
import { denyTenant } from '@mistriwork/engine/server/evidence.js';
import { FILE_UPLOAD_PATH } from '@mistriwork/engine/server/http/reply.js';
import type { LineCollection } from '@mistriwork/engine/server/recordWriteOperations.js';
import { serverRequest } from '@mistriwork/engine/server/serverRequests.js';
import { findTable, isFlagColumn } from '@mistriwork/engine/shared/schema.js';
import type { AppDef } from '../../shared/app.js';
import { appSurfaceForRealm } from '../../shared/appTenancy.js';
import { PLATFORM_TENANT_ID, type TenantContextAssertion, type TenantContextReply } from '../../shared/tenantContext.js';
import { insertOnce, visibleKey } from '../../adapters/receipts/insertReceipt.js';
import { CHOICE_HEADER } from '../app/appChoices.js';
import type { compileAppStamps } from '../app/appStamps.js';
import { pickedLocale, signedInLocales } from '../app/readerLocale.js';
import type { VerifiedSessionInstance } from '../auth/auth.js';
import { hearingWrites, WRITES_HEADER, writesHeader } from '../commands/commandWrites.js';
import { fileStoreTrouble, placeFile, writePlaced } from '../files/fileStorage.js';
import { readUploadParent } from '../files/uploadParent.js';
import { shownWrite } from '../http/fileRows.js';
import { judgeLines } from '../http/formLinesWrite.js';
import { PAGE_HEADER, pageManifestRefusal } from '../http/pageLoad.js';
import { commandActionLabel, updateActionLabel } from '../recordHistory.js';
import type { createTenantContexts } from './tenantContexts.js';
import { measureTenantUsedStorage, readTenantUpload, tenantCommandRoute } from './tenantDraftHttp.js';
import type { captureTenantEnrollment } from './tenantEnrollment.js';
import type { TenantHttpOptions } from './tenantHttpOptions.js';
import { TENANT_COMMAND_ROUTES as commands } from './tenantHttpRoutes.js';
import type { tenantImporter } from './tenantImport.js';
import type { PlatformReadContext } from './tenantPlatformReadRuntime.js';
import { enforceTenantUploadQuota } from './tenantQuotaEnforcement.js';
import { readAdapter } from './tenantReadAdapter.js';
import type { TenantReadContext } from './tenantReadRuntime.js';
import { tenantServedSchema } from './tenantServedSchema.js';
import { invalid, ownerHeaders, send, sendResource } from './tenantWire.js';

type CapturedEnrollment = ReturnType<typeof captureTenantEnrollment<IncomingMessage>>;

interface TenantWriteRouteParams {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  input: Record<string, unknown>;
  platform: boolean;
  selectors: string[];
  expected: TenantContextAssertion;
  signal: AbortSignal;
  app: AppDef;
  pages: CapturedEnrollment['pages'];
  ownership: CapturedEnrollment['ownership'];
  contexts: ReturnType<typeof createTenantContexts<IncomingMessage>>;
  tenantImport: ReturnType<typeof tenantImporter>;
  verified: (req: IncomingMessage) => Promise<VerifiedSessionInstance | null>;
  nameOf: (req: IncomingMessage) => string | undefined;
  appNow: () => Date;
  uploadStamps: ReturnType<typeof compileAppStamps>;
  uploadsMeOwned: boolean;
  quotaPolicy: TenantHttpOptions['quotas'];
  usedStorageBytes: TenantHttpOptions['usedStorageBytes'];
  renderLinks: TenantHttpOptions['renderLinks'];
  onCompletedWrite: () => void;
  onWrittenTable: (table: string) => void;
}

/** Handles tenant and platform write routes (commands, import, insert, update, delete, revert, and file uploads). */
export async function handleTenantWriteRoute({
  req,
  res,
  path,
  input,
  platform,
  selectors,
  expected,
  signal,
  app,
  pages,
  ownership,
  contexts,
  tenantImport,
  verified,
  nameOf,
  appNow,
  uploadStamps,
  uploadsMeOwned,
  quotaPolicy,
  usedStorageBytes,
  renderLinks,
  onCompletedWrite,
  onWrittenTable,
}: TenantWriteRouteParams): Promise<void> {
  /* Who a write is, for the record history its transaction keeps
     (tenantRecordHistoryStore.ts): the verified session's account, never a
     request's word, and a command's writes under its action's label. Its
     name is the sign-in store's for that same proof, as the greeting's is:
     a history kept without one said "Someone". */
  const session = await verified(req);
  const name = session ? nameOf(req) : undefined;
  const attributed = <T>(work: () => Promise<T>, action?: string): Promise<T> =>
    attributeWrites({ via: 'app', ...(session ? { actor: session.identity.who, ...(name ? { name } : {}) } : {}) }, () =>
      attributeAction(action, work),
    );
  const writeContext = <T>(run: (context: TenantReadContext | PlatformReadContext) => T | Promise<T>) =>
    platform
      ? contexts.withPlatformContext(req, expected, (context: PlatformReadContext) => run(context))
      : contexts.withContext(req, selectors, expected, (context: TenantReadContext) => run(context));
  if (commands.has(path)) {
    /* A command a free-form page runs says so (x-mistri-page), and is held to the page's declared commands as a
       single-database App's is (http/handler.ts): the roles are the lease's own, the page found in its realm. */
    if (req.headers[PAGE_HEADER] !== undefined) {
      const surface = appSurfaceForRealm(app, pages, platform ? 'platform' : 'tenant').app;
      const peeked = contexts.peekRoles(platform, selectors, expected);
      const fastAllowed =
        peeked !== undefined &&
        pageManifestRefusal({ app: surface, roles: peeked, header: req.headers[PAGE_HEADER], path, body: input }) === undefined;
      if (!fastAllowed) {
        const refused = (
          await writeContext((context) =>
            pageManifestRefusal({
              app: surface,
              roles: context.principal.roles,
              header: req.headers[PAGE_HEADER],
              path,
              body: input,
            }),
          )
        ).value;
        if (refused) return send(req, res, refused.status, refused.body);
      }
    }
    /* What this member picked (the cookie), for `ctx.locale` where their row names none (tenantCommands.ts scopedLocale). */
    const picked = pickedLocale(app, req, signedInLocales(app));
    /* And who they are by name, off the verified session (`actor.name`): a window onto the sign-in store, never input. */
    const named = nameOf(req);
    const chosenHeader = req.headers[CHOICE_HEADER];
    const execution = {
      signal,
      ...(picked ? { locale: picked } : {}),
      ...(named ? { name: named } : {}),
      ...(typeof chosenHeader === 'string' ? { chosenHeader } : {}),
    };
    if (path === '/api/commands/files' && quotaPolicy && !platform && selectors.length === 1) {
      const rawFile = input.file;
      const rawData =
        rawFile && typeof rawFile === 'object' && !Array.isArray(rawFile) ? (rawFile as Record<string, unknown>).data : undefined;
      if (typeof rawData === 'string' && rawData.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(rawData)) {
        const addingBytes = Buffer.from(rawData, 'base64').byteLength;
        const tenantId = selectors[0]!;
        const usedBytes = usedStorageBytes
          ? await usedStorageBytes(tenantId)
          : (
              await contexts.withContext(req, selectors, expected, (context) =>
                measureTenantUsedStorage(app, tenantServedSchema(context, app, appNow()), readAdapter(context)),
              )
            ).value;
        const uploadDecision = await enforceTenantUploadQuota({
          policy: quotaPolicy,
          tenantId,
          usedBytes,
          addingBytes,
          res,
        });
        if (!uploadDecision.ok) return;
      }
    }
    /* What an executed command wrote, for the page that ran it (commands/commandWrites.ts). */
    const result = await hearingWrites(async (heard) => {
      const answered = await attributed(
        () => tenantCommandRoute(contexts, { path, platform, req, selectors, expected, input, execution }),
        commandActionLabel(app, input),
      );
      const wrote = path.endsWith('/execute') ? writesHeader(app, heard, answered.value) : undefined;
      if (wrote !== undefined && !res.headersSent) res.setHeader(WRITES_HEADER, wrote);
      return answered;
    });
    // A proposal decided or a mark confirmed wrote too; a list of proposals wrote nothing a retry could repeat.
    if (
      path.endsWith('/execute') ||
      path.endsWith('/draft') ||
      path.startsWith('/api/commands/proposals/') ||
      path === '/api/commands/provenance/confirm'
    ) {
      onCompletedWrite();
    }
    // A file refused is answered in the ordinary host's words and status (commands/stagedFileHttp.ts).
    if (path.endsWith('/files') && result.value && typeof result.value === 'object' && 'refused' in result.value) {
      const { status, code, message } = (result.value as { refused: { status: number; code: string; message: string } }).refused;
      return send(req, res, status, { code, error: message }, ownerHeaders(result.context));
    }
    // A link the command minted is shown to the member who minted it, as the URL the record's customer opens.
    const value = renderLinks ? await renderLinks(result.value, result.context.tenantId) : result.value;
    return send(req, res, 200, value, ownerHeaders(result.context));
  }
  /* The platform realm's generic edit is Save, New and Delete on its own rows, judged by its
     lease's own catalog and grants. Import, Undo and an upload are not part of it: a bulk load, a replay
     across tenants and a file under a tenant's prefix each have no platform answer, so they are refused. */
  if (platform && (path === '/api/import' || path === '/api/revert' || path === FILE_UPLOAD_PATH)) return invalid(403);
  if (path === '/api/import') {
    const imported = await tenantImport(req, selectors, expected, input, attributed, signal);
    if (imported.refused) return send(req, res, imported.refused.status, { error: imported.refused.message });
    return send(req, res, 200, imported.report, ownerHeaders(imported.context!));
  }
  if ((path === '/api/insert' || path === '/api/update') && typeof input.table === 'string') onWrittenTable(input.table);
  /* A record's lines (formLinesWrite.ts), judged on the lease's own catalog and grants; each row is then
     written in the record's transaction as this member could write it alone (tenantRecordHistory.ts). */
  let lines: LineCollection[] | undefined;
  if (path === '/api/insert' && input.lines !== undefined) {
    const judged = (
      await writeContext((context) => {
        const schema = tenantServedSchema(context, app, appNow());
        const granted = (child: string) => context.capabilities?.resources[child];
        return judgeLines(
          {
            app,
            schema,
            refused: (child) => (granted(child)?.insertable ? undefined : 'This App does not add these lines here.'),
          },
          typeof input.table === 'string' ? findTable(schema, input.table)?.id : undefined,
          input.lines,
        );
      })
    ).value;
    if ('error' in judged) return send(req, res, judged.status, { error: judged.error });
    lines = judged.lines;
  }
  const normalizeWriteFlags = <Row extends Record<string, unknown>>(tableName: unknown, row: Row): Row => {
    if (ownership.schema.dialect !== 'sqlite' || typeof tableName !== 'string') return row;
    const flags = (findTable(ownership.schema, tableName)?.columns ?? []).filter((c) => isFlagColumn(c)).map((c) => c.name);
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
    const values = input.values ?? (typeof input.column === 'string' ? { [input.column]: input.value ?? null } : {});
    const change = {
      table: input.table,
      key: input.key,
      values,
      ...(input.expected === undefined ? {} : { expected: input.expected }),
    } as UpdateRequest;
    const result: { value: { result: UpdateResult; undoId?: string }; context: TenantContextReply } = await attributed(
      () => (platform ? contexts.updatePlatform(req, expected, change) : contexts.update(req, selectors, expected, change)),
      updateActionLabel(app, input.table, values),
    );
    onCompletedWrite();
    return sendResource(
      req,
      res,
      path,
      {
        affected: result.value.result.affected,
        applied: normalizeWriteFlags(input.table, shownWrite(app, input.table, result.value.result.applied)),
        ...(result.value.undoId === undefined ? {} : { undoId: result.value.undoId }),
      },
      result.context,
    );
  }
  /* A file into a file resource: the upload read as the single-App host reads it (http/fileRows.ts), then
     an insert like any other on this lease — the tenant stamped, the member's grants held, its history kept
     without the bytes (an image of a row with a file in it is not kept: tenantInverseImages.ts). */
  let inserted = { table: input.table, values: input.values, ...(lines ? { lines } : {}) } as unknown as InsertRequest;
  let placed: Awaited<ReturnType<typeof placeFile>> | undefined;
  if (path === FILE_UPLOAD_PATH) {
    /* The record the list hangs off is read on this lease, and the file's columns, link and stamps are built from what
       was read (tenantDraftHttp.ts readTenantUpload). */
    const named = readUploadParent(input);
    if ('error' in named) return send(req, res, named.status, { error: named.error });
    const read = (
      await contexts.withContext(req, selectors, expected, (context) =>
        readTenantUpload(context, readAdapter(context), {
          app,
          input,
          parent: named.parent,
          stamps: uploadStamps,
          meOwned: uploadsMeOwned,
          now: appNow(),
          who: session?.identity.who,
          measureUsedStorage: Boolean(quotaPolicy && !usedStorageBytes),
        }),
      )
    ).value;
    const { rule, tableId, tenantId } = read;
    if ('error' in read.upload) return send(req, res, read.upload.status, { error: read.upload.error });
    /* The lease hands back a copy of what its callback returned, and the server's mark (serverRequests.ts) is on
       the object, not in it: these are the values the server built above (the file's own columns, its hash, the
       link and the stamps), so they are marked again, or the hash would be refused as a column the request named. */
    const upload = { values: serverRequest({ ...read.upload.values }) };
    if (typeof tenantId !== 'string') return denyTenant();
    if (quotaPolicy) {
      const sized = rule?.size ? read.upload.values[rule.size] : undefined;
      const rawContent = rule?.content ? read.upload.values[rule.content] : undefined;
      const addingBytes =
        typeof sized === 'number' && Number.isSafeInteger(sized) && sized >= 0
          ? sized
          : rawContent instanceof Uint8Array
            ? rawContent.byteLength
            : 0;
      const usedBytes = usedStorageBytes ? await usedStorageBytes(tenantId) : (read.usedBytes ?? 0);
      const uploadDecision = await enforceTenantUploadQuota({
        policy: quotaPolicy,
        tenantId,
        usedBytes,
        addingBytes,
        res,
      });
      if (!uploadDecision.ok) return;
    }
    /* Into the bucket under this tenant's prefix before the row is written (files/fileStorage.ts). */
    try {
      placed = await placeFile(rule!, upload.values, { app: app.id, tenant: tenantId });
    } catch (error) {
      const trouble = fileStoreTrouble(error, 'stored');
      if (!trouble) throw error;
      return send(req, res, 503, { error: trouble });
    }
    inserted = { table: tableId!, values: placed.values } as InsertRequest;
  }
  if (path === '/api/insert' || path === FILE_UPLOAD_PATH) {
    const insert = (): Promise<{ value: { result: InsertResult; undoId?: string }; context: TenantContextReply }> =>
      attributed(() => (platform ? contexts.insertPlatform(req, expected, inserted) : contexts.insert(req, selectors, expected, inserted)));
    const once = placed
      ? { saved: await writePlaced(placed, insert) }
      : await insertOnce(
          {
            key: req.headers['idempotency-key'],
            app: app.id,
            tenant: platform ? PLATFORM_TENANT_ID : (selectors[0] ?? ''),
            person: session?.identity.id ?? session?.identity.who ?? '',
            request: [input.table, input.values, input.lines],
          },
          insert,
        );
    onCompletedWrite();
    if ('repeated' in once) {
      // Said under the lease in hand, by its own catalog: the receipt names the stored key, its tenant's column too.
      const told = await writeContext((context) =>
        visibleKey(once.repeated, findTable(tenantServedSchema(context, app, appNow()), String(input.table))?.columns),
      );
      return sendResource(req, res, '/api/insert', { key: told.value, applied: {} }, told.context);
    }
    const result = once.saved;
    return sendResource(
      req,
      res,
      '/api/insert',
      {
        key: result.value.result.key,
        applied: normalizeWriteFlags(input.table, shownWrite(app, input.table, result.value.result.applied)),
        ...(result.value.result.row === undefined
          ? {}
          : { row: normalizeWriteFlags(input.table, shownWrite(app, input.table, result.value.result.row)) }),
        ...(result.value.undoId === undefined ? {} : { undoId: result.value.undoId }),
      },
      result.context,
    );
  }
  if (path === '/api/delete') {
    if (input.confirm !== undefined && typeof input.confirm !== 'boolean') return invalid();
    const target = { table: input.table, key: input.key } as Parameters<typeof contexts.remove>[3];
    if (input.confirm !== true) {
      const result = platform
        ? await contexts.previewRemovePlatform(req, expected, target)
        : await contexts.previewRemove(req, selectors, expected, target);
      return sendResource(req, res, path, result.value, result.context);
    }
    const result: { value: { result: { affected: number }; undoId?: string }; context: TenantContextReply } = await attributed(() =>
      platform ? contexts.removePlatform(req, expected, target) : contexts.remove(req, selectors, expected, target),
    );
    onCompletedWrite();
    return sendResource(
      req,
      res,
      path,
      {
        impact: [],
        deleted: true,
        ...result.value.result,
        ...(result.value.undoId === undefined ? {} : { undoId: result.value.undoId }),
      },
      result.context,
    );
  }
  if (input.confirm !== undefined && typeof input.confirm !== 'boolean') return invalid();
  if (input.expectedId !== undefined && typeof input.expectedId !== 'string') return invalid();
  if (input.confirm === true) {
    const result = await attributed(() => contexts.undo(req, selectors, expected, { expectedId: input.expectedId as string }), 'Undo');
    onCompletedWrite();
    return sendResource(req, res, '/api/revert', result.value, result.context);
  }
  const result = await contexts.preview(req, selectors, expected, input.limit === undefined ? {} : { limit: input.limit as number });
  return sendResource(req, res, '/api/revert', { reverted: false, ...result.value }, result.context);
}
