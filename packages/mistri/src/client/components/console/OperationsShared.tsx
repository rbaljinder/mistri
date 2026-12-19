/**
 * Shared Operations room types, refusal text lookup, and small presentation
 * controls (`Facets`, `StateTone`, `Said`, `Queue`) reused by both the main
 * work stream (`OperationsRoom.tsx`) and secondary panels (`OperationsViews.tsx`).
 */
import type { ReactNode } from 'react';
import { Badge, Dropdown, SegmentedControl, useSectionSize } from '@mistriwork/mistri/ui';
import { useMessageLanguage } from '@mistriwork/kit/client/components/useMessageLanguage.js';
import { say } from '../../copy/console/components/console/OperationsShared.js';
import { ConsoleFailure } from './model.js';
import { ConsoleSplit } from './ConsoleShell.js';

/** What a role is granted, as the routes name it. */
type Section = 'jobs' | 'deliveries' | 'workflows' | 'stores';
/** What the room draws: jobs and deliveries are one stream of work; recurring schedules have their own view. */
export type View = 'work' | 'schedules' | 'workflows' | 'stores';
type Group = 'attention' | 'scheduled' | 'done';
export type Facet = Group | 'all' | 'expired';
export type ToneName = 'good' | 'warning' | 'critical' | 'info' | 'neutral';
export type Destination = { id: string; kind: 'job' | 'workflow' | 'webhook'; name: string };
export interface OperationsApp {
  id: string;
  name: string;
  sections: Section[];
  schedules?: boolean;
  destinations?: Destination[];
}
export interface ScheduleRow {
  name: string;
  every: string;
  timezone: string;
  command: string;
  reportFormat?: string;
  reportTarget?: string;
  realm?: 'tenant' | 'platform';
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastState: string | null;
  paused?: boolean;
}
export interface StoreRow {
  database: string;
  dialect: string;
  id: string;
  title: string;
  found: number | null;
  current: number;
  pending: number[];
  refused?: string;
}
export type WorkflowState = 'running' | 'waiting' | 'completed' | 'failed' | 'diverged' | 'cancelled';
export interface Instance {
  id: string;
  workflow: string;
  version: number;
  key: string;
  state: WorkflowState;
  currentStep: string | null;
  waitEvent: string | null;
  wakeAt: string | null;
  problem: string | null;
  problemStep: string | null;
  /** A workflow_error's error, by name and code: never its message. */
  problemError?: { name: string; code?: string };
  createdAt: string;
  updatedAt: string;
}
export interface Step {
  name: string;
  ordinal: number;
  kind: string;
  status: string;
  attempts: number;
  wakeAt: string | null;
  errorCode: string | null;
}
export interface QueueTiming {
  due: number;
  oldestWaitMs: number;
  expiredLeases: number;
  sampled: boolean;
}
export interface Summary {
  jobs?: { timing?: QueueTiming; dead: number; retrying: number; scheduled: number; recent: number; capped: boolean };
  deliveries?: { timing?: QueueTiming; dead: number; retrying: number; scheduled: number; delivered: number; capped: boolean };
  workflows?: { failed: number; running: number; completed: number; capped: boolean };
  stores?: { total: number; behind: number; refused: number };
}
export type Choice =
  | { expired: 'jobs' | 'deliveries' }
  | { app: { id: string; name: string } }
  | { section: View | undefined }
  | { open: { section: View; item: string; state?: string } }
  | { destination: string | undefined }
  | { state: string | undefined }
  | { item: string | undefined };

export const STATE_WORD: Record<string, () => string> = {
  scheduled: () => say('stateScheduled'),
  leased: () => say('stateLeased'),
  retry: () => say('stateRetry'),
  failed: () => say('stateFailed'),
  unknown: () => say('stateUnknown'),
  succeeded: () => say('stateSucceeded'),
  cancelled: () => say('stateCancelled'),
  pending: () => say('statePending'),
  delivered: () => say('stateDelivered'),
};
const STATE_TONE: Record<string, ToneName> = {
  scheduled: 'neutral',
  leased: 'info',
  retry: 'warning',
  failed: 'critical',
  unknown: 'warning',
  succeeded: 'good',
  cancelled: 'neutral',
  pending: 'neutral',
  delivered: 'good',
};
export const WF_WORD: Record<WorkflowState, () => string> = {
  running: () => say('wfRunning'),
  waiting: () => say('wfWaiting'),
  completed: () => say('wfCompleted'),
  failed: () => say('wfFailed'),
  diverged: () => say('wfDiverged'),
  cancelled: () => say('wfCancelled'),
};
export const WF_TONE: Record<WorkflowState, ToneName> = {
  running: 'info',
  waiting: 'neutral',
  completed: 'good',
  failed: 'critical',
  diverged: 'critical',
  cancelled: 'neutral',
};
const REFUSAL: Record<string, () => string> = {
  not_granted: () => say('notGranted'),
  not_authorized: () => say('notGranted'),
  not_found: () => say('notFound'),
  not_redrivable: () => say('notRedrivable'),
  redrive_limit: () => say('redriveLimit'),
  lease_held: () => say('leaseHeld'),
  not_retryable: () => say('notRetryable'),
  unavailable: () => say('unavailable'),
  account_changed: () => say('accountChanged'),
  paused: () => say('schedulePaused'),
  tenant_required: () => say('scheduleTenantRequired'),
};

