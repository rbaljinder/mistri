/**
 * Dashboard resolution against a database catalog: judges every section's
 * table, window phrases, breakdown/funnel/view queries, targets, and filters
 * in one pass so all startup problems surface together.
 */
import { tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { computedColumnMeta } from '@mistriwork/engine/shared/computed.js';
import { andQuery, expandSegments, parseQuery, saidAt, topLevelConditions, type QueryPerson } from '@mistriwork/engine/shared/query.js';
import { funnelChains, funnelText } from '@mistriwork/engine/shared/funnel.js';
import { parseViewQuery, resolvePath } from '@mistriwork/engine/shared/view.js';
import { textToBreakdown } from '@mistriwork/engine/shared/breakdowntext.js';
import { boundWindowEdges } from '@mistriwork/engine/shared/dashboardAsks.js';
import { autoKeyOf, withUnit } from '@mistriwork/engine/shared/autoBucket.js';
import { DEFAULT_WINDOWS, type AppDashSection, type AppDashboardView, type AppDef, type DashTarget } from './appModel.js';
import { metricCohortQuery } from './appViews.js';
import { PREVIOUS_PERIOD, hasWindowPhrase, previousPeriodQuery, withoutWindowPhrase } from './dashWindow.js';

/**
 * When a metric's data target is the same table and measure with every condition the target asks also asked by the
 * metric, the metric is a subset of the target — e.g. "paid invoices" against "all invoices" — not an independent
 * goal. The check is structural over top-level `and`s with segments written out.
 */
function wholeTarget(
  s: { query?: string; measure?: string; over?: string },
  table: { id: string; segments?: Readonly<Record<string, string>> },
  target: DashTarget,
): DashTarget | undefined {
  if (target.by || target.table !== table.id) return undefined;
  const squash = (text: string | undefined) => (text ?? 'count').replace(/\s+/g, ' ').trim();
  if (squash(target.measure) !== squash(s.measure)) return undefined;
  /* The author's own window on the metric's clock is not a condition the whole lacks: it is carried over, below. */
  const base = s.over ? withoutWindowPhrase(s.query, s.over) : undefined;
  const held = topLevelConditions(s.query ?? '', table.segments);
  const asked = new Set(topLevelConditions(base ?? s.query ?? '', table.segments));
  if (!topLevelConditions(target.query ?? '', table.segments).every((condition) => asked.has(condition))) return undefined;
  const window = base === undefined ? [] : held.filter((condition) => !asked.has(condition));
  return {
    ...target,
    ...(s.over && !target.over ? { over: s.over } : {}),
    ...(window.length ? { query: andQuery(target.query, ...window), windowBase: target.query ?? '' } : {}),
  };
}

/** The window's edges a custom section's read is judged with at load: two days no App writes, so the served query
    gives them back as `window.start` and `window.end`. */
const JUDGED_EDGES = { start: '1001-01-01', end: '1001-01-02' } as const;

/**
 * A dashboard resolves its own way: every section's table by the id-or-name
 * convention, every metric and compare through the breakdown grammar its
 * number will run in, every list query through the real parser. Same
 * contract as a list view — carried with its reason, never dropped.
 */
export function resolveDashboard(
  entry: AppDashboardView,
  schema: DatabaseSchema,
  person: QueryPerson | undefined,
  views: AppDef['views'],
): AppDashboardView {
  const me = person ? { me: person } : {};
  /* Every section is judged, and every problem kept: a dashboard with
     five typos used to be five reload cycles, one refusal at a time.
     Each section still stops at its own first problem — the checks
     below build on one another — but the next section gets its turn. */
  const problems: string[] = [];
  let dashError: string | undefined;
  const windows = entry.windows ?? DEFAULT_WINDOWS;
  const resolveSections = (authored: readonly AppDashSection[]): AppDashSection[] =>
    authored.map((s): AppDashSection => {
      if (dashError) {
        problems.push(dashError);
        dashError = undefined;
      }
      /* A note has no table to resolve and no grammar to judge. */
      if (s.kind === 'note') return s;
      /* An activity's resources, by the id-or-name convention: one this
       catalog does not hold (a reader whose grant leaves it out) is left out
       of the feed, as its rows are left out of every other read. */
      if (s.kind === 'activity') {
        return {
          ...s,
          resources: Object.fromEntries(
            Object.entries(s.resources ?? {}).flatMap(([name, mark]) => {
              const table = tableNamed(schema, name);
              return table ? [[table.id, mark]] : [];
            }),
          ),
        };
      }
      /* A find's resources likewise: one this reader's catalog lacks is not searched. */
      if (s.kind === 'find')
        return {
          ...s,
          searched: (s.searched ?? []).flatMap((name) => tableNamed(schema, name)?.id ?? []),
        };
      /* A first run's step is served its table, whose first row marks it done; a step
       whose table this catalog lacks is left out: the reader could not take it. */
      if (s.kind === 'firstRun') {
        const steps = (s.steps ?? []).flatMap((step) => {
          const view = views[step.view];
          const table = view && 'table' in view && typeof view.table === 'string' ? tableNamed(schema, view.table) : undefined;
          return table ? [{ ...step, table: table.id }] : [];
        });
        return { ...s, steps };
      }
      /* A custom section's reads are rows sections in all but drawing: each is judged as one, and
       keeps what resolving one served (its table id, the query without its own window). */
      if (s.kind === 'custom') {
        /* A read's query may name the window's edges (`starts_at >= window.start`), which the client binds as it asks
           (CustomSection.tsx): judged here bound to two days nobody writes, and served as written. */
        const edged = (query: string | undefined) => boundWindowEdges(query, JUDGED_EDGES);
        const unedged = (query: string | undefined) =>
          query?.replaceAll(JUDGED_EDGES.start, 'window.start').replaceAll(JUDGED_EDGES.end, 'window.end');
        const reads = s.reads ?? {},
          names = Object.keys(reads);
        const resolved = resolveSections(
          names.map((name): AppDashSection => {
            const { table, query, show, sort, limit, over } = reads[name];
            return {
              kind: 'rows',
              title: `${s.title ?? s.component?.id ?? 'custom'}, rows "${name}"`,
              table,
              query: edged(query),
              show,
              sort,
              limit,
              over,
            };
          }),
        );
        /* Its aggregate reads are a metric (one figure) or a breakdown (a `by`) in all but drawing, judged through the
           grammar their number will run in, and keep what resolving one served. */
        const totals = s.aggregates ?? {},
          totalNames = Object.keys(totals);
        const resolvedTotals = resolveSections(
          totalNames.map((name): AppDashSection => {
            const { table, query, measure, by, limit, over } = totals[name];
            return {
              kind: by === undefined ? 'metric' : 'breakdown',
              title: `${s.title ?? s.component?.id ?? 'custom'}, figures "${name}"`,
              table,
              query: edged(query),
              measure,
              by,
              limit,
              over,
            };
          }),
        );
        return names.length || totalNames.length
          ? {
              ...s,
              ...(names.length
                ? {
                    reads: Object.fromEntries(
                      names.map((name, i) => [
                        name,
                        {
                          ...reads[name],
                          table: resolved[i].table ?? reads[name].table,
                          ...(resolved[i].windowBase === undefined ? {} : { windowBase: unedged(resolved[i].windowBase) }),
                        },
                      ]),
                    ),
                  }
                : {}),
              ...(totalNames.length
                ? {
                    aggregates: Object.fromEntries(
                      totalNames.map((name, i) => [
                        name,
                        {
                          ...totals[name],
                          table: resolvedTotals[i].table ?? totals[name].table,
                          ...(resolvedTotals[i].windowBase === undefined ? {} : { windowBase: unedged(resolvedTotals[i].windowBase) }),
                        },
                      ]),
                    ),
                  }
                : {}),
            }
          : s;
      }
      /* The Branding and integrations blocks read the tenant's own settings, and a command's button runs a command:
         none of them reads a table. */
      if (
        s.kind === 'branding' ||
        s.kind === 'integrations' ||
        s.kind === 'webhooks' ||
        s.kind === 'domains' ||
        s.kind === 'usage' ||
        s.kind === 'auditLog' ||
        s.kind === 'sso' ||
        s.kind === 'dataExport' ||
        s.kind === 'knowledge' ||
        s.kind === 'command'
      )
        return s;
      const sTable = tableNamed(schema, s.table ?? '');
      if (!sTable) {
        dashError ??= `Section "${s.title ?? s.kind}": no table "${s.table}" on this connection.`;
        return s;
      }
      /* A metric over a clock compares with the period before by default: the change is most of what a figure on a
         dashboard is read for, and an author had to know to write `compare: 'previous period'` to get it. A
         compare written by hand is still the author's. */
      const followsClock = s.kind === 'metric' && Boolean(s.over) && s.compare === undefined;
      if (!dashError && s.spark && !s.over) {
        dashError = `Section "${s.title ?? s.kind}": "spark" needs "over" — the date column the trend is bucketed by.`;
      }
      /* A metric's target may itself stand on a date filter. That condition
       belongs to the room, not the replaceable window: derive periods from
       the refinement alone, then put the standing filter back. */
      /* A window inside a segment (`recent: 'closed_on = last 90 days'`) is the author's window as surely as one
         written inline: the section is served the conditions the segment names, so the reader's window replaces
         it here and the client reads it in the title (dashboardModel.ts authoredWindow), as it would inline. */
      if (s.over && s.query && sTable.segments && withoutWindowPhrase(s.query, s.over) === undefined) {
        const written = expandSegments(s.query, sTable.segments).text;
        if (written !== s.query && withoutWindowPhrase(written, s.over) !== undefined) s = { ...s, query: written };
      }
      const target = s.kind === 'metric' && s.view ? views[s.view] : undefined;
      const standing = target && 'query' in target ? metricCohortQuery(undefined, target.query) : undefined;
      const scoped = (query: string | undefined) => (standing ? metricCohortQuery(standing, query) : query);
      const windowQuery =
        standing && s.query === standing
          ? undefined
          : standing && s.query?.startsWith(`${standing} and `)
            ? s.query.slice(standing.length + 5)
            : s.query;
      /* A query that already windows the `over` column — `close_date =
       last 90 days` — hands the client that query *without* the phrase,
       so the reader's window replaces the author's rather than
       intersecting it: "last 12 months" picked used to mean the ninety
       days both windows share, and the pill did nothing. A compare
       derived from "previous period" is marked so the client can
       re-derive it against the reader's window; a compare written by
       hand is the author's and hides while a window is picked, because
       comparing the reader's window to the author's is not a delta. */
      if (!dashError && s.over) {
        const base = withoutWindowPhrase(windowQuery, s.over);
        if (base !== undefined) s = { ...s, windowBase: scoped(base) ?? '' };
        if (s.kind === 'metric' && (s.compare === PREVIOUS_PERIOD || followsClock)) s = { ...s, comparePeriod: true };
      }
      /* The window is a condition the reader will ask for later: judge
       it now, so a bad column or a phrase the grammar does not speak
       is a startup error and not a dead control. Date-ness is checked
       by declared type — against a text column, `status = last 30
       days` parses happily as an equality with that literal, which is
       exactly the quiet wrong answer this refusal exists to prevent. */
      if (!dashError && s.over) {
        /* A computed date (`renews_on: computed.date('ends_on + term months')`) windows like a stored one: every read
         of the section writes its expression where a condition names it. */
        const computedOver =
          sTable.computed && Object.hasOwn(sTable.computed, s.over) ? computedColumnMeta(s.over, sTable.computed[s.over]) : undefined;
        const overCol = sTable.columns.find((c) => c.name === s.over) ?? computedOver;
        /* The window phrase is the grammar's to judge, against the column as a list reads it. */
        const phrased = computedOver
          ? {
              ...schema,
              tables: schema.tables.map((t) => (t.id === sTable.id ? { ...t, columns: [...t.columns, computedOver] } : t)),
            }
          : schema;
        if (!overCol) {
          dashError = `Section "${s.title ?? s.kind}": "${sTable.name}" has no column "${s.over}" — named in its "over".`;
        } else if (!/date|time/i.test(overCol.type ?? '')) {
          dashError = `Section "${s.title ?? s.kind}": "${s.over}" is ${overCol.type || 'untyped'}, so the time window cannot narrow by it. Pick a date column. See \`mistri docs dates-and-types\`.`;
        } else {
          /* The section's own windows are judged like the dashboard's; the dashboard's still are,
           though they pass it over, so a phrase is refused the same wherever it is written. */
          for (const w of [...windows, ...(s.windows ?? [])]) {
            const parsed = parseQuery(`${sTable.id} ${s.over} = ${w}`, {
              schema: phrased,
            });
            if (parsed.errors.length) {
              dashError = `Section "${s.title ?? s.kind}" over "${s.over}": ${parsed.errors[0].message}`;
              break;
            }
          }
        }
      }
      if (!dashError && s.kind === 'board' && !sTable.columns.some((c) => c.name === s.by)) {
        dashError = `Section "${s.title ?? s.kind}": "${sTable.name}" has no column "${s.by}" — a board's lanes come from one of its own columns.`;
      }
      if (!dashError && s.kind === 'board' && s.lanes) {
        const allowed = sTable.columns.find((column) => column.name === s.by)?.allowed;
        const unknown = allowed && s.lanes.filter((lane) => !allowed.includes(lane));
        if (unknown?.length) {
          dashError = `Section "${s.title ?? s.kind}": "${sTable.name}.${s.by}" has unknown lane values ${unknown.map((lane) => JSON.stringify(lane)).join(', ')}. Use values from its declared vocabulary.`;
        }
      }
      if (!dashError) {
        if (s.kind !== 'rows' && s.kind !== 'board') {
          /* A chart is a breakdown drawn differently; both are judged in
           the grammar the numbers will run in, a metric in its
           one-group form. */
          /* A scatter's `x` is a second measure, judged in the same line as the one it is asked in (dashboardAsks.ts). */
          const measured = `${s.x ? `${s.x}, ` : ''}${s.measure ?? 'count'}`;
          /* `auto` is decided in the browser, before the read (autoBucket.ts): judged here as the finest unit it can
             become, so its column is held to the same rule `day x` is — and a text column is refused in the words
             a window on one is. */
          const autoKey = s.kind === 'chart' ? autoKeyOf(s.by) : null;
          if (autoKey && !autoKey.column.includes('.')) {
            const column =
              sTable.columns.find((c) => c.name === autoKey.column) ??
              (sTable.computed && Object.hasOwn(sTable.computed, autoKey.column)
                ? computedColumnMeta(autoKey.column, sTable.computed[autoKey.column])
                : undefined);
            if (column && !/date|time/i.test(column.type ?? '')) {
              dashError = `Section "${s.title ?? s.kind}": "auto ${autoKey.column}" cuts a date into periods and "${autoKey.column}" is ${column.type || 'untyped'}, so it cannot be cut by time [not-a-date]. Pick a date column. See \`mistri docs dates-and-types\`.`;
            }
          }
          const text = [
            sTable.id,
            s.query,
            s.kind === 'metric' ? (s.measure ?? 'count') : `${measured} by ${s.by && autoKey ? withUnit(s.by, 'day') : s.by}`,
          ]
            .filter(Boolean)
            .join(' ');
          /* A funnel is judged a stage at a time, in the line it will ask (funnel.ts), so a refusal names the stage. */
          const chains = s.kind === 'funnel' ? funnelChains(s.stages ?? []) : [];
          for (const [index, chain] of chains.entries()) {
            const stage = textToBreakdown(
              schema,
              funnelText({ table: sTable.id, query: s.query, stages: [{ label: '', query: chain }] }) ?? '',
              me,
            );
            if (stage.errors?.length && !dashError)
              dashError = `Section "${s.title ?? s.kind}", stage "${s.stages?.[index]?.label}": ${stage.errors[0].message}`;
          }
          const parsed = s.kind === 'funnel' ? { errors: [], breakdown: undefined } : textToBreakdown(schema, text, me);
          if (!dashError && parsed.errors?.length) dashError = `Section "${s.title ?? s.kind}": ${parsed.errors[0].message}`;
          if (!dashError && s.kind === 'matrix' && (parsed.breakdown?.by?.length ?? 0) !== 2) {
            dashError = `Section "${s.title ?? s.kind}": a matrix crosses exactly two keys; "${s.by}" has ${parsed.breakdown?.by?.length ?? 0}.`;
          }
          if (!dashError && (s.compare === PREVIOUS_PERIOD || followsClock)) {
            const prev = previousPeriodQuery(windowQuery);
            /* A metric with no window of its own, over a date column, follows
             the reader's: the compare is derived against whatever window is
             picked (dashboardModel.ts, windowed), and there is no change to
             show until one is. */
            if ('error' in prev && s.over && !hasWindowPhrase(windowQuery)) {
              s = { ...s, compare: undefined, comparePeriod: true };
            } else if ('error' in prev) {
              /* A compare the author did not ask for never refuses: two windows of its own mean the change is
                 theirs to write, and the figure stands without one. */
              if (!followsClock) dashError = `Section "${s.title ?? s.kind}": ${prev.error}`;
            } else s = { ...s, compare: scoped(prev.query) };
          }
          if (!dashError && s.compare) {
            const cmp = textToBreakdown(schema, [sTable.id, s.compare, s.measure ?? 'count'].filter(Boolean).join(' '), me);
            if (cmp.errors?.length) dashError = `Section "${s.title ?? s.kind}" compare: ${cmp.errors[0].message}`;
          }
          /* A goal read from data is a second metric: judged in the same grammar, its table resolved to an id. */
          if (!dashError && s.target !== undefined && typeof s.target === 'object') {
            const goalTable = tableNamed(schema, s.target.table);
            if (!goalTable) dashError = `Section "${s.title ?? s.kind}" target: no table "${s.target.table}" on this connection.`;
            else {
              /* A breakdown's goal is grouped by its own `by`, a row per group, and windowed by its own `over` (G76). */
              const { by, over: overName } = s.target;
              const goal = textToBreakdown(
                schema,
                [goalTable.id, s.target.query, by ? `${s.target.measure} by ${by}` : s.target.measure].filter(Boolean).join(' '),
                me,
              );
              const over = overName ? goalTable.columns.find((column) => column.name === overName) : undefined;
              if (goal.errors?.length) dashError = `Section "${s.title ?? s.kind}" target: ${goal.errors[0].message}`;
              else if (!by && goal.breakdown?.by.length)
                dashError = `Section "${s.title ?? s.kind}" target: a goal is one number, so its measure takes no "by".`;
              else if (by && (goal.breakdown?.by.length ?? 0) !== 1)
                dashError = `Section "${s.title ?? s.kind}" target: a goal per group is grouped by one column, "${by}".`;
              else if (overName && !over)
                dashError = `Section "${s.title ?? s.kind}" target: "${goalTable.name}" has no column "${overName}" — named in its "over".`;
              else if (over && !/date|time/i.test(over.type ?? ''))
                dashError = `Section "${s.title ?? s.kind}" target: "${overName}" is ${over.type || 'untyped'}, so the time window cannot narrow by it.`;
              else {
                const resolved = { ...s.target, table: goalTable.id };
                const whole = s.kind === 'metric' ? wholeTarget(s, sTable, resolved) : undefined;
                s = whole ? { ...s, target: whole, targetWhole: true } : { ...s, target: resolved };
              }
            }
          }
        } else {
          /* The query and sort through the view parser the rows run in —
           paths and column comparisons are the runtime's to walk; the
           shows through the path resolver. */
          const q = [s.query, s.sort ? `sort ${s.sort}` : ''].filter(Boolean).join(' ');
          const parsed = parseViewQuery(schema, sTable.id, q, undefined, me);
          if (parsed.errors.length) dashError = `Section "${s.title ?? s.kind}": ${saidAt(parsed.errors[0], q.trim())}`;
          for (const col of s.show ?? []) {
            if (dashError) break;
            try {
              resolvePath(schema, sTable.id, col);
            } catch (err) {
              dashError = `Section "${s.title ?? s.kind}": "${col}" (${(err as Error).message})`;
            }
          }
        }
      }
      return { ...s, table: sTable.id };
    });
  const sections = resolveSections(entry.sections);
  const aside = entry.aside === undefined ? undefined : resolveSections(entry.aside);
  if (dashError) {
    problems.push(dashError);
    dashError = undefined;
  }
  /* A pick-filter that reaches no section is a typo wearing a control:
     each named column must exist (or be a whole single-column
     reference) on at least one section's table. */
  if (!dashError) {
    for (const f of entry.filters ?? []) {
      const reaches = [...entry.sections, ...(entry.aside ?? [])].some((s) => {
        const tables =
          s.kind === 'custom'
            ? [...Object.values(s.reads ?? {}), ...Object.values(s.aggregates ?? {})].map((read) => read.table)
            : s.kind === 'note' || s.kind === 'firstRun' || !s.table
              ? []
              : [s.table];
        return tables.some((name) => Boolean(tableNamed(schema, name)?.columns.some((c) => c.name === f)));
      });
      if (!reaches) {
        dashError = `Filter "${f}": no section's table has that column.`;
        break;
      }
    }
  }
  return {
    label: entry.label,
    ...(entry.path ? { path: entry.path } : {}),
    // Plain heading copy is authored with the dashboard and needs the same
    // resolved payload as its label; this object deliberately rebuilds fields.
    ...(entry.heading ? { heading: entry.heading } : {}),
    ...(entry.headingHidden ? { headingHidden: true as const } : {}),
    ...(entry.head ? { head: entry.head } : {}),
    ...(entry.layout ? { layout: entry.layout } : {}),
    ...(entry.viewport ? { viewport: entry.viewport } : {}),
    ...(entry.description ? { description: entry.description } : {}),
    // The menu's mark, served like the label: the menus draw both.
    ...(entry.icon ? { icon: entry.icon } : {}),
    /* Parsed on a dashboard like on a list (appViews.ts), and dropped here
       until now: this object is rebuilt key by key, so a star is served only
       if it is named. */
    ...(entry.favorite ? { favorite: true as const } : {}),
    sections,
    ...(aside === undefined ? {} : { aside }),
    // Served as authored: the template is in the payload so the grid's tracks are fixed at the first paint.
    ...(entry.areas ? { areas: entry.areas } : {}),
    /* The dashboard's window is offered where a section follows it: one with its own windows picks
       its period in its own heading and passes the dashboard's over. */
    ...([...entry.sections, ...(entry.aside ?? [])].some(
      (s) =>
        (s.over && !s.windows) ||
        Object.values(s.reads ?? {}).some((read) => read.over) ||
        Object.values(s.aggregates ?? {}).some((total) => total.over),
    )
      ? {
          windows,
          ...(entry.window ? { window: entry.window } : {}),
          ...(entry.windowControl === 'button' ? { windowControl: 'button' as const } : {}),
        }
      : {}),
    ...(entry.filters?.length ? { filters: entry.filters } : {}),
    /* A page's reads gate it as a section's table gates a dashboard: this
       catalog is the reader's, so a resource they cannot read is missing
       from it, and the page is theirs to open only when every one is here. */
    ...(entry.page
      ? {
          page: {
            ...entry.page,
            reads: entry.page.reads.map((name) => {
              const table = tableNamed(schema, name);
              if (!table) problems.push(`The page reads "${name}", which this connection does not have or this reader cannot read.`);
              return table?.id ?? name;
            }),
            /* An optional read is no gate: one this reader's catalog lacks stays by its name, so the page knows the read
               is its own to ask, and the server answers it `refused` (http/pageLoad.ts). */
            ...(entry.page.optionalReads
              ? { optionalReads: entry.page.optionalReads.map((name) => tableNamed(schema, name)?.id ?? name) }
              : {}),
            // A record's tab is matched to the record page by its table's id, as the page's reads are.
            ...(entry.page.record
              ? { record: { ...entry.page.record, table: tableNamed(schema, entry.page.record.table)?.id ?? entry.page.record.table } }
              : {}),
          },
        }
      : {}),
    ...(() => {
      if (dashError) problems.push(dashError);
      if (!problems.length) return {};
      /* One sentence for the screen, every one for the problems list. */
      const error = problems.length === 1 ? problems[0] : `${problems[0]} (and ${problems.length - 1} more)`;
      return { error, errors: problems };
    })(),
  };
}
