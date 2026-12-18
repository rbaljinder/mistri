/** Unified `SegmentedControl` radio pill bar isolated from `@ui-sdk/react/toggle` and `@ui-sdk/react/toolbar`. */
import { slotted } from '../internal/uiKitContext.js';
import * as React from 'react';
import { SegmentedControl as SdkSegmentedControl, SegmentedControlItem as SdkSegmentedControlItem } from '@ui-sdk/react/segmented-control';
import { cx, type ControlSize } from '../internal/cx.js';

/** Single exclusive choice in `SegmentedControl`. */
export interface SegmentOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  count?: React.ReactNode;
  /** Accessible name when `label` is non-text or abbreviated. */
  ariaLabel?: string;
  name?: string;
  disabled?: boolean;
}

/** Alias for `SegmentOption`. */
export type SegmentedControlOption<T extends string = string> = SegmentOption<T>;

/** Props for the unified `SegmentedControl` radio pill bar. */
export interface SegmentedControlProps<T extends string = string> {
  options: ReadonlyArray<SegmentOption<T>>;
  value?: T;
  defaultValue?: T;
  onValueChange?: (value: T) => void;
  /** Accessible name for the radio group (`ariaLabel` preferred; `label` supported for parity). */
  ariaLabel?: string;
  label?: string;
  size?: ControlSize;
  block?: boolean;
  disabled?: boolean;
  orientation?: 'horizontal' | 'vertical';
  className?: string;
  style?: React.CSSProperties;
  ref?: React.Ref<HTMLDivElement>;
}

function DefaultSegmentedControl<T extends string = string>(props: SegmentedControlProps<T>): React.JSX.Element {
  const {
    options,
    value: controlledValue,
    defaultValue,
    onValueChange,
    ariaLabel,
    label,
    size = 'md',
    block = false,
    disabled = false,
    orientation = 'horizontal',
    className,
    style,
    ref,
  } = props;

  const legacyOnChange = (props as unknown as { onChange?: (value: T) => void }).onChange;
  const rawAriaLabel = ariaLabel ?? label ?? (props as unknown as { 'aria-label'?: string })['aria-label'];
  const [uncontrolled, setUncontrolled] = React.useState<T | undefined>(() => defaultValue ?? options[0]?.value);
  const currentValue = controlledValue !== undefined ? controlledValue : uncontrolled;

  const commit = (next: T) => {
    if (disabled) return;
    if (controlledValue === undefined) setUncontrolled(next);
    if (onValueChange) onValueChange(next);
    else legacyOnChange?.(next);
  };

  const said = (option: SegmentOption<T>) => {
    const base = typeof option.label === 'string' ? option.label : (option.ariaLabel ?? option.name ?? option.value);
    return `${base}${option.count === undefined || option.count === null ? '' : ` (${String(option.count)})`}`;
  };

  const folds = options.length > 4;

  return (
    <>
      <SdkSegmentedControl
        ref={ref}
        value={currentValue}
        onValueChange={(next) => {
          if (next !== null && next !== undefined) commit(next as T);
        }}
        disabled={disabled}
        orientation={orientation}
        aria-label={rawAriaLabel}
        data-size={size}
        data-block={block ? '' : undefined}
        className={cx(
          'kit-segmented nx-segmented-control',
          (size === 'sm' || size === 'xs') && 'kit-segmented-compact',
          folds && 'kit-segmented-folds',
          className,
        )}
        style={style}
      >
        {options.map((option) => {
          const itemDisabled = disabled || Boolean(option.disabled);
          return (
            <SdkSegmentedControlItem
              key={option.value}
              value={option.value}
              disabled={itemDisabled}
              aria-label={option.ariaLabel ?? option.name}
              className="kit-segment nx-segmented-item"
            >
              {option.icon ? (
                <span className="nx-segmented-icon" aria-hidden="true">
                  {option.icon}
                </span>
              ) : null}
              <span>{option.label}</span>
              {option.count !== undefined && option.count !== null && (
                <span className="kit-segment-count nx-segmented-count">{option.count}</span>
              )}
            </SdkSegmentedControlItem>
          );
        })}
      </SdkSegmentedControl>
      {folds && (
        <select
          data-slot="input"
          className={cx('kit-segmented-pick', className)}
          aria-label={rawAriaLabel}
          disabled={disabled}
          value={options.some((option) => option.value === currentValue) ? currentValue : ''}
          onChange={(event) => commit(event.target.value as T)}
        >
          {!options.some((option) => option.value === currentValue) && <option value="" disabled hidden />}
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {said(option)}
            </option>
          ))}
        </select>
      )}
    </>
  );
}
/** Exclusive radio pill bar backed by `@ui-sdk/react/segmented-control`, folding to a native `<select>` past four options on narrow viewports. */
export const SegmentedControl = slotted('SegmentedControl', DefaultSegmentedControl);
