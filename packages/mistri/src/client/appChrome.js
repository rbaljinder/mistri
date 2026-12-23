/**
 * The App framework's chrome around the kit's shell: the bar's account,
 * tenant control, issues badge, New menu and assistant; the App's menu as a
 * side list, a top bar or a phone's drawer; a tenant session's chooser and
 * history; and the authoring loop that follows the App's source.
 *
 * The boot is the kit's (app.js) and calls these at its places, with its own
 * steps handed in (shells.ts `KitShell`); appnav.js puts them together with
 * the App's payload as the shell's `appChrome`. Nothing here runs at import:
 * every page names the chrome, and a test that reads one part loads no other.
 */
import { personFacing } from '@mistriwork/kit/client/audience.js';
import { Fragment, createElement } from 'react';
import { PHONE_QUERY, TABLET_QUERY } from '@mistriwork/ui';
import { AssistantTrigger, registerAskInPalette } from './components/AssistantTrigger.js';
import { element, mount, queryClient, unmount } from '@mistriwork/kit/client/components/mount.js';
import { captureAccountIdentity, requireTenantSelection, sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { configureSuiteNavigation } from './suiteNavigation.js';
import { configureAppTargetLinks } from './appTargetLinks.js';
import { tenantMutationState } from './tenantMutationState.js';
import {
  hasAdministrationSession,
  hasUnresolvedAdministration,
  hasInvitationSession,
  hasUnresolvedInvitations,
} from './tenantAccountState.js';
import { invalidateSession } from '@mistriwork/kit/client/sessionLifecycle.js';
import { railed, workspaceSwitcher } from '@mistriwork/kit/client/components/sidebarModel.js';
import { AppIssues } from '@mistriwork/kit/client/components/AppIssues.js';
import { applyHeaderShell } from './appHeader.js';
import { dockBar, headerInSidebar } from './sidebarShell.js';
import { $, allowMutationExit, el, state } from '@mistriwork/kit/client/core.js';
import { prepareEditingExit } from '@mistriwork/kit/client/write.js';
import { RuntimeMetadataError } from '@mistriwork/kit/client/requestIdentity.js';
import { setAppConfigured } from '@mistriwork/kit/client/connectionScope.js';
import { finishStartup, whenStartupReady } from '@mistriwork/kit/client/startup.js';
import { lookSheetReady } from '@mistriwork/kit/client/visualTheme.js';
import { settingsEntries } from './appSettings.js';
import { onDemand, sayUnavailable } from '@mistriwork/kit/client/components/onDemand.js';
import { activeApp, appFollowsSaves, appLoadProblem, inAppMode, setProfileOffered } from './appState.js';
import { sayUnknownIcons } from '@mistriwork/kit/client/components/Icon.js';
import { applyAppTheme, retireAppTheme, shellPlacement } from './appTheme.js';
import { loadSavedFilters } from './applist.js';
import { headerSearchShown, isPublicVisitor } from './publicVisitor.js';
import { installShell } from '@mistriwork/kit/client/shellMode.js';
import { initHelp } from '@mistriwork/kit/client/help.js';
import { applyBrandLogo } from './appBrand.js';
import { say } from './copy/shell/appChrome.js';
import { herePath, hereSearch, shown, shownUnplaced } from '@mistriwork/kit/client/addressMount.js';
import { toHash } from '@mistriwork/kit/client/url.js';
import {
  addHostListener,
  navReplace,
  onNavigate,
  sayBrandName,
  setTabTitle,
  shellBody,
  shellById,
  shellQuery,
  shellRoot,
} from '@mistriwork/kit/client/shellHost.js';

/* An icon name that names none is said, and drawn as a house, while the App is being written: under `mistri dev`,
   which follows its source, and under grade, which marks the page it measures (grade.ts). */
sayUnknownIcons(() => appFollowsSaves() || /** @type {{ __mistriAuthoring?: boolean }} */ (globalThis).__mistriAuthoring === true);

/* These controls belong only to a signed-in account or an authored top-bar
   layout. Keep their menus and styles with the control that actually draws. */
const AccountControl = onDemand(() => import('./components/AccountControl.js'), 'AccountControl', { quiet: true });
const TopNav = onDemand(() => import('./components/TopNav.js'), 'TopNav', { quiet: true });
const MobileNavDrawer = onDemand(() => import('./components/MobileNavDrawer.js'), 'MobileNavDrawer', { quiet: true });
const WorkspaceSwitcher = onDemand(() => import('./components/WorkspaceSwitcher.js'), 'WorkspaceSwitcher', { quiet: true });
const SiteHeader = onDemand(() => import('./components/SiteHeader.js'), 'SiteHeader', { quiet: true });
const ChoiceControl = onDemand(() => import('./components/ChoiceControl.js'), 'ChoiceControl', { quiet: true });

/* A tenant App's flows — choosing a tenant, its links, its history, the
   support visit — loaded by boot for a tenant session and for nothing else. */
/** @type {typeof import('./tenantShell.js') | null} */
let tenant = null;

// A context acknowledgement alone is not a ready walk or a switch affordance.
let tenantNavigationReady = false;

/** Once, as the boot starts: the unload guard and the suite's links, for this signed-in account. */
export function startChrome(me) {
  addHostListener(window, 'beforeunload', (event) => {
    if (!tenantMutationState.hasUnresolved() && !hasUnresolvedAdministration() && !hasUnresolvedInvitations()) return;
    event.preventDefault();
    event.returnValue = '';
  });
  const suiteOwner = captureAccountIdentity();
  configureSuiteNavigation(
    me.signedIn === true && me.accountId === suiteOwner.accountId && me.appId === suiteOwner.appId ? me.suite : undefined,
  );
  configureAppTargetLinks(
    me.signedIn === true && me.accountId === suiteOwner.accountId && me.appId === suiteOwner.appId && me.suite
      ? { basePath: me.suite.basePath, appId: me.appId }
      : null,
  );
}

/* Before the lifecycle is configured, so its tenant callbacks are the
   module's own and as synchronous as they always were; only a tenant
   session can call them. */
export async function loadTenancy(me) {
  tenant = me.tenant === true ? await import('./tenantShell.js') : null;
  const tenancy = tenant;
  if (!tenancy) return false;
  installShell({ tenantLinks: { parse: tenancy.parseTenantLink, qualify: tenancy.qualifyTenantLink } });
  tenancy.configureTenantResume((owner) => {
    if (sessionIdentity() !== owner) return;
    // Recheck picker candidates and action conditions, keeping record sources,
    // command expectedVersion, submitted envelopes and input values untouched.
    // Page section conditions share "when" but can unmount dirty fields; only
    // the action key includes the connection and identity epoch at these slots.
    void queryClient.invalidateQueries({
      predicate: (query) =>
        ['picker', 'command-choices'].includes(String(query.queryKey[0])) ||
        (query.queryKey[0] === 'when' && query.queryKey[2] === owner.appId && query.queryKey[3] === owner.epoch),
    });
  });
  return true;
}

/** The session lifecycle's tenant callbacks (sessionLifecycle.ts). */
export function tenantLifecycle(me, kit) {
  const tenancy = tenant;
  return {
    ...(tenancy
      ? {
          onContextCheck: (owner) => tenancy.checkBrowserTenant(owner),
          onTenantSuspend: (owner) => tenancy.suspendBrowserTenant(owner),
        }
      : {}),
    onTenantDenied: (owner) => {
      if (owner !== sessionIdentity() || !(hasAdministrationSession() || hasInvitationSession()) || !me) return;
      // Clear data authority synchronously. The native account root, its modal
      // and frozen administrative attempt survive the business retirement.
      const pending = requireTenantSelection();
      kit.retire();
      void (async () => {
        try {
          await kit.clearSurface(me);
          if (sessionIdentity() !== pending) return;
          // Permanent denial already required reload/reselection. Preserve that
          // boundary, but let independent management finish first. Do not start
          // a competing boot/rebuild while an earlier startup read is settling.
          $('content').replaceChildren(
            el('section', { class: 'tenant-chooser' }, [
              el('h1', { text: say('tenantAccessEnded') }),
              el('p', { text: say('businessDataHasBeen') }),
              el('button', {
                type: 'button',
                class: 'ghost',
                text: say('reloadAndChooseATenant'),
                onclick: () => {
                  if (sessionIdentity() === pending && allowMutationExit()) window.location.reload();
                },
              }),
            ]),
          );
        } catch {
          if (sessionIdentity() === pending) invalidateSession('unavailable', false);
        }
      })();
    },
  };
}

/**
 * Signed in at the staff door — typically a moment after signing in there,
 * since sign-in reloads the page it was on — is the App's root.
 */
export function signedInStart(me, landingAt) {
  if (!(me.signedIn && landingAt?.kind === 'sign-in' && landingAt.app === me.appId)) return null;
  // A reload after sign-in must not let the auth-only `sign-in` segment
  // enter the ordinary data-room parser. Tenant selectors are real route
  // intent, so retain only a selector that passes the tenant link grammar.
  return me.tenant === true && tenant ? tenant.tenantRootLink(me.appId, window.location.search) : `/${encodeURIComponent(me.appId)}`;
}

/** The App's look named by who-am-I, worn before any App payload is loaded: its theme, its name, its mark. */
export function wearLook(me, look) {
  if (!look || typeof look.id !== 'string') return;
  applyAppTheme(true, { id: look.id, ui: { theme: look.theme, customThemes: look.customThemes } });
  if (typeof me.appName === 'string')
    sayBrandName(shellQuery('.brand-name'), me.appName, typeof me.appShortName === 'string' ? me.appShortName : undefined);
  applyBrandLogo(shellQuery('.brand-mark'), look.logo, typeof me.appName === 'string' ? me.appName : undefined, look.icons);
}

/** A tenant session's chooser, before the App's payload, which needs a chosen tenant. */
export async function chooseTenant(me, requestedApp, incomingLocation, kit) {
  const tenancy = tenant;
  if (!me.signedIn || typeof me.appId !== 'string' || me.appId !== requestedApp || !tenancy)
    throw new RuntimeMetadataError(say('tenantApplicationIdentityIsInvalid'));
  state.activeConnection = me.appId;
  setAppConfigured(true);
  shellBody().classList.add('app-mode', 'app-bound', 'tenant-pending');
  const link = tenancy.parseTenantLink(incomingLocation, me.appId);
  onNavigate(() => {
    const owner = sessionIdentity();
    if (!owner.tenantRequired || (tenantNavigationReady && owner.tenant)) return;
    if (!allowMutationExit()) {
      navReplace(shown(incomingLocation));
      return;
    }
    void tenancy.followTenantHistory(
      herePath() + hereSearch() + window.location.hash,
      {
        currentHref: toHash,
        replace: (href) => navReplace(shown(href)),
        apply: () => {},
        canLeave: async () => false,
        invalid: () => {},
        reload: () => window.location.reload(),
      },
      tenantNavigationReady,
    );
  });
  $('content').replaceChildren();
  /* The chooser comes before the App's payload, which needs a chosen
     tenant: it is drawn in the App's own look and under its name, which
     who-am-I carries for it, never the database browser's. */
  wearLook(me, me.look);
  // Audited support: the server offers it, and a password sign-in needs the account's email.
  tenancy.configureTenantSupport(me.tenantSupport === true && typeof me.who === 'string' ? { who: me.who } : undefined);
  /* The address the page opens where it is entered in the link's tenant, or with none named, its one: discovery
     carries the lease and this page's boot with it then (shared/tenantBoot.ts `TENANT_ENTER_PATH`). */
  const linked = link.search ? `${link.pathname}?${link.search}` : link.pathname;
  const selection = tenancy.initialTenantSelection(
    $('content'),
    typeof me.appName === 'string' ? me.appName : me.appId,
    link.tenantId ?? undefined,
    typeof me.platformLabel === 'string' ? me.platformLabel : undefined,
    typeof me.tenantLabel === 'string' ? me.tenantLabel : undefined,
    tenancy.enterAddress(link),
  );
  await showAccount(me, kit);
  /* Entered directly (a link to one of the person's tenants), the selection can settle before this reveal's
     frame: the chooser was never drawn, and the workspace below holds the veil until it is whole. */
  let entering = false;
  void lookSheetReady().then(() => finishStartup(() => !entering));
  const chosen = await selection;
  if (kit.retired() || sessionIdentity().mode === 'locked') return null;
  entering = true;
  /* The chosen workspace is revealed whole, as a first page is (startupHold.ts,
     boot.js): its menu, bar and room arrived in parts, and each moved the
     page under the reader's eyes (test/built-client-vitals.mjs). */
  shellRoot().setAttribute('data-starting', '');
  const incoming = link.tenantId && chosen.tenantId !== link.tenantId ? `/${encodeURIComponent(me.appId)}` : linked;
  const tenantIncoming = tenancy.qualifyTenantLink(incoming, me.appId, chosen.tenantId);
  /* The page's first reads in one, on the lease just opened (shared/tenantBoot.ts): the runtime, the App, its
     pages and schema and the room's own reads, which the shell's requests below take as their answers. Asked
     before anything else asks, so none of them goes out on its own. Entered with discovery, they are held already. */
  const query = incoming.indexOf('?');
  const booted = tenancy.enteredWithBoot(chosen)
    ? Promise.resolve()
    : tenancy.loadTenantBoot(query < 0 ? incoming : incoming.slice(0, query), query < 0 ? '' : incoming.slice(query));
  navReplace(shown(tenantIncoming));
  unmount($('content'));
  await Promise.resolve();
  kit.showWorkspaceOpening();
  await booted;
  if (kit.retired() || sessionIdentity().mode === 'locked') return null;
  return { incoming, tenantIncoming };
}

/** Back and Forward in a session that needs a tenant: the tenant's history decides (tenantShell.js). */
export function followTenantHistory(href, handlers) {
  // Only a tenant session requires one, and boot loaded its flows for it.
  if (tenant) void tenant.followTenantHistory(href, handlers);
}

/** The tenant walk is ready (or not), so the account offers its switch. */
export function setTenantNavigationReady(ready) {
  tenantNavigationReady = ready;
}

/** Take down the App's look where a tenant's surface is cleared, leaving the one who-am-I names. */
export function retireLook(me) {
  stopLiveChanges();
  const look = me.look;
  retireAppTheme(
    look
      ? { id: look.id, name: me.appName ?? look.name ?? me.appId, ui: { theme: look.theme, customThemes: look.customThemes } }
      : undefined,
    Boolean(me.appId),
  );
  if (me.appId) applyBrandLogo(shellQuery('.brand-mark'), look?.logo, me.appName ?? look?.name ?? me.appId, look?.icons);
}

/** Who is signed in, at the end of the toolbar, when a session says. */
export async function showAccount(me, kit) {
  try {
    if (!me.signedIn && me.public === true && typeof me.appId === 'string' && !shellQuery('.account-sign-in')) {
      /* An App with `ui.site` draws its own public site header and chooses where (or whether) Sign in stands. */
      if (activeApp()?.ui.site) return;
      const link = document.createElement('a');
      link.className = 'ghost account-sign-in';
      // The door is a member's: it leaves the visitor's public address behind.
      link.href = shownUnplaced(`/${encodeURIComponent(me.appId)}/sign-in`);
      link.textContent = say('common.signIn');
      $('more-host')?.parentElement?.append(link);
      return;
    }
    if (!me.signedIn || !me.who) return;
    setProfileOffered(me.accountProfile === true);
    const strip = shellQuery('.confirm-email-host');
    if (me.confirmEmail !== true) strip?.remove();
    else if (!strip)
      shellQuery('.topbar')?.after(
        element('div', createElement(ConfirmEmail, { email: me.who, owner: captureAccountIdentity() }), 'confirm-email-host'),
      );
    const navigationApp = activeApp();
    const account = createElement(AccountControl, {
      key: captureAccountIdentity().epoch,
      owner: captureAccountIdentity(),
      who: me.who,
      name: typeof me.name === 'string' ? me.name : undefined,
      // A session pinned to a tenant's own host reaches no other App and no other tenant from it.
      appSwitcher:
        me.pinned !== true && (!sessionIdentity().tenantRequired || tenantNavigationReady) && activeApp()?.id === me.appId
          ? activeApp()?.ui.appSwitcher
          : undefined,
      appSwitcherLocal:
        navigationApp && state.schema && navigationApp.id === me.appId
          ? { app: navigationApp, schema: state.schema, owner: sessionIdentity() }
          : undefined,
      accountProfile: me.accountProfile === true,
      accountAdministration: me.accountAdministration === true,
      tenantAdministration: me.tenantAdministration === true,
      tenantInvitations: me.tenantInvitations === true,
      // A member's own API tokens, on their tenant's lease: a per-lease answer on the App payload.
      apiTokens: Boolean(sessionIdentity().tenant && tenantNavigationReady && activeApp()?.apiTokens === true),
      inbox: me.inbox === true,
      hostSignOut: me.pinned === true,
      onInvitationAccepted: () => {
        void tenant?.refreshTenantDiscovery();
      },
    });
    const existing = shellQuery('.account-host');
    if (existing) mount(existing, account);
    else $('more-host')?.parentElement?.append(element('span', account, 'account-host'));
    if (sessionIdentity().tenant && tenantNavigationReady && tenant && me.pinned !== true) {
      shellQuery('.tenant-control-host')?.remove();
      $('more-host')?.parentElement?.append(
        tenant.tenantControl(
          async () => {
            if (!allowMutationExit()) return false;
            return prepareEditingExit();
          },
          () => kit.clearSurface(me),
          () => kit.rebuildSurface(me),
          // Whether this member's roles may read the tenant's support log: a
          // per-lease answer on the App payload, which is loaded by now.
          activeApp()?.supportLog === true,
          // And whether this platform lease may read every tenant's support sessions.
          activeApp()?.supportAudit === true,
        ),
      );
    }
  } catch {
    /* Not a server that signs people in. */
  }
}

/**
 * The app's menu as a top bar: ungrouped entries inline, each group a
 * small disclosure menu — the web-app shell. Items carry the same
 * data-table/data-navq the sidebar rows do, so the current room lights
 * whichever shell is up, and a group lights when a child is the current
 * room.
 */
/* The top bar is a component (components/TopNav.tsx), drawn straight into the
   bar's element; on a phone it is the same menu's drawer trigger. */
function renderTopNav(host, app, mobileDrawer = false) {
  mount(host, mobileDrawer ? createElement(MobileNavDrawer, { app }) : createElement(TopNav, { app, host }));
}

/** Whether the App's menu is a phone's drawer: the boot draws the shell again when this crosses. */
export const compactAppNavigation = window.matchMedia(PHONE_QUERY);
/** Whether the App's side menu is a tablet's icon rail, whatever the App asked for at a desk: the boot draws the
    shell again when this crosses too (docs/design.md, Mobile). */
export const tabletAppNavigation = window.matchMedia(TABLET_QUERY);

/**
 * The App's menu shell, drawn each time the kit draws its menu. True where
 * the side list is drawn; false where the menu is the top bar or the drawer.
 */
export function appMenuShell() {
  const app = activeApp();
  const appMode = inAppMode();
  /* The top-bar shell: `menu: "top"` moves the app's nav into a strip
     under the header — the web-app shape — and the sidebar leaves the
     room entirely. One body class is the whole switch;
     both renders keep the same data-table/data-navq wiring, so the
     highlight and the modules cannot tell the two shells apart.
     An App without nav has one room, its home, which no menu draws: with
     nothing to draw it wears the top shell — the brand, the search and the
     account stay, the menu goes. */
  const rooms = Boolean(app && Object.keys(app.views).length);
  const site = Boolean(appMode && rooms && isPublicVisitor() && app?.ui.site);
  const noMenu = Boolean(app && rooms && !app.nav.length && !site);
  const shellLayout = appMode && app?.ui.shell?.layout && app.ui.shell.layout !== 'default' ? app.ui.shell.layout : undefined;
  /* A signed-out visitor of an App that opens pages to the public is shown a public site, not the staff shell with
     its menu emptied: when `ui.site` is configured, it wears its own site header (`app-site`)
     with the desk's `nav` nowhere on it; otherwise it falls back to the top bar.
     The `'storefront'` shell layout also defaults to top-bar navigation unless placement is explicitly `'side'`. */
  const placement = site || isPublicVisitor() ? 'top' : (shellPlacement(app) ?? (shellLayout === 'storefront' ? 'top' : undefined));
  const mobileDrawer = Boolean(app && rooms && !noMenu && !site && placement !== 'top' && compactAppNavigation.matches);
  const topMode = Boolean(app && rooms && (placement === 'top' || noMenu) && !mobileDrawer);
  const siteConfig = site ? app?.ui.site : undefined;
  shellBody().classList.toggle('app-site', site);
  shellBody().classList.toggle('app-site-hide-name', Boolean(siteConfig && siteConfig.showName === false));
  if (siteConfig?.maxWidth) {
    shellBody().style.setProperty('--site-max-width', siteConfig.maxWidth === 'none' ? '100%' : siteConfig.maxWidth);
  } else {
    shellBody().style.removeProperty('--site-max-width');
  }
  shellBody().classList.toggle('app-hide-menu', appMode && noMenu);
  /* The App's own public is given no search across every table (kit audience.ts): a list they may search has its own box. */
  shellBody().classList.toggle('app-hide-search', appMode && (!headerSearchShown(app?.ui.shell?.search) || personFacing()));
  shellBody().classList.toggle('app-hide-menu-search', appMode && app?.ui.shell?.menuSearch !== true);
  shellBody().classList.toggle('app-custom-gutter', appMode && app?.ui.shell?.gutter !== undefined);
  shellBody().classList.toggle('app-topnav', topMode);
  shellBody().classList.toggle('app-mobile-nav', mobileDrawer);
  if (shellLayout) shellBody().dataset.shellLayout = shellLayout;
  else delete shellBody().dataset.shellLayout;
  const railFirstLayout = shellLayout === 'rail' || shellLayout === 'workstation' || shellLayout === 'inbox';
  const focusLayout = shellLayout === 'focus' || shellLayout === 'docs';
  /* The bar in the sidebar (`ui.shell.header`, the default): at a desk, where the side menu is drawn. A phone's
     drawer, the top placement, a signed-out visitor's site and `header: 'bar'` keep the bar (sidebarShell.js). */
  /* An App with workspaces keeps the bar across the window: their tabs stand in it, after the mark, where a sidebar's head is too narrow for five. */
  const workspaced = Boolean(app?.nav.some((node) => 'group' in node && node.workspace));
  const sidebarHead = Boolean(
    appMode && rooms && !noMenu && !topMode && !mobileDrawer && !workspaced && !focusLayout && headerInSidebar(app?.ui.shell),
  );
  shellBody().classList.toggle('app-sidebar-shell', sidebarHead);
  dockBar(sidebarHead);
  /* The icon rail: folding this App's side menu leaves its icons standing
     rather than hiding it (palette.js reads the class for the fold button). The sidebar that holds the bar always
     folds to it: hidden whole, it would take the mark, the search and the account with it. */
  shellBody().classList.toggle(
    'app-nav-rail',
    Boolean(
      appMode &&
      !topMode &&
      !mobileDrawer &&
      !focusLayout &&
      (railFirstLayout || railed() || sidebarHead || (app?.ui.shell?.rail !== false && rooms && !noMenu && tabletAppNavigation.matches)),
    ),
  );
  shellBody().classList.toggle('app-shell-folded', Boolean(appMode && !topMode && !mobileDrawer && (railFirstLayout || focusLayout)));
  const header = shellQuery('.topbar');
  /* In the sidebar the head is the sidebar's width: the content's ruler (`headerWidth`) is a band's. */
  if (header instanceof HTMLElement) applyHeaderShell(header, $('content'), appMode && !sidebarHead ? app?.ui.shell : undefined);
  /* The workspaces' tabs, in the bar at a desk where the side menu is drawn: a phone's are the drawer's, and in the top
     placement a workspace is a group like any. */
  const workspaces = Boolean(appMode && rooms && !noMenu && !topMode && !mobileDrawer && workspaceSwitcher(app));
  renderWorkspaces(workspaces, app);
  /* The bar holds tabs, the top placement's or the workspaces': what stands beside them gives way to them (style.css,
     the tenant chooser's long name). */
  shellBody().classList.toggle('app-tabs', (topMode && !site) || workspaces);
  const topnav = $('topnav');
  topnav.hidden = !(topMode || mobileDrawer);
  if (site) mount(topnav, createElement(SiteHeader, { app, site: app.ui.site }));
  else if (topMode || mobileDrawer) renderTopNav(topnav, app, mobileDrawer);
  else unmount(topnav);
  return !(topMode || mobileDrawer);
}

/* The switcher's host stands in the bar, after the mark, and takes the room between the mark and the bar's keys. */
function renderWorkspaces(on, app) {
  let host = shellById('workspace-host');
  if (!on) {
    if (host) {
      unmount(host);
      host.remove();
    }
    return;
  }
  if (!host) {
    const header = shellQuery('header.topbar');
    if (!header) return;
    host = el('div', { id: 'workspace-host', class: 'workspace-host' });
    (header.querySelector(':scope > .brand') ?? header.firstElementChild)?.after(host);
  }
  mount(host, createElement(WorkspaceSwitcher, { app, variant: 'header' }));
}

/**
 * The authoring loop, closed in the browser: every problem the startup
 * log and mistri check name rides /api/app, and the shell shows a quiet
 * count beside the menu whenever there are any. Click for the list —
 * each line names its fix — save the file, and hot reload clears it.
 * Absent entirely for a clean app and for readers: no chrome for a
 * problem nobody has.
 */
function appIssuesBadge() {
  const app = activeApp();
  const problems = inAppMode() ? (app?.problems ?? []) : [];
  let host = shellById('app-issues-host');
  if (!host) {
    /* Beside the menu's host rather than its button: signed in to an App the
       settings gear is not drawn (OverflowMenu.tsx), and the badge stays. */
    const menuHost = shellById('more-host');
    if (!menuHost) return;
    /* A host that takes no room of its own, so the badge is the bar's flex
       item the way it always was. */
    host = el('span', { id: 'app-issues-host', class: 'host-contents' });
    menuHost.before(host);
  }
  mount(host, createElement(AppIssues, { name: app?.name ?? '', problems }));
}

/**
 * The as-of chip, beside the issues badge: a development server started
 * `--as-of` another moment says so in the bar (AsOfChip.tsx). The offset
 * rides the App's payload only when it is not zero, which the server allows
 * only in development and tests, so a deployed App never draws it.
 */
function appAsOfChip() {
  const offset = inAppMode() ? (activeApp()?.ui.clockOffset ?? 0) : 0;
  let host = shellById('as-of-host');
  if (!host) {
    if (!offset) return;
    const menuHost = shellById('more-host');
    if (!menuHost) return;
    host = el('span', { id: 'as-of-host', class: 'host-contents' });
    menuHost.before(host);
  }
  mount(host, createElement(AsOfChip, { offset }));
}

/**
 * The assistant's door, beside the menu's host, where the App payload offers
 * this person one (appProjection.ts strips it otherwise). Its box is held
 * from the moment the bar is drawn, before React has painted the button
 * into it, so nothing in the bar moves when it arrives.
 */
function renderAssistant() {
  const app = inAppMode() ? activeApp() : null;
  let host = shellById('assistant-host');
  if (!app?.assistant) {
    if (host) {
      unmount(host);
      host.remove();
    }
    return;
  }
  if (!host) {
    const menuHost = shellById('more-host');
    if (!menuHost) return;
    host = el('span', { id: 'assistant-host', class: 'assistant-host' });
    host.style.cssText = 'display:inline-flex;min-width:32px';
    menuHost.before(host);
  }
  registerAskInPalette();
  mount(host, createElement(AssistantTrigger, { key: app.id, app: app.id, record: app.assistant.record === true }));
}

/**
 * The New menu (`ui.shell.new`), beside the menu's host and before the
 * assistant's door, where the App serves this reader any entry. The menu is
 * a chunk of its own (NewMenu.tsx), which draws nothing when none of the
 * entries is one this reader may use: no button that opens an empty menu.
 */
// Fetched only when a development server runs at another moment: a deployed App never draws it.
const ConfirmEmail = onDemand(() => import('./components/ConfirmEmail.js'), 'ConfirmEmail', { quiet: true });
const AsOfChip = onDemand(() => import('@mistriwork/kit/client/components/AsOfChip.js'), 'AsOfChip', { quiet: true });
const AppNewMenu = onDemand(() => import('./components/NewMenu.js'), 'AppNewMenu', { quiet: true });
/* Fetched only when an App enables `ui.pwa.offline` (or host PWA offline hooks are present). */
const OfflineSyncIndicator = onDemand(() => import('./components/OfflineSyncIndicator.js'), 'OfflineSyncIndicator', { quiet: true });

function pwaOfflineActive(app) {
  const pwa = app?.ui?.pwa;
  if (pwa && typeof pwa === 'object' && (pwa.offline?.reads === true || pwa.offline?.queue === true)) return true;
  const host = /** @type {{ __mistriPwaSetScope?: unknown; __mistriPwaPurge?: unknown; __mistriOfflineQueue?: unknown }} */ (globalThis);
  return (
    typeof host.__mistriPwaSetScope === 'function' || typeof host.__mistriPwaPurge === 'function' || Boolean(host.__mistriOfflineQueue)
  );
}

function renderOfflineSync() {
  const app = inAppMode() ? activeApp() : null;
  let host = shellById('offline-sync-host');
  if (!pwaOfflineActive(app)) {
    if (host) {
      unmount(host);
      host.remove();
    }
    return;
  }
  void import('./pwaOfflineBridge.js')
    .then((bridge) => bridge.startPwaOfflineBridge({ onSynced: () => void queryClient.invalidateQueries() }))
    .catch(() => {});
  if (!host) {
    const menuHost = shellById('more-host');
    if (!menuHost) return;
    host = el('span', { id: 'offline-sync-host', class: 'host-contents' });
    menuHost.before(host);
  }
  mount(host, createElement(OfflineSyncIndicator));
}
function renderNewMenu() {
  const app = inAppMode() ? activeApp() : null;
  let host = shellById('new-menu-host');
  if (!app?.ui.shell?.new?.length) {
    if (host) {
      unmount(host);
      host.remove();
    }
    return;
  }
  if (!host) {
    const menuHost = shellById('more-host');
    if (!menuHost) return;
    host = el('span', { id: 'new-menu-host', class: 'host-contents' });
    (shellById('assistant-host') ?? menuHost).before(host);
  }
  mount(host, createElement(AppNewMenu, { key: app.id, app }));
}

/**
 * The App's choices (`choose`: the site this person works at), first among the bar's keys, where the App declares
 * any. Each control draws nothing until there is a signed-in reader to keep a pick for (ChoiceControl.tsx), and below
 * the width the bar holds it, it leaves the bar for the account menu (ChoiceControl.css).
 */
function renderChoices() {
  const app = inAppMode() ? activeApp() : null;
  let host = shellById('choice-host');
  const names = Object.keys(app?.choose ?? {});
  if (!app || !names.length) {
    if (host) {
      unmount(host);
      host.remove();
    }
    return;
  }
  if (!host) {
    const menuHost = shellById('more-host');
    if (!menuHost) return;
    host = el('span', { id: 'choice-host', class: 'host-contents choice-host' });
    (shellById('new-menu-host') ?? shellById('assistant-host') ?? menuHost).before(host);
  }
  mount(
    host,
    createElement(
      Fragment,
      null,
      names.map((name) => createElement(ChoiceControl, { key: `${app.id}:${name}`, app: app.id, name, choice: app.choose[name] })),
    ),
  );
}

/**
 * The browser tab names the room, then the App: "Purchase orders · Inventory".
 * One title for every room ("Inventory — tablewalk") left ten tabs of one App
 * indistinguishable, and put the tool's name where the App's reader looks for
 * theirs. Every room has one level-one heading (docs/design.md, Access) — the
 * list's, the record's, the dashboard's — so the room is read off it as it is drawn,
 * rather than each room remembering to say it. The Workbench and the database
 * browser keep their own title; a sign-in, a landing and a public form set
 * theirs and are left alone.
 */
/** @type {HTMLElement | null} */
let roomTitleTarget = null;
/** @type {MutationObserver | null} */
let roomTitleObserver = null;
function syncRoomTitle() {
  const app = activeApp();
  if (!app || !inAppMode() || shellBody().matches('.signed-out, .landing-mode, .public-form-mode')) return;
  if (shellRoot().hasAttribute('data-seo-title')) return;
  /* A record whose name is edited in place heads its page with the editor, a level-one heading named by the record
     (PageHead.tsx), not an h1: read by its name, never by the Edit button's text inside it. */
  const heading = shellQuery('#content :is(h1, [role="heading"][aria-level="1"])');
  const room = (heading?.getAttribute('aria-label') ?? heading?.textContent)?.replace(/\s+/g, ' ').trim();
  setTabTitle(room && room !== app.name ? `${room} · ${app.name}` : app.name);
}
function watchRoomTitle() {
  syncRoomTitle();
  const content = $('content');
  if (!content || roomTitleTarget === content) return;
  roomTitleObserver?.disconnect();
  roomTitleTarget = content;
  let queued = false;
  roomTitleObserver = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      syncRoomTitle();
    });
  });
  roomTitleObserver.observe(content, { childList: true, subtree: true, characterData: true });
}

