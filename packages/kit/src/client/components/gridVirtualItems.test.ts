/**
 * Unit tests for grouped-grid virtual item flattening (Wave E1).
 */
import { describe, expect, test } from 'vitest';
import { buildGroupedVirtualItems } from './gridVirtualItems.js';

const keyOf = (value: unknown) => (value == null ? '__null__' : String(value));

describe('buildGroupedVirtualItems', () => {
  test('flattens contiguous group runs into alternating heads and row indices', () => {
    const rows = [
      { id: 1, stage: 'open' },
      { id: 2, stage: 'open' },
      { id: 3, stage: 'won' },
      { id: 4, stage: 'lost' },
      { id: 5, stage: 'lost' },
    ];
    const items = buildGroupedVirtualItems(rows, 'stage', new Set(), keyOf);
    expect(items).toEqual([
      { kind: 'head', named: 'open', value: 'open', folded: false, firstRow: 0 },
      { kind: 'row', rowIndex: 0 },
      { kind: 'row', rowIndex: 1 },
      { kind: 'head', named: 'won', value: 'won', folded: false, firstRow: 2 },
      { kind: 'row', rowIndex: 2 },
      { kind: 'head', named: 'lost', value: 'lost', folded: false, firstRow: 3 },
      { kind: 'row', rowIndex: 3 },
      { kind: 'row', rowIndex: 4 },
    ]);
  });

  test('omits member rows of folded groups while preserving their headers', () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      stage: i < 100 ? 'open' : 'won',
    }));
    const open = buildGroupedVirtualItems(rows, 'stage', new Set(), keyOf);
    expect(open).toHaveLength(202);

    const folded = buildGroupedVirtualItems(rows, 'stage', new Set(['open']), keyOf);
    expect(folded).toHaveLength(102);
    expect(folded[0]).toEqual({ kind: 'head', named: 'open', value: 'open', folded: true, firstRow: 0 });
    expect(folded[1]).toEqual({ kind: 'head', named: 'won', value: 'won', folded: false, firstRow: 100 });
    expect(folded[2]).toEqual({ kind: 'row', rowIndex: 100 });
  });
});
