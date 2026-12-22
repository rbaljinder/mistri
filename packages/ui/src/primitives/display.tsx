/** Typography headings, badges, status dots, monogram avatars, stat cards, description lists, and item rows. */
'use client';

import { formatShortcut } from '@ui-sdk/react/shortcuts';
import {
  Children,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { AiBadge, type AiBadgeProps } from '../AiBadge.js';
import { Avatar, type AvatarProps, type AvatarSize, type AvatarStatus } from '../Avatar.js';
import { Button } from '../Button.js';
import { Badge, IconRows, PhotoTiles, type BadgeProps, type IconRowsProps, type PhotoTile, type PhotoTilesProps } from '../HeroBlocks.js';
import { Icon } from '../Icon.js';
import { Popover } from '../Popover.js';
import { Sparkline } from '../charts/charts.js';
import { CopyIconButton } from '../internal/CopyIconButton.js';
import { cx, isEmptyStateSpec, toDataTone, toKitTone, type ControlSize, type EmptyStateSpec, type Tone } from '../internal/cx.js';
import { safeHref } from '../internal/safeHref.js';
import { useInCard, useSurfaceSeam } from '../internal/surfaceSeam.js';
import { slotted } from '../internal/uiKitContext.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<ComponentProps<T>, 'onChange' | 'aria-label' | 'inlist'> & {
  ariaLabel?: string;
};

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

function renderEmptyNode(empty: EmptyStateSpec | ReactNode): ReactNode {
  if (isEmptyStateSpec(empty)) {
    return (
      <div className="nx-empty-inline">
        <div className="nx-empty-inline-title">{empty.title}</div>
        {given(empty.body) && <div className="nx-empty-inline-body">{empty.body}</div>}
        {given(empty.action) && <div className="nx-empty-inline-action">{empty.action}</div>}
      </div>
    );
  }
  return empty;
}

/* ============================================================================
 * 1. Typography: Heading, Text, Code, Kbd, VisuallyHidden
 * ========================================================================== */

/** Section heading outline level (`1`, `2`, `3`, or `4`). */
export type HeadingLevel = 1 | 2 | 3 | 4;

/** Visual size scale for `Heading`. */
export type HeadingSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'display';

/** Props for the `Heading` typography component. */
export interface HeadingProps extends CleanElementProps<'h3'> {
  level?: HeadingLevel;
  size?: HeadingSize;
}

/** Page, section, or subsection heading rendered at semantic level `h1`–`h4` in the active look's heading face. */
export function Heading({ level = 3, size, ariaLabel, className, children, ref, ...props }: HeadingProps) {
  const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4';
  const resolvedSize: HeadingSize = size ?? (level === 1 ? 'display' : level === 2 ? 'lg' : level === 4 ? 'sm' : 'md');
  return (
    <Tag ref={ref} aria-label={ariaLabel} data-size={resolvedSize} className={cx('kit-heading nx-heading', className)} {...props}>
      {children}
    </Tag>
  );
}

/** Font size scale for `Text`. */
export type TextSize = '2xs' | 'xs' | 'sm' | 'base' | 'md' | 'lg';

/** Ink hierarchy level for `Text`. */
export type TextHierarchy = 'default' | 'secondary' | 'muted' | 'subtle';

/** Font weight options for `Text`. */
export type TextWeight = 'regular' | 'medium' | 'semibold' | 'bold';

/** Props for the `Text` body and caption typography component. */
export interface TextProps extends Omit<CleanElementProps<'p'>, 'ref'> {
  as?: 'span' | 'p' | 'div' | 'label';
  size?: TextSize;
  hierarchy?: TextHierarchy;
  muted?: boolean;
  tone?: Tone;
  mono?: boolean;
  tabular?: boolean;
  weight?: TextWeight;
  truncate?: boolean;
  ref?: Ref<HTMLElement>;
}

/** Body or caption text element supporting ink hierarchy, semantic `Tone`, monospace, and truncation. */
export function Text(props: TextProps) {
  const {
    as = 'p',
    size = 'md',
    hierarchy = 'default',
    muted = false,
    tone,
    mono = false,
    tabular = false,
    weight,
    truncate = false,
    ariaLabel,
    className,
    ref,
    ...rest
  } = props;
  const rawTone = tone as string | undefined;
  const isLegacyMuted = rawTone === 'muted' || rawTone === 'secondary' || rawTone === 'subtle';
  const resolvedHierarchy: TextHierarchy =
    hierarchy !== 'default'
      ? hierarchy
      : muted || rawTone === 'muted'
        ? 'muted'
        : rawTone === 'secondary'
          ? 'secondary'
          : rawTone === 'subtle'
            ? 'subtle'
            : 'default';
  const dataTone = isLegacyMuted || rawTone === 'default' ? undefined : toDataTone(rawTone);
  const isMuted = muted || resolvedHierarchy === 'muted';
  const Tag = as as 'p';

  return (
    <Tag
      ref={ref as Ref<HTMLParagraphElement>}
      aria-label={ariaLabel}
      data-size={size}
      data-hierarchy={resolvedHierarchy !== 'default' ? resolvedHierarchy : undefined}
      data-tone={dataTone}
      data-mono={mono ? '' : undefined}
      data-tabular={tabular ? '' : undefined}
      data-weight={weight}
      data-truncate={truncate ? '' : undefined}
      className={cx(
        'kit-text nx-text',
        isMuted && 'kit-text-muted',
        size === 'sm' && 'kit-text-sm',
        dataTone === 'critical' && 'kit-text-danger',
        className,
      )}
      {...rest}
    />
  );
}

/** Props for the inline `Code` snippet component. */
export type CodeProps = CleanElementProps<'code'>;

/** Inline monospace code token. */
export function Code({ ariaLabel, className, ...props }: CodeProps) {
  return <code aria-label={ariaLabel} className={cx('nx-code', className)} {...props} />;
}

