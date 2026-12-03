/**
 * Grid cell rendering, tag-chip overflow fitting, and cell-formatting helpers
 * extracted from `Grid.tsx`.
 */
import { cloneElement, isValidElement, memo, useLayoutEffect, useRef, type ReactNode } from 'react';
import { emptyWord } from '../core.js';
import { labelColumn as namingColumn, labelPath as namingPath } from '@mistriwork/engine/shared/schema.js';
import type { ColumnMeta, DatabaseSchema, TableMeta } from '@mistriwork/engine/shared/schema.js';
import { dressFor, maskedText, ruleSays, type DisplayRule } from './valueModel.js';
import { LeadMark } from './Dressed.js';
import { formatDate, formatDateTime, formatNumber, sayNearDay } from '../locale.js';
import { AvatarText, Dressed } from './Value.js';
import { ValueSlot } from './valueRenderers.js';
import { tagsThatFit } from './gridSizing.js';
import { JsonPreview } from './JsonPreview.js';
import { jsonValueOf } from './jsonModel.js';
import { vocabularyWord } from '@mistriwork/engine/shared/model.js';
import type { CellDraw } from './gridCellModel.js';
import { LABEL_SEGMENT, parseLabelTemplate } from '@mistriwork/engine/shared/recordLabel.js';
import { say } from '../copy/lists/components/GridCell.js';
import { TAGS_TYPE, tagChips } from '@mistriwork/engine/shared/tagLists.js';
import { shellBody } from '../shellHost.js';

/* How many of a record's tags a list's cell draws before it says how many more. */
const TAGS_SHOWN = 3;
/** The most a single grid cell will put in the DOM. Well past what 30rem shows. */
const CELL_MAX = 300;

export type Row = Record<string, unknown>;

export interface Plan {
  align: string;
  kind: string;
  mono: boolean;
  /** A text column of keys, references or codes: the data face stays for it in an App, where other short text is read. */
  idLike?: boolean;
  decimals?: number;
  group?: boolean;
  showTime?: boolean;
}

type CellEditorFn = (row: Row, column: string, draw: CellDraw, label?: unknown) => ReactNode | undefined;
type CellAdornerFn = (row: Row, column: string) => ReactNode | undefined;

function clampCell(raw: string): { text: string; title?: string } {
  /* Not clamped, the cell has nothing to add on hover unless its column clips
     it, which onMouseOver decides from the cell's own overflow: a title on
     every value past 40 characters repeated a name the reader could read, in a
     native tooltip drawn over whatever sat under it. */
  if (raw.length <= CELL_MAX) return { text: raw };
  const more = raw.length - CELL_MAX;
  return {
    text: `${raw.slice(0, CELL_MAX)}…`,
    title: say('moreCharactersOpenTheRow', { count: more }),
  };
}

/** The words a plain cell draws for a value, which the grid sizes a column by and a folded detail line tests its head
    against: a reference's label, a display rule's own words, a number as formatted, else the raw value. */
export function drawnWords(display: DisplayRule | null, plan: Plan, value: unknown, label?: unknown): unknown {
  if (label !== null && label !== undefined && String(label) !== '') return label;
  const dress = dressFor(display, value);
  if (!dress && plan.kind === 'number' && value != null) return numberShown(value, plan) ?? value;
  /* A date is drawn as the cell says it ("Aug 22, 2026", in the data face), not as it is stored ("2026-08-22"):
     a column sized by the stored form was cut to "Aug 22, 20…" once the data face ran wider than the sans. */
  if (!dress && plan.kind === 'date' && value != null) {
    const raw = String(value);
    const dateOnly = !plan.showTime && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim());
    const near = !dateOnly && shellBody().classList.contains('app-mode') ? sayNearDay(raw, Boolean(plan.showTime)) : null;
    return near?.text ?? (plan.showTime ? formatDateTime(raw) : formatDate(raw));
  }
  return (dress?.kind === 'tone' || dress?.kind === 'word' || dress?.kind === 'mark' ? dress.label : dress?.text) ?? value;
}

/**
 * The column a list names its rows by, among those it draws: the App's record name where it says one, else the
 * table's label, else the first column of words. The App's name comes first: a field report's tickets, named by their
 * title, were cut to fifteen characters beside a wide `number` column, which the schema alone calls the name.
 */
