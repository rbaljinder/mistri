/**
 * Shared WAI-ARIA keyboard navigation handler for bespoke horizontal `role="tablist"` widgets.
 */
import type { KeyboardEvent } from 'react';
import { activeElementIn } from '../internal/activeElement.js';

export function handleTablistKeyDown(event: KeyboardEvent<HTMLElement>): void {
  const key = event.key;
  if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled]):not([aria-disabled="true"])')];
  if (tabs.length < 2) return;
  const rawActive = activeElementIn(event.currentTarget);
  const active = rawActive instanceof HTMLElement ? rawActive : null;
  const current = active ? tabs.indexOf(active) : tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
  const idx = current >= 0 ? current : 0;
  let next = idx;
  if (key === 'ArrowRight') next = (idx + 1) % tabs.length;
  else if (key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
  else if (key === 'Home') next = 0;
  else if (key === 'End') next = tabs.length - 1;
  const target = tabs[next];
  if (!target) return;
  event.preventDefault();
  target.focus();
  target.click();
}
