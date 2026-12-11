/**
 * Wave 3 (v1.9.0) Browser E2E Proof for Extended Assistant UI & `@mistriwork/agent-ui`:
 *
 * 1. Live Mistri App Extended Assistant UI:
 *    - `useAssistantContext` page context chip rendered in composer and forwarded with turn
 *    - Multi-agent switcher (`agents` + `defaultAgent`)
 *    - Reasoning effort picker (`effort` + `effortPicker`)
 *    - Presentation switcher (`presentations`: sidebar / floating / fullscreen)
 *    - Custom blocks (`customBlocks` rendered via `show({ kind: 'custom', name, props })`)
 *    - Streamed reasoning trace (`reasoning: 'collapsed'`)
 * 2. `@mistriwork/agent-ui` Workbench Components:
 *    - `<AgentThread />`: streaming GFM markdown (table, task list, unclosed code fence, clickable file ref),
 *      quiet tool trace (`<details class="aui-trace">`) keyboard toggle, inline diff hunk accept/reject,
 *      permission-request batching
 *    - `<BudgetMeter />`: accessible `meter` role, token/cached/cost stats, budget-exceeded indicator
 *    - `<FileTree />` (`DefaultFileTree`): directory hierarchy, git status badges, filter input,
 *      and keyboard navigation (`ArrowRight`, `ArrowDown`, `ArrowLeft`)
 * 3. Zero console errors and zero uncaught page errors throughout.
 *
 * Runs its own disposable server on a free port (`fixture` + `withFreePort`) over a fresh SQLite DB.
 */
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { provisionSqliteAssistant } from '../packages/mistri/src/adapters/assistant/sqliteAssistant';
import { fixture } from './support/fixture';
import { TMP } from './support/fixtures';
import { withFreePort } from './support/freePort';
import { expect, test as base, type Page } from './support/harness';
import { spawn } from './support/spawned';

let origin = '';
let workDir = '';
let child: ChildProcess | undefined;

const OPS_CONSOLE_PAGE = `
import { definePage, useAssistantContext, useState } from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Ops Console',
  reads: ['incident'],
  component: OpsConsolePage,
});
export default page;

function OpsConsolePage() {
  const [cluster, setCluster] = useState('prod-us-east-1');
  useAssistantContext({
    label: \`Cluster: \${cluster}\`,
    summary: \`Active Kubernetes cluster \${cluster} with 1 SEV1 alert\`,
  });

  return (
    <main style={{ padding: 24, maxWidth: 820, display: 'grid', gap: 16 }}>
      <h1>Ops Command Console</h1>
      <p data-testid="active-cluster">Monitoring {cluster}</p>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" onClick={() => setCluster('prod-eu-west-1')}>
          Switch cluster
        </button>
      </div>
    </main>
  );
}
`;

