/**
 * Dashboard KPI card (`Metric`), section icon (`Mark`), sparkline slot (`SparkHost`),
 * and shared dashboard read hooks (`useBreakdown`, `useMeasure`, `currencySplit`,
 * `drillTarget`, `untitled`) used by both `Dashboard.tsx` and the home cards.
 */
import { memo, useMemo, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { columnDisplay, columnLabel, go, tableView } from '@mistriwork/kit/client/core.js';
import { batchedBreakdown } from '@mistriwork/kit/client/breakdownBatch.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { measureText } from '@mistriwork/engine/shared/dashboardAsks.js';
import { sparkText, sparkWindow } from '@mistriwork/engine/shared/dashboardTrend.js';
import { trendPoints } from '@mistriwork/engine/shared/autoBucket.js';
import { activeApp, inAppMode } from '../appState.js';
import { appRooms, isListRoom, viewRoom } from '@mistriwork/kit/client/components/appRooms.js';
import { listEntry } from '@mistriwork/kit/client/components/viewLink.js';
import { Sparkline } from '@mistriwork/kit/client/components/Chart.js';
import { Icon } from '@mistriwork/kit/client/components/Icon.js';
import { currencyPath } from '@mistriwork/engine/shared/money.js';
import {
  CurrencyFigures,
  fullQuery,
  pinnedCurrency,
  sayer,
  saysOwnTime,
  type Section,
} from '@mistriwork/kit/client/components/dashboardModel.js';
import { appNow, formatLocale, formatPercent, formatTimezone } from '@mistriwork/kit/client/locale.js';
import { dateWindow } from '@mistriwork/engine/shared/queryDates.js';
import { localeWeekStart } from '@mistriwork/engine/shared/weekStart.js';
import { zonedNow } from '../../shared/appZone.js';
import { say as sayCopy } from '../copy/dashboards/components/DashboardMetric.js';
import { changeTone, comparedWith } from './dashboardSay.js';
import { TILE_FRESH, minuteTick } from './dashboardClock.js';
import { useSectionVisible } from './dashboardViewport.js';

export interface Breakdown {
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  names?: Record<string, Record<string, string>>;
}

/* What a section with no title is called: its table and the column it groups by, in words ("Hold by Item"), never the
   stored names ("hold by item_id"). */
export const untitled = (section: { table?: string; by?: string }) => {
  const table = humanName(section.table ?? '');
  return section.by ? `${table} by ${(columnLabel(section.table ?? '', section.by) as string | null) ?? humanName(section.by)}` : table;
};

/* The most currencies a figure says apart: more than this is a report, not a card. */
const CURRENCIES_SAID = 6;

/* Here, not in dashboardModel.ts: only a dashboard sums a measure apart per currency, and that model is first-page code (PageMetrics). */
/** The path a section's money measure is grouped by, where each row says its own currency and the section's query does not pin one. */
function currencySplit(section: Pick<Section, 'table' | 'measure' | 'format' | 'query'>): string | undefined {
  if (section.format || /\s[*/+-]\s/.test(section.measure ?? '')) return undefined;
  const m = /^(?:sum|avg|min|max|median)\s+([A-Za-z0-9_.]+)(?:\s+as\s+\w+)?$/i.exec((section.measure ?? '').trim());
  const rule = m && section.table ? (columnDisplay(section.table, m[1]) as { format?: string; currencyColumn?: string } | null) : null;
  const path = rule?.format === 'money' ? currencyPath(rule, m![1]) : undefined;
  return path && !pinnedCurrency(section.query, path) ? path : undefined;
}

/* `table`: the resource the read is over, whose own `live: false` keeps it on the minute tick on a live App. */
export function useBreakdown(text: string | null, table?: string, limit?: number) {
  const visible = useSectionVisible();
  return useQuery<Breakdown>({
    queryKey: ['breakdown', text, limit ?? null],
    queryFn: () => {
      if (!text) throw new Error(sayCopy('thisSectionHasNoBreakdown'));
      // Asked with the other sections of this paint, in one request (breakdownBatch.ts).
      return batchedBreakdown<Breakdown>({ text, limit });
    },
    enabled: visible && Boolean(text),
    refetchInterval: minuteTick(text, table),
    staleTime: TILE_FRESH,
    placeholderData: keepPreviousData,
  });
}

/** One measure over one query, as a number — the home card's fetch. */
function useMeasure(section: Pick<Section, 'table' | 'measure' | 'format'>, query: string | undefined, enabled = true) {
  const visible = useSectionVisible();
  /* Money each row says its own currency for is summed apart per currency (CurrencyFigures). */
  const split = currencySplit({ ...section, query });
  const text = split ? `${measureText(section, query)} by ${split}` : measureText(section, query);
  return useQuery<unknown>({
    queryKey: ['measure', text],
    queryFn: async () => {
      const data = await batchedBreakdown<Breakdown>({ text, limit: split ? CURRENCIES_SAID : 1 });
      if (split) {
        /* The currency first, the figure last, whatever the server says between them. */
        const figures = (data.rows ?? []).flatMap((row) => {
          const keys = Object.keys(row);
          const code = row[keys[0]];
          return typeof code === 'string' && code.trim() ? [[code.trim().toUpperCase(), row[keys[keys.length - 1]]] as const] : [];
        });
        return figures.length ? new CurrencyFigures(figures) : null;
      }
      const row = data.rows?.[0];
      return row ? row[Object.keys(row)[0]] : null;
    },
    enabled: visible && enabled,
    refetchInterval: minuteTick(text, section.table),
    staleTime: TILE_FRESH,
    placeholderData: keepPreviousData,
  });
}

/**
 * Where a section's groups go. In an App that is one of its lists, never the database browser: the list its `to`
 * names, else the one list over its table this reader is served; with none, or several, the groups are text
 * (`null`) and `mistri check` says which. In the browser (`undefined`) a group opens the table's rows.
 */
export function drillTarget(section: Section): string | null | undefined {
  if (section.noDrill) return null;
  const app = activeApp() as Parameters<typeof appRooms>[0] | null;
  if (!inAppMode() || !app) return undefined;
  if (section.view) {
    const room = viewRoom(app, section.view);
    return room && isListRoom(room) && !room.error ? section.view : null;
  }
  const lists = appRooms(app).filter((room) => isListRoom(room) && !room.error && room.table === section.table);
  return lists.length === 1 ? lists[0].id : null;
}

/** A section's mark, leading its title: one of the App's curated icons, its glyph in the App payload. */
export function Mark({ section }: { section: Section }) {
  return section.icon ? <Icon name={section.icon} size={16} className="dash-section-icon" /> : null;
}

interface MetricProps {
  section: Section;
  /** The section's own period picker, when it has windows of its own (SectionPeriod). */
  period?: ReactNode;
  /** The reader has picked a window on this dashboard: a card it does not move says so. */
  windowed?: boolean;
  /** A card beside it in the row says the window it is over: a card with none says it is the present, so
      the row reads evenly rather than one figure standing with nothing under it. */
  dated?: boolean;
  /** Home keeps its own click and its own way of saying what went wrong. */
  onOpen?: () => void;
  onErrorClick?: () => void;
}

/**
 * One KPI card: the number, its label, its delta when a compare window is
 * given. The app home's cards and a dashboard's metrics are this same
 * card. A card carrying a resolution `error` shows the honest dash.
 */
export const Metric = memo(function Metric({
  section,
  windowed: offered = false,
  dated = false,
  period,
  onOpen,
  onErrorClick,
}: MetricProps) {
  const label = section.title ?? untitled(section);
  const windowNote = section.windowNote;
  const live = !section.error;
  const now = useMeasure(section, section.query, live);
  const say = sayer(section, now.data, { card: true });
  /* The figure whole, where the card says it compact: its title, and what a screen reader hears. */
  const sayWhole = sayer(section, now.data, { whole: true });
  const then = useMeasure(section, section.compare, live && Boolean(section.compare));
  /* A goal read from data is a second measure, in the metric's own words; a number needs no read. */
  const goalAsk = typeof section.target === 'object' && section.target ? section.target : undefined;
  const goalData = useMeasure(goalAsk ?? section, goalAsk?.query, live && Boolean(goalAsk));
  /* The spark: over a window, the metric across that window in the span's
     unit — thirty days of "last 30 days", twelve months of "last 12
     months" — drawn under the number beside its change; with none, the
     author's `spark: true` is the last twelve months by the section's own
     clock (`over`). It composes with whatever the card is narrowed to by
     other than time: a picked owner's card shows a picked owner's trend. */
  /* No trend line through several currencies' sums: there is no one line to draw. */
  const sparkAsk = live && !currencySplit(section) ? sparkText(section, appNow()) : null;
  const spark = useBreakdown(sparkAsk, section.table);

  const shown = section.error ? '—' : now.isError ? '—' : now.data === undefined ? '…' : say(now.data);
  const whole = section.error || now.isError || now.data === undefined ? shown : sayWhole(now.data);
  /* While the figure is read it is a placeholder at the figure's own size, not "…" set at the figure's 32px, which
     stood on the card as three heavy dots. Heard as "…" still (heard, below). */
  const figure = shown === '…' ? <span className="sk-bar home-card-wait" aria-hidden="true" /> : shown;
  let delta: ReactNode = null;
  /* Read, and there was no earlier figure (a sum over no rows): said in the line held for the change, which would
     otherwise stand empty under the figure for as long as the card does. */
  if (section.compare && !section.error && now.data != null && then.data === null)
    delta = (
      <span className="dash-delta">
        <span className="dash-delta-none">{sayCopy('nothingEarlier')}</span>
      </span>
    );
  /* The change's news; the trend beside it stays neutral, so the one figure that judges is the one that wears the color. */
  let tone = '';
  if (section.compare && now.data != null && then.data != null) {
    const a = Number(now.data);
    const b = Number(then.data);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      const diff = a - b;
      /* Coloured only when the author said which way is good news. "More"
         is not always "better", so without a word the tone stays neutral. */
      tone = changeTone(diff, section.better);
      /* A change says what it is a change from: "↓ $785.1K" alone left the
         reader to guess the period it was measured against. */
      const against = comparedWith(section.compare, diff === 0);
      /* Unchanged is one phrase, "Same as prior 30 days", not a figure with nothing to say. */
      delta =
        diff === 0 ? (
          <span className="dash-delta" title={sayCopy('inTheCompareWindow', { b: say(b), compare: section.compare })}>
            <span className="dash-delta-whole">{against ?? sayCopy('sameAsBefore')}</span>
          </span>
        ) : (
          <span className={`dash-delta${tone}`} title={sayCopy('inTheCompareWindow', { b: say(b), compare: section.compare })}>
            {/* A change larger than the figure itself is said as a share of what was there: "↓ $229.3K" under
                "$40.4K" read as money lost, and "↓ 85%" cannot. The title still names the earlier figure. */}
            <span className="dash-delta-figure">{`${diff > 0 ? '↑' : '↓'} ${
              b !== 0 && Math.abs(diff) > Math.abs(a) ? `${Math.round((Math.abs(diff) / Math.abs(b)) * 100)}%` : say(Math.abs(diff))
            }`}</span>
            {against && (
              <>
                {' '}
                <span className="dash-delta-period">{against}</span>
              </>
            )}
          </span>
        );
    }
  }
  const sparkPoints = useMemo(() => {
    const rows = spark.data;
    if (!rows) return null;
    const [keyName, valueName] = rows.columns ?? [];
    const read = (rows.rows ?? [])
      .map((r) => ({ key: r[keyName], value: r[valueName] }))
      .sort((a, b) => (String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0));
    const now = zonedNow(formatTimezone(), appNow());
    const over = sparkWindow(section, now);
    return over
      ? trendPoints(read, over.read, over.unit, section.measure, dateWindow(over.phrase, now), now, localeWeekStart(formatLocale()))
      : read;
  }, [spark.data, section]);
  /* Both slots stand from the first paint: a change the card will show holds its line while the two figures are
     read, and a trend its height, so neither arrives by pushing the card taller. */
  const deltaSlot = delta ?? (
    <span className="dash-delta" aria-hidden={section.compare ? 'true' : undefined}>
      {section.compare && !section.error ? '\u00a0' : null}
    </span>
  );
  const sparkSlot = sparkAsk ? <SparkHost points={sparkPoints} say={say} /> : null;
  /* A goal makes the card a meter: the share reached drawn under the number
     and said beside it, the bar full at the goal and never past it. */
  const goalAt = typeof section.target === 'number' ? section.target : goalAsk ? Number(goalData.data ?? NaN) : NaN;
  const goal = Number.isFinite(goalAt) && goalAt > 0 ? goalAt : undefined;
  const reached =
    goal !== undefined && !section.error && now.data != null && Number.isFinite(Number(now.data)) ? Number(now.data) / goal : undefined;
  /* A whole is the figure's own cohort counted without its extra conditions: said as a share of it, "118 of 159
     (74%)", not as a goal reached. */
  const share = reached === undefined ? undefined : formatPercent(reached * 100, { maximumFractionDigits: 0 });
  const wholeWords = section.targetWhole && goal !== undefined && share !== undefined;
  const goalWords =
    goal === undefined
      ? ''
      : reached === undefined
        ? sayCopy('target', { goal: say(goal) })
        : section.targetWhole
          ? sayCopy('ofWhole', { figure: say(now.data), whole: say(goal), reached: share! })
          : sayCopy('ofTarget', { reached: share!, goal: say(goal) });
  /* A card says one line under its figure: the meter with its words is that line, so a card with a meter does not
     also say "Right now" over it. Two lines made it the tallest card of its strip, and every card beside it ended
     in a band of nothing. Held while a goal is read, so the line does not arrive late. */
  const metered = goal !== undefined || (goalAsk !== undefined && goalData.data === undefined && !section.error);
  /* What a screen reader hears: the figure once, then its share, never the visible words after the figure again. */
  const heard = wholeWords
    ? `${label}: ${sayCopy('ofWholeSaid', { figure: sayWhole(now.data), whole: sayWhole(goal), percent: String(Math.round(reached! * 100)) })}`
    : `${label}: ${whole}${goalWords ? `, ${goalWords}` : ''}`;
  /* What the card says compact and its name would lose: the whole amount, and a share said in words other than the
     ones drawn. Appended after the label (a hidden span), so the drawn words stay the start of the name (WCAG 2.5.3). */
  const spoken = [
    whole !== shown ? whole : '',
    wholeWords
      ? sayCopy('ofWholeSaid', { figure: sayWhole(now.data), whole: sayWhole(goal), percent: String(Math.round(reached! * 100)) })
      : '',
  ].filter((part) => part && part !== goalWords);
  /* A metric that names a list view opens that room — its tabs, its
     presentation — on the rows it counted, and says so with an arrow: the
     whole card is the way in. One the reader is not served opens the table.
     Without a `to` it opens the list a group would: the one over its table. */
  const app = activeApp();
  const opens = section.view ? (app && viewRoom(app, section.view) ? section.view : undefined) : drillTarget(section) || undefined;
  /* `to: false`: a figure that is read where it stands, not a way into rows, so nothing in it is a control. */
  const still = section.noDrill === true && !section.error;
  const open = section.error
    ? (onErrorClick ?? (() => {}))
    : (onOpen ??
      (() =>
        go(
          (opens && listEntry(opens, fullQuery(section))) || {
            ...tableView(section.table, fullQuery(section)),
            ...(opens ? { view: opens } : {}),
          },
          'push',
        )));
  /* A card with its own period holds the picker, and a button cannot hold
     another control: the card is a box, its label the way in. */
  if (period) {
    return (
      <div className={`home-card home-card-period${opens ? ' opens-view' : ''}`} title={section.error ?? fullQuery(section)}>
        <span className="home-card-value" aria-hidden="true" title={whole === shown ? undefined : whole}>
          {figure}
        </span>
        <span className="home-card-label">
          {still ? (
            <span className="home-card-open" aria-label={heard}>
              <Mark section={section} />
              {label}
            </span>
          ) : (
            <button type="button" className="home-card-open" aria-label={heard} onClick={open}>
              <Mark section={section} />
              {label}
              {opens && (
                <>
                  {/* A word joiner: the arrow follows the label's last word, never wraps alone. */}
                  {'\u2060'}
                  <span className="home-card-go" aria-hidden="true">
                    →
                  </span>
                </>
              )}
            </button>
          )}
          {period}
        </span>
        {deltaSlot}
        {windowNote && !section.error && <span className="dash-fixed dash-window">{windowNote}</span>}
        {goal !== undefined && (
          <span className="dash-target">
            <span className="dash-target-meter" aria-hidden="true">
              <span style={{ width: `${Math.round(Math.min(1, Math.max(0, reached ?? 0)) * 100)}%` }} />
            </span>
            <span className="dash-target-text">{goalWords}</span>
          </span>
        )}
        {sparkSlot}
      </div>
    );
  }
  const Card = still ? 'div' : 'button';
  return (
    <Card
      {...(still ? { role: 'group' } : { type: 'button' as const, onClick: open })}
      className={`home-card${still ? ' home-card-still' : opens ? ' opens-view' : ''}`}
      /* A card that opens a room is named by the words drawn on it, figure first (WCAG 2.5.3, label in name); the
         still group, which is no control, keeps "Label: figure". */
      aria-label={still ? heard : undefined}
      title={section.error ?? fullQuery(section)}
    >
      <span className="home-card-value" title={whole === shown ? undefined : whole}>
        {figure}
      </span>
      <span className="home-card-label">
        <Mark section={section} />
        {label}
        {opens && (
          <>
            {/* A word joiner: the arrow follows the label's last word, never wraps alone. */}
            {'\u2060'}
            <span className="home-card-go" aria-hidden="true">
              →
            </span>
          </>
        )}
      </span>
      {!still && spoken.length > 0 && <span className="visually-hidden">{`, ${spoken.join(', ')} `}</span>}
      {deltaSlot}
      {/* The window above moves every card that has a clock; once the reader
          has picked one, a card without says so, quietly. Under All time no
          card is narrowed, so the note would only be noise on a card that
          was never about time — what is on order, what is short. */}
      {offered && !section.over && !section.error && !metered && !saysOwnTime(section.query) && (
        <span className="dash-fixed" title={sayCopy('theTimeWindowAbove')}>
          {sayCopy('fixedWindow')}
        </span>
      )}
      {/* A card over a clock with no window counts every time; one with no clock counts what stands now. */}
      {dated && !offered && !windowNote && !section.error && !metered && !(saysOwnTime(section.query) && !section.over) && (
        <span className="dash-fixed">{sayCopy(section.over ? 'allTime' : 'fixedWindow')}</span>
      )}
      {/* The window the author set, said under the figure rather than wrapped into its label (metricWindow). */}
      {windowNote && !section.error && <span className="dash-fixed dash-window">{windowNote}</span>}
      {/* The meter's line is held while its goal is read: it arrived a moment after the figure and made the card,
          and with it the strip and whatever stands under the strip, a line taller. */}
      {metered && (
        <span className="dash-target">
          <span className="dash-target-meter" aria-hidden="true">
            <span style={{ width: `${Math.round(Math.min(1, Math.max(0, reached ?? 0)) * 100)}%` }} />
          </span>
          <span className="dash-target-text">{goal === undefined ? '\u00a0' : goalWords}</span>
        </span>
      )}
      {sparkSlot}
    </Card>
  );
});

/** The measure's shape inside the card, its height held while it is read and where it has too few points to draw. */
function SparkHost({ points, say }: { points: Array<{ key: unknown; value: unknown }> | null; say: (v: unknown) => string }) {
  /* A trend is its shape: one bar standing in an empty window read as a mark left on the card, so it is drawn
     where two of its points or more have something to show. */
  const drawn = points && points.length >= 4 && points.filter((point) => Number(point.value) !== 0 && point.value != null).length >= 2;
  return (
    <span className="spark-host is-reserved" aria-hidden="true">
      {drawn && <Sparkline rows={points} say={say} />}
    </span>
  );
}
