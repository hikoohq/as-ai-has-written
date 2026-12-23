import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export const DEFAULT_CHAT_FIRST_PAINT_COUNT = 18;
export const DEFAULT_CHAT_EXPAND_STEP = 45;
/** Enough text to fill any window; long messages further up can wait for the next frames. */
export const FIRST_PAINT_CHARS = 16_000;
/** Text one frame can lay out without a visible pause, also on a slow machine. */
export const EXPAND_STEP_CHARS = 40_000;

/** Characters shown by the item at `index`, counted from the newest one. */
export type ItemCharsFromEnd = (index: number) => number;

export interface ProgressiveWindowCalcInput {
  totalCount: number;
  firstPaintCount?: number;
  minRequiredCount?: number;
  itemChars?: ItemCharsFromEnd;
}

/** Stops before `count` once the items after `from` hold `maxChars`; always admits at least one item. */
function limitByChars(from: number, count: number, maxChars: number, itemChars?: ItemCharsFromEnd): number {
  if (!itemChars) return count;
  let chars = 0;
  for (let index = from; index < count; index += 1) {
    chars += itemChars(index);
    if (chars >= maxChars) return index + 1;
  }
  return count;
}

/**
 * Pure first-paint window calculator shared across Group chat, Secretary chat, and Relay chat.
 * Renders only the bottom `firstPaintCount` (default 18, within [15, 20]) items on frame 1, fewer
 * when they are long, unless a saved non-bottom anchor or active turn requires a larger window.
 */
export function computeInitialProgressiveCount(input: ProgressiveWindowCalcInput): number {
  const total = Math.max(0, Math.floor(input.totalCount));
  if (total === 0) return 0;
  const firstPaint = Math.min(total, Math.max(1, Math.floor(input.firstPaintCount ?? DEFAULT_CHAT_FIRST_PAINT_COUNT)));
  const minReq = Math.max(0, Math.floor(input.minRequiredCount ?? 0));
  return Math.min(total, Math.max(limitByChars(0, firstPaint, FIRST_PAINT_CHARS, input.itemChars), minReq));
}

export function computeNextProgressiveStep(
  currentCount: number,
  targetCount: number,
  step = DEFAULT_CHAT_EXPAND_STEP,
  itemChars?: ItemCharsFromEnd,
): number {
  const safeTarget = Math.max(0, Math.floor(targetCount));
  const safeStep = Math.max(1, Math.floor(step));
  const current = Math.max(0, Math.floor(currentCount));
  return limitByChars(current, Math.min(safeTarget, current + safeStep), EXPAND_STEP_CHARS, itemChars);
}

export interface UseProgressiveChatWindowOptions {
  /** Stable conversation key; changing this synchronously resets frame 1 to `firstPaintCount`. */
  sessionKey: string;
  /** Total currently loaded items eligible for rendering. */
  totalCount: number;
  /** Number of tail items rendered synchronously on the first frame (default 18). */
  firstPaintCount?: number;
  /**
   * Steady-state rendered item cap once progressive hydration completes.
   * Pass `Infinity` when all loaded items should eventually be shown (Secretary / Relay),
   * or a finite window such as `60` when older loaded items remain behind a local loader (Group chat).
   */
  steadyCount: number;
  /** Optional minimum tail count needed immediately on frame 1 (e.g. saved non-bottom anchor). */
  minRequiredCount?: number;
  /** Items added per animation frame while expanding toward `steadyCount` (default 45). */
  step?: number;
  /** Lets long items count for more, so a frame never has to render dozens of long replies. */
  itemChars?: ItemCharsFromEnd;
  /** Called synchronously right before scheduling a progressive expansion commit (e.g. scroll snapshot). */
  onBeforeExpand?: () => void;
}

export interface UseProgressiveChatWindowResult {
  /** Number of tail items to render on this commit. */
  visibleCount: number;
  /** Immediately expand the visible window to at least `nextCount` (e.g. quote jump or load older). */
  expandToCount: (nextCount: number) => void;
}

