/** One field model for the spreadsheet, the guided editor and the handoff preview. */
import type { DraftStep, GridColumn, GridEdit, ProposalStep } from '@mistriwork/ui/workspace.js';
import { people, stages, priorities, type Task } from './data.ts';
import { validPoints, validDate, type Change } from './patch.ts';

export const keyOf = (t: Task) => String(t.id);
export const code = (t: Task) => 'RL-' + t.id;
export const date = (t: Task) => 'Jun ' + Number(t.due.slice(-2));
export const total = (tasks: Task[]) => tasks.reduce((count, t) => count + t.points, 0);
const choice = (values: readonly string[]) => (s: string) => {
  const found = values.find((v) => v.toLowerCase() === s.trim().toLowerCase());
  if (!found) throw Error('Choose ' + values.join(', ') + '.');
  return found;
};
export const grid: GridColumn<Task>[] = [
  { id: 'id', label: 'Key', value: code, width: 90 },
  {
    id: 'title',
    label: 'Task',
    value: (t) => t.title,
    width: 302,
    parse: (s) => {
      if (!s.trim() || s.length > 160) throw Error('Use 1–160 characters.');
      return s.trim();
    },
  },
  { id: 'stage', label: 'Stage', value: (t) => t.stage, width: 136, parse: choice(stages) },
  { id: 'priority', label: 'Priority', value: (t) => t.priority, width: 112, parse: choice(priorities) },
  { id: 'owner', label: 'Owner', value: (t) => t.owner, width: 140, parse: choice(people) },
  {
    id: 'points',
    label: 'Points',
    value: (t) => t.points,
    width: 94,
    parse: (s) => {
      if (!/^\d+$/.test(s.trim()) || !validPoints(Number(s))) throw Error('Use 0–100 whole points.');
      return Number(s);
    },
  },
  {
    id: 'due',
    label: 'Due date',
    value: (t) => t.due,
    width: 126,
    parse: (s) => {
      if (!validDate(s)) throw Error('Use YYYY-MM-DD.');
      return s;
    },
  },
  { id: 'description', label: 'Brief', value: (t) => t.description, width: 340 },
];
export const patch = (t: Task, set: Change['set']): Change => ({ id: t.id, revision: t.revision, set });
export function batch(edits: GridEdit<Task>[]) {
  const result = new Map<number, Change>();
  for (const { row, column, value } of edits) {
    const change = result.get(row.id) ?? patch(row, {});
    change.set = { ...change.set, [column]: value };
    result.set(row.id, change);
  }
  return Array.from(result.values());
}
export const steps: DraftStep[] = [
  {
    title: 'Brief',
    fields: [
      { id: 'title', label: 'Task title', required: true, validate: (v) => (v.length > 160 ? 'Use up to 160 characters' : undefined) },
      { id: 'description', label: 'Description', kind: 'textarea' },
      { id: 'stage', label: 'Stage', kind: 'select', choices: stages, required: true },
      { id: 'checks', label: 'Acceptance criteria', kind: 'lines', when: (v) => v.stage !== 'Done' },
    ],
  },
  {
    title: 'Delivery',
    fields: [
      { id: 'owner', label: 'Owner', kind: 'select', choices: people, required: true },
      { id: 'priority', label: 'Priority', kind: 'select', choices: priorities, required: true },
      {
        id: 'points',
        label: 'Estimate',
        kind: 'number',
        required: true,
        help: 'Whole points from 0 to 100',
        validate: (s) => (validPoints(Number(s)) ? undefined : 'Use 0–100 whole points'),
      },
      { id: 'due', label: 'Due date', kind: 'date', required: true, validate: (s) => (validDate(s) ? undefined : 'Choose a date') },
    ],
  },
];
export type Handoff = ProposalStep & { change: Change };
export function propose(tasks: Task[]): Handoff[] {
  return tasks
    .filter((t) => t.stage === 'In progress' || t.stage === 'Planned')
    .map((t) => ({
      id: code(t),
      title: t.title,
      reason: code(t) + ' · ' + t.owner + ' · due ' + date(t),
      changes: [{ field: 'Stage', before: t.stage, after: 'Review' }],
      change: patch(t, { stage: 'Review' }),
    }));
}
