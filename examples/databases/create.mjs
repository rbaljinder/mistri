import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function createDatabase(path, name, initialize) {
  const file = resolve(path);
  mkdirSync(dirname(file), { recursive: true });
  const config = file + '.json';
  if (existsSync(config)) throw new Error('Choose a new database and config path.');
  closeSync(openSync(file, 'wx', 0o600));
  writeFileSync(config, JSON.stringify({ connections: [{ name, url: file, writable: true }] }), { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(file);
  try {
    initialize(db);
  } finally {
    db.close();
  }
  return config;
}
