/**
 * List-view presentation parsers (`checklist`, `queue`, `board`, `calendar`,
 * `tree`, `gantt`, `cards`, `split`, `custom`) extracted from `appViews.ts`.
 */
import { CARDS_MAX_LINES } from '@mistriwork/engine/shared/appCards.js';
import { parseCards } from '@mistriwork/engine/shared/appCardsParse.js';
import { parseCustomList } from '@mistriwork/engine/shared/appComponents.js';
import { parseIcon } from '@mistriwork/engine/shared/appIcons.js';
import {
  CALENDAR_BACKDROPS_MAX,
  CALENDAR_SPANS,
  type AppBoardFact,
  type AppCalendarBackdrop,
  type AppListPresentation,
  type AppSplitListDetail,
  type CalendarSpan,
} from '@mistriwork/engine/shared/listPresentations.js';
import { DISPLAY_TONES, allowKeys, isRecord } from '@mistriwork/engine/shared/model.js';
import { LABEL_SEGMENT } from '@mistriwork/engine/shared/recordLabel.js';
import { BACKDROP_RENAMED as BACKDROP_RENAMES, CARDS_RENAMED, QUEUE_RENAMED, renamedMessages } from './renamedWords.js';

const BACKDROP_RENAMED = renamedMessages(BACKDROP_RENAMES);
/* Captioned values are `properties` (a fields section's presentation of that name); `facts` is the dotted line only. */
const PRESENTATION_RENAMED = {
  queue: renamedMessages(QUEUE_RENAMED),
  cards: renamedMessages(CARDS_RENAMED),
} as const;

export const PRESENTATION_KEYS = {
  checklist: ['kind', 'primary', 'checked', 'lines'],
  queue: ['kind', 'primary', 'lines', 'properties', 'badge', 'openLabel'],
  board: ['kind', 'by', 'lanes', 'order', 'swimlanes', 'limits', 'primary', 'lines', 'category', 'footer', 'sum', 'folded'],
  calendar: ['kind', 'date', 'end', 'span', 'primary', 'lines', 'badge', 'backdrop'],
  tree: ['kind', 'parent', 'primary', 'lines'],
  gantt: ['kind', 'start', 'end', 'primary', 'by', 'progress'],
  cards: ['kind', 'primary', 'description', 'value', 'was', 'badge', 'icon', 'properties', 'facts', 'footer', 'image', 'media'],
  split: ['kind', 'detail', 'limit', 'row'],
  workstation: ['kind', 'detail', 'limit', 'row', 'rail', 'aiFields', 'askAi', 'metric', 'delta', 'sparkline', 'contextPane'],
  inbox: ['kind', 'detail', 'limit', 'row', 'sender', 'preview', 'unread', 'sla', 'priority', 'askAi', 'contextFields'],
  docs: ['kind', 'detail', 'limit', 'row', 'parent', 'body', 'status', 'owner', 'updatedAt', 'drawer'],
  compare: ['kind', 'primary', 'subtitle', 'badge', 'maxPinned', 'highlightDifferences', 'aiSummary', 'groups'],
  deck: ['kind', 'title', 'subtitle', 'body', 'layout', 'notes', 'order', 'metrics', 'present'],
} as const;

/** How many `lines` a card below its primary may carry, by presentation. */
const MAX_LINES = {
  checklist: 1,
  queue: 2,
  board: 1,
  calendar: 1,
  tree: 1,
  cards: CARDS_MAX_LINES,
} as const;

/**
 * A view's `show`: plain strings, each a column or a dotted label path. The
 * caption is the resource's (`resources.<table>.labels`), wherever it shows.
 */
export function parseShow(raw: unknown, at: string): string[] {
  if (!Array.isArray(raw)) throw new Error(`${at} has a "show" that is not a list of column names.`);
  return raw.map((entry, i) => {
    if (typeof entry !== 'string' || !entry.trim()) throw new Error(`${at}, "show" entry ${i + 1} is not a column name or a label path.`);
    return entry.trim();
  });
}

/** A local column for a card: bare, non-empty, never a path. */
function localColumn(o: Record<string, unknown>, key: string, at: string): string {
  const value = o[key];
  if (typeof value !== 'string' || !value.trim() || value.includes('.'))
    throw new Error(`${at}: "${key}" must name a local column, not a path.`);
  return value.trim();
}

