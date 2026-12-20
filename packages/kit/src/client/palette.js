/**
 * Cmd+K: go anywhere by typing its name.
 *
 * The sidebar is a fine way to browse eleven tables and a poor way to reach
 * one of sixty-six. Past a screenful, finding a table means scrolling a list
 * you already know the answer in — you know it is called `purchase_order_line`
 * and the interface still makes you look for it.
 *
 * So this is the keyboard route to everything nameable: tables, views, saved
 * filters, and the connections themselves (the Workbench adds what is its
 * own through `addPaletteSource`). One list, ranked, because having
 * to know which *kind* of thing you are looking for before you can search for
 * it defeats the purpose.
 *
 * Matching is subsequence-based rather than substring: `pol` finds
 * `purchase_order_line`, which is how anyone who knows the schema would type
 * it. Exact and prefix matches still win, so typing a full name never ranks
 * it below something that merely contains the same letters.
 */
import { createElement } from 'react';
import { TABLET_QUERY } from '@mistriwork/ui';
import { message, subscribeMessages } from './messages.js';
import { $, currentEntry, el, findTable, go, openRecord, pageView, primaryKey, state, subscribeWalk, tableView, svgEl } from './core.js';
import { allSavedFilters } from './views.js';
import { historyFor } from './history.js';
import { detailOf, menuItems, menuMode } from './menu.js';
import { mount, unmount } from './components/mount.js';
import { surfaceOf } from './surfaces.js';
import { shell } from './shellMode.js';
import { appListQuery } from './components/appListModel.js';
import { appMenu, appRooms, isListRoom, recordTabs, roomPageId } from './components/appRooms.js';
import { navigationPaths } from './components/navigationTree.js';
import { plural } from './locale.js';
import { say } from './copy/shell/palette.js';
import { noteVisit } from './paletteRecents.js';
import { shown } from './addressMount.js';
import { addHostListener, navPush, portalRoot, shellBody, shellById, shellQuery } from './shellHost.js';

/**
 * What a shell adds to the palette beyond the kit's own: places among the
 * tables and queries, and databases after the actions. The Workbench names its
 * saved SQL and its connections (workbench.js); an App names none, since its
 * rooms are the kit's to list.
 * @type {{ places: Array<() => PaletteItem[]>, databases: Array<() => PaletteItem[]> }}
 */
const sources = { places: [], databases: [] };

/** @typedef {{ kind: string, label: string, search: string, detail?: string, icon?: string, room?: string, run: () => unknown }} PaletteItem */
/** @typedef {(query: string, signal: AbortSignal) => Promise<PaletteItem[]>} PaletteRecordSearchProvider */

/** @type {PaletteRecordSearchProvider[]} */
const recordSearchProviders = [];

/**
 * @param {'places' | 'databases'} where @param {() => PaletteItem[]} source
 * @public the database browser's (scripts/boundary/entries.json, "host")
 */
export function addPaletteSource(where, source) {
  sources[where].push(source);
}

/**
 * Register a live cross-table record search provider for Workbench `Cmd+K`.
 * Returns an unsubscribe function so hosts can tear down or swap providers cleanly.
 * @param {PaletteRecordSearchProvider} fn
 * @returns {() => void}
 * @public the database browser's (scripts/boundary/entries.json, "host")
 */
export function registerPaletteRecordSearch(fn) {
  if (!recordSearchProviders.includes(fn)) recordSearchProviders.push(fn);
  return () => {
    const at = recordSearchProviders.indexOf(fn);
    if (at >= 0) recordSearchProviders.splice(at, 1);
  };
}

/**
 * Snapshot of currently registered Workbench palette record search providers.
 * @returns {PaletteRecordSearchProvider[]}
 */
export function paletteRecordSearchProviders() {
  return [...recordSearchProviders];
}