export function rowNameColumn(
  named: { schema: DatabaseSchema; table: TableMeta; authored: string | false | undefined } | undefined,
  asked: readonly string[],
  words: (name: string) => boolean,
): string | undefined {
  const naming = !named
    ? undefined
    : named.authored === undefined && !named.table.labelTemplate
      ? namingColumn(named.table)
      : namingPath(named.schema, named.table, named.authored);
  if (naming === LABEL_SEGMENT) {
    /* A name the catalog computes is the `$label` the grid is handed, where it asks for it; where it does not, the
       template's own first column, which is what the name leads with. Neither: the first column of words, as before. */
    const parsed = named?.table.labelTemplate ? parseLabelTemplate(named.table.labelTemplate) : undefined;
    const first = parsed && 'paths' in parsed ? parsed.paths.find((path) => asked.includes(path)) : undefined;
    return asked.includes(LABEL_SEGMENT) ? LABEL_SEGMENT : (first ?? asked.find(words));
  }
  return naming && asked.includes(naming) ? naming : asked.find(words);
}

/** A row's folded columns, each drawn as its own cell would draw it, for the detail line under the row's name. */
export function foldedOf(more: NonNullable<CellColumn['more']>, record: Row): { name: string; head: string; body: ReactNode }[] {
  /* Empty says nothing, and a yes-or-no says its head where it is yes ("Listed online") and nothing where it is no. */
  const yes = (value: unknown) => value === true || value === 1 || value === '1' || value === 't' || value === 'true';
  return more
    .filter((column) => record[column.name] !== null && record[column.name] !== undefined && record[column.name] !== '')
    .filter((column) => column.plan.kind !== 'boolean' || yes(record[column.name]))
    .map((column) => {
      if (column.plan.kind === 'boolean') return { name: column.name, head: column.head, body: null };
      const td = CellBody({
        meta: column.meta,
        plan: column.plan,
        value: record[column.name],
        label: column.label ? record[column.label] : undefined,
        display: column.display,
        pin: undefined,
        edge: false,
      });
      /* A value that already says its head ("Cycle 19" under Cycle) is not told it twice: tested against the words
         the cell draws, which a display rule or a reference's label may set apart from the stored value. */
      const said = String(
        drawnWords(
          column.display as DisplayRule | null,
          column.plan,
          record[column.name],
          column.label ? record[column.label] : undefined,
        ) ?? '',
      ).toLowerCase();
      return {
        name: column.name,
        head: said.startsWith(column.head.toLowerCase()) ? '' : column.head,
        body: isValidElement<{ children?: ReactNode }>(td) ? td.props.children : null,
      };
    });
}

/** A cell, and under it the second line its column's display rule names.
    Memoized, as its row is: every prop is a value or a per-column object
    the grid keeps (`useKeptColumns`), so an unchanged cell is not redrawn.
    An editable cell is handed the grid's one `editCell` and its row, not a
    closure made per paint, for the same reason. */
