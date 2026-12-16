/**
 * Assistant panel rich block renderers (`Words`, `Block`, `DelegationCard`,
 * `RecordCard`, `Steps`, `Link`) extracted from `AssistantPanel.tsx`.
 */
import { memo, useMemo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AppAction } from '../../shared/app.js';
import type { AppPayloadApp } from '../../shared/appPayload.js';
import { shown } from '@mistriwork/kit/client/addressMount.js';
import { activeApp } from '../appState.js';
import { api, columnLabel, findTable, humanName, labelPath, state, writeAllowed } from '@mistriwork/kit/client/core.js';
import { grantedActionIds, mayRunAny } from '@mistriwork/kit/client/actionGrants.js';
import { pageBridge } from '@mistriwork/kit/client/uiBridge.js';
import type { TableMeta } from '@mistriwork/engine/shared/schema.js';
import { ActionBar } from './Actions.js';
import { resourceOf } from '@mistriwork/kit/client/components/appRooms.js';
import { rootMatches } from '@mistriwork/kit/client/components/pageModel.js';
import { pathEqualityFilter } from '@mistriwork/kit/client/resourceRequests.js';
import { inside, wordsOf, type AssistantBlock, type Citation, type DelegationItem, type PanelItem, type Run } from './assistantStream.js';
import { CitationPill } from './AssistantCitations.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Tabs } from '@mistriwork/ui/Tabs.js';
import { Callout } from '@mistriwork/ui/primitives/feedback.js';
import { AiReasoning } from '@mistriwork/ui/views/AiReasoning.js';
import { onDemand } from '@mistriwork/kit/client/components/onDemand.js';
import { RefJump, Value } from '@mistriwork/kit/client/components/Value.js';
import { referenceProjection } from '@mistriwork/engine/shared/referenceModel.js';
import { LABEL_SEGMENT } from '@mistriwork/engine/shared/recordLabel.js';
import type { DashboardDef } from '@mistriwork/kit/client/components/dashboardModel.js';
import { say } from '../copy/shell/components/AssistantPanelBlocks.js';

const Dashboard = onDemand(() => import('./Dashboard.js'), 'Dashboard');
const AssistantCustomBlock = onDemand(() => import('./sdk/AssistantCustomBlock.js'), 'AssistantCustomBlock');
const AssistantRichBlocks = onDemand(() => import('./AssistantRichBlocks.js'), 'AssistantRichBlocks');

/** Follows an inside link in the page; a modified click is the browser's (a new tab). */
export function Link({ to, children, onFollow }: { to: string; children: ReactNode; onFollow: (address: string) => void }) {
  return (
    <a
      href={shown(to)}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        onFollow(to);
      }}
    >
      {children}
    </a>
  );
}

/** Collect all citations belonging to the same assistant turn as item index `at`. */
export function turnCitations(items: readonly PanelItem[], at: number): ReadonlyMap<number, Citation> | undefined {
  let start = at;
  while (start > 0 && items[start - 1]?.type !== 'person') start--;
  let end = at + 1;
  while (end < items.length && items[end]?.type !== 'person') end++;
  const map = new Map<number, Citation>();
  for (let i = start; i < end; i++) {
    const entry = items[i];
    if (entry?.type === 'citations') {
      for (const c of entry.items) map.set(c.ref, c);
    }
  }
  return map.size ? map : undefined;
}