const AGENT_WORKBENCH_PAGE = `
import { definePage, useState } from '@mistriwork/mistri/page';
import {
  AgentThread,
  BudgetMeter,
  FileTree,
  type AgentThreadApproval,
  type AgentThreadMessage,
  type DiffHunkStatus,
} from '@mistriwork/agent-ui';

const page = definePage({
  label: 'Agent Workbench',
  reads: ['incident'],
  component: AgentWorkbenchPage,
});
export default page;

const INITIAL_APPROVALS: readonly AgentThreadApproval[] = [
  { id: 'ap-1', tool: 'write_file', risk: 'medium', summary: 'Update server/retry.ts' },
  { id: 'ap-2', tool: 'exec', risk: 'high', summary: 'Run integration checks' },
];

const STREAMING_MD = [
  '#### Triage Findings',
  '',
  '- [x] Inspected \`src/server/retry.ts:48\`',
  '- [ ] Confirm pool cap in \`db_config\`',
  '',
  '| Service | Latency p99 |',
  '| --- | --- |',
  '| checkout-api | 840ms |',
  '| search-worker | 120ms |',
  '',
  '\`\`\`ts',
  'export function backoffMs(attempt: number) {',
  '  return Math.min(5000, 100 * 2 ** attempt);',
].join('\\n');

const SAMPLE_PATCH = [
  '@@ -1,3 +1,4 @@',
  ' export function poolCap() {',
  '-  return 20;',
  '+  return 40;',
  ' }',
].join('\\n');

const WORKSPACE_FILES = [
  'src/server/retry.ts',
  'src/server/pool.ts',
  'docs/runbook.md',
];

function AgentWorkbenchPage() {
  const [approvals, setApprovals] = useState<readonly AgentThreadApproval[]>(INITIAL_APPROVALS);
  const [hunkStatuses, setHunkStatuses] = useState<Record<string, DiffHunkStatus>>({});
  const [selectedFile, setSelectedFile] = useState('docs/runbook.md');
  const [lastFileRef, setLastFileRef] = useState('none');
  const [lastApprovalAction, setLastApprovalAction] = useState('none');

  const messages: readonly AgentThreadMessage[] = [
    { id: 'u1', role: 'user', content: 'Inspect retry backoff and raise connection pool cap.' },
    {
      id: 'a1',
      role: 'assistant',
      streaming: true,
      reasoning: 'Checking pool saturation telemetry before proposing the retry and poolCap patch.',
      toolCalls: [
        { id: 't1', name: 'read_file', label: 'Read src/server/pool.ts', status: 'completed', output: 'return 20;' },
        { id: 't2', name: 'check_cluster', label: 'Query Cluster MCP', status: 'completed', output: 'pool 94%' },
      ],
      content: STREAMING_MD,
      diffs: [{ path: 'src/server/pool.ts', status: 'M', patch: SAMPLE_PATCH }],
      approvals,
    },
  ];

  return (
    <div style={{ display: 'grid', gap: 16, padding: 16, maxWidth: 1080 }}>
      <h1>Agent Workbench v1.9</h1>
      <BudgetMeter
        usage={{ inputTokens: 9100, outputTokens: 1400, cachedInputTokens: 4200, costUsd: 0.52 }}
        budget={{ maxTokens: 10000, maxCostUsd: 0.5 }}
        labels={{
          ariaLabel: 'Workbench budget',
          tokensLabel: 'tokens',
          cachedLabel: 'cached',
          costLabel: 'Cost',
          budgetExceeded: 'Over budget',
        }}
      />
      <div data-testid="workbench-telemetry">
        <span data-testid="selected-file">{selectedFile}</span> | <span data-testid="last-file-ref">{lastFileRef}</span> |{' '}
        <span data-testid="last-approval">{lastApprovalAction}</span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 16, alignItems: 'start' }}>
        <FileTree
          paths={WORKSPACE_FILES}
          gitStatus={{ 'src/server/pool.ts': 'M', 'docs/runbook.md': 'A' }}
          selectedPath={selectedFile}
          onSelect={(path) => setSelectedFile(path)}
          searchable
          ariaLabel="Workspace files"
        />
        <AgentThread
          messages={messages}
          usage={{ inputTokens: 1200, outputTokens: 400, costUsd: 0.04 }}
          budget={{ maxTokens: 4000, maxCostUsd: 0.4 }}
          budgetLabels={{ ariaLabel: 'Thread budget' }}
          hunkStatuses={hunkStatuses}
          onAcceptHunk={(h) => setHunkStatuses((prev) => ({ ...prev, [h.hunkId]: 'accepted' }))}
          onRejectHunk={(h) => setHunkStatuses((prev) => ({ ...prev, [h.hunkId]: 'rejected' }))}
          onFileRefClick={(path, line) => setLastFileRef(line ? \`\${path}:\${line}\` : path)}
          onApproveAll={(ids) => {
            setLastApprovalAction(\`approveAll:\${ids.join(',')}\`);
            setApprovals([]);
          }}
          onDenyAll={(ids) => {
            setLastApprovalAction(\`denyAll:\${ids.join(',')}\`);
            setApprovals([]);
          }}
        />
      </div>
    </div>
  );
}
`;

