/** Headless command and endpoint bindings for RangeGrid, Presence, and Discussion. */
import { describe, expect, test, vi } from 'vitest';
import { createDiscussionTransport, createPresenceTransport, createRangeGridCommitter } from './headless.js';
import type { Participant } from './collaboration.js';
import type { GridEdit } from './ranges.js';

interface Row {
  id: string;
  title: string;
  amount: number;
}

describe('headless workspace bindings', () => {
  test('createRangeGridCommitter chunks edits into bounded command calls and invokes onCommitted', async () => {
    const calls: Array<{ edits: Array<{ id: string; col: string; next: string | number | null }> }> = [];
    const onCommitted = vi.fn();
    const commit = createRangeGridCommitter<
      Row,
      { edits: Array<{ id: string; col: string; next: string | number | null }> },
      { ok: number }
    >({
      batchSize: 2,
      buildInput: (changes) => ({ edits: changes.map((c) => ({ id: c.row.id, col: c.column, next: c.value })) }),
      run: async (input) => {
        calls.push(input);
        return { ok: input.edits.length };
      },
      onCommitted,
    });

    const edits: GridEdit<Row>[] = [
      { column: 'title', value: 'A', row: { id: '1', title: 'Old', amount: 1 } },
      { column: 'title', value: 'B', row: { id: '2', title: 'Old', amount: 2 } },
      { column: 'amount', value: 9, row: { id: '3', title: 'Old', amount: 3 } },
    ];
    await commit(edits);

    expect(calls).toHaveLength(2);
    expect(calls[0].edits).toHaveLength(2);
    expect(calls[1].edits).toHaveLength(1);
    expect(onCommitted).toHaveBeenCalledWith([{ ok: 2 }, { ok: 1 }], edits);

    await commit([]);
    expect(calls).toHaveLength(2);
  });

  test('createPresenceTransport posts leases with same-origin credentials and forwards returned peers', async () => {
    const seen: Participant[][] = [];
    const samplePeers: Participant[] = [{ id: 'u2', name: 'Sam', record: 'order/7', editing: true, seenAt: Date.now() }];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      expect(init?.credentials).toBe('same-origin');
      expect(JSON.parse(String(init?.body))).toEqual({ record: 'order/7', editing: true });
      return new Response(JSON.stringify({ peers: samplePeers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const transport = createPresenceTransport({
      endpoint: '/api/routes/presence',
      fetch: fetchMock,
      onPeers: (peers) => seen.push(peers),
    });

    await transport.publish('order/7', true);
    expect(seen).toEqual([samplePeers]);

    const failing = createPresenceTransport({
      endpoint: '/api/routes/presence',
      fetch: async () => new Response('denied', { status: 403 }),
    });
    await expect(failing.publish('order/7', false)).rejects.toThrow(/403/);
    transport.abort();
  });

  test('createDiscussionTransport sends text and mentions through a command and propagates refusals', async () => {
    const sent: Array<{ body: string; people: string[] }> = [];
    const reload = vi.fn();
    const onSend = createDiscussionTransport({
      buildInput: (text, mentions) => ({ body: text, people: mentions }),
      run: async (input) => {
        sent.push(input);
      },
      reload,
    });

    await onSend('Check with @Priya', ['Priya']);
    expect(sent).toEqual([{ body: 'Check with @Priya', people: ['Priya'] }]);
    expect(reload).toHaveBeenCalledTimes(1);

    const failing = createDiscussionTransport({
      run: async () => {
        throw new Error('refused');
      },
      reload,
    });
    await expect(failing('Blocked', [])).rejects.toThrow(/refused/);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