export const Cell = memo(function Cell({
  sub,
  more,
  editCell,
  adornCell,
  record,
  name,
  lead,
  ...props
}: Parameters<typeof CellBody>[0] & {
  sub?: unknown;
  editCell?: CellEditorFn;
  adornCell?: CellAdornerFn;
  record?: Row;
  name?: string;
  /** The mark in a tinted square before the value, and the tone its square takes from the row. */
  lead?: { mark: string; tone?: string };
  /** The folded columns' heads and values, drawn under the value as one detail line. */
  more?: { name: string; head: string; body: ReactNode }[];
}) {
  const edit = editCell && record && name !== undefined ? (draw: CellDraw) => editCell(record, name, draw, props.label) : undefined;
  const td = CellBody(props);
  const empty = props.value === null || props.value === undefined || props.value === '';
  const adorned = adornCell && record && name !== undefined && empty ? adornCell(record, name) : undefined;
  if (adorned !== undefined && isValidElement<{ children?: ReactNode }>(td)) return cloneElement(td, {}, adorned);
  /* An edited cell keeps its own <td> — alignment, pin, dress — and hands its
     editor a way to draw any value as this cell would. */
  if (edit && isValidElement<{ children?: ReactNode; className?: string }>(td)) {
    const draw: CellDraw = (next) => {
      const drawn = next ? CellBody({ ...props, value: next.value, label: next.label }) : td;
      return isValidElement<{ children?: ReactNode }>(drawn) ? drawn.props.children : null;
    };
    const editor = edit(draw);
    /* The whole cell is the editor's, its padding too: a click there edits
       rather than opening the row, as a click on the value does. */
    if (editor !== undefined)
      return cloneElement(
        td,
        {
          className: `${td.props.className ?? ''} cell-editable`,
          onClick: (event: React.MouseEvent<HTMLElement>) => {
            event.stopPropagation();
            if (event.target === event.currentTarget) event.currentTarget.querySelector<HTMLElement>('[data-cell-edits]')?.click();
          },
        } as Record<string, unknown>,
        editor,
      );
  }
  const hasSub = !(sub === null || sub === undefined || sub === '');
  const hasMore = Boolean(more?.length);
  if ((!hasSub && !lead && !hasMore) || !isValidElement<{ children?: ReactNode; className?: string }>(td)) return td;
  const body =
    hasSub || hasMore ? (
      <span className="cell-stack">
        <span className="cell-main">{td.props.children}</span>
        {hasSub && <span className="cell-sub">{String(sub)}</span>}
        {hasMore && (
          <span className="cell-more">
            {more!.map((item) => (
              <span key={item.name} className="cell-more-item">
                {item.head && <span className={item.body === null ? 'cell-more-flag' : 'cell-more-head'}>{item.head}</span>}
                {item.body !== null && <> {item.body}</>}
              </span>
            ))}
          </span>
        )}
      </span>
    ) : (
      td.props.children
    );
  return cloneElement(
    td,
    hasMore ? ({ className: `${td.props.className ?? ''} has-more` } as Record<string, unknown>) : undefined,
    lead ? (
      <span className="cell-lead">
        <LeadMark mark={lead.mark} tone={lead.tone} />
        <span className="cell-lead-body">{body}</span>
      </span>
    ) : (
      body
    ),
  );
});

/* The lead icon a column's rule puts before its value, tinted by the tone its tone column's rule gives the row. Kept
   per row as one object per mark and tone, so the memoized cell sees the same prop until the row changes. */
const leads = new Map<string, { mark: string; tone?: string }>();
export function leadOf(column: CellColumn, record: Row): { mark: string; tone?: string } | undefined {
  const mark = column.display?.icon?.mark;
  if (!mark) return undefined;
  const raw = column.leadTone && Object.hasOwn(record, column.leadTone.path) ? record[column.leadTone.path] : undefined;
  const said = column.leadTone && raw != null ? ruleSays(column.leadTone.rule, raw).tone : undefined;
  /* A value the rule does not name is "neutral" as a chip, but a grey square on every ordinary row reads as disabled:
     only a tone the rule says (by name or by "*") takes the accent's place. */
  const named = column.leadTone?.rule?.tone ?? {};
  const tone = said === 'neutral' && !Object.hasOwn(named, String(raw)) && !Object.hasOwn(named, '*') ? undefined : said;
  const key = `${mark}\u0000${tone ?? ''}`;
  if (!leads.has(key)) leads.set(key, { mark, ...(tone ? { tone } : {}) });
  return leads.get(key);
}

/* A key the App names in its own words ('SO-{id}'): the template filled
   with the key as it came, never through Number(), so a key past 2^53
   reads whole. The cell's data is untouched: sort, filter and export read the key. */
export function keyName(template: string, value: unknown): unknown {
  if (value === null || value === undefined || value === '') return value;
  const parsed = parseLabelTemplate(template);
  return 'problem' in parsed ? value : parsed.parts.map((part) => ('text' in part ? part.text : String(value))).join('');
}

/** What a row needs to draw one column's cells. */
export interface CellColumn {
  name: string;
  meta: ColumnMeta | undefined;
  plan: Plan;
  display: DisplayRule | null;
  /** The hidden column that holds a reference's label, when this column is one. */
  label: string | undefined;
  /** The row field its second line is read from, when the display rule names one. */
  subtitle: string | undefined;
  /** The row field a money column's currency code is read from, when its rule says `currency: { column }`. */
  currency?: string;
  /** The row field a lead icon's tone is read from, and the rule that says that field's tone. */
  leadTone?: { path: string; rule: DisplayRule | null };
  /** The App's name for a record keyed by this column ('SO-{id}'), drawn in place of the bare key. */
  named?: string;
  /** The row column holding the key of the record this column's avatar photo is of (avatarPhotos.tsx). */
  photoOwner: string | undefined;
  pin: number | undefined;
  edge: boolean;
  /** The columns the room could not hold, drawn under this one's value as a detail line (an App's list). */
  more?: { name: string; head: string; meta: ColumnMeta | undefined; plan: Plan; display: DisplayRule | null; label: string | undefined }[];
}

