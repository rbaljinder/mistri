import { useEffect, useRef } from 'react';
/** Authenticated project. All writes pass through the commands on the project surface. */
import { createRoot } from 'react-dom/client';
import { Provider, useRows, useCommand } from '@mistriwork/mistri/react/headless';
import { Desk } from './Desk.tsx';
import type { Task, Note } from './data.ts';

type Account = { id: string; name: string };
const welcome = (
  <section className="rl-welcome">
    <h1>Relay</h1>
    <p>Checkout · Team workspace</p>
    <a href="/api/mistri/sign-in?then=/">Sign in</a>
  </section>
);
function Project({ user }: { user: Account }) {
  const tasks = useRows('task', {
    show: ['id', 'title', 'stage', 'owner', 'priority', 'points', 'due', 'description', 'checks', 'revision'],
    sort: 'id',
    limit: 100,
  });
  const notes = useRows('note', { show: ['id', 'task_id', 'body', 'author', 'created'], sort: 'id desc', limit: 100 });
  const presence = useRows('presence', { show: ['account', 'name', 'task_id', 'editing', 'seen_at'], sort: 'seen_at desc', limit: 100 });
  const revise = useCommand('revise'),
    comment = useCommand('comment'),
    visit = useCommand('visit');
  const refresh = useRef(() => {});
  refresh.current = () => {
    void tasks.refetch();
    void notes.refetch();
    void presence.refetch();
  };
  useEffect(() => {
    const poll = () => {
      if (!globalThis.document.hidden) refresh.current();
    };
    const timer = setInterval(poll, 4000);
    globalThis.document.addEventListener('visibilitychange', poll);
    return () => {
      clearInterval(timer);
      globalThis.document.removeEventListener('visibilitychange', poll);
    };
  }, []);
  if ((tasks.isError && !tasks.data) || (notes.isError && !notes.data))
    return (
      <p role="alert">
        Project unavailable. <a href="/">Reconnect</a>
      </p>
    );
  if (!tasks.data || !notes.data)
    return (
      <section className="rl-welcome" role="status">
        Loading checkout…
        <progress aria-label="Loading" />
      </section>
    );
  const run = async (command: typeof revise | typeof visit | typeof comment, id: number, params: Record<string, string>) => {
    const result = await command.run({ id }, params, { offline: 'reject' });
    if (result.status !== 'applied') throw Error(('message' in result && result.message) || 'Could not save. Refresh and try again.');
  };
  return (
    <>
      {(tasks.isError || notes.isError || presence.isError) && <p role="alert">Connection interrupted. Updates may be delayed.</p>}
      <Desk
        viewer={user.id}
        name={user.name}
        tasks={tasks.data as unknown as Task[]}
        notes={[...notes.data].reverse() as unknown as Note[]}
        participants={(presence.data ?? []).map((p) => ({
          id: String(p.account),
          name: String(p.name),
          record: String(p.task_id),
          editing: Boolean(p.editing),
          seenAt: Date.parse(String(p.seen_at)),
        }))}
        save={async (items) => {
          try {
            await run(revise, items[0].id, { updates: JSON.stringify(items) });
          } finally {
            await Promise.all([tasks.refetch(), notes.refetch()]);
          }
        }}
        comment={async (id, body) => {
          await run(comment, id, { body });
          await notes.refetch();
        }}
        visit={async (id, editing) => run(visit, Number(id), { mode: editing ? 'editing' : 'viewing' })}
      />
    </>
  );
}
const root = createRoot(globalThis.document.querySelector('main')!);
root.render(<p role="status">Opening Relay…</p>);
void fetch('/api/mistri/api/auth/get-session', { cache: 'no-store' })
  .then((r) => r.json())
  .then((session) => {
    root.render(
      session?.user ? (
        <Provider endpoint="/api/mistri" app="relay" surface="project" fallback={welcome}>
          <Project user={session.user} />
        </Provider>
      ) : (
        welcome
      ),
    );
  })
  .catch(() => root.render(welcome));
