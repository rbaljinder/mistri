/** Validate the wire format on the server even for edits already checked by the client. */
import { people, priorities, stages, type Task } from './data.ts';
export type Change = { id: number; revision: number; set: Partial<Omit<Task, 'revision' | 'id'>> };
export const validPoints = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 100;
export function validDate(s: string) {
  return /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
}
export function changesOf(text: string): Change[] {
  const updates = JSON.parse(text);
  if (!Array.isArray(updates) || !updates.length || updates.length > 100) throw Error('Choose 1–100 tasks.');
  const seen = new Set<number>();
  return updates.map(({ id, revision, set }) => {
    if (
      !Number.isSafeInteger(id) ||
      seen.has(id) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !set ||
      typeof set !== 'object' ||
      !Object.keys(set).length
    )
      throw Error('Invalid task.');
    seen.add(id);
    for (const [field, value] of Object.entries(set)) {
      if (field === 'points' && validPoints(value)) continue;
      if (typeof value !== 'string') throw Error('Text required.');
      if (field === 'title' && value.trim() && value.length <= 160) continue;
      if (field === 'stage' && stages.some((s) => s === value)) continue;
      if (field === 'priority' && priorities.some((s) => s === value)) continue;
      if (field === 'owner' && people.includes(value)) continue;
      if (field === 'due' && validDate(value)) continue;
      if ((field === 'checks' || field === 'description') && value.length <= 2000) continue;
      throw Error('Invalid task field.');
    }
    return { id, revision, set };
  });
}