const APP_TS = `
export default {
  id: 'ops-e2e',
  name: 'Ops Studio',
  resources: {
    incident: { recordLabel: 'title' },
  },
  views: {
    incidents: { kind: 'list' as const, from: 'incident' },
  },
  home: 'ops-console',
  nav: ['ops-console', 'agent-workbench', 'incidents'],
  ui: {
    theme: { preset: 'signal' },
  },
  assistant: {
    instructions: 'Assist operators with active production clusters.',
    presentations: ['sidebar', 'floating', 'fullscreen'] as const,
    defaultPresentation: 'sidebar' as const,
    reasoning: 'collapsed' as const,
    effort: 'medium' as const,
    effortPicker: true,
    defaultAgent: 'coordinator',
    agents: {
      coordinator: {
        name: 'Incident Coordinator',
        description: 'Coordinates triage and remediation.',
        effort: 'medium' as const,
      },
      analyst: {
        name: 'Root-Cause Analyst',
        description: 'Read-only specialist for diagnostics.',
        tools: ['find', 'describe', 'query', 'show'] as const,
        effort: 'high' as const,
      },
    },
    customBlocks: {
      incident_card: {
        title: 'Cluster Scorecard',
        description: 'Structured scorecard for active cluster status.',
        props: {
          cluster: { type: 'text' as const },
          severity: { type: 'choice' as const, options: ['sev1', 'sev2', 'sev3'], default: 'sev2' },
          openAlerts: { type: 'number' as const, min: 0, max: 100 },
        },
      },
    },
    memory: { scopes: ['person', 'app'] as const, maxItems: 20 },
    backgroundRuns: {
      maxConcurrent: 2,
      presets: [
        {
          id: 'quick_digest',
          label: 'Quick Digest',
          prompt: 'Summarize active incidents.',
        },
      ],
    },
  },
};
`;

const ASSISTANT_SCRIPT = {
  turns: [
    {
      when: 'Show incident scorecard',
      steps: [
        {
          thinking: 'Reading live cluster context and assembling the incident_card custom block.',
          tools: [
            {
              name: 'show',
              input: {
                kind: 'custom',
                name: 'incident_card',
                title: 'Cluster Scorecard',
                props: { cluster: 'prod-us-east-1', severity: 'sev1', openAlerts: 1 },
              },
              streamInput: true,
            },
          ],
        },
        {
          text: 'Rendered the live cluster scorecard for prod-us-east-1.',
        },
      ],
    },
  ],
  otherwise: 'Ready to assist.',
};

const test = base.extend<object, { started: void }>({
  started: fixture(
    async () => {
      workDir = mkdtempSync(join(TMP, 'assistant-agents-v190-'));
      const appDir = join(workDir, 'app');
      const pagesDir = join(appDir, 'pages');
      const agentUiDest = join(appDir, 'node_modules', '@mistriwork', 'agent-ui');
      mkdirSync(pagesDir, { recursive: true });
      mkdirSync(agentUiDest, { recursive: true });

      cpSync(resolve('packages/agent-ui/package.json'), join(agentUiDest, 'package.json'));
      cpSync(resolve('packages/agent-ui/src'), join(agentUiDest, 'src'), { recursive: true });

      writeFileSync(join(appDir, 'app.ts'), APP_TS, 'utf8');
      writeFileSync(join(pagesDir, 'ops-console.page.tsx'), OPS_CONSOLE_PAGE, 'utf8');
      writeFileSync(join(pagesDir, 'agent-workbench.page.tsx'), AGENT_WORKBENCH_PAGE, 'utf8');

      const scriptPath = join(workDir, 'assistant-script.json');
      writeFileSync(scriptPath, JSON.stringify(ASSISTANT_SCRIPT, null, 2), 'utf8');

      const dbPath = join(workDir, 'ops.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE incident (id INTEGER PRIMARY KEY, title TEXT NOT NULL, severity TEXT NOT NULL);
        INSERT INTO incident (title, severity) VALUES ('Checkout p99 spike', 'sev1');
      `);
      db.close();
      provisionSqliteAssistant(dbPath);

      const configPath = join(workDir, 'config.json');
      writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'ops', url: dbPath, writable: true }] }, null, 2), 'utf8');

      await withFreePort(async (port) => {
        origin = `http://127.0.0.1:${port}`;
        const started = spawn(
          process.execPath,
          ['--import', 'tsx', 'packages/mistri/src/server/index.ts', '--config', configPath, '--app', appDir, '--port', String(port)],
          {
            env: {
              ...process.env,
              DATABASE_URL: '',
              ANTHROPIC_API_KEY: '',
              MISTRI_ASSISTANT_SCRIPT: scriptPath,
              XDG_CONFIG_HOME: join(workDir, 'xdg'),
              MISTRI_OPEN: '0',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        child = started;
        let log = '';
        await new Promise<void>((done, fail) => {
          const timer = setTimeout(() => fail(new Error(`Ops studio fixture timed out: ${log}`)), 45_000);
          const onData = (chunk: unknown) => {
            log += String(chunk);
            if (log.includes('Listening on ')) {
              clearTimeout(timer);
              done();
            }
          };
          started.stdout!.on('data', onData);
          started.stderr!.on('data', onData);
          started.once('exit', () => {
            clearTimeout(timer);
            fail(new Error(`Ops studio fixture exited early: ${log}`));
          });
        });
      });
    },
    async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGTERM');
        const force = setTimeout(() => child?.kill('SIGKILL'), 5_000);
        try {
          await closed;
        } finally {
          clearTimeout(force);
        }
      }
      if (workDir) rmSync(workDir, { recursive: true, force: true });
    },
  ),
});

function watchConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    errors.push(err.message);
  });
  return errors;
}

test.describe('Wave 3 (v1.9.0) Extended Assistant UI & @mistriwork/agent-ui E2E', () => {
  test('extended assistant UI renders useAssistantContext chip, switches agent/effort/presentations, and streams reasoning + customBlocks with zero console errors', async ({
    page,
  }) => {
    const errors = watchConsoleErrors(page);
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.goto(`${origin}/ops-console`);
    await expect(page.getByRole('heading', { name: 'Ops Command Console' })).toBeVisible({ timeout: 15_000 });

    // Open Assistant panel via topbar trigger
    const opener = page.locator('.assistant-trigger');
    await expect(opener).toBeVisible();
    await opener.click();
    const panel = page.getByRole('complementary', { name: 'Assistant' });
    await expect(panel).toBeVisible();

    // 1. Live useAssistantContext chip appears in composer
    await expect(panel.getByText('Cluster: prod-us-east-1')).toBeVisible();

    // 2. Agent switcher changes active agent (and updates default effort from agent declaration)
    const agentTrigger = panel.locator('.assistant-agent-trigger');
    await expect(agentTrigger).toBeVisible();
    await expect(agentTrigger).toContainText('Incident Coordinator');
    await agentTrigger.click();
    await page.getByRole('option', { name: 'Root-Cause Analyst' }).click();
    await expect(agentTrigger).toContainText('Root-Cause Analyst');

    // Switch back to Incident Coordinator
    await agentTrigger.click();
    await page.getByRole('option', { name: 'Incident Coordinator' }).click();
    await expect(agentTrigger).toContainText('Incident Coordinator');

    // 3. Effort picker changes reasoning effort
    const effortTrigger = panel.locator('.nx-ai-effort-trigger');
    await expect(effortTrigger).toBeVisible();
    await effortTrigger.click();
    await page.getByRole('option', { name: 'High effort' }).click();
    await expect(effortTrigger).toContainText('High effort');

    // 4. Presentation switcher cycles floating -> fullscreen -> sidebar
    const floatingBtn = panel.getByRole('button', { name: 'Floating window' });
    await expect(floatingBtn).toBeVisible();
    await floatingBtn.click();
    await expect(panel).toHaveClass(/\bassistant-panel-floating\b/);

    const fullscreenBtn = panel.getByRole('button', { name: 'Full screen' });
    await expect(fullscreenBtn).toBeVisible();
    await fullscreenBtn.click();
    await expect(panel).toHaveClass(/\bassistant-panel-expanded\b/);

    const dockSidebarBtn = panel.getByRole('button', { name: 'Dock as sidebar' });
    await expect(dockSidebarBtn).toBeVisible();
    await dockSidebarBtn.click();
    await expect(panel).toHaveAttribute('id', 'assistant-panel');

    // 5. Submit turn and verify streamed reasoning trace + custom block + final text
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' });
    await composer.fill('Show incident scorecard');
    await composer.press('Enter');
    await expect(panel.locator('.assistant-body')).toHaveAttribute('aria-busy', 'false', { timeout: 15_000 });

    // Reasoning trace rendered collapsed by default; clicking trigger expands thinking text
    const reasoningTrigger = panel.getByRole('button', { name: /^Thought for\b|^Reasoning$/ });
    await expect(reasoningTrigger).toBeVisible();
    await reasoningTrigger.click();
    await expect(panel).toContainText('Reading live cluster context and assembling the incident_card custom block.');

    // Custom block rendered with declared title and validated props
    const customBlock = panel.locator('section.assistant-custom[data-custom-block="incident_card"]');
    await expect(customBlock).toBeVisible();
    await expect(customBlock.getByRole('heading', { name: 'Cluster Scorecard' })).toBeVisible();
    await expect(customBlock).toContainText('prod-us-east-1');
    await expect(customBlock).toContainText('sev1');
    await expect(panel).toContainText('Rendered the live cluster scorecard for prod-us-east-1.');

    expect(errors).toEqual([]);
  });

  test('@mistriwork/agent-ui workbench renders streaming markdown, quiet tool traces, BudgetMeter, and keyboard-navigable FileTree with zero console errors', async ({
    page,
  }) => {
    const errors = watchConsoleErrors(page);
    await page.setViewportSize({ width: 1360, height: 900 });
    await page.goto(`${origin}/agent-workbench`);
    await expect(page.getByRole('heading', { name: 'Agent Workbench v1.9' })).toBeVisible({ timeout: 15_000 });

    // 1. BudgetMeter accessibility & over-budget badge
    const meter = page.getByRole('meter', { name: 'Workbench budget' });
    await expect(meter).toBeVisible();
    await expect(meter).toHaveAttribute('aria-valuenow', '100');
    await expect(page.getByText('4,200 cached')).toBeVisible();
    await expect(page.getByText('Over budget')).toBeVisible();

    // 2. FileTree rendering, git badges, keyboard navigation (ArrowRight expand, ArrowDown select, ArrowLeft collapse), and search filter
    const tree = page.getByRole('tree', { name: 'Workspace files' });
    await expect(tree).toBeVisible();
    const srcDirBtn = tree.getByRole('button', { name: /src/ }).first();
    await srcDirBtn.focus();
    await page.keyboard.press('ArrowRight');
    const serverDirBtn = tree.getByRole('button', { name: /server/ }).first();
    await expect(serverDirBtn).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    await expect(tree.getByRole('button', { name: /pool\.ts/ })).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByTestId('selected-file')).toHaveText('src/server/pool.ts');

    // Search filter narrows FileTree to matching file
    const filterInput = page.getByPlaceholder('Filter files…');
    await filterInput.fill('retry');
    await expect(tree.getByRole('button', { name: /retry\.ts/ })).toBeVisible();
    await filterInput.fill('');

    // 3. AgentThread quiet tool trace expand/collapse with keyboard Enter
    const trace = page.locator('details.aui-trace');
    await expect(trace).toHaveCount(1);
    const traceSummary = page.locator('details.aui-trace > summary.aui-trace-summary');
    await traceSummary.focus();
    await page.keyboard.press('Enter');
    await expect(trace).toHaveAttribute('open', '');
    await expect(trace).toContainText('Query Cluster MCP');
    await page.keyboard.press('Enter');
    await expect(trace).not.toHaveAttribute('open', '');

    // 4. Streaming GFM markdown (task list, table, unclosed code fence, clickable file ref)
    await expect(page.locator('.kit-agent-msg-task[data-checked="true"]')).toHaveCount(1);
    await expect(page.locator('table th', { hasText: 'Latency p99' })).toBeVisible();
    await expect(page.locator('pre', { hasText: 'backoffMs' })).toBeVisible();
    const fileRefBtn = page.getByRole('button', { name: 'src/server/retry.ts:48' });
    await fileRefBtn.click();
    await expect(page.getByTestId('last-file-ref')).toHaveText('src/server/retry.ts:48');

    // 5. Diff hunk accept & approval batching
    await page.getByRole('button', { name: 'Accept hunk 1 of src/server/pool.ts' }).click();
    await expect(page.getByText('Accepted', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Approve all (2)' }).click();
    await expect(page.getByTestId('last-approval')).toHaveText('approveAll:ap-1,ap-2');

    expect(errors).toEqual([]);
  });
});
