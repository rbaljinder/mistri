/**
 * Unit tests for two-phase dashboard section viewport gating (Wave E2).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { useViewportGate } from './dashboardViewport.js';

function Probe({ defer }: { defer: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useViewportGate(ref, defer);
  return (
    <div ref={ref} data-testid="probe" data-visible={String(visible)}>
      {visible ? 'active' : 'deferred'}
    </div>
  );
}

describe('useViewportGate', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('enables immediately when defer is false', () => {
    const { getByTestId } = render(<Probe defer={false} />);
    expect(getByTestId('probe').dataset.visible).toBe('true');
  });

  test('enables immediately in headless harnesses where rects sit at top=0', () => {
    const { getByTestId } = render(<Probe defer={true} />);
    expect(getByTestId('probe').dataset.visible).toBe('true');
  });

  test('defers off-screen sections until IntersectionObserver reports intersection, then latches open', () => {
    vi.useFakeTimers();
    let fire: ((entries: Array<{ isIntersecting: boolean }>) => void) | undefined;
    const disconnect = vi.fn();
    class MockObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        fire = cb;
      }
      observe() {}
      disconnect() {
        disconnect();
      }
    }
    vi.stubGlobal('IntersectionObserver', MockObserver);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 1600,
      bottom: 1900,
      left: 0,
      right: 600,
      width: 600,
      height: 300,
      x: 0,
      y: 1600,
      toJSON: () => ({}),
    });

    const { getByTestId } = render(<Probe defer={true} />);
    expect(getByTestId('probe').dataset.visible).toBe('false');

    act(() => {
      fire?.([{ isIntersecting: false }]);
    });
    expect(getByTestId('probe').dataset.visible).toBe('false');

    act(() => {
      fire?.([{ isIntersecting: true }]);
    });
    expect(getByTestId('probe').dataset.visible).toBe('true');
    expect(disconnect).toHaveBeenCalled();
  });

  test('warms off-screen sections automatically in wave 2 after first paint without requiring scroll', () => {
    vi.useFakeTimers();
    class MockObserver {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', MockObserver);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 1600,
      bottom: 1900,
      left: 0,
      right: 600,
      width: 600,
      height: 300,
      x: 0,
      y: 1600,
      toJSON: () => ({}),
    });

    const { getByTestId } = render(<Probe defer={true} />);
    expect(getByTestId('probe').dataset.visible).toBe('false');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(getByTestId('probe').dataset.visible).toBe('true');
  });
});
