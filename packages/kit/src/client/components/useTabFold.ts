/**
 * A strip of tabs that fits its row: the tabs that do not fit go under a More menu at its end, never past the edge
 * for the reader to scroll to (design.md, "Nothing scrolls sideways"). A tenant App's strips ran 648px in a 627px room at a
 * desk, and past a phone's on its cases, alerts and approvals, and a strip that scrolls hides that there is more.
 *
 * Every tab stays drawn, so each can be measured as it is (its count arriving, the look's font loading): one that is
 * folded wears `data-folded`, which the stylesheet takes out of the row (absolute, hidden) without changing its width.
 * The tab chosen is never folded: it keeps its place in order, and the ones before it give way. The fold is decided
 * in a layout effect, before the first paint, and again before the paint after any size changes, so a tab is never
 * seen in one place and then another.
 */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { viewportBox } from '../core.js';

/**
 * Which items are shown: as many as fit in order, with room left for More where any do not, and the chosen one always
 * among them (the last that fit give way to it). `widths` are each item's own, `gap` the space between two. Those in
 * `yields` give way first, whatever their place: an empty list kept only for its Add folds before one that has rows (a
 * field report's Attachments waited under More behind four empty tabs).
 */
export function foldTabs(
  widths: readonly number[],
  room: number,
  more: number,
  gap: number,
  active: number,
  yields: ReadonlySet<number> = NONE,
): number[] {
  const all = widths.map((_, i) => i);
  const span = (items: readonly number[]) => items.reduce((sum, i) => sum + widths[i], 0) + gap * Math.max(0, items.length - 1);
  if (span(all) <= room) return all;
  /* More stands after the shown ones, a gap before it. */
  const budget = room - more - gap;
  const shown: number[] = [];
  for (const i of [...all.filter((i) => !yields.has(i)), ...all.filter((i) => yields.has(i))]) {
    if (span([...shown, i]) > budget) break;
    shown.push(i);
  }
  if (active >= 0 && active < widths.length && !shown.includes(active)) {
    while (shown.length && span([...shown, active]) > budget) shown.pop();
    shown.push(active);
  }
  return shown.sort((a, b) => a - b);
}

/**
 * The least a strip can be drawn at and still hold what it never folds: the chosen tab and, beside it, More, the gap
 * between them (no more than every tab takes). Narrower, the chosen tab ran under More: Compass's contacts at 320px drew
 * "Primary contacts 150" and More over each other, beside the Records/Table switch.
 */
export function leastStrip(widths: readonly number[], more: number, gap: number, active: number): number {
  const natural = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1);
  const chosen = widths[active] ?? 0;
  return Math.min(natural, chosen + (chosen ? gap : 0) + more);
}

/* A tab's width is fractional (its words), and a strip's room is whole pixels: what a sum of fractions may lose. */
const SLACK = 0.5;

/**
 * Brings a list's verbs, which a desk draws on the strip's own line (structure.css), level with the chosen tab's words:
 * the strip's height is the look's and the button's is the platform's, so no one distance fits both. Read with the last
 * nudge taken off, so a second reading of the same page says the same.
 */
function centerBar(strip: HTMLElement, bar: HTMLElement): void {
  const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]');
  const button = bar.querySelector<HTMLElement>('button');
  if (!tab || !button) return;
  const style = getComputedStyle(tab);
  const px = (length: string) => parseFloat(length) || 0;
  const words = viewportBox(tab);
  const drawn = viewportBox(button);
  // As applied, not as last said: a phone keeps the bar on a row of its own and moves nothing.
  const held = px((getComputedStyle(bar).translate || '').split(' ')[1] ?? '');
  const above = px(style.paddingTop) + px(style.borderTopWidth);
  const below = px(style.paddingBottom) + px(style.borderBottomWidth);
  const middle = (words.top + above + words.bottom - below) / 2;
  const nudge = Math.round(middle - (drawn.top + drawn.bottom) / 2 + held);
  if (`${nudge}px` !== bar.style.getPropertyValue('--tab-bar-nudge')) bar.style.setProperty('--tab-bar-nudge', `${nudge}px`);
}

