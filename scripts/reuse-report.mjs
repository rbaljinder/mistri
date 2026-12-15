/** Count reviewed diffs, never infer that every new table is a duplicate. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const categories = ['library', 'table', 'route'];
export function reuseReport(reviews) {
  const results = new Map();
  const ids = new Set();
  for (const { id, app, duplicates } of reviews) {
    if (
      !id ||
      typeof id !== 'string' ||
      ids.has(id) ||
      !['support', 'publishing', 'booking', 'lintel'].includes(app) ||
      !Array.isArray(duplicates) ||
      duplicates.some((item) => !categories.includes(item))
    )
      throw new Error('Expected a unique review ID, sample App and reviewed duplicate categories.');
    ids.add(id);
    const row = results.get(app) ?? { app, runs: 0, affected: 0, library: 0, table: 0, route: 0 };
    row.runs++;
    if (duplicates.length) row.affected++;
    for (const category of new Set(duplicates)) row[category]++;
    results.set(app, row);
  }
  return [...results.values()].map((row) => ({ ...row, rate: row.affected / row.runs }));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const reviews = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  console.log(JSON.stringify(reuseReport(reviews), null, 2));
}
