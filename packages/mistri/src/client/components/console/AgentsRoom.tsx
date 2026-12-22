/**
 * The Console's Agents room: per-App AI token & USD spend breakdown, active and
 * recent background agent runs with live Cancel and Retry controls, configured
 * MCP servers and registered skills inventory, and historical eval scorecards.
 *
 * Every read and run control goes through `/api/console/agents/...`, which
 * answers per App only for a caller holding that App's `operations: ['agents']`
 * grant or `admin` role — never from the Console's `admitted` role alone.
 */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Badge, Button, Card, EmptyState, Stack, useFormat, useViewer } from '@mistriwork/mistri/ui';
import { useAddressState } from '@mistriwork/mistri/page';
import { useMessageLanguage } from '@mistriwork/kit/client/components/useMessageLanguage.js';
import { say } from '../../copy/console/components/console/AgentsRoom.js';
import { ConsoleFailure, consoleRequest, type ConsoleRequest } from './model.js';
import { ConsoleHead, When, pickApp, useConsoleApp, useLiveRead, useLiveTick, type PaletteEntry } from './ConsoleShell.js';
import './ConsoleRoom.css';

type View = 'spend' | 'runs' | 'inventory' | 'evals';
type ToneName = 'good' | 'warning' | 'critical' | 'info' | 'neutral';

interface AgentsApp {
  id: string;
  name: string;
  sections: View[];
}

interface SpendRow {
  tenant: string;
  model: string;
  provider?: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

interface DailyBudget {
  spentUsdToday: number;
  limitUsdPerDay?: number;
  limitUsdPerTenantPerDay?: number;
  limitUsdPerPersonPerDay?: number;
  percentUsed?: number;
  status: 'ok' | 'warning' | 'exceeded';
}

interface SpendSummary {
  totalRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  dailyBudget?: DailyBudget;
  byTenant: SpendRow[];
  byModel: SpendRow[];
  breakdown: SpendRow[];
}

interface AgentRun {
  id: string;
  agent?: string;
  title?: string;
  status: 'queued' | 'running' | 'awaiting' | 'completed' | 'failed' | 'cancelled';
  model?: string;
  tenant?: string;
  startedAt: string;
  finishedAt: string | null;
  tokens: number;
  steps?: number;
  error: string | null;
}

interface McpServerInfo {
  id: string;
  name: string;
  transport: string;
  status: 'connected' | 'configured' | 'degraded' | 'unavailable';
  toolCount: number;
  defaultAccess?: 'read' | 'write';
  description?: string;
}

interface SkillInfo {
  id: string;
  name: string;
  description: string;
  kind?: 'skill' | 'tool' | 'agent';
  access?: 'read' | 'write';
}

interface AgentInventory {
  mcpServers: McpServerInfo[];
  skills: SkillInfo[];
}

interface EvalScorecard {
  runId: string;
  timestamp: string;
  suite: string;
  agentId?: string;
  passRate: number;
  passed: number;
  total: number;
  avgScore: number;
  totalCostUsd?: number;
  regression: boolean;
}

interface AgentsOverview {
  appId: string;
  name: string;
  spend: SpendSummary;
  runs: AgentRun[];
  inventory: AgentInventory;
  evals: EvalScorecard[];
}

const VIEWS: readonly View[] = ['spend', 'runs', 'inventory', 'evals'];
const VIEW_WORD: Record<View, () => string> = {
  spend: () => say('tabSpend'),
  runs: () => say('tabRuns'),
  inventory: () => say('tabInventory'),
  evals: () => say('tabEvals'),
};

const RUN_TONE: Record<AgentRun['status'], ToneName> = {
  queued: 'neutral',
  running: 'info',
  awaiting: 'warning',
  completed: 'good',
  failed: 'critical',
  cancelled: 'neutral',
};

const RUN_WORD: Record<AgentRun['status'], () => string> = {
  queued: () => say('statusQueued'),
  running: () => say('statusRunning'),
  awaiting: () => say('statusAwaiting'),
  completed: () => say('statusCompleted'),
  failed: () => say('statusFailed'),
  cancelled: () => say('statusCancelled'),
};

const MCP_TONE: Record<McpServerInfo['status'], ToneName> = {
  connected: 'good',
  configured: 'info',
  degraded: 'warning',
  unavailable: 'critical',
};

const MCP_WORD: Record<McpServerInfo['status'], () => string> = {
  connected: () => say('mcpConnected'),
  configured: () => say('mcpConfigured'),
  degraded: () => say('mcpDegraded'),
  unavailable: () => say('mcpUnavailable'),
};

const KIND_WORD: Record<NonNullable<SkillInfo['kind']>, () => string> = {
  skill: () => say('kindSkill'),
  tool: () => say('kindTool'),
  agent: () => say('kindAgent'),
};

const asView = (value: string | undefined): View => ((VIEWS as readonly string[]).includes(value ?? '') ? (value as View) : 'spend');

function failure(code: string | undefined, message: string) {
  const said =
    code === 'not_granted'
      ? say('notGranted')
      : code === 'account_changed'
        ? say('accountChanged')
        : code === 'not_found'
          ? say('notFound')
          : code === 'not_cancellable'
            ? say('notCancellable')
            : code === 'not_retryable'
              ? say('notRetryable')
              : code === 'invalid_request'
                ? say('invalid')
                : code === 'unavailable'
                  ? say('unavailable')
                  : undefined;
  return said ?? (message || say('refused'));
}

function formatUsd(amount: number): string {
  const fixed = amount > 0 && amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2);
  return say('usdAmount', { amount: fixed });
}

