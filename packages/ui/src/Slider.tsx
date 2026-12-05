/**
 * An amount set by a slider and read out in a box above it, with the range's ends labelled. The slider is the
 * browser's own range input, so the arrows, Home, End and the Page keys are the platform's, and it is the control of
 * UI SDK's field around it, which hands it its id, its name and what describes it as it does a text box. It is not
 * UI SDK's slider: that one is a track and a thumb over an input of its own whose id it decides, where this control
 * is one labelable element that takes the id a caller gives it. Props only. Preview: @mistriwork/ui is Preview at 1.0.
 */
import { FieldControl } from '@ui-sdk/react/field';
import { useState, type ChangeEvent, type CSSProperties, type ReactNode, type Ref } from 'react';
import { changeDetails, type ChangeDetails } from './changeDetails.js';
import type { FieldFrame } from './fieldFrame.js';
import { grouped } from './masks.js';
import { Frame } from './internal/Frame.js';
import { resolveLocale } from './internal/locale.js';
import { useSurfaceSeam } from './internal/surfaceSeam.js';
import { slotted } from './internal/uiKitContext.js';

/** Props for the `Slider` numeric range control. */
export interface SliderProps extends FieldFrame {
  value: number;
  onValueChange?: (value: number, details: ChangeDetails<'slide'>) => void;
  min: number;
  max: number;
  step?: number;
  /** Custom value formatter overriding `format` preset and default grouped integer readout. */
  formatValue?: (n: number) => string;
  /** Built-in numeric format preset (`'number' | 'money' | 'percent'`). */
  format?: 'number' | 'money' | 'percent';
  /** ISO currency code for `format="money"`, as `FormattedValue` and `LineItemsEditor` take theirs. Defaults to `'USD'`. */
  currency?: string;
  locale?: string;
  /** Render a synced editable text input above the slider track instead of a static readout. */
  editable?: boolean;
  /** Leading adornment inside the editable box (auto currency symbol when `format="money"`). */
  prefix?: ReactNode;
  /** Trailing adornment inside the editable box (auto `'%'` when `format="percent"`). */
  suffix?: ReactNode;
  disabled?: boolean;
  ref?: Ref<HTMLInputElement>;
}

const sliderFormatters = new Map<string, Intl.NumberFormat>();
const sliderCurrencySymbols = new Map<string, string>();

function cachedSliderFormatter(key: string, tag: string | undefined, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  let fmt = sliderFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(tag, options);
    if (sliderFormatters.size >= 64) sliderFormatters.delete(sliderFormatters.keys().next().value!);
    sliderFormatters.set(key, fmt);
  }
  return fmt;
}

