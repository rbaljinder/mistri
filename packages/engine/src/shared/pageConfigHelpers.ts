/**
 * Section-level sub-parsers extracted from `pageConfig.ts`: timeline composers,
 * reactions, tones, compact rules, similarity matching, column `show` entries,
 * and headline actions.
 */
import { allowKeys } from './model.js';
import { LINK_INTENT_RENAMED, refusedAsNow } from './renamedSectionWords.js';
import { parseAppTarget, parseLinkTo } from './appLinks.js';
import type { PageHeadlineAction, PageSimilar, TimelineComposer, TimelineReactions, TimelineTone } from './pageModel.js';

const INTENT_RENAMED = refusedAsNow(LINK_INTENT_RENAMED);
const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/* A row of reactions under an entry stays one quiet line: more kinds than this is a survey, not a reaction. */
const MAX_REACTION_KINDS = 8;

/* A conversation's composer: the commands its two modes run, named as the App's actions name them. */
export function parseTimelineComposer(raw: unknown, at: string): TimelineComposer {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${at} has a "composer" that is not { reply, note? }: the names of the commands a Reply and an Internal note run.`);
  const c = raw as Record<string, unknown>;
  allowKeys(c, ['reply', 'note', 'templates'], `${at}, composer`);
  for (const key of ['reply', 'note'] as const) {
    if (c[key] !== undefined && (typeof c[key] !== 'string' || !(c[key] as string).trim()))
      throw new Error(`${at}: composer.${key} is not a command's name.`);
  }
  if (typeof c.reply !== 'string') throw new Error(`${at}: a composer needs "reply", the command a Reply runs.`);
  const reply = c.reply.trim();
  const note = typeof c.note === 'string' ? c.note.trim() : undefined;
  if (note !== undefined && note === reply)
    throw new Error(
      `${at}: composer.reply and composer.note name the same command "${reply}"; a note is a different command from a reply.`,
    );
  const templates = c.templates === undefined ? undefined : parseComposerTemplates(c.templates, at);
  return { reply, ...(note === undefined ? {} : { note }), ...(templates ? { templates } : {}) };
}

/* Reactions under each entry: the table that holds them, the kinds offered, and the command that gives or takes one
   back. Its columns are judged against the catalog with the rest of the section (page.ts timelineReactions). */
export function parseTimelineReactions(raw: unknown, at: string): TimelineReactions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(
      `${at} has "reactions" that is not { from, kinds, command, whose?, by?, column? }: the table reactions are rows of, the kinds offered, and the command that toggles one.`,
    );
  const r = raw as Record<string, unknown>;
  allowKeys(r, ['from', 'kinds', 'command', 'whose', 'by', 'column'], `${at}, reactions`);
  for (const key of ['from', 'command'] as const) {
    if (typeof r[key] !== 'string' || !(r[key] as string).trim())
      throw new Error(
        `${at}: reactions needs "${key}", ${key === 'from' ? 'the table whose rows are the reactions' : "the name of the App's command that gives a reaction or takes it back"}.`,
      );
  }
  for (const key of ['whose', 'by', 'column'] as const) {
    if (r[key] !== undefined && (typeof r[key] !== 'string' || !(r[key] as string).trim()))
      throw new Error(`${at}: reactions.${key} is not a column's name.`);
  }
  const kinds = r.kinds;
  if (!Array.isArray(kinds) || !kinds.length || kinds.some((kind) => typeof kind !== 'string' || !kind.trim()))
    throw new Error(`${at}: reactions needs "kinds", the values a reaction may be, in the order they are drawn: ['like', 'thanks'].`);
  const trimmed = kinds.map((kind: string) => kind.trim());
  const twice = trimmed.find((kind, i) => trimmed.indexOf(kind) !== i);
  if (twice !== undefined) throw new Error(`${at}: reactions.kinds names "${twice}" twice.`);
  if (trimmed.length > MAX_REACTION_KINDS)
    throw new Error(`${at}: reactions.kinds names ${trimmed.length} kinds; a row of reactions holds at most ${MAX_REACTION_KINDS}.`);
  return {
    from: (r.from as string).trim(),
    kinds: trimmed,
    command: (r.command as string).trim(),
    ...(typeof r.whose === 'string' ? { whose: r.whose.trim() } : {}),
    ...(typeof r.by === 'string' ? { by: r.by.trim() } : {}),
    ...(typeof r.column === 'string' ? { column: r.column.trim() } : {}),
  };
}

