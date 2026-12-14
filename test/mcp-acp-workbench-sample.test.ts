/**
 * End-to-end test running the complete 5-phase MCP + ACP Agent Workbench sample
 * against real SQLite, a real Mistri HTTP `/$mcp` server, native agents with
 * PermissionBroker suspend/resume, a real spawned ACP worker subprocess, and
 * the real `mistri acp` CLI subprocess.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWorkbenchSample } from '../examples/mcp-acp-workbench/demo.js';

test(
  'MCP + ACP Agent Workbench sample runs end-to-end across live /$mcp, PermissionBroker, and spawned ACP subprocesses',
  { timeout: 120_000 },
  async () => {
    const report = await runWorkbenchSample();

    // Phase 2: Live App MCP 2026-07-28 discovery (tools, resources, prompts).
    assert.equal(report.mcpProtocolVersion, '2026-07-28');
    assert.ok(
      report.mcpToolNames.some((n) => /list_.*workspace/i.test(n)),
      `Expected workspace list tool, got ${report.mcpToolNames.join(', ')}`,
    );
    assert.ok(
      report.mcpToolNames.some((n) => /log_?run/i.test(n)),
      `Expected logRun command tool, got ${report.mcpToolNames.join(', ')}`,
    );
    assert.ok(
      report.mcpResourceUris.some((u) => u.startsWith('mistri://workbench/')),
      `Expected mistri:// resource URI`,
    );
    assert.ok(report.mcpPromptNames.length > 0, 'Expected at least one MCP prompt');

    // Phase 3: Native agent bridged to /$mcp suspended on mutating command and committed to SQLite on approval.
    assert.equal(report.nativePendingApprovals, 1);
    assert.equal(report.sqliteRunCountAfterNative, 1);
    assert.equal(report.sqliteSummaryAfterNative, 'Verified live MCP + PermissionBroker approval flow');

    // Phase 4: Spawned ACP worker respected plan mode, mode switch, persistent allow_always, diffs, and multi-turn memory.
    assert.equal(report.acpPlanModeBlockedWrite, true);
    assert.equal(report.acpPermissionPromptCount, 1, 'allow_always on Turn 2 must prevent a second permission prompt on Turn 3');
    assert.equal(report.acpDiffCount, 2, 'Host must capture inline diffs for both fs/write_text_file edits');
    assert.match(report.workspaceNotesContent, /Status: updated/);
    assert.match(report.workspaceNotesContent, /PriorUserTurns: 2/);
    assert.match(report.acpTurn3Text, /2 prior user turns remembered/);

    // Phase 5: Real `mistri acp` CLI subprocess answered /docs and /check over stdio.
    assert.match(report.mistriAcpDocsText, /Available topics:.*builtins/);
    assert.match(report.mistriAcpPlanText, /mistri docs sign-in/);
    assert.match(report.mistriAcpAuthText, /# Sign-in\n/);
    assert.ok(report.mistriAcpCheckText.length > 0, 'Expected non-empty /check output from mistri acp');
  },
);
