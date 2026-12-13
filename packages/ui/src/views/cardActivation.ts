/** Decides whether a click should activate a board or grid card, respecting nested controls and portals. */
import type { MouseEvent } from 'react';

// Custom card slots can contain controls, including SVG icons inside a button.
// A portal can also bubble through React without being a child of the card.
export function activatesCard(event: MouseEvent<HTMLElement>): boolean {
  const { target, currentTarget } = event;
  if (event.defaultPrevented || !(target instanceof Element) || !currentTarget.contains(target)) return false;
  const control = target.closest(
    'button, a, input, select, textarea, label, summary, [role="button"], [role="link"], [role="checkbox"], [role="switch"], [contenteditable]:not([contenteditable="false"])',
  );
  return !control || control === currentTarget || !currentTarget.contains(control);
}
