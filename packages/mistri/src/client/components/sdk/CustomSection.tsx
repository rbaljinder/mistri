/**
 * A custom section, on a page and on a dashboard: the platform reads what the
 * section declares — the record's fields, each named read of rows, planned
 * and narrowed like any list — and hands it to the author's component, which
 * only draws. Loading and a failed read are the section's to say, in the
 * words every section says them; the component is drawn once its data is
 * here, so it never paints a spinner of its own (docs/design.md, motion 8).
 *
 * Loaded on demand (onDemand.tsx) the first time a page holds one, with the
 * page's side of `@mistriwork/mistri/ui` (host.tsx): an App without custom sections
 * never fetches either. The section stands behind the boundary every section
 * has (ErrorBoundary.tsx), so a component that throws says so in its place.
 * A signed-out visitor meets one only where the public grant reads (the App
 * refused any other placement as it loaded), and each of its reads is the
 * public grant's on the server.
 */
import { ComponentStyleScope, UiSurfaceSeamContext } from '@mistriwork/ui';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { tableNamed } from '@mistriwork/engine/shared/schema.js';
import { api, primaryKey, state } from '@mistriwork/kit/client/core.js';
import { setTabTitle, shellQuery, shellRoot } from '@mistriwork/kit/client/shellHost.js';
import { pageBridge } from '@mistriwork/kit/client/uiBridge.js';
import { appNow, formatTimezone } from '@mistriwork/kit/client/locale.js';
import { zonedNow } from '../../../shared/appZone.js';
import { pathEqualityFilter } from '@mistriwork/kit/client/resourceRequests.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { Problem } from '@mistriwork/kit/client/components/Notes.js';
import type { CustomSectionFrame as PageFrame, SlotProps } from '@mistriwork/kit/client/components/pageContext.js';
import { picked, windowed, type Picks, type Section } from '@mistriwork/kit/client/components/dashboardModel.js';
import { COMPACT_BELOW, UiSizeContext, useUiHost, type UiPageFrame, type UiRow, type UiSize } from './context.js';
import { loadComponent } from './componentLoader.js';
import { useComponentKey } from './componentKey.js';
import { pageLoadKey, pageLoadPlace } from './hooks.js';
import { rowsByPath } from './rows.js';
import { mistriSurfaceSeam } from './seam.js';
import { batchedBreakdown } from '@mistriwork/kit/client/breakdownBatch.js';
import { boundWindowEdges, breakdownText, measureText } from '@mistriwork/engine/shared/dashboardAsks.js';
import { windowBounds } from '@mistriwork/engine/shared/queryDates.js';
import { groupsAsked } from '@mistriwork/engine/shared/appComponents.js';
import { totalFigure, totalGroups, type TotalGroup, type TotalValue } from '../../../shared/customTotals.js';
import { fileReads, readsOf, sameReads } from '@mistriwork/kit/client/liveReads.js';
import { say } from '../../copy/components/components/sdk/CustomSection.js';

function combineReads<T extends object>(target: T, sources: readonly unknown[]): T {
  if (!sources.length) return target;
  const combined = new Set<string>();
  for (const source of sources) {
    const tables = readsOf(source);
    if (!tables) return target;
    for (const table of tables) combined.add(table);
  }
  fileReads(target, [...combined].map(encodeURIComponent).join(','));
  return target;
}

/** What a section component receives: `SectionProps` in packages/mistri/schema/ui.d.ts; a free-form page's receives `PageProps` (packages/mistri/schema/page.d.ts). */
type SectionComponentProps =
  | {
      record: UiRow | undefined;
      rows: Record<string, UiRow[]>;
      /** Each aggregate read: one figure, or a group for each value of its `by`. */
      figures: Record<string, TotalValue | TotalGroup[]>;
      props: Record<string, unknown>;
      section: { title?: string; width: string; region: 'main' | 'aside' };
      state: 'ready' | 'empty';
      /** On a dashboard: the window its reads are over, in the query grammar's words. */
      period?: string;
      /** That window's bounds, as its reads compared against them: `start` in it, `end` the first moment after. */
      window?: { start: string; end: string };
    }
  | {
      props: Record<string, unknown>;
      data: unknown;
      params: Readonly<Record<string, string | undefined>>;
      record?: UiRow | null;
      rows?: readonly UiRow[] | Readonly<Record<string, readonly UiRow[]>>;
      refresh: () => void;
      isFetching: boolean;
      isPlaceholderData: boolean;
    };

