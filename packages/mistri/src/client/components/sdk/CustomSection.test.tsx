/**
 * A custom section on a record's page takes no place while its component
 * draws nothing: an author's section for a role the reader does not hold
 * left its heading, rule and margin over an empty gap (G53).
 */
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

let drawn: { set?: (show: boolean) => void } = {};
vi.mock('./componentLoader.js', async () => {
  const { useState } = await import('react');
  function Authoring() {
    const [show, setShow] = useState(false);
    drawn.set = setShow;
    return show ? <p>Draft and questions</p> : null;
  }
  /* A dashboard's component says what it was handed. */
  function Breaching(props: {
    period?: string;
    window?: { start: string; end: string };
    record?: unknown;
    section: { region: string; width: string };
  }) {
    const bounds = props.window ? `${props.window.start}..${props.window.end}` : 'no bounds';
    return (
      <p>
        {`${props.section.region} ${props.section.width} ${props.period ?? 'no period'} ${bounds} ${props.record === undefined ? 'no record' : 'record'}`}
      </p>
    );
  }
  /* A component with aggregate reads says what the platform measured for it. */
  function Summary(props: { figures: Record<string, unknown>; rows: Record<string, unknown[]> }) {
    return <p>{`${JSON.stringify(props.figures)} ${Object.keys(props.rows).length} rows reads`}</p>;
  }
  /* A free-form page's component draws its loader's result and may ask for it again. */
  function Refreshing(props: { data: { n: number }; refresh: () => void }) {
    return <button onClick={props.refresh}>{`n ${props.data.n}`}</button>;
  }
  const CategoryRows = Object.assign(
    function CategoryRows(props: { params: { slug?: string }; rows: Array<{ title: string }> }) {
      return <p>{`cat:${props.params.slug ?? ''} count:${props.rows.length} first:${props.rows[0]?.title ?? 'none'}`}</p>;
    },
    {
      definition: {
        rows: {
          from: 'listing',
          where: ({ params }: { params: { slug?: string } }) =>
            params.slug === 'unknown' ? false : { status: 'live', category: params.slug },
        },
        seo: ({ params, rows }: { params: { slug?: string }; rows: unknown[] }) => ({
          title: `${params.slug} (${rows.length})`,
        }),
      },
    },
  );
  const ShowroomMap = Object.assign(
    function ShowroomMap(props: {
      params: { slug?: string };
      rows: { matching: Array<{ title: string }>; sellers: Array<{ name: string }> };
    }) {
      return (
        <p>{`hub:${props.params.slug ?? ''} m:${props.rows.matching.length} s:${props.rows.sellers.length}:${props.rows.sellers[0]?.name ?? 'none'}`}</p>
      );
    },
    {
      definition: {
        rows: {
          matching: {
            from: 'listing',
            where: ({ params }: { params: { slug?: string } }) => (params.slug === 'empty' ? false : { category: params.slug }),
          },
          sellers: { from: 'seller', where: { verified: true } },
        },
        seo: ({ params, rows }: { params: { slug?: string }; rows: { matching: unknown[]; sellers: unknown[] } }) => ({
          title: `${params.slug} (${rows.matching.length}/${rows.sellers.length})`,
        }),
      },
    },
  );
  const NarrowLoaderPage = Object.assign(
    function NarrowLoaderPage(props: { data: unknown; params: Record<string, string | undefined>; rows: Array<{ title: string }> }) {
      return <p>{`params:${JSON.stringify(props.params)} rows:${props.rows.length} data:${JSON.stringify(props.data)}`}</p>;
    },
    {
      definition: {
        rows: {
          from: 'listing',
          where: ({ params }: { params: Record<string, string> }) => ({ category: params.filter ?? 'none' }),
        },
        seo: ({ params }: { params: Record<string, string> }) => ({
          title: `Tab ${params.tab ?? ''} / ${params.filter ?? ''}`,
          description: `Filtered by ${params.filter ?? 'none'}`,
        }),
      },
    },
  );
  function RecordProbe(props: { record?: Record<string, unknown> | null }) {
    return <p>{`rec:${props.record ? JSON.stringify(props.record) : 'none'}`}</p>;
  }
  function ShellLayout(props: { children?: React.ReactNode; path?: string }) {
    return (
      <div data-testid="shell-layout" data-path={props.path}>
        <header>Persistent layout</header>
        {props.children}
      </div>
    );
  }
  const LoadingFetchPage = Object.assign(
    function LoadingFetchPage(props: { data: { page: string }; isFetching?: boolean; isPlaceholderData?: boolean }) {
      return <p>{`page:${props.data.page} fetching:${String(props.isFetching)} stale:${String(props.isPlaceholderData)}`}</p>;
    },
    {
      definition: {
        loading: ({ params }: { params: Record<string, string | undefined> }) => <p>{`skeleton:${params.page ?? '1'}`}</p>,
      },
    },
  );
  const parts: Record<string, unknown> = {
    breaching: Breaching,
    summary: Summary,
    refreshing: Refreshing,
    categoryRows: CategoryRows,
    showroomMap: ShowroomMap,
    narrowLoaderPage: NarrowLoaderPage,
    recordProbe: RecordProbe,
    shellLayout: ShellLayout,
    loadingFetchPage: LoadingFetchPage,
  };
  return { loadComponent: (id: string) => Promise.resolve(parts[id] ?? Authoring) };
});
vi.mock('../../../../../kit/src/client/core.js', () => ({
  api: vi.fn(),
  primaryKey: () => ['id'],
  state: {},
  findTable: () => ({ columns: [{ name: 'owner' }] }),
  quote: (value: string) => `'${value}'`,
}));
const asked: Array<{ text?: string; def?: unknown }> = [];
vi.mock('../../../../../kit/src/client/breakdownBatch.js', () => ({
  batchedBreakdown: vi.fn(async (ask: { text?: string; def?: unknown }) => {
    asked.push(ask);
    return ask.text?.includes(' by ') ? { rows: [{ status: 'open', count: 7, label: 'Open' }] } : { rows: [{ count: 1234 }] };
  }),
}));

