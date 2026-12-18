/** Pure-CSS spatial layout primitives (`Box`, `Container`, `Stack`, `Row`, `Cluster`, `Grid`, `Beside`) and `Card`. */
'use client';

import { Children, isValidElement, useId, type CSSProperties, type ComponentProps, type ReactNode } from 'react';
import { cx, toKitTone, type Tone } from '../internal/cx.js';
import { InCardContext, useInCard } from '../internal/surfaceSeam.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<ComponentProps<T>, 'onChange' | 'aria-label' | 'inlist'> & {
  ariaLabel?: string;
};

function given(value: ReactNode): boolean {
  return value !== undefined && value !== null && value !== false;
}

function hasCompoundChild(children: ReactNode, candidates: ReadonlyArray<unknown>): boolean {
  let found = false;
  Children.forEach(children, (child) => {
    if (isValidElement(child) && candidates.includes(child.type)) {
      found = true;
    }
  });
  return found;
}

/* ============================================================================
 * Spatial Primitives: Box, Container, Stack, Row, Cluster, Grid, Beside
 * ========================================================================== */

/** Spacing scale tokens for padding and grid gaps. */
export type SpaceScale = 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';

/** Layout gap scale shared across `Stack`, `Row`, `Cluster`, and `Beside`. */
export type LayoutGap = 'tight' | 'field' | 'section' | SpaceScale;

const SPACE_TOKEN: Record<SpaceScale, string> = {
  none: '0px',
  xs: 'var(--space-1)',
  sm: 'var(--space-2)',
  md: 'var(--space-4h)',
  lg: 'var(--space-6)',
  xl: 'var(--space-7)',
};

const GAP_TOKEN: Record<LayoutGap, string> = {
  tight: 'var(--space-2)',
  field: 'var(--space-5, 20px)',
  section: 'var(--space-8, 40px)',
  ...SPACE_TOKEN,
};

/** Intrinsic HTML tag supported by `Box`. */
export type BoxTag = 'div' | 'section' | 'article' | 'aside' | 'header' | 'footer' | 'main' | 'nav' | 'span';

/** Props for the `Box` surface container. */
export interface BoxProps extends CleanElementProps<'div'> {
  as?: BoxTag;
  padding?: SpaceScale;
  surface?: 'none' | 'subtle' | 'surface' | 'elevated' | 'inset';
  bordered?: boolean;
  rounded?: 'none' | 'sm' | 'md' | 'lg' | 'xl';
}

/** Generic layout box with tokenized padding, surface fill, border, and corner radius. */
export function Box({ as: Tag = 'div', padding, surface, bordered, rounded, ariaLabel, className, style, ...props }: BoxProps) {
  const boxStyle: CSSProperties = {
    ...(padding ? { padding: SPACE_TOKEN[padding] } : undefined),
    ...style,
  };

  return (
    <Tag
      aria-label={ariaLabel}
      data-surface={surface && surface !== 'none' ? surface : undefined}
      data-bordered={bordered ? '' : undefined}
      data-rounded={rounded}
      className={cx('nx-box', className)}
      style={boxStyle}
      {...props}
    />
  );
}

/** Props for the `Container` max-width wrapper. */
export interface ContainerProps extends CleanElementProps<'div'> {
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'full';
  padded?: boolean;
}

/** Centered max-width page or section container. */
export function Container({ size = 'xl', padded = true, ariaLabel, className, ...props }: ContainerProps) {
  return (
    <div
      aria-label={ariaLabel}
      data-size={size}
      data-padded={padded ? '' : undefined}
      className={cx('nx-container', className)}
      {...props}
    />
  );
}

/** Props for the `Stack` vertical flex container. */
export interface StackProps extends CleanElementProps<'div'> {
  as?: 'div' | 'ul' | 'ol';
  gap?: LayoutGap;
  align?: 'stretch' | 'start' | 'center' | 'end';
  justify?: 'start' | 'center' | 'end' | 'between';
}

/** Vertical flex stack with tokenized spacing between children. */
export function Stack({ as = 'div', gap = 'field', align = 'stretch', justify, ariaLabel, className, style, ref, ...props }: StackProps) {
  const Tag = as as 'div';
  return (
    <Tag
      ref={ref}
      aria-label={ariaLabel}
      data-align={align}
      data-justify={justify}
      className={cx('kit-stack', `kit-gap-${gap}`, 'nx-stack', className)}
      style={{ '--layout-gap': GAP_TOKEN[gap], ...style } as CSSProperties}
      {...props}
    />
  );
}

/** Props for the `Row` horizontal flex container. */
export interface RowProps extends CleanElementProps<'div'> {
  gap?: LayoutGap;
  align?: 'start' | 'center' | 'end' | 'baseline' | 'stretch';
  justify?: 'start' | 'center' | 'end' | 'between' | 'around';
  wrap?: boolean;
  foot?: boolean;
}

