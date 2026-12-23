/**
 * Form field control rendering (`Control`, `PlatformControl`, `MoneyAffix`)
 * extracted from `NewRecord.tsx` so record-creation forms stay cleanly below
 * the 1,500-line signal without changing any rendered DOM or ARIA attributes.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api, labelColumn, labelPath, state, viewportBox } from '../core.js';
import { ownedBy } from '../requestIdentity.js';
import { RichTextField, mentionSearch } from './RichTextField.js';
import { columnKind, isFlagColumn, primaryKey, type ColumnMeta, type TableMeta } from '@mistriwork/engine/shared/schema.js';
import { vocabularyWord } from '@mistriwork/engine/shared/model.js';
import { literalDefault } from '@mistriwork/engine/shared/formValues.js';
import { sessionIdentity } from '../sessionIdentity.js';
import { Dropdown, readsAsName } from './Dropdown.js';
import { RecordPicker } from './RecordPicker.js';
import { DateField } from './DateField.js';
import { appNow, defaultCurrency, formatLocale, formatTimezone } from '../locale.js';
import { InputSlot } from './inputRenderers.js';
import { Icon } from './Icon.js';
import { isAppIcon, type AppIconName } from '@mistriwork/engine/shared/appIcons.js';
import { onDemand } from './onDemand.js';
import { wordFor, type DisplayRule } from './valueModel.js';
import { majorText, minorToMajor } from '@mistriwork/engine/shared/money.js';
import { MinorMoneyInput } from './MinorMoneyInput.js';
import { SEGMENTED_WORDS, type FieldInput } from './newRecordModel.js';
import { say } from '../copy/forms/components/NewRecordControls.js';

export type Focusable = HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement;

/* A reference drawn as its hierarchy (`form.fields.<column>.tree`): a part of its own, so a form without one carries none of it. */
const TreePicker = onDemand(() => import('./TreePicker.js'), 'TreePicker', { quiet: true });

export const dateOnly = (column: ColumnMeta) => columnKind(column.type) === 'date' && !/time/i.test(column.type);

/**
 * One control per shape, every one the page's own: a listbox for a
 * vocabulary or a flag, a record picker for a reference, a date box for a
 * date, a text box for the rest. Nothing native draws its menu over the
 * page in the OS's font.
 */
export function Control(
  props: Parameters<typeof PlatformControl>[0] & {
    /** The App's own input component for this column (`resources.<name>.inputs`). */
    input?: string;
    resource: string;
  },
) {
  const { input, resource, ...rest } = props;
  const id = useId();
  if (!input) return <PlatformControl {...rest} />;
  /* The App's own input: it hands back text the form keeps, checks and inserts like any control's. */
  return (
    <InputSlot
      component={input}
      fallback={<PlatformControl {...rest} />}
      value={rest.value}
      onChange={(next) => rest.onChange(next === null ? '' : String(next))}
      id={rest.id ?? `new-${id}`}
      describedBy={rest.errorId}
      invalid={Boolean(rest.errorId)}
      disabled={false}
      required={rest.required}
      label={rest.spoken}
      field={{ name: rest.column.name, resource }}
      context="new"
    />
  );
}

let controlsStyled = false;
/** Whether the cards-and-buttons rules are here; the first field that wants them fetches the sheet. */
function useControlsStyle(wanted: boolean): boolean {
  const [here, setHere] = useState(controlsStyled);
  useEffect(() => {
    if (!wanted || controlsStyled) return;
    let live = true;
    void import('./formControlsStyle.js').then(
      () => {
        controlsStyled = true;
        if (live) setHere(true);
      },
      (error: unknown) => console.error("The form controls' style did not load.", error),
    );
    return () => {
      live = false;
    };
  }, [wanted]);
  return here || controlsStyled;
}

