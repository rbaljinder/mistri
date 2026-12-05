/** Single and multi-value selection controls: checkboxes, radio groups, choice cards, selects, switches, range sliders, and ratings. */
import * as React from 'react';
import { CheckboxGroup as SdkCheckboxGroup } from '@ui-sdk/react/checkbox';
import { Radio as SdkRadio, RadioGroup as SdkRadioGroup, RadioIndicator as SdkRadioIndicator } from '@ui-sdk/react/radio';
import { Rating as SdkRating, RatingItem as SdkRatingItem } from '@ui-sdk/react/rating';
import {
  Slider as SdkSlider,
  SliderControl as SdkSliderControl,
  SliderIndicator as SdkSliderIndicator,
  SliderThumb as SdkSliderThumb,
  SliderTrack as SdkSliderTrack,
} from '@ui-sdk/react/slider';
import { resolveLocale } from '../internal/locale.js';
import {
  CheckCards,
  Checkbox,
  ChoiceCards,
  Consent,
  YesNo,
  type CheckCard,
  type CheckCardsProps,
  type CheckboxProps,
  type ChoiceCardsProps,
  type ChoiceOption,
  type ConsentProps,
  type YesNoProps,
} from '../Choices.js';
import {
  Dropdown,
  MultiDropdown,
  type DropdownAction,
  type DropdownChange,
  type DropdownItem,
  type DropdownProps,
  type MultiDropdownProps,
} from '../Dropdown.js';
import { Icon } from '../Icon.js';
import { MultiSelect, Select, type MultiSelectProps, type SelectOption, type SelectProps } from '../Select.js';
import { Slider, type SliderProps } from '../Slider.js';
import { Switch, type SwitchProps } from '../Switch.js';
import { Typeahead, type TypeaheadProps, type TypeaheadReason } from '../Typeahead.js';
import { cx, type ControlSize } from '../internal/cx.js';
import { wrapWithField, type FieldFrameProps } from './fieldShell.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<
  React.ComponentProps<T>,
  'onChange' | 'aria-label' | 'inlist'
> & {
  ariaLabel?: string;
};

/* ============================================================================
 * CheckboxGroup (with canonical slotted Checkbox & Consent)
 * ========================================================================== */

/** Single option item for `CheckboxGroup`. */
export interface CheckboxOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  description?: React.ReactNode;
  disabled?: boolean;
}

/** Props for the `CheckboxGroup` multi-selection field. */
export interface CheckboxGroupProps<T extends string = string> extends Omit<CleanElementProps<'div'>, 'defaultValue'>, FieldFrameProps {
  options?: ReadonlyArray<CheckboxOption<T>>;
  value?: T[];
  defaultValue?: T[];
  onValueChange?: (value: T[]) => void;
  allValues?: T[];
  name?: string;
  disabled?: boolean;
  orientation?: 'vertical' | 'horizontal';
  fieldClassName?: string;
}

function CheckboxGroupRoot<T extends string = string>(props: CheckboxGroupProps<T>): React.JSX.Element {
  const {
    options,
    value,
    defaultValue,
    onValueChange,
    allValues,
    orientation = 'vertical',
    label,
    hint,
    description,
    error,
    problem,
    optional,
    required,
    labelTrailing,
    fieldClassName,
    disabled,
    name,
    ariaLabel,
    className,
    children,
    ...rest
  } = props;

  const resolvedAriaLabel = ariaLabel ?? (props as unknown as { 'aria-label'?: string })['aria-label'];
  const resolvedError = problem ?? error;

  const groupControl = (
    <SdkCheckboxGroup<T>
      {...rest}
      value={value}
      defaultValue={defaultValue}
      onValueChange={onValueChange ? (next) => onValueChange(next) : undefined}
      allValues={allValues}
      disabled={disabled}
      required={required}
      name={name}
      aria-label={resolvedAriaLabel}
      data-orientation={orientation}
      className={cx('nx-checkbox-group', className)}
    >
      {options
        ? options.map((opt) => (
            <Checkbox key={opt.value} value={opt.value} label={opt.label} description={opt.description} disabled={opt.disabled} />
          ))
        : children}
    </SdkCheckboxGroup>
  );

  return wrapWithField(groupControl, {
    label,
    hint,
    description,
    error: resolvedError,
    optional,
    required,
    labelTrailing,
    name,
    disabled,
    invalid: Boolean(resolvedError),
    fieldClassName,
  });
}

