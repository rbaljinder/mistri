/**
 * Manifest parsers for the cards presentation (`parseCards`) and fact/footer
 * lines (`parseFacts`), separated from `appCards.ts` so first-paint client
 * chunks that only read runtime card helpers (`cardsColumns`, `factWord`) do
 * not pull author-facing validation prose into first paint.
 */
import { allowKeys, isRecord } from './model.js';
import type { AppCardsImageFrom, AppCardsList, FactLabel } from './appCards.js';

/** How many values a card's facts line says. */
const CARDS_MAX_FACTS = 6;
/** How many values stand along a card's foot. */
const CARDS_MAX_FOOTER = 4;
const CARDS_IMAGE_KEYS = ['about', 'from', 'whose', 'sort'] as const;

/* A said value — the title, the figure, a line, a fact or the picture — may also be a one-hop label path:
   "dealer_id.name" says who sells the car, and the list's query already reads such a path. The badge, the
   icon and the description stay the row's own. */
const LABEL_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/** A local column: bare, non-empty, never a path. The same rule every card presentation reads. */
function local(value: unknown, key: string, at: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('.'))
    throw new Error(`${at}: "${key}" must name a local column, not a path.`);
  return value.trim();
}

/** A value the card reads off its row, or one hop away through a reference: "price", "vehicle_id.price". */
function said(value: unknown, key: string, at: string): string {
  if (typeof value !== 'string' || !LABEL_PATH.test(value.trim()))
    throw new Error(`${at}: "${key}" must name a column, or a column one reference away like "vehicle_id.price".`);
  return value.trim();
}

function parseImage(raw: unknown, at: string): string | AppCardsImageFrom {
  if (typeof raw === 'string') return said(raw, 'image', at);
  if (!isRecord(raw))
    throw new Error(
      `${at}: "image" must be a column holding an image address, or { from, whose, sort? } naming a file resource (with about, the referenced record's).`,
    );
  allowKeys(raw, CARDS_IMAGE_KEYS, `${at}, image`);
  const about = raw.about === undefined ? undefined : local(raw.about, 'about', `${at}, image`);
  if (typeof raw.from !== 'string' || !raw.from.trim()) throw new Error(`${at}, image: "from" must name a resource whose rows are files.`);
  const whose = local(raw.whose, 'whose', `${at}, image`);
  let sort: string | undefined;
  if (raw.sort !== undefined) {
    if (typeof raw.sort !== 'string' || !/^\s*[A-Za-z_][A-Za-z0-9_]*(\s+(asc|desc))?\s*$/i.test(raw.sort)) {
      throw new Error(`${at}, image: "sort" is one column and an optional direction, like "position" or "added_at desc".`);
    }
    sort = raw.sort.trim().replace(/\s+/g, ' ');
  }
  return { ...(about ? { about } : {}), from: raw.from.trim(), whose, ...(sort ? { sort } : {}) };
}

