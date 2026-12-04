/** Compositional flex/grid layout containers, bordered cards, dividers, scroll areas, and resizable split panes. */
'use client';

import { Icon } from '../Icon.js';
import {
  Accordion as SdkAccordion,
  AccordionHeader as SdkAccordionHeader,
  AccordionItem as SdkAccordionItem,
  AccordionPanel as SdkAccordionPanel,
  AccordionTrigger as SdkAccordionTrigger,
} from '@ui-sdk/react/accordion';
import {
  Collapsible as SdkCollapsible,
  CollapsiblePanel as SdkCollapsiblePanel,
  CollapsibleTrigger as SdkCollapsibleTrigger,
} from '@ui-sdk/react/collapsible';
import { ResizableHandle as SdkResizableHandle } from '@ui-sdk/react/resizable';
import { Separator as SdkSeparator } from '@ui-sdk/react/separator';
import {
  Children,
  Fragment,
  isValidElement,
  useState,
  type CSSProperties,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { Button } from '../Button.js';
import { Carousel, type CarouselProps, type CarouselSlide } from '../Carousel.js';
import { Drawer } from '../Drawer.js';
import { cx } from '../internal/cx.js';
import { Resizable, type ResizablePanel, type ResizableProps } from '../Resizable.js';
import { ScrollArea, type ScrollAreaProps } from '../ScrollArea.js';
import type { LayoutGap, SpaceScale } from './layoutStatic.js';

export * from './layoutStatic.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<ComponentProps<T>, 'onChange' | 'aria-label' | 'inlist'> & {
  ariaLabel?: string;
};

function isRenderableElement(node: ReactNode): node is ReactElement<Record<string, unknown>> {
  return isValidElement(node) && node.type !== Fragment;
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

/** Props for the `SplitLayout` responsive two-column catalog/filter layout with sticky side rail and optional mobile drawer. */
export interface SplitLayoutProps extends CleanElementProps<'div'> {
  /** Side rail content (typically filters, facet controls, or a summary panel). */
  side: ReactNode;
  /** Edge the side rail sits on (`'start'` default for a left filter rail, `'end'` for a right summary rail). */
  sidePosition?: 'start' | 'end';
  /** Desktop width of the side rail (default `'17.5rem'`, i.e. 280px). */
  sideWidth?: string;
  /** Pin the side rail while scrolling the main column on desktop (default `true`). */
  stickySide?: boolean;
  /** Top offset when `stickySide` is enabled (default `'1.5rem'`). */
  stickyOffset?: string;
  /** Gap between the side rail and main column (default `'lg'`). */
  gap?: LayoutGap;
  /** When set, collapses the side rail into a slide-in `<Drawer>` on narrow viewports with a pill trigger carrying this label. */
  drawerLabel?: string;
  /** Title shown in the mobile drawer header (defaults to `drawerLabel`). */
  drawerTitle?: string;
  /** Optional active-filter count badge shown on the mobile drawer trigger button. */
  drawerCount?: number;
  /** Controlled open state for the mobile drawer (optional; uncontrolled by default). */
  drawerOpen?: boolean;
  /** Called when the mobile drawer opens or closes. */
  onDrawerOpenChange?: (open: boolean) => void;
}

/** Responsive two-column split layout with a sticky desktop side rail and optional mobile `<Drawer>` toggle. */
export function SplitLayout({
  side,
  sidePosition = 'start',
  sideWidth = '17.5rem',
  stickySide = true,
  stickyOffset = '1.5rem',
  gap = 'lg',
  drawerLabel,
  drawerTitle,
  drawerCount,
  drawerOpen,
  onDrawerOpenChange,
  ariaLabel,
  className,
  style,
  children,
  ref,
  ...props
}: SplitLayoutProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = drawerOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (drawerOpen === undefined) setInternalOpen(next);
    onDrawerOpenChange?.(next);
  };
  const hasDrawer = Boolean(drawerLabel);

  return (
    <div
      ref={ref}
      aria-label={ariaLabel}
      data-slot="split-layout"
      data-side-position={sidePosition}
      data-sticky={stickySide ? '' : undefined}
      data-has-drawer={hasDrawer ? '' : undefined}
      className={cx('nx-split-layout', className)}
      style={
        {
          '--split-side-width': sideWidth,
          '--split-sticky-offset': stickyOffset,
          '--split-gap': GAP_TOKEN[gap],
          ...style,
        } as CSSProperties
      }
      {...props}
    >
      {hasDrawer ? (
        <div className="nx-split-layout-drawer-bar">
          <Button variant="secondary" size="sm" shape="pill" leadingIcon={<Icon name="sliders" size={14} />} onClick={() => setOpen(true)}>
            {drawerLabel}
            {drawerCount !== undefined && drawerCount > 0 ? <span className="nx-split-layout-count">{drawerCount}</span> : null}
          </Button>
          <Drawer
            open={open}
            onOpenChange={(next) => setOpen(next)}
            side={sidePosition === 'end' ? 'right' : 'left'}
            title={drawerTitle ?? drawerLabel ?? ''}
          >
            {side}
          </Drawer>
        </div>
      ) : null}
      <aside className="nx-split-layout-side">{side}</aside>
      <div className="nx-split-layout-main">{children}</div>
    </div>
  );
}