/**
 * The columns as the rows draw them, the same array for as long as nothing
 * in it changed. The grid redraws whenever the room around it does — a
 * keystroke in the list's search box was one — and a fresh array every time
 * handed every memoized row a new prop, so each keystroke redrew every cell
 * on the page: 250 rows, 250 times the work of 20.
 */
export function useKeptColumns(columns: CellColumn[]): CellColumn[] {
  const kept = useRef(columns);
  const was = kept.current;
  const sameObj = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, idx) => sameObj(item, b[idx]));
    }
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => {
      const va = (a as Record<string, unknown>)[k];
      const vb = (b as Record<string, unknown>)[k];
      return va === vb || ((k === 'plan' || k === 'display') && sameObj(va, vb));
    });
  };
  const same =
    was.length === columns.length &&
    columns.every((column, i) =>
      (Object.keys(column) as Array<keyof CellColumn>).every(
        (key) =>
          column[key] === was[i][key] ||
          ((key === 'plan' || key === 'leadTone' || key === 'more' || key === 'display') && sameObj(column[key], was[i][key])),
      ),
    );
  if (!same) kept.current = columns;
  return kept.current;
}

/** What a number cell draws for a value, or null where it draws the raw text.
    A value the server sent as a string because it is past 2^53 must not be
    run back through Number(): formatNumber keeps every digit. */
export function numberShown(value: unknown, plan: { decimals?: number; group?: boolean }): string | null {
  const n = Number(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value) && !Number.isSafeInteger(n)) return formatNumber(value);
  return Number.isFinite(n)
    ? formatNumber(n, {
        minimumFractionDigits: plan.decimals,
        maximumFractionDigits: plan.decimals,
        useGrouping: plan.group,
      })
    : null;
}

/* A dress that draws only its words: a meter's bar and a percent's bar or ring are width the words do not
   measure. (Only a number's or a date's dress is read for this: an avatar or a signature is text's.) */
export const drawsWords = (dress: NonNullable<ReturnType<typeof dressFor>>) =>
  dress.kind !== 'meter' && !('bar' in dress && dress.bar) && !('ring' in dress && dress.ring);

/* What a bar or a ring draws beside its words: its width and the gap before the words (features.css: .pct-bar
   52px, a meter's 64px, .pct-ring 16px, gap --space-3). Sized by its words alone, Compass's probability column
   held 88px and cut "100%" to "10…" beside its bar. */
const BESIDE_GAP = 8;
export const besideWords = (dress: NonNullable<ReturnType<typeof dressFor>>): number => {
  if (dress.kind === 'meter') return 64 + BESIDE_GAP;
  if ('bar' in dress && dress.bar !== undefined) return 52 + BESIDE_GAP;
  if ('ring' in dress && dress.ring !== undefined) return 16 + BESIDE_GAP;
  return 0;
};

/* A record's tags in a list's cell: as many whole chips as the cell holds
   (at most TAGS_SHOWN, at least one), then how many more. Clipped by the
   cell, Thread's issues read "accessibility perfo"; a chip is a word, and a
   cut one is no word at all. The chips that do not fit are hidden, not
   unmounted, so a wider cell shows them again; the count is written into a
   span React leaves empty. */