/** A card's title: its own column, or one read through a reference, one hop (`vehicle_id.title`). */
function cardTitle(value: unknown, at: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(value.trim()))
    throw new Error(`${at}: "primary" must be a local column or a one-hop path like "vehicle_id.title".`);
  return value.trim();
}

/** A queue may say a referenced record's name, but never walk past one join. */
function queueColumn(value: unknown, key: string, at: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${at}: "${key}" must be a local column or a one-hop label path like "employee_id.name".`);
  }
  const name = value.trim();
  /* Keep legacy local names verbatim (apart from outer whitespace): before
     paths, a local column was any non-empty spelling without a dot. */
  if (!name.includes('.')) return name;
  if (/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  throw new Error(`${at}: "${key}" must be a local column or a one-hop label path like "employee_id.name".`);
}

/**
 * A calendar's shaded spans: one kind or a list of them, each another
 * resource's rows from one of its date columns to another, labeled by a third
 * and shaded in a display tone. The resource is checked as declared where the
 * view is (parseListView), and its columns against the catalog (listProblem).
 */
function parseCalendarBackdrop(raw: unknown, at: string): AppCalendarBackdrop[] {
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length || list.length > CALENDAR_BACKDROPS_MAX) {
    throw new Error(
      `${at}: a calendar shades one to ${CALENDAR_BACKDROPS_MAX} kinds of span, like { from: 'blackout', start: 'starts_on', end: 'ends_on', labelColumn: 'name' }.`,
    );
  }
  return list.map((entry, i) => {
    const here = list.length > 1 ? `${at} ${i + 1}` : at;
    if (!isRecord(entry)) throw new Error(`${here} is not { from, start, end, labelColumn }.`);
    allowKeys(entry, ['from', 'start', 'end', 'labelColumn', 'tone'], here, BACKDROP_RENAMED);
    if (typeof entry.from !== 'string' || !entry.from.trim())
      throw new Error(`${here} has no "from": the resource whose rows are the spans, like 'blackout'.`);
    const start = localColumn(entry, 'start', here);
    const end = localColumn(entry, 'end', here);
    const labelColumn = localColumn(entry, 'labelColumn', here);
    if (entry.tone !== undefined && !(DISPLAY_TONES as readonly unknown[]).includes(entry.tone)) {
      throw new Error(`${here} has a "tone" of "${String(entry.tone)}". Use ${DISPLAY_TONES.join(', ')}.`);
    }
    return {
      from: entry.from.trim(),
      start,
      end,
      labelColumn,
      ...(entry.tone === undefined ? {} : { tone: entry.tone as AppCalendarBackdrop['tone'] }),
    };
  });
}

/**
 * How a list's rows draw: a checklist, a queue, a board — each a card of one
 * `primary` column and up to its `lines` — or a split list/detail workspace.
 * Local readable columns only for the cards, refused by name, so an author
 * learns one grammar.
 */
/** Shared shape validation for authored lists and captured App embeds. */
export function parsePresentation(raw: unknown, at: string): AppListPresentation {
  const here = `${at}, presentation`;
  if (!isRecord(raw)) throw new Error(`${here} must be a checklist, queue, board, calendar, tree, gantt, cards, split or custom object.`);
  const kind = raw.kind;
  /* The author's own component draws the rows; the list around them is the platform's. */
  if (kind === 'custom') return parseCustomList(raw, `${here} (a custom list)`);
  if (
    kind !== 'checklist' &&
    kind !== 'queue' &&
    kind !== 'board' &&
    kind !== 'calendar' &&
    kind !== 'tree' &&
    kind !== 'gantt' &&
    kind !== 'cards' &&
    kind !== 'split' &&
    kind !== 'workstation' &&
    kind !== 'inbox' &&
    kind !== 'docs' &&
    kind !== 'compare' &&
    kind !== 'deck'
  ) {
    throw new Error(
      `${here} needs a "kind" of "checklist", "queue", "board", "calendar", "tree", "gantt", "cards", "split", "workstation", "inbox", "docs", "compare", "deck" or "custom".`,
    );
  }
  allowKeys(raw, PRESENTATION_KEYS[kind], `${here} (a ${kind})`, PRESENTATION_RENAMED[kind as keyof typeof PRESENTATION_RENAMED]);
  if (kind === 'split') return parseSplit(raw, `${here} (a split)`);
  if (kind === 'workstation') return parseWorkstation(raw, `${here} (a workstation)`);
  if (kind === 'inbox') return parseInbox(raw, `${here} (an inbox)`);
  if (kind === 'docs') return parseDocs(raw, `${here} (docs)`);
  if (kind === 'compare') return parseCompare(raw, `${here} (a compare matrix)`);
  if (kind === 'deck') return parseDeck(raw, `${here} (a deck)`);
  if (kind === 'gantt') {
    const start = localColumn(raw, 'start', here);
    const end = localColumn(raw, 'end', here);
    if (end === start) throw new Error(`${here}: "end" names "${end}", the same column as "start"; a bar needs the column it ends on.`);
    return {
      kind,
      start,
      end,
      primary: queueColumn(raw.primary, 'primary', here),
      ...(raw.by === undefined ? {} : { by: queueColumn(raw.by, 'by', here) }),
      ...(raw.progress === undefined ? {} : { progress: localColumn(raw, 'progress', here) }),
    };
  }
  /* A card with no title of its own is titled by its record's name, `$label`, which resolving the view against
     the catalog makes the path that name is read from (appCards.ts cardsTitled). */
  /* A board, a queue or a calendar with no `primary` says the record's name too: resolving the list against the
     catalog reads it where the resource names its records (app.ts titledPresentation). */
  const primary =
    (kind === 'board' || kind === 'queue' || kind === 'calendar') && raw.primary === undefined
      ? LABEL_SEGMENT
      : kind === 'queue' || kind === 'calendar' || kind === 'tree' || kind === 'board'
        ? queueColumn(raw.primary, 'primary', here)
        : kind === 'cards' && raw.primary === undefined
          ? LABEL_SEGMENT
          : kind === 'cards'
            ? cardTitle(raw.primary, here)
            : localColumn(raw, 'primary', here);
  /* A card's captioned values are its `properties`; every other presentation's quiet lines under the title are `lines`.
     The model keeps one list for both. */
  const linesKey = kind === 'cards' ? 'properties' : 'lines';
  const rawLines = raw[linesKey];
  let lines: string[] = [];
  if (rawLines !== undefined) {
    const max = MAX_LINES[kind];
    if (!Array.isArray(rawLines) || rawLines.length > max) {
      throw new Error(`${here}: "${linesKey}" must be a list of at most ${max} local column${max === 1 ? '' : 's'} beneath the primary.`);
    }
    /* Cards, queues, calendars and boards may say a referenced record's name; the
       other presentations' lines stay the row's own columns. */
    lines = rawLines.map((_, i) => {
      const line = (rawLines as unknown[])[i];
      if (kind === 'queue' || kind === 'calendar' || kind === 'tree' || kind === 'board')
        return queueColumn(line, String(i), `${here}, lines`);
      if (kind !== 'cards') return localColumn(rawLines as unknown as Record<string, unknown>, String(i), `${here}, lines`);
      if (typeof line !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(line.trim())) {
        throw new Error(`${here}, properties: a card's property is a local column or a one-hop label path like "dealer_id.name".`);
      }
      return line.trim();
    });
  }
  if (kind === 'checklist')
    return {
      kind,
      primary,
      checked: localColumn(raw, 'checked', here),
      ...(lines.length ? { lines } : {}),
    };
  if (kind === 'tree')
    return {
      kind,
      parent: localColumn(raw, 'parent', here),
      primary,
      ...(lines.length ? { lines } : {}),
    };
  if (kind === 'queue') {
    let facts: string[] | undefined;
    if (raw.properties !== undefined) {
      if (!Array.isArray(raw.properties) || !raw.properties.length || raw.properties.length > 6) {
        throw new Error(`${here}: "properties" must be one to 6 local columns or one-hop label paths.`);
      }
      facts = raw.properties.map((fact, i) => queueColumn(fact, String(i), `${here}, properties`));
    }
    const badge = raw.badge === undefined ? undefined : queueColumn(raw.badge, 'badge', here);
    const openLabel = raw.openLabel;
    if (openLabel !== undefined && (typeof openLabel !== 'string' || !openLabel.trim())) {
      throw new Error(`${here}: "openLabel" must be a non-empty string.`);
    }
    return {
      kind,
      primary,
      ...(lines.length ? { lines } : {}),
      ...(facts?.length ? { facts } : {}),
      ...(badge === undefined ? {} : { badge }),
      ...(typeof openLabel === 'string' ? { openLabel: openLabel.trim() } : {}),
    };
  }
  if (kind === 'calendar') {
    const date = localColumn(raw, 'date', here);
    /* A range: the record spans its days from `date` to `end`, both its own
       columns, so a move can shift the two together. */
    const end = raw.end === undefined ? undefined : localColumn(raw, 'end', here);
    if (end !== undefined && end === date)
      throw new Error(`${here}: "end" names "${end}", the same column as "date"; a range needs the column its last day is in.`);
    /* A month is what a calendar always was, so it is said by leaving the span out: the model keeps a week or a day. */
    if (raw.span !== undefined && !CALENDAR_SPANS.includes(raw.span as CalendarSpan))
      throw new Error(
        `${here}: "span" must be ${CALENDAR_SPANS.map((one) => `"${one}"`).join(', ')}: what one page of the calendar shows.`,
      );
    const span = raw.span === undefined || raw.span === 'month' ? undefined : (raw.span as Exclude<CalendarSpan, 'month'>);
    const badge = raw.badge === undefined ? undefined : queueColumn(raw.badge, 'badge', here);
    const backdrop = raw.backdrop === undefined ? undefined : parseCalendarBackdrop(raw.backdrop, `${here}, backdrop`);
    return {
      kind,
      date,
      ...(end === undefined ? {} : { end }),
      ...(span ? { span } : {}),
      primary,
      ...(lines.length ? { lines } : {}),
      ...(badge === undefined ? {} : { badge }),
      ...(backdrop ? { backdrop } : {}),
    };
  }
  if (kind === 'cards') return parseCards(raw, `${here} (cards)`, primary, lines);
  const by = localColumn(raw, 'by', here);
  let lanes: string[] | undefined;
  if (raw.lanes !== undefined) {
    if (
      !Array.isArray(raw.lanes) ||
      !raw.lanes.length ||
      raw.lanes.length > 8 ||
      raw.lanes.some((lane) => typeof lane !== 'string' || !lane.trim())
    ) {
      throw new Error(`${here}: "lanes" must be one to eight non-empty lane values.`);
    }
    lanes = (raw.lanes as string[]).map((lane) => lane.trim());
    if (new Set(lanes).size !== lanes.length) throw new Error(`${here}: "lanes" must be unique.`);
  }
  const order = raw.order === undefined ? undefined : localColumn(raw, 'order', here);
  const swimlanes = raw.swimlanes === undefined ? undefined : localColumn(raw, 'swimlanes', here);
  /* A row, a lane and a place are three questions; one column cannot answer two of them. */
  if (swimlanes !== undefined && (swimlanes === by || swimlanes === order)) {
    throw new Error(
      `${here}: "swimlanes" names "${swimlanes}", which is already the board's "${swimlanes === by ? 'by' : 'order'}". Rows need a column of their own.`,
    );
  }
  let limits: Record<string, number> | undefined;
  if (raw.limits !== undefined) {
    if (!isRecord(raw.limits) || !Object.keys(raw.limits).length) {
      throw new Error(`${here}: "limits" must be an object of lane values to whole numbers, like { in_progress: 4 }.`);
    }
    limits = {};
    for (const [key, n] of Object.entries(raw.limits)) {
      const lane = key.trim();
      if (!lane) throw new Error(`${here}: "limits" has a blank lane value.`);
      if (lanes && !lanes.includes(lane))
        throw new Error(`${here}: "limits" names "${lane}", which is not one of its "lanes" (${lanes.join(', ')}).`);
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 999) {
        throw new Error(`${here}: "limits.${lane}" must be a whole number from 1 to 999: the lane's work-in-progress limit.`);
      }
      limits[lane] = n;
    }
  }
  const category = raw.category === undefined ? undefined : localColumn(raw, 'category', here);
  if (category !== undefined && category === by)
    throw new Error(`${here}: "category" names "${category}", the board's "by": every card in a lane would wear the lane's chip.`);
  const footer = raw.footer === undefined ? undefined : parseBoardFooter(raw.footer, here);
  const sum = raw.sum === undefined ? undefined : localColumn(raw, 'sum', here);
  if (sum !== undefined && sum === by)
    throw new Error(`${here}: "sum" names "${sum}", the board's "by": a lane's own value is not an amount.`);
  let folded: string[] | undefined;
  if (raw.folded !== undefined) {
    if (
      !Array.isArray(raw.folded) ||
      !raw.folded.length ||
      raw.folded.length > 8 ||
      raw.folded.some((lane) => typeof lane !== 'string' || !lane.trim())
    )
      throw new Error(`${here}: "folded" must be one to eight lane values, like ['won', 'lost'].`);
    folded = (raw.folded as string[]).map((lane) => lane.trim());
    const stray = lanes && folded.find((lane) => !lanes!.includes(lane));
    if (stray) throw new Error(`${here}: "folded" names "${stray}", which is not one of its "lanes" (${lanes!.join(', ')}).`);
  }
  return {
    kind,
    by,
    ...(lanes ? { lanes } : {}),
    ...(order === undefined ? {} : { order }),
    ...(swimlanes === undefined ? {} : { swimlanes }),
    ...(limits ? { limits } : {}),
    primary,
    ...(lines.length ? { lines } : {}),
    ...(category === undefined ? {} : { category }),
    ...(footer ? { footer } : {}),
    ...(sum === undefined ? {} : { sum }),
    ...(folded ? { folded: [...new Set(folded)] } : {}),
  };
}

