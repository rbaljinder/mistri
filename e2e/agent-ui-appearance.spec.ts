/**
 * Browser & accessibility E2E coverage for:
 * 1. Bare-layout custom pages (`layout: 'bare'`) rendering `<ThemeToggleButton />`,
 *    `<AppearanceMenu />`, and `<AppearanceSection />` (`useLookControls`) from
 *    `@mistriwork/mistri/page`: light/dark toggling, `data-theme`, `<meta name="theme-color">`,
 *    `mistri:theme-change` (`THEME_CHANGE_EVENT`), persistence across reload, look/palette/density
 *    updates, keyboard navigation (`Tab`, `Enter`, `Escape`), and ARIA attributes.
 * 2. `@mistriwork/agent-ui` `<AgentThread />` (default `traceStyle="quiet"`) and `<BudgetMeter />`:
 *    streaming GFM markdown (unclosed code fence, task lists, GFM table, clickable file ref via
 *    `onFileRefClick`), quiet trace `<details class="aui-trace">` expand/collapse, inline diff-hunk
 *    accept/reject, permission-request batching (`onApproveAll` / `onDenyAll`), and keyboard
 *    accessibility.
 *
 * Starts its own disposable server over a fresh SQLite database (`fixture` + `withFreePort`) so it
 * runs in the parallel `owned` lane without touching any shared server.
 */
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './support/fixture';
import { TMP } from './support/fixtures';
import { withFreePort } from './support/freePort';
import { expect, test as base } from './support/harness';
import { spawn } from './support/spawned';

let origin = '';
let workDir = '';
let child: ChildProcess | undefined;

const BARE_APPEARANCE_PAGE = `
import {
  AppearanceMenu,
  AppearanceSection,
  ThemeToggleButton,
  definePage,
  useEffect,
  useLookControls,
  useState,
} from '@mistriwork/mistri/page';

const page = definePage({
  label: 'Appearance Lab',
  layout: 'bare',
  reads: ['note'],
  component: BareAppearanceLab,
});
export default page;

function BareAppearanceLab() {
  const controls = useLookControls();
  const [themeEvents, setThemeEvents] = useState(0);
  const [compactPressed, setCompactPressed] = useState(false);

  useEffect(() => {
    const onChange = () => {
      setThemeEvents((n) => n + 1);
      const win = window as unknown as { __themeChangeCount?: number };
      win.__themeChangeCount = (win.__themeChangeCount ?? 0) + 1;
    };
    window.addEventListener('mistri:theme-change', onChange);
    return () => window.removeEventListener('mistri:theme-change', onChange);
  }, []);

  return (
    <main style={{ padding: 24, maxWidth: 760, margin: '0 auto', display: 'grid', gap: 16 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <h1>Bare Appearance Studio</h1>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ThemeToggleButton showLabel />
          <AppearanceMenu label="Appearance" />
          <button
            type="button"
            aria-pressed={compactPressed ? 'true' : 'false'}
            onClick={() => {
              const next = !compactPressed;
              setCompactPressed(next);
              controls.setDensity(next ? 'compact' : 'comfortable');
            }}
          >
            Quick compact
          </button>
        </div>
      </header>

      <p data-testid="look-state">
        {controls.mode}|{controls.resolvedMode}|{controls.preset}|{controls.palette}|{controls.density}|
        {String(controls.presetsOffered)}
      </p>
      <p data-testid="theme-event-count">{String(themeEvents)}</p>

      <section aria-label="Appearance settings">
        <AppearanceSection />
      </section>
    </main>
  );
}
`;

