/** Inline alerts, callouts, empty states, loading skeletons, meters, and toast notifications. */
'use client';

import { Icon } from '../Icon.js';
import {
  Toast as SdkToast,
  ToastAction as SdkToastAction,
  ToastClose as SdkToastClose,
  ToastDescription as SdkToastDescription,
  ToastRegion as SdkToastRegion,
  ToastTitle as SdkToastTitle,
} from '@ui-sdk/react/toast';
import type { ComponentProps, CSSProperties, ReactNode, Ref } from 'react';
import { cx } from '../internal/cx.js';

type CleanElementProps<T extends keyof React.JSX.IntrinsicElements> = Omit<ComponentProps<T>, 'onChange' | 'aria-label' | 'inlist'> & {
  ariaLabel?: string;
};

/* ============================================================================
 * 1. Toaster & Imperative toast (Self-contained types without __UiBag / any)
 * ========================================================================== */

/** Semantic notification category for toast messages. */
export type ToastType = 'default' | 'info' | 'success' | 'warning' | 'error' | 'loading';

/** Action button configuration for a toast notification. */
export interface ToastActionSpec {
  label: ReactNode;
  onClick: () => void;
}

/** Cancel button configuration for a toast notification. */
export interface ToastCancelSpec {
  label: ReactNode;
  onCancel?: () => void;
}

/** Payload describing a single toast notification. */
export interface ToastData<Data = ReactNode> {
  id?: string;
  type: ToastType;
  title?: Data;
  description?: Data;
  duration?: number;
  dismissible?: boolean;
  action?: ToastActionSpec;
  cancel?: ToastCancelSpec;
}

/** Options accepted when dispatching a toast notification. */
export interface ToastOptions<Data = ReactNode> {
  id?: string;
  type?: ToastType;
  title?: Data;
  description?: Data;
  duration?: number;
  dismissible?: boolean;
  action?: ToastActionSpec;
  cancel?: ToastCancelSpec;
}

/** Active toast queue item passed to custom `Toaster` render functions. */
export interface ToastItem<Data = ReactNode> {
  id: string;
  data: ToastData<Data>;
}

/** Imperative toast controller returned by `createToaster`. */
export interface ToastController<Data = ReactNode> {
  show: (options: ToastOptions<Data> | Data) => string;
  success: (title: Data, options?: Omit<ToastOptions<Data>, 'type' | 'title'>) => string;
  error: (title: Data, options?: Omit<ToastOptions<Data>, 'type' | 'title'>) => string;
  warning: (title: Data, options?: Omit<ToastOptions<Data>, 'type' | 'title'>) => string;
  info: (title: Data, options?: Omit<ToastOptions<Data>, 'type' | 'title'>) => string;
  loading: (title: Data, options?: Omit<ToastOptions<Data>, 'type' | 'title'>) => string;
  dismiss: (id?: string) => void;
}

/** Placement and queue props for the toast region container. */
export interface ToastRegionProps {
  toaster?: ToastController<ReactNode>;
  side?: 'top' | 'bottom';
  align?: 'start' | 'center' | 'end';
  maxVisible?: number;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
}

function renderToastIcon(type: ToastType): ReactNode {
  switch (type) {
    case 'success':
      return <Icon name="check-circle" size={17} weight="bold" />;
    case 'error':
      return <Icon name="x-circle" size={17} weight="bold" />;
    case 'warning':
      return <Icon name="warning" size={17} weight="bold" />;
    case 'info':
      return <Icon name="info" size={17} weight="bold" />;
    case 'loading':
      return <span className="nx-spinner" />;
    default:
      return null;
  }
}

/** Props for the `Toaster` viewport region. */
export interface ToasterProps extends ToastRegionProps {
  words?: { dismiss?: string };
  children?: (toastData: ToastData<ReactNode>, item: ToastItem<ReactNode>) => ReactNode;
}

function ToasterRegionPart({ ariaLabel, className, children, ...props }: ToastRegionProps & { children?: ReactNode }) {
  return (
    <SdkToastRegion aria-label={ariaLabel} className={cx('nx-toast-region', className)} {...(props as Record<string, unknown>)}>
      {children as never}
    </SdkToastRegion>
  );
}

function ToastCardPart({ ariaLabel, className, ...props }: CleanElementProps<'div'>) {
  return <SdkToast aria-label={ariaLabel} className={cx('nx-toast', className)} {...(props as unknown as Record<string, unknown>)} />;
}

function ToastTitlePart({ ariaLabel, className, ...props }: CleanElementProps<'div'>) {
  return <SdkToastTitle aria-label={ariaLabel} className={cx('nx-toast-title', className)} {...props} />;
}

function ToastDescriptionPart({ ariaLabel, className, ...props }: CleanElementProps<'div'>) {
  return <SdkToastDescription aria-label={ariaLabel} className={cx('nx-toast-description', className)} {...props} />;
}

function ToastActionPart({ ariaLabel, className, ...props }: CleanElementProps<'button'>) {
  return <SdkToastAction aria-label={ariaLabel} className={cx('nx-toast-action-btn', className)} {...props} />;
}

function ToastClosePart({ ariaLabel, className, action, ...props }: CleanElementProps<'button'> & { action?: () => void }) {
  return <SdkToastClose aria-label={ariaLabel} action={action} className={cx('nx-toast-close-btn', className)} {...props} />;
}

function ToasterBase({
  toaster,
  side = 'bottom',
  align = 'end',
  maxVisible = 4,
  ariaLabel,
  className,
  style,
  ref,
  words,
  children,
}: ToasterProps) {
  const dismissLabel = words?.dismiss ?? 'Dismiss notification';
  return (
    <SdkToastRegion
      ref={ref}
      toaster={toaster as never}
      side={side}
      align={align}
      maxVisible={maxVisible}
      aria-label={ariaLabel}
      className={cx('nx-toast-region', className)}
      style={style}
    >
      {children
        ? (t: unknown, item: unknown) => children(t as ToastData<ReactNode>, item as ToastItem<ReactNode>)
        : (t) => {
            const icon = renderToastIcon(t.type as ToastType);
            return (
              <SdkToast className="nx-toast" data-type={t.type}>
                {icon !== null && (
                  <span className="nx-toast-icon" data-type={t.type} aria-hidden="true">
                    {icon}
                  </span>
                )}
                <div className="nx-toast-body">
                  {t.title != null && <SdkToastTitle className="nx-toast-title" />}
                  {t.description != null && <SdkToastDescription className="nx-toast-description" />}
                </div>
                {(t.action || t.cancel) && (
                  <div className="nx-toast-actions">
                    {t.action && <SdkToastAction className="nx-toast-action-btn" />}
                    {t.cancel && (
                      <SdkToastClose action={t.cancel.onCancel} className="nx-toast-cancel-btn">
                        {t.cancel.label}
                      </SdkToastClose>
                    )}
                  </div>
                )}
                {t.dismissible !== false && !t.cancel && (
                  <SdkToastClose className="nx-toast-close-btn" aria-label={dismissLabel}>
                    <Icon name="x" size={14} weight="bold" />
                  </SdkToastClose>
                )}
              </SdkToast>
            );
          }}
    </SdkToastRegion>
  );
}

/** Accessible toast notification region rendering stacked alerts in the viewport corner. */
export const Toaster = Object.assign(ToasterBase, {
  Region: ToasterRegionPart,
  Toast: ToastCardPart,
  Title: ToastTitlePart,
  Description: ToastDescriptionPart,
  Action: ToastActionPart,
  Close: ToastClosePart,
});

export * from './feedbackStatic.js';
export * from './meter.js';
