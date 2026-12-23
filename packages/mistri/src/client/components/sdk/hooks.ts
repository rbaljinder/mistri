/**
 * The hooks a custom component reads and moves with. The declared reads of a
 * `custom()` section are the first way to data — checked at load, planned,
 * narrowed by the dashboard's window — and these are the escape hatch for
 * what a component asks for itself: rows, one record or a breakdown of an App
 * resource, by the resource's own name, never a table or SQL.
 *
 * Every read is an ordinary request through the page's session, authorized
 * on the server like any other: role grants, field projection, row policy.
 * These names narrow what a component asks for; they are not the boundary.
 * Reads go through the page's one query cache, keyed by the reader, so a
 * sign-out or a switch of account never serves one reader's rows to another.
 */
import { useCallback, useContext, useEffect, useId, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { Tone } from '@mistriwork/ui';
import { keepPreviousData, useInfiniteQuery, useQuery, type UseQueryResult } from '@tanstack/react-query';
import {
  defaultCurrency,
  formatAbsolute,
  formatDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  formatPercent,
  formatRelativeDay,
  formatTimezone,
  formatWholeMoney,
} from '@mistriwork/kit/client/locale.js';
import { minorFigure } from '@mistriwork/engine/shared/money.js';
import { formatColumnValue } from '@mistriwork/kit/client/components/valueModel.js';
import { herePath } from '@mistriwork/kit/client/addressMount.js';
import { registerAssistantContext, subscribeAssistantDoor } from '../assistantDoor.js';
import { notePageLoad } from '../../pageLoadHints.js';
import {
  UiPageContext,
  UiSizeContext,
  type UiPageFrame,
  type UiAddress,
  useHostIfAny,
  useUiHost,
  type OpenMode,
  type UiOpenViewOptions,
  type UiBreakdownOptions,
  type UiChoice,
  type UiCommandHandle,
  type UiCommandOptions,
  type UiCommandOutcome,
  type UiCommandRef,
  type UiCommandReview,
  type UiFormHandle,
  type UiFormOutcome,
  type UiFormState,
  type UiLook,
  type UiLookControls,
  type UiRow,
  type UiRowsOptions,
  type UiSize,
  type UiViewer,
} from './context.js';
import { say } from '../../copy/components/components/sdk/hooks.js';
import { filledHookRows } from '../bucketFill.js';
import { reviewFresh, subscribeReviews } from '../../commandReviews.js';
import { messageLanguage, subscribeMessages } from '@mistriwork/kit/client/messages.js';
import type { AppFlagReader, AppFlagValue } from '../../../shared/appFlagValues.js';

/** Reads are render-local until React commits this exact render. Suspended or
 * abandoned renders share no consumption set with the committed tree. No ref or
 * memoized mutable set: concurrent work must not leak reads into another effect. */
export function useFlags<V = Readonly<Record<string, AppFlagValue>>>(): AppFlagReader<V> {
  const source = useUiHost().flags;
  const reader = useSyncExternalStore(source.subscribe, source.snapshot, source.snapshot);
  useEffect(() => {
    void source.load();
  }, [source, reader]);
  const used = new Set<string>();
  let committed = false;
  useEffect(() => {
    committed = true;
    if (used.size) source.commitUse?.(reader, [...used]);
  });
  return Object.freeze({
    get ready() {
      return reader.ready;
    },
    get(key: string) {
      const value = reader.get(key);
      if (!committed) used.add(key);
      return value;
    },
  }) as AppFlagReader<V>;
}

/** Call start from an authored interaction, never an effect or page load.
 * The server cookie is opaque; this does not sign in or grant App access. */
export function useVisitor(): { start(selection?: { readonly form?: string; readonly address?: string }): Promise<void> } {
  const source = useUiHost().flags;
  return useMemo(
    () => ({
      async start(selection?: { readonly form?: string; readonly address?: string }) {
        if (!source.establishVisitor) throw new Error(say('visitorUnavailable'));
        await source.establishVisitor(selection);
      },
    }),
    [source],
  );
}

/** Emit a custom event the App declared in `analytics.events`: `useAnalytics().emit('compare-opened', { vehicleId })`.
 * Fire-and-forget from an event handler. The server keeps only the declared name and fields, and takes who it
 * was from the session or visitor cookie, never from here. */
export function useAnalytics(): { emit(name: string, fields?: Readonly<Record<string, string | number | boolean>>): void } {
  const source = useUiHost().analytics;
  return useMemo(
    () => ({ emit: (name: string, fields?: Readonly<Record<string, string | number | boolean>>) => source.emit(name, fields) }),
    [source],
  );
}

/* A free-form page reads what it declared (definePage, `reads`): any other
   resource is a mistake said here, before the server refuses it as a denial
   for a reader who cannot read it — and it is the page's read, so the
   request says which page asks. Outside a page a component may name any
   resource. */
export function useDeclared(resource: string, optional = false): string | undefined {
  const page = useContext(UiPageContext);
  if (page && !page.reads.includes(resource)) {
    /* An optional read (`optionalReads`) is the page's to ask only as one: some reader of the page is refused it. */
    if (!page.optionalReads?.includes(resource))
      throw new Error(say('thePageReadsIsNotOne', { label: page.label, map: page.reads.map((name) => `"${name}"`).join(', '), resource }));
    if (!optional) throw new Error(say('thePageReadsOptionally', { label: page.label, resource }));
  }
  return page?.view;
}

/* An optional read of a resource this reader's catalog does not hold (a page's `optionalReads`, for a role without the
   grant): refused, and nothing is asked of the server, which would refuse it before reading (http/pageLoad.ts). */
function useClosed(resource: string, optional: boolean): boolean {
  const host = useUiHost();
  return optional && host.served?.(resource) === false;
}

/**
 * A read's freshness beside its data. `isPending` is the first read, with nothing to draw yet; `isFetching` is any read
 * under way, a background refresh included. A refresh that fails keeps the last good data and says so (`isStale`,
 * `refreshError`), so a component never shows it as fresh nor swaps a finished screen for a note. Each read is
 * consistent on its own: two hooks are two reads, with no snapshot across them.
 */
interface UiReadState {
  isFetching: boolean;
  isStale: boolean;
  refreshError: Error | null;
}

/* TanStack's own `isStale` is "older than its stale time", which every read here always is (no stale time is set):
   the one a component can act on is whether the data it holds failed to refresh. */
function withReadState<T>(result: UseQueryResult<T>): UseQueryResult<T> & UiReadState {
  return { ...result, isStale: result.isRefetchError, refreshError: result.isRefetchError ? result.error : null };
}

/** How far a `useRows` read has paged: the page size asked, whether the server holds more, and its count where it made one. */
interface UiRowsPaging {
  limit: number;
  hasMore: boolean;
  /** Only from a count the server made; never a page's length. */
  total?: number;
}

/* A refusal is the reader's grant, not a failure: the read answered 401 (signed out) or 403 (not this reader's). */
const refusedRead = (error: unknown) => [401, 403].includes((error as { status?: number } | null)?.status ?? 0);

/** A name the server would not give is null, and kept. One the network dropped is thrown: kept as null, it was drawn as
 * "not available" long after the connection was back, and thrown it is asked again then. */
export const unnamed = (error: unknown): null => {
  if (error instanceof TypeError) throw error;
  return null;
};

/** What an `optional: true` read adds: the reader was refused it (401 or 403), which is neither an error nor an empty result. */
export interface UiRefusable {
  refused: boolean;
}

/** What `useRows` holds: the rows read so far, the read's state, and `more()` for the next page. */
export interface UiRowsQuery extends UiReadState {
  data: UiRow[] | undefined;
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  refetch(): unknown;
  page: UiRowsPaging;
  /** Reads the next `limit` rows onto the end; nothing while there are none or one is already under way. */
  more(): void;
}

const ROWS_LIMIT = 20;

/* A row remembers the resource it was read from, out of sight (not a key, never in a spread or a JSON), so a button on
   it names its row by that resource's title whether or not the page wraps the row in a List or a Scope. */
const ROW_RESOURCE = Symbol.for('mistri.row.resource');
function rowOf<R extends object>(resource: string, row: R): R {
  if (!Object.hasOwn(row, ROW_RESOURCE)) Object.defineProperty(row, ROW_RESOURCE, { value: resource });
  return row;
}
/** The resource a row was read from (`useRows`), where it was read that way. */
export const resourceOfRow = (row: object): string | undefined => (row as { [ROW_RESOURCE]?: string })[ROW_RESOURCE];

/**
 * Rows of one App resource: `useRows('pay_run', { query: 'status = review', show: ['title', 'net_total'], sort: 'pay_date desc', limit: 12 })`.
 * Each row carries its resource's key columns beside `show`. The first `limit` rows (20 unless said); `page.hasMore` says whether the server holds more, and `more()` reads them.
 */
export function useRows(resource: string, options: UiRowsOptions & { enabled?: boolean; optional: true }): UiRowsQuery & UiRefusable;
export function useRows(resource: string, options?: UiRowsOptions & { enabled?: boolean; optional?: false }): UiRowsQuery;
export function useRows(
  resource: string,
  options: UiRowsOptions & { enabled?: boolean; optional?: boolean } = {},
): UiRowsQuery & UiRefusable {
  const host = useUiHost();
  const { enabled: wanted = true, optional = false, offset: _offset, pollInterval, ...rest } = options;
  const pageCtx = useContext(UiPageContext);
  const declared = useDeclared(resource, optional);
  const closed = useClosed(resource, optional);
  const enabled = wanted && !closed;
  /* A row always carries its key columns beside `show`, as a `List`'s do: whether `row.id` is there never depends on
     what `show` happened to name. The read is the reader's own, so no column is widened past what `show` could name. */
  const asked = declared ? { ...rest, keys: true, page: declared } : { ...rest, keys: true };
  const hostAsked = pageCtx?.optionalReads?.length ? { ...asked, optionalReads: pageCtx.optionalReads } : asked;
  const limit = rest.limit ?? ROWS_LIMIT;
  const queryKey = ['mistri-ui', 'rows', ...host.scope, resource, asked] as const;
  host.ssrPrefetch?.(queryKey, () => host.rows(resource, hostAsked), enabled, true);
  const refetchInterval =
    typeof pollInterval === 'number' && pollInterval > 0
      ? () => (typeof document !== 'undefined' && document.hidden ? false : pollInterval)
      : false;
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) =>
      host.rows(resource, { ...hostAsked, ...(pageParam ? { offset: pageParam } : {}), ...(signal ? { signal } : {}) }),
    initialPageParam: 0,
    /* The next page starts where the rows read so far end: a refresh re-reads every page from the first. */
    getNextPageParam: (last, pages) => (last.more ? pages.reduce((sum, one) => sum + one.rows.length, 0) : undefined),
    enabled,
    refetchInterval,
    refetchIntervalInBackground: false,
  });
  const pages = query.data?.pages;
  const data = useMemo(() => pages?.flatMap((one) => one.rows).map((row) => rowOf(resource, row)), [pages, resource]);
  const total = pages?.[pages.length - 1]?.total;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  const more = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const failedOver = query.isRefetchError || query.isFetchNextPageError;
  /* Under `optional` a refusal is a state to draw, never a failure: no error, no rows kept from before the grant went. */
  const refused = closed || (optional && query.isError && refusedRead(query.error));
  return {
    data: refused ? undefined : data,
    refused,
    /* A closed read is never asked, so it is settled as it stands: refused, not waiting. */
    isPending: query.isPending && !closed,
    isFetching: query.isFetching,
    isError: query.isError && !refused,
    error: refused ? null : query.error,
    isStale: query.isRefetchError && !refused,
    refreshError: failedOver && !refused ? query.error : null,
    refetch: query.refetch,
    page: { limit, hasMore: hasNextPage, ...(total === undefined ? {} : { total }) },
    more,
  };
}