/** Horizontal flex row that wraps onto new lines when needed. */
export function Row({
  gap = 'field',
  align = 'center',
  justify,
  wrap = true,
  foot = false,
  ariaLabel,
  className,
  style,
  ...props
}: RowProps) {
  return (
    <div
      aria-label={ariaLabel}
      data-align={align}
      data-justify={justify}
      data-wrap={wrap ? '' : undefined}
      data-foot-actions={foot ? '' : undefined}
      className={cx('kit-row', `kit-gap-${gap}`, `kit-align-${align}`, 'nx-row', className)}
      style={{ '--layout-gap': GAP_TOKEN[gap], ...style } as CSSProperties}
      {...props}
    />
  );
}

/** Props for the `Cluster` responsive auto-fit column grid. */
export interface ClusterProps extends CleanElementProps<'div'> {
  /** Minimum column width as a CSS length (`'16rem'` by default). */
  min?: string;
  gap?: LayoutGap;
}

/** Responsive grid of equal columns at least `min` wide that wraps without sideways scroll. */
export function Cluster({ min = '16rem', gap = 'field', ariaLabel, className, style, ...props }: ClusterProps) {
  return (
    <div
      aria-label={ariaLabel}
      data-auto-grid=""
      className={cx('kit-cluster', `kit-gap-${gap}`, 'nx-cluster', className)}
      style={
        {
          '--kit-cluster-min': min,
          '--layout-cluster-min': min,
          '--layout-gap': GAP_TOKEN[gap],
          ...style,
        } as CSSProperties
      }
      {...props}
    />
  );
}

/** Props for the `Grid` CSS grid container. */
export interface GridProps extends CleanElementProps<'div'> {
  columns?: number | string;
  gap?: LayoutGap;
  align?: 'start' | 'center' | 'end' | 'stretch';
}

/** Multi-column CSS grid layout container. */
export function Grid({ columns = 2, gap = 'md', align = 'stretch', ariaLabel, className, style, ...props }: GridProps) {
  const gridTemplateColumns = typeof columns === 'number' ? `repeat(${Math.max(1, columns)}, minmax(0, 1fr))` : columns;

  return (
    <div
      aria-label={ariaLabel}
      data-align={align}
      data-cols={typeof columns === 'number' ? String(Math.max(1, columns)) : undefined}
      className={cx('nx-grid', className)}
      style={
        {
          '--layout-gap': GAP_TOKEN[gap],
          '--layout-grid-cols': gridTemplateColumns,
          ...style,
        } as CSSProperties
      }
      {...props}
    />
  );
}

/** Props for the `Beside` main-plus-rail asymmetric two-column layout. */
export interface BesideProps extends CleanElementProps<'div'> {
  rail: ReactNode;
  railWidth?: string;
  side?: 'start' | 'end';
  gap?: LayoutGap;
  stackBelow?: string;
}

