import { type Adapter, type Filter, type SqlStyle } from '../adapters/adapter.js';
import { styleForDialect } from '../adapters/registry.js';
import { findTable, tableDialect, type DatabaseSchema, type Order } from '../shared/schema.js';
import type { Condition } from '../shared/filter.js';
import { andQuery, parseQuery, explain, type QueryPerson } from '../shared/query.js';
import { compileWhere } from '../shared/pageWhere.js';
import { PathError, explainView, parseViewQuery, type ViewDef } from '../shared/view.js';
import { backrefsTo, resolveAggregate, tryResolvePath } from '../shared/viewPaths.js';
import { rollupReads } from '../shared/rollups.js';
import { textToView, viewToTextWithSchema } from '../shared/viewtext.js';
import { breakdownToText, sectionFromText, textToBreakdown } from '../shared/breakdowntext.js';
import { explainBreakdown, type BreakdownDef } from '../shared/breakdown.js';
import type { ResourceHttpPath, ResourceHttpReply } from '../shared/resourceHttp.js';
import {
  readRecords,
  readCount,
  readCounts,
  readView,
  readViewCount,
  readBreakdown,
  ResourceReadError,
  DEFAULT_COUNT_LIMIT,
} from './resourceReadOperations.js';
import { clampLimit, clampOffset, COUNT_EACH_MAX } from '../shared/reads.js';
import { readPageStep } from '../shared/keysetPage.js';
import { recordsPaging, settlePage, viewPaging, type ViewPaging } from './keysetReadHttp.js';
import { parseChildIncludes, runChildIncludes } from './viewIncludeExec.js';

/**
 * A view's count as a plain count, when it is one: every condition names a
 * column of the base itself — no path through a reference, no rollup, no
 * label — so the view's joins and projection cannot change how many rows
 * there are. Null otherwise, and for a condition compared with another column
 * (`on_hand <= reorder_at`): only the view's compiler resolves the right-hand
 * column against the reader's catalog, so a structured count refuses one, and
 * the tab is counted as its list reads it, through the view.
 */
function plainCount(schema: DatabaseSchema, view: ViewDef): { filter?: Filter } | null {
  const base = findTable(schema, view.base);
  if (!base) return null;
  const own = (path: string | undefined) =>
    path === undefined || (!path.includes('.') && !view.computed?.[path] && base.columns.some((column) => column.name === path));
  const groups = view.filter?.groups ?? [];
  if (!groups.every((group) => group.every((condition) => own(condition.path) && condition.other === undefined))) return null;
  return groups.length
    ? {
        filter: {
          groups: groups.map((group) =>
            group.map((condition): Condition => ({
              column: condition.path,
              op: condition.op,
              ...(condition.value === undefined ? {} : { value: condition.value }),
              ...(condition.collation === undefined ? {} : { collation: condition.collation }),
            })),
          ),
        },
      }
    : {};
}

/* What a batched list's page may say: what `/api/run` reads of a first page. */
const RUN_FIELDS = ['q', 'limit', 'offset', 'count', 'exactCount', 'countLimit', 'lanes'] as const;
/* What a batched view may say: what `/api/view/run` reads. */
const VIEW_FIELDS = ['view', 'text', 'query', 'where', 'count', 'limit', 'offset', 'include'] as const;

/** The most rows a lanes read keeps per lane: a board's page, a few times over. */
const LANE_MOST = 100;

/** A run's `lanes`, read: absent, refused, or the column and how many of each. */
function readLanes(raw: unknown): { by: string; limit: number } | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  const lanes = raw as { by?: unknown; limit?: unknown } | null;
  if (!lanes || typeof lanes !== 'object' || Array.isArray(lanes) || Object.keys(lanes).some((key) => key !== 'by' && key !== 'limit'))
    return 'invalid';
  const { by, limit } = lanes;
  if (typeof by !== 'string' || !by || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > LANE_MOST)
    return 'invalid';
  return { by, limit };
}

/** A dashboard is at most a few dozen sections; a batch past this is not one. */
export const BREAKDOWN_BATCH = 48;
/* How many of a batch's breakdowns read at once: the PostgreSQL read pool's
   default size (--read-pool), so a batch never queues behind itself. */
const BREAKDOWN_CONCURRENCY = 4;

/** The furthest a list is paged by offset over HTTP: past it the rows skipped cost more than the page. */
export const MAX_PAGE_OFFSET = 10_000;
/** The routes a list, a view or a breakdown is paged through. */
const PAGED = new Set(['/api/query', '/api/run', '/api/view/run', '/api/breakdown']);

/**
 * What an App's reads are beside the database browser's, given by the App
 * framework (app/appReads.ts) wherever an App is read: absent, a read is the
 * browser's, which shows its SQL and its compiled columns and says a failure
 * in the engine's own words.
 */
export interface AppReads {
  /** The adapter with every read of a union answered by its branches (app/unionReads.ts). */
  reader(adapter: Adapter, schema: DatabaseSchema): Adapter;
  /** A reply as an App is told it: rendering and mutation state, never compiler output (app/appResponses.ts). */
  reply(body: Record<string, unknown>): Record<string, unknown>;
  /** A structured read's failure as an App says it (app/appErrors.ts): never a driver's message. */
  error(err: unknown): unknown;
  /**
   * Who `me` is in `texts`, with the memberships they read, through this
   * request's reader (app/appMe.ts), or nothing where no text compares with
   * the person.
   */
  person(
    /** Given the texts, a lookup may be skipped where they need only the email (app/appMe.ts emailOnly). */
    me: (texts?: readonly unknown[]) => Promise<QueryPerson | null>,
    texts: readonly unknown[],
    schema: DatabaseSchema,
    adapter: Adapter,
  ): Promise<{ me?: QueryPerson | null }>;
}