/* One loader per build of a component (componentKey.ts), kept for the page's
   life: a part that has arrived draws at once on its next mount, one that
   could not be fetched offers the Reload every on-demand chunk does, and a
   save that changed its code is a new part. */
const parts = new Map<string, ComponentType<SectionComponentProps>>();
function partFor(id: string, key: string): ComponentType<SectionComponentProps> {
  let part = parts.get(key);
  if (!part) {
    part = onDemand(
      () => loadComponent(id).then((component) => ({ component: component as ComponentType<SectionComponentProps> })),
      'component',
    );
    parts.set(key, part);
  }
  return part;
}

/** The component's own element: what its scoped stylesheet is scoped to, and what `useSectionSize` measures. */
export function CustomBody({
  id,
  given,
  className = 'custom-section',
  onBlank,
}: {
  id: string;
  given: SectionComponentProps;
  className?: string;
  /** Told whether the component draws nothing at all, as it changes. */
  onBlank?: (blank: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !onBlank) return;
    const look = () => onBlank(node.childNodes.length === 0);
    look();
    const observer = new MutationObserver(look);
    observer.observe(node, { childList: true });
    return () => observer.disconnect();
  }, [onBlank]);
  const [size, setSize] = useState<UiSize>({ width: 1024, compact: false });
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = node.clientWidth;
      setSize((before) => (before.width === width ? before : { width, compact: width < COMPACT_BELOW }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const Part = partFor(id, useComponentKey(id));
  return (
    <div className={className} data-component={id} ref={box}>
      <UiSurfaceSeamContext.Provider value={mistriSurfaceSeam}>
        <ComponentStyleScope.Provider value={id}>
          <UiSizeContext.Provider value={size}>
            <Part {...given} />
          </UiSizeContext.Provider>
        </ComponentStyleScope.Provider>
      </UiSurfaceSeamContext.Provider>
    </div>
  );
}

/** What `/api/breakdown` answers, as far as a total reads it. */
type Reply = { rows?: Array<Record<string, unknown>>; names?: Record<string, Record<string, string>> };

/** A total's answer as its component receives it: the one figure, or each group (customTotals.ts). */
const figures = (reply: Reply, grouped: boolean): TotalValue | TotalGroup[] =>
  grouped ? totalGroups(reply.rows, reply.names) : totalFigure(reply.rows);

const stateOf = (record: UiRow | undefined, rows: Record<string, UiRow[]>, declaredRecord: boolean): 'ready' | 'empty' => {
  const reads = Object.values(rows);
  const noRows = reads.length > 0 && reads.every((list) => !list.length);
  return noRows && (!declaredRecord || !record) ? 'empty' : 'ready';
};

/** A custom section on a record's page: its record fields and its planned reads, then the component. */
export function CustomPageSection({ page, section, index, plan, base, recordKey, frame }: SlotProps & { frame: PageFrame }) {
  const { pageApi, preview, Loading, SectionBox } = frame;
  /* A component that draws nothing (an author's section for a role this reader does not hold) takes no place:
     its heading, rule and margin go with it, and come back if it draws again. */
  const [blank, setBlank] = useState(false);
  const fields = section.record ?? [];
  const record = useQuery({
    queryKey: ['page-custom', 'record', page.id, base.id, recordKey, fields],
    enabled: fields.length > 0,
    staleTime: 0,
    queryFn: async () => {
      const key = Object.fromEntries((primaryKey(base) as string[]).map((column) => [column, recordKey[column]]));
      const got = await pageApi('/api/view/run', {
        count: 'none',
        view: {
          id: `page:${page.id}:${index}:record`,
          name: base.name,
          base: base.id,
          columns: fields.map((path) => ({ path })),
          filter: pathEqualityFilter(key),
          limit: 1,
        },
      });
      return rowsByPath(fields, got, say('thisRecordCouldNotBeRead'), { schema: state.schema, base: base.id })[0] ?? null;
    },
  });
  const reads = useQuery({
    queryKey: ['page-custom', 'reads', plan.reads],
    staleTime: 0,
    queryFn: async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(plan.reads ?? {}).map(async ([name, read]) => {
            if (read.error) throw new Error(read.error);
            if (read.empty || !read.view) return [name, []] as const;
            const paths = (read.view.columns ?? []).map((column) => column.path);
            const got = await pageApi('/api/view/run', { view: read.view, offset: 0, count: 'none' });
            return [
              name,
              rowsByPath(paths, got, say('theRowsCouldNotBeRead', { name }), { schema: state.schema, base: read.view.base }),
            ] as const;
          }),
        ),
      ) as Record<string, UiRow[]>,
  });
  /* Asked as the page's own reads are (owned by its connection, first paint's answer used), one breakdown for each. */
  const totals = useQuery({
    queryKey: ['page-custom', 'totals', plan.aggregates],
    staleTime: 0,
    enabled: Object.keys(plan.aggregates ?? {}).length > 0,
    queryFn: async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(plan.aggregates ?? {}).map(async ([name, total]) => {
            if (total.error) throw new Error(total.error);
            if (total.empty || !total.breakdown) return [name, figures({}, Boolean(section.aggregates?.[name]?.by))] as const;
            const reply = (await pageApi('/api/breakdown', { def: total.breakdown })) as Reply;
            return [name, figures(reply, Boolean(section.aggregates?.[name]?.by))] as const;
          }),
        ),
      ) as Record<string, TotalValue | TotalGroup[]>,
  });
  if (!section.component) return null;
  if ((fields.length && record.isPending) || reads.isPending || (totals.fetchStatus !== 'idle' && totals.isPending))
    return <Loading section={section} />;
  const failed = (fields.length ? record.error : null) ?? reads.error ?? totals.error;
  if (failed) return <SectionBox section={section} body={null} foldable={false} broken={(failed as Error).message} />;
  const rows = reads.data ?? {};
  const row = record.data ?? undefined;
  const given: SectionComponentProps = {
    record: row,
    rows,
    figures: totals.data ?? {},
    props: section.props ?? {},
    section: { title: section.title, width: section.width ?? 'full', region: section.region ?? 'main' },
    state: stateOf(row, rows, fields.length > 0),
  };
  const body = <CustomBody id={section.component.id} given={given} onBlank={setBlank} />;
  return <SectionBox section={section} foldable={false} hidden={blank} body={preview ? <div inert>{body}</div> : body} />;
}