/** Everything the palette can take you to, before filtering. */
export function entries() {
  const items = [];
  const workbench = menuMode() === 'workbench';

  /* The App's rooms under the menu's words and the groups around them, then
     the one nav does not list — the home of an App without nav. */
  const app = workbench ? null : shell().app();
  const menu = app ? navigationPaths(appMenu(app)) : [];
  const rest = app ? appRooms(app).filter((room) => !menu.some(({ entry }) => entry.id === room.id)) : [];
  for (const { entry, groups } of [...menu, ...rest.map((entry) => ({ entry, groups: [] }))]) {
    if (entry.error) continue;
    items.push({
      kind: 'page',
      label: entry.label,
      search: `${entry.label} ${groups.join(' ')}`,
      detail: groups.length ? groups.join(' / ') : undefined,
      /* The room's own mark, and its key, which the Recent group finds it by (paletteRecents.ts). */
      icon: entry.icon,
      room: entry.id,
      run: () =>
        go(
          isListRoom(entry)
            ? { ...tableView(entry.table, appListQuery(entry)), view: entry.id }
            : pageView(/** @type {string} */ (roomPageId(entry)), undefined, undefined, entry.label),
          'reset',
        ),
    });
  }

  /* A record's tab page has no address without a record, so it is a place to go only while one is open: "Map — Acme Corp",
     never a top-level entry. Every list's record page for the table draws the tab, so the open record's table is the key. */
  const here = app ? currentEntry() : undefined;
  if (app && here?.key && here.table) {
    const name = here.label ? String(here.label) : '';
    for (const tab of recordTabs(app, here.table)) {
      items.push({
        kind: 'page',
        label: name ? say('recordTab', { tab: tab.label, record: name }) : tab.label,
        search: `${tab.label} ${name}`.trim(),
        icon: tab.icon,
        run: () => go({ ...here, tab: tab.page.record.tab }),
      });
    }
  }

  for (const table of workbench ? (state.schema?.tables ?? []) : []) {
    items.push({
      kind: table.isView ? 'view' : 'table',
      label: table.name,
      // The id only adds anything when it differs — a qualified name like
      // `app.invoice`. Repeating the name doubles its length for no gain and
      // lets a match run across the join between the two copies.
      search: table.id === table.name ? table.name : `${table.name} ${table.id}`,
      detail: say('common.columns2', { count: table.columns.length }),
      run: () => go(tableView(table.id), 'reset'),
    });
  }

  for (const filter of workbench ? allSavedFilters() : []) {
    // A saved filter is only reachable if its table still is.
    if (!findTable(filter.table)) continue;
    items.push({
      kind: 'filter',
      label: filter.name,
      search: `${filter.name} ${filter.table} ${filter.query}`,
      detail: filter.table,
      run: () => go(tableView(filter.table, filter.query), 'reset'),
    });
  }

  /* Recent queries, alongside everything else.

     A query you ran ten minutes ago is a place you were, in exactly the sense
     a table is — and searching for it by the words you typed is how you would
     look for it anyway. Bounded to the most recent handful so the list stays
     a shortlist rather than becoming a log. */
  for (const entry of workbench ? historyFor().slice(0, 12) : []) {
    const table = entry.q.split(/\s+/)[0];
    if (!findTable(table) && !state.schema?.tables.some((t) => t.name === table)) continue;
    items.push({
      kind: 'recent',
      label: entry.q,
      search: entry.q,
      run: () => go(tableView(findTable(table) ? table : state.schema.tables.find((t) => t.name === table).id, entry.q), 'reset'),
    });
  }

  /* The Workbench's own places, alongside everything else: its saved SQL (workbench.js). */
  for (const source of sources.places) items.push(...source());

  /* The overflow menu's actions, searchable. Registered in one place and
     offered in two, so nothing can be in the menu and missing from here. */
  for (const action of menuItems()) {
    items.push({
      /* A page is a page, not an "action": a row labelled ACTION beside three
         labelled TABLE told the reader nothing about what they were about to
         open. The registrant says so (`setMenuGroup`'s kind) — the group's
         display name is said in the reader's language and is no key. */
      kind: action.kind ?? 'action',
      label: action.label.replace(/…$/, ''),
      search: `${action.label} ${detailOf(action) ?? ''}`.trim(),
      detail: detailOf(action),
      ...(action.icon ? { icon: action.icon } : {}),
      run: () => action.onSelect(),
    });
  }

  /* And its other databases, after the actions: a switch is the furthest a pick can take you. */
  for (const source of sources.databases) items.push(...source());

  return items;
}

/**
 * Open a live search hit via the App's canonical address router, falling back
 * to `openRecord` (when the table metadata is loaded) or shell-hosted push
 * navigation for custom paths.
 * @param {{ path: string, resource: string, key: string, label: string }} item
 */
