import { afterEach, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';
import { configure, cleanup, render as renderDom, screen } from '@testing-library/react';
import { fixtureHost, fixtures, SectionFrame } from '../sdk/fixture.js';
import { AgentsPanel } from './AgentsRoom.js';
import type { ConsoleRequest } from './model.js';

/* As an App in development draws it: what a room is told after its effects were run twice still reaches it. */
configure({ reactStrictMode: true });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const host = fixtureHost(fixtures({}), {}, [], []);
const render = (children: ReactNode) =>
  renderDom(children, {
    wrapper: ({ children }) => (
      <SectionFrame host={host} id="console-agents" width={960}>
        {children}
      </SectionFrame>
    ),
  });

test('AgentsPanel Evals view computes and renders per-suite pass-rate deltas against previous runs', async () => {
  const request = vi.fn(async (path: string) => {
    if (path === '/agents/apps') return { apps: [{ id: 'clinic', name: 'Clinic', hasAssistant: true }] };
    if (path === '/agents/apps/clinic/overview') {
      return {
        app: { id: 'clinic', name: 'Clinic' },
        spend: {
          todayTokens: 0,
          todayCostUsd: 0,
          windowDays: 30,
          windowTokens: 0,
          windowCostUsd: 0,
          activeConversations: 0,
          series: [],
        },
        runs: [],
        inventory: { agents: [], mcpServers: [], skills: [] },
        evals: [
          {
            runId: 'run-3',
            suite: 'triage-suite',
            agentId: 'triage',
            timestamp: '2026-04-03T12:00:00.000Z',
            total: 10,
            passed: 7,
            passRate: 0.7,
            avgScore: 0.72,
            regression: true,
          },
          {
            runId: 'run-2',
            suite: 'triage-suite',
            agentId: 'triage',
            timestamp: '2026-04-02T12:00:00.000Z',
            total: 10,
            passed: 9,
            passRate: 0.9,
            avgScore: 0.91,
            regression: false,
          },
          {
            runId: 'run-1',
            suite: 'triage-suite',
            agentId: 'triage',
            timestamp: '2026-04-01T12:00:00.000Z',
            total: 10,
            passed: 8,
            passRate: 0.8,
            avgScore: 0.82,
            regression: false,
          },
        ],
      };
    }
    return {};
  }) as unknown as ConsoleRequest;

  render(<AgentsPanel request={request} appId="clinic" view="evals" chooseView={() => {}} chooseApp={() => {}} />);

  expect(await screen.findByText('Delta vs prev')).toBeInTheDocument();
  expect(screen.getByText('Baseline')).toBeInTheDocument();
  expect(screen.getByText('+10.0 pp')).toBeInTheDocument();
  expect(screen.getByText('-20.0 pp')).toBeInTheDocument();
});