/* Canned replies: the rows of a resource, each a label to pick and the text it puts in the box. */
function parseComposerTemplates(raw: unknown, at: string): NonNullable<TimelineComposer['templates']> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(
      `${at}: composer.templates is not { from, labelColumn, text, query? }: the resource whose rows are canned replies, and their two columns.`,
    );
  const t = raw as Record<string, unknown>;
  allowKeys(t, ['from', 'labelColumn', 'text', 'query'], `${at}, composer.templates`, {
    label: 'is now "labelColumn": the column a reader picks a reply by',
  });
  for (const key of ['from', 'labelColumn', 'text'] as const) {
    if (typeof t[key] !== 'string' || !(t[key] as string).trim())
      throw new Error(
        `${at}: composer.templates needs "${key}", ${key === 'from' ? 'the resource whose rows are the canned replies' : key === 'labelColumn' ? 'the column a reader picks by' : 'the column whose words fill the box'}.`,
      );
  }
  /* Which rows are offered, beyond what the reader may read: a retired response is still readable. */
  if (t.query !== undefined && (typeof t.query !== 'string' || !t.query.trim()))
    throw new Error(`${at}: composer.templates has a "query" that is not a condition, like 'active = true'.`);
  return {
    from: (t.from as string).trim(),
    labelColumn: (t.labelColumn as string).trim(),
    text: (t.text as string).trim(),
    ...(typeof t.query === 'string' ? { query: t.query.trim() } : {}),
  };
}

export const TIMELINE_TONES = ['good', 'warn', 'bad', 'info', 'neutral'] as const;
/* A tone rule says "this column's value → a tone": one or two columns at most, each a short list. */
export function parseTimelineTone(raw: unknown, at: string): Record<string, Record<string, TimelineTone>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) {
    throw new Error(`${at} has a "tone" that is not { column: { value: tone } }, like { kind: { internal: 'warn' } }.`);
  }
  const out: Record<string, Record<string, TimelineTone>> = {};
  for (const [column, values] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(column))
      throw new Error(`${at}: tone names "${column}", which is not one of the stream's own columns.`);
    if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) {
      throw new Error(`${at}: tone.${column} is not { value: tone }, like { internal: 'warn' }.`);
    }
    out[column] = {};
    for (const [value, tone] of Object.entries(values)) {
      if (!(TIMELINE_TONES as readonly unknown[]).includes(tone))
        throw new Error(`${at}: tone.${column}.${value} is "${String(tone)}", not one of ${TIMELINE_TONES.join(', ')}.`);
      out[column][value] = tone as TimelineTone;
    }
  }
  return out;
}

/* Rows of these column values are one line: { kind: ['system'] }. */
export function parseTimelineCompact(raw: unknown, at: string): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) {
    throw new Error(`${at} has a "compact" that is not { column: [values] }, like { kind: ['system'] }.`);
  }
  const out: Record<string, string[]> = {};
  for (const [column, values] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(column))
      throw new Error(`${at}: compact names "${column}", which is not one of the stream's own columns.`);
    if (!Array.isArray(values) || !values.length || values.some((value) => typeof value !== 'string' || !value)) {
      throw new Error(`${at}: compact.${column} is not a list of values, like ['system'].`);
    }
    out[column] = values.map(String);
  }
  return out;
}

/* Few enough columns that each still says why a row is on the list. */
const MATCH_MAX_SAME = 4;
const MATCH_MAX_NEAR = 2;

