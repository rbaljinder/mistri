/**
 * What this page knows of the files it has held for a command (components/
 * HeldFiles.tsx): an id is all a form's value carries, so a review, or the
 * field drawn again on the step it left, says the file by the name it was
 * sent with. Kept apart from the drop area, so a review knows the names
 * without loading it. A held id this page did not send has no entry.
 */
import { createContext } from 'react';

export interface HeldFileInfo {
  name: string;
  type: string;
  size: number;
  /** The bytes as sent, for a preview and a kept signature's picture. */
  url?: string;
}

const held = new Map<string, HeldFileInfo>();

export const heldFileInfo = (id: string): HeldFileInfo | undefined => held.get(id);

export function rememberHeldFile(id: string, info: HeldFileInfo): void {
  held.set(id, info);
}

/** A file taken off the form: its bytes let go. */
export function forgetHeldFile(id: string): void {
  const info = held.get(id);
  if (info?.url) URL.revokeObjectURL(info.url);
  held.delete(id);
}

/* The files on their way, by the form they are for (its fields' `idPrefix`). Said here rather than by the input that
   sends them, which a step gone on from takes down while its file is still going. */
const going = new Map<string, Set<{ field: string }>>();

/** A file for `field` of `form` sets out; what is answered is called once it has arrived, been refused or been cancelled. */
export function fileGoing(form: string, field: string): () => void {
  const file = { field };
  const files = going.get(form) ?? new Set<typeof file>();
  going.set(form, files.add(file));
  return () => {
    files.delete(file);
    if (!files.size && going.get(form) === files) going.delete(form);
  };
}

/** Whether a file of `form` is still on its way: sent now, the form would go without it. */
export const filesGoing = (form: string): boolean => going.has(form);
/** Whether one is for the field at `path`, a repeating group's rows by `[]`. */
export const fileGoingFor = (form: string, path: string): boolean =>
  [...(going.get(form) ?? [])].some(({ field }) => field === path.replace(/\[\d+\]/g, '[]'));

/** A repeating group's row takes the files still going for it, so taking the row away cancels them. */
export type RowFiles = Set<() => void>;
export const RowFilesContext = createContext<readonly RowFiles[]>([]);
