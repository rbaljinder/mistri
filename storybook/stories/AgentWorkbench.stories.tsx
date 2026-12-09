import '@mistriwork/ui/style.css';
import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  AgentThread,
  ApprovalQueue,
  PlanView,
  SessionTree,
  ToolCallInspector,
  WorkbenchLayout,
} from '../../packages/agent-ui/src/index.js';

const meta = {
  title: 'Agent UI/Workbench',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;
export default meta;

function DemoWorkbench() {
  const [selectedId, setSelectedId] = useState('sess-1');
  return (
    <div style={{ height: 640 }}>
      <WorkbenchLayout
        collapsible
        storageKey="storybook:agent-workbench"
        sidebar={
          <SessionTree
            searchable
            filterable
            selectedId={selectedId}
            onSelect={setSelectedId}
            sessions={[
              {
                id: 'sess-1',
                title: 'Implement Wave 4 UI',
                status: 'running',
                model: 'claude-sonnet',
                branch: 'feat/v1.8-backlog',
                pendingApprovals: 1,
              },
              {
                id: 'sess-2',
                title: 'Verify schema parity',
                status: 'completed',
                model: 'gpt-5',
                branch: 'feat/v1.8-backlog',
              },
            ]}
          />
        }
        main={
          <div style={{ padding: 16 }}>
            <AgentThread
              messages={[
                { id: 'u1', role: 'user', content: 'Summarize the rollout checklist.' },
                {
                  id: 'a1',
                  role: 'assistant',
                  model: 'claude-sonnet',
                  content: [
                    '# Rollout summary',
                    'All *priority* checks are ready — see [release notes](https://mistri.dev/changelog).',
                    '',
                    '1. Sync UI declarations',
                    '2. Verify i18n catalogs',
                    '',
                    '| Area | Status |',
                    '| --- | --- |',
                    '| Views | Ready |',
                    '| Agent UI | Ready |',
                  ].join('\n'),
                },
              ]}
            />
          </div>
        }
        inspector={
          <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <PlanView
              steps={[
                { id: 'p1', title: 'Update view props', status: 'completed' },
                { id: 'p2', title: 'Add i18n labels', status: 'in_progress' },
                { id: 'p3', title: 'Run verification suite', status: 'pending' },
              ]}
            />
            <ToolCallInspector
              calls={[
                {
                  id: 'tc-1',
                  name: 'read_file',
                  label: 'Read agentIde.tsx',
                  status: 'completed',
                  durationMs: 18,
                  output: 'Loaded 420 lines',
                },
              ]}
            />
            <ApprovalQueue
              approvals={[
                {
                  id: 'ap-1',
                  tool: 'run_tests',
                  risk: 'low',
                  summary: 'Execute Vitest component suite',
                },
              ]}
              onApprove={() => {}}
              onDeny={() => {}}
            />
          </div>
        }
      />
    </div>
  );
}

export const FullWorkbench: StoryObj = {
  render: () => <DemoWorkbench />,
};
