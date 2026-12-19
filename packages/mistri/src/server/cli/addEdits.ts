/** Apply only the edits this version computes from the reviewed source.
 * Generated files are exclusive creations. Replace the manifest last. */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

interface Edit {
  file: string;
  offset: number;
  line: number;
  column: number;
  insert: string;
}

interface Creation {
  file: string;
  content: string;
}

export function reviewed(source: string, edits: Edit[], creates: Creation[]) {
  const review = createHash('sha256')
    .update(JSON.stringify([source, edits, creates]))
    .digest('hex');
  return { edits, creates, review };
}

export function available(dir: string, creates: Creation[]) {
  for (const { file } of creates) {
    const target = join(dir, file);
    const parent = lstatSync(dirname(target), { throwIfNoEntry: false });
    if (parent && (!parent.isDirectory() || lstatSync(target, { throwIfNoEntry: false }))) return false;
  }
  return true;
}

/** Inputs come only from the static planner. The CLI never accepts file paths or edits from a plan on disk. */
export function applyReviewed(dir: string, plan: ReturnType<typeof reviewed>, digest: string, manifestFile?: string) {
  const undo: (() => void)[] = [];
  try {
    if (plan.review !== digest || (!plan.edits.length && !plan.creates.length) || !available(dir, plan.creates)) return false;
    const targetFile = plan.edits[0]?.file ?? manifestFile;
    if (!targetFile) return false;
    const target = join(dir, targetFile);
    const original = lstatSync(target);
    if (!original.isFile() || original.nlink !== 1) return false;
    const source = readFileSync(target, 'utf8');
    if (reviewed(source, plan.edits, plan.creates).review !== digest) return false;
    const create = (path: string, content: string, mode: number) => {
      writeFileSync(path, content, { flag: 'wx', mode });
      const owned = lstatSync(path);
      undo.push(() => {
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (current?.ino === owned.ino && current.dev === owned.dev && readFileSync(path, 'utf8') === content) unlinkSync(path);
      });
    };
    let temp: string | undefined;
    if (plan.edits.length) {
      temp = join(dir, '.mistri-add-' + randomUUID());
      // Offsets refer to the unmodified file. Insert from the bottom up.
      let changed = source;
      let previous = source.length + 1;
      for (const item of [...plan.edits].sort((a, b) => b.offset - a.offset)) {
        if (item.file !== targetFile || item.offset >= previous || item.offset < 0) return false;
        previous = item.offset;
        changed = changed.slice(0, item.offset) + item.insert + changed.slice(item.offset);
      }
      create(temp, changed, 0o600);
      chmodSync(temp, original.mode & 0o777);
    }
    for (const file of plan.creates) {
      const path = join(dir, file.file);
      const parent = dirname(path);
      if (!lstatSync(parent, { throwIfNoEntry: false })) {
        mkdirSync(parent);
        undo.push(() => rmdirSync(parent));
      }
      if (!lstatSync(parent).isDirectory()) throw Error();
      create(path, file.content, 0o644);
    }
    const current = lstatSync(target);
    if (current.ino !== original.ino || current.dev !== original.dev || current.nlink !== 1 || readFileSync(target, 'utf8') !== source)
      throw Error();
    if (temp) renameSync(temp, target);
    return true;
  } catch {
    for (const remove of undo.reverse()) {
      try {
        remove();
      } catch {
        /* Preserve files someone else changed during the operation. */
      }
    }
    return false;
  }
}