/** Multi-checkbox field group reporting `onValueChange` with the array of checked values. */
export const CheckboxGroup = Object.assign(CheckboxGroupRoot, {
  Item: Checkbox,
});

/* ============================================================================
 * RadioGroup
 * ========================================================================== */

/** Single option item for `RadioGroup`. */
export interface RadioOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  description?: React.ReactNode;
  disabled?: boolean;
}

/** Props for `RadioItem`. */
export interface RadioItemProps extends Omit<CleanElementProps<'span'>, 'children'> {
  value: string;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  label?: React.ReactNode;
  description?: React.ReactNode;
  wrapperClassName?: string;
  children?: React.ReactNode;
}

/** Single radio dot option with optional label and description row. */
export function RadioItem({
  value,
  label,
  description,
  disabled,
  readOnly,
  required,
  ariaLabel,
  className,
  wrapperClassName,
  children,
  ...rest
}: RadioItemProps): React.JSX.Element | null {
  const resolvedAriaLabel = ariaLabel ?? (rest as { 'aria-label'?: string })['aria-label'];

  const dot = (
    <SdkRadio
      {...({
        ...rest,
        value,
        disabled,
        readOnly,
        required,
        'data-readonly': readOnly ? '' : undefined,
        'aria-label': resolvedAriaLabel,
        className: cx('nx-radio', className),
      } as unknown as React.ComponentProps<typeof SdkRadio>)}
    >
      {children ?? <SdkRadioIndicator className="nx-radio-indicator" />}
    </SdkRadio>
  );

  if (label === undefined && description === undefined) {
    return dot;
  }

  return (
    <label data-disabled={disabled ? '' : undefined} className={cx('nx-check-row', wrapperClassName)}>
      {dot}
      <span className="nx-check-copy">
        {label !== undefined ? <span className="nx-check-label">{label}</span> : null}
        {description !== undefined ? <span className="nx-check-description">{description}</span> : null}
      </span>
    </label>
  );
}

function RadioDotPart({
  value,
  disabled,
  ariaLabel,
  className,
  ...props
}: CleanElementProps<'span'> & { value: string; disabled?: boolean }) {
  return (
    <SdkRadio
      {...({
        ...props,
        value,
        disabled,
        'aria-label': ariaLabel,
        className: cx('nx-radio', className),
      } as unknown as React.ComponentProps<typeof SdkRadio>)}
    />
  );
}

function RadioIndicatorPart({ ariaLabel, className, ...props }: CleanElementProps<'span'>) {
  return <SdkRadioIndicator aria-label={ariaLabel} className={cx('nx-radio-indicator', className)} {...props} />;
}

/** Props for the `RadioGroup` single-selection field. */
export interface RadioGroupProps<T extends string = string> extends Omit<CleanElementProps<'div'>, 'defaultValue'>, FieldFrameProps {
  options?: ReadonlyArray<RadioOption<T>>;
  value?: T;
  defaultValue?: T;
  onValueChange?: (value: T) => void;
  name?: string;
  disabled?: boolean;
  readOnly?: boolean;
  orientation?: 'vertical' | 'horizontal';
  fieldClassName?: string;
}

function RadioGroupRoot<T extends string = string>(props: RadioGroupProps<T>): React.JSX.Element {
  const {
    options,
    value,
    defaultValue,
    onValueChange,
    orientation = 'vertical',
    label,
    hint,
    description,
    error,
    problem,
    optional,
    required,
    labelTrailing,
    fieldClassName,
    disabled,
    readOnly,
    name,
    ariaLabel,
    className,
    children,
    ...rest
  } = props;

  const resolvedAriaLabel = ariaLabel ?? (props as unknown as { 'aria-label'?: string })['aria-label'];
  const resolvedError = problem ?? error;

  const groupControl = (
    <SdkRadioGroup<T>
      {...rest}
      value={value}
      defaultValue={defaultValue}
      onValueChange={
        onValueChange
          ? (next) => {
              if (next !== null) onValueChange(next);
            }
          : undefined
      }
      disabled={disabled}
      readOnly={readOnly}
      required={required}
      name={name}
      aria-label={resolvedAriaLabel}
      data-orientation={orientation}
      className={cx('nx-radio-group', className)}
    >
      {options
        ? options.map((opt) => (
            <RadioItem key={opt.value} value={opt.value} label={opt.label} description={opt.description} disabled={opt.disabled} />
          ))
        : children}
    </SdkRadioGroup>
  );

  return wrapWithField(groupControl, {
    label,
    hint,
    description,
    error: resolvedError,
    optional,
    required,
    labelTrailing,
    name,
    disabled,
    invalid: Boolean(resolvedError),
    fieldClassName,
  });
}

