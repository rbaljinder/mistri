/**
 * Display rule parsing for App resource blocks (`resources.<name>.display`):
 * formats, currencies, units, bars, avatars, value/lead icons, series colors,
 * masks, rich-text mentions/images, ratings, rings, sliders, and faces.
 */
import { dateComparison } from '@mistriwork/engine/shared/queryDates.js';
import { isComponentDecl, parseComponentDecl } from '@mistriwork/engine/shared/appComponents.js';
import { DISPLAY_TONES } from '@mistriwork/engine/shared/model.js';
import { parseIcon, type AppIconName } from '@mistriwork/engine/shared/appIcons.js';
import { mentionLabelColumns } from '@mistriwork/engine/shared/mentionLabel.js';
import { unknownKey } from '@mistriwork/engine/shared/suggest.js';
import { DISPLAY_FORMATS, type AppAvatarPhoto, type AppDisplayRule, type SeriesColor } from './appModel.js';

/** The faces a value may be set in: the look's data face, the interface face, the code face (a theme's words for them). */
const DISPLAY_FACES = ['data', 'ui', 'code'];

/** How one column's values dress. */
export function parseDisplayRule(value: unknown, at: string): AppDisplayRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${at} is not an object.`);
  }
  /* A value renderer stands where a rule does: `display: { hours: hoursBar }`
     is `{ component: hoursBar }`, drawn by the author's module in an App. */
  if (isComponentDecl(value)) return { component: parseComponentDecl(value, at, 'value') };
  const r = value as Record<string, unknown>;
  /* One object per column, one key per concern: the figure's `format`
     (with its `currency` and `unit`), the words (`values`), the colour
     (`tone`), the mark (`icons`), a `bar`, a disc (`avatar`), a mask. */
  const takes = [
    'format',
    'currency',
    'minor',
    'whole',
    'round',
    'compact',
    'unit',
    'unitPosition',
    'tone',
    'bar',
    'avatar',
    'icons',
    'values',
    'subtitle',
    'component',
    'masked',
    'mentions',
    'images',
    'colors',
    'icon',
    'outOf',
    'ring',
    'slider',
    'scan',
    'signature',
    'face',
    'timezone',
    'seconds',
    'zero',
    'copy',
    'empty',
  ];
  for (const k of Object.keys(r)) {
    if (!takes.includes(k)) throw new Error(`${at} ${unknownKey(k, takes)}.`);
  }
  if (r.format !== undefined && !DISPLAY_FORMATS.includes(r.format as never)) {
    throw new Error(`${at} has a "format" of "${String(r.format)}". Use ${DISPLAY_FORMATS.join(', ')}.`);
  }
  const masked = r.masked === undefined ? undefined : parseMasked(r.masked, at);
  /* A value masked whole is a placeholder and nothing else: there is no figure, word or mark to dress. */
  if (masked === true) {
    const dressing = Object.keys(r).filter((key) => key !== 'masked' && key !== 'subtitle');
    if (dressing.length)
      throw new Error(
        `${at} has "masked: true", which draws a placeholder instead of the value; it takes no ${dressing.map((key) => `"${key}"`).join(', ')}.`,
      );
  }
  /* What a missing value means, said where the dash would stand: "Open" for a row not yet resolved, "Never". */
  if (r.empty !== undefined && (typeof r.empty !== 'string' || !r.empty.trim() || r.empty.trim().length > 40)) {
    throw new Error(`${at} has an "empty" that is not a word of at most 40 characters, like "Never" or "Open".`);
  }
  /* A value a reader copies to use elsewhere — a tracking number, an account number — takes a copy button beside it.
     A signature is a picture, not text to paste. */
  if (r.copy !== undefined) {
    if (r.copy !== true) throw new Error(`${at} has a "copy" that is not true; a value with a copy button says copy: true.`);
    if (r.signature !== undefined) throw new Error(`${at} has "copy" beside "signature": a signature is a picture, not text to copy.`);
  }
  /* A unit is said after (or before with unitPosition: 'prefix') a figure, so it belongs to the formats that make one. */
  if (r.unit !== undefined) {
    if (typeof r.unit !== 'string' || !r.unit.trim() || r.unit.trim().length > 12 || /[\n<>]/.test(r.unit)) {
      throw new Error(`${at} has a "unit" that is not a short word of at most 12 characters, like "mi" or "/mo".`);
    }
    // With no format the column's number is the figure (a text value stays itself); another format makes no figure to follow.
    if (r.format !== undefined && r.format !== 'number' && r.format !== 'money')
      throw new Error(`${at} has "unit", which a number says after the figure: format "number", "money", or none on a numeric column.`);
  }
  if (r.unitPosition !== undefined) {
    if (r.unitPosition !== 'prefix' && r.unitPosition !== 'suffix') {
      throw new Error(`${at} has a "unitPosition" of "${String(r.unitPosition)}". Use "prefix" or "suffix".`);
    }
    if (r.unit === undefined) {
      throw new Error(`${at} has "unitPosition" without "unit". Declare "unit" beside it.`);
    }
  }
  /* A list of items is a text of lines: nothing about it is a number, a tone or a bar. */
  if (r.format === 'items' && ['currency', 'tone', 'bar', 'avatar', 'icons'].some((key) => r[key] !== undefined)) {
    throw new Error(`${at} has format "items", a text of one item per line; it takes no currency, tone, bar, avatar or icons.`);
  }
  /* A list of people is drawn as their discs: no figure, word, colour or mark of its own. */
  if (
    r.format === 'avatars' &&
    ['currency', 'unit', 'tone', 'bar', 'avatar', 'icons', 'values', 'colors', 'icon'].some((key) => r[key] !== undefined)
  ) {
    throw new Error(
      `${at} has format "avatars", a list of people drawn as their discs; it takes no currency, unit, tone, bar, avatar, icons, values, colors or icon.`,
    );
  }
  // Renamed before 1.0: the interface face is `ui`, as the theme says it (`fonts.ui`, a type role's `face: 'ui'`).
  if (r.face === 'sans') throw new Error(`${at} has a "face" of "sans", which is now "ui": the interface's reading face.`);
  if (r.face !== undefined && !DISPLAY_FACES.includes(r.face as never))
    throw new Error(`${at} has a "face" of "${String(r.face)}". Use ${DISPLAY_FACES.join(', ')}.`);
  /* A component draws the value in its own markup and face, and the platform's drawing it falls back on is not wrapped
     in one: a face beside it would apply to the fallback alone, so it is refused rather than half obeyed. */
  if (r.face !== undefined && r.component !== undefined)
    throw new Error(`${at} has "face", which a component sets itself; set the face in the component, or drop "component".`);
  const own = parseOwnDrawing(r, at);
  const colors = r.colors === undefined ? undefined : parseSeriesColors(r.colors, at);
  if (
    colors &&
    (r.bar !== undefined || ['money', 'percent', 'number', 'duration', 'relative', 'items', 'richText'].includes(r.format as string))
  )
    throw new Error(`${at} has "colors", which give a category's words their colors; a figure, a date or a text takes none.`);
  const icon = r.icon === undefined ? undefined : parseLeadIcon(r.icon, at);
  /* Formatted text is its own drawing: no figure, word, colour or mark dresses it. */
  if (
    r.format === 'richText' &&
    ['currency', 'unit', 'tone', 'bar', 'avatar', 'icons', 'values', 'masked'].some((key) => r[key] !== undefined)
  ) {
    throw new Error(`${at} has format "richText", formatted text; it takes no currency, unit, tone, bar, avatar, icons, values or mask.`);
  }
  if ((r.mentions !== undefined || r.images !== undefined) && r.format !== 'richText')
    throw new Error(`${at} has "${r.mentions !== undefined ? 'mentions' : 'images'}", which only format "richText" carries.`);
  let mentions: AppDisplayRule['mentions'];
  if (r.mentions !== undefined) {
    const m = r.mentions as Record<string, unknown>;
    const ident = (v: unknown) => typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/.test(v);
    const shaped = (v: unknown, keys: string[]): v is Record<string, unknown> =>
      Boolean(v) &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      Object.keys(v as object).every((k) => keys.includes(k)) &&
      ident((v as Record<string, unknown>).from) &&
      ident((v as Record<string, unknown>).by) &&
      ((v as Record<string, unknown>).through === undefined || ident((v as Record<string, unknown>).through)) &&
      ((v as Record<string, unknown>).labelColumn === undefined || typeof (v as Record<string, unknown>).labelColumn === 'string');
    for (const said of [m, m?.groups as Record<string, unknown> | undefined])
      if (said && typeof said === 'object' && Object.hasOwn(said, 'label'))
        throw new Error(`${at} has "mentions" with "label", which is now "labelColumn": the column a person is shown by.`);
    if (!shaped(m, ['from', 'by', 'labelColumn', 'groups']))
      throw new Error(
        `${at} has "mentions" that is not { from, by, labelColumn?, groups? }: the resource of people, its handle column, ` +
          `the column shown or a template of them ('{first_name} {last_name}').`,
      );
    /* The label is a column or a record label template of the people's own columns (mentionLabel.ts). */
    for (const [where, label] of [
      ['mentions.labelColumn', m.labelColumn],
      ['mentions.groups.labelColumn', (m.groups as Record<string, unknown> | undefined)?.labelColumn],
    ] as const) {
      if (typeof label !== 'string') continue;
      const read = mentionLabelColumns(label);
      if ('problem' in read) throw new Error(`${at} has "${where}": ${read.problem}`);
      const bad = read.columns.find((column) => !ident(column));
      if (bad !== undefined) throw new Error(`${at} has "${where}" "${label}", and "${bad}" is not a column name.`);
    }
    if (m.groups !== undefined && !shaped(m.groups, ['from', 'by', 'labelColumn', 'through']))
      throw new Error(
        `${at} has "mentions.groups" that is not { from, by, labelColumn?, through? }: the resource of teams, its handle column, the column shown, ` +
          'and the resource of link rows that puts a person in a team (absent: the people resource references the team).',
      );
    const g = m.groups as Record<string, string> | undefined;
    mentions = {
      from: m.from as string,
      by: m.by as string,
      ...(m.labelColumn === undefined ? {} : { labelColumn: m.labelColumn as string }),
      ...(g
        ? {
            groups: {
              from: g.from,
              by: g.by,
              ...(g.labelColumn === undefined ? {} : { labelColumn: g.labelColumn }),
              ...(g.through === undefined ? {} : { through: g.through }),
            },
          }
        : {}),
    };
  }
  if (r.images !== undefined && (typeof r.images !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.]{0,127}$/.test(r.images)))
    throw new Error(`${at} has "images" that is not the name of a resource whose rows are files.`);
  /* A currency is a code, or the column each row keeps its own in: `currency: { column: 'currency_code' }`. */
  let currencyColumn: string | undefined;
  if (r.currency !== undefined) {
    const c = r.currency as Record<string, unknown>;
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      if (Object.keys(c).some((key) => key !== 'column') || typeof c.column !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.column))
        throw new Error(`${at} has a "currency" object that is not { column: '<a column of this resource holding the code>' }.`);
      currencyColumn = c.column;
    } else if (typeof r.currency !== 'string' || !/^[A-Za-z]{3}$/.test(r.currency)) {
      throw new Error(`${at} has a "currency" that is not a three-letter code like "USD", or { column: 'currency_code' }.`);
    }
    if (r.format !== 'money') throw new Error(`${at} has "currency", which only format "money" carries.`);
  }
  /* Minor units are money's: a count of cents is a figure only once it is said in its currency. */
  if (r.minor !== undefined) {
    if (r.minor !== true) throw new Error(`${at} has a "minor" that is not true; a money column of whole minor units says minor: true.`);
    if (r.format !== 'money')
      throw new Error(`${at} has "minor", which only format "money" carries: minor units are { format: 'money', minor: true }.`);
  }
  /* Whole is money's too: a listing price that has no cents is said without them, and never hides the ones it has. */
  if (r.whole !== undefined) {
    if (r.whole !== true) throw new Error(`${at} has a "whole" that is not true; money said without whole-amount cents says whole: true.`);
    if (r.format !== 'money') throw new Error(`${at} has "whole", which only format "money" carries: { format: 'money', whole: true }.`);
  }
  /* Round is for estimates (like a monthly figure): rounds to whole major units even when cents are non-zero. */
  if (r.round !== undefined) {
    if (r.round !== true) throw new Error(`${at} has a "round" that is not true; money rounded to whole units says round: true.`);
    if (r.format !== 'money') throw new Error(`${at} has "round", which only format "money" carries: { format: 'money', round: true }.`);
  }
  /* Compact formats large money or number figures (100K+) as "$48.2B" / "1.4M" while keeping exact value in tooltips. */
  if (r.compact !== undefined) {
    if (r.compact !== true) throw new Error(`${at} has a "compact" that is not true; compact figures say compact: true.`);
    if (r.format !== 'money' && r.format !== 'number')
      throw new Error(`${at} has "compact", which only format "money" or "number" carries: { format: 'money', compact: true }.`);
  }
  /* The bar's scale is its value: `bar: true` for a percent, which fills
     against 100, and `bar: 5` for any other number, filled against 5. */
  let max: number | undefined;
  if (r.bar !== undefined) {
    if (r.bar !== true && (typeof r.bar !== 'number' || !Number.isFinite(r.bar) || r.bar <= 0)) {
      throw new Error(`${at} has a "bar" that is not true (a percent, against 100) or the number that fills it, like bar: 5.`);
    }
    if (r.format === 'relative') throw new Error(`${at} has "bar" beside format "relative"; a date has no bar.`);
    if (r.bar === true && r.format !== 'percent')
      throw new Error(
        `${at} has "bar: true" with no scale: format "percent" draws against 100; for any other number, say the value that fills it — bar: 5.`,
      );
    if (typeof r.bar === 'number') {
      if (r.format === 'percent')
        throw new Error(`${at} has "bar: ${r.bar}" beside format "percent", which draws against 100; say bar: true.`);
      max = r.bar;
    }
  }
  const avatar =
    r.avatar === undefined || typeof r.avatar === 'boolean' ? (r.avatar as boolean | undefined) : parseAvatarPhoto(r.avatar, at);
  const icons = r.icons === undefined ? undefined : parseValueIcons(r.icons, at);
  /* A mark and a disc both lead the value; one value is not a person and a status at once. */
  if (icons && avatar) throw new Error(`${at} has "avatar" and "icons": a value leads with a person's disc or a mark, not both.`);
  if (icons && (r.bar !== undefined || r.format === 'money' || r.format === 'percent' || r.format === 'duration')) {
    throw new Error(`${at} has "icons", which mark a vocabulary's words; a figure (a bar, money, a percent, a duration) takes none.`);
  }
  /* Words for stored values: a figure is said by its format, so a word
     belongs to a vocabulary. A `tone` says every value of one as words; a
     `values` map says these in the author's words and every other one as
     words too, so a vocabulary never reads half in words and half in codes. */
  if (r.values !== undefined) {
    if (!r.values || typeof r.values !== 'object' || Array.isArray(r.values) || !Object.keys(r.values).length) {
      throw new Error(`${at} has "values" that are not an object of stored value → word, like { PUB: 'Published' }.`);
    }
    for (const [v, word] of Object.entries(r.values)) {
      if (typeof word !== 'string' || !word.trim() || word.trim().length > 80)
        throw new Error(`${at} gives "${v}" a word in "values" that is not text of at most 80 characters.`);
    }
  }
  if (
    r.values !== undefined &&
    (r.bar !== undefined || ['money', 'percent', 'number', 'duration', 'relative', 'items'].includes(r.format as string))
  ) {
    throw new Error(`${at} has "values", which say a vocabulary's words; a figure, a date or a list of items takes none.`);
  }
  if (r.subtitle !== undefined && (typeof r.subtitle !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.subtitle))) {
    throw new Error(`${at} has a "subtitle" that is not one of the resource's own columns.`);
  }
  if (r.tone !== undefined) {
    if (!r.tone || typeof r.tone !== 'object' || Array.isArray(r.tone)) {
      throw new Error(`${at} has a "tone" that is not an object of value → tone.`);
    }
    for (const [v, t] of Object.entries(r.tone)) {
      if (!DISPLAY_TONES.includes(t as never)) {
        throw new Error(`${at} gives "${v}" the tone "${String(t)}". Use ${DISPLAY_TONES.join(', ')}.`);
      }
      /* A key that starts like a comparison must BE one: ">= 90" is a
         threshold, ">= high" is a typo pretending to be a value. A date column's comparison takes the phrases a
         list's conditions do ("< today", "<= next 7 days"), read by the same parser (queryDates.ts). */
      if (/^[<>]/.test(v) && !/^(>=|<=|>|<)\s*-?\d+(\.\d+)?$/.test(v) && !dateComparison(v)) {
        throw new Error(
          `${at} has a tone key "${v}" that is not a comparison like ">= 90" or a date comparison like "< today" or ` +
            `"<= next 7 days" (a day, week, month, quarter or year phrase; not hours or minutes).`,
        );
      }
    }
  }
  return {
    ...(r.format === undefined ? {} : { format: r.format as AppDisplayRule['format'] }),
    ...(r.currency === undefined || currencyColumn ? {} : { currency: (r.currency as string).toUpperCase() }),
    ...(currencyColumn ? { currencyColumn } : {}),
    ...(r.minor === true ? { minor: true as const } : {}),
    ...(r.whole === true ? { whole: true as const } : {}),
    ...(r.round === true ? { round: true as const } : {}),
    ...(r.compact === true ? { compact: true as const } : {}),
    ...(r.unit === undefined ? {} : { unit: (r.unit as string).trim() }),
    ...(r.unitPosition === undefined ? {} : { unitPosition: r.unitPosition as 'prefix' | 'suffix' }),
    ...(r.tone === undefined ? {} : { tone: r.tone as AppDisplayRule['tone'] }),
    ...(r.bar === undefined ? {} : { bar: true }),
    ...(max === undefined ? {} : { max }),
    ...(avatar === true ? { avatar: true as const } : avatar && typeof avatar === 'object' ? { avatar } : {}),
    ...(icons ? { icons } : {}),
    ...(r.values === undefined
      ? {}
      : { values: Object.fromEntries(Object.entries(r.values as Record<string, string>).map(([v, word]) => [v, word.trim()])) }),
    /* A tone keyed by stored values is a vocabulary: said as words without a
       second declaration. A threshold tone (">= 90") colours a figure, and a
       figure is said by its format. */
    ...(r.values !== undefined ||
    (r.tone !== undefined &&
      r.format === undefined &&
      r.bar === undefined &&
      !Object.keys(r.tone as object).some((key) => /^[<>]/.test(key)))
      ? { humanize: true as const }
      : {}),
    ...(r.subtitle === undefined ? {} : { subtitle: r.subtitle as string }),
    ...(colors ? { colors } : {}),
    ...(icon ? { icon } : {}),
    ...(r.component === undefined ? {} : { component: parseComponentDecl(r.component, `${at}, "component"`, 'value') }),
    ...(masked ? { masked } : {}),
    ...(mentions ? { mentions } : {}),
    ...(r.images === undefined ? {} : { images: r.images as string }),
    ...(r.face === undefined ? {} : { face: r.face as AppDisplayRule['face'] }),
    ...(r.copy === true ? { copy: true as const } : {}),
    ...(r.empty === undefined ? {} : { empty: (r.empty as string).trim() }),
    ...own,
  };
}