/** Props for the `Kbd` keyboard shortcut keycap component. */
export interface KbdProps extends CleanElementProps<'kbd'> {
  shortcut?: string;
}

/** Keyboard keycap badge formatting platform-appropriate shortcut symbols. */
export function Kbd({ shortcut, ariaLabel, className, children, ...props }: KbdProps) {
  const formatted = shortcut !== undefined ? formatShortcut(shortcut) : typeof children === 'string' ? formatShortcut(children) : children;

  return (
    <kbd aria-label={ariaLabel} className={cx('nx-kbd', className)} {...props}>
      {formatted}
    </kbd>
  );
}

/** Props for `VisuallyHidden`. */
export interface VisuallyHiddenProps extends Omit<CleanElementProps<'span'>, 'ref'> {
  as?: 'span' | 'div';
  ref?: Ref<HTMLElement>;
}

/** Screen-reader-only text clipped out of visual layout without leaving the accessibility tree. */
export function VisuallyHidden({ as = 'span', ariaLabel, className, ref, ...props }: VisuallyHiddenProps) {
  const Tag = as as 'span';
  return (
    <Tag ref={ref as Ref<HTMLSpanElement>} aria-label={ariaLabel} className={cx('kit-visually-hidden nx-sr-only', className)} {...props} />
  );
}

/* ============================================================================
 * 2. Badges & Status Indicators: Badge, StatusDot, AiBadge
 * ========================================================================== */

export { Badge, IconRows, PhotoTiles, type BadgeProps, type IconRowsProps, type PhotoTile, type PhotoTilesProps };

/** Props for the `StatusDot` indicator. */
export interface StatusDotProps extends CleanElementProps<'span'> {
  tone?: Tone;
  pulse?: boolean;
}

function DefaultStatusDot({ tone = 'neutral', pulse = false, ariaLabel, className, children, ref, ...props }: StatusDotProps) {
  const kitTone = toKitTone(tone) ?? 'neutral';
  const dataTone = toDataTone(tone) ?? 'neutral';
  return (
    <span
      ref={ref}
      aria-label={ariaLabel}
      data-tone={dataTone}
      data-pulse={pulse ? '' : undefined}
      className={cx('tone', `tone-${kitTone}`, 'nx-status-dot', className)}
      {...props}
    >
      {children}
    </span>
  );
}
/** Semantic status dot and optional text label dressed in the active theme's status ink. */
export const StatusDot = slotted('StatusDot', DefaultStatusDot);

export { AiBadge, type AiBadgeProps };

/* ============================================================================
 * 3. Avatar, AvatarGroup & Person
 * ========================================================================== */

export { Avatar, type AvatarProps, type AvatarSize, type AvatarStatus };

/** Single member entry for `AvatarGroup`. */
export interface AvatarGroupMember {
  id?: string;
  name: string;
  src?: string;
  status?: AvatarStatus;
}

/** Props for the `AvatarGroup` overlapping stack. */
export interface AvatarGroupProps extends CleanElementProps<'div'> {
  items?: ReadonlyArray<AvatarGroupMember>;
  max?: number;
  size?: AvatarSize;
}

/** Overlapping row of member avatars with an overflow `+N` counter chip. */
export function AvatarGroup({ items, max = 4, size = 'sm', ariaLabel, className, children, ...props }: AvatarGroupProps) {
  if (items !== undefined) {
    const visible = items.slice(0, max);
    const extra = items.length - visible.length;

    return (
      <div aria-label={ariaLabel} data-size={size} className={cx('nx-avatar-group', className)} {...props}>
        {visible.map((member, idx) => (
          <Avatar
            key={member.id ?? `${member.name}-${idx}`}
            name={member.name}
            src={member.src}
            status={member.status}
            size={size}
            className="nx-avatar-group-item"
          />
        ))}
        {extra > 0 && (
          <span data-size={size} className="nx-avatar-overflow" aria-label={`${extra} more`}>
            +{extra}
          </span>
        )}
      </div>
    );
  }

  const nodes = Children.toArray(children);
  const visibleNodes = nodes.slice(0, max);
  const extraCount = nodes.length - visibleNodes.length;

  return (
    <div aria-label={ariaLabel} data-size={size} className={cx('nx-avatar-group', className)} {...props}>
      {visibleNodes}
      {extraCount > 0 && (
        <span data-size={size} className="nx-avatar-overflow" aria-label={`${extraCount} more`}>
          +{extraCount}
        </span>
      )}
    </div>
  );
}

/** Props for the `Person` identity lockup. */
export interface PersonProps extends Omit<CleanElementProps<'div'>, 'role' | 'ref'> {
  name: string;
  secondary?: ReactNode;
  role?: ReactNode;
  email?: string;
  src?: string;
  href?: string;
  status?: AvatarStatus;
  size?: ControlSize;
  meta?: ReactNode;
  hoverDetails?: ReactNode | boolean;
  ref?: Ref<HTMLElement>;
}