/* ============================================================================
 * 2. Separator / Divider
 * ========================================================================== */

/** Props for the `Separator` horizontal or vertical rule. */
export interface SeparatorProps {
  orientation?: 'horizontal' | 'vertical';
  decorative?: boolean;
  label?: ReactNode;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
}

/** Visual and accessible divider line with optional inline label. */
export function Separator({ orientation = 'horizontal', decorative = false, label, className, style, ref }: SeparatorProps) {
  if (label !== undefined && orientation === 'horizontal') {
    return (
      <div
        ref={ref}
        role={decorative ? 'none' : 'separator'}
        aria-orientation={decorative ? undefined : 'horizontal'}
        className={cx('nx-separator-with-label', className)}
        style={style}
      >
        <SdkSeparator decorative orientation="horizontal" className="nx-separator" />
        <span className="nx-separator-label">{label}</span>
        <SdkSeparator decorative orientation="horizontal" className="nx-separator" />
      </div>
    );
  }

  return (
    <SdkSeparator ref={ref} orientation={orientation} decorative={decorative} className={cx('nx-separator', className)} style={style} />
  );
}

/* ============================================================================
 * 4. Accordion & Collapsible
 * ========================================================================== */

/** Single disclosure item definition for `Accordion`. */
export interface AccordionItemDefinition<T extends string = string> {
  value: T;
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  content: ReactNode;
  disabled?: boolean;
}

/** Props for the `Accordion` disclosure stack. */
export interface AccordionProps<T extends string = string> {
  items?: ReadonlyArray<AccordionItemDefinition<T>>;
  value?: T[];
  defaultValue?: T[];
  onValueChange?: (value: T[]) => void;
  multiple?: boolean;
  collapsible?: boolean;
  disabled?: boolean;
  keepMounted?: boolean;
  hiddenUntilFound?: boolean;
  orientation?: 'vertical' | 'horizontal';
  variant?: 'default' | 'bordered' | 'separated';
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
  children?: ReactNode;
}

/** Props for `Accordion.Item`. */
export interface AccordionItemProps extends CleanElementProps<'div'> {
  value: string;
  disabled?: boolean;
}

function AccordionItemPart({ ariaLabel, className, ...props }: AccordionItemProps) {
  return <SdkAccordionItem aria-label={ariaLabel} className={cx('nx-accordion-item', className)} {...props} />;
}

/** Props for `Accordion.Header`. */
export type AccordionHeaderProps = CleanElementProps<'h3'>;

function AccordionHeaderPart({ ariaLabel, className, ...props }: AccordionHeaderProps) {
  return <SdkAccordionHeader aria-label={ariaLabel} className={cx('nx-accordion-header', className)} {...props} />;
}

/** Props for `AccordionTrigger`. */
export type AccordionTriggerProps = CleanElementProps<'button'>;

/** Expand/collapse button header inside an `Accordion` item. */
export function AccordionTrigger({ children, ariaLabel, className, ...props }: AccordionTriggerProps) {
  return (
    <SdkAccordionTrigger
      aria-label={ariaLabel}
      className={cx('nx-accordion-trigger', className)}
      {...(props as unknown as Record<string, unknown>)}
    >
      <span className="nx-accordion-trigger-main">{children}</span>
      <Icon name="caret-down" size={14} className="nx-accordion-chevron" />
    </SdkAccordionTrigger>
  );
}

/** Props for `Accordion.Panel`. */
export interface AccordionPanelProps extends CleanElementProps<'div'> {
  keepMounted?: boolean;
  hiddenUntilFound?: boolean;
}

function AccordionPanelPart({ ariaLabel, className, ...props }: AccordionPanelProps) {
  return <SdkAccordionPanel aria-label={ariaLabel} className={cx('nx-accordion-panel', className)} {...props} />;
}