/** Main content column beside a fixed-width rail that stacks cleanly on narrow containers. */
export function Beside({
  rail,
  railWidth = '20rem',
  side = 'end',
  gap,
  stackBelow,
  ariaLabel,
  className,
  style,
  children,
  ref,
  ...props
}: BesideProps) {
  const mark = `kit-beside-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const stacks = stackBelow !== undefined && /^\d+(\.\d+)?(rem|em|px|ch)$/.test(stackBelow.trim()) ? stackBelow.trim() : undefined;

  return (
    <div ref={ref} aria-label={ariaLabel} className="kit-beside-host" {...props}>
      {stacks && (
        <style>{`@container kit-beside (max-width: ${stacks}) { .${mark} > .kit-beside-main, .${mark} > .kit-beside-rail { flex-basis: 100%; } }`}</style>
      )}
      <div
        data-side={side}
        className={cx('kit-beside nx-beside', side === 'start' && 'kit-beside-start', stacks && mark, gap && `kit-gap-${gap}`, className)}
        style={
          {
            '--kit-beside-rail': railWidth,
            '--layout-rail-width': railWidth,
            ...(gap ? { '--layout-gap': GAP_TOKEN[gap] } : undefined),
            ...(stacks ? { '--layout-stack-below': stacks } : undefined),
            ...style,
          } as CSSProperties
        }
      >
        <div className="kit-beside-main nx-beside-main">{children}</div>
        <div className="kit-beside-rail nx-beside-rail">{rail}</div>
      </div>
    </div>
  );
}

/* ============================================================================
 * Card (Unified Kit + Compound Surface)
 * ========================================================================== */

/** Surface elevation variant for `Card`. */
export type CardVariant = 'default' | 'subtle' | 'elevated' | 'ghost';

/** Props for `Card.Header`. */
export interface CardHeaderProps extends CleanElementProps<'div'> {
  bordered?: boolean;
}

/** Header bar inside a compound `Card`. */
export function CardHeader({ bordered = false, ariaLabel, className, ...props }: CardHeaderProps) {
  return <div aria-label={ariaLabel} data-bordered={bordered ? '' : undefined} className={cx('nx-card-header', className)} {...props} />;
}

/** Props for `Card.Title`. */
export type CardTitleProps = CleanElementProps<'h3'>;

/** Heading element inside a compound `Card.Header`. */
export function CardTitle({ ariaLabel, className, ...props }: CardTitleProps) {
  return <h3 aria-label={ariaLabel} className={cx('kit-card-title nx-card-title', className)} {...props} />;
}

/** Props for `Card.Description`. */
export type CardDescriptionProps = CleanElementProps<'p'>;

/** Secondary description line inside a compound `Card.Header`. */
export function CardDescription({ ariaLabel, className, ...props }: CardDescriptionProps) {
  return <p aria-label={ariaLabel} className={cx('kit-card-description nx-card-description', className)} {...props} />;
}

/** Props for `Card.Body`. */
export interface CardBodyProps extends CleanElementProps<'div'> {
  flush?: boolean;
}

/** Content body inside a compound `Card`. */
export function CardBody({ flush = false, ariaLabel, className, ...props }: CardBodyProps) {
  return <div aria-label={ariaLabel} data-flush={flush ? '' : undefined} className={cx('nx-card-body', className)} {...props} />;
}

/** Props for `Card.Footer`. */
export type CardFooterProps = CleanElementProps<'div'>;

/** Footer bar inside a compound `Card`. */
export function CardFooter({ ariaLabel, className, ...props }: CardFooterProps) {
  return <div aria-label={ariaLabel} className={cx('nx-card-footer', className)} {...props} />;
}

/** Props for the unified `Card` container. */
export interface CardProps extends Omit<CleanElementProps<'div'>, 'title'> {
  title?: ReactNode;
  level?: 2 | 3 | 4;
  count?: ReactNode;
  action?: ReactNode;
  actions?: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  footer?: ReactNode;
  tone?: Tone;
  ground?: 'nav';
  variant?: CardVariant;
  interactive?: boolean;
  flush?: boolean;
  borderedHeader?: boolean;
}

function CardBase({
  title,
  level = 3,
  count,
  action,
  actions,
  description,
  badge,
  footer,
  tone,
  ground,
  variant = 'default',
  interactive = false,
  flush = false,
  borderedHeader = false,
  ariaLabel,
  className,
  children,
  ...props
}: CardProps) {
  const nested = Boolean(useInCard());
  const resolvedAction = action ?? actions;
  const hasHeader = title !== undefined || given(description) || given(count) || given(resolvedAction) || given(badge);
  const isCompound = !hasHeader && footer === undefined && hasCompoundChild(children, [CardHeader, CardBody, CardFooter]);

  const Tag = `h${level}` as 'h2' | 'h3' | 'h4';
  const kitTone = toKitTone(tone);
  const heading = title !== undefined && (
    <Tag className={cx('kit-card-title nx-card-title', kitTone && `kit-card-title-${kitTone}`)}>{title}</Tag>
  );

  return (
    <div
      aria-label={ariaLabel}
      data-ground={ground}
      data-compound={isCompound ? '' : undefined}
      data-variant={nested ? undefined : variant}
      data-interactive={interactive ? '' : undefined}
      className={cx(nested ? 'kit-group' : 'kit-card nx-card', interactive && 'nx-focusable', className)}
      {...props}
    >
      {isCompound ? (
        <InCardContext.Provider value={{ titled: false, level }}>{children}</InCardContext.Provider>
      ) : (
        <>
          {given(count) || given(resolvedAction) || given(badge) ? (
            <div className={cx('kit-card-head', borderedHeader && 'nx-card-header')} data-bordered={borderedHeader ? '' : undefined}>
              {heading}
              {given(badge) && badge}
              {given(count) && <span className="kit-card-count">{count}</span>}
              {given(resolvedAction) && <span className="kit-card-action nx-card-actions">{resolvedAction}</span>}
            </div>
          ) : (
            heading
          )}
          {given(description) && <p className="kit-card-description nx-card-description">{description}</p>}
          <InCardContext.Provider value={{ titled: title !== undefined, level }}>
            {flush ? (
              <div data-flush="" className="nx-card-body">
                {children}
              </div>
            ) : (
              children
            )}
          </InCardContext.Provider>
          {given(footer) && <CardFooter>{footer}</CardFooter>}
        </>
      )}
    </div>
  );
}

/** Bordered surface card that collapses to a plain group when nested inside another `Card`. */
export const Card = Object.assign(CardBase, {
  Header: CardHeader,
  Title: CardTitle,
  Description: CardDescription,
  Body: CardBody,
  Footer: CardFooter,
});
