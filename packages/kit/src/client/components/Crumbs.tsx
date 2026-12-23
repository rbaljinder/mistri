/**
 * The trail.
 *
 * It starts at the schema, and says so: a link opened deep — which is how
 * most links are opened — must offer a way back to the landing, and the
 * wordmark is not where anybody looks for one. A house rather than the
 * word, because the one thing in the trail that is not a step should not
 * look like one. Then one crumb per entry of the walk, the last of them
 * the current room; and at the end, the walk's own Back — up the trail,
 * not to whatever was looked at last, because a trail arrived at by
 * pasted link has crumbs and no browser history behind it.
 */
import { crumbNoteRef, crumbToolsRef, usePaneSteps } from './crumbSlot.js';
import { Fragment, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { backTo, findTable } from '../core.js';
import { shell } from '../shellMode.js';
import { shellById } from '../shellHost.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { headingOf, recordNoun } from '@mistriwork/engine/shared/appNoun.js';
import { appCrumbLabel, appListFor, splitOf } from './appListModel.js';
import { dashboardAt, formAt } from './appRooms.js';
import { useWalk, type WalkEntry } from './walk.js';
import { say } from '../copy/shell/components/Crumbs.js';
import { Icon } from './Icon.js';
import { useMessageLanguage } from './useMessageLanguage.js';

function declaredNoun(tableId: string): string | undefined {
  const noun = shell().app()?.resources[tableId]?.noun;
  return noun ? headingOf(recordNoun(noun, tableId)) : undefined;
}

/** What a crumb is called: the app's word for a list, a record's name, a page's. */
function nameOf(entry: WalkEntry): string {
  if (entry.kind === 'page' && !entry.table && entry.pageId) {
    const app = shell().app();
    const dashboard = app && dashboardAt(app, entry.pageId);
    if (dashboard) return dashboard.label;
    const form = app && formAt(app, entry.pageId);
    if (form) return form.label;
  }
  if (entry.kind === 'table' || entry.kind === 'breakdown') {
    const app =
      shell().inApp() && entry.kind === 'table'
        ? appCrumbLabel({ table: entry.table ?? '', query: entry.query ?? '', view: entry.view })
        : null;
    return app ?? entry.query ?? '';
  }
  return (
    entry.label ??
    (entry.table && shell().inApp() ? (declaredNoun(entry.table) ?? humanName(entry.table)) : entry.table) ??
    entry.pageId ??
    '…'
  );
}

/** What a step calls its table: the App's word for it, or the table's own name in the browser. */
function tableWordOf({ table, view }: WalkEntry): string {
  if (!table || !shell().inApp()) return table ?? '';
  return (
    appCrumbLabel({ table, query: '', view }) ||
    declaredNoun(table) ||
    humanName((findTable(table) as { name?: string } | undefined)?.name ?? table) ||
    table
  );
}

/** Whether a step names a record, and so its table before it when the trail starts there. */
const namesRecord = (entry: WalkEntry): boolean => (entry.kind === 'row' || entry.kind === 'page') && entry.label != null && !!entry.table;

/* A split's selected record is its list's selection: the list and the row
   beside it are one room, and one crumb. Drawn as two, the trail read "Inbox
   › Inbox" and offered a Back to the very list on screen. */
function splitSelection(stack: WalkEntry[]): boolean {
  const top = stack.at(-1);
  const list = stack.at(-2);
  if (!shell().inApp() || top?.kind !== 'row' || list?.kind !== 'table' || !list.table || list.table !== top.table) return false;
  return splitOf(appListFor(list.table, list.query, top.view ?? list.view)) !== undefined;
}

/* A room keeps its place in the address, and a place it pushes (a list
   chosen in the Pick walk) is a step Back returns from — but it is still the
   one room, so it is one crumb: the trail read "Pick walk › Pick walk". Of a
   run of steps in the same room, only the newest is drawn. */
const sameRoom = (entry: WalkEntry, next: WalkEntry | undefined): boolean =>
  Boolean(
    next && entry.kind === 'page' && next.kind === 'page' && !entry.table && !next.table && entry.pageId && entry.pageId === next.pageId,
  );

/* The home crumb is the schema in the browser and the App's home in an App,
   where a reader was told "Schema" for the App's own front room. */
function homeWords(): { title: string; 'aria-label': string } {
  const name = shell().inApp() ? (shell().app() as { name?: string } | null)?.name : undefined;
  if (shell().inApp()) {
    const said = name ? say('appHome', { app: name }) : say('home');
    return { title: said, 'aria-label': said };
  }
  return { title: say('theSchemaYourWork'), 'aria-label': say('common.schema') };
}

/* What the App asks of its trail (`ui.shell.breadcrumbs`). By default a room reached straight from the menu names
   itself in its own heading row, with no bar over it, and the trail, once there is one, starts at the first room:
   a bar that only said "home › Leads" over a list called Leads was chrome, and the house a second way home beside
   the menu. The Workbench keeps the whole trail; its first crumb is the schema, which nothing else offers. */
function trailSetting(): { top: boolean; home: boolean } | false {
  if (!shell().inApp()) return { top: true, home: true };
  const said = shell().app()?.ui?.shell?.breadcrumbs;
  if (said === false) return false;
  if (said === true) return { top: true, home: true };
  return { top: said?.top ?? false, home: said?.home ?? false };
}

function bareAt(entry: WalkEntry | undefined): boolean {
  if (!entry || entry.kind !== 'page' || entry.table || !entry.pageId) return false;
  const app = shell().app();
  return (app && (dashboardAt(app, entry.pageId) as { layout?: string } | undefined)?.layout) === 'bare';
}

// Indices stay the walk's own: only the selected row is left off the end.
const trailOf = (walked: WalkEntry[]): WalkEntry[] => (splitSelection(walked) ? walked.slice(0, -1) : walked);

/**
 * Whether the bar is drawn over this walk. Read from the walk itself, in the same render that draws the room, so a
 * list knows on its first paint whether its title goes in the bar or in its own heading row (crumbSlot.ts): decided
 * any later, the heading moved after the paint and every row under it jumped. A room is deeper than the menu once
 * the walk has a second step, or when it is a record however it was reached (a link straight to one).
 */
export function crumbBarShown(walked: WalkEntry[]): boolean {
  const setting = trailSetting();
  if (!setting) return false;
  /* A bare page owns the window, and the bar is part of the frame it takes out of the flow (features.css hides the
     sidebar and top bar, not this). Drawn over it, the sticky bar sat on top of the page's own controls and took their
     clicks once the walk had a second step — a param set with `push` — so the page's own layout decides, whatever the
     setting or the history. */
  if (bareAt(walked.at(-1))) return false;
  if (setting.top) return true;
  const stack = trailOf(walked);
  const top = stack.at(-1);
  return stack.length > 1 || top?.kind === 'row' || (top?.kind === 'page' && top.key != null);
}

/**
 * Where the pane's bar holds the trail, or null where the trail is a bar of the room's own. A sidebar shell's pane has
 * a bar that already says "Leasing / Leases" (mistri's sidebarShell.js): a second one straight under it, saying
 * "Leases" again a few pixels in, cost every record a row for a word it had just read. The steps stand in the first,
 * where that word was, and the room heads itself, its verbs on its title's line. An App that asked for the whole trail
 * (`shell.breadcrumbs`) keeps the room's own bar.
 */
export function useTrailPane(): HTMLElement | null {
  const pane = usePaneSteps();
  return shell().inApp() && !shell().app()?.ui?.shell?.breadcrumbs ? pane : null;
}

export function Crumbs({ onHome }: { onHome: () => void }) {
  const pane = useTrailPane();
  const walked = useWalk();
  /* Said again when a visitor's language arrives with the App. */
  useMessageLanguage();
  const stack = trailOf(walked);
  const setting = trailSetting();
  const home = Boolean(setting && setting.home);
  const previous = stack.length > 1 ? stack[stack.length - 2] : null;
  /* An App's record page names itself in its heading straight below, so the trail ends at the list it came from, which
     stays a link: the name stands once, as the title, and not again as the last crumb beside it. The Workbench's record
     has no such heading, and keeps its crumb. */
  const top = stack[stack.length - 1];
  const trail =
    (shell().publicVisitor() || shell().inApp()) && stack.length > 1 && top && (top.kind === 'row' || top.kind === 'page') && top.table
      ? stack.slice(0, -1)
      : stack;
  // Each crumb keeps its index in the walk, which is where it goes back to.
  const shown = trail.map((entry, index) => ({ entry, index })).filter(({ entry, index }) => !sameRoom(entry, trail[index + 1]));
  /* The first step takes the room's place in the pane's trail, which keeps the menu's group before it. */
  const opening = shown[0]?.entry;
  const start = pane && (opening ? (namesRecord(opening) ? tableWordOf(opening) : nameOf(opening)) : '');
  useLayoutEffect(() => {
    const bar = start === null ? null : shellById('pane-bar');
    if (!bar) return;
    const tell = (step?: string) => {
      if (step === undefined) delete bar.dataset.step;
      else bar.dataset.step = step;
      document.dispatchEvent(new Event('mistri:pane-step'));
    };
    tell(start!);
    return () => tell();
  }, [start]);
  const separator = pane ? '/' : '›';
  const nav = (
    <nav className={pane ? 'pane-crumbs' : 'crumbs'} aria-label={say('trail')}>
      {home && (
        <button type="button" className="crumb-home" {...homeWords()} onClick={onHome}>
          <svg
            viewBox="0 0 16 16"
            width="17"
            height="17"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M2 7.2 8 2.4l6 4.8" />
            <path d="M3.4 6.6V13a.6.6 0 0 0 .6.6h8a.6.6 0 0 0 .6-.6V6.6" />
          </svg>
        </button>
      )}
      {shown.map(({ entry, index: i }, n) => {
        const last = i === stack.length - 1;
        /* Where the step stands in what is drawn, for the stylesheet: a short bar cuts the middle steps first and keeps
           the first, where the trail began, and the last, where the reader is. */
        const place = n === 0 ? 'first' : n === shown.length - 1 ? 'last' : 'middle';
        /* Without the house the first step stands at the start of the bar, with nothing before it to separate. */
        const first = n === 0 && !home;
        /* A row crumb names its table when the walk has changed table —
           which is exactly what following a foreign key does. A page crumb
           is a record crumb drawn as a page, on the same rule. */
        const previousTable = i > 0 ? stack[i - 1].table : null;
        /* A dashboard's or a form's page crumb has no table, and `undefined` is not the first crumb's `null`: without
           the table itself the trail drew an empty step before the title. */
        const showsTable = namesRecord(entry) && entry.table !== previousTable;
        /* In an App the table is its own step of the trail, said in the resource's label ("Properties"), with the
           separator every step has; the Workbench keeps the table's own name as a qualifier of the record. */
        const tableWord = tableWordOf(entry);
        const ownStep = showsTable && shell().inApp();
        const content = (
          <>
            {showsTable && !ownStep && (
              <span className="crumb-table" title={entry.table}>
                {tableWord}
              </span>
            )}
            {nameOf(entry)}
          </>
        );
        return (
          <Fragment key={i}>
            {ownStep && (
              <>
                {!first && <span className="sep">{separator}</span>}
                <span className="crumb-table-step" data-crumb={place}>
                  {tableWord}
                </span>
              </>
            )}
            {(!first || ownStep) && <span className="sep">{separator}</span>}
            {last ? (
              <span className="current" data-crumb={place}>
                {content}
              </span>
            ) : (
              <button type="button" data-crumb={place} onClick={() => backTo(i)}>
                {content}
              </button>
            )}
          </Fragment>
        );
      })}
      {/* A list's title, count and star land here; its verbs, at the end. */}
      {!pane && <span className="crumb-note" ref={crumbNoteRef} />}
      {/* The walk's Back repeats the trail's own last step; a public reader has
          the trail and the browser's Back, and one more button is chrome. At a
          desk an App draws none either (style.css): the trail is its one way
          back. A phone, whose bar is condensed, keeps it. */}
      {previous && !pane && !shell().publicVisitor() && (
        <button
          type="button"
          className="crumb-back"
          title={say('back', { previous: nameOf(previous) })}
          aria-label={say('back', { previous: nameOf(previous) })}
          onClick={() => backTo(stack.length - 2)}
        >
          <Icon name="caret-left" size={16} />
          <span>{shell().inApp() && nameOf(previous) !== nameOf(top) ? nameOf(previous) : say('common.back')}</span>
        </button>
      )}
      {!pane && <div className="crumb-tools" ref={crumbToolsRef} />}
    </nav>
  );
  return pane ? createPortal(nav, pane) : <div className="crumbs-host">{nav}</div>;
}
