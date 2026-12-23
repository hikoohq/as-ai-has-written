import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { isTouchingChatBottom, NEAR_BOTTOM_PX, TOUCH_BOTTOM_PX } from "./chat-ux-helpers.js";
import { computeTailUnread, resolveVisibleAnchorId } from "./system-notice-pref.js";

export { computeTailUnread, isTouchingChatBottom, NEAR_BOTTOM_PX, resolveVisibleAnchorId, TOUCH_BOTTOM_PX };

export const CHAT_SCROLL_STORAGE_KEY = "written.scroll-anchors.v1";
export const CHAT_SCROLL_LRU_LIMIT = 50;
export const SHOW_FAB_DISTANCE_PX = 160;
/** Bubbles from a message that is about to be scrolled to, so following the newest message does not undo it. */
export const CHAT_JUMP_EVENT = "written-chat-jump";

const PERSIST_DEBOUNCE_MS = 150;
const SETTLE_WINDOW_MS = 300;
const PROGRAMMATIC_HOLD_MS = 100;
const JUMP_HOLD_MS = 1500;

export interface ChatScrollAnchorRecord {
  atBottom: boolean;
  anchorId?: string;
  anchorOffset?: number;
  scrollTop: number;
  lastSeenKey?: string;
  updatedAt: number;
}

export interface UseChatScrollAnchorOptions {
  /** Stable per-conversation key, e.g. `group:<wsId>` / `secretary:<id>`. */
  sessionKey: string;
  /** Scrollable viewport element ref. */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Ordered message/event keys (oldest -> newest) for unread tail count & positional fallback. */
  itemKeys: readonly string[];
  /** Optional unfiltered ordered keys (oldest -> newest) when a view filter hides subset items. */
  allItemKeys?: readonly string[];
  /** True only after initial data for `sessionKey` has loaded. Prevents writing empty state over saved anchors. */
  ready: boolean;
  /** Whether older unloaded history exists before `itemKeys[0]` (prevents zeroing unread when cursor overflows window). */
  hasMoreOlder?: boolean;
  /** Optional streaming/status signal that may grow scroll height while at bottom. */
  liveSignal?: unknown;
  /** Whether the host tab/bookmark is currently visible. Defaults to true. */
  visible?: boolean;
  /** Whether keyboard shortcuts are active for this view (false when own drawer/sub-dialog is open). Defaults to true. */
  active?: boolean;
  /** `"background"` yields to any modal/drawer/floating panel; `"dialog"` exempts its own `[aria-modal="true"]` ancestor. */
  modalScope?: "background" | "dialog";
  /** Optional callback fired when bottom-alignment state changes for `sessionKey`. */
  onAtBottomChange?: (atBottom: boolean) => void;
}

export interface UseChatScrollAnchorResult {
  showButton: boolean;
  unreadCount: number;
  atBottomRef: Readonly<RefObject<boolean>>;
  handleScroll: () => void;
  isProgrammaticScroll: () => boolean;
  scrollToBottom: (opts?: { behavior?: "smooth" | "auto" }) => void;
  beforePrepend: () => void;
}

const INTERACTIVE_END_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable='']",
  "[contenteditable='true']",
  "[role='textbox']",
  "[role='searchbox']",
  "[role='combobox']",
  "[role='listbox']",
  "[role='option']",
  "[role='menu']",
  "[role='menuitem']",
  "[role='menubar']",
  "[role='separator']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='tab']",
  "[role='tablist']",
  "[role='radio']",
  "[role='radiogroup']",
  "[role='tree']",
  "[role='grid']",
].join(",");

let memoryStore: Map<string, ChatScrollAnchorRecord> | null = null;
let persistTimer: number | null = null;

function isValidRecord(value: unknown): value is ChatScrollAnchorRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.atBottom === "boolean" &&
    typeof r.scrollTop === "number" &&
    Number.isFinite(r.scrollTop) &&
    r.scrollTop >= 0 &&
    typeof r.updatedAt === "number" &&
    Number.isFinite(r.updatedAt) &&
    (r.anchorId === undefined || typeof r.anchorId === "string") &&
    (r.anchorOffset === undefined || (typeof r.anchorOffset === "number" && Number.isFinite(r.anchorOffset))) &&
    (r.lastSeenKey === undefined || typeof r.lastSeenKey === "string")
  );
}

