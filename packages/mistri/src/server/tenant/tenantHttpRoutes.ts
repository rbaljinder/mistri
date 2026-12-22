/**
 * The routes a tenant App's server answers (tenantHttp.ts), by kind — the
 * context's controls, reads, writes, commands and metadata — and the fields
 * each one's body may carry: a body naming any other field is refused before
 * anything reads it.
 */
import { recordRefusalCause, tenantRecord } from '@mistriwork/engine/server/evidence.js';
import { FILE_READ_PATH, FILE_UPLOAD_PATH } from '@mistriwork/engine/server/http/reply.js';
import { PAGE_STEP_FIELDS } from '@mistriwork/engine/shared/keysetPage.js';
import { PAGE_LOAD_PATH } from '@mistriwork/engine/shared/pageRoutes.js';
import { CHOOSE_PATH } from '../app/appChoosing.js';
import { IMPORT_LIMITS } from '../../shared/appImportDeclaration.js';
import { TENANT_BOOT_PATH, TENANT_ENTER_PATH } from '../../shared/tenantBoot.js';
import { DECISION_PATHS } from '../http/decisionRoutes.js';

export const TENANT_CONTROL_ROUTES: ReadonlySet<string> = new Set([
  '/api/tenant/bootstrap',
  TENANT_ENTER_PATH,
  '/api/tenant/context/open',
  '/api/tenant/context/switch',
  '/api/tenant/context/recover',
  '/api/tenant/context/renew',
  '/api/tenant/context/release',
  '/api/tenant/context/resume',
]);
/* `/api/breakdowns` is a dashboard's cards in one request: one admission and
   one context where each card was a request of its own. Not on a support lease,
   whose every read is ledgered as the one read it is (below). */
export const TENANT_READ_ROUTES: ReadonlySet<string> = new Set([
  '/api/query',
  '/api/count',
  '/api/counts',
  '/api/run',
  '/api/view/run',
  '/api/breakdown',
  '/api/breakdowns',
  FILE_READ_PATH,
]);
/* The streamed export (engine http/exportRoute.ts), on a member's or the platform realm's lease: each batch a read of
   the lease's own reader, the file's last write held until its context settles (tenantHttp.ts). Not a read of the page
   boot's batch, which answers JSON, nor on a support lease, whose every read is ledgered as the one read it is. */