/** Person avatar, truncated primary name, optional secondary role/email, and optional hover profile card. */
export function Person({
  name,
  secondary,
  role,
  email,
  src,
  href,
  status,
  size = 'sm',
  meta,
  hoverDetails,
  ariaLabel,
  className,
  ref,
  ...props
}: PersonProps) {
  const seam = useSurfaceSeam();
  const linkProps = seam?.useLinkProps ? seam.useLinkProps(href) : { href };
  const secondaryNode = secondary ?? role ?? email;

  const badgeNode = (
    <div
      ref={ref as Ref<HTMLDivElement>}
      aria-label={ariaLabel}
      data-size={size}
      className={cx('kit-person nx-person', Boolean(hoverDetails) && 'nx-person-interactive', className)}
      {...props}
    >
      <span className="kit-person-avatar" aria-hidden={status === undefined ? 'true' : undefined}>
        <Avatar name={name} src={src} status={status} size={size} />
      </span>
      <div className="kit-person-text nx-person-copy">
        {safeHref(href) !== undefined && !hoverDetails ? (
          <a className="kit-person-name nx-person-name" href={safeHref(linkProps.href) ?? safeHref(href)} onClick={linkProps.onClick}>
            {name}
          </a>
        ) : (
          <span className="kit-person-name nx-person-name">{name}</span>
        )}
        {given(secondaryNode) && secondaryNode !== '' && <span className="kit-person-secondary nx-person-secondary">{secondaryNode}</span>}
      </div>
      {given(meta) && <div className="nx-person-meta">{meta}</div>}
    </div>
  );

  if (!hoverDetails) {
    return badgeNode;
  }

  const statusTone: Tone = status === 'online' ? 'good' : status === 'busy' ? 'critical' : status === 'away' ? 'warning' : 'neutral';

  return (
    <Popover
      trigger={
        <button type="button" className="nx-person-trigger nx-focusable">
          {badgeNode}
        </button>
      }
      align="start"
      ariaLabel={ariaLabel ?? name}
    >
      <div className="nx-person-card">
        <div className="nx-person-card-head">
          <Avatar name={name} src={src} status={status} size="lg" />
          <div className="nx-person-card-titles">
            <div className="nx-person-card-name">{name}</div>
            {given(secondary ?? role) && <div className="nx-person-card-role">{secondary ?? role}</div>}
            {status !== undefined && (
              <StatusDot tone={statusTone} className="nx-person-card-status">
                {status.charAt(0).toUpperCase() + status.slice(1)}
              </StatusDot>
            )}
          </div>
        </div>
        {email !== undefined && (
          <div className="nx-person-card-email">
            <span>{email}</span>
            <CopyIconButton text={email} label="Copy email" />
          </div>
        )}
        {typeof hoverDetails !== 'boolean' && <div className="nx-person-card-extra">{hoverDetails}</div>}
      </div>
    </Popover>
  );
}

/* ============================================================================
 * 4. StatCard
 * ========================================================================== */

/** Period-over-period change descriptor for `StatCard`. */
export interface StatCardDelta {
  value: number | string;
  direction?: 'up' | 'down' | 'flat';
  good?: 'up' | 'down';
  tone?: Tone;
  against?: string;
}

/** Props for the `StatCard` KPI summary figure. */
export interface StatCardProps extends Omit<CleanElementProps<'div'>, 'children' | 'ref'> {
  label: ReactNode;
  value: ReactNode;
  /** Place the metric before its label in both reading and visual order. */
  valueFirst?: boolean;
  /** Local action via a native button. A safe href takes precedence. */
  onActivate?: () => void;
  /** Optional secondary figure shown beside `value` (for example, `"/ $50"`). */
  secondaryValue?: ReactNode;
  /** Period-over-period delta descriptor or compact formatted delta string (for example, `"+12.4%"`). */
  delta?: StatCardDelta | string;
  /** Explicit semantic tone for the delta pill or progress bar fill. */
  deltaTone?: Tone;
  /** Optional 0–100 completion percentage rendered as an inline hairline progress bar. */
  percent?: number;
  /** Optional caption rendered beneath the metric figure or progress bar. */
  caption?: ReactNode;
  trend?: ReadonlyArray<number | { key?: string; value: number }>;
  sparkline?: ReactNode;
  formatValue?: (value: number) => string;
  hint?: ReactNode;
  icon?: ReactNode;
  href?: string;
  locale?: string;
  className?: string;
  ref?: Ref<HTMLElement>;
}

const InKpiStrip = createContext(false);

