/** Shared deterministic project for the seed, isolated UI demo and sample tests. */
export const people = ['Maya Chen', 'Theo Park', 'Ada Rivera', 'Leo Watts'];
export const stages = ['Planned', 'In progress', 'Review', 'Done'] as const;
export const priorities = ['Urgent', 'High', 'Normal', 'Low'] as const;
export type Task = {
  id: number;
  title: string;
  stage: string;
  owner: string;
  priority: string;
  points: number;
  due: string;
  revision: number;
  description: string;
  checks: string;
};
export const titles = [
  'Redesign the checkout summary',
  'Connect the payment sandbox',
  'Review mobile tap targets',
  'Update the welcome email',
  'Recover interrupted checkouts',
  'Reconcile order totals',
  'Check focus order on forms',
  'Audit payment retries',
  'Publish the rollout checklist',
  'Review translated receipts',
  'Add invoice downloads',
  'Test the express purchase flow',
  'Capture checkout feedback',
  'Update refund messaging',
  'Review delivery estimates',
  'Instrument checkout events',
];
export const initial: Task[] = titles.map((title, i) => ({
  id: 121 + i,
  title,
  stage: stages[i % 4],
  owner: people[(i + Math.floor(i / 4)) % 4],
  priority: priorities[[1, 0, 2, 3, 1, 2, 1, 2][i % 8]],
  points: [5, 8, 2, 1, 3, 5, 2, 3][i % 8],
  due: '2026-06-' + String(9 + ((i * 5) % 19)).padStart(2, '0'),
  revision: 1,
  description:
    i === 0
      ? 'Put shipping, discounts and the final amount together. Check both phone and desktop layouts before release.'
      : 'Coordinate with design and engineering. Check the customer journey before handoff.',
  checks: 'Review the brief\nVerify on mobile',
}));
export type Note = { id: number; task_id: number; author: string; body: string; created: string };
export const thread: Note[] = [
  {
    id: 1,
    task_id: 121,
    author: people[2],
    body: 'Can we keep the total visible while the buyer edits delivery?',
    created: '2026-06-02T10:14:00Z',
  },
  {
    id: 2,
    task_id: 121,
    author: people[0],
    body: 'Yes. @Theo Park could you check the compact layout too?',
    created: '2026-06-02T11:05:00Z',
  },
];
