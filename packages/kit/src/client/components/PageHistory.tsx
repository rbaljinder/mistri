/**
 * A page's history section: the record's own changes, newest first, one
 * entry per write — who made it, when, the action or command it came from,
 * and each field from what to what, in the App's words.
 *
 * The server answers for this reader (server/recordHistory.ts): a field
 * their grant does not read, or one the App's `audit.redact` names, comes
 * back as "changed" with no values, and a record they cannot read has no
 * history for them at all. This module only says what it was handed.
 *
 * A reference is said by its record's name, read through the reader's own
 * `/api/query` as a picker's chosen value is, so a name they cannot read
 * stays the key it was stored as — never a name the history kept, since it
 * keeps none.
 *
 * The page hands it its reads and its frame (PageSections.tsx) rather than
 * this module importing the page's: a section reaching back into the page
 * would join the page's import cycle, which is only allowed to shrink.
 */
import { useState, type ReactNode } from 'react';
import { historyBody } from '@mistriwork/engine/shared/recordReads.js';
import { DEFAULT_HISTORY_LIMIT } from '@mistriwork/engine/shared/pageModel.js';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { columnLabel, findTable, labelPath, recordLabel, rowLabel } from '../core.js';
import { formatDateTime } from '../locale.js';
import { humanName } from '@mistriwork/engine/shared/model.js';
import { LABEL_SEGMENT } from '@mistriwork/engine/shared/recordLabel.js';
import type { ColumnMeta, TableMeta } from '@mistriwork/engine/shared/schema.js';
import type { PageSection } from './pageModel.js';
import { Empty } from './Notes.js';
import { Value } from './Value.js';
import { say } from '../copy/record/components/PageHistory.js';
import { AiBadge, aiWord } from './AiMark.js';
import { pageBridge } from '../uiBridge.js';
import type { ServedMachine } from '@mistriwork/engine/shared/servedApp.js';
import { computeTextDiff, isDiffableTextChange } from './pageHistoryDiff.js';

/* The machine of the record's resource, when it has one: its state's words, and its column leads a change. */
const machineOf = (tableId: string): ServedMachine | undefined =>
  (pageBridge.activeApp() as { resources?: Record<string, { machine?: ServedMachine }> } | null)?.resources?.[tableId]?.machine;

type Scalar = string | number | boolean | null;
export interface HistoryField {
  column: string;
  before?: Scalar;
  after?: Scalar;
  hidden?: true;
  redacted?: true;
  cut?: true;
  label?: string;
}
export interface HistoryEntry {
  at: string;
  kind: 'insert' | 'update';
  via: 'app' | 'workbench' | 'agent' | 'api' | 'form' | 'system';
  action?: string;
  /** The writer's name when they wrote; never an email. */ by?: string;
  /** Who made the write when no one typed it: a model's decision, or a job (by its id when it has one). */
  maker?: 'ai' | 'job';
  job?: string;
  /** The write carried out a proposal a person approved: `by` is the approver. */
  proposed?: true;
  fields: HistoryField[];
}
interface HistoryPage {
  entries: HistoryEntry[];
  more?: number;
}
/** A read through the page's connection, as `usePageApi` makes one. */
export type HistoryApi = (path: string, body: Record<string, unknown>) => Promise<unknown>;
interface HistoryProps {
  section: PageSection;
  base: TableMeta;
  recordKey: Record<string, unknown>;
  api: HistoryApi;
  /** An authoring preview has no record to read: the section shows its shape. */
  preview?: boolean;
  /** The section's frame: its heading around `body`, or its heading and a problem where the read failed. */
  frame: (body: ReactNode, broken?: string) => ReactNode;
  /** What stands in the section while the first read is out. */
  loading: ReactNode;
  /** Optional one-click restore handler receiving the entry and the pre-change field values to reinstate. */
  onRestore?: (entry: HistoryEntry, values: Record<string, Scalar>) => Promise<void> | void;
}

