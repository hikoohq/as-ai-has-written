import { useCallback, useRef } from "react";

/**
 * Keeps one function identity for the component's lifetime while always running the latest closure.
 * Use it for handlers passed to memoized message rows: a changing identity re-renders every row.
 */
export function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback);
  latest.current = callback;
  return useCallback((...args: Args) => latest.current(...args), []);
}
