import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AgentThread, ApprovalQueue, PlanView, RaceCompare, SessionTree, ToolCallInspector, WorkbenchLayout } from './index.js';

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

describe('Wave 4 @mistriwork/agent-ui markdown, labels, and workbench persistence', () => {
  it('AgentThread renders safe markdown (links, italic, headings, ordered lists, GFM tables) and strips unsafe link protocols', () => {
    const md = [
      '# Main Heading',
      '## Sub Heading',
      '### Section Note',
      'See *important* [Docs](https://mistri.dev/docs), [Local](/app/orders), and [Bad](javascript:alert(1)).',
      '',
      '1. First item',
      '2. Second item',
      '',
      '| Name | Status |',
      '| --- | --- |',
      '| API | **OK** |',
    ].join('\n');

    render(<AgentThread messages={[{ id: 'm1', role: 'assistant', content: md }]} />);

    expect(screen.getByText('Main Heading').tagName).toBe('H3');
    expect(screen.getByText('Sub Heading').tagName).toBe('H4');
    expect(screen.getByText('Section Note').tagName).toBe('H5');
    expect(screen.getByText('important').tagName).toBe('EM');

    const docsLink = screen.getByRole('link', { name: 'Docs' });
    expect(docsLink).toHaveAttribute('href', 'https://mistri.dev/docs');
    expect(docsLink).toHaveAttribute('rel', 'noopener noreferrer');

    const localLink = screen.getByRole('link', { name: 'Local' });
    expect(localLink).toHaveAttribute('href', '/app/orders');
    expect(localLink).not.toHaveAttribute('target');

    // javascript: URL must NOT become an anchor element
    expect(screen.queryByRole('link', { name: 'Bad' })).toBeNull();
    expect(screen.getByText(/Bad/)).toBeInTheDocument();

    // Ordered list & GFM table
    expect(screen.getByText('First item').closest('ol')).toBeTruthy();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('API')).toBeInTheDocument();
    expect(screen.getByText('OK').tagName).toBe('STRONG');
  });

  it('supports i18n labels on SessionTree, ToolCallInspector, ApprovalQueue, PlanView, and RaceCompare', () => {
    render(
      <div>
        <SessionTree
          sessions={[{ id: 's1', title: 'Alpha', status: 'running' }]}
          onSelect={vi.fn()}
          filterable
          labels={{ statusRunning: 'En cours', all: 'Tous', active: 'Actifs' }}
        />
        <ToolCallInspector calls={[]} labels={{ title: 'Appels outils', emptyTitle: 'Aucun appel' }} />
        <ApprovalQueue
          approvals={[{ id: 'a1', tool: 'write_file', risk: 'low', summary: 'Write config' }]}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
          onApproveAllLowRisk={vi.fn()}
          labels={{
            title: 'Approbations',
            approve: 'Approuver',
            deny: 'Refuser',
            approveAllLowRisk: (n) => `Tout approuver (${n})`,
          }}
        />
        <PlanView steps={[{ id: 'p1', title: 'Build', status: 'completed' }]} labels={{ title: 'Plan', statusCompleted: 'Terminé' }} />
        <RaceCompare
          candidates={[{ id: 'r1', label: 'Run A', model: 'sonnet', status: 'completed' }]}
          onPickWinner={vi.fn()}
          labels={{ pickWinner: 'Choisir' }}
        />
      </div>,
    );

    expect(screen.getByText('En cours')).toBeInTheDocument();
    expect(screen.getByText('Tous')).toBeInTheDocument();
    expect(screen.getByText('Appels outils')).toBeInTheDocument();
    expect(screen.getByText('Aucun appel')).toBeInTheDocument();
    expect(screen.getByText('Approbations')).toBeInTheDocument();
    expect(screen.getByText('Approuver')).toBeInTheDocument();
    expect(screen.getByText('Tout approuver (1)')).toBeInTheDocument();
    expect(screen.getByText('Terminé')).toBeInTheDocument();
    expect(screen.getByText('Choisir')).toBeInTheDocument();
  });

  it('WorkbenchLayout persists sizes under storageKey and toggles panes when collapsible', () => {
    const key = 'test:workbench-layout';
    globalThis.localStorage.setItem(key, JSON.stringify({ sidebarWidth: 320, inspectorWidth: 410, bottomHeight: 180 }));

    render(
      <WorkbenchLayout
        storageKey={key}
        collapsible
        sidebar={<div>Nav rail</div>}
        main={<div>Main stage</div>}
        inspector={<div>Right rail</div>}
        labels={{ hideSidebar: 'Collapse nav', showSidebar: 'Expand nav' }}
      />,
    );

    const sidebarAside = screen.getByLabelText('Sidebar');
    expect(sidebarAside).toHaveStyle({ width: '320px' });

    // Keyboard resize persists updated value to localStorage
    const handle = screen.getByRole('separator', { name: 'Resize sidebar' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    const stored = JSON.parse(globalThis.localStorage.getItem(key) ?? '{}') as { sidebarWidth?: number };
    expect(stored.sidebarWidth).toBe(336);

    // Collapsible toggle hides & restores sidebar
    fireEvent.click(screen.getByRole('button', { name: 'Collapse nav' }));
    expect(screen.queryByText('Nav rail')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand nav' }));
    expect(screen.getByText('Nav rail')).toBeInTheDocument();
  });
});
