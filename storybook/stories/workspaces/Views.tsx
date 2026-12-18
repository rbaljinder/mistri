import { useState } from 'react';
import { Avatar } from '@mistriwork/ui/Avatar.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Sparkline, StackedBarChart } from '@mistriwork/ui/charts.js';
import {
  DataTable,
  KanbanBoard,
  GanttView,
  CardGridView,
  ResourceScheduleBoard,
  TreeView,
  type DataTableDensity,
} from '@mistriwork/ui/views.js';
import {
  Alert,
  Beside,
  Card,
  DropdownMenu,
  EmptyState,
  Heading,
  ItemList,
  ItemRow,
  Meter,
  Row,
  Stack,
  StatusDot,
  Text,
} from '@mistriwork/ui/primitives.js';
import { Icon } from '../../../packages/kit/src/client/components/Icon.js';
import { sites, dateLabel, dayKey, projects, type Workspace, type Entry } from './data.js';

interface Context {
  app: Workspace;
  rows: Entry[];
  items: Entry[];
  screen: string;
  store: (record: Entry, action: string) => void;
  open: (id: string) => void;
  density: DataTableDensity;
  spacing: (d: DataTableDensity) => void;
  calendarDate: string;
  setCalendarDate: (date: string) => void;
  startEdit: (entry: Entry) => void;
  showAll: () => void;
}
const total = (rows: readonly Entry[]) => rows.reduce((s, r) => s + r.value, 0);
const stage = (item: Entry) => (item.done ? 'done' : item.review ? 'review' : 'open');

function Sheet({ app, rows, store, open, density, spacing }: Context) {
  const [grouped, group] = useState(true);
  const [issue, error] = useState('');
  const max = Math.max(...rows.map((r) => r.value));
  return (
    <Stack gap="sm">
      <Row>
        <DropdownMenu
          trigger={
            <Button variant="secondary" size="sm">
              Density · {density}
            </Button>
          }
          items={(['compact', 'comfortable', 'spacious'] as const).map((label) => ({ label, onSelect: () => spacing(label) }))}
        />
        <Button size="sm" variant="secondary" aria-pressed={grouped} onClick={() => group(!grouped)}>
          {grouped ? 'Ungroup' : 'Group by ' + app.groupBy}
        </Button>
        <Text size="sm" muted>
          Enter to edit · Arrows to move · Escape to cancel
        </Text>
      </Row>
      {issue && <Alert tone="critical" title={issue} onDismiss={() => error('')} />}
      <DataTable
        ariaLabel={app.title}
        data={rows}
        getRowId={(r) => r.id}
        columnConfigurable
        density={density}
        selectable
        stickyHeader
        paginated
        pageSize={20}
        groupBy={grouped ? 'group' : undefined}
        renderGroupHeader={(key, count, entries) => (
          <Row>
            <strong>{key}</strong>
            <Text size="sm" muted>
              {count} · {app.format(total(entries))}
            </Text>
          </Row>
        )}
        onRowClick={(r) => open(r.id)}
        onCellEdit={(_, field, v, r) => {
          if (!v.trim()) {
            error('An owner and group are required.');
            return false;
          }
          error('');
          store({ ...r, [field]: v.trim() }, 'Updated ' + (field === 'group' ? app.groupBy.toLowerCase() : 'owner'));
          return true;
        }}
        columns={[
          {
            id: 'name',
            header: 'Record',
            sortable: true,
            hideable: false,
            cell: (r) => (
              <div className="ws-identity">
                <Avatar name={r.name} size="sm" />
                <Stack gap="xs">
                  <strong>{r.name}</strong>
                  <Text size="sm" muted>
                    {r.id}
                  </Text>
                </Stack>
              </div>
            ),
          },
          { id: 'owner', header: 'Owner', sortable: true, editable: true },
          { id: 'group', header: app.groupBy, editable: true, sortable: true },
          { id: 'date', header: 'Scheduled', sortable: true, cell: (r) => dateLabel(r.date) },
          {
            id: 'done',
            header: 'Status',
            sortable: true,
            cell: (r) => (
              <StatusDot tone={r.done ? 'good' : 'info'}>{r.done ? app.complete : r.review ? 'In review' : app.pending}</StatusDot>
            ),
          },
          {
            id: 'value',
            header: app.metric,
            align: 'right',
            sortable: true,
            cell: (r) => (
              <Stack gap="xs">
                <Text tabular weight="semibold">
                  {app.format(r.value)}
                </Text>
                <Meter fluid size="sm" value={r.value} max={max} ariaLabel={app.metric + ' relative to largest'} showValue={false} />
              </Stack>
            ),
          },
          { id: 'site', header: 'Site', defaultHidden: true },
        ]}
        rowActions={(r) => [
          { id: 'open', label: 'Open record', onSelect: () => open(r.id) },
          {
            id: 'change',
            label: r.done ? 'Reopen' : app.action,
            onSelect: () => store({ ...r, done: !r.done, review: false }, r.done ? 'Reopened' : app.complete),
          },
        ]}
      />
    </Stack>
  );
}