interface ResourceReadHttpOptions {
  /** An App's reads (AppReads), or none: the database browser's. */
  app: AppReads | undefined;
  now: () => Date;
  /**
   * Who `me` is in this request's text, read from the verified session and
   * asked only when the text says `me` (appMe.ts). Absent — the database
   * browser, a tenant App — `me` is the word it is.
   */
  me?: (texts?: readonly unknown[]) => Promise<QueryPerson | null>;
  /**
   * The ISO weekday an App's weeks start on (its `ui.locale`, weekStart.ts),
   * set on every breakdown in place of whatever the request said. Absent —
   * the database browser — a request may say its own, and Monday is the default.
   */
  weekStart?: number;
  /**
   * The most rows `/api/run` answers for a table, where its reader may not
   * export it (dataRoutes.ts, by the product's `exports.may`); undefined is no
   * bound past the ceiling. A list's own read of 100,000 rows was an export
   * by another name.
   */
  rowsMost?: (table: string) => number | undefined;
  /**
   * Asked just before a route's last wave of reads, where the routes below
   * can say which that is: every read after it leaves in that one wave. A
   * tenant App's bounded request lets its release fence leave with it
   * (TenantReadContext.lastWave). Internal; absent, nothing.
   */
  lastWave?: () => void;
  /**
   * How many items of `/api/breakdowns` to run together (defaults to BREAKDOWN_CONCURRENCY = 4).
   * Callers on a single pipelined shared snapshot raise this so a dashboard leaves in one flight.
   */
  concurrency?: number;
}

interface ResourceReadHttpReply {
  status: number;
  body: unknown;
}

/**
 * Parse and shape the five resource-read routes using an already-authorized
 * adapter. This owns no source acquisition, response stream or HTTP error class:
 * escaping service validation errors retain their identity for the host to map.
 */