/** The model's words, drawn from their runs (assistantStream.ts `wordsOf`). */
export const Words = memo(function Words({
  text,
  onFollow,
  citations,
  onFocusCitation,
}: {
  text: string;
  onFollow: (address: string) => void;
  citations?: ReadonlyMap<number, Citation>;
  onFocusCitation?: (ref: number) => void;
}) {
  const paragraphs = useMemo(() => {
    const citeRefs = citations?.size ? new Set(citations.keys()) : undefined;
    return wordsOf(text, citeRefs);
  }, [text, citations]);
  const draw = (runs: Run[]) =>
    runs.map((run, at) => {
      if ('link' in run)
        return (
          <Link key={at} to={run.link} onFollow={onFollow}>
            {run.text}
          </Link>
        );
      if ('cite' in run) {
        const cited = citations?.get(run.cite);
        if (cited) return <CitationPill key={at} citation={cited} onFollow={onFollow} onFocusSource={onFocusCitation} />;
        return run.text;
      }
      if (run.mark === 'strong') return <strong key={at}>{run.text}</strong>;
      if (run.mark === 'code') return <code key={at}>{run.text}</code>;
      return run.text;
    });
  return (
    <>
      {paragraphs.map((paragraph, p) =>
        'table' in paragraph ? (
          <div key={p} className="assistant-words-table">
            <table>
              <thead>
                <tr>
                  {paragraph.table.head.map((cell, c) => (
                    <th key={c} scope="col">
                      {draw(cell)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {paragraph.table.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => (
                      <td key={c}>{draw(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : paragraph.list ? (
          <ul key={p}>
            {paragraph.lines.map((line, l) => (
              <li key={l}>{draw(line)}</li>
            ))}
          </ul>
        ) : (
          <p key={p}>{paragraph.lines.flatMap((line, l) => (l ? [<br key={`br${l}`} />, ...draw(line)] : draw(line)))}</p>
        ),
      )}
    </>
  );
});

/** Whether the App's list over a table offers a menu on each row (`rowActions`): a chat table of it offers the same. */
/* A table drawn here offers its rows' menus where one of the App's views over it does, and only to a reader with a verb to run. */
function rowActionsOn(tableId: unknown): boolean {
  const app = activeApp() as AppPayloadApp | null;
  if (typeof tableId !== 'string') return false;
  return (
    Object.values(app?.views ?? {}).some(
      (view) => (view as { table?: string; rowActions?: true }).table === tableId && (view as { rowActions?: true }).rowActions === true,
    ) && mayRunAny(app, tableId, (resourceOf(app, tableId)?.actions ?? []) as AppAction[])
  );
}

const WIDE_SECTION_KINDS = new Set(['rows', 'board', 'funnel']);
const CANVAS_CAPABLE_KINDS = new Set<AssistantBlock['kind']>([
  'section',
  'metrics',
  'timeline',
  'gallery',
  'calendar',
  'tabs',
  'custom',
  'record',
]);

export function blockTitle(block: AssistantBlock): string {
  if (block.kind === 'section') {
    const t = block.section.title;
    return typeof t === 'string' && t.trim()
      ? t.trim()
      : block.section.table || block.section.kind
        ? humanName(String(block.section.table ?? block.section.kind))
        : say('canvasTitle');
  }
  if (block.kind === 'custom') return block.title || humanName(block.name);
  if (block.kind === 'record') return block.title;
  if (block.kind === 'timeline') return block.title || humanName(block.table);
  if (block.kind === 'metrics' || block.kind === 'tabs' || block.kind === 'callout') return block.title || say('canvasTitle');
  return say('canvasTitle');
}

function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  return ms < 1000 ? `${Math.max(1, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** A block the server validated, drawn by the App's own components or an author's interactive custom block. */
export function Block({
  block,
  onFollow,
  onSendMessage,
  onOpenCanvas,
  streaming = false,
  presentation = 'inline',
}: {
  block: AssistantBlock;
  onFollow: (address: string) => void;
  onSendMessage?: (text: string) => void;
  onOpenCanvas?: (block: AssistantBlock) => void;
  streaming?: boolean;
  presentation?: 'inline' | 'canvas';
}) {
  const app = activeApp() as AppPayloadApp | null;
  const dashboard = useMemo(() => {
    if (block.kind !== 'section') return null;
    /* A table's rows open their records, and — where the App's list over the table offers it — carry the list's own row menu. */
    const section =
      block.section.kind === 'rows' && rowActionsOn(block.section.table) ? { ...block.section, rowActions: true } : block.section;
    return { id: 'assistant', label: String(section.title ?? ''), sections: [section] } as unknown as DashboardDef;
  }, [block]);
  const metricsDash = useMemo(() => {
    if (block.kind !== 'metrics') return null;
    return { id: 'assistant-metrics', label: block.title ?? '', sections: block.sections } as unknown as DashboardDef;
  }, [block]);

  const canCanvas = presentation === 'inline' && Boolean(onOpenCanvas) && CANVAS_CAPABLE_KINDS.has(block.kind);
  const canvasAction = canCanvas ? (
    <Button size="xs" variant="ghost" onClick={() => onOpenCanvas!(block)}>
      {say('openInCanvas')}
    </Button>
  ) : null;
  const streamingBadge = streaming ? (
    <span className="assistant-streaming-pill" aria-live="polite">
      <span className="assistant-streaming-dot" aria-hidden="true" />
      {say('streamingBlock')}
    </span>
  ) : null;

  if (dashboard && block.kind === 'section') {
    const isWide = WIDE_SECTION_KINDS.has(String(block.section.kind ?? ''));
    return (
      <div className={`assistant-block assistant-section${isWide ? ' assistant-block-wide' : ''}`}>
        {canCanvas && (
          <div className="assistant-block-bar">
            <div className="assistant-block-bar-actions">{canvasAction}</div>
          </div>
        )}
        <Dashboard dashboard={dashboard} />
      </div>
    );
  }
  if (metricsDash && block.kind === 'metrics') {
    return (
      <section className="assistant-block assistant-metrics assistant-block-wide" aria-label={block.title || undefined}>
        {(block.title || canCanvas) && (
          <div className="assistant-block-bar">
            {block.title ? <h3 className="assistant-block-heading">{block.title}</h3> : null}
            <div className="assistant-block-bar-actions">{canvasAction}</div>
          </div>
        )}
        <div className="assistant-metrics-grid">
          <Dashboard dashboard={metricsDash} />
        </div>
      </section>
    );
  }
  if (block.kind === 'callout') {
    return (
      <Callout tone={block.tone} title={block.title} className={`assistant-callout${streaming ? ' assistant-block-streaming' : ''}`}>
        <div className="assistant-text">
          <Words text={block.body} onFollow={onFollow} />
        </div>
      </Callout>
    );
  }
  if (block.kind === 'gallery' || block.kind === 'calendar')
    return <AssistantRichBlocks block={block} canvasAction={canvasAction} onFollow={onFollow} />;
  if (block.kind === 'timeline') {
    return (
      <section className="assistant-block assistant-timeline" aria-label={block.title || block.table}>
        {(block.title || canCanvas) && (
          <div className="assistant-block-bar">
            {block.title ? <h3 className="assistant-block-heading">{block.title}</h3> : null}
            <div className="assistant-block-bar-actions">{canvasAction}</div>
          </div>
        )}
        <ol className="assistant-timeline-list">
          {block.items.map((item, i) => (
            <li key={`${item.label}:${item.when}:${i}`} className="assistant-timeline-item">
              <span className="assistant-timeline-dot" aria-hidden="true" />
              <div className="assistant-timeline-content">
                <div className="assistant-timeline-row">
                  <span className="assistant-timeline-label">
                    {item.address && inside(item.address) ? (
                      <Link to={item.address} onFollow={onFollow}>
                        {item.label}
                      </Link>
                    ) : (
                      item.label
                    )}
                  </span>
                  {item.badge ? <span className="assistant-timeline-badge">{item.badge}</span> : null}
                  {item.when ? <time className="assistant-timeline-when">{item.when}</time> : null}
                </div>
                {item.detail ? <p className="assistant-timeline-detail">{item.detail}</p> : null}
              </div>
            </li>
          ))}
        </ol>
      </section>
    );
  }
  if (block.kind === 'tabs') {
    if (!block.tabs.length) return null;
    return (
      <section className="assistant-block assistant-tabs assistant-block-wide" aria-label={block.title || undefined}>
        {(block.title || canCanvas) && (
          <div className="assistant-block-bar">
            {block.title ? <h3 className="assistant-block-heading">{block.title}</h3> : null}
            <div className="assistant-block-bar-actions">{canvasAction}</div>
          </div>
        )}
        <Tabs
          defaultValue={block.tabs[0].id}
          variant="underline"
          items={block.tabs.map((tab) => ({
            value: tab.id,
            label: tab.label,
            content: (
              <Block
                block={tab.block}
                onFollow={onFollow}
                onSendMessage={onSendMessage}
                onOpenCanvas={onOpenCanvas}
                presentation={presentation}
              />
            ),
          }))}
        />
      </section>
    );
  }
  if (block.kind === 'custom') {
    const componentId = block.componentId ?? app?.assistant?.customBlocks?.[block.name]?.componentId;
    const hasCompiledComponent = Boolean(componentId && app?.components && Object.hasOwn(app.components, componentId));
    const entries = Object.entries(block.props).slice(0, 12);
    const showBar = (presentation === 'inline' && Boolean(block.title)) || streaming || canCanvas;
    return (
      <section
        className={`assistant-block assistant-custom${streaming ? ' assistant-block-streaming' : ''}`}
        data-custom-block={block.name}
        data-streaming={streaming ? '' : undefined}
        aria-label={block.title || block.name}
      >
        {showBar && (
          <div className="assistant-block-bar">
            {presentation === 'inline' && block.title ? <h3 className="assistant-block-heading">{block.title}</h3> : null}
            <div className="assistant-block-bar-actions">
              {streamingBadge}
              {canvasAction}
            </div>
          </div>
        )}
        {hasCompiledComponent && componentId ? (
          <AssistantCustomBlock
            componentId={componentId}
            given={{
              name: block.name,
              ...(block.title ? { title: block.title } : {}),
              props: block.props,
              streaming,
              presentation,
              sendMessage: (prompt: string) => {
                if (typeof prompt === 'string' && prompt.trim()) onSendMessage?.(prompt.trim());
              },
              navigate: (address: string) => {
                if (typeof address === 'string' && inside(address)) onFollow(address);
              },
              openCanvas: () => onOpenCanvas?.(block),
            }}
          />
        ) : (
          <dl className="peekpanel-fields">
            {entries.map(([key, value]) => (
              <div className="field" key={key}>
                <dt>{key === LABEL_SEGMENT ? say('common.name') : humanName(key)}</dt>
                <dd>
                  {typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
                    ? String(value)
                    : JSON.stringify(value)}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    );
  }
  if (block.kind !== 'record') return null;
  return (
    <div className="assistant-record-wrap">
      {canCanvas && (
        <div className="assistant-block-bar">
          <div className="assistant-block-bar-actions">{canvasAction}</div>
        </div>
      )}
      <RecordCard block={block} onFollow={onFollow} />
    </div>
  );
}

/** A bounded subagent delegation card (`parent → child`) with live status, child reasoning, summary, and nested blocks. */
export function DelegationCard({
  item,
  showReasoning,
  onFollow,
  onSendMessage,
  onOpenCanvas,
}: {
  item: DelegationItem;
  showReasoning: boolean;
  onFollow: (address: string) => void;
  onSendMessage: (text: string) => void;
  onOpenCanvas: (id: string, block: AssistantBlock) => void;
}) {
  const duration = formatDuration(item.durationMs);
  return (
    <details
      className="assistant-delegation"
      data-status={item.status}
      open={item.status === 'running' || Boolean(item.blocks?.length)}
      aria-label={say('delegationRegion')}
    >
      <summary className="assistant-delegation-summary">
        <span className="assistant-delegation-route">
          {item.fromAgentName ? (
            <>
              <span>{item.fromAgentName}</span>
              <span className="assistant-delegation-arrow" aria-hidden="true">
                →
              </span>
            </>
          ) : null}
          <span>{item.agentName}</span>
        </span>
        <span className="assistant-delegation-task" title={item.task}>
          {item.task}
        </span>
        <span className="assistant-delegation-meta">
          {item.status === 'running' ? (
            <>
              <span className="assistant-streaming-dot" aria-hidden="true" />
              {say('delegationRunning')}
            </>
          ) : item.status === 'error' ? (
            say('delegationFailed')
          ) : (
            (duration ?? say('delegatedTo', { agent: item.agentName }))
          )}
        </span>
      </summary>
      {(item.reasoning || item.summary || (item.blocks && item.blocks.length > 0)) && (
        <div className="assistant-delegation-body">
          {showReasoning && item.reasoning ? (
            <AiReasoning
              text={item.reasoning}
              words={{
                thinking: say('thinking'),
                thought: say('reasoning'),
                thoughtFor: (d) => say('thoughtFor', { duration: d }),
                redacted: say('reasoningRedacted'),
                regionLabel: say('reasoningRegion'),
              }}
            />
          ) : null}
          {item.summary ? (
            <div className="assistant-text">
              <Words text={item.summary} onFollow={onFollow} />
            </div>
          ) : null}
          {item.blocks && item.blocks.length > 0 ? (
            <div className="assistant-delegation-blocks">
              {item.blocks.map((childBlock, i) => (
                <Block
                  key={`${item.id}_b${i}`}
                  block={childBlock}
                  onFollow={onFollow}
                  onSendMessage={onSendMessage}
                  onOpenCanvas={(blk) => onOpenCanvas(`${item.id}_b${i}`, blk)}
                />
              ))}
            </div>
          ) : null}
        </div>
      )}
    </details>
  );
}

/**
 * One record, as the peek card draws it, with the record's own bar under it:
 * the verbs its page would offer this person for its state now, each through
 * the page's own path (Actions.tsx), and Edit where they may write it — the
 * record's own form, in its dialog. After a verb the card reads the record
 * again, so it says what the record now is.
 */
/* A field on a record card: a reference by its record's name (as the glance
   draws it), a long single line cut with an ellipsis and its whole in the
   title (as the grid does), anything else as the record page says it. */
function CardValue({
  column,
  table,
  name,
  value,
  label,
  tableId,
  row,
}: {
  column: TableMeta['columns'][number] | undefined;
  table: TableMeta | undefined;
  name: string;
  value: unknown;
  label: unknown;
  tableId: string;
  row: Record<string, unknown>;
}) {
  if (column?.references && table && value !== null && value !== undefined && String(value) !== '')
    return <RefJump references={column.references} value={value} label={label} table={table} column={name} row={row} />;
  /* A rollup or computed column is no column of the table's, and is dressed by its own rule all the same: a balance kept
     in cents is said as money, not as 12500. */
  return (
    <Value col={column ?? ({ name, type: '' } as TableMeta['columns'][number])} value={value} tableId={tableId} compact links={false} />
  );
}

function RecordCard({ block, onFollow }: { block: Extract<AssistantBlock, { kind: 'record' }>; onFollow: (address: string) => void }) {
  const app = activeApp() as AppPayloadApp | null;
  const table = findTable(block.table) as TableMeta | undefined;
  const queryClient = useQueryClient();
  const connection = state.activeConnection ?? undefined;
  const actions = (resourceOf(app, block.table)?.actions ?? []) as AppAction[];
  const editable = Boolean(table) && writeAllowed(block.table);
  const runnable = mayRunAny(app, block.table, actions);
  /* The card reads its record the way a glance does (PeekPanel): the fields
     it shows plus each reference's name, one row by its key. An action or an
     edit invalidates every query, this one with them, so the card re-reads
     to what the record is now. Until the read lands it says what the tool said. */
  const names = Object.keys(block.values);
  const projection = table ? referenceProjection(state.schema, table, names, true, labelPath) : undefined;
  const read = useQuery<Record<string, unknown> | null>({
    queryKey: ['assistant-record', connection ?? '', block.table, JSON.stringify(block.key)],
    enabled: Boolean(table && projection),
    queryFn: async () => {
      const data = (await api('/api/view/run', {
        count: 'none',
        view: {
          id: `assistant:${block.table}`,
          name: table!.name,
          base: table!.id,
          columns: projection!.fetched.map((path) => ({ path })),
          filter: pathEqualityFilter(block.key),
          limit: 1,
        },
      })) as { rows?: Array<Record<string, unknown>> };
      return data.rows?.[0] ?? null;
    },
    retry: false,
  });
  const row = read.data ?? undefined;
  const values = row
    ? Object.fromEntries(names.map((name) => [name, Object.hasOwn(row, name) ? row[name] : block.values[name]]))
    : block.values;
  const refLabel = (name: string) => {
    const at = projection?.labels.get(name);
    return row && at !== undefined ? row[at] : undefined;
  };
  const reread = () => void queryClient.invalidateQueries();
  // Big ids arrive as strings and stay strings (CLAUDE.md, values that are not numbers).
  const columns = table?.columns ?? [];
  const fields = Object.entries(values)
    .filter(([name]) => !columns.find((column) => column.name === name)?.primaryKey)
    .slice(0, 10);
  return (
    <div className="assistant-block assistant-record">
      <div className="assistant-record-title">
        {block.address && inside(block.address) ? (
          <Link to={block.address} onFollow={onFollow}>
            {block.title}
          </Link>
        ) : (
          block.title
        )}
      </div>
      <dl className="peekpanel-fields">
        {fields.map(([name, value]) => (
          <div className="field" key={name}>
            <dt>{columnLabel(block.table, name) ?? (name === LABEL_SEGMENT ? say('common.name') : humanName(name))}</dt>
            <dd title={typeof value === 'string' && !columns.find((column) => column.name === name)?.references ? value : undefined}>
              <CardValue
                column={columns.find((column) => column.name === name)}
                table={table}
                name={name}
                value={value}
                label={refLabel(name)}
                tableId={block.table}
                row={values}
              />
            </dd>
          </div>
        ))}
      </dl>
      {table && (editable || runnable) && (
        <div className="assistant-record-actions" role="group" aria-label={say('recordActions', { label: block.title })}>
          {actions.length > 0 && (
            <ActionBar
              tableId={block.table}
              actions={actions}
              recordKey={block.key}
              label={block.title}
              matches={(when) => rootMatches(table, block.key, when, connection)}
              canUpdate={writeAllowed(block.table)}
              grantedCommands={app?.grantedCommands ?? []}
              grantedActions={grantedActionIds(app, block.table)}
              onDone={reread}
            />
          )}
          {editable && pageBridge.openPeek && (
            <Button
              className="page-action"
              ariaLabel={say('editRecordLabel', { label: block.title })}
              onClick={() => pageBridge.openPeek!(block.table, { ...block.key }, block.title, 'modal')}
            >
              {say('editRecord')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function Steps({ steps, running }: { steps: Extract<PanelItem, { type: 'step' }>[]; running?: string }) {
  return (
    <details className="assistant-steps">
      <summary aria-live={running ? 'polite' : undefined} aria-atomic={running ? true : undefined}>
        {running ?? say('steps', { count: steps.length })}
      </summary>
      <ol>
        {steps.map((step) => (
          <li key={step.id} className={step.failed ? 'assistant-step-failed' : undefined}>
            {step.label}
          </li>
        ))}
      </ol>
    </details>
  );
}