const { CustomDashSection, CustomPageBody, CustomPageSection } = await import('./CustomSection.js');
const { UiHostContext } = await import('./context.js');

afterEach(() => {
  cleanup();
  drawn = {};
  asked.length = 0;
});

function SectionBox({ section, body, hidden }: { section: { title?: string }; body: ReactNode; hidden?: boolean }) {
  return (
    <section data-testid="box" hidden={hidden || undefined}>
      <h2>{section.title}</h2>
      {body}
    </section>
  );
}

test('a custom section whose component draws nothing is hidden, and shown again once it draws', async () => {
  const section = { kind: 'custom', title: 'Authoring', component: { id: 'authoring' } };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CustomPageSection
        {...({
          page: { id: 'item', base: 'item', sections: [section] },
          section,
          index: 0,
          plan: { index: 0, kind: 'custom', reads: {} },
          base: { id: 'item', name: 'item', columns: [] },
          recordKey: { id: 1 },
          frame: { pageApi: vi.fn(), Loading: () => <p>Loading</p>, SectionBox },
        } as unknown as Parameters<typeof CustomPageSection>[0])}
      />
    </QueryClientProvider>,
  );
  await vi.waitFor(() => expect(drawn.set).toBeDefined());
  await vi.waitFor(() => expect(screen.getByTestId('box')).toHaveAttribute('hidden'));
  act(() => drawn.set!(true));
  await vi.waitFor(() => expect(screen.getByTestId('box')).not.toHaveAttribute('hidden'));
  expect(screen.getByText('Draft and questions')).toBeInTheDocument();
});

test("a dashboard's custom section is handed the reader's window, its bounds and its region, with no record", async () => {
  // The clock moves from noon on Nov 20, so the waits below still see time pass.
  const realNow = Date.now.bind(Date);
  const shift = new Date(2026, 10, 20, 12).getTime() - realNow();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const section = { kind: 'custom', title: 'Breaching now', width: 'half', component: { id: 'breaching' } };
  const drawOn = (aside: boolean, windowNow: string | null) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CustomDashSection section={section as never} windowNow={windowNow} picks={{}} aside={aside} />
      </QueryClientProvider>,
    );
  drawOn(false, 'last 7 days');
  expect(screen.getByRole('heading', { name: 'Breaching now' })).toBeInTheDocument();
  expect(await screen.findByText('main half last 7 days 2026-11-13..2026-11-21 no record')).toBeInTheDocument();
  cleanup();
  drawOn(true, null);
  expect(await screen.findByText('aside half no period no bounds no record')).toBeInTheDocument();
});

