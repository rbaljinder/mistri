/**
 * Transactional business command for the Agent Workbench sample App.
 * Exposed automatically as an MCP tool on `/api/apps/workbench/v1/$mcp`.
 */
import { defineCommand, defineCommands, defineSource, int, refuse, shape, text } from '@mistriwork/mistri/commands';

interface WorkbenchRows {
  workspace: {
    id: number;
    version: number;
    name: string;
    branch: string;
    status: string;
    run_count: number;
    last_summary: string | null;
  };
}

const workbench = defineSource<WorkbenchRows>('workbench');

export const logRun = defineCommand({
  source: workbench,
  target: 'workspace',
  input: {
    summary: { type: 'text', label: 'Summary', min: 1, max: 300 },
    status: { type: 'text', label: 'Status', min: 1, max: 32 },
  },
  output: shape({
    workspace: text({ max: 120 }),
    runCount: int(),
    status: text({ max: 32 }),
  }),
  async handle({ db, record }, input) {
    if (!['ready', 'running', 'blocked'].includes(input.status)) {
      refuse(`Unsupported status "${input.status}". Use ready, running, or blocked.`);
    }
    const nextCount = Number(record.run_count) + 1;
    await db.workspace.update(record, {
      status: input.status,
      run_count: nextCount,
      last_summary: input.summary,
    });
    return {
      workspace: record.name,
      runCount: nextCount,
      status: input.status,
    };
  },
});

export default defineCommands({ logRun });