/** Who made a write, as a person reads it: their name when they wrote, else the door it came through.
    Never an address: the server sends none, and a name that reads as one is not said either. */
export function whoWrote(entry: Pick<HistoryEntry, 'by' | 'via' | 'maker' | 'job' | 'proposed'>): string {
  /* A proposal carried out names both hands, the model's and the approver's; a write no person approved names its
     maker, so a model's change never reads as the person whose session it ran under. */
  if (entry.proposed) return say('proposedBy', { ai: aiWord(), by: writer(entry) });
  if (entry.maker === 'ai') return say('madeByAi', { ai: aiWord() });
  if (entry.maker === 'job') return entry.job ? say('madeByJob', { job: entry.job }) : say('madeByAJob');
  return writer(entry);
}

function writer(entry: Pick<HistoryEntry, 'by' | 'via'>): string {
  if (entry.by && !/[^\s@]+@[^\s@]+\.[^\s@]+/.test(entry.by)) return entry.by;
  switch (entry.via) {
    case 'agent':
      return say('anAgent');
    case 'form':
      return say('aPublicForm');
    case 'workbench':
      return say('theWorkbench');
    case 'api':
      return say('theApi');
    case 'system':
      return say('theSystem');
    default:
      return say('someone');
  }
}

/** What a write did, in a word: the action or command by its label, else what any write is. */
export const whatWrote = (entry: Pick<HistoryEntry, 'action' | 'kind'>): string =>
  entry.action ?? (entry.kind === 'insert' ? say('created') : say('edited'));

/* The names of the records a page's references point at, read as the
   reader: one query per referenced table, the values it holds. */
function useReferenceNames(api: HistoryApi, base: TableMeta, entries: readonly HistoryEntry[]) {
  const wanted = new Map<string, { target: TableMeta; column: string; values: Set<string> }>();
  for (const entry of entries) {
    for (const field of entry.fields) {
      const col = base.columns.find((c) => c.name === field.column);
      const target = col?.references && (findTable(col.references.table) as TableMeta | undefined);
      if (!col?.references || !target) continue;
      const known = wanted.get(field.column) ?? { target, column: col.references.column, values: new Set<string>() };
      for (const value of [field.before, field.after]) if (value !== null && value !== undefined) known.values.add(String(value));
      wanted.set(field.column, known);
    }
  }
  const asks = [...wanted]
    .map(([column, ask]) => ({ column, table: ask.target.id, valueColumn: ask.column, ids: [...ask.values].sort() }))
    .filter((ask) => ask.ids.length);
  return useQuery({
    queryKey: ['page-history-names', base.id, asks],
    enabled: asks.length > 0,
    queryFn: async () => {
      const names = new Map<string, Map<string, string>>();
      await Promise.all(
        asks.map(async (ask) => {
          const table = findTable(ask.table) as TableMeta;
          const naming = labelPath(table) ?? ask.valueColumn;
          const columns = [...new Set([ask.valueColumn, naming, ...table.columns.filter((c) => c.primaryKey).map((c) => c.name)])];
          try {
            /* A path, or a name the catalog computes (a template's `$label`), is
             read where it is computed: a view. A plain read has no such
             column, and in a tenant App asking it for one was answered as a
             refused context, which ended the session. */
            const data =
              naming.includes('.') || naming === LABEL_SEGMENT
                ? await api('/api/view/run', {
                    view: {
                      id: `history:${table.id}`,
                      name: '',
                      base: table.id,
                      columns: columns.map((path) => ({ path })),
                      filter: { groups: [[{ path: ask.valueColumn, op: 'in', value: ask.ids }]] },
                      limit: ask.ids.length,
                    },
                  })
                : await api('/api/query', {
                    table: table.id,
                    columns,
                    filter: { groups: [[{ column: ask.valueColumn, op: 'in', value: ask.ids }]] },
                    limit: ask.ids.length,
                    offset: 0,
                  });
            const rows = (data as { rows?: Array<Record<string, unknown>> }).rows ?? [];
            names.set(
              ask.column,
              new Map(
                rows.map((row) => [
                  String(row[ask.valueColumn]),
                  recordLabel(table) === undefined ? String(row[naming] ?? row[ask.valueColumn]) : rowLabel(table, row),
                ]),
              ),
            );
          } catch {
            /* A table the reader cannot read keeps its keys: the history is still true without the names. */
          }
        }),
      );
      return names;
    },
    staleTime: 60_000,
  }).data;
}

