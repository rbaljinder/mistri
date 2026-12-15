import { pathToFileURL } from 'node:url';
import { createDatabase } from '../create.mjs';
export function seed(path) {
  return createDatabase(path, 'support', (db) =>
    db.exec(`
 CREATE TABLE ticket(
   id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, question TEXT NOT NULL,
   answer TEXT, status TEXT NOT NULL CHECK(status IN ('open','answered'))
 );
 CREATE INDEX ticket_owner ON ticket(account_id);
 `),
  );
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Supply a new database path.');
  console.log(seed(process.argv[2]));
}
