/** A record's comments, read and written through the App's own comments route. */
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/* Reads and writes told apart by their method, as the route tells them. */
const { api, write, sendApi } = vi.hoisted(() => {
  const api = vi.fn();
  const write = vi.fn();
  return {
    api,
    write,
    sendApi: (method: string, path: string, body?: object) => (method === 'GET' ? api(path) : write(method, path, body)),
  };
});
vi.mock('@mistriwork/kit/client/core.js', async (original) => ({
  ...(await original<object>()),
  sendApi,
  state: { activeConnection: 'northstar' },
}));
const { RecordComments } = await import('./RecordComments.js');

afterEach(() => {
  cleanup();
  api.mockReset();
  write.mockReset();
});

const said = (id: string, more: object = {}) => ({
  id,
  authorId: 'ada',
  authorName: 'Ada',
  body: `Words of ${id}`,
  resolvedAt: null,
  createdAt: '2026-03-01T10:00:00.000Z',
  deletedAt: null,
  ...more,
});
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RecordComments table="doc" id={7} />
    </QueryClientProvider>,
  );

test('every page of a record’s comments is read, a removed one left out, and only one’s own can be removed', async () => {
  api
    .mockResolvedValueOnce({ comments: [said('one'), said('gone', { body: '', deletedAt: '2026-03-02' })], nextCursor: 'next' })
    .mockResolvedValue({ comments: [said('two', { authorId: 'local', authorName: 'Me' })] });
  show();
  expect(await screen.findByText('Words of two')).toBeTruthy();
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(api.mock.calls[0]![0]).toContain('resource=doc&recordKey=7');
  expect(api.mock.calls[1]![0]).toContain('cursor=next');
  expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(write).toHaveBeenCalledWith('DELETE', '/api/record-comments/two?app=northstar', undefined));
});

test('a comment refused keeps its words in the box and says why', async () => {
  api.mockResolvedValue({ comments: [] });
  write.mockRejectedValueOnce(new Error('You cannot comment on this record.')).mockResolvedValue({});
  show();
  expect(await screen.findByText('No comments yet.')).toBeTruthy();
  const box = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: ' Looks sharp ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
  expect(await screen.findByText('You cannot comment on this record.')).toBeTruthy();
  expect(box.value).toBe(' Looks sharp ');
  fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
  await waitFor(() => expect(box.value).toBe(''));
  expect(write).toHaveBeenLastCalledWith('POST', '/api/record-comments?app=northstar', {
    resource: 'doc',
    recordKey: '7',
    body: 'Looks sharp',
  });
});
