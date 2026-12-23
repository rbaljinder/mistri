/**
 * Lean public site surface (`index.site.html`): draws signed-out interactive `definePage({ public: true })` pages
 * (`SiteHeader` + `FreePage` + `AppFooter`) with SPA navigation between public custom pages without downloading
 * the staff shell (`app.js`, `appnav.js`, Grid, RecordPage, CommandPalette, Workspace chrome).
 *
 * If the initial address or a subsequent navigation targets a non-custom-page room (such as a built-in list/record
 * view, a public form room, or `/sign-in`), this surface hands off cleanly by dynamically importing the full shell
 * or public surface on demand.
 */
import { createElement } from 'react';
import { $, api, currentEntry, findTable, go, refsFrom, state, subscribeWalk } from '@mistriwork/kit/client/core.js';
import { mount, queryClient, unmount } from '@mistriwork/kit/client/components/mount.js';
import { AppFooter } from '@mistriwork/kit/client/components/AppFooter.js';
import { dashViewKey, resourceOf } from '@mistriwork/kit/client/components/appRooms.js';
import { registerIcons } from '@mistriwork/kit/client/components/Icon.js';
import { message, setMessageScope } from '@mistriwork/kit/client/messages.js';
import { herePath, hereSearch, shownUnplaced } from '@mistriwork/kit/client/addressMount.js';
import { navFollow, onNavigate, setTabTitle, shellBody, shellQuery } from '@mistriwork/kit/client/shellHost.js';
import { installShell } from '@mistriwork/kit/client/shellMode.js';
import { registerViewOpener } from '@mistriwork/kit/client/uiBridge.js';
import { appRequestScope, setAppRequestScope } from '@mistriwork/kit/client/requestIdentity.js';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { finishStartup } from '@mistriwork/kit/client/startup.js';
import { syncHash } from '@mistriwork/kit/client/url.js';
import { yesNoRule } from '@mistriwork/kit/client/yesNoRule.js';
import { isFlagColumn } from '@mistriwork/engine/shared/schema.js';
import { parseSsrHydration, remapSsrQueryKey, SSR_STATE_ELEMENT } from '../shared/ssrHydration.js';
import { surfaceShell } from './surfaceShell.js';
import { appColumnLabel } from './appLabels.js';
import { activeApp, setAppCache } from './appState.js';
import { applyAppTheme } from './appTheme.js';
import { applyBrandLogo, headBrandingMark, headBrandingName } from './appBrand.js';
import { applyHeaderShell } from './appHeader.js';
import { appAddress, appStackFrom, dashboardEntry, hrefFor, listParams, needsNaturalKey, viewEntryFromAddress } from './publicAddress.js';
import { landingRoute } from './publicRoutes.js';
import { SiteHeader } from './components/SiteHeader.js';
import { FreePage } from './components/FreePage.js';

/**
 * Column display formatting rule for `<Value>` and `<DescriptionList>` on public site pages.
 * @param {string} tableId
 * @param {string} column
 */
function siteColumnDress(tableId, column) {
  const app = activeApp();
  if (!app) return null;
  /** @param {string} table @param {string} name */
  const rule = (table, name) => {
    const display = resourceOf(app, table)?.display;
    const found = display && Object.hasOwn(display, name) ? display[name] : null;
    if (!found) return null;
    const col = findTable(table)?.columns.find((/** @type {{ name: string }} */ c) => c.name === name);
    return isFlagColumn(col) ? yesNoRule(found) : found;
  };
  if (!column.includes('.')) return rule(tableId, column);
  const parts = column.split('.');
  let at = tableId;
  for (const seg of parts.slice(0, -1)) {
    const fk = refsFrom(at).find((f) => f.from.columns.length === 1 && f.from.columns[0] === seg);
    if (!fk) return null;
    at = fk.to.table;
  }
  return rule(at, parts[parts.length - 1]);
}

