/**
 * App view resolution against a connection's catalog: resolves every list,
 * dashboard, and form view in menu order, validating show paths, filters,
 * totals, group/order/editable/opens columns, standing queries, sorts, and
 * tabs against the real parser so misconfigured views carry an explicit
 * reason at load instead of failing per request.
 */
import { servedOverview } from './appOverview.js';
import { TAGS_COLUMN } from '@mistriwork/engine/shared/tagLists.js';
import { stitchedFarProblem, stitchedHop, stitchedListProblem } from '@mistriwork/engine/shared/stitchedPaths.js';
import { hasFilterOf } from '@mistriwork/engine/shared/listFilters.js';
import {
  columnKind,
  findTable,
  columnOrRollup,
  isBinaryType,
  isFlagColumn,
  labelColumn,
  labelPath,
  primaryKey,
  tableNamed,
  type DatabaseSchema,
  type TableMeta,
} from '@mistriwork/engine/shared/schema.js';
import { isLabelTemplate, LABEL_SEGMENT, parseLabelTemplate } from '@mistriwork/engine/shared/recordLabel.js';
import { tabNameProblem } from './appSegments.js';
import { andQuery, saidAt, type QueryPerson } from '@mistriwork/engine/shared/query.js';
import { parseViewQuery, resolvePath, tryResolvePath } from '@mistriwork/engine/shared/view.js';
import { commandInputProblem } from './command.js';
import {
  isFormView,
  viewOrder,
  type AppDashboardView,
  type AppDef,
  type AppListView,
  type ResolvedFormView,
  type ResolvedListView,
} from './appModel.js';
import { humanName, type AppNoun } from '@mistriwork/engine/shared/model.js';
import type { AppListPresentation } from '@mistriwork/engine/shared/listPresentations.js';
import { listProblem } from './appListProblems.js';
import { appFileRules } from './appResourceRules.js';
import { importProblem } from './appImport.js';
import { cardsTitled } from '@mistriwork/engine/shared/appCards.js';
import type { InferenceResource } from '@mistriwork/engine/shared/listInference.js';
import { inferredList } from './appInferredList.js';
import { declaredDisplayOf, effectiveDisplay } from '@mistriwork/engine/shared/displayDefaults.js';
import { headingOf } from '@mistriwork/engine/shared/appNoun.js';
import { checkedPerson } from './appMe.js';
import { resolveDashboard } from './appResolveDashboard.js';

/**
 * The views against one connection's schema, keyed as authored and listed in
 * the menu's order. A view whose table this connection does not have is
 * returned *with its reason* rather than dropped — a shorter menu with no
 * explanation is the failure this whole tool argues against.
 *
 * Tables resolve by id or by unambiguous bare name, the same convention as
 * the query language and MCP: a manifest is written `"work_order"`, and on
 * Postgres the table's identity is `"public.work_order"`. Matching ids
 * alone made every view "missing" on the product's primary target. What
 * is served back is the *resolved* id, because that is what every client
 * lookup — `appListFor`, the show clause, the grid — keys on.
 */