/**
 * A free-form page's component, drawn inside its frame (definePage): with
 * its loader's result as `data` once the server has run it for this reader,
 * asked again as the page's place in the address changes, and when the component
 * calls `refresh()`, which runs the loader again where a command the page runs
 * is not what changed the data (commands.tsx asks it itself when one commits).
 * Loading and a
 * refusal are said here, in the words every section says them, so the
 * component is drawn once its data is here.
 */
type LayoutComponentProps = { children: ReactNode; path: string };
const layoutParts = new Map<string, ComponentType<LayoutComponentProps>>();
function layoutPartFor(id: string, key: string): ComponentType<LayoutComponentProps> {
  let part = layoutParts.get(key);
  if (!part) {
    part = onDemand(
      () => loadComponent(id).then((component) => ({ component: component as ComponentType<LayoutComponentProps> })),
      'component',
    );
    layoutParts.set(key, part);
  }
  return part;
}

function LayoutBody({ id, path, children }: { id: string; path: string; children: ReactNode }) {
  const Layout = layoutPartFor(id, useComponentKey(id));
  return (
    <div className="custom-layout" data-component={id}>
      <UiSurfaceSeamContext.Provider value={mistriSurfaceSeam}>
        <ComponentStyleScope.Provider value={id}>
          <Layout path={path}>{children}</Layout>
        </ComponentStyleScope.Provider>
      </UiSurfaceSeamContext.Provider>
    </div>
  );
}

const pageDefCache = new Map<
  string,
  {
    seo?: unknown;
    rows?: unknown;
    loading?: (ctx: { params: Readonly<Record<string, string | undefined>> }) => ReactNode;
  }
>();