export function PlatformControl({
  id,
  column,
  app,
  required,
  assigned,
  spoken,
  target,
  value,
  onChange,
  register,
  explicitNull,
  errorId,
  kind,
  rule,
  placeholder,
  as,
  where,
  waiting = false,
  tree,
  helpId,
}: {
  id?: string;
  column: ColumnMeta;
  app: boolean;
  /** Said to assistive technology as well as starred: the star is outside the control's name. */
  required: boolean;
  assigned: string | null;
  spoken: string;
  target: (tableId: string) => TableMeta | undefined;
  value: string;
  onChange: (value: string) => void;
  register: (node: Focusable | null) => void;
  explicitNull: boolean;
  errorId?: string;
  /** In an App, the input the column is drawn as (newRecordModel.fieldInput); the Workbench has none. */
  kind?: FieldInput;
  /** The column's display rule: its vocabulary's words, its currency. */
  rule?: DisplayRule;
  placeholder?: string;
  /** How the form's author draws a vocabulary or a flag (`form.fields.<column>.as`): cards, buttons, radios or a listbox. */
  as?: 'cards' | 'buttons' | 'radios' | 'select';
  /** A narrowed reference's condition; `waiting` while a field it reads is empty. */
  where?: string;
  waiting?: boolean;
  /** The referenced table's parent column, where the form draws the reference as its hierarchy (`form.fields.<column>.tree`). */
  tree?: string;
  helpId?: string;
}) {
  const dateId = useId();
  const radioName = useId();
  const styled = useControlsStyle(app && (as === 'cards' || as === 'buttons'));
  // The shared pickers expose their actual control through these refs. Keep
  // form validation on that focusable element, including after picker renders.
  const validation = useRef<{
    node: Focusable;
    errorId?: string;
    helpId?: string;
    invalid: string | null;
  } | null>(null);
  const setControl = (node: Focusable | null) => {
    const previous = validation.current;
    if (previous) {
      // Remove only our descriptions; picker owners may have changed theirs.
      const descriptions = (previous.node.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter((itemId) => itemId && itemId !== previous.errorId && itemId !== previous.helpId);
      if (descriptions.length) previous.node.setAttribute('aria-describedby', descriptions.join(' '));
      else previous.node.removeAttribute('aria-describedby');
      if (previous.errorId && previous.node.getAttribute('aria-invalid') === 'true') {
        if (previous.invalid === null) previous.node.removeAttribute('aria-invalid');
        else previous.node.setAttribute('aria-invalid', previous.invalid);
      }
      validation.current = null;
    }
    if (node && id && !node.id) node.id = id;
    if (node && (errorId || helpId)) {
      validation.current = {
        node,
        errorId,
        helpId,
        invalid: node.getAttribute('aria-invalid'),
      };
      const descriptions = (node.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
      if (errorId) node.setAttribute('aria-invalid', 'true');
      // The help first, then what is wrong: read in the order they are drawn.
      node.setAttribute(
        'aria-describedby',
        [...new Set([...descriptions, ...(helpId ? [helpId] : []), ...(errorId ? [errorId] : [])])].join(' '),
      );
    }
    // A field that takes typing says it is required; a listbox's button cannot carry the state.
    if (node && node.matches('input, textarea, [role="combobox"]')) {
      if (required) node.setAttribute('aria-required', 'true');
      else node.removeAttribute('aria-required');
    }
    register(node);
  };
  const allowed = (column as ColumnMeta & { allowed?: string[] }).allowed;
  /* A stored word as the App says it everywhere else: its `values`, else the vocabulary's words. */
  const word = (stored: string) => (app ? (wordFor(rule, stored) ?? vocabularyWord(stored)) : stored);
  /* The default as the database spells it in the workbench — `'open'`, `CURRENT_TIMESTAMP` — and in an App only a
     plain value, said as the column says it: an expression (a clock, a sequence) or a default the server keeps
     private is the database's to fill, and a field has nothing useful to say about it (a field report). */
  const literal = app ? literalDefault(column.default) : undefined;
  const moneyDefault =
    kind === 'money' && literal !== undefined
      ? (() => {
          const currency = rule?.currency ?? defaultCurrency();
          return rule?.minor ? minorToMajor(literal, currency) : majorText(literal, currency);
        })()
      : undefined;
  const hint = explicitNull
    ? app
      ? say('common.noValue')
      : 'null'
    : column.identity || column.name === assigned
      ? say('assignedByTheDatabase')
      : moneyDefault !== undefined
        ? moneyDefault
        : literal !== undefined
          ? say('defaultValue', { value: allowed?.includes(literal) ? word(literal) : (wordFor(rule, literal) ?? literal) })
          : column.default !== undefined || column.hasDefault === true
            ? app
              ? ''
              : `default: ${column.default ?? ''}`
            : column.references
              ? `→ ${column.references.table}`
              : '';
  const said = placeholder ?? hint;
  /* An App's listbox with nothing chosen asks, quietly, as a command form's does; the workbench keeps its dash. */
  const unchosen =
    hint || (app ? (readsAsName(spoken) ? say('choosePlaceholder', { label: spoken.toLowerCase() }) : say('chooseOne')) : '—');
  const quietWhenEmpty = value === '' ? 'is-empty' : undefined;

  /* The author's word over the default the kind and the size pick (formRules.ts says which columns may take one). */
  if (app && (as === 'cards' || as === 'buttons') && (allowed?.length || isFlagColumn(column))) {
    if (!styled) return null;
    const words: readonly (readonly [string, string])[] = allowed?.length
      ? allowed.map((stored) => [stored, word(stored)] as const)
      : [
          ['1', say('common.yes')],
          ['0', say('common.no')],
        ];
    const cards = as === 'cards';
    /* A vocabulary here has no descriptions, so what keeps its cards is only how many words there are. */
    const stacked = cards && words.length > SEGMENTED_WORDS;
    return (
      <div
        /* The parts of @mistriwork/ui's own card choice, around the browser's radios: each card is its label, the
           radio covers it, and the chosen one says so where the stylesheet reads it. */
        data-slot="radio-group"
        data-kind="cards"
        data-fit={stacked ? 'stack' : cards ? 'row' : 'pair'}
        role="radiogroup"
        aria-label={spoken}
        aria-required={required || undefined}
      >
        {words.map(([stored, label], index) => (
          <label key={stored} data-slot="choice" data-checked={value === stored ? '' : undefined}>
            {cards && rule?.icons?.[stored] && isAppIcon(rule.icons[stored]) ? (
              <span data-slot="choice-icon" aria-hidden="true">
                <Icon name={rule.icons[stored] as AppIconName} />
              </span>
            ) : null}
            <input
              type="radio"
              name={radioName}
              value={stored}
              data-slot="radio"
              data-checked={value === stored ? '' : undefined}
              checked={value === stored}
              onChange={() => onChange(stored)}
              ref={index === 0 ? setControl : undefined}
            />
            <span data-slot="choice-label">{label}</span>
          </label>
        ))}
      </div>
    );
  }
  if (((kind === 'radios' && as !== 'select') || (as === 'radios' && app)) && allowed?.length) {
    return (
      <div className="command-choices insert-choices" role="radiogroup" aria-label={spoken} aria-required={required || undefined}>
        {allowed.map((stored, index) => (
          <label className="command-choice" key={stored}>
            <input
              type="radio"
              name={radioName}
              value={stored}
              checked={value === stored}
              onChange={() => onChange(stored)}
              ref={index === 0 ? setControl : undefined}
            />
            {word(stored)}
          </label>
        ))}
      </div>
    );
  }
  if (allowed?.length) {
    return (
      <Dropdown
        id={id}
        items={[{ value: '', label: unchosen }, ...allowed.map((v) => ({ value: v, label: word(v) }))]}
        value={value}
        valueClassName={quietWhenEmpty}
        ariaLabel={`${spoken}${app ? '' : say('one', { allowed: allowed.join(', ') })}`}
        onValueChange={onChange}
        ref={setControl}
      />
    );
  }
  if (kind === 'switch' && as !== 'select') {
    /* A flag that is answered either way is a switch: on is yes, off is no — never "leave it to the database". */
    return (
      <label className="insert-switch">
        <input
          id={id}
          ref={setControl}
          type="checkbox"
          role="switch"
          aria-label={spoken}
          checked={value === '1'}
          onChange={(e) => onChange(e.target.checked ? '1' : '0')}
        />
        <span aria-hidden="true">{value === '1' ? say('common.yes') : say('common.no')}</span>
      </label>
    );
  }
  if (isFlagColumn(column)) {
    return (
      <Dropdown
        id={id}
        items={[
          { value: '', label: unchosen },
          { value: '1', label: app ? say('common.yes') : 'yes' },
          { value: '0', label: app ? say('common.no') : 'no' },
        ]}
        value={value}
        valueClassName={quietWhenEmpty}
        ariaLabel={`${spoken}${app ? '' : ` (${column.type})`}`}
        onValueChange={onChange}
        ref={setControl}
      />
    );
  }
  const referenced = column.references ? target(column.references.table) : undefined;
  if (referenced && tree) {
    /* A plain column to search and say: a walked name or a label template is a view's, which a level's read is not. */
    const naming = labelPath(referenced);
    const plain =
      naming && !naming.includes('.') && !naming.startsWith('$') ? naming : (labelColumn(referenced) ?? primaryKey(referenced)[0]);
    const connection = state.activeConnection;
    return (
      <TreePicker
        from={referenced.id}
        by={primaryKey(referenced)[0]}
        labelColumn={plain}
        parent={tree}
        where={where}
        ask={(path, body) => api(path, { ...ownedBy(connection), ...body } as Parameters<typeof api>[1])}
        scope={JSON.stringify([sessionIdentity().epoch, connection])}
        value={value}
        onChange={(next) => onChange(next === '' ? '' : String(next))}
        ariaLabel={spoken}
        inputRef={setControl}
        disabled={waiting}
        required={required}
        {...(placeholder ? { placeholder } : {})}
      />
    );
  }
  if (referenced) {
    return (
      <RecordPicker
        table={referenced}
        value={value}
        onChange={onChange}
        ariaLabel={spoken}
        app={app}
        inputRef={setControl}
        where={where}
        disabled={waiting}
        {...(placeholder ? { placeholder } : {})}
      />
    );
  }
  if (dateOnly(column) || kind === 'datetime') {
    return (
      <DateField
        id={id ?? dateId}
        ref={setControl}
        className="insert-input"
        value={value}
        onValueChange={onChange}
        withTime={kind === 'datetime'}
        /* Said as a prop too: the field draws its own box round the input, and the box wears the danger edge from
           what the field is told, not from an attribute put on the input after it is drawn. */
        aria-invalid={errorId ? true : undefined}
        ariaLabel={app ? spoken : `${column.name} (${column.type})`}
        /* A day's box, with or without a time, says the locale's pattern, as its hint does and as it reads what is typed
           (MM/DD/YYYY, and HH:MM after it for a moment, in en-US; ISO is read too): the field's own (DateField.tsx). */
        placeholder={said || undefined}
        locale={formatLocale()}
        timezone={formatTimezone()}
        now={appNow()}
      />
    );
  }
  /* Formatted text: the editor, fetched when the form first draws one. A new record has no row yet for a
     picture to be attached to, so it takes pictures once it is saved and edited. */
  if (kind === 'richText') {
    return (
      <RichTextField
        id={id}
        label={spoken}
        value={value}
        onChange={onChange}
        {...(said ? { placeholder: said } : {})}
        {...(rule?.mentions ? { mentions: mentionSearch(rule.mentions, state.activeConnection) } : {})}
      />
    );
  }
  if (kind === 'textarea') {
    return (
      <textarea
        id={id}
        ref={setControl}
        className="insert-input"
        rows={4}
        placeholder={said}
        aria-label={spoken}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  const box = (style?: CSSProperties, shown = value, change = onChange) => (
    <input
      id={id}
      ref={setControl}
      style={style}
      type="text"
      className="insert-input"
      placeholder={app && column.name === assigned ? '' : said}
      aria-label={app ? spoken : `${column.name} (${column.type})`}
      autoComplete="off"
      spellCheck={false}
      {...(kind === 'number' || kind === 'money' ? { inputMode: 'decimal' as const } : {})}
      value={shown}
      onChange={(e) => change(e.target.value)}
    />
  );
  if (kind !== 'money') return box();
  /* Money says its currency in the box, before the figure, as the figure will read once stored. */
  const currency = rule?.currency ?? defaultCurrency();
  /* Kept as minor units: typed as the figure, "19.99", and held as stored, 1999 (MinorMoneyInput.tsx). */
  if (rule?.minor)
    return (
      <MinorMoneyInput value={value} currency={currency} onChange={onChange}>
        {(text, typed) => <MoneyAffix sign={currencySymbol(currency)} box={(style) => box(style, text, typed)} />}
      </MinorMoneyInput>
    );
  return <MoneyAffix sign={currencySymbol(currency)} box={box} />;
}

/* Room between the sign and the first digit, as between a word and the next. */
const AFFIX_GAP = 4;

/* The sign a currency is written with here: "$", "€", "CHF". Its own, as FilterRail's is: the lines grid that has
   the same (FormLines.tsx) is the App framework's part, fetched apart from the form. */
function currencySymbol(currency: string): string {
  try {
    return (
      new Intl.NumberFormat(formatLocale(), { style: 'currency', currency }).formatToParts(0).find((part) => part.type === 'currency')
        ?.value ?? currency
    );
  } catch {
    return currency;
  }
}

/**
 * The currency sign before a money box's figure, and the box's text starting
 * after it. Where the text starts is measured from the sign as drawn — its
 * look's font, a wide sign ("CHF") — on the zoom-aware ruler, and given to
 * the box itself: a padding in `ch` of the box's font, which a look's own
 * padding outranked, left "$" over the first digit of "1850".
 */
function MoneyAffix({ sign, box }: { sign: string; box: (style?: CSSProperties) => ReactNode }) {
  const unit = useRef<HTMLSpanElement>(null);
  const [inset, setInset] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const node = unit.current;
    const host = node?.parentElement;
    if (!node || !host) return;
    const measure = () => {
      const end = viewportBox(node).right - viewportBox(host).left;
      if (end > 0) setInset(Math.ceil(end) + AFFIX_GAP);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [sign]);
  return (
    <span className="insert-affix">
      <span ref={unit} className="insert-affix-unit" aria-hidden="true">
        {sign}
      </span>
      {box(inset === undefined ? undefined : { paddingLeft: `${inset}px` })}
    </span>
  );
}