function DefaultStatCard({
  label,
  value,
  valueFirst,
  onActivate,
  secondaryValue,
  delta,
  deltaTone,
  percent,
  caption,
  trend,
  sparkline,
  formatValue,
  hint,
  icon,
  href,
  locale,
  ariaLabel,
  className,
  ref,
  ...props
}: StatCardProps) {
  const frame = useInCard();
  const inStrip = useContext(InKpiStrip);
  const nested = Boolean(frame || inStrip);
  const seam = useSurfaceSeam();
  const linkProps = seam?.useLinkProps ? seam.useLinkProps(href) : { href };

  const points = (trend ?? []).map((pt) => (typeof pt === 'number' ? pt : pt.value));
  const fmt =
    formatValue ??
    ((num: number) => seam?.formatPreset?.(num, 'number', locale) ?? (locale ? new Intl.NumberFormat(locale).format(num) : String(num)));

  let resolvedText: string | undefined;
  let resolvedDir: 'up' | 'down' | 'flat' | undefined = typeof delta === 'object' ? delta?.direction : undefined;
  let resolvedTone: Tone | undefined = deltaTone ?? (typeof delta === 'object' ? delta?.tone : undefined);
  const againstText = typeof delta === 'object' ? delta?.against : undefined;
  const isStringDelta = typeof delta === 'string';

  if (delta !== undefined) {
    if (typeof delta === 'string') {
      resolvedText = delta;
      const trimmed = delta.trim();
      if (trimmed.startsWith('+')) resolvedDir = 'up';
      else if (trimmed.startsWith('-') || trimmed.startsWith('\u2212')) resolvedDir = 'down';
    } else if (typeof delta.value === 'string') {
      resolvedText = delta.value;
      const trimmed = delta.value.trim();
      if (!resolvedDir) {
        if (trimmed.startsWith('+')) resolvedDir = 'up';
        else if (trimmed.startsWith('-') || trimmed.startsWith('\u2212')) resolvedDir = 'down';
      }
    } else if (Number.isFinite(delta.value)) {
      resolvedDir = resolvedDir ?? (delta.value > 0 ? 'up' : delta.value < 0 ? 'down' : 'flat');
      const prefix = delta.value > 0 ? '+' : delta.value < 0 ? '\u2212' : '';
      resolvedText = `${prefix}${fmt(Math.abs(delta.value))}`;
    }
    if (!resolvedTone) {
      if (typeof delta === 'object' && resolvedDir && resolvedDir !== 'flat' && delta.good) {
        resolvedTone = resolvedDir === delta.good ? 'good' : 'critical';
      } else if (resolvedDir === 'up') {
        resolvedTone = 'good';
      } else if (resolvedDir === 'down') {
        resolvedTone = 'critical';
      } else {
        resolvedTone = 'neutral';
      }
    }
  }

  const kitDeltaTone = toKitTone(resolvedTone);
  const dataDeltaTone = toDataTone(resolvedTone) ?? 'neutral';
  const clampedPercent = percent !== undefined && Number.isFinite(percent) ? Math.min(100, Math.max(0, Math.round(percent))) : undefined;
  const progressTone = toDataTone(deltaTone) ?? 'good';

  const sparkNode =
    sparkline !== undefined ? (
      sparkline
    ) : points.length >= 1 ? (
      <Sparkline data={points} formatValue={formatValue} tone={resolvedTone} />
    ) : undefined;

  const inlineStringDelta =
    isStringDelta && resolvedText !== undefined && againstText === undefined && !given(hint) && sparkNode === undefined;

  const cleanHref = safeHref(href);
  const action = cleanHref === undefined ? onActivate : undefined;
  const metricId = useId();
  const labelRow = (
    <div className="kit-stat-label nx-stat-top">
      <span className="nx-stat-label" part="stat-label">
        {action ? (
          <button
            type="button"
            part="stat-action"
            aria-label={ariaLabel}
            aria-describedby={[metricId, given(caption) && metricId + '-caption', props['aria-describedby']].filter(Boolean).join(' ')}
            onClick={action}
          >
            {label}
          </button>
        ) : (
          label
        )}
      </span>
      {given(icon) && (
        <span className="kit-stat-icon nx-stat-icon" aria-hidden="true">
          {icon}
        </span>
      )}
    </div>
  );
  const content = (
    <>
      {!valueFirst && labelRow}
      <div className="kit-stat-row nx-stat-middle">
        <div className="nx-stat-value-group" id={action ? metricId : undefined}>
          <div className="kit-stat-figure nx-stat-value" part="stat-figure">
            {value}
          </div>
          {given(secondaryValue) && <span className="nx-stat-secondary">{secondaryValue}</span>}
        </div>
        {sparkNode !== undefined ? (
          <div className="spark-host kit-stat-spark nx-stat-sparkline" aria-hidden="true">
            {sparkNode}
          </div>
        ) : inlineStringDelta ? (
          <span
            data-tone={dataDeltaTone}
            data-dot="true"
            className={cx('nx-badge nx-stat-delta nx-stat-delta-pill', kitDeltaTone && `kit-stat-${kitDeltaTone}`)}
          >
            <span>{resolvedText}</span>
          </span>
        ) : clampedPercent !== undefined && resolvedText === undefined ? (
          <span className="nx-stat-percent">{`${clampedPercent}%`}</span>
        ) : null}
      </div>
      {valueFirst && labelRow}
      {clampedPercent !== undefined && (
        <div
          className="nx-stat-progress"
          role="progressbar"
          aria-valuenow={clampedPercent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={typeof label === 'string' ? label : ariaLabel}
        >
          <span className="nx-stat-progress-fill" data-tone={progressTone} style={{ width: `${clampedPercent}%` }} />
        </div>
      )}
      {((!inlineStringDelta && resolvedText !== undefined) || againstText !== undefined || given(hint) || given(caption)) && (
        <div className={cx('kit-stat-change nx-stat-bottom', kitDeltaTone && `kit-stat-${kitDeltaTone}`)}>
          {!inlineStringDelta && resolvedText !== undefined && (
            <span data-tone={dataDeltaTone} className="nx-badge nx-stat-delta">
              {resolvedDir === 'up' && <Icon name="arrow-up-right" size={12} weight="bold" />}
              {resolvedDir === 'down' && <Icon name="arrow-down-right" size={12} weight="bold" />}
              {resolvedDir === 'flat' && <Icon name="minus" size={12} weight="bold" />}
              <span>{resolvedText}</span>
            </span>
          )}
          {againstText !== undefined && <span className="kit-stat-against nx-stat-hint">{againstText}</span>}
          {given(hint) && <span className="kit-stat-against nx-stat-hint">{hint}</span>}
          {given(caption) && (
            <span className="nx-stat-caption" part="stat-caption" id={action ? metricId + '-caption' : undefined}>
              {caption}
            </span>
          )}
        </div>
      )}
    </>
  );

  const rootClass = cx(
    'kit-stat nx-stat-card',
    nested ? 'kit-stat-plain' : 'kit-card nx-card',
    cleanHref !== undefined && 'kit-stat-link nx-focusable',
    className,
  );

  if (cleanHref !== undefined) {
    return (
      <a
        ref={ref as Ref<HTMLAnchorElement>}
        data-slot="stat-card"
        aria-describedby={props['aria-describedby']}
        aria-label={ariaLabel}
        href={safeHref(linkProps.href) ?? cleanHref}
        onClick={linkProps.onClick}
        className={rootClass}
      >
        {content}
      </a>
    );
  }

  return (
    <div
      ref={ref as Ref<HTMLDivElement>}
      data-slot="stat-card"
      data-action={action ? '' : undefined}
      aria-label={action ? undefined : ariaLabel}
      className={rootClass}
      {...props}
    >
      {content}
    </div>
  );
}

/** KPI metric figure with optional secondary figure, delta pill, progress meter, caption, and inline trend sparkline. */
export const StatCard = slotted('StatCard', DefaultStatCard);

/** Props for the `KpiStrip` responsive metric card strip. */
export interface KpiStripProps extends CleanElementProps<'div'> {
  /** `StatCard` items arranged across the responsive KPI strip. */
  children: ReactNode;
  /** Maximum number of equal columns where the strip has room (`2`, `3`, or `4`; default `3`). */
  columns?: 2 | 3 | 4;
  className?: string;
}

function DefaultKpiStrip({ children, columns = 3, ariaLabel, className, ref, ...props }: KpiStripProps) {
  return (
    <div
      ref={ref}
      data-slot="kpi-strip"
      data-columns={columns}
      role={ariaLabel ? 'group' : undefined}
      aria-label={ariaLabel}
      className={cx('nx-kpi-strip', className)}
      {...props}
    >
      <InKpiStrip.Provider value={true}>{children}</InKpiStrip.Provider>
    </div>
  );
}

/** Responsive hairline-bordered metric strip arranging `StatCard` figures in 2, 3, or 4 tabular columns. */
export const KpiStrip = slotted('KpiStrip', DefaultKpiStrip);

/* ============================================================================
 * 5. DescriptionList
 * ========================================================================== */

/** Explicit label/value pair item for `DescriptionList`. */
export interface DescriptionListItem {
  id?: string;
  label: ReactNode;
  value: ReactNode;
  /** Optional leading icon rendered beside the label. */
  icon?: ReactNode;
  /** Mark this fact as AI-synthesized with an inline `[AI]` micro-badge (or custom badge label). */
  ai?: boolean | string;
  /** Optional link URL wrapping the rendered value (validated via `safeHref`). */
  href?: string;
  /** Optional secondary badge or status pill displayed beside the value. */
  badge?: ReactNode;
  /** Semantic tone for numeric or status emphasis. */
  tone?: Tone;
  /** Align numeric values with `tabular-nums`. */
  tabular?: boolean;
  /** Render a one-click copy icon button when the value is a string or number. */
  copyable?: boolean;
}

/** Field descriptor for record-backed `DescriptionList` (`fields` mode). */
export type DescriptionField = string | { field: string; label?: ReactNode } | DescriptionListItem;

/** Props for `DescriptionList` in explicit `items` mode. */
export interface DescriptionListItemsProps extends CleanElementProps<'dl'> {
  items: ReadonlyArray<DescriptionListItem>;
  columns?: 1 | 2 | 3;
  /** `'grid'` renders a bordered hairline fact-grid surface ideal for dense record inspectors. */
  variant?: 'default' | 'grid';
  /** Opt-in density override (`'workstation'` tightens cell rhythm for high-density views). */
  density?: 'default' | 'workstation';
}

/** Props for `DescriptionList` in schema-aware `resource` + `row` + `fields` mode. */
export interface DescriptionListRecordProps<
  Row extends Readonly<Record<string, unknown>> = Record<string, unknown>,
> extends CleanElementProps<'dl'> {
  resource: string;
  row: Row;
  fields: ReadonlyArray<DescriptionField>;
  columns?: 1 | 2 | 3;
  variant?: 'default' | 'grid';
  density?: 'default' | 'workstation';
}

/** Props for the unified `DescriptionList` term-and-value grid. */
export type DescriptionListProps<Row extends Readonly<Record<string, unknown>> = Record<string, unknown>> =
  | DescriptionListItemsProps
  | DescriptionListRecordProps<Row>;

function formatFallbackValue(raw: unknown): ReactNode {
  if (raw === null || raw === undefined || raw === '') {
    return <span className="null">{'\u2014'}</span>;
  }
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'bigint') {
    return String(raw);
  }
  if (typeof raw === 'boolean') {
    return raw ? 'Yes' : 'No';
  }
  return String(raw);
}