/** Exclusive radio button group reporting `onValueChange` with arrow-key roving focus. */
export const RadioGroup = Object.assign(RadioGroupRoot, {
  Item: RadioItem,
  Radio: RadioDotPart,
  Indicator: RadioIndicatorPart,
});

/* ============================================================================
 * Rating
 * ========================================================================== */

/** Props for the `Rating` star-score selector. */
export interface RatingProps extends Omit<CleanElementProps<'div'>, 'defaultValue' | 'children'>, FieldFrameProps {
  value?: number | null;
  defaultValue?: number | null;
  onValueChange?: (value: number | null) => void;
  max?: number;
  allowHalf?: boolean;
  allowClear?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  name?: string;
  formatValueLabel?: (value: number, max: number) => string;
  size?: ControlSize;
  showValue?: boolean;
  fieldClassName?: string;
  children?: React.ReactNode;
}

const RATING_ICON_SIZES: Record<ControlSize, number> = {
  xs: 14,
  sm: 16,
  md: 20,
  lg: 24,
};

function RatingItemPart({ ariaLabel, className, ...props }: CleanElementProps<'span'>) {
  return <SdkRatingItem aria-label={ariaLabel} className={cx('nx-rating-item', className)} {...props} />;
}

function RatingRoot(props: RatingProps): React.JSX.Element {
  const {
    size = 'md',
    showValue = false,
    max = 5,
    allowHalf,
    allowClear,
    value,
    defaultValue,
    onValueChange,
    formatValueLabel,
    label,
    hint,
    description,
    error,
    problem,
    optional,
    required,
    labelTrailing,
    fieldClassName,
    disabled,
    readOnly,
    name,
    ariaLabel,
    className,
    children,
    ...rest
  } = props;

  const resolvedAriaLabel = ariaLabel ?? (props as unknown as { 'aria-label'?: string })['aria-label'];
  const legacyGetValueLabel = (props as unknown as { getValueLabel?: (value: number, max: number) => string }).getValueLabel;
  const resolvedFormatLabel = formatValueLabel ?? legacyGetValueLabel;
  const resolvedError = problem ?? error;

  const [internalScore, setInternalScore] = React.useState<number | null>(() => value ?? defaultValue ?? null);
  const activeScore = value !== undefined ? value : internalScore;
  const iconPx = RATING_ICON_SIZES[size];

  const handleChange = React.useCallback(
    (next: number | null) => {
      if (value === undefined) {
        setInternalScore(next);
      }
      onValueChange?.(next);
    },
    [value, onValueChange],
  );

  const ratingControl = (
    <div className="nx-rating-row" data-size={size}>
      <SdkRating
        {...rest}
        max={max}
        {...({ allowHalf, allowClear } as Record<string, unknown>)}
        value={value}
        defaultValue={defaultValue}
        onValueChange={handleChange}
        getValueLabel={resolvedFormatLabel ? (v) => resolvedFormatLabel(v, max) : undefined}
        disabled={disabled}
        readOnly={readOnly}
        required={required}
        name={name}
        aria-label={resolvedAriaLabel}
        className={cx('nx-rating', className)}
      >
        {children ?? (
          <SdkRatingItem className="nx-rating-item">
            {(state) => (
              <span
                className="nx-rating-star"
                data-filled={state.fill > 0 ? '' : undefined}
                data-highlighted={state.highlighted ? '' : undefined}
              >
                <Icon name="star" size={iconPx} weight="regular" className="nx-rating-star-empty" />
                {state.fill > 0 ? (
                  <span className="nx-rating-star-fill" style={{ width: `${Math.round(state.fill * 100)}%` }} aria-hidden="true">
                    <Icon name="star" size={iconPx} weight="bold" />
                  </span>
                ) : null}
              </span>
            )}
          </SdkRatingItem>
        )}
      </SdkRating>
      {showValue ? <span className="nx-rating-readout">{activeScore !== null ? `${activeScore} / ${max}` : `— / ${max}`}</span> : null}
    </div>
  );

  return wrapWithField(ratingControl, {
    label,
    hint,
    description,
    error: resolvedError,
    optional,
    required,
    labelTrailing,
    name,
    disabled,
    invalid: Boolean(resolvedError),
    fieldClassName,
  });
}