function getStore(): Map<string, ChatScrollAnchorRecord> {
  if (memoryStore) return memoryStore;
  const map = new Map<string, ChatScrollAnchorRecord>();
  try {
    const raw = window.localStorage.getItem(CHAT_SCROLL_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      const entries: Array<[string, ChatScrollAnchorRecord]> = [];
      if (Array.isArray(parsed)) {
        for (const row of parsed) {
          if (Array.isArray(row) && typeof row[0] === "string" && isValidRecord(row[1])) {
            entries.push([row[0], row[1]]);
          }
        }
      } else if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (isValidRecord(v)) entries.push([k, v]);
        }
      }
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const trimmed = entries.slice(-CHAT_SCROLL_LRU_LIMIT);
      for (const [k, v] of trimmed) map.set(k, v);
    }
  } catch {
    // Ignore corrupt or unavailable localStorage.
  }
  memoryStore = map;
  return map;
}

function flushStore(): void {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!memoryStore) return;
  try {
    window.localStorage.setItem(CHAT_SCROLL_STORAGE_KEY, JSON.stringify(Array.from(memoryStore.entries())));
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

function scheduleStoreFlush(): void {
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    flushStore();
  }, PERSIST_DEBOUNCE_MS);
}

function writeStoreRecord(key: string, record: ChatScrollAnchorRecord, immediate = false): void {
  if (!key) return;
  const store = getStore();
  store.delete(key);
  store.set(key, record);
  while (store.size > CHAT_SCROLL_LRU_LIMIT) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
  if (immediate) flushStore();
  else scheduleStoreFlush();
}

export function readChatScrollAnchor(sessionKey: string): ChatScrollAnchorRecord | null {
  if (!sessionKey) return null;
  const store = getStore();
  const found = store.get(sessionKey);
  if (!found) return null;
  // Refresh LRU order on read.
  store.delete(sessionKey);
  store.set(sessionKey, found);
  return found;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const hint = navigator.platform || navigator.userAgent || "";
  return /Mac|iPhone|iPad|iPod/i.test(hint);
}

export function isReducedMotionPreferred(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.dataset.spReducedMotion === "true") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function distanceFromBottom(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

function clampScrollTop(el: HTMLElement, top: number): number {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  return Math.min(max, Math.max(0, top));
}

const ANCHOR_SELECTOR = "[data-msg-id], [data-scroll-anchor]";

/**
 * Messages inside a folded group have no position of their own. The whole page is inert as well while it
 * shows a cached conversation, and the reading position must be restored right then.
 */
function isInsideFold(container: HTMLElement, el: HTMLElement): boolean {
  const inert = el.closest("[inert]");
  return inert !== null && container.contains(inert);
}

function collectAnchorNodes(
  container: HTMLElement,
  itemKeys: readonly string[],
): Array<{ id: string; el: HTMLElement }> {
  const explicit = container.querySelectorAll<HTMLElement>(ANCHOR_SELECTOR);
  if (explicit.length > 0) {
    const list: Array<{ id: string; el: HTMLElement }> = [];
    for (const el of explicit) {
      if (isInsideFold(container, el)) continue;
      const id = el.dataset.msgId || el.dataset.scrollAnchor;
      if (id) list.push({ id, el });
    }
    if (list.length > 0) return list;
  }
  if (itemKeys.length > 0) {
    const articles = container.querySelectorAll<HTMLElement>("article.spt-message:not(.spt-message--live)");
    if (articles.length === itemKeys.length) {
      const list: Array<{ id: string; el: HTMLElement }> = [];
      for (let i = 0; i < articles.length; i++) {
        list.push({ id: itemKeys[i], el: articles[i] });
      }
      return list;
    }
  }
  return [];
}

/** Asked on every streamed frame, so it must not walk all messages just to learn the first one. */
function firstAnchorId(container: HTMLElement, itemKeys: readonly string[]): string | undefined {
  const first = container.querySelector<HTMLElement>(ANCHOR_SELECTOR);
  const id = first && !isInsideFold(container, first) ? first.dataset.msgId || first.dataset.scrollAnchor : undefined;
  return id || collectAnchorNodes(container, itemKeys)[0]?.id;
}

function captureVisibleAnchor(
  container: HTMLElement,
  itemKeys: readonly string[],
): { anchorId?: string; anchorOffset?: number } {
  const nodes = collectAnchorNodes(container, itemKeys);
  if (nodes.length === 0) return {};
  const boxTop = container.getBoundingClientRect().top;
  for (const node of nodes) {
    const rect = node.el.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.bottom > boxTop + 1) {
      return {
        anchorId: node.id,
        anchorOffset: Math.round((rect.top - boxTop) * 10) / 10,
      };
    }
  }
  const last = nodes[nodes.length - 1];
  const rect = last.el.getBoundingClientRect();
  return {
    anchorId: last.id,
    anchorOffset: Math.round((rect.top - boxTop) * 10) / 10,
  };
}