/** A card's foot: one to four local columns, each bare or `{ column, icon }`. */
function parseBoardFooter(raw: unknown, here: string): AppBoardFact[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 4)
    throw new Error(`${here}: "footer" must be one to four local columns or one-hop label paths, each a name or { column, icon }.`);
  const facts = raw.map((item, index): AppBoardFact => {
    const at = `${here}, footer[${index}]`;
    /* A fact may say a referenced record's own column (`owner_id.name`), as a list's `show` does. */
    if (typeof item === 'string') return { column: queueColumn(item, 'column', at) };
    if (!isRecord(item)) throw new Error(`${at} must be a local column or { column, icon }.`);
    allowKeys(item, ['column', 'icon'], at);
    return {
      column: queueColumn(item.column, 'column', at),
      ...(item.icon === undefined ? {} : { icon: parseIcon(item.icon, at) }),
    };
  });
  const seen = new Set<string>();
  for (const fact of facts) {
    if (seen.has(fact.column)) throw new Error(`${here}: "footer" names "${fact.column}" twice.`);
    seen.add(fact.column);
  }
  return facts;
}

/**
 * A split draws the view's own list — its show, query, tabs and filter bar —
 * beside the record the reader picks, so all it says itself is the detail's
 * fields and the list's page size. The detail is headed by the resource's
 * noun, as New is.
 */