/** Star rating selector supporting half-star precision, keyboard arrows, and numeric readout. */
export const Rating = Object.assign(RatingRoot, {
  Root: RatingRoot,
  Item: RatingItemPart,
});

/* ============================================================================
 * RangeSlider (dual-thumb range with optional synced min/max editable inputs)
 * ========================================================================== */

/** Props for the dual-thumb `RangeSlider` range control. */
export interface RangeSliderProps extends Omit<CleanElementProps<'div'>, 'defaultValue' | 'prefix'>, FieldFrameProps {
  /** Controlled `[min, max]` tuple. */
  value?: readonly [number, number];
  /** Uncontrolled starting `[min, max]` tuple (defaults to `[min, max]`). */
  defaultValue?: readonly [number, number];
  /** Fires on every thumb drag step or committed input edit with `[low, high]`. */
  onValueChange?: (value: [number, number]) => void;
  /** Fires when thumb dragging ends or an input edit commits. */
  onValueCommit?: (value: [number, number]) => void;
  min: number;
  max: number;
  step?: number;
  /** Minimum steps enforced between low and high thumbs (default `0`). */
  minStepsBetweenThumbs?: number;
  /** Built-in numeric format preset (`'number' | 'money' | 'percent'`). */
  format?: 'number' | 'money' | 'percent';
  /** ISO currency code for `format="money"` (defaults to `'USD'`). */
  currency?: string;
  locale?: string;
  /** Custom bound/value formatter overriding `format`. */
  formatValue?: (n: number) => string;
  /** Leading adornment inside the editable boxes (auto currency symbol when `format="money"`). */
  prefix?: React.ReactNode;
  /** Trailing adornment inside the editable boxes (auto `'%'` when `format="percent"`). */
  suffix?: React.ReactNode;
  /** Render synced editable min/max text boxes above the track (defaults to `true`). */
  inputs?: boolean;
  /** Render formatted `min` and `max` end labels below the track (defaults to `true`). */
  showBounds?: boolean;
  /** Accessible label for the minimum thumb and input (defaults to `'Minimum'`). */
  minLabel?: string;
  /** Accessible label for the maximum thumb and input (defaults to `'Maximum'`). */
  maxLabel?: string;
  name?: string;
  disabled?: boolean;
  readOnly?: boolean;
  fieldClassName?: string;
}

const rangeFormatters = new Map<string, Intl.NumberFormat>();
const rangeCurrencySymbols = new Map<string, string>();

function cachedRangeFormatter(key: string, tag: string | undefined, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  let fmt = rangeFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(tag, options);
    if (rangeFormatters.size >= 64) rangeFormatters.delete(rangeFormatters.keys().next().value!);
    rangeFormatters.set(key, fmt);
  }
  return fmt;
}

function formatRangeValue(n: number, format: 'number' | 'money' | 'percent' | undefined, locale?: string, currency = 'USD'): string {
  const tag = resolveLocale(locale);
  if (format === 'percent')
    return cachedRangeFormatter(`pct:${tag ?? ''}`, tag, { style: 'percent', maximumFractionDigits: 1 }).format(n / 100);
  if (format === 'money')
    return cachedRangeFormatter(`cur:${tag ?? ''}:${currency}`, tag, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
  return cachedRangeFormatter(`num:${tag ?? ''}`, tag).format(n);
}

function currencySymbolFor(locale?: string, currency = 'USD'): string {
  const tag = resolveLocale(locale);
  const key = `${tag ?? ''}:${currency}`;
  let symbol = rangeCurrencySymbols.get(key);
  if (symbol === undefined) {
    const fmt = cachedRangeFormatter(`cur:${key}`, tag, { style: 'currency', currency, maximumFractionDigits: 0 });
    symbol = fmt.formatToParts(0).find((p) => p.type === 'currency')?.value ?? '$';
    if (rangeCurrencySymbols.size >= 64) rangeCurrencySymbols.delete(rangeCurrencySymbols.keys().next().value!);
    rangeCurrencySymbols.set(key, symbol);
  }
  return symbol;
}

function parseNumericDraft(raw: string): number | null {
  const cleaned = raw.replace(/[^\d.-]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === '-.') return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function snapToStep(n: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, n));
  if (step <= 0) return clamped;
  const snapped = min + Math.round((clamped - min) / step) * step;
  return Math.min(max, Math.max(min, Number(snapped.toFixed(10))));
}

