/**
 * A free-form page's room (definePage), as the content pane's dashboard room
 * draws it where the dashboard is a page (Rooms.tsx `DashboardRoom`, through
 * the shell's rooms slot `Page`): the App framework's, with the page's side of
 * @mistriwork/mistri/ui, so the kit's rooms name none of it.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { currentEntry, go, refine, state } from '@mistriwork/kit/client/core.js';
import { shellBody } from '@mistriwork/kit/client/shellHost.js';
import { syncHash } from '@mistriwork/kit/client/url.js';
import { DashHead } from '@mistriwork/kit/client/components/DashHead.js';
import { ErrorBoundary } from '@mistriwork/kit/client/components/ErrorBoundary.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { pagePlace, rootSlot, type DashboardDef } from '@mistriwork/kit/client/components/dashboardModel.js';
import type { PageEntry } from '@mistriwork/kit/client/components/pageModel.js';
import { UiPageContext, type UiPageFrame } from './sdk/context.js';

/* A free-form page's component, and the page's side of @mistriwork/mistri/ui with it: fetched the first time one is opened. */
const CustomPage = onDemand(() => import('./sdk/CustomPage.js'), 'CustomPageBody');

/**
 * A free-form page (definePage): the dashboard of its one component, which
 * is handed the page's frame — what it declared it reads and runs, its
 * loader, and its place in the address. Its place rides the page entry's
 * root slot as a dashboard's picks do, so `/{app}/pick-walk?list=12` opens
 * where the reader was; a change is a step Back returns from, unless the
 * component says it refines this one.
 *
 * A bare page (`layout: 'bare'`) owns the window: the body wears `page-bare` while it is the room, which takes the
 * sidebar and the bars out of the flow (features.css), and the title stays for a screen reader (DashHead). The skip
 * link, the document title and the pane's focus are the shell's, unchanged.
 */
export function FreePage({
  entry,
  dashboard,
  page,
  initialEntry,
}: {
  entry?: PageEntry;
  dashboard: DashboardDef;
  page: NonNullable<DashboardDef['page']>;
  initialEntry?: () => PageEntry;
}) {
  const [tick, setTick] = useState(0);
  const bare = dashboard.layout === 'bare';
  const fixedViewport = dashboard.viewport === 'fixed';
  // Standalone fallback (tests / outside Content): when Content owns the shell, ContentBody toggles `page-bare` and `page-viewport-fixed` declaratively.
  useLayoutEffect(() => {
    const body = shellBody();
    if ((!bare && !fixedViewport) || body.dataset.bareOwner === 'shell') return;
    if (bare) body.classList.add('page-bare');
    if (fixedViewport) body.classList.add('page-viewport-fixed');
    return () => {
      if (bare) body.classList.remove('page-bare');
      if (fixedViewport) body.classList.remove('page-viewport-fixed');
    };
  }, [bare, fixedViewport]);
  const initial = useRef<PageEntry | undefined>(undefined);
  const section = dashboard.sections[0];
  const rootBody = entry?.rootBody;
  const frame: UiPageFrame = useMemo(() => {
    const place = pagePlace(dashboard, rootBody);
    /* The step this frame's own push made, where the handler that pushed goes on to change something else. */
    let pushed: typeof entry;
    return {
      view: dashboard.id,
      label: dashboard.label,
      reads: page.reads,
      ...(page.optionalReads ? { optionalReads: page.optionalReads } : {}),
      commands: page.commands,
      ...(page.actions ? { actions: page.actions } : {}),
      params: page.params,
      ...(page.loader ? { loader: page.loader } : {}),
      ...(page.loader || page.loaders?.length ? { loaders: [...(page.loader ? [page.loader] : []), ...(page.loaders ?? [])] } : {}),
      ...(page.loaderParams ? { loaderParams: page.loaderParams } : {}),
      ...(page.layouts?.length ? { layouts: page.layouts.map((decl) => decl.id) } : {}),
      ...(page.recordQuery ? { recordQuery: page.recordQuery } : {}),
      ...(page.rowsQuery ? { rowsQuery: page.rowsQuery } : {}),
      get: (name) => place[name],
      set: (name, value, options = {}) => {
        const owned = pushed ?? entry ?? initial.current;
        if (currentEntry() !== owned) return;
        /* Read live, so two changes in one handler (a line reset, then a list) both land. */
        const next = { ...pagePlace(dashboard, owned?.rootBody) };
        if (next[name] === value) return;
        if (value === undefined) delete next[name];
        else next[name] = value;
        const body = rootSlot(null, next) || undefined;
        if (!owned) {
          if (initialEntry) {
            initial.current = { ...initialEntry(), rootBody: body };
            go(initial.current, options.push ? 'push' : 'replace');
          }
          return;
        }
        if (!options.push) {
          owned.rootBody = body;
          /* A refinement of the place the reader is on, not a step: replace. Over a step just made whose address is
             still to be written, that write is the step's: taken for a refinement, Back would skip the place left. */
          if (!pushed) (state as unknown as { navMode: string }).navMode = 'replace';
          syncHash();
          setTick((n) => n + 1);
        } else {
          const step = { ...owned, rootBody: body };
          refine(() => go(step, 'push'));
          /* A guard may have refused the step (unsaved answers): the reader is where they were. */
          if (currentEntry() === step) pushed = step;
        }
      },
    };
  }, [dashboard, entry, initialEntry, page, rootBody, tick]);
  return (
    <>
      <DashHead dashboard={dashboard} />
      {/* The page's one component, on the page's own body: it is not a dashboard's tile, so no look's tray frames it. */}
      <div className={`page-body free-page-body${bare ? ' is-bare' : ''}${dashboard.head === 'own' ? ' is-own' : ''}`}>
        <section className="page-section width-full">
          <ErrorBoundary>
            <UiPageContext.Provider value={frame}>{section ? <CustomPage frame={frame} section={section} /> : null}</UiPageContext.Provider>
          </ErrorBoundary>
        </section>
      </div>
    </>
  );
}
