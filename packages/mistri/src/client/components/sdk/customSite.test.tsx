/**
 * Client component tests for the custom-site additions:
 *   - `<Value row>` & `useFormat().column` / `money({ round: true })`
 *   - `<Photos>` single-record gallery with aspect ratio & thumbs
 *   - `<SiteHeader>` & `<AppFooter>` public site chrome (`ui.site`)
 */
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { fixtureHost, SectionFrame, type FixtureCatalog } from './fixture.js';
import { fixtures } from './testing.js';
import { useFormat, Value } from './index.js';
import { Photos } from './photos.js';
import { SiteHeader } from '../SiteHeader.js';
import { AppFooter } from '@mistriwork/kit/client/components/AppFooter.js';

afterEach(cleanup);

const CATALOG: FixtureCatalog = {
  tables: [
    {
      name: 'listing',
      columns: [
        { name: 'id', type: 'integer', primaryKey: true },
        { name: 'price', type: 'integer' },
        { name: 'est_monthly', type: 'integer' },
        { name: 'mileage', type: 'integer' },
      ],
    },
  ],
};

describe('column formatting helpers', () => {
  test('Value with row and useFormat().column / money({ round: true }) dress values by resource display rules', () => {
    function Demo() {
      const fmt = useFormat();
      return (
        <div>
          <span data-testid="val-price">
            <Value resource="listing" column="price" value={4890000} row={{ id: 1, price: 4890000 }} />
          </span>
          <span data-testid="fmt-col">{fmt.column('listing', 'mileage', 42100)}</span>
          <span data-testid="fmt-round">{fmt.money(67917, { minor: true, round: true })}</span>
        </div>
      );
    }
    const host = fixtureHost(
      fixtures(
        { listing: [{ id: 1, price: 4890000, mileage: 42100 }] },
        {
          display: {
            'listing.price': { format: 'money', currency: 'USD', minor: true, whole: true },
            'listing.est_monthly': { format: 'money', currency: 'USD', minor: true, round: true },
            'listing.mileage': { format: 'number', unit: 'miles' },
          },
        },
      ),
      { catalog: CATALOG },
      [],
    );
    render(
      <SectionFrame host={host} id="fmt-demo" width={960}>
        <Demo />
      </SectionFrame>,
    );
    expect(screen.getByTestId('val-price').textContent).toBe('$48,900');
    expect(screen.getByTestId('fmt-col').textContent).toBe('42,100 miles');
    expect(screen.getByTestId('fmt-round').textContent).toBe('$679');
  });
});

describe('<Photos> single-record gallery component', () => {
  test('renders lead photo, thumbnail strip, and custom aspect ratio for one record', async () => {
    const data = fixtures({
      listing: [{ id: 1, title: 'Cedar House' }],
      listing_photo: [
        { id: 10, listing_id: 1, position: 1, alt: 'Front view', caption: 'Sunny front porch' },
        { id: 11, listing_id: 1, position: 2, alt: 'Kitchen', caption: 'Open kitchen' },
      ],
    });
    const host = fixtureHost(data, {}, []);
    const { container } = render(
      <SectionFrame host={host} id="photos-demo" width={960}>
        <Photos from="listing_photo" whose="listing_id" record={{ id: 1 }} sort="position asc" aspect="3/2" caption="caption" />
      </SectionFrame>,
    );
    await waitFor(() => {
      const imgs = container.querySelectorAll('img');
      expect(imgs.length).toBeGreaterThanOrEqual(2);
    });
    const gallery = container.querySelector('.gallery');
    expect(gallery?.getAttribute('data-aspect')).toBe('3/2');
    expect(screen.getByRole('button', { name: 'View photo 1 of 2 larger: Front view' })).toBeTruthy();
    expect(screen.getByText('Sunny front porch')).toBeTruthy();
  });
});

