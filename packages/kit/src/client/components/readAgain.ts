/**
 * What a write changed, read again, for a drawing that stands in for the read until it comes. React Query's own
 * promise does not say which: an invalidate resolves when nothing is on screen to read, as in a hidden `<Activity>`,
 * and when the read it asked for failed, and in both the rows held are still the ones from before the write.
 */
import type { QueryClient, QueryKey } from '@tanstack/react-query';

/** Run `read` with its reader there to see it: hidden, it marks what it reads as old, and is run again once shown. */
export async function readShown(shown: () => Promise<void> | undefined, read: () => Promise<unknown> | void): Promise<void> {
  for (;;) {
    const away = shown();
    await read();
    if (!away && !shown()) return;
    await shown();
  }
}

/** Ask for these reads again, and settle once one that began since has answered: this one, or a later one if it fails. */
export async function readAgain(client: QueryClient, queryKey: QueryKey): Promise<void> {
  try {
    await client.invalidateQueries({ queryKey }, { throwOnError: true });
  } catch {
    const cache = client.getQueryCache();
    const mine = new Set(cache.findAll({ queryKey }));
    await new Promise<void>((done) => {
      const stop = cache.subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success' || !mine.has(event.query)) return;
        stop();
        done();
      });
    });
  }
}