export function resolveViews(app: AppDef, schema: DatabaseSchema): Record<string, ResolvedListView | AppDashboardView | ResolvedFormView> {
  const resolved: Record<string, ResolvedListView | AppDashboardView | ResolvedFormView> = {};
  /* The tables whose rows are files, for a card's picture drawn from one. */
  const files = new Set(appFileRules(app, schema).rules.keys());
  /* `me` is judged as a request's parse will read it (appMe.ts), on a person no row is. */
  const person = checkedPerson(app, schema);
  /* What a list that declares little is drawn by (listInference.ts): the resource's record label, its display rules
     as drawn and its machine. */
  const declaredOf = declaredDisplayOf(app, schema);
  const inferenceFor =
    (name: string) =>
    (table: TableMeta): InferenceResource => {
      const resource = app.resources?.[name];
      return {
        recordLabel: resource?.recordLabel,
        display: effectiveDisplay(resource?.display, table, { machine: resource?.machine, schema, served: true, declared: declaredOf }),
        ...(resource?.machine ? { machine: resource.machine } : {}),
      };
    };
  for (const key of viewOrder(app)) {
    const view = app.views[key];
    resolved[key] = isFormView(view)
      ? resolveFormView(view, schema)
      : 'sections' in view
        ? resolveDashboard(
            view.overview ? servedOverview(view, app, schema, (name) => inferenceFor(name)(tableNamed(schema, name)!)) : view,
            schema,
            person,
            app.views,
          )
        : withImport(
            resolveListView(
              view,
              schema,
              files,
              app.resources?.[view.table]?.noun,
              person,
              app.resources?.[view.table]?.recordLabel,
              (column) => Object.keys(app.resources?.[view.table]?.display?.[column]?.icons ?? {}).length > 0,
              inferenceFor(view.table),
            ),
            schema,
          );
    /* A list's summary is a dashboard's metrics, so it resolves as a dashboard's do: each figure's table by the
       id-or-name convention, its measure through the grammar its number runs in, and a goal that counts the same
       rows without the figure's conditions as the whole it is a share of ("46 of 54 (85%)", not a target reached).
       A figure the catalog refuses is the list's refusal, said at load like any other. */
    if (!isFormView(view) && !('sections' in view) && view.summary?.length) {
      const strip = resolveDashboard({ label: view.label ?? key, sections: view.summary }, schema, person, app.views);
      const list = resolved[key] as ResolvedListView;
      resolved[key] = { ...list, summary: strip.sections, ...(strip.error && !list.error ? { error: `Summary: ${strip.error}` } : {}) };
    }
  }
  return resolved;
}

/* A list's own import that this catalog cannot run is not offered (resolveResources says why). */
function withImport(view: ResolvedListView, schema: DatabaseSchema): ResolvedListView {
  if (!view.import) return view;
  const table = tableNamed(schema, view.table);
  return table && !importProblem(view.import, table, schema) ? view : { ...view, import: false };
}

/* A form reads nothing itself; a reference input's picker reads its resource, which must be in this catalog. */
function resolveFormView(view: ResolvedFormView, schema: DatabaseSchema): ResolvedFormView {
  const problem = commandInputProblem(view.command.input, schema);
  return problem ? { ...view, error: problem } : view;
}

/**
 * A board, a queue or a calendar with no `primary` of its own, titled by its
 * record's name as this catalog names it: the resource's recordLabel column or
 * path, a template's first column, else the column the catalog names rows by.
 * A board's card reads its own row, so a path there falls back to a column.
 */
function titledPresentation(
  presentation: AppListPresentation,
  table: TableMeta,
  schema: DatabaseSchema,
  recordLabel?: string | false,
): AppListPresentation {
  if (presentation.kind !== 'board' && presentation.kind !== 'queue' && presentation.kind !== 'calendar') return presentation;
  if (presentation.primary !== LABEL_SEGMENT) return presentation;
  let named: string | undefined = labelPath(schema, table, recordLabel);
  if (named === LABEL_SEGMENT || named === undefined) {
    const template = typeof recordLabel === 'string' && isLabelTemplate(recordLabel) ? parseLabelTemplate(recordLabel) : undefined;
    named = template && 'paths' in template ? template.paths[0] : undefined;
  }
  if (named === undefined || (presentation.kind === 'board' && named.includes('.'))) named = labelColumn(table) ?? primaryKey(table)[0];
  return named === undefined ? presentation : { ...presentation, primary: named };
}

/**
 * Why a list's filter across its related tables does not read here, or
 * undefined: a path up a reference must end on a stored column of the record
 * it reaches, in this source; a `has` filter must find its rows by the one
 * reference they point at the record through (or the `via` it names), and ask
 * a value of theirs a checklist can list — a vocabulary, a reference, text
 * or a number — or be one of their segments.
 */