/* The formats that draw a value as a thing of its own — stars, a swatch, a day, a moment, a clock time, a month, a year, a tree, a
   code, an address on its lines — and the two figures' extras, a ring and a slider. Each is its own drawing: nothing else dresses it. */
const OWN_DRAWINGS = ['rating', 'color', 'date', 'datetime', 'time', 'month', 'year', 'json', 'qr', 'address'];
const DRESSINGS = ['currency', 'unit', 'tone', 'bar', 'avatar', 'icons', 'values', 'colors', 'icon'];

function parseOwnDrawing(
  r: Record<string, unknown>,
  at: string,
): Pick<AppDisplayRule, 'outOf' | 'ring' | 'slider' | 'scan' | 'signature' | 'timezone'> {
  const format = r.format as string | undefined;
  if (format && OWN_DRAWINGS.includes(format)) {
    const extra = DRESSINGS.filter(
      (key) => r[key] !== undefined && !(key === 'tone' && (format === 'rating' || format === 'date' || format === 'datetime')),
    );
    if (extra.length)
      throw new Error(
        `${at} has format "${format}", which draws the value its own way; it takes no ${extra.map((key) => `"${key}"`).join(', ')}.`,
      );
    /* A day or a moment has no words to colour: its tone says when, so every key is a date comparison. */
    if ((format === 'date' || format === 'datetime') && r.tone && typeof r.tone === 'object' && !Array.isArray(r.tone)) {
      const junk = Object.keys(r.tone).find((key) => !/^[<>]/.test(key) && !dateComparison(key)); // a comparison's typo is judged below
      if (junk !== undefined)
        throw new Error(
          `${at} has format "${format}" and a tone key "${junk}" that is not a date comparison like "< today" or "<= next 7 days".`,
        );
    }
  }
  const out: Pick<AppDisplayRule, 'outOf' | 'ring' | 'slider' | 'scan' | 'signature' | 'timezone' | 'seconds' | 'zero'> = {};
  /* Two inputs of their own for a plain column: a code read by the camera into a text, and a signature drawn and
     kept as a picture in a file resource the column points at. Each is the whole of how the value is entered, so
     neither takes a format or a dressing. */
  for (const key of ['scan', 'signature'] as const) {
    if (r[key] === undefined) continue;
    if (r[key] !== true) throw new Error(`${at} has a "${key}" that is not true.`);
    const dressed = ['format', ...DRESSINGS, 'slider'].filter((other) => r[other] !== undefined);
    if (dressed.length)
      throw new Error(
        `${at} has "${key}", ${key === 'scan' ? "a text's camera input" : 'a signature pad'}; it takes no ${dressed.map((other) => `"${other}"`).join(', ')}.`,
      );
    out[key] = true;
  }
  if (out.scan && out.signature) throw new Error(`${at} has "scan" and "signature": a column is entered one way.`);
  /* The zone a moment is said in, where it is not the App's: a statement's office, a log's server. */
  if (r.timezone !== undefined) {
    if (format !== 'date' && format !== 'datetime')
      throw new Error(`${at} has "timezone", the zone a moment is said in: add format: 'datetime' (or 'date').`);
    let known = false;
    try {
      known = typeof r.timezone === 'string' && Boolean(new Intl.DateTimeFormat('en-US', { timeZone: r.timezone }));
    } catch {
      known = false;
    }
    if (!known) throw new Error(`${at} has a "timezone" of ${JSON.stringify(r.timezone)}, which is no IANA zone, like "America/New_York".`);
    out.timezone = r.timezone as string;
  }
  if (r.seconds !== undefined) {
    if (format !== 'datetime') throw new Error(`${at} has "seconds", which applies to format: 'datetime'.`);
    if (typeof r.seconds !== 'boolean') throw new Error(`${at} has a "seconds" that is not true or false.`);
    out.seconds = r.seconds;
  }
  if (r.zero !== undefined) {
    if (r.zero !== 'blank' && r.zero !== 'text') throw new Error(`${at} has a "zero" of ${JSON.stringify(r.zero)}. Use "blank" or "text".`);
    out.zero = r.zero;
  }
  if (r.outOf !== undefined) {
    if (format !== 'rating') throw new Error(`${at} has "outOf", the stars of a rating: add format: 'rating'.`);
    if (typeof r.outOf !== 'number' || !Number.isInteger(r.outOf) || r.outOf < 3 || r.outOf > 10)
      throw new Error(`${at} has an "outOf" that is not a whole number of stars from 3 to 10.`);
    out.outOf = r.outOf;
  }
  if (r.ring !== undefined) {
    if (r.ring !== true) throw new Error(`${at} has a "ring" that is not true.`);
    if (format !== 'percent') throw new Error(`${at} has "ring", a percent's circle: add format: 'percent'.`);
    if (r.bar !== undefined) throw new Error(`${at} has "ring" and "bar": a percent is drawn as one or the other.`);
    out.ring = true;
  }
  if (r.slider !== undefined) {
    const s = r.slider as Record<string, unknown>;
    const shape = `${at} has a "slider" that is not { min, max, step? }: the numbers its range runs between, like { min: 0, max: 10 }.`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(shape);
    for (const k of Object.keys(s))
      if (!['min', 'max', 'step'].includes(k)) throw new Error(`${at}, "slider" ${unknownKey(k, ['min', 'max', 'step'])}.`);
    const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    if (!finite(s.min) || !finite(s.max) || (s.max as number) <= (s.min as number)) throw new Error(shape);
    if (s.step !== undefined && (!finite(s.step) || (s.step as number) <= 0 || (s.step as number) > (s.max as number) - (s.min as number)))
      throw new Error(`${at} has a "slider" "step" that is not a positive number inside its range.`);
    if (format !== undefined && format !== 'number' && format !== 'percent' && format !== 'money')
      throw new Error(`${at} has "slider", which moves a number: its format is "number", "percent", "money" or none.`);
    out.slider = { min: s.min as number, max: s.max as number, ...(s.step === undefined ? {} : { step: s.step as number }) };
  }
  return out;
}

