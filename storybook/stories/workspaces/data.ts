import type { IconName } from '../../../packages/kit/src/client/components/Icon.js';
import type { ActivityItem } from '@mistriwork/ui/views.js';
export interface WorkItem {
  id: string;
  name: string;
  contact?: string;
  group: string;
  owner: string;
  value: number;
  note: string;
  done?: boolean;
  review?: boolean;
  dependsOn?: string[];
  milestone?: boolean;
}

export interface Workspace {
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

export const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
export const crm: Workspace = {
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
      contact: 'Riley Morgan',
      name: 'Northline Studio',
      group: 'Referral',
      owner: 'Mira Patel',
      value: 18400,
      note: 'Confirm the implementation dates for the annual contract.',
    },
    {
      id: 'DL-325',
      contact: 'Sana Ito',
      name: 'Arc Supply',
      group: 'Inbound',
      owner: 'Jon Bell',
      value: 9200,
      note: 'Send the revised quote for twelve seats.',
    },
    {
      id: 'DL-326',
      contact: 'Mika Bell',
      name: 'Pine Editions',
      group: 'Partner',
      owner: 'Ana Ruiz',
      value: 12600,
      note: 'Review the pilot results with the buyer.',
    },
    {
      id: 'DL-327',
      contact: 'Toby Lin',
      name: 'Loft Works',
      group: 'Inbound',
      owner: 'Mira Patel',
      value: 6800,
      note: 'Signed agreement received.',
      done: true,
    },
    {
      id: 'DL-328',
      contact: 'Ana Smith',
      name: 'Cedar Lab',
      group: 'Referral',
      owner: 'Jon Bell',
      value: 4100,
      note: 'Onboarding starts next Monday.',
      done: true,
    },
  ],
};
export const inventory: Workspace = {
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
export const operations: Workspace = {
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

export const projects: Workspace = {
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
      dependsOn: ['PR-44'],
      name: 'Confirm rollout dates',
      owner: 'Maya Chen',
      group: 'Planning',
      value: 4,
      note: 'Agree on the pilot window with Northline Studio.',
    },
    {
      id: 'PR-42',
      review: true,
      dependsOn: ['PR-41'],
      name: 'Audit keyboard navigation',
      owner: 'Owen Brooks',
      group: 'Build',
      value: 12,
      note: 'Verify the new account flows with a keyboard.',
    },
    {
      id: 'PR-43',
      dependsOn: ['PR-42'],
      name: 'Train support leads',
      owner: 'Nia Cruz',
      group: 'Release',
      value: 6,
      note: 'Record the walkthrough for the evening shift.',
    },
    {
      id: 'PR-44',
      milestone: true,
      name: 'Approve launch brief',
      owner: 'Maya Chen',
      group: 'Planning',
      value: 3,
      note: 'Approved at the weekly update.',
      done: true,
    },
  ],
};
export const people: Workspace = {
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
export const finance: Workspace = {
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
export const appointments: Workspace = {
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
export interface Entry extends WorkItem {
  site: string;
  leave?: string;
  date: string;
  start: number;
  end: number;
  history: ActivityItem[];
  file?: File;
}
export const dayKey = (offset: number) => {
  const day = new Date();
  day.setDate(day.getDate() + offset);
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
};
export const clock = (time: number) => String(Math.floor(time / 60)).padStart(2, '0') + ':' + String(time % 60).padStart(2, '0');
export const dateLabel = (day: string) => new Date(day + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
export const author = { name: 'Jules Lee' };
export const desk: Workspace = {
  team: 'Help desk',
  title: 'Support inbox',
  icon: 'chat-circle',
  groupBy: 'Priority',
  metric: 'Response target',
  pending: 'Waiting',
  complete: 'Resolved',
  action: 'Resolve ticket',
  format: (n) => n + ' h',
  items: [
    {
      id: 'T-120',
      name: 'Unlock billing access',
      owner: 'Ana Cruz',
      group: 'Urgent',
      value: 1,
      note: 'Mira needs access before the invoice run.',
    },
    {
      id: 'T-121',
      name: 'Restore export permissions',
      owner: 'Ravi Paul',
      group: 'High',
      value: 4,
      note: 'The finance team cannot download the quarter-end report.',
    },
    {
      id: 'T-122',
      name: 'Invite new teammates',
      owner: 'Ravi Paul',
      group: 'Normal',
      value: 12,
      note: 'Confirm invitation links with the department lead.',
    },
    {
      id: 'T-123',
      name: 'Change the account address',
      owner: 'Jo Singh',
      group: 'Normal',
      value: 12,
      note: 'Verified the new address by phone.',
      done: true,
    },
    {
      id: 'T-124',
      name: 'Missing order update',
      owner: 'Ana Cruz',
      group: 'High',
      value: 4,
      note: 'Ask the warehouse to resend the receipt.',
    },
  ],
};
export const analytics: Workspace = {
  ...crm,
  team: 'Insights',
  title: 'Revenue outlook',
  icon: 'chart-line',
  metric: 'Contract value',
  pending: 'Forecast',
  complete: 'Booked',
  action: 'Book revenue',
  items: [
    ...crm.items,
    {
      id: 'DL-334',
      contact: 'Jo Grant',
      name: 'East Harbour',
      owner: 'Mira Patel',
      value: 14400,
      group: 'Referral',
      note: 'Renewal confirmed.',
      done: true,
    },
    {
      id: 'DL-335',
      contact: 'Ali Khan',
      name: 'Cedar House',
      owner: 'Jon Bell',
      value: 6400,
      group: 'Partner',
      note: 'Review pricing before the pilot.',
    },
  ],
};
export const workspaces = [crm, inventory, operations, projects, people, finance, appointments, desk, analytics];
export const sites = ['North pier', 'Market hall', 'West studio', 'East yard', 'South depot'];
export const layouts = [
  ['records', 'Records', 'list'],
  ['table', 'Table', 'table'],
  ['board', 'Board', 'kanban'],
  ['timeline', 'Timeline', 'chart-line'],
  ['gallery', 'Gallery', 'squares-four'],
  ['calendar', 'Calendar', 'calendar-blank'],
  ['resources', 'Availability', 'clock'],
  ['tree', 'Hierarchy', 'stack'],
  ['map', 'Map', 'map-pin'],
  ['report', 'Insights', 'chart-bar'],
] as const;
export function initialRows(app: Workspace): Entry[] {
  return app.items.map((item, i) => ({
    ...item,
    site: sites[i % sites.length]!,
    date: dayKey(app === projects && item.done ? -1 : i),
    start: (9 + i) * 60,
    end: (10 + i) * 60,
    history: [{ kind: 'event', id: 'initial', author: { name: item.owner }, timestamp: 'Intake', action: 'Created record' }],
  }));
}
