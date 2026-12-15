import { DatabaseSync } from 'node:sqlite';
import { createRichTextSync, defineRoute } from '@mistriwork/mistri/commands';

// Inspecting the App should never open a database. Only an authorized sync needs the store.
function openDrafts() {
  const path = process.env.DRAFT_DB;
  if (!path) throw new Error('Set DRAFT_DB to a private SQLite file');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS drafts (room TEXT PRIMARY KEY, version TEXT NOT NULL, state BLOB NOT NULL)');
  const read = db.prepare('SELECT version, state FROM drafts WHERE room = ?');
  const insert = db.prepare('INSERT INTO drafts VALUES (?, ?, ?) ON CONFLICT(room) DO NOTHING');
  const update = db.prepare('UPDATE drafts SET version = ?, state = ? WHERE room = ? AND version = ?');
  return { read, insert, update };
}
let drafts: ReturnType<typeof openDrafts> | undefined;

const sync = createRichTextSync({
  async read(room) {
    const row = (drafts ??= openDrafts()).read.get(room);
    if (!row) return undefined;
    if (typeof row.version !== 'string' || !(row.state instanceof Uint8Array)) throw new Error('Invalid draft');
    return { version: row.version, state: row.state };
  },
  async compareAndSet(room, expected, next) {
    const { insert, update } = (drafts ??= openDrafts());
    const result = expected === null ? insert.run(room, next.version, next.state) : update.run(next.version, next.state, room, expected);
    return result.changes === 1;
  },
});
// One team and one shared draft. A customer never joins the room.
export default defineRoute({
  methods: ['POST'],
  auth: 'signedIn',
  handle(ctx) {
    const editor = ctx.actor.roles.some((role) => role === 'editor' || role === 'admin');
    return sync(ctx, editor ? { room: 'studio/news/v1', name: ctx.actor.roles.includes('admin') ? 'Manager' : 'Editor' } : null);
  },
});