function parseSplit(input: Record<string, unknown>, at: string): AppSplitListDetail {
  const result: AppSplitListDetail = { kind: 'split' };
  if (input.detail !== undefined) {
    if (!Array.isArray(input.detail) || input.detail.length > 64) {
      throw new Error(`${at}: "detail" must be a list of at most 64 columns or label paths: the picked record's fields.`);
    }
    const detail = parseShow(input.detail, `${at}, detail`);
    if (new Set(detail).size !== detail.length) throw new Error(`${at}: "detail" names one column twice.`);
    result.detail = detail;
  }
  if (input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 200) {
      throw new Error(`${at}: "limit" must be an integer from 1 to 200: the list's page size.`);
    }
    result.limit = input.limit as number;
  }
  if (input.row !== undefined) {
    /* The queue's vocabulary: a split's rows are the queue's rows, narrowed to the pane beside a record. */
    const here = `${at}, "row"`;
    if (!isRecord(input.row)) throw new Error(`${here} must be an object: { primary, lines, properties, badge, avatar }.`);
    allowKeys(input.row, ['primary', 'lines', 'properties', 'badge', 'avatar'], here, PRESENTATION_RENAMED.queue);
    const row = input.row;
    const primary = queueColumn(row.primary, 'primary', here);
    if (row.lines !== undefined && (!Array.isArray(row.lines) || row.lines.length > MAX_LINES.queue)) {
      throw new Error(`${here}: "lines" must be a list of at most ${MAX_LINES.queue} columns beneath the primary.`);
    }
    const lines = ((row.lines ?? []) as unknown[]).map((line, i) => queueColumn(line, String(i), `${here}, lines`));
    if (row.properties !== undefined && (!Array.isArray(row.properties) || !row.properties.length || row.properties.length > 6)) {
      throw new Error(`${here}: "properties" must be one to 6 local columns or one-hop label paths.`);
    }
    const facts = ((row.properties ?? []) as unknown[]).map((fact, i) => queueColumn(fact, String(i), `${here}, properties`));
    result.row = {
      primary,
      ...(lines.length ? { lines } : {}),
      ...(facts.length ? { facts } : {}),
      ...(row.badge === undefined ? {} : { badge: queueColumn(row.badge, 'badge', here) }),
      ...(row.avatar === undefined ? {} : { avatar: queueColumn(row.avatar, 'avatar', here) }),
    };
  }
  return result;
}

