/**
 * Cmd+K: go anywhere by typing its name — one ranked list of tables,
 * views, saved filters, recent queries, saved SQL, the menu's commands and
 * the other databases, because having to know which *kind* of thing you
 * are looking for before you can search for it defeats the purpose. The
 * ranking (`score`) and the list of everything nameable (`entries`) stay in
 * `palette.js`; this is the surface.
 */
import './Palette.css';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { isAppIcon } from '@mistriwork/engine/shared/appIcons.js';
import { TENANT_HTTP_HEADERS } from '@mistriwork/engine/shared/sessionLease.js';
import { shell } from '../shellMode.js';
import { findTable, openRecord, state } from '../core.js';
import { captureTenantLease, sessionIdentity } from '../sessionIdentity.js';
import { findAcross, searchedTables, type Findable } from './recordSearch.js';
import { appRooms, isListRoom } from './appRooms.js';
import { Icon } from './Icon.js';
import { whenMenuChanges } from '../menu.js';
import { entries, paletteRecordSearchProviders } from '../palette.js';
import { createPaletteSearcher, PALETTE_SEARCH_DEBOUNCE_MS, PALETTE_SEARCH_MIN_LENGTH, type PaletteRecordEntry } from '../paletteSearch.js';
import { recentVisits } from '../paletteRecents.js';
import { score } from './paletteModel.js';
import { offeredChoices } from './pickerStaleness.js';
import { say } from '../copy/shell/components/Palette.js';
import { addHostListener, removeHostListener } from '../shellHost.js';

interface PaletteItem {
  kind: string;
  label: string;
  search: string;
  detail?: string | null;
  /** The source resource identifier and display label for cross-resource record hits. */
  resource?: string;
  resourceLabel?: string;
  /** An App's mark for the room, the line or the table behind it, one of the App icons. */
  icon?: string;
  /** The room a page entry opens, by its view key: how the Recent group finds the entry again (paletteRecents.ts). */
  room?: string;
  run: () => void;
}

