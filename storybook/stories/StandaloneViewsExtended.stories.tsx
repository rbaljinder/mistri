import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  AccountSettingsView,
  AiAssistantPanel,
  CsvImportWizard,
  DataTable,
  GanttView,
  KanbanBoard,
  ReviewQueueView,
  type DataTableColumn,
} from '@mistriwork/ui/views.js';

const meta = {
  title: 'Standalone Views/Extended Views',
  parameters: { layout: 'padded' },
} satisfies Meta;
export default meta;

interface WorkOrder {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly owner: string;
  readonly priority: string;
  readonly notes: string;
}

const workOrders: WorkOrder[] = [
  { id: 'wo-1', code: 'WO-101', title: 'Replace rooftop valve', owner: 'Amina', priority: 'High', notes: 'Shut off main riser first.' },
  { id: 'wo-2', code: 'WO-102', title: 'Calibrate lobby sensor', owner: 'Devon', priority: 'Normal', notes: 'Verify thermostat offset.' },
  { id: 'wo-3', code: 'WO-103', title: 'Inspect backup battery', owner: 'Priya', priority: 'Low', notes: 'Log load test reading.' },
];

const orderColumns: DataTableColumn<WorkOrder>[] = [
  { id: 'code', header: 'Code', pinned: 'left', sortable: true },
  { id: 'title', header: 'Title', sortable: true },
  { id: 'owner', header: 'Owner', sortable: true, editable: true },
  { id: 'priority', header: 'Priority', sortable: true },
];

export const DataTableDensityPinnedExpand: StoryObj = {
  render: () => (
    <DataTable
      ariaLabel="Work orders"
      data={workOrders}
      columns={orderColumns}
      getRowId={(row) => row.id}
      density="compact"
      selectable
      defaultExpandedKeys={['wo-1']}
      renderExpandedRow={(row) => <div>{row.notes}</div>}
    />
  ),
};

export const CollapsibleKanbanAndGantt: StoryObj = {
  render: () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <KanbanBoard
        ariaLabel="Release milestones"
        columns={[
          { id: 'todo', title: 'Queued', wipLimit: 3 },
          { id: 'doing', title: 'In flight', wipLimit: 2 },
          { id: 'done', title: 'Shipped' },
        ]}
        cards={[
          { id: 'c1', title: 'Schema parity checks', priority: 'high' },
          { id: 'c2', title: 'Agent stream bridge', priority: 'medium' },
          { id: 'c3', title: 'S3 multipart uploads', priority: 'low' },
        ]}
        defaultValue={{ todo: ['c1'], doing: ['c2'], done: ['c3'] }}
        defaultCollapsedLanes={['done']}
      />
      <GanttView
        ariaLabel="Launch timeline"
        min={0}
        max={15}
        tasks={[
          { id: 't1', name: 'API contract freeze', start: 0, end: 4, progress: 100 },
          { id: 't2', name: 'UI views & i18n', start: 4, end: 9, progress: 70, dependsOn: ['t1'] },
          { id: 't3', name: 'Release verification', start: 9, end: 14, progress: 20, dependsOn: ['t2'] },
        ]}
      />
    </div>
  ),
};

export const CsvImportTypedFields: StoryObj = {
  render: () => (
    <CsvImportWizard
      schemaFields={[
        { key: 'number', label: 'Invoice #', required: true },
        { key: 'paid', label: 'Paid', type: 'boolean' },
        { key: 'tier', label: 'Plan tier', type: 'enum', options: ['free', 'pro', 'enterprise'] },
        { key: 'amount', label: 'Amount', type: 'money' },
        { key: 'receiptUrl', label: 'Receipt URL', type: 'url' },
      ]}
    />
  ),
};

export const AccountAndReviewViews: StoryObj = {
  render: () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <AccountSettingsView
        profile={{
          name: 'Nadia Alvarez',
          email: 'nadia@example.com',
          role: 'Admin',
          workspaceName: 'Northstar Ops',
          twoFactorEnabled: true,
          passkeyRegistered: true,
          passkeyLabel: 'MacBook Touch ID',
        }}
        sessions={[
          {
            id: 's1',
            deviceType: 'laptop',
            client: 'Chrome on macOS',
            ip: '198.51.100.12',
            location: 'Seattle, US',
            lastActive: 'Just now',
            current: true,
          },
        ]}
      />
      <ReviewQueueView
        items={[
          {
            id: 'r1',
            title: 'Approve credit memo #418',
            summary: 'Duplicate billing adjustment requested by support.',
            priority: 'high',
            requester: { name: 'Support Desk' },
            submittedAt: '2m ago',
          },
        ]}
      />
      <AiAssistantPanel
        title="Ops Copilot"
        defaultMessages={[
          { id: 'm1', role: 'user', content: 'Summarize open blockers.' },
          { id: 'm2', role: 'assistant', content: 'Two milestones are complete; one invoice review is pending.' },
        ]}
      />
    </div>
  ),
};
