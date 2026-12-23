import { expect, test } from 'vitest';
import { scroller } from '../../../test/scroller.js';
import { readFoot, toFoot, type Foot } from './foot.js';

const at = (whole = 1000) => {
  const el = document.createElement('div');
  const box = scroller(el, 200, whole);
  const foot: Foot = { at: true, top: 0 };
  toFoot(el, foot);
  return { el, box, foot };
};

test('a scroll of its own, told after more has arrived, is no reader leaving', () => {
  const { el, box, foot } = at();
  box.grow(1500);
  expect(readFoot(el, foot, 24)).toBe(true);
  toFoot(el, foot);
  expect(el.scrollTop).toBe(1300);
});

test('a reader who scrolls up is let go, however slowly and whatever arrives, and taken hold of again at the foot', () => {
  const { el, box, foot } = at();
  el.scrollTop = 700;
  expect(readFoot(el, foot, 24)).toBe(false);
  // Further down, but not at the foot: still theirs.
  el.scrollTop = 750;
  expect(readFoot(el, foot, 24)).toBe(false);
  el.scrollTop = 790;
  expect(readFoot(el, foot, 24)).toBe(true);
  box.grow(5000);
  for (let i = 1; i <= 4; i++) {
    el.scrollTop -= 0.5;
    readFoot(el, foot, 24);
  }
  expect(foot.at).toBe(false);
});

test('what it holds growing shorter leaves the reader at the foot', () => {
  const { el, box, foot } = at();
  box.grow(400);
  el.scrollTop = 800;
  expect(readFoot(el, foot, 2)).toBe(true);
});
