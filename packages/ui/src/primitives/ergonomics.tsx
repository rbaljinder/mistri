/** Ergonomic display, status, loading, accessibility, and scope-switching primitives. */
'use client';

import type * as React from 'react';
import {
  cloneElement,
  isValidElement,
  useId,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { cx, toDataTone, type ControlSize, type Tone } from '../internal/cx.js';
import { Select } from '../Select.js';
import { VisuallyHidden } from './display.js';
import { Skeleton } from './feedbackStatic.js';
import { SegmentedControl } from './segmentedControl.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<ComponentProps<T>, 'onChange' | 'aria-label' | 'inlist'> & {
  ariaLabel?: string;
};

/* ============================================================================
 * 1. PageHead — dynamic title/eyebrow/subtitle + stable action slot
 * ========================================================================== */

/** Props for the `PageHead` page header primitive. */
export interface PageHeadProps {
  title: ReactNode;
  eyebrow?: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  headingLevel?: 1 | 2 | 3;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLElement>;
}

/** Page header pairing a dynamic title, optional eyebrow/subtitle/metadata, and a stable action slot. */
export function PageHead({ title, eyebrow, subtitle, meta, actions, headingLevel = 1, className, style, ref }: PageHeadProps) {
  const HeadingTag = headingLevel === 1 ? 'h1' : headingLevel === 2 ? 'h2' : 'h3';
  return (
    <header ref={ref} className={cx('nx-page-head', className)} style={style}>
      <div className="nx-page-head-main">
        {eyebrow !== undefined && eyebrow !== null ? <div className="nx-page-head-eyebrow">{eyebrow}</div> : null}
        <HeadingTag className="nx-page-head-title">{title}</HeadingTag>
        {subtitle !== undefined && subtitle !== null ? <p className="nx-page-head-subtitle">{subtitle}</p> : null}
        {meta !== undefined && meta !== null ? <div className="nx-page-head-meta">{meta}</div> : null}
      </div>
      {actions !== undefined && actions !== null ? <div className="nx-page-head-actions">{actions}</div> : null}
    </header>
  );
}

/* ============================================================================
 * 2. Waiting — aria-hidden Skeleton + polite role="status" announcement
 * ========================================================================== */

/** Props for the `Waiting` accessible loading placeholder. */
export interface WaitingProps {
  /** Polite screen-reader status announcement while content loads. */
  label?: string;
  /** Number of skeleton rows to draw. */
  lines?: number;
  /** Visual placeholder layout variant. */
  variant?: 'lines' | 'card' | 'table';
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
}

