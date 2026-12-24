import type { MessageQuote } from "./types.js";
import { CHAT_JUMP_EVENT } from "./useChatScrollAnchor.js";

export const MAX_DRAFT_QUOTES = 20;
export const MAX_QUOTE_EXCERPT = 2000;
export const MAX_QUOTE_NOTE = 1000;
export const MAX_QUOTE_ANCHOR = 32;
export const QUOTE_FLASH_MS = 1600;
export const QUOTE_HIGHLIGHT_NAME = "hikoo-quote-flash";

export interface DraftQuoteItem extends MessageQuote {
  localId: string;
  /** Original sender member id in group chat (for accurate recipient preview only). */
  sourceFrom?: string;
}

let nextLocalQuoteSeq = 1;

export function makeDraftQuoteId(): string {
  return `q-${Date.now()}-${nextLocalQuoteSeq++}`;
}

function clipText(raw: string, maxLen: number): string {
  const chars = Array.from(raw);
  return chars.length > maxLen ? chars.slice(0, maxLen).join("") : raw;
}

export function normalizeDraftQuoteInput(
  input: Omit<DraftQuoteItem, "localId">,
): DraftQuoteItem | null {
  const excerpt = clipText(input.excerpt.trim(), MAX_QUOTE_EXCERPT);
  if (!excerpt) return null;
  const prefix = input.prefix ? clipText(input.prefix, MAX_QUOTE_ANCHOR) : undefined;
  const suffix = input.suffix ? clipText(input.suffix, MAX_QUOTE_ANCHOR) : undefined;
  const note = input.note ? clipText(input.note, MAX_QUOTE_NOTE) : "";
  return {
    localId: makeDraftQuoteId(),
    messageId: input.messageId,
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
    ...(input.author?.trim() ? { author: input.author.trim().slice(0, 120) } : {}),
    excerpt,
    ...(note ? { note } : {}),
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    ...(input.whole ? { whole: true } : {}),
    ...(input.sourceFrom ? { sourceFrom: input.sourceFrom } : {}),
  };
}

/**
 * Appends a quote to the active multi-quote queue, deduplicating identical
 * whole-message or same-excerpt/prefix quotes and enforcing the 20-item cap.
 */
export function appendDraftQuote(
  prev: readonly DraftQuoteItem[],
  incoming: Omit<DraftQuoteItem, "localId">,
): { list: DraftQuoteItem[]; targetId: string | null; capped: boolean } {
  const normalized = normalizeDraftQuoteInput(incoming);
  if (!normalized) return { list: [...prev], targetId: null, capped: false };
  const existing = prev.find((item) => {
    if (item.messageId !== normalized.messageId) return false;
    if (normalized.whole && item.whole) return true;
    return !normalized.whole && !item.whole && item.excerpt === normalized.excerpt && (item.prefix ?? "") === (normalized.prefix ?? "");
  });
  if (existing) return { list: [...prev], targetId: existing.localId, capped: false };
  if (prev.length >= MAX_DRAFT_QUOTES) return { list: [...prev], targetId: null, capped: true };
  return { list: [...prev, normalized], targetId: normalized.localId, capped: false };
}

export function hasAnyQuoteNote(items: readonly Pick<MessageQuote, "note">[]): boolean {
  return items.some((item) => Boolean(item.note?.trim()));
}

export function toPayloadQuotes(items: readonly DraftQuoteItem[]): MessageQuote[] {
  return items.map((item) => {
    const trimmedNote = item.note?.trim();
    return {
      messageId: item.messageId,
      ...(item.seq !== undefined ? { seq: item.seq } : {}),
      ...(item.author ? { author: item.author } : {}),
      excerpt: clipText(item.excerpt.trim(), MAX_QUOTE_EXCERPT),
      ...(trimmedNote ? { note: clipText(trimmedNote, MAX_QUOTE_NOTE) } : {}),
      ...(item.prefix ? { prefix: clipText(item.prefix, MAX_QUOTE_ANCHOR) } : {}),
      ...(item.suffix ? { suffix: clipText(item.suffix, MAX_QUOTE_ANCHOR) } : {}),
      ...(item.whole ? { whole: true } : {}),
    };
  });
}

export function isReducedMotionActive(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.spReducedMotion === "true") {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

function collectTextSegments(roots: readonly Element[]): { text: string; segments: TextSegment[] } {
  const segments: TextSegment[] = [];
  let text = "";
  for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      const node = current as Text;
      const val = node.nodeValue ?? "";
      if (val.length > 0) {
        const start = text.length;
        text += val;
        segments.push({ node, start, end: text.length });
      }
      current = walker.nextNode();
    }
  }
  return { text, segments };
}

