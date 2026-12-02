/**
 * A table's head that stays in view while the page scrolls past its rows.
 *
 * `position: sticky` sticks to the nearest scroller, and a grid's wrap is one
 * (it scrolls sideways), so the head stuck to a box that never scrolls up and
 * went off the top with the page. Where the table fits its width the wrap has
 * nothing to scroll, so it is marked `data-fits` and stops being a scroller
 * (style.css); the head then sticks to the page's scroller, under its sticky
 * trail (`--head-top`, the trail's height). `data-stuck` says the head is
 * stuck, for its soft ground. A table wider than its wrap keeps the sideways
 * scroll and its head scrolls with the page, as before.
 *
 * Panes draw no scroll bar (docs/design.md), so a table that does overflow says so itself: `data-more` names
 * the sides with columns past them ("start", "end", "start end") and style.css fades those edges.
 */
import { useEffect, type RefObject } from 'react';

export function useStickyHead(wrapRef: RefObject<HTMLElement | null>, repaintKey: unknown): void {
  useEffect(() => {
    const wrap = wrapRef.current;
    const table = wrap?.querySelector(':scope > table');
    const scroller = wrap?.closest<HTMLElement>('.content');
    if (!wrap || !table || !scroller || wrap.closest('.assistant-body, .nx-ai-surface')) return;
    const trail = [...scroller.querySelectorAll<HTMLElement>('.crumbs')].find((el) => getComputedStyle(el).position === 'sticky');
    const head = table.querySelector('thead');
    const raf = (fn: () => void) => {
      let id = 0;
      const run = () => {
        if (!id)
          id = requestAnimationFrame(() => {
            id = 0;
            fn();
          });
      };
      return [run, () => id && cancelAnimationFrame(id)] as const;
    };
    const fit = () => {
      /* Read all geometry before mutating attributes/styles so fit() never triggers a forced synchronous reflow. */
      const wrapClientW = wrap.clientWidth;
      const fits = table.scrollWidth <= wrapClientW + 1;
      const topOffset = trail?.offsetHeight ?? 0;
      const wrapScrollL = wrap.scrollLeft;
      const past = wrap.scrollWidth - wrapClientW - wrapScrollL;
      const sides = [wrapScrollL > 1 ? 'start' : '', past > 1 ? 'end' : ''].filter(Boolean).join(' ');
      let isStuck = false;
      if (head && fits) {
        const top = trail ? trail.getBoundingClientRect().bottom : scroller.getBoundingClientRect().top;
        const box = table.getBoundingClientRect();
        isStuck = box.top < top - 0.5 && box.bottom > top + head.getBoundingClientRect().height;
      }
      wrap.toggleAttribute('data-fits', fits);
      const nextTop = `${topOffset}px`;
      if (wrap.style.getPropertyValue('--head-top') !== nextTop) wrap.style.setProperty('--head-top', nextTop);
      if (sides) {
        if (wrap.dataset.more !== sides) wrap.dataset.more = sides;
      } else if (wrap.dataset.more !== undefined) {
        delete wrap.dataset.more;
      }
      if (head && fits) wrap.toggleAttribute('data-stuck', isStuck);
      else wrap.removeAttribute('data-stuck');
    };
    const more = () => {
      const past = wrap.scrollWidth - wrap.clientWidth - wrap.scrollLeft;
      const sides = [wrap.scrollLeft > 1 ? 'start' : '', past > 1 ? 'end' : ''].filter(Boolean).join(' ');
      if (sides) {
        if (wrap.dataset.more !== sides) wrap.dataset.more = sides;
      } else if (wrap.dataset.more !== undefined) delete wrap.dataset.more;
    };
    const stuck = () => {
      if (!head || !wrap.hasAttribute('data-fits')) return wrap.removeAttribute('data-stuck');
      /* All in the window's pixels: under the density zoom an offsetHeight is the layout's, a rect the window's. */
      const top = trail ? trail.getBoundingClientRect().bottom : scroller.getBoundingClientRect().top;
      const box = table.getBoundingClientRect();
      wrap.toggleAttribute('data-stuck', box.top < top - 0.5 && box.bottom > top + head.getBoundingClientRect().height);
    };
    const [onStuck, stopStuck] = raf(stuck);
    const [onMore, stopMore] = raf(more);
    const size = new ResizeObserver(fit);
    size.observe(wrap);
    size.observe(table);
    if (trail) size.observe(trail);
    scroller.addEventListener('scroll', onStuck, { passive: true });
    wrap.addEventListener('scroll', onMore, { passive: true });
    fit();
    return () => {
      stopStuck();
      stopMore();
      size.disconnect();
      wrap.removeEventListener('scroll', onMore);
      delete wrap.dataset.more;
      scroller.removeEventListener('scroll', onStuck);
    };
  }, [wrapRef, repaintKey]);
}