/** Highlight case-insensitive query matches with `<mark>` via pure string slicing (zero raw HTML). */
function highlightMatch(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const target = needle.toLowerCase();
  let start = 0;
  let at = lower.indexOf(target, start);
  if (at < 0) return text;
  const parts: ReactNode[] = [];
  let key = 0;
  while (at >= 0) {
    if (at > start) parts.push(text.slice(start, at));
    parts.push(
      <mark key={key++} className="palette-match">
        {text.slice(at, at + target.length)}
      </mark>,
    );
    start = at + target.length;
    at = lower.indexOf(target, start);
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

/**
 * What an App's palette sorts its rows under, in the order it draws them. Commands (Preferences and what else the
 * menu registers) are the one group beyond the four a reader names — Recent, Pages, Create, Records — because
 * putting them under any of those would head a row with what it is not.
 */
type Group = 'recent' | 'pages' | 'create' | 'commands' | 'records';
const GROUPS: readonly Group[] = ['recent', 'pages', 'create', 'commands', 'records'];
/** A palette is a shortlist: the best of each group, so one long group cannot push the others off the list. */
const MOST: Record<Group, number> = { recent: 4, pages: 8, create: 5, commands: 4, records: 9 };
/** Before anything is typed a long menu's pages are a first handful, not the menu again: Create must be on the list's
    first screen. A menu that fits the shortlist (MOST.pages) is shown whole: cut to five, an App of seven lists hid
    two of them until a word was typed. */
const FIRST_PAGES = 5;
/** Once a word is typed the list is what it names, not a shortlist: every page the word matches stays reachable, the
    cap only keeps a one-letter term from drawing a screenful. (The shortlist above capped a typed App at eight pages,
    and the ninth named by the word could not be reached by any word.) Records too: nine across every list hid the
    tenth row a word named in a list of one, so the database is asked for what fills twenty, the lists sharing it. */
const MOST_TYPED: Record<Group, number> = { recent: MOST.recent, pages: 60, create: 20, commands: 20, records: 20 };
/** Rows asked of each list: the typed records' room shared among them, never fewer than three, so one list fills it and
    eight lists still each say what they hold. */
const perList = (lists: number): number => Math.max(3, Math.ceil(MOST_TYPED.records / Math.max(1, lists)));

const groupOf = (item: PaletteItem): Group =>
  item.kind === 'page' ? 'pages' : item.kind === 'create' ? 'create' : item.kind === 'record' ? 'records' : 'commands';

function groupWord(group: Group): string {
  switch (group) {
    case 'recent':
      return say('groupRecent');
    case 'pages':
      return say('groupPages');
    case 'create':
      return say('groupCreate');
    case 'commands':
      return say('groupCommands');
    case 'records':
      return say('groupRecords');
  }
}

/** The line under a row's name: what it opens, said in words and then what the row says of itself. A record's own line begins with its table, which is its kind. */
function detailOf(item: PaletteItem): string | undefined {
  if (item.kind === 'record') return item.detail ?? undefined;
  const word = kindWord(item.kind);
  const kind = word.charAt(0).toUpperCase() + word.slice(1);
  return item.detail ? say('kindDetail', { kind, detail: item.detail }) : kind;
}

/** The mark of the list that serves a table: what a record of it is drawn with. */
function iconOfTable(tableId: string): string | undefined {
  const app = shell().app();
  return app ? (appRooms(app).find((room) => isListRoom(room) && room.table === tableId)?.icon as string | undefined) : undefined;
}

const UUID_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function recordDetail(tableName: string, key: Record<string, unknown>): string {
  const shown = humanName(tableName);
  const parts = Object.values(key)
    .filter((value) => value != null)
    .map((value) => String(value));
  if (!parts.length || parts.every((value) => UUID_KEY.test(value))) return shown;
  return `${shown} · ${parts.join('/')}`;
}

/** Where the reader just was: the rooms they left (found among the palette's own pages) and the records they read. */
function recentItems(listed: readonly PaletteItem[]): PaletteItem[] {
  const places = new Map(listed.flatMap((item) => (item.kind === 'page' && item.room !== undefined ? [[item.room, item] as const] : [])));
  return recentVisits()
    .flatMap((visit): PaletteItem[] => {
      if ('room' in visit) {
        const place = places.get(visit.room);
        return place ? [place] : [];
      }
      const table = findTable(visit.table) as { name: string } | undefined;
      return [
        {
          kind: 'record',
          label: visit.label,
          search: '',
          detail: recordDetail(table?.name ?? visit.table, visit.key),
          icon: iconOfTable(visit.table),
          run: () => void openRecord(visit.table, visit.key, visit.label),
        },
      ];
    })
    .slice(0, MOST.recent);
}

/** In app mode the App's lists name the tables worth searching and their label columns name the words people search by. */
/** What a row opens, in words: the kinds are the registry's identifiers, not copy. */
function kindWord(kind: string): string {
  switch (kind) {
    case 'page':
      return say('kindPage');
    case 'view':
      return say('kindView');
    case 'table':
      return say('kindTable');
    case 'filter':
      return say('kindFilter');
    case 'recent':
      return say('kindRecent');
    case 'action':
      return say('kindAction');
    case 'record':
      return say('kindRecord');
    case 'sql':
      return say('kindSql');
    case 'database':
      return say('kindDatabase');
    case 'create':
      return say('kindCreate');
    default:
      return kind;
  }
}

/** The tables the term is searched in: every list the reader's menu holds, up to the search's own ceiling (recordSearch.ts),
    and how many past it are left out. */
function recordTables(): { tables: Findable[]; left: number } {
  const app = shell().inApp() ? shell().app() : null;
  return app ? searchedTables(app) : { tables: [], left: 0 };
}

/** The hits one from each table in turn, so the few a palette shows are not the first tables' alone. */
function interleaved<T>(lists: readonly (readonly T[])[], most: number): T[] {
  const out: T[] = [];
  for (let at = 0; out.length < most && lists.some((each) => at < each.length); at++)
    for (const each of lists) if (at < each.length && out.length < most) out.push(each[at]);
  return out;
}

export function Palette({
  prefill = '',
  onClose,
  onOpenPath,
  searchingLabel,
}: {
  prefill?: string;
  onClose: () => void;
  onOpenPath?: (item: PaletteRecordEntry) => void;
  searchingLabel?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [listed, setAll] = useState<PaletteItem[]>(() => entries() as PaletteItem[]);
  /* The header's New menu, searchable, from the reading its button uses — or, where the App declares none, the New
     its lists offer — fetched with that reading, so the shell's first page carries none of it. */
  const [made, setMade] = useState<PaletteItem[]>([]);
  useEffect(() => {
    const app = shell().inApp() ? shell().app() : null;
    if (!app) return;
    let live = true;
    /* The New items are extra: a palette closed (or a page left) before the chunk arrives, or a chunk a redeploy took
       away, leaves them out rather than raising an uncaught rejection. */
    import('./newMenuModel.js').then(
      (model) => {
        if (live) setMade(model.newPaletteItems(app) as PaletteItem[]);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const all = made.length ? [...listed, ...made] : listed;
  const [query, setQuery] = useState(prefill);
  // The hits and the term they answer, which lags what is typed by a pause and a request.
  const [records, setRecords] = useState<{ term: string; items: PaletteItem[] }>({ term: '', items: [] });
  const [searching, setSearching] = useState(false);
  const [active, setActive] = useState(0);
  const recordToken = useRef(0);

  /* Commands can arrive while the palette is open — the pages group is
     registered asynchronously on load. */
  useEffect(() => whenMenuChanges(() => setAll(entries() as PaletteItem[])) as () => void, []);
  // A keyboard shortcut can be followed by typing as soon as the dialog appears.
  useLayoutEffect(() => {
    input.current?.focus();
  }, []);

  /* Live cross-resource record hits (`GET /api/search`, debounced 180ms with
     AbortController) in App mode, or registered `registerPaletteRecordSearch`
     providers in Workbench mode. Every keystroke or palette close aborts in-flight work. */
  useEffect(() => {
    const inAppNow = shell().inApp();
    const term = query.trim();
    const mine = ++recordToken.current;
    if (term.length < PALETTE_SEARCH_MIN_LENGTH) {
      setSearching(false);
      setRecords({ term, items: [] });
      return;
    }
    if (!inAppNow) {
      const customProviders = paletteRecordSearchProviders();
      if (!customProviders.length) {
        setSearching(false);
        setRecords({ term, items: [] });
        return;
      }
      const controller = new AbortController();
      const immediate = Boolean(prefill && query === prefill);
      setSearching(true);
      const timer = setTimeout(
        () => {
          void Promise.allSettled(customProviders.map((provider) => provider(term, controller.signal))).then((results) => {
            if (mine !== recordToken.current || controller.signal.aborted) return;
            const items: PaletteItem[] = [];
            for (const settled of results) {
              if (settled.status !== 'fulfilled' || !Array.isArray(settled.value)) continue;
              for (const entry of settled.value) {
                if (!entry || typeof entry.label !== 'string' || typeof entry.run !== 'function') continue;
                items.push({
                  kind: entry.kind || 'record',
                  label: entry.label,
                  search: entry.search ?? '',
                  detail: entry.detail,
                  icon: entry.icon,
                  room: entry.room,
                  run: entry.run,
                });
                if (items.length >= MOST_TYPED.records) break;
              }
              if (items.length >= MOST_TYPED.records) break;
            }
            setSearching(false);
            setRecords({ term, items });
          });
        },
        immediate ? 0 : PALETTE_SEARCH_DEBOUNCE_MS,
      );
      return () => {
        clearTimeout(timer);
        controller.abort();
      };
    }
    const { tables } = recordTables();
    const searchHeaders = (): Record<string, string> => {
      const headers: Record<string, string> = {};
      const identity = sessionIdentity();
      if (identity.mode === 'authenticated' && identity.accountId) headers['x-mistri-account'] = identity.accountId;
      const chosen = new URLSearchParams(shell().chosen()).toString();
      if (chosen) headers['x-mistri-chosen'] = chosen;
      const lease = captureTenantLease();
      if (lease) {
        headers[TENANT_HTTP_HEADERS.tenant] = lease.tenantId;
        headers[TENANT_HTTP_HEADERS.tab] = lease.tabId;
        headers[TENANT_HTTP_HEADERS.context] = lease.context;
        headers[TENANT_HTTP_HEADERS.revision] = String(lease.revision);
      }
      return headers;
    };
    const openMatch = (each: PaletteRecordEntry) => {
      if (onOpenPath) {
        onOpenPath(each);
        return;
      }
      const table = findTable(each.resource) as { id: string } | undefined;
      if (table) void openRecord(table.id, { id: each.key }, each.label);
    };
    const searcher = createPaletteSearcher({
      debounceMs: PALETTE_SEARCH_DEBOUNCE_MS,
      minLength: PALETTE_SEARCH_MIN_LENGTH,
      limit: MOST_TYPED.records,
      appId: () => (shell().app() as { id?: string } | null)?.id ?? state.activeConnection ?? null,
      headers: searchHeaders,
      onState: (next) => {
        if (mine !== recordToken.current) return;
        if (next.pending) {
          setSearching(true);
          return;
        }
        if (next.available) {
          setSearching(false);
          const items = next.items.map((each): PaletteItem => ({
            kind: 'record',
            label: each.label,
            search: '',
            detail: each.detail,
            resource: each.resource,
            resourceLabel: each.resourceLabel,
            icon: iconOfTable(each.resource),
            run: () => openMatch(each),
          }));
          setRecords({ term: next.query, items });
          return;
        }
        if (next.failure === 'unauthorized' || !tables.length) {
          setSearching(false);
          setRecords({ term: next.query, items: [] });
          return;
        }
        void findAcross(tables, next.query, perList(tables.length)).then((found) => {
          if (mine !== recordToken.current) return;
          const hits = found.map((own, at) => {
            const roomLabel = (tables[at].room as { label?: string }).label;
            const resourceLabel = typeof roomLabel === 'string' && roomLabel.trim() ? roomLabel.trim() : humanName(tables[at].table.name);
            return own.map((each): PaletteItem => ({
              kind: 'record',
              label: each.label,
              search: '',
              detail: recordDetail(tables[at].table.name, each.key),
              resource: tables[at].table.id,
              resourceLabel,
              icon: tables[at].room.icon as string | undefined,
              run: each.open,
            }));
          });
          setSearching(false);
          setRecords({ term: next.query, items: interleaved(hits, MOST_TYPED.records) });
        });
      },
    });
    searcher.search(term, Boolean(prefill && query === prefill));
    return () => {
      searcher.cancel();
    };
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  const term = query.trim();
  const inApp = shell().inApp();
  const hasWorkbenchSearch = !inApp && paletteRecordSearchProviders().length > 0;
  const ranked = all
    .map((item) => ({ item, points: score(item.search, term) as number }))
    .filter(({ points }) => points > 0)
    .sort((a, b) => b.points - a.points)
    .map(({ item }) => item);
  // Bounded because a palette is a shortlist, past a typed word's own matches (MOST_TYPED).
  const named = ranked.slice(0, term ? 60 : 20);
  /* Hits for earlier text keep only the rows this text also names: with
     nothing named above them, the first is lit and Enter would open a record
     the box never named. Until the hits answer this text, "nothing matches"
     is not yet true either. */
  const hits = offeredChoices({ typed: term, asked: records.term, rows: records.items, label: (item) => item.label });
  const { tables: searched, left } = recordTables();
  const settled = !searching && (hits.answered || term.length < PALETTE_SEARCH_MIN_LENGTH || (!inApp && !hasWorkbenchSearch));
  /* An App's rows stand in groups, each ranked within itself: where the reader was (only before they type — typing is
     asking for something else), the pages, what they can make, the commands, and the records the words found. A room
     they were just in is under Recent and not again under Pages. */
  const recent = inApp && !term ? recentItems(listed) : [];
  const recentRooms = new Set(recent.flatMap((item) => (item.room === undefined ? [] : [item.room])));
  const pageCount = ranked.filter((item) => groupOf(item) === 'pages' && !(item.room !== undefined && recentRooms.has(item.room))).length;
  interface PaletteSection {
    key: string;
    group: Group;
    label: string;
    count?: number;
    isResource?: boolean;
    items: PaletteItem[];
    from: number;
  }
  const rawSections: Omit<PaletteSection, 'from'>[] = [];
  for (const group of GROUPS) {
    const items =
      group === 'recent'
        ? recent
        : (group === 'records'
            ? hits.choices
            : ranked.filter((item) => groupOf(item) === group && !(item.room !== undefined && recentRooms.has(item.room)))
          ).slice(0, group === 'pages' && !term && pageCount > MOST.pages ? FIRST_PAGES : term ? MOST_TYPED[group] : MOST[group]);
    if (!items.length) continue;
    if (group === 'records') {
      const byResource = new Map<string, { label: string; items: PaletteItem[] }>();
      for (const item of items) {
        const resKey = item.resource ?? 'records';
        const resLabel = item.resourceLabel ?? groupWord('records');
        const bucket = byResource.get(resKey);
        if (bucket) bucket.items.push(item);
        else byResource.set(resKey, { label: resLabel, items: [item] });
      }
      if (byResource.size > 1) {
        for (const [resKey, bucket] of byResource) {
          rawSections.push({
            key: `records-${resKey}`,
            group: 'records',
            label: bucket.label,
            count: bucket.items.length,
            isResource: true,
            items: bucket.items,
          });
        }
        continue;
      }
    }
    rawSections.push({ key: group, group, label: groupWord(group), items });
  }
  const grouped: PaletteSection[] = rawSections.map((entry, at, every) => ({
    ...entry,
    from: every.slice(0, at).reduce((sum, { items }) => sum + items.length, 0),
  }));
  const recordHitCount = grouped.filter((section) => section.group === 'records').reduce((sum, section) => sum + section.items.length, 0);
  /* Record hits ride below the named things: a table you typed exactly still wins the top. */
  const rows = inApp
    ? grouped.flatMap(({ group, items }) => items.map((item) => ({ item, group })))
    : [...named, ...hits.choices].slice(0, term ? 60 : 20).map((item) => ({ item, group: groupOf(item) }));
  const shown = rows.map(({ item }) => item);
  const current = shown.length ? ((active % shown.length) + shown.length) % shown.length : 0;

  const choose = (index: number) => {
    const item = shown[index];
    if (!item) return;
    onClose();
    item.run();
  };
  const groups = inApp ? grouped.map((section) => section.from) : [];
  const keyLatest = useRef({ current, choose, onClose, groups });
  keyLatest.current = { current, choose, onClose, groups };
  /* Listening from the moment the box has the focus: an Escape pressed before an effect after the paint was lost, and the
     palette stayed over the page. */
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Enter during text composition belongs to the input method.
      if (e.isComposing) return;
      const latest = keyLatest.current;
      switch (e.key) {
        case 'Escape':
          /* Stopped as well as prevented: a modal takes the key it handles. */
          e.preventDefault();
          e.stopPropagation();
          latest.onClose();
          return;
        case 'PageDown':
        case 'PageUp': {
          if (latest.groups.length < 2 || e.altKey || e.metaKey || e.ctrlKey) return;
          e.preventDefault();
          const index = latest.groups.findLastIndex((start) => start <= latest.current);
          const delta = e.key === 'PageDown' ? 1 : -1;
          setActive(latest.groups[(index + delta + latest.groups.length) % latest.groups.length]);
          return;
        }
        case 'ArrowDown':
          e.preventDefault();
          setActive(latest.current + 1);
          return;
        case 'ArrowUp':
          e.preventDefault();
          setActive(latest.current - 1);
          return;
        case 'Enter':
          e.preventDefault();
          latest.choose(latest.current);
          return;
        /* The results are reached with the arrows, so the box is the only
           stop: Tab used to leave it for the page under the scrim, a focus
           nobody could see. */
        case 'Tab':
          e.preventDefault();
          return;
        default:
      }
    };
    addHostListener(document, 'keydown', onKey, true);
    return () => removeHostListener(document, 'keydown', onKey, true);
  }, []);
  useEffect(() => {
    const row = list.current?.querySelector(`#palette-o${current}`);
    /* The first row of a group brings its heading with it, so a list scrolled up by the arrows does not leave the
       group nameless. */
    const head = row?.previousElementSibling?.classList.contains('palette-group-head') ? row.previousElementSibling : row;
    head?.scrollIntoView?.({ block: 'nearest' });
  }, [current, shown.length]);

  return (
    <div
      className="palette-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* A modal in all but its host: the page under the scrim is out of reach, so it is out of the reading too. */}
      <div className={`palette${inApp ? ' palette-grouped' : ''}`} role="dialog" aria-modal="true" aria-label={say('navigation.search')}>
        {/* The magnifier the bar's search wears, so the dialog reads as that box opened; the input keeps the row's rule. */}
        <span className="palette-glyph" aria-hidden="true">
          <Icon name="magnifying-glass" size={16} />
        </span>
        <input
          ref={input}
          type="text"
          className="palette-input"
          placeholder={shell().inApp() ? say('searchRecordsPagesAndCommands') : say('goToATable')}
          aria-label={say('navigation.search')}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-keyshortcuts={groups.length > 1 ? 'PageUp PageDown' : undefined}
          aria-autocomplete="list"
          aria-expanded={shown.length > 0}
          aria-controls={shown.length ? 'palette-list' : undefined}
          aria-activedescendant={shown.length ? `palette-o${current}` : undefined}
          value={query}
          onChange={(e) => {
            setQuery(e.currentTarget.value);
            setActive(0);
          }}
        />
        {inApp && recordHitCount > 0 ? (
          <span className="palette-count" aria-live="polite">
            {say('recordHits', { count: recordHitCount })}
          </span>
        ) : null}
        <div
          ref={list}
          className="palette-list"
          id="palette-list"
          role={shown.length ? 'listbox' : undefined}
          aria-label={shown.length ? say('navigation.search') : undefined}
        >
          {!shown.length
            ? settled && (
                <p className="palette-empty" role="status">
                  {term ? say('nothingMatches', { term }) : say('nothingToGo')}
                </p>
              )
            : inApp
              ? grouped.map(({ key: sectionKey, group, label: sectionLabel, count, isResource, items, from: first }) => {
                  const headId = `palette-g-${sectionKey}`;
                  return (
                    <div
                      key={sectionKey}
                      className={`palette-group${isResource ? ' palette-resource-group' : ''}`}
                      role="group"
                      aria-labelledby={headId}
                    >
                      <div
                        className={`palette-group-head${isResource ? ' palette-resource-head' : ''}`}
                        id={isResource ? undefined : headId}
                      >
                        {isResource ? (
                          <>
                            <span id={headId}>{sectionLabel}</span>
                            <span className="palette-group-count" aria-hidden="true">
                              {count}
                            </span>
                          </>
                        ) : (
                          sectionLabel
                        )}
                      </div>
                      {items.map((item, at) => {
                        const i = first + at;
                        const detail = detailOf(item);
                        return (
                          <div
                            key={`${sectionKey}:${item.kind}:${item.label}:${at}`}
                            className={`palette-item${i === current ? ' active' : ''}`}
                            id={`palette-o${i}`}
                            role="option"
                            aria-selected={i === current}
                            /* Named by its name alone, its line said after it as a description: read as one run of
                               text the two ran together ("Sales dashboard Page · Sales"), the line sounding like part
                               of the name. The group's heading already says the kind. */
                            aria-labelledby={`palette-o${i}-name`}
                            aria-describedby={detail ? `palette-o${i}-line` : undefined}
                            data-group={group}
                            onClick={() => choose(i)}
                            onMouseMove={() => setActive(i)}
                          >
                            <span className="palette-icon" aria-hidden="true">
                              {isAppIcon(item.icon) ? <Icon name={item.icon} size={15} /> : null}
                            </span>
                            <span className="palette-label" id={`palette-o${i}-name`}>
                              {group === 'records' && term ? highlightMatch(item.label, term) : item.label}
                            </span>
                            {detail ? (
                              <span className="palette-detail" id={`palette-o${i}-line`}>
                                {group === 'records' && term ? highlightMatch(detail, term) : detail}
                              </span>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  );
                })
              : shown.map((item, i) => (
                  <div
                    key={`${item.kind}:${item.label}:${i}`}
                    className={`palette-item${i === current ? ' active' : ''}`}
                    id={`palette-o${i}`}
                    role="option"
                    aria-selected={i === current}
                    onClick={() => choose(i)}
                    onMouseMove={() => setActive(i)}
                  >
                    <span className={`palette-kind kind-${item.kind}`}>{kindWord(item.kind)}</span>
                    <span className="palette-label">{item.label}</span>
                    {item.detail ? <span className="palette-detail">{item.detail}</span> : null}
                  </div>
                ))}
        </div>
        {inApp && searching ? (
          <p className="palette-note palette-searching" role="status">
            {searchingLabel ?? say('searchingRecords')}
          </p>
        ) : null}
        {inApp && left > 0 ? (
          /* Said whether or not a word is typed, so it is there before the first record is asked for and nothing moves
             when it is: a search past its ceiling is told as one, never mistaken for every list answering. */
          <p className="palette-note" role="note">
            {say('searchedSome', { searched: searched.length, total: searched.length + left })}
          </p>
        ) : null}
        {inApp ? (
          /* The keys, as marks: the box answers to them, and nobody is told so. Not read out: the combobox says it. */
          <div className="palette-foot" aria-hidden="true">
            <span className="palette-hint">
              <kbd>↑</kbd>
              <kbd>↓</kbd> {say('hintMove')}
            </span>
            <span className="palette-hint">
              <kbd>↵</kbd> {say('hintOpen')}
            </span>
            <span className="palette-hint">
              <kbd>{say('keyEscape')}</kbd> {say('hintClose')}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