/**
 * Progressive tail-window rendering hook for fast conversation switches.
 * - Frame 1 (synchronous in render when `sessionKey` changes): caps rendered items at `firstPaintCount`
 *   (default 18) so switching sessions never leaks the previous session's expanded limit.
 * - Subsequent frames (`requestAnimationFrame`): incrementally hydrates `+45` items/frame, fewer when
 *   they are long, until reaching `steadyCount`; cancels immediately if the user switches away.
 */
export function useProgressiveChatWindow({
  sessionKey,
  totalCount,
  firstPaintCount = DEFAULT_CHAT_FIRST_PAINT_COUNT,
  steadyCount,
  minRequiredCount = 0,
  step = DEFAULT_CHAT_EXPAND_STEP,
  itemChars,
  onBeforeExpand,
}: UseProgressiveChatWindowOptions): UseProgressiveChatWindowResult {
  const onBeforeExpandRef = useRef(onBeforeExpand);
  onBeforeExpandRef.current = onBeforeExpand;
  const itemCharsRef = useRef(itemChars);
  itemCharsRef.current = itemChars;

  const [state, setState] = useState<{ key: string; count: number; hydrated: boolean }>(() => ({
    key: sessionKey,
    count: computeInitialProgressiveCount({ totalCount, firstPaintCount, minRequiredCount, itemChars }),
    hydrated: false,
  }));

  const isSameKey = state.key === sessionKey;
  const initialCount = computeInitialProgressiveCount({ totalCount, firstPaintCount, minRequiredCount, itemChars });
  const finiteSteady = Number.isFinite(steadyCount);
  const targetCount = finiteSteady
    ? Math.min(totalCount, Math.max(Math.floor(steadyCount), initialCount))
    : totalCount;

  let visibleCount: number;
  if (totalCount <= 0) {
    visibleCount = 0;
  } else if (!isSameKey) {
    visibleCount = initialCount;
  } else if (!finiteSteady && state.hydrated) {
    visibleCount = totalCount;
  } else if (state.count <= 0) {
    visibleCount = initialCount;
  } else {
    visibleCount = Math.min(totalCount, Math.max(state.count, minRequiredCount));
  }

  useEffect(() => {
    if (totalCount <= 0) {
      if (state.key !== sessionKey || state.count !== 0 || state.hydrated) {
        setState({ key: sessionKey, count: 0, hydrated: false });
      }
      return;
    }

    // Sync state key after a session switch before scheduling progressive expansion.
    if (!isSameKey) {
      if (visibleCount >= targetCount) {
        setState({ key: sessionKey, count: visibleCount, hydrated: !finiteSteady });
        return;
      }
      const raf = window.requestAnimationFrame(() => {
        onBeforeExpandRef.current?.();
        const next = computeNextProgressiveStep(visibleCount, targetCount, step, itemCharsRef.current);
        setState({
          key: sessionKey,
          count: next,
          hydrated: !finiteSteady && next >= targetCount,
        });
      });
      return () => window.cancelAnimationFrame(raf);
    }

    if (visibleCount >= targetCount) {
      if (!finiteSteady && !state.hydrated) {
        setState({ key: sessionKey, count: visibleCount, hydrated: true });
      }
      return;
    }

    const raf = window.requestAnimationFrame(() => {
      onBeforeExpandRef.current?.();
      const next = computeNextProgressiveStep(visibleCount, targetCount, step, itemCharsRef.current);
      setState((prev) => {
        if (prev.key !== sessionKey) return prev;
        const merged = Math.max(prev.count, next);
        return {
          key: sessionKey,
          count: merged,
          hydrated: !finiteSteady && merged >= targetCount,
        };
      });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [sessionKey, isSameKey, totalCount, visibleCount, targetCount, finiteSteady, step, state.key, state.count, state.hydrated]);

  const expandToCount = useCallback(
    (nextCount: number) => {
      const target = Math.max(0, Math.floor(nextCount));
      setState((prev) => {
        const base = prev.key === sessionKey ? prev.count : 0;
        const merged = Math.max(base, target);
        return {
          key: sessionKey,
          count: merged,
          hydrated: !Number.isFinite(steadyCount) && merged >= totalCount,
        };
      });
    },
    [sessionKey, steadyCount, totalCount],
  );

  // Callers list this object in hook dependencies, so it must not change on every render.
  return useMemo(() => ({ visibleCount, expandToCount }), [visibleCount, expandToCount]);
}