function openSearchPath(item) {
  const appId = /** @type {{ id?: string } | null} */ (shell().app())?.id ?? state.activeConnection;
  const fullPath =
    item.path?.startsWith('/') && appId && !item.path.startsWith(`/${encodeURIComponent(appId)}/`)
      ? `/${encodeURIComponent(appId)}${item.path}`
      : item.path;
  if (fullPath?.startsWith('/') && shell().addresses?.stackFrom) {
    const parsed = shell().addresses.stackFrom(fullPath);
    if (parsed?.stack?.length) {
      go(parsed.stack[parsed.stack.length - 1], 'reset');
      return;
    }
  }
  const table = findTable(item.resource);
  const pk = table ? primaryKey(table) : [];
  if (table && pk.length && item.key) {
    const keyObj =
      pk.length === 1
        ? { [pk[0]]: item.key }
        : Object.fromEntries(
            item.key.split(',').flatMap((part) => {
              const eq = part.indexOf('=');
              return eq > 0 ? [[part.slice(0, eq), part.slice(eq + 1)]] : [];
            }),
          );
    if (pk.every((col) => keyObj[col] !== undefined)) {
      void openRecord(table.id, keyObj, item.label);
      return;
    }
  }
  if (fullPath?.startsWith('/')) navPush(shown(fullPath));
}

let host = null;
let returnFocus = null;
/** @type {Promise<void> | null} */
let opening = null;

/**
 * The surface is `components/Palette.tsx`, a part loaded on demand (app.js);
 * this is its one host on the body. The host waits for the part, so the box
 * is put on the page whole and takes the focus as it lands, the way the
 * connection manager's panel does (connmanager.js).
 */
export function openPalette(prefill = '') {
  if (host || opening) return opening ?? undefined;
  const surface = /** @type {import('react').ComponentType<any> & { ready?: () => Promise<void> }} */ (surfaceOf('palette'));
  const opener = document.activeElement;
  opening = Promise.resolve(surface.ready?.()).then(
    () => {
      opening = null;
      if (host) return;
      show(surface, prefill, opener);
    },
    () => {
      opening = null;
    },
  );
  return opening;
}

function show(surface, prefill, opener) {
  returnFocus = opener;
  host = document.createElement('div');
  host.className = 'palette-host';
  portalRoot().append(host);
  mount(
    host,
    createElement(surface, {
      prefill,
      onClose: closePalette,
      onOpenPath: openSearchPath,
      searchingLabel: say('searchingRecords'),
    }),
  );
}

function closePalette() {
  if (!host) return;
  unmount(host);
  host.remove();
  host = null;
  if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus({ preventScroll: true });
  returnFocus = null;
}

/**
 * Bind Cmd+K / Ctrl+K.
 *
 * Bound on the document with capture so it works from anywhere including the
 * query bar, which is where the hands usually are.
 */
