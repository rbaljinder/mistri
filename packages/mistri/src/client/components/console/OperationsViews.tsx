/**
 * Secondary Console Operations room panels (`Stores`, `Workflows`, `WorkflowDetail`,
 * and `Schedules`), split from `OperationsRoom.tsx` so the room stays maintainable
 * below the 1,500-line signal without changing any routes, copy keys, or DOM structure.
 */
import { useEffect, useRef, useState } from 'react';
import { Badge, Button, EmptyState, Row, Stack } from '@mistriwork/mistri/ui';
import { useMessageLanguage } from '@mistriwork/kit/client/components/useMessageLanguage.js';
import { say } from '../../copy/console/components/console/OperationsViews.js';
import type { ConsoleRequest } from './model.js';
import { When, useLiveRead, type PaletteEntry } from './ConsoleShell.js';
import {
  Facets,
  Queue,
  Said,
  StateTone,
  WF_TONE,
  WF_WORD,
  groupQuery,
  problem,
  refusalText,
  type Choice,
  type Facet,
  type Instance,
  type ScheduleRow,
  type Step,
  type StoreRow,
  type Summary,
} from './OperationsShared.js';

/**
 * The App's stores as one health grid: a green dot beside each up-to-date
 * store, amber beside one with a migration waiting, red beside a refusal, its
 * word, what it holds and its layout. Every store here is one of this App's,
 * so the card leaves the database out; a store that could not be read says why.
 */