/**
 * A list's match: the rows that share the record's own values, `same` equal
 * and `near` within a fraction. It is found by those values rather than by a
 * reference, so each word that only means something beside a reference is
 * refused here rather than ignored: there is no `whose` to walk, no parent
 * to `create` under (`empty` is kept: a match that finds nothing says so), and where the rows are the page's own table the record
 * is always left out.
 */
export function parseMatch(s: Record<string, unknown>, section: string): PageSimilar {
  /* Named by its title where it has one: a page may hold several related lists, and "section 3" alone is a count. */
  const at = typeof s.title === 'string' && s.title.trim() ? `${section} ("${s.title.trim()}")` : section;
  const beside: Record<string, string> = {
    whose: "its rows share the record's values rather than point at it",
    create:
      "its rows are not the record's children: a row added here would need the record's values in every matched column, and a near column has no value to fill, so there is nothing to add them under (add through the list's own page)",
  };
  for (const [key, why] of Object.entries(beside)) {
    if (s[key] !== undefined && s[key] !== false) throw new Error(`${at} has "${key}" beside "same" — ${why}.`);
  }
  const column = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (
    !Array.isArray(s.same) ||
    !s.same.length ||
    s.same.length > MATCH_MAX_SAME ||
    s.same.some((c) => typeof c !== 'string' || !column.test(c))
  ) {
    throw new Error(`${at}: "same" must be one to ${MATCH_MAX_SAME} columns a row shares with the record, e.g. ['body_type'].`);
  }
  const same = s.same as string[];
  if (new Set(same).size !== same.length) throw new Error(`${at}: "same" names a column twice.`);
  if (s.near === undefined) return { same };
  if (!s.near || typeof s.near !== 'object' || Array.isArray(s.near)) {
    throw new Error(`${at}: "near" must be an object of number columns and fractions, e.g. { price: 0.25 }.`);
  }
  const near = Object.entries(s.near as Record<string, unknown>);
  if (!near.length || near.length > MATCH_MAX_NEAR) {
    throw new Error(`${at}: "near" must name one or ${MATCH_MAX_NEAR === 2 ? 'two' : MATCH_MAX_NEAR} columns.`);
  }
  for (const [name, fraction] of near) {
    if (!column.test(name)) throw new Error(`${at}: "near" names "${name}", which is not a column name.`);
    if (same.includes(name)) throw new Error(`${at}: "${name}" is in both "same" and "near" — equal already is near.`);
    if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
      throw new Error(`${at}: "near" on "${name}" must be a fraction above 0 and at most 1 — 0.25 is within ±25% of the record's value.`);
    }
  }
  return { same, near: Object.fromEntries(near) as Record<string, number> };
}

/**
 * A list's `show`, in the nav's grammar: a column path, or `{ column,
 * label }` with the app's word over it. The paths stay the planner's
 * `columns`; the labels ride beside them for whoever draws the header.
 */
export function parseShowEntries(raw: unknown[], at: string): { columns: string[]; labels?: Record<string, string> } {
  const labels: Record<string, string> = {};
  const columns = raw.map((entry, i) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const c = entry as Record<string, unknown>;
      for (const key of Object.keys(c)) {
        if (key !== 'column' && key !== 'label') throw new Error(`${at}, "show" entry ${i + 1} has no "${key}". It takes: column, label.`);
      }
      if (typeof c.column !== 'string' || !c.column.trim()) throw new Error(`${at}, "show" entry ${i + 1} has no "column".`);
      if (c.label !== undefined && (typeof c.label !== 'string' || !c.label.trim())) {
        throw new Error(`${at}, "show" entry ${i + 1} has a "label" that is not a non-empty string.`);
      }
      if (c.label !== undefined) labels[c.column.trim()] = (c.label as string).trim();
      return c.column.trim();
    }
    throw new Error(`${at}, "show" entry ${i + 1} is not a column name or a { "column", "label" } object.`);
  });
  return { columns, ...(Object.keys(labels).length ? { labels } : {}) };
}

/**
 * A headline's calls to action: one or two, each opening one of the App's
 * views — a public form, a list, a dashboard — by its key: the landing's
 * call-to-action shape. Whether the key names such a view is judged where
 * the page meets the App.
 */