function renderDescriptionItem(item: DescriptionListItem, key: string) {
  const hasVal = given(item.value) && item.value !== '';
  const dataTone = item.tone ? toDataTone(item.tone) : undefined;
  const href = item.href ? safeHref(item.href) : undefined;
  const external = href ? /^https?:\/\//i.test(href) : false;
  const copyText =
    item.copyable && (typeof item.value === 'string' || typeof item.value === 'number' || typeof item.value === 'bigint')
      ? String(item.value)
      : undefined;

  const valueNode = !hasVal ? (
    <span className="null">{'\u2014'}</span>
  ) : href ? (
    <a
      href={href}
      target={external ? '_blank' : undefined}
      rel={external ? 'noopener noreferrer' : undefined}
      className="nx-dl-value nx-dl-link"
      data-tone={dataTone}
      data-tabular={item.tabular ? '' : undefined}
    >
      {item.value}
    </a>
  ) : (
    <span className="nx-dl-value" data-tone={dataTone} data-tabular={item.tabular ? '' : undefined}>
      {item.value}
    </span>
  );

  return (
    <div key={key} className="page-field nx-dl-item" data-ai={item.ai ? '' : undefined}>
      <dt className="nx-dl-term">
        {given(item.icon) && (
          <span className="nx-dl-icon" aria-hidden="true">
            {item.icon}
          </span>
        )}
        <span>{item.label}</span>
        {item.ai && <AiBadge size="xs" pill={false} label={typeof item.ai === 'string' ? item.ai : 'AI'} />}
      </dt>
      <dd className="nx-dl-details">
        {valueNode}
        {given(item.badge) && <span className="nx-dl-badge">{item.badge}</span>}
        {copyText !== undefined && (
          <CopyIconButton text={copyText} label={`Copy ${typeof item.label === 'string' ? item.label : 'value'}`} />
        )}
      </dd>
    </div>
  );
}

