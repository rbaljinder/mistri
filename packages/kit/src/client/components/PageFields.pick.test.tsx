/** A state field picked where it stands: one write at a time, and the box says the pick while it is being saved. */
import { expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const calls: Array<{ path: string; body: Record<string, unknown>; done: () => void }> = [];
const table = {
  id: 'repair',
  name: 'repair',
  schema: '',
  isView: false,
  columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'status', type: 'TEXT', nullable: false, primaryKey: false },
  ],
};
vi.mock('../core.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  findTable: () => table,
  api: (path: string, body: Record<string, unknown>) =>
    path === '/api/update' ? new Promise((resolve) => calls.push({ path, body, done: () => resolve({}) })) : Promise.resolve({}),
}));
vi.mock('./pageFieldsRead.js', () => ({
  readPageFields: async () => ({ view: {}, rows: [{ id: 1, status: 'new' }], resolved: [], errors: [] }),
}));

const { FieldsSection } = await import('./PageFields.js');
const { PageRenderContext } = await import('./pageContext.js');
const { installShell, shell } = await import('../shellMode.js');

const { state } = await import('../core.js');

test('a second pick waits for the first to be saved', async () => {
  Object.assign(state, { activeConnection: 'demo', schema: { tables: [table], foreignKeys: [] } });
  installShell({ slots: { ...shell().slots, useReachable: () => new Set(['open', 'done']) } });
  const actions = ['open', 'done'].map((status) => ({ label: status, set: { status } }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PageRenderContext.Provider value={{ isCurrent: () => true, actions: { list: actions }, connection: 'demo' } as never}>
        <FieldsSection
          {...({
            page: { id: 'repair', name: 'Repair', base: 'repair', source: 'config', sections: [] },
            section: { kind: 'fields', paths: ['status'], edit: true },
            index: 0,
            base: table,
            recordKey: { id: 1 },
          } as never as Parameters<typeof FieldsSection>[0])}
        />
      </PageRenderContext.Provider>
    </QueryClientProvider>,
  );
  const pick = (await screen.findByRole('combobox')) as HTMLSelectElement;
  fireEvent.change(pick, { target: { value: 'open' } });
  fireEvent.change(pick, { target: { value: 'done' } });
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]!.body.values).toEqual({ status: 'open' });
  expect(pick.value).toBe('open');
  await act(async () => calls[0]!.done());
  fireEvent.change(pick, { target: { value: 'done' } });
  await vi.waitFor(() => expect(calls).toHaveLength(2));
});
