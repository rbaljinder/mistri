/** List optional App source directories consistently. Only an absent directory
 * means the App has no declarations there. Other failures must reach the author. */
import { readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';

export async function appFiles(dir: string, folder: 'pages' | 'routes' | 'surfaces'): Promise<string[]> {
  const path = join(dir, folder);
  try {
    return (await readdir(path, { recursive: folder !== 'surfaces' }))
      .map((file) => file.split(sep).join('/'))
      .filter((file) => !file.split('/').includes('node_modules'))
      .sort();
  } catch (error) {
    const cause = error as NodeJS.ErrnoException;
    if (cause.code === 'ENOENT' && cause.path === path) return [];
    if (cause.code === 'ENOTDIR')
      throw new Error(`${path} must be a directory. Move the file or use a directory for App declarations.`, { cause });
    throw new Error(`Could not read the App directory ${path}. ${cause.message}`, { cause });
  }
}