/** Dual-thumb numeric range slider with optional synced editable min/max inputs and formatted end labels. */
export function RangeSlider(props: RangeSliderProps): React.JSX.Element {
  const {
    value,
    defaultValue,
    onValueChange,
    onValueCommit,
    min,
    max,
    step = 1,
    minStepsBetweenThumbs = 0,
    format,
    currency = 'USD',
    locale,
    formatValue,
    prefix,
    suffix,
    inputs = true,
    showBounds = true,
    minLabel = 'Minimum',
    maxLabel = 'Maximum',
    label,
    hint,
    description,
    error,
    problem,
    optional,
    required,
    labelTrailing,
    fieldClassName,
    name,
    disabled,
    readOnly,
    ariaLabel,
    className,
    ...rest
  } = props;

  const isControlled = value !== undefined;
  const [internal, setInternal] = React.useState<[number, number]>(() => [
    defaultValue ? snapToStep(defaultValue[0], min, max, step) : min,
    defaultValue ? snapToStep(defaultValue[1], min, max, step) : max,
  ]);
  const current: [number, number] = isControlled ? [value[0], value[1]] : internal;
  const minGap = minStepsBetweenThumbs * step;

  const tag = resolveLocale(locale);
  const formatBound = React.useCallback(
    (n: number) => (formatValue ? formatValue(n) : formatRangeValue(n, format, locale, currency)),
    [formatValue, format, locale, currency],
  );
  const formatInputNumber = React.useCallback((n: number) => cachedRangeFormatter(`num:${tag ?? ''}`, tag).format(n), [tag]);

  const [lowDraft, setLowDraft] = React.useState<string | null>(null);
  const [highDraft, setHighDraft] = React.useState<string | null>(null);

  const emit = React.useCallback(
    (next: [number, number], commit = false) => {
      if (!isControlled) setInternal(next);
      onValueChange?.(next);
      if (commit) onValueCommit?.(next);
    },
    [isControlled, onValueChange, onValueCommit],
  );

  const commitEdge = (edge: 0 | 1, raw: string) => {
    const parsed = parseNumericDraft(raw);
    if (edge === 0) setLowDraft(null);
    else setHighDraft(null);
    if (parsed === null) return;
    if (edge === 0) {
      const hi = current[1];
      const lo = snapToStep(Math.min(parsed, hi - minGap), min, max, step);
      if (lo !== current[0]) emit([lo, hi], true);
    } else {
      const lo = current[0];
      const hi = snapToStep(Math.max(parsed, lo + minGap), min, max, step);
      if (hi !== current[1]) emit([lo, hi], true);
    }
  };

  const resolvedPrefix = prefix !== undefined ? prefix : format === 'money' ? currencySymbolFor(locale, currency) : undefined;
  const resolvedSuffix = suffix !== undefined ? suffix : format === 'percent' ? '%' : undefined;
  const resolvedAriaLabel = ariaLabel ?? (props as unknown as { 'aria-label'?: string })['aria-label'];
  const resolvedError = problem ?? error;

  const control = (
    <div
      {...rest}
      className={cx('nx-range-slider', className)}
      data-disabled={disabled ? '' : undefined}
      data-readonly={readOnly ? '' : undefined}
    >
      {inputs && (
        <div className="nx-range-slider-inputs">
          <label className="nx-range-slider-box">
            {resolvedPrefix !== undefined && (
              <span className="nx-range-slider-affix" aria-hidden="true">
                {resolvedPrefix}
              </span>
            )}
            <input
              type="text"
              inputMode="decimal"
              className="nx-range-slider-input"
              aria-label={typeof label === 'string' ? `${label} ${minLabel.toLowerCase()}` : minLabel}
              value={lowDraft ?? formatInputNumber(current[0])}
              disabled={disabled}
              readOnly={readOnly}
              onFocus={(e) => {
                setLowDraft(String(current[0]));
                e.currentTarget.select();
              }}
              onChange={(e) => setLowDraft(e.target.value)}
              onBlur={(e) => commitEdge(0, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitEdge(0, e.currentTarget.value);
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  setLowDraft(null);
                  e.currentTarget.blur();
                }
              }}
            />
            {resolvedSuffix !== undefined && (
              <span className="nx-range-slider-affix" aria-hidden="true">
                {resolvedSuffix}
              </span>
            )}
          </label>
          <span className="nx-range-slider-sep" aria-hidden="true">
            –
          </span>
          <label className="nx-range-slider-box">
            {resolvedPrefix !== undefined && (
              <span className="nx-range-slider-affix" aria-hidden="true">
                {resolvedPrefix}
              </span>
            )}
            <input
              type="text"
              inputMode="decimal"
              className="nx-range-slider-input"
              aria-label={typeof label === 'string' ? `${label} ${maxLabel.toLowerCase()}` : maxLabel}
              value={highDraft ?? formatInputNumber(current[1])}
              disabled={disabled}
              readOnly={readOnly}
              onFocus={(e) => {
                setHighDraft(String(current[1]));
                e.currentTarget.select();
              }}
              onChange={(e) => setHighDraft(e.target.value)}
              onBlur={(e) => commitEdge(1, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitEdge(1, e.currentTarget.value);
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') {
                  setHighDraft(null);
                  e.currentTarget.blur();
                }
              }}
            />
            {resolvedSuffix !== undefined && (
              <span className="nx-range-slider-affix" aria-hidden="true">
                {resolvedSuffix}
              </span>
            )}
          </label>
        </div>
      )}
      <SdkSlider<number[]>
        value={[current[0], current[1]]}
        min={min}
        max={max}
        step={step}
        minStepsBetweenThumbs={minStepsBetweenThumbs}
        disabled={disabled}
        readOnly={readOnly}
        required={required}
        name={name}
        aria-label={resolvedAriaLabel}
        className="nx-range-slider-root"
        onValueChange={(next) => {
          const tuple: [number, number] = [next[0] ?? min, next[1] ?? max];
          if (!isControlled) setInternal(tuple);
          onValueChange?.(tuple);
        }}
        onValueCommit={(next) => {
          const tuple: [number, number] = [next[0] ?? min, next[1] ?? max];
          onValueCommit?.(tuple);
        }}
      >
        <SdkSliderControl className="nx-range-slider-control">
          <SdkSliderTrack className="nx-range-slider-track">
            <SdkSliderIndicator className="nx-range-slider-indicator" />
            <SdkSliderThumb
              index={0}
              className="nx-range-slider-thumb"
              aria-label={typeof label === 'string' ? `${label} ${minLabel.toLowerCase()}` : minLabel}
            />
            <SdkSliderThumb
              index={1}
              className="nx-range-slider-thumb"
              aria-label={typeof label === 'string' ? `${label} ${maxLabel.toLowerCase()}` : maxLabel}
            />
          </SdkSliderTrack>
        </SdkSliderControl>
      </SdkSlider>
      {showBounds && (
        <div className="nx-range-slider-ends" aria-hidden="true">
          <span>{formatBound(min)}</span>
          <span>{formatBound(max)}</span>
        </div>
      )}
    </div>
  );

  return wrapWithField(control, {
    label,
    hint,
    description,
    error: resolvedError,
    optional,
    required,
    labelTrailing,
    name,
    disabled,
    invalid: Boolean(resolvedError),
    fieldClassName,
  });
}

export {
  CheckCards,
  Checkbox,
  ChoiceCards,
  Consent,
  Dropdown,
  MultiDropdown,
  MultiSelect,
  Select,
  Slider,
  Switch,
  Typeahead,
  YesNo,
  type CheckCard,
  type CheckCardsProps,
  type CheckboxProps,
  type ChoiceCardsProps,
  type ChoiceOption,
  type ConsentProps,
  type DropdownAction,
  type DropdownChange,
  type DropdownItem,
  type DropdownProps,
  type MultiDropdownProps,
  type MultiSelectProps,
  type SelectOption,
  type SelectProps,
  type SliderProps,
  type SwitchProps,
  type TypeaheadProps,
  type TypeaheadReason,
  type YesNoProps,
};
