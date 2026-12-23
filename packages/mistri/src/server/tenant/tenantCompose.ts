/**
 * A tenant App's record page in one request (shared/recordReads.ts says why;
 * server/http/recordCompose.ts is the ordinary App's). The tenant host plans
 * the page and asks each part on the one context the request holds — one
 * admission, one attestation of the lease, each read in the snapshot its own
 * operation takes, under the context's grants, row scope and served catalog —
 * through the host's own read route, the route each part's own request
 * reaches (tenantHttp.ts `route`).
 *
 * A context that refuses one read refuses the rest of the invocation (the
 * first failure decides, tenantReadRuntime.ts), so the record's row is read
 * whole or not at all here, and a page that fails composes nothing: its
 * client asks the plan and each part alone, and hears each refusal in its
 * own words.
 */
import { findTable, type DatabaseSchema, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import {
  recordPageReads,
  rowBody,
  whenBody,
  type ReadAsk,
  type ReadPlan,
  type ReadSection,
} from '@mistriwork/engine/shared/recordReads.js';
import { sayUnkept } from '@mistriwork/engine/adapters/readWitness.js';
import { withReadKind } from '../readAudit.js';
import { textsMentionMe } from '../app/appMe.js';
import { mentionsMe } from '../../shared/appMe.js';

/** Matches `COUNT_WINDOW` in engine/server/resourceReadOperations.ts: batches above this run in sequential waves when `countEach` is unavailable. */
const SINGLE_WAVE_COUNT_MAX = 4;
/** Matches `COUNTS_BATCH_MAX` when adapter provides single-statement `countEach` (`UNION ALL`). */
const SINGLE_WAVE_COUNT_EACH_MAX = 24;
/** Matches `ESTIMATE_ABOVE` in engine/server/resourceReadOperations.ts: unfiltered counts on tables at or above this run an estimate wave first. */
const LARGE_TABLE_ESTIMATE_ABOVE = 100_000;

/** Whether one read finishes in a single SQL wave and is therefore safe to precede with `lastWave()`. */
function isSingleWaveRead(path: string, body?: Record<string, unknown>, schema?: DatabaseSchema, hasCountEach = false): boolean {
  const saysMe = (texts: readonly unknown[]) =>
    schema ? textsMentionMe(texts, schema) : texts.some((value) => typeof value === 'string' && mentionsMe(value));
  if (path === '/api/run') return !saysMe([body?.q]);
  if (path === '/api/view/run') {
    if (body?.include) return false;
    return !saysMe([body?.text, body?.query]);
  }
  if (path === '/api/counts') {
    if (body?.views) return false;
    const items = body?.items;
    const maxItems = hasCountEach ? SINGLE_WAVE_COUNT_EACH_MAX : SINGLE_WAVE_COUNT_MAX;
    if (!Array.isArray(items) || items.length > maxItems) return false;
    if (saysMe(items)) return false;
    if (
      schema &&
      items.some(
        (text) =>
          typeof text === 'string' && (findTable(schema, text.trim().split(/\s+/)[0] ?? '')?.approxRows ?? 0) >= LARGE_TABLE_ESTIMATE_ABOVE,
      )
    ) {
      return false;
    }
    return true;
  }
  return false;
}

/** One part of the page and its answer, as the ordinary App's compose carries them. */
interface ComposedRead extends ReadAsk {
  readonly status: number;
  readonly reply: unknown;
}
type Resources = Record<
  string,
  {
    recordLabel?: string | false;
    defined?: Record<string, { per?: string }>;
    display?: Record<string, { subtitle?: string }>;
    actions?: Array<{ when?: string; command?: { id: string; version: number; target: string } }>;
  }
>;

/** How many related rows a reader may ask for, as the ordinary compose takes it. */
const MOST_ROWS = 50;
const MOST_CHECKS = 16;

/** Whether a compose's own fields are ones it can use: a page size and the tab it opens on. */
export function composeInputValid(input: Record<string, unknown>): boolean {
  const rows = input.rows ?? 10;
  return (
    typeof rows === 'number' &&
    Number.isInteger(rows) &&
    rows >= 1 &&
    rows <= MOST_ROWS &&
    (input.tab === undefined || (typeof input.tab === 'string' && input.tab.length <= 512)) &&
    Boolean(input.key) &&
    typeof input.key === 'object' &&
    !Array.isArray(input.key)
  );
}

const failed = (answer: { status: number; body: unknown }) =>
  answer.status >= 400 ||
  Boolean(
    answer.body &&
    typeof answer.body === 'object' &&
    ('error' in answer.body ||
      ('errors' in answer.body &&
        Array.isArray((answer.body as { errors: unknown }).errors) &&
        (answer.body as { errors: unknown[] }).errors.length > 0)),
  );

type Ask = (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;

/** Each read asked, and the answers there were: one refused is left out, and is the page's to ask itself. */
async function answersTo(asks: readonly ReadAsk[], ask: Ask): Promise<ComposedRead[]> {
  const answered: ComposedRead[] = [];
  await Promise.all(
    asks.map(async (asked) => {
      const answer = await withReadKind(asked.path, asked.kind, () => ask(asked.path, asked.body));
      // A page kept without it would go on being answered without it (tenantKeptAnswers.ts).
      if (failed(answer)) sayUnkept();
      else answered.push({ path: asked.path, body: asked.body, status: answer.status, reply: answer.body });
    }),
  );
  return answered;
}

/** The App's names as a record page's reads say them, from the App as this context is served it. */
const namesOf = (schema: DatabaseSchema, resources: Resources) => ({
  schema,
  app: true,
  recordLabel: (table: string) => resources[table]?.recordLabel,
  defined: (table: string) => resources[table]?.defined,
  display: (table: string, column: string) => resources[table]?.display?.[column],
});

/**
 * A record page's history, started before the page is planned: which it reads is said by its sections alone, and its
 * store is on a snapshot of its own, so it is no part of a page that is kept (`history: false`, below).
 */
export function composeRecordHistory(options: {
  schema: DatabaseSchema;
  page: { id: string; base: string; sections: readonly ReadSection[]; listTabs?: boolean };
  key: Record<string, unknown>;
  tab: unknown;
  app: { resources?: unknown } | null | undefined;
  ask: Ask;
}): Promise<ComposedRead[]> | undefined {
  const { schema, page, key, tab } = options;
  const base = findTable(schema, page.base);
  if (!base || !page.sections.some((section) => section.kind === 'history')) return undefined;
  const { reads } = recordPageReads(namesOf(schema, (options.app?.resources ?? {}) as Resources), page, base, [], key, {
    rows: 1,
    history: true,
    ...(typeof tab === 'string' ? { tab } : {}),
  });
  const asks = reads.filter((asked) => asked.path === '/api/record-history');
  return asks.length ? answersTo(asks, options.ask) : undefined;
}

export async function composeTenantRecordPage(options: {
  schema: DatabaseSchema;
  planned: { page: unknown; plans: unknown };
  key: Record<string, unknown>;
  rows: unknown;
  tab: unknown;
  /** The App as this context is served it (projectTenantMetadata): its record names and its verbs. */
  app: { resources?: unknown } | null | undefined;
  ask: Ask;
  /** False where its history is asked beside it (composeRecordHistory). */
  history?: boolean;
  lastWave?: () => void;
  hasCountEach?: boolean;
}): Promise<{
  planned: true;
  page: unknown;
  plans: unknown;
  reads: ComposedRead[];
  checks: Array<{ command: string; commandVersion: number; keys: Array<Record<string, unknown>> }>;
}> {
  const { schema, planned, key } = options;
  const page = planned.page as { id: string; base: string; sections: ReadSection[]; listTabs?: boolean };
  const plans = planned.plans as ReadPlan[];
  const base = findTable(schema, page.base) as TableMeta | undefined;
  if (!base) return { planned: true, page: planned.page, plans: planned.plans, reads: [], checks: [] };
  const resources = (options.app?.resources ?? {}) as Resources;
  const rows = typeof options.rows === 'number' ? options.rows : 10;
  const { row, reads } = recordPageReads(namesOf(schema, resources), page, base, plans, key, {
    rows,
    history: options.history !== false,
    ...(typeof options.tab === 'string' ? { tab: options.tab } : {}),
  });
  const actions = resources[base.id]?.actions ?? [];
  for (const when of new Set(actions.flatMap((action) => (!action.command && action.when ? [action.when] : [])))) {
    reads.push({ path: '/api/run', body: whenBody(base, key, when) });
  }
  /* The history first: its store is attested and then read, the longest chain. */
  const ordered: ReadAsk[] = [
    ...reads.filter((asked) => asked.path === '/api/record-history'),
    { path: '/api/view/run', body: rowBody(page.id, base, key, row, 'row') },
    ...reads.filter((asked) => asked.path !== '/api/record-history'),
  ];
  if (ordered.every((asked) => isSingleWaveRead(asked.path, asked.body, schema, Boolean(options.hasCountEach)))) {
    options.lastWave?.();
  }
  const answered = await answersTo(ordered, options.ask);
  const checks = composeRecordChecks(options.app, base.id, key);
  return { planned: true, page: planned.page, plans: planned.plans, reads: answered, checks };
}

/** Command availability checks a record page's actions ask for, known synchronously from the served App metadata and key. */
export function composeRecordChecks(
  app: { resources?: unknown } | null | undefined,
  baseId: string,
  key: Record<string, unknown>,
): Array<{ command: string; commandVersion: number; keys: Array<Record<string, unknown>> }> {
  const actions = ((app?.resources ?? {}) as Resources)[baseId]?.actions ?? [];
  const commands = actions.flatMap((action) => (action.command && action.command.target === baseId ? [action.command] : []));
  return [...new Map(commands.map((command) => [command.id, command])).values()]
    .slice(0, MOST_CHECKS)
    .map((command) => ({ command: command.id, commandVersion: command.version, keys: [key] }));
}

export async function mergeComposeVerbs(
  value: unknown,
  askVerbs: (checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>) => Promise<unknown>,
  started?: Promise<unknown>,
): Promise<unknown> {
  if (!value || typeof value !== 'object' || !('checks' in value)) return value;
  const { checks, ...composed } = value as {
    checks: Array<{ command: string; commandVersion: number; keys: unknown[] }>;
    reads: unknown[];
  };
  if (!checks.length) return composed;
  const read = await (started ?? askVerbs(checks));
  return read ? { ...composed, reads: [...composed.reads, read] } : composed;
}

export function isSingleWaveBootRead(target: string, body?: Record<string, unknown>, schema?: DatabaseSchema): boolean {
  const at = new URL(target, 'http://mistri.invalid').pathname;
  return isSingleWaveRead(at, body, schema);
}
