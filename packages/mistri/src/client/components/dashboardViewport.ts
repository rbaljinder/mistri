/**
 * Two-phase progressive hydration for tall dashboards: sections above the fold
 * fire in wave 1 (first paint) while sections placed well below the initial
 * viewport defer until either scrolled within `VIEWPORT_PREFETCH_PX` of the
 * viewport (`IntersectionObserver`) or warmed during browser idle time after
 * first paint (`IDLE_WARMUP_MS`). Once active, a section stays latched open so
 * scrolling away never cancels or flickers already-fetched tiles.
 *
 * Environments without real layout geometry (headless DOM harnesses where rects
 * sit at top=0) enable immediately.
 */
import { createContext, useContext, useLayoutEffect, useState, type RefObject } from 'react';

/** Leading sections above the fold always fetch immediately on first paint. */
export const EAGER_SECTION_COUNT = 4;
/** Pre-fetch margin below the viewport so below-the-fold tiles warm before arriving. */
const VIEWPORT_PREFETCH_PX = 300;
/** Idle fallback delay so below-the-fold sections warm in wave 2 after first paint. */
const IDLE_WARMUP_MS = 250;

export const SectionVisibleContext = createContext<boolean>(true);

/** Whether the enclosing dashboard section is active for network reads. */
export function useSectionVisible(): boolean {
  return useContext(SectionVisibleContext);
}

/**
 * Latch a below-the-fold section open once its box approaches the viewport or
 * the browser enters idle time after initial paint. Returns `true` immediately
 * when `defer` is false or layout geometry shows the section is already near
 * (or inside) the viewport.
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
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const activate = () => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      setVisible(true);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) activate();
      },
      { rootMargin: `${VIEWPORT_PREFETCH_PX}px` },
    );
    observer.observe(el);
    idleTimer = setTimeout(activate, IDLE_WARMUP_MS);
    return () => {
      settled = true;
      observer.disconnect();
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    };
  }, [defer, visible, ref]);

  return visible;
}
