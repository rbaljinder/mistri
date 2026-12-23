/**
 * The comments kept on a record (`/api/record-comments`), read and written where a layout has a place for them: a
 * document's Comments tab. A person edits their own away and anyone who reads the record may resolve one, as the
 * server decides again for each request.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sendApi, state } from '@mistriwork/kit/client/core.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { sessionIdentity } from '@mistriwork/kit/client/sessionIdentity.js';
import { Button } from '@mistriwork/ui/Button.js';
import { TextArea } from '@mistriwork/ui/TextArea.js';
import { say } from '../copy/lists/components/RecordComments.js';
import './RecordComments.css';

interface RecordComment {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  resolvedAt: string | null;
  createdAt: string;
  deletedAt: string | null;
}

/* The App is named in the address: the comments route reads it there on a write as on a read. */
const address = (id = '', query: Record<string, string> = {}) => {
  const app = (state as { activeConnection?: string | null }).activeConnection;
  const search = new URLSearchParams({ ...query, ...(app ? { app } : {}) }).toString();
  return `/api/record-comments${id && `/${encodeURIComponent(id)}`}${search && `?${search}`}`;
};

/* Every page of them: they come oldest first, and the one just written is the last. */
async function readComments(resource: string, recordKey: string): Promise<RecordComment[]> {
  const all: RecordComment[] = [];
  let cursor: string | undefined;
  do {
    const reply = (await sendApi('GET', address('', { resource, recordKey, limit: '199', ...(cursor ? { cursor } : {}) }))) as {
      comments: RecordComment[];
      nextCursor?: string;
    };
    all.push(...reply.comments);
    cursor = reply.nextCursor;
  } while (cursor);
  return all.filter((comment) => !comment.deletedAt);
}

type Change = { method: 'POST' | 'PATCH' | 'DELETE'; id?: string; body?: Record<string, unknown> };

export function RecordComments({ table, id }: { table: string; id: string | number }) {
  const recordKey = String(id);
  const [draft, setDraft] = useState('');
  const client = useQueryClient();
  const key = ['record-comments', (state as { activeConnection?: string | null }).activeConnection, table, recordKey];
  const comments = useQuery({ queryKey: key, queryFn: () => readComments(table, recordKey) });
  const change = useMutation({
    mutationFn: ({ method, id: of, body }: Change) => sendApi(method, address(of), body),
    onSuccess: (_reply, { method }) => {
      if (method === 'POST') setDraft('');
      return client.invalidateQueries({ queryKey: key });
    },
  });
  /* With no sign-in there is one person here, and the server names them `local`. */
  const me = sessionIdentity().accountId ?? 'local';
  if (comments.isError && !comments.data)
    return (
      <p className="docs-note" role="alert">
        {comments.error.message}
      </p>
    );
  if (!comments.data) return <p className="docs-note">{say('reading')}</p>;
  const send = () => {
    const body = draft.trim();
    if (body && !change.isPending) change.mutate({ method: 'POST', body: { resource: table, recordKey, body } });
  };
  return (
    <div className="record-comments">
      {comments.data.length ? (
        <ul className="record-comments-list" aria-label={say('comments')}>
          {comments.data.map((comment) => (
            <li key={comment.id} className="record-comment" data-resolved={comment.resolvedAt ? '' : undefined}>
              <p className="record-comment-by">
                <strong>{comment.authorName}</strong>
                <time dateTime={comment.createdAt}>{formatDateTime(new Date(comment.createdAt))}</time>
                {comment.resolvedAt && <span>{say('resolved')}</span>}
              </p>
              <p className="record-comment-text">{comment.body}</p>
              <div className="record-comment-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={change.isPending}
                  onClick={() => change.mutate({ method: 'PATCH', id: comment.id, body: { resolved: !comment.resolvedAt } })}
                >
                  {say(comment.resolvedAt ? 'reopen' : 'resolve')}
                </Button>
                {comment.authorId === me && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={change.isPending}
                    onClick={() => change.mutate({ method: 'DELETE', id: comment.id })}
                  >
                    {say('delete')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="docs-note">{say('noComments')}</p>
      )}
      <form
        className="record-comments-form"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <TextArea label={say('comment')} value={draft} onValueChange={setDraft} rows={3} problem={change.error?.message} />
        <Button type="submit" size="sm" variant="primary" disabled={change.isPending || !draft.trim()}>
          {say('addComment')}
        </Button>
      </form>
    </div>
  );
}