export function initPalette() {
  /* Where an App's reader has been, for the palette's Recent group: noted on every tick of the walk, in memory only. */
  subscribeWalk(() => {
    if (shell().inApp()) noteVisit(currentEntry());
  });
  addHostListener(
    document,
    'keydown',
    (e) => {
      if (e.key !== 'k' || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      openPalette();
    },
    true,
  );
}

/* ---------- the sidebar toggle ---------- */

const SIDEBAR_KEY = 'mistri.sidebar-hidden';

/**
 * Hide the table list.
 *
 * Worth having once the palette exists: with Cmd+K reaching every table by
 * name, the sidebar stops being the only way in and becomes 232 pixels that
 * a wide record could use instead. The state is remembered, because a
 * preference about screen space that resets on reload is not a preference.
 */
export function initSidebarToggle() {
  let desktopHidden = false;
  try {
    desktopHidden = window.localStorage?.getItem(SIDEBAR_KEY) === '1';
  } catch {
    /* Storage is optional. */
  }
  const compact = window.matchMedia('(max-width: 600px)');
  const sidebar = shellQuery('.sidebar');
  let appMode = shellBody().classList.contains('app-mode');
  let compactOpen = false;
  const narrowWorkbench = () => compact.matches && !appMode;
  /* On a tablet an App's menu stands folded to its icon rail (docs/design.md, Mobile): the room keeps the width, and
     the rail's names come on hover and focus. Opening it there is for the visit, never remembered: the desk's
     preference is the one stored, and a tablet's window must not overwrite it. */
  const tablet = window.matchMedia(TABLET_QUERY);
  let tabletOpen = false;
  const tabletRail = () => tablet.matches && appMode && shellBody().classList.contains('app-nav-rail');

  const remember = (next) => {
    try {
      window.localStorage?.setItem(SIDEBAR_KEY, next ? '1' : '0');
    } catch {
      /* Private browsing. The toggle still works for this session. */
    }
  };

  /* Two buttons, because a control that hides its own container cannot also
     be the way to bring it back. The collapse button lives in the sidebar,
     next to the filter field and directly above the list it hides; the reveal
     button appears at the left edge where the sidebar was, which is where the
     hand goes looking for it. */
  /* Drawn rather than typed, for the same reason the home crumb is: `«` and
     `»` are guillemets, which every platform sets at a different weight and
     several set as punctuation too small to be a target. And they were
     `--ink-subtle` — a mid-grey at half alpha, which is a token for a rule
     between things, not for a control somebody is meant to find. */
  const chevrons = (facing) =>
    svgEl(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: '15',
        height: '15',
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.6',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      },
      facing === 'left'
        ? [svgEl('path', { d: 'M9.5 4L5.5 8l4 4' }), svgEl('path', { d: 'M13 4L9 8l4 4' })]
        : [svgEl('path', { d: 'M6.5 4l4 4-4 4' }), svgEl('path', { d: 'M3 4l4 4-4 4' })],
    );

  /* The toggle in a bar: the window with its side column, which says what it folds without a direction to keep. */
  const panel = () =>
    svgEl(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: '16',
        height: '16',
        'aria-hidden': 'true',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.3',
        'stroke-linejoin': 'round',
      },
      [svgEl('rect', { x: '2', y: '3', width: '12', height: '10', rx: '1.5' }), svgEl('path', { d: 'M6 3v10' })],
    );

  const collapse = el(
    'button',
    {
      type: 'button',
      class: 'sidebar-collapse',
      'aria-label': say('hideTheTableList'),
      'aria-controls': 'table-list',
      title: say('hideTheTableListB'),
      /* A toggle: in the icon rail the sidebar stays on screen folded, and this
       button, still in it, is the way back. */
      onclick: () => apply(!shellBody().classList.contains('sidebar-hidden')),
    },
    chevrons('left'),
  );

  const reveal = el(
    'button',
    {
      type: 'button',
      class: 'sidebar-reveal',
      'aria-label': say('showTheTableList'),
      'aria-controls': 'table-list',
      title: say('showTheTableListB'),
      onclick: () => apply(false),
    },
    [chevrons('right'), el('span', { class: 'sidebar-reveal-label' }, [say('common.tables2')])],
  );

  let shellFoldOverride = null;

  function renderToggle() {
    const foldedByShell = appMode && shellBody().classList.contains('app-shell-folded');
    const desktopState = foldedByShell ? (shellFoldOverride ?? true) : desktopHidden;
    const next = narrowWorkbench() ? !compactOpen : tabletRail() ? !tabletOpen : desktopState;
    shellBody().classList.toggle('sidebar-hidden', next);
    const inApp = shellBody().classList.contains('app-mode');
    const wasFocused = document.activeElement === collapse;
    /* Where an App's shell stands a bar over the room (`app-sidebar-shell`, the pane's bar), the toggle is that
       bar's first key, before the words that say where the reader is: the menu's foot is then the workspace alone.
       The bar is the App's to make, so it is found by its id and the foot stands in until it is there. */
    const paneBar = inApp && shellBody().classList.contains('app-sidebar-shell') ? shellById('pane-bar') : null;
    const destination = paneBar ?? (inApp ? footer : row);
    if (collapse.parentElement !== destination) {
      if (paneBar) paneBar.prepend(collapse);
      else destination.append(collapse);
    }
    footer.hidden = !footer.childElementCount;
    /* The icon rail (an App's `ui.shell.rail`) folds the sidebar instead of
       hiding it, so the collapse button stays in it and, folded, is the way
       back: it takes the reveal's words and direction. */
    const rail = shellBody().classList.contains('app-nav-rail');
    const back = next && rail;
    /* An App's button is named by what it folds, the menu, and its name starts with the word it shows
       ("Collapse"; WCAG 2.5.3, label in name). Made of the words the catalog has, "Collapse menu" / "Contraer menú",
       so no language pays for two more. The Workbench's hides its table list and shows no word. */
    const menuWord = message('navigation.menu').toLocaleLowerCase();
    const appName = `${back ? message('navigation.expand') : message('navigation.collapse')} ${menuWord}`;
    collapse.setAttribute('aria-label', inApp ? appName : back ? say('showTheTableList') : say('hideTheTableList'));
    collapse.title = inApp ? `${appName} (⌘B)` : back ? say('showTheTableListB') : say('hideTheTableListB');
    reveal.setAttribute('aria-label', inApp ? `${message('navigation.expand')} ${menuWord}` : say('showTheTableList'));
    collapse.replaceChildren(
      paneBar ? panel() : chevrons(back ? 'right' : 'left'),
      ...(inApp && !paneBar ? [el('span', { class: 'sidebar-collapse-label' }, [message('navigation.collapse')])] : []),
    );
    collapse.setAttribute('aria-expanded', String(!next));
    reveal.setAttribute('aria-expanded', String(!next));
    // Focus follows the control that survives, so the keyboard is never left
    // on a button that has just been hidden. In the rail only the filter
    // field goes; the menu's own buttons stay where they are.
    const survivor = next && !rail ? reveal : collapse;
    if (wasFocused) survivor.focus({ preventScroll: true });
    const active = document.activeElement;
    const lost = active === reveal || (next && sidebar.contains(active) && (!rail || active === filter));
    if (lost && active !== survivor) survivor.focus({ preventScroll: true });
    // The menu shows its entries' names on hover only while folded to the rail.
    document.dispatchEvent(new Event('mistri:sidebar-fold'));
  }

  function apply(next) {
    if (narrowWorkbench()) compactOpen = !next;
    else if (tabletRail()) tabletOpen = !next;
    else if (appMode && shellBody().classList.contains('app-shell-folded')) shellFoldOverride = next;
    else {
      desktopHidden = next;
      remember(next);
    }
    renderToggle();
  }

  /* Sharing the filter field's row rather than taking one of its own: the
     sidebar's vertical space is the list, and a button on a line by itself
     would cost a table's worth of it. */
  const filter = $('table-filter');
  const row = el('div', { class: 'sidebar-filter-row' });
  filter.replaceWith(row);
  row.append(filter, collapse);
  // Outside the scrolling menu: the App's control remains reachable even
  // when its navigation is taller than the viewport.
  const footer = el('div', { class: 'sidebar-footer' });
  sidebar.append(footer);
  shellQuery('.layout')?.prepend(reveal);

  subscribeMessages(renderToggle);
  /* The App's shell made or took away the bar over the room (sidebarShell.js): the toggle is drawn for where it now stands. */
  addHostListener(document, 'mistri:pane-bar', renderToggle);
  renderToggle();
  compact.addEventListener('change', () => {
    compactOpen = false;
    renderToggle();
  });
  tablet.addEventListener('change', () => {
    tabletOpen = false;
    renderToggle();
  });
  // App/Workbench switches reuse the shell. Responsive disclosure state is
  // temporary and must never replace the user's desktop sidebar preference.
  // An App that asks for the rail (app.js sets `app-nav-rail`) changes what
  // the collapse button says while folded, so that switch re-renders it too.
  let railMode = shellBody().classList.contains('app-nav-rail');
  let barMode = shellBody().classList.contains('app-sidebar-shell');
  let shellFolded = shellBody().classList.contains('app-shell-folded');
  new MutationObserver(() => {
    const next = shellBody().classList.contains('app-mode');
    const nextRail = shellBody().classList.contains('app-nav-rail');
    const nextBar = shellBody().classList.contains('app-sidebar-shell');
    const nextFolded = shellBody().classList.contains('app-shell-folded');
    if (next === appMode && nextRail === railMode && nextBar === barMode && nextFolded === shellFolded) return;
    if (next !== appMode) compactOpen = tabletOpen = false;
    if (nextFolded !== shellFolded) shellFoldOverride = null;
    appMode = next;
    railMode = nextRail;
    barMode = nextBar;
    shellFolded = nextFolded;
    renderToggle();
  }).observe(shellBody(), { attributes: true, attributeFilter: ['class'] });
  sidebar.addEventListener('click', (event) => {
    if (narrowWorkbench() && event.target instanceof Element && event.target.closest('button[data-table]')) apply(true);
  });
  sidebar.addEventListener('keydown', (event) => {
    if (!(event instanceof KeyboardEvent)) return;
    if (event.key === 'Escape' && narrowWorkbench() && compactOpen && !event.defaultPrevented) {
      if (event.target === filter && filter.value) return;
      event.preventDefault();
      event.stopPropagation();
      apply(true);
    }
  });

  addHostListener(
    document,
    'keydown',
    (e) => {
      if (e.key !== 'b' || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      apply(!shellBody().classList.contains('sidebar-hidden'));
    },
    true,
  );
}