/**
 * Says whether a list's verbs fit on the strip's own line beside every tab, for a phone or a tablet (`data-bar-fits`,
 * structure.css): "Add charge" stood alone on a row under two short tabs. A desk always draws them there and folds tabs
 * for them; narrower, a tab is worth more than the row, so the verbs share the line only where nothing folds for it.
 * The verbs' own width is read, not the bar's, which is the strip's while it has a row of its own.
 */
function seatBar(strip: HTMLElement, bar: HTMLElement | null): void {
  /* The row the strip stands in: a look may draw the strip itself as a track no wider than its tabs. */
  const style = getComputedStyle(strip);
  let room = (strip.parentElement ?? strip).clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0');
  const gap = parseFloat(style.columnGap || '0') || 0;
  for (const tab of strip.querySelectorAll<HTMLElement>('[data-fold]')) room -= viewportBox(tab).width + gap;
  const verbs = bar ? [...bar.children].reduce((sum, part) => sum + viewportBox(part as HTMLElement).width, 0) : 0;
  strip.toggleAttribute('data-bar-fits', verbs > 0 && verbs + BAR_GAP <= room);
}

/* The least between the last tab and the verbs, so the two read as two things. */
const BAR_GAP = 12;

/**
 * The fold of one strip. Its tabs wear `data-fold="<index>"` (a wrapper, where a tab has a button beside it), in a row
 * whose gap is the strip's, and its More wears `data-fold-more`; `active` is the chosen tab's index, `count` how many.
 * Returns the ref for the strip and the indices folded under More.
 */