export async function dispatchResourceReadHttp(
  path: string,
  body: Record<string, unknown>,
  adapter: Adapter,
  schema: DatabaseSchema,
  options: ResourceReadHttpOptions,
): Promise<ResourceReadHttpReply | undefined> {
  /* A union's reads are its branches', each through this same reader (unionReads.ts). */
  const app = options.app;
  if (app) adapter = app.reader(adapter, schema);
  const sendData = <Path extends ResourceHttpPath>(_route: Path, value: ResourceHttpReply<NoInfer<Path>, 'db'>) =>
    reply(200, app ? app.reply({ ...value }) : { ...value });
  /* The person is looked up once, and only for text that compares with them. */
  /* An App's weeks start where its locale says, never where a request does. */
  const weekOf = (def: BreakdownDef): BreakdownDef => (options.weekStart === undefined ? def : { ...def, weekStart: options.weekStart });
  /* With the memberships the text reads (`me.group_member.group_id`), through this request's own reader. */
  const personFor = async (...texts: unknown[]): Promise<{ me?: QueryPerson | null }> =>
    options.me && app ? app.person(options.me, texts, schema, adapter) : {};
  /* A page is found by skipping every row before it, so the database walks
     them all: page 80,000 of a sorted list was fifteen seconds on SQLite,
     with the server's one handle held the whole time, and two seconds on
     PostgreSQL. Nobody reads that far by paging; they narrow the list. An
     export reads its own way (exportRoute.ts), and the App API by cursor. */
  /* The query bar's list pages by key (keysetReadHttp.ts): a step after a
     row, before one or from the end costs what the first page does, and the
     offset it carries only names the page. A step the order cannot take —
     no key, a sort through a reference — is an offset again, and meets the
     ceiling below. */
  const step = path === '/api/run' ? readPageStep(body) : undefined;
  if (step === 'invalid') return refusal(400, ['A page starts "after" a row, "before" one, or at the "end": one of the three.']);
  const tooDeep = () =>
    clampOffset(body.offset) > MAX_PAGE_OFFSET
      ? reply(200, {
          errors: [
            {
              message:
                `That page starts past the first ${MAX_PAGE_OFFSET.toLocaleString('en-US')} rows, ` +
                'which is further than a list is paged. Narrow the filter, or sort the other way to reach the end.',
            },
          ],
        })
      : undefined;
  if (PAGED.has(path) && !step) {
    const refused = tooDeep();
    if (refused) return refused;
  }
  if (path === '/api/query') {
    options.lastWave?.();
    const table = String(body.table ?? '');
    const most = queryRowsMost(schema, table, body.filter as Filter | undefined, options.rowsMost);
    const limit = most === undefined ? body.limit : Math.min(clampLimit(body.limit), most);
    const { result, order } = await readRecords(adapter, schema, {
      table,
      filter: body.filter as Filter | undefined,
      columns: Array.isArray(body.columns) ? (body.columns as string[]) : undefined,
      orderBy: body.orderBy as Order[] | undefined,
      limit,
      offset: body.offset,
    });
    return sendData(path, { ...result, order });
  }

  /**
   * Parse-and-run, for the query bar.
   *
   * The language lives on the server and only on the server. The client could
   * parse it too, but then there would be two implementations to keep in step
   * and a build step to ship the shared one to the browser. Sending the text
   * and getting back rows, the compiled SQL and any errors costs one round
   * trip and keeps the client a static file.
   */
  if (path === '/api/run') {
    /* `count: 'none'` is for a caller that never shows a total — a dashboard
       tile, a palette search, a lookup, the cards and the calendar — and so
       never pays for one. Anything else unreadable is refused rather than
       read as the default, as /api/view/run refuses it. */
    if (body.count !== undefined && body.count !== 'none' && body.count !== 'exact' && body.count !== 'estimate') {
      return refusal(400, ['count must be "none", "exact" or "estimate".']);
    }
    /* A board's lanes, each its first page, in one statement (adapter.ts lanesStatement): a list of one table, no total. */
    const lanes = readLanes(body.lanes);
    if (lanes === 'invalid') return refusal(400, [`lanes is { by: a column, limit: 1 to ${LANE_MOST} }.`]);
    const text = String(body.q ?? '');
    const person = await personFor(text);
    /* Every branch below reads in one wave, rows beside their count (readRecords, readView), or not at all. */
    options.lastWave?.();
    const parsed = parseQuery(text, { schema, now: options.now(), ...person });

    /* A view is a superset of a query, so the bar can take one.
       `invoice customer_id.name contains Harbour` is not a legal single-table
       query — `customer_id.name` is not a column on invoice — but it is a
       perfectly good view, and refusing it because of which endpoint the text
       arrived at would be an implementation detail leaking into the language.

       The fall-through is deliberately one-way and last. Anything that parses
       cleanly as a query still runs as a query, so no text that works today
       can change meaning; only text that would otherwise have been an error
       gets a second reading. */
    if ((!parsed.query || parsed.errors.length) && adapter.runView) {
      const asView = textToView(schema, text, { id: 'bar', name: '', now: options.now(), ...person });
      if (asView.view && !asView.errors.length) {
        const base = findTable(schema, asView.view.base);
        const most = viewRowsMost(schema, asView.view, options.rowsMost);
        const bounded = most === undefined ? body : { ...body, limit: Math.min(clampLimit(body.limit ?? asView.view.limit), most) };
        /* A list that names a path (`customer_id.name`) is a view, and its lanes are read the same one way. */
        if (lanes) {
          if (!base || base.union || base.derived || step || !base.columns.some((column) => column.name === lanes.by))
            return refusal(400, [`A board reads its lanes in one read only by a column of ${asView.view.base}'s own rows.`]);
          return runViewForBar(adapter, schema, { ...asView.view, lanes }, bounded, app, 'none');
        }
        /* A union or derived CTE pages by offset: its rows have no single physical key order. */
        const paging = base && !base.union && !base.derived ? viewPaging(schema, base, asView.view, step) : undefined;
        if (step && !paging?.continuation) {
          const refused = tooDeep();
          if (refused) return refused;
        }
        return runViewForBar(adapter, schema, asView.view, bounded, app, body.count === 'none' ? 'none' : 'exact', paging);
      }
    }

    if (!parsed.query) return reply(200, { errors: parsed.errors });

    // Errors that would change which rows come back must not be papered over
    // with a partial result — a filter clause that failed to compile would
    // otherwise silently return more rows than asked for.
    if (parsed.errors.length) {
      return sendData(path, { errors: parsed.errors, explain: explain(parsed.query) });
    }

    let q = parsed.query;
    /* An explicit `columns` overrides the query's own `show` clause, matching
       /api/query. Without it the two endpoints disagreed: one honoured the
       field and the other ignored it silently, which is the worst of the
       three options — a caller asking for three columns got all of them and
       no indication why. */
    if (Array.isArray(body.columns) && body.columns.length) {
      const known = new Set(findTable(schema, q.table)?.columns.map((c) => c.name) ?? []);
      const requested = (body.columns as string[]).filter((c) => known.has(c));
      const unknown = (body.columns as string[]).filter((c) => !known.has(c));
      if (unknown.length) {
        return refusal(400, [`No column called "${unknown[0]}" on ${q.table}.`]);
      }
      // A copy: a parse is kept and shared (shared/query.ts), never changed.
      q = { ...q, columns: requested };
    }
    /* An API reports no totals (adapters/http), and counting one would walk
       every page of someone else's rate budget: its lists page by whether a
       full page came back, as a view without a count does. */
    const own = findTable(schema, q.table);
    const dialect = tableDialect(schema, own);
    const exact = body.exactCount === true || body.count === 'exact';
    const countMode = dialect === 'http' || body.count === 'none' || lanes ? 'none' : exact ? 'exact' : 'estimate';
    /* A filtered total is counted to DEFAULT_COUNT_LIMIT unless the request
       asks for the exact number or names its own bound: past it the list says
       "10,000+" and offers to count exactly. Unfiltered, the catalog's
       estimate or a plain count answers as before. */
    const countLimit = body.countLimit ?? (!exact && q.filter?.groups?.length ? DEFAULT_COUNT_LIMIT : undefined);
    /* Lanes are a column of one stored table's rows: a union pages its branches apart, an API answers in its own order. */
    if (
      lanes &&
      (!own || own.union || own.derived || dialect === 'http' || step || !own.columns.some((column) => column.name === lanes.by))
    ) {
      return refusal(400, [`A board reads its lanes in one read only by a column of ${q.table}'s own rows.`]);
    }
    const most = options.rowsMost?.(own?.id ?? q.table);
    const bounded = (limit: unknown) => (most === undefined ? limit : Math.min(clampLimit(limit), most));
    const paging =
      own && !own.union && !own.derived && !lanes ? recordsPaging(own, dialect, q.orderBy, q.columns, q.filter, step) : undefined;
    if (step && !paging?.continuation) {
      const refused = tooDeep();
      if (refused) return refused;
    }
    const {
      result,
      total,
      order,
      request: { limit, offset },
    } = await readRecords(
      adapter,
      schema,
      {
        ...q,
        ...(paging?.columns ? { columns: paging.columns } : {}),
        ...(lanes ? { lanes } : {}),
        limit: bounded(body.limit ?? q.limit),
        offset: body.offset,
      },
      countMode,
      countLimit,
      paging?.continuation,
    );
    const settled = paging ? settlePage(paging.order, paging.extra, result) : undefined;
    return sendData(path, {
      table: q.table,
      ...result,
      ...(settled ? { rows: settled.rows, columns: settled.columns, ...(settled.bounds ? { bounds: settled.bounds } : {}) } : {}),
      ...(paging?.continuation ? { keyset: true as const } : {}),
      ...(total ? { total: total.count, exactTotal: total.exact } : {}),
      // Only when a bounded count stopped: `total` is then the bound, and more match.
      ...(total?.capped ? { cappedTotal: true as const } : {}),
      limit,
      offset,
      order,
      explain: app ? '' : explain(q),
      errors: [] as [],
    });
  }

  /**
   * Several counts in one request: a list's tab badges.
   *
   * Each item is a question in the language, as a tab writes it. Every one
   * that reads a table with a plain filter is counted in one statement where
   * the reader can (readCounts: one conditional aggregate per tab over a
   * small table, one bounded count per tab over a large one), through this
   * request's own reader — the same grants, the same row scope. A tab that
   * needs a view (a path through a reference) is counted as a view. Each is
   * bounded as a list's total is, and a question that does not parse fails
   * alone, in its item.
   */
  if (path === '/api/counts') {
    const items = body.items;
    if (!Array.isArray(items) || !items.length || items.length > COUNT_EACH_MAX || items.some((item) => typeof item !== 'string')) {
      return refusal(400, [`A count batch is a list of 1 to ${COUNT_EACH_MAX} questions.`]);
    }
    const person = await personFor(...items);
    type Counted = { total: number; exactTotal: boolean; cappedTotal?: true } | { errors: Array<{ message: string; at?: number }> };
    const results: Counted[] = Array.from({ length: items.length });
    const plain: Array<{ at: number; table: string; filter?: Filter }> = [];
    const views: Array<Promise<void>> = [];
    for (const [at, text] of (items as string[]).entries()) {
      const parsed = parseQuery(text, { schema, now: options.now(), ...person });
      if (parsed.query && !parsed.errors.length) {
        plain.push({ at, table: parsed.query.table, filter: parsed.query.filter });
        continue;
      }
      const asView = adapter.runView ? textToView(schema, text, { id: 'bar', name: '', now: options.now(), ...person }) : undefined;
      /* A list's tab asks its count in the list's own words, `show` paths
         and all, which only a view reads; but a count reads only the
         conditions. Conditions on the base's own columns are a plain count,
         which is counted with the other tabs in one statement (countEach),
         where a view is a statement of its own. */
      const counted = asView?.view && !asView.errors.length ? plainCount(schema, asView.view) : null;
      if (counted) {
        plain.push({ at, table: asView!.view!.base, ...(counted.filter ? { filter: counted.filter } : {}) });
        continue;
      }
      if (asView?.view && !asView.errors.length) {
        /* A view's own statement, begun now and settled beside the plain
           batch below: their waits overlap instead of adding. */
        const view = asView.view;
        views.push(
          readViewCount(adapter, schema, view, body.countLimit).then((counted) => {
            results[at] = { total: counted.count, exactTotal: true, ...(counted.capped ? { cappedTotal: true as const } : {}) };
          }),
        );
        continue;
      }
      results[at] = { errors: parsed.errors.length ? parsed.errors : [{ message: 'That question does not read as a count.' }] };
    }
    /* The plain counts are the last wave only where no view's count is still reading beside them. */
    const batch = plain.length
      ? readCounts(adapter, schema, plain, body.countLimit, views.length ? undefined : options.lastWave).then((counts) => {
          plain.forEach(({ at }, i) => {
            results[at] = {
              total: counts[i].count,
              exactTotal: counts[i].exact,
              ...(counts[i].capped ? { cappedTotal: true as const } : {}),
            };
          });
        })
      : undefined;
    /* Settled whole, so a failure leaves no read running behind the reply. */
    const settled = await Promise.allSettled(batch ? [...views, batch] : views);
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
    return reply(200, { results });
  }

  /**
   * Several breakdowns in one request: a dashboard's cards, and its lists.
   *
   * A metric asks for its number, its compare window's number and its spark,
   * and every chart and table asks once more, so an eight-card home was about
   * thirty requests queued on one active connection and six browser sockets.
   * Each item is answered by the single-breakdown route below, through this
   * request's own adapter, so it reads exactly what that route would have —
   * the same grant, the same row scope, the same errors — and a failing item
   * fails alone. They run a few at a time: a PostgreSQL connection
   * reads through a pool of several, so a filter rail's facets and a
   * dashboard's cards cost the slowest of them rather than their sum; SQLite
   * reads in process, where running them together costs nothing more. The
   * answers keep the request's order.
   */
  if (path === '/api/breakdowns') {
    const items = body.items;
    if (
      !Array.isArray(items) ||
      !items.length ||
      items.length > BREAKDOWN_BATCH ||
      items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))
    ) {
      return refusal(400, [`A breakdown batch is a list of 1 to ${BREAKDOWN_BATCH} breakdowns.`]);
    }
    /* A dashboard's lists ride with its numbers: an item that is `run` is a
       list's first page, answered as `/api/run` answers it. Only the page's
       own fields are passed on, so a batch cannot ask anything the single
       route would not. */
    const run = (item: Record<string, unknown>) =>
      item.run && typeof item.run === 'object' && !Array.isArray(item.run) ? (item.run as Record<string, unknown>) : undefined;
    if ((items as Record<string, unknown>[]).some((item) => 'run' in item && !run(item))) {
      return refusal(400, ['A batched list is `run: { q, limit, offset, count, exactCount, countLimit }`.']);
    }
    /* A free-form page's reads ride the same way (the ui-sdk host's useRows, its record, its choices): an item
       that is `view` is answered as `/api/view/run` answers it, from the view-run fields alone. Nineteen lists
       on one page were nineteen requests, each its own admission and its own person looked up. */
    const viewed = (item: Record<string, unknown>) =>
      item.view && typeof item.view === 'object' && !Array.isArray(item.view) ? (item.view as Record<string, unknown>) : undefined;
    if ((items as Record<string, unknown>[]).some((item) => 'view' in item && !viewed(item))) {
      return refusal(400, ['A batched view is `view: { view, text, query, where, count, limit, offset }`.']);
    }
    const only = (asked: Record<string, unknown>, fields: readonly string[]) =>
      Object.fromEntries(fields.filter((field) => asked[field] !== undefined).map((field) => [field, asked[field]]));
    const results: ResourceReadHttpReply[] = Array.from({ length: items.length });
    const queue = (items as Record<string, unknown>[]).map((item, at) => ({ item, at }));
    /* An item's route knows its own last wave, not the batch's: the others are
       still queued, or between their reads, when it says so, and a tenant App's
       fence that left with it refuses every read after (TenantReadContext.lastWave).
       Only a batch of one is that route alone. */
    const each = items.length === 1 ? options : { ...options, lastWave: undefined };
    const one = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const page = run(next.item);
        const view = viewed(next.item);
        const { def, text, limit, offset } = next.item;
        try {
          results[next.at] = (await (page
            ? dispatchResourceReadHttp('/api/run', only(page, RUN_FIELDS), adapter, schema, each)
            : view
              ? dispatchResourceReadHttp('/api/view/run', only(view, VIEW_FIELDS), adapter, schema, each)
              : dispatchResourceReadHttp('/api/breakdown', { def, text, limit, offset }, adapter, schema, each)))!;
        } catch (error) {
          /* A request's own refusal (a ResourceReadError: the provider's are
             stripped of the class before they get here) is said in its item.
             Anything else is the host's to map and, in an App, to keep private,
             so it fails the whole request; the client then asks each alone.
             The rest of the batch is not started: its answer is not sent. */
          if (!(error instanceof ResourceReadError)) {
            queue.length = 0;
            throw error;
          }
          results[next.at] = reply(error.status, { error: error.message });
        }
      }
    };
    const workers = Math.max(1, Math.min(BREAKDOWN_BATCH, options.concurrency ?? BREAKDOWN_CONCURRENCY, queue.length));
    await Promise.all(Array.from({ length: workers }, one));
    return reply(200, { results });
  }

  /**
   * Run a breakdown: counts and sums, grouped by something.
   *
   * Text in, groups out. The language lives on the server and only on the
   * server — the same rule the query bar and the view composer follow — so
   * the client sends the line somebody typed and gets back the rows, what the
   * columns are, and how many groups there are in total.
   *
   * Errors are a 200 with `errors`, not a 4xx: a half-typed breakdown is the
   * normal state of an input box, and an HTTP error code for it would have
   * the client rendering "request failed" over a message that says which
   * column was misspelled.
   */
  if (path === '/api/breakdown') {
    if (!adapter.runBreakdown) {
      return reply(501, { error: `${schema.dialect} connections cannot group in this build.` });
    }
    /* The structured entry, for page sections: their root filters walk
       dotted paths the text grammar cannot write, so they arrive as the
       BreakdownDef the planner built rather than as text. One that does
       not compile is answered in the language's own error vocabulary —
       the def may also be hand-made, and a hand is a thing that slips. */
    if (body.def && typeof body.def === 'object') {
      const given = weekOf(body.def as BreakdownDef);
      try {
        const {
          breakdown: def,
          result,
          names,
          total,
          offset,
        } = await readBreakdown(adapter, schema, given, { limit: body.limit, offset: body.offset });
        return sendData(path, {
          breakdown: def,
          columns: result.columns,
          resolved: result.resolved,
          rows: result.rows,
          ...(names ? { names } : {}),
          total,
          offset,
          ms: result.ms,
          sql: result.sql,
        });
      } catch (err) {
        // ResourceReadError and the host's former HttpError conversion both
        // receive appError's generic read projection here. Do not promote this
        // structured-entry catch into a new public validation exemption.
        return reply(200, { errors: [app ? app.error(err) : { message: (err as Error).message }] });
      }
    }
    const text = String(body.text ?? '');
    const person = await personFor(text);
    const parsed = textToBreakdown(schema, text, { now: options.now(), ...person });
    if (!parsed.breakdown) return reply(200, { errors: parsed.errors });

    /* Handed on as the structure it parsed to, without its text. An App's
       access layer re-reads any text it is given (text is authoritative
       until materialized), and it has no request clock: it read "next 7
       days" on the wall clock in the server's zone, so the filter rail's
       counts asked about another week than its list did. Without the text,
       the def is checked as a structured one, the way `body.def` is above. */
    const { text: _text, ...materialized } = weekOf(parsed.breakdown);
    const {
      breakdown: def,
      result,
      names,
      total,
      offset,
    } = await readBreakdown(adapter, schema, materialized, { limit: body.limit, offset: body.offset });
    return sendData(path, {
      breakdown: def,
      text: breakdownToText(schema, def),
      /* The workbench-to-config bridge: the same line, already shaped as
         a dashboard section for the copy button in the breakdown head.
         Read again only where a person was read into it: a line that says
         `me` is no section, and that is decided with no one there. */
      section: sectionFromText(schema, text, person.me === undefined ? parsed : undefined),
      columns: result.columns,
      resolved: result.resolved,
      rows: result.rows,
      /* Each reference key's groups by the name of the record they are, as a grid names it. */
      ...(names ? { names } : {}),
      total,
      offset,
      ms: result.ms,
      sql: result.sql,
      /* The same statement with its values written in, for the SQL pane.
         `sql` above keeps the parameterised form, which is what actually ran
         and what anything machine-readable should be reading. */
      explain: app ? '' : explainBreakdown(schema, def, styleFor(schema), offset),
    });
  }

  /**
   * Run a multi-table view: the composer's whole back end.
   * The optional query box overrides the supplied definition, but parse errors
   * must never be papered over with a partial result and a broader filter.
   */
  if (path === '/api/view/run') {
    /* Views historically count exactly. Opting out is deliberately explicit:
     * malformed input must refuse rather than quietly skip a caller's count. */
    const countMode = body.count === undefined ? 'exact' : body.count;
    if (countMode !== 'none' && countMode !== 'exact') {
      return refusal(400, ['count must be "none" or "exact".']);
    }
    if (!adapter.runView) {
      return reply(501, { error: `${schema.dialect} connections cannot run views in this build.` });
    }
    let view = normaliseView(body.view);
    let merged = view;
    const person = await personFor(body.text, body.query);
    const errors: Array<{ message: string; at?: number }> = [];
    if (!view.base && typeof body.text !== 'string') {
      return refusal(400, ['A view needs a base table.']);
    }
    /* A view may arrive as text instead of a structure — `work_order show
       reference, customer_id.name as customer count …`. It is the same
       language and the same parser; only the shape of what the client sent
       differs, so it is normalised here and everything below is unchanged. */
    if (typeof body.text === 'string' && body.text.trim()) {
      const parsed = textToView(schema, body.text, { id: view.id, name: view.name, now: options.now(), ...person });
      if (parsed.errors.length || !parsed.view) return reply(200, { errors: parsed.errors });
      view = parsed.view;
      merged = parsed.view;
    }

    /* A page's object condition (pageWhere.ts) joins its query as the text it means, so the one parser reads both
       under this reader's grants. A where that names what the table lacks is refused, never dropped: dropped, the
       read would be wider than the page asked for. */
    let query = typeof body.query === 'string' ? body.query : '';
    if (body.where !== undefined) {
      const table = findTable(schema, view.base);
      if (!table) return refusal(400, ['A where needs the view to name its base table.']);
      const where = compileWhere(body.where, table);
      if ('error' in where) return refusal(400, [where.error]);
      query = andQuery(where.text, query);
    }
    if (query.trim()) {
      const parsed = parseViewQuery(schema, view.base, query, options.now(), person);
      errors.push(...parsed.errors);
      merged = {
        ...view,
        ...(parsed.filter.groups.length ? { filter: parsed.filter } : {}),
        /* A `show` clause in the box overrides the checklist, matching how
           `/api/run` lets an explicit column list win. Silently honouring one
           and ignoring the other is the worst of the three options. */
        columns: parsed.columns.length ? parsed.columns.map((p) => ({ path: p })) : view.columns,
        orderBy: parsed.orderBy.length ? parsed.orderBy : view.orderBy,
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      };
    }
    const parsedIncludes = parseChildIncludes(body.include);
    if (!parsedIncludes.ok) return refusal(400, [parsedIncludes.error]);
    if (errors.length) return reply(200, { errors });

    try {
      // One wave from here when no child includes follow; with includes, the last child read closes the snapshot.
      if (!parsedIncludes.specs.length) options.lastWave?.();
      const most = viewRowsMost(schema, merged, options.rowsMost);
      const boundedLimit = most === undefined ? body.limit : Math.min(clampLimit(body.limit ?? merged.limit), most);
      const {
        view: validated,
        result,
        total,
        more,
        limit,
        offset,
      } = await readView(adapter, schema, merged, { limit: boundedLimit, offset: body.offset }, countMode);
      let included: Record<string, unknown> | undefined;
      if (parsedIncludes.specs.length) {
        const inc = await runChildIncludes(
          adapter,
          schema,
          merged.base,
          validated,
          result.columns,
          result.rows,
          parsedIncludes.specs,
          options.now(),
          person,
          options.lastWave,
        );
        if (!inc.ok) return refusal(400, [inc.error]);
        included = inc.included;
      }
      return sendData(path, {
        view: validated,
        text: viewToTextWithSchema(schema, merged),
        ...(total === undefined ? {} : { total }),
        columns: result.columns,
        resolved: result.resolved,
        joins: result.joins,
        rows: result.rows,
        ...(included ? { included } : {}),
        ...(result.partial ? { partial: result.partial } : {}),
        ms: result.ms,
        sql: result.sql,
        explain: options.app ? '' : explainView(schema, { ...merged, limit }, styleFor(schema)),
        more,
        limit,
        offset,
        errors: [],
      });
    } catch (err) {
      if (err instanceof PathError) {
        return refusal(400, [err.message]);
      }
      throw err;
    }
  }

  /* `countLimit`, here and on /api/run, bounds the count (countLimitOf): at
     most that many rows are counted, and past it the answer is the bound with
     `capped`. Absent, the count is the one these routes always gave. */
  if (path === '/api/count') {
    options.lastWave?.();
    const result = await readCount(adapter, schema, {
      table: String(body.table ?? ''),
      filter: body.filter as Filter | undefined,
      exact: body.exactCount === true,
      countLimit: body.countLimit,
    });
    return reply(200, {
      count: result.count,
      exact: result.exact,
      ...(result.capped ? { capped: true as const } : {}),
    } satisfies ResourceHttpReply<'/api/count', 'db'>);
  }

  return undefined;
}

