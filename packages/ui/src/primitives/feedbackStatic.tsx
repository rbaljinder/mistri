/** Inline alerts, callouts, empty states, and loading skeletons (zero `@ui-sdk` runtime imports). */
'use client';

import { slotted } from '../internal/uiKitContext.js';
import type { CSSProperties, ComponentProps, ReactNode } from 'react';
import { Icon } from '../Icon.js';
import { cx, toDataTone, type Tone } from '../internal/cx.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<ComponentProps<T>, 'onChange' | 'aria-label' | 'inlist'> & {
  ariaLabel?: string;
};

/* ============================================================================
 * Alert / Callout
 * ========================================================================== */

function defaultAlertIcon(dataTone: Tone): ReactNode {
  switch (dataTone) {
    case 'good':
      return <Icon name="check-circle" size={17} weight="bold" />;
    case 'warning':
      return <Icon name="warning" size={17} weight="bold" />;
    case 'critical':
      return <Icon name="x-circle" size={17} weight="bold" />;
    case 'info':
    case 'accent':
    case 'neutral':
    default:
      return <Icon name="info" size={17} weight="bold" />;
  }
}

/** Props for the `Alert` inline banner. */
export interface AlertProps extends Omit<CleanElementProps<'div'>, 'title'> {
  tone?: Tone;
  title?: ReactNode;
  description?: ReactNode;
  icon?: ReactNode | false;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
}

/** Inline status alert banner with semantic tone icon, title, description, and optional dismiss action. */
export function Alert({
  tone = 'neutral',
  title,
  description,
  icon,
  action,
  onDismiss,
  dismissLabel = 'Dismiss alert',
  style,
  role,
  ariaLabel,
  className,
  children,
  ...props
}: AlertProps) {
  const dataTone = toDataTone(tone) ?? 'neutral';
  const resolvedIcon = icon === false ? null : (icon ?? defaultAlertIcon(dataTone));
  const resolvedRole = role ?? (dataTone === 'critical' || dataTone === 'warning' ? 'alert' : 'status');

  return (
    <div
      role={resolvedRole}
      aria-label={ariaLabel}
      data-tone={dataTone}
      className={cx('nx-alert', className)}
      style={action === undefined ? style : { container: 'm-alert / inline-size', flexWrap: 'wrap', overflowWrap: 'anywhere', ...style }}
      {...props}
    >
      {resolvedIcon !== null && (
        <span className="nx-alert-icon" aria-hidden="true">
          {resolvedIcon}
        </span>
      )}
      <div className="nx-alert-content" style={action === undefined ? undefined : { flexBasis: 0 }}>
        {title !== undefined && <div className="nx-alert-title">{title}</div>}
        {description !== undefined && <div className="nx-alert-description">{description}</div>}
        {children}
      </div>
      {action !== undefined && (
        <div className="nx-alert-actions" style={{ maxWidth: '100%', flexWrap: 'wrap' }}>
          {action}
        </div>
      )}
      {onDismiss !== undefined && (
        <button type="button" onClick={onDismiss} className="nx-alert-dismiss" aria-label={dismissLabel}>
          <Icon name="x" size={14} weight="bold" />
        </button>
      )}
    </div>
  );
}

/** Contextual callout banner alias for `Alert`. */
export const Callout = Alert;

/** Props for `Callout`. */
export type CalloutProps = AlertProps;

/* ============================================================================
 * EmptyState
 * ========================================================================== */

/** Props for the `EmptyState` placeholder block. */
export interface EmptyStateProps extends Omit<CleanElementProps<'div'>, 'title'> {
  icon?: ReactNode;
  title: ReactNode;
  /** Match the surrounding section's outline. The visual scale follows compact mode. */
  headingLevel?: 2 | 3 | 4;
  body?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  compact?: boolean;
}

