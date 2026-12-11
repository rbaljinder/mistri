/**
 * Analytical dashboard sections — breakdown rows, step cards, funnels, charts,
 * and cross-tab matrices — plus the shared section-level hide/empty contexts
 * (`LeaveOutContext`, `AllTimeOffer`) and schema lookups. Split from
 * `Dashboard.tsx` so screen composition, lists, and boards stay separate from
 * analytical visualizations.
 */
import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { columnDisplay, findTable, go, labelPath, quote, refsFrom, tableView } from '@mistriwork/kit/client/core.js';
import { andQuery } from '@mistriwork/engine/shared/query.js';
import { droppedQuery, funnelBasis, funnelChains, funnelText, stageColumn } from '@mistriwork/engine/shared/funnel.js';
import { Funnel, type FunnelDoor } from './Funnel.js';
import { chartLimit, groupsAskedFor, targetText, type AskLookups } from '@mistriwork/engine/shared/dashboardAsks.js';
import { autoKeyOf, partialPeriods, windowPhraseOf } from '@mistriwork/engine/shared/autoBucket.js';
import type { ForeignKey, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { inAppMode } from '../appState.js';
import { listEntry, listLink, type ViewLink } from '@mistriwork/kit/client/components/viewLink.js';
import { referenceNames } from '@mistriwork/kit/client/components/appListModel.js';
import { ruleSays, type DisplayRule } from '@mistriwork/kit/client/components/valueModel.js';
import { TONE_INK, periodTick } from '@mistriwork/kit/client/components/Chart.js';
import { useAutoChart } from '@mistriwork/kit/client/components/autoChart.js';
import { ChartFigure, ChartShapeFigure, EXTRA_SHAPES, type ExtraShape } from '@mistriwork/kit/client/components/ChartFigure.js';
import { Icon } from '@mistriwork/kit/client/components/Icon.js';
import { Empty, Problem } from '@mistriwork/kit/client/components/Notes.js';
import { Button } from '@mistriwork/ui/Button.js';
import type { AppIconName } from '@mistriwork/engine/shared/appIcons.js';
import {
  barShare,
  breakdownText,
  legendSayer,
  namedGroups,
  orderGroups,
  sayer,
  type Section,
} from '@mistriwork/kit/client/components/dashboardModel.js';
import { orderDeclared } from '@mistriwork/kit/client/components/groupOrder.js';
import { orderOf } from './DashboardBars.js';
import { filledAnswer } from './bucketFill.js';
import { appNow, formatPercent, formatTimezone } from '@mistriwork/kit/client/locale.js';
import { dateWindow } from '@mistriwork/engine/shared/queryDates.js';
import { zonedNow } from '../../shared/appZone.js';
import { say as sayCopy } from '../copy/dashboards/components/DashboardCharts.js';
import { sayGroup } from './dashboardSay.js';
import { drillTarget, useBreakdown, type Breakdown } from './DashboardMetric.js';

/**
 * A section authored `empty: 'hide'` that has nothing to draw says so to the shell round it, which leaves the whole
 * section out — its heading and its place in the grid with it — rather than drawing a title over an empty note.
 * The section stays mounted, so its question keeps being asked and it returns when something arrives.
 */
export const LeaveOutContext = createContext<(gone: boolean) => void>(() => {});
export function LeaveOut() {
  const leave = useContext(LeaveOutContext);
  useEffect(() => {
    leave(true);
    return () => leave(false);
  }, [leave]);
  return null;
}

/* A section over the window the reader picked, where all time is the unpicked state: widening it is offered by whatever
   is empty inside it, so "Nothing to count yet." after a 90-day pick does not read as an empty table. */
export const AllTimeOffer = createContext<{ window: string; showAll: () => void } | null>(null);

/** An empty section's words: the plain sentence, or under a window picked, that it is empty there and a way to see all time. */
function useNothing(plain: string): { text: string; detail?: string; action?: ReactNode } {
  const offer = useContext(AllTimeOffer);
  if (!offer) return { text: plain };
  return {
    text: sayCopy('nothingInThisTimeWindow'),
    detail: offer.window.charAt(0).toUpperCase() + offer.window.slice(1),
    action: (
      <Button variant="ghost" size="sm" onClick={offer.showAll}>
        {sayCopy('showAllTime')}
      </Button>
    ),
  };
}

/** What a section says when it has nothing to draw. */
function Nothing({ text }: { text: string }) {
  return <Empty {...useNothing(text)} />;
}
export const noGroups = (section: Section) =>
  section.emptyMode === 'hide' ? (
    <LeaveOut />
  ) : (
    <Nothing text={inAppMode() ? sayCopy('nothingToCountYet') : sayCopy('noToCount', { table: section.table ?? '' })} />
  );

/** A group's doorway: followed in place, and where a list takes it, also a link a reader can open in a new tab. */
type Drill = ((value: unknown) => void) & { link: (value: unknown) => ViewLink | undefined };

/**
 * A group is a doorway when the `by` is a plain column path: clicking
 * "on_hold · 70" opens the list filtered to that group, on top of
 * whatever the section (and the reader's window) already narrowed. A
 * bucketed by — "month opened_on" — stays read-only: its groups are
 * derived values the filter grammar does not take as equalities.
 */
function drillFor(section: Section): Drill | null {
  if (!section.by || /\s/.test(section.by)) return null;
  const target = drillTarget(section);
  if (target === null) return null;
  const queryFor = (value: unknown) => `${section.table} ${andQuery(section.query, `${section.by} = ${quote(String(value))}`)}`;
  const open = (value: unknown) => {
    if (value == null) return;
    if (target === undefined) go(tableView(section.table, queryFor(value)), 'push');
    else {
      const entry = listEntry(target, queryFor(value));
      if (entry) go(entry, 'push');
    }
  };
  return Object.assign(open, {
    link: (value: unknown) => (target && value != null ? listLink(target, queryFor(value)) : undefined),
  });
}

/* The schema as the dashboard's asks read it (shared/dashboardAsks.ts), through the walk's own helpers. */
export const lookups: AskLookups = {
  table: (id) => findTable(id) as TableMeta | undefined,
  references: (id) => refsFrom(id) as ForeignKey[],
  referenceNames,
  naming: (table) => labelPath(table) as string | undefined,
};

/* ---------- breakdown, chart, matrix ---------- */

/* How many groups a breakdown asks for before it orders them itself (orderGroups): shared/dashboardAsks.ts. */
const askedFor = groupsAskedFor;

/**
 * A breakdown's goals by group key (G76): each group's goal, the groups with a goal and nothing measured yet (a seller
 * with a quota and no wins is at 0%, not missing), and the goal answer's names for those.
 */
function goalsOf(section: Section, answer: Breakdown | undefined, keyName: string, countName: string) {
  const goal = section.target;
  if (typeof goal !== 'object' || !goal.by || !answer) return undefined;
  const [goalKey, goalValue] = answer.columns ?? [];
  const goals = new Map<string, number>();
  for (const row of answer.rows ?? []) {
    const value = Number(row[goalValue]);
    if (row[goalKey] != null && Number.isFinite(value) && value > 0) goals.set(String(row[goalKey]), value);
  }
  return {
    of: (key: unknown) => (key == null ? undefined : goals.get(String(key))),
    /* Each goal's group the measure has no row for, at nothing reached. */
    unmet: (measured: readonly Record<string, unknown>[]) => {
      const seen = new Set(measured.map((row) => String(row[keyName])));
      return (answer.rows ?? [])
        .filter((row) => row[goalKey] != null && goals.has(String(row[goalKey])) && !seen.has(String(row[goalKey])))
        .map((row) => ({ [keyName]: row[goalKey], [countName]: 0 }));
    },
    sayKey: namedGroups(answer, goalKey, sayGroup(goal.table, goal.by)),
  };
}

/** The vocabulary of the column a section groups by, where one is declared. */
const vocabularyOf = (table: string | undefined, column: string | undefined): string[] | undefined => orderOf(table, column).vocabulary;

export const BreakdownRows = memo(function BreakdownRows({ section }: { section: Section }) {
  const data = useBreakdown(breakdownText(section, askedFor(section)), section.table);
  /* A goal per group (G76): the target table's measure by its own column, a seller's quota beside their won. */
  const goals = useBreakdown(targetText(section), typeof section.target === 'object' ? section.target?.table : undefined);
  const drill = drillFor(section);
  const say = sayer(section);
  if (data.isError) return <Problem text={(data.error as Error).message} />;
  if (goals.isError) return <Problem text={(goals.error as Error).message} />;
  /* While read, its rows as they will stand — a group's word, its count's place, its bar — one per group the
     vocabulary or the limit says will come: an empty box was nothing tall, and the rows arriving pushed the sections
     under it down. */
  if (!data.data || (targetText(section) && !goals.data)) {
    const expected = Math.min(Math.max(section.limit ?? vocabularyOf(section.table, section.by)?.length ?? 3, 1), 8);
    return (
      <div className="page-breakdown-rows" role="status" aria-busy="true">
        {Array.from({ length: expected }, (_, i) => (
          <div key={i} className="pbd-row pbd-wait" aria-hidden="true">
            <span className="pbd-label">
              <span className="sk-bar" style={{ width: `${[58, 44, 66, 38][i % 4]}%`, height: '10px' }} />
            </span>
            <span className="pbd-bar" />
            <span className="pbd-count">{'\u00a0'}</span>
          </div>
        ))}
      </div>
    );
  }
  const [keyName, countName] = data.data.columns ?? [];
  const goal = goalsOf(section, goals.data, keyName, countName);
  const { vocabulary, scale } = orderOf(section.table, section.by);
  /* A scale with a limit keeps its largest groups, then reads them in its order: the first five days of an age
     histogram are not its five busiest. */
  const measured = [...(data.data.rows ?? []), ...(goal?.unmet(data.data.rows ?? []) ?? [])];
  const kept = scale && !vocabulary && section.limit ? orderGroups(measured, keyName, countName).slice(0, section.limit) : measured;
  const rows = orderDeclared(kept, keyName, countName, vocabulary, scale).slice(0, section.limit);
  if (!rows.length) return noGroups(section);
  const largest = Math.max(...rows.map((r) => Number(r[countName]) || 0));
  const sayRow = say.among(rows.map((r) => r[countName]));
  const sayKey = namedGroups(data.data, keyName, goal?.sayKey ?? sayGroup(section.table, section.by));
  /* A group of a column that colors its values (a severity, a state) wears that color, as its chip does in a list and
     a chart's bar does (G209). Against a goal the bar is progress, not the group's meaning, so it keeps the accent. */
  const toneOf =
    !goal && section.by && !/\s/.test(section.by)
      ? (key: unknown) => TONE_INK[ruleSays(columnDisplay(section.table ?? '', section.by!) as DisplayRule | null, key).tone ?? '']
      : undefined;
  return (
    <div className="page-breakdown-rows">
      {rows.map((row, i) => {
        const key = row[keyName];
        /* Against a goal the bar is the share reached, full at the goal and never past it, as a metric's meter. */
        const target = goal?.of(key);
        const reached = target ? (Number(row[countName]) || 0) / target : undefined;
        const ink = toneOf?.(key);
        const parts = (
          <>
            <span className="pbd-label">{sayKey(key)}</span>
            <span className="pbd-bar">
              <span
                className={`pbd-fill${ink ? ' is-toned' : ''}`}
                style={{
                  width: `${goal ? Math.round(Math.min(1, Math.max(0, reached ?? 0)) * 100) : barShare(row[countName], largest)}%`,
                  ...(ink ? { ['--bar-ink' as string]: ink } : {}),
                }}
              />
            </span>
            <span className="pbd-count">
              {sayRow(row[countName])}
              {target !== undefined && (
                <span className="pbd-goal">
                  {' '}
                  {sayCopy('ofTarget', { reached: formatPercent(reached! * 100, { maximumFractionDigits: 0 }), goal: say(target) })}
                </span>
              )}
            </span>
          </>
        );
        /* A row that goes somewhere is a button; one that cannot (a null
           group, no drill) stays text — no dead cursors. */
        const link = drill && key != null ? drill.link(key) : undefined;
        const title = sayCopy('openTableWhereBy', { table: section.table ?? '', by: section.by ?? '', key: String(key) });
        if (link)
          return (
            <a key={i} className="pbd-row pbd-drill" href={link.href} title={title} onClick={link.onClick}>
              {parts}
            </a>
          );
        return drill && key != null ? (
          <button key={i} type="button" className="pbd-row pbd-drill" title={title} onClick={() => drill(key)}>
            {parts}
          </button>
        ) : (
          <div key={i} className="pbd-row">
            {parts}
          </div>
        );
      })}
    </div>
  );
});

/**
 * A funnel: how many of a table's rows reach each stage, in order. The stages are counted in one statement
 * (shared/funnel.ts), so a later stage is never longer than the one before it. A stage opens the rows that reached it,
 * and the figure it lost opens the rows that stopped there — where the language can say them exactly.
 */
export const FunnelSection = memo(function FunnelSection({ section }: { section: Section }) {
  const data = useBreakdown(funnelText(section), section.table);
  const say = sayer(section);
  const stages = section.stages ?? [];
  if (data.isError) return <Problem text={(data.error as Error).message} />;
  const row = data.data?.rows?.[0];
  if (row && !Number(row[stageColumn(0)]) && section.emptyMode === 'hide') return <LeaveOut />;
  const target = drillTarget(section);
  const door = (query: string | undefined): FunnelDoor | undefined => {
    if (target === null || !section.table) return undefined;
    if (query === undefined) return undefined;
    const text = `${section.table} ${andQuery(section.query, query)}`.trim();
    if (target === undefined) return { open: () => go(tableView(section.table, text), 'push') };
    const entry = listEntry(target, text);
    return entry ? { link: listLink(target, text), open: () => go(entry, 'push') } : undefined;
  };
  const chains = funnelChains(stages);
  const basis = funnelBasis(stages);
  return (
    <Funnel
      table={section.table ?? ''}
      say={say}
      steps={stages.map((stage, i) => ({
        title: stage.label,
        optional: stage.optional,
        count: row ? Number(row[stageColumn(i)]) || 0 : undefined,
        basis: basis[i],
        reached: door(chains[i] || ''),
        dropped: door(droppedQuery(stages, i)),
      }))}
    />
  );
});

/**
 * A breakdown drawn as steps: a card for each value of the column, in its
 * own order (the vocabulary's, else the counts'), joined by arrows — orders
 * received, picked, packed, shipped. A step's mark is the value's icon from
 * the column's display rule, in its tone; one without an icon has no mark (a number beside the count read as a second count).
 * A step goes to its list as a breakdown's row does. Every value of the
 * vocabulary is a step, so a stage with nothing in it still holds its place.
 */
export const StepCards = memo(function StepCards({ section }: { section: Section }) {
  const data = useBreakdown(breakdownText(section, askedFor(section)), section.table);
  const drill = drillFor(section);
  const say = sayer(section);
  const vocabulary = vocabularyOf(section.table, section.by);
  const rule = columnDisplay(section.table ?? '', section.by ?? '') as DisplayRule | null;
  const sayKey = sayGroup(section.table, section.by);
  if (data.isError) return <Problem text={(data.error as Error).message} />;
  const [keyName = '', countName = ''] = data.data?.columns ?? [];
  const counted = data.data ? orderGroups(data.data.rows ?? [], keyName, countName, vocabulary) : [];
  const keys = vocabulary ?? counted.map((row) => row[keyName]);
  const countOf = new Map(counted.map((row) => [String(row[keyName]), row[countName]]));
  const all = keys.filter((key) => key != null).slice(0, section.limit ?? 8);
  /* The states a thing is finished in (a column's `states.final`) are not steps on the road: a card each, at nought, was
     as loud as the work in hand. They are one quiet line after the road, counted as the steps are; where every value is
     final there is no road to separate them from, and they stay cards. */
  const finals = new Set<string>(
    (findTable(section.table) as TableMeta | undefined)?.columns.find((column) => column.name === section.by)?.states?.final ?? [],
  );
  const closed = all.filter((key) => finals.has(String(key)));
  const steps = closed.length < all.length ? all.filter((key) => !finals.has(String(key))) : all;
  const ended = steps === all ? [] : closed;
  if (data.data && !steps.length) return section.emptyMode === 'hide' ? <LeaveOut /> : <Nothing text={sayCopy('nothingToCountYet')} />;
  // Rows of four or fewer, as even as the count allows (eight steps are two rows of four, not six and two): the
  // columns are named here so a step that starts a row is known to the looks that part the cells with hairlines.
  const cols = steps.length <= 4 ? Math.max(steps.length, 1) : Math.ceil(steps.length / Math.ceil(steps.length / 4));
  return (
    <>
      <ol
        className="dash-steps"
        style={{ ['--steps' as string]: Math.max(steps.length, 1), ['--cols' as string]: cols }}
        aria-busy={!data.data || undefined}
        onKeyDown={(event) => {
          const key = event.key;
          if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
          const cards = [...event.currentTarget.querySelectorAll<HTMLElement>('a.dash-step-card, button.dash-step-card')];
          if (cards.length < 2) return;
          const active = document.activeElement instanceof HTMLElement ? cards.indexOf(document.activeElement) : -1;
          if (active < 0) return;
          event.preventDefault();
          const rtl = typeof getComputedStyle === 'function' && getComputedStyle(event.currentTarget).direction === 'rtl';
          const delta = key === 'ArrowRight' ? (rtl ? -1 : 1) : key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
          const next = key === 'Home' ? 0 : key === 'End' ? cards.length - 1 : (active + delta + cards.length) % cards.length;
          cards[next]?.focus();
        }}
      >
        {steps.map((key, index) => {
          const text = String(key);
          const { tone } = ruleSays(rule, text);
          const icon = rule?.icons && Object.hasOwn(rule.icons, text) ? (rule.icons[text] as AppIconName) : undefined;
          const note = section.notes?.[text];
          const figure = data.data ? say(countOf.get(text) ?? 0) : '\u00a0';
          const none = Boolean(data.data) && !Number(countOf.get(text));
          const body = (
            <>
              {icon && (
                <span className={`dash-step-mark${tone ? ` tone-${tone}` : ''}`} aria-hidden="true">
                  <Icon name={icon} size={16} />
                </span>
              )}
              <span className="dash-step-words">
                <span className="dash-step-title">{sayKey(key)}</span>
                {note && <span className="dash-step-note">{note}</span>}
              </span>
              <span className={`dash-step-figure${none ? ' is-none' : ''}`}>{figure}</span>
            </>
          );
          return (
            <li
              key={text}
              className={`dash-step${tone ? ` is-${tone}` : ''}${index % cols === 0 ? ' is-row-start' : ''}${icon ? '' : ' no-mark'}`}
            >
              {drill ? (
                (() => {
                  const link = drill.link(key);
                  const title = sayCopy('openTableWhereBy', { table: section.table ?? '', by: section.by ?? '', key: text });
                  return link ? (
                    <a className="dash-step-card" href={link.href} title={title} onClick={link.onClick}>
                      {body}
                    </a>
                  ) : (
                    <button type="button" className="dash-step-card" title={title} onClick={() => drill(key)}>
                      {body}
                    </button>
                  );
                })()
              ) : (
                <div className="dash-step-card">{body}</div>
              )}
              {index < steps.length - 1 && <Icon name="caret-right" size={14} className="dash-step-arrow" />}
            </li>
          );
        })}
      </ol>
      {ended.length > 0 && (
        <p className="dash-steps-ended">
          <span className="dash-steps-ended-label">{sayCopy('closedSteps')}</span>
          {ended.map((key) => {
            const text = String(key);
            const count = Number(countOf.get(text));
            const words = (
              <>
                {sayKey(key)}{' '}
                <span className={`dash-steps-ended-figure${data.data && !count ? ' is-none' : ''}`}>
                  {data.data ? say(countOf.get(text) ?? 0) : '\u00a0'}
                </span>
              </>
            );
            const link = drill?.link(key);
            const title = sayCopy('openTableWhereBy', { table: section.table ?? '', by: section.by ?? '', key: text });
            return link ? (
              <a key={text} className="dash-steps-ended-item" href={link.href} title={title} onClick={link.onClick}>
                {words}
              </a>
            ) : drill ? (
              <button key={text} type="button" className="dash-steps-ended-item" title={title} onClick={() => drill(key)}>
                {words}
              </button>
            ) : (
              <span key={text} className="dash-steps-ended-item">
                {words}
              </span>
            );
          })}
        </p>
      )}
    </>
  );
});

/**
 * A chart is a breakdown drawn instead of listed: same fetch, same
 * grammar, the rows handed to the SVG. Money measures speak money in the
 * ticks, the tooltips and the legend, through the same rule as everywhere.
 */
/** The unit an `auto` chart chose, in words. */
const sayUnit = (unit: 'day' | 'week' | 'month' | 'quarter'): string =>
  unit === 'day' ? sayCopy('byDay') : unit === 'week' ? sayCopy('byWeek') : unit === 'month' ? sayCopy('byMonth') : sayCopy('byQuarter');

/* The buckets a chart's window cuts through — `last 30 days` by week has a short first week and a week still in hand —
   so the chart can draw them as partial and not as full ones (Chart.tsx). None for a chart with no window the date
   grammar bounds, a unit that is a day, or keys that are not periods. */
function partialBuckets(
  section: Section,
  unit: 'day' | 'week' | 'month' | 'quarter' | undefined,
  answer: { columns?: string[]; rows?: Array<Record<string, unknown>> } | undefined,
): { keys: ReadonlySet<string>; unit: 'week' | 'month' | 'quarter' } | undefined {
  const first = (section.by ?? '').split(',')[0]?.trim() ?? '';
  const spelled = /^(day|week|month|quarter|year)\s+(\S+)$/i.exec(first);
  const cut =
    unit ??
    (spelled && /^(week|month|quarter)$/i.test(spelled[1]) ? (spelled[1].toLowerCase() as 'week' | 'month' | 'quarter') : undefined);
  if (!cut || cut === 'day' || !answer?.columns?.length) return undefined;
  const column = section.over ?? autoKeyOf(section.by)?.column ?? spelled?.[2];
  const phrase = windowPhraseOf(section.query, column);
  const window = phrase ? dateWindow(phrase, zonedNow(formatTimezone(), appNow())) : undefined;
  if (!window) return undefined;
  const keys = partialPeriods(
    (answer.rows ?? []).map((row) => String(row[answer.columns![0]] ?? '')),
    cut,
    window,
  );
  return keys.size ? { keys, unit: cut } : undefined;
}

export const Chart = memo(function Chart({ section }: { section: Section }) {
  /* Stacked bars cross two keys, as a matrix does: every cross is fetched
     and the chart keeps the longest bars, so `limit` counts bars, not rows. */
  const stacked = section.shape === 'stacked';
  const donut = section.shape === 'donut';
  const nothing = useNothing(inAppMode() ? sayCopy('nothingToDrawYet') : sayCopy('noToDraw', { table: section.table ?? '' }));
  /* Bars over categories are ordered here, as a donut's slices are, so they ask for every group first. */
  /* `auto` (autoChart.ts): the unit is chosen from the window and the data, so what is asked is the section in that
     unit (or nothing, while the data's extent is read), and what is drawn is the answer coarsened to it. */
  const auto = useAutoChart(section, (text) => useBreakdown(text, section.table));
  const data = useBreakdown(
    auto ? (auto.ask ? breakdownText(auto.ask, chartLimit(section)) : null) : breakdownText(section, chartLimit(section)),
    section.table,
  );
  const drawn = auto?.draw(data);
  const answer = auto ? drawn?.answer : filledAnswer(data.data, section);
  const [firstKey = '', secondKey = ''] = (section.by ?? '').split(',').map((key) => key.trim());
  if (data.isError) return <Problem text={(data.error as Error).message} />;
  const label = namedGroups(answer, answer?.columns?.[0], sayGroup(section.table, firstKey));
  const seriesLabel = namedGroups(answer, secondKey ? answer?.columns?.[1] : undefined, sayGroup(section.table, secondKey));
  if (section.emptyMode === 'hide' && answer && !(answer.rows ?? []).length) return <LeaveOut />;
  /* The unit the chart chose, said as text under the title: the slot is held from the first paint so naming it moves nothing. */
  const unitNote = auto ? <p className="chart-unit">{drawn?.unit ? sayUnit(drawn.unit) : null}</p> : null;
  if (section.shape && EXTRA_SHAPES.includes(section.shape))
    return (
      <>
        {unitNote}
        <ChartShapeFigure
          shape={section.shape as ExtraShape}
          answer={answer}
          say={sayer(section).among((answer?.rows ?? []).map((row) => row[answer?.columns?.at(-1) ?? '']))}
          /* The section's `format` and `unit` say its measure, the one up the side; the across measure is said by its own column. */
          sayX={section.x ? sayer({ ...section, measure: section.x, format: undefined, unit: undefined }) : undefined}
          names={{ x: section.x ?? '', y: section.measure ?? 'count' }}
          label={label}
          seriesLabel={seriesLabel}
          vocabulary={vocabularyOf(section.table, firstKey)}
          seriesVocabulary={secondKey ? vocabularyOf(section.table, secondKey) : undefined}
          limit={section.limit}
          target={typeof section.target === 'number' ? section.target : undefined}
          height={section.height}
          empty={nothing.text}
          emptyDetail={nothing.detail}
          emptyAction={nothing.action}
        />
      </>
    );
  return (
    <>
      {unitNote}
      <ChartFigure
        answer={answer}
        dots={drawn?.dots}
        partial={
          section.shape === 'bar' || !section.shape || section.shape === 'line' ? partialBuckets(section, drawn?.unit, answer) : undefined
        }
        shape={section.shape as 'line' | 'bar' | 'donut' | 'stacked' | undefined}
        limit={section.limit}
        target={typeof section.target === 'number' ? section.target : undefined}
        height={section.height}
        arrange={section.sort === 'value' || section.sort === 'category' ? section.sort : undefined}
        say={sayer(section)}
        label={label}
        seriesLabel={seriesLabel}
        vocabulary={vocabularyOf(section.table, firstKey)}
        seriesVocabulary={secondKey ? vocabularyOf(section.table, secondKey) : undefined}
        scale={orderOf(section.table, firstKey).scale}
        seriesScale={secondKey ? orderOf(section.table, secondKey).scale : undefined}
        seriesTone={
          stacked && secondKey
            ? (key) => ruleSays(columnDisplay(section.table ?? '', secondKey) as DisplayRule | null, key).tone
            : undefined
        }
        tone={
          (donut || section.shape === 'bar') && firstKey && !/\s/.test(firstKey)
            ? (key) => ruleSays(columnDisplay(section.table ?? '', firstKey) as DisplayRule | null, key).tone
            : undefined
        }
        sayLegend={stacked ? (totals) => legendSayer(section, totals) : undefined}
        timed={
          stacked &&
          (/\s/.test(firstKey) ||
            /date|time/i.test((findTable(section.table) as TableMeta | undefined)?.columns.find((c) => c.name === firstKey)?.type ?? ''))
        }
        onPick={
          donut || section.shape === 'line'
            ? drillFor(section)
            : stacked && !/\s/.test(firstKey)
              ? drillFor({ ...section, by: firstKey })
              : null
        }
        empty={nothing.text}
        emptyDetail={nothing.detail}
        emptyAction={nothing.action}
        curve={section.curve}
        total={section.total}
      />
    </>
  );
});

/**
 * A matrix: the measure crossed over two keys — rows by the first,
 * columns by the second, heat by the value. The pivot happens here (the
 * breakdown answers flat groups), columns sort ascending when they read
 * as dates and by weight otherwise, and the biggest cell sets the scale.
 */
/**
 * Whether a matrix wider than its section is folded: each row said as its figures, each under its column's name,
 * rather than scrolled sideways (docs/design.md: nothing scrolls sideways inside a section). Its natural width is
 * read while it stands as a table, so it stands as one again when the room grows to hold it; `shape` is its rows
 * and columns, a change of which reads the width afresh.
 */
function useMatrixFold(host: { current: HTMLDivElement | null }, shape: string): boolean {
  const [fold, setFold] = useState<{ shape: string; natural: number } | null>(null);
  const foldRef = useRef(fold);
  foldRef.current = fold;
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    const judge = () => {
      const table = element.querySelector('table');
      if (!table) return;
      const cur = foldRef.current;
      const natural = cur?.shape === shape ? cur.natural : table.offsetWidth;
      const folds = natural > element.clientWidth + 1;
      setFold((was) => (folds ? (was?.shape === shape && was.natural === natural ? was : { shape, natural }) : null));
    };
    judge();
    const observer = new ResizeObserver(judge);
    observer.observe(element);
    return () => observer.disconnect();
  }, [host, shape]);
  return fold?.shape === shape;
}