/**
 * An opt-in 3-pane workstation layered cleanly onto a split list view:
 * left watchlist/queue sidebar with optional metric/delta/sparkline,
 * center inspector with `1 of N` stepper, `[AI]` field badges, and
 * `Ask AI Assistant` CTA, plus a collapsible right tabbed context pane.
 */
function parseWorkstation(input: Record<string, unknown>, at: string): AppSplitListDetail {
  const base = parseSplit(input, at);
  const ws: NonNullable<AppSplitListDetail['workstation']> = {};
  if (input.rail !== undefined) {
    if (typeof input.rail !== 'boolean') throw new Error(`${at}: "rail" must be true or false.`);
    ws.rail = input.rail;
  }
  if (input.askAi !== undefined) {
    if (typeof input.askAi !== 'boolean') throw new Error(`${at}: "askAi" must be true or false.`);
    ws.askAi = input.askAi;
  }
  if (input.aiFields !== undefined) {
    if (!Array.isArray(input.aiFields) || input.aiFields.length > 32) {
      throw new Error(`${at}: "aiFields" must be a list of at most 32 column names.`);
    }
    ws.aiFields = input.aiFields.map((field, i) => queueColumn(field, String(i), `${at}, aiFields`));
  }
  if (input.metric !== undefined) ws.metric = queueColumn(input.metric, 'metric', at);
  if (input.delta !== undefined) ws.delta = queueColumn(input.delta, 'delta', at);
  if (input.sparkline !== undefined) ws.sparkline = queueColumn(input.sparkline, 'sparkline', at);
  if (input.contextPane !== undefined) {
    const here = `${at}, "contextPane"`;
    if (!isRecord(input.contextPane)) throw new Error(`${here} must be an object: { defaultTab?, tabs: [...] }.`);
    allowKeys(input.contextPane, ['defaultTab', 'tabs'], here);
    if (!Array.isArray(input.contextPane.tabs) || !input.contextPane.tabs.length || input.contextPane.tabs.length > 6) {
      throw new Error(`${here}: "tabs" must be a list of 1 to 6 tab definitions.`);
    }
    const tabs = input.contextPane.tabs.map((rawTab, i) => {
      const tabAt = `${here}, tabs[${i}]`;
      if (!isRecord(rawTab)) throw new Error(`${tabAt} must be an object: { id, label, icon?, kind?, fields? }.`);
      allowKeys(rawTab, ['id', 'label', 'icon', 'kind', 'fields'], tabAt);
      if (typeof rawTab.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(rawTab.id.trim())) {
        throw new Error(`${tabAt}: "id" must be a non-empty identifier.`);
      }
      if (typeof rawTab.label !== 'string' || !rawTab.label.trim()) {
        throw new Error(`${tabAt}: "label" must be a non-empty string.`);
      }
      if (rawTab.kind !== undefined && rawTab.kind !== 'activity' && rawTab.kind !== 'fields' && rawTab.kind !== 'assistant') {
        throw new Error(`${tabAt}: "kind" must be "activity", "fields", or "assistant".`);
      }
      let fields: string[] | undefined;
      if (rawTab.fields !== undefined) {
        if (!Array.isArray(rawTab.fields) || !rawTab.fields.length || rawTab.fields.length > 32) {
          throw new Error(`${tabAt}: "fields" must be a list of 1 to 32 column names.`);
        }
        fields = parseShow(rawTab.fields, `${tabAt}, fields`);
      }
      return {
        id: rawTab.id.trim(),
        label: rawTab.label.trim(),
        ...(rawTab.icon === undefined ? {} : { icon: parseIcon(rawTab.icon, tabAt) }),
        ...(rawTab.kind === undefined ? {} : { kind: rawTab.kind as 'activity' | 'fields' | 'assistant' }),
        ...(fields ? { fields } : {}),
      };
    });
    const ids = tabs.map((t) => t.id);
    if (new Set(ids).size !== ids.length) throw new Error(`${here}: "tabs" names one tab id twice.`);
    let defaultTab: string | undefined;
    if (input.contextPane.defaultTab !== undefined) {
      if (typeof input.contextPane.defaultTab !== 'string' || !ids.includes(input.contextPane.defaultTab.trim())) {
        throw new Error(`${here}: "defaultTab" must match one of the declared tab ids (${ids.join(', ')}).`);
      }
      defaultTab = input.contextPane.defaultTab.trim();
    }
    ws.contextPane = { ...(defaultTab ? { defaultTab } : {}), tabs };
  }
  return { ...base, workstation: ws };
}

