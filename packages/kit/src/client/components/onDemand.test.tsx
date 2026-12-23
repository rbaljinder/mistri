/** A part that arrives between a component's first draw and its effect is drawn all the same. */
import { afterEach, beforeEach, expect, test } from 'vitest';
import { useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { onDemand } from './onDemand.js';

const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root;
let host: HTMLElement;
let was: boolean | undefined;
beforeEach(() => {
  was = env.IS_REACT_ACT_ENVIRONMENT;
  // React's own timing, with a turn between a commit and its effects: `act` runs the two as one.
  env.IS_REACT_ACT_ENVIRONMENT = false;
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  env.IS_REACT_ACT_ENVIRONMENT = was;
});

test('a chunk that lands just after the draw replaces the wait', async () => {
  let land!: (module: { Room: () => string }) => void;
  const Room = onDemand(() => new Promise<{ Room: () => string }>((done) => (land = done)), 'Room', { quiet: true });
  void Room.ready();
  let missed = false;
  function Page() {
    useLayoutEffect(() => {
      land({ Room: () => 'The room' });
      void Room.ready().then(() => (missed = host.textContent === ''));
    }, []);
    return <Room />;
  }
  root.render(<Page />);
  await expect.poll(() => host.textContent).toBe('The room');
  // The gap itself: it was here before the effect ran, and not yet drawn.
  expect(missed).toBe(true);
});