describe('<SiteHeader> & <AppFooter> public site chrome', () => {
  const siteApp = {
    id: 'journal',
    name: 'Field Journal',
    views: {
      articles: { table: 'article', label: 'Articles' },
      about: { sections: [], label: 'About' },
    },
  };

  test('renders navigation links, search box, CTA, and respects signIn placement', () => {
    const { rerender } = render(
      <SiteHeader
        app={siteApp}
        site={{
          links: [
            { label: 'Articles', view: 'articles' },
            { label: 'About', view: 'about' },
          ],
          search: { view: 'articles', placeholder: 'Search articles…' },
          cta: { label: 'Subscribe', href: 'https://example.com/subscribe' },
          signIn: 'header',
        }}
      />,
    );
    expect(screen.getByRole('navigation', { name: 'Site navigation' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Search articles…' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Subscribe' }).getAttribute('href')).toBe('https://example.com/subscribe');
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();

    rerender(
      <SiteHeader
        app={siteApp}
        site={{
          links: [{ label: 'Articles', view: 'articles' }],
          signIn: 'footer',
        }}
      />,
    );
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
  });

  test('AppFooter renders site footer text, app-relative links, and footer Sign in link', () => {
    render(
      <AppFooter
        footer={{
          text: '© 2026 Field Journal',
          links: [
            { label: 'About', href: '/journal/about' },
            { label: 'Privacy', href: 'https://example.com/privacy' },
          ],
        }}
        signInHref="/journal/sign-in"
        signInLabel="Sign in"
      />,
    );
    expect(screen.getByText('© 2026 Field Journal')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'About' }).getAttribute('href')).toBe('/journal/about');
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/journal/sign-in');
  });
});

