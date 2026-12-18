/** Proportional bar meter (`Meter`) isolated from `@ui-sdk/react/toast`. */
'use client';

import { slotted } from '../internal/uiKitContext.js';
import {
  Meter as SdkMeter,
  MeterIndicator as SdkMeterIndicator,
  MeterLabel as SdkMeterLabel,
  MeterTrack as SdkMeterTrack,
  MeterValue as SdkMeterValue,
} from '@ui-sdk/react/meter';
import type { CSSProperties, ComponentProps, ReactNode, Ref } from 'react';
import { cx, toDataTone, toKitTone, type ControlSize, type Tone } from '../internal/cx.js';
import { useSurfaceSeam } from '../internal/surfaceSeam.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<ComponentProps<T>, 'onChange' | 'aria-label' | 'inlist'> & {
  ariaLabel?: string;
};

/** Size alias for `Meter`. */
export type GaugeSize = ControlSize;

/** Props for the unified `Meter` component. */
export interface MeterProps {
  value: number;
  min?: number;
  max?: number;
  indeterminate?: boolean;
  tone?: Tone;
  label?: ReactNode;
  ariaLabel?: string;
  'aria-labelledby'?: string;
  valueLabel?: string;
  formatValue?: (value: number) => string;
  format?: 'number' | 'percent';
  showValue?: boolean;
  size?: ControlSize;
  fluid?: boolean;
  locale?: string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLElement>;
  children?: ReactNode;
}

function MeterTrackPart({ ariaLabel, className, ...props }: CleanElementProps<'div'>) {
  return <SdkMeterTrack aria-label={ariaLabel} className={cx('pct-bar nx-gauge-track', className)} {...props} />;
}

function MeterIndicatorPart({ ariaLabel, className, ...props }: CleanElementProps<'div'>) {
  return <SdkMeterIndicator aria-label={ariaLabel} className={cx('pct-fill nx-gauge-indicator', className)} {...props} />;
}

function MeterLabelPart({ ariaLabel, className, ...props }: CleanElementProps<'span'>) {
  return <SdkMeterLabel aria-label={ariaLabel} className={cx('nx-gauge-label', className)} {...props} />;
}

function MeterValuePart({ ariaLabel, className, ...props }: CleanElementProps<'span'>) {
  return <SdkMeterValue aria-label={ariaLabel} className={cx('num-value nx-gauge-value', className)} {...props} />;
}

function MeterBase(props: MeterProps) {
  const {
    label,
    value,
    min = 0,
    max = 100,
    indeterminate = false,
    showValue = false,
    formatValue,
    format,
    locale,
    tone,
    size = 'md',
    fluid = false,
    ariaLabel,
    'aria-labelledby': ariaLabelledby,
    valueLabel,
    className,
    style,
    ref,
    children,
  } = props;

  const seam = useSurfaceSeam();
  const rawAriaLabel = ariaLabel ?? (props as { 'aria-label'?: string })['aria-label'];
  const rawSize = size as string;
  const isFluid = fluid || rawSize === 'fluid';
  const resolvedSize: ControlSize = rawSize === 'fluid' ? 'md' : size;
  const kitTone = toKitTone(tone);
  const dataTone = toDataTone(tone) ?? 'accent';
  const dataStatus = indeterminate ? 'indeterminate' : undefined;

  const fmt =
    formatValue ??
    (format
      ? (num: number) =>
          seam?.formatPreset?.(num, format, locale) ??
          (format === 'percent' ? `${Math.round(num)}%` : locale ? new Intl.NumberFormat(locale).format(num) : String(num))
      : undefined);

  const resolvedAriaLabel =
    rawAriaLabel ?? (typeof label === 'string' ? label : label === undefined && ariaLabelledby === undefined ? 'Meter' : undefined);

  if (children !== undefined) {
    return (
      <SdkMeter
        ref={ref as Ref<HTMLDivElement>}
        value={value}
        min={min}
        max={max}
        format={fmt}
        locale={locale}
        getValueLabel={valueLabel ? () => valueLabel : undefined}
        aria-label={resolvedAriaLabel}
        aria-labelledby={ariaLabelledby}
        data-slot="meter"
        data-status={dataStatus}
        data-tone={dataTone}
        data-size={resolvedSize}
        className={cx('meter-wrap nx-meter', kitTone && `meter-${kitTone}`, isFluid && 'meter-fluid', className)}
        style={style}
      >
        {children}
      </SdkMeter>
    );
  }

  const span = max - min;
  const fill = span > 0 && Number.isFinite(value) ? Math.max(0, Math.min(100, ((value - min) / span) * 100)) : 0;

  if (showValue || indeterminate) {
    const formattedValue = fmt ? fmt(value) : String(value);
    return (
      <div
        ref={ref as Ref<HTMLDivElement>}
        role="meter"
        aria-valuenow={indeterminate || !Number.isFinite(value) ? undefined : Math.max(min, Math.min(max, value))}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuetext={valueLabel}
        aria-label={resolvedAriaLabel}
        aria-labelledby={ariaLabelledby}
        data-slot="meter"
        data-status={dataStatus}
        data-tone={dataTone}
        data-size={resolvedSize}
        className={cx('meter-wrap nx-meter', kitTone && `meter-${kitTone}`, isFluid && 'meter-fluid', className)}
        style={style}
      >
        {(label !== undefined || showValue) && (
          <div className="nx-gauge-header">
            {label !== undefined && <span className="nx-gauge-label">{label}</span>}
            {showValue && <span className="num-value nx-gauge-value">{formattedValue}</span>}
          </div>
        )}
        <div className="pct-bar nx-gauge-track">
          <div className="pct-fill nx-gauge-indicator" style={indeterminate ? undefined : { width: `${fill}%` }} />
        </div>
      </div>
    );
  }

  return (
    <span
      ref={ref as Ref<HTMLSpanElement>}
      role="meter"
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={valueLabel}
      aria-label={resolvedAriaLabel}
      aria-labelledby={ariaLabelledby}
      data-slot="meter"
      data-tone={dataTone}
      data-size={resolvedSize}
      className={cx('meter-wrap', kitTone && `meter-${kitTone}`, isFluid && 'meter-fluid', className)}
      style={style}
    >
      <span className="pct-bar nx-gauge-track">
        <span className="pct-fill nx-gauge-indicator" style={{ width: `${fill}%` }} />
      </span>
      {label !== undefined && <span className="num-value">{label}</span>}
    </span>
  );
}

/** Proportional bar meter supporting inline kit layout, labeled header gauge layout, and compound subparts. */
export const Meter = Object.assign(slotted('Meter', MeterBase), {
  Root: MeterBase,
  Track: MeterTrackPart,
  Indicator: MeterIndicatorPart,
  Label: MeterLabelPart,
  Value: MeterValuePart,
});