export function CustomPageBody({ frame, section }: { frame: UiPageFrame; section: Section }) {
  const host = useUiHost();
  const fullPlaceKey = JSON.stringify(pageLoadPlace(frame));
  const fullPlace = useMemo(() => JSON.parse(fullPlaceKey) as Record<string, string>, [fullPlaceKey]);
  const loaderPlaceKey = JSON.stringify(pageLoadPlace(frame, frame.loader));
  const loaderPlace = useMemo(() => JSON.parse(loaderPlaceKey) as Record<string, string>, [loaderPlaceKey]);
  const componentId = section.component?.id;
  const layoutIds = frame.layouts;
  const rec = frame.recordQuery;
  const rawRecordParam = rec ? frame.get(rec.param) : undefined;
  const appResources = (pageBridge.activeApp() as { resources?: Record<string, { address?: string }> } | null)?.resources;
  const recordLookup = useMemo((): { natural?: string; value: string | number } | undefined => {
    if (!rec || rawRecordParam === undefined || rawRecordParam === '') return undefined;
    const activeSchema = host.schema ?? state.schema;
    const table = activeSchema ? tableNamed(activeSchema, rec.from) : undefined;
    const pkCol = table ? primaryKey(table)[0] : undefined;
    const declaredAddress = table ? appResources?.[table.id]?.address : undefined;
    const naturalCol =
      declaredAddress && declaredAddress !== pkCol && table?.columns.some((c) => c.name === declaredAddress) ? declaredAddress : undefined;
    const colMeta = (naturalCol ?? pkCol) ? table?.columns.find((c) => c.name === (naturalCol ?? pkCol)) : undefined;
    const numericCol = colMeta ? /int|num|dec|real|float|double/i.test(colMeta.type) : false;
    if (naturalCol) {
      if (numericCol) {
        if (!/^\d+$/.test(rawRecordParam)) return undefined;
        const n = Number(rawRecordParam);
        return { natural: naturalCol, value: Number.isSafeInteger(n) ? n : rawRecordParam };
      }
      return { natural: naturalCol, value: rawRecordParam };
    }
    if (numericCol) {
      const match = /^(\d+)(?:-|$)/.exec(rawRecordParam);
      if (!match) return undefined;
      const digits = match[1]!;
      const n = Number(digits);
      return { value: Number.isSafeInteger(n) ? n : digits };
    }
    return { value: rawRecordParam };
  }, [host.schema, appResources, rec, rawRecordParam]);
  type RuntimeRowsEntry = {
    from: string;
    where?:
      | Readonly<Record<string, unknown>>
      | ((ctx: { params: Readonly<Record<string, string>> }) => Readonly<Record<string, unknown>> | false | undefined);
    query?: string;
    show?: readonly string[];
    include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
    sort?: string;
    limit?: number;
  };
  type CachedPageDef = {
    seo?: unknown;
    rows?: RuntimeRowsEntry | Readonly<Record<string, RuntimeRowsEntry>>;
    loading?: (ctx: { params: Readonly<Record<string, string | undefined>> }) => ReactNode;
  };
  const [pageDef, setPageDef] = useState<CachedPageDef | undefined>(() =>
    componentId ? (pageDefCache.get(componentId) as CachedPageDef | undefined) : undefined,
  );
  const pageSeo = pageDef?.seo;
  // Prefetch the custom component + nested layout modules and CSS in parallel with the server loader.
  useEffect(() => {
    let cancelled = false;
    const cached = componentId ? (pageDefCache.get(componentId) as CachedPageDef | undefined) : undefined;
    setPageDef(cached);
    if (componentId) {
      void loadComponent(componentId)
        .then((mod) => {
          if (cancelled) return;
          const def = ((mod as unknown as { definition?: CachedPageDef }).definition ?? {}) as CachedPageDef;
          pageDefCache.set(componentId, def);
          setPageDef((prev) => (prev === def ? prev : def));
        })
        .catch(() => {});
    }
    for (const id of layoutIds ?? []) void loadComponent(id).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [componentId, layoutIds]);
  const rowsSpec = frame.rowsQuery;
  const rowsPlan = useMemo(() => {
    if (!rowsSpec) return null;
    const isMap = 'kind' in rowsSpec;
    const rawEntries = 'kind' in rowsSpec ? Object.entries(rowsSpec.queries) : ([['', rowsSpec]] as const);
    const needsDef = rawEntries.some(([, e]) => e.dynamicWhere);
    if (needsDef && !pageDef?.rows) return { isMap, waiting: true, entries: [] as const, allSkipped: false };
    const runtimeMap = isMap ? (pageDef?.rows as Readonly<Record<string, RuntimeRowsEntry>> | undefined) : undefined;
    const runtimeSingle = !isMap ? (pageDef?.rows as RuntimeRowsEntry | undefined) : undefined;
    const entries = rawEntries.map(([name, spec]) => {
      const rt = isMap ? runtimeMap?.[name] : runtimeSingle;
      if (typeof rt?.where === 'function') {
        const out = rt.where({ params: fullPlace });
        if (out === false) return { name, spec, skipped: true, where: undefined as Readonly<Record<string, unknown>> | undefined };
        return { name, spec, skipped: false, where: out };
      }
      return {
        name,
        spec,
        skipped: false,
        where: (rt?.where as Readonly<Record<string, unknown>> | undefined) ?? spec.where,
      };
    });
    return { isMap, waiting: false, entries, allSkipped: entries.every((e) => e.skipped) };
  }, [rowsSpec, pageDef, fullPlace]);
  const loaded = useQuery({
    queryKey: pageLoadKey(host.scope, frame.view, frame.loader ?? '', loaderPlace),
    queryFn: async () => (await host.load(frame.view, loaderPlace, frame.loader)) ?? null,
    enabled: frame.loader !== undefined,
    placeholderData: keepPreviousData,
  });
  const boundRecord = useQuery({
    queryKey: [
      'mistri-page-record',
      ...host.scope,
      frame.view,
      rec?.from ?? '',
      recordLookup?.natural ?? null,
      recordLookup?.value ?? null,
      rec?.show ?? null,
      rec?.include ?? null,
    ],
    queryFn: async () => {
      if (!rec || !recordLookup) return null;
      if (recordLookup.natural) {
        const reply = await host.rows(rec.from, {
          keys: true,
          page: frame.view,
          where: { [recordLookup.natural]: recordLookup.value },
          limit: 1,
          ...(rec.show ? { show: rec.show } : {}),
          ...(rec.include ? { include: rec.include } : {}),
        });
        const row = reply.rows[0];
        return row ? sameReads(row, reply) : null;
      }
      return (
        (await host.record(rec.from, recordLookup.value, rec.show, {
          page: frame.view,
          ...(rec.include ? { include: rec.include } : {}),
        })) ?? null
      );
    },
    enabled: rec !== undefined && recordLookup !== undefined,
    placeholderData: keepPreviousData,
  });
  const boundRows = useQuery({
    queryKey: [
      'mistri-page-rows',
      ...host.scope,
      frame.view,
      rowsPlan?.isMap ?? false,
      rowsPlan?.entries.map((e) => [
        e.name,
        e.spec.from,
        e.skipped,
        e.where ?? null,
        e.spec.query ?? null,
        e.spec.show ?? null,
        e.spec.include ?? null,
        e.spec.sort ?? null,
        e.spec.limit ?? null,
      ]) ?? null,
    ],
    queryFn: async (): Promise<readonly UiRow[] | Readonly<Record<string, readonly UiRow[]>>> => {
      if (!rowsPlan || rowsPlan.waiting) return rowsPlan?.isMap ? {} : [];
      const fetchOne = async (entry: (typeof rowsPlan.entries)[number]) => {
        if (entry.skipped) return [] as readonly UiRow[];
        const reply = await host.rows(entry.spec.from, {
          keys: true,
          page: frame.view,
          ...(entry.where ? { where: entry.where } : {}),
          ...(entry.spec.query ? { query: entry.spec.query } : {}),
          ...(entry.spec.show ? { show: entry.spec.show } : {}),
          ...(entry.spec.include ? { include: entry.spec.include } : {}),
          ...(entry.spec.sort ? { sort: entry.spec.sort } : {}),
          ...(entry.spec.limit !== undefined ? { limit: entry.spec.limit } : {}),
        });
        return sameReads(reply.rows, reply);
      };
      if (rowsPlan.isMap) {
        const pairs = await Promise.all(rowsPlan.entries.map(async (entry) => [entry.name, await fetchOne(entry)] as const));
        const activeSources = pairs.filter((_, i) => !rowsPlan.entries[i]!.skipped).map(([, rows]) => rows);
        return combineReads(Object.fromEntries(pairs), activeSources);
      }
      return rowsPlan.entries[0] ? fetchOne(rowsPlan.entries[0]) : [];
    },
    enabled: rowsPlan !== null && !rowsPlan.waiting && !rowsPlan.allSkipped,
    placeholderData: keepPreviousData,
  });
  const emptyRows = useMemo(
    () => (rowsPlan?.isMap ? Object.fromEntries(rowsPlan.entries.map((e) => [e.name, [] as readonly UiRow[]])) : ([] as readonly UiRow[])),
    [rowsPlan],
  );
  const rowsPending = rowsPlan !== null && (rowsPlan.waiting || (!rowsPlan.allSkipped && boundRows.data === undefined));
  const resolvedRows = rowsPlan ? (rowsPlan.allSkipped ? emptyRows : (boundRows.data ?? emptyRows)) : undefined;
  const seoOwned = useRef<{ title: boolean; prevDescription?: string | null; createdMeta?: HTMLMetaElement }>({ title: false });
  useEffect(
    () => () => {
      const owned = seoOwned.current;
      if (owned.title) {
        shellRoot().removeAttribute('data-seo-title');
        owned.title = false;
      }
      if (owned.createdMeta) {
        owned.createdMeta.remove();
        owned.createdMeta = undefined;
        owned.prevDescription = undefined;
      } else if (owned.prevDescription !== undefined) {
        const meta = shellQuery<HTMLMetaElement>('meta[name="description"]');
        if (meta) {
          if (owned.prevDescription === null) meta.removeAttribute('content');
          else meta.setAttribute('content', owned.prevDescription);
        }
        owned.prevDescription = undefined;
      }
    },
    [componentId],
  );
  /* Sync SPA tab title and meta description from static or dynamic `definePage({ seo })` once data/record/rows settle. */
  useEffect(() => {
    if (
      !pageSeo ||
      (frame.loader !== undefined && loaded.data === undefined) ||
      (rec && recordLookup !== undefined && boundRecord.data === undefined) ||
      rowsPending
    )
      return;
    let resolved: { title?: unknown; description?: unknown } | undefined;
    try {
      const value =
        typeof pageSeo === 'function'
          ? (pageSeo as (ctx: { data: unknown; record?: unknown; rows?: unknown; params: Record<string, string> }) => unknown)({
              data: loaded.data ?? null,
              ...(rec ? { record: recordLookup !== undefined ? (boundRecord.data ?? null) : null } : {}),
              ...(rowsSpec ? { rows: resolvedRows ?? emptyRows } : {}),
              params: fullPlace,
            })
          : pageSeo;
      if (value && typeof value === 'object') resolved = value as { title?: unknown; description?: unknown };
    } catch {
      return;
    }
    if (!resolved) return;
    if (typeof resolved.title === 'string' && resolved.title.trim()) {
      const site = host.branding().name || host.deployment().name || '';
      const rawTitle = resolved.title.trim();
      shellRoot().setAttribute('data-seo-title', '');
      seoOwned.current.title = true;
      setTabTitle(site && !rawTitle.includes(site) ? `${rawTitle} · ${site}` : rawTitle);
    } else if (seoOwned.current.title) {
      shellRoot().removeAttribute('data-seo-title');
      seoOwned.current.title = false;
    }
    if (typeof resolved.description === 'string') {
      let meta = shellQuery<HTMLMetaElement>('meta[name="description"]');
      if (!meta && typeof document !== 'undefined' && document.head) {
        meta = document.createElement('meta');
        meta.name = 'description';
        document.head.appendChild(meta);
        seoOwned.current.createdMeta = meta;
      }
      if (meta) {
        if (seoOwned.current.prevDescription === undefined) {
          seoOwned.current.prevDescription = seoOwned.current.createdMeta === meta ? null : meta.getAttribute('content');
        }
        meta.setAttribute('content', resolved.description);
      }
    }
  }, [
    pageSeo,
    frame.loader,
    loaded.data,
    rec,
    recordLookup,
    boundRecord.data,
    rowsSpec,
    rowsPending,
    resolvedRows,
    emptyRows,
    fullPlace,
    host,
  ]);
  if (!section.component) return null;
  const failedQuery =
    frame.loader !== undefined && loaded.isError
      ? loaded
      : rec !== undefined && recordLookup !== undefined && boundRecord.isError
        ? boundRecord
        : rowsPlan !== null && !rowsPlan.waiting && !rowsPlan.allSkipped && boundRows.isError
          ? boundRows
          : undefined;
  const wrapLayouts = (content: ReactNode): ReactNode => {
    let wrapped = content;
    if (layoutIds?.length) {
      for (let i = layoutIds.length - 1; i >= 0; i--) {
        const id = layoutIds[i]!;
        wrapped = (
          <LayoutBody key={id} id={id} path={frame.view}>
            {wrapped}
          </LayoutBody>
        );
      }
    }
    return wrapped;
  };
  if (failedQuery) return wrapLayouts(<Problem text={failedQuery.error.message} retry={() => void failedQuery.refetch()} />);
  if (
    (frame.loader !== undefined && loaded.data === undefined) ||
    (rec !== undefined && recordLookup !== undefined && boundRecord.data === undefined) ||
    rowsPending
  ) {
    const pendingContent =
      typeof pageDef?.loading === 'function' ? (
        <div className="custom-room" data-component={section.component.id} role="status" aria-busy="true">
          <UiSurfaceSeamContext.Provider value={mistriSurfaceSeam}>
            <ComponentStyleScope.Provider value={section.component.id}>
              {pageDef.loading({ params: fullPlace })}
            </ComponentStyleScope.Provider>
          </UiSurfaceSeamContext.Provider>
        </div>
      ) : (
        <div className="sk-bar" style={{ minBlockSize: 'var(--space-8)' }} role="status" aria-label={say('common.loading')} />
      );
    return wrapLayouts(pendingContent);
  }
  const refresh = () => {
    if (frame.loader !== undefined) void loaded.refetch();
    if (rec !== undefined && recordLookup !== undefined) void boundRecord.refetch();
    if (rowsPlan !== null && !rowsPlan.waiting && !rowsPlan.allSkipped) void boundRows.refetch();
  };
  const isFetching =
    (frame.loader !== undefined && loaded.isFetching) ||
    (rec !== undefined && recordLookup !== undefined && boundRecord.isFetching) ||
    (rowsPlan !== null && !rowsPlan.waiting && !rowsPlan.allSkipped && boundRows.isFetching);
  const isPlaceholderData =
    (frame.loader !== undefined && loaded.isPlaceholderData) ||
    (rec !== undefined && recordLookup !== undefined && boundRecord.isPlaceholderData) ||
    (rowsPlan !== null && !rowsPlan.waiting && !rowsPlan.allSkipped && boundRows.isPlaceholderData);
  return wrapLayouts(
    <CustomBody
      id={section.component.id}
      className="custom-room"
      given={{
        props: section.props ?? {},
        data: loaded.data ?? null,
        params: fullPlace,
        ...(rec ? { record: recordLookup !== undefined ? (boundRecord.data ?? null) : null } : {}),
        ...(rowsSpec ? { rows: resolvedRows ?? emptyRows } : {}),
        refresh,
        isFetching,
        isPlaceholderData,
      }}
    />,
  );
}

/** The ops-board clock, as the dashboard's own sections keep it. */
const every = (refresh?: number) => (refresh ? Math.max(refresh, 5) * 1000 : false);

/**
 * A custom section on a dashboard: each read is a rows section in all but
 * drawing, so the reader's window and picks narrow it exactly as they narrow
 * one, and the refresh clock refetches it. Titled like the others.
 */
export function CustomDashSection({
  section,
  windowNow,
  picks,
  refresh,
  aside = false,
}: {
  section: Section;
  windowNow: string | null;
  picks: Picks;
  refresh?: number;
  /** Drawn in the dashboard's aside: the component is told its region, as a page's is. */
  aside?: boolean;
}) {
  return <DashReads section={section} windowNow={windowNow} picks={picks} refresh={refresh} aside={aside} />;
}

function DashReads({
  section,
  windowNow,
  picks,
  refresh,
  aside,
}: {
  section: Section;
  windowNow: string | null;
  picks: Picks;
  refresh?: number;
  aside: boolean;
}) {
  /* A read's query may name the window's edges (`starts_at >= window.start`): bound to the reader's window as the
     component is handed it, or all time's (dashboardAsks.ts). */
  const zone = formatTimezone();
  const edges = useMemo(() => (windowNow ? windowBounds(windowNow, zonedNow(zone, appNow())) : undefined), [windowNow, zone]);
  const edged = (query: string | undefined) => boundWindowEdges(query, edges);
  const asked = useMemo(
    () =>
      Object.entries(section.reads ?? {}).map(([name, read]) => {
        const narrowed = picked(
          windowed(
            { kind: 'rows', table: read.table, query: edged(read.query), over: read.over, windowBase: edged(read.windowBase) },
            windowNow,
          ),
          picks,
        );
        return {
          name,
          base: read.table,
          show: read.show,
          query: [narrowed.query ?? '', read.sort ? `sort ${read.sort}` : ''].join(' ').trim(),
          limit: read.limit ?? 20,
        };
      }),
    [section.reads, windowNow, picks, edges],
  );
  /* Each total is a metric or a breakdown in all but drawing: the window and the picks narrow it as they narrow one,
     and it is asked with the dashboard's other figures in one request (breakdownBatch.ts). */
  const askedTotals = useMemo(
    () =>
      Object.entries(section.aggregates ?? {}).map(([name, total]) => {
        const narrowed = picked(
          windowed(
            { kind: 'metric', table: total.table, query: edged(total.query), over: total.over, windowBase: edged(total.windowBase) },
            windowNow,
          ),
          picks,
        );
        const grouped = total.by !== undefined;
        const text = grouped
          ? breakdownText({ table: total.table, query: narrowed.query, measure: total.measure, by: total.by }, groupsAsked(total.limit))
          : measureText({ table: total.table, measure: total.measure }, narrowed.query);
        return { name, text, grouped };
      }),
    [section.aggregates, windowNow, picks, edges],
  );
  const totals = useQuery({
    queryKey: ['dash-custom', 'totals', section.component?.id, askedTotals],
    refetchInterval: every(refresh),
    placeholderData: keepPreviousData,
    enabled: askedTotals.length > 0,
    queryFn: async () => {
      const settled = await Promise.all(
        askedTotals.map(async ({ name, text, grouped }) => {
          const reply = await batchedBreakdown<Reply>({ text });
          return { name, value: figures(reply, grouped), source: reply };
        }),
      );
      return combineReads(
        Object.fromEntries(settled.map((s) => [s.name, s.value])) as Record<string, TotalValue | TotalGroup[]>,
        settled.map((s) => s.source),
      );
    },
  });
  const reads = useQuery({
    queryKey: ['dash-custom', section.component?.id, asked],
    refetchInterval: every(refresh),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const settled = await Promise.all(
        asked.map(async ({ name, base, show, query, limit }) => {
          const got = await api('/api/view/run', {
            count: 'none',
            ...(query ? { query } : {}),
            view: { id: `dash:custom:${name}`, name, base, columns: show.map((path) => ({ path })), limit },
          });
          return {
            name,
            value: rowsByPath(show, got, say('theRowsCouldNotBeRead', { name }), { schema: state.schema, base }),
            source: got,
          };
        }),
      );
      return combineReads(
        Object.fromEntries(settled.map((s) => [s.name, s.value])) as Record<string, UiRow[]>,
        settled.map((s) => s.source),
      );
    },
  });
  if (!section.component) return null;
  /* Worked out as the server worked out the reads' `over = <phrase>`, against the App's today, so the bounds a
     component says are the ones its rows were narrowed to. */
  const bounds = windowNow ? windowBounds(windowNow, zonedNow(zone, appNow())) : undefined;
  /* Loading and a failed read are said as a record page's section says them (PageSectionBox): its skeleton bar under
     the title, then the problem in place of the drawing, with a retry. */
  let body: ReactNode;
  if (reads.isPending || (askedTotals.length > 0 && totals.isPending))
    body = <div className="sk-bar" style={{ minBlockSize: 'var(--space-8)' }} role="status" aria-label={say('common.loading')} />;
  else if (reads.isError || totals.isError) {
    const failed = (reads.isError ? reads : totals) as typeof reads;
    body = <Problem text={(failed.error as Error).message} retry={() => void failed.refetch()} />;
  } else {
    const rows = reads.data ?? {};
    body = (
      <CustomBody
        id={section.component.id}
        given={{
          record: undefined,
          rows,
          figures: totals.data ?? {},
          props: section.props ?? {},
          section: { title: section.title, width: section.width ?? 'full', region: aside ? 'aside' : 'main' },
          state: stateOf(undefined, rows, false),
          ...(windowNow ? { period: windowNow } : {}),
          ...(bounds ? { window: bounds } : {}),
        }}
      />
    );
  }
  return (
    <>
      {section.title ? <h2 className="page-section-title">{section.title}</h2> : null}
      {body}
    </>
  );
}