/* A read that may be refused, as `optional: true` says it: a 401 or 403 is `refused`, never an error, and keeps no data. */
function optionally<T>(
  result: UseQueryResult<T> & UiReadState,
  optional: boolean,
  closed = false,
): UseQueryResult<T> & UiReadState & UiRefusable {
  const refused = closed || (optional && result.isError && refusedRead(result.error));
  if (!refused) return { ...result, refused: false };
  return {
    ...result,
    refused,
    /* A closed read is never asked, so it is settled as it stands: refused, not waiting. */
    ...(closed ? { isPending: false, isLoading: false } : {}),
    data: undefined,
    isError: false,
    isRefetchError: false,
    error: null,
    isStale: false,
    refreshError: null,
  } as unknown as UseQueryResult<T> & UiReadState & UiRefusable;
}

/**
 * One record of an App resource by its key: `useRecord('employee', { id: 4 }, ['name', 'title'])`. With
 * `{ optional: true }` a refusal (401, 403) is `refused: true`, not an error: `useRecord('employee', key, undefined, { optional: true })`.
 */
export function useRecord(
  resource: string,
  key: Readonly<Record<string, unknown>> | string | number | null | undefined,
  showOrOptions:
    | readonly string[]
    | {
        readonly show?: readonly string[];
        readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
        readonly optional: true;
      }
    | undefined,
  options?: { optional?: boolean; include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec },
): UseQueryResult<UiRow | null> & UiReadState & UiRefusable;
export function useRecord(
  resource: string,
  key: Readonly<Record<string, unknown>> | string | number | null | undefined,
  showOrOptions?:
    | readonly string[]
    | {
        readonly show?: readonly string[];
        readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
        readonly optional?: false;
      },
  options?: { optional?: false; include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec },
): UseQueryResult<UiRow | null> & UiReadState;
export function useRecord(
  resource: string,
  key: Readonly<Record<string, unknown>> | string | number | null | undefined,
  showOrOptions?:
    | readonly string[]
    | {
        readonly show?: readonly string[];
        readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
        readonly optional?: boolean;
      },
  options: { optional?: boolean; include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec } = {},
): UseQueryResult<UiRow | null> & UiReadState & UiRefusable {
  const isOpts = Boolean(showOrOptions && !Array.isArray(showOrOptions));
  const recordOpts = isOpts
    ? (showOrOptions as {
        readonly show?: readonly string[];
        readonly include?: import('@mistriwork/engine/shared/viewInclude.js').ViewIncludeSpec;
        readonly optional?: boolean;
      })
    : undefined;
  const show = isOpts ? recordOpts?.show : (showOrOptions as readonly string[] | undefined);
  const include = recordOpts?.include ?? options.include;
  const optional = recordOpts?.optional === true || options.optional === true;
  const host = useUiHost();
  const pageCtx = useContext(UiPageContext);
  const page = useDeclared(resource, optional);
  const closed = useClosed(resource, optional);
  const queryKey = ['mistri-ui', 'record', ...host.scope, resource, key, show, include, page] as const;
  const enabled = key !== undefined && key !== null && !closed;
  const readRecord = async (signal?: AbortSignal) =>
    (await host.record(resource, key!, show, {
      ...(page ? { page } : {}),
      ...(pageCtx?.optionalReads?.length ? { optionalReads: pageCtx.optionalReads } : {}),
      ...(include ? { include } : {}),
      ...(signal ? { signal } : {}),
    })) ?? null;
  host.ssrPrefetch?.(queryKey, () => readRecord(), enabled);
  return optionally(
    withReadState(
      useQuery({
        queryKey,
        queryFn: ({ signal }) => readRecord(signal),
        enabled,
      }),
    ),
    optional,
    closed,
  );
}

