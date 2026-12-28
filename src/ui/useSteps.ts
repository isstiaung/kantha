import { useCallback, useRef, useState } from "react";

/**
 * A state moved only by a pure function of itself and an event (tested apart from React). `now` reads the present step at once,
 * so a second click that comes before the first one is drawn meets the step the first one made. `send` answers whether the event
 * had a place in it: a function that returns the same state changes nothing.
 */
export function useSteps<S, E>(next: (state: S, event: E) => S, first: S): { state: S; now: () => S; send: (event: E) => boolean } {
  const [state, setState] = useState(first);
  const present = useRef(state);
  const send = useCallback(
    (event: E): boolean => {
      const after = next(present.current, event);
      if (after === present.current) return false;
      present.current = after;
      setState(after);
      return true;
    },
    [next],
  );
  const now = useCallback(() => present.current, []);
  return { state, now, send };
}
