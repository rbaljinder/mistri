/**
 * The view composer while the server is still answering: closed or moved on from, a list of views or a parsed link that
 * arrives late draws nothing and navigates nowhere, and an answer to a view that has been edited since is not shown.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { TableMeta } from '../../../engine/src/shared/schema.js';

const table = (id: string): TableMeta =>
  ({
    id,
    name: id,
    schema: '',
    isView: false,
    columns: ['id', 'name'].map((name) => ({ name, type: 'TEXT', nullable: false, primaryKey: name === 'id' })),
  }) as unknown as TableMeta;
const schema = { tables: [table('lead'), table('account')], foreignKeys: [] };
const saved = { fixture: { views: [{ id: 'v1', name: 'Open leads', base: 'lead', columns: [{ path: 'id' }] }], pinned: [] } };
const here = vi.hoisted(() => ({ entry: undefined as undefined | { kind: string; table: string; tab: string } }));
const go = vi.fn((entry: { kind: string; table: string; tab: string }) => {
  here.entry = entry;
});
interface Asked {
  path: string;
  body?: Record<string, unknown>;
  answer: (value: unknown) => Promise<void>;
}
let asked: Asked[] = [];
const api = vi.fn(
  (path: string, body?: Record<string, unknown>) =>
    new Promise((resolve) => {
      asked.push({
        path,
        body,
        answer: async (value) => {
          resolve(value);
          await vi.advanceTimersByTimeAsync(0);
        },
      });
    }),
);
vi.mock('./core.js', () => ({
  $: () => null,
  api,
  go,
  currentEntry: () => here.entry,
  el: () => document.createElement('div'),
  findTable: (id: string) => schema.tables.find((each) => each.id === id),
  hopsFrom: () => [],
  labelColumn: () => 'name',
  loadJson: () => saved,
  primaryKey: () => ['id'],
  refsFrom: () => [],
  state: { schema, activeConnection: 'fixture' },
  tableAtPrefix: () => null,
  tableView: (id: string, _label: string, tab: string) => ({ kind: 'table', table: id, tab }),
  toast: vi.fn(),
  viewportBox: () => ({ bottom: 0 }),
}));
vi.mock('./url.js', () => ({ toHash: () => '#' }));
vi.mock('./addressMount.js', () => ({ shown: (address: string) => address }));
vi.mock('./shellHost.js', () => ({
  navReplace: vi.fn(),
  portalRoot: () => document.body,
  shellBody: () => document.body,
  shellQuery: () => null,
}));
vi.mock('./surfaces.js', () => ({ surfaceOf: () => () => null }));
vi.mock('./prompt.js', () => ({ confirmFor: vi.fn(), promptFor: vi.fn() }));
vi.mock('./components/mount.js', () => ({ mount: vi.fn(), unmount: vi.fn() }));

const { composerActions: act, composerState, sync } = await import('./composer.js');
const at = (id: string, tab: string) => {
  here.entry = { kind: 'table', table: id, tab };
  sync();
};
const last = (path: string) => asked.filter((each) => each.path === path).at(-1)!;

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  go.mockClear();
});
afterEach(() => {
  at('lead', 'rows');
  vi.clearAllTimers();
  vi.useRealTimers();
});

test('closed while its views load, it stays closed and the address is left alone', async () => {
  at('lead', 'view:v1');
  at('lead', 'rows');
  await last('/api/views').answer({ views: [] });
  expect(go).not.toHaveBeenCalled();
  expect(composerState().draft).toBeNull();
  await vi.advanceTimersByTimeAsync(500);
  expect(asked.filter((each) => each.path === '/api/view/run')).toHaveLength(0);
});

test('opened on another table while the first one’s views load, it keeps to the second', async () => {
  at('lead', 'view:v1');
  const first = last('/api/views');
  at('account', 'view');
  await last('/api/views').answer({ views: [] });
  await first.answer({ views: [] });
  expect(composerState().draft).toMatchObject({ base: 'account', id: '' });
  expect(go).not.toHaveBeenCalled();
});

test('the rows of one view are not drawn in the next one opened', async () => {
  at('lead', 'view');
  await last('/api/views').answer({ views: [] });
  await vi.advanceTimersByTimeAsync(300);
  const run = last('/api/view/run');
  at('account', 'view');
  await run.answer({ rows: [[1]], columns: ['id'], text: 'lead show id' });
  expect(composerState().draft).toMatchObject({ base: 'account' });
  expect(composerState().preview).toBeNull();
});

test('the rows of a view whose last field has been taken off are not drawn when they arrive', async () => {
  at('lead', 'view');
  await last('/api/views').answer({ views: [] });
  await vi.advanceTimersByTimeAsync(300);
  const run = last('/api/view/run');
  for (const path of ['id', 'name']) act.toggleField(path);
  await vi.advanceTimersByTimeAsync(300);
  await run.answer({ rows: [[1]], columns: ['id'], text: 'lead show id' });
  expect(composerState().preview).toBeNull();
  expect(composerState().running).toBe(false);
});

test('a text applied does not undo a field ticked while the server read it', async () => {
  at('lead', 'view');
  await last('/api/views').answer({ views: [] });
  await vi.advanceTimersByTimeAsync(300);
  await last('/api/view/run').answer({ rows: [], columns: [], text: '' });
  void act.applyText('lead show id');
  const applied = last('/api/view/run');
  act.toggleField('name');
  await applied.answer({
    view: { base: 'lead', columns: [{ path: 'id' }, { path: 'name' }] },
    rows: [],
    columns: ['id', 'name'],
    text: '',
  });
  expect(composerState().draft.columns).toEqual([{ path: 'id' }]);
});
