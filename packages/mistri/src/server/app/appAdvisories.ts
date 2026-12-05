/**
 * Structural advisories checked during `mistri check` and App validation:
 * warnings that point out confusing labels, unlinked breakdowns, empty runs,
 * mixed-currency aggregates, editable addresses, unused live flags, short names,
 * overlapping narrowed resources, stitched HTTP fan-out, and hidden subtitles.
 */
import type { AppDashSection, AppDef } from '../../shared/app.js';
import { SHORT_NAME_MAX } from '../../shared/app.js';
import { narrowedOverlaps } from '../../shared/appNarrowed.js';
import { cardsColumns } from '@mistriwork/engine/shared/appCards.js';
import { listSecondLineColumns } from '@mistriwork/engine/shared/appListColumns.js';
import type { AppListPresentation } from '@mistriwork/engine/shared/listPresentations.js';
import type { PageDef } from '@mistriwork/engine/shared/page.js';
import { primaryKey, tableNamed, type DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { parseQuery } from '@mistriwork/engine/shared/query.js';
import { crossSourceReferences } from '../../shared/appModel.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { embeddedOnlyViews } from '@mistriwork/engine/shared/appEmbeds.js';
import { homeViews } from '../../shared/appHome.js';

/* A metric's "better" says which way its change is good; with no "compare"
   and no "over" (whose metric compares with the period before by default)
   there is no change, so it colours nothing. Said, never refused: the rest
   of the metric is right, and the author may be adding the compare next. */
function metricWarnings(app: AppDef): string[] {
  const warnings: string[] = [];
  for (const [key, view] of Object.entries(app.views)) {
    const dashboard = view as { sections?: ReadonlyArray<AppDashSection>; aside?: ReadonlyArray<AppDashSection> };
    for (const section of [...(dashboard.sections ?? []), ...(dashboard.aside ?? [])]) {
      if (section.kind !== 'metric' || section.better === undefined || section.compare !== undefined || section.over) continue;
      warnings.push(
        `view "${key}": metric "${section.title}" has "better" and no "compare" or "over", so there is no change for it to colour. Give it over: '<a date column>' to compare with the period before, or drop "better". See \`mistri docs dashboards\`.`,
      );
    }
  }
  return warnings;
}

/* A breakdown, chart or matrix opens its groups in one of the App's lists, never in the database browser. Without a
   `to`, that is the one list over its table that is not only an embed; with none, or with several, its groups are
   text, and this says so while the author can still choose. A bucketed `by` ("month opened_on") is never a doorway. */
function drillWarnings(app: AppDef, schema: DatabaseSchema): string[] {
  const warnings: string[] = [];
  const embedded = embeddedOnlyViews(app as never, homeViews(app));
  const listsOver = (id: string) =>
    Object.entries(app.views).flatMap(([key, view]) => {
      const table = 'table' in view && !('sections' in view) && typeof view.table === 'string' ? tableNamed(schema, view.table) : undefined;
      return table?.id === id && !embedded.has(key) ? [key] : [];
    });
  for (const [key, view] of Object.entries(app.views)) {
    const dashboard = view as { sections?: ReadonlyArray<AppDashSection>; aside?: ReadonlyArray<AppDashSection> };
    for (const section of [...(dashboard.sections ?? []), ...(dashboard.aside ?? [])]) {
      if (!['breakdown', 'chart', 'matrix', 'funnel'].includes(section.kind) || section.view || section.noDrill) continue;
      const first = (section.by ?? '').split(',')[0].trim();
      const table = section.table ? tableNamed(schema, section.table) : undefined;
      /* A funnel's stages are doorways whatever they count; the others' groups, only a plain column's. */
      if (!table || (section.kind !== 'funnel' && (!first || /\s/.test(first)))) continue;
      const lists = listsOver(table.id);
      const name = `${section.kind} "${section.title ?? section.by}"`;
      if (!lists.length)
        warnings.push(
          `view "${key}" [drill-none]: ${name} reads ${table.name}, which has no list view, so its groups are not links. Add a list view over ${table.name}, or say to: false.`,
        );
      else if (lists.length > 1)
        warnings.push(
          `view "${key}" [drill-ambiguous]: ${name} reads ${table.name}, which has ${lists.length} list views (${lists.join(', ')}), so its groups are not links. Say which one with to: '…', or to: false.`,
        );
    }
  }
  return warnings;
}

/* Three or more related lists in a row that say nothing of `empty` draw three empty tables on a record with no history.
   One word on the page (`empty: 'collapse'`) folds them into a line; a list's own `empty` or a strip of tabs
   (`listTabs`) already decides, so those are not counted. */
const EMPTY_RUN = 3;
function emptyRunWarnings(pages: readonly PageDef[]): string[] {
  const warnings: string[] = [];
  for (const page of pages) {
    if ((page as { listTabs?: boolean }).listTabs) continue;
    let run: string[] = [];
    let tab: string | undefined;
    const end = () => {
      if (run.length >= EMPTY_RUN)
        warnings.push(
          `page "${page.name}" [empty-run]: ${run.length} related lists in a row (${run.join(', ')}) say nothing of what they do while empty, so a record with none draws ${run.length} empty tables. ` +
            `Say empty: 'collapse' on the page to fold them into one line, or empty: 'hide' where an empty list is not worth a place.`,
        );
      run = [];
    };
    for (const section of page.sections) {
      const quiet = section.kind === 'list' && section.emptyMode === undefined && section.empty === undefined;
      if (!quiet || (run.length && section.tab !== tab)) end();
      if (quiet) {
        tab = section.tab;
        run.push(section.title ?? section.from);
      }
    }
    end();
  }
  return warnings;
}

/* A label or title the author wrote as an identifier (`billing.order_line`, `EVENT_ENUM`) is drawn to the reader as it
   stands: platform defaults are humanised (humanName), authored text is trusted, so this says it while it can be fixed. */
const RAW_ID = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$|^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;
function rawIdWarnings(app: AppDef, pages: readonly PageDef[]): string[] {
  const warnings: string[] = [];
  const check = (where: string, kind: string, text: unknown) => {
    if (typeof text === 'string' && RAW_ID.test(text.trim()))
      warnings.push(
        `${where} [raw-id]: the ${kind} "${text}" is an identifier, and is drawn to the reader as written. Say it in words ("${humanName(text.trim())}"), or leave it out to have the platform say it.`,
      );
  };
  for (const [key, view] of Object.entries(app.views)) {
    const shown = view as { label?: unknown; sections?: ReadonlyArray<{ title?: unknown }>; aside?: ReadonlyArray<{ title?: unknown }> };
    check(`view "${key}"`, 'label', shown.label);
    for (const section of [...(shown.sections ?? []), ...(shown.aside ?? [])]) check(`view "${key}"`, 'section title', section.title);
  }
  for (const page of pages) {
    check(`page "${page.id}"`, 'label', page.name);
    for (const section of page.sections) check(`page "${page.id}"`, 'section title', (section as { title?: unknown }).title);
  }
  return warnings;
}

/* Money each row says its own currency for (`currency: { column }`) is summed apart per currency on a metric, a
   record's figure and a board's lanes. A chart or a breakdown has no second axis for it: summed over its groups, it
   would add yen to dollars, so it says to group by the currency or keep to one. */
function mixedCurrencyWarnings(app: AppDef): string[] {
  const warnings: string[] = [];
  const resources = (app.resources ?? {}) as Record<string, { display?: Record<string, { format?: string; currencyColumn?: string }> }>;
  for (const [key, view] of Object.entries(app.views)) {
    const dashboard = view as { sections?: ReadonlyArray<AppDashSection>; aside?: ReadonlyArray<AppDashSection> };
    for (const section of [...(dashboard.sections ?? []), ...(dashboard.aside ?? [])]) {
      const asked = section as { kind: string; table?: string; measure?: string; by?: string; query?: string; title?: string };
      if (!['chart', 'breakdown', 'matrix'].includes(asked.kind) || !asked.table) continue;
      const column = /^(?:sum|avg|min|max|median)\s+([A-Za-z0-9_]+)\b/i.exec(asked.measure ?? '')?.[1];
      const by = column ? resources[asked.table]?.display?.[column] : undefined;
      const currency = by?.format === 'money' ? by.currencyColumn : undefined;
      if (!currency) continue;
      const grouped = (asked.by ?? '').split(',').some((part) => part.trim().split(/\s+/).pop() === currency);
      const kept = new RegExp(`(?:^|\\s)${currency}\\s*=\\s*"?[A-Za-z]{3}"?(?:\\s|$)`).test(asked.query ?? '');
      if (grouped || kept) continue;
      warnings.push(
        `view "${key}": ${asked.kind} "${asked.title ?? asked.measure}" adds up ${asked.table}.${column}, whose rows each say their own currency in "${currency}". Group it by "${currency}" too, or keep it to one (query: '${currency} = USD').`,
      );
    }
  }
  return warnings;
}

/** Past this many characters a phone's bar cuts the App's name, and a home screen its icon's label. */
const BAR_NAME_FITS = 16;

/** `[short-name]`: a name a phone's bar would cut ("Northwind Fi…"), with no `shortName` to say there instead. */
function shortNameWarnings(app: AppDef): string[] {
  const length = Array.from(app.name).length;
  if (app.shortName || length <= BAR_NAME_FITS) return [];
  return [
    `name [short-name]: "${app.name}" is ${length} characters, which a phone's bar and an installed icon cut short. ` +
      `Say a shortName of ${SHORT_NAME_MAX} or fewer for them; the full name stays the bar's accessible name and the page's title.`,
  ];
}

/** `[narrowed-overlap]`: two narrowed resources of one table whose queries may both hold of a row, which is then a
    record of each. Said, not refused: overlapping views of one table can be what the author means; an equality or an
    `in` on one column with values the other never takes is what proves two apart. */
function narrowedOverlapWarnings(app: AppDef, schema: DatabaseSchema): string[] {
  const narrowed = Object.entries(app.resources ?? {}).flatMap(([name, resource]) => {
    if (resource.query === undefined) return [];
    /* The logical catalog holds the narrowed resource as a table of its own name; a query that does not parse is
       the load's refusal, said there. */
    const parsed = parseQuery(`${name} ${resource.query}`, { schema });
    if (parsed.errors.length || !parsed.query) return [];
    const table = `${resource.source ?? ''}\u0000${resource.physical ?? name.slice(name.indexOf('.') + 1)}`;
    return [{ name, table, filter: parsed.query.filter }];
  });
  return narrowedOverlaps(narrowed).map(
    ([a, b]) =>
      `resources "${b}" [narrowed-overlap]: its query and "${a}"'s may both hold of one row, which is then a record of each. ` +
      `If they are meant apart, say one column's values in each (kind = order, kind = conversation).`,
  );
}

/** `[stitched-fanout]`: a reference from another source onto an API that cannot take a list of keys, so a page's labels
    are one request per distinct key (at most 50 a page, refused beyond). Said, not refused: it works, and the cost is
    the author's to weigh against asking the API's owner for an `in` filter on the column. */
function stitchedFanOutWarnings(app: AppDef, schema: DatabaseSchema): string[] {
  return crossSourceReferences(app).flatMap((reference) => {
    const target = tableNamed(schema, reference.to);
    if (!target || (target.sourceDialect ?? schema.dialect) !== 'http') return [];
    const column = reference.toColumn ?? primaryKey(target)[0];
    if (column === undefined || target.filterIn?.includes(column)) return [];
    return [
      `resources "${reference.table}" [stitched-fanout]: "${reference.column}" is looked up in ${reference.to}, an API that takes no list of ` +
        `"${column}" values, so each page asks it once per distinct key. Ask for an \`in\` filter on "${column}" if pages grow.`,
    ];
  });
}

/** `[subtitle-unseen]`: a column whose display rule has a `subtitle`, shown where a card has one line for it (a
    card's badge, description, summary or foot; a board card's line, chip or facts). Said, so the rule is not silently
    ignored: a list's cell, a block of fields, a header's facts, a card section, a headline's figure, a card's title,
    figure and lines and a board card's title draw it (appListColumns.ts listSecondLineColumns). */
function subtitleUnseenWarnings(app: AppDef, pages: readonly PageDef[], schema: DatabaseSchema): string[] {
  const resources = (app.resources ?? {}) as Record<string, { display?: Record<string, { subtitle?: string }> }>;
  /* A table id or a page's `base` is a resource's name, or the id the catalog gives it. */
  const resourceOf = (table: string) =>
    Object.hasOwn(resources, table) ? table : Object.keys(resources).find((name) => tableNamed(schema, name)?.id === table);
  const warnings: string[] = [];
  const say = (where: string, table: string, presentation: AppListPresentation, surface: string) => {
    const resource = resourceOf(table);
    if (!resource) return;
    const drawn = new Set(listSecondLineColumns(presentation));
    const shown =
      presentation.kind === 'cards'
        ? cardsColumns(presentation)
        : presentation.kind === 'board'
          ? [
              presentation.primary,
              ...(presentation.lines ?? []),
              ...(presentation.category === undefined ? [] : [presentation.category]),
              ...(presentation.footer ?? []).map((fact) => fact.column),
            ]
          : [];
    for (const entry of new Set(shown)) {
      if (!entry || entry.includes('.') || drawn.has(entry)) continue;
      const subtitle = resources[resource]?.display?.[entry]?.subtitle;
      if (subtitle)
        warnings.push(
          `${where} [subtitle-unseen]: "${resource}.${entry}" has a display subtitle ("${subtitle}"), which ${surface} does not draw there: it has one line for it. ` +
            `Show the column as the card's title, its figure or one of its properties, or drop the subtitle.`,
        );
    }
  };
  for (const [key, view] of Object.entries(app.views)) {
    if (!('table' in view)) continue;
    const presentation = (view as { presentation?: AppListPresentation }).presentation;
    if (presentation?.kind === 'cards') say(`view "${key}"`, view.table, presentation, 'a card');
    if (presentation?.kind === 'board') say(`view "${key}"`, view.table, presentation, 'a board card');
  }
  for (const page of pages)
    for (const section of page.sections)
      if (section.kind === 'list' && typeof section.presentation === 'object' && section.presentation.kind === 'cards')
        say(`page "${page.id}"`, section.from, section.presentation, 'a card');
  return warnings;
}

/* A resource's `live: false` takes its table out of live sync, which an App joins only with `live: true` at its top.
   On an App that does not, nothing is followed and the word changes nothing: said, so the author does not believe a
   table is held out of something the App never does, or that the rest of it follows changes. */
function liveOffWarnings(app: AppDef): string[] {
  if ((app as { live?: true }).live === true) return [];
  return Object.entries(app.resources ?? {}).flatMap(([name, resource]) =>
    (resource as { live?: false }).live === false
      ? [
          `resources "${name}" [live-unused]: it says live: false, but the App does not ask for live sync, so no table of it is followed and this changes nothing. Drop it, or say live: true at the App's top.`,
        ]
      : [],
  );
}

/**
 * A natural key someone can change is a link that breaks: every address
 * written with the old value opens nothing. Allowed — a SKU is sometimes
 * corrected — but said, where an action sets it or the resource lets its
 * records be edited with it among the fields.
 */
function editableAddressWarnings(app: AppDef, schema: DatabaseSchema): string[] {
  const warnings: string[] = [];
  for (const [name, resource] of Object.entries(app.resources ?? {})) {
    const column = resource.address;
    if (!column || !tableNamed(schema, name)) continue;
    const setters = (resource.actions ?? []).flatMap((action) =>
      'set' in action && action.set && Object.hasOwn(action.set, column) ? [action.label] : [],
    );
    const edited = resource.fields?.write ? resource.fields.write.includes(column) : resource.access === 'write';
    const by = [...setters.map((label) => `the action "${label}"`), ...(edited ? ['editing a record'] : [])];
    if (by.length)
      warnings.push(
        `resources "${name}": its address is "${column}", which ${by.join(' and ')} can change; every link written with the old value would then open nothing.`,
      );
  }
  return warnings;
}

/** Structural advisories gathered for an App against its database schema. */
export function appStructureAdvisories(app: AppDef, pages: readonly PageDef[], schema: DatabaseSchema): string[] {
  return [
    ...editableAddressWarnings(app, schema),
    ...metricWarnings(app),
    ...drillWarnings(app, schema),
    ...emptyRunWarnings(pages),
    ...rawIdWarnings(app, pages),
    ...mixedCurrencyWarnings(app),
    ...liveOffWarnings(app),
    ...shortNameWarnings(app),
    ...narrowedOverlapWarnings(app, schema),
    ...stitchedFanOutWarnings(app, schema),
    ...subtitleUnseenWarnings(app, pages, schema),
  ];
}
