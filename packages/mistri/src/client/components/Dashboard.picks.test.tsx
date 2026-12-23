/** A dashboard's own filters (`filters`), picked faster than the dashboard is drawn. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bridgeShell } from '../../../../../test/shellBridge.js';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { columnKind, labelColumn, primaryKey, type TableMeta } from '../../../../engine/src/shared/schema.js';

const col = (name: string, type: string, extra = {}) => ({ name, type, nullable: true, primaryKey: false, ...extra });
const tables: Record<string, TableMeta> = {
  deal: {
    id: 'deal',
    name: 'deal',
    schema: '',
    isView: false,
    columns: [
      col('id', 'INTEGER', { primaryKey: true, nullable: false }),
      col('stage', 'TEXT', { allowed: ['won', 'lost'] }),
      col('region', 'TEXT', { allowed: ['north', 'south'] }),
      col('closed_on', 'DATE'),
    ] as TableMeta['columns'],
  },
};

vi.mock('../../../../kit/src/client/core.js', () => ({
  api: async (path: string, body: Record<string, unknown>) => {
    if (path === '/api/breakdowns')
      return { results: (body.items as unknown[]).map(() => ({ status: 200, body: { columns: ['stage', 'count'], rows: [] } })) };
    return { columns: ['stage', 'count'], rows: [] };
  },
  columnDisplay: () => null,
  columnLabel: () => null,
  columnKind,
  emptyWord: () => '—',
  findTable: (id: string) => tables[id],
  labelColumn,
  // Where a record's name lives; these sections' rows carry none beyond what they show.
  labelPath: () => undefined,
  primaryKey,
  go: () => {},
  tableView: (table: string, query: string) => ({ table, query }),
  openRecord: () => {},
  quote: (v: string) => (/^[\w.-]+$/.test(v) ? v : JSON.stringify(v)),
  refsFrom: () => [],
  viewportBox: () => ({ width: 600, height: 200, top: 0, left: 0, right: 600, bottom: 200 }),
  viewportSize: () => ({ width: 1000, height: 800 }),
  state: { activeConnection: 'crm' },
}));
vi.mock('../appState.js', () => ({ activeApp: () => ({ ui: {}, views: {}, nav: [], resources: {} }), inAppMode: () => true }));
/* The kit reads the App through the shell's answers (shellMode.ts), which the mock above gives it. */
beforeEach(bridgeShell);
vi.mock('../../../../kit/src/client/insert.js', () => ({ canInsert: () => true }));
vi.mock('../../../../kit/src/client/components/TableRoom.js', () => ({ TableRoom: () => null }));

/* Each filter as its choices, so two can be pressed before either is drawn. */
vi.mock('@mistriwork/kit/client/components/Dropdown.js', () => ({
  Dropdown: ({ items, onValueChange }: { items: Array<{ value: string; label: string }>; onValueChange: (value: string) => void }) =>
    items.map((item) => (
      <button key={item.value} type="button" onClick={() => onValueChange(item.value)}>
        {item.label}
      </button>
    )),
}));

const { Dashboard } = await import('./Dashboard.js');

afterEach(() => cleanup());

test('two picks made before the first is drawn both stand', () => {
  const onPick = vi.fn();
  const dashboard = {
    id: 'own',
    label: 'Own',
    filters: ['stage', 'region'],
    sections: [{ kind: 'metric', table: 'deal', title: 'Deals' }],
  };
  render(
    createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      <Dashboard dashboard={dashboard} onPick={onPick} />,
    ),
  );
  /* A pick is drawn in a transition, which a slow page holds back while the next one is made. */
  act(() => {
    screen.getByRole('button', { name: /^won$/i }).click();
    screen.getByRole('button', { name: /^north$/i }).click();
  });
  expect(onPick).toHaveBeenLastCalledWith({ stage: 'won', region: 'north' });
});