export const TENANT_EXPORT_PATH = '/api/export';
/* The file travels as JSON text, where a quote or a line break is written with two characters (http/importRoutes.ts). */
export const IMPORT_BODY = IMPORT_LIMITS.bytes * 2 + 64 * 1024;
/* Two raster logos at their bound (256 KiB each) as base64, the light and the dark, and the value beside them. */
export const BRANDING_SAVE_BODY = 800_000;
export const TENANT_WRITE_ROUTES: ReadonlySet<string> = new Set([
  '/api/update',
  '/api/insert',
  '/api/delete',
  '/api/revert',
  '/api/import',
  FILE_UPLOAD_PATH,
]);
export const TENANT_COMMAND_ROUTES: ReadonlySet<string> = new Set([
  '/api/commands/availability',
  '/api/commands/prepare',
  '/api/commands/execute',
  '/api/commands/status',
  '/api/commands/draft',
  // A multistep form's step, checked before it is left (client commandStepCheck.ts).
  '/api/commands/check',
  // A proposal listed, approved or dismissed, and a mark confirmed (commands/proposals.ts), under the member's grant.
  '/api/commands/proposals',
  '/api/commands/proposals/approve',
  '/api/commands/proposals/dismiss',
  '/api/commands/provenance/confirm',
  // A file held for a signed-in form's command (commands/stagedFiles.ts); its body is the file's, not an envelope.
  '/api/commands/files',
]);
export const TENANT_METADATA_GETS: ReadonlySet<string> = new Set([
  '/api/runtime',
  '/api/app',
  '/api/pages',
  '/api/pages/suggested',
  '/api/filters',
]);
export const TENANT_METADATA_POSTS: ReadonlySet<string> = new Set([
  '/api/pages/plan',
  '/api/pages/compose',
  '/api/references',
  '/api/record-history',
  '/api/record-activity',
  '/api/record-flows',
  '/api/record-flows/start',
  '/api/record-links',
  '/api/record-links/revoke',
  ...DECISION_PATHS,
  '/api/inbox',
  '/api/inbox/read',
  '/api/inbox/email',
  CHOOSE_PATH,
  '/api/filters/save',
  '/api/tokens',
  '/api/tokens/issue',
  '/api/tokens/revoke',
  '/api/branding',
  '/api/branding/save',
  '/api/integrations',
  '/api/integrations/save',
  '/api/integrations/check',
  '/api/domains',
  '/api/domains/add',
  '/api/domains/check',
  '/api/domains/remove',
  '/api/domains/primary',
  '/api/reads',
  '/api/reads/export',
  '/api/team',
  PAGE_LOAD_PATH,
  TENANT_BOOT_PATH,
]);
export const TENANT_ROUTE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  [PAGE_LOAD_PATH]: ['page', 'params', 'loader'],
  [TENANT_BOOT_PATH]: ['path', 'search', 'loaders', 'reads'],
  '/api/pages/plan': ['page', 'key'],
  '/api/pages/compose': ['page', 'key', 'rows', 'tab'],
  '/api/references': ['table', 'key'],
  '/api/record-history': ['table', 'key', 'before', 'limit'],
  '/api/record-activity': ['view', 'section', 'period'],
  '/api/record-flows': ['table', 'key'],
  '/api/record-flows/start': ['table', 'key', 'flow'],
  '/api/record-links': ['table', 'key'],
  '/api/record-links/revoke': ['table', 'key'],
  '/api/record-decisions': ['table', 'key'],
  '/api/record-decisions/marks': ['table', 'keys'],
  '/api/record-decisions/why': ['id'],
  '/api/record-decisions/settle': ['id', 'action'],
  '/api/inbox': ['limit', 'before', 'unread'],
  '/api/inbox/read': ['ids', 'all'],
  '/api/inbox/email': ['email'],
  [CHOOSE_PATH]: ['name', 'value'],
  '/api/filters/save': ['list', 'filters'],
  '/api/tokens': [],
  '/api/tokens/issue': ['label', 'roles', 'operations', 'days', 'service'],
  '/api/tokens/revoke': ['id'],
  '/api/branding': [],
  '/api/branding/save': ['branding', 'revision', 'logo', 'darkLogo', 'favicon'],
  '/api/integrations': [],
  '/api/integrations/save': ['integration', 'secrets'],
  '/api/integrations/check': ['integration'],
  '/api/domains': [],
  '/api/domains/add': ['host'],
  '/api/domains/check': ['host'],
  '/api/domains/remove': ['host'],
  '/api/domains/primary': ['host'],
  '/api/reads': ['actor', 'resource', 'record', 'parent', 'since', 'until', 'before', 'format', 'limit'],
  '/api/reads/export': ['actor', 'resource', 'record', 'parent', 'since', 'until', 'before', 'format', 'limit'],
  '/api/team': [],
  '/api/query': ['table', 'filter', 'columns', 'orderBy', 'limit', 'offset'],
  '/api/count': ['table', 'filter', 'exactCount', 'countLimit'],
  '/api/counts': ['items', 'countLimit'],
  /* `after`, `before` and `end` are a list's page step (shared/keysetPage.ts): without them every pager's Next
     page was refused as a forged context, and the page locked. */
  '/api/run': ['q', 'columns', 'exactCount', 'countLimit', 'count', 'limit', 'offset', 'lanes', ...PAGE_STEP_FIELDS],
  '/api/view/run': ['view', 'text', 'query', 'where', 'count', 'limit', 'offset', 'include'],
  [TENANT_EXPORT_PATH]: ['q', 'format', 'columns'],
  '/api/breakdown': ['def', 'text', 'limit', 'offset'],
  '/api/breakdowns': ['items'],
  '/api/update': ['table', 'key', 'values', 'column', 'value', 'expected', 'lines'],
  '/api/insert': ['table', 'values', 'lines'],
  /* `parent` names the record a related list hangs off; the server reads it in the tenant and writes the link
     itself (files/uploadParent.ts), as a single App's upload does. */
  [FILE_UPLOAD_PATH]: ['table', 'values', 'file', 'parent'],
  [FILE_READ_PATH]: ['table', 'key', 'variant', 'inline'],
  '/api/delete': ['table', 'key', 'confirm'],
  '/api/import': ['table', 'view', 'name', 'csv', 'xlsx', 'sheet', 'mapping', 'mode', 'skipRefused'],
  '/api/revert': ['confirm', 'expectedId', 'limit'],
  '/api/tenant/context/open': [],
  [TENANT_ENTER_PATH]: ['path', 'search', 'loaders', 'tenant', 'kept', 'reenter'],
  '/api/tenant/context/switch': ['tabId', 'expectedContext', 'expectedRevision'],
  '/api/tenant/context/renew': ['tabId', 'expectedContext', 'expectedRevision'],
  '/api/tenant/context/recover': ['tabId'],
  '/api/tenant/context/release': ['tabId', 'expectedContext', 'expectedRevision'],
  '/api/tenant/context/resume': ['tabId'],
  '/api/commands/prepare': ['command', 'commandVersion', 'key', 'keys'],
  '/api/commands/availability': ['checks'],
  '/api/commands/check': ['command', 'commandVersion', 'fields', 'input'],
  '/api/commands/execute': ['command', 'commandVersion', 'key', 'keys', 'expectedVersion', 'expectedVersions', 'idempotencyKey', 'input'],
  '/api/commands/status': ['command', 'commandVersion', 'key', 'keys', 'expectedVersion', 'expectedVersions', 'idempotencyKey', 'input'],
  '/api/commands/draft': ['form', 'op', 'step', 'draft', 'version', 'request'],
  '/api/commands/files': ['command', 'field', 'file'],
  '/api/commands/proposals': ['command', 'states', 'ids', 'unconfirmed'],
  '/api/commands/proposals/approve': ['id', 'command', 'expectedVersion', 'input'],
  '/api/commands/proposals/dismiss': ['id', 'command'],
  '/api/commands/provenance/confirm': ['command', 'resource', 'key', 'field'],
};

/** Hold a body to the fields its route takes. The caller hears the one fixed
 * denial; the operator hears which field it was (refusalReport.ts), since a
 * field the client sends and this list forgot denies every such request with
 * nothing else to go on. */
export function tenantRouteBody(path: string, input: unknown): asserts input is Record<string, unknown> {
  const allowed = TENANT_ROUTE_FIELDS[path];
  try {
    tenantRecord(input, allowed);
  } catch (error) {
    const extra =
      input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input).find((key) => !allowed?.includes(key)) : undefined;
    throw recordRefusalCause(
      error as object,
      extra === undefined
        ? `A ${path} body was not a JSON object.`
        : `A ${path} body named ${JSON.stringify(extra.slice(0, 64))}, a field that route does not take.`,
    );
  }
}