function AccordionBase<T extends string = string>({
  items,
  value,
  defaultValue,
  onValueChange,
  multiple,
  collapsible = true,
  disabled,
  keepMounted,
  hiddenUntilFound,
  orientation,
  variant = 'default',
  ariaLabel,
  className,
  style,
  ref,
  children,
}: AccordionProps<T>) {
  return (
    <SdkAccordion<T>
      {...({
        ref,
        value,
        defaultValue,
        onValueChange: onValueChange ? (next: T[]) => onValueChange(next) : undefined,
        multiple,
        collapsible,
        disabled,
        keepMounted,
        hiddenUntilFound,
        orientation,
        'aria-label': ariaLabel,
        'data-variant': variant,
        className: cx('nx-accordion', className),
        style,
      } as unknown as React.ComponentProps<typeof SdkAccordion<T>>)}
    >
      {items
        ? items.map((item) => (
            <SdkAccordionItem key={item.value} value={item.value} disabled={item.disabled} className="nx-accordion-item">
              <SdkAccordionHeader className="nx-accordion-header">
                <AccordionTrigger>
                  {item.icon !== undefined && (
                    <span className="nx-accordion-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                  )}
                  <span className="nx-accordion-heading-copy">
                    <span className="nx-accordion-title">{item.title}</span>
                    {item.subtitle !== undefined && <span className="nx-accordion-subtitle">{item.subtitle}</span>}
                  </span>
                </AccordionTrigger>
              </SdkAccordionHeader>
              <SdkAccordionPanel className="nx-accordion-panel">
                <div className="nx-accordion-panel-inner">{item.content}</div>
              </SdkAccordionPanel>
            </SdkAccordionItem>
          ))
        : children}
    </SdkAccordion>
  );
}

/** Vertically stacked disclosure sections with single or multiple expansion. */
export const Accordion = Object.assign(AccordionBase, {
  Root: AccordionBase,
  Item: AccordionItemPart,
  Header: AccordionHeaderPart,
  Trigger: AccordionTrigger,
  Panel: AccordionPanelPart,
});

/** Props for the `Collapsible` disclosure panel. */
export interface CollapsibleProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onOpenChangeComplete?: (open: boolean) => void;
  disabled?: boolean;
  trigger?: ReactNode;
  title?: ReactNode;
  keepMounted?: boolean;
  hiddenUntilFound?: boolean;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
  children?: ReactNode;
}

/** Props for `Collapsible.Trigger`. */
export type CollapsibleTriggerProps = CleanElementProps<'button'>;

function CollapsibleTriggerPart({ ariaLabel, className, ...props }: CollapsibleTriggerProps) {
  return <SdkCollapsibleTrigger aria-label={ariaLabel} className={className} {...props} />;
}

/** Props for `Collapsible.Panel`. */
export interface CollapsiblePanelProps extends CleanElementProps<'div'> {
  keepMounted?: boolean;
  hiddenUntilFound?: boolean;
}

function CollapsiblePanelPart({ ariaLabel, className, ...props }: CollapsiblePanelProps) {
  return <SdkCollapsiblePanel aria-label={ariaLabel} className={cx('nx-collapsible-panel', className)} {...props} />;
}

function CollapsibleBase({
  open,
  defaultOpen,
  onOpenChange,
  onOpenChangeComplete,
  disabled,
  trigger,
  title,
  keepMounted,
  hiddenUntilFound,
  ariaLabel,
  className,
  style,
  ref,
  children,
}: CollapsibleProps) {
  const isCompound =
    trigger === undefined &&
    title === undefined &&
    hasCompoundChild(children, [SdkCollapsibleTrigger, SdkCollapsiblePanel, CollapsibleTriggerPart, CollapsiblePanelPart]);

  return (
    <SdkCollapsible
      ref={ref}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}
      onOpenChangeComplete={onOpenChangeComplete}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cx('nx-collapsible', className)}
      style={style}
    >
      {isCompound ? (
        children
      ) : (
        <>
          {trigger !== undefined && isRenderableElement(trigger) ? (
            <SdkCollapsibleTrigger render={trigger} />
          ) : (
            <SdkCollapsibleTrigger className="nx-collapsible-trigger">
              <span>{trigger ?? title}</span>
              <Icon name="caret-down" size={14} className="nx-accordion-chevron" />
            </SdkCollapsibleTrigger>
          )}
          <SdkCollapsiblePanel keepMounted={keepMounted} hiddenUntilFound={hiddenUntilFound} className="nx-collapsible-panel">
            {children}
          </SdkCollapsiblePanel>
        </>
      )}
    </SdkCollapsible>
  );
}

/** Single expandable/collapsible section with trigger button and content panel. */
export const Collapsible = Object.assign(CollapsibleBase, {
  Root: CollapsibleBase,
  Trigger: CollapsibleTriggerPart,
  Panel: CollapsiblePanelPart,
});

/* ============================================================================
 * 5. Resizable, ScrollArea & Carousel (canonical slotted implementations)
 * ========================================================================== */

/** Props for `ResizableHandle`. */
export interface ResizableHandleProps extends CleanElementProps<'div'> {
  disabled?: boolean;
}

/** Draggable and keyboard-accessible separator handle between resizable panels. */
export function ResizableHandle({ children, ariaLabel, className, ...props }: ResizableHandleProps) {
  return (
    <SdkResizableHandle aria-label={ariaLabel} className={cx('nx-resizable-handle', className)} {...props}>
      {children ?? <span className="nx-resizable-grip" aria-hidden="true" />}
    </SdkResizableHandle>
  );
}

export {
  Carousel,
  Resizable,
  ScrollArea,
  type CarouselProps,
  type CarouselSlide,
  type ResizablePanel,
  type ResizableProps,
  type ScrollAreaProps,
};