describe('public custom page SSR (renderPublic kind: "page")', () => {
  test('renders SiteHeader, loader data, useRows with hydrated cover photos, useFormat().column, and AppFooter in HTML', async () => {
    const { renderPublic } = await import('../../ssr/render.js');
    const { mountJson } = await import('@mistriwork/engine/shared/mount.js');
    const schema = {
      tables: [
        {
          id: 'listing',
          name: 'Listing',
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'title', type: 'text', nullable: false, primaryKey: false },
            { name: 'price', type: 'integer', nullable: false, primaryKey: false },
          ],
          cover: { from: 'listing_photo', whose: 'listing_id', photoKey: 'id', aspect: '3/2' },
        },
        {
          id: 'listing_photo',
          name: 'Listing Photo',
          columns: [
            { name: 'id', type: 'integer', nullable: false, primaryKey: true },
            { name: 'listing_id', type: 'integer', nullable: false, primaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const payload = {
      id: 'northsite',
      name: 'North Site',
      home: 'door',
      nav: [],
      resources: {
        listing: {
          slug: true,
          display: { price: { format: 'money', currency: 'USD', minor: true, whole: true } },
        },
        listing_photo: {},
      },
      views: {
        catalog: { table: 'listing', label: 'Catalog', open: { page: 'detail', param: 'id' } },
        door: {
          label: 'Welcome',
          sections: [{ kind: 'custom', component: { id: 'page-door', kind: 'page' } }],
          page: { public: true, reads: ['listing', 'listing_photo'], commands: [], params: [], loader: 'featured' },
        },
      },
      messages: {
        'door.count': '{count, plural, one {# listing available} other {# listings available}}',
      },
      ui: {
        locale: 'en-US',
        site: {
          links: [{ label: 'Catalog', view: 'catalog' }],
          cta: { label: 'Contact', href: 'https://example.com/contact' },
          signIn: 'footer' as const,
          footer: { text: '© 2026 North Site' },
        },
      },
    };
    const compiledDoorJs = `
      import { jsxs, jsx } from "/_mistri/sdk/cb6940da33/react-jsx-runtime.js";
      import { useRows, useFormat, useMessage } from "/_mistri/sdk/cb6940da33/page.js";
      export default function Door({ data }) {
        const { data: rows } = useRows("listing", { show: ["id", "title", "price"], limit: 6 });
        const fmt = useFormat();
        const countLabel = useMessage("door.count", { count: (rows ?? []).length });
        return jsxs("div", {
          className: "door-page",
          children: [
            jsx("h1", { children: data?.headline ?? "Welcome" }),
            jsx("p", { children: countLabel }),
            jsx("ul", {
              children: (rows ?? []).map((row) =>
                jsxs("li", {
                  children: [
                    row.cover ? jsx("img", { src: row.cover, alt: String(row.title) }) : null,
                    jsx("span", { children: String(row.title) }),
                    jsx("strong", { children: fmt.column("listing", "price", row.price, row) }),
                  ],
                }, String(row.id))
              ),
            }),
          ],
        });
      }
    `;
    const html = await renderPublic({
      kind: 'page',
      mount: mountJson({ base: '', apps: {} }),
      app: payload as never,
      schema: schema as never,
      viewKey: 'door',
      dashboard: { id: 'door', ...(payload.views.door as object) } as never,
      page: payload.views.door.page as never,
      place: {},
      code: compiledDoorJs,
      read: async (_method, target) => {
        if (target === '/api/pages/load') return { status: 200, body: { data: { headline: 'Find Your Next Place' } } };
        if (target === '/api/view/run') {
          return {
            status: 200,
            body: {
              view: {
                columns: [{ path: 'id' }, { path: 'title' }, { path: 'price' }, { path: 'cover' }],
              },
              columns: ['c0', 'c1', 'c2', 'c3'],
              rows: [{ c0: 7, c1: 'Cedar House', c2: 4890000, c3: 99 }],
            },
          };
        }
        return { status: 404, body: {} };
      },
    });
    expect(html).toContain('Find Your Next Place');
    expect(html).toContain('1 listing available');
    expect(html).not.toContain('door.count');
    expect(html).toContain('Cedar House');
    expect(html).toContain('$48,900');
    expect(html).toContain('/api/file?');
    expect(html).toContain('listing_photo');
    expect(html).toContain('class="site-header"');
    expect(html).toContain('© 2026 North Site');
    expect(html).toContain('/northsite/sign-in');
  });

  test('SiteHeader defaults signIn to footer when omitted, passes rootBody for custom page search, and honors custom search.param on list views', async () => {
    const { fireEvent } = await import('@testing-library/react');
    const { state } = await import('@mistriwork/kit/client/core.js');
    const searchApp = {
      id: 'journal',
      name: 'Field Journal',
      views: {
        articles: { table: 'article', label: 'Articles', query: 'published = true' },
        browse: {
          label: 'Browse',
          sections: [{ kind: 'custom', component: { id: 'page-browse', kind: 'page' } }],
          page: { public: true, reads: ['article'], commands: [], params: ['q'] },
        },
      },
    };
    const { rerender } = render(
      <SiteHeader
        app={searchApp}
        site={{
          links: [{ label: 'Articles', view: 'articles' }],
          search: { view: 'browse', param: 'q', placeholder: 'Search browse…' },
        }}
      />,
    );
    // Omitted signIn defaults to footer, never header.
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();

    // Searching into a free-form page pushes rootBody encoded via rootSlot (not as key).
    const input = screen.getByRole('searchbox', { name: 'Search browse…' });
    fireEvent.change(input, { target: { value: 'leica' } });
    fireEvent.submit(input.closest('form')!);
    const top = state.stack.at(-1) as { kind?: string; pageId?: string; rootBody?: string; key?: unknown };
    expect(top.kind).toBe('page');
    expect(top.pageId).toBe('dash-browse');
    expect(top.rootBody).toBe(';q=leica');
    expect(top.key).toBeUndefined();

    // Searching into a list view with a custom search.param applies the typed query.
    rerender(
      <SiteHeader
        app={searchApp}
        site={{
          links: [{ label: 'Articles', view: 'articles' }],
          search: { view: 'articles', param: 'q', placeholder: 'Search list…' },
        }}
      />,
    );
    const listInput = screen.getByRole('searchbox', { name: 'Search list…' });
    fireEvent.change(listInput, { target: { value: 'optics' } });
    fireEvent.submit(listInput.closest('form')!);
    const listTop = state.stack.at(-1) as { kind?: string; view?: string; query?: string };
    expect(listTop.kind).toBe('table');
    expect(listTop.view).toBe('articles');
    expect(listTop.query).toContain('"optics"');
  });

  test('ListFilters falls back cleanly to local state when param is not declared in page params', async () => {
    const { ListFilters } = await import('./filters.js');
    const { UiPageContext } = await import('./context.js');
    const frame = {
      view: 'browse',
      label: 'Browse',
      reads: ['listing'],
      commands: [],
      params: [],
      get: () => undefined,
      set: () => {},
    };
    render(
      <UiPageContext.Provider value={frame}>
        <ListFilters from="listing" filters={['category']} param="q">
          {({ query }) => <div data-testid="filter-query">{query || 'empty'}</div>}
        </ListFilters>
      </UiPageContext.Provider>,
    );
    expect(screen.getByTestId('filter-query').textContent).toBe('empty');
  });

  test('a same-length page reload loads its new SDK imports', async () => {
    const { renderPublic } = await import('../../ssr/render.js');
    const { mountJson } = await import('@mistriwork/engine/shared/mount.js');
    const draw = (code: string) =>
      renderPublic({
        kind: 'page',
        mount: mountJson({ base: '', apps: {} }),
        app: { id: 'reload', name: 'Reload', home: 'home', nav: [], resources: {}, views: {}, ui: {} } as never,
        schema: { tables: [], foreignKeys: [] } as never,
        viewKey: 'home',
        dashboard: { id: 'home', label: 'Welcome', sections: [] } as never,
        page: { public: true, reads: [], commands: [], params: [] } as never,
        place: {},
        code,
        read: async () => ({ status: 404, body: {} }),
      });
    const changed = 'import {addDays} from "@mistriwork/mistri/behaviors"; export default function Home(){return typeof addDays}';
    const initial = 'export default function Home(){return "first version"}'.padEnd(changed.length);
    expect(await draw(initial)).toContain('first version');
    const pages = await Promise.all([draw(changed), draw(changed)]);
    for (const html of pages) expect(html).toContain('function');
  });

  test('SSR renderPublic supports useFlags() via NOOP_FLAGS.snapshot().get()', async () => {
    const { renderPublic } = await import('../../ssr/render.js');
    const { mountJson } = await import('@mistriwork/engine/shared/mount.js');
    const compiledFlagsJs = `
      import { jsx } from "/_mistri/sdk/cb6940da33/react-jsx-runtime.js";
      import { useFlags } from "/_mistri/sdk/cb6940da33/page.js";
      export default function FlagsPage() {
        const flags = useFlags();
        return jsx("p", { children: flags.get("promo_banner") ? "promo-on" : "promo-off" });
      }
    `;
    const html = await renderPublic({
      kind: 'page',
      mount: mountJson({ base: '', apps: {} }),
      app: {
        id: 'flagapp',
        name: 'Flag App',
        home: 'door',
        nav: [],
        resources: {},
        views: {
          door: {
            label: 'Welcome',
            sections: [{ kind: 'custom', component: { id: 'page-flags', kind: 'page' } }],
            page: { public: true, reads: [], commands: [], params: [] },
          },
        },
        ui: {},
      } as never,
      schema: { tables: [], foreignKeys: [] } as never,
      viewKey: 'door',
      dashboard: { id: 'door', label: 'Welcome', sections: [] } as never,
      page: { public: true, reads: [], commands: [], params: [] } as never,
      place: {},
      code: compiledFlagsJs,
      read: async () => ({ status: 404, body: {} }),
    });
    expect(html).toContain('promo-off');
  });

  test('SSR rewriteHostImports handles minified consecutive imports and renderPublic honors basePath, real theme, dotted FK rules, and abort', async () => {
    const { rewriteHostImports } = await import('../../ssr/pageHost.js');
    const { renderPublic } = await import('../../ssr/render.js');
    const { mountJson } = await import('@mistriwork/engine/shared/mount.js');

    const minified = `import"/_mistri/sdk/v1/views.js";import{jsx}from"/_mistri/sdk/v1/react-jsx-runtime.js";import{useLook,useFormat}from"/_mistri/sdk/v1/page.js";export default function Mini(p){const l=useLook();const f=useFormat();return jsx("div",{children:[l.preset,":",l.mode,":",typeof p.refresh,":",f.column("listing","seller_id.rate",5000)].join("")});}`;
    const rewritten = rewriteHostImports(minified);
    expect(rewritten).not.toMatch(/\bimport\s*[{'"]/);
    expect(rewritten).toContain('ssr-host:@mistriwork/mistri/views');
    expect(rewritten).toContain('const {jsx} =');
    expect(rewritten).toContain('const {useLook,useFormat} =');

    const html = await renderPublic({
      kind: 'page',
      mount: mountJson({ base: '/shop', apps: { foundry: '' } }),
      app: {
        id: 'foundry',
        name: 'Foundry',
        home: 'door',
        nav: [],
        resources: {
          seller: {
            display: { rate: { format: 'money', currency: 'USD', minor: true, whole: true } },
          },
          listing: {},
        },
        views: {
          door: {
            label: 'Home',
            sections: [{ kind: 'custom', component: { id: 'page-mini', kind: 'page' } }],
            page: { public: true, reads: ['listing', 'seller'], commands: [], params: [] },
          },
        },
        ui: {
          theme: { preset: 'gallery', scheme: 'dark', density: 'compact' },
          site: {
            links: [{ label: 'Sell', href: '/form/consign' }],
            signIn: 'footer',
          },
        },
      } as never,
      schema: {
        tables: [
          {
            id: 'seller',
            name: 'seller',
            columns: [
              { name: 'id', type: 'integer', primaryKey: true, nullable: false },
              { name: 'rate', type: 'integer', primaryKey: false, nullable: false },
            ],
          },
          {
            id: 'listing',
            name: 'listing',
            columns: [
              { name: 'id', type: 'integer', primaryKey: true, nullable: false },
              { name: 'seller_id', type: 'integer', primaryKey: false, nullable: false, references: { table: 'seller', column: 'id' } },
            ],
          },
        ],
        foreignKeys: [],
      } as never,
      viewKey: 'door',
      dashboard: { id: 'door', label: 'Home', sections: [] } as never,
      page: { public: true, reads: ['listing', 'seller'], commands: [], params: [] } as never,
      place: {},
      code: minified,
      read: async () => ({ status: 404, body: {} }),
    });
    expect(html).toContain('gallery:dark:function:$50');
    expect(html).toContain('href="/shop/form/consign"');
    expect(html).toContain('href="/shop/sign-in"');

    const ac = new AbortController();
    ac.abort();
    await expect(
      renderPublic({
        kind: 'page',
        mount: mountJson({ base: '', apps: {} }),
        app: { id: 'foundry', name: 'Foundry', views: {}, resources: {}, nav: [], ui: {} } as never,
        schema: { tables: [], foreignKeys: [] } as never,
        viewKey: 'door',
        dashboard: { id: 'door', label: 'Home', sections: [] } as never,
        page: { public: true, reads: [], commands: [], params: [] } as never,
        place: {},
        code: minified,
        read: async () => ({ status: 200, body: {} }),
        signal: ac.signal,
      }),
    ).rejects.toThrow(/cancelled/i);
  });

  test('Photos renders empty state for null record and ButtonLink omits href when disabled', async () => {
    const { ButtonLink } = await import('@mistriwork/ui');
    const host = fixtureHost(fixtures({ listing_photo: [] }), {}, []);
    const { container } = render(
      <SectionFrame host={host} id="photos-null" width={960}>
        <Photos from="listing_photo" whose="listing_id" record={null} empty="Nothing here" />
        <ButtonLink href="/catalog" disabled>
          Unavailable
        </ButtonLink>
      </SectionFrame>,
    );
    expect(screen.getByText('Nothing here')).toBeTruthy();
    const disabledAnchor = container.querySelector('a[data-disabled]');
    expect(disabledAnchor).toBeTruthy();
    expect(disabledAnchor?.getAttribute('href')).toBeNull();
  });

  test('SiteHeader provides a mobile search toggle button with aria-expanded', async () => {
    const { fireEvent } = await import('@testing-library/react');
    const { container } = render(
      <SiteHeader
        app={{ id: 'foundry', name: 'Foundry', views: { browse: { sections: [], label: 'Browse' } } }}
        site={{ search: { view: 'browse', placeholder: 'Find a piece…' } }}
      />,
    );
    const toggle = container.querySelector('.site-search-toggle') as HTMLButtonElement;
    const form = container.querySelector('.site-search') as HTMLFormElement;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(form.classList.contains('is-open')).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(form.classList.contains('is-open')).toBe(true);
  });

  test('SSR useRecord and useRows reshape parent FK and bounded child includes in one pass', async () => {
    const { renderPublic } = await import('../../ssr/render.js');
    const { mountJson } = await import('@mistriwork/engine/shared/mount.js');

    const code = `import{jsx}from"/_mistri/sdk/v1/react-jsx-runtime.js";import{useRecord}from"/_mistri/sdk/v1/page.js";export default function Item(){const {data:record}=useRecord("listing",{id:10},{show:["id","title"],include:{seller_id:["name","city"],listing_photo:{by:"listing_id",show:["url"],limit:2}}});if(!record)return jsx("div",{children:"loading"});return jsx("div",{children:[record.title,record.seller_id?.name,record.seller_id?.city,(record.listing_photo??[]).map(p=>p.url).join(",")].join("|")});}`;
    let calls = 0;
    const html = await renderPublic({
      kind: 'page',
      mount: mountJson({ base: '', apps: { foundry: '' } }),
      app: {
        id: 'foundry',
        name: 'Foundry',
        home: 'item',
        nav: [],
        resources: { seller: {}, listing: {}, listing_photo: {} },
        views: {
          item: {
            label: 'Item',
            sections: [{ kind: 'custom', component: { id: 'page-item', kind: 'page' } }],
            page: { public: true, reads: ['listing', 'seller', 'listing_photo'], commands: [], params: [] },
          },
        },
        ui: {},
      } as never,
      schema: {
        tables: [
          {
            id: 'seller',
            name: 'seller',
            columns: [
              { name: 'id', type: 'integer', primaryKey: true, nullable: false },
              { name: 'name', type: 'text', primaryKey: false, nullable: false },
              { name: 'city', type: 'text', primaryKey: false, nullable: false },
            ],
          },
          {
            id: 'listing',
            name: 'listing',
            columns: [
              { name: 'id', type: 'integer', primaryKey: true, nullable: false },
              { name: 'title', type: 'text', primaryKey: false, nullable: false },
              { name: 'seller_id', type: 'integer', primaryKey: false, nullable: true, references: { table: 'seller', column: 'id' } },
            ],
          },
          {
            id: 'listing_photo',
            name: 'listing_photo',
            columns: [
              { name: 'id', type: 'integer', primaryKey: true, nullable: false },
              { name: 'listing_id', type: 'integer', primaryKey: false, nullable: false, references: { table: 'listing', column: 'id' } },
              { name: 'url', type: 'text', primaryKey: false, nullable: false },
            ],
          },
        ],
        foreignKeys: [],
      } as never,
      viewKey: 'item',
      dashboard: { id: 'item', label: 'Item', sections: [] } as never,
      page: { public: true, reads: ['listing', 'seller', 'listing_photo'], commands: [], params: [] } as never,
      place: {},
      code,
      read: async (_method, path, body) => {
        calls++;
        expect(path).toBe('/api/view/run');
        expect((body as { include?: Record<string, unknown> }).include?.listing_photo).toBeTruthy();
        return {
          status: 200,
          body: {
            view: {
              columns: [{ path: 'id' }, { path: 'title' }, { path: 'seller_id' }, { path: 'seller_id.name' }, { path: 'seller_id.city' }],
            },
            columns: ['id', 'title', 'seller_id', 'seller_id.name', 'seller_id.city'],
            rows: [{ id: 10, title: 'Brass Lamp', seller_id: 1, 'seller_id.name': 'Zelda', 'seller_id.city': 'Portland' }],
            included: {
              listing_photo: {
                rowsByParent: {
                  '10': [{ id: 101, listing_id: 10, url: '/lamp-1.jpg' }],
                },
              },
            },
          },
        };
      },
    });
    expect(calls).toBe(1);
    expect(html).toContain('Brass Lamp|Zelda|Portland|/lamp-1.jpg');
  });

  test('SSR recordQuery supports natural-keyed tables, zero IDs, strict numeric prefixes, and unsafe Int64 strings', async () => {
    const { renderPublic } = await import('../../ssr/render.js');
    const { mountJson } = await import('@mistriwork/engine/shared/mount.js');

    const code = `import{jsx}from"/_mistri/sdk/v1/react-jsx-runtime.js";export default function Detail({record}){return jsx("div",{children:record?String(record.title):"none"});}`;
    const schema = {
      tables: [
        {
          id: 'article',
          name: 'article',
          columns: [
            { name: 'id', type: 'bigint', primaryKey: true, nullable: false },
            { name: 'slug', type: 'text', primaryKey: false, nullable: false },
            { name: 'title', type: 'text', primaryKey: false, nullable: false },
          ],
        },
        {
          id: 'item',
          name: 'item',
          columns: [
            { name: 'id', type: 'bigint', primaryKey: true, nullable: false },
            { name: 'title', type: 'text', primaryKey: false, nullable: false },
          ],
        },
      ],
      foreignKeys: [],
    };
    const run = async (from: string, paramVal: string) => {
      const seenWhere: Array<unknown> = [];
      const html = await renderPublic({
        kind: 'page',
        mount: mountJson({ base: '', apps: { foundry: '' } }),
        app: {
          id: 'foundry',
          name: 'Foundry',
          home: 'detail',
          nav: [],
          resources: { article: { address: 'slug' }, item: {} },
          views: {
            detail: {
              label: 'Detail',
              sections: [{ kind: 'custom', component: { id: 'page-detail', kind: 'page' } }],
              page: { public: true, reads: [from], commands: [], params: ['id'], recordQuery: { from, param: 'id' } },
            },
          },
          ui: {},
        } as never,
        schema: schema as never,
        viewKey: 'detail',
        dashboard: { id: 'detail', label: 'Detail', sections: [] } as never,
        page: { public: true, reads: [from], commands: [], params: ['id'], recordQuery: { from, param: 'id' } } as never,
        place: { id: paramVal },
        code,
        read: async (_method, _path, body) => {
          const where = (body as { where?: unknown }).where;
          seenWhere.push(where);
          return {
            status: 200,
            body: {
              view: { columns: [{ path: 'id' }, { path: 'title' }] },
              columns: ['id', 'title'],
              rows: [{ id: 1, title: `FOUND:${JSON.stringify(where)}` }],
            },
          };
        },
      });
      return { html, seenWhere };
    };

    const nat = await run('article', 'hello-world');
    expect(nat.seenWhere).toEqual([{ slug: 'hello-world' }]);
    expect(nat.html).toContain('FOUND');

    const zero = await run('item', '0-first');
    expect(zero.seenWhere).toEqual([{ id: 0 }]);

    const big = await run('item', '9007199254740993-big');
    expect(big.seenWhere).toEqual([{ id: '9007199254740993' }]);

    const bad = await run('item', '1e3-bogus');
    expect(bad.seenWhere).toEqual([]);
    expect(bad.html).toContain('none');
  });
});
