/**
 * `@mistriwork/mistri/page`: a free-form page, one file each (`pages/<path>.page.tsx`); the file's name is its path.
 *
 *   const page = definePage({ label: 'Pick walk', reads: ['pick_list'], commands: ['pickList'],
 *     params: ['list'], loader: 'pickWalk', component: PickWalk });
 *   export default page;
 *   function PickWalk({ data }) { const [list, setList] = page.useParam('list'); … }
 *
 * What the page says of itself is read by the server without drawing it
 * (server/app/appPages.ts) and served back as its manifest, which the page
 * is drawn inside (UiPageFrame): the hooks bound to the definition read and
 * run only what it declares, and its loader's result arrives as `data`.
 *
 * `definePage` hands back a component — the page itself — with its hooks on
 * it. They are the SDK's own hooks: `page.useX` is the shape so the types
 * can bind them to this page's reads, commands and parameters
 * (packages/mistri/schema/page.d.ts), and so a linter still sees them as hooks.
 *
 * It is the one import a page needs: everything `@mistriwork/mistri/ui` exports, and beside it the page's own — the
 * platform's command form and per-row buttons, `Scope` and `RecordList`, the layout's `PageGrid` and `Panel`, the
 * platform's sections as components (blocks.tsx) and the house controls of `@mistriwork/ui`. In the page this module is
 * the page's own, reached through the import map like `@mistriwork/mistri/ui`; its value exports are `PAGE_EXPORTS`
 * (shared/uiSdk.ts), of which `UI_EXPORTS` is a part.
 */
