/**
 * The addresses `useHref` hands a component: each is the one the walk writes for the same thing and reads back to it,
 * built through the App's own address book, and none for a view, page or record the App has no room for.
 */
import { expect, test, vi, beforeEach } from 'vitest';
import { bridgeShell } from '../../../../test/shellBridge.js';

const account = {
  id: 'account',
  name: 'account',
  schema: '',
  isView: false,
  columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
  ],
};
const listing = {
  id: 'listing',
  name: 'listing',
  schema: '',
  isView: false,
  columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
  ],
};
const pipeline = { record: { view: 'accounts', table: 'account', tab: 'pipeline' } };
const rooms: Record<string, unknown> = {
  accounts: { id: 'accounts', table: 'account', label: 'Accounts' },
  forecast: { id: 'forecast', kind: 'dashboard', label: 'Forecast', sections: [], page: { params: [] } },
  item: {
    id: 'item',
    kind: 'dashboard',
    label: 'Item',
    sections: [],
    page: { params: ['id'], recordQuery: { from: 'listing', param: 'id' } },
  },
  featured: {
    id: 'featured',
    kind: 'dashboard',
    label: 'Featured',
    path: 'collections/featured',
    sections: [],
    page: { params: ['sort'] },
  },
  category: {
    id: 'category',
    kind: 'dashboard',
    label: 'Category',
    path: 'category/:slug',
    sections: [],
    page: { params: ['slug', 'sort'] },
  },
  piece: {
    id: 'piece',
    kind: 'dashboard',
    label: 'Piece',
    path: 'pieces/:category/:id',
    sections: [],
    page: { params: ['category', 'id', 'tab'], recordQuery: { from: 'listing', param: 'id' } },
  },
  docs: {
    id: 'docs',
    kind: 'dashboard',
    label: 'Docs',
    path: 'docs/*slug',
    sections: [],
    page: { params: ['slug'] },
  },
  'accounts-pipeline': { id: 'accounts-pipeline', kind: 'dashboard', label: 'Pipeline', sections: [], page: pipeline },
};
/* One App object, so the address book is built once for it. */
const app = {
  id: 'compass',
  nav: [],
  resources: {
    listing: { slug: true, recordLabel: '{title}' },
  },
  pages: [],
  views: {
    accounts: { table: 'account', label: 'Accounts' },
    forecast: { label: 'Forecast', sections: [], page: { params: [] } },
    item: { label: 'Item', sections: [], page: { params: ['id'], recordQuery: { from: 'listing', param: 'id' } } },
    featured: { label: 'Featured', path: 'collections/featured', sections: [], page: { params: ['sort'] } },
    category: { label: 'Category', path: 'category/:slug', sections: [], page: { params: ['slug', 'sort'] } },
    piece: {
      label: 'Piece',
      path: 'pieces/:category/:id',
      sections: [],
      page: { params: ['category', 'id', 'tab'], recordQuery: { from: 'listing', param: 'id' } },
    },
    docs: { label: 'Docs', path: 'docs/*slug', sections: [], page: { params: ['slug'] } },
    'accounts-pipeline': { label: 'Pipeline', sections: [], page: pipeline },
  },
};

vi.mock('./appState.js', () => ({ activeApp: () => app }));
beforeEach(bridgeShell);
vi.mock('../../../kit/src/client/components/appRooms.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../kit/src/client/components/appRooms.js')>()),
  viewRoom: (_app: unknown, key: string) => rooms[key],
  appRooms: () => Object.values(rooms),
  offeredBy: () => ({}),
  resourceOf: () => undefined,
}));
vi.mock('../../../kit/src/client/core.js', () => ({
  findTable: (id: string) => (id === 'account' ? account : id === 'listing' ? listing : undefined),
  recordLabel: () => undefined,
  labelPath: () => undefined,
  quote: (value: string) => `"${value.replace(/"/g, '\\"')}"`,
  tableView: (table: string, query: string) => ({ kind: 'table', table, query, tab: 'rows' }),
  pageView: (pageId: string, table: undefined, key: undefined, label: string) => ({ kind: 'page', pageId, table, key, label }),
  state: { schema: { tables: [account, listing], foreignKeys: [] } },
}));

