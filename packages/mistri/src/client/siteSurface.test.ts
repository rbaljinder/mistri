import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { act } from '@testing-library/react';
import { unmountAll } from '../../../kit/src/client/components/mount.js';
import { setAppCache } from './appState.js';

const html = readFileSync('packages/kit/src/client/index.html', 'utf8');

beforeEach(() => {
  document.body.innerHTML = html.match(/<body>([\s\S]*?)<\/body>/)![1];
  document.body.className = '';
  setAppCache(null);
});

afterEach(async () => {
  await act(async () => {
    unmountAll();
  });
  setAppCache(null);
  document.body.replaceChildren();
  document.body.className = '';
  vi.unstubAllGlobals();
});

test('bootPublicSite applies app-site, app-topnav, app-hide-search, and app-hide-menu-search body classes', async () => {
  const appPayload = {
    app: {
      id: 'storefront',
      name: 'Storefront',
      home: 'home',
      nav: [],
      resources: {},
      views: {
        home: {
          label: 'Home',
          sections: [],
          page: {
            kind: 'free',
            public: true,
            path: '/',
            module: '/__test__/noop-page.js',
          },
        },
      },
      ui: {
        site: {
          links: [{ label: 'Home', view: 'home' }],
        },
      },
    },
    live: false,
  };
  const schema = { tables: [], relationships: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/app')) return new Response(JSON.stringify(appPayload), { status: 200 });
      if (url.includes('/api/schema')) return new Response(JSON.stringify(schema), { status: 200 });
      return new Response('{}', { status: 200 });
    }),
  );

  const { bootPublicSite } = await import('./siteSurface.js');
  let handled = false;
  await act(async () => {
    handled = await bootPublicSite({ signedIn: false }, 'storefront', '/storefront/');
  });

  expect(handled).toBe(true);
  expect(document.body.classList.contains('app-mode')).toBe(true);
  expect(document.body.classList.contains('app-site')).toBe(true);
  expect(document.body.classList.contains('app-topnav')).toBe(true);
  expect(document.body.classList.contains('app-hide-search')).toBe(true);
  expect(document.body.classList.contains('app-hide-menu-search')).toBe(true);
  expect(document.body.classList.contains('app-site-mode')).toBe(false);
  expect(document.body.classList.contains('app-top-nav')).toBe(false);
  expect(document.getElementById('topnav')?.hidden).toBe(false);
}, 30_000);

test('a room whose surface does not load starts the page over at its address, never a blank one', async () => {
  const app = {
    id: 'storefront',
    name: 'Storefront',
    home: 'home',
    nav: [],
    resources: {},
    views: {
      home: { label: 'Home', sections: [], page: { kind: 'free', public: true, path: '/', module: '/__test__/noop-page.js' } },
    },
    ui: {},
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/api/app') ? { app, live: false } : url.includes('/api/schema') ? { tables: [], relationships: [] } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
  // The file a page from before the last deploy names is gone.
  vi.doMock('./appnav.js', () => {
    throw new Error('Failed to fetch dynamically imported module');
  });
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
  const { bootPublicSite } = await import('./siteSurface.js');
  const { go, tableView } = await import('../../../kit/src/client/core.js');
  await act(async () => {
    expect(await bootPublicSite({ signedIn: false }, 'storefront', '/storefront/')).toBe(true);
  });
  await act(async () => {
    go(tableView('order'), 'push');
  });
  // Another surface of this file may still be standing and hand off too; what matters is that the page is asked for.
  await vi.waitFor(() => expect(reload).toHaveBeenCalled(), 20_000);
  vi.doUnmock('./appnav.js');
}, 30_000);