function TagsCellList({ chips }: { chips: ReturnType<typeof tagChips> }) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = chips.slice(0, TAGS_SHOWN);
  const labels = chips.map((chip) => chip.label).join('\n');
  useLayoutEffect(() => {
    const list = ref.current;
    const cell = list?.parentElement;
    if (!list || !cell) return;
    const tags = [...list.querySelectorAll<HTMLElement>(':scope > .record-tag')];
    const more = list.querySelector<HTMLElement>(':scope > .tags-cell-more')!;
    const sayMore = (count: number) => {
      more.textContent = count > 0 ? say('moreTags', { count }) : '';
      more.style.display = count > 0 ? '' : 'none';
    };
    let lastWidth = -1;
    const fit = () => {
      const cw = cell.clientWidth;
      if (cw === lastWidth) return;
      lastWidth = cw;
      list.removeAttribute('data-lone');
      tags.forEach((tag) => (tag.style.display = ''));
      sayMore(chips.length - tags.length);
      const box = getComputedStyle(cell);
      const room = cw - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight);
      if (!(room > 0)) return;
      const gap = parseFloat(getComputedStyle(list).columnGap) || 0;
      const widths = tags.map((tag) => tag.offsetWidth);
      const count = tagsThatFit(widths, chips.length, gap, room, (rest) => {
        sayMore(rest);
        return more.offsetWidth;
      });
      sayMore(chips.length - count);
      tags.forEach((tag, index) => (tag.style.display = index < count ? '' : 'none'));
      /* The one chip that is left is kept even where it is wider than the cell, and is then the one thing that may be
         cut: a chip is a word, but a cell narrower than its only word cannot show it whole. */
      if (count === 1 && widths[0]! + (chips.length > 1 ? gap + more.offsetWidth : 0) > room) list.setAttribute('data-lone', '');
    };
    fit();
    const observer = new ResizeObserver(() => fit());
    observer.observe(cell);
    return () => observer.disconnect();
  }, [labels]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <span ref={ref} className="tags-cell-list">
      {shown.map((chip) => (
        <span key={chip.label} className={`record-tag tone tone-${chip.tone ?? 'neutral'}`}>
          {chip.label}
        </span>
      ))}
      <span className="tags-cell-more" />
    </span>
  );
}

function CellBody(
  props: Parameters<typeof PlatformCell>[0] & {
    row?: Record<string, unknown>;
    table?: string;
    currency?: unknown;
    /** A due date's row is still open (dueOpen.ts): one that has passed is drawn in the warning tone. */
    open?: boolean;
  },
) {
  const { row, table, currency, open, ...cell } = props;
  if (open) cell.display = { ...(cell.display as DisplayRule), open: true };
  /* A money column whose currency is the row's own: the code the row holds, where it holds one. */
  if (typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency))
    cell.display = {
      ...(cell.display as DisplayRule),
      currency: currency.toUpperCase(),
    };
  const rule = cell.display as DisplayRule | null;
  /* The App's own renderer draws the value inside the platform's cell — its
     class, alignment and pin kept — and the platform's own drawing stands in
     until it arrives. The cell's data is untouched: sort, filter and export
     read the value, never what a renderer drew. */
  if (
    rule?.component &&
    table &&
    maskedText(rule, cell.value) === undefined &&
    cell.value !== null &&
    cell.value !== undefined &&
    shellBody().classList.contains('app-mode')
  ) {
    const { component: _component, ...rest } = rule;
    const td = PlatformCell({ ...cell, display: rest });
    if (!isValidElement<{ children?: ReactNode }>(td)) return td;
    return cloneElement(
      td,
      undefined,
      <ValueSlot
        id={rule.component.id}
        value={cell.value}
        row={row}
        column={{ name: cell.meta?.name ?? '', resource: table }}
        context="grid"
        compact
        {...ruleSays(rest, cell.value)}
        fallback={td.props.children}
      />,
    );
  }
  return PlatformCell(cell);
}