export const Matrix = memo(function Matrix({ section }: { section: Section }) {
  const data = useBreakdown(breakdownText(section, 400), section.table);
  const host = useRef<HTMLDivElement>(null);
  const shape = `${data.data?.rows?.length ?? 0}:${(data.data?.columns ?? []).join(',')}`;
  const folded = useMatrixFold(host, shape);
  if (data.isError) return <Problem text={(data.error as Error).message} />;
  if (!data.data) return <div className="matrix-host" ref={host} />;
  const [rowKey, colKey, valueName] = data.data.columns ?? [];
  const cells = new Map<string, unknown>();
  const rowTotals = new Map<string, number>();
  const colTotals = new Map<string, number>();
  for (const r of data.data.rows ?? []) {
    const a = r[rowKey] == null ? '—' : String(r[rowKey]);
    const b = r[colKey] == null ? '—' : String(r[colKey]);
    const v = Number(r[valueName]) || 0;
    cells.set(`${a}\u0000${b}`, r[valueName]);
    rowTotals.set(a, (rowTotals.get(a) ?? 0) + v);
    colTotals.set(b, (colTotals.get(b) ?? 0) + v);
  }
  if (!cells.size)
    return section.emptyMode === 'hide' ? (
      <LeaveOut />
    ) : (
      <Nothing text={inAppMode() ? sayCopy('nothingToCrossYet') : sayCopy('noToCross', { table: section.table ?? '' })} />
    );
  /* Rows in the first key's vocabulary order where it has one (a stage reads
     as a pipeline), else heaviest first; ten at most. */
  const rowKeyColumn = (section.by ?? '').split(',')[0].trim();
  const rows = orderGroups(
    [...rowTotals.entries()].map(([key, total]) => ({ key, total })),
    'key',
    'total',
    vocabularyOf(section.table, rowKeyColumn),
  )
    .slice(0, 10)
    .map(({ key }) => key);
  const dated = [...colTotals.keys()].every((k) => /^\d{4}(-\d{2})?/.test(k) || k === '—');
  /* Columns as the rows are: in the second key's vocabulary order where it
     has one (low, medium, high, urgent), else heaviest first; and said in
     its words, as a breakdown says them ("Urgent", not "urgent"). */
  const colKeyColumn = ((section.by ?? '').split(',')[1] ?? '').trim();
  const cols = dated
    ? [...colTotals.keys()].sort()
    : orderGroups(
        [...colTotals.entries()].map(([key, total]) => ({ key, total })),
        'key',
        'total',
        vocabularyOf(section.table, colKeyColumn),
      )
        .slice(0, 12)
        .map(({ key }) => key);
  const sayCol = namedGroups(data.data, colKey, sayGroup(section.table, colKeyColumn));
  const max = Math.max(...rows.flatMap((a) => cols.map((b) => Number(cells.get(`${a}\u0000${b}`)) || 0)), 1);
  /* One form across the grid: where any cell reaches a thousand every cell is said compact, so "$4,470" never
     stands beside "$548K". The cell's title says the figure whole. */
  const sayWhole = sayer(section);
  const say = max >= 1000 ? sayWhole.tick : sayWhole;
  const firstKey = (section.by ?? '').split(',')[0].trim();
  /* The dash keys a group of no value here, as it does a column: said as the field says its missing value. */
  const namedRow = namedGroups(data.data, rowKey, sayGroup(section.table, firstKey));
  const sayRow = (a: string) => namedRow(a === '—' ? null : a);
  const drill = !/\s/.test(firstKey) ? drillFor({ ...section, by: firstKey }) : null;
  const colLabel = (b: string, at: number) => (dated ? periodTick(b, at ? cols[at - 1] : undefined) : sayCol(b === '—' ? null : b));
  /* Folded, the rows and cells are drawn as a grid, which drops a table's own roles: they are said, so a reader
     still hears each figure under its row and column. */
  return (
    <div className="matrix-host" ref={host} data-fold={folded || undefined}>
      <div className="table-wrap matrix-wrap">
        <table className="matrix" role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th className="matrix-corner" role="columnheader" />
              {cols.map((b, at) => (
                <th key={b} className="matrix-col" role="columnheader">
                  {colLabel(b, at)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {rows.map((a) => (
              <tr key={a} role="row">
                <th className="matrix-row" role="rowheader">
                  {drill ? (
                    <button type="button" className="matrix-drill" onClick={() => drill(a)}>
                      {sayRow(a)}
                    </button>
                  ) : (
                    <span>{sayRow(a)}</span>
                  )}
                </th>
                {cols.map((b, at) => {
                  const raw = cells.get(`${a}\u0000${b}`);
                  const v = Number(raw) || 0;
                  /* Heat says weight; the number stays the fact. Empty stays
                     empty — a zero someone wrote and a cross nobody made are
                     different silences. */
                  return (
                    <td
                      key={b}
                      className="matrix-cell"
                      role="cell"
                      data-label={folded ? String(colLabel(b, at) ?? '') : undefined}
                      style={
                        v
                          ? ({
                              /* Its share of the heaviest; features.css tints it up to the palette's heat top. */
                              '--heat': (v / max).toFixed(3),
                              background: 'var(--heat-fill)',
                            } as CSSProperties)
                          : undefined
                      }
                      title={v ? `${sayRow(a)} × ${dated ? b : sayCol(b === '—' ? null : b)}: ${sayWhole(raw)}` : undefined}
                    >
                      {v ? say(raw) : ''}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
});
