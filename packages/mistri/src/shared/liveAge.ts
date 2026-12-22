/**
 * What a page says on its first `/api/live`, where it has no cursor to resume from: how long ago its reads began.
 *
 * A page reads before its stream is open, and a change committed in between is in neither: not in what was read, and
 * before the point the stream starts at. So the server tells it first of every change since its reads began, as it
 * tells a page that resumes. An age and not a time, since two clocks need not agree.
 *
 * A change is filed just before it commits, and a request takes a moment to arrive, so the server looks a little
 * further back (`slackMs`). A page whose stream took longer than `arriveMs` to open reads everything once instead.
 */
export const LIVE_AGE = Object.freeze({ param: 'age', slackMs: 5_000, arriveMs: 3_000 });

/** The server's time from which a page that says this age is told what changed; undefined where it says none. */
export function liveSince(params: URLSearchParams, now: number): number | undefined {
  const age = params.get(LIVE_AGE.param);
  if (age === null || params.get('after') || !/^\d{1,12}$/.test(age)) return undefined;
  return now - Number(age) - LIVE_AGE.slackMs;
}
