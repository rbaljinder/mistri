/* Keyboard navigation within a row of destinations and a wrapping project progress summary. */
import { slotted } from './internal/uiKitContext.js';
import type { ReactNode } from 'react';
import { ProgressBar } from './FormParts.js';

export interface NavigationGroupProps {
  ariaLabel: string;
  children: ReactNode;
  className?: string;
}

/** A named row of links and buttons. Arrow keys move focus without activating a destination. */
function DefaultNavigationGroup({ ariaLabel, children, className }: NavigationGroupProps) {
  return (
    <nav
      aria-label={ariaLabel}
      data-slot="navigation-group"
      className={className}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing)
          return;
        if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        const row = event.currentTarget;
        const controls = Array.from(row.querySelectorAll<HTMLElement>('a[href],button')).filter(
          (el) =>
            el.closest('nav') === row &&
            !el.matches(':disabled,[tabindex="-1"]') &&
            !el.closest('[hidden],[inert],[aria-disabled="true"],[aria-hidden="true"]') &&
            (el.checkVisibility?.({ visibilityProperty: true }) ?? true),
        );
        const i = controls.indexOf(event.target as HTMLElement);
        if (i < 0) return;
        const step = globalThis.getComputedStyle(row).direction === 'rtl' ? -1 : 1;
        const next =
          event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : event.key === 'ArrowRight' ? i + step : i - step;
        event.preventDefault();
        controls[(next + controls.length) % controls.length].focus();
      }}
    >
      {children}
    </nav>
  );
}

export interface ProgressSummaryProps {
  status: ReactNode;
  value: number;
  max: number;
  label: string;
  empty: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/** A wrapping status row. For an empty range the host supplies a message instead of a progress indicator. */
function DefaultProgressSummary({ status, value, max, label, empty, actions, className }: ProgressSummaryProps) {
  return (
    <div data-slot="progress-summary" className={className}>
      {status}
      <div part="progress-value">{max > 0 ? <ProgressBar label={label} value={value} max={max} /> : empty}</div>
      {actions}
    </div>
  );
}

export const NavigationGroup = slotted('NavigationGroup', DefaultNavigationGroup);
export const ProgressSummary = slotted('ProgressSummary', DefaultProgressSummary);