test("a dashboard's custom section is handed its aggregate reads, measured by the server under the window and the picks", async () => {
  const section = {
    kind: 'custom',
    title: 'Summary',
    component: { id: 'summary' },
    aggregates: {
      open: { table: 'ticket', measure: 'count', query: 'status = open', over: 'opened_on' },
      byStatus: { table: 'ticket', measure: 'count', by: 'status', limit: 5 },
    },
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CustomDashSection section={section as never} windowNow="last 7 days" picks={{ owner: 'ada' }} />
    </QueryClientProvider>,
  );
  // One figure, and one group per value: exact numbers from the breakdown, not a count of rows the component loaded.
  expect(await screen.findByText('{"open":1234,"byStatus":[{"key":"open","value":7,"label":"Open"}]} 0 rows reads')).toBeInTheDocument();
  const texts = asked.map((ask) => ask.text);
  expect(texts).toContain("ticket status = open and opened_on = last 7 days and owner = 'ada' count");
  expect(texts).toContain("ticket owner = 'ada' count by status limit 5");
});

test("a record page's custom section is handed its aggregate reads, each the page's own breakdown", async () => {
  const section = {
    kind: 'custom',
    title: 'Summary',
    component: { id: 'summary' },
    aggregates: { all: { by: undefined }, groups: { by: 'status' } },
  };
  const def = { base: 'sale', by: [], measures: [{ fn: 'count', alias: 'value' }], limit: 1 };
  const groupsDef = { base: 'sale', by: [{ path: 'status', alias: 'key_1' }], measures: [{ fn: 'count', alias: 'value' }], limit: 100 };
  const pageApi = vi.fn(async (_path: string, body: { def: unknown }) =>
    body.def === def ? { rows: [{ value: 1040 }] } : { rows: [{ key_1: 'won', value: 347 }] },
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CustomPageSection
        {...({
          page: { id: 'account', base: 'account', sections: [section] },
          section,
          index: 0,
          plan: { index: 0, kind: 'custom', reads: {}, aggregates: { all: { breakdown: def }, groups: { breakdown: groupsDef } } },
          base: { id: 'account', name: 'account', columns: [] },
          recordKey: { id: 1 },
          frame: { pageApi, Loading: () => <p>Loading</p>, SectionBox },
        } as unknown as Parameters<typeof CustomPageSection>[0])}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByText('{"all":1040,"groups":[{"key":"won","value":347}]} 0 rows reads')).toBeInTheDocument();
  expect(pageApi).toHaveBeenCalledWith('/api/breakdown', { def });
  expect(pageApi).toHaveBeenCalledWith('/api/breakdown', { def: groupsDef });
});

test("a free-form page's component is handed refresh() beside data, and calling it runs the loader again", async () => {
  let n = 0;
  const load = vi.fn(async () => ({ n: ++n }));
  const frame = { view: 'tally', label: 'Tally', reads: [], commands: [], params: [], loader: 'tally', get: () => undefined, set: vi.fn() };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <UiHostContext.Provider value={{ scope: ['probe'], load } as never}>
        <CustomPageBody frame={frame as never} section={{ kind: 'custom', component: { id: 'refreshing' } } as never} />
      </UiHostContext.Provider>
    </QueryClientProvider>,
  );
  const button = await screen.findByRole('button', { name: 'n 1' });
  act(() => button.click());
  expect(await screen.findByRole('button', { name: 'n 2' })).toBeInTheDocument();
  expect(load).toHaveBeenCalledTimes(2);
});

/* A field report: a read bounded by the window on a second column ("visits starting after the window opened, booked
   before it closed") could not say the window's edges, so rows came back incomplete. */
test("a declared read's query names the window's edges, bound to the reader's window, and to all time with none", async () => {
  const realNow = Date.now.bind(Date);
  const shift = new Date(2026, 10, 20, 12).getTime() - realNow();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const section = {
    kind: 'custom',
    title: 'Summary',
    component: { id: 'summary' },
    aggregates: {
      rebooked: { table: 'visit', measure: 'count', query: 'booked_at < window.end and note != "window.start"', over: 'starts_at' },
    },
  };
  const drawWith = (windowNow: string | null) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CustomDashSection section={section as never} windowNow={windowNow} picks={{}} />
      </QueryClientProvider>,
    );
  drawWith('last 7 days');
  await screen.findByText(/rows reads/);
  expect(asked.map((ask) => ask.text)).toContain(
    'visit booked_at < 2026-11-21 and note != "window.start" and starts_at = last 7 days count',
  );
  cleanup();
  asked.length = 0;
  drawWith(null);
  await screen.findByText(/rows reads/);
  expect(asked.map((ask) => ask.text)).toContain('visit booked_at < 9999-12-31 and note != "window.start" count');
});