const { appAddress, appStackFrom, hrefFor } = await import('./publicAddress.js');
const { appAddressBook, readAppSegments, routeTable } = await import('../shared/appAddress.js');
const { parsePagePath } = await import('../shared/appPageViews.js');

test('a sign-in, a view, a page and a record are each the address the walk reads back', () => {
  expect(hrefFor({ kind: 'signIn' })).toBe('/compass/sign-in');
  expect(hrefFor({ kind: 'view', view: 'accounts', params: { tab: 'open', search: 'acme' } })).toBe(
    '/compass/accounts?tab=open&search=acme',
  );
  expect(hrefFor({ kind: 'page', path: 'forecast', params: { period: 'q3' } })).toBe('/compass/forecast?period=q3');
  const record = hrefFor({ kind: 'record', view: 'accounts', key: { id: 13 } })!;
  expect(record).toBe('/compass/accounts/13');
  expect(appStackFrom(record)?.stack.at(-1)).toMatchObject({ kind: 'row', table: 'account', key: { id: '13' } });
  const tab = hrefFor({ kind: 'record', view: 'accounts', key: { id: 13 }, tab: 'pipeline' })!;
  expect(tab).toBe('/compass/accounts/13/pipeline');
  expect(appStackFrom(tab)?.stack.at(-1)).toMatchObject({ kind: 'row', table: 'account', key: { id: '13' }, tab: 'pipeline' });
});

test('a definePage({ record }) page folds its param into a clean slugged path and round-trips through appStackFrom', () => {
  expect(hrefFor({ kind: 'page', path: 'item', params: { id: '7' } })).toBe('/compass/item/7');
  expect(hrefFor({ kind: 'page', path: 'item', params: { id: '7', ref: 'home' }, slug: 'Leica M3 Double Stroke' })).toBe(
    '/compass/item/7-leica-m3-double-stroke?ref=home',
  );
  const slugged = hrefFor({ kind: 'record', view: 'item', key: { id: 7, title: 'Leica M3 Double Stroke' } })!;
  expect(slugged).toBe('/compass/item/7-leica-m3-double-stroke');
  expect(appStackFrom(slugged)?.stack.at(-1)).toMatchObject({
    kind: 'page',
    pageId: 'dash-item',
    table: 'listing',
    key: { id: '7' },
  });
});

test('definePage({ path }) static multi-segment, :param, record pattern, and *rest catch-all round-trip cleanly', () => {
  // Multi-segment static path
  const featuredHref = hrefFor({ kind: 'page', path: 'featured', params: { sort: 'newest' } })!;
  expect(featuredHref).toBe('/compass/collections/featured?sort=newest');
  const featuredStack = appStackFrom(featuredHref)!;
  expect(featuredStack.stack.at(-1)).toMatchObject({ kind: 'page', pageId: 'dash-featured', rootBody: ';sort=newest' });
  expect(appAddress('compass', featuredStack.stack)).toBe('/compass/collections/featured?sort=newest');

  // Dynamic :param segment + extra query param
  const catHref = hrefFor({ kind: 'page', path: 'category', params: { slug: 'cameras', sort: 'price' } })!;
  expect(catHref).toBe('/compass/category/cameras?sort=price');
  expect(hrefFor({ kind: 'page', path: 'category' })).toBeUndefined();
  const catStack = appStackFrom(catHref)!;
  expect(catStack.stack.at(-1)).toMatchObject({ kind: 'page', pageId: 'dash-category' });
  expect(appAddress('compass', catStack.stack)).toBe('/compass/category/cameras?sort=price');

  // Dynamic :param + record + slug
  const pieceHref = hrefFor({
    kind: 'record',
    view: 'piece',
    key: { id: 7, category: 'cameras', title: 'Leica M3 Double Stroke' },
  })!;
  expect(pieceHref).toBe('/compass/pieces/cameras/7-leica-m3-double-stroke');
  const pieceWithQuery = hrefFor({
    kind: 'page',
    path: 'piece',
    params: { category: 'cameras', id: '7', tab: 'specs' },
    slug: 'Leica M3 Double Stroke',
  })!;
  expect(pieceWithQuery).toBe('/compass/pieces/cameras/7-leica-m3-double-stroke?tab=specs');
  const pieceStack = appStackFrom(pieceWithQuery)!;
  expect(pieceStack.slugged).toBe(true);
  expect(pieceStack.stack.at(-1)).toMatchObject({
    kind: 'page',
    pageId: 'dash-piece',
    table: 'listing',
    key: { id: '7' },
  });
  expect(appAddress('compass', pieceStack.stack)).toBe('/compass/pieces/cameras/7?tab=specs');

  // Catch-all *slug segment
  const docsHref = hrefFor({ kind: 'page', path: 'docs', params: { slug: 'guides/getting-started' } })!;
  expect(docsHref).toBe('/compass/docs/guides/getting-started');
  const docsStack = appStackFrom(docsHref)!;
  expect(docsStack.stack.at(-1)).toMatchObject({ kind: 'page', pageId: 'dash-docs', rootBody: ';slug=guides/getting-started' });
  expect(appAddress('compass', docsStack.stack)).toBe('/compass/docs/guides/getting-started');
});

