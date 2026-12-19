/** Create a disposable Relay project without overwriting an existing database. */
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { initial, thread } from './data.ts';

export function seed(dir: string) {
  mkdirSync(dir, { recursive: true });
  const dbFile = resolve(dir, 'relay.db');
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`BEGIN;
 CREATE TABLE task (id INTEGER PRIMARY KEY,title TEXT NOT NULL,stage TEXT NOT NULL,priority TEXT NOT NULL,owner TEXT NOT NULL,points INTEGER NOT NULL,due TEXT NOT NULL,description TEXT NOT NULL,checks TEXT NOT NULL,revision INTEGER NOT NULL);
 CREATE TABLE note (id INTEGER PRIMARY KEY,task_id INTEGER NOT NULL REFERENCES task(id),author TEXT NOT NULL,created TEXT NOT NULL,body TEXT NOT NULL);
 CREATE TABLE presence (id INTEGER PRIMARY KEY,account TEXT NOT NULL UNIQUE,name TEXT NOT NULL,task_id INTEGER NOT NULL REFERENCES task(id),editing INTEGER NOT NULL,seen_at TEXT NOT NULL);`);
    for (const t of initial)
      db.prepare('INSERT INTO task VALUES(?,?,?,?,?,?,?,?,?,?)').run(
        t.id,
        t.title,
        t.stage,
        t.priority,
        t.owner,
        t.points,
        t.due,
        t.description,
        t.checks,
        t.revision,
      );
    for (const c of thread) db.prepare('INSERT INTO note VALUES(?,?,?,?,?)').run(c.id, c.task_id, c.author, c.created, c.body);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  writeFileSync(
    join(dir, 'relay.json'),
    JSON.stringify({
      connections: [
        { name: 'relay', url: dbFile, writable: true },
        { name: 'mail', kind: 'email', url: 'log:', from: 'Relay <relay@example.test>' },
      ],
    }),
    { flag: 'wx' },
  );
}