/** A breakdown's row: the server's own keys, and the measure as `value` and the group's size as `count` under fixed names. */
export type UiBreakdownRow = UiRow & { value: number; count: number };

/* The measure asked with the group's size beside it, so every row carries `count` whatever was measured. */
const withCount = (measure: string | undefined): string | undefined =>
  measure === undefined || measure.split(',').some((each) => each.trim() === 'count') ? measure : `${measure}, count`;

/* The server keys a row by its groups, then its measures as written (`sum(net)`, or an alias), then any labels: the
   first measure is the column after the groups, which no spelling of it can move. */
function typedRow(row: UiRow, groups: number): UiBreakdownRow {
  const first = Object.keys(row)[groups];
  return { ...row, value: Number(first === undefined ? 0 : row[first]), count: Number(row.count ?? 0) };
}

/**
 * A resource's rows grouped and measured: `useBreakdown('pay_stub', { by: 'status', measure: 'sum net' })`.
 * Each row is keyed as the server names its columns: the groups by their paths (`status`, `day(moved_at)`),
 * the measure as written (`count`, `sum(net)`, `max(on_hand_after)`); beside them, the measure is `value` and the
 * group's size `count`, so a caller reads both without spelling the server's key.
 */
export function useBreakdown(
  resource: string,
  options: UiBreakdownOptions & { optional: true },
): UseQueryResult<UiBreakdownRow[]> & UiReadState & UiRefusable;
export function useBreakdown(
  resource: string,
  options: UiBreakdownOptions & { optional?: false },
): UseQueryResult<UiBreakdownRow[]> & UiReadState;
export function useBreakdown(
  resource: string,
  options: UiBreakdownOptions & { optional?: boolean },
): UseQueryResult<UiBreakdownRow[]> & UiReadState & UiRefusable {
  const host = useUiHost();
  const { optional = false, fill, ...rest } = options;
  const page = useDeclared(resource, optional);
  const closed = useClosed(resource, optional);
  const measure = withCount(rest.measure);
  const asked = { ...rest, ...(measure === undefined ? {} : { measure }), ...(page ? { page } : {}) };
  const groups = rest.by.split(',').length;
  /* The fill is the client's (bucketFill.ts), not the server's: one answer serves every fill, and the server is asked
     what it holds. Its select is held while the read is, so a page's paint does not refill the same rows. The fill
     runs on the server's keys, before the rows are typed, so a filled period gets its `value` and `count` too. */
  const { by, query } = rest;
  const written = rest.measure;
  const typed = useCallback(
    (rows: UiRow[]) => filledHookRows(rows, { by, measure: written, query, fill }).map((row) => typedRow(row as UiRow, groups)),
    [by, written, query, fill, groups],
  );
  const queryKey = ['mistri-ui', 'breakdown', ...host.scope, resource, asked] as const;
  host.ssrPrefetch?.(queryKey, () => host.breakdown(resource, asked), !closed);
  return optionally(
    withReadState(
      useQuery({
        queryKey,
        queryFn: ({ signal }) => host.breakdown(resource, signal ? { ...asked, signal } : asked),
        select: typed,
        enabled: !closed,
      }),
    ),
    optional,
    closed,
  );
}

/**
 * The address parameters a page holds, as one of its loaders is asked them: only the ones it has a value for, and of
 * those only the ones the loader says it reads (`defineLoader({ params })`), so a parameter it does not read — a
 * picked row, a view toggle — is no part of its cache entry and does not run it again. A loader that says none of
 * its own is asked the page's whole place, as every loader was.
 */
export const pageLoadPlace = (frame: UiPageFrame, loader?: string): Record<string, string> => {
  const read =
    loader !== undefined && frame.loaderParams && Object.hasOwn(frame.loaderParams, loader) ? frame.loaderParams[loader] : undefined;
  const names = read ? frame.params.filter((name) => read.includes(name)) : frame.params;
  return Object.fromEntries(names.flatMap((name) => (frame.get(name) === undefined ? [] : [[name, frame.get(name)!]])));
};

/* One entry per reader, page, loader and place: the page's `data` and `useLoader` of the same loader share it, and a
   command that commits reads again each one over a table it wrote (commandRefresh.ts). */
export const pageLoadKey = (scope: readonly unknown[], view: string, loader: string, place: Readonly<Record<string, string>>) =>
  ['mistri-page', 'load', ...scope, view, loader, place] as const;

/**
 * One of a page's loaders, by its name: `page.useLoader('dueFigure')`. Each loader has its own cache entry and its own
 * state, so a slow one does not hold another back, and it is asked again as the parameters it reads change in the
 * address and after a command the page runs writes a table it answers from, as the page's `data` and its rows are.
 * `data` is undefined while it loads.
 * `{ enabled: false }` asks nothing yet, for a page that settles a parameter after its first reads (which office, from
 * the list of them): the loader runs once, with the place the page settled on, not once before it and again after.
 */
export function useLoader(
  name: string,
  options: { enabled?: boolean; pollInterval?: number | false; keepPreviousData?: boolean } = {},
): UseQueryResult<unknown> & UiReadState {
  const host = useUiHost();
  const frame = useContext(UiPageContext);
  if (!frame) throw new Error(say('useloaderOutsideAPage'));
  const named = frame.loaders ?? [];
  if (!named.includes(name)) {
    throw new Error(
      say('thePageLoadsIsNotOne', {
        label: frame.label,
        map: named.length ? named.map((each) => `"${each}"`).join(', ') : say('noLoaders'),
        loader: name,
      }),
    );
  }
  const place = pageLoadPlace(frame, name);
  /* Whether it asked as it was first drawn, noted for the page's next entry to read it ahead or leave it held
     (pageLoadHints.ts). The page's `data` is not noted: the host reads that unasked. */
  const first = useRef(options.enabled ?? true);
  useEffect(() => {
    if (name !== frame.loader) notePageLoad(herePath(), name, first.current);
  }, [name, frame.loader]);
  const queryKey = pageLoadKey(host.scope, frame.view, name, place);
  const enabled = options.enabled ?? true;
  const pollInterval = options.pollInterval;
  const refetchInterval =
    typeof pollInterval === 'number' && pollInterval > 0
      ? () => (typeof document !== 'undefined' && document.hidden ? false : pollInterval)
      : false;
  host.ssrPrefetch?.(queryKey, async () => (await host.load(frame.view, place, name)) ?? null, enabled);
  return withReadState(
    useQuery({
      queryKey,
      queryFn: async ({ signal }) => (await host.load(frame.view, place, name, signal)) ?? null,
      ...(options.keepPreviousData === false ? {} : { placeholderData: keepPreviousData }),
      enabled,
      refetchInterval,
      refetchIntervalInBackground: false,
    }),
  );
}