/* The prefix is compared in the statement that names a record (viewLabels.ts)
   as well as in the browser, so it is held to what a quoted literal carries
   alike on every engine — printable, no backslash — and written into a served
   record-name template, whose braces and bar it cannot hold. */
function parseMasked(raw: unknown, at: string): true | { prefix: string } {
  if (raw === true) return true;
  const shape = `${at} has a "masked" that is not true (every value) or { prefix }, a short text the masked values start with, like { prefix: 'ENC:' }.`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(shape);
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'prefix') throw new Error(`${at}, "masked" ${unknownKey(k, ['prefix'])}.`);
  if (
    typeof o.prefix !== 'string' ||
    !o.prefix ||
    o.prefix.length > 16 ||
    /[\\{}|]/.test(o.prefix) ||
    [...o.prefix].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  )
    throw new Error(shape);
  return { prefix: o.prefix };
}

/** An avatar's photo: `{ from: 'member_avatar', whose: 'member_id', sort? }`, checked against the catalog at startup (app.ts). */
function parseAvatarPhoto(raw: unknown, at: string): AppAvatarPhoto {
  const here = `${at}, "avatar"`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${at} has an "avatar" that is not true, false or { from, whose } naming a file resource of photos.`);
  }
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!['from', 'whose', 'sort'].includes(k)) throw new Error(`${here} ${unknownKey(k, ['from', 'whose', 'sort'])}.`);
  if (typeof o.from !== 'string' || !o.from.trim())
    throw new Error(`${here} needs "from": a resource whose rows are files, like "member_avatar".`);
  if (typeof o.whose !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.whose.trim())) {
    throw new Error(`${here} needs "whose": the column of "${o.from}" that names the record, like "member_id".`);
  }
  if (o.sort !== undefined && (typeof o.sort !== 'string' || !/^\s*[A-Za-z_][A-Za-z0-9_]*(\s+(asc|desc))?\s*$/i.test(o.sort))) {
    throw new Error(`${here}: "sort" is one column and an optional direction, like "position" or "added_at desc".`);
  }
  return {
    from: o.from.trim(),
    whose: o.whose.trim(),
    ...(typeof o.sort === 'string' ? { sort: o.sort.trim().replace(/\s+/g, ' ') } : {}),
  };
}

/** A category's colors: value → one of the theme's eight chart colors, by place. */
function parseSeriesColors(raw: unknown, at: string): Record<string, SeriesColor> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length)
    throw new Error(`${at} has "colors" that are not an object of value → chart color 1 to 8, like { design: 1, research: 3 }.`);
  const out: Record<string, SeriesColor> = {};
  for (const [value, color] of Object.entries(raw as Record<string, unknown>)) {
    if (!value.trim()) throw new Error(`${at} has "colors" with a blank value.`);
    if (typeof color !== 'number' || !Number.isInteger(color) || color < 1 || color > 8)
      throw new Error(`${at} gives "${value}" the color ${JSON.stringify(color)}: a color is one of the theme's chart colors, 1 to 8.`);
    out[value] = color as SeriesColor;
  }
  return out;
}

