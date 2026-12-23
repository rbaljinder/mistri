/**
 * A scroller that keeps its newest line in view while it grows, until the reader scrolls away.
 *
 * Judged by the distance from the foot alone it lets go by itself: a scroll made from a script is told a frame later,
 * and what has arrived in between puts the foot that far away again, which reads as a reader who has left. So only a
 * scroll towards the top lets go, and being near the foot takes hold again.
 */
export interface Foot {
  /** Whether the reader is at the foot, and so follows it. */
  at: boolean;
  /** How far down it last stood. */
  top: number;
}

/** Scroll to the foot, and remember where that was. */
export function toFoot(el: HTMLElement, foot: Foot): void {
  el.scrollTop = el.scrollHeight;
  foot.top = el.scrollTop;
}

/** Read a scroll: whether the reader is still at the foot, to within `slack` pixels. */
export function readFoot(el: HTMLElement, foot: Foot, slack: number): boolean {
  const top = el.scrollTop;
  const near = el.scrollHeight - el.clientHeight - top <= slack;
  const up = top < foot.top - 1;
  foot.at = near || (foot.at && !up);
  // Held while following, so that a slow scroll up, less than a pixel at a time, still adds up to one.
  foot.top = foot.at && !near ? Math.max(foot.top, top) : top;
  return foot.at;
}