function reply(status: number, body: unknown): ResourceReadHttpReply {
  return { status, body };
}

function refusal(status: number, messages: string[]): ResourceReadHttpReply {
  return reply(status, { error: messages[0], errors: messages.map((message) => ({ message })) });
}

/**
 * Run a view for the query bar, answering in the shape the grid expects.
 *
 * Same keys as `/api/run`'s ordinary answer — `table`, `columns`, `rows`,
 * `total`, `explain` — so the renderer needs no branch. What it gains is
 * `resolved`, which says what each output column actually is; a client that
 * ignores it renders path-named columns as plain text, which is a degradation
 * rather than a break.
 */
async function runViewForBar(
  adapter: Adapter,
  schema: DatabaseSchema,
  view: ViewDef,
  body: Record<string, unknown>,
  app: AppReads | undefined,
  countMode: 'none' | 'exact' = 'exact',
  paging?: ViewPaging,
): Promise<ResourceReadHttpReply> {
  try {
    const {
      view: validated,
      result,
      total,
      limit,
      offset,
    } = await readView(
      adapter,
      schema,
      paging?.view ?? view,
      { limit: body.limit, offset: body.offset },
      countMode,
      undefined,
      paging?.continuation,
    );
    /* A row's value for an order path is under the column that path compiled to. */
    const named = (path: string) => result.resolved?.find((column) => column.path === path)?.name ?? path;
    const settled = paging ? settlePage(paging.order, paging.extra, result, named) : undefined;
    const dropped = new Set(paging?.extra ?? []);
    const value = {
      table: view.base,
      view: validated,
      text: viewToTextWithSchema(schema, view),
      columns: settled?.columns ?? result.columns,
      resolved: dropped.size ? result.resolved?.filter((column) => !dropped.has(column.path)) : result.resolved,
      joins: result.joins,
      rows: settled?.rows ?? result.rows,
      ...(result.partial ? { partial: result.partial } : {}),
      ...(settled?.bounds ? { bounds: settled.bounds } : {}),
      ...(paging?.continuation ? { keyset: true as const } : {}),
      ms: result.ms,
      total,
      limit,
      offset,
      explain: app ? '' : explainView(schema, { ...view, limit }, styleFor(schema)),
      errors: [],
    } satisfies ResourceHttpReply<'/api/run', 'db'>;
    return reply(200, app ? app.reply(value) : value);
  } catch (err) {
    if (err instanceof PathError) return refusal(400, [err.message]);
    throw err;
  }
}

