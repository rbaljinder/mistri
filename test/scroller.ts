/**
 * An element with a height, for a DOM that lays nothing out: what it holds is as tall as the test says, and it scrolls
 * as a browser's does, no further than its foot.
 */
export function scroller(el: Element, view: number, whole: number): { grow(to: number): void } {
  let top = 0;
  let height = whole;
  Object.defineProperties(el, {
    clientHeight: { configurable: true, get: () => view },
    scrollHeight: { configurable: true, get: () => height },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (next: number) => {
        top = Math.max(0, Math.min(next, height - view));
      },
    },
  });
  return {
    grow: (to) => {
      height = to;
    },
  };
}
