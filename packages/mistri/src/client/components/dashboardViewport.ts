/**
 * Viewport gating for tall dashboards: sections placed well below the initial
 * fold wait to fire their network queries until scrolled within `VIEWPORT_PREFETCH_PX`
 * of the viewport, then stay active for the lifetime of the mount so scrolling
 * away never cancels or flickers already-fetched tiles.
 *
 * Leading sections above the fold (and environments without real layout geometry
 * such as headless DOM test harnesses where rects sit at top=0) enable immediately.
 */
import { createContext, useContext, useLayoutEffect, useState, type RefObject } from 'react';

/** Leading sections above the fold always fetch immediately on first paint. */
export const EAGER_SECTION_COUNT = 4;
/** Pre-fetch margin below the viewport so below-the-fold tiles warm before arriving. */
const VIEWPORT_PREFETCH_PX = 300;

export const SectionVisibleContext = createContext<boolean>(true);

/** Whether the enclosing dashboard section is active for network reads. */
export function useSectionVisible(): boolean {
  return useContext(SectionVisibleContext);
}

/**
 * Latch a below-the-fold section open once its box approaches the viewport.
 * Returns `true` immediately when `defer` is false or layout geometry shows
 * the section is already near (or inside) the viewport.
 */
export function useViewportGate(ref: RefObject<HTMLElement | null>, defer: boolean): boolean {
  const [visible, setVisible] = useState(!defer);

  useLayoutEffect(() => {
    if (!defer || visible) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const viewport = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 0;
    const rect = el.getBoundingClientRect?.();
    if (!rect || viewport === 0 || rect.top <= viewport + VIEWPORT_PREFETCH_PX) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: `${VIEWPORT_PREFETCH_PX}px` },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [defer, visible, ref]);

  return visible;
}
