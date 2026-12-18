import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Avatar } from '@mistriwork/ui/Avatar.js';
import { Button } from '@mistriwork/ui/Button.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { StackedBarChart } from '@mistriwork/ui/charts.js';
import { AppShell } from '@mistriwork/ui/views.js';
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

// The chart, totals and filters are projections of the same records. Each story owns its changes.
function WorkspaceExample({ app }: { app: Workspace }) {
  const [done, setDone] = useState(() => new Set(app.items.filter((i) => i.done).map((i) => i.id)));
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState<WorkItem>();
  const [last, setLast] = useState<WorkItem>();
  const sum = (items: WorkItem[], completed: boolean) => items.reduce((n, i) => (done.has(i.id) === completed ? n + i.value : n), 0);
  const chart = [...new Set(app.items.map((i) => i.group))].map((group) => {
    const rows = app.items.filter((i) => i.group === group);
    return { group, pending: sum(rows, false), complete: sum(rows, true) };
  });
  const count = (n: number) => (n === 1 ? '1 record' : n + ' records');
  const progress = Math.round((done.size / app.items.length) * 100);
  const filters = [
    { id: 'all', label: 'All records', count: app.items.length, icon: <Icon name={app.icon} size={18} /> },
    { id: 'pending', label: app.pending, count: app.items.length - done.size, icon: <Icon name="list-checks" size={18} /> },
    { id: 'complete', label: app.complete, count: done.size, icon: <Icon name="check-circle" size={18} /> },
  ];
  const rows = app.items.filter(
    (i) =>
      (filter === 'all' || done.has(i.id) === (filter === 'complete')) &&
      [i.id, i.name, i.group, i.owner].some((s) => s.toLowerCase().includes(query.trim().toLowerCase())),
  );
  function change(item: WorkItem) {
    const next = new Set(done);
    if (next.has(item.id)) next.delete(item.id);
    else next.add(item.id);
    setDone(next);
    setLast(item);
  }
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
        <PageHead title={app.title} eyebrow={app.team} subtitle="Sample workspace · Changes last until reload" />
        <KpiStrip columns={3} ariaLabel="Workspace totals">
          <StatCard label={app.pending} value={app.format(sum(app.items, false))} hint={count(app.items.length - done.size)} />
          <StatCard label={app.complete} value={app.format(sum(app.items, true))} hint={count(done.size)} />
          <StatCard label="Completion" value={done.size + ' of ' + app.items.length} percent={progress} deltaTone="good" />
        </KpiStrip>
        {last && (
          <Alert
            tone="good"
            title={last.name + ' · ' + (done.has(last.id) ? app.complete : app.pending)}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  change(last);
                  setLast(undefined);
                }}
              >
                Undo
              </Button>
            }
            onDismiss={() => setLast(undefined)}
          />
        )}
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
                  Choose a series to hide it. Focus the chart and use the arrow keys to inspect values.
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
                      onClick={() => setDetail(item)}
                      description={item.id + ' · ' + item.owner}
                      trailing={
                        <Stack gap="xs">
                          <Text weight="semibold" tabular>
                            {app.format(item.value)}
                          </Text>
                          <StatusDot tone={done.has(item.id) ? 'good' : 'info'}>{done.has(item.id) ? app.complete : app.pending}</StatusDot>
                        </Stack>
                      }
                    />
                  ))}
                </ItemList>
              )}
            </Card.Body>
          </Card>
        </Beside>
        <Drawer
          open={!!detail}
          title={detail?.id ?? 'Record'}
          onOpenChange={(open) => {
            if (!open) setDetail(undefined);
          }}
        >
          {detail && (
            <Stack gap="lg">
              <Heading level={2}>{detail.name}</Heading>
              <DescriptionList
                columns={1}
                items={[
                  { label: 'Owner', value: detail.owner },
                  { label: app.groupBy, value: detail.group },
                  { label: app.metric, value: app.format(detail.value) },
                  { label: 'Status', value: <span role="status">{done.has(detail.id) ? app.complete : app.pending}</span> },
                ]}
              />
              <Text>{detail.note}</Text>
              <Row>
                <Button variant="primary" onClick={() => change(detail)}>
                  {done.has(detail.id) ? 'Reopen' : app.action}
                </Button>
                <Button variant="secondary" onClick={() => setDetail(undefined)}>
                  Done
                </Button>
              </Row>
            </Stack>
          )}
        </Drawer>
      </Stack>
    </AppShell>
  );
}

export const CRM: StoryObj = { render: () => <WorkspaceExample app={crm} /> };
export const Inventory: StoryObj = { render: () => <WorkspaceExample app={inventory} /> };
export const Operations: StoryObj = { render: () => <WorkspaceExample app={operations} /> };