/**
 * The bar's App parts, each brand pass, once the kit has named the tab: the
 * App's mark, the room's title over the tab's, the issues badge, the New menu
 * and the assistant's door.
 */
export function brandChrome() {
  const app = activeApp();
  applyBrandLogo(
    shellQuery('.brand-mark'),
    inAppMode()
      ? (/** @type {import('./appTheme.js').RecordTheme | undefined} */ (app?.ui.theme)?.branding?.mark ?? app?.ui.logo)
      : undefined,
    inAppMode() ? app?.name : undefined,
  );
  watchRoomTitle();
  appIssuesBadge();
  appAsOfChip();
  renderOfflineSync();
  renderChoices();
  renderNewMenu();
  renderAssistant();
  /* The New menu's host is made beside the bar's keys, which may stand in the sidebar's foot: dock it again. */
  if (shellBody().classList.contains('app-sidebar-shell')) dockBar(true);
}

/** The App's colours ride the same switch as its chrome (appTheme.js). */
export function dressChrome() {
  applyAppTheme(inAppMode());
}

/* An App's settings records (a company profile): its one row each, opened
   from the reader's settings rather than from a list (appSettings.ts). */
export function appSettingsCommands() {
  return inAppMode() ? settingsEntries(activeApp()) : [];
}

/* Changes other people make (liveSync.ts), in an App a person is signed in to or may read, never in the Workbench:
   a part of its own, fetched here and idle on a server that has it off. Deferred past initial startup so the
   SSE stream and its initial DB snapshot never compete with first-paint page data. */