/** Accessible loading placeholder combining an `aria-hidden` `Skeleton` with a polite `role="status"` announcement. */
export function Waiting({ label = 'Loading', lines = 3, variant = 'lines', className, style, ref }: WaitingProps) {
  const count = Math.max(1, Math.min(12, Math.floor(lines)));
  return (
    <div
      ref={ref}
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-variant={variant}
      className={cx('nx-waiting', className)}
      style={style}
    >
      <VisuallyHidden>{label}</VisuallyHidden>
      <div aria-hidden="true" className="nx-waiting-visual">
        {variant === 'card' ? (
          <div className="nx-waiting-card">
            <Skeleton height="1.25rem" width="45%" />
            <Skeleton lines={count} />
          </div>
        ) : variant === 'table' ? (
          <div className="nx-waiting-table">
            {Array.from({ length: count }, (_, idx) => (
              <div key={idx} className="nx-waiting-row">
                <Skeleton height="0.9rem" width="24%" />
                <Skeleton height="0.9rem" width="46%" />
                <Skeleton height="0.9rem" width="18%" />
              </div>
            ))}
          </div>
        ) : (
          <Skeleton lines={count} />
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * 3. WhyNot — touch-friendly aria-describedby disabled explanation
 * ========================================================================== */

/** Props for the `WhyNot` disabled-control explanation wrapper. */
export interface WhyNotProps {
  /** Human-readable explanation of why the wrapped control is unavailable. */
  reason?: ReactNode;
  /** Whether the explanation should be shown and linked via `aria-describedby`. Defaults to true when `reason` is set. */
  disabled?: boolean;
  /** Placement of the explanation relative to the control. */
  placement?: 'below' | 'inline';
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLSpanElement>;
}

/** Touch-friendly disabled explanation that links a visible reason to its control via `aria-describedby`. */
export function WhyNot({ reason, disabled, placement = 'below', children, className, style, ref }: WhyNotProps) {
  const reasonId = useId();
  const hasReason = reason !== undefined && reason !== null && reason !== '' && (disabled ?? true);

  let wired = children;
  if (hasReason && isValidElement(children)) {
    const childEl = children as ReactElement<Record<string, unknown>>;
    const existing = typeof childEl.props['aria-describedby'] === 'string' ? childEl.props['aria-describedby'] : undefined;
    const describedBy = existing ? `${existing} ${reasonId}` : reasonId;
    wired = cloneElement(childEl, { 'aria-describedby': describedBy });
  }

  return (
    <span ref={ref} data-placement={placement} className={cx('nx-why-not', className)} style={style}>
      {wired}
      {hasReason ? (
        <span id={reasonId} role="note" className="nx-why-not-reason">
          {reason}
        </span>
      ) : null}
    </span>
  );
}

/* ============================================================================
 * 4. ToneMark — WCAG 1.4.1 shape+color indicator
 * ========================================================================== */

/** Geometric shape drawn by `ToneMark` so status is distinguishable without color alone. */
export type ToneMarkShape = 'diamond' | 'square' | 'circle' | 'triangle';

/** Props for the `ToneMark` non-color-only status indicator. */
export interface ToneMarkProps {
  tone: Tone;
  /** Optional explicit shape override; defaults by tone (critical=diamond, warning=triangle, info=square, good/neutral=circle). */
  shape?: ToneMarkShape;
  /** Optional visible label drawn beside the shape. */
  label?: ReactNode;
  /** Screen-reader label when `label` is omitted. */
  ariaLabel?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLSpanElement>;
}

function defaultShapeForTone(tone: Tone): ToneMarkShape {
  const normalized = toDataTone(tone as string);
  if (normalized === 'critical') return 'diamond';
  if (normalized === 'warning') return 'triangle';
  if (normalized === 'info') return 'square';
  return 'circle';
}

/** WCAG 1.4.1 status indicator combining semantic color with a distinct geometric shape. */
export function ToneMark({ tone, shape, label, ariaLabel, size = 'md', className, style, ref }: ToneMarkProps) {
  const resolvedShape = shape ?? defaultShapeForTone(tone);
  const resolvedTone = toDataTone(tone as string) ?? 'neutral';
  const dim = size === 'sm' ? 8 : size === 'lg' ? 14 : 10;

  return (
    <span
      ref={ref}
      data-tone={resolvedTone}
      data-shape={resolvedShape}
      data-size={size}
      aria-label={label === undefined ? ariaLabel : undefined}
      role={label === undefined && ariaLabel ? 'img' : undefined}
      className={cx('nx-tone-mark', className)}
      style={style}
    >
      <svg width={dim} height={dim} viewBox="0 0 12 12" aria-hidden="true" focusable="false" className="nx-tone-mark-svg">
        {resolvedShape === 'diamond' ? (
          <polygon points="6,1 11,6 6,11 1,6" fill="currentColor" />
        ) : resolvedShape === 'square' ? (
          <rect x="2" y="2" width="8" height="8" rx="1" fill="currentColor" />
        ) : resolvedShape === 'triangle' ? (
          <polygon points="6,1.5 11,10.5 1,10.5" fill="currentColor" />
        ) : (
          <circle cx="6" cy="6" r="4.5" fill="currentColor" />
        )}
      </svg>
      {label !== undefined && label !== null ? <span className="nx-tone-mark-label">{label}</span> : null}
    </span>
  );
}

/* ============================================================================
 * 5. CountedLabel — tabular-nums tab/heading badge
 * ========================================================================== */

/** Props for the `CountedLabel` primitive. */
export interface CountedLabelProps {
  label: ReactNode;
  count: number;
  /** Optional cap above which the badge displays `<max>+`. */
  max?: number;
  tone?: Tone;
  /** Hide the count pill when `count === 0`. */
  hideZero?: boolean;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLSpanElement>;
}

/** Inline label paired with a `tabular-nums` count badge for tabs, queues, and section headings. */
export function CountedLabel({ label, count, max, tone = 'neutral', hideZero = false, className, style, ref }: CountedLabelProps) {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const showCount = !hideZero || safeCount > 0;
  const formatted = max !== undefined && safeCount > max ? `${max}+` : String(safeCount);
  return (
    <span ref={ref} className={cx('nx-counted-label', className)} style={style}>
      <span className="nx-counted-label-text">{label}</span>
      {showCount ? (
        <span className="nx-counted-label-badge" data-tone={toDataTone(tone as string) ?? 'neutral'}>
          {formatted}
        </span>
      ) : null}
    </span>
  );
}

/* ============================================================================
 * 6. LinkEndedCard — role="alert" expired/revoked link recovery card
 * ========================================================================== */

/** Reason a capability or shared link is no longer active. */
export type LinkEndedReason = 'expired' | 'revoked' | 'locked' | 'used' | 'invalid';

/** Props for the `LinkEndedCard` recovery surface. */
export interface LinkEndedCardProps {
  title: ReactNode;
  description?: ReactNode;
  reason?: LinkEndedReason;
  action?: ReactNode;
  supportHint?: ReactNode;
  tone?: Tone;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLElement>;
}

/** Accessible `role="alert"` recovery card shown when an external or capability link has expired, been revoked, or locked. */
export function LinkEndedCard({
  title,
  description,
  reason = 'expired',
  action,
  supportHint,
  tone,
  className,
  style,
  ref,
}: LinkEndedCardProps) {
  const resolvedTone = toDataTone((tone ?? (reason === 'locked' || reason === 'revoked' ? 'critical' : 'warning')) as string) ?? 'warning';
  return (
    <section
      ref={ref}
      role="alert"
      data-reason={reason}
      data-tone={resolvedTone}
      className={cx('nx-link-ended-card', className)}
      style={style}
    >
      <div className="nx-link-ended-head">
        <ToneMark tone={resolvedTone as Tone} size="lg" />
        <h2 className="nx-link-ended-title">{title}</h2>
      </div>
      {description !== undefined && description !== null ? <p className="nx-link-ended-desc">{description}</p> : null}
      {action !== undefined && action !== null ? <div className="nx-link-ended-action">{action}</div> : null}
      {supportHint !== undefined && supportHint !== null ? <p className="nx-link-ended-hint">{supportHint}</p> : null}
    </section>
  );
}

/* ============================================================================
 * 7. GhostTrigger — accessible <button> reset for <Popover trigger>
 * ========================================================================== */

/** Props for `GhostTrigger`, an unstyled accessible `<button type="button">` reset for popover/menu triggers. */
export interface GhostTriggerProps extends CleanElementProps<'button'> {
  children?: ReactNode;
}

/** Accessible unstyled `<button type="button">` reset for custom `<Popover trigger>` and menu anchors. */
export function GhostTrigger({ ariaLabel, className, type = 'button', ref, children, ...rest }: GhostTriggerProps) {
  return (
    <button ref={ref} type={type} aria-label={ariaLabel} className={cx('nx-ghost-trigger nx-focusable', className)} {...rest}>
      {children}
    </button>
  );
}

/* ============================================================================
 * 8. ScopeChoice — adaptive SegmentedControl (2-5), Select (>5), null (<2)
 * ========================================================================== */

/** Option descriptor for `ScopeChoice`. */
export interface ScopeChoiceOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

/** Props for `ScopeChoice`. */
export interface ScopeChoiceProps<T extends string = string> {
  options: ReadonlyArray<ScopeChoiceOption<T>>;
  value: T;
  onValueChange: (value: T) => void;
  ariaLabel: string;
  size?: ControlSize;
  /** Maximum number of options rendered as a `SegmentedControl` before switching to `Select` (default 5). */
  maxSegmented?: number;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
}

/** Adaptive scope selector: hidden for <2 options, `SegmentedControl` for 2–5 options, and `Select` for >5 options. */
export function ScopeChoice<T extends string = string>({
  options,
  value,
  onValueChange,
  ariaLabel,
  size = 'sm',
  maxSegmented = 5,
  disabled = false,
  className,
  style,
  ref,
}: ScopeChoiceProps<T>) {
  if (options.length < 2) return null;
  const threshold = Math.max(2, maxSegmented);
  const mode = options.length <= threshold ? 'segmented' : 'select';

  return (
    <div ref={ref} data-mode={mode} className={cx('nx-scope-choice', className)} style={style}>
      {mode === 'segmented' ? (
        <SegmentedControl
          ariaLabel={ariaLabel}
          size={size}
          disabled={disabled}
          value={value}
          onValueChange={(next) => onValueChange(next)}
          options={options.map((opt) => ({ value: opt.value, label: opt.label, disabled: opt.disabled }))}
        />
      ) : (
        <Select
          ariaLabel={ariaLabel}
          size={size}
          disabled={disabled}
          value={value}
          onValueChange={(next) => onValueChange(next)}
          options={options.map((opt) => ({ value: opt.value, label: opt.label, disabled: opt.disabled }))}
        />
      )}
    </div>
  );
}