/**
 * Which dialect writes the SQL shown in the explain panel.
 *
 * The adapter picks its own style when it runs the statement; this is the
 * copy the user reads, and it has to agree with what actually ran or the
 * panel is teaching the wrong thing.
 * @public the database browser's (scripts/boundary/entries.json, "host")
 */
export function styleFor(schema: DatabaseSchema): SqlStyle {
  return styleForDialect(schema.dialect);
}

/**
 * Coerce a JSON body into a `ViewDef`.
 *
 * Shape only. Whether the paths mean anything is `compileView`'s job, and it
 * refuses what it cannot resolve — so this does not need to know the schema,
 * and there is no second, weaker validator to disagree with the first.
 */
export function normaliseView(raw: unknown): ViewDef {
  const v = (raw ?? {}) as Record<string, unknown>;
  const columns = Array.isArray(v.columns) ? v.columns : [];
  const orderBy = Array.isArray(v.orderBy) ? v.orderBy : [];
  // Keep absent fields absent. Otherwise a plain view makes internal page reads
  // serialize and parse every row just to remove undefined metadata (reply.ts).
  return {
    id: String(v.id ?? ''),
    name: String(v.name ?? ''),
    base: String(v.base ?? '').trim(),
    columns: columns
      .map((c) => {
        if (typeof c === 'string') return { path: c };
        const column = c as { path?: unknown; alias?: string } | null;
        const path = String(column?.path ?? '');
        const alias = column?.alias;
        return alias === undefined ? { path } : { path, alias };
      })
      .filter((c) => c.path),
    ...(Array.isArray(v.aggregates) ? { aggregates: v.aggregates as ViewDef['aggregates'] } : {}),
    ...(v.filter != null ? { filter: v.filter as ViewDef['filter'] } : {}),
    orderBy: orderBy
      .map((o) => {
        const entry = o as { path?: unknown; direction?: unknown; near?: unknown };
        return {
          path: String(entry?.path ?? ''),
          direction: entry?.direction === 'desc' ? ('desc' as const) : ('asc' as const),
          /* A similar list's closest-first order. Only a number passes here,
             and the compiler refuses one that is not finite and safe. */
          ...(typeof entry?.near === 'number' ? { near: entry.near } : {}),
        };
      })
      .filter((o) => o.path),
    ...(typeof v.limit === 'number' ? { limit: v.limit } : {}),
  };
}