function DefaultEmptyState({
  icon,
  title,
  headingLevel = 3,
  body,
  description,
  action,
  secondaryAction,
  compact = false,
  ariaLabel,
  className,
  children,
  ...props
}: EmptyStateProps) {
  const detail = body ?? description;
  const Title = `h${headingLevel}` as const;
  const present = (node: ReactNode) => node !== undefined && node !== null && typeof node !== 'boolean';
  return (
    <div
      role={ariaLabel ? 'group' : undefined}
      aria-label={ariaLabel}
      data-compact={compact ? '' : undefined}
      className={cx('nx-empty-state', className)}
      {...props}
    >
      {present(icon) && (
        <div className="nx-empty-state-icon" aria-hidden="true">
          {icon}
        </div>
      )}
      <div className="nx-empty-state-copy">
        <Title className="nx-empty-state-title">{title}</Title>
        {present(detail) && <div className="nx-empty-state-description">{detail}</div>}
      </div>
      {children}
      {(present(action) || present(secondaryAction)) && (
        <div className="nx-empty-state-actions">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  );
}
/** Placeholder card shown when a collection, search, or view has no items to display. */
export const EmptyState = slotted('EmptyState', DefaultEmptyState);

/* ============================================================================
 * Skeleton, SkeletonText & SkeletonCard
 * ========================================================================== */

/** Props for the `Skeleton` loading placeholder bar. */
export interface SkeletonProps extends CleanElementProps<'span'> {
  width?: number | string;
  height?: number | string;
  lines?: number;
  circle?: boolean;
  radius?: 'xs' | 'sm' | 'md' | 'lg' | 'full';
}

/** Presentational loading placeholder bar or multi-line stack (`aria-hidden="true"`). */
export function Skeleton({ width, height, lines, circle = false, radius, ariaLabel, className, style, ref, ...props }: SkeletonProps) {
  const borderRadius = circle
    ? '9999px'
    : radius === 'sm'
      ? 'max(0px, calc(var(--radius) - 2px))'
      : radius === 'lg'
        ? 'var(--radius-card)'
        : radius
          ? 'var(--radius)'
          : undefined;

  if (lines !== undefined && lines > 1) {
    const count = Math.max(1, Math.floor(lines));
    return (
      <span
        ref={ref}
        aria-hidden="true"
        aria-label={ariaLabel}
        className={cx('kit-skeleton nx-skeleton-text', className)}
        style={style}
        {...props}
      >
        {Array.from({ length: count }, (_, at) => (
          <span
            key={at}
            className="sk-bar kit-skeleton-bar nx-skeleton"
            style={{
              height: height ?? '0.875rem',
              width: width ?? (at === count - 1 ? '60%' : '100%'),
              borderRadius,
            }}
          />
        ))}
      </span>
    );
  }

  const resolvedHeight = height ?? '0.875rem';
  const computedStyle: CSSProperties = {
    width: width ?? (circle ? resolvedHeight : '100%'),
    height: resolvedHeight,
    borderRadius,
    ...style,
  };

  return (
    <span
      ref={ref}
      aria-hidden="true"
      aria-label={ariaLabel}
      className={cx('sk-bar kit-skeleton-bar nx-skeleton', className)}
      style={computedStyle}
      {...props}
    />
  );
}

/** Props for `SkeletonText`. */
export interface SkeletonTextProps extends CleanElementProps<'div'> {
  lines?: number;
  lastLineWidth?: string;
  lineHeight?: number | string;
}

/** Multi-line paragraph skeleton placeholder. */
export function SkeletonText({
  lines = 3,
  lastLineWidth = '64%',
  lineHeight = '0.75rem',
  ariaLabel,
  className,
  ...props
}: SkeletonTextProps) {
  const count = Math.max(1, lines);
  return (
    <div aria-hidden="true" aria-label={ariaLabel} className={cx('nx-skeleton-text', className)} {...props}>
      {Array.from({ length: count }, (_, idx) => (
        <Skeleton key={idx} height={lineHeight} width={idx === count - 1 && count > 1 ? lastLineWidth : '100%'} />
      ))}
    </div>
  );
}

/** Props for `SkeletonCard`. */
export interface SkeletonCardProps extends CleanElementProps<'div'> {
  showHeader?: boolean;
  showAvatar?: boolean;
  lines?: number;
  showFooter?: boolean;
}

/** Structured card skeleton placeholder with optional header, avatar, body lines, and footer. */
export function SkeletonCard({
  showHeader = true,
  showAvatar = false,
  lines = 3,
  showFooter = false,
  ariaLabel,
  className,
  ...props
}: SkeletonCardProps) {
  return (
    <div aria-hidden="true" aria-label={ariaLabel} className={cx('nx-card nx-skeleton-card', className)} {...props}>
      {showHeader && (
        <div className="nx-card-header">
          <div className="nx-skeleton-card-head">
            {showAvatar && <Skeleton width="2rem" height="2rem" circle />}
            <div className="nx-skeleton-card-titles">
              <Skeleton width="8.5rem" height="0.875rem" />
              <Skeleton width="12rem" height="0.6875rem" />
            </div>
          </div>
          <Skeleton width="3.5rem" height="1.375rem" radius="sm" />
        </div>
      )}
      <div className="nx-card-body">
        <SkeletonText lines={lines} />
      </div>
      {showFooter && (
        <div className="nx-card-footer">
          <Skeleton width="6rem" height="0.75rem" />
          <Skeleton width="4.5rem" height="1.75rem" radius="md" />
        </div>
      )}
    </div>
  );
}