/** Multi-column key-value `<dl>` supporting either explicit `{ label, value }` items or schema-bound record fields. */
export function DescriptionList<Row extends Readonly<Record<string, unknown>> = Record<string, unknown>>(props: DescriptionListProps<Row>) {
  const seam = useSurfaceSeam();
  if ('fields' in props) {
    const { resource, row, fields, columns = 2, variant, density, ariaLabel, className, style, ref, ...rest } = props;
    if (seam?.renderRecordFacts && !variant && !density) {
      return (
        <>
          {seam.renderRecordFacts({
            resource,
            row,
            fields,
            columns,
            className,
            ref,
          })}
        </>
      );
    }
    const dlStyle: CSSProperties = {
      ...(columns ? { '--page-field-columns': `repeat(${columns}, minmax(0, 1fr))` } : undefined),
      ...style,
    } as CSSProperties;

    return (
      <dl
        ref={ref}
        aria-label={ariaLabel}
        data-columns={columns}
        data-variant={variant && variant !== 'default' ? variant : undefined}
        data-density={density && density !== 'default' ? density : undefined}
        className={cx('page-field-grid kit-details kit-details-wrap kit-facts nx-dl', className)}
        style={dlStyle}
        {...rest}
      >
        {fields.map((entry, idx) => {
          if (typeof entry === 'string') {
            return (
              <div key={entry} className="page-field nx-dl-item">
                <dt className="nx-dl-term">{entry}</dt>
                <dd className="nx-dl-details">
                  <span className="nx-dl-value">{formatFallbackValue(row[entry])}</span>
                </dd>
              </div>
            );
          }
          if ('field' in entry) {
            return (
              <div key={entry.field} className="page-field nx-dl-item">
                <dt className="nx-dl-term">{entry.label ?? entry.field}</dt>
                <dd className="nx-dl-details">
                  <span className="nx-dl-value">{formatFallbackValue(row[entry.field])}</span>
                </dd>
              </div>
            );
          }
          return renderDescriptionItem(entry, entry.id ?? `dl-${idx}`);
        })}
      </dl>
    );
  }

  const { items, columns = 2, variant, density, ariaLabel, className, style, ref, ...rest } = props;
  const dlStyle: CSSProperties = {
    ...(columns ? { '--page-field-columns': `repeat(${columns}, minmax(0, 1fr))` } : undefined),
    ...style,
  } as CSSProperties;

  return (
    <dl
      ref={ref}
      aria-label={ariaLabel}
      data-columns={columns}
      data-variant={variant && variant !== 'default' ? variant : undefined}
      data-density={density && density !== 'default' ? density : undefined}
      className={cx('page-field-grid kit-details kit-details-wrap kit-facts nx-dl', className)}
      style={dlStyle}
      {...rest}
    >
      {items.map((item, idx) => renderDescriptionItem(item, item.id ?? `dl-${idx}`))}
    </dl>
  );
}

/* ============================================================================
 * 6. ItemList & ItemRow
 * ========================================================================== */

/** Sticky-headed section run inside `ItemList`. */
export interface ItemGroup {
  key?: string;
  title: ReactNode;
  count?: ReactNode;
  items: ReactNode;
}

/** Props for the `ItemList` vertical entity list. */
export interface ItemListProps extends CleanElementProps<'ul'> {
  label?: string;
  empty?: EmptyStateSpec | ReactNode;
  groups?: ReadonlyArray<ItemGroup>;
  flush?: boolean;
  divided?: boolean;
  bordered?: boolean;
  compact?: boolean;
}

function ItemRun({ group }: { group: ItemGroup }) {
  const id = useId();
  return (
    <li className="kit-items-run">
      <div id={id} className="kit-items-head">
        <span className="kit-items-head-title">{group.title}</span>
        {given(group.count) && <span className="kit-items-head-count">{group.count}</span>}
      </div>
      <ul className="kit-items-run-rows" aria-labelledby={id}>
        {group.items}
      </ul>
    </li>
  );
}

/** Headerless list of `ItemRow`s supporting grouped sticky headers, empty state, and automatic card-flush layout. */
export function ItemList({
  label,
  ariaLabel,
  empty,
  groups,
  flush,
  divided = true,
  bordered,
  compact = false,
  className,
  children,
  ref,
  ...props
}: ItemListProps) {
  const inCard = Boolean(useInCard());
  const isFlush = flush ?? inCard;
  const isBordered = bordered ?? !isFlush;
  const runs = (groups ?? []).filter((group) => Children.toArray(group.items).length > 0);
  const childArray = Children.toArray(children);

  if (childArray.length === 0 && runs.length === 0) {
    if (!given(empty)) return null;
    return <div className={cx('kit-items-empty', isFlush && 'kit-items-empty-flush', className)}>{renderEmptyNode(empty)}</div>;
  }

  return (
    <ul
      ref={ref}
      aria-label={ariaLabel ?? label}
      data-divided={divided ? '' : undefined}
      data-bordered={isBordered ? '' : undefined}
      data-compact={compact ? '' : undefined}
      className={cx('kit-items nx-item-list', isFlush && 'kit-items-flush', className)}
      {...props}
    >
      {runs.map((group, at) => (
        <ItemRun key={group.key ?? at} group={group} />
      ))}
      {children}
    </ul>
  );
}

/** Props for a single `ItemRow` inside `ItemList`. */
export interface ItemRowProps extends Omit<CleanElementProps<'li'>, 'title'> {
  leading?: ReactNode;
  lead?: ReactNode;
  tone?: Tone;
  leadTone?: Tone;
  title: ReactNode;
  description?: ReactNode;
  subtitle?: ReactNode;
  note?: ReactNode;
  meta?: ReactNode;
  action?: ReactNode;
  actions?: ReactNode;
  trailing?: ReactNode;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  href?: string;
  selected?: boolean;
  disabled?: boolean;
}