let liveModule;
/** @type {(() => void) | undefined} */
let stopWaitingForLive;
let liveGeneration = 0;
function stopLiveChanges() {
  liveGeneration += 1;
  stopWaitingForLive?.();
  stopWaitingForLive = undefined;
  liveModule?.stopLiveSync();
}
function followChanges() {
  liveGeneration += 1;
  stopWaitingForLive?.();
  stopWaitingForLive = undefined;
  if (inAppMode() && !isPublicVisitor()) {
    const gen = liveGeneration;
    const start = () => {
      stopWaitingForLive = undefined;
      if (gen !== liveGeneration || !inAppMode() || isPublicVisitor()) return;
      void import('./liveSync.js').then(
        (live) => {
          liveModule = live;
          if (gen !== liveGeneration || !inAppMode() || isPublicVisitor()) return;
          live.startLiveSync({ connection: () => state.activeConnection, tenant: tenant !== null });
        },
        unloaded(say('liveSync')),
      );
    };
    if (shellRoot().hasAttribute('data-starting')) stopWaitingForLive = whenStartupReady(start);
    else start();
  } else liveModule?.stopLiveSync();
}

/* A chunk loaded by hand that did not arrive (a deploy replaced it, the
   network dropped) says so as onDemand.tsx does, rather than leaving an
   unhandled rejection and a page that silently stopped following changes.
   Only the load is caught: a throw inside the part is the part's own. */
const unloaded = (part) => (error) => {
  console.error(`The ${part} chunk did not load.`, error);
  sayUnavailable();
};

/* Only when the server says it watches the App's source; the module and
   its overlay are a chunk of their own, which no first page fetches. */
export function followSaves(reload) {
  followChanges();
  if (!appFollowsSaves()) return;
  void import('./appLive.js').then(
    ({ followAppSaves }) => followAppSaves({ connection: () => state.activeConnection, reload, problem: appLoadProblem }),
    unloaded(say('appSourceWatcher')),
  );
}

export { initHelp, loadSavedFilters };