function minRowsMost(tables: Iterable<string>, rowsMost: (table: string) => number | undefined): number | undefined {
  let most: number | undefined;
  for (const id of tables) {
    const bound = rowsMost(id);
    if (bound !== undefined) most = most === undefined ? bound : Math.min(most, bound);
  }
  return most;
}

function queryRowsMost(
  schema: DatabaseSchema,
  table: string,
  filter: Filter | undefined,
  rowsMost: ((table: string) => number | undefined) | undefined,
): number | undefined {
  if (!rowsMost) return undefined;
  const baseId = findTable(schema, table)?.id ?? table;
  const tables = new Set<string>([baseId]);
  const visit = (base: string, groups: Filter['groups'] | undefined) => {
    for (const group of groups ?? []) {
      for (const c of group) {
        if (c.within) {
          const inner = findTable(schema, c.within.table);
          if (inner) {
            tables.add(inner.id);
            visit(inner.id, c.within.filter?.groups);
          }
        }
        if (c.any?.via) {
          const ref = backrefsTo(schema, base).find(
            (b) => `${b.child}.${b.fk.from.columns.join('+')}` === c.any!.via || b.name === c.any!.via,
          );
          if (ref) {
            tables.add(ref.child);
            visit(ref.child, c.any.filter?.groups);
          }
        }
      }
    }
  };
  visit(baseId, filter?.groups);
  return minRowsMost(tables, rowsMost);
}