export function parseHeadlineActions(raw: unknown, at: string): PageHeadlineAction[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 2) throw new Error(`${at}: "links" must be one or two { label, to }.`);
  return raw.map((entry, i) => {
    const here = `${at}, link ${i + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${here} is not an object { label, to }.`);
    const a = entry as Record<string, unknown>;
    const appLink = !!a.to && typeof a.to === 'object' && (Object.hasOwn(a.to, 'app') || Object.hasOwn(a.to, 'kind'));
    if (appLink) {
      allowKeys(a, ['label', 'to', 'intent'], here, INTENT_RENAMED);
      if (typeof a.label !== 'string' || !a.label.trim() || a.label.trim().length > 60)
        throw new Error(`${here} needs a "label" of at most 60 characters.`);
      if (a.intent !== undefined && a.intent !== 'primary' && a.intent !== 'secondary')
        throw new Error(`${here} has an "intent" of "${String(a.intent)}". Use "primary" or "secondary".`);
      return {
        label: a.label.trim(),
        to: parseAppTarget(a.to, `${here}.to`, true),
        ...(a.intent === undefined ? {} : { intent: a.intent as 'primary' | 'secondary' }),
      };
    }
    allowKeys(a, ['label', 'to', 'intent', 'prefill', 'defaults', 'open'], here, INTENT_RENAMED);
    if (typeof a.label !== 'string' || !a.label.trim() || a.label.trim().length > 60)
      throw new Error(`${here} needs a "label" of at most 60 characters.`);
    const to = typeof a.to === 'string' || (a.to && typeof a.to === 'object') ? parseLinkTo(a.to, `${here}, "to"`) : undefined;
    if (!to || !('view' in to) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(to.view))
      throw new Error(`${here} needs a "to": the key of one of the App's views, { view, tab }, or an appLink().`);
    if (a.intent !== undefined && a.intent !== 'primary' && a.intent !== 'secondary')
      throw new Error(`${here} has an "intent" of "${String(a.intent)}". Use "primary" or "secondary".`);
    /* A public form over the record, rather than a page of its own. Only
       'modal': "drawer" is a list's word for a row, and a page is the default
       because it is what an address opens. */
    if (a.open !== undefined && a.open !== 'modal')
      throw new Error(`${here} has an "open" of "${String(a.open)}". Use "modal", or leave it out for a page.`);
    /* Where the form the action opens starts: an input filled from this
       record (input → field path), or with the author's words — `defaults`, the
       word a New form and a related list's create say a stated starting value with. */
    const inputs = (raw: unknown, key: 'prefill' | 'defaults'): Record<string, string> | undefined => {
      if (raw === undefined) return undefined;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length)
        throw new Error(`${here} has a "${key}" that is not an object of form input → ${key === 'prefill' ? 'field path' : 'text'}.`);
      return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).map(([input, value]) => {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(input)) throw new Error(`${here}, ${key}: "${input}" is not a form input's name.`);
          if (key === 'prefill' && (typeof value !== 'string' || !FIELD_PATH.test(value.trim())))
            throw new Error(`${here}, prefill: "${input}" must name one of this record's fields.`);
          if (key === 'defaults' && (typeof value !== 'string' || !value.trim() || value.length > 500))
            throw new Error(`${here}, defaults: "${input}" must be text of at most 500 characters.`);
          return [input, (value as string).trim()];
        }),
      );
    };
    const prefill = inputs(a.prefill, 'prefill');
    const defaults = inputs(a.defaults, 'defaults');
    return {
      label: a.label.trim(),
      view: to.view,
      ...(to.tab === undefined ? {} : { tab: to.tab }),
      ...(a.intent === undefined ? {} : { intent: a.intent as 'primary' | 'secondary' }),
      ...(prefill ? { prefill } : {}),
      ...(defaults ? { defaults } : {}),
      ...(a.open === undefined ? {} : { open: 'modal' as const }),
    };
  });
}