test("a dashboard custom section's window bounds and query edges follow the App's configured timezone", async () => {
  const { installShell } = await import('../../../../../kit/src/client/shellMode.js');
  // 2026-11-21T02:00:00Z is still 2026-11-20 in Pacific/Honolulu (UTC-10) and already 2026-11-21 in UTC / Asia/Tokyo.
  const realNow = Date.now.bind(Date);
  const shift = Date.parse('2026-11-21T02:00:00Z') - realNow();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
  onTestFinished(() => {
    installShell({ format: () => null });
    vi.restoreAllMocks();
  });
  const section = {
    kind: 'custom',
    title: 'Breaching now',
    width: 'half',
    component: { id: 'breaching' },
    aggregates: { total: { table: 'visit', measure: 'count', query: 'booked_at < window.end', over: 'starts_at' } },
  };
  installShell({ format: () => ({ timezone: 'Pacific/Honolulu' }) });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CustomDashSection section={section as never} windowNow="last 7 days" picks={{}} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText('main half last 7 days 2026-11-13..2026-11-21 no record')).toBeInTheDocument();
  expect(asked.map((ask) => ask.text)).toContain('visit booked_at < 2026-11-21 and starts_at = last 7 days count');
  cleanup();
  asked.length = 0;
  installShell({ format: () => ({ timezone: 'Asia/Tokyo' }) });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CustomDashSection section={section as never} windowNow="last 7 days" picks={{}} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText('main half last 7 days 2026-11-14..2026-11-22 no record')).toBeInTheDocument();
  expect(asked.map((ask) => ask.text)).toContain('visit booked_at < 2026-11-22 and starts_at = last 7 days count');
});

test('a free-form page with declarative rows receives typed params and preloaded rows, skips query when where returns false, and syncs seo title', async () => {
  const rowsFn = vi.fn(async () => ({ rows: [{ id: 1, title: 'Leica M3' }], more: false }));
  const branding = () => ({ name: 'Foundry' });
  const deployment = () => ({ name: 'Foundry' });
  const drawSlug = (slug: string) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UiHostContext.Provider value={{ scope: ['probe'], rows: rowsFn, branding, deployment } as never}>
          <CustomPageBody
            frame={
              {
                view: 'category',
                label: 'Category',
                reads: ['listing'],
                commands: [],
                params: ['slug'],
                rowsQuery: { from: 'listing', dynamicWhere: true, show: ['title'], sort: 'id asc', limit: 24 },
                get: (name: string) => (name === 'slug' ? slug : undefined),
                set: vi.fn(),
              } as never
            }
            section={{ kind: 'custom', component: { id: 'categoryRows' } } as never}
          />
        </UiHostContext.Provider>
      </QueryClientProvider>,
    );
  drawSlug('cameras');
  expect(await screen.findByText('cat:cameras count:1 first:Leica M3')).toBeInTheDocument();
  expect(rowsFn).toHaveBeenCalledWith('listing', {
    keys: true,
    page: 'category',
    where: { status: 'live', category: 'cameras' },
    show: ['title'],
    sort: 'id asc',
    limit: 24,
  });
  expect(document.title).toBe('cameras (1) · Foundry');
  cleanup();
  rowsFn.mockClear();
  drawSlug('unknown');
  expect(await screen.findByText('cat:unknown count:0 first:none')).toBeInTheDocument();
  expect(rowsFn).not.toHaveBeenCalled();
});

test('a free-form page with a named rows map preloads entries in parallel, skips only false entries, and syncs seo title', async () => {
  const rowsFn = vi.fn(async (resource: string) =>
    resource === 'listing'
      ? { rows: [{ id: 1, title: 'Leica M3' }], more: false }
      : { rows: [{ id: 2, name: 'Pacific Optics' }], more: false },
  );
  const branding = () => ({ name: 'Foundry' });
  const deployment = () => ({ name: 'Foundry' });
  const drawSlug = (slug: string) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UiHostContext.Provider value={{ scope: ['probe'], rows: rowsFn, branding, deployment } as never}>
          <CustomPageBody
            frame={
              {
                view: 'showroom',
                label: 'Showroom',
                reads: ['listing', 'seller'],
                commands: [],
                params: ['slug'],
                rowsQuery: {
                  kind: 'map',
                  queries: {
                    matching: { from: 'listing', dynamicWhere: true },
                    sellers: { from: 'seller', where: { verified: true } },
                  },
                },
                get: (name: string) => (name === 'slug' ? slug : undefined),
                set: vi.fn(),
              } as never
            }
            section={{ kind: 'custom', component: { id: 'showroomMap' } } as never}
          />
        </UiHostContext.Provider>
      </QueryClientProvider>,
    );
  drawSlug('cameras');
  expect(await screen.findByText('hub:cameras m:1 s:1:Pacific Optics')).toBeInTheDocument();
  expect(document.title).toBe('cameras (1/1) · Foundry');
  cleanup();
  rowsFn.mockClear();
  drawSlug('empty');
  expect(await screen.findByText('hub:empty m:0 s:1:Pacific Optics')).toBeInTheDocument();
  expect(rowsFn).toHaveBeenCalledTimes(1);
  expect(rowsFn).toHaveBeenCalledWith('seller', expect.objectContaining({ where: { verified: true } }));
  expect(document.title).toBe('empty (0/1) · Foundry');
});

