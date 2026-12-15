import { pathToFileURL } from 'node:url';
import { createDatabase } from '../create.mjs';
export function seed(path) {
  return createDatabase(path, 'publishing', (db) =>
    db.exec(`
 CREATE TABLE article(id INTEGER PRIMARY KEY, body TEXT NOT NULL, published_at DATETIME NOT NULL);
 `),
  );
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Supply a new database path.');
  console.log(seed(process.argv[2]));
}