const AGENT_WORKBENCH_PAGE = `
import { definePage, useState } from '@mistriwork/mistri/page';
import '@mistriwork/agent-ui/agentIde.css';
import '@mistriwork/agent-ui/workbench.css';
import {
  AgentThread,
  BudgetMeter,
  type AgentThreadApproval,
  type AgentThreadMessage,
  type DiffHunkStatus,
} from '@mistriwork/agent-ui';

const page = definePage({
  label: 'Agent Workbench',
  reads: ['note'],
  component: AgentWorkbenchDemo,
});
export default page;

const INITIAL_APPROVALS: readonly AgentThreadApproval[] = [
  { id: 'call-1', tool: 'write_file', risk: 'medium', summary: 'Write src/billing.ts' },
  { id: 'call-2', tool: 'run_sql', risk: 'high', summary: 'Apply billing migration' },
];

const STREAMING_MD = [
  '#### Refactor Summary',
  '',
  '- [x] Updated \`server/worktree.ts:142\`',
  '- [ ] Verify \`plain_token\` formatting',
  '',
  '| Metric | Target |',
  '| --- | --- |',
  '| Rounding | Half-up cents |',
  '| Currency | USD |',
  '',
  '\`\`\`ts',
  'export function roundCents(amount: number) {',
  '  return Math.round(amount * 100) / 100;',
].join('\\n');

const SAMPLE_PATCH = [
  '@@ -1,3 +1,4 @@',
  ' export function tax(amount: number) {',
  '-  return amount * 0.1;',
  '+  return Math.round(amount * 0.1 * 100) / 100;',
  ' }',
  '@@ -10,2 +11,3 @@',
  ' export function currency() {',
  '+  return "USD";',
  ' }',
].join('\\n');

function AgentWorkbenchDemo() {
  const [approvals, setApprovals] = useState<readonly AgentThreadApproval[]>(INITIAL_APPROVALS);
  const [hunkStatuses, setHunkStatuses] = useState<Record<string, DiffHunkStatus>>({});
  const [lastFileRef, setLastFileRef] = useState('none');
  const [lastBatch, setLastBatch] = useState('none');
  const [stopCount, setStopCount] = useState(0);

  const messages: readonly AgentThreadMessage[] = [
    {
      id: 'u1',
      role: 'user',
      content: 'Refactor billing tax rounding and verify currency helper.',
    },
    {
      id: 'a1',
      role: 'assistant',
      streaming: true,
      reasoning: 'Inspecting src/billing.ts and checking floating-point precision before patching.',
      toolCalls: [
        { id: 't1', name: 'read_file', label: 'Read src/billing.ts', status: 'completed', output: 'export function tax(amount: number) {}' },
        { id: 't2', name: 'run_tests', label: 'Run unit tests', status: 'completed', output: '12 passed' },
      ],
      content: STREAMING_MD,
      diffs: [{ path: 'src/billing.ts', status: 'M', patch: SAMPLE_PATCH }],
      approvals,
    },
  ];

  return (
    <div style={{ display: 'grid', gap: 16, padding: 16, maxWidth: 920 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <h1>Agent UI Workbench</h1>
        <button type="button" onClick={() => setApprovals(INITIAL_APPROVALS)}>
          Reset approvals
        </button>
      </div>

      <BudgetMeter
        usage={{ inputTokens: 8200, outputTokens: 2300, cachedInputTokens: 3500, costUsd: 0.48 }}
        budget={{ maxTokens: 10000, maxCostUsd: 0.45 }}
        labels={{
          ariaLabel: 'Standalone session budget',
          tokensLabel: 'tokens',
          cachedLabel: 'cached',
          costLabel: 'Cost',
          budgetExceeded: 'Over budget',
        }}
      />

      <div data-testid="agent-telemetry">
        <span data-testid="last-file-ref">{lastFileRef}</span> | <span data-testid="last-batch">{lastBatch}</span> |{' '}
        <span data-testid="stop-count">{String(stopCount)}</span>
      </div>

      <AgentThread
        messages={messages}
        usage={{ inputTokens: 1500, outputTokens: 500, costUsd: 0.05 }}
        budget={{ maxTokens: 4000, maxCostUsd: 0.5 }}
        budgetLabels={{ ariaLabel: 'Thread budget' }}
        hunkStatuses={hunkStatuses}
        onAcceptHunk={(h) => setHunkStatuses((prev) => ({ ...prev, [h.hunkId]: 'accepted' }))}
        onRejectHunk={(h) => setHunkStatuses((prev) => ({ ...prev, [h.hunkId]: 'rejected' }))}
        onFileRefClick={(path, line) => setLastFileRef(line ? \`\${path}:\${line}\` : path)}
        onApprove={(id) => {
          setLastBatch(\`approve:\${id}\`);
          setApprovals((prev) => prev.filter((a) => a.id !== id));
        }}
        onDeny={(id) => {
          setLastBatch(\`deny:\${id}\`);
          setApprovals((prev) => prev.filter((a) => a.id !== id));
        }}
        onApproveAll={(ids) => {
          setLastBatch(\`approveAll:\${ids.join(',')}\`);
          setApprovals([]);
        }}
        onDenyAll={(ids) => {
          setLastBatch(\`denyAll:\${ids.join(',')}\`);
          setApprovals([]);
        }}
        onStop={() => setStopCount((n) => n + 1)}
      />
    </div>
  );
}
`;

