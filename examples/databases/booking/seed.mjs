import { pathToFileURL } from 'node:url';
import { createDatabase } from '../create.mjs';
export function seed(path) {
  return createDatabase(path, 'booking', (db) => {
    db.exec(`
      BEGIN;
      CREATE TABLE slot (
        id INTEGER PRIMARY KEY,
        session TEXT NOT NULL UNIQUE,
        starts_at DATETIME NOT NULL UNIQUE,
        cents INTEGER NOT NULL CHECK(cents > 0),
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','held'))
      );
      CREATE TABLE reservation (
        id INTEGER PRIMARY KEY,
        slot_id INTEGER NOT NULL REFERENCES slot(id),
        reference TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        cents INTEGER NOT NULL CHECK(cents > 0),
        status TEXT NOT NULL CHECK(status IN ('pending','paid','refunded','cancelled')),
        payment TEXT UNIQUE,
        admitted_at DATETIME
      );
      CREATE UNIQUE INDEX one_active_booking ON reservation(slot_id) WHERE status IN ('pending','paid');
    `);
    const add = db.prepare('INSERT INTO slot(session,starts_at,cents) VALUES (?,?,?)');
    for (const [i, topic] of ['Wheel throwing', 'Hand building', 'Glazing'].entries()) {
      const day = new Date();
      day.setUTCDate(day.getUTCDate() + i + 1);
      day.setUTCHours(15, 0, 0, 0);
      add.run(topic + ' · ' + day.toISOString().slice(0, 10) + ' at 15:00 UTC', day.toISOString().slice(0, 19).replace('T', ' '), 4500);
    }
    db.exec('COMMIT');
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Supply a new database path.');
  console.log(seed(process.argv[2]));
}