function PlatformCell({
  meta,
  plan,
  value,
  label,
  display,
  pin,
  edge,
  photo,
}: {
  meta: ColumnMeta | undefined;
  plan: Plan;
  value: unknown;
  label?: unknown;
  display: unknown;
  pin: number | undefined;
  edge: boolean;
  /** The avatar's photo, where the column draws one and the record has one. */
  photo?: string;
}) {
  const classes: string[] = [`align-${plan.align}`];
  const peek =
    meta?.references && value !== null && value !== undefined && value !== ''
      ? {
          'data-ref-table': meta.references.table,
          'data-ref-column': meta.references.column,
          'data-ref-value': String(value),
        }
      : {};
  const pinAttrs = pin !== undefined ? { style: { left: `${pin}px` } } : {};
  /* The face the rule asks for wins; unasked, an App sets short text in the reading face unless it is a key or a code. */
  const face = (display as DisplayRule | null)?.face;
  const app = shellBody().classList.contains('app-mode');
  const pinClass = (pin !== undefined ? ` pinned${edge ? ' pinned-edge' : ''}` : '') + (face ? ` face-${face}` : '');

  /* A record's tags (tagLists.ts): a few chips, and how many more there are. */
  if (meta?.type === TAGS_TYPE) {
    const chips = tagChips(value);
    return (
      <td className={`align-left tags-cell${pinClass}`} title={chips.map((chip) => chip.label).join(', ') || undefined} {...pinAttrs}>
        {chips.length ? <TagsCellList chips={chips} /> : emptyWord()}
      </td>
    );
  }
  if (value === null || value === undefined) {
    return (
      <td className={`null align-${plan.align}${pinClass}`} title={app ? undefined : 'null'} {...pinAttrs}>
        {(display as DisplayRule | null)?.empty ?? emptyWord()}
      </td>
    );
  }
  const json = jsonValueOf(meta, value);
  if (json)
    return (
      <td className={`align-left json-cell${pinClass}`} {...pinAttrs}>
        <JsonPreview value={json.value} name={meta?.name ?? 'Value'} type={meta?.type} />
      </td>
    );
  const raw = String(value);
  if (label !== null && label !== undefined && String(label) !== '') {
    const labeled = clampCell(String(label));
    return (
      <td className={`align-left reflink${pinClass}`} title={app ? labeled.title : `${String(label)} (${raw})`} {...peek} {...pinAttrs}>
        {(display as DisplayRule | null)?.avatar ? <AvatarText text={labeled.text} photo={photo} /> : labeled.text}
      </td>
    );
  }
  const dress = dressFor(display as DisplayRule | null, value);
  if (dress) {
    return (
      <td className={`align-${plan.align} dressed${pinClass}`} {...peek} {...pinAttrs}>
        {/* A cell is one line: rich text is its excerpt there, read whole on its record. */}
        <Dressed dress={dress.kind === 'avatar' && photo ? { ...dress, photo } : dress} compact={dress.kind === 'richText'} />
      </td>
    );
  }
  if (!face && (plan.kind === 'number' || (plan.mono && (!app || plan.kind !== 'text' || plan.idLike)))) classes.push('mono');

  if (plan.kind === 'boolean') {
    const on = value === true || value === 1 || value === '1' || value === 't';
    return (
      <td className={`${classes.join(' ')} bool${pinClass}`} title={app ? undefined : raw} {...peek} {...pinAttrs}>
        {/* An App draws what is: a tick, and for false an empty cell, said as "No" to assistive technology, so a
            column of flags is the rows that are and not a column of crosses. The Workbench shows the data as it is. */}
        {on ? (
          <span className="yes">✓</span>
        ) : app ? (
          <span className="no visually-hidden">{say('common.no')}</span>
        ) : (
          <span className="no">✗</span>
        )}
      </td>
    );
  }
  if (plan.kind === 'number') {
    const shown = numberShown(value, plan) ?? raw;
    return (
      <td
        className={`${classes.join(' ')} num${meta?.references ? ' reflink' : ''}${pinClass}`}
        title={shown === raw ? undefined : raw}
        {...peek}
        {...pinAttrs}
      >
        {shown}
      </td>
    );
  }
  if (plan.kind === 'date') {
    const dateOnly = !plan.showTime && (/^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) || /^date$/i.test((meta?.type ?? '').trim()));
    const near = app && !dateOnly ? sayNearDay(raw, Boolean(plan.showTime)) : null;
    const shown = near?.text ?? (plan.showTime ? formatDateTime(raw) : formatDate(raw));
    const title = near?.title ?? (shown === raw ? undefined : raw);
    return (
      <td className={`${classes.join(' ')}${pinClass}`} title={title} {...peek} {...pinAttrs}>
        {shown}
      </td>
    );
  }
  if (meta?.references) {
    return (
      <td className={`${classes.join(' ')}${pinClass}`} {...peek} {...pinAttrs}>
        <span className="ref" title={app ? undefined : `→ ${meta.references.table}`}>
          {raw}
        </span>
      </td>
    );
  }
  /* In an App a vocabulary's value is a word (Value.tsx says why); the Workbench's grid shows the data. */
  if (shellBody().classList.contains('app-mode') && meta?.allowed?.includes(raw))
    return (
      <td className={`${classes.join(' ')}${pinClass}`} title={app ? undefined : raw} {...pinAttrs}>
        {vocabularyWord(raw)}
      </td>
    );
  const cell = clampCell(raw);
  return (
    <td className={`${classes.join(' ')}${pinClass}`} title={cell.title} data-copy={cell.title ? raw : undefined} {...pinAttrs}>
      {cell.text}
    </td>
  );
}
