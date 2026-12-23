/**
 * A related list's Add whose form starts from the record's own values (`prefill`) waits on a read of them. The form
 * opens once, for the last press, and not at all once the reader has gone to another page.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bridgeShell } from '../../../../../test/shellBridge.js';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TableMeta } from '../../../../engine/src/shared/schema.js';

const column = (name: string, primaryKey = false) => ({
  name,
  type: 'INTEGER',
  nullable: !primaryKey,
  primaryKey,
  ...(primaryKey ? { identity: 'always' as const } : {}),
});
const table = (id: string, columns: string[]): TableMeta =>
  ({ id, name: id, schema: '', isView: false, columns: columns.map((name) => column(name, name === 'id')) }) as TableMeta;
const mocks = vi.hoisted(() => ({ open: vi.fn(), fills: [] as Array<() => void> }));
const lease = table('lease', ['id', 'rent']);
const payment = table('payment', ['id', 'lease_id', 'amount']);
vi.mock('../core.js', () => {
  const core = {
    api: (path: string) =>
      path === '/api/query'
        ? new Promise((resolve) => mocks.fills.push(() => resolve({ rows: [{ rent: 900 }] })))
        : Promise.resolve({ view: {}, columns: ['id', 'amount'], rows: [{ id: 1, amount: 5 }], more: false, total: 1 }),
    findTable: (id: string) => (id === 'payment' ? payment : lease),
    columnDisplay: () => null,
    columnLabel: () => null,
    labelPath: () => undefined,
    recordLabel: () => undefined,
    openRecord: () => {},
    rowLabel: (_t: unknown, row: Record<string, unknown>) => `#${row.id}`,
    writeAllowed: () => true,
    state: {
      activeConnection: 'demo',
      connections: [{ id: 'demo', writable: true }],
      schema: {
        tables: [lease, payment],
        foreignKeys: [
          { name: 'payment_lease', from: { table: 'payment', columns: ['lease_id'] }, to: { table: 'lease', columns: ['id'] } },
        ],
      },
    },
  };
  return { ...core, relatedApi: core.api };
});
vi.mock('../../../../mistri/src/client/appState.js', () => ({
  inAppMode: () => true,
  activeApp: () => ({ views: {}, resources: { payment: {} } }),
}));
beforeEach(bridgeShell);
vi.mock('../prefs.js', () => ({ relatedRows: () => 10 }));
vi.mock('../insert.js', () => ({ canInsert: () => true, openRelatedRecord: mocks.open }));
vi.mock('./PageSectionBox.js', () => ({
  SectionBox: ({ tools, body }: { tools?: React.ReactNode; body: React.ReactNode }) => (
    <section>
      {tools}
      {body}
    </section>
  ),
  Loading: () => <p>Loading</p>,
}));
vi.mock('./Grid.js', () => ({ Grid: () => <p>rows</p> }));

const { ListSection } = await import('./PageRelated.js');

function draw() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props = {
    section: {
      kind: 'list',
      from: 'payment',
      path: 'payment_lease',
      title: 'Payments',
      create: { label: 'Record payment', show: ['amount'], prefill: { amount: 'rent' } },
    },
    plan: { view: { from: 'payment', columns: [{ path: 'id' }, { path: 'amount' }], limit: 10 } },
    base: lease,
    recordKey: { id: 7 },
  } as unknown as Parameters<typeof ListSection>[0];
  return render(
    <QueryClientProvider client={client}>
      <ListSection {...props} />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  mocks.open.mockReset();
  mocks.fills.length = 0;
});
afterEach(cleanup);
const answer = () =>
  act(async () => {
    for (const fill of mocks.fills.splice(0)) fill();
  });

test('pressed twice before the record answers, Add opens one form, with its values', async () => {
  draw();
  const add = await screen.findByRole('button', { name: '+ Record payment' });
  fireEvent.click(add);
  fireEvent.click(add);
  await answer();
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(mocks.open.mock.calls[0]![1]).toMatchObject({ defaults: { amount: 900, lease_id: 7 } });
});

test('a form whose values come once the reader has left the page is not opened over the next', async () => {
  const { unmount } = draw();
  fireEvent.click(await screen.findByRole('button', { name: '+ Record payment' }));
  unmount();
  await answer();
  expect(mocks.open).not.toHaveBeenCalled();
});
