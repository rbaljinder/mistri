import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SiteHeader } from '../SiteHeader.js';
import { UiHostContext, type UiHost } from './context.js';
import { Link } from './kit.js';

afterEach(cleanup);

function makeHost(overrides: Partial<UiHost> = {}): UiHost {
  return {
    rows: vi.fn(),
    record: vi.fn(),
    breakdown: vi.fn(),
    column: () => undefined,
    openRecord: vi.fn(),
    openView: vi.fn(),
    follow: vi.fn(),
    href: (target: Parameters<UiHost['href']>[0]) => {
      if (target.kind === 'home') return '/shop';
      if (target.kind === 'page') {
        const qs = target.params ? `?${new URLSearchParams(target.params).toString()}` : '';
        return `/shop/${target.path}${qs}`;
      }
      if (target.kind === 'view') return `/shop/${target.view}`;
      return '/shop';
    },
    notice: vi.fn(),
    ...overrides,
  } as unknown as UiHost;
}

describe('<Link> and ui.site header enhancements', () => {
  it('resolves page, view, home, and raw hrefs and intercepts plain left-clicks via host.follow', () => {
    const follow = vi.fn();
    const host = makeHost({ follow });
    render(
      <UiHostContext.Provider value={host}>
        <Link page="browse" params={{ make: 'honda', page: 2 }}>
          Browse Honda
        </Link>
        <Link view="listings">All Listings</Link>
        <Link home>Home</Link>
        <Link href="https://example.com" target="_blank">
          External
        </Link>
      </UiHostContext.Provider>,
    );

    const browse = screen.getByRole('link', { name: 'Browse Honda' });
    expect(browse.getAttribute('href')).toBe('/shop/browse?make=honda&page=2');
    fireEvent.click(browse);
    expect(follow).toHaveBeenCalledWith('/shop/browse?make=honda&page=2');

    // Modified click (metaKey) must not call host.follow
    follow.mockClear();
    fireEvent.click(browse, { metaKey: true });
    expect(follow).not.toHaveBeenCalled();

    const external = screen.getByRole('link', { name: 'External' });
    expect(external.getAttribute('rel')).toBe('noopener noreferrer');
    fireEvent.click(external);
    expect(follow).not.toHaveBeenCalled();
  });

  it('sets data-nav-align="center" on SiteHeader when ui.site.navAlign is center', () => {
    const { container } = render(
      <SiteHeader
        app={{ id: 'demo', name: 'Demo', views: { browse: { label: 'Browse' } } }}
        site={{
          navAlign: 'center',
          links: [{ view: 'browse', label: 'Browse' }],
        }}
        resolveHref={(link) => (link.view ? `/demo/${link.view}` : (link.href ?? '/'))}
      />,
    );
    expect(container.querySelector('.site-header')?.getAttribute('data-nav-align')).toBe('center');
  });
});