function Lanes({ app, rows, store, open }: Context) {
  const [swimlanes, set] = useState(false);
  const [order, reorder] = useState<string[]>([]);
  const groups = swimlanes ? [...new Set(rows.map((r) => r.owner))] : [''];
  const columns = [
    { id: 'open', title: app.pending, tone: 'info' as const },
    { id: 'review', title: 'In review', tone: 'warning' as const },
    { id: 'done', title: app.complete, tone: 'good' as const },
  ];
  return (
    <Stack gap="md">
      <Row>
        <Button variant="secondary" size="sm" aria-pressed={swimlanes} onClick={() => set(!swimlanes)}>
          Swimlanes by owner
        </Button>
        <Text muted size="sm">
          Move cards between stages or open one for details.
        </Text>
      </Row>
      {groups.map((owner) => {
        const subset = rows.filter((r) => !owner || r.owner === owner);
        const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : Infinity);
        const value = Object.fromEntries(
          columns.map((c) => [
            c.id,
            subset
              .filter((r) => stage(r) === c.id)
              .map((r) => r.id)
              .sort((a, b) => rank(a) - rank(b)),
          ]),
        );
        return (
          <Stack key={owner} gap="sm">
            {owner && (
              <Heading level={3}>
                {owner} · {app.format(total(subset))}
              </Heading>
            )}
            <KanbanBoard
              columns={columns}
              laneHeight="content"
              cardLayout="detailed"
              allowCreate={false}
              formatMetric={app.format}
              value={value}
              cards={subset.map((r) => ({
                id: r.id,
                code: r.id,
                title: r.name,
                description: r.note,
                assignee: { name: r.owner },
                tags: [{ label: r.group }],
                metric: r.value,
                dueDate: r.date,
                tone: r.done ? 'good' : 'info',
              }))}
              onCardClick={(card) => open(card.id)}
              onValueChange={(next) => {
                const nextOrder = Object.values(next).flat();
                reorder([...nextOrder, ...order.filter((id) => !nextOrder.includes(id))]);
                const changed = subset.find((r) => !next[stage(r)]?.includes(r.id));
                if (changed) {
                  const lane = columns.find((c) => next[c.id]?.includes(changed.id));
                  if (lane) store({ ...changed, done: lane.id === 'done', review: lane.id === 'review' }, 'Moved to ' + lane.title);
                }
              }}
            />
          </Stack>
        );
      })}
    </Stack>
  );
}

// Small architectural illustrations for the fictional offices. The location name is rendered as text.
function Cover({ site }: { site: string }) {
  const n = sites.indexOf(site);
  return (
    <svg viewBox="0 0 320 106" className="ws-cover" data-place={n} aria-hidden="true">
      <circle cx={n % 2 ? 74 : 245} cy="40" r="29" fill="currentColor" opacity=".28" />
      <path d="M0 79 Q58 57 110 74 T235 64 T320 76 V106 H0Z" fill="currentColor" opacity=".2" />
      <g transform={'translate(' + (30 + n * 16) + ' 0)'} fill="var(--surface)" stroke="currentColor" strokeWidth="1.6">
        <path
          d={
            [
              'M12 88V38L70 18L123 38V88Z',
              'M0 86V20H76V45H119V86Z',
              'M15 86V44L56 22V44L100 22V86Z',
              'M0 86V28H115V86Z',
              'M4 86V55A55 40 0 0 1 114 55V86Z',
            ][n]
          }
        />
        <path d="M-10 87H204 M88 87V53H160V87 M18 86V57H63V86 M33 57V86 M48 57V86" />
        {[99, 116, 133].map((x) => (
          <path key={x} d={'M' + x + ' 63h10v10h-10z'} fill="currentColor" opacity=".65" />
        ))}
        <path d="M179 88V62" />
        <ellipse cx="179" cy="53" rx="12" ry="19" fill="currentColor" />
      </g>
    </svg>
  );
}
function SiteMap({ rows, open }: Context) {
  const [active, choose] = useState('');
  const positions = [
    [46, 15],
    [52, 48],
    [16, 40],
    [84, 58],
    [32, 82],
  ];
  const subset = rows.filter((r) => !active || r.site === active);
  return (
    <Beside
      stackBelow="45rem"
      railWidth="18rem"
      rail={
        <Card title={active || 'All sites'}>
          <ItemList ariaLabel="At this site" empty="No matching records">
            {subset.map((i) => (
              <ItemRow key={i.id} title={i.name} description={i.site} onClick={() => open(i.id)} />
            ))}
          </ItemList>
          <Button variant="ghost" disabled={!active} onClick={() => choose('')}>
            Show all sites
          </Button>
        </Card>
      }
    >
      <Card title="Campus map" description="Illustrated site plan · Choose a marker to explore work at that location.">
        <div className="ws-map">
          <svg viewBox="0 0 500 350" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 0H500V120Q360 115 295 48T0 72Z" fill="var(--accent)" opacity=".2" />
            <path
              stroke="var(--surface)"
              strokeWidth="12"
              fill="none"
              d="M-10 190L360 140L501 187M180 0L120 351M350 0L330 351M0 310L500 250M0 95L290 74"
            />
          </svg>
          {sites.map((site, i) => (
            <button
              type="button"
              key={site}
              aria-label={site}
              aria-pressed={active === site}
              style={{ left: positions[i]![0] + '%', top: positions[i]![1] + '%' }}
              onClick={() => choose(site)}
            >
              <Icon name="map-pin" size={19} />
              {site} · {rows.filter((r) => r.site === site).length}
            </button>
          ))}
        </div>
      </Card>
    </Beside>
  );
}

