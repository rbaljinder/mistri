import { describe, expect, test } from 'vitest';
import { streamStateToDiffFiles, streamStateToPlanSteps } from './streamBridge.js';

describe('streamBridge Wave 1 additions', () => {
  test('streamStateToPlanSteps and streamStateToDiffFiles map ACP plan and new-file diffs cleanly', () => {
    const steps = streamStateToPlanSteps({
      status: 'streaming',
      text: '',
      reasoning: '',
      toolCalls: [],
      pendingApprovals: [],
      diffs: [{ path: 'new.ts', patch: '', newText: 'export const x = 1;' }],
      plan: [
        { content: 'Read schema', status: 'completed' },
        { content: 'Edit file', status: 'in_progress', priority: 'high' },
      ],
      error: null,
    });
    expect(steps).toEqual([
      { id: 'plan-1', title: 'Read schema', status: 'completed' },
      { id: 'plan-2', title: 'Edit file', status: 'in_progress', detail: 'high' },
    ]);

    const files = streamStateToDiffFiles({
      status: 'done',
      text: '',
      reasoning: '',
      toolCalls: [],
      pendingApprovals: [],
      diffs: [{ path: 'new.ts', patch: '', newText: 'export const x = 1;' }],
      error: null,
    });
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe('new.ts');
    expect(files[0]?.status).toBe('A');
  });
});