/** Keyboard-first Inbox / Triage workspace layered onto a split list view. */
function parseInbox(input: Record<string, unknown>, at: string): AppSplitListDetail {
  const base = parseSplit(input, at);
  const inbox: NonNullable<AppSplitListDetail['inbox']> = {};
  if (input.sender !== undefined) inbox.sender = queueColumn(input.sender, 'sender', at);
  if (input.preview !== undefined) inbox.preview = queueColumn(input.preview, 'preview', at);
  if (input.unread !== undefined) inbox.unread = localColumn(input, 'unread', at);
  if (input.sla !== undefined) inbox.sla = queueColumn(input.sla, 'sla', at);
  if (input.priority !== undefined) inbox.priority = queueColumn(input.priority, 'priority', at);
  if (input.askAi !== undefined) {
    if (typeof input.askAi !== 'boolean') throw new Error(`${at}: "askAi" must be true or false.`);
    inbox.askAi = input.askAi;
  }
  if (input.contextFields !== undefined) {
    if (!Array.isArray(input.contextFields) || !input.contextFields.length || input.contextFields.length > 24) {
      throw new Error(`${at}: "contextFields" must be a list of 1 to 24 column names.`);
    }
    inbox.contextFields = parseShow(input.contextFields, `${at}, contextFields`);
  }
  return { ...base, inbox };
}