export const groupQuery = (facet: Facet) => (facet === 'all' ? '' : `group=${facet}`);

/** A refusal's code (the Console's `code`, or a workflow route's bare `error`), said as a sentence. */
export function refusalText(error: unknown): string {
  const failure = error as ConsoleFailure;
  const code = failure instanceof ConsoleFailure && failure.code !== 'refused' ? failure.code : failure?.message;
  return REFUSAL[code]?.() ?? (failure instanceof ConsoleFailure ? failure.message : say('refused'));
}

export const problem = (read: { error?: string; code?: string } | undefined) =>
  read?.error === undefined ? undefined : (
    <p className="console-problem" role="alert">
      {refusalText(new ConsoleFailure(read.code ?? 'refused', read.error))}
    </p>
  );

/** The facets as one segmented row, needs-attention first: what needs someone, what waits its turn, what is done, and all of it. */
export function Facets({
  facet,
  choose,
  running = false,
  counts,
}: {
  facet: Facet;
  choose(next: Choice): void;
  running?: boolean;
  counts?: { attention: number; scheduled: number };
}) {
  useMessageLanguage();
  const compact = useSectionSize().compact;
  const options: Array<{ value: Facet; label: string; count?: number }> = [
    { value: 'attention', label: say('groupAttention'), ...(counts ? { count: counts.attention } : {}) },
    { value: 'scheduled', label: running ? say('groupRunning') : say('groupScheduled'), ...(counts ? { count: counts.scheduled } : {}) },
    { value: 'done', label: say('groupDone') },
    { value: 'all', label: say('groupAll') },
  ];
  if (!running && facet === 'expired') options.splice(1, 0, { value: 'expired', label: say('expiredFilter') });
  const pick = (value: Facet) => choose({ state: value === 'attention' ? undefined : value });
  // A phone has no width for four segments beside a source: the same choice, as one menu.
  return compact ? (
    <div className="console-switcher">
      <Dropdown
        ariaLabel={say('show')}
        value={facet}
        onValueChange={(value) => pick(value as Facet)}
        items={options.map((option) => ({
          value: option.value,
          label: option.label,
          ...(option.count === undefined ? {} : { detail: String(option.count) }),
        }))}
      />
    </div>
  ) : (
    <SegmentedControl ariaLabel={say('show')} size="sm" value={facet} onValueChange={pick} options={options} />
  );
}

export function StateTone({ state }: { state: string }) {
  return (
    <Badge tone={STATE_TONE[state] ?? 'neutral'} dot pill>
      {STATE_WORD[state]?.() ?? state}
    </Badge>
  );
}

export const Said = ({ said }: { said?: { ok: boolean; text: string } }) =>
  said ? (
    <p className={said.ok ? 'console-said' : 'console-problem'} role={said.ok ? 'status' : 'alert'}>
      {said.text}
    </p>
  ) : null;

/** The rows and the opened row's drawer: the list full width until a row is opened, then the drawer beside it (a sheet on a phone). */
export function Queue({
  title,
  selected,
  onClose,
  detail,
  children,
}: {
  title?: string;
  selected: boolean;
  onClose(): void;
  detail: ReactNode;
  children: ReactNode;
}) {
  useMessageLanguage();
  return (
    <ConsoleSplit
      className="console-split"
      sentenceTitle
      expandList
      selected={selected}
      detailTitle={title}
      listLabel={say('sections')}
      detailLabel={say('details')}
      onCloseDetail={onClose}
      detail={detail}
      list={children}
    />
  );
}
