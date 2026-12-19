import { useState, useLayoutEffect, useRef } from 'react';
import { Icon } from '@mistriwork/ui';
import { CommandPalette } from '@mistriwork/agent-ui';
import {
  activePeers,
  Discussion,
  DraftWizard,
  PlanReview,
  Presence,
  useDataViews,
  useWorkspacePreferences,
  usePresence,
  ViewSwitcher,
  WorkspaceSplit,
  type Participant,
} from '@mistriwork/ui/workspace.js';
import '@mistriwork/ui/style.css';
import '@mistriwork/agent-ui/style.css';
import '@mistriwork/ui/workspace.css';
import './relay.css';
import { dress, looks } from './theme.ts';
import { people, stages, type Task, type Note } from './data.ts';
import { changesOf, type Change } from './patch.ts';
import { keyOf, code, date, total, steps, propose, type Handoff } from './project.ts';
import { Views, views, avatar, priority, stage } from './Views.tsx';

interface Project {
  tasks: Task[];
  notes: Note[];
  participants: Participant[];
  viewer: string;
  name: string;
  save: (items: Change[]) => Promise<void>;
  comment: (id: number, text: string) => Promise<void>;
  visit?: (id: string, editing: boolean) => Promise<void>;
  /** Start an isolated presentation at a particular interaction in demo.tsx. */
  wave?: number;
}
export function Desk({ tasks, notes, participants, viewer, name, save, comment, visit, wave = 0 }: Project) {
  const params = new URLSearchParams(globalThis.location.search);
  const [look, choose] = useState(looks.find((l) => l.id === params.get('look'))?.id ?? 'workshop');
  const [dark, night] = useState(params.get('mode') === 'dark');
  useLayoutEffect(() => dress(look, dark), [look, dark]);
  const [palette, search] = useState(wave === 6),
    [grouped, group] = useState(false);
  const [message, report] = useState(''),
    [editing, edit] = useState(wave === 4);
  const [plan, review] = useState<Handoff[] | null>(() => (wave === 5 ? propose(tasks).slice(0, 3) : null));
  const prefs = useWorkspacePreferences('relay:' + viewer, () => search(true));
  const preferred = views.find((v) => v.id === prefs.view)?.id ?? 'list';
  const state = useDataViews({
    rows: tasks,
    getId: keyOf,
    searchText: (t) => [code(t), t.title, t.owner, t.priority, t.stage].join(' '),
    facets: { stage: (t) => t.stage, owner: (t) => t.owner },
    initialView: wave === 2 ? 'grid' : wave === 7 ? 'board' : wave === 8 ? 'overview' : wave ? 'list' : preferred,
    initialState: {
      active: [3, 4].includes(wave) ? '121' : null,
      selected:
        wave === 1 || wave === 5
          ? propose(tasks)
              .slice(0, 3)
              .map((s) => String(s.change.id))
          : [],
    },
  });
  const { activeRow: task, visible, visibleSelection, filters } = state;
  const offline = usePresence(task ? keyOf(task) : null, editing, visit);
  const recent = prefs.recent.flatMap((id) => tasks.filter((t) => keyOf(t) === id));
  const selectedKeys = new Set(visibleSelection);
  const pending = propose(visible.filter((t) => selectedKeys.has(keyOf(t))));
  const target = useRef<HTMLDivElement>(null);
  const open = (id: string | null) => {
    review(null);
    edit(false);
    state.update({ active: id });
    if (id) prefs.remember(id);
  };
  useLayoutEffect(() => {
    if (task || plan) target.current?.querySelector('button')?.focus({ preventScroll: true });
    if ((task || plan) && globalThis.window.innerWidth < 1150) target.current?.scrollIntoView({ block: 'nearest' });
  }, [task?.id, plan, editing]);
  const switchView = (view: string) => {
    state.update({ view });
    prefs.update({ view });
  };
  const commit = async (items: Change[]) => {
    report('');
    await save(changesOf(JSON.stringify(items)));
  };
  const filter = (key: string, value: string) => state.update({ filters: { ...filters, [key]: value } });
  const heading = plan ? 'Review handoff' : editing ? 'Edit ' + (task ? code(task) : '') : task ? code(task) : '';
  const inspector = (plan || task) && (
    <div className="rl-inspect" ref={target}>
      <div className="rl-row">
        <b>{heading}</b>
        {task && !editing && (
          <button className="rl-button" onClick={() => edit(true)}>
            <Icon name="pencil-simple" />
            Edit
          </button>
        )}
        <button className="rl-button" aria-label="Close panel" onClick={() => open(null)}>
          <Icon name="x" />
        </button>
      </div>
      {plan ? (
        <PlanReview
          title="Move to review"
          steps={plan}
          apply={async (step) => {
            await commit([step.change]);
            return step.id + ' moved to review';
          }}
        />
      ) : (
        task && (
          <>
            <Presence peers={activePeers(participants, keyOf(task), viewer, Date.now())} offline={offline} />
            {editing ? (
              <DraftWizard
                key={task.id}
                steps={steps}
                initial={Object.fromEntries(
                  Object.entries(task)
                    .filter(([k]) => k !== 'revision' && k !== 'id')
                    .map(([k, v]) => [k, String(v)]),
                )}
                revision={String(task.revision)}
                storageKey={'relay:checkout:' + viewer + ':v1:' + task.id}
                onSave={async (values, rev) => {
                  await commit([{ id: task.id, revision: Number(rev), set: { ...values, points: Number(values.points) } }]);
                  edit(false);
                }}
                onCancel={() => edit(false)}
                submitLabel="Save changes"
              />
            ) : (
              <>
                <h2>{task.title}</h2>
                <div className="rl-row">
                  {stage(task)}
                  {priority(task)}
                  <small>
                    {date(task)} · {task.points} pts
                  </small>
                </div>
                <p>{task.description}</p>
                <Discussion
                  key={task.id}
                  messages={notes
                    .filter((n) => n.task_id === task.id)
                    .map((n) => ({
                      id: String(n.id),
                      author: n.author,
                      text: n.body,
                      time: new Date(n.created).toLocaleString('en-US', {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                        timeZone: 'UTC',
                      }),
                    }))}
                  names={people}
                  onSend={(text) => comment(task.id, text)}
                  avatar={avatar}
                />
              </>
            )}
          </>
        )
      )}
    </div>
  );
  const done = tasks.filter((t) => t.stage === 'Done').length;
  return (
    <div className="rl">
      <header className="rl-top">
        <strong>
          <span className="rl-mark">
            <Icon name="stack" size={22} />
          </span>{' '}
          Relay
        </strong>
        <button className="rl-search" onClick={() => search(true)}>
          <Icon name="magnifying-glass" /> Find tasks and views <kbd>⌘ / Ctrl {prefs.shortcut.toUpperCase()}</kbd>
        </button>
        <select aria-label="Theme" value={look} onChange={(e) => choose(e.target.value)}>
          {looks.map((l) => (
            <option value={l.id} key={l.id}>
              {l.label}
            </option>
          ))}
        </select>
        <button className="rl-button" aria-label="Toggle dark mode" onClick={() => night(!dark)}>
          <Icon name={dark ? 'sun' : 'circle-dashed'} />
        </button>
        {avatar(name)}
      </header>
      <div className="rl-body">
        <nav aria-label="Project shortcuts" className="rl-rail">
          <small>Workspace</small>
          <button
            onClick={() => {
              state.resetFilters();
              switchView('overview');
            }}
          >
            <Icon name="target" /> Overview
          </button>
          <button
            data-active={state.view !== 'overview'}
            onClick={() => {
              state.resetFilters();
              switchView('list');
            }}
          >
            <Icon name="stack" />
            Checkout <span>{tasks.length}</span>
          </button>
          <small>By stage</small>
          {stages.map((s) => (
            <button data-active={s === filters.stage} key={s} onClick={() => filter('stage', filters.stage === s ? '' : s)}>
              {stage({ stage: s })}
              <span>{tasks.filter((t) => t.stage === s).length}</span>
            </button>
          ))}
          <small>Team</small>
          {people.map((p) => (
            <button data-active={filters.owner === p} key={p} onClick={() => filter('owner', filters.owner === p ? '' : p)}>
              {avatar(p)}
              {p}
            </button>
          ))}
          {!!recent.length && (
            <>
              <small>Recent tasks</small>
              {recent.map((t) => (
                <button key={t.id} onClick={() => open(keyOf(t))} title={t.title}>
                  <span>{t.title}</span>
                </button>
              ))}
            </>
          )}
          <label>
            Find shortcut
            <select value={prefs.shortcut} onChange={(e) => prefs.update({ shortcut: e.target.value })}>
              {['k', 'j', 'y'].map((s) => (
                <option key={s} value={s}>
                  Ctrl / ⌘ {s.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
        </nav>
        <div className="rl-content">
          <div className="rl-heading">
            <div>
              <small>Product &nbsp; / &nbsp; June cycle</small>
              <h1>Checkout</h1>
            </div>
            <div className="rl-complete">
              <span>
                {done} of {tasks.length} done
              </span>
              <progress value={done} max={tasks.length} />
            </div>
            <button
              className="rl-button rl-action"
              disabled={!!plan || !pending.length}
              onClick={() => {
                open(null);
                review(pending);
              }}
            >
              <Icon name="sparkle" /> Plan handoff{pending.length ? ' · ' + pending.length : ''}
            </button>
          </div>
          <div className="rl-filters">
            <label>
              <Icon name="magnifying-glass" />
              <input
                type="search"
                aria-label="Filter tasks"
                placeholder="Filter tasks…"
                value={state.query}
                onChange={(e) => state.update({ query: e.target.value })}
              />
            </label>
            {(
              [
                ['stage', 'All stages', stages],
                ['owner', 'All owners', people],
              ] as const
            ).map(([k, label, values]) => (
              <select key={k} aria-label={label} value={filters[k] ?? ''} onChange={(e) => filter(k, e.target.value)}>
                <option value="">{label}</option>
                {values.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            ))}
            {state.view === 'grid' && (
              <button className="rl-button" aria-pressed={grouped} onClick={() => group(!grouped)}>
                Group by stage
              </button>
            )}
            {state.selected.length > 0 && (
              <button className="rl-button" onClick={state.clear}>
                {visibleSelection.length} selected{state.selected.length !== visibleSelection.length ? ' in view' : ''} <Icon name="x" />
              </button>
            )}
            <span>
              {visible.length} tasks &nbsp;·&nbsp; {total(visible)} pts
            </span>
          </div>
          {message && <p role="alert">{message}</p>}
          <WorkspaceSplit label={heading} width={prefs.width} onResize={(width) => prefs.update({ width })} inspector={inspector}>
            <ViewSwitcher views={views} label="Project views" value={state.view} onChange={switchView}>
              <Views
                compact={!!inspector}
                state={state}
                open={open}
                commit={commit}
                grouped={grouped}
                exampleRange={wave === 2}
                report={report}
              />
            </ViewSwitcher>
          </WorkspaceSplit>
        </div>
      </div>
      <CommandPalette
        open={palette}
        onOpenChange={search}
        filterMode="words"
        placeholder="Jump to a task or view…"
        scopes={[
          { id: '', label: 'All' },
          { id: 'Tasks', label: 'Tasks' },
          { id: 'Views', label: 'Views' },
        ]}
        items={[
          ...views.map((v) => ({ id: v.id, label: v.label, group: 'Views' })),
          ...tasks.map((t) => ({
            id: keyOf(t),
            label: t.title,
            group: 'Tasks',
            description: code(t) + ' · ' + t.owner,
            keywords: [t.stage, t.priority],
          })),
        ]}
        onSelect={({ id }) => {
          search(false);
          if (views.some((v) => v.id === id)) switchView(id);
          else open(id);
        }}
      />
    </div>
  );
}