/** What `page.useForm` holds: the declared form's draft as it stands, how its last opening ended, and the form itself. */
interface UiForm extends UiReadState {
  label: string;
  /** Whether this reader is served the form; one that is not (or a public form) opens as `openForm` does. */
  granted: boolean;
  steps: UiFormState['steps'];
  /** The open draft, as the form's own layout resumes it; null without one. */
  resume: UiFormState['draft'];
  /** Where the form opens: the step its draft reopens, or the first not saved; null at the review, or without a draft. */
  step: string | null;
  saved: readonly string[];
  /** The draft holds saved steps not yet submitted: leaving loses nothing, but they are not sent. */
  dirty: boolean;
  expiresAt: string | null;
  /** A submit sent and not yet known to have landed: `startOver()` refuses until it is. Not `isPending`, which is the
      first read of the draft with nothing to draw yet. */
  isSubmitting: boolean;
  /** How the form ended the last time this page opened it; null before. */
  outcome: UiFormOutcome | null;
  isPending: boolean;
  error: Error | null;
  /** The form over the page, filled with what was given (`at` a step its draft has reached); resolves as it closes, and
      the draft is read again. */
  open(input?: Readonly<Record<string, unknown>>, options?: { at?: string }): Promise<UiFormOutcome>;
  /** The form opened at a step its draft has reached (never past the first not saved). */
  goTo(step: string): Promise<UiFormOutcome>;
  /** The draft discarded, as the form's Start over does: false while a submit is pending, or without a draft. */
  startOver(): Promise<boolean>;
}

/**
 * One of the form views a page declares (`forms: ['apply']`): `const apply = page.useForm('apply')`. Its draft is the
 * one the form's own layout resumes, read through the same server and keys, so the page's "Continue your application"
 * and the form never disagree. Every submit is still the server's to grant.
 */
export function useForm(view: string): UiForm {
  const host = useUiHost();
  const handle = useMemo(() => host.form(view), [host, view]);
  // Kept with the form it is of, so no draw shows one form's ending as another's.
  const [ended, setEnded] = useState<{ by: UiFormHandle; outcome: UiFormOutcome } | null>(null);
  const currentHandle = useRef(handle);
  useEffect(() => {
    currentHandle.current = handle;
  }, [handle]);
  const read = withReadState(useQuery({ queryKey: ['mistri-ui', 'form', ...host.scope, view], queryFn: () => handle.state() }));
  const { refetch } = read;
  const opened = useCallback(
    async (input?: Readonly<Record<string, unknown>>, at?: string) => {
      const outcome = await handle.open(input, at === undefined ? {} : { at });
      // Whether or not the page is hidden: it is shown again with the state it has, and nothing tells it to read again.
      if (currentHandle.current === handle) {
        setEnded({ by: handle, outcome });
        void refetch();
      }
      return outcome;
    },
    [handle, refetch],
  );
  const state = read.data;
  return {
    label: state?.label ?? view,
    granted: state?.granted ?? false,
    steps: state?.steps ?? [],
    resume: state?.draft ?? null,
    step: state?.draft?.step ?? null,
    saved: state?.draft?.saved ?? [],
    dirty: (state?.draft?.saved.length ?? 0) > 0,
    expiresAt: state?.draft?.expiresAt ?? null,
    isSubmitting: state?.pending ?? false,
    outcome: ended?.by === handle ? ended.outcome : null,
    isPending: read.isPending,
    error: read.error,
    isFetching: read.isFetching,
    isStale: read.isStale,
    refreshError: read.refreshError,
    open: (input, options) => opened(input, options?.at),
    goTo: (step) => opened(undefined, step),
    startOver: async () => {
      const gone = await handle.startOver();
      if (currentHandle.current === handle) void refetch();
      return gone;
    },
  };
}

/** Where a component may send the reader: a record (as a page, a peek or a dialog), one of the App's views, or one of its forms in a dialog. */
export function useNavigate(): {
  openRecord(resource: string, key: Readonly<Record<string, unknown>>, options?: { mode?: OpenMode; label?: string }): void;
  openView(view: string, options?: UiOpenViewOptions): void;
  openForm(view: string, prefill?: Readonly<Record<string, string | number>>): void;
  openPage(name: string, params?: Readonly<Record<string, string>>): void;
  pageHref(name: string, params?: Readonly<Record<string, string>>): string;
  publicLink(view: string): string | undefined;
} {
  const host = useUiHost();
  /* One answer for both: the page's canonical address through the App's own rules, or a mistake said in words. */
  const pageHref = (name: string, params?: Readonly<Record<string, string>>): string => {
    const address = host.href({ kind: 'page', path: name, ...(params ? { params } : {}) });
    if (address === undefined) throw new Error(say('noAddressFor', { what: say('addressPage', { path: name }) }));
    return address;
  };
  return {
    openPage: (name, params) => host.follow(pageHref(name, params)),
    pageHref,
    openRecord: (resource, key, options) => host.openRecord(resource, key, options),
    openView: (view, options) => host.openView(view, options),
    openForm: (view, prefill) => host.openForm(view, prefill),
    publicLink: (view) => host.publicLink(view),
  };
}

/** An address on this origin written as a path (`/leads/4?tab=open`): never an absolute or protocol-relative one, which a
    sign-in's `then` must not be a way to follow (headlessLanding.js reads it, and sends a signed-in person there). */
// A browser drops tabs and newlines from an address, so `/\t/evil` would be read as `//evil`: refuse control characters too.
const inAppPath = (path: string): boolean =>
  path.startsWith('/') && !path.startsWith('//') && ![...path].some((c) => c === '\\' || c <= '\u001f' || c === '\u007f');

/**
 * The App's own addresses, as strings for an `<a href>` (and for an embedding app's navigator): `useHref().record('leads', { id: 4 })`.
 * Each is the one canonical address the router reads back (appAddress.ts). A view, page or record the App has no
 * address for is a mistake said here, not a link that goes nowhere.
 */