function crossFilterProblem(schema: DatabaseSchema, table: TableMeta, name: string, person?: QueryPerson): string | undefined {
  const me = person ? { me: person } : {};
  const has = hasFilterOf(name);
  if (!has) {
    const { resolved, error } = tryResolvePath(schema, table.id, name);
    if (error || !resolved) return error?.message ?? `"${name}" is not a path from ${table.name}.`;
    if (resolved.rollup || resolved.computed || resolved.tags || resolved.jsonKey)
      return `"${name}" is not a stored column of ${resolved.table.name}; a filter across a reference reads one.`;
    const hop = stitchedHop(schema, table.id, name);
    return hop ? stitchedFarProblem(hop, name, 'filter') : undefined;
  }
  const asColumn = parseViewQuery(schema, table.id, `${name} is not empty`, undefined, me);
  if (!asColumn.errors.length) {
    const rows = asColumn.filter.groups[0]?.[0]?.any;
    const child = rows && findTable(schema, rows.via.slice(0, rows.via.lastIndexOf('.')));
    const column = child && tryResolvePath(schema, child.id, has.asks).resolved?.column;
    if (
      column &&
      !(column.allowed?.length || column.references) &&
      (isFlagColumn(column) || !['text', 'number'].includes(columnKind(column.type)))
    )
      return (
        `"${has.asks}" of ${child.name} is ${isFlagColumn(column) ? 'a yes-or-no' : columnKind(column.type)}, which a checklist of values does not list: ` +
        `name it in a segment of ${child.name} and filter by { has: '${has.child}', segment: … }.`
      );
    return undefined;
  }
  if (!has.asks.includes('.') && !parseViewQuery(schema, table.id, name, undefined, me).errors.length) return undefined;
  const first = asColumn.errors[0];
  const child = findTable(schema, has.child) ?? schema.tables.find((t) => t.name === has.child);
  if (child && !has.asks.includes('.') && !child.columns.some((c) => c.name === has.asks) && first.message.includes(`"${has.asks}"`))
    return `${child.name} has no column or segment "${has.asks}".`;
  return first.message;
}

/**
 * Every list filter across a related table that does not read, against the
 * whole catalog (segments served): one problem each, naming the view and the
 * filter. A reader's own catalog leaves such a filter off (resolveListView).
 */
export function listFilterProblems(app: AppDef, schema: DatabaseSchema): string[] {
  const person = checkedPerson(app, schema);
  const problems: string[] = [];
  for (const [key, view] of Object.entries(app.views ?? {})) {
    if (isFormView(view) || 'sections' in view || !view.filters?.length) continue;
    const table = tableNamed(schema, view.table);
    if (!table) continue;
    for (const name of view.filters) {
      if (!name.includes('.') && !hasFilterOf(name)) continue;
      const problem = crossFilterProblem(schema, table, name, person);
      if (problem) problems.push(`view "${key}": This view's filter "${name}": ${problem}`);
    }
  }
  return problems;
}

