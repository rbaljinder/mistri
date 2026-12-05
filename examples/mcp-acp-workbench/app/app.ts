/**
 * Agent Workbench sample Mistri App.
 *
 * Exposes `workspace` reads and the transactional `logRun` command through
 * Mistri's App API and App MCP (`/$mcp`), using the Signal look.
 */
import { fileURLToPath } from 'node:url';
import { defineApp, listView } from '@mistriwork/mistri/app';

export default defineApp({
  id: 'workbench',
  name: 'Agent Workbench',
  connection: 'workbench',
  auth: {
    store: fileURLToPath(new URL('./auth.db', import.meta.url)),
    roles: {
      operator: {
        label: 'Operator',
        read: true,
        commands: ['logRun'],
      },
    },
  },
  resources: {
    workspace: {
      access: 'write',
      labels: {
        run_count: 'Runs',
      },
      display: {
        status: { tone: { ready: 'good', running: 'info', blocked: 'warn' } },
      },
    },
  },
  views: {
    workspaces: listView('Workspaces', 'workspace', {
      show: ['name', 'branch', 'status', 'run_count', 'last_summary'],
    }),
  },
  nav: ['workspaces'],
  home: 'workspaces',
  ui: {
    theme: { preset: 'signal' },
  },
  assistant: {
    skills: {
      'triage-workspace': {
        label: 'Triage Workspace',
        description: 'Inspect open workspaces, summarize branch status, and propose the next coding task.',
        instructions: 'List workspaces, inspect any blocked branches, and propose concrete next steps before mutating state.',
      },
    },
  },
  api: {
    version: 1,
    roles: ['operator'],
    integers: 'decimal-string',
    requestsPerMinute: 600,
    resources: {
      workspace: {
        fields: ['id', 'version', 'name', 'branch', 'status', 'run_count', 'last_summary'],
        sorts: ['id', 'name'],
      },
    },
    views: ['workspaces'],
    commands: ['logRun'],
  },
});