export function useHref(): {
  signIn(options?: { then?: string }): string;
  home(): string;
  view(view: string, params?: Readonly<Record<string, string>>): string;
  maybeView(view: string, params?: Readonly<Record<string, string>>): string | null;
  record(view: string, key: Readonly<Record<string, unknown>>, options?: { tab?: string; slug?: string }): string;
  maybeRecord(view: string, key: Readonly<Record<string, unknown>>, options?: { tab?: string; slug?: string }): string | null;
  page(path: string, params?: Readonly<Record<string, string | number>>, options?: { slug?: string }): string;
  maybePage(path: string, params?: Readonly<Record<string, string | number>>, options?: { slug?: string }): string | null;
} {
  const host = useUiHost();
  return useMemo(() => {
    const said = (to: UiAddress, what: string) => {
      const address = host.href(to);
      if (address === undefined) throw new Error(say('noAddressFor', { what }));
      return address;
    };
    const maybe = (to: UiAddress): string | null => host.href(to) ?? null;
    const normalizeParams = (params?: Readonly<Record<string, string | number>>): Readonly<Record<string, string>> | undefined => {
      if (!params) return undefined;
      let allStrings = true;
      for (const k in params) {
        if (Object.hasOwn(params, k) && typeof params[k] !== 'string') {
          allStrings = false;
          break;
        }
      }
      if (allStrings) return params as Readonly<Record<string, string>>;
      const out: Record<string, string> = {};
      for (const k in params) if (Object.hasOwn(params, k)) out[k] = String(params[k]);
      return out;
    };
    return {
      signIn: (options) => {
        const address = said({ kind: 'signIn' }, 'the sign-in');
        const then = options?.then;
        return then !== undefined && inAppPath(then) ? `${address}?then=${encodeURIComponent(then)}` : address;
      },
      home: () => said({ kind: 'home' }, say('addressHome')),
      view: (view, params) => said({ kind: 'view', view, ...(params ? { params } : {}) }, say('addressView', { view })),
      maybeView: (view, params) => maybe({ kind: 'view', view, ...(params ? { params } : {}) }),
      record: (view, key, options) =>
        said(
          { kind: 'record', view, key, ...(options?.tab ? { tab: options.tab } : {}), ...(options?.slug ? { slug: options.slug } : {}) },
          say('addressRecord', { view }),
        ),
      maybeRecord: (view, key, options) =>
        maybe({
          kind: 'record',
          view,
          key,
          ...(options?.tab ? { tab: options.tab } : {}),
          ...(options?.slug ? { slug: options.slug } : {}),
        }),
      page: (path, params, options) => {
        const normalized = normalizeParams(params);
        return said(
          { kind: 'page', path, ...(normalized ? { params: normalized } : {}), ...(options?.slug ? { slug: options.slug } : {}) },
          say('addressPage', { path }),
        );
      },
      maybePage: (path, params, options) => {
        const normalized = normalizeParams(params);
        return maybe({
          kind: 'page',
          path,
          ...(normalized ? { params: normalized } : {}),
          ...(options?.slug ? { slug: options.slug } : {}),
        });
      },
    };
  }, [host]);
}

/** The page's timeline composer, from a custom section beside it: `fill` puts a template's words in the box (and
    chooses Reply or Internal note, where the page offers it) for the reader to edit and send — it never sends. It
    answers false when the page draws no composer. */
export function useComposer(): { fill(text: string, options?: { mode?: 'reply' | 'note' }): boolean } {
  const host = useUiHost();
  return { fill: (text, options = {}) => host.fillComposer(text, options.mode) };
}

/**
 * The App's assistant, from a page: `open({ about: { table, id }, text })` opens its panel about the record the
 * person is on, named by the resource's `recordLabel`, with `text` in the box for them to edit and send (it never
 * sends). The record is read by the server as the reader: one they could not open is refused, and the panel says so.
 * `open` answers false, and `offered` is false, where the App serves this reader no assistant (none declared, not their
 * role, no model on the server), so a page draws its button only where it does something.
 */
export function useAssistant(): {
  offered: boolean;
  open(options?: { about?: { table: string; id: string | number }; text?: string; mode?: 'sidebar' | 'floating' | 'fullscreen' }): boolean;
} {
  const host = useUiHost();
  const offered = useSyncExternalStore(
    subscribeAssistantDoor,
    () => host.assistantOffered(),
    () => false,
  );
  return {
    offered,
    open: (options = {}) => {
      const { about, text, mode } = options;
      if (about !== undefined) {
        const id = about?.id;
        if (
          typeof about?.table !== 'string' ||
          !about.table ||
          !(typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)))
        )
          throw new Error(say('assistantAbout'));
      }
      if (text !== undefined && typeof text !== 'string') throw new Error(say('assistantText'));
      return host.openAssistant({
        ...(about ? { about: { table: about.table, id: about.id } } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(mode === 'sidebar' || mode === 'floating' || mode === 'fullscreen' ? { mode } : {}),
      });
    },
  };
}

/**
 * Register live client-side page state (such as active filters, selected rows, or a summary metric) as a
 * dismissible context chip in the assistant composer while this component stays mounted. Pass `null` or
 * `undefined` to clear it. Never grants extra authority: sent strictly as user-visible UI context.
 */
export function useAssistantContext(entry: { readonly label: string; readonly summary: string } | null | undefined): void {
  const id = useId();
  const label = entry?.label ?? '';
  const summary = entry?.summary ?? '';
  useEffect(() => {
    if (!label.trim() || !summary.trim()) return;
    return registerAssistantContext(id, { label, summary });
  }, [id, label, summary]);
}

/**
 * Where a file resource's row is served, for an `<img>`: `useFile('member_avatar')({ id: 4 }, { thumbnail: true })`.
 * In a tenant App the file is read on the reader's lease first, so the address is undefined until it lands, and the
 * component draws again then.
 */
export function useFile(
  resource: string,
): (key: Readonly<Record<string, unknown>>, options?: { thumbnail?: boolean }) => string | undefined {
  const host = useUiHost();
  useDeclared(resource);
  /* A new function once a file lands, so a component that keeps what it drew by this one draws again too. */
  const [landed, drawn] = useReducer((count: number) => count + 1, 0);
  return useCallback((key, options) => host.fileAddress(resource, key, options, drawn), [host, resource, landed]);
}

/** Who is reading: signed in or not, the signed-in account's id and the roles they hold here. Redraws when that changes. */
export function useViewer(): UiViewer {
  const host = useUiHost();
  const said = useSyncExternalStore(
    host.subscribeViewer,
    () => JSON.stringify(host.viewer()),
    () => '',
  );
  /* Parsed once for each reading, so `roles` (and the viewer) is the same array until who is reading, or what they hold,
     changes: an effect that depends on it runs when the reading changes, not on every draw. */
  return useMemo(() => (said ? (JSON.parse(said) as UiViewer) : host.viewer()), [said, host]);
}

const keyText = (key: Readonly<Record<string, unknown>>) =>
  JSON.stringify(
    Object.keys(key)
      .sort()
      .map((column) => [column, String(key[column])]),
  );

/** Why a command cannot be run on a record, before any click (`useCommand(...).reason(record)`). */
export type CommandUnavailable = 'signed-out' | 'not-granted' | 'unavailable';