function locateQuoteOffset(fullText: string, quote: MessageQuote): { start: number; length: number } | null {
  const excerpt = quote.excerpt.trim();
  if (!excerpt) return null;
  const prefix = quote.prefix ?? "";
  const suffix = quote.suffix ?? "";

  if (prefix || suffix) {
    const anchored = `${prefix}${excerpt}${suffix}`;
    const idx = fullText.indexOf(anchored);
    if (idx !== -1) return { start: idx + prefix.length, length: excerpt.length };
  }
  if (prefix) {
    const idx = fullText.indexOf(`${prefix}${excerpt}`);
    if (idx !== -1) return { start: idx + prefix.length, length: excerpt.length };
  }
  if (suffix) {
    const idx = fullText.indexOf(`${excerpt}${suffix}`);
    if (idx !== -1) return { start: idx, length: excerpt.length };
  }
  const direct = fullText.indexOf(excerpt);
  if (direct !== -1) return { start: direct, length: excerpt.length };

  // Whitespace-stripped fallback (covers Markdown paragraph/list/table breaks where Chromium inserts newlines).
  const normChars: string[] = [];
  const normToRaw: number[] = [];
  for (let i = 0; i < fullText.length; i++) {
    const ch = fullText[i];
    if (!/\s/.test(ch)) {
      normChars.push(ch);
      normToRaw.push(i);
    }
  }
  const normFull = normChars.join("");
  const normNeedle = excerpt.replace(/\s+/g, "");
  if (!normNeedle) return null;
  const normIdx = normFull.indexOf(normNeedle);
  if (normIdx === -1) return null;
  const rawStart = normToRaw[normIdx];
  const rawEnd = normToRaw[Math.min(normToRaw.length - 1, normIdx + normNeedle.length - 1)] + 1;
  return { start: rawStart, length: Math.max(1, rawEnd - rawStart) };
}

function rangeFromOffsets(segments: readonly TextSegment[], start: number, end: number): Range | null {
  let startNode: Text | null = null;
  let startOff = 0;
  let endNode: Text | null = null;
  let endOff = 0;
  for (const seg of segments) {
    if (!startNode && start >= seg.start && start < seg.end) {
      startNode = seg.node;
      startOff = start - seg.start;
    }
    if (end > seg.start && end <= seg.end) {
      endNode = seg.node;
      endOff = end - seg.start;
      break;
    }
  }
  if (!startNode || !endNode) return null;
  const range = document.createRange();
  range.setStart(startNode, startOff);
  range.setEnd(endNode, endOff);
  return range;
}

type CssHighlightRegistry = {
  set(name: string, highlight: unknown): void;
  delete(name: string): boolean;
};

type HighlightCtor = new (...ranges: Range[]) => unknown;

function cssHighlightsRegistry(): { registry: CssHighlightRegistry; HighlightClass: HighlightCtor } | null {
  const cssObj = (globalThis as unknown as { CSS?: { highlights?: CssHighlightRegistry } }).CSS;
  const HighlightClass = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight;
  if (!cssObj?.highlights || typeof HighlightClass !== "function") return null;
  return { registry: cssObj.highlights, HighlightClass };
}

export function clearTransientQuoteHighlight(): void {
  cssHighlightsRegistry()?.registry.delete(QUOTE_HIGHLIGHT_NAME);
}

export function findMessageElement(container: HTMLElement | null, messageId: string): HTMLElement | null {
  if (!container) return null;
  for (const node of Array.from(container.querySelectorAll<HTMLElement>("[data-msg-id]"))) {
    if (node.dataset.msgId === messageId) return node;
  }
  return null;
}

function findScrollContainer(el: Element | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const overflowY = window.getComputedStyle(cur).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      cur.scrollHeight > cur.clientHeight + 1
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function scrollRangeIntoCenter(range: Range, fallbackEl: Element, behavior: ScrollBehavior): void {
  const rect = range.getBoundingClientRect();
  const scroller = findScrollContainer(fallbackEl);
  if (scroller && (rect.width > 0 || rect.height > 0)) {
    const sRect = scroller.getBoundingClientRect();
    const targetTop =
      scroller.scrollTop + (rect.top - sRect.top) - Math.max(0, (scroller.clientHeight - rect.height) / 2);
    scroller.scrollTo({ top: Math.max(0, targetTop), behavior });
    return;
  }
  fallbackEl.scrollIntoView({ behavior, block: "center" });
}

/**
 * Scrolls to a quoted message and applies a transient CSS Custom Highlight API range flash
 * (zero DOM mutation on React-managed Markdown) plus card-level `.is-quote-flash` fallback.
 */
export function highlightQuotedTarget(
  targetEl: HTMLElement,
  quote: MessageQuote,
  timerRef: { current: number | null },
  setFlashedId: (id: string | null) => void,
): void {
  if (timerRef.current !== null) {
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }
  clearTransientQuoteHighlight();
  targetEl.dispatchEvent(new Event(CHAT_JUMP_EVENT, { bubbles: true }));

  const behavior: ScrollBehavior = isReducedMotionActive() ? "auto" : "smooth";
  let range: Range | null = null;

  if (!quote.whole && quote.excerpt.trim()) {
    const textRoots = Array.from(targetEl.querySelectorAll<Element>(".spt-text")).filter(
      (el) => !el.closest(".spt-quote-list"),
    );
    if (textRoots.length > 0) {
      const { text, segments } = collectTextSegments(textRoots);
      const match = locateQuoteOffset(text, quote);
      if (match) {
        range = rangeFromOffsets(segments, match.start, match.start + match.length);
      }
    }
  }

  if (range) {
    const anchorEl =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement;
    scrollRangeIntoCenter(range, anchorEl ?? targetEl, behavior);
    const api = cssHighlightsRegistry();
    if (api) {
      try {
        api.registry.set(QUOTE_HIGHLIGHT_NAME, new api.HighlightClass(range));
      } catch {
        // Fallback to card-level flash below.
      }
    }
  } else {
    targetEl.scrollIntoView({ behavior, block: "center" });
  }

  setFlashedId(null);
  window.requestAnimationFrame(() => setFlashedId(quote.messageId));
  timerRef.current = window.setTimeout(() => {
    timerRef.current = null;
    clearTransientQuoteHighlight();
    setFlashedId(null);
  }, QUOTE_FLASH_MS);
}

export async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback below.
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}