test('loader-narrowed params apply only to host.load while rows.where, seo(), and CustomBody receive full params, and SEO title/description clean up on unmount', async () => {
  document.querySelector('meta[name="description"]')?.remove();
  const loadFn = vi.fn(async () => ({ ok: true }));
  const rowsFn = vi.fn(async () => ({ rows: [{ id: 1, title: 'Lens' }], more: false }));
  const branding = () => ({ name: 'Foundry' });
  const deployment = () => ({ name: 'Foundry' });
  const paramsMap: Record<string, string> = { tab: 'featured', filter: 'optics' };
  const rendered = render(
    <QueryClientProvider client={new QueryClient()}>
      <UiHostContext.Provider value={{ scope: ['probe'], load: loadFn, rows: rowsFn, branding, deployment } as never}>
        <CustomPageBody
          frame={
            {
              view: 'catalog',
              label: 'Catalog',
              reads: ['listing'],
              commands: [],
              loader: 'summary',
              loaderParams: { summary: ['tab'] },
              params: ['tab', 'filter'],
              rowsQuery: { from: 'listing', dynamicWhere: true },
              get: (name: string) => paramsMap[name],
              set: vi.fn(),
            } as never
          }
          section={{ kind: 'custom', component: { id: 'narrowLoaderPage' } } as never}
        />
      </UiHostContext.Provider>
    </QueryClientProvider>,
  );

  expect(await screen.findByText('params:{"tab":"featured","filter":"optics"} rows:1 data:{"ok":true}')).toBeInTheDocument();
  // Loader received only its declared `tab` param.
  expect(loadFn).toHaveBeenCalledWith('catalog', { tab: 'featured' }, 'summary');
  // Declarative rows.where received full params including `filter`.
  expect(rowsFn).toHaveBeenCalledWith('listing', expect.objectContaining({ where: { category: 'optics' } }));
  // SEO set data-seo-title ownership and created meta[name="description"].
  expect(document.documentElement.hasAttribute('data-seo-title')).toBe(true);
  expect(document.title).toBe('Tab featured / optics · Foundry');
  expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toBe('Filtered by optics');

  // Unmount clears SEO ownership and removes the created meta description.
  rendered.unmount();
  expect(document.documentElement.hasAttribute('data-seo-title')).toBe(false);
  expect(document.querySelector('meta[name="description"]')).toBeNull();
});