/** The mark in a tinted square before a value: an App icon, or `{ mark, toneOf }` tinted by another column's tone. */
function parseLeadIcon(raw: unknown, at: string): { mark: AppIconName; toneOf?: string } {
  if (typeof raw === 'string') return { mark: parseIcon(raw, `${at}, "icon"`) };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${at} has an "icon" that is not an App icon or { mark, toneOf }, like { mark: 'robot', toneOf: 'status' }.`);
  const o = raw as Record<string, unknown>;
  /* `toneOf` names a column; `tone` is a display rule's value → tone map everywhere else. */
  if (o.tone !== undefined) throw new Error(`${at}, "icon" has "tone", which is now "toneOf": the column whose tone tints the mark.`);
  for (const k of Object.keys(o))
    if (k !== 'mark' && k !== 'toneOf') throw new Error(`${at}, "icon" ${unknownKey(k, ['mark', 'toneOf'])}.`);
  if (o.toneOf !== undefined && (typeof o.toneOf !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.toneOf)))
    throw new Error(`${at} has an "icon" whose "toneOf" is not one of the resource's own columns.`);
  return { mark: parseIcon(o.mark, `${at}, "icon", "mark"`), ...(o.toneOf === undefined ? {} : { toneOf: o.toneOf as string }) };
}

function parseValueIcons(raw: unknown, at: string): Record<string, AppIconName> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) {
    throw new Error(`${at} has "icons" that are not an object of value → App icon, like { high: 'cell-signal-high' }.`);
  }
  const out: Record<string, AppIconName> = {};
  for (const [value, icon] of Object.entries(raw as Record<string, unknown>)) {
    if (!value.trim()) throw new Error(`${at} has "icons" with a blank value.`);
    out[value] = parseIcon(icon, `${at}, "icons", "${value}"`);
  }
  return out;
}
