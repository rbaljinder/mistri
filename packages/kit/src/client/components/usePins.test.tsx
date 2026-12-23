/** Pinned columns' offsets, measured again on a resize with the columns as they are drawn now. */
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';

const widths: Record<string, number> = { expander: 30, id: 50, name: 200, city: 90 };
vi.mock('../core.js', () => ({ viewportBox: (cell: Element) => ({ width: widths[cell.textContent ?? ''] ?? 0 }) }));
const { usePins } = await import('./usePins.js');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('a resize after the columns moved, or an expander came, measures the columns as they are drawn', () => {
  const watching = new Set<() => void>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly told: () => void) {}
      observe() {
        watching.add(this.told);
      }
      disconnect() {
        watching.delete(this.told);
      }
    },
  );
  let lefts = new Map<string, number>();
  function Table({ drawn, shift }: { drawn: string[]; shift: number }) {
    const wrap = useRef<HTMLDivElement>(null);
    lefts = usePins(wrap, drawn, ['id', 'name'], shift, 'same');
    return (
      <div ref={wrap}>
        <table>
          <thead>
            <tr>
              {shift ? <th>expander</th> : null}
              {drawn.map((name) => (
                <th key={name}>{name}</th>
              ))}
            </tr>
          </thead>
        </table>
      </div>
    );
  }
  const resize = () => act(() => watching.forEach((told) => told()));
  const view = render(<Table drawn={['id', 'name', 'city']} shift={0} />);
  expect(Object.fromEntries(lefts)).toEqual({ id: 0, name: 50 });
  view.rerender(<Table drawn={['name', 'id', 'city']} shift={1} />);
  expect(Object.fromEntries(lefts)).toEqual({ name: 0, id: 200 });
  resize();
  expect(Object.fromEntries(lefts)).toEqual({ name: 0, id: 200 });
});
