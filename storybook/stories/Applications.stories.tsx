import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Avatar } from '@mistriwork/ui/Avatar.js';
import { Button } from '@mistriwork/ui/Button.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { StackedBarChart } from '@mistriwork/ui/charts.js';
import { DateField } from '@mistriwork/ui/DateField.js';
import { FileField } from '@mistriwork/ui/FileField.js';
import { AppShell, CalendarView, ActivityTimeline, type ActivityItem } from '@mistriwork/ui/views.js';
import {
  Alert,
  Beside,
  Card,
  DescriptionList,
  Drawer,
  EmptyState,
  Heading,
  ItemList,
  ItemRow,
  KpiStrip,
  SegmentedControl,
  PageHead,
  Row,
  Stack,
  StatCard,
  StatusDot,
  Text,
} from '@mistriwork/ui/primitives.js';
import { Icon, type IconName } from '../../packages/kit/src/client/components/Icon.js';

export default { title: 'Applications', parameters: { shell: true } } satisfies Meta;

interface WorkItem {
  id: string;
  name: string;
  group: string;
  owner: string;
  value: number;
  note: string;
  done?: boolean;
}

interface Workspace {
  team: string;
  title: string;
  icon: IconName;
  groupBy: string;
  metric: string;
  pending: string;
  complete: string;
  action: string;
  format: (n: number) => string;
  items: WorkItem[];
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const crm: Workspace = {
  team: 'Sales',
  title: 'Deal pipeline',
  icon: 'briefcase',
  groupBy: 'Channel',
  metric: 'Deal value',
  pending: 'Open',
  complete: 'Won',
  action: 'Mark as won',
  format: usd.format,
  items: [
    {
      id: 'DL-324',
      name: 'Northline Studio',
      group: 'Referral',
      owner: 'Mira Patel',
      value: 18400,
      note: 'Confirm the implementation dates for the annual contract.',
    },
    {
      id: 'DL-325',
      name: 'Arc Supply',
      group: 'Inbound',
      owner: 'Jon Bell',
      value: 9200,
      note: 'Send the revised quote for twelve seats.',
    },
    {
      id: 'DL-326',
      name: 'Pine Editions',
      group: 'Partner',
      owner: 'Ana Ruiz',
      value: 12600,
      note: 'Review the pilot results with the buyer.',
    },
    {
      id: 'DL-327',
      name: 'Loft Works',
      group: 'Inbound',
      owner: 'Mira Patel',
      value: 6800,
      note: 'Signed agreement received.',
      done: true,
    },
    {
      id: 'DL-328',
      name: 'Cedar Lab',
      group: 'Referral',
      owner: 'Jon Bell',
      value: 4100,
      note: 'Onboarding starts next Monday.',
      done: true,
    },
  ],
};
const inventory: Workspace = {
  team: 'Warehouse',
  title: 'Incoming stock',
  icon: 'package',
  groupBy: 'Location',
  metric: 'Quantity',
  pending: 'In transit',
  complete: 'Received',
  action: 'Receive shipment',
  format: (n) => n.toLocaleString('en-US') + ' units',
  items: [
    {
      id: 'PO-801',
      name: 'Linen notebooks',
      group: 'East',
      owner: 'Ada Chen',
      value: 240,
      note: 'Check cartons for moisture before shelving in A12.',
    },
    {
      id: 'PO-802',
      name: 'Brass clips',
      group: 'North',
      owner: 'Milo Park',
      value: 450,
      note: 'Verify the count against the packing slip.',
    },
    { id: 'PO-803', name: 'Oak trays', group: 'West', owner: 'Pia Cruz', value: 80, note: 'Inspect the finish and move to rack B4.' },
    { id: 'PO-804', name: 'Grid pads', group: 'East', owner: 'Ada Chen', value: 320, note: 'Count confirmed at dock four.', done: true },
    { id: 'PO-805', name: 'Desk calendars', group: 'West', owner: 'Pia Cruz', value: 150, note: 'Stocked on shelf D7.', done: true },
  ],
};
const operations: Workspace = {
  team: 'Service',
  title: 'Work orders',
  icon: 'toolbox',
  groupBy: 'Priority',
  metric: 'Estimated effort',
  pending: 'Assigned',
  complete: 'Resolved',
  action: 'Resolve order',
  format: (n) => n + ' h',
  items: [
    {
      id: 'WO-112',
      name: 'Loading bay sensor',
      group: 'Urgent',
      owner: 'Jo Singh',
      value: 3,
      note: 'Replace the sensor and check the alarm log.',
    },
    {
      id: 'WO-113',
      name: 'Lobby lighting',
      group: 'High',
      owner: 'Lucy Hill',
      value: 2,
      note: 'Test the replacement driver before reopening the lobby.',
    },
    {
      id: 'WO-114',
      name: 'Ventilation audit',
      group: 'Normal',
      owner: 'Sam West',
      value: 6,
      note: 'Record airflow readings in the three meeting rooms.',
    },
    {
      id: 'WO-115',
      name: 'Lift controls',
      group: 'Urgent',
      owner: 'Jo Singh',
      value: 4,
      note: 'Passed the safety inspection.',
      done: true,
    },
    { id: 'WO-116', name: 'Window seals', group: 'High', owner: 'Sam West', value: 5, note: 'All six seals replaced.', done: true },
  ],
};

const projects: Workspace = {
  team: 'Delivery',
  title: 'Launch projects',
  icon: 'list-checks',
  groupBy: 'Milestone',
  metric: 'Planned effort',
  pending: 'In progress',
  complete: 'Delivered',
  action: 'Complete task',
  format: (n) => n + ' h',
  items: [
    {
      id: 'PR-41',
      name: 'Confirm rollout dates',
      owner: 'Maya Chen',
      group: 'Planning',
      value: 4,
      note: 'Agree on the pilot window with Northline Studio.',
    },
    {
      id: 'PR-42',
      name: 'Audit keyboard navigation',
      owner: 'Owen Brooks',
      group: 'Build',
      value: 12,
      note: 'Verify the new account flows with a keyboard.',
    },
    {
      id: 'PR-43',
      name: 'Train support leads',
      owner: 'Nia Cruz',
      group: 'Release',
      value: 6,
      note: 'Record the walkthrough for the evening shift.',
    },
    {
      id: 'PR-44',
      name: 'Approve launch brief',
      owner: 'Maya Chen',
      group: 'Planning',
      value: 3,
      note: 'Approved at the weekly update.',
      done: true,
    },
  ],
};
const people: Workspace = {
  team: 'People',
  title: 'Employee onboarding',
  icon: 'briefcase',
  groupBy: 'Department',
  metric: 'Training time',
  pending: 'Onboarding',
  complete: 'Ready',
  action: 'Finish onboarding',
  format: (n) => n + ' h',
  items: [
    { id: 'EMP-61', name: 'Maya Chen', owner: 'Ravi Paul', group: 'Support', value: 12, note: 'Schedule a call shadowing session.' },
    { id: 'EMP-62', name: 'Owen Brooks', owner: 'Mira Patel', group: 'Platform', value: 16, note: 'Pair on a staging deployment.' },
    { id: 'EMP-63', name: 'Ana Cruz', owner: 'Tariq Osei', group: 'Sales', value: 8, note: 'Prepare a demo account for training.' },
    {
      id: 'EMP-64',
      name: 'Sam West',
      owner: 'Ravi Paul',
      group: 'Support',
      value: 6,
      note: 'Customer support training complete.',
      done: true,
    },
  ],
};
const finance: Workspace = {
  team: 'Finance',
  title: 'Invoice collections',
  icon: 'file-text',
  groupBy: 'Terms',
  metric: 'Invoice balance',
  pending: 'Outstanding',
  complete: 'Paid',
  action: 'Record payment',
  format: usd.format,
  items: [
    {
      id: 'INV-1042',
      name: 'Northline Studio',
      owner: 'Mira Patel',
      group: 'Net 30',
      value: 4800,
      note: 'Brand identity work. Confirm receipt with accounts.',
    },
    {
      id: 'INV-1043',
      name: 'Haven Supply',
      owner: 'Sam West',
      group: 'Net 30',
      value: 2640,
      note: 'Product photography for the autumn collection.',
    },
    { id: 'INV-1044', name: 'Pine Editions', owner: 'Jo Singh', group: 'Net 15', value: 1200, note: 'Final instalment for the launch.' },
    { id: 'INV-1045', name: 'Arc Supply', owner: 'Mira Patel', group: 'Net 15', value: 2700, note: 'Bank transfer received.', done: true },
  ],
};
const appointments: Workspace = {
  team: 'Studio',
  title: 'Appointments',
  icon: 'calendar-blank',
  groupBy: 'Session',
  metric: 'Bookings',
  pending: 'Booked',
  complete: 'Attended',
  action: 'Check in',
  format: (n) => String(n),
  items: [
    { id: 'AP-62', name: 'Maya Chen', owner: 'Ravi Paul', group: 'Intake', value: 1, note: 'First appointment. Meet in the atrium.' },
    { id: 'AP-63', name: 'Jon Bell', owner: 'Sam West', group: 'Review', value: 1, note: 'Discuss changes to the project scope.' },
    { id: 'AP-64', name: 'Priya Shah', owner: 'Nia Cruz', group: 'Intake', value: 1, note: 'Confirm the delivery address.' },
    { id: 'AP-65', name: 'Leo Silva', owner: 'Ravi Paul', group: 'Review', value: 1, note: 'Signed off on the proposal.', done: true },
  ],
};
interface Entry extends WorkItem {
  date: string;
  start: number;
  end: number;
  history: ActivityItem[];
  file?: File;
}
const dayKey = (offset: number) => {
  const day = new Date();
  day.setDate(day.getDate() + offset);
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
};
const clock = (time: number) => String(Math.floor(time / 60)).padStart(2, '0') + ':' + String(time % 60).padStart(2, '0');
const dateLabel = (day: string) => new Date(day + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const author = { name: 'Jules Lee' };
function RecordForm({
  entry,
  app,
  onSave,
  onCancel,
}: {
  entry: Entry;
  app: Workspace;
  onSave: (item: Entry) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(entry);
  const [amount, setAmount] = useState(String(entry.value));
  const [when, setWhen] = useState(entry.date + ' ' + clock(entry.start));
  const [error, setError] = useState('');
  const [duration, setDuration] = useState(String(entry.end - entry.start));
  const field = (key: 'name' | 'owner' | 'group' | 'note', label: string) => (
    <TextField label={label} value={draft[key]} reserve={false} onValueChange={(next) => setDraft({ ...draft, [key]: next })} />
  );
  function save() {
    const [date, time] = when.split(/[ T]/);
    const stamp = new Date(date + 'T00:00:00Z');
    if (!draft.name.trim() || !draft.group.trim() || !draft.owner.trim())
      return setError('Enter a name, owner and ' + app.groupBy.toLowerCase() + '.');
    if (!/^\d+(?:\.\d+)?$/.test(amount.trim()) || !Number.isFinite(+amount) || +amount <= 0) return setError('Enter a positive value.');
    if (
      !date ||
      !time ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !Number.isFinite(stamp.getTime()) ||
      stamp.toISOString().slice(0, 10) !== date
    )
      return setError('Enter a valid date and time.');
    const start = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const end = start + Number(duration);
    if (!Number.isInteger(+duration) || +duration < 1 || end > 1440) return setError('Enter a duration in minutes that ends by midnight.');
    onSave({ ...draft, name: draft.name.trim(), value: +amount, date, start, end });
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <Stack gap="md">
        {field('name', 'Name')}
        {field('owner', 'Owner')}
        {field('group', app.groupBy)}
        {app !== appointments && (
          <TextField label={app.metric} inputMode="decimal" reserve={false} value={amount} onValueChange={setAmount} />
        )}
        <DateField label="Scheduled for" withTime value={when} onValueChange={setWhen} />
        <TextField label="Duration in minutes" inputMode="numeric" value={duration} onValueChange={setDuration} reserve={false} />
        {field('note', 'Notes')}
        <FileField
          label="Attachment (local only)"
          value={draft.file ?? null}
          onValueChange={(file) => setDraft({ ...draft, file: file ?? undefined })}
        />
        {draft.file && (
          <Button variant="ghost" type="button" onClick={() => setDraft({ ...draft, file: undefined })}>
            Remove attachment
          </Button>
        )}
        {error && <Alert tone="critical" title={error} />}
        <Row>
          <Button variant="primary" type="submit">
            Save record
          </Button>
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </form>
  );
}

function LocalAttachment({ file }: { file: File }) {
  return (
    <Button
      variant="secondary"
      onClick={() => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(file);
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }}
    >
      {file.name}
    </Button>
  );
}

// The chart, totals and filters are projections of the same records. Each story owns its changes.
function WorkspaceExample({ app }: { app: Workspace }) {
  const [items, setItems] = useState<Entry[]>(() =>
    app.items.map((item, i) => ({
      ...item,
      date: dayKey(i),
      start: (9 + i) * 60,
      end: (10 + i) * 60,
      history: [{ kind: 'event', id: 'initial', author: { name: item.owner }, timestamp: 'Intake', action: 'Created record' }],
    })),
  );
  const [screen, setScreen] = useState(app === appointments ? 'calendar' : 'records');
  const [detailId, open] = useState<string>();
  const [editing, edit] = useState<Entry>();
  const [saved, saveSearch] = useState<{ query: string; filter: string }[]>([]);
  const [last, setLast] = useState<{ entry: Entry; message: string }>();
  const [calendarDate, setCalendarDate] = useState(() => dayKey(0));
  const detail = items.find((i) => i.id === detailId);
  const done = new Set(items.filter((i) => i.done).map((i) => i.id));
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  function store(item: Entry, action: string, comment?: string) {
    const time = new Date();
    const note: ActivityItem = {
      id: crypto.randomUUID(),
      kind: comment ? 'comment' : 'event',
      author,
      timestamp: time.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
      dateTime: time.toISOString(),
      action,
      body: comment,
    };
    const next = { ...item, history: [note, ...item.history] };
    const previous = items.find((record) => record.id === item.id);
    if (previous) {
      setItems(items.map((i) => (i.id === item.id ? next : i)));
      setLast({ entry: previous, message: item.name + ' · ' + action });
    } else {
      setItems([next, ...items]);
      setLast(undefined);
      setQuery('');
      setFilter('all');
    }
  }
  function change(item: Entry) {
    store({ ...item, done: !item.done }, item.done ? app.pending : app.complete);
  }
  function create(date = calendarDate, start = 540) {
    const id = app.items[0]!.id.split('-')[0] + '-N' + (items.length + 1);
    edit({ id, date, start, end: start + 60, history: [], name: '', note: '', owner: author.name, group: app.items[0]!.group, value: 1 });
  }
  const reports = items.map((i) => ({
    id: i.id,
    title: i.name,
    location: i.owner,
    date: i.date,
    startMinutes: i.start,
    endMinutes: i.end,
    tone: i.done ? ('good' as const) : ('info' as const),
  }));
  const sum = (items: WorkItem[], completed: boolean) => items.reduce((n, i) => (done.has(i.id) === completed ? n + i.value : n), 0);
  const chart = [...new Set(items.map((i) => i.group))].map((group) => {
    const rows = items.filter((i) => i.group === group);
    return { group, pending: sum(rows, false), complete: sum(rows, true) };
  });
  const count = (n: number) => (n === 1 ? '1 record' : n + ' records');
  const progress = Math.round((done.size / items.length) * 100);
  const filters = [
    { id: 'all', label: 'All records', count: items.length, icon: <Icon name={app.icon} size={18} /> },
    { id: 'pending', label: app.pending, count: items.length - done.size, icon: <Icon name="list-checks" size={18} /> },
    { id: 'complete', label: app.complete, count: done.size, icon: <Icon name="check-circle" size={18} /> },
  ];
  const rows = items.filter(
    (i) =>
      (filter === 'all' || done.has(i.id) === (filter === 'complete')) &&
      [i.id, i.name, i.group, i.owner].some((s) => s.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const section = filters.find((f) => f.id === filter)!.label;
  return (
    <AppShell
      layout="workspace"
      sidebarProps={{
        workspaces: [{ id: 'team', name: app.team }],
        activeItemId: filter,
        items: filters,
        onSelectItem: setFilter,
        user: { name: 'Jules Lee', role: app.team + ' lead' },
      }}
      breadcrumbs={[{ label: app.title }, { label: section, current: true }]}
    >
      <Stack gap="lg">
        <PageHead
          title={app.title}
          eyebrow={app.team}
          subtitle="Sample workspace · Changes last until reload"
          actions={
            <Row>
              <SegmentedControl
                ariaLabel="View"
                value={screen}
                onValueChange={setScreen}
                options={[
                  { value: 'records', label: 'Records' },
                  { value: 'calendar', label: 'Calendar' },
                ]}
              />
              <Button variant="primary" onClick={() => create()} leadingIcon={<Icon name="plus" size={16} />}>
                New record
              </Button>
            </Row>
          }
        />
        <KpiStrip columns={3} ariaLabel="Workspace totals">
          <StatCard
            icon={<Icon name={app.icon} size={16} />}
            label={app.pending}
            value={app.format(sum(items, false))}
            hint={count(items.length - done.size)}
          />
          <StatCard
            icon={<Icon name="check-circle" size={16} />}
            label={app.complete}
            value={app.format(sum(items, true))}
            hint={count(done.size)}
          />
          <StatCard label="Completion" value={done.size + ' of ' + items.length} percent={progress} deltaTone="good" />
        </KpiStrip>
        {last && (
          <Alert
            tone="good"
            title={last.message}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setItems(items.map((item) => (item.id === last.entry.id ? last.entry : item)));
                  setLast(undefined);
                }}
              >
                Undo
              </Button>
            }
            onDismiss={() => setLast(undefined)}
          />
        )}
        {(query.trim() || filter !== 'all' || saved.length > 0) && (
          <Row>
            {(query.trim() || filter !== 'all') && !saved.some((item) => item.query === query && item.filter === filter) && (
              <Button size="sm" variant="secondary" onClick={() => saveSearch([...saved, { query, filter }])}>
                Save view
              </Button>
            )}
            {saved.map((view, i) => {
              const name = filters.find((f) => f.id === view.filter)!.label + (view.query ? ' · ' + view.query : '');
              return (
                <Row key={i} gap="xs">
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-pressed={view.query === query && view.filter === filter}
                    onClick={() => {
                      setQuery(view.query);
                      setFilter(view.filter);
                    }}
                  >
                    {name}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    ariaLabel={'Remove ' + name}
                    onClick={() => saveSearch(saved.filter((v) => v !== view))}
                  >
                    ×
                  </Button>
                </Row>
              );
            })}
            {(query || filter !== 'all') && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setQuery('');
                  setFilter('all');
                }}
              >
                Reset filters
              </Button>
            )}
          </Row>
        )}
        {screen === 'calendar' ? (
          <Card>
            <Stack gap="sm">
              <Text size="sm" muted>
                Open a record to edit its schedule. In Week or Day, drag a booking or resize its edges.
              </Text>
              <CalendarView
                mobileAgenda
                selectedDate={calendarDate}
                onSelectedDateChange={setCalendarDate}
                events={reports.filter((ev) => rows.some((i) => i.id === ev.id))}
                onEventClick={(ev) => open(ev.id)}
                onCreateEvent={create}
                onEventsChange={(events) => {
                  const moved = events.find((ev) => {
                    const source = reports.find((r) => r.id === ev.id);
                    return (
                      source && (source.date !== ev.date || source.startMinutes !== ev.startMinutes || source.endMinutes !== ev.endMinutes)
                    );
                  });
                  const item = items.find((i) => i.id === moved?.id);
                  if (item && moved && moved.startMinutes !== undefined && moved.endMinutes !== undefined)
                    store({ ...item, date: moved.date, start: moved.startMinutes, end: moved.endMinutes }, 'Rescheduled');
                }}
              />
            </Stack>
          </Card>
        ) : (
          <Beside
            railWidth="22rem"
            gap="lg"
            stackBelow="49rem"
            rail={
              <Card variant="elevated" title={app.metric + ' by ' + app.groupBy.toLowerCase()} level={2} description="All records">
                <Stack gap="sm">
                  <StackedBarChart
                    data={chart}
                    xKey="group"
                    series={[
                      { key: 'pending', label: app.pending },
                      { key: 'complete', label: app.complete },
                    ]}
                    formatValue={app.format}
                    height={214}
                    ariaLabel={app.metric + ' by ' + app.groupBy.toLowerCase()}
                  />
                  <Text size="sm" muted>
                    {count(items.length - done.size)} remaining · {progress}% complete
                  </Text>
                </Stack>
              </Card>
            }
          >
            <Card>
              <Card.Header bordered>
                <Heading level={2}>
                  {section} ({rows.length})
                </Heading>
                <TextField
                  reserve={false}
                  label="Search records"
                  labelHidden
                  placeholder="Search records"
                  value={query}
                  onValueChange={setQuery}
                />
              </Card.Header>
              <Card.Body>
                {rows.length === 0 ? (
                  <EmptyState
                    title="No matching records"
                    description="Try another name or show every record."
                    action={
                      <Button
                        onClick={() => {
                          setQuery('');
                          setFilter('all');
                        }}
                      >
                        Show all records
                      </Button>
                    }
                  />
                ) : (
                  <ItemList flush ariaLabel="Records">
                    {rows.map((item) => (
                      <ItemRow
                        key={item.id}
                        title={item.name}
                        leading={<Avatar name={item.owner} size="sm" />}
                        onClick={() => open(item.id)}
                        description={item.owner + ' · ' + item.group + ' · ' + dateLabel(item.date)}
                        trailing={
                          <Stack gap="xs">
                            <Text weight="semibold" tabular>
                              {app.format(item.value)}
                            </Text>
                            <StatusDot tone={done.has(item.id) ? 'good' : 'info'}>
                              {done.has(item.id) ? app.complete : app.pending}
                            </StatusDot>
                          </Stack>
                        }
                      />
                    ))}
                  </ItemList>
                )}
              </Card.Body>
            </Card>
          </Beside>
        )}
        <Drawer
          open={!!detail || !!editing}
          title={editing ? (detail ? 'Edit record' : 'New record') : (detail?.id ?? 'Record')}
          onOpenChange={(visible) => {
            if (!visible) {
              open(undefined);
              edit(undefined);
            }
          }}
        >
          {editing ? (
            <RecordForm
              entry={editing}
              app={app}
              onCancel={() => edit(undefined)}
              onSave={(item) => {
                store(item, detail ? 'Updated record' : 'Created record');
                setCalendarDate(item.date);
                open(item.id);
                edit(undefined);
              }}
            />
          ) : (
            detail && (
              <Stack gap="lg">
                <Row>
                  <Avatar name={detail.owner} />
                  <Heading level={2}>{detail.name}</Heading>
                </Row>
                <Row>
                  <Button variant="primary" onClick={() => change(detail)}>
                    {detail.done ? 'Reopen' : app.action}
                  </Button>
                  <Button variant="secondary" onClick={() => edit(detail)}>
                    Edit
                  </Button>
                  <Button variant="ghost" onClick={() => open(undefined)}>
                    Done
                  </Button>
                </Row>
                <DescriptionList
                  columns={1}
                  items={[
                    { label: 'Owner', value: detail.owner },
                    { label: app.groupBy, value: detail.group },
                    { label: app.metric, value: app.format(detail.value) },
                    { label: 'Status', value: <span role="status">{detail.done ? app.complete : app.pending}</span> },
                    { label: 'Scheduled', value: dateLabel(detail.date) + ' · ' + clock(detail.start) + ' – ' + clock(detail.end) },
                  ]}
                />
                {detail.note && <Text>{detail.note}</Text>}
                {detail.file && <LocalAttachment file={detail.file} />}
                <Heading level={3}>Activity</Heading>
                <ActivityTimeline
                  key={detail.id}
                  items={detail.history}
                  currentUser={author}
                  onSubmitComment={(text) => store(detail, 'Added note', text)}
                />
              </Stack>
            )
          )}
        </Drawer>
      </Stack>
    </AppShell>
  );
}

export const CRM: StoryObj = { render: () => <WorkspaceExample app={crm} /> };
export const Inventory: StoryObj = { render: () => <WorkspaceExample app={inventory} /> };
export const Operations: StoryObj = { render: () => <WorkspaceExample app={operations} /> };

export const Projects: StoryObj = { render: () => <WorkspaceExample app={projects} /> };
export const Employees: StoryObj = { render: () => <WorkspaceExample app={people} /> };
export const Finance: StoryObj = { render: () => <WorkspaceExample app={finance} /> };
export const Appointments: StoryObj = { render: () => <WorkspaceExample app={appointments} /> };