export function Stores({
  request,
  path,
  tick,
  publish,
}: {
  request: ConsoleRequest;
  path: string;
  tick: number;
  publish(entries: readonly PaletteEntry[]): void;
}) {
  useMessageLanguage();
  const read = useLiveRead<{ stores: StoreRow[] }>(request, path, tick);
  const rows = (read?.data?.stores ?? []).filter((row) => row.id || row.refused);
  const held = rows.filter((row) => row.found !== null || row.refused);
  useEffect(() => publish([]), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Stack gap="tight">
      {problem(read)}
      {!read ? (
        <p role="status" className="console-reading">
          {say('loading')}
        </p>
      ) : !held.length ? (
        <EmptyState title={say('noStores')} />
      ) : (
        <ul className="console-stores" aria-label={say('stores')}>
          {held.map((row) => {
            const dotTone = row.refused ? 'bad' : row.pending.length ? 'warn' : 'good';
            return (
              <li key={`${row.database}:${row.id}`} className="console-store">
                <span className="console-store-name">
                  <span className="console-dot" data-tone={dotTone} aria-hidden="true" />
                  <span className="console-key">{row.id || '—'}</span>
                </span>
                {row.title && <span className="console-caption">{row.title}</span>}
                <span className="console-store-state">
                  {row.refused ? (
                    <Badge tone="critical" dot pill>
                      {say('refusedStore', { reason: row.refused })}
                    </Badge>
                  ) : row.pending.length ? (
                    <Badge tone="warning" dot pill>
                      {say('pending', { steps: row.pending.map((from) => say('versionStep', { from, to: from + 1 })).join(', ') })}
                    </Badge>
                  ) : (
                    <Badge tone="good" dot pill>
                      {say('upToDate')}
                    </Badge>
                  )}
                  {row.id && !row.refused && (
                    <span className="console-num console-caption">{say('layoutVersion', { version: row.found ?? row.current })}</span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <p className="console-caption">{say('storesHint')}</p>
    </Stack>
  );
}

export function Workflows({
  request,
  base,
  facet,
  item,
  choose,
  tick,
  summary,
  publish,
}: {
  request: ConsoleRequest;
  base: string;
  facet: Facet;
  item?: string;
  choose(next: Choice): void;
  tick: number;
  summary?: Summary['workflows'];
  publish(entries: readonly PaletteEntry[]): void;
}) {
  useMessageLanguage();
  const [revision, setRevision] = useState(0);
  const group = groupQuery(facet);
  const list = useLiveRead<{ instances: Instance[] }>(request, `${base}${group ? `?${group}` : ''}`, tick * 1_000 + revision);
  const instances = list?.data?.instances ?? [];
  const selected = instances.find((row) => row.id === item);
  const listed = instances.map((row) => row.id).join('\n');
  useEffect(() => {
    publish(
      instances.slice(0, 200).map((row) => ({
        id: `workflow:${row.id}`,
        group: say('workflows'),
        label: `${row.workflow} · ${row.key}`,
        detail: WF_WORD[row.state](),
        run: () => choose({ open: { section: 'workflows', item: row.id, ...(facet === 'attention' ? {} : { state: facet }) } }),
      })),
    );
  }, [listed, facet]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => publish([]), []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Stack gap="tight">
      <div className="console-filter">
        <Facets facet={facet} choose={choose} running counts={summary && { attention: summary.failed, scheduled: summary.running }} />
      </div>
      {problem(list)}
      {!list ? (
        <p role="status" className="console-reading">
          {say('loading')}
        </p>
      ) : !instances.length ? (
        <EmptyState
          title={facet === 'attention' ? say('nothingAttention') : say('noInstances')}
          description={facet === 'attention' ? undefined : say('noInstancesDetail')}
        />
      ) : (
        <Queue
          title={selected ? `${selected.workflow} · ${selected.key}` : undefined}
          selected={!!selected}
          onClose={() => choose({ item: undefined })}
          detail={
            selected && (
              <WorkflowDetail
                key={selected.id}
                request={request}
                base={base}
                instance={selected}
                changed={() => setRevision((value) => value + 1)}
              />
            )
          }
        >
          <div className="console-scroll">
            <table className="console-table console-work">
              <caption className="console-sr">{say('workflows')}</caption>
              <thead>
                <tr>
                  <th scope="col">{say('instance')}</th>
                  <th scope="col">{say('state')}</th>
                  <th scope="col">{say('key')}</th>
                  <th scope="col" className="console-wide">
                    {say('currentStep')}
                  </th>
                  <th scope="col" className="console-wide">
                    {say('wakeAt')}
                  </th>
                  <th scope="col" className="console-wide">
                    {say('updated')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {instances.map((row) => (
                  <tr key={row.id} className="console-work-line" aria-selected={row.id === item}>
                    <td className="console-work-what">
                      <button
                        type="button"
                        className="console-open"
                        data-list-key
                        aria-expanded={row.id === item}
                        onClick={() => choose({ item: row.id === item ? undefined : row.id })}
                      >
                        {row.workflow}
                      </button>
                    </td>
                    <td className="console-work-state">
                      <Badge tone={WF_TONE[row.state]} dot pill>
                        {WF_WORD[row.state]()}
                      </Badge>
                    </td>
                    <td className="console-key console-work-outcome">{row.key}</td>
                    <td className="console-wide">{row.currentStep ?? <span className="console-faint">—</span>}</td>
                    <td className="console-wide">
                      <When at={row.wakeAt} />
                    </td>
                    <td className="console-wide">
                      <When at={row.updatedAt} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Queue>
      )}
    </Stack>
  );
}

function WorkflowDetail({
  request,
  base,
  instance,
  changed,
}: {
  request: ConsoleRequest;
  base: string;
  instance: Instance;
  changed(): void;
}) {
  useMessageLanguage();
  const [again, setAgain] = useState(0),
    [asking, setAsking] = useState(false),
    [busy, setBusy] = useState<'cancel' | 'retry'>();
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const read = useLiveRead<{ steps: Step[] }>(request, `${base}/steps?id=${encodeURIComponent(instance.id)}`, again);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const steps = read?.data?.steps ?? [];
  const running = instance.state === 'running' || instance.state === 'waiting',
    retryable = instance.state === 'failed' || instance.state === 'diverged';
  async function act(kind: 'cancel' | 'retry') {
    setBusy(kind);
    setAsking(false);
    try {
      await request(`${base}/${kind}`, { id: instance.id });
      if (live.current) {
        setSaid({ ok: true, text: kind === 'cancel' ? say('cancelled') : running ? say('woken') : say('retried') });
        setAgain((value) => value + 1);
        changed();
      }
    } catch (error) {
      if (live.current) setSaid({ ok: false, text: refusalText(error) });
    } finally {
      if (live.current) setBusy(undefined);
    }
  }
  const stepStatus = (step: Step) =>
    step.status === 'completed' ? (
      <Badge tone="good" dot pill>
        {say('stepCompleted')}
      </Badge>
    ) : step.status === 'pending' ? (
      <Badge tone="neutral" dot pill>
        {say('stepPending')}
      </Badge>
    ) : (
      <Badge tone="critical" dot pill>
        {step.status === 'refused' ? say('stepRefused') : say('stepFailed')}
      </Badge>
    );
  return (
    <Stack className="console-detail">
      <Row gap="tight" align="baseline">
        <Badge tone={WF_TONE[instance.state]} dot pill>
          {WF_WORD[instance.state]()}
        </Badge>
        <span className="console-caption">
          {say('startedAt', { version: instance.version, when: '' })}
          <When at={instance.createdAt} />
        </span>
      </Row>
      {instance.problem && (
        <p className="console-problem" role="note">
          {instance.problem === 'diverged' ? say('diverged') : say('stopped', { problem: instance.problem })}
          {instance.problemStep ? ` ${say('step')}: ${instance.problemStep}.` : ''}
          {instance.problemError && (
            <>
              {` ${say('thrown')} `}
              <code className="console-code">
                {instance.problemError.name}
                {instance.problemError.code ? ` ${instance.problemError.code}` : ''}
              </code>
            </>
          )}
        </p>
      )}
      {instance.waitEvent && <p className="console-caption">{say('waitingFor', { event: instance.waitEvent })}</p>}
      {(retryable || running) && (
        <Row gap="tight">
          {retryable && (
            <Button variant="primary" loading={busy === 'retry'} loadingLabel={say('retrying')} onClick={() => void act('retry')}>
              {say('retry')}
            </Button>
          )}
          {/* Retry of a live instance wakes it where it is: a wake-up lost to a crash is replaced, and the
              store's epoch lets only the newest run take a step, so waking one that was moving does no harm. */}
          {running && !asking && (
            <Button
              variant="secondary"
              title={say('wakeHint')}
              disabled={busy !== undefined}
              loading={busy === 'retry'}
              loadingLabel={say('waking')}
              onClick={() => void act('retry')}
            >
              {say('wake')}
            </Button>
          )}
          {running && !asking && (
            <Button variant="secondary" disabled={busy !== undefined} onClick={() => setAsking(true)}>
              {say('cancel')}
            </Button>
          )}
          {running && asking && (
            <>
              <span>{say('askCancel')}</span>
              <Button variant="danger" onClick={() => void act('cancel')}>
                {say('confirmCancel')}
              </Button>
              <Button variant="ghost" onClick={() => setAsking(false)}>
                {say('keep')}
              </Button>
            </>
          )}
        </Row>
      )}
      <Said said={said} />
      <section aria-label={say('steps')}>
        <h4 className="console-sub">{say('steps')}</h4>
        {problem(read)}
        {!read ? (
          <p role="status" className="console-reading">
            {say('loading')}
          </p>
        ) : !steps.length ? (
          <p className="console-caption">{say('noSteps')}</p>
        ) : (
          <ol className="console-timeline">
            {steps.map((step) => (
              <li key={step.name}>
                <span className="console-timeline-head">
                  <strong>
                    {step.ordinal}. {step.name}
                  </strong>
                  {stepStatus(step)}
                  {step.errorCode && <code className="console-code">{step.errorCode}</code>}
                </span>
                <span className="console-caption">
                  {step.kind} · {say('tries')} {step.attempts}
                  {step.wakeAt ? ' · ' : ''}
                  {step.wakeAt && <When at={step.wakeAt} />}
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </Stack>
  );
}

/**
 * Declared recurring jobs (`every` cron schedules and `defineScheduledReport`
 * exports): lists each schedule with its cron expression, timezone, next
 * scheduled run, last status, and an immediate bounded Run now trigger.
 */
export function Schedules({
  request,
  base,
  tick,
  choose,
  publish,
}: {
  request: ConsoleRequest;
  base: string;
  tick: number;
  choose(next: Choice): void;
  publish(entries: readonly PaletteEntry[]): void;
}) {
  useMessageLanguage();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState<string>();
  const [said, setSaid] = useState<{ ok: boolean; text: string }>();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const read = useLiveRead<{ schedules: ScheduleRow[] }>(request, base, tick * 1_000 + revision);
  const rows = read?.data?.schedules ?? [];
  const listed = rows.map((row) => row.name).join('\n');
  useEffect(() => {
    publish(
      rows.slice(0, 200).map((row) => ({
        id: `schedule:${row.name}`,
        group: say('schedules'),
        label: row.name,
        detail: `${row.every} · ${row.timezone}`,
        run: () => choose({ section: 'schedules' }),
      })),
    );
  }, [listed]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => publish([]), []); // eslint-disable-line react-hooks/exhaustive-deps

  async function runNow(name: string) {
    setBusy(name);
    setSaid(undefined);
    try {
      await request(`${base}/${encodeURIComponent(name)}/run`, {});
      if (live.current) {
        setSaid({ ok: true, text: say('scheduleTriggered', { name }) });
        setRevision((value) => value + 1);
      }
    } catch (error) {
      if (live.current) setSaid({ ok: false, text: refusalText(error) });
    } finally {
      if (live.current) setBusy(undefined);
    }
  }

  return (
    <Stack gap="tight">
      <Said said={said} />
      {problem(read)}
      {!read ? (
        <p role="status" className="console-reading">
          {say('loading')}
        </p>
      ) : !rows.length ? (
        <EmptyState title={say('noSchedules')} description={say('noSchedulesDetail')} />
      ) : (
        <div className="console-scroll">
          <table className="console-table console-work">
            <caption className="console-sr">{say('schedules')}</caption>
            <thead>
              <tr>
                <th scope="col">{say('scheduleName')}</th>
                <th scope="col">{say('scheduleExpression')}</th>
                <th scope="col" className="console-wide">
                  {say('timezone')}
                </th>
                <th scope="col" className="console-wide">
                  {say('nextRun')}
                </th>
                <th scope="col">{say('lastStatus')}</th>
                <th scope="col" className="console-act">
                  <span className="console-sr">{say('actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.name} className="console-work-line">
                  <td className="console-work-what">
                    <strong className="console-strong">{row.name}</strong>
                    <span className="console-work-source">
                      <code className="console-code">{row.command}</code>
                      {row.reportFormat && ` · ${say('reportKind', { format: row.reportFormat.toUpperCase() })}`}
                      {row.reportTarget && ` · ${row.reportTarget}`}
                    </span>
                  </td>
                  <td className="console-work-outcome">
                    <code className="console-code">{row.every}</code>
                  </td>
                  <td className="console-wide">{row.timezone}</td>
                  <td className="console-wide">
                    <When at={row.nextRunAt} />
                  </td>
                  <td className="console-work-state">
                    {row.paused ? (
                      <Badge tone="warning" dot pill>
                        {say('schedulePaused')}
                      </Badge>
                    ) : row.lastState ? (
                      <StateTone state={row.lastState} />
                    ) : (
                      <span className="console-faint">{say('scheduleNeverRan')}</span>
                    )}
                    {row.lastRunAt && (
                      <span className="console-work-source">
                        <When at={row.lastRunAt} />
                      </span>
                    )}
                  </td>
                  <td className="console-act">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={busy === row.name}
                      loadingLabel={say('runningNow')}
                      disabled={busy !== undefined && busy !== row.name}
                      ariaLabel={say('runNowFor', { name: row.name })}
                      onClick={() => void runNow(row.name)}
                    >
                      {say('runNow')}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Stack>
  );
}
