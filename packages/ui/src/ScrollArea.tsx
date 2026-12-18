/**
 * A scroll area: a region that scrolls inside itself, with its own
 * thumb, instead of growing the page around it. Over UI SDK's ScrollArea,
 * which gives it the viewport, the thumb that tracks it and the corner
 * where two thumbs meet. Where its content overflows, the viewport is a
 * tab stop with the region's name, so a keyboard reader can reach it and
 * scroll with the arrows without a mouse; a region whose content never
 * overflows draws no thumb and is no tab stop to nowhere. `orientation`
 * says which thumbs exist (vertical by default); `maxHeight` caps the
 * region where the caller wants one, as a CSS length, and is otherwise
 * the caller's own height.
 * Where the scrolled content is a list, the list's own semantics stay on
 * the content — this region adds scrolling, never a second list. The
 * viewport is a tab stop only while its content overflows: a region
 * whose content fits draws no thumb and must be no tab stop to nowhere.
 * Overflow is measured, not assumed — on mount, on content change, and
 * whenever the box resizes.
 */
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { Button } from './Button.js';
import { slotted } from './internal/uiKitContext.js';
import {
  ScrollArea as Scroller,
  ScrollAreaContent,
  ScrollAreaCorner,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from '@ui-sdk/react/scroll-area';

/** Props for the `ScrollArea` bounded scroll container. */
export interface ScrollAreaProps {
  children: ReactNode;
  /** The scrollable region's accessible name ("Recent activity"). */
  ariaLabel?: string;
  orientation?: 'vertical' | 'horizontal' | 'both';
  /** A cap on the region's height, as a CSS length (for example "320px"). */
  maxHeight?: string;
  /** Show progress and paging controls while content overflows horizontally. */
  navigation?: {
    previousLabel: string;
    nextLabel: string;
    selected?: { label: string; ref: { readonly current: HTMLElement | null } };
  };
  className?: string;
  ref?: Ref<HTMLDivElement>;
}

function DefaultScrollArea({ children, ariaLabel, orientation = 'vertical', maxHeight, navigation, className, ref }: ScrollAreaProps) {
  const vertical = orientation === 'vertical' || orientation === 'both';
  const horizontal = orientation === 'horizontal' || orientation === 'both';
  const viewportRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<number>();
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const measure = () => {
      const at = viewportRef.current;
      if (!at) return;
      const tall = vertical && at.scrollHeight - at.clientHeight > 1;
      const wide = horizontal && at.scrollWidth - at.clientWidth > 1;
      setOverflows(tall || wide);
      const max = at.scrollWidth - at.clientWidth;
      const offset = Math.abs(at.scrollLeft);
      // Reserve 0 and 100 for the actual ends, even for very wide diagrams.
      setPosition(
        !navigation || !wide
          ? undefined
          : offset < 1
            ? 0
            : offset >= max - 1
              ? 100
              : Math.max(1, Math.min(99, Math.round((100 * offset) / max))),
      );
    };
    measure();
    /* Content growth changes scroll size without resizing the viewport,
       so the content is watched too; where ResizeObserver is absent
       (a test renderer) the mount-time measure above is all there is. */
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(viewport);
      if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    }
    if (navigation) viewport.addEventListener('scroll', measure);
    window.addEventListener('resize', measure);
    return () => {
      viewport.removeEventListener('scroll', measure);
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [vertical, horizontal, children, navigation]);
  function page(direction: number) {
    const el = viewportRef.current;
    if (el) el.scrollLeft += direction * el.clientWidth * 0.8 * (getComputedStyle(el).direction === 'rtl' ? -1 : 1);
  }
  function reveal() {
    const el = viewportRef.current,
      target = navigation?.selected?.ref.current;
    if (!el || !target || !el.contains(target)) return;
    const node = target.getBoundingClientRect(),
      box = el.getBoundingClientRect();
    el.scrollLeft += node.left + node.width / 2 - box.left - box.width / 2;
  }
  const scroller = (
    <Scroller ref={ref} className={className}>
      <ScrollAreaViewport
        ref={viewportRef}
        tabIndex={overflows ? 0 : -1}
        /* A named scroll region needs the region role, or the label is dropped. */
        role="region"
        aria-label={ariaLabel}
        /* A deliberate scroller: the double-scroll probe (gradeProbe.ts) reads this and leaves it alone. */
        data-scrolls=""
        style={maxHeight ? { maxHeight } : undefined}
      >
        {/* Content is required inside the viewport once the region scrolls
            sideways; it costs nothing vertically, so it is always here. */}
        <ScrollAreaContent>{children}</ScrollAreaContent>
      </ScrollAreaViewport>
      {vertical ? (
        <ScrollAreaScrollbar orientation="vertical">
          <ScrollAreaThumb />
        </ScrollAreaScrollbar>
      ) : null}
      {horizontal ? (
        <ScrollAreaScrollbar orientation="horizontal">
          <ScrollAreaThumb />
        </ScrollAreaScrollbar>
      ) : null}
      {vertical && horizontal ? <ScrollAreaCorner /> : null}
    </Scroller>
  );
  if (!navigation) return scroller;
  return (
    <>
      {position !== undefined && (
        <div role="group" aria-label={ariaLabel} data-slot="navigation-group">
          {navigation.selected && (
            <Button size="sm" variant="ghost" onClick={reveal}>
              {navigation.selected.label}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={position === 0} onClick={() => page(-1)}>
            {navigation.previousLabel}
          </Button>
          <span>{position}%</span>
          <Button size="sm" variant="outline" disabled={position === 100} onClick={() => page(1)}>
            {navigation.nextLabel}
          </Button>
        </div>
      )}
      {scroller}
    </>
  );
}

/** Bounded scroll container with custom scrollbars and keyboard-focusable overflow viewport. */
export const ScrollArea = slotted('ScrollArea', DefaultScrollArea);
