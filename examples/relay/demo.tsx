/** In-memory fixture used only by the cross-theme browser checks. */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Desk } from './Desk.tsx';
import { initial, thread, people } from './data.ts';
function Demo() {
  const [tasks, set] = useState(initial),
    [notes, log] = useState(thread);
  return (
    <Desk
      viewer="example"
      name={people[0]}
      wave={Number(new URLSearchParams(globalThis.location.search).get('w'))}
      tasks={tasks}
      notes={notes}
      participants={[{ id: 'peer', name: people[1], record: '121', editing: true, seenAt: Date.now() }]}
      save={async (items) => {
        set(
          tasks.map((t) => {
            const c = items.find((i) => i.id === t.id);
            return c ? { ...t, ...c.set, revision: t.revision + 1 } : t;
          }),
        );
      }}
      comment={async (id, body) =>
        log([...notes, { task_id: id, author: people[0], body, id: notes.length + 1, created: new Date().toISOString() }])
      }
    />
  );
}
createRoot(globalThis.document.querySelector('main')!).render(<Demo />);