function applySavedAnchor(
  container: HTMLElement,
  record: ChatScrollAnchorRecord,
  itemKeys: readonly string[],
  fallbackToScrollTop = true,
  allItemKeys?: readonly string[],
): boolean {
  if (record.anchorId) {
    const nodes = collectAnchorNodes(container, itemKeys);
    const directMatch = nodes.find((node) => node.id === record.anchorId);
    const mappedId = directMatch
      ? record.anchorId
      : resolveVisibleAnchorId(record.anchorId, itemKeys, allItemKeys);
    const match = directMatch ?? (mappedId ? nodes.find((node) => node.id === mappedId) : undefined);
    if (match) {
      const boxTop = container.getBoundingClientRect().top;
      const nodeTop = match.el.getBoundingClientRect().top;
      const desiredOffset = directMatch ? (record.anchorOffset ?? 0) : 0;
      const nextTop = container.scrollTop + (nodeTop - boxTop) - desiredOffset;
      container.scrollTop = clampScrollTop(container, nextTop);
      return true;
    }
  }
  if (fallbackToScrollTop && !record.anchorId) {
    container.scrollTop = clampScrollTop(container, record.scrollTop);
  }
  return false;
}

function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  return el.getClientRects().length > 0;
}

function hasBlockingOverlay(
  scrollEl: HTMLElement | null,
  modalScope: "background" | "dialog",
): boolean {
  if (modalScope === "dialog") {
    const ownDialog = scrollEl?.closest<HTMLElement>("[aria-modal='true']") ?? null;
    for (const modal of document.querySelectorAll("[aria-modal='true']")) {
      if (modal !== ownDialog && isElementVisible(modal)) return true;
    }
    for (const pop of document.querySelectorAll(".paper-popover, [role='menu'], [role='listbox']")) {
      if (isElementVisible(pop)) return true;
    }
    return false;
  }

  for (const el of document.querySelectorAll(
    "[aria-modal='true'], .written-floating-panel, .paper-popover, [role='menu'], [role='listbox']",
  )) {
    if (isElementVisible(el)) return true;
  }
  return false;
}

function isEndBlockedTarget(target: EventTarget | null): boolean {
  const el =
    target instanceof HTMLElement
      ? target
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  return Boolean(el.closest(INTERACTIVE_END_SELECTOR));
}