export default function AgentsRoom({ props }: { props: { endpoint: string } }) {
  useMessageLanguage();
  const viewer = useViewer();
  const request = useMemo(() => consoleRequest(props.endpoint, viewer.account ?? ''), [props.endpoint, viewer.account]);
  const [app, chooseApp] = useConsoleApp();
  const [view, setView] = useAddressState('view');
  if (!viewer.signedIn || !viewer.account) return <EmptyState title={say('signIn')} />;
  return (
    <AgentsPanel
      key={viewer.account}
      request={request}
      appId={app}
      view={asView(view)}
      chooseView={(next) => setView(next === 'spend' ? undefined : next, { push: true })}
      chooseApp={chooseApp}
    />
  );
}

export function AgentsPanel({
  request,
  appId,
  view,
  chooseView,
  chooseApp,
}: {
  request: ConsoleRequest;
  appId?: string;
  view: View;
  chooseView(view: View): void;
  chooseApp(app: { id: string; name: string }): void;
}) {
  useMessageLanguage();
  const [tick, refresh] = useLiveTick();
  const catalog = useLiveRead<{ apps: AgentsApp[] }>(request, '/agents/apps');
  const apps = catalog?.data?.apps ?? [];
  const app = pickApp(apps, appId);
  const overview = useLiveRead<AgentsOverview>(request, app ? `/agents/apps/${app.id}/overview` : undefined, tick);
  const data = overview?.data;
  const tabId = useId();
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const [busyRun, setBusyRun] = useState<{ id: string; action: 'cancel' | 'retry' }>();
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const actOnRun = async (runId: string, action: 'cancel' | 'retry') => {
    if (!app) return;
    setBusyRun({ id: runId, action });
    setNotice(undefined);
    try {
      await request<{ ok: true; run: AgentRun }>(`/agents/apps/${app.id}/runs/${encodeURIComponent(runId)}/${action}`, {});
      if (!mounted.current) return;
      setNotice({
        ok: true,
        text: action === 'cancel' ? say('cancelledRun', { id: runId }) : say('retriedRun', { id: runId }),
      });
      refresh();
    } catch (error) {
      if (!mounted.current) return;
      const code = error instanceof ConsoleFailure ? error.code : undefined;
      const message = error instanceof Error ? error.message : '';
      setNotice({ ok: false, text: failure(code, message) });
    } finally {
      if (mounted.current) setBusyRun(undefined);
    }
  };

  const entries: PaletteEntry[] = [
    ...VIEWS.map((name) => ({
      id: `view:${name}`,
      group: say('views'),
      label: VIEW_WORD[name](),
      run: () => chooseView(name),
    })),
    ...(data?.runs ?? []).map((run) => ({
      id: `run:${run.id}`,
      group: say('tabRuns'),
      label: run.title || run.id,
      detail: RUN_WORD[run.status](),
      run: () => chooseView('runs'),
    })),
  ];

  return (
    <Stack className="console-workspace">
      {catalog?.error && (
        <p className="console-problem" role="alert">
          {failure(catalog.code, catalog.error)}
        </p>
      )}
      {!catalog ? (
        <p role="status">{say('loadingApps')}</p>
      ) : !apps.length ? (
        <EmptyState title={say('noApps')} description={say('noAppsDetail')} />
      ) : (
        <>
          <ConsoleHead
            title={say('title')}
            apps={apps}
            app={app}
            onApp={(next) => {
              setNotice(undefined);
              chooseApp(next);
            }}
            live={{ at: overview?.at, pending: overview?.pending ?? true, onRefresh: refresh }}
            entries={entries}
          />
          {overview?.error && (
            <p className="console-problem" role="alert">
              {failure(overview.code, overview.error)}
            </p>
          )}
          <Stack className="page-tabs">
            <div className="page-tabstrip" role="tablist" aria-label={say('views')}>
              {VIEWS.map((name, index) => (
                <button
                  key={name}
                  type="button"
                  className="page-tab"
                  role="tab"
                  id={`${tabId}-${name}`}
                  aria-controls={`${tabId}-panel`}
                  aria-selected={view === name}
                  tabIndex={view === name ? 0 : -1}
                  ref={(node) => {
                    tabs.current[index] = node;
                  }}
                  onClick={() => chooseView(name)}
                  onKeyDown={(key) => {
                    const step = key.key === 'ArrowRight' ? 1 : key.key === 'ArrowLeft' ? -1 : 0;
                    const next = step
                      ? (index + step + VIEWS.length) % VIEWS.length
                      : key.key === 'Home'
                        ? 0
                        : key.key === 'End'
                          ? VIEWS.length - 1
                          : -1;
                    if (next < 0) return;
                    key.preventDefault();
                    chooseView(VIEWS[next]);
                    tabs.current[next]?.focus();
                  }}
                >
                  {VIEW_WORD[name]()}
                </button>
              ))}
            </div>
            <div className="page-tabpanel" role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${view}`}>
              {!data || !overview?.current ? (
                !overview?.error && (
                  <p role="status" className="console-reading">
                    {say('loading')}
                  </p>
                )
              ) : view === 'spend' ? (
                <SpendView spend={data.spend} />
              ) : view === 'runs' ? (
                <RunsView runs={data.runs} busy={busyRun} notice={notice} onAction={(id, action) => void actOnRun(id, action)} />
              ) : view === 'inventory' ? (
                <InventoryView inventory={data.inventory} />
              ) : (
                <EvalsView evals={data.evals} />
              )}
            </div>
          </Stack>
        </>
      )}
    </Stack>
  );
}

function SpendView({ spend }: { spend: SpendSummary }) {
  useMessageLanguage();
  const format = useFormat();
  const budget = spend.dailyBudget;
  const budgetLimit = budget?.limitUsdPerDay ?? budget?.limitUsdPerTenantPerDay ?? budget?.limitUsdPerPersonPerDay;
  const budgetTone: ToneName = budget?.status === 'exceeded' ? 'critical' : budget?.status === 'warning' ? 'warning' : 'good';
  const budgetWord =
    budget?.status === 'exceeded' ? say('budgetExceeded') : budget?.status === 'warning' ? say('budgetWarning') : say('budgetOk');
  const budgetPct =
    budget && budgetLimit && budgetLimit > 0
      ? Math.min(100, Math.max(0, Math.round(budget.percentUsed ?? (budget.spentUsdToday / budgetLimit) * 100)))
      : undefined;
  return (
    <Stack>
      <dl className="console-strip" style={{ '--cells': budget && budgetLimit !== undefined ? 4 : 3 } as CSSProperties}>
        <div className="console-strip-cell">
          <dt>{say('totalTokens')}</dt>
          <dd className="console-strip-figure">{format.number(spend.totalTokens)}</dd>
          <dd className="console-strip-change">
            {say('tokensDetail', { input: format.number(spend.totalInputTokens), output: format.number(spend.totalOutputTokens) })}
          </dd>
        </div>
        <div className="console-strip-cell">
          <dt>{say('totalCost')}</dt>
          <dd className="console-strip-figure">{formatUsd(spend.totalCostUsd)}</dd>
        </div>
        <div className="console-strip-cell">
          <dt>{say('totalRequests')}</dt>
          <dd className="console-strip-figure">{format.number(spend.totalRequests)}</dd>
        </div>
        {budget && budgetLimit !== undefined && (
          <div className="console-strip-cell">
            <div className="console-strip-head">
              <dt>{say('dailyBudget')}</dt>
              {budgetPct !== undefined && <span className="console-strip-pct">{say('budgetPercent', { percent: budgetPct })}</span>}
            </div>
            <dd className="console-strip-figure">
              <span>{formatUsd(budget.spentUsdToday)}</span>
              <span className="console-strip-sub">/ {formatUsd(budgetLimit)}</span>
            </dd>
            {budgetPct !== undefined && (
              <dd className="console-strip-meter" aria-hidden="true">
                <span data-tone={budgetTone} style={{ inlineSize: `${budgetPct}%` }} />
              </dd>
            )}
            <dd className="console-strip-change">
              <Badge tone={budgetTone} dot pill>
                {budgetWord}
              </Badge>{' '}
              <span>{say('budgetDetail', { spent: formatUsd(budget.spentUsdToday), limit: formatUsd(budgetLimit) })}</span>
            </dd>
          </div>
        )}
      </dl>
      {!spend.breakdown.length ? (
        <EmptyState title={say('noSpend')} description={say('noSpendDetail')} />
      ) : (
        <Card title={say('spendBreakdown')}>
          <Stack gap="tight">
            <div className="console-scroll">
              <table className="console-table">
                <caption className="console-sr">{say('spendBreakdown')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{say('colTenant')}</th>
                    <th scope="col">{say('colModel')}</th>
                    <th scope="col" className="console-num">
                      {say('colRequests')}
                    </th>
                    <th scope="col" className="console-num console-wide">
                      {say('colInput')}
                    </th>
                    <th scope="col" className="console-num console-wide">
                      {say('colOutput')}
                    </th>
                    <th scope="col" className="console-num">
                      {say('colTokens')}
                    </th>
                    <th scope="col" className="console-num">
                      {say('colCost')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {spend.breakdown.map((row) => (
                    <tr key={`${row.tenant}:${row.model}`}>
                      <td>{row.tenant}</td>
                      <td>
                        <code className="console-code">{row.model}</code>
                      </td>
                      <td className="console-num">{format.number(row.requests)}</td>
                      <td className="console-num console-wide">{format.number(row.inputTokens)}</td>
                      <td className="console-num console-wide">{format.number(row.outputTokens)}</td>
                      <td className="console-num">{format.number(row.totalTokens)}</td>
                      <td className="console-num">{formatUsd(row.estimatedCostUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="console-caption">{say('spendCaption')}</p>
          </Stack>
        </Card>
      )}
    </Stack>
  );
}

function RunsView({
  runs,
  busy,
  notice,
  onAction,
}: {
  runs: readonly AgentRun[];
  busy?: { id: string; action: 'cancel' | 'retry' };
  notice?: { ok: boolean; text: string };
  onAction(runId: string, action: 'cancel' | 'retry'): void;
}) {
  useMessageLanguage();
  const format = useFormat();
  const activeCount = runs.filter((run) => run.status === 'running' || run.status === 'queued' || run.status === 'awaiting').length;
  const completedCount = runs.filter((run) => run.status === 'completed').length;
  const failedCount = runs.filter((run) => run.status === 'failed').length;
  return (
    <Stack gap="tight">
      {notice && (
        <p className={notice.ok ? 'console-said' : 'console-problem'} role={notice.ok ? 'status' : 'alert'}>
          {notice.text}
        </p>
      )}
      {runs.length > 0 && (
        <dl className="console-strip" style={{ '--cells': 3 } as CSSProperties}>
          <div className="console-strip-cell">
            <dt>{say('activeRuns')}</dt>
            <dd className="console-strip-figure">{format.number(activeCount)}</dd>
          </div>
          <div className="console-strip-cell">
            <dt>{say('completedRuns')}</dt>
            <dd className="console-strip-figure">{format.number(completedCount)}</dd>
          </div>
          <div className="console-strip-cell">
            <dt>{say('failedRuns')}</dt>
            <dd className="console-strip-figure">{format.number(failedCount)}</dd>
          </div>
        </dl>
      )}
      {!runs.length ? (
        <EmptyState title={say('noRuns')} description={say('noRunsDetail')} />
      ) : (
        <div className="console-scroll">
          <table className="console-table">
            <caption className="console-sr">{say('runsCaption')}</caption>
            <thead>
              <tr>
                <th scope="col">{say('colRun')}</th>
                <th scope="col">{say('colStatus')}</th>
                <th scope="col" className="console-wide">
                  {say('colModel')}
                </th>
                <th scope="col" className="console-wide">
                  {say('colTenant')}
                </th>
                <th scope="col" className="console-num">
                  {say('colTokens')}
                </th>
                <th scope="col" className="console-wide">
                  {say('colStarted')}
                </th>
                <th scope="col" className="console-wide">
                  {say('colFinished')}
                </th>
                <th scope="col" className="console-wide">
                  {say('colError')}
                </th>
                <th scope="col" className="console-act">
                  {say('colActions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => {
                const canCancel = run.status === 'queued' || run.status === 'running' || run.status === 'awaiting';
                const canRetry = run.status === 'failed' || run.status === 'cancelled' || run.status === 'completed';
                const rowBusy = busy?.id === run.id;
                return (
                  <tr key={run.id}>
                    <td>
                      <span className="console-strong">{run.title || run.id}</span>
                      <span className="console-work-source">
                        <code className="console-code">{run.id}</code>
                        {run.agent ? ` · ${run.agent}` : ''}
                      </span>
                    </td>
                    <td>
                      <Badge tone={RUN_TONE[run.status]} dot pill>
                        {RUN_WORD[run.status]()}
                      </Badge>
                    </td>
                    <td className="console-wide">
                      {run.model ? <code className="console-code">{run.model}</code> : <span className="console-faint">—</span>}
                    </td>
                    <td className="console-wide">{run.tenant ?? <span className="console-faint">—</span>}</td>
                    <td className="console-num">{format.number(run.tokens)}</td>
                    <td className="console-wide">
                      <When at={run.startedAt} />
                    </td>
                    <td className="console-wide">
                      <When at={run.finishedAt} />
                    </td>
                    <td className="console-wide">
                      {run.error ? <span className="console-problem">{run.error}</span> : <span className="console-faint">—</span>}
                    </td>
                    <td className="console-act">
                      <span className="console-sheet-actions">
                        {canCancel && (
                          <Button
                            size="sm"
                            variant="danger"
                            aria-label={say('cancelRunLabel', { id: run.id })}
                            loading={rowBusy && busy?.action === 'cancel'}
                            loadingLabel={say('cancelling')}
                            disabled={busy !== undefined && !rowBusy}
                            onClick={() => onAction(run.id, 'cancel')}
                          >
                            {say('cancel')}
                          </Button>
                        )}
                        {canRetry && (
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={say('retryRunLabel', { id: run.id })}
                            loading={rowBusy && busy?.action === 'retry'}
                            loadingLabel={say('retrying')}
                            disabled={busy !== undefined && !rowBusy}
                            onClick={() => onAction(run.id, 'retry')}
                          >
                            {say('retry')}
                          </Button>
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Stack>
  );
}

function InventoryView({ inventory }: { inventory: AgentInventory }) {
  useMessageLanguage();
  const format = useFormat();
  return (
    <Stack>
      <Card title={say('mcpServers')}>
        {!inventory.mcpServers.length ? (
          <EmptyState title={say('noMcpServers')} />
        ) : (
          <div className="console-scroll">
            <table className="console-table">
              <caption className="console-sr">{say('mcpServers')}</caption>
              <thead>
                <tr>
                  <th scope="col">{say('colServer')}</th>
                  <th scope="col">{say('colTransport')}</th>
                  <th scope="col">{say('colStatus')}</th>
                  <th scope="col" className="console-num">
                    {say('colTools')}
                  </th>
                  <th scope="col" className="console-wide">
                    {say('colAccess')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {inventory.mcpServers.map((server) => (
                  <tr key={server.id}>
                    <td>
                      <span className="console-strong">{server.name}</span>
                      {server.description && <span className="console-work-source">{server.description}</span>}
                    </td>
                    <td>
                      <code className="console-code">{server.transport}</code>
                    </td>
                    <td>
                      <Badge tone={MCP_TONE[server.status]} dot pill>
                        {MCP_WORD[server.status]()}
                      </Badge>
                    </td>
                    <td className="console-num">{format.number(server.toolCount)}</td>
                    <td className="console-wide">
                      {server.defaultAccess ? (
                        <span className="console-kind-pill">
                          {server.defaultAccess === 'read' ? say('accessRead') : say('accessWrite')}
                        </span>
                      ) : (
                        <span className="console-faint">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title={say('skillsTitle')}>
        {!inventory.skills.length ? (
          <EmptyState title={say('noSkills')} />
        ) : (
          <div className="console-scroll">
            <table className="console-table">
              <caption className="console-sr">{say('skillsTitle')}</caption>
              <thead>
                <tr>
                  <th scope="col">{say('colSkill')}</th>
                  <th scope="col">{say('colKind')}</th>
                  <th scope="col" className="console-wide">
                    {say('colAccess')}
                  </th>
                  <th scope="col">{say('colDescription')}</th>
                </tr>
              </thead>
              <tbody>
                {inventory.skills.map((skill) => (
                  <tr key={`${skill.kind ?? 'skill'}:${skill.id}`}>
                    <td>
                      <span className="console-strong">{skill.name}</span>
                      <span className="console-work-source">
                        <code className="console-code">{skill.id}</code>
                      </span>
                    </td>
                    <td>
                      <span className="console-kind-pill">{KIND_WORD[skill.kind ?? 'skill']()}</span>
                    </td>
                    <td className="console-wide">
                      {skill.access ? (
                        <span className="console-kind-pill">{skill.access === 'read' ? say('accessRead') : say('accessWrite')}</span>
                      ) : (
                        <span className="console-faint">—</span>
                      )}
                    </td>
                    <td>{skill.description || <span className="console-faint">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </Stack>
  );
}

function evalBaselineDeltas(evals: readonly EvalScorecard[]): Map<string, { readonly passRatePp: number; readonly avgScorePp: number }> {
  const bySuite = new Map<string, EvalScorecard[]>();
  for (const card of evals) {
    const list = bySuite.get(card.suite) ?? [];
    list.push(card);
    bySuite.set(card.suite, list);
  }
  const deltas = new Map<string, { readonly passRatePp: number; readonly avgScorePp: number }>();
  for (const list of bySuite.values()) {
    const ordered = [...list].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1]!;
      const cur = ordered[i]!;
      deltas.set(`${cur.suite}:${cur.runId}`, {
        passRatePp: Math.round((cur.passRate - prev.passRate) * 1000) / 10,
        avgScorePp: Math.round((cur.avgScore - prev.avgScore) * 1000) / 10,
      });
    }
  }
  return deltas;
}

function EvalsView({ evals }: { evals: readonly EvalScorecard[] }) {
  useMessageLanguage();
  const format = useFormat();
  const deltas = useMemo(() => evalBaselineDeltas(evals), [evals]);
  if (!evals.length) return <EmptyState title={say('noEvals')} description={say('noEvalsDetail')} />;
  return (
    <Card title={say('evalsTitle')}>
      <div className="console-scroll">
        <table className="console-table">
          <caption className="console-sr">{say('evalsTitle')}</caption>
          <thead>
            <tr>
              <th scope="col">{say('colSuite')}</th>
              <th scope="col" className="console-wide">
                {say('colEvalRun')}
              </th>
              <th scope="col">{say('colWhen')}</th>
              <th scope="col" className="console-num">
                {say('colPassRate')}
              </th>
              <th scope="col" className="console-num">
                {say('colPassedTotal')}
              </th>
              <th scope="col" className="console-num">
                {say('colAvgScore')}
              </th>
              <th scope="col">{say('colDelta')}</th>
              <th scope="col">{say('colResult')}</th>
            </tr>
          </thead>
          <tbody>
            {evals.map((card) => {
              const key = `${card.suite}:${card.runId}`;
              const diff = deltas.get(key);
              const deltaTone: ToneName = !diff || diff.passRatePp === 0 ? 'neutral' : diff.passRatePp > 0 ? 'good' : 'critical';
              return (
                <tr key={key}>
                  <td>
                    <span className="console-strong">{card.suite}</span>
                    {card.agentId && (
                      <span className="console-work-source">
                        <code className="console-code">{card.agentId}</code>
                      </span>
                    )}
                  </td>
                  <td className="console-wide">
                    <code className="console-code">{card.runId}</code>
                  </td>
                  <td>
                    <When at={card.timestamp} />
                  </td>
                  <td className="console-num">{format.percent(card.passRate * 100)}</td>
                  <td className="console-num">{say('passedRatio', { passed: card.passed, total: card.total })}</td>
                  <td className="console-num">{format.percent(card.avgScore * 100)}</td>
                  <td>
                    {diff ? (
                      <Badge tone={deltaTone} pill>
                        {say('evalDeltaPp', {
                          sign: diff.passRatePp > 0 ? '+' : '',
                          pp: diff.passRatePp.toFixed(1),
                        })}
                      </Badge>
                    ) : (
                      <span className="console-faint">{say('evalBaseline')}</span>
                    )}
                  </td>
                  <td>
                    <Badge tone={card.regression ? 'critical' : 'good'} dot pill>
                      {card.regression ? say('evalRegression') : say('evalPass')}
                    </Badge>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