/** The record's own change history, newest first, with "Show earlier changes" while the store holds more. */
export function RecordHistory({ section, base, recordKey, api, preview, frame, loading, onRestore }: HistoryProps) {
  const limit = section.limit ?? DEFAULT_HISTORY_LIMIT;
  const history = useInfiniteQuery({
    queryKey: ['page-history', base.id, recordKey, limit],
    initialPageParam: undefined as number | undefined,
    /* Its first page as the server asks it for the page's compose (shared/recordReads.ts). */
    queryFn: async ({ pageParam }) =>
      (await api('/api/record-history', {
        ...historyBody(base, recordKey, limit),
        ...(pageParam === undefined ? {} : { before: pageParam }),
      })) as HistoryPage,
    getNextPageParam: (last: HistoryPage) => last.more,
    enabled: !preview,
    staleTime: 0,
  });
  const entries = history.data?.pages.flatMap((page) => page.entries) ?? [];
  const names = useReferenceNames(api, base, entries);
  if (preview) return frame(<Empty text={say('changesToThisRecord')} />);
  if (history.isPending) return loading;
  if (history.isError) return frame(null, (history.error as Error).message);
  if (!entries.length) return frame(<Empty text={say('noChangesRecordedYet')} detail={say('eachChangeToThisRecord')} />);
  /* Named by its moment, and by its turn from the oldest among writes of one moment: a write made since comes in on top,
     and an entry keyed by its place would be drawn anew there, its opened difference folded and the focus in it lost. */
  const turns = new Map<string, number>();
  const keys = Array<string>(entries.length);
  for (let i = entries.length - 1; i >= 0; i--) {
    const { at } = entries[i];
    const turn = (turns.get(at) ?? 0) + 1;
    turns.set(at, turn);
    keys[i] = `${at}-${turn}`;
  }
  return frame(
    <>
      <ol className="history">
        {entries.map((entry, i) => (
          <HistoryItem key={keys[i]} entry={entry} base={base} names={names} onRestore={onRestore} />
        ))}
      </ol>
      {history.hasNextPage && (
        <div className="history-more">
          <button type="button" className="ghost" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
            {history.isFetchingNextPage ? say('common.loading') : say('showEarlierChanges')}
          </button>
        </div>
      )}
    </>,
  );
}

function restorableValues(entry: HistoryEntry): Record<string, Scalar> | null {
  if (entry.kind !== 'update') return null;
  const values: Record<string, Scalar> = {};
  let count = 0;
  for (const field of entry.fields) {
    if (field.hidden || field.redacted || field.cut || !Object.hasOwn(field, 'before')) continue;
    values[field.column] = field.before ?? null;
    count++;
  }
  return count > 0 ? values : null;
}