test('recordQuery supports natural-keyed tables, zero IDs, strict numeric slug prefixes, and unsafe Int64 preservation', async () => {
  const { installShell } = await import('../../../../../kit/src/client/shellMode.js');
  onTestFinished(() => installShell({ app: () => null }));
  const schema = {
    tables: [
      {
        id: 'article',
        name: 'article',
        columns: [
          { name: 'id', type: 'BIGINT', primaryKey: true },
          { name: 'slug', type: 'TEXT', primaryKey: false },
          { name: 'title', type: 'TEXT', primaryKey: false },
        ],
      },
      {
        id: 'item',
        name: 'item',
        columns: [
          { name: 'id', type: 'BIGINT', primaryKey: true },
          { name: 'title', type: 'TEXT', primaryKey: false },
        ],
      },
    ],
    foreignKeys: [],
  };
  installShell({ app: () => ({ resources: { article: { address: 'slug' }, item: {} } }) as never });
  const recordFn = vi.fn(async (_from: string, key: unknown) => ({ id: key, title: `Item ${key}` }));
  const rowsFn = vi.fn(async () => ({ rows: [{ id: 7, slug: 'hello-world', title: 'Hello' }], more: false }));
  const drawRecord = (from: string, paramVal: string) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UiHostContext.Provider value={{ scope: ['probe', from, paramVal], schema, record: recordFn, rows: rowsFn } as never}>
          <CustomPageBody
            frame={
              {
                view: 'detail',
                label: 'Detail',
                reads: [from],
                commands: [],
                params: ['id'],
                recordQuery: { from, param: 'id' },
                get: (name: string) => (name === 'id' ? paramVal : undefined),
                set: vi.fn(),
              } as never
            }
            section={{ kind: 'custom', component: { id: 'recordProbe' } } as never}
          />
        </UiHostContext.Provider>
      </QueryClientProvider>,
    );

  // Natural-keyed table queries by `address` column via host.rows.
  drawRecord('article', 'hello-world');
  expect(await screen.findByText('rec:{"id":7,"slug":"hello-world","title":"Hello"}')).toBeInTheDocument();
  expect(rowsFn).toHaveBeenCalledWith('article', expect.objectContaining({ where: { slug: 'hello-world' }, limit: 1 }));
  expect(recordFn).not.toHaveBeenCalled();
  cleanup();

  // Numeric PK allows 0 with slug prefix.
  drawRecord('item', '0-zero-item');
  expect(await screen.findByText('rec:{"id":0,"title":"Item 0"}')).toBeInTheDocument();
  expect(recordFn).toHaveBeenCalledWith('item', 0, undefined, { page: 'detail' });
  cleanup();
  recordFn.mockClear();

  // Unsafe Int64 (> Number.MAX_SAFE_INTEGER) is preserved as exact string.
  drawRecord('item', '9007199254740993-big');
  expect(await screen.findByText('rec:{"id":"9007199254740993","title":"Item 9007199254740993"}')).toBeInTheDocument();
  expect(recordFn).toHaveBeenCalledWith('item', '9007199254740993', undefined, { page: 'detail' });
  cleanup();
  recordFn.mockClear();

  // Non-numeric / scientific notation slug prefix is rejected strictly.
  drawRecord('item', '1e3-bogus');
  expect(await screen.findByText('rec:none')).toBeInTheDocument();
  expect(recordFn).not.toHaveBeenCalled();
});

test('CustomPageBody keeps nested layouts mounted during initial load, renders definePage({ loading }), and passes isFetching/isPlaceholderData on refetch', async () => {
  let resolveFirst!: (val: { page: string }) => void;
  let resolveSecond!: (val: { page: string }) => void;
  const loadFn = vi
    .fn()
    .mockImplementationOnce(() => new Promise<{ page: string }>((r) => (resolveFirst = r)))
    .mockImplementationOnce(() => new Promise<{ page: string }>((r) => (resolveSecond = r)));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderPage = (pageNum: string) => (
    <QueryClientProvider client={client}>
      <UiHostContext.Provider value={{ scope: ['loading-probe'], load: loadFn } as never}>
        <CustomPageBody
          frame={
            {
              view: 'catalog',
              label: 'Catalog',
              reads: [],
              commands: [],
              params: ['page'],
              loader: 'catalogLoader',
              layouts: ['shellLayout'],
              get: (name: string) => (name === 'page' ? pageNum : undefined),
              set: vi.fn(),
            } as never
          }
          section={{ kind: 'custom', component: { id: 'loadingFetchPage' } } as never}
        />
      </UiHostContext.Provider>
    </QueryClientProvider>
  );

  const view = render(renderPage('1'));

  // While initial loader is pending, the nested layout stays mounted and custom loading slot renders inside it.
  expect(await screen.findByText('Persistent layout')).toBeInTheDocument();
  expect(await screen.findByText('skeleton:1')).toBeInTheDocument();

  // Resolve initial load -> page renders with settled flags.
  resolveFirst({ page: '1' });
  expect(await screen.findByText('page:1 fetching:false stale:false')).toBeInTheDocument();
  expect(screen.getByText('Persistent layout')).toBeInTheDocument();

  // Change query param -> keepPreviousData holds page 1 while passing isFetching=true, isPlaceholderData=true.
  view.rerender(renderPage('2'));
  expect(await screen.findByText('page:1 fetching:true stale:true')).toBeInTheDocument();
  expect(screen.getByText('Persistent layout')).toBeInTheDocument();

  // Resolve second load -> page 2 settles cleanly.
  resolveSecond({ page: '2' });
  expect(await screen.findByText('page:2 fetching:false stale:false')).toBeInTheDocument();
});
