/**
 * A hidden `<Activity>` takes a component's effects down exactly as leaving the page does, and puts them back when it
 * is shown again, with its state kept; StrictMode does both at once as it mounts. From inside the two cannot be told
 * apart, so a "mounted" flag drops work the component will be asked about when it returns. This waits instead: what
 * a component has to say to its page after an `await` is said while it is there, or once it is there again, and never
 * after it has gone.
 */
import { useCallback, useEffect, useRef } from 'react';

type Held = { until: Promise<void>; wake: () => void };

/** Asked after an `await`: nothing while the component is there, else a promise that settles once it is again. */
export function useShown(): () => Promise<void> | undefined {
  const held = useRef<Held | null>(null);
  useEffect(() => {
    held.current?.wake();
    held.current = null;
    return () => {
      let wake!: () => void;
      const until = new Promise<void>((done) => (wake = done));
      held.current = { until, wake };
    };
  }, []);
  return useCallback(() => {
    if (!held.current) return undefined;
    return (async () => {
      // It may be hidden again before the one waiting has had its turn.
      while (held.current) await held.current.until;
    })();
  }, []);
}