test('parsePagePath validates route patterns and appAddressBook orders specificity and detects collisions', () => {
  expect(parsePagePath('/pieces', 'test')).toEqual({
    normalized: 'pieces',
    segments: [{ kind: 'literal', value: 'pieces' }],
    params: [],
    isPattern: false,
  });
  expect(parsePagePath('/pieces/:category/:id/', 'test')?.normalized).toBe('pieces/:category/:id');
  expect(parsePagePath('/docs/*slug', 'test')?.params).toEqual(['slug']);

  expect(() => parsePagePath('/', 'test')).toThrow(/cannot be empty or "\/"/);
  expect(() => parsePagePath('/docs/*slug/more', 'test')).toThrow(/final segment/);
  expect(() => parsePagePath('/api/secret', 'test')).toThrow(/reserved/);
  expect(() => parsePagePath('/a/:id/:id', 'test')).toThrow(/repeats parameter/);
  expect(() => parsePagePath('/a/:period', 'test')).toThrow(/period/);
  expect(() => parsePagePath('/a//b', 'test')).toThrow(/empty segment/);

  const book = appAddressBook({
    views: {
      browse: { sections: [], page: { params: [] } },
      browseFeatured: { path: 'browse/featured', sections: [], page: { params: [] } },
      browseCat: { path: 'browse/:slug', sections: [], page: { params: ['slug'] } },
      browseDup: { path: 'browse/:other', sections: [], page: { params: ['other'] } },
      catchTop: { path: ':slug', sections: [], page: { params: ['slug'] } },
    },
    order: ['browse', 'browseCat', 'browseFeatured', 'browseDup', 'catchTop'],
    resources: {},
    pages: [],
    tables: [listing],
  });
  expect(book.problems.some((p) => p.includes('collides'))).toBe(true);
  expect(readAppSegments(book, ['browse'])).toMatchObject({ kind: 'route', target: { view: 'browse' } });
  expect(readAppSegments(book, ['browse', 'featured'])).toMatchObject({ kind: 'route', target: { view: 'browseFeatured' } });
  expect(readAppSegments(book, ['browse', 'cameras'])).toMatchObject({
    kind: 'route',
    target: { view: 'browseCat' },
    params: { slug: 'cameras' },
  });
  // Top-level `:slug` must never hijack reserved server segments
  expect(readAppSegments(book, ['sign-in'])).toBeUndefined();
  expect(readAppSegments(book, ['about-us'])).toMatchObject({
    kind: 'route',
    target: { view: 'catchTop' },
    params: { slug: 'about-us' },
  });
  const routes = routeTable(book, '/');
  expect(routes.some((r) => r.path === '/browse/featured')).toBe(true);
  expect(routes.some((r) => r.path === '/browse/:slug')).toBe(true);
});

test('a view the App has no room for, a record tab as a page, and a key too short for a record have no address', () => {
  expect(hrefFor({ kind: 'view', view: 'nowhere' })).toBeUndefined();
  expect(hrefFor({ kind: 'page', path: 'accounts-pipeline' })).toBeUndefined();
  expect(hrefFor({ kind: 'record', view: 'forecast', key: { id: 1 } })).toBeUndefined();
  expect(hrefFor({ kind: 'record', view: 'accounts', key: {} })).toBeUndefined();
});
