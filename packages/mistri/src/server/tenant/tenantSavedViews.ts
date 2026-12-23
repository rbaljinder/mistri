/**
 * `/api/filters` in a tenant App: the views a member saves on its lists, kept for that member, in that tenant, in the
 * App's own database (adapters/savedViews/savedViews.ts). The lease names all three; nothing a request says does.
 *
 * A saved search often holds a person's name, so there is no second place for one: where the database has no store (an
 * App not yet through `mistri migrate stores up`) the lists offer no Save, and the operator is told once. Versions before
 * the store kept these in `filters.json` on the server's own disk. A member's are moved out of that file the first time
 * they are asked for, by the member they belong to.
 */
import type { DatabaseSchema } from '@mistriwork/engine/shared/schema.js';
import { findTable } from '@mistriwork/engine/shared/schema.js';
import { Refusal } from '@mistriwork/engine/adapters/adapter.js';
import { filtersPath, filtersSection, readLayouts, writeLayout } from '@mistriwork/engine/server/layouts.js';
import {
  openPostgresSavedViews,
  openSqliteSavedViews,
  savedViewsValue,
  type SavedView,
  type SavedViewsOwner,
  type SavedViewsStore,
} from '../../adapters/savedViews/savedViews.js';
import { viewSavesViews, type AppDef } from '../../shared/appModel.js';

type Where = { readonly path: string } | { readonly url: string };
/** The views of the App as this member is served it: a list they are not shown is not one to save for. */
type Lists = Readonly<Record<string, unknown>> | undefined;
interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/* A store that did not open is asked for again after this, not on every request: the operator may provision in between. */
const RETRY_MS = 30_000;

/** Whose views a lease may keep: its own member's in its own tenant, or nobody's. */
export function savedViewsOwner(app: Pick<AppDef, 'id'>, principal: unknown): SavedViewsOwner | undefined {
  const { accountId, tenantId } = (principal ?? {}) as { accountId?: unknown; tenantId?: unknown };
  return typeof accountId === 'string' && accountId && typeof tenantId === 'string' && tenantId
    ? { app: app.id, tenant: tenantId, account: accountId }
    : undefined;
}

export function tenantSavedViews(app: AppDef, where: Where) {
  let opened: { readonly store: Promise<SavedViewsStore | undefined>; readonly at: number; found: boolean } | undefined;
  let said = false;
  const open = async (): Promise<SavedViewsStore | undefined> => {
    try {
      return 'url' in where ? await openPostgresSavedViews(where.url) : openSqliteSavedViews(where.path);
    } catch {
      if (!said)
        console.error(
          `mistri: "${app.name}" keeps no saved views: its database has no store for them. Run mistri migrate stores up, or set savedViews: false in the App.`,
        );
      said = true;
      return undefined;
    }
  };
  const store = (): Promise<SavedViewsStore | undefined> => {
    if (opened && (opened.found || Date.now() - opened.at < RETRY_MS)) return opened.store;
    const entry = { store: open(), at: Date.now(), found: false };
    opened = entry;
    void entry.store.then((held) => {
      entry.found = held !== undefined;
    });
    return entry.store;
  };

  /* What an earlier version filed, read once: the file is not written for a tenant App again. */
  let filed: ReturnType<typeof readLayouts> | undefined;
  const moving = new Map<string, Promise<void>>();
  const move = async (to: SavedViewsStore, owner: SavedViewsOwner, section: string, lists: Record<string, unknown>): Promise<void> => {
    for (const [list, views] of Object.entries(lists)) {
      let kept: SavedView[];
      try {
        kept = savedViewsValue(list, Array.isArray(views) ? views : []);
      } catch {
        /* More than a list may keep: left where it is, since dropping it would lose somebody's work. */
        continue;
      }
      await to.adopt(owner, list, kept);
      await writeLayout(section, list, null, filtersPath()).catch(() => undefined);
    }
  };
  /** The store with this member's older views already in it. */
  const storeFor = async (owner: SavedViewsOwner): Promise<SavedViewsStore | undefined> => {
    const held = await store();
    const section = held && filtersSection(owner.app, { signIn: true, account: owner.account, tenant: owner.tenant });
    if (!held || !section) return held;
    const all = await (filed ??= readLayouts(filtersPath()));
    if (!Object.hasOwn(all, section)) return held;
    let mine = moving.get(section);
    if (!mine) moving.set(section, (mine = move(held, owner, section, all[section]!)));
    try {
      await mine;
      delete all[section];
    } finally {
      moving.delete(section);
    }
    return held;
  };

  const keeps = (lists: Lists, list: string): boolean => {
    const view = lists && Object.hasOwn(lists, list) ? lists[list] : undefined;
    return view !== undefined && viewSavesViews(view);
  };

  return Object.freeze({
    /** `/api/filters`: this member's views, for the lists they are served that keep any. */
    async read(owner: SavedViewsOwner, lists: Lists): Promise<{ store: 'account' | 'none'; filters: Record<string, unknown> }> {
      const held = await storeFor(owner);
      if (!held) return { store: 'none', filters: {} };
      const views = await held.read(owner);
      return {
        store: 'account',
        filters: Object.fromEntries(Object.entries(views).filter(([list]) => list.startsWith('table:') || keeps(lists, list))),
      };
    },
    /** `/api/filters/save`: one list's views, whole, or null for none. */
    async save(owner: SavedViewsOwner, lists: Lists, schema: DatabaseSchema, input: Record<string, unknown>): Promise<Reply> {
      const list = typeof input.list === 'string' ? input.list.trim() : '';
      if (!list) return { status: 400, body: { error: 'Saved filters belong to a list.' } };
      if (input.filters !== null && !Array.isArray(input.filters))
        return { status: 400, body: { error: 'Filters must be a list, or null to remove them.' } };
      /* A table opened with no view of its own is a list too, by the table's name (AppList.tsx). */
      if (list.startsWith('table:') ? !findTable(schema, list.slice('table:'.length)) : !keeps(lists, list))
        return { status: 404, body: { error: 'That list keeps no saved views.', code: 'not_found' } };
      let views: SavedView[];
      try {
        views = savedViewsValue(list, input.filters ?? []);
      } catch (error) {
        if (error instanceof Refusal) return { status: 400, body: { error: error.message } };
        throw error;
      }
      const held = await storeFor(owner);
      if (!held) return { status: 409, body: { error: 'This App keeps no saved views.', code: 'saved_views_unavailable' } };
      await held.write(owner, list, views);
      return { status: 200, body: { ok: true } };
    },
  });
}

export type TenantSavedViews = ReturnType<typeof tenantSavedViews>;