export function useTabFold(
  count: number,
  active: number,
  yields: ReadonlySet<number> = NONE,
): { strip: RefObject<HTMLDivElement | null>; folded: ReadonlySet<number> } {
  const strip = useRef<HTMLDivElement | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<number>>(NONE);
  const latest = useRef({ active, folded, yields });
  latest.current = { active, folded, yields };
  const yielding = [...yields].join();

  useLayoutEffect(() => {
    const box = strip.current;
    if (!box) return;
    let frame = 0;
    const activeBar = () =>
      box.classList.contains('page-tabstrip')
        ? (box.parentElement?.querySelector<HTMLElement>(
            ':scope > .page-tabpanels > .page-tabpanel:not([hidden]) > .page-section > .page-section-bar',
          ) ?? null)
        : null;
    /* `effect` is the layout effect, `observer` a ResizeObserver's callback, `frame` the next frame's start. */
    const measure = (from: 'effect' | 'observer' | 'frame') => {
      const items = [...box.querySelectorAll<HTMLElement>('[data-fold]')];
      const more = box.querySelector<HTMLElement>('[data-fold-more]');
      const bar = activeBar();
      const preStyle = getComputedStyle(box);
      const gap = parseFloat(preStyle.columnGap || '0') || 0;
      const barReserve = bar ? `${Math.ceil(viewportBox(bar).width + Math.max(gap, 12))}px` : '';
      if (box.style.getPropertyValue('--tab-bar-reserve') !== barReserve) {
        if (from === 'observer' && barReserve) {
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => measure('frame'));
          return;
        }
        if (barReserve) box.style.setProperty('--tab-bar-reserve', barReserve);
        else box.style.removeProperty('--tab-bar-reserve');
      }
      if (box.classList.contains('page-tabstrip')) seatBar(box, bar);
      if (bar) centerBar(box, bar);
      const style = getComputedStyle(box);
      /* Layout pixels throughout (the ruler's boxes, clientWidth, the computed gap), so the density zoom cancels out.
         Widths as drawn, fractions and all: offsetWidth rounds each tab, which overstated a row of six by 3px and moved
         the filters beside it. */
      const widths: number[] = [];
      for (const item of items) widths[Number(item.dataset.fold)] = viewportBox(item).width;
      for (let i = 0; i < widths.length; i++) widths[i] ??= 0;
      const natural = widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1);
      const room = box.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0');
      if (room <= 0) return;
      const moreWidth = more ? viewportBox(more).width : 0;
      const shown = new Set(foldTabs(widths, room + SLACK, moreWidth, gap, latest.current.active, latest.current.yields));
      const next = new Set(widths.map((_, i) => i).filter((i) => !shown.has(i)));
      /* For a row that sizes the strip by its content (a list's controls): with nothing folded the strip is its tabs'
         width on its own; with some folded it goes on asking for every tab's, so it gives way only where the row
         cannot hold them, and takes the tabs back when the row can. Moving from one to the other leaves the strip
         the size it is, both being its tabs' width at that moment. */
      const edges = box.offsetWidth - box.clientWidth + parseFloat(style.paddingLeft || '0') + parseFloat(style.paddingRight || '0');
      const basis = next.size ? `${Math.round((natural + edges) * 100) / 100}px` : '';
      const asked = box.style.getPropertyValue('--tabs-natural');
      /* The strip's floor (`--tabs-least`, structure.css): a row that cannot hold it beside the strip's neighbors puts
         the neighbor on the next line, or scrolls, rather than draw More over the chosen tab. */
      const least = `${Math.ceil(leastStrip(widths, moreWidth, gap, latest.current.active) + edges)}px`;
      const floor = box.style.getPropertyValue('--tabs-least');
      if (floor !== least) {
        if (from === 'observer' && floor) {
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => measure('frame'));
          return;
        }
        box.style.setProperty('--tabs-least', least);
      }
      if (asked !== basis) {
        /* A new width while folded resizes the strip itself, which a ResizeObserver's callback may not do to an
           element it has just been told about (the browser reports a loop, and drops what the page's other observers
           were owed). The next frame asks for it, before that frame paints, and folds to the size it gives. */
        if (from === 'observer' && asked && basis) {
          cancelAnimationFrame(frame);
          frame = requestAnimationFrame(() => measure('frame'));
          return;
        }
        if (basis) box.style.setProperty('--tabs-natural', basis);
        else box.style.removeProperty('--tabs-natural');
      }
      const before = latest.current.folded;
      if (next.size === before.size && [...next].every((i) => before.has(i))) return;
      const value = next.size ? next : NONE;
      /* After a resize, before that frame paints: the strip is never drawn overrunning, or folded for a size gone.
         A fold takes tabs out of the row without resizing the strip, so it is safe inside the observer's callback. */
      if (from === 'effect') setFolded(value);
      else flushSync(() => setFolded(value));
    };
    measure('effect');
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => measure('observer'));
    watch.observe(box);
    let bar = activeBar();
    if (bar) watch.observe(bar);
    /* A panel's bar arrives with its rows, after the strip, and need change no size on its way in (the panels keep a
       floor): it is looked for as the panels fill, and watching it reads it. */
    const panels = box.classList.contains('page-tabstrip') ? box.parentElement?.querySelector(':scope > .page-tabpanels') : null;
    const arrivals = new MutationObserver(() => {
      const now = activeBar();
      if (now === bar) return;
      if (bar) watch.unobserve(bar);
      bar = now;
      /* Before this frame paints: a row the verbs will not need is never drawn and taken away. */
      seatBar(box, now);
      if (now) centerBar(box, now);
      if (now) watch.observe(now);
      else measure('observer');
    });
    if (panels) arrivals.observe(panels, { childList: true, subtree: true });
    for (const item of box.querySelectorAll<HTMLElement>('[data-fold], [data-fold-more]')) watch.observe(item);
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
      arrivals.disconnect();
    };
  }, [count, active, yielding]);

  return { strip, folded };
}

const NONE: ReadonlySet<number> = new Set();