function resolveListView(
  view: AppListView,
  schema: DatabaseSchema,
  files?: ReadonlySet<string>,
  noun?: AppNoun,
  person?: QueryPerson,
  recordLabel?: string | false,
  icons?: (column: string) => boolean,
  infer?: (table: TableMeta) => InferenceResource,
): ResolvedListView {
  const me = person ? { me: person } : {};
  const table = tableNamed(schema, view.table);
  let error: string | undefined;
  if (!table) {
    error = `This connection has no table "${view.table}" — or more than one, and the name needs qualifying.`;
  } else {
    if (infer) view = inferredList(view, schema, table, infer(table));
    if (view.presentation) view = { ...view, presentation: titledPresentation(view.presentation, table, schema, recordLabel) };
    /* A show entry may be a dotted label path — "account_id.name" puts
       the record's name where its id would sit — judged by the same path
       resolver every dotted column goes through. */
    const badPaths: string[] = [];
    for (const path of view.show ?? []) {
      try {
        resolvePath(schema, table.id, path);
      } catch (err) {
        badPaths.push(`"${path}" (${(err as Error).message})`);
      }
    }
    // A record's tags filter too (tagLists.ts): a checklist of its tags. And a rollup or a computed column, as it
    // reads in a condition: a customer's lifetime spend is a Min/Max like any number (`spent >= 500`).
    /* A filter across a reference, or over the rows that point at the record (listFilters.ts), is the reader's
       where this catalog reads every table and column it walks, and is left off where it does not: a facet
       is no way into a table a reader is not granted. Its author's mistakes are named at load
       (listFilterProblems), against the whole catalog. */
    const crossing = (name: string) => name.includes('.') || hasFilterOf(name) !== undefined;
    const missing = (view.filters ?? []).filter(
      (name) => !crossing(name) && !columnOrRollup(table, name) && !(name === TAGS_COLUMN && table.tags),
    );
    if (view.filters?.some(crossing))
      view = { ...view, filters: view.filters.filter((name) => !crossing(name) || !crossFilterProblem(schema, table, name, person)) };
    /* A total is a sum, so it names a numeric column of the resource itself — stored, or computed: the footer asks
       `sum <name>` as a dashboard measure does, and a measure writes a computed number's expression where it is named. */
    /* A suggestion reads `<column> contains "<typed>"` and fills a box that searches with `contains`: text, both. */
    const textColumn = (name: string) => {
      const column = table.columns.find((c) => c.name === name);
      return column !== undefined && columnKind(column.type) === 'text';
    };
    const suggestError = Object.entries(view.suggest ?? {})
      .flatMap(([filter, columns]) =>
        [filter, ...columns]
          .filter((name) => !textColumn(name))
          .map(
            (name) =>
              `This view's suggest: "${name}"${name === filter ? '' : ` (suggested for "${filter}")`} must be a text column of "${table.name}"; a suggestion is a value typed into a search.`,
          ),
      )
      .at(0);
    const badTotals = (view.totals ?? []).filter((name) => {
      const column = table.columns.find((c) => c.name === name);
      if (column) return columnKind(column.type) !== 'number';
      // A numeric rollup sums as a column does: the footer asks `sum <name>`, and a measure reads a rollup by name.
      if (table.rollups && Object.hasOwn(table.rollups, name)) return columnKind(table.rollups[name].type) !== 'number';
      return !(table.computed && Object.hasOwn(table.computed, name) && table.computed[name].type === 'number');
    });
    /* A group is one of the table's own values, as a board's lane is: the rows are read in its order and its heads
       are a breakdown of it. The key names one row apiece, and a document or bytes have no value to stand under. */
    const groupColumn = view.group === undefined ? undefined : table.columns.find((c) => c.name === view.group);
    const groupError =
      view.group === undefined
        ? undefined
        : !groupColumn
          ? `This view's group: "${view.group}" must be a local column of "${table.name}"; its rows stand under its values.`
          : groupColumn.primaryKey
            ? `This view's group names "${view.group}", the primary key: every group would be one row. Group by a value rows share.`
            : /json/i.test(groupColumn.type) || isBinaryType(groupColumn.type)
              ? `This view's group names "${view.group}", a ${groupColumn.type} column, whose values rows do not stand under. Group by a column of words, numbers or dates.`
              : undefined;
    const listError = view.presentation && listProblem(view.presentation, table, schema, files, icons);
    /* A hand order is kept in a number of the resource's own — never its key, which names the row while its place changes. */
    const orderColumn = view.order === undefined ? undefined : table.columns.find((c) => c.name === view.order);
    const orderError =
      view.order === undefined
        ? undefined
        : !orderColumn
          ? `This view's order: "${view.order}" must be a local readable column of "${table.name}".`
          : columnKind(orderColumn.type) !== 'number'
            ? `This view's order: "${view.order}" is ${orderColumn.type || 'untyped'}; a row's place in the list is a number.`
            : orderColumn.primaryKey
              ? "This view's order must not be a primary key column: the key names a row, and its place changes."
              : undefined;
    /* A cell edited in place is one of the table's own values: a label path
       is another record's, the key names the row, and a document or bytes
       have no one-line editor. */
    const editableError = Array.isArray(view.editable)
      ? view.editable
          .map((name) => {
            const column = table.columns.find((c) => c.name === name);
            if (!column) return `This view's editable: "${name}" is not a column of "${table.name}".`;
            if (column.primaryKey)
              return `This view's editable names "${name}", the primary key: the key names the row, so it is never edited in place.`;
            if (/json/i.test(column.type) || isBinaryType(column.type))
              return `This view's editable names "${name}", a ${column.type} column, which has no editor in a cell. Leave it out of "editable".`;
            return undefined;
          })
          .find(Boolean)
      : undefined;
    const opensColumn = view.opens === undefined ? undefined : table.columns.find((c) => c.name === view.opens);
    const opensError =
      view.opens === undefined || opensColumn?.references
        ? undefined
        : `This view's opens: "${view.opens}" must be a reference column of "${table.name}"; a row opens the record it names.`;
    if (badPaths.length) {
      error = `This view's show cannot be resolved on "${table.name}": ${badPaths.join(', ')}.`;
    } else if (missing.length) {
      error = `"${table.name}" has no column ${missing.map((m) => `"${m}"`).join(', ')} — named in this view's filters.`;
    } else if (badTotals.length) {
      error = `This view's totals name ${badTotals.map((m) => `"${m}"`).join(', ')}, which "${table.name}" has no numeric column called.`;
    } else if (suggestError) {
      error = suggestError;
    } else if (listError) {
      error = listError;
    } else if (groupError) {
      error = groupError;
    } else if (orderError) {
      error = orderError;
    } else if (editableError) {
      error = editableError;
    } else if (opensError) {
      error = opensError;
    } else {
      /* A module's standing conditions, judged composed with each tab —
         the exact texts the client will run — so "query and tab" is
         refused at startup, never one dead tab at a time. */
      /* Read by the view parser, as the list will be: a list reads through
         the query bar's route, which walks a reference path on either side
         of a comparison, and a tab like `on_hand < product_id.reorder_level`
         is refused here by name or runs as written — never compares with the
         text of the path. */
      if (view.query) {
        const parsed = parseViewQuery(schema, table.id, view.query, undefined, me);
        const far = parsed.errors.length ? undefined : stitchedListProblem(schema, table.id, parsed);
        if (parsed.errors.length) error = `This view's query: ${saidAt(parsed.errors[0], view.query.trim())}`;
        else if (far) error = `This view's query: ${far}`;
      }
      /* Each named order, or the view's one, by the real parser against the
         real table: a sort naming a column the table lacks is refused at
         startup, not when a reader picks it. The first named order is the
         view's own, so it is judged once, by its name. */
      for (const choice of view.sorts ?? (view.sort ? [{ label: view.sort, sort: view.sort }] : [])) {
        if (error) continue;
        // The view parser, as the list reads it: a sort may name a rollup.
        const parsed = parseViewQuery(schema, table.id, `sort ${choice.sort}`);
        const far = parsed.errors.length ? undefined : stitchedListProblem(schema, table.id, parsed);
        if (parsed.errors.length || far) error = `This view's sort "${choice.label}": ${far ?? parsed.errors[0].message}`;
      }
      for (const tab of view.tabs ?? []) {
        if (error || !tab.query) continue;
        /* A tab that names no declared segment named a state or a yes/no column (appSegments.ts implicitTab), assumed
           at load, where there is no catalog to ask: said here, with every word it could have been. */
        const unnamed = tab.segment && !table.segments?.[tab.segment] ? tabNameProblem(table, tab.segment) : undefined;
        if (unnamed) {
          error = `Tab "${tab.label}": ${unnamed}`;
          break;
        }
        /* Composed by the same helper the client runs, so what is judged
           here is the text that will run — `a or b` narrowed by a tab is
           `(a or b) and c`, not `a or (b and c)`. */
        const text = andQuery(view.query, tab.query);
        const parsed = parseViewQuery(schema, table.id, text, undefined, me);
        const far = parsed.errors.length ? undefined : stitchedListProblem(schema, table.id, parsed);
        if (parsed.errors.length || far) {
          error = `Tab "${tab.label}": ${far ?? saidAt(parsed.errors[0], text.trim())}`;
          break;
        }
      }
    }
  }
  const { label, ...rest } = view;
  return {
    ...rest,
    // A card with no title of its own says its record's name, read where this catalog reads it.
    ...(table && rest.presentation?.kind === 'cards'
      ? {
          presentation: cardsTitled(rest.presentation, table, schema, recordLabel),
        }
      : {}),
    /* A calendar's spans are read by their tables' ids, as the list's own rows are. */
    ...(rest.presentation?.kind === 'calendar' && rest.presentation.backdrop
      ? {
          presentation: {
            ...rest.presentation,
            backdrop: rest.presentation.backdrop.map((span) => ({
              ...span,
              from: tableNamed(schema, span.from)?.id ?? span.from,
            })),
          },
        }
      : {}),
    table: table?.id ?? view.table,
    label: label ?? (noun ? headingOf(noun.many) : table ? humanName(table.name) : view.table),
    ...(error ? { error } : {}),
  };
}
