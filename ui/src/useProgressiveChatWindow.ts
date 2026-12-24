import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

export const DEFAULT_CHAT_FIRST_PAINT_COUNT = 18;
export const DEFAULT_CHAT_EXPAND_STEP = 45;
/** Enough text to fill any window; long messages further up can wait for the next frames. */
export const FIRST_PAINT_CHARS = 16_000;
/** Text one frame can lay out without a visible pause, also on a slow machine. */
export const EXPAND_STEP_CHARS = 40_000;
/** Conversations with more text than this mount the rest only when the reader scrolls up to it. */
export const AUTO_MOUNT_CHARS = 200_000;
const PRELOAD_SCREENS = 2;

/** Characters shown by the item at `index`, counted from the newest one. */
export type ItemCharsFromEnd = (index: number) => number;

export interface ProgressiveWindowCalcInput {
  totalCount: number;
  firstPaintCount?: number;
  minRequiredCount?: number;
  itemChars?: ItemCharsFromEnd;
}

/** Stops before `count` once the items after `from` hold `maxChars`; when `strictBudget` is true, checks before admitting each item after `from` so a single step never overshoots `maxChars`. */
function limitByChars(
  from: number,
  count: number,
  maxChars: number,
  itemChars?: ItemCharsFromEnd,
  strictBudget = false,
): number {
  if (!itemChars) return count;
  let chars = 0;
  for (let index = from; index < count; index += 1) {
    const nextChars = itemChars(index);
    if (strictBudget && index > from && chars + nextChars > maxChars) return index;
    chars += nextChars;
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
  return limitByChars(current, Math.min(safeTarget, current + safeStep), EXPAND_STEP_CHARS, itemChars, true);
}

export interface UseProgressiveChatWindowOptions {
  /** Stable conversation key; changing this synchronously resets frame 1 to `firstPaintCount`. */
  sessionKey: string;
  /** Total currently loaded items eligible for rendering. */
  totalCount: number;
  /** Optional key of the oldest loaded item; changing it while totalCount grows signals a top history prepend. */
  oldestItemKey?: string | number | null;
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
  /** The scroller holding the items; without it every item mounts on its own, however long they are. */
  scrollRef?: RefObject<HTMLElement | null>;
  /** Called synchronously right before scheduling a progressive expansion commit (e.g. scroll snapshot). */
  onBeforeExpand?: () => void;
}

export interface UseProgressiveChatWindowResult {
  /** Number of tail items to render on this commit. */
  visibleCount: number;
  /** Immediately expand the visible window to at least `nextCount`. */
  expandToCount: (nextCount: number) => void;
  /**
   * Prepares scrolling to the item at `index` (0 = oldest): true when it is rendered with enough above
   * it that arriving there does not mount more and interrupt the scroll, otherwise it renders next.
   */
  showItem: (index: number) => boolean;
}

interface ProgressiveWindowState {
  key: string;
  count: number;
  hydrated: boolean;
  deferMinRequired: boolean;
  lastTotalCount: number;
  lastOldestKey?: string | number | null;
}

/**
 * Progressive tail-window rendering hook for fast conversation switches.
 * - Frame 1 (synchronous in render when `sessionKey` changes): caps rendered items at `firstPaintCount`
 *   (default 18) so switching sessions never leaks the previous session's expanded limit.
 * - Subsequent frames (`requestAnimationFrame`): incrementally hydrates `+45` items/frame, fewer when
 *   they are long, until reaching `steadyCount`; cancels immediately if the user switches away.
 * - Distinguishes live tail appends from top history prepends so prepending large historical pages
 *   preserves the current tail window (including any already-visible anchor) and expands upward
 *   frame-by-frame under `EXPAND_STEP_CHARS` with `onBeforeExpand` locking the scroll anchor before every commit.
 * - Past `AUTO_MOUNT_CHARS` it goes on only while the viewport is near the oldest rendered item.
 */
export function useProgressiveChatWindow({
  sessionKey,
  totalCount,
  oldestItemKey,
  firstPaintCount = DEFAULT_CHAT_FIRST_PAINT_COUNT,
  steadyCount,
  minRequiredCount = 0,
  step = DEFAULT_CHAT_EXPAND_STEP,
  itemChars,
  scrollRef,
  onBeforeExpand,
}: UseProgressiveChatWindowOptions): UseProgressiveChatWindowResult {
  const onBeforeExpandRef = useRef(onBeforeExpand);
  onBeforeExpandRef.current = onBeforeExpand;
  const itemCharsRef = useRef(itemChars);
  itemCharsRef.current = itemChars;
  const totalCountRef = useRef(totalCount);
  totalCountRef.current = totalCount;
  const oldestItemKeyRef = useRef(oldestItemKey);
  oldestItemKeyRef.current = oldestItemKey;
  const steadyCountRef = useRef(steadyCount);
  steadyCountRef.current = steadyCount;

  const [state, setState] = useState<ProgressiveWindowState>(() => ({
    key: sessionKey,
    count: computeInitialProgressiveCount({ totalCount, firstPaintCount, minRequiredCount, itemChars }),
    hydrated: false,
    deferMinRequired: false,
    lastTotalCount: totalCount,
    lastOldestKey: oldestItemKey,
  }));

  const isSameKey = state.key === sessionKey;
  const initialCount = computeInitialProgressiveCount({ totalCount, firstPaintCount, minRequiredCount, itemChars });
  const finiteSteady = Number.isFinite(steadyCount);
  const targetCount = finiteSteady
    ? Math.min(totalCount, Math.max(Math.floor(steadyCount), initialCount))
    : totalCount;

  const delta = isSameKey ? totalCount - state.lastTotalCount : 0;
  const hasExplicitOldestKey = oldestItemKey !== undefined && state.lastOldestKey !== undefined && state.lastOldestKey !== null;
  const oldestChanged = isSameKey && hasExplicitOldestKey && oldestItemKey !== state.lastOldestKey;
  const isTopHistoryPrepend =
    isSameKey &&
    delta > 0 &&
    (oldestChanged ||
      (!hasExplicitOldestKey &&
        !finiteSteady &&
        state.hydrated &&
        computeNextProgressiveStep(state.count, totalCount, step, itemChars) < totalCount));
  const deferringPrepend = isSameKey && (isTopHistoryPrepend || (state.deferMinRequired && state.count < targetCount));

  let visibleCount: number;
  if (totalCount <= 0) {
    visibleCount = 0;
  } else if (!isSameKey) {
    visibleCount = initialCount;
  } else if (deferringPrepend) {
    // Keep the currently visible tail window stable across top history prepends (even when a saved
    // anchor adds extra preload rows to minRequiredCount); expand incrementally in rAF under EXPAND_STEP_CHARS.
    const liveTailDelta = !isTopHistoryPrepend && delta > 0 ? delta : 0;
    visibleCount = Math.min(totalCount, state.count + liveTailDelta);
  } else if (!finiteSteady && state.hydrated) {
    visibleCount = totalCount;
  } else if (state.count <= 0) {
    visibleCount = initialCount;
  } else {
    visibleCount = Math.min(totalCount, Math.max(state.count, minRequiredCount));
  }

  useEffect(() => {
    if (totalCount <= 0) {
      if (
        state.key !== sessionKey ||
        state.count !== 0 ||
        state.hydrated ||
        state.deferMinRequired ||
        state.lastTotalCount !== 0 ||
        state.lastOldestKey !== oldestItemKey
      ) {
        setState({
          key: sessionKey,
          count: 0,
          hydrated: false,
          deferMinRequired: false,
          lastTotalCount: 0,
          lastOldestKey: oldestItemKey,
        });
      }
      return;
    }

    if (visibleCount >= targetCount) {
      if (
        !isSameKey ||
        state.count !== visibleCount ||
        (!finiteSteady && !state.hydrated) ||
        state.deferMinRequired ||
        state.lastTotalCount !== totalCount ||
        state.lastOldestKey !== oldestItemKey
      ) {
        setState({
          key: sessionKey,
          count: visibleCount,
          hydrated: !finiteSteady,
          deferMinRequired: false,
          lastTotalCount: totalCount,
          lastOldestKey: oldestItemKey,
        });
      }
      return;
    }

    // If a conversation just received a top prepend, clear `hydrated`, defer extra anchor preload rows
    // into the rAF loop, and record new anchors so subsequent renders keep expanding incrementally.
    if (
      isTopHistoryPrepend &&
      (state.hydrated ||
        !state.deferMinRequired ||
        state.lastTotalCount !== totalCount ||
        state.lastOldestKey !== oldestItemKey)
    ) {
      setState({
        key: sessionKey,
        count: visibleCount,
        hydrated: false,
        deferMinRequired: true,
        lastTotalCount: totalCount,
        lastOldestKey: oldestItemKey,
      });
    }

    const expand = () => {
      onBeforeExpandRef.current?.();
      const next = computeNextProgressiveStep(visibleCount, targetCount, step, itemCharsRef.current);
      setState((prev) => {
        const count = prev.key === sessionKey ? Math.max(prev.count, next) : next;
        const stillDeferring = Boolean(prev.key === sessionKey && prev.deferMinRequired && count < minRequiredCount && count < targetCount);
        return {
          key: sessionKey,
          count,
          hydrated: !finiteSteady && count >= targetCount,
          deferMinRequired: stillDeferring,
          lastTotalCount: totalCount,
          lastOldestKey: oldestItemKey,
        };
      });
    };
    const automatic =
      visibleCount < minRequiredCount ||
      visibleCount < limitByChars(0, targetCount, AUTO_MOUNT_CHARS, itemCharsRef.current);
    const el = automatic ? null : scrollRef?.current;
    let raf = 0;
    const request = () => {
      if (raf || (el && el.scrollTop > PRELOAD_SCREENS * el.clientHeight)) return;
      raf = window.requestAnimationFrame(expand);
    };
    request();
    el?.addEventListener("scroll", request, { passive: true });
    return () => {
      window.cancelAnimationFrame(raf);
      el?.removeEventListener("scroll", request);
    };
  }, [
    sessionKey,
    isSameKey,
    isTopHistoryPrepend,
    totalCount,
    oldestItemKey,
    visibleCount,
    targetCount,
    minRequiredCount,
    finiteSteady,
    step,
    scrollRef,
    state.key,
    state.count,
    state.hydrated,
    state.deferMinRequired,
    state.lastTotalCount,
    state.lastOldestKey,
  ]);

  const expandToCount = useCallback(
    (nextCount: number) => {
      const target = Math.max(0, Math.floor(nextCount));
      setState((prev) => {
        const curTotal = totalCountRef.current;
        const base = prev.key === sessionKey ? prev.count : 0;
        const merged = Math.max(base, target);
        return {
          key: sessionKey,
          count: merged,
          hydrated: !Number.isFinite(steadyCountRef.current) && merged >= curTotal,
          deferMinRequired: false,
          lastTotalCount: curTotal,
          lastOldestKey: oldestItemKeyRef.current,
        };
      });
    },
    [sessionKey],
  );

  const showItem = useCallback(
    (index: number) => {
      const needed = computeNextProgressiveStep(totalCount - index, totalCount, step, itemCharsRef.current);
      if (visibleCount >= needed) return true;
      expandToCount(needed);
      return false;
    },
    [totalCount, visibleCount, step, expandToCount],
  );

  // Callers list this object in hook dependencies, so it must not change on every render.
  return useMemo(() => ({ visibleCount, expandToCount, showItem }), [visibleCount, expandToCount, showItem]);
}
