import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, lazy, Suspense } from 'react';
import { Avatar } from '@mistriwork/ui/Avatar.js';
import { Button } from '@mistriwork/ui/Button.js';
import { TextField } from '@mistriwork/ui/TextField.js';

import { DateField } from '@mistriwork/ui/DateField.js';
import { RecordForm, draftFor, type Draft } from './workspaces/RecordForm.js';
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
  CommandPalette,
  DropdownMenu,
  Tabs,
  SkeletonCard,
  PageHead,
  Row,
  Stack,
  StatCard,
  StatusDot,
  Text,
} from '@mistriwork/ui/primitives.js';
import { Icon } from '../../packages/kit/src/client/components/Icon.js';

import {
  type Workspace,
  type Entry,
  type WorkItem,
  crm,
  inventory,
  operations,
  projects,
  people,
  finance,
  appointments,
  desk,
  analytics,
  workspaces,
  sites,
  layouts,
  initialRows,
  clock,
  dateLabel,
  dayKey,
  author,
} from './workspaces/data.js';
import { Overview } from './workspaces/Overview.js';
import './workspaces/workspace.css';
const OtherViews = lazy(async () => ({ default: (await import('./workspaces/Views.js')).OtherViews }));
export default { title: 'Applications', parameters: { shell: true } } satisfies Meta;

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
function Owner({ item, save }: { item: Entry; save: (owner: string) => void }) {
  const [edit, toggle] = useState(false);
  const [text, set] = useState(item.owner);
  return edit ? (
    <Row>
      <TextField label="Change owner" reserve={false} value={text} onValueChange={set} />
      <Button
        disabled={!text.trim()}
        onClick={() => {
          save(text.trim());
          toggle(false);
        }}
      >
        Apply
      </Button>
      <Button
        variant="ghost"
        onClick={() => {
          toggle(false);
          set(item.owner);
        }}
      >
        Cancel
      </Button>
    </Row>
  ) : (
    <Button variant="ghost" size="sm" ariaLabel={'Change owner, ' + item.owner} onClick={() => toggle(true)}>
      {item.owner}
    </Button>
  );
}
function Leave({ item, save }: { item: Entry; save: (leave?: string) => void }) {
  const [date, set] = useState(item.leave ?? dayKey(1));
  return (
    <Row>
      {item.leave ? (
        <>
          <Text>On leave · {item.leave}</Text>
          <Button variant="secondary" onClick={() => save()}>
            Cancel leave
          </Button>
        </>
      ) : (
        <>
          <DateField label="Day off" value={date} onValueChange={set} />
          <Button variant="secondary" disabled={!date || Number.isNaN(Date.parse(date))} onClick={() => save(date)}>
            Schedule leave
          </Button>
        </>
      )}
    </Row>
  );
}
type FilterView = { query: string; filter: string; screen: string };
type Memory = { items: Entry[]; draft?: Draft; saved: FilterView[]; recent: string[] };
function WorkspaceExample({ app: start }: { app: Workspace }) {
  const [app, select] = useState(start);
  const [sessions, setSessions] = useState(
    () => new Map<Workspace, Memory>(workspaces.map((w) => [w, { items: initialRows(w), saved: [], recent: [] }])),
  );
  const session = sessions.get(app)!;
  function patch(change: Partial<Memory>) {
    setSessions((current) => new Map(current).set(app, { ...current.get(app)!, ...change }));
  }
  return <WorkspacePanel key={app.team} app={app} session={session} patch={patch} select={select} />;
}
function WorkspacePanel({
  app,
  session,
  patch,
  select,
}: {
  app: Workspace;
  session: Memory;
  patch: (change: Partial<Memory>) => void;
  select: (app: Workspace) => void;
}) {
  const { items, saved, recent } = session;
  const setItems = (items: Entry[]) => patch({ items });
  const saveSearch = (saved: FilterView[]) => patch({ saved });
  const [screen, setScreen] = useState<string>(app === appointments ? 'calendar' : app === analytics ? 'report' : 'records');
  const [detailId, show] = useState<string>();
  const [editing, edit] = useState<Draft>();
  const [confirm, setConfirm] = useState(false);
  const [palette, setPalette] = useState(false);
  const [settings, setSettings] = useState(false);
  const [density, spacing] = useState<'comfortable' | 'compact' | 'spacious'>('comfortable');
  const [split, setSplit] = useState(false);
  const [tab, setTab] = useState('summary');

  const recentRows = recent.map((id) => items.find((i) => i.id === id)).filter((r): r is Entry => !!r);
  function open(id?: string) {
    setTab('summary');
    show(id);
    if (id) patch({ recent: [id, ...recent.filter((i) => i !== id)].slice(0, 3) });
  }
  function startEdit(entry: Entry) {
    if (session.draft) {
      resume();
      return;
    }
    show(items.find((i) => i.id === entry.id)?.id);
    edit(draftFor(entry));
  }
  function resume() {
    if (session.draft) {
      const snapshot = session.draft;
      const current = items.find((i) => i.id === snapshot.entry.id);
      show(current?.id);
      if (!current) {
        edit(snapshot);
        return;
      }
      // Keep comments, moves and status changes made while this draft was parked.
      const original = snapshot.original;
      const entry = { ...current };
      for (const key of ['name', 'owner', 'note', 'site', 'group'] as const)
        if (snapshot.entry[key] !== original[key]) entry[key] = snapshot.entry[key];
      if (snapshot.entry.file !== original.file) entry.file = snapshot.entry.file;
      if (snapshot.entry.contact !== original.contact) entry.contact = snapshot.entry.contact;
      const next = draftFor(current);
      const before = draftFor(original);
      for (const key of ['amount', 'duration', 'when'] as const) if (snapshot[key] !== before[key]) next[key] = snapshot[key];
      edit({ ...next, entry });
    }
  }
  function close() {
    if (confirm) {
      setConfirm(false);
      return;
    }
    if (editing && session.draft) {
      setConfirm(true);
      return;
    }
    edit(undefined);
    open(undefined);
  }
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
    store({ ...item, done: !item.done, review: false }, item.done ? app.pending : app.complete);
  }
  function create(date = calendarDate, start = 540) {
    const id = app.items[0]!.id.split('-')[0] + '-N' + (items.length + 1);
    startEdit({
      id,
      site: sites[0]!,
      date,
      start,
      end: Math.min(start + 60, 1440),
      history: [],
      name: '',
      note: '',
      owner: author.name,
      group: app.items[0]!.group,
      value: 1,
    });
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
      [i.id, i.name, i.group, i.owner, i.site, i.contact ?? ''].some((s) => s.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const section = filters.find((f) => f.id === filter)!.label;
  const modes = layouts.map(([id, label, icon]) => ({ id, label, icon: <Icon name={icon} size={17} /> }));
  const mode = modes.find((m) => m.id === screen)!;
  function navigate(to: string) {
    setScreen(to);
    setSplit(false);
  }
  const paletteRows = (entries: Entry[]) =>
    entries.map((r) => ({
      id: 'record-' + r.id,
      label: r.name,
      badge: r.id,
      keywords: [r.owner, r.group, r.site, r.contact ?? ''],
      onSelect: () => open(r.id),
    }));
  const shown = (entry: Entry) => (entry.done ? app.complete : entry.review ? 'In review' : app.pending);
  const showAll = () => {
    setFilter('all');
    setQuery('');
  };
  const profile = [
    { label: 'Workspace preferences', onSelect: () => setSettings(true) },
    { label: 'Find a record', onSelect: () => setPalette(true) },
    {
      label: 'My records',
      onSelect: () => {
        setQuery(author.name);
        setFilter('all');
        navigate('records');
      },
    },
  ];
  function details(item: Entry) {
    const related = items.filter((r) => r.id !== item.id && (r.group === item.group || r.owner === item.owner));
    const activity = (
      <ActivityTimeline
        key={item.id}
        items={item.history}
        currentUser={author}
        onSubmitComment={(text) => store(item, 'Added note', text)}
      />
    );
    return (
      <Stack gap="md" key={item.id}>
        <div className="ws-banner">
          <Avatar name={app === people ? item.name : item.owner} />
          <Stack gap="xs">
            <Heading level={2}>{item.name}</Heading>
            <StatusDot tone={item.done ? 'good' : 'info'}>{shown(item)}</StatusDot>
          </Stack>
        </div>
        <Row>
          <Button variant="primary" onClick={() => change(item)}>
            {item.done ? 'Reopen' : app.action}
          </Button>
          <Button variant="secondary" onClick={() => startEdit(item)}>
            {session.draft ? 'Resume draft' : 'Edit'}
          </Button>
          <Button variant="ghost" onClick={() => open(undefined)}>
            Done
          </Button>
        </Row>
        <Tabs
          ariaLabel="Record sections"
          value={tab}
          onValueChange={setTab}
          items={[
            {
              value: 'summary',
              label: 'Overview',
              content: (
                <Stack gap="md">
                  <DescriptionList
                    columns={1}
                    items={[
                      {
                        label: 'Owner',
                        value: <Owner key={item.id + item.owner} item={item} save={(owner) => store({ ...item, owner }, 'Reassigned')} />,
                      },
                      ...(item.contact ? [{ label: 'Primary contact', value: item.contact }] : []),
                      { label: app.groupBy, value: item.group },
                      { label: app.metric, value: app.format(item.value) },
                      { label: 'Scheduled', value: dateLabel(item.date) + ' · ' + clock(item.start) + ' – ' + clock(item.end) },
                      { label: 'Site', value: item.site },
                    ]}
                  />
                  {item.note && <div className="ws-note">{item.note}</div>}
                  {app === people && (
                    <Leave item={item} save={(leave) => store({ ...item, leave }, leave ? 'Leave scheduled' : 'Leave cancelled')} />
                  )}
                  {app === desk && (
                    <Text muted>{item.done ? 'Ticket resolved' : 'Reply within ' + app.format(item.value) + ' of intake'}</Text>
                  )}
                  {item.file && <LocalAttachment file={item.file} />}
                  <Heading level={3}>{app === desk ? 'Conversation' : 'Activity'}</Heading>
                  {activity}
                </Stack>
              ),
            },
            { value: 'activity', label: 'Activity', content: activity },
            {
              value: 'files',
              label: 'Files',
              content: item.file ? (
                <LocalAttachment file={item.file} />
              ) : (
                <EmptyState title="No documents yet" action={<Button onClick={() => startEdit(item)}>Attach a file</Button>} />
              ),
            },
            {
              value: 'related',
              label: 'Related',
              count: related.length,
              content: (
                <ItemList ariaLabel="Related records" empty="No records share this owner or group.">
                  {related.map((r) => (
                    <ItemRow
                      key={r.id}
                      title={r.name}
                      description={r.owner + ' · ' + r.group}
                      trailing={app.format(r.value)}
                      onClick={() => open(r.id)}
                    />
                  ))}
                </ItemList>
              ),
            },
          ]}
        />
      </Stack>
    );
  }
  return (
    <AppShell
      className="ws-shell"
      layout="workspace"
      sidebarProps={{
        workspaces: workspaces.map((w) => ({ id: w.team, name: w.team, plan: w.title })),
        activeWorkspaceId: app.team,
        onWorkspaceChange: (id) => select(workspaces.find((w) => w.team === id)!),
        searchLabel: 'Quick find',
        onSearchTrigger: () => setPalette(true),
        activeItemId: screen,
        onSelectItem: (id) => {
          if (id.startsWith('filter-')) {
            setFilter(id.slice(7));
            setQuery('');
            navigate('records');
          } else navigate(id);
        },
        sections: [
          { id: 'views', label: 'Workspace', items: modes.slice(0, 6) },
          { id: 'explore', label: 'Explore', items: modes.slice(6) },
          { id: 'filters', label: 'Collections', items: filters.map((f) => ({ ...f, id: 'filter-' + f.id })) },
        ],
        user: { name: author.name, role: app.team + ' lead', statusTone: 'good' },
        onSettingsClick: () => setSettings(true),
      }}
      breadcrumbs={[
        {
          label: app.title,
          onClick: () => {
            navigate('records');
            showAll();
          },
        },
        { label: screen === 'records' ? section : mode.label, current: true },
      ]}
      topBarActions={
        <DropdownMenu
          align="end"
          items={profile}
          trigger={
            <Button size="sm" variant="ghost" ariaLabel="User menu" trailingIcon={<Icon name="caret-down" size={13} />}>
              <Avatar name={author.name} size="sm" />
            </Button>
          }
        />
      }
    >
      <CommandPalette
        enableGlobalShortcut
        open={palette}
        onOpenChange={setPalette}
        placeholder="Find a record or switch views"
        groups={[
          ...(recentRows.length ? [{ heading: 'Recent', items: paletteRows(recentRows) }] : []),
          {
            heading: 'Actions',
            items: [
              { id: 'add', label: session.draft ? 'Resume draft' : 'New record', onSelect: () => create() },
              { id: 'settings', label: 'Preferences', onSelect: () => setSettings(true) },
            ],
          },
          { heading: 'Views', items: modes.map((m) => ({ ...m, onSelect: () => navigate(m.id) })) },
          { heading: 'Records', items: paletteRows(items.filter((r) => !recent.includes(r.id))) },
        ]}
      />
      <Drawer open={settings} onOpenChange={setSettings} title="Workspace preferences">
        <Stack gap="md">
          <Heading level={2}>{app.team}</Heading>
          <Text muted>Table density</Text>
          <Row>
            {(['compact', 'comfortable', 'spacious'] as const).map((d) => (
              <Button key={d} aria-pressed={density === d} variant={density === d ? 'primary' : 'secondary'} onClick={() => spacing(d)}>
                {d}
              </Button>
            ))}
          </Row>
          <Button
            onClick={() => {
              setSettings(false);
              navigate('table');
            }}
          >
            View table
          </Button>
          <Text muted>Sample data and drafts stay in this tab until reload.</Text>
        </Stack>
      </Drawer>
      <Stack gap="lg" data-nx-density={density}>
        <PageHead
          title={app.title}
          eyebrow={app.team + ' / ' + mode.label}
          subtitle={app === analytics ? 'Explore the forecast by acquisition channel.' : 'Sample workspace · Changes last until reload'}
          actions={
            <Row>
              <DropdownMenu
                align="end"
                trigger={
                  <Button variant="secondary" trailingIcon={<Icon name="caret-down" size={14} />}>
                    Switch view
                  </Button>
                }
                items={modes.map((m) => ({ label: m.label, icon: m.icon, onSelect: () => navigate(m.id) }))}
              />
              <Button variant="primary" onClick={() => create()} leadingIcon={<Icon name="plus" size={16} />}>
                {session.draft ? 'Resume draft' : 'New record'}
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
          <div className="ws-success" role="status">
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
          </div>
        )}
        {(query.trim() || filter !== 'all' || saved.length > 0) && (
          <Row>
            {(query.trim() || filter !== 'all') &&
              !saved.some((item) => item.query === query && item.filter === filter && item.screen === screen) && (
                <Button size="sm" variant="secondary" onClick={() => saveSearch([...saved, { query, filter, screen }])}>
                  Save view
                </Button>
              )}
            {saved.map((view, i) => {
              const name =
                (view.screen === 'records' ? '' : modes.find((m) => m.id === view.screen)!.label + ' · ') +
                filters.find((f) => f.id === view.filter)!.label +
                (view.query ? ' · ' + view.query : '');
              return (
                <Row key={i} gap="xs">
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-pressed={view.query === query && view.filter === filter && view.screen === screen}
                    onClick={() => {
                      setQuery(view.query);
                      setFilter(view.filter);
                      navigate(view.screen);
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
        <div className="ws-tools">
          <TextField
            reserve={false}
            label="Search records"
            labelHidden
            placeholder="Search records"
            value={query}
            onValueChange={setQuery}
          />
          <DropdownMenu
            trigger={
              <Button variant="secondary" trailingIcon={<Icon name="caret-down" size={14} />}>
                {section} · {rows.length}
              </Button>
            }
            items={filters.map((f) => ({ label: f.label, onSelect: () => setFilter(f.id) }))}
          />
          {screen !== 'records' && (
            <Button variant="ghost" size="sm" onClick={() => navigate('records')}>
              Records
            </Button>
          )}
          {screen === 'records' && (
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={split}
              onClick={() => {
                setSplit(!split);
                open(undefined);
              }}
              leadingIcon={<Icon name="columns" size={16} />}
            >
              Split view
            </Button>
          )}
        </div>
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
        ) : screen !== 'records' ? (
          <Suspense
            fallback={
              <div role="status">
                <Text muted>Loading view…</Text>
                <SkeletonCard lines={5} showAvatar />
              </div>
            }
          >
            <OtherViews
              {...{ app, rows, items, screen, store, open, density, spacing, calendarDate, setCalendarDate, startEdit, showAll }}
            />
          </Suspense>
        ) : (
          <Beside
            railWidth="22rem"
            gap="lg"
            stackBelow="49rem"
            rail={
              split ? (
                <Card>
                  <Stack gap="md">{detail ? details(detail) : <Text muted>Select a record to see its details here.</Text>}</Stack>
                </Card>
              ) : (
                <Overview
                  {...{ app, chart, progress, items, done }}
                  drill={(group) => {
                    setQuery(group);
                    setFilter('all');
                    navigate('table');
                  }}
                />
              )
            }
          >
            <Card>
              <Card.Header bordered>
                <Heading level={2}>
                  {section} ({rows.length})
                </Heading>
                <Text muted size="sm">
                  {app.metric}
                </Text>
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
                            <StatusDot tone={done.has(item.id) ? 'good' : 'info'}>{shown(item)}</StatusDot>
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
          open={!!editing || (!split && !!detail)}
          title={editing ? (detail ? 'Edit record' : 'New record') : (detail?.id ?? 'Record')}
          onOpenChange={(visible) => {
            if (!visible) close();
          }}
        >
          {confirm ? (
            <Stack gap="md">
              <Heading level={2}>Keep your draft?</Heading>
              <Text>Resume it from this workspace until the page reloads.</Text>
              <Row>
                <Button
                  onClick={() => {
                    edit(undefined);
                    open(undefined);
                    setConfirm(false);
                  }}
                >
                  Keep draft
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    patch({ draft: undefined });
                    edit(undefined);
                    setConfirm(false);
                  }}
                >
                  Discard
                </Button>
                <Button variant="ghost" onClick={() => setConfirm(false)}>
                  Continue editing
                </Button>
              </Row>
            </Stack>
          ) : editing ? (
            <RecordForm
              value={editing}
              dirty={!!session.draft}
              app={app}
              onChange={(next) => {
                patch({ draft: next });
                edit(next);
              }}
              onCancel={close}
              onSave={(item) => {
                store(item, detail ? 'Updated record' : 'Created record');
                patch({ draft: undefined });
                setCalendarDate(item.date);
                open(item.id);
                edit(undefined);
              }}
            />
          ) : (
            detail && details(detail)
          )}
        </Drawer>
      </Stack>
    </AppShell>
  );
}

export const ServiceDesk: StoryObj = { render: () => <WorkspaceExample app={desk} /> };
export const Analytics: StoryObj = { render: () => <WorkspaceExample app={analytics} /> };
export const CRM: StoryObj = { render: () => <WorkspaceExample app={crm} /> };
export const Inventory: StoryObj = { render: () => <WorkspaceExample app={inventory} /> };
export const Operations: StoryObj = { render: () => <WorkspaceExample app={operations} /> };

export const Projects: StoryObj = { render: () => <WorkspaceExample app={projects} /> };
export const Employees: StoryObj = { render: () => <WorkspaceExample app={people} /> };
export const Finance: StoryObj = { render: () => <WorkspaceExample app={finance} /> };
export const Appointments: StoryObj = { render: () => <WorkspaceExample app={appointments} /> };