/**
 * Resolve the walk stack for a site address, falling back to `app.home` when the visitor is at the App root.
 * @param {import('../shared/appPayload.js').AppPayloadApp} app
 * @param {string} routePath
 * @param {string} search
 */
function resolveSiteStack(app, routePath, search) {
  const resolved = appStackFrom(search ? `${routePath}${search}` : routePath);
  if (!resolved || resolved.connection !== app.id) return null;
  if (resolved.stack.length) return resolved.stack;
  if (app.home) {
    const homeEntry = dashboardEntry(app.home, search.replace(/^\?/, ''), true);
    if (homeEntry) return [homeEntry];
  }
  return [];
}

/**
 * Resolve the public custom `definePage` view for a walk entry, or `undefined` if the entry
 * targets a built-in list/record/form room that needs the full shell.
 * @param {import('../shared/appPayload.js').AppPayloadApp} app
 * @param {import('@mistriwork/kit/client/components/pageModel.js').PageEntry | undefined} entry
 */
function publicCustomPageOf(app, entry) {
  if (!entry || entry.kind !== 'page' || !entry.pageId) return undefined;
  const viewKey = dashViewKey(entry.pageId);
  if (!viewKey || !Object.hasOwn(app.views, viewKey)) return undefined;
  const view = /** @type {any} */ (app.views[viewKey]);
  if (!view || !Array.isArray(view.sections) || view.page?.public !== true) return undefined;
  return {
    viewKey,
    dashboard: /** @type {import('@mistriwork/kit/client/components/dashboardModel.js').DashboardDef} */ ({ id: viewKey, ...view }),
    page: /** @type {NonNullable<import('@mistriwork/kit/client/components/dashboardModel.js').DashboardDef['page']>} */ (view.page),
  };
}

/** @param {string} href */
const isRootRelative = (href) => href.startsWith('/') && !href.startsWith('//') && !/[\\\p{Cc}]/u.test(href);

/** @param {string} href */
const normalizeFooterHref = (href) => (isRootRelative(href) ? shownUnplaced(href) : href);

/**
 * Resolve footer config for a signed-out visitor on a custom public site page (matching `render.tsx` and `Content.tsx`).
 * @param {import('../shared/appPayload.js').AppPayloadApp} app
 */
function siteFooterOf(app) {
  const site = app.ui?.site;
  const siteFooter = site?.footer;
  const footer = siteFooter
    ? {
        ...(siteFooter.text ? { text: siteFooter.text } : {}),
        ...(siteFooter.links?.length
          ? {
              links: siteFooter.links.map((link) => ({
                label: link.label,
                href: link.href
                  ? normalizeFooterHref(link.href)
                  : link.view
                    ? (hrefFor({ kind: 'view', view: link.view }) ??
                      shownUnplaced(`/${encodeURIComponent(app.id)}/${encodeURIComponent(link.view)}`))
                    : '#',
              })),
            }
          : {}),
      }
    : app.ui?.footer
      ? {
          ...app.ui.footer,
          ...(app.ui.footer.links?.length
            ? {
                links: app.ui.footer.links.map((link) => ({
                  ...link,
                  href: normalizeFooterHref(link.href),
                })),
              }
            : {}),
        }
      : undefined;
  const signInHref = site && (site.signIn ?? 'footer') === 'footer' ? shownUnplaced(`/${encodeURIComponent(app.id)}/sign-in`) : undefined;
  return { footer, signInHref };
}

/**
 * Boot the lean public site surface for a signed-out visitor on a `definePage({ public: true })` route.
 * Returns `true` when this surface owns the page, or `false` to let `appShell.js` boot the full App shell.
 * @param {Record<string, any>} me
 * @param {string} appId
 * @param {string} path
 * @returns {Promise<boolean>}
 */