/** Single row of `ItemList` with leading slot/tone mark, single keyboard target on `title`, and isolated trailing actions. */
export function ItemRow({
  leading,
  lead,
  tone,
  leadTone,
  title,
  description,
  subtitle,
  note,
  meta,
  action,
  actions,
  trailing,
  onClick,
  href,
  selected = false,
  disabled = false,
  ariaLabel,
  className,
  ref,
  ...props
}: ItemRowProps) {
  const seam = useSurfaceSeam();
  const targetRef = useRef<HTMLAnchorElement & HTMLButtonElement>(null);
  const interactive = !disabled && (href !== undefined || onClick !== undefined);
  const linkProps = seam?.useLinkProps ? seam.useLinkProps(href, onClick) : { href, onClick };

  const resolvedLead = leading ?? lead;
  const resolvedTone = tone ?? leadTone;
  const kitTone = toKitTone(resolvedTone);
  const resolvedDescription = description ?? subtitle ?? note;
  const resolvedActions = action ?? actions ?? trailing;
  const hasEndSlot = given(meta) || given(resolvedActions);
  const marked = given(resolvedLead) || resolvedTone !== undefined;

  const cleanHref = safeHref(href);
  const titleNode =
    !disabled && cleanHref !== undefined ? (
      <a
        ref={targetRef}
        className="kit-item-target nx-focusable"
        href={safeHref(linkProps.href) ?? cleanHref}
        onClick={linkProps.onClick as ((event: MouseEvent<HTMLAnchorElement>) => void) | undefined}
      >
        {title}
      </a>
    ) : !disabled && onClick ? (
      <button
        ref={targetRef}
        type="button"
        className="kit-item-target nx-focusable"
        onClick={onClick as (event: MouseEvent<HTMLButtonElement>) => void}
      >
        {title}
      </button>
    ) : (
      title
    );

  return (
    <li
      ref={ref}
      aria-label={ariaLabel}
      data-interactive={interactive ? '' : undefined}
      data-selected={selected ? '' : undefined}
      data-disabled={disabled ? '' : undefined}
      className={cx('kit-item nx-item-row', interactive && 'kit-item-clickable', className)}
      onClick={
        interactive
          ? (event) => {
              if (!targetRef.current?.contains(event.target as Node)) {
                targetRef.current?.click();
              }
            }
          : undefined
      }
      {...props}
    >
      {marked && (
        <span className={cx('kit-item-lead nx-item-row-leading', kitTone && `kit-item-lead-${kitTone}`)}>
          {given(resolvedLead) ? resolvedLead : <span className="kit-item-mark" aria-hidden="true" />}
        </span>
      )}
      <span className="kit-item-main">
        <span className="kit-item-body nx-item-row-copy">
          <span className="kit-item-title nx-item-row-title">{titleNode}</span>
          {given(resolvedDescription) && <span className="kit-item-note nx-item-row-description">{resolvedDescription}</span>}
        </span>
        {hasEndSlot && (
          <span className="kit-item-action nx-item-row-actions" onClick={(event) => event.stopPropagation()}>
            {given(meta) && <span className="nx-item-row-meta">{meta}</span>}
            {resolvedActions}
          </span>
        )}
      </span>
    </li>
  );
}

/* ============================================================================
 * 7. Editorial & Public-Site Display: Eyebrow, Figure, MediaCard
 * ========================================================================== */

/** Props for the `Eyebrow` kicker primitive. */
export interface EyebrowProps extends CleanElementProps<'p'> {
  as?: 'p' | 'span' | 'div';
}

/** A small label over a heading, in the look's accent ink: section heads, cards, product and article eyebrows. In
    tracked capitals on its own; in an App as the theme sets its labels (`type.roles.label`). */
export function Eyebrow({ as = 'p', ariaLabel, className, children, ...props }: EyebrowProps) {
  const Tag = as as 'p';
  return (
    <Tag aria-label={ariaLabel} className={cx('nx-eyebrow', className)} {...props}>
      {children}
    </Tag>
  );
}

/** Props for the `Figure` headline value primitive (price, rate, metric with optional struck-through comparison and sub-note). */
export interface FigureProps extends CleanElementProps<'div'> {
  /** Primary formatted value (e.g. `<Value resource="listing" column="price_cents" ... />`). */
  value: ReactNode;
  /** Optional prior/reference value rendered struck-through beside the primary figure. */
  was?: ReactNode;
  /** Optional quiet sub-figure or note below the primary line (e.g. monthly estimate or unit). */
  note?: ReactNode;
  /** Visual size scale (`'md'`, `'lg'`, or `'xl'`). */
  size?: 'md' | 'lg' | 'xl';
}

/** Tabular headline value with optional struck-through comparison figure and supporting note. */
export function Figure({ value, was, note, size = 'lg', ariaLabel, className, ...props }: FigureProps) {
  return (
    <div aria-label={ariaLabel} data-size={size} className={cx('nx-figure', className)} {...props}>
      <div className="nx-figure-line">
        <span className="nx-figure-value">{value}</span>
        {given(was) && <span className="nx-figure-was">{was}</span>}
      </div>
      {given(note) && <p className="nx-figure-note">{note}</p>}
    </div>
  );
}

/** Supported aspect ratios for `MediaCard`. */
export type MediaAspect = '3/2' | '4/3' | '16/9' | '3/4' | '1/1';

/** Props for the `MediaCard` visual card primitive. */
export interface MediaCardProps extends Omit<CleanElementProps<'div'>, 'title'> {
  /** Destination URL when the card navigates on click. */
  href?: string;
  /** Cover image URL (for example a row's hydrated `row.cover`). */
  media?: string | null;
  /** Accessible image alt text (defaults to string `title` when omitted). */
  alt?: string;
  /** Frame aspect ratio (`'3/2'` default). */
  aspect?: MediaAspect;
  /** Optional pill badge floated over the top-left corner of the media frame. */
  badge?: ReactNode;
  /** Quiet line above the title (maker, date, category, or author). */
  eyebrow?: ReactNode;
  /** Card title, rendered in the active look's heading face. */
  title: ReactNode;
  /** Optional short line below the title. */
  subtitle?: ReactNode;
  /** Optional primary figure in the card footer (price, rating, count). */
  value?: ReactNode;
  /** Optional struck-through comparison figure beside `value`. */
  was?: ReactNode;
  /** Optional quiet note beside or below `value` (e.g. `$78/mo`). */
  note?: ReactNode;
  /** Optional right-aligned footer caption (e.g. city, date, reading time). */
  meta?: ReactNode;
  /** Load the image eagerly (recommended for above-the-fold hero spotlights). */
  priority?: boolean;
}

