/** Each presentation reads the same filtered rows and opens the same inspector. */
import { useState } from 'react';
import { Icon } from '@mistriwork/ui';
import { DataTable, KanbanBoard, CalendarView, GanttView, CardGridView } from '@mistriwork/ui/views.js';
import { RangeGrid, type useDataViews } from '@mistriwork/ui/workspace.js';
import { people, priorities, stages, type Task } from './data.ts';
import type { Change } from './patch.ts';
import { code, date, total, keyOf, grid, patch, batch } from './project.ts';

export const views = (
  [
    ['list', 'List', 'list'],
    ['grid', 'Grid', 'table'],
    ['board', 'Board', 'kanban'],
    ['calendar', 'Calendar', 'calendar'],
    ['timeline', 'Timeline', 'chart-bar'],
    ['cards', 'Cards', 'squares-four'],
    ['overview', 'Overview', 'target'],
  ] as const
).map(([id, label, name]) => ({ id, label, icon: <Icon name={name} size={16} /> }));
export function avatar(name: string) {
  return (
    <span
      className="rl-face"
      aria-hidden
      style={{ '--person': 'var(--chart-' + (Math.max(0, people.indexOf(name)) + 1) + ',var(--accent))' } as React.CSSProperties}
    >
      {name
        .split(' ')
        .map((s) => s[0])
        .join('')
        .slice(0, 2)}
    </span>
  );
}
export function stage(t: Pick<Task, 'stage'>) {
  return (
    <span className="rl-stage" data-stage={t.stage}>
      <i />
      {t.stage}
    </span>
  );
}
export function priority(t: Task) {
  return (
    <span className="rl-priority" data-priority={t.priority}>
      <span aria-hidden>
        {[1, 2, 3].map((i) => (
          <i key={i} style={{ opacity: i <= 3 - priorities.findIndex((p) => p === t.priority) ? 1 : 0.25 }} />
        ))}
      </span>
      {t.priority}
    </span>
  );
}
const list = [
  {
    id: 'title',
    header: 'Task',
    cell: (t: Task) => (
      <span className="rl-title">
        <small>{code(t)}</small>
        {t.title}
      </span>
    ),
  },
  { id: 'stage', header: 'Stage', cell: stage },
  { id: 'priority', header: 'Priority', cell: priority },
  {
    id: 'owner',
    header: 'Owner',
    cell: (t: Task) => (
      <span className="rl-owner">
        {avatar(t.owner)}
        {t.owner}
      </span>
    ),
  },
  { id: 'points', header: 'Points', cell: (t: Task) => <b className="rl-estimate">{t.points}</b> },
  { id: 'due', header: 'Due', cell: date },
].map((col) => ({ ...col, sortable: true }));
function Overview({ rows, open }: { rows: Task[]; open: (id: string) => void }) {
  const todo = rows.filter((t) => t.stage !== 'Done').sort((a, b) => a.due.localeCompare(b.due));
  const complete = rows.length - todo.length;
  const fraction = Math.round((100 * complete) / rows.length);
  const max = Math.max(1, ...people.map((p) => total(todo.filter((t) => t.owner === p))));
  return (
    <div className="rl-overview">
      <section>
        <h3>Delivery progress</h3>
        <div className="rl-summary">
          <div className="rl-ring" style={{ background: 'conic-gradient(var(--accent) ' + fraction + '%,var(--line) 0)' }}>
            <b>{fraction}%</b>
          </div>
          <div>
            <strong>
              {complete} of {rows.length} delivered
            </strong>
            <p>{total(todo)} points remaining</p>
          </div>
        </div>
        <div className="rl-stages">
          {stages.map((s) => (
            <div key={s}>
              {stage({ stage: s })} <b>{rows.filter((t) => t.stage === s).length}</b>
            </div>
          ))}
        </div>
      </section>
      <section>
        <h3>Open points by owner</h3>
        {people.map((p) => {
          const n = total(todo.filter((t) => t.owner === p));
          return (
            <div className="rl-load" key={p}>
              {avatar(p)} {p}
              <meter value={n} max={max} />
              <b>{n}</b>
            </div>
          );
        })}
      </section>
      <section>
        <h3>Coming up</h3>
        {todo.length === 0 && <p>All tasks delivered</p>}
        {todo.slice(0, 6).map((t) => (
          <button key={t.id} onClick={() => open(keyOf(t))}>
            <small>{date(t)}</small>
            <strong>{t.title}</strong>
            {priority(t)}
            {stage(t)}
            {avatar(t.owner)}
            <Icon name="arrow-right" />
          </button>
        ))}
      </section>
    </div>
  );
}
export function Views({
  compact,
  state,
  open,
  commit,
  grouped,
  exampleRange,
  report,
}: {
  compact: boolean;
  state: ReturnType<typeof useDataViews<Task>>;
  open: (id: string) => void;
  commit: (items: Change[]) => Promise<void>;
  grouped: boolean;
  exampleRange: boolean;
  report: (error: string) => void;
}) {
  const { visible: rows, view, selectVisible, visibleSelection } = state;
  const [order, reorder] = useState<string[]>([]);
  const selected = { selectable: true, selectedIds: visibleSelection, onSelectedIdsChange: selectVisible };
  if (!rows.length)
    return (
      <div className="rl-zero">
        <h3>No matching tasks</h3>
        <button className="rl-button" onClick={state.resetFilters}>
          Clear filters
        </button>
      </div>
    );
  if (view === 'overview') return <Overview rows={rows} open={open} />;
  if (view === 'grid')
    return (
      <RangeGrid
        label="Task estimates"
        selectedIds={visibleSelection}
        onSelectedIdsChange={selectVisible}
        rows={rows}
        columns={grid}
        getId={keyOf}
        onCommit={(edits) => commit(batch(edits))}
        onOpen={(t) => open(keyOf(t))}
        groupBy={grouped ? (t) => t.stage : undefined}
        initialRange={exampleRange ? { anchor: { row: 1, col: 5 }, focus: { row: 5, col: 5 } } : undefined}
      />
    );
  if (view === 'calendar')
    return (
      <CalendarView
        events={rows.map((t) => ({ id: keyOf(t), title: t.title, date: t.due, locked: true }))}
        defaultSelectedDate={rows[0].due}
        mobileAgenda
        onEventClick={(e) => open(e.id)}
      />
    );
  if (view === 'timeline')
    return (
      <GanttView
        tasks={rows.map((t) => {
          const end = Number(t.due.slice(-2));
          return {
            id: keyOf(t),
            name: t.title,
            code: code(t),
            start: Math.max(0, end - Math.max(1, t.points)),
            end,
            locked: true,
            status: t.stage,
            progress: t.stage === 'Done' ? 100 : 0,
          };
        })}
        min={0}
        max={30}
        startDate="2026-06-01"
        onTaskClick={(t) => open(t.id)}
      />
    );
  if (view === 'cards')
    return (
      <CardGridView
        {...selected}
        items={rows.map((t) => ({
          id: keyOf(t),
          code: code(t),
          title: t.title,
          description: t.description,
          status: stage(t),
          assignee: { name: t.owner },
        }))}
        onCardClick={(t) => open(t.id)}
      />
    );
  if (view === 'board')
    return (
      <KanbanBoard
        columns={stages.map((id) => ({ id, title: id, metricUnit: 'pts' }))}
        cardLayout="dense"
        cards={rows.map((t) => ({
          id: keyOf(t),
          title: t.title,
          code: code(t),
          assignee: { name: t.owner },
          priority: ({ Urgent: 'urgent', High: 'high', Normal: 'medium', Low: 'low' } as const)[t.priority as (typeof priorities)[number]],
          metric: t.points,
          dueDate: date(t),
          metadata: t.points + ' pts',
        }))}
        value={Object.fromEntries(
          stages.map((s) => [
            s,
            rows
              .filter((t) => t.stage === s)
              .map(keyOf)
              .sort((a, b) => (order.indexOf(a) + 1 || Infinity) - (order.indexOf(b) + 1 || Infinity)),
          ]),
        )}
        onCardClick={(c) => open(c.id)}
        onTitleChangeRequest={async (c, title) => {
          const row = rows.find((t) => keyOf(t) === c.id);
          if (!row) return false;
          try {
            await commit([patch(row, { title })]);
            return true;
          } catch (e) {
            report(String(e));
            return false;
          }
        }}
        onValueChange={(lanes) => {
          const moves: Change[] = [];
          for (const [s, ids] of Object.entries(lanes))
            for (const id of ids) {
              const row = rows.find((t) => keyOf(t) === id);
              if (row && s !== row.stage) moves.push(patch(row, { stage: s }));
            }
          const sorted = Object.values(lanes).flat();
          if (!moves.length) reorder(sorted);
          else
            void commit(moves).then(
              () => reorder(sorted),
              (e) => report(String(e)),
            );
        }}
      />
    );
  return (
    <DataTable
      {...selected}
      getRowId={keyOf}
      columns={compact ? list.slice(0, 3) : list}
      data={rows}
      columnConfigurable={false}
      cardLayout={{ primary: 'title', columns: 2 }}
      onRowClick={(t) => open(keyOf(t))}
    />
  );
}
