import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const listing = JSON.parse(readFileSync(join(ROOT, 'examples/listing.json'), 'utf8'));

/** A folder beside the repository's node_modules, where the React a page writes finds its runtime. */
export function work(name) {
  mkdirSync(join(ROOT, 'dist'), { recursive: true });
  return mkdtempSync(join(ROOT, 'dist', `${name}-`));
}