function viewRowsMost(
  schema: DatabaseSchema,
  view: ViewDef,
  rowsMost: ((table: string) => number | undefined) | undefined,
): number | undefined {
  if (!rowsMost) return undefined;
  const baseId = findTable(schema, view.base)?.id ?? view.base;
  const tables = new Set<string>([baseId]);
  const seen = new Set<string>();
  const addPath = (base: string, text: string) => {
    if (!text) return;
    const { resolved } = tryResolvePath(schema, base, text);
    if (!resolved) return;
    for (const hop of resolved.hops) tables.add(hop.to.table);
    tables.add(resolved.table.id);
    if (resolved.cover) tables.add(resolved.cover.from);
    if (resolved.tags) {
      tables.add(resolved.tags.through);
      tables.add(resolved.tags.to);
    }
    if (resolved.rollup) for (const { table } of rollupReads(resolved.rollup)) tables.add(table);
    if (resolved.computed) {
      const key = `${base}\u0000${text}`;
      if (!seen.has(key)) {
        seen.add(key);
        const on = text.includes('.') ? text.slice(0, text.lastIndexOf('.') + 1) : '';
        for (const read of resolved.computed.reads) addPath(base, `${on}${read}`);
      }
    }
  };
  for (const col of view.columns ?? []) addPath(baseId, col.path);
  for (const order of view.orderBy ?? []) if (!order.alias) addPath(baseId, order.path);
  const walkFilter = (
    base: string,
    groups:
      | ReadonlyArray<
          ReadonlyArray<{
            path?: string;
            column?: string;
            other?: string;
            any?: { via: string; filter?: { groups?: ReadonlyArray<ReadonlyArray<Record<string, unknown>>> } };
            within?: { table: string; filter?: { groups?: ReadonlyArray<ReadonlyArray<Record<string, unknown>>> } };
          }>
        >
      | undefined,
  ) => {
    for (const group of groups ?? []) {
      for (const c of group) {
        if (c.within) {
          const inner = findTable(schema, c.within.table);
          if (inner) {
            tables.add(inner.id);
            walkFilter(inner.id, c.within.filter?.groups);
          }
        } else if (c.any?.via) {
          const ref = backrefsTo(schema, base).find(
            (b) => `${b.child}.${b.fk.from.columns.join('+')}` === c.any!.via || b.name === c.any!.via,
          );
          if (ref) {
            tables.add(ref.child);
            walkFilter(ref.child, c.any.filter?.groups);
          }
        } else {
          if (c.path) addPath(base, c.path);
          if (c.column) addPath(base, c.column);
        }
        if (c.other) addPath(base, c.other);
      }
    }
  };
  walkFilter(baseId, view.filter?.groups as never);
  for (const rollup of Object.values(view.computed ?? {})) for (const { table } of rollupReads(rollup)) tables.add(table);
  for (const expressed of Object.values(view.expressions ?? {}))
    for (const read of expressed.reads) addPath(baseId, expressed.on ? `${expressed.on}.${read}` : read);
  for (const agg of view.aggregates ?? []) {
    try {
      const resolved = resolveAggregate(schema, baseId, agg);
      tables.add(resolved.child.id);
      tables.add(resolved.parent.id);
    } catch {
      /* readView refuses invalid aggregates */
    }
  }
  return minRowsMost(tables, rowsMost);
}
