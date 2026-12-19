/** Command-only writes. The whole grid paste and its audit notes share one transaction. */
import { defineCommands, defineCommand, defineSource, field, refuse } from '@mistriwork/mistri/commands';
import { changesOf } from '../patch.ts';
import type { Note, Task } from '../data.ts';

const source = defineSource<{
  task: Task;
  note: Note;
  presence: { id: number; account: string; name: string; task_id: number; editing: number; seen_at: string };
}>('relay');
export default defineCommands({
  revise: defineCommand({
    source,
    target: 'task',
    write: ['note'],
    input: { updates: field.textarea({ max: 50000 }) },
    async handle({ db, actor, now, record }, { updates }) {
      let changes;
      try {
        changes = changesOf(updates);
      } catch {
        return refuse('Invalid changes. Check task fields and estimates.');
      }
      if (record.id !== changes[0].id) refuse('The target has changed.');
      for (const { id, revision, set } of changes) {
        const before = await db.task.find({ id });
        if (!before || !(await db.task.claim(before, { where: { revision }, set: { ...set, revision: revision + 1 } })))
          refuse('A task changed. Refresh and review your edits.');
        await db.note.insert({
          task_id: id,
          author: actor.name || 'Member ' + actor.id.slice(-5),
          created: now().toISOString(),
          body: 'Updated ' + Object.keys(set).join(', ') + ' · revision ' + (revision + 1),
        });
      }
    },
  }),
  comment: defineCommand({
    source,
    target: 'task',
    write: ['note'],
    input: { body: field.textarea({ max: 2000 }) },
    async handle({ db, actor, now, record }, { body }) {
      if (!body.trim()) refuse('Write a comment.');
      await db.note.insert({
        task_id: record.id,
        author: actor.name || 'Member ' + actor.id.slice(-5),
        created: now().toISOString(),
        body: body.trim(),
      });
    },
  }),
  visit: defineCommand({
    source,
    target: 'task',
    read: ['presence'],
    write: ['presence'],
    input: { mode: field.text({ max: 10 }) },
    async handle({ db, actor, record, now }, { mode }) {
      const entry = await db.presence.find({ account: actor.id });
      const detail = {
        name: actor.name || 'Member ' + actor.id.slice(-5),
        task_id: record.id,
        editing: mode === 'editing' ? 1 : 0,
        seen_at: now().toISOString(),
      };
      if (entry) await db.presence.update(entry, detail);
      else await db.presence.insert({ account: actor.id, ...detail });
    },
  }),
});
