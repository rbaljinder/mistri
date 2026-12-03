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
import { $, api, currentEntry, state, subscribeWalk } from '@mistriwork/kit/client/core.js';
import { mount, unmount } from '@mistriwork/kit/client/components/mount.js';
import { AppFooter } from '@mistriwork/kit/client/components/AppFooter.js';
import { dashViewKey } from '@mistriwork/kit/client/components/appRooms.js';
import { registerIcons } from '@mistriwork/kit/client/components/Icon.js';
import { message, setMessageScope } from '@mistriwork/kit/client/messages.js';
import { herePath, hereSearch, shownUnplaced } from '@mistriwork/kit/client/addressMount.js';
import { setTabTitle, shellBody, shellQuery } from '@mistriwork/kit/client/shellHost.js';
import { installShell } from '@mistriwork/kit/client/shellMode.js';
import { appRequestScope, setAppRequestScope } from '@mistriwork/kit/client/requestIdentity.js';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { finishStartup } from '@mistriwork/kit/client/startup.js';
import { syncHash } from '@mistriwork/kit/client/url.js';
import { surfaceShell } from './surfaceShell.js';
import { activeApp, setAppCache } from './appState.js';
import { applyAppTheme } from './appTheme.js';
import { applyBrandLogo, headBrandingMark, headBrandingName } from './appBrand.js';
import { appAddress, appStackFrom, hrefFor } from './publicAddress.js';
import { landingRoute } from './publicRoutes.js';
import { SiteHeader } from './components/SiteHeader.js';
import { FreePage } from './components/FreePage.js';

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
                href:
                  link.href ??
                  (link.view
                    ? (hrefFor({ kind: 'view', view: link.view }) ??
                      shownUnplaced(`/${encodeURIComponent(app.id)}/${encodeURIComponent(link.view)}`))
                    : '#'),
              })),
            }
          : {}),
      }
    : app.ui?.footer;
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
    address: appAddress,
    hrefFor,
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
  if (!app || appPayload.appId !== appId || !schema) {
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

  const initialStack = appStackFrom(path, hereSearch());
  const initialEntry = initialStack?.at(-1);
  const initialMatched = publicCustomPageOf(app, initialEntry);
  if (!initialMatched) {
    /* Not a custom `definePage({ public: true })` (e.g. built-in list/record/form): fall through to full shell. */
    setAppCache(null);
    setAppRequestScope(prevScope);
    return false;
  }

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
  await setMessageScope(app.id, app.language);

  state.stack = /** @type {any} */ (initialStack);
  /** @type {any} */ (state).navMode = 'replace';

  const content = $('content');
  const topnav = $('topnav');
  let handedOff = false;

  const paintCurrent = () => {
    if (handedOff) return;
    const entry = /** @type {import('@mistriwork/kit/client/components/pageModel.js').PageEntry | undefined} */ (currentEntry());
    const matched = publicCustomPageOf(app, entry);
    if (!matched) {
      /* Visitor navigated to a built-in list/form/record room: hand off cleanly to full shell on demand. */
      handedOff = true;
      stopWalk();
      window.removeEventListener('popstate', onPopState);
      syncHash();
      unmount(content);
      if (topnav) unmount(topnav);
      void Promise.all([import('@mistriwork/kit/client/app.js'), import('./appnav.js')]).then(([{ boot }, { appChrome }]) =>
        boot(me, landingRoute(herePath()), { chrome: appChrome }),
      );
      return;
    }

    const bare = matched.dashboard.layout === 'bare';
    const body = shellBody();
    body.classList.add('app-mode', 'app-site-mode');
    body.classList.toggle('app-top-nav', Boolean(app.ui?.site && !bare));
    body.classList.toggle('page-bare', bare);

    if (topnav) {
      const showSiteHeader = Boolean(app.ui?.site && !bare);
      topnav.hidden = !showSiteHeader;
      if (showSiteHeader && app.ui?.site) {
        mount(topnav, createElement(SiteHeader, { app, site: app.ui.site }));
      } else {
        unmount(topnav);
      }
    }

    const { footer, signInHref } = siteFooterOf(app);
    setTabTitle(matched.dashboard.label ? `${matched.dashboard.label} — ${wornName}` : wornName);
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
    );
  };

  const stopWalk = subscribeWalk(() => {
    syncHash();
    paintCurrent();
  });

  const onPopState = () => {
    if (handedOff) return;
    const nextPath = herePath();
    if (landingRoute(nextPath)?.kind === 'sign-in') {
      handedOff = true;
      stopWalk();
      window.removeEventListener('popstate', onPopState);
      unmount(content);
      if (topnav) unmount(topnav);
      void import('./publicSurface.js').then((surface) => surface.showSignInFor(me, landingRoute(nextPath)));
      return;
    }
    const nextStack = appStackFrom(nextPath, hereSearch());
    if (nextStack?.length) {
      state.stack = /** @type {any} */ (nextStack);
      paintCurrent();
    }
  };
  window.addEventListener('popstate', onPopState);

  paintCurrent();
  await finishStartup(() => !handedOff);
  return true;
}