/** Collaborative Doc / Wiki workspace layered onto a split list view. */
function parseDocs(input: Record<string, unknown>, at: string): AppSplitListDetail {
  const base = parseSplit(input, at);
  const body = localColumn(input, 'body', at);
  const docs: NonNullable<AppSplitListDetail['docs']> = { body };
  if (input.parent !== undefined) docs.parent = localColumn(input, 'parent', at);
  if (input.status !== undefined) docs.status = queueColumn(input.status, 'status', at);
  if (input.owner !== undefined) docs.owner = queueColumn(input.owner, 'owner', at);
  if (input.updatedAt !== undefined) docs.updatedAt = queueColumn(input.updatedAt, 'updatedAt', at);
  if (input.drawer !== undefined) {
    if (!Array.isArray(input.drawer) || !input.drawer.length || input.drawer.length > 3) {
      throw new Error(`${at}: "drawer" must list 1 to 3 tabs ("outline", "comments", "assistant").`);
    }
    const allowed = ['outline', 'comments', 'assistant'] as const;
    const drawer = input.drawer.map((entry) => {
      if (typeof entry !== 'string' || !(allowed as readonly string[]).includes(entry)) {
        throw new Error(`${at}: "drawer" entries must be "outline", "comments", or "assistant".`);
      }
      return entry as 'outline' | 'comments' | 'assistant';
    });
    if (new Set(drawer).size !== drawer.length) throw new Error(`${at}: "drawer" lists one tab twice.`);
    docs.drawer = drawer;
  }
  return { ...base, docs };
}

