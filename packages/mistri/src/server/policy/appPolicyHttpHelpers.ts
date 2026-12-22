/**
 * Lightweight HTTP row-policy helpers used by generic HTTP routes.
 *
 * Kept separate from `appPolicyHttp.ts` (`loadHttpAppPolicy`) so servers that
 * do not run with `--policy` do not eagerly bundle or evaluate the policy
 * deployment loader, command trigger checks, or public placement modules.
 */
import type { Adapter } from '@mistriwork/engine/adapters/adapter.js';
import { readRecords } from '@mistriwork/engine/server/resourceReadOperations.js';
import { findTable, primaryKey, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { isRowPolicyApp, rowPolicyAppShape, type AppDef } from '../../shared/app.js';
import { appUsesCommands } from '../../shared/appCommandIds.js';
import { COMMAND_ROUTES } from '../../shared/commandRoutes.js';
import { AppAccessDenied, type ResourceAccess } from '../app/appAccess.js';
import type { AppPolicyContext } from './appPolicyContext.js';
import { AppRowPolicyDefinitionError } from './appRowPolicy.js';

/** Unsupported operations are refused by the route allowlist, never bound to
 * an ordinary writer. Generic grants and command grants remain independent. */
export function assertHttpRowPolicyApp(app: AppDef, commands = false): void {
  if (!isRowPolicyApp(app) || !rowPolicyAppShape(app) || (!commands && appUsesCommands(app))) {
    throw new AppRowPolicyDefinitionError();
  }
}

const readPosts = new Set([
  '/api/query',
  '/api/run',
  '/api/breakdown',
  '/api/breakdowns',
  '/api/view/run',
  '/api/pages/plan',
  '/api/pages/compose',
  '/api/pages/load',
  '/api/count',
  '/api/counts',
  /* The streamed export (engine http/exportRoute.ts): each batch a read of this facade, the scope ANDed into it as
     into a list's page, and the file's last write held until the context settles. */
  '/api/export',
  '/api/references',
  '/api/record-history',
  '/api/record-activity',
  '/api/record-flows',
  /* A decision's suggestions on a record (http/decisionRoutes.ts): each reads the record through this facade first, so
     a record or field the reader cannot see has none. Settling writes only the decision store's own row, after that
     read, never the record: Accept and Change run the answer command through the command routes. */
  '/api/record-decisions',
  '/api/record-decisions/marks',
  '/api/record-decisions/why',
  '/api/record-decisions/settle',
  '/api/inbox',
  '/api/inbox/read',
  /* An App-wide pick kept for the person (http/chooseRoutes.ts): validated through this reader, written to a store of its own. */
  '/api/choose',
  /* The assistant's routes are answered before this policy wraps a request (http/handler.ts OPEN_ROUTES,
     http/assistantRoutes.ts), so these entries and the three GETs below decide nothing today: they record that the
     routes were reviewed, should one ever be answered inside it. Each is the verified session's own conversations,
     and what a turn reads is a request back through `handle`, under this policy. `rename` and `delete` change a
     conversation in the assistant's store, never an App row; they are here as routes the policy lets through, not as reads. */
  '/api/assistant/turn',
  '/api/assistant/resolve',
  '/api/assistant/acted',
  '/api/assistant/about',
  '/api/assistant/rename',
  '/api/assistant/delete',
  '/api/assistant/memories',
  '/api/assistant/memories/delete',
  '/api/assistant/runs',
  '/api/assistant/runs/cancel',
  '/api/assistant/runs/resolve',
  '/api/assistant/runs/resume',
  '/api/assistant/runs/delete',
  '/api/assistant/automations/toggle',
  '/api/assistant/automations/run',
  '/api/assistant/automations/tick',
  '/api/assistant/evals/run',
  '/api/assistant/external/execute',
  '/api/assistant/mcp/discover',
  /* Live record presence heartbeats: verified against this policy's own live scope (live/livePresenceRoute.ts). */
  '/api/live/presence',
]);

const readGets = new Set([
  '/api/runtime',
  '/api/whoami',
  '/api/schema',
  '/api/app',
  '/api/views',
  '/api/pages',
  '/api/pages/relations',
  '/api/pages/suggested',
  '/api/layouts',
  '/api/pages/saved',
  '/api/filters',
  '/api/file',
  /* Live sync's stream: its authority is this context's, its probes reads in contexts of their own (live/liveRoute.ts). */
  '/api/live',
  '/api/live/presence',
  '/api/search',
  '/api/assistant',
  '/api/assistant/conversation',
  '/api/assistant/search',
  '/api/assistant/memories',
  '/api/assistant/runs',
  '/api/assistant/runs/detail',
  '/api/assistant/runs/stream',
  '/api/assistant/runs/trace',
  '/api/assistant/automations',
  '/api/assistant/usage',
  '/api/assistant/knowledge',
]);

/** An allowlist makes new HTTP routes opt in to the policy review, not out. */
export function httpRowPolicyAllows(method: string | undefined, path: string, commands = false): boolean {
  if (path === '/api/assistant/knowledge' || path.startsWith('/api/assistant/knowledge/')) {
    return method === 'GET' || method === 'POST' || method === 'DELETE';
  }
  if (path === '/api/record-comments' || path.startsWith('/api/record-comments/')) {
    return method === 'GET' || method === 'POST' || method === 'PATCH' || method === 'DELETE';
  }
  return method === 'POST'
    ? readPosts.has(path) ||
        ['/api/update', '/api/insert', '/api/file/upload', '/api/delete', '/api/revert', '/api/import', '/api/filters/save'].includes(
          path,
        ) ||
        (commands &&
          [
            '/api/commands/prepare',
            '/api/commands/execute',
            '/api/commands/status',
            '/api/commands/availability',
            COMMAND_ROUTES.draft,
            /* A step's check reads the answers alone, never a row (commands/commandCheck.ts), under this principal's grants. */
            COMMAND_ROUTES.check,
            /* Proposals of the commands this principal is granted, decided in the context's own transaction. */
            COMMAND_ROUTES.proposals,
            COMMAND_ROUTES.approveProposal,
            COMMAND_ROUTES.dismissProposal,
            COMMAND_ROUTES.confirmProvenance,
          ].includes(path))
    : (method === 'GET' || method === 'HEAD') && readGets.has(path);
}

/** The existing read handlers receive only the verified, expiring read facade.
 * No raw SQL, writer, physical source adapter or estimated global count exists. */
export function httpPolicyReads(context: AppPolicyContext): { adapter: Adapter; access: ResourceAccess } {
  const data = context.data;
  return {
    adapter: Object.freeze({
      dialect: context.schema.dialect,
      introspect: async () => context.schema,
      close: async () => {
        throw new AppAccessDenied();
      },
      query: data.query,
      count: data.count,
      runView: data.runView,
      countView: data.countView,
      runBreakdown: data.runBreakdown,
      countBreakdown: data.countBreakdown,
      ...(data.aggregate ? { aggregate: data.aggregate } : {}),
      ...(data.cte ? { cte: data.cte } : {}),
    }),
    access: {
      readable: new Set(context.schema.tables.map((table) => table.id)),
      writable: new Set<string>(),
      fields: new Map(
        context.schema.tables.map((table) => [
          table.id,
          { read: new Set(table.columns.map((column) => column.name)), write: new Set<string>() },
        ]),
      ),
      // What the App payload keeps drawn: nothing here writes (this facade has no writer).
      ...(context.actions ? { actions: context.actions } : {}),
    },
  };
}

/** Exact-root validation is shared by the admission-only read and by callers
 * that need the admitted row. It deliberately permits neither alternate keys
 * nor an extra caller-supplied condition. */
function policyRecordRequest(schema: DatabaseSchema, tableId: string, key: unknown) {
  const table = findTable(schema, tableId);
  const columns = table && primaryKey(table);
  if (!columns?.length || !key || typeof key !== 'object' || Array.isArray(key)) throw new AppAccessDenied();
  const values = key as Record<string, unknown>;
  if (
    Object.keys(values).length !== columns.length ||
    columns.some(
      (column) =>
        !Object.hasOwn(values, column) ||
        !(typeof values[column] === 'string' || (typeof values[column] === 'number' && Number.isFinite(values[column]))),
    )
  ) {
    throw new AppAccessDenied();
  }
  return {
    table: tableId,
    columns,
    filter: { groups: [columns.map((column) => ({ column, op: '=' as const, value: values[column] as string | number }))] },
  };
}

/** Related-record endpoints must authorize their root as well as each child
 * query. A visible child alone does not authorize a guessed parent record. */
export async function requireHttpPolicyRecord(adapter: Adapter, schema: DatabaseSchema, tableId: string, key: unknown): Promise<void> {
  const request = policyRecordRequest(schema, tableId, key);
  const result = await adapter.query({ ...request, limit: 1, offset: 0 });
  if (!result.rows.length) throw new AppAccessDenied();
}

/** Read an exact, policy-admitted root once when its values are needed for a
 * related operation. The projection remains schema- and facade-validated by
 * readRecords; a missing or hidden row stays an opaque access refusal. */
export async function readHttpPolicyRecord(
  adapter: Adapter,
  schema: DatabaseSchema,
  tableId: string,
  key: unknown,
  wanted: readonly string[],
): Promise<Record<string, unknown>> {
  const request = policyRecordRequest(schema, tableId, key);
  const { result } = await readRecords(adapter, schema, {
    ...request,
    columns: [...new Set([...request.columns, ...wanted])],
    limit: 1,
    offset: 0,
  });
  if (result.rows.length !== 1) throw new AppAccessDenied();
  return result.rows[0];
}