/** A command as a component holds it (`useCommand`). */
interface UiCommand {
  label: string;
  granted: boolean;
  /** Whether running this command or action asks for confirmation before sending. */
  confirm: boolean;
  /** The resource whose records it runs on, where it has one (not public: `CommandButton` names its row from it). */
  resource?: string;
  /** Whether it is available on this record now; undefined until the server has said. */
  available(record: Readonly<Record<string, unknown>>): boolean | undefined;
  /**
   * Why it cannot be run on this record, said before any click: `'signed-out'`, `'not-granted'` (the
   * reader's role is not granted it), or `'unavailable'` (the server said its `when` does not hold for
   * this record and reader now); undefined while it can be, and until the server has said. Nothing the
   * page did not already know: a precondition only the command's handler checks is the App's to say.
   */
  reason(record: Readonly<Record<string, unknown>>): CommandUnavailable | undefined;
  /** Whether a run on this record is on its way. */
  isPending(record: Readonly<Record<string, unknown>>): boolean;
  run(
    record: Readonly<Record<string, unknown>>,
    input?: Readonly<Record<string, unknown>>,
    options?: UiCommandOptions,
  ): Promise<UiCommandOutcome>;
  open(
    record: Readonly<Record<string, unknown>>,
    input?: Readonly<Record<string, unknown>>,
    options?: UiCommandOptions,
  ): Promise<UiCommandOutcome>;
  /** What a review shows before the person confirms, and the token `run(record, input, { review })` pins it with. */
  prepare(
    record?: Readonly<Record<string, unknown>>,
    input?: Readonly<Record<string, unknown>>,
  ): Promise<UiCommandReview | Extract<UiCommandOutcome, { status: 'refused' }>>;
  /** Whether the last review `prepare` gave still stands; true before any. */
  reviewFresh: boolean;
  /**
   * The choices one of its inputs offers, as they were served with the command: a choice's declared options, or a
   * table's rows (`field.choice({ from })`) where they come with it — on a public page, read as the public reads them
   * and kept until a row changes, so the page draws its own select with no read of its own. Undefined for an input
   * that offers none, or whose rows its own form reads.
   */
  choices(field: string): readonly UiChoice[] | undefined;
}

/**
 * One of the App's commands, as its actions offer it, by name: `useCommand('reactToPost')`.
 * A command no action offers and a signed-in form does names no record: it
 * is sent as its form sends it, and the record handed in is not read.
 *
 * `run(record, input)` sends it when the input is complete and valid, and
 * opens the platform's own form, filled with what was given, when it is not;
 * `open` always opens the form. Either way it is the one command pipeline —
 * prepared for the record's revision, sent once under a request key,
 * refused in the server's words, the page's reads refreshed after it — and
 * nothing a component sends is a write of its own. `available(record)` asks
 * the server whether the command's `when` holds for this record and this
 * reader, once per record, and answers undefined until it has; `reason(record)`
 * says why not in a word. A signed-out reader is granted no command. An applied
 * run resolves with what the command returned (`output`), so a component acts on
 * what it made without looking it up.
 */
export function useCommand(ref: UiCommandRef): UiCommand {
  const viewer = useViewer();
  return useHandle(useCommandHandle(ref, viewer), viewer);
}