function formatSliderPreset(n: number, preset: 'number' | 'money' | 'percent', locale?: string, currency = 'USD'): string {
  const tag = resolveLocale(locale);
  if (preset === 'percent') {
    return cachedSliderFormatter(`pct:${tag ?? ''}`, tag, { style: 'percent', maximumFractionDigits: 1 }).format(n / 100);
  }
  if (preset === 'money') {
    return cachedSliderFormatter(`cur:${tag ?? ''}:${currency}`, tag, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
  }
  return cachedSliderFormatter(`num:${tag ?? ''}`, tag).format(n);
}

function sliderCurrencySymbol(locale?: string, currency = 'USD'): string {
  const tag = resolveLocale(locale);
  const key = `${tag ?? ''}:${currency}`;
  let symbol = sliderCurrencySymbols.get(key);
  if (symbol === undefined) {
    const fmt = cachedSliderFormatter(`cur:${key}`, tag, { style: 'currency', currency, maximumFractionDigits: 0 });
    symbol = fmt.formatToParts(0).find((p) => p.type === 'currency')?.value ?? '$';
    if (sliderCurrencySymbols.size >= 64) sliderCurrencySymbols.delete(sliderCurrencySymbols.keys().next().value!);
    sliderCurrencySymbols.set(key, symbol);
  }
  return symbol;
}

function DefaultSlider(props: SliderProps): ReactNode {
  const seam = useSurfaceSeam();
  const [draft, setDraft] = useState<string | null>(null);
  const legacyFormat = (props as { format?: unknown }).format;
  const say: (n: number) => string =
    props.formatValue ??
    (typeof legacyFormat === 'function'
      ? (legacyFormat as (n: number) => string)
      : props.format
        ? (n: number) =>
            /* A currency named on the slider is said as named; the host's preset takes no currency and would draw its own. */
            (props.currency ? undefined : seam?.formatPreset?.(n, props.format!, props.locale)) ??
            formatSliderPreset(n, props.format!, props.locale, props.currency)
        : grouped);
  const span = props.max - props.min;
  const share = span > 0 ? ((props.value - props.min) / span) * 100 : 0;
  const step = props.step ?? 1;
  const resolvedPrefix =
    props.prefix !== undefined ? props.prefix : props.format === 'money' ? sliderCurrencySymbol(props.locale, props.currency) : undefined;
  const resolvedSuffix = props.suffix !== undefined ? props.suffix : props.format === 'percent' ? '%' : undefined;
  const localeTag = resolveLocale(props.locale);
  const formattedNumber = cachedSliderFormatter(`num:${localeTag ?? ''}`, localeTag).format(props.value);

  const emitValue = (next: number, event?: Event | { nativeEvent: Event }) => {
    const info = changeDetails('slide', event);
    const legacy = (props as { onChange?: (value: number, details: ChangeDetails<'slide'>) => void }).onChange;
    props.onValueChange?.(next, info);
    legacy?.(next, info);
  };

  const commitDraft = (raw: string, event?: Event | { nativeEvent: Event }) => {
    setDraft(null);
    const cleaned = raw.replace(/[^\d.-]/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === '-.') return;
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.min(props.max, Math.max(props.min, parsed));
    const snapped =
      step > 0
        ? Math.min(props.max, Math.max(props.min, Number((props.min + Math.round((clamped - props.min) / step) * step).toFixed(10))))
        : clamped;
    if (snapped !== props.value) emitValue(snapped, event);
  };

  return (
    <Frame {...props}>
      {props.editable ? (
        <label data-slot="slider-input-wrap">
          {resolvedPrefix !== undefined && (
            <span data-slot="slider-affix" aria-hidden="true">
              {resolvedPrefix}
            </span>
          )}
          <input
            type="text"
            inputMode="decimal"
            data-slot="slider-input"
            aria-label={typeof props.label === 'string' ? props.label : undefined}
            value={draft ?? formattedNumber}
            disabled={props.disabled}
            onFocus={(event) => {
              setDraft(String(props.value));
              event.currentTarget.select();
            }}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={(event) => commitDraft(event.target.value, event)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitDraft(event.currentTarget.value, event);
                event.currentTarget.blur();
              } else if (event.key === 'Escape') {
                setDraft(null);
                event.currentTarget.blur();
              }
            }}
          />
          {resolvedSuffix !== undefined && (
            <span data-slot="slider-affix" aria-hidden="true">
              {resolvedSuffix}
            </span>
          )}
        </label>
      ) : (
        <div data-slot="slider-readout" aria-hidden="true">
          {say(props.value)}
        </div>
      )}
      <FieldControl
        id={props.id}
        ref={props.ref}
        type="range"
        data-kind="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        disabled={props.disabled}
        aria-valuetext={say(props.value)}
        style={{ '--range-share': `${share}%` } as CSSProperties}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          emitValue(Number(event.target.value), event);
        }}
      />
      <div data-slot="slider-ends" aria-hidden="true">
        <span>{say(props.min)}</span>
        <span>{say(props.max)}</span>
      </div>
    </Frame>
  );
}

/** Framed numeric range slider with live readout (or synced editable input) and labelled min/max bounds. */
export const Slider = slotted('Slider', DefaultSlider, { onValueChange: [1, 'slide'] });