export function parseFacts(
  raw: unknown,
  at: string,
  key: 'facts' | 'footer' = 'facts',
  max = CARDS_MAX_FACTS,
): Pick<AppCardsList, 'facts' | 'factLabels'> {
  const shape =
    `${at}: "${key}" must be one to ${max} columns or one-hop label paths, said in one line — ` +
    "each a path, or { column, after } to say a word after its value, like { column: 'owners', after: 'owner' }, " +
    "or { column, before } to say it before, like { column: 'born_on', before: 'Born' }.";
  if (!Array.isArray(raw) || !raw.length || raw.length > max) throw new Error(shape);
  const facts: string[] = [];
  const factLabels: Record<string, FactLabel> = {};
  for (const entry of raw) {
    if (typeof entry === 'string' && LABEL_PATH.test(entry.trim())) {
      facts.push(entry.trim());
      continue;
    }
    if (!isRecord(entry) || typeof entry.column !== 'string' || !LABEL_PATH.test(entry.column.trim())) throw new Error(shape);
    allowKeys(entry, ['column', 'before', 'after'], `${at}, ${key}`, {
      label: 'is now "after" (a word after the value) or "before" (a word before it)',
      position: 'is gone: "before" is a word before the value, "after" a word after it',
      subtitle:
        'is the second line of a headline figure (headline(figure, { subtitle })); a fact is one line, so its words go in "before" or "after"',
    });
    const path = entry.column.trim();
    const word = (value: unknown, which: 'before' | 'after') => {
      if (typeof value !== 'string' || !value.trim() || value.trim().length > 40) {
        throw new Error(`${at}: the fact "${path}" has a "${which}" that is not a word of at most 40 characters.`);
      }
      return value.trim();
    };
    if (entry.before !== undefined && entry.after !== undefined)
      throw new Error(`${at}: the fact "${path}" has both "before" and "after"; a fact says its word on one side of the value.`);
    if (entry.before === undefined && entry.after === undefined)
      throw new Error(`${at}: the fact "${path}" says no word; write the path alone, or give it a "before" or an "after".`);
    let label: FactLabel;
    if (entry.before !== undefined) label = { one: word(entry.before, 'before'), position: 'before' };
    else if (isRecord(entry.after)) {
      allowKeys(entry.after, ['one', 'many'], `${at}, facts "${path}" after`);
      label = { one: word(entry.after.one, 'after'), many: word(entry.after.many, 'after') };
    } else {
      /* A word after a count agrees with it ("3 beds"), which factWord says as the
         value is drawn: only a count does. "$18,400 left to pay" is not "left to pays". */
      label = { one: word(entry.after, 'after') };
    }
    facts.push(path);
    Object.defineProperty(factLabels, path, { value: label, enumerable: true, configurable: true, writable: true });
  }
  if (new Set(facts).size !== facts.length) throw new Error(`${at}: "${key}" names a column twice.`);
  return { facts, ...(Object.keys(factLabels).length ? { factLabels } : {}) };
}

/** The cards presentation as written: the shape only, judged against a catalog by cardsProblem. */
export function parseCards(raw: Record<string, unknown>, at: string, primary: string, lines: string[]): AppCardsList {
  const value = raw.value === undefined ? undefined : said(raw.value, 'value', at);
  const was = raw.was === undefined ? undefined : said(raw.was, 'was', at);
  if (was !== undefined && value === undefined) {
    throw new Error(`${at}: "was" needs "value" beside it; name the current figure column too.`);
  }
  const description = raw.description === undefined ? undefined : local(raw.description, 'description', at);
  const badge = raw.badge === undefined ? undefined : local(raw.badge, 'badge', at);
  const icon = raw.icon === undefined ? undefined : local(raw.icon, 'icon', at);
  const image = raw.image === undefined ? undefined : parseImage(raw.image, at);
  const media = raw.media;
  if (media !== undefined && media !== 'cover' && media !== 'avatar' && media !== 'icon') {
    throw new Error(`${at}: "media" must be "cover", "avatar" or "icon".`);
  }
  /* An icon tile is the card's lead in place of a picture: the mark its icon column's rule gives each value. */
  if (media === 'icon' && icon === undefined)
    throw new Error(`${at}: "media: 'icon'" leads the card with its "icon" column's mark; name the column, like icon: 'kind'.`);
  if (media === 'icon' && image !== undefined)
    throw new Error(`${at}: "media: 'icon'" leads the card with an icon tile, and "image" with a picture; a card has one lead.`);
  const facts = raw.facts === undefined ? undefined : parseFacts(raw.facts, at);
  /* The foot's values, written as facts are; their words kept with the facts', so a value is said in one place. */
  const foot = raw.footer === undefined ? undefined : parseFacts(raw.footer, at, 'footer', CARDS_MAX_FOOTER);
  const twice = foot?.facts?.find((path) => facts?.facts?.includes(path));
  if (twice) throw new Error(`${at}: "${twice}" is in "facts" and in "footer"; a card says a value once.`);
  const factLabels = facts?.factLabels || foot?.factLabels ? { ...facts?.factLabels, ...foot?.factLabels } : undefined;
  return {
    kind: 'cards',
    primary,
    ...(description ? { description } : {}),
    ...(value ? { value } : {}),
    ...(was ? { was } : {}),
    ...(badge ? { badge } : {}),
    ...(icon ? { icon } : {}),
    ...(lines.length ? { lines } : {}),
    ...(facts?.facts ? { facts: facts.facts } : {}),
    ...(foot?.facts ? { footer: foot.facts } : {}),
    ...(factLabels ? { factLabels } : {}),
    ...(image === undefined ? {} : { image }),
    ...(media === 'cover' || media === 'avatar' || media === 'icon' ? { media } : {}),
  };
}