/** The host's handle on a command, as this reader is served it: what `useCommand` holds, and `useField` reads its input from. */
export function useCommandHandle(ref: UiCommandRef, viewer: UiViewer): UiCommandHandle {
  const host = useUiHost();
  /* A free-form page runs what it declared (definePage, `commands`), as it reads what it declared. */
  const page = useContext(UiPageContext);
  if (page && !page.commands.includes(ref)) {
    throw new Error(
      say('thePageRunsIsNotOne', {
        label: page.label,
        map: page.commands.length ? page.commands.map((name) => `"${name}"`).join(', ') : say('noCommands'),
        command: ref,
      }),
    );
  }
  const rolesKey = viewer.roles.join(',');
  return useMemo(() => host.command(ref, page?.view), [host, ref, page?.view, viewer.signedIn, viewer.account, rolesKey]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * Whether this reader may run one of the App's commands, without running it: `useGranted('raiseInvoice')`. It reads
 * what `useCommand(…).granted` reads (signed in, granted the command, and served the action or form that offers it),
 * but a free-form page need not declare the command in `commands` to ask, since asking writes nothing: a page that
 * shows an entry only to a role that may use it lists the commands it runs, not the ones it only asks about.
 */
export function useGranted(ref: UiCommandRef): boolean {
  const host = useUiHost();
  const viewer = useViewer();
  const page = useContext(UiPageContext);
  const rolesKey = viewer.roles.join(',');
  return useMemo(() => host.command(ref, page?.view).granted, [host, ref, page?.view, viewer.signedIn, viewer.account, rolesKey]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * One of the App's fixed actions, a machine's verb or `action(label, { set })`, by its id: `useAction('startVisit')`. It
 * is held as a command is (`granted`, `available`, `reason`, `isPending`, `run`, `open`, and the same outcome), but it is
 * the record page's own button: `run(record)` writes the action's `set` to that record by its key through the update
 * route, asking first when the action says `confirm`, and the server judges it again, as it judges the record page's —
 * a record in a state the action leaves, or one this reader may not move, is refused in its words, never skipped. It
 * takes no input, but for the reason an action asks (`run(record, { reason })`). On a free-form page it is one of the
 * page's `actions`, which name fixed actions of the resources it reads.
 */
export function useAction(ref: UiCommandRef): UiCommand {
  const host = useUiHost();
  const page = useContext(UiPageContext);
  if (page && !(page.actions ?? []).includes(ref)) {
    throw new Error(
      say('thePageRunsActionIsNotOne', {
        label: page.label,
        map: page.actions?.length ? page.actions.map((name) => `"${name}"`).join(', ') : say('noActions'),
        action: ref,
      }),
    );
  }
  const viewer = useViewer();
  const rolesKey = viewer.roles.join(',');
  const handle = useMemo(() => host.action(ref, page?.reads), [host, ref, page?.reads, viewer.signedIn, viewer.account, rolesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  return useHandle(handle, viewer);
}

/** What `useCommand` and `useAction` share: a handle held as a component holds it, its availability asked of the server once per record. */
function useHandle(handle: UiCommandHandle, viewer: UiViewer): UiCommand {
  /* Answers carry the handle that gave them, so the draw that changes hands never shows the last reader's. */
  const [answers, setAnswers] = useState<{ by: UiCommandHandle; said: ReadonlyMap<string, boolean> }>(() => ({
    by: handle,
    said: new Map(),
  }));
  const [running, setRunning] = useState<ReadonlyMap<string, number>>(new Map());
  const asked = useRef(new Map<string, Readonly<Record<string, unknown>>>());
  const wanted = useRef(new Map<string, Readonly<Record<string, unknown>>>());
  const [round, setRound] = useState(0);
  /* The handle whose answers are wanted: one for another reader or command asks everything again. */
  const current = useRef(handle);
  /* The records each handle has a run out on. Kept by handle, not emptied when it changes: one that comes back
     (the embed's are kept by name) still holds the runs it sent. */
  const inFlight = useRef(new WeakMap<UiCommandHandle, Set<string>>());
  const committed = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    if (current.current === handle) return;
    current.current = handle;
    generation.current += 1;
    asked.current.clear();
    setAnswers({ by: handle, said: new Map() });
  }, [handle]);
  /* The records a draw asked about, asked of the server after it (one batch, commandAvailability.ts). Nothing here
     watches for an unmount: effects are also taken down and put back with the state kept (StrictMode's rehearsal, a
     hidden Activity), and an answer or a settled run dropped in between is never asked for again. */
  const askWanted = useCallback(() => {
    if (current.current !== handle) return;
    const ask = [...wanted.current].filter(([text]) => !asked.current.has(text));
    wanted.current.clear();
    if (!ask.length) return;
    for (const [text, key] of ask) asked.current.set(text, key);
    const by = handle;
    const gen = generation.current;
    void Promise.all(
      ask.map(async ([text, key]) => {
        if (!by.granted) return { text, ok: true as const, value: false };
        try {
          return { text, ok: true as const, value: await by.available(key) };
        } catch {
          return { text, ok: false as const };
        }
      }),
    ).then((results) => {
      if (current.current !== by || generation.current !== gen) return;
      const succeeded: Array<[string, boolean]> = [];
      for (const entry of results) {
        if (entry.ok) succeeded.push([entry.text, entry.value]);
        else asked.current.delete(entry.text);
      }
      if (succeeded.length) setAnswers((before) => ({ by, said: new Map([...before.said, ...succeeded]) }));
    });
  }, [handle]);
  useEffect(() => {
    committed.current = true;
    askWanted();
  });
  /* Asked again after a run, keeping the last answers until the new ones arrive: a chip does not blink. */
  const again = useCallback(() => {
    generation.current += 1;
    asked.current.clear();
    setRound((n) => n + 1);
  }, []);
  const track = useCallback(
    (record: Readonly<Record<string, unknown>>, start: () => Promise<UiCommandOutcome>) => {
      const keyed = Object.keys(record).length > 0;
      const text = keyText(record);
      const out = inFlight.current.get(handle) ?? new Set<string>();
      inFlight.current.set(handle, out);
      if (keyed && out.has(text)) return Promise.resolve({ status: 'closed' as const });
      if (keyed) out.add(text);
      const dec = () => {
        out.delete(text);
        setRunning((before) => {
          const next = new Map(before);
          const count = (next.get(text) ?? 0) - 1;
          if (count > 0) next.set(text, count);
          else next.delete(text);
          return next;
        });
      };
      setRunning((before) => {
        const next = new Map(before);
        next.set(text, (next.get(text) ?? 0) + 1);
        return next;
      });
      let work: Promise<UiCommandOutcome>;
      try {
        work = start();
      } catch (error) {
        dec();
        throw error;
      }
      return work.finally(() => {
        dec();
        /* What a command changed may change what is available: asked again after it settles. */
        again();
      });
    },
    [handle, again],
  );
  void round;
  /* The last review this component prepared, read from the tab's reviews so a live change to its record draws again. */
  const [review, setReview] = useState<string | undefined>(undefined);
  const fresh = useSyncExternalStore(
    subscribeReviews,
    () => review === undefined || reviewFresh(review),
    () => true,
  );
  const available = useCallback(
    (record: Readonly<Record<string, unknown>>) => {
      const text = keyText(record);
      if (!asked.current.has(text)) {
        wanted.current.set(text, record);
        /* A child handed the command may draw on its own, and then no effect of this component follows the draw. */
        if (committed.current) queueMicrotask(askWanted);
      }
      return answers.by === handle ? answers.said.get(text) : undefined;
    },
    [answers, handle, askWanted],
  );
  const reason = useCallback(
    (record: Readonly<Record<string, unknown>>): CommandUnavailable | undefined => {
      // A public page's public command is everyone's: granted, signed in or not (publicPageCommand.ts).
      if (!viewer.signedIn && !handle.granted) return 'signed-out';
      if (!handle.granted) return 'not-granted';
      return available(record) === false ? 'unavailable' : undefined;
    },
    [viewer.signedIn, handle.granted, available],
  );
  const isPending = useCallback(
    (record: Readonly<Record<string, unknown>>) => {
      const text = keyText(record);
      return Boolean(inFlight.current.get(handle)?.has(text)) || (running.get(text) ?? 0) > 0;
    },
    [running, handle],
  );
  const run = useCallback(
    (record: Readonly<Record<string, unknown>>, input?: Readonly<Record<string, unknown>>, options?: UiCommandOptions) =>
      track(record, () => handle.run(record, input, options)),
    [handle, track],
  );
  const open = useCallback(
    (record: Readonly<Record<string, unknown>>, input?: Readonly<Record<string, unknown>>, options?: UiCommandOptions) =>
      track(record, () => handle.open(record, input, options)),
    [handle, track],
  );
  const prepare = useCallback(
    async (record: Readonly<Record<string, unknown>> = {}, input?: Readonly<Record<string, unknown>>) => {
      if (!handle.prepare) return { status: 'refused' as const, message: say('reviewNotOffered', { label: handle.label }) };
      const prepared = await handle.prepare(record, input);
      if (!('status' in prepared) && current.current === handle) setReview(prepared.token);
      return prepared;
    },
    [handle],
  );
  const choices = useCallback((field: string) => handle.choices?.(field), [handle]);
  return useMemo(
    () => ({
      label: handle.label,
      granted: handle.granted,
      confirm: Boolean(handle.confirm),
      resource: handle.resource,
      available,
      reason,
      isPending,
      run,
      open,
      prepare,
      reviewFresh: fresh,
      choices,
    }),
    [handle, available, reason, isPending, run, open, prepare, fresh, choices],
  );
}

/**
 * A free-form page's place, kept in its address: `const [list, setList] = useAddressState('list')` reads and writes
 * `/{app}/pick-walk?list=12`, so a page reached by a link, a reload or Back opens where the reader was.
 * The name is one of the page's declared `params` (a page's `useParam` is this hook). A change refines the place the
 * reader is on, in the address as they go; `{ push: true }` makes it a step Back returns from.
 */
export function useAddressState(
  name: string,
): [string | undefined, (value: string | number | undefined, options?: { push?: boolean }) => void] {
  const page = useContext(UiPageContext);
  if (!page) throw new Error(say('useaddressstateKeepsAPages'));
  if (!page.params.includes(name)) {
    throw new Error(
      say('thePageKeepsInItsAddress', {
        label: page.label,
        params: page.params.length ? page.params.map((param) => `"${param}"`).join(', ') : say('noParameters'),
        name,
      }),
    );
  }
  const set = useCallback(
    (value: string | number | undefined, options?: { push?: boolean }) =>
      page.set(name, value === undefined || value === '' ? undefined : String(value), options),
    [page, name],
  );
  return [page.get(name), set];
}

/**
 * Raises the platform's own notice, the one a verb's outcome is said in: a toast, read out by assistive technology.
 * `tone` is one of the canonical `Tone` values: `critical` is said as a refusal is (it stays until dismissed and
 * interrupts a screen reader), `warning` as a caution that passes, and the rest as a verb that landed.
 *
 * `'error'`, the word this took before the tones were unified, is still read as `critical`. A page written in
 * JavaScript, or one that builds the notice untyped, gets no compile error for the old word, and saying a refusal as a
 * success is the one outcome a notice must not have.
 */
export function useNotice(): (notice: { text: string; tone?: Tone }) => void {
  const host = useUiHost();
  return useCallback(
    ({ text, tone = 'neutral' }) => {
      const said: string = tone;
      host.announce(text, said === 'critical' || said === 'error' ? 'error' : said === 'warning' ? 'warning' : 'ok');
    },
    [host],
  );
}

/**
 * One of the App's messages (`messages/<locale>.ts`) in the reader's
 * language, its `{name}`s filled from `args`: `useMessage('help.title')`,
 * `useMessage('help.results', { count: 3 })`. Redraws when the reader picks
 * another language. A key the catalog lacks is said as itself.
 */
export function useMessage(key: string, args?: Readonly<Record<string, string | number | boolean | Date | null | undefined>>): string {
  const host = useUiHost();
  useSyncExternalStore(subscribeMessages, messageLanguage, messageLanguage);
  return host.message(key, args);
}

/**
 * Scoped translator for the App's messages (`messages/<locale>.ts`), redrawing
 * when the reader switches languages: `const t = useMessages('item')` lets you
 * call `t('holdTitle')` or `t('monthlyNote', { amount })` inline inside JSX
 * without hoisting a separate `useMessage(...)` hook for every string.
 */
export function useMessages(
  prefix?: string,
): (key: string, args?: Readonly<Record<string, string | number | boolean | Date | null | undefined>>) => string {
  const host = useUiHost();
  const lang = useSyncExternalStore(subscribeMessages, messageLanguage, messageLanguage);
  const head = prefix ? `${prefix}.` : '';
  return useCallback(
    (key: string, args?: Readonly<Record<string, string | number | boolean | Date | null | undefined>>) => {
      void lang;
      return host.message(`${head}${key}`, args);
    },
    [host, head, lang],
  );
}

/** How `useFormat().money` says a figure: as a column's display rule says one (`format: 'money'`). */
interface UiMoneyFormat {
  /** An ISO 4217 code; the App's `ui.currency` when not given. */
  currency?: string;
  /** The value is kept in minor units: 1999 is said as 19.99, exactly. */
  minor?: boolean;
  /** Without the minor digits where they are all zero: "$24,495", and "$24,495.50" still. */
  whole?: boolean;
  /** Round to whole major units ("$679" for 679.17), for estimated figures like monthly payments. */
  round?: boolean;
  /** Compact from a thousand ("$27.9K"), for a figure meant to be glanced at; put the exact one in its title. */
  compact?: boolean;
}

/* Where a compact figure starts, as a metric card's (dashboardModel.ts CARD_COMPACT). */
const COMPACT_FROM = 1000;

/**
 * Money said as the display rules say it: exact to the currency's minor digits, a decimal string past 2^53 digit for
 * digit (never through Number()), minor units read exactly. A currency code alone is `{ currency }`.
 */
function sayMoney(value: number | string, options: string | UiMoneyFormat = {}): string {
  const { currency, minor, whole, round, compact } = typeof options === 'string' ? { currency: options } : options;
  const code = currency || defaultCurrency();
  const major = minor ? minorFigure(value, code) : value;
  if (major === undefined) return String(value);
  if (compact && Math.abs(Number(major)) >= COMPACT_FROM)
    return formatMoney(Number(major), code, { notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: 1 });
  if (round) return formatMoney(major, code, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  return whole ? formatWholeMoney(major, code) : formatMoney(major, code);
}

/** Figures in the App's locale, currency and timezone (`ui.locale`, `ui.currency`, `ui.timezone`), as every built-in section says them. */
export function useFormat() {
  const host = useHostIfAny();
  return {
    /** The App's day (`ui.timezone`, in a tenant App the reader's tenant's own): the zone a page reckons "today" in, as the built-in calendar does. Undefined where the App names none, so `Intl` uses the reader's own. */
    timezone: formatTimezone(),
    number: (value: number | string, options?: Intl.NumberFormatOptions) => formatNumber(value, options),
    money: (value: number | string, options?: string | UiMoneyFormat) => sayMoney(value, options),
    percent: (value: number) => formatPercent(value),
    date: (value: string) => formatDate(value),
    /**
     * A moment as the App's clock says it; with `timezone`, the instant said in that zone with its name ("2:30 PM
     * PDT"). `style: 'short'` says it in the fewest characters ("3/5/26, 2:30 PM"), for a cell or a card's line.
     */
    dateTime: (value: string, options?: { timezone?: string; style?: 'short'; seconds?: boolean }) => {
      const short = options?.style === 'short';
      const seconds = options?.seconds === true;
      return options?.timezone
        ? formatAbsolute(value, { time: true, zone: options.timezone, short, seconds })
        : formatDateTime(value, { ...(short ? { style: 'short' as const } : {}), seconds });
    },
    /** "in 3 days", "yesterday"; undefined for a value that is not a date. */
    relative: (value: string) => formatRelativeDay(value) ?? undefined,
    /** One column's value formatted as its resource's display rule draws it (money, minor units, unit word, values, empty). */
    column: (resource: string, column: string, value: unknown, row?: Readonly<Record<string, unknown>>) => {
      const known = host?.column(resource, column);
      return formatColumnValue(known?.meta, known?.rule, value, row);
    },
  };
}

/** The look the App wears for this reader, light or dark, and the density. */
export function useLook(): UiLook {
  const host = useUiHost();
  const said = useSyncExternalStore(
    host.subscribeLook,
    () => JSON.stringify(host.look()),
    () => '',
  );
  return useMemo(() => (said ? (JSON.parse(said) as UiLook) : host.look()), [said, host]);
}

const NOOP = () => {};

/**
 * Writable appearance controls for bare-layout apps and custom pages:
 * reads and mutates Mistri's theme mode (`mistri.theme`), visual look preset
 * (`mistri.visual-theme`), palette (`mistri.visual-palettes`), and density (`mistri.density`).
 */
export function useLookControls(): UiLookControls {
  const host = useUiHost();
  const snapshotKey = useSyncExternalStore(
    host.subscribeLook,
    () => {
      if (host.lookControls) {
        const current = host.lookControls();
        return JSON.stringify([
          current.mode,
          current.resolvedMode,
          current.look,
          current.preset,
          current.palette,
          current.density,
          current.darkOnly,
          current.presetsOffered,
          current.overridden,
          current.presets.map((item) => item.value),
          current.palettes.map((item) => item.value),
        ]);
      }
      return JSON.stringify(host.look());
    },
    () => '',
  );
  return useMemo<UiLookControls>(() => {
    void snapshotKey;
    if (host.lookControls) return host.lookControls();
    const current = host.look();
    return {
      mode: current.mode,
      resolvedMode: current.mode,
      look: current.look,
      preset: current.preset,
      palette: 'default',
      density: current.density,
      darkOnly: false,
      presetsOffered: false,
      overridden: false,
      presets: [],
      palettes: [],
      setMode: NOOP,
      toggleMode: NOOP,
      setPreset: NOOP,
      setPalette: NOOP,
      setDensity: NOOP,
      resetPreset: NOOP,
    };
  }, [snapshotKey, host]);
}

/** One design token's value as the look resolves it — `useToken('--accent')` — for a canvas or an SVG attribute. CSS can say `var(--accent)` itself. */
export function useToken(name: `--${string}`): string {
  const host = useUiHost();
  return useSyncExternalStore(
    host.subscribeLook,
    () => host.token(name),
    () => '',
  );
}

/** The section's measured width, and whether it is phone-narrow: a component lays itself out for the room it has. */
export function useSectionSize(): UiSize {
  return useContext(UiSizeContext);
}