/**
 * General-purpose visual card dressed by the active Mistri look: aspect-locked photograph with optional
 * floating badge, serif/look heading title, and tabular footer figures — zero custom CSS required.
 */
export function MediaCard({
  href,
  media,
  alt,
  aspect = '3/2',
  badge,
  eyebrow,
  title,
  subtitle,
  value,
  was,
  note,
  meta,
  priority = false,
  ariaLabel,
  className,
  onClick,
  ...props
}: MediaCardProps) {
  const seam = useSurfaceSeam();
  const cleanHref = safeHref(href);
  const linkProps = seam?.useLinkProps
    ? seam.useLinkProps(cleanHref, onClick as ((event: MouseEvent<HTMLElement>) => void) | undefined)
    : { href: cleanHref, onClick };
  const hasFoot = given(value) || given(was) || given(note) || given(meta);
  const altText = alt ?? (typeof title === 'string' ? title : '');
  const inner = (
    <>
      <div className="nx-media-card-frame" data-aspect={aspect}>
        {media ? (
          <img src={media} alt={altText} className="nx-media-card-img" loading={priority ? 'eager' : 'lazy'} decoding="async" />
        ) : (
          <div className="nx-media-card-placeholder" aria-hidden="true" />
        )}
        {given(badge) && <span className="nx-media-card-badge">{badge}</span>}
      </div>
      <div className="nx-media-card-body">
        {given(eyebrow) && <p className="nx-media-card-eyebrow">{eyebrow}</p>}
        <h3 className="nx-media-card-title">{title}</h3>
        {given(subtitle) && <p className="nx-media-card-subtitle">{subtitle}</p>}
        {hasFoot && (
          <div className="nx-media-card-foot">
            <div className="nx-media-card-values">
              {given(value) && <span className="nx-media-card-value">{value}</span>}
              {given(was) && <span className="nx-media-card-was">{was}</span>}
              {given(note) && <span className="nx-media-card-note">{note}</span>}
            </div>
            {given(meta) && <span className="nx-media-card-meta">{meta}</span>}
          </div>
        )}
      </div>
    </>
  );

  if (cleanHref) {
    return (
      <a
        {...(props as unknown as ComponentProps<'a'>)}
        href={safeHref(linkProps.href) ?? cleanHref}
        onClick={linkProps.onClick as ((event: MouseEvent<HTMLAnchorElement>) => void) | undefined}
        data-slot="media-card"
        aria-label={ariaLabel}
        className={cx('nx-media-card', 'is-link', className)}
      >
        {inner}
      </a>
    );
  }
  return (
    <div data-slot="media-card" aria-label={ariaLabel} className={cx('nx-media-card', className)} onClick={onClick} {...props}>
      {inner}
    </div>
  );
}

/* ============================================================================
 * 8. CopyField
 * ========================================================================== */

/** Props for the `CopyField` read-only copyable value field. */
export interface CopyFieldProps extends Omit<CleanElementProps<'div'>, 'children' | 'onCopy'> {
  /** The string value displayed and copied to the clipboard. */
  value: string;
  /** Optional field label rendered above the copyable field. */
  label?: string;
  /** Trigger label before copy (`'Copy'` default). */
  copyLabel?: string;
  /** Trigger label shown briefly after copying (`'Copied'` default). */
  copiedLabel?: string;
  /** Render the displayed value in the monospace code face (`true` default). */
  monospace?: boolean;
  className?: string;
  /** Invoked with `value` whenever the copy trigger is activated. */
  onCopy?: (value: string) => void;
}

function DefaultCopyField({
  value,
  label,
  copyLabel = 'Copy',
  copiedLabel = 'Copied',
  monospace = true,
  ariaLabel,
  className,
  onCopy,
  ref,
  ...props
}: CopyFieldProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const labelId = useId();

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void Promise.resolve(navigator.clipboard.writeText(value)).catch(() => {});
    }
    onCopy?.(value);
    setCopied(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  }, [value, onCopy]);

  const field = (
    <div
      ref={label ? undefined : ref}
      role="group"
      aria-labelledby={label ? labelId : undefined}
      aria-label={!label ? ariaLabel : undefined}
      data-slot="copy-field"
      data-copied={copied ? 'true' : undefined}
      data-mono={monospace ? '' : undefined}
      className={cx('nx-copy-field', !label && className)}
      {...(!label ? props : undefined)}
    >
      <span className="nx-copy-field-value" title={value} data-mono={monospace ? '' : undefined}>
        {value}
      </span>
      <Button
        variant="secondary"
        size="sm"
        className="nx-copy-field-trigger"
        data-copied={copied ? 'true' : undefined}
        leadingIcon={<Icon name={copied ? 'check' : 'copy'} size={13} weight={copied ? 'bold' : 'regular'} />}
        onClick={handleCopy}
      >
        {copied ? copiedLabel : copyLabel}
      </Button>
    </div>
  );

  if (!label) return field;

  return (
    <div ref={ref} aria-label={ariaLabel} className={cx('nx-copy-field-group', className)} {...props}>
      <span id={labelId} className="nx-copy-field-label">
        {label}
      </span>
      {field}
    </div>
  );
}

/** Hairline-bordered tinted read-only field with truncating text and an embedded Copy trigger that confirms for 1.8s. */
export const CopyField = slotted('CopyField', DefaultCopyField);