export async function bootPublicSite(me, appId, path) {
  const prevScope = appRequestScope();
  state.activeConnection = appId;
  setAppRequestScope(true);
  installShell({
    ...surfaceShell,
    app: activeApp,
    inApp: () => Boolean(activeApp()),
    recordLabel: (tableId) => activeApp()?.resources?.[tableId]?.recordLabel,
    label: (tableId, column, contextPath) => {
      const app = activeApp();
      return app ? appColumnLabel(app.resources, state.schema, tableId, column, contextPath) || null : null;
    },
    display: siteColumnDress,
    emptyWord: () => '—',
    format: () => {
      const ui = activeApp()?.ui;
      if (!ui) return null;
      return {
        ...(ui.locale ? { locale: ui.locale } : {}),
        ...(ui.currency ? { currency: ui.currency } : {}),
        ...(ui.timezone ? { timezone: ui.timezone } : {}),
        ...(ui.clockZone ? { clockZone: ui.clockZone } : {}),
      };
    },
    addresses: { address: appAddress, stackFrom: appStackFrom, listParams, viewEntry: viewEntryFromAddress, needsNaturalKey },
    signInHere: (id) => void import('./publicSurface.js').then((surface) => surface.signInHere(id)),
  });

  /** @type {import('../shared/appPayload.js').AppPayload | undefined} */
  let appPayload;
  /** @type {import('@mistriwork/engine/shared/schema.js').DatabaseSchema | undefined} */
  let schema;
  try {
    [appPayload, schema] = await Promise.all([api('/api/app'), api('/api/schema')]);
  } catch {
    setAppRequestScope(prevScope);
    return false;
  }
  const app = appPayload?.app;
  if (!app || app.id !== appId || !schema) {
    setAppRequestScope(prevScope);
    return false;
  }

  setAppCache({
    owner: appId,
    identity: sessionIdentity(),
    app,
    live: appPayload.live === true,
  });
  state.schema = schema;
  registerIcons(app.icons);

  /* Consume any server-provided rewrite target once on initial boot so clean/rewritten paths resolve their page. */
  const rewriteMeta = shellQuery('meta[name="mistri-rewritten-path"]');
  const rewritten = rewriteMeta?.getAttribute('content')?.trim();
  let initialPath = path;
  let initialSearch = hereSearch();
  if (rewritten && isRootRelative(rewritten)) {
    const queryAt = rewritten.indexOf('?');
    initialPath = queryAt >= 0 ? rewritten.slice(0, queryAt) : rewritten;
    if (queryAt >= 0 && !initialSearch) initialSearch = rewritten.slice(queryAt);
  }

  const initialStack = resolveSiteStack(app, initialPath, initialSearch);
  const initialEntry = /** @type {import('@mistriwork/kit/client/components/pageModel.js').PageEntry | undefined} */ (initialStack?.at(-1));
  const initialMatched = publicCustomPageOf(app, initialEntry);
  if (!initialMatched) {
    /* Not a custom `definePage({ public: true })` (e.g. built-in list/record/form): fall through to full shell. */
    setAppCache(null);
    setAppRequestScope(prevScope);
    return false;
  }
  rewriteMeta?.remove();

  /* Register view opener so custom public pages calling `useNavigate().openView(...)` route in place or hand off. */
  registerViewOpener((viewKey, options = {}) => {
    if (!Object.hasOwn(app.views, viewKey)) return false;
    const params = new URLSearchParams();
    if (options.tab) params.set('tab', options.tab);
    if (options.search) params.set('search', options.search);
    for (const [column, value] of Object.entries(options.filters ?? {})) params.set(column, value);
    const entry = viewEntryFromAddress(viewKey, params.toString());
    if (entry) {
      go(entry, 'push');
      return true;
    }
    const href = hrefFor({ kind: 'view', view: viewKey, ...(params.size ? { params: Object.fromEntries(params) } : {}) });
    if (!href) return false;
    navFollow(href);
    return true;
  });

  /* Apply theme, branding, and message catalog before first React mount. */
  applyAppTheme(true, app);
  const wornName = /** @type {any} */ (app.ui?.theme)?.branding?.content?.name ?? headBrandingName() ?? app.name;
  const brandEl = shellQuery('.brand-name');
  if (brandEl) brandEl.textContent = wornName;
  applyBrandLogo(
    shellQuery('.brand-mark'),
    /** @type {any} */ (app.ui?.theme)?.branding?.mark ?? headBrandingMark() ?? app.ui?.logo,
    wornName,
    app.icons,
  );
  let commandsReady = false;
  const needsCommands = (/** @type {NonNullable<ReturnType<typeof publicCustomPageOf>>['page']} */ page) =>
    Boolean(page.commands?.length || page.actions?.length || /** @type {any} */ (page).forms?.length);
  const ensureCommands = async (/** @type {NonNullable<ReturnType<typeof publicCustomPageOf>>['page']} */ page) => {
    if (commandsReady || !needsCommands(page)) return;
    await import('./components/sdk/commands.js');
    commandsReady = true;
  };
  const content = $('content');
  const topnav = $('topnav');
  const [, , drawingMod] = await Promise.all([
    setMessageScope(app.id, { locale: app.ui?.locale, offered: app.ui?.languages, words: app.words }),
    ensureCommands(initialMatched.page),
    content?.getAttribute('data-ssr') === 'page' ? import('./serverDrawing.js') : Promise.resolve(undefined),
  ]);

  state.stack = /** @type {any} */ (initialStack);
  /** @type {any} */ (state).navMode = 'replace';

  /* Hydrate any server-dehydrated public query entries into the client QueryClient before the first mount so
     definePage loaders, record/rows queries, and useRows/useRecord hooks skip duplicate initial fetches. */
  const ssrStateEl = $(SSR_STATE_ELEMENT);
  if (ssrStateEl) {
    const rawSsrState = ssrStateEl.textContent;
    ssrStateEl.remove();
    const hydrated = parseSsrHydration(rawSsrState, app.id);
    if (hydrated && hydrated.viewKey === initialMatched.viewKey) {
      const clientScope = [app.id, sessionIdentity().epoch];
      const now = Date.now();
      for (const entry of hydrated.queries) {
        queryClient.setQueryData(remapSsrQueryKey(entry.queryKey, app.id, clientScope), entry.data, { updatedAt: now });
      }
    }
  }
  let handedOff = false;
  /** @type {() => void} */
  let stopNav = () => {};

  const clearSiteChrome = () => {
    const body = shellBody();
    body.classList.remove(
      'app-site',
      'app-site-hide-name',
      'app-topnav',
      'app-hide-search',
      'app-hide-menu-search',
      'app-custom-gutter',
      'page-bare',
      'page-viewport-fixed',
    );
    body.style.removeProperty('--site-max-width');
    const header = shellQuery('.topbar');
    if (header instanceof HTMLElement) applyHeaderShell(header, content, undefined);
  };

  /* The page is already off the screen when the next surface is asked for. One that does not come (a deploy since this
     page was served, a dropped connection) left it blank; the address is the new one, so it is asked for whole. */
  const startOver = () => window.location.reload();

  /** @param {string} routePath @param {boolean} syncAddress */
  const handOffToShell = (routePath, syncAddress) => {
    handedOff = true;
    stopWalk();
    stopNav();
    if (syncAddress) syncHash();
    clearSiteChrome();
    unmount(content);
    if (topnav) unmount(topnav);
    void Promise.all([import('@mistriwork/kit/client/app.js'), import('./appnav.js')]).then(
      ([{ boot }, { appChrome }]) => boot(me, landingRoute(routePath), { chrome: appChrome }),
      startOver,
    );
  };

  const paintCurrent = () => {
    if (handedOff) return;
    const entry = /** @type {import('@mistriwork/kit/client/components/pageModel.js').PageEntry | undefined} */ (currentEntry());
    const matched = publicCustomPageOf(app, entry);
    if (!matched) {
      /* Visitor navigated to a built-in list/form/record room: hand off cleanly to full shell on demand. */
      handOffToShell(herePath(), true);
      return;
    }

    if (!commandsReady && needsCommands(matched.page)) {
      void ensureCommands(matched.page).then(() => paintCurrent());
      return;
    }

    const bare = matched.dashboard.layout === 'bare';
    const fixedViewport = matched.dashboard.viewport === 'fixed';
    const siteConfig = app.ui?.site;
    const hasSite = Boolean(siteConfig);
    const body = shellBody();
    body.classList.add('app-mode', 'app-topnav', 'app-hide-search', 'app-hide-menu-search');
    body.classList.toggle('app-site', hasSite);
    body.classList.toggle('app-site-hide-name', hasSite && siteConfig?.showName === false);
    if (hasSite && siteConfig?.maxWidth) {
      body.style.setProperty('--site-max-width', siteConfig.maxWidth === 'none' ? '100%' : siteConfig.maxWidth);
    } else {
      body.style.removeProperty('--site-max-width');
    }
    body.classList.toggle('app-custom-gutter', app.ui?.shell?.gutter !== undefined);
    body.classList.toggle('page-bare', bare);
    body.classList.toggle('page-viewport-fixed', fixedViewport);
    const header = shellQuery('.topbar');
    if (header instanceof HTMLElement) applyHeaderShell(header, content, app.ui?.shell);

    if (topnav) {
      const showSiteHeader = hasSite && !bare;
      topnav.hidden = !showSiteHeader;
      if (showSiteHeader && siteConfig) {
        mount(topnav, createElement(SiteHeader, { app, site: siteConfig }));
      } else {
        unmount(topnav);
      }
    }

    const { footer, signInHref } = siteFooterOf(app);
    setTabTitle(matched.dashboard.label ? `${matched.dashboard.label} — ${wornName}` : wornName);
    if (topnav && content.getAttribute('data-ssr') === 'page') {
      content.querySelector(':scope > .page-body > .ssr-site-header')?.remove();
    }
    const takeOver = drawingMod?.takeServerDrawing(content, 'page');
    mount(
      content,
      createElement(
        'div',
        { className: 'site-surface-root' },
        createElement(FreePage, {
          entry,
          dashboard: matched.dashboard,
          page: matched.page,
        }),
        !bare && (footer || signInHref)
          ? createElement(AppFooter, {
              footer,
              signInHref,
              signInLabel: signInHref ? message('common.signIn') : undefined,
            })
          : null,
      ),
      takeOver,
    );
  };

  const stopWalk = subscribeWalk(() => {
    syncHash();
    paintCurrent();
  });

  stopNav = onNavigate(() => {
    if (handedOff) return;
    const nextPath = herePath();
    const nextLanding = landingRoute(nextPath);
    if (nextLanding?.kind === 'sign-in') {
      handedOff = true;
      stopWalk();
      stopNav();
      clearSiteChrome();
      unmount(content);
      if (topnav) unmount(topnav);
      void import('./publicSurface.js').then((surface) => surface.showSignInFor(me, nextLanding), startOver);
      return;
    }
    const nextStack = resolveSiteStack(app, nextPath, hereSearch());
    if (nextStack?.length) {
      state.stack = /** @type {any} */ (nextStack);
      paintCurrent();
      return;
    }
    const nextConnection = nextPath.split('/').filter(Boolean)[0];
    if (nextConnection && nextConnection !== app.id) {
      handedOff = true;
      stopWalk();
      stopNav();
      clearSiteChrome();
      window.location.assign(`${window.location.pathname}${window.location.search}${window.location.hash}`);
      return;
    }
    handOffToShell(nextPath, false);
  });

  paintCurrent();
  await finishStartup(() => !handedOff);
  return true;
}