function Report({ rows, app, open }: Context) {
  const [focus, choose] = useState('');
  const [byOwner, group] = useState(false);
  const key = (item: Entry) => (byOwner ? item.owner : item.group);
  const groups = [...new Set(rows.map(key))];
  const data = groups.map((group) => {
    const section = rows.filter((r) => key(r) === group);
    return { group, pending: total(section.filter((i) => !i.done)), complete: total(section.filter((i) => i.done)) };
  });
  const selected = groups.includes(focus) ? focus : '';
  const matches = rows.filter((r) => !selected || key(r) === selected);
  const amounts = matches
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((r) => r.value);
  const summary = total(matches);
  return (
    <Beside
      railWidth="20rem"
      stackBelow="47rem"
      rail={
        <Card title={selected || 'All groups'} description={matches.length + ' records'}>
          <Stack gap="md">
            <Heading level={2}>{app.format(summary)}</Heading>
            <Sparkline data={amounts} ariaLabel={app.metric + ' in schedule order'} formatValue={app.format} height={48} width={160} />
            <Text muted size="sm">
              Values in schedule order
            </Text>
            <ItemList ariaLabel="Drill down">
              {matches.map((r) => (
                <ItemRow key={r.id} title={r.name} description={r.owner} trailing={app.format(r.value)} onClick={() => open(r.id)} />
              ))}
            </ItemList>
          </Stack>
        </Card>
      }
    >
      <Card title={app.metric + ' by ' + (byOwner ? 'owner' : app.groupBy.toLowerCase())}>
        <Stack gap="lg">
          <Row>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                group(!byOwner);
                choose('');
              }}
            >
              Group by {byOwner ? app.groupBy : 'owner'}
            </Button>
            <Button variant="ghost" size="sm" disabled={!selected} onClick={() => choose('')}>
              All groups
            </Button>
          </Row>
          <StackedBarChart
            data={data}
            xKey="group"
            series={[
              { key: 'pending', label: app.pending },
              { key: 'complete', label: app.complete },
            ]}
            formatValue={app.format}
            height={240}
            ariaLabel={app.metric + ' by group'}
          />
          <div className="ws-legend">
            {data.map((d) => (
              <button type="button" key={d.group} aria-pressed={d.group === selected} onClick={() => choose(d.group)}>
                <span>{d.group}</span>
                <strong>{app.format(d.pending + d.complete)}</strong>
                <Icon name="arrow-right" size={14} />
              </button>
            ))}
          </div>
        </Stack>
      </Card>
    </Beside>
  );
}
function Resources({ items, rows, open, store, app, calendarDate, setCalendarDate, startEdit }: Context) {
  const [problem, error] = useState('');
  const resources = [...new Set(items.map((i) => i.owner))].map((id) => ({ id, label: id }));
  const day = items.filter((r) => r.date === calendarDate);
  const events = day
    .filter((r) => rows.includes(r))
    .map((r) => ({ id: r.id, title: r.name, resourceId: r.owner, startMinute: r.start, endMinute: r.end, subtitle: r.group }));
  const conflicts = (id: string, owner: string, start: number, end: number) =>
    day.some((r) => r.id !== id && r.owner === owner && r.start < end && r.end > start);
  return (
    <Stack gap="md">
      {problem && <Alert tone="critical" title={problem} onDismiss={() => error('')} />}
      <ResourceScheduleBoard
        date={calendarDate}
        onDateChange={(date) => {
          error('');
          setCalendarDate(date);
        }}
        startMinute={Math.min(480, ...events.map((e) => e.startMinute))}
        endMinute={Math.max(1080, ...events.map((e) => e.endMinute))}
        resources={resources}
        events={events}
        onEventClick={(e) => open(e.id)}
        onEventMove={(m) => {
          if (conflicts(m.event.id, m.toResourceId, m.toStartMinute, m.toEndMinute))
            return error('This person is already booked. Choose another slot.');
          const r = items.find((i) => i.id === m.event.id)!;
          store({ ...r, owner: m.toResourceId, start: m.toStartMinute, end: m.toEndMinute }, 'Rescheduled');
          error('');
        }}
        onOpenSlotClick={(slot) => {
          const end = Math.min(slot.startMinute + 60, slot.endMinute);
          if (conflicts('', slot.resourceId, slot.startMinute, end))
            return error('This slot includes a booking outside the current filters.');
          startEdit({
            id: app.items[0]!.id.split('-')[0] + '-N' + (items.length + 1),
            name: '',
            value: 1,
            owner: slot.resourceId,
            group: app.items[0]!.group,
            site: sites[0]!,
            date: calendarDate,
            start: slot.startMinute,
            end,
            note: '',
            history: [],
          });
        }}
      />
    </Stack>
  );
}
export function OtherViews(context: Context) {
  const { rows, app, screen, open, showAll } = context;
  if (!rows.length) return <EmptyState title="No matching records" action={<Button onClick={showAll}>Show all records</Button>} />;
  switch (screen) {
    case 'report':
      return <Report {...context} />;
    case 'resources':
      return <Resources {...context} />;
    case 'map':
      return <SiteMap {...context} />;
    case 'table':
      return <Sheet {...context} />;
    case 'board':
      return <Lanes {...context} />;
    case 'tree':
      return (
        <Card title={app.groupBy + ' directory'}>
          <TreeView
            searchable
            expandOnPress
            defaultExpandedIds={[...new Set(rows.map((r) => 'group:' + r.group))]}
            onSelectNode={(node) => {
              if (node && !node.children) open(node.id);
            }}
            nodes={[...new Set(rows.map((r) => r.group))].map((group) => {
              const entries = rows.filter((i) => i.group === group);
              return {
                id: 'group:' + group,
                label: group,
                badge: app.format(total(entries)),
                children: entries.map((r) => ({ id: r.id, label: r.name, badge: r.owner })),
              };
            })}
          />
        </Card>
      );
    case 'timeline': {
      const today = Date.parse(dayKey(0)),
        unit = 86400000;
      const base = Math.min(today, ...rows.map((r) => Date.parse(r.date))) - unit;
      const tasks = rows.map((r) => {
        const start = (Date.parse(r.date) - base) / unit;
        return {
          id: r.id,
          name: r.name,
          owner: r.owner,
          start,
          end: start + 1,
          progress: r.done ? 100 : 0,
          dependsOn: r.dependsOn?.filter((id) => rows.some((item) => item.id === id)),
          milestone: r.milestone,
          status: r.done ? app.complete : r.review ? 'In review' : app.pending,
        };
      });
      return (
        <Card
          title={app === projects ? 'Launch sequence' : 'Schedule'}
          description="Each bar marks the scheduled day. Open a record to change its date and time."
        >
          <GanttView
            tasks={tasks.map((t) => ({ ...t, locked: true }))}
            now={(today - base) / unit}
            startDate={new Date(base).toISOString().slice(0, 10)}
            max={Math.max(7, ...tasks.map((t) => t.end + 1))}
            onTaskClick={(t) => open(t.id)}
          />
        </Card>
      );
    }
    default:
      return (
        <CardGridView
          ariaLabel={app.title}
          columns={3}
          gridHeight="content"
          items={rows.map((r) => ({
            id: r.id,
            code: r.id,
            title: r.name,
            cover: <Cover site={r.site} />,
            description: r.note,
            subtitle: r.site + ' · ' + r.group,
            assignee: { name: r.owner },
            status: { label: r.done ? app.complete : r.review ? 'In review' : app.pending, tone: r.done ? 'good' : 'info' },
            metrics: [
              { label: app.metric, value: app.format(r.value) },
              { label: 'Date', value: dateLabel(r.date) },
            ],
          }))}
          onCardClick={(card) => open(card.id)}
          cardActions={(card) => [{ label: 'Edit', onSelect: () => context.startEdit(rows.find((r) => r.id === card.id)!) }]}
        />
      );
  }
}