const APP_TS = `
export default {
  name: 'Agent Studio',
  resources: {
    note: {},
  },
  views: {
    notes: { kind: 'list' as const, from: 'note' },
  },
  home: 'appearance',
  nav: ['appearance', 'agent-workbench', 'notes'],
  ui: {
    theme: { preset: 'lumen' },
  },
};
`;

const test = base.extend<object, { started: void }>({
  started: fixture(
    async () => {
      workDir = mkdtempSync(join(TMP, 'agent-ui-appearance-'));
      const appDir = join(workDir, 'app');
      const pagesDir = join(appDir, 'pages');
      const agentUiDest = join(appDir, 'node_modules', '@mistriwork', 'agent-ui');
      mkdirSync(pagesDir, { recursive: true });
      mkdirSync(agentUiDest, { recursive: true });

      // Stage @mistriwork/agent-ui as a real directory inside the fixture's node_modules
      // (matching installed consumers and avoiding workspace-symlink realpath refusal).
      cpSync(resolve('packages/agent-ui/package.json'), join(agentUiDest, 'package.json'));
      cpSync(resolve('packages/agent-ui/src'), join(agentUiDest, 'src'), { recursive: true });

      writeFileSync(join(appDir, 'app.ts'), APP_TS, 'utf8');
      writeFileSync(join(pagesDir, 'appearance.page.tsx'), BARE_APPEARANCE_PAGE, 'utf8');
      writeFileSync(join(pagesDir, 'agent-workbench.page.tsx'), AGENT_WORKBENCH_PAGE, 'utf8');

      const dbPath = join(workDir, 'studio.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE note (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
        INSERT INTO note (title) VALUES ('Welcome');
      `);
      db.close();

      const configPath = join(workDir, 'config.json');
      writeFileSync(configPath, JSON.stringify({ connections: [{ name: 'studio', url: dbPath }] }, null, 2), 'utf8');

      await withFreePort(async (port) => {
        origin = `http://127.0.0.1:${port}`;
        const started = spawn(
          process.execPath,
          ['--import', 'tsx', 'packages/mistri/src/server/index.ts', '--config', configPath, '--app', appDir, '--port', String(port)],
          {
            env: { ...process.env, DATABASE_URL: '', XDG_CONFIG_HOME: join(workDir, 'xdg'), MISTRI_OPEN: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        child = started;
        let log = '';
        await new Promise<void>((done, fail) => {
          const timer = setTimeout(() => fail(new Error(`Agent studio fixture timed out: ${log}`)), 45_000);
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
            fail(new Error(`Agent studio fixture exited early: ${log}`));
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

test.describe('Bare-layout appearance controls & @mistriwork/agent-ui browser E2E', () => {
  test('bare-layout ThemeToggleButton cycles light/dark, updates data-theme & theme-color meta, emits mistri:theme-change, and persists across reload', async ({
    page,
  }) => {
    await page.goto(`${origin}/appearance`);
    await expect(page.getByRole('heading', { name: 'Bare Appearance Studio' })).toBeVisible();
    // Bare layout hides the default shell chrome.
    await expect(page.locator('body')).toHaveClass(/\bpage-bare\b/);

    // Verify server-emitted theme-color meta tags exist and attach an un-scoped theme-color meta
    // (which theme.js updates to the active `--ground` token on every theme change).
    expect(await page.locator('meta[name="theme-color"]').count()).toBeGreaterThanOrEqual(1);
    await page.evaluate(() => {
      if (!document.querySelector('meta[name="theme-color"]:not([media])')) {
        const meta = document.createElement('meta');
        meta.name = 'theme-color';
        meta.content = '#000000';
        document.head.appendChild(meta);
      }
    });
    const metaThemeColor = () =>
      page.evaluate(() => document.querySelector('meta[name="theme-color"]:not([media])')?.getAttribute('content') ?? '');

    const toggleBtn = page.getByRole('button', { name: /Switch to (dark|light) mode/ });
    await expect(toggleBtn).toBeVisible();

    // Toggle to dark mode
    await toggleBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByTestId('theme-event-count')).not.toHaveText('0');
    const darkThemeColor = await metaThemeColor();
    const darkGround = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ground').trim());
    expect(darkThemeColor).not.toBe('#000000');
    expect(darkThemeColor).toMatch(/^#|^rgb/i);
    expect(darkGround).toMatch(/^#|^rgb/i);
    expect(await page.evaluate(() => window.localStorage.getItem('mistri.theme'))).toBe('dark');

    // Reload and verify dark mode persists cleanly
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Bare Appearance Studio' })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible();

    // Keyboard toggle (Enter) switches back to light mode and fires mistri:theme-change
    const backToLight = page.getByRole('button', { name: 'Switch to light mode' });
    await backToLight.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.getByTestId('theme-event-count')).toHaveText('1');
    expect(await page.evaluate(() => window.localStorage.getItem('mistri.theme'))).toBe('light');
  });

  test('AppearanceMenu and AppearanceSection switch look, palette, and density with keyboard & ARIA compliance', async ({ page }) => {
    await page.goto(`${origin}/appearance`);
    await expect(page.getByRole('heading', { name: 'Bare Appearance Studio' })).toBeVisible({ timeout: 15_000 });

    // Quick toggle button exposes aria-pressed and toggles cleanly via keyboard
    const quickCompact = page.getByRole('button', { name: 'Quick compact' });
    await expect(quickCompact).toHaveAttribute('aria-pressed', 'false');
    await quickCompact.focus();
    await page.keyboard.press('Enter');
    await expect(quickCompact).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact');

    // AppearanceMenu popover trigger supports keyboard Enter -> open and Escape -> close with aria-expanded
    const menuTrigger = page.getByRole('button', { name: 'Appearance' });
    await expect(menuTrigger).toHaveAttribute('aria-expanded', 'false');
    await menuTrigger.focus();
    await page.keyboard.press('Enter');
    await expect(menuTrigger).toHaveAttribute('aria-expanded', 'true');

    const popover = page.getByRole('dialog', { name: 'Appearance' });
    await expect(popover).toBeVisible();

    // Switch look preset inside the open AppearanceMenu popover
    const presetDropdown = popover.getByRole('button', { name: /^Look\b/i });
    await expect(presetDropdown).toBeVisible();
    await presetDropdown.click();
    const themeOptions = page.getByRole('option');
    const optionCount = await themeOptions.count();
    expect(optionCount).toBeGreaterThan(1);
    const chosenOption = themeOptions.filter({ hasNotText: /^Lumen$/i }).first();
    const chosenName = (await chosenOption.innerText()).trim();
    await chosenOption.click();

    await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute('data-visual-theme') ?? '')).not.toBe('lumen');
    expect(chosenName.length).toBeGreaterThan(0);

    // If the active look offers >1 palette, switch palette and verify look state & DOM attributes update
    const paletteDropdown = popover.getByRole('button', { name: /^Palette\b/i });
    if ((await paletteDropdown.count()) > 0 && (await paletteDropdown.isVisible())) {
      const beforePalette = await page.getByTestId('look-state').innerText();
      await paletteDropdown.click();
      const unselectedPalette = page.getByRole('option', { selected: false }).first();
      await expect(unselectedPalette).toBeVisible();
      await unselectedPalette.click();
      await expect.poll(() => page.getByTestId('look-state').innerText()).not.toBe(beforePalette);
    }

    // Pressing Escape dismisses AppearanceMenu cleanly
    await page.keyboard.press('Escape');
    await expect(menuTrigger).toHaveAttribute('aria-expanded', 'false');

    // AppearanceSection exposes accessible radiogroups for Color mode and Density
    const appearanceSection = page.getByRole('region', { name: 'Appearance settings' });
    const colorModeGroup = appearanceSection.getByRole('radiogroup', { name: 'Color mode' });
    await expect(colorModeGroup).toBeVisible();
    const darkRadio = colorModeGroup.getByRole('radio', { name: 'Dark' });
    await darkRadio.click();
    await expect(darkRadio).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    const densityGroup = appearanceSection.getByRole('radiogroup', { name: 'Density' });
    const spaciousRadio = densityGroup.getByRole('radio', { name: 'Spacious' });
    await spaciousRadio.click();
    await expect(spaciousRadio).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-density', 'spacious');
  });

  test('@mistriwork/agent-ui AgentThread (quiet trace, streaming GFM, file refs, diff hunks, approval batching) & BudgetMeter work with mouse and keyboard', async ({
    page,
  }) => {
    await page.goto(`${origin}/agent-workbench`);
    await expect(page.getByRole('heading', { name: 'Agent UI Workbench' })).toBeVisible();

    // 1. BudgetMeter accessibility & visual indicators (standalone + thread header)
    const standaloneMeter = page.getByRole('meter', { name: 'Standalone session budget' });
    await expect(standaloneMeter).toBeVisible();
    await expect(standaloneMeter).toHaveAttribute('aria-valuenow', '100');
    await expect(standaloneMeter).toHaveAttribute('aria-valuemin', '0');
    await expect(standaloneMeter).toHaveAttribute('aria-valuemax', '100');
    await expect(page.getByText('3,500 cached')).toBeVisible();
    await expect(page.getByText('Over budget')).toBeVisible();

    const threadMeter = page.getByRole('meter', { name: 'Thread budget' });
    await expect(threadMeter).toBeVisible();
    await expect(threadMeter).toHaveAttribute('aria-valuenow', '50');

    // 2. Default traceStyle="quiet": single <details class="aui-trace"> collapsed by default
    const trace = page.locator('details.aui-trace');
    await expect(trace).toHaveCount(1);
    await expect(trace).not.toHaveAttribute('open', '');

    // Expand and collapse quiet trace via keyboard Enter on <summary class="aui-trace-summary">
    const traceSummary = page.locator('details.aui-trace > summary.aui-trace-summary');
    await traceSummary.focus();
    await page.keyboard.press('Enter');
    await expect(trace).toHaveAttribute('open', '');
    await expect(trace).toContainText('Inspecting src/billing.ts');
    await expect(trace).toContainText('Read src/billing.ts');
    await page.keyboard.press('Enter');
    await expect(trace).not.toHaveAttribute('open', '');

    // 3. Streaming GFM markdown: heading, task lists, table, unclosed code fence, caret, clickable file ref
    await expect(page.locator('.kit-agent-msg-task[data-checked="true"]')).toHaveCount(1);
    await expect(page.locator('.kit-agent-msg-task[data-checked="false"]')).toHaveCount(1);
    await expect(page.locator('table th', { hasText: 'Metric' })).toBeVisible();
    await expect(page.locator('table td', { hasText: 'Half-up cents' })).toBeVisible();
    await expect(page.locator('pre', { hasText: 'roundCents' })).toBeVisible();
    // A permission request pauses this otherwise streaming turn.
    await expect(page.getByText('Awaiting decision', { exact: true })).toBeVisible();
    await expect(page.locator('.aui-streaming-caret')).toHaveCount(0);

    // Clickable file reference button invokes onFileRefClick; plain inline code remains <code>
    const fileRefBtn = page.getByRole('button', { name: 'server/worktree.ts:142' });
    await expect(fileRefBtn).toBeVisible();
    await fileRefBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('last-file-ref')).toHaveText('server/worktree.ts:142');
    await expect(page.locator('code', { hasText: 'plain_token' })).toBeVisible();

    // Inline Stop button during active streaming
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(page.getByTestId('stop-count')).toHaveText('1');

    // 4. Inline diff hunk accept / reject review
    const acceptHunk1 = page.getByRole('button', { name: 'Accept hunk 1 of src/billing.ts' });
    const rejectHunk2 = page.getByRole('button', { name: 'Reject hunk 2 of src/billing.ts' });
    await expect(acceptHunk1).toBeVisible();
    await acceptHunk1.click();
    await rejectHunk2.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Accepted', { exact: true })).toBeVisible();
    await expect(page.getByText('Rejected', { exact: true })).toBeVisible();

    // 5. Permission-request batching: Approve all + reset + keyboard Deny all
    await expect(page.getByText('2 pending permission requests')).toBeVisible();
    await page.getByRole('button', { name: 'Approve all (2)' }).click();
    await expect(page.getByTestId('last-batch')).toHaveText('approveAll:call-1,call-2');
    await expect(page.getByRole('button', { name: /Approve all/ })).toHaveCount(0);

    await expect(page.getByText('Awaiting decision', { exact: true })).toHaveCount(0);
    await expect(page.locator('.aui-streaming-caret')).toBeVisible();

    // Reset approvals and verify keyboard Enter on Deny all (2)
    await page.getByRole('button', { name: 'Reset approvals' }).click();
    const denyAllBtn = page.getByRole('button', { name: 'Deny all (2)' });
    await expect(denyAllBtn).toBeVisible();
    await expect(page.locator('.aui-streaming-caret')).toHaveCount(0);
    await denyAllBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('last-batch')).toHaveText('denyAll:call-1,call-2');
  });
});