export function useChatScrollAnchor({
  sessionKey,
  scrollRef,
  itemKeys,
  allItemKeys,
  ready,
  hasMoreOlder = false,
  liveSignal,
  visible = true,
  active = true,
  modalScope = "background",
  onAtBottomChange,
}: UseChatScrollAnchorOptions): UseChatScrollAnchorResult {
  const [showButton, setShowButton] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  const sessionKeyRef = useRef(sessionKey);
  const itemKeysRef = useRef(itemKeys);
  const allItemKeysRef = useRef(allItemKeys);
  const readyRef = useRef(ready);
  const hasMoreOlderRef = useRef(hasMoreOlder);
  const visibleRef = useRef(visible);
  const activeRef = useRef(active);
  const modalScopeRef = useRef(modalScope);
  const onAtBottomChangeRef = useRef(onAtBottomChange);
  onAtBottomChangeRef.current = onAtBottomChange;

  const atBottomRef = useRef(true);
  const lastReportedAtBottomRef = useRef<{ key: string; value: boolean } | null>(null);
  const lastSeenKeyRef = useRef<string | undefined>(undefined);
  const restoredKeyRef = useRef<string | null>(null);
  const headAnchorIdRef = useRef<string | undefined>(undefined);
  const stableHeightRef = useRef(0);
  const showButtonRef = useRef(false);
  const programmaticRef = useRef(false);
  const programmaticTimerRef = useRef<number | null>(null);
  const smoothToBottomRef = useRef(false);
  const jumpingRef = useRef(false);
  const lastProgrammaticTopRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const restoreRafRef = useRef<number | null>(null);
  const settleCleanupRef = useRef<(() => void) | null>(null);
  const syncObservedRef = useRef<(() => void) | null>(null);
  const prependSnapshotRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const prevVisibleRef = useRef(visible);

  const updateShowButton = useCallback((next: boolean) => {
    if (showButtonRef.current !== next) {
      showButtonRef.current = next;
      setShowButton(next);
    }
  }, []);

  const updateAtBottom = useCallback((next: boolean) => {
    if (next && jumpingRef.current) return;
    atBottomRef.current = next;
    const key = sessionKeyRef.current;
    const prev = lastReportedAtBottomRef.current;
    if (!prev || prev.key !== key || prev.value !== next) {
      lastReportedAtBottomRef.current = { key, value: next };
      onAtBottomChangeRef.current?.(next);
    }
  }, []);

  const cancelBottomSettle = useCallback(() => {
    if (settleCleanupRef.current) {
      settleCleanupRef.current();
      settleCleanupRef.current = null;
    }
  }, []);

  const cancelRestoreRaf = useCallback(() => {
    if (restoreRafRef.current !== null) {
      window.cancelAnimationFrame(restoreRafRef.current);
      restoreRafRef.current = null;
    }
  }, []);

  const runProgrammaticScroll = useCallback((el: HTMLElement, fn: () => void, holdMs = PROGRAMMATIC_HOLD_MS) => {
    programmaticRef.current = true;
    fn();
    lastProgrammaticTopRef.current = el.scrollTop;
    lastScrollTopRef.current = el.scrollTop;
    if (programmaticTimerRef.current !== null) window.clearTimeout(programmaticTimerRef.current);
    programmaticTimerRef.current = window.setTimeout(() => {
      programmaticTimerRef.current = null;
      programmaticRef.current = false;
      if (smoothToBottomRef.current) {
        smoothToBottomRef.current = false;
        const node = scrollRef.current;
        if (node && atBottomRef.current && distanceFromBottom(node) > 1) {
          node.scrollTop = node.scrollHeight;
          lastProgrammaticTopRef.current = node.scrollTop;
          lastScrollTopRef.current = node.scrollTop;
        }
      }
    }, holdMs);
  }, [scrollRef]);

  const captureSnapshot = useCallback((key: string, immediate: boolean) => {
    if (!key || restoredKeyRef.current !== key || !readyRef.current) return;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0 || el.scrollHeight <= 0) return;
    stableHeightRef.current = el.clientHeight;

    const keys = itemKeysRef.current;
    const latestKey = keys.length > 0 ? keys[keys.length - 1] : undefined;
    const dist = distanceFromBottom(el);
    const isAtBottom = !jumpingRef.current && (dist <= 2 || (atBottomRef.current && dist <= NEAR_BOTTOM_PX));
    atBottomRef.current = isAtBottom;

    if (isAtBottom) {
      if (latestKey) lastSeenKeyRef.current = latestKey;
      writeStoreRecord(
        key,
        {
          atBottom: true,
          scrollTop: Math.round(el.scrollTop),
          ...(lastSeenKeyRef.current ? { lastSeenKey: lastSeenKeyRef.current } : {}),
          updatedAt: Date.now(),
        },
        immediate,
      );
      return;
    }

    const { anchorId, anchorOffset } = captureVisibleAnchor(el, keys);
    writeStoreRecord(
      key,
      {
        atBottom: false,
        ...(anchorId ? { anchorId, anchorOffset } : {}),
        scrollTop: Math.round(el.scrollTop),
        ...(lastSeenKeyRef.current ? { lastSeenKey: lastSeenKeyRef.current } : {}),
        updatedAt: Date.now(),
      },
      immediate,
    );
  }, [scrollRef]);

  const startBottomSettle = useCallback((el: HTMLElement) => {
    cancelBottomSettle();
    const cancelOnUserUp = () => {
      cancelBottomSettle();
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) cancelOnUserUp();
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", cancelOnUserUp, { passive: true });
    el.addEventListener("touchmove", cancelOnUserUp, { passive: true });
    el.addEventListener("pointerdown", cancelOnUserUp, { passive: true });

    const pin = () => {
      if (!atBottomRef.current || !visibleRef.current) {
        cancelBottomSettle();
        return;
      }
      if (el.clientHeight <= 0) return;
      runProgrammaticScroll(el, () => {
        el.scrollTop = el.scrollHeight;
      });
    };

    const raf = window.requestAnimationFrame(pin);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        pin();
      });
      ro.observe(el);
      for (const child of el.children) ro.observe(child);
    }
    const timer = window.setTimeout(() => {
      cancelBottomSettle();
    }, SETTLE_WINDOW_MS);

    settleCleanupRef.current = () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      ro?.disconnect();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", cancelOnUserUp);
      el.removeEventListener("touchmove", cancelOnUserUp);
      el.removeEventListener("pointerdown", cancelOnUserUp);
    };
  }, [cancelBottomSettle, runProgrammaticScroll]);

  const scrollToBottom = useCallback(
    (opts?: { behavior?: "smooth" | "auto" }) => {
      const el = scrollRef.current;
      const key = sessionKeyRef.current;
      const keys = itemKeysRef.current;
      const latestKey = keys.length > 0 ? keys[keys.length - 1] : undefined;

      cancelBottomSettle();
      cancelRestoreRaf();
      jumpingRef.current = false;
      updateAtBottom(true);
      if (latestKey) lastSeenKeyRef.current = latestKey;
      setUnreadCount(0);
      updateShowButton(false);

      if (!el || el.clientHeight <= 0) {
        if (restoredKeyRef.current === key && readyRef.current) {
          writeStoreRecord(
            key,
            {
              atBottom: true,
              scrollTop: 0,
              ...(lastSeenKeyRef.current ? { lastSeenKey: lastSeenKeyRef.current } : {}),
              updatedAt: Date.now(),
            },
            false,
          );
        }
        return;
      }

      const wantSmooth =
        opts?.behavior === "smooth" && !isReducedMotionPreferred() && distanceFromBottom(el) > NEAR_BOTTOM_PX;
      if (wantSmooth) {
        smoothToBottomRef.current = true;
        runProgrammaticScroll(
          el,
          () => {
            el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          },
          420,
        );
      } else {
        smoothToBottomRef.current = false;
        runProgrammaticScroll(el, () => {
          el.scrollTop = el.scrollHeight;
        });
      }

      if (restoredKeyRef.current === key && readyRef.current) {
        writeStoreRecord(
          key,
          {
            atBottom: true,
            scrollTop: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
            ...(lastSeenKeyRef.current ? { lastSeenKey: lastSeenKeyRef.current } : {}),
            updatedAt: Date.now(),
          },
          false,
        );
      }
    },
    [cancelBottomSettle, cancelRestoreRaf, runProgrammaticScroll, scrollRef, updateShowButton],
  );

  const beforePrepend = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    cancelBottomSettle();
    cancelRestoreRaf();
    prependSnapshotRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
  }, [cancelBottomSettle, cancelRestoreRaf, scrollRef]);

  const isProgrammaticScroll = useCallback(
    () => programmaticRef.current || smoothToBottomRef.current || restoredKeyRef.current !== sessionKeyRef.current,
    [],
  );

  // Save previous session synchronously BEFORE overwriting itemKeysRef / readyRef.
  if (sessionKeyRef.current !== sessionKey) {
    captureSnapshot(sessionKeyRef.current, true);
    sessionKeyRef.current = sessionKey;
    restoredKeyRef.current = null;
    headAnchorIdRef.current = undefined;
    prependSnapshotRef.current = null;
    smoothToBottomRef.current = false;
    const saved = readChatScrollAnchor(sessionKey);
    atBottomRef.current = saved ? saved.atBottom : true;
    lastSeenKeyRef.current = saved?.lastSeenKey;
  } else if (
    scrollRafRef.current !== null &&
    restoredKeyRef.current === sessionKey &&
    readyRef.current &&
    visibleRef.current &&
    !atBottomRef.current
  ) {
    captureSnapshot(sessionKey, false);
  }
  itemKeysRef.current = itemKeys;
  allItemKeysRef.current = allItemKeys;
  readyRef.current = ready;
  hasMoreOlderRef.current = hasMoreOlder;
  visibleRef.current = visible;
  activeRef.current = active;
  modalScopeRef.current = modalScope;

  // Reset UI button/unread state on sessionKey switch, and snapshot synchronously before DOM removal on unmount.
  useLayoutEffect(() => {
    cancelBottomSettle();
    cancelRestoreRaf();
    const saved = readChatScrollAnchor(sessionKey);
    updateAtBottom(saved ? saved.atBottom : true);
    lastSeenKeyRef.current = saved?.lastSeenKey;
    showButtonRef.current = false;
    setShowButton(false);
    setUnreadCount(0);
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      const node = scrollRef.current;
      const intact =
        Boolean(node) &&
        node!.clientHeight > 0 &&
        (stableHeightRef.current === 0 || Math.abs(node!.clientHeight - stableHeightRef.current) <= 2);
      if (intact) captureSnapshot(sessionKey, true);
      else flushStore();
      cancelBottomSettle();
      cancelRestoreRaf();
    };
  }, [sessionKey, captureSnapshot, cancelBottomSettle, cancelRestoreRaf, scrollRef]);

  // Persistent sticky-bottom ResizeObserver (covers streaming growth, media/code layout, and composer/quote tray resizing).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !ready || !visible || typeof ResizeObserver === "undefined") {
      syncObservedRef.current = null;
      return;
    }
    const observed = new Set<Element>();
    const ro = new ResizeObserver(() => {
      if (el.clientHeight > 0) stableHeightRef.current = el.clientHeight;
      if (!visibleRef.current || !readyRef.current) return;
      if (restoredKeyRef.current !== sessionKeyRef.current || prependSnapshotRef.current) return;
      if (smoothToBottomRef.current || el.clientHeight <= 0) return;
      const curDist = distanceFromBottom(el);
      if (!atBottomRef.current) {
        // Container grew or content shrank so the user is now at the bottom: immediately hide the ↓ button.
        if (curDist <= TOUCH_BOTTOM_PX) {
          updateAtBottom(true);
          const keys = itemKeysRef.current;
          if (keys.length > 0) lastSeenKeyRef.current = keys[keys.length - 1];
          setUnreadCount(0);
          updateShowButton(false);
        }
        return;
      }
      if (curDist > 1) {
        runProgrammaticScroll(el, () => {
          el.scrollTop = el.scrollHeight;
        });
      }
    });
    const syncChildren = () => {
      for (const child of el.children) {
        if (!observed.has(child)) {
          observed.add(child);
          ro.observe(child);
        }
      }
      for (const node of Array.from(observed)) {
        if (node !== el && !el.contains(node)) {
          ro.unobserve(node);
          observed.delete(node);
        }
      }
    };
    observed.add(el);
    ro.observe(el);
    syncChildren();
    syncObservedRef.current = syncChildren;
    return () => {
      syncObservedRef.current = null;
      ro.disconnect();
      observed.clear();
    };
  }, [scrollRef, sessionKey, ready, visible, runProgrammaticScroll]);

  // Interrupt sticky/smooth/post-restore auto-scroll immediately if user actively scrolls up.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const interruptAuto = (disengageBottom: boolean) => {
      cancelBottomSettle();
      cancelRestoreRaf();
      if (smoothToBottomRef.current) {
        smoothToBottomRef.current = false;
        programmaticRef.current = false;
      }
      if (disengageBottom) {
        programmaticRef.current = false;
        atBottomRef.current = false;
        if (el.scrollHeight > el.clientHeight + 2 && el.scrollTop > 0) {
          updateAtBottom(false);
        }
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) interruptAuto(true);
    };
    const onTouchOrPointer = () => interruptAuto(false);
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchOrPointer, { passive: true });
    el.addEventListener("pointerdown", onTouchOrPointer, { passive: true });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchOrPointer);
      el.removeEventListener("pointerdown", onTouchOrPointer);
    };
  }, [scrollRef, sessionKey, ready, cancelBottomSettle, cancelRestoreRaf]);

  // Flush synchronously on pagehide / hidden tab.
  useEffect(() => {
    const onPageHide = () => captureSnapshot(sessionKeyRef.current, true);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") captureSnapshot(sessionKeyRef.current, true);
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
      if (programmaticTimerRef.current !== null) window.clearTimeout(programmaticTimerRef.current);
    };
  }, [captureSnapshot]);

  // Bookmark visibility transitions: snapshot on hide; settle only when atBottom on reveal.
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (wasVisible && !visible) {
      captureSnapshot(sessionKeyRef.current, true);
      cancelBottomSettle();
      return;
    }
    if (!wasVisible && visible && restoredKeyRef.current === sessionKeyRef.current) {
      const el = scrollRef.current;
      if (!el || el.clientHeight <= 0) return;
      if (atBottomRef.current) {
        runProgrammaticScroll(el, () => {
          el.scrollTop = el.scrollHeight;
        });
        startBottomSettle(el);
      } else {
        const saved = readChatScrollAnchor(sessionKeyRef.current);
        if (saved && !saved.atBottom) {
          runProgrammaticScroll(el, () => {
            applySavedAnchor(el, saved, itemKeysRef.current, true, allItemKeysRef.current);
          });
        }
        headAnchorIdRef.current = firstAnchorId(el, itemKeysRef.current);
        const dist = distanceFromBottom(el);
        updateShowButton(dist > SHOW_FAB_DISTANCE_PX);
        setUnreadCount(
          computeTailUnread(
            itemKeysRef.current,
            lastSeenKeyRef.current,
            hasMoreOlderRef.current,
            allItemKeysRef.current,
          ),
        );
      }
    }
  }, [visible, captureSnapshot, cancelBottomSettle, runProgrammaticScroll, scrollRef, startBottomSettle, updateShowButton]);

  const firstItemKey = itemKeys.length > 0 ? itemKeys[0] : undefined;
  const latestItemKey = itemKeys.length > 0 ? itemKeys[itemKeys.length - 1] : undefined;

  // Initial restore + prepend preservation + live follow/unread updates.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!sessionKey || !ready || !visible || !el || el.clientHeight <= 0) return;
    stableHeightRef.current = el.clientHeight;
    syncObservedRef.current?.();

    // 1. Prepend preservation (older messages inserted above current reading position).
    if (prependSnapshotRef.current) {
      const { scrollHeight, scrollTop } = prependSnapshotRef.current;
      prependSnapshotRef.current = null;
      const delta = el.scrollHeight - scrollHeight;
      if (delta > 0) {
        runProgrammaticScroll(el, () => {
          el.scrollTop = scrollTop + delta;
        });
      }
      headAnchorIdRef.current = firstAnchorId(el, itemKeys);
      return;
    }

    // 2. Initial restore for this sessionKey (runs strictly once per key when ready & visible).
    if (restoredKeyRef.current !== sessionKey) {
      const saved = readChatScrollAnchor(sessionKey);
      const shouldBeBottom = saved ? saved.atBottom : true;
      updateAtBottom(shouldBeBottom);
      lastSeenKeyRef.current = saved?.lastSeenKey ?? (shouldBeBottom ? latestItemKey : undefined);

      if (shouldBeBottom) {
        runProgrammaticScroll(el, () => {
          el.scrollTop = el.scrollHeight;
        });
        if (latestItemKey) lastSeenKeyRef.current = latestItemKey;
        updateShowButton(false);
        setUnreadCount(0);
        headAnchorIdRef.current = firstAnchorId(el, itemKeys);
        restoredKeyRef.current = sessionKey;
        startBottomSettle(el);
      } else {
        let matched = false;
        runProgrammaticScroll(el, () => {
          matched = applySavedAnchor(el, saved!, itemKeys, true, allItemKeysRef.current);
        });
        const dist = distanceFromBottom(el);
        const nowAtBottom = matched ? dist <= 2 : dist <= NEAR_BOTTOM_PX;
        updateAtBottom(nowAtBottom);
        if (nowAtBottom && latestItemKey) {
          lastSeenKeyRef.current = latestItemKey;
          setUnreadCount(0);
          updateShowButton(false);
        } else {
          updateShowButton(dist > SHOW_FAB_DISTANCE_PX);
          setUnreadCount(
            computeTailUnread(itemKeys, lastSeenKeyRef.current, hasMoreOlderRef.current, allItemKeysRef.current),
          );
        }
        headAnchorIdRef.current = firstAnchorId(el, itemKeys);
        restoredKeyRef.current = sessionKey;
        cancelRestoreRaf();
        restoreRafRef.current = window.requestAnimationFrame(() => {
          restoreRafRef.current = null;
          const node = scrollRef.current;
          if (!node || restoredKeyRef.current !== sessionKey || atBottomRef.current) return;
          runProgrammaticScroll(node, () => {
            applySavedAnchor(node, saved!, itemKeysRef.current, true, allItemKeysRef.current);
          });
          const nextDist = distanceFromBottom(node);
          updateShowButton(nextDist > SHOW_FAB_DISTANCE_PX);
          setUnreadCount(
            computeTailUnread(
              itemKeysRef.current,
              lastSeenKeyRef.current,
              hasMoreOlderRef.current,
              allItemKeysRef.current,
            ),
          );
        });
      }
      return;
    }

    // 3. Subsequent content updates (new messages / liveTurn deltas).
    const firstRenderedId = firstAnchorId(el, itemKeys);
    const prevHeadId = headAnchorIdRef.current;
    headAnchorIdRef.current = firstRenderedId;
    if (atBottomRef.current) {
      runProgrammaticScroll(el, () => {
        el.scrollTop = el.scrollHeight;
      });
      if (latestItemKey) lastSeenKeyRef.current = latestItemKey;
      setUnreadCount(0);
      updateShowButton(false);
    } else {
      if (prevHeadId && firstRenderedId && prevHeadId !== firstRenderedId) {
        const saved = readChatScrollAnchor(sessionKey);
        if (saved && !saved.atBottom && saved.anchorId) {
          runProgrammaticScroll(el, () => {
            applySavedAnchor(el, saved, itemKeys, false, allItemKeysRef.current);
          });
        }
      }
      const dist = distanceFromBottom(el);
      updateShowButton(dist > SHOW_FAB_DISTANCE_PX);
      setUnreadCount(
        computeTailUnread(itemKeys, lastSeenKeyRef.current, hasMoreOlderRef.current, allItemKeysRef.current),
      );
    }
  }, [
    sessionKey,
    ready,
    hasMoreOlder,
    visible,
    itemKeys.length,
    firstItemKey,
    latestItemKey,
    liveSignal,
    scrollRef,
    runProgrammaticScroll,
    startBottomSettle,
    cancelRestoreRaf,
    updateShowButton,
  ]);

  const handleScroll = useCallback(() => {
    const key = sessionKeyRef.current;
    if (restoredKeyRef.current !== key || !readyRef.current || !visibleRef.current) return;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0 || el.scrollHeight <= 0) return;
    stableHeightRef.current = el.clientHeight;

    const dist = distanceFromBottom(el);
    const prevTop = lastScrollTopRef.current;
    const curTop = el.scrollTop;
    const scrollingUp = curTop < prevTop - 1;
    const scrollingDown = curTop > prevTop + 1;
    lastScrollTopRef.current = curTop;

    if (smoothToBottomRef.current) {
      if (scrollingUp) {
        smoothToBottomRef.current = false;
        programmaticRef.current = false;
        updateAtBottom(false);
      } else if (dist <= TOUCH_BOTTOM_PX) {
        smoothToBottomRef.current = false;
        programmaticRef.current = false;
        updateAtBottom(true);
        const keys = itemKeysRef.current;
        if (keys.length > 0) lastSeenKeyRef.current = keys[keys.length - 1];
        setUnreadCount(0);
        updateShowButton(false);
        captureSnapshot(key, false);
        return;
      } else {
        return;
      }
    }

    if (programmaticRef.current) {
      // Detect genuine user scrollbar drag upward even during hold window.
      if (curTop < lastProgrammaticTopRef.current - 4) {
        programmaticRef.current = false;
        updateAtBottom(false);
        cancelBottomSettle();
        cancelRestoreRaf();
      } else {
        return;
      }
    } else if (dist <= TOUCH_BOTTOM_PX) {
      updateAtBottom(true);
      updateShowButton(false);
    } else if (scrollingUp && dist > 4) {
      updateAtBottom(false);
    } else if (scrollingDown && dist <= NEAR_BOTTOM_PX) {
      updateAtBottom(true);
    } else if (dist > NEAR_BOTTOM_PX) {
      updateAtBottom(false);
    }

    if (prependSnapshotRef.current) {
      prependSnapshotRef.current = { scrollHeight: el.scrollHeight, scrollTop: curTop };
    }

    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const node = scrollRef.current;
      const curKey = sessionKeyRef.current;
      if (!node || restoredKeyRef.current !== curKey || !readyRef.current || !visibleRef.current) return;
      if (node.clientHeight <= 0 || node.scrollHeight <= 0) return;

      const curDist = distanceFromBottom(node);
      const isNearBottom = isTouchingChatBottom(curDist, atBottomRef.current);
      updateAtBottom(isNearBottom);

      if (isNearBottom) {
        const keys = itemKeysRef.current;
        if (keys.length > 0) lastSeenKeyRef.current = keys[keys.length - 1];
        setUnreadCount(0);
        updateShowButton(false);
      } else {
        if (curDist > SHOW_FAB_DISTANCE_PX) updateShowButton(true);
        // Hysteresis band [80px, 160px]: keep current showButton state until crossing <80 or >160.
        setUnreadCount(
          computeTailUnread(
            itemKeysRef.current,
            lastSeenKeyRef.current,
            hasMoreOlderRef.current,
            allItemKeysRef.current,
          ),
        );
      }

      captureSnapshot(curKey, false);
    });
  }, [cancelBottomSettle, cancelRestoreRaf, captureSnapshot, scrollRef, updateShowButton]);

  // A jump leaves the bottom slowly, so until it ends new content must not count as "still at the bottom".
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let timer = 0;
    const end = () => {
      window.clearTimeout(timer);
      if (!jumpingRef.current) return;
      jumpingRef.current = false;
      handleScroll();
    };
    const start = () => {
      cancelBottomSettle();
      cancelRestoreRaf();
      smoothToBottomRef.current = false;
      programmaticRef.current = false;
      jumpingRef.current = true;
      updateAtBottom(false);
      // Rows mounted for the jump are no reason to go back to the previous reading position.
      headAnchorIdRef.current = firstAnchorId(el, itemKeysRef.current);
      window.clearTimeout(timer);
      timer = window.setTimeout(end, JUMP_HOLD_MS);
    };
    el.addEventListener(CHAT_JUMP_EVENT, start);
    el.addEventListener("scrollend", end);
    return () => {
      window.clearTimeout(timer);
      jumpingRef.current = false;
      el.removeEventListener(CHAT_JUMP_EVENT, start);
      el.removeEventListener("scrollend", end);
    };
  }, [scrollRef, sessionKey, ready, cancelBottomSettle, cancelRestoreRaf, handleScroll, updateAtBottom]);

  // View-scoped keyboard shortcuts (Cmd+Shift+ArrowDown / Ctrl+Shift+End, and non-input End).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (!activeRef.current || !visibleRef.current) return;
      if (restoredKeyRef.current !== sessionKeyRef.current || !readyRef.current) return;
      const el = scrollRef.current;
      if (!el || el.clientHeight <= 0) return;

      const mac = isMacPlatform();
      const isPrimaryJump = mac
        ? event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey && event.key === "ArrowDown"
        : event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && event.key === "End";
      const isPlainEnd =
        !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "End";

      if (!isPrimaryJump && !isPlainEnd) return;
      if (hasBlockingOverlay(el, modalScopeRef.current)) return;
      if (isPlainEnd && isEndBlockedTarget(event.target)) return;

      event.preventDefault();
      scrollToBottom({ behavior: "smooth" });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scrollRef, scrollToBottom]);

  return useMemo(
    () => ({
      showButton,
      unreadCount,
      atBottomRef,
      handleScroll,
      isProgrammaticScroll,
      scrollToBottom,
      beforePrepend,
    }),
    [showButton, unreadCount, handleScroll, isProgrammaticScroll, scrollToBottom, beforePrepend],
  );
}