function HistoryItem({
  entry,
  base,
  names,
  onRestore,
}: {
  entry: HistoryEntry;
  base: TableMeta;
  names?: Map<string, Map<string, string>>;
  onRestore?: (entry: HistoryEntry, values: Record<string, Scalar>) => Promise<void> | void;
}) {
  const [restoring, setRestoring] = useState(false);
  const when = new Date(entry.at);
  const said = Number.isNaN(when.getTime()) ? entry.at : formatDateTime(when);
  const restorePayload = onRestore ? restorableValues(entry) : null;
  return (
    <li className="history-entry">
      <div className="history-head">
        <span className="history-by">
          {(entry.proposed || entry.maker === 'ai') && (
            <>
              <AiBadge quiet />{' '}
            </>
          )}
          {whoWrote(entry)}
        </span>
        <span className="history-what">{whatWrote(entry)}</span>
        <time className="history-when" dateTime={entry.at} title={entry.at}>
          {said}
        </time>
        {restorePayload && onRestore && (
          <button
            type="button"
            className="ghost history-restore"
            disabled={restoring}
            onClick={() => {
              setRestoring(true);
              Promise.resolve(onRestore(entry, restorePayload)).finally(() => setRestoring(false));
            }}
          >
            {restoring ? say('restoring') : say('restore')}
          </button>
        )}
      </div>
      {entry.fields.length > 0 && (
        <dl className="history-fields">
          {/* A move of the record's state reads first: "Submitted → Approved", by whom above. */}
          {[...entry.fields]
            .sort((a, b) => Number(b.column === machineOf(base.id)?.column) - Number(a.column === machineOf(base.id)?.column))
            .map((field) => (
              <HistoryFieldRow key={field.column} field={field} kind={entry.kind} base={base} names={names?.get(field.column)} />
            ))}
        </dl>
      )}
    </li>
  );
}

function HistoryFieldRow({
  field,
  kind,
  base,
  names,
}: {
  field: HistoryField;
  kind: HistoryEntry['kind'];
  base: TableMeta;
  names?: Map<string, string>;
}) {
  const [showDiff, setShowDiff] = useState(false);
  const col = base.columns.find((c) => c.name === field.column) as ColumnMeta | undefined;
  const caption = (columnLabel(base.id, field.column) as string | null) ?? field.label ?? humanName(field.column);
  const machine = machineOf(base.id);
  const draw = (value: Scalar | undefined): ReactNode => {
    const name = value !== null && value !== undefined ? names?.get(String(value)) : undefined;
    if (name !== undefined) return <span title={String(value)}>{name}</span>;
    const state = machine?.column === field.column ? machine.states.find((entry) => entry.value === String(value)) : undefined;
    if (state) return <span title={state.value}>{state.label}</span>;
    return <Value col={col} value={value ?? null} tableId={base.id} compact />;
  };
  const canDiff =
    !field.hidden &&
    !field.redacted &&
    kind !== 'insert' &&
    Object.hasOwn(field, 'before') &&
    isDiffableTextChange(field.before, field.after);
  let change: ReactNode;
  if (field.hidden || field.redacted) change = <span className="history-changed">{say('changed')}</span>;
  else if (kind === 'insert' || !Object.hasOwn(field, 'before')) change = <span className="history-after">{draw(field.after)}</span>;
  else if (canDiff && showDiff) {
    const parts = computeTextDiff(String(field.before ?? ''), String(field.after ?? ''));
    change = (
      <span className="history-diff" data-diff="true">
        {parts.map((part, idx) =>
          part.kind === 'added' ? (
            <ins key={idx} className="history-diff-add">
              {part.text}
            </ins>
          ) : part.kind === 'removed' ? (
            <del key={idx} className="history-diff-del">
              {part.text}
            </del>
          ) : (
            <span key={idx}>{part.text}</span>
          ),
        )}
      </span>
    );
  } else {
    change = (
      <>
        <span className="history-before">{draw(field.before)}</span>
        <span className="history-arrow" aria-label={say('to')}>
          →
        </span>
        <span className="history-after">{draw(field.after)}</span>
      </>
    );
  }
  return (
    <div className="history-field">
      <dt>{caption}</dt>
      <dd>
        {change}
        {canDiff && (
          <button type="button" className="ghost history-diff-toggle" aria-pressed={showDiff} onClick={() => setShowDiff((on) => !on)}>
            {showDiff ? say('summary') : say('diff')}
          </button>
        )}
        {field.cut && (
          <span className="history-cut" title={say('keptShortenedInTheHistory')}>
            {' '}
            {say('shortened')}
          </span>
        )}
      </dd>
    </div>
  );
}