import { createContext, createElement, useContext, useEffect, useId, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { Button, installSurfaceSeam, type ButtonSize, type ButtonVariant } from '@mistriwork/ui';
import { Refused } from '@mistriwork/kit/client/components/Notes.js';
import { mistriSurfaceSeam } from './seam.js';
import {
  resourceOfRow,
  useAction,
  useAddressState,
  useBreakdown,
  useCommand,
  useFile,
  useForm,
  useLoader,
  useRecord,
  useRows,
} from './hooks.js';
import { Loaded } from './kit.js';
import {
  scopedCondition,
  UiPageContext,
  UiParamKindsContext,
  UiScopeContext,
  useHostIfAny,
  useUiHost,
  type UiCommandOutcome,
  type UiScope,
} from './context.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { pageBlocks } from './pageBlocks.js';
import { state } from '@mistriwork/kit/client/core.js';
import { tableNamed } from '@mistriwork/engine/shared/schema.js';
import { idKeyOf, paramKinds, paramValue, type ParamValue } from './paramKinds.js';
import { say } from '../../copy/components/components/sdk/page.js';

export * from './index.js';
/* A page's place in its address, as written: `page.useParam` reads it through this hook and checks it against the
   param's kind; this one is for a module the page draws that is not the page itself (a widget, the Console's rooms). */
export { useAddressState };
/* A breakdown's empty periods put back as zero in the App's calendar, the filler a dashboard's charts use. */
export { fillBuckets } from '@mistriwork/engine/shared/autoBucket.js';
/* An App's control kit (Preview): its module imports `defineUiKit` from here so the kit and the page share the one seam. */
export { defineUiKit } from '@mistriwork/ui';
export { Avatar, CheckCards, Drawer, Modal, Pagination, Popover, Tabs, Tooltip } from '@mistriwork/ui';
export { PageHeader } from '@mistriwork/ui/views.js';
export { CollaborativeRichText } from '@mistriwork/kit/client/components/RichTextField.js';
export { mergeRemoteRecordUpdate, type RemoteFieldConflict, type RemoteMergeResult } from '@mistriwork/kit/shared/liveRecordMerge.js';
export { DateNav } from './DateNav.js';
export {
  useAgentStream,
  useAgentStreams,
  type AgentStreamApproval,
  type AgentStreamConnectionStatus,
  type AgentStreamDiff,
  type AgentStreamEvent,
  type AgentStreamPlanStep,
  type AgentStreamState,
  type AgentStreamsState,
  type AgentStreamStatus,
  type AgentStreamToolCall,
  type AgentStreamTurnStatus,
  type UseAgentStreamOptions,
  type UseAgentStreamsOptions,
} from './agentStream.js';
import { useAgentStream, useAgentStreams } from './agentStream.js';

const InlineCommandForm = onDemand(() => import('./InlineCommandForm.js'), 'InlineCommandForm');

/* The platform's blocks (blocks.tsx): a part of their own, loaded when a page first draws one. They draw the
   platform's rooms, which reach this module again through the host, so the module that draws a free-form page hands
   in how they load (pageBlocks.ts) rather than this one importing them. */
const blocks = () => pageBlocks<typeof import('./blocks.js')>(say('blocksUnregistered'));
type BlockWidth = 'full' | 'half' | 'third' | 'two-thirds';
type LazyPart<P extends object> = ComponentType<P> & {
  ready: () => Promise<void>;
  here: () => boolean;
};
function reservedBlock<P extends object>(Part: LazyPart<P>, defaultWidth: BlockWidth, defaultHeight: string): LazyPart<P> {
  function ReservedBlock(props: P) {
    const hasHere = typeof Part.here === 'function';
    const hasReady = typeof Part.ready === 'function';
    const [loaded, setLoaded] = useState(() => (hasHere ? Part.here() : true));
    useEffect(() => {
      if (loaded || !hasReady) return;
      let alive = true;
      void Part.ready().then(() => {
        if (alive) setLoaded(true);
      });
      return () => {
        alive = false;
      };
    }, [loaded, hasReady]);
    if (loaded || !hasHere || Part.here()) return createElement(Part, props);
    const rec = props as { width?: string; height?: number; className?: string } | undefined;
    const width = rec?.width ?? defaultWidth;
    const minBlockSize = typeof rec?.height === 'number' && rec.height > 0 ? `${rec.height + 64}px` : defaultHeight;
    return (
      <section
        className={`page-section width-${width} kit-block-placeholder${rec?.className ? ` ${rec.className}` : ''}`}
        aria-busy="true"
        style={{ minBlockSize }}
      />
    );
  }
  return Object.assign(ReservedBlock, { ready: Part.ready, here: Part.here });
}
export const Rows = reservedBlock(onDemand(blocks, 'Rows', { quiet: true }), 'full', '14rem');
export const RecordCard = reservedBlock(onDemand(blocks, 'RecordCard', { quiet: true }), 'full', '10rem');
export const Metric = reservedBlock(onDemand(blocks, 'Metric', { quiet: true }), 'third', '7.5rem');
export const Chart = reservedBlock(onDemand(blocks, 'Chart', { quiet: true }), 'half', '21rem');
export const Breakdown = reservedBlock(onDemand(blocks, 'Breakdown', { quiet: true }), 'half', '21rem');
export const Timeline = reservedBlock(onDemand(blocks, 'Timeline', { quiet: true }), 'full', '12rem');
export const Tree = reservedBlock(onDemand(blocks, 'Tree', { quiet: true }), 'full', '14rem');
export const Gantt = reservedBlock(onDemand(blocks, 'Gantt', { quiet: true }), 'full', '18rem');
export const Board = reservedBlock(onDemand(blocks, 'Board', { quiet: true }), 'full', '18rem');
export const Calendar = reservedBlock(onDemand(blocks, 'Calendar', { quiet: true }), 'full', '20rem');
export const Gallery = reservedBlock(onDemand(blocks, 'Gallery', { quiet: true }), 'full', '16rem');
export const Photos = reservedBlock(onDemand(blocks, 'Photos', { quiet: true }), 'full', '14rem');
export const ListFilters = onDemand(blocks, 'ListFilters', { quiet: true });
export const RecordSplit = reservedBlock(onDemand(blocks, 'RecordSplit', { quiet: true }), 'full', '18rem');
export const Assistant = onDemand(blocks, 'Assistant', { quiet: true });
export const Steps = reservedBlock(onDemand(blocks, 'Steps', { quiet: true }), 'full', '10rem');

/* Controls bound to a param of the page (paramControls.tsx): the address is their state. A part of their own, fetched the
   first time a page draws one; the box they stand in holds a control's height (kit.css), so the part arrives in place. */
const paramControls = () => import('./paramControls.js');
function reserved<P extends { className?: string }>(Part: ComponentType<P>): (props: P) => ReactNode {
  return ({ className, ...rest }) => (
    <div className={className ? `kit-param ${className}` : 'kit-param'}>
      <Part {...(rest as P)} />
    </div>
  );
}
export const Choose = reserved(onDemand(paramControls, 'Choose', { quiet: true }));
export const Search = reserved(onDemand(paramControls, 'Search', { quiet: true }));
export const DateRange = reserved(onDemand(paramControls, 'DateRange', { quiet: true }));

/** The page's grid: blocks and panels side by side by their `width`, evenly across `columns` (2 to 6), or auto-fitted with `minColumnWidth`. */
export function PageGrid({
  columns,
  minColumnWidth,
  children,
  className,
}: {
  columns?: 2 | 3 | 4 | 5 | 6;
  minColumnWidth?: string;
  children?: ReactNode;
  className?: string;
}) {
  const cols = columns ? ` page-grid-cols-${columns}` : minColumnWidth ? ' page-grid-auto' : '';
  const style = !columns && minColumnWidth ? ({ '--page-grid-min': minColumnWidth } as Record<string, string>) : undefined;
  return (
    <div className={`page-body${cols}${className ? ` ${className}` : ''}`} style={style}>
      {children}
    </div>
  );
}

/** A titled region of the grid, a dashboard section's box: `<Panel title="Open lines" width="half" actions={...}>…</Panel>`. */
export function Panel({
  title,
  actions,
  width = 'full',
  className,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  width?: 'full' | 'half' | 'third' | 'two-thirds';
  className?: string;
  children?: ReactNode;
}) {
  return (
    <section className={`page-section width-${width}${className ? ` ${className}` : ''}`}>
      {actions !== undefined ? (
        <div className="page-section-head">
          {title !== undefined && <h2 className="page-section-title">{title}</h2>}
          <div className="page-section-actions">{actions}</div>
        </div>
      ) : (
        title !== undefined && <h2 className="page-section-title">{title}</h2>
      )}
      {children}
    </section>
  );
}

/** What a page's component is drawn with: its loader's result, declarative record/rows, address params, fetch state, and the props the platform placed it with. */
export interface PageProps<D = unknown, Rec = unknown, Rows = readonly Record<string, unknown>[]> {
  data: D;
  record?: Rec;
  rows?: Rows;
  params: Readonly<Record<string, string | undefined>>;
  props: Readonly<Record<string, unknown>>;
  /** True while the page's loader, record, or rows query is fetching (including background refetches on param changes). */
  isFetching?: boolean;
  /** True while displaying kept previous data (`keepPreviousData`) ahead of a newly requested param/filter change settling. */
  isPlaceholderData?: boolean;
}

const FIELDS = [
  'label',
  'path',
  'icon',
  'nav',
  'roles',
  'reads',
  'optionalReads',
  'commands',
  'actions',
  'params',
  'loader',
  'loaders',
  'forms',
  'public',
  'capability',
  'description',
  'favorite',
  'head',
  'layout',
  'cache',
  'seo',
  'render',
  'record',
  'rows',
  'loading',
];

/** The keys `defineSurface` takes: a free-form page's, but what only something drawn by mistri has (server/app/appSurfaces.ts). */
const SURFACE_FIELDS = ['label', 'icon', 'description', 'favorite', 'roles', 'reads', 'commands', 'forms', 'loader'];

/** A surface as `defineSurface` makes it: its definition, for the server to read and a front end's types to follow. */
export interface SurfaceDefinition {
  readonly definition: Readonly<Record<string, unknown>>;
}

/** What a nested layout component (`pages/_layout.tsx`, `pages/<dir>/_layout.tsx`) receives. */
export interface LayoutProps {
  children: ReactNode;
  /** The active free-form page's view key / path. */
  path: string;
}

/** A nested layout as `defineLayout` makes it: the component that wraps child pages, and its declaration. */
export interface LayoutDefinition {
  (props: LayoutProps): ReactNode;
  readonly definition: Readonly<Record<string, unknown>>;
}

const LAYOUT_FIELDS = ['reads', 'optionalReads', 'bare'];

/**
 * A nested layout (`pages/_layout.tsx`, `pages/<dir>/_layout.tsx`): wraps every non-bare free-form page
 * inside its folder outer-to-inner (and `layout: 'bare'` pages too when `bare: true`). Optional `reads`
 * merge into each wrapped page's manifest so roles, `auth.public`, and `authority.lock` enforce what the layout reads.
 */
export function defineLayout(definition: Record<string, unknown> & { component: ComponentType<LayoutProps> }): LayoutDefinition {
  if (!definition || typeof definition !== 'object' || typeof definition.component !== 'function')
    throw new TypeError(say('defineLayoutTakes'));
  const { component, ...fields } = definition;
  for (const name of Object.keys(fields)) if (!LAYOUT_FIELDS.includes(name)) throw new TypeError(say('defineLayoutHasNo', { name }));
  const draw = component;
  const Layout = (props: LayoutProps) => createElement(draw, props);
  return Object.assign(Layout, { definition: Object.freeze(fields) });
}

/**
 * What a front end the App draws itself may read and run (`surfaces/<key>.surface.ts`): a free-form page's manifest
 * with nothing to draw. The server reads it from the file; this is the same check where a front end imports it.
 */
export function defineSurface(definition: Record<string, unknown>): SurfaceDefinition {
  if (!definition || typeof definition !== 'object') throw new TypeError(say('defineSurfaceTakes'));
  for (const name of Object.keys(definition)) if (!SURFACE_FIELDS.includes(name)) throw new TypeError(say('defineSurfaceHasNo', { name }));
  return { definition: Object.freeze({ ...definition }) };
}

/** A page as `definePage` makes it: the component that draws it, its definition and its hooks. */
export interface PageDefinition<D = unknown> {
  (props: PageProps<D>): ReactNode;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly useRows: typeof useRows;
  readonly useRecord: typeof useRecord;
  readonly useBreakdown: typeof useBreakdown;
  readonly useFile: typeof useFile;
  readonly useCommand: typeof useCommand;
  readonly useAction: typeof useAction;
  readonly useForm: typeof useForm;
  readonly useLoader: typeof useLoader;
  readonly useAgentStream: typeof useAgentStream;
  readonly useAgentStreams: typeof useAgentStreams;
  readonly useRecordKey: (resource: string) => Readonly<Record<string, unknown>>;
  readonly useParam: (name: string) => [ParamValue | undefined, (value: string | number | undefined, options?: { push?: boolean }) => void];
  /** The param controls, held to the page's params and reads by the types (schema/page.d.ts); the same components at run time. */
  readonly Choose: typeof Choose;
  readonly Search: typeof Search;
  readonly DateRange: typeof DateRange;
  /** A command's form over several steps, its step held in one of the page's params (steps.tsx). */
  readonly Steps: typeof Steps;
}

/** A free-form page: its label, reads, commands, actions, parameters and loader, and the component that draws it. */
export function definePage<D = unknown>(
  definition: Record<string, unknown> & { component: ComponentType<PageProps<D>> },
): PageDefinition<D> {
  if (!definition || typeof definition !== 'object' || typeof definition.component !== 'function')
    throw new TypeError(say('definePageTakes'));
  const { component, ...fields } = definition;
  for (const name of Object.keys(fields)) if (!FIELDS.includes(name)) throw new TypeError(say('definePageHasNo', { name }));
  const draw = component;
  const baseKinds = paramKinds(fields.params);
  const recordField = fields.record && typeof fields.record === 'object' ? (fields.record as { param?: unknown }) : undefined;
  const recordParam = recordField
    ? typeof recordField.param === 'string' && recordField.param.trim()
      ? recordField.param.trim()
      : 'id'
    : undefined;
  const kinds = recordParam && !Object.hasOwn(baseKinds, recordParam) ? { ...baseKinds, [recordParam]: 'id' as const } : baseKinds;
  // The kinds ride the page's context, so a control bound to a param reads its words without the page naming them twice.
  const Page = (props: PageProps<D>) => createElement(UiParamKindsContext.Provider, { value: kinds }, createElement(draw, props));
  function useParam(name: string) {
    const [raw, set] = useAddressState(name);
    const frame = useContext(UiPageContext);
    const host = useHostIfAny();
    const activeSchema = host?.schema ?? state.schema;
    /* An id param named for a resource the page reads is that resource's key: text for a tenant's opaque ids. */
    const table = kinds[name] === 'id' && frame?.reads.includes(name) && activeSchema ? tableNamed(activeSchema, name) : undefined;
    return [paramValue(raw, kinds[name] ?? 'text', idKeyOf(table)), set] as [
      ParamValue | undefined,
      (value: string | number | undefined, options?: { push?: boolean }) => void,
    ];
  }
  /* A record's tab learns its record from the place it is drawn in, not from a param: the address is the record's
     own (`/compass/accounts/13/map`), and the resource is named so the key's type is that resource's key. */
  function useRecordKey(resource: string) {
    const frame = useContext(UiPageContext);
    const record = frame?.record;
    if (!record)
      throw new Error(typeof fields.label === 'string' ? say('recordKeyOutside', { label: fields.label }) : say('recordKeyUnnamed'));
    if (record.table !== undefined && record.table !== resource) throw new Error(say('recordKeyOther', { resource, table: record.table }));
    if (!frame.reads.includes(resource))
      throw new Error(say('recordKeyUnread', { label: frame.label, map: frame.reads.map((name) => `"${name}"`).join(', '), resource }));
    return record.key;
  }
  return Object.assign(Page, {
    definition: Object.freeze(fields),
    useRows,
    useRecord,
    useBreakdown,
    useFile,
    useCommand,
    useAction,
    useForm,
    useLoader,
    useAgentStream,
    useAgentStreams,
    useRecordKey,
    useParam,
    Choose,
    Search,
    DateRange,
    Steps,
  });
}

/**
 * A command's own form: behind a trigger button (`mode="modal"`, default) or rendered directly on the page canvas
 * (`mode="inline"`). Runs through the one command pipeline and is omitted for readers not granted the command.
 */
export function CommandForm({
  command,
  record,
  mode = 'modal',
  values,
  label,
  submitLabel,
  variant = mode === 'inline' ? 'primary' : 'secondary',
  resetOnSuccess,
  className,
  onDone,
}: {
  command: string;
  record?: Readonly<Record<string, unknown>>;
  /** `'modal'` (default) renders a button opening the dialog; `'inline'` renders the command's fields directly on the canvas. */
  mode?: 'modal' | 'inline';
  /** Initial input values for the form. */
  values?: Readonly<Record<string, unknown>>;
  label?: ReactNode;
  submitLabel?: string;
  variant?: ButtonVariant;
  /** Reset inline fields back to their initial values after the command succeeds. */
  resetOnSuccess?: boolean;
  className?: string;
  onDone?: (outcome: Awaited<ReturnType<ReturnType<typeof useCommand>['open']>>) => void;
}) {
  const handle = useCommand(command);
  const key = record ?? {};
  if (!handle.granted) return null;
  if (mode === 'inline') {
    return (
      <InlineCommandForm
        command={command}
        record={record}
        values={values}
        label={label}
        submitLabel={submitLabel}
        variant={variant}
        resetOnSuccess={resetOnSuccess}
        className={className}
        onDone={onDone}
      />
    );
  }
  const loading = handle.isPending(key);
  const unavailable = handle.available(key) === false;
  return (
    <Button
      variant={variant}
      className={className}
      loading={loading}
      disabled={unavailable}
      focusableWhenDisabled={unavailable}
      onClick={() => {
        if (handle.isPending(key) || unavailable) return;
        void handle
          .open(key, values)
          .then((outcome) => onDone?.(outcome))
          .catch(() => undefined);
      }}
    >
      {label ?? handle.label}
    </Button>
  );
}

/* The resource a `RecordList`'s rows are of, for a button on one of them to name its row from (a command no action
   offers says none of its own). Not a Scope: blocks drawn in a row do not inherit the list's condition. */
const ListResource = createContext<string | undefined>(undefined);

/* The row of a command that names none (`targets: 'none'`): its key is empty, as its form's submit sends it. */
const NO_ROW: Readonly<Record<string, unknown>> = Object.freeze({});

interface RowButtonProps {
  row: Readonly<Record<string, unknown>>;
  label?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  done?: string;
  onDone?: (outcome: UiCommandOutcome) => void;
  /** What a verb the row's state does not allow does: drawn held (`'disable'`, the default) or not drawn (`'hide'`). */
  unavailable?: 'disable' | 'hide';
  /** `'eager'` (default) checks per-row availability before click; `'optimistic'` skips pre-checks on large lists and lets the server judge on click. */
  availability?: 'eager' | 'optimistic';
  className?: string;
}

/* What a command's and an action's button share: drawn only for a reader granted it, held while the row's state does
   not allow it or a run on that row is on its way, and named with the row, so "Check in" on twenty rows reads as
   twenty different buttons. */
function RowButton({
  handle,
  row,
  label,
  variant = 'secondary',
  size = 'md',
  unavailable = 'disable',
  availability = 'eager',
  className,
  run,
}: Omit<RowButtonProps, 'done' | 'onDone'> & { handle: ReturnType<typeof useCommand>; run: () => void }) {
  const host = useUiHost();
  const scope = useContext(UiScopeContext);
  const listed = useContext(ListResource);
  const reasonId = useId();
  if (!handle.granted) return null;
  const optimistic = availability === 'optimistic';
  const available = optimistic ? undefined : handle.available(row);
  // A page that would otherwise re-state each verb's `when` to keep a dead button off the row says it here instead.
  if (unavailable === 'hide' && available === false) return null;
  const said = label ?? handle.label;
  const resource = handle.resource ?? resourceOfRow(row) ?? listed ?? scope?.from;
  const title = resource ? host.rowTitle(resource, row) : undefined;
  const loading = handle.isPending(row);
  const unavailableNow = available === false;
  const why = unavailableNow ? handle.reason(row) : undefined;
  return (
    <>
      <Button
        variant={variant}
        size={size}
        className={className}
        loading={loading}
        disabled={unavailableNow}
        focusableWhenDisabled={unavailableNow}
        aria-describedby={why ? reasonId : undefined}
        title={why}
        ariaLabel={title ? `${said} ${title}` : said}
        onClick={(event) => {
          if (loading || handle.isPending(row) || unavailableNow) {
            event.preventDefault();
            return;
          }
          run();
        }}
      >
        {said}
      </Button>
      {why ? (
        <span id={reasonId} className="visually-hidden">
          {why}
        </span>
      ) : null}
    </>
  );
}

/**
 * One command on one row: `<CommandButton command="checkIn" row={booking} />`, or a command that names no row
 * (`targets: 'none'`), with none: `<CommandButton command="postRent" />`. `values` fill its input. Its outcome is said in the page's live
 * region — in `done`'s words when given — and a refusal in the server's (the command's run says it). The hook
 * (`useCommand`) stays for what a button cannot say.
 */
export function CommandButton({
  command,
  done,
  onDone,
  row = NO_ROW,
  values,
  ...props
}: Omit<RowButtonProps, 'row'> & { command: string; row?: RowButtonProps['row']; values?: Readonly<Record<string, unknown>> }) {
  const handle = useCommand(command);
  const host = useUiHost();
  const scope = useContext(UiScopeContext);
  const listed = useContext(ListResource);
  const label = props.label ?? handle.label;
  const resource = handle.resource ?? resourceOfRow(row) ?? listed ?? scope?.from;
  const recordLabel = row === NO_ROW || !resource ? undefined : host.rowTitle(resource, row);
  /* `values` are the run's input, as `run(row, values)` takes them: complete, the command is sent; short of what it
     asks, its form opens filled with them (a Take a payment button beside the amount owed). */
  const run = () =>
    void handle
      .run(row, values, { ...(recordLabel ? { label: recordLabel } : {}), ...(props.label ? { verbLabel: props.label } : {}) })
      .then((outcome) => {
        if (outcome.status === 'applied')
          host.announce(done ?? outcome.message ?? say('commandDone', { label }), 'ok', { output: outcome.output });
        if (outcome.status === 'queued') host.announce(outcome.message, 'warning');
        onDone?.(outcome);
      })
      .catch(() => undefined);
  return <RowButton handle={handle} run={run} row={row} {...props} />;
}

/** One of the page's fixed actions on one row, as `CommandButton` draws a command: `<ActionButton action="startVisit" row={visit} />`. */
export function ActionButton({ action, done, onDone, ...props }: RowButtonProps & { action: string }) {
  const handle = useAction(action);
  const label = props.label ?? handle.label;
  // An action says its own outcome (sdk/commands.tsx), in `done`'s words where given.
  const run = () =>
    void handle
      .run(props.row, undefined, { label, ...(done === undefined ? {} : { done }) })
      .then((outcome) => onDone?.(outcome))
      .catch(() => undefined);
  return <RowButton handle={handle} run={run} {...props} />;
}

/**
 * One resource and condition for the blocks inside it: `<Scope from="booking" where={{ class_session_id: classId }}>`.
 * A block that names no `from` reads the Scope's resource under its condition, its own `where` and `query` added by
 * "and"; one that names another resource reads that one alone; a Scope inside another on the same resource narrows it.
 */
export function Scope({
  from,
  where,
  query,
  className,
  children,
}: {
  from: string;
  where?: unknown;
  query?: string;
  className?: string;
  children?: ReactNode;
}) {
  const outer = useContext(UiScopeContext);
  // A condition written inline is a new object on every draw; what it says is what keeps the blocks' reads still.
  const said = JSON.stringify([from, where, query, outer]);
  const scope = useMemo<UiScope>(() => {
    const { where: conditions, query: text } = scopedCondition(outer, from, where, query);
    return { from, where: conditions, ...(text ? { query: text } : {}) };
  }, [said]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <UiScopeContext.Provider value={scope}>{className ? <div className={className}>{children}</div> : children}</UiScopeContext.Provider>
  );
}

/* A row's React key: its key columns, which a `RecordList` reads beside `show` (so they are the ones `show` did not
   name), else the whole row. Never its index: a row that leaves the list (checked in, say) would hand its focused
   button to the row after it. */
function rowKey(row: Readonly<Record<string, unknown>>, show: readonly string[] | undefined): string {
  const names = Object.keys(row);
  const keys = show ? names.filter((name) => !show.includes(name)) : [];
  return JSON.stringify((keys.length ? keys : names).map((name) => row[name]));
}

/**
 * Rows drawn by the page, one at a time: `<RecordList from="booking" where={{ status: 'booked' }} show={['guest_name']}>{(b) => …}</RecordList>`.
 * The read's states are the platform's (Loaded's, and a note where the reader may not read it), so `children` draws
 * only rows; each row carries its key beside `show`, for a `CommandButton` on it.
 */
export function RecordList({
  from,
  where,
  query,
  show,
  sort,
  limit,
  empty,
  ariaLabel,
  label,
  className,
  children,
}: {
  from?: string;
  where?: unknown;
  query?: string;
  show?: readonly string[];
  sort?: string;
  limit?: number;
  empty?: ReactNode;
  ariaLabel?: string;
  label?: string;
  className?: string;
  children: (row: Readonly<Record<string, unknown>>, index: number) => ReactNode;
}) {
  const scope = useContext(UiScopeContext);
  const resource = from ?? scope?.from;
  if (!resource) throw new Error(say('listNamesNoResource'));
  const condition = scopedCondition(scope, resource, where, query);
  const rows = useRows(resource, {
    ...(condition.where.length ? { where: condition.where.length === 1 ? condition.where[0] : condition.where } : {}),
    ...(condition.query ? { query: condition.query } : {}),
    ...(show ? { show } : {}),
    ...(sort ? { sort } : {}),
    ...(limit === undefined ? {} : { limit }),
    keys: true,
  });
  const status = (rows.error as { status?: number } | null)?.status;
  /* A context the server forgot, which entering again could not replace (tenantTransport.ts): the transport's own line
     says the page needs a reload; the person's role is not the reason. */
  if (rows.data === undefined && status === 403 && (rows.error as { code?: string }).code === 'tenant_context_unavailable') {
    const refusedNode = <Refused text={(rows.error as Error).message} />;
    return className ? <div className={className}>{refusedNode}</div> : refusedNode;
  }
  if (rows.data === undefined && (status === 401 || status === 403)) {
    const refusedNode = <Refused text={say(status === 401 ? 'listForMembers' : 'listNotYours')} />;
    return className ? <div className={className}>{refusedNode}</div> : refusedNode;
  }
  const listLabel = ariaLabel ?? label;
  return (
    <Loaded query={rows} empty={empty}>
      {(data) => (
        <ListResource.Provider value={resource}>
          <ul className={className ? `kit-stack kit-gap-tight ${className}` : 'kit-stack kit-gap-tight'} aria-label={listLabel}>
            {data.map((row, index) => (
              <li key={rowKey(row, show)}>{children(row, index)}</li>
            ))}
          </ul>
          {/* A list cut at its limit says so, so a reader never takes the first rows for all of them. */}
          {rows.page.hasMore && <p className="kit-list-more">{say('listShowingFirst', { count: data.length })}</p>}
        </ListResource.Provider>
      )}
    </Loaded>
  );
}

installSurfaceSeam(mistriSurfaceSeam);