/** Side-by-side comparison matrix pinning records as sticky columns. */
function parseCompare(input: Record<string, unknown>, at: string): AppListPresentation {
  if (!Array.isArray(input.groups) || !input.groups.length || input.groups.length > 12) {
    throw new Error(`${at}: "groups" must be a list of 1 to 12 attribute groups.`);
  }
  const groups = input.groups.map((rawGroup, gi) => {
    const gAt = `${at}, groups[${gi}]`;
    if (!isRecord(rawGroup)) throw new Error(`${gAt} must be an object: { label, fields }.`);
    allowKeys(rawGroup, ['label', 'fields'], gAt);
    if (typeof rawGroup.label !== 'string' || !rawGroup.label.trim()) throw new Error(`${gAt}: "label" must be a non-empty string.`);
    if (!Array.isArray(rawGroup.fields) || !rawGroup.fields.length || rawGroup.fields.length > 24) {
      throw new Error(`${gAt}: "fields" must be a list of 1 to 24 columns.`);
    }
    const fields = rawGroup.fields.map((rawField, fi) => {
      if (typeof rawField === 'string') return queueColumn(rawField, String(fi), `${gAt}, fields`);
      if (!isRecord(rawField)) throw new Error(`${gAt}, fields[${fi}] must be a column name or { field, best? }.`);
      allowKeys(rawField, ['field', 'best'], `${gAt}, fields[${fi}]`);
      const field = queueColumn(rawField.field, 'field', `${gAt}, fields[${fi}]`);
      if (rawField.best !== undefined && rawField.best !== 'max' && rawField.best !== 'min') {
        throw new Error(`${gAt}, fields[${fi}]: "best" must be "max" or "min".`);
      }
      return rawField.best ? { field, best: rawField.best as 'max' | 'min' } : { field };
    });
    return { label: rawGroup.label.trim(), fields };
  });
  let maxPinned: number | undefined;
  if (input.maxPinned !== undefined) {
    if (!Number.isInteger(input.maxPinned) || (input.maxPinned as number) < 2 || (input.maxPinned as number) > 8) {
      throw new Error(`${at}: "maxPinned" must be an integer from 2 to 8.`);
    }
    maxPinned = input.maxPinned as number;
  }
  if (input.highlightDifferences !== undefined && typeof input.highlightDifferences !== 'boolean') {
    throw new Error(`${at}: "highlightDifferences" must be true or false.`);
  }
  if (input.aiSummary !== undefined && typeof input.aiSummary !== 'boolean') {
    throw new Error(`${at}: "aiSummary" must be true or false.`);
  }
  return {
    kind: 'compare',
    ...(input.primary === undefined ? {} : { primary: queueColumn(input.primary, 'primary', at) }),
    ...(input.subtitle === undefined ? {} : { subtitle: queueColumn(input.subtitle, 'subtitle', at) }),
    ...(input.badge === undefined ? {} : { badge: queueColumn(input.badge, 'badge', at) }),
    ...(maxPinned === undefined ? {} : { maxPinned }),
    ...(input.highlightDifferences === undefined ? {} : { highlightDifferences: input.highlightDifferences as boolean }),
    ...(input.aiSummary === undefined ? {} : { aiSummary: input.aiSummary as boolean }),
    groups,
  };
}

/** Live 16:9 slide deck backed by resource rows. */
function parseDeck(input: Record<string, unknown>, at: string): AppListPresentation {
  const title = queueColumn(input.title, 'title', at);
  let metrics: string[] | undefined;
  if (input.metrics !== undefined) {
    if (!Array.isArray(input.metrics) || !input.metrics.length || input.metrics.length > 6) {
      throw new Error(`${at}: "metrics" must be a list of 1 to 6 column names.`);
    }
    metrics = input.metrics.map((col, i) => queueColumn(col, String(i), `${at}, metrics`));
  }
  if (input.present !== undefined && typeof input.present !== 'boolean') {
    throw new Error(`${at}: "present" must be true or false.`);
  }
  return {
    kind: 'deck',
    title,
    ...(input.subtitle === undefined ? {} : { subtitle: queueColumn(input.subtitle, 'subtitle', at) }),
    ...(input.body === undefined ? {} : { body: localColumn(input, 'body', at) }),
    ...(input.layout === undefined ? {} : { layout: localColumn(input, 'layout', at) }),
    ...(input.notes === undefined ? {} : { notes: localColumn(input, 'notes', at) }),
    ...(input.order === undefined ? {} : { order: localColumn(input, 'order', at) }),
    ...(metrics ? { metrics } : {}),
    ...(input.present === undefined ? {} : { present: input.present as boolean }),
  };
}
